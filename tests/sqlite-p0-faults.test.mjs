import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { describeError, StorageError } from '../dist-electron/persistence/sqlite/errors.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-sqlite-fault-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return { dir: join(root, 'profile'), source: join(root, 'snapshot'), dest: join(root, 'restore') };
}

// Use an isolated worker to inject real publication failures without production test hooks.
async function fault(paths, script) {
  const url = new URL('../dist-electron/persistence/sqlite/profile.js', import.meta.url).href;
  const worker = new Worker(`
    const { workerData: { dir, source, dest }, parentPort } = require('node:worker_threads');
    const fs = require('node:fs');
    const realLink = fs.linkSync;
    fs.linkSync = (from, to) => {
      if (to.endsWith('runtime.db')) throw Object.assign(new Error('injected'), { code: 'ENOSPC' });
      return realLink(from, to);
    };
    require('node:module').syncBuiltinESMExports();
    import(${JSON.stringify(url)}).then(async ({Profile}) => {
      const profile = new Profile();
      ${script}
    });`, { eval: true, workerData: paths });
  try { return (await once(worker, 'message'))[0]; } finally { await worker.terminate(); }
}

test('ENOSPC after first DB publication: restore refuses normal open but can resume from the same snapshot', async t => {
  const paths = fixture(t);
  const { dir, source, dest } = paths;
  const p = await openProfile(dir);
  try { await p.snapshot(source); } finally { await p.close(); }
  assert.equal(await fault(paths, `
    try { await profile.open(dest, source); } catch (e) { parentPort.postMessage(e.code); }
  `), 'ENOSPC');
  assert.equal(JSON.parse(readFileSync(join(dest, 'profile.json'))).state, 'restoring');
  assert.ok(readdirSync(dest).includes('app-state.db'));
  assert.ok(!readdirSync(dest).some(n => n.endsWith('.tmp') || n === 'runtime.db'));
  await assert.rejects(openProfile(dest), { code: 'RESTORE_REQUIRED' });
  const restored = await openProfile(dest, source);
  await restored.close();
  assert.equal(restored.profileId, p.profileId);
  assert.equal(JSON.parse(readFileSync(join(dest, 'profile.json'))).state, 'ready');
});

test('failed initial publication leaves no staging files; close attempts all handles and is idempotent', async t => {
  const paths = fixture(t);
  const { dir } = paths;
  assert.equal(await fault(paths, `
    try { await profile.open(dir); } catch (e) { parentPort.postMessage(e.code); }
  `), 'ENOSPC');
  assert.ok(!readdirSync(dir).some(n => n.includes('.tmp')));
  await (await openProfile(dir)).close();
  const results = await fault(paths, `
    await profile.open(dir);
    const dbs = [...profile.writers.values()];
    const lock = profile.lock;
    const original = dbs[0].close.bind(dbs[0]);
    dbs[0].close = () => { original(); throw new Error('injected close failure'); };
    let code;
    try { profile.close(); } catch (e) { code = e.code; }
    profile.close();
    parentPort.postMessage([code, ...dbs.map(db => db.isOpen), lock.isOpen]);
  `);
  assert.deepEqual(results, ['CLOSE_FAILED', false, false, false]);
});

test('close deadline reports queued work without claiming confirmed exit', async t => {
  const { dir } = fixture(t);
  const p = await openProfile(dir);
  // Simulate a worker transport accepting requests but never replying.
  let exited;
  const mock = t.mock.method(Worker.prototype, 'postMessage', function () {
    exited ??= once(this, 'exit');
  });
  try {
    const probe = assert.rejects(p.probe(), { code: 'CLOSE_TIMEOUT' });
    await assert.rejects(p.close(30), { code: 'CLOSE_TIMEOUT', message: /probe, close/ });
    await probe;
    await exited;
  } finally { mock.mock.restore(); }
});

for (const [lock, code] of [[true, 'CORRUPT'], [false, 'MISSING']]) {
  test(`future app-state must not mask ${code} in runtime (lock file: ${lock})`, async t => {
    const { dir } = fixture(t);
    await (await openProfile(dir)).close();
    const app = new DatabaseSync(join(dir, 'app-state.db'));
    try { app.exec('PRAGMA user_version=99'); } finally { app.close(); }
    if (!lock) rmSync(join(dir, '.profile.lock.db'));
    const runtime = join(dir, 'runtime.db');
    if (code === 'MISSING') rmSync(runtime);
    else writeFileSync(runtime, 'not a database');
    const before = readdirSync(dir);
    await assert.rejects(openProfile(dir).then(p => p.close()), { code });
    assert.deepEqual(readdirSync(dir), before);
  });
}

test('unknown directory is rejected without creating a lock', async t => {
  const { dir } = fixture(t);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'asset'), 'mine');
  await assert.rejects(openProfile(dir), { code: 'INVALID_PROFILE' });
  assert.deepEqual(readdirSync(dir), ['asset']);
});

test('worker errors and calls during and after close share the StorageError contract', async t => {
  const { dir } = fixture(t);
  const p = await openProfile(dir);
  const matches = code => err => err instanceof StorageError && err.code === code;
  try {
    await assert.rejects(openProfile(dir), matches('BUSY'));
    const closing = p.close();
    await assert.rejects(p.probe(), matches('CLOSED'));
    await closing;
  } finally { await p.close(); }
  await assert.rejects(p.probe(), matches('CLOSED'));
});

test('a secondary cleanup failure never replaces the original open error', async t => {
  const paths = fixture(t);
  const code = await fault(paths, `
    const close = profile.close.bind(profile);
    profile.close = () => { close(); throw new Error('secondary failure'); };
    try { await profile.open(dir); } catch (e) { parentPort.postMessage(e.code); }
  `);
  assert.equal(code, 'ENOSPC');
});

test('error classification preserves native details and uses primary SQLite result codes', () => {
  for (const [errcode, code] of [[517, 'BUSY'], [8, 'PERMISSION'], [13, 'DISK_FULL'], [11, 'CORRUPT'], [26, 'CORRUPT'], [522, 'IO'], [15, 'IO']]) {
    const err = describeError({ message: 'native', errcode });
    assert.equal(err.code, code);
    assert.equal(err.errcode, errcode);
  }
  assert.equal(describeError({ code: 'ENOSPC' }).code, 'DISK_FULL');
  assert.equal(describeError({ code: 'EACCES' }).code, 'PERMISSION');
});
