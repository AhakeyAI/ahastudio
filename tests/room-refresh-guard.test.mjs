import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactViewHost } from '../dist-electron/artifact-host/artifact-view-host.js';
import { ArtifactSurfaceRegistry } from '../dist-electron/artifacts/registry.js';
import { OfficeDocumentAdapter } from '../dist-electron/artifacts/adapters/office-document-adapter.js';
import { ArtifactWorkspaceBinding, RefreshDeferred } from '../dist-electron/artifacts/workspace-binding.js';
import { WorkspaceSnapshotManager } from '../dist-electron/snapshots/snapshot-manager.js';
import { para, wordSample } from './fixtures/office-r8.mjs';

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'room-refresh-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manager = new WorkspaceSnapshotManager({}, join(root, 'unused'));
  const binding = new ArtifactWorkspaceBinding(manager, join(root, 'profile'));
  const registry = new ArtifactSurfaceRegistry();
  registry.register(new OfficeDocumentAdapter(binding));
  const messages = [];
  const win = {
    once() {},
    isDestroyed: () => false,
    webContents: { on() {}, send: (_, value) => messages.push(value) },
  };
  const host = new ArtifactViewHost(win, binding, registry, join(root, 'cache'), {});
  const entry = 'draft.docx';
  const save = async (text) => writeFileSync(join(root, entry), await wordSample(para(text)));
  await save('original');
  const { instanceId: id, descriptor } = await host.open({ cwd: root, kind: 'office-word', entry });
  t.after(() => host.dispose(id));
  await save('external');
  return { id, host, manager, binding, messages, descriptor, root, entry, save };
}

test('passive refresh rechecks gestures after preparation and releases only the unused preview', async (t) => {
  const { id, host, manager, binding, messages, descriptor, root, entry, save } = await fixture(t);
  const original = host.documents.rows.get(id);
  const guard = host.refreshGuard(id);
  assert.ok(guard());
  const updating = binding.switchVersion(id, 'working', guard);
  assert.ok(host.documents.officeDrag(id, descriptor.snapshotId, 'start', 'pick'));
  assert.equal(host.refreshGuard(id)(), false);
  assert.ok(host.documents.officeDrag(id, descriptor.snapshotId, 'cancel', 'pick'));
  assert.ok(host.refreshGuard(id)());
  assert.equal(guard(), false, 'cancel must not revive an older refresh');
  await assert.rejects(updating, RefreshDeferred);
  assert.equal(host.documents.rows.get(id), original);
  assert.equal(original.controller.signal.aborted, false);
  assert.equal(messages.length, 0);
  assert.deepEqual([...manager.frozen.values()].map((v) => v.leases.size), [1, 0]);

  let eligible = true;
  const second = binding.switchVersion(id, 'working', () => eligible);
  eligible = false;
  await assert.rejects(second, RefreshDeferred);
  assert.equal(host.descriptor(id), descriptor);
  await save('newest');
  await binding.switchVersion(id, 'working', host.refreshGuard(id));
  assert.equal(messages.length, 1);
  assert.ok(original.controller.signal.aborted);
  const latest = host.descriptor(id);
  assert.equal(latest.snapshotId, await manager.freezePreview(root, entry));
  assert.deepEqual([...manager.frozen.values()].map((v) => v.leases.size), [0, 0, 1]);
});

test('passive refresh yields to explicit history and cannot resurrect a closed instance', async (t) => {
  const { id, host, binding, descriptor, messages } = await fixture(t);
  const loading = binding.switchVersion(id, 'working', host.refreshGuard(id));
  const history = binding.switchVersion(id, descriptor.snapshotId);
  await assert.rejects(binding.switchVersion(id, 'working'), /正在加载/);
  await assert.rejects(loading, RefreshDeferred);
  await history;
  assert.ok(host.isHistorical(id));
  assert.equal(host.descriptor(id).snapshotId, descriptor.snapshotId);
  assert.equal(messages.length, 1);
  await binding.switchVersion(id, 'working');
  assert.equal(host.isHistorical(id), false);
  const closing = binding.switchVersion(id, 'working', host.refreshGuard(id));
  host.dispose(id);
  await assert.rejects(closing, { name: 'AbortError' });
  assert.equal(host.ownsRoom(id), false);
  assert.equal(host.documents.rows.has(id), false);
  assert.equal(messages.length, 2);
});
