import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, realpath, writeFile, readdir, rm, mkdir } from 'node:fs/promises';
import { WorkspaceSnapshotManager } from '../dist-electron/snapshots/snapshot-manager.js';
import { ArtifactWorkspaceBinding } from '../dist-electron/artifacts/workspace-binding.js';
import { WebSurfaceAdapter, webDescriptor } from '../dist-electron/artifacts/adapters/web-surface-adapter.js';
import {
  CodeMediaAdapter,
  documentDescriptor,
} from '../dist-electron/artifacts/adapters/code-media-adapter.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
test('working previews do not register, persist or move the baseline, even on failures', async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'preview-'))),
    root = join(dir, 'project'),
    data = join(dir, 'profile'),
    storage = join(data, 'snapshots');
  await mkdir(root);
  const db = await openProfile(data);
  t.after(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  let writes = 0;
  const observed = new Proxy(db.appState, {
    get(o, k) {
      const f = o[k];
      if (/^snapshot(Workspace|Activate|Store|Pin|Delete)$/.test(k))
        return (...a) => {
          writes++;
          return f(...a);
        };
      return f;
    },
  });
  const m = new WorkspaceSnapshotManager(observed, storage),
    binding = new ArtifactWorkspaceBinding(m, data),
    web = new WebSurfaceAdapter(binding),
    docs = new CodeMediaAdapter(binding);
  await m.status(root);
  await m.list(root);
  assert.equal(writes, 0);
  await writeFile(join(root, 'index.html'), 'before');
  const v = (await m.capture(root)).snapshot.snapshotId;
  await writeFile(join(root, 'index.html'), 'after');
  await writeFile(join(root, 'x.md'), 'test');
  await writeFile(join(root, 'x.pdf'), 'fixture');
  const status = await m.status(root),
    files = await readdir(storage, { recursive: true });
  writes = 0;
  for (const [kind, file] of [
    ['web-static', 'index.html'],
    ['markdown', 'x.md'],
    ['office-pdf', 'x.pdf'],
  ]) {
    const adapter = kind === 'web-static' ? web : docs,
      desc = (entry) =>
        adapter === web ? webDescriptor(root, kind, entry) : documentDescriptor(root, kind, entry);
    for (const entry of ['dist/' + file, 'missing' + file])
      await assert.rejects(adapter.prepare(desc(entry), { snapshotId: 'working' }));
    await assert.rejects(adapter.prepare(desc(file), { snapshotId: 'working', signal: AbortSignal.abort() }));
    for (let i = 0; i < 2; i++) {
      const out = await adapter.prepare(desc(file), { snapshotId: 'working' });
      await adapter.dispose(out.instanceId);
    }
  }
  const history = await web.prepare(webDescriptor(root, 'web-static', 'index.html'), { snapshotId: v });
  await web.dispose(history.instanceId);
  assert.deepEqual(await m.status(root), status);
  assert.equal((await m.list(root)).snapshots.length, 1);
  assert.equal(writes, 0);
  assert.deepEqual(await readdir(storage, { recursive: true }), files);
});

