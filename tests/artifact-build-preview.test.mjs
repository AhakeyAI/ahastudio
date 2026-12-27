import test from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, realpath, rename, link, symlink, rm, writeFile, readdir } from 'node:fs/promises';
import { WorkspaceSnapshotManager } from '../dist-electron/snapshots/snapshot-manager.js';
import { ArtifactWorkspaceBinding } from '../dist-electron/artifacts/workspace-binding.js';
import { WebSurfaceAdapter, webDescriptor } from '../dist-electron/artifacts/adapters/web-surface-adapter.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { bindArtifactPolicy } from '../dist-electron/artifact-host/room-authority.js';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'build-preview-')));
  const root = join(dir, 'site'),
    data = join(dir, 'profile');
  await mkdir(root);
  const db = await openProfile(data);
  const manager = new WorkspaceSnapshotManager(db.appState, join(data, 'snapshots'));
  const adapter = new WebSurfaceAdapter(new ArtifactWorkspaceBinding(manager, data));
  const ids = [];
  t.after(async () => {
    for (const id of ids) await adapter.dispose(id);
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let scopes = [{ id: 'a', roots: [root] }];
  const policy = bindArtifactPolicy(
    root,
    () => ({ active: 'a', generation: 1, scopes }),
    () => true,
  );
  async function prepare(entry, snapshotId = 'working') {
    const p = await adapter.prepare(webDescriptor(root, 'web-static', entry), {
      snapshotId,
      authorized: policy.canPreviewBuild,
    });
    ids.push(p.instanceId);
    return p;
  }
  return { root, dir, data, manager, prepare, revoke: () => (scopes = []) };
}
function request(p, path, headers = {}) {
  return new Promise((resolve, reject) =>
    get(p.url, { path, headers: { 'x-aha-preview': p.accessKey, ...headers } }, (res) => {
      let body = '';
      res
        .on('data', (v) => (body += v))
        .on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    }).on('error', reject),
  );
}
test('only working output serves current assets and navigation, preserves baseline, status and storage', async (t) => {
  const { root, data, manager, prepare, revoke } = await fixture(t);
  await writeFile(join(root, 'index.html'), 'source');
  const version = (await manager.capture(root)).snapshot.snapshotId;
  await writeFile(join(root, 'index.html'), 'modified');
  const status = await manager.status(root),
    storage = await readdir(join(data, 'snapshots'), { recursive: true });
  const list = await manager.list(root);
  for (const output of ['dist', 'build', 'out']) {
    const base = join(root, output),
      entry = output + '/index.html';
    await mkdir(join(base, 'assets'), { recursive: true });
    await writeFile(join(base, 'index.html'), 'first');
    await writeFile(join(base, 'next.html'), 'next');
    await writeFile(join(base, 'assets', 'app.js'), 'one');
    const p = await prepare(entry);
    assert.equal(p.descriptor.snapshotId, 'working');
    assert.equal(p.descriptor.buildPreview, '当前构建预览（未纳入快照版本冻结）');
    assert.equal(p.descriptor.sourceMode, 'workspace-build-readonly');
    assert.equal(p.descriptor.frozen, false);
    await assert.rejects(p.verifyPage('http://localhost:12345/index.html'));
    assert.equal((await request(p, '/')).body, 'first');
    assert.equal((await request(p, '/next.html')).body, 'next');
    assert.equal(await p.verifyPage(new URL('/next.html', p.url).href), output + '/next.html');
    const js = await request(p, '/assets/app.js?v=2');
    assert.equal(js.body, 'one');
    assert.equal(js.headers['cache-control'], 'no-store');
    assert.match(js.headers['content-security-policy'], /worker-src 'none'/);
    assert.equal((await request(p, '/', { 'x-aha-preview': 'bad' })).status, 403);
    await writeFile(join(base, 'assets', 'app.js'), 'two');
    await assert.rejects(p.verifyPage(p.url));
    const updated = await prepare(entry);
    assert.equal((await request(updated, '/assets/app.js')).body, 'two');
    await assert.rejects(prepare(entry, version), /构建目录不随历史快照回滚/);
  }
  const frozen = await prepare('index.html');
  assert.match(frozen.descriptor.snapshotId, /^[0-9a-f]{64}$/);
  assert.equal(frozen.descriptor.buildPreview, undefined);
  assert.equal(frozen.descriptor.sourceMode, 'snapshot');
  assert.equal(frozen.descriptor.frozen, true);
  assert.equal((await request(frozen, '/dist/index.html')).status, 404);
  assert.equal((await request(await prepare('index.html', version), '/')).body, 'source');
  const p = await prepare('dist/index.html');
  revoke();
  await assert.rejects(prepare('dist/index.html'));
  assert.equal((await request(p, '/')).status, 404);
  await assert.rejects(p.verifyPage(p.url));
  assert.deepEqual(await manager.status(root), status);
  assert.deepEqual(await manager.list(root), list);
  assert.deepEqual(await readdir(join(data, 'snapshots'), { recursive: true }), storage);
});
test('deny missing, other ignored paths, key files, traversal, hard links and switched directory chains', async (t) => {
  const { dir, root, prepare } = await fixture(t);
  await writeFile(join(root, '.gitignore'), 'ignored/\n');
  for (const path of [
    'dist',
    'ignored',
    'ignored/dist', 'frontend/out',
    'node_modules/build',
    'target',
    'dist/credentials',
  ]) {
    await mkdir(join(root, path), { recursive: true });
    await writeFile(join(root, path, 'index.html'), 'fixture');
  }
  for (const path of [
    'ignored',
    'ignored/dist', 'frontend/out',
    'node_modules/build',
    'target',
    'out',
    'missing',
  ])
    await assert.rejects(prepare(path + '/index.html'));
  const dist = join(root, 'dist');
  const allowed = ['tokens.css', '验证码.js', 'credentials.json', 'private-key.txt', 'auth.js', 'session.css', 'token.js', 'secret.html'];
  const blocked = ['.env.js', 'client.key', 'client.keys', 'cert.pem', 'backup.p12', 'backup.PFX', 'id_rsa', 'secret.keystore', 'aux.txt'];
  for (const name of [...allowed, ...blocked]) {
    if (process.platform !== 'win32' || name !== 'aux.txt') await writeFile(join(dist, name), 'fixture');
  }
  await prepare('dist/secret.html');
  await prepare('dist/credentials/index.html');
  await writeFile(join(dir, 'other.html'), 'outside');
  await link(join(dir, 'other.html'), join(dist, 'hard.html'));
  const p = await prepare('dist/index.html');
  for (const name of [...allowed, 'credentials/index.html']) {
    assert.equal((await request(p, '/' + encodeURI(name))).body, 'fixture', name);
  }
  for (const path of [
    ...blocked.map(name => '/' + name),
    '/%2eenv.js',
    '/hard.html',
    '/../other.html',
    '/%2e%2e/other.html',
    '/%252e%252e%252fother.html',
    '/a%5c..%5cother.html',
    '/index.html:stream.js',
  ]) {
    assert.ok((await request(p, path)).status >= 400, path);
  }
  await symlink(dir, join(dist, 'external'), 'junction');
  assert.equal((await request(p, '/external/other.html')).status, 404);
  await rename(dist, join(root, 'old'));
  await symlink(join(root, 'old'), dist, 'junction');
  assert.equal((await request(p, '/')).status, 404);
  await assert.rejects(p.verifyPage(p.url));
  await assert.rejects(prepare('dist/index.html'));
  await rm(dist);
  await mkdir(dist);
  await writeFile(join(dist, 'index.html'), 'replacement');
  assert.equal((await request(p, '/')).status, 404);
  const fresh = await prepare('dist/index.html');
  await rename(root, join(dir, 'previous'));
  await mkdir(dist, { recursive: true });
  await writeFile(join(dist, 'index.html'), 'replacement');
  assert.equal((await request(fresh, '/')).status, 404);
});
