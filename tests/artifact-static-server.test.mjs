import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, symlinkSync, chmodSync } from 'node:fs';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { WorkspaceSnapshotManager } from '../dist-electron/snapshots/snapshot-manager.js';
import { serveSnapshot } from '../dist-electron/artifacts/static-snapshot-server.js';
import { localUrl } from '../dist-electron/artifacts/adapters/web-surface-adapter.js';

test('local HTTP only', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) assert.ok(localUrl('http://' + host + ':1234/app'));
  for (const url of [
    'file:///x',
    'https://localhost',
    'http://localhost.evil',
    'http://localhost@evil',
    'http://u:p@localhost',
    'http://2130706433',
    'http://127.1',
  ])
    assert.equal(localUrl(url), null);
});
test('private loopback serves only immutable, verified snapshot bytes and leaves workspace unchanged', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'art-server-'));
  const cwd = join(root, 'site'),
    data = join(root, 'profile', 'snapshots');
  mkdirSync(cwd);
  const profile = await openProfile(join(root, 'profile'));
  const manager = new WorkspaceSnapshotManager(profile.appState, data);
  const servers = [];
  t.after(async () => {
    servers.forEach((s) => s.close());
    await profile.close();
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(cwd, 'index.html');
  writeFileSync(file, 'old');
  writeFileSync(join(cwd, 'big.png'), Buffer.alloc(600000, 13));
  writeFileSync(join(root, 'hidden.html'), 'outside');
  if (process.platform !== 'win32') symlinkSync(join(root, 'hidden.html'), join(cwd, 'link.html'));
  const tree = readdirSync(cwd);
  async function version() {
    const {
      workspaceId,
      snapshot: { snapshotId },
    } = await manager.capture(cwd);
    const server = await serveSnapshot(manager, workspaceId, snapshotId, 'index.html');
    servers.push(server);
    return { ...server, workspaceId, snapshotId };
  }
  const first = await version();
  writeFileSync(file, 'newer');
  const second = await version();
  assert.equal(new URL(first.url).hostname, '127.0.0.1');
  function read(server, path = '/index.html', headers = {}) {
    return new Promise((resolve, reject) =>
      get(server.url, { path, headers: { 'x-aha-preview': server.accessKey, ...headers } }, (res) => {
        const parts = [];
        res
          .on('data', (b) => parts.push(b))
          .on('end', () => resolve([res.statusCode, Buffer.concat(parts).toString()]));
      }).on('error', reject),
    );
  }
  assert.deepEqual(await read(first), [200, 'old']);
  assert.deepEqual(await read(second), [200, 'newer']);
  const csp=await new Promise((resolve,reject)=>get(first.url,{headers:{'x-aha-preview':first.accessKey}},r=>{
    r.resume(); resolve(r.headers['content-security-policy']);
  }).on('error',reject));
  assert.match(csp,/script-src 'self' 'unsafe-inline';/);
  assert.match(csp,/worker-src 'none'/);
  assert.match(csp,/connect-src 'self'/);
  assert.doesNotMatch(csp,/unsafe-eval/);
  for (const headers of [{ host: 'attacker.invalid' }, { 'x-aha-preview': 'wrong' }])
    assert.equal((await read(first, '/', headers))[0], 403);
  for (const path of [
    '/../hidden.html',
    '/%2e%2e/hidden.html',
    '/link.html',
    '/..%5chidden.html',
    '//index.html',
    '/%',
  ])
    assert.ok((await read(first, path))[0] >= 400);
  assert.equal((await manager.readSnapshotBuffer(cwd, first.snapshotId, 'big.png')).length, 600000);
  await assert.rejects(manager.readSnapshotBuffer(cwd, first.snapshotId, 'big.png', 50));
  await assert.rejects(manager.readSnapshotBuffer(cwd, first.snapshotId, '../hidden.html'));
  const hash = (await manager.openSnapshotFiles(first.workspaceId, first.snapshotId)).entries['index.html']
    .sha256;
  const object = join(data, 'objects', 'sha256', hash.slice(0, 2), hash);
  chmodSync(object, 0o600);
  writeFileSync(object, 'bad');
  assert.equal((await read(first))[0], 404);
  assert.deepEqual(readdirSync(cwd), tree);
});
