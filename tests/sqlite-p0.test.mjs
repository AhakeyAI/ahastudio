import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { immediate, connect } from '../dist-electron/persistence/sqlite/kernel.js';
import { checkArchitecture } from '../scripts/check-architecture.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha sqlite 中文 #-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return { root, dir: join(root, 'profiles', 'default') };
}
function withDb(dir, name, fn) {
  const db = new DatabaseSync(join(dir, `${name}.db`));
  try { return fn(db); } finally { db.close(); }
}
const manifest = dir => JSON.parse(readFileSync(join(dir, 'profile.json'), 'utf8'));

test('worker: real WAL, safe integers, FTS, rollback, exclusive lock and close drain', async t => {
  const { dir, root } = fixture(t);
  for (const name of ['orchestration-state.json', 'swarm-state.json', 'agent-sessions.json', 'settings.json']) {
    writeFileSync(join(root, name), 'invalid legacy data');
  }
  const p = await openProfile(dir);
  t.after(() => p.close());
  assert.equal(p.readOnly, false);
  const capability = await p.probe();
  assert.ok(capability.trigram && capability.shortQuery);
  await assert.rejects(openProfile(dir), /locked|busy/i);
  withDb(dir, 'runtime', db => {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM workstreams WHERE is_default=1').get().n, 1);
  });
  const snapshot = join(root, 'snap');
  const saving = p.snapshot(snapshot);
  await Promise.all([saving, p.close(), p.close()]);
  await assert.rejects(p.probe());
  const restored = await openProfile(join(root, 'restored'), snapshot);
  await restored.close();
  assert.equal(restored.profileId, p.profileId);
  await assert.rejects(openProfile(dir, snapshot), /empty destination/);
  withDb(snapshot, 'runtime', db => db.exec("UPDATE workstreams SET title='changed'"));
  await assert.rejects(openProfile(join(root, 'tampered'), snapshot), /checksum/);
  const again = await openProfile(dir);
  await again.close();
  assert.equal(again.profileId, p.profileId);
  assert.equal(readFileSync(join(root, 'settings.json'), 'utf8'), 'invalid legacy data');
});

test('resume after manifest, first DB or both DB publications without changing identity', async t => {
  const { root, dir } = fixture(t);
  await (await openProfile(dir)).close();
  const meta = manifest(dir);
  for (const count of [0, 1, 2]) {
    const dest = join(root, String(count));
    mkdirSync(dest, { mode: 0o700 });
    writeFileSync(join(dest, '.profile-12345678-1234-1234-1234-123456789012.tmp'), '{');
    writeFileSync(join(dest, 'profile.json'), JSON.stringify({ ...meta, state: 'initializing' }));
    for (const name of ['app-state.db', 'runtime.db'].slice(0, count)) copyFileSync(join(dir, name), join(dest, name));
    await (await openProfile(dest)).close();
    assert.deepEqual(manifest(dest), meta);
    assert.equal(existsSync(join(dest, '.profile-12345678-1234-1234-1234-123456789012.tmp')), false);
  }
});

test('ready profile never recreates lost data; unknown content, corruption and swapped identities fail closed', async t => {
  const { root, dir } = fixture(t);
  await (await openProfile(dir)).close();
  const path = join(dir, 'runtime.db');
  rmSync(path);
  await assert.rejects(openProfile(dir), /Missing authoritative/);
  assert.equal(existsSync(path), false);
  copyFileSync(join(dir, 'app-state.db'), path);
  await assert.rejects(openProfile(dir), /identity mismatch/);
  writeFileSync(path, 'broken');
  await assert.rejects(openProfile(dir));
  assert.equal(readFileSync(path, 'utf8'), 'broken');
  const unknown = join(root, 'unknown');
  mkdirSync(unknown, { mode: 0o700 });
  writeFileSync(join(unknown, 'asset'), 'mine');
  await assert.rejects(openProfile(unknown));
  assert.equal(existsSync(join(unknown, 'profile.json')), false);
});

test('newer runtime freezes both databases before journal changes', async t => {
  const { dir, root } = fixture(t);
  await (await openProfile(dir)).close();
  withDb(dir, 'app-state', db => db.exec('PRAGMA journal_mode=DELETE'));
  withDb(dir, 'runtime', db => db.exec('PRAGMA user_version=99'));
  const p = await openProfile(dir);
  try {
    assert.equal(p.readOnly, true);
    await assert.rejects(p.snapshot(join(root, 'bad')), /No writable/);
    await assert.rejects(p.probe(), /No writable/);
  } finally { await p.close(); }
  withDb(dir, 'app-state', db => assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete'));
});

test('synchronous transaction refuses async results and rolls back earlier statements', () => {
  assert.throws(() => connect('unused', 'create'), /worker/);
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE x(n INTEGER UNIQUE)');
    for (const fail of [() => db.exec('INSERT INTO x VALUES(1)'), () => Promise.resolve()]) {
      assert.throws(() => immediate(db, () => { db.exec('INSERT INTO x VALUES(1)'); return fail(); }));
      assert.equal(db.prepare('SELECT * FROM x').get(), undefined);
    }
    immediate(db, () => db.exec('INSERT INTO x VALUES(2)'));
    assert.equal(db.prepare('SELECT n FROM x').get().n, 2);
  } finally { db.close(); }
});

test('architecture rejects sqlite imports, builtin bypasses and private kernel imports', t => {
  const { root } = fixture(t);
  mkdirSync(join(root, 'electron'));
  writeFileSync(join(root, 'electron', 'main.ts'), `import 'node:sqlite';
    import('node:sqlite');
    process.getBuiltinModule('node:' + 'sqlite');
    require('node:sqlite');
    import './persistence/sqlite/kernel.js';`);
  const sqlite = join(root, 'electron', 'persistence', 'sqlite');
  mkdirSync(sqlite, { recursive: true });
  writeFileSync(join(sqlite, 'other-client.ts'), `import './kernel.js';\nexport * from './profile.js';`);
  writeFileSync(join(sqlite, 'client.ts'), `console.warn('node:sqlite');\nimport('./worker.js');`);
  const { violations } = checkArchitecture({ repoRoot: root, trackedFiles: [] });
  assert.equal(violations.filter(v => v.includes('other-client.ts:')).length, 2);
  assert.equal(violations.filter(v => v.includes('/client.ts:1:')).length, 0);
  assert.ok(violations.some(v => v.includes('/client.ts:2:')));
  for (let i = 1; i <= 5; i++) assert.ok(violations.some(v => v.includes(`main.ts:${i}:`)), violations.join('\n'));
});
