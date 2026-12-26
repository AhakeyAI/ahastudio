import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SCHEMA_VERSION } from '../dist-electron/persistence/sqlite/schema-version.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-integrity-'));
  const dir = join(root, 'profile'), snap = join(root, 'snap'), dest = join(root, 'dest');
  t.after(() => {
    if (existsSync(snap)) chmodSync(snap, 0o700);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const p = await openProfile(dir);
  try { await p.snapshot(snap); } finally { await p.close(); }
  return { root, dir, snap, dest };
}
const contents = dir => Object.fromEntries(readdirSync(dir).map(name => [name, readFileSync(join(dir, name))]));

test('snapshot is self-contained, even on a read-only archive; reject sidecars before creating destination', async t => {
  const { snap, dest } = await setup(t);
  assert.deepEqual(readdirSync(snap).sort(), ['app-state.db', 'profile.json', 'runtime.db', 'snapshot.json']);
  for (const name of ['runtime.db', 'app-state.db']) {
    assert.deepEqual([...readFileSync(join(snap, name)).subarray(18, 20)], [1, 1]);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      const path = join(snap, name + suffix);
      writeFileSync(path, 'unexpected');
      await assert.rejects(openProfile(dest, snap), { code: 'INVALID_SNAPSHOT' });
      assert.equal(existsSync(dest), false);
      rmSync(path);
    }
  }
  const before = contents(snap);
  if (process.platform !== 'win32') chmodSync(snap, 0o500);
  await (await openProfile(dest, snap)).close();
  assert.deepEqual(contents(snap), before);
});

test('snapshot binds profile bytes, rejects unknown manifest fields and leaves no failed destination', async t => {
  const { snap, dest } = await setup(t);
  const path = join(snap, 'snapshot.json');
  const manifest = readFileSync(path);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(manifest), extra: true }));
  await assert.rejects(openProfile(dest, snap), { code: 'INVALID_SNAPSHOT' });
  writeFileSync(path, manifest);
  const profile = join(snap, 'profile.json');
  writeFileSync(profile, readFileSync(profile, 'utf8') + ' ');
  await assert.rejects(openProfile(dest, snap), { code: 'INVALID_SNAPSHOT' });
  assert.equal(existsSync(dest), false);
});

test('future schema can replace schema_meta: no writer lock retained, no sidecar changes', async t => {
  const { dir } = await setup(t);
  const db = new DatabaseSync(join(dir, 'runtime.db'));
  try { db.exec('DROP TABLE schema_meta; PRAGMA user_version=99'); } finally { db.close(); }
  const before = contents(dir);
  const p = await openProfile(dir);
  try {
    assert.equal(p.readOnly, true);
    await assert.rejects(p.probe(), { code: 'READ_ONLY' });
    const other = await openProfile(dir);
    await other.close();
  } finally { await p.close(); }
  assert.deepEqual(contents(dir), before);
});

test('new version in uncheckpointed WAL takes precedence over the old DB header', async t => {
  const { dir } = await setup(t);
  const db = new DatabaseSync(join(dir, 'runtime.db'));
  try {
    db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA user_version=77');
    assert.equal(readFileSync(join(dir, 'runtime.db')).readInt32BE(60), SCHEMA_VERSION);
    const before = contents(dir);
    const p = await openProfile(dir);
    try { assert.equal(p.readOnly, true); } finally { await p.close(); }
    assert.deepEqual(contents(dir), before);
  } finally { db.close(); }
});

test('incremental vacuum, lock and POSIX file modes, typed busy failure', async t => {
  const { dir, snap } = await setup(t);
  const p = await openProfile(dir);
  try {
    assert.equal(existsSync(`${dir}.lock.db`), false);
    await assert.rejects(openProfile(dir), { code: 'BUSY' });
    for (const name of ['runtime.db', 'app-state.db']) {
      const db = new DatabaseSync(join(dir, name));
      try { assert.equal(db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2); } finally { db.close(); }
    }
    if (process.platform !== 'win32') for (const path of [dir, snap]) {
      for (const name of readdirSync(path)) assert.equal(statSync(join(path, name)).mode & 0o777, 0o600, name);
    }
  } finally { await p.close(); }
});
