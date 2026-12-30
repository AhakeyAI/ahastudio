import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RoomFileMonitor } from '../dist-electron/artifact-host/room-file-monitor.js';
import { WorkspaceSnapshotManager } from '../dist-electron/snapshots/snapshot-manager.js';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'room-file-monitor-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = 'draft.docx';
  const path = join(root, entry);
  const snapshots = new WorkspaceSnapshotManager({}, join(root, 'unused'));
  const mount = async () => ({
    entry,
    workspaceRoot: root,
    snapshotId: await snapshots.freezePreview(root, entry),
  });
  const replace = (bytes) => {
    writeFileSync(join(root, '~$new'), bytes);
    renameSync(join(root, '~$new'), path);
  };
  return { root, path, snapshots, replace, mount };
}

test('first poll after OfficeEdit, restore or companion remount must match the mounted bytes', async (t) => {
  const { root, snapshots, replace, mount } = fixture(t);
  const monitor = new RoomFileMonitor(snapshots);
  replace('original');
  const original = await mount();
  assert.equal(await monitor.check(original), 'unchanged');
  replace('visible!');
  const ai = await mount();
  replace('external'); // same size, before the first poll for this mount
  assert.equal(await monitor.check(ai), 'pending');
  assert.equal(await monitor.check(ai), 'changed');
  const refreshed = await mount();
  replace('original');
  assert.equal(await monitor.check(refreshed), 'pending');
  assert.equal(await monitor.check(refreshed), 'changed');
  const restored = await mount();
  assert.equal(restored.snapshotId, original.snapshotId);
  assert.equal(await monitor.check(restored), 'unchanged');

  writeFileSync(join(root, 'companion.txt'), 'another revision');
  const companion = await mount();
  assert.notEqual(companion.snapshotId, restored.snapshotId);
  replace('newest');
  assert.equal(await monitor.check(companion), 'pending');
  assert.equal(await monitor.check(companion), 'changed');
  assert.equal(await monitor.check(await mount()), 'unchanged');
});

test('late snapshot reads cannot acknowledge a replacement or overwrite a newer mount', async (t) => {
  const { snapshots, replace, mount } = fixture(t);
  replace('first');
  const older = await mount();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const monitor = new RoomFileMonitor({
    async readSnapshotBuffer(...args) {
      if (args[1] === older.snapshotId) {
        started.resolve();
        await finish.promise;
      }
      return snapshots.readSnapshotBuffer(...args);
    },
  });
  const checking = monitor.check(older);
  await started.promise;
  replace('other');
  const newer = await mount();
  assert.equal(await monitor.check(newer), 'unchanged');
  replace('first');
  finish.resolve();
  assert.equal(await checking, 'pending');
  assert.equal(await monitor.check(newer), 'pending');
  assert.equal(await monitor.check(newer), 'changed');
  replace('other');
  assert.equal(await monitor.check(newer), 'unchanged');
});

test('stable previews stay on metadata, identical replacements avoid a remount, unsafe reads retry', async (t) => {
  const { snapshots, replace, mount, path, root } = fixture(t);
  const content = Buffer.alloc(150000, 42);
  replace(content);
  const file = await mount();
  let reads = 0;
  const monitor = new RoomFileMonitor({
    readSnapshotBuffer(...args) {
      if (++reads === 1) throw Error('unavailable');
      return snapshots.readSnapshotBuffer(...args);
    },
  });
  await assert.rejects(monitor.check({ ...file, entry: '../draft.docx' }), /路径无效/);
  await assert.rejects(monitor.check(file), /unavailable/);
  for (let i = 0; i < 4; i++) assert.equal(await monitor.check(file), 'unchanged');
  assert.equal(reads, 2);
  replace(content);
  assert.equal(await monitor.check(file), 'unchanged');
  assert.equal(reads, 3);
  content[content.length - 1]++;
  replace(content);
  assert.equal(await monitor.check(file), 'pending');
  assert.equal(await monitor.check(file), 'changed');
  assert.equal(reads, 4);
  if (process.platform !== 'win32') {
    renameSync(path, join(root, 'real'));
    symlinkSync('real', path);
    await assert.rejects(monitor.check(file), /路径已变化/);
    assert.equal(reads, 4);
  }
});