test('host reads terminal, history and valid and invalid external grants without workspace DB writes', async (t) => {
  const { ArtifactViewHost } = await import('../dist-electron/artifact-host/artifact-view-host.js');
  const { ArtifactSurfaceRegistry } = await import('../dist-electron/artifacts/registry.js');
  const { NativeWindowSurfaceAdapter, MobileSimulatorAdapter } = await import(
    '../dist-electron/artifacts/adapters/native-surface.js'
  );
  const { TerminalProgramAdapter } = await import(
    '../dist-electron/artifacts/adapters/terminal-program-adapter.js'
  );
  const root = await realpath(await mkdtemp(join(tmpdir(), 'host-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = new Proxy({}, { get: (_, op) => () => assert.fail('unexpected DB access ' + String(op)) });
  const binding = new ArtifactWorkspaceBinding(
    new WorkspaceSnapshotManager(db, join(root, 'store')),
    join(root, 'other'),
  );
  const registry = new ArtifactSurfaceRegistry();
  const tracker = {
    getTerminal: () => ({ alive: true, cwdKnown: true, cwd: root, createdAt: 1 }),
    artifactScreen: () => ({ lines: [{ text: 'x', ansi: 'x' }], cols: 10, rows: 1, alive: true }),
  };
  const terminals = new TerminalProgramAdapter(tracker);
  for (const adapter of [terminals, new NativeWindowSurfaceAdapter(), new MobileSimulatorAdapter()])
    registry.register(adapter);
  const host = new ArtifactViewHost(
    { once() {}, webContents: { on() {} }, isDestroyed: () => true },
    binding,
    registry,
    join(root, 'cache'),
    terminals,
  );
  host.native.mount = async () => {};
  for (const [kind, source] of [
    ['native-window', { platform: 'desktop', id: 'window:3:0', name: 'test' }],
    ['mobile-simulator', { platform: 'android', id: 'emulator-5554', name: 'test', transport: '7' }],
  ]) {
    const [{ entry }] = host.native.grants.issue(root, [source]);
    const result = await host.open({ cwd: root, kind, entry });
    host.dispose(result.instanceId);
    await assert.rejects(host.open({ cwd: root, kind, entry }), /授权过期/);
  }
  const term = await host.open({ cwd: root, kind: 'terminal-cli', entry: 'local-test' });
  const d = term.descriptor;
  const frame = terminals.freeze(d, 'a'.repeat(64), await terminals.frame(d));
  const other = await host.open({ cwd: root, kind: 'terminal-cli', entry: 'local-test' });
  const second = terminals.freeze(other.descriptor, 'a'.repeat(64), await terminals.frame(other.descriptor));
  assert.notEqual(second, frame);
  const foreign = host.switchVersion(other.instanceId, frame);
  await assert.rejects(foreign);
  tracker.getTerminal = () => null;
  await assert.rejects(terminals.frame(d));
  const switched = await host.switchVersion(term.instanceId, frame);
  assert.deepEqual((await terminals.frame(switched.descriptor)).lines, ['x']);
  await assert.rejects(host.switchVersion(term.instanceId, 'working'));
  host.dispose(other.instanceId);
  host.dispose(term.instanceId);
  assert.deepEqual(await readdir(root), []);
});

test('large unrelated assets do not evict a mounted document or cause a preview write', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'large-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { truncate } = await import('node:fs/promises');
  const db = { snapshotCache: async () => [] };
  const manager = new WorkspaceSnapshotManager(db, join(root, 'unused'));
  const adapter = new CodeMediaAdapter(new ArtifactWorkspaceBinding(manager, root));
  const file = join(root, 'tiny.md');
  await writeFile(file, 'original');
  for (let n = 0; n < 9; n++) {
    const path = join(root, n + '.bin');
    await writeFile(path, '');
    await truncate(path, 30 * 1024 * 1024);
  }
  const prepared = await adapter.prepare(documentDescriptor(root, 'markdown', 'tiny.md'), {
    snapshotId: 'working',
  });
  assert.equal([...manager.frozen.values()][0].size, 8);
  for (let n = 0; n < 9; n++) await rm(join(root, n + '.bin'));
  for (let n = 0; n < 66; n++) {
    await writeFile(file, String(n));
    await manager.freezePreview(root, 'tiny.md');
  }
  assert.equal(
    (await manager.readSnapshotBuffer(root, prepared.descriptor.snapshotId, 'tiny.md')).toString(),
    'original',
  );
  await adapter.dispose(prepared.instanceId);
  assert.deepEqual(await readdir(root), ['tiny.md']);
});

test('lazy static resources fail closed on changed bytes, even with a matching size', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lazy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'index.html'), 'entry');
  await writeFile(join(root, 'asset.js'), 'old');
  const m = new WorkspaceSnapshotManager({}, join(root, 'unused'));
  const version = await m.freezePreview(root, 'index.html');
  await writeFile(join(root, 'asset.js'), 'new');
  await assert.rejects(m.readSnapshotBuffer(root, version, 'asset.js'), /preview_changed/);
  await writeFile(join(root, 'asset.js'), 'old');
  assert.equal((await m.readSnapshotBuffer(root, version, 'asset.js')).toString(), 'old');
  await writeFile(join(root, 'asset.js'), 'new');
  assert.equal((await m.readSnapshotBuffer(root, version, 'asset.js')).toString(), 'old');
});
