import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { WorkspaceSnapshotManager } from '../dist-electron/snapshots/snapshot-manager.js';

test('room history filters missing entries before limiting and validates durable and preview versions separately', async t => {
  const root = mkdtempSync(join(tmpdir(), 'room-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  const manager = new WorkspaceSnapshotManager(profile.appState, join(root, 'profile', 'snapshots'));
  const save = async () => (await manager.capture(workspace)).snapshot.snapshotId;
  const file = join(workspace, 'next.htm');
  const empty = await save();
  writeFileSync(file, 'saved');
  const valid = await save();
  writeFileSync(file, 'draft');
  const draft = await manager.freezePreview(workspace, 'next.htm');
  unlinkSync(file);
  writeFileSync(join(workspace, 'other.md'), 'other');
  const missing = await save();
  const menu = await manager.storedVersions(workspace, 1, 'next.htm');
  assert.deepEqual(menu.snapshots.map(v => v.snapshotId), [valid]);
  for (const id of [empty, missing]) assert.equal(await manager.hasRoomVersion(workspace, 'next.htm', id, true), false);
  assert.equal(await manager.hasRoomVersion(workspace, 'next.htm', draft, true), true);
  assert.equal(await manager.hasRoomVersion(workspace, 'next.htm', draft, false), false);
  assert.equal(await manager.hasRoomVersion(workspace, 'next.htm', valid, false), true);
  assert.equal((await manager.list(workspace)).snapshots.length, 3);
  unlinkSync(manager.manifestPath(menu.workspaceId, valid));
  assert.equal(await manager.hasRoomVersion(workspace, 'next.htm', valid, false), false);
  assert.equal((await manager.storedVersions(workspace, 1, 'next.htm')).snapshots.length, 0);
});

test('empty v0, credentials ignored, diff and protected restore', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-snap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  const manager = new WorkspaceSnapshotManager(profile.appState, join(root, 'profile', 'snapshots'));
  const v0 = await manager.capture(workspace);
  assert.equal(v0.snapshot.fileCount, 0);
  assert.deepEqual(readdirSync(workspace), []);
  writeFileSync(join(workspace, 'a.txt'), 'first\n');
  writeFileSync(join(workspace, '.env'), 'TOKEN=secret');
  mkdirSync(join(workspace, 'node_modules'));
  writeFileSync(join(workspace, 'node_modules', 'module.js'), 'ignored');
  const v1 = await manager.capture(workspace);
  assert.equal(v1.snapshot.fileCount, 1);
  writeFileSync(join(workspace, 'a.txt'), 'second\n');
  const changed = await manager.diffSnapshots(workspace, v1.snapshot.snapshotId, 'working');
  assert.match(changed.diff, /^diff --git a\/a\.txt b\/a\.txt/m);
  assert.match(changed.diff, /-first/);
  assert.match(changed.diff, /\+second/);
  const restored = await manager.restoreSnapshot(workspace, v0.snapshot.snapshotId);
  assert.ok(restored.backupSnapshotId);
  assert.equal(restored.deletedFiles, 1);
  assert.equal(readFileSync(join(workspace, '.env'), 'utf8'), 'TOKEN=secret');
  assert.equal(readFileSync(join(workspace, 'node_modules', 'module.js'), 'utf8'), 'ignored');
  assert.equal(readdirSync(workspace).includes('a.txt'), false);
  await manager.restoreSnapshot(workspace, restored.backupSnapshotId);
  assert.equal(readFileSync(join(workspace, 'a.txt'), 'utf8'), 'second\n');
});

test('stat cache, symlink guard and two-stage reclaim preserve pinned history', async (t) => {
  const { symlinkSync, unlinkSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'aha-snap-cache-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  let now = 1_700_000_000_000;
  const manager = new WorkspaceSnapshotManager(
    profile.appState,
    join(root, 'profile', 'snapshots'),
    undefined,
    () => now,
  );
  writeFileSync(join(workspace, 'a.txt'), 'A');
  const pinned = await manager.capture(workspace, { pinned: true });
  const originalHash = manager.hashFile.bind(manager);
  let hashed = 0;
  manager.hashFile = (...args) => {
    hashed++;
    return originalHash(...args);
  };
  writeFileSync(join(workspace, 'b.txt'), 'B');
  now += 1000;
  const later = await manager.capture(workspace);
  assert.equal(hashed, 2, 'manual save recomputes every file');
  unlinkSync(join(workspace, 'a.txt'));
  const outside = join(root, 'outside.txt');
  writeFileSync(outside, 'outside');
  symlinkSync(outside, join(workspace, 'a.txt'));
  await assert.rejects(
    manager.restoreSnapshot(workspace, pinned.snapshot.snapshotId),
    /snapshot_symlink_unsafe/,
  );
  assert.equal(readFileSync(outside, 'utf8'), 'outside');
  now += 1000;
  unlinkSync(join(workspace, 'a.txt'));
  unlinkSync(join(workspace, 'b.txt'));
  writeFileSync(join(workspace, 'c.txt'), 'C');
  const baseline = await manager.capture(workspace);
  now += 8 * 86_400_000;
  const preview = await manager.reclaimPreview(workspace);
  assert.equal(preview.snapshotCount, 1);
  await manager.pin(workspace, later.snapshot.snapshotId, true);
  assert.equal(
    (await manager.reclaimConfirm(workspace, preview.token)).deletedSnapshots,
    0,
    'pin after preview must still protect the manifest',
  );
  await manager.pin(workspace, later.snapshot.snapshotId, false);
  const next = await manager.reclaimPreview(workspace);
  assert.equal((await manager.reclaimConfirm(workspace, next.token)).deletedSnapshots, 1);
  assert.deepEqual(
    (await manager.list(workspace)).snapshots.map((s) => s.snapshotId).sort(),
    [pinned.snapshot.snapshotId, baseline.snapshot.snapshotId].sort(),
  );
  assert.notEqual(later.snapshot.snapshotId, pinned.snapshot.snapshotId);
});

test('restore always protects, preserves untracked additions and blocks newly ignored tracked paths', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-snap-restore-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  const manager = new WorkspaceSnapshotManager(profile.appState, join(root, 'profile', 'snapshots'));
  const v0 = await manager.capture(workspace);
  for (const backup of [true, false]) {
    const nested = join(workspace, 'new');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, 'file.txt'), 'new');
    await assert.rejects(
      manager.restoreSnapshot(workspace, v0.snapshot.snapshotId, undefined, backup),
      /expired/,
    );
    const result = await manager.restoreSnapshot(workspace, v0.snapshot.snapshotId);
    assert.equal(result.deletedFiles, 0);
    assert.equal(readdirSync(workspace).includes('new'), true);
    assert.equal(Boolean(result.backupSnapshotId), true);
  }
  writeFileSync(join(workspace, 'keep.txt'), 'keep');
  const recorded = await manager.capture(workspace);
  writeFileSync(join(workspace, '.ahaignore'), 'keep.txt\n');
  await assert.rejects(manager.restoreSnapshot(workspace, v0.snapshot.snapshotId), /ignored/);
  assert.equal(readFileSync(join(workspace, 'keep.txt'), 'utf8'), 'keep');
  assert.ok(recorded.snapshot.snapshotId);
});

test('orphan age starts on first GC, survives clock rollback, and corrupt ledger delays deletion', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-snap-gc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  let now = 1_700_000_000_000;
  const manager = new WorkspaceSnapshotManager(
    profile.appState,
    join(root, 'profile', 'snapshots'),
    undefined,
    () => now,
  );
  writeFileSync(join(workspace, 'old.txt'), 'old');
  const first = await manager.capture(workspace);
  const hash = (await manager.openSnapshotFiles(first.workspaceId, first.snapshot.snapshotId)).entries[
    'old.txt'
  ].sha256;
  const object = join(root, 'profile', 'snapshots', 'objects', 'sha256', hash.slice(0, 2), hash);
  now += 1000;
  unlinkSync(join(workspace, 'old.txt'));
  writeFileSync(join(workspace, 'new.txt'), 'new');
  await manager.capture(workspace);
  now += 8 * 86_400_000;
  const preview = await manager.reclaimPreview(workspace);
  assert.equal((await manager.reclaimConfirm(workspace, preview.token)).deletedSnapshots, 1);
  assert.equal(readFileSync(object, 'utf8'), 'old', 'old object has only just become orphaned');
  now -= 86_400_000;
  const rollback = await manager.reclaimPreview(workspace);
  await manager.reclaimConfirm(workspace, rollback.token);
  const ledger = join(root, 'profile', 'snapshots', 'objects', 'orphans.json');
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).orphans[hash], now);
  writeFileSync(ledger, '{broken');
  now += 9 * 86_400_000;
  const damaged = await manager.reclaimPreview(workspace);
  await manager.reclaimConfirm(workspace, damaged.token);
  assert.equal(readFileSync(object, 'utf8'), 'old');
  assert.ok(
    readdirSync(join(root, 'profile', 'snapshots', 'objects')).some((name) =>
      name.startsWith('orphans.json.corrupt-'),
    ),
  );
});

test('reclaim preview counts more than 500 SQLite snapshot records and keeps current baseline', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-snap-many-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  const manager = new WorkspaceSnapshotManager(
    profile.appState,
    join(root, 'profile', 'snapshots'),
    undefined,
    () => 10 * 86_400_000,
  );
  const { workspaceId } = await manager.capture(workspace);
  for (let i = 0; i < 501; i++) {
    await profile.appState.snapshotStore({
      workspaceId,
      snapshotId: i.toString(16).padStart(64, '0'),
      parentId: null,
      trigger: 'manual',
      label: '',
      fileCount: 0,
      totalBytes: 0,
      createdAt: i + 1,
      cache: [],
    });
  }
  const preview = await manager.reclaimPreview(workspace);
  assert.equal(preview.snapshotCount, 501);
});

test('reclaim token is scoped to its workspace and survives a wrong-workspace attempt', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-snap-token-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = join(root, 'a'),
    b = join(root, 'b');
  mkdirSync(a);
  mkdirSync(b);
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  const manager = new WorkspaceSnapshotManager(profile.appState, join(root, 'profile', 'snapshots'));
  await manager.capture(a);
  await manager.capture(b);
  const preview = await manager.reclaimPreview(a);
  await assert.rejects(manager.reclaimConfirm(b, preview.token), /reclaim_preview_expired/);
  assert.equal((await manager.reclaimConfirm(a, preview.token)).deletedSnapshots, 0);
});

test('R5 full restore activates v0 durably, partial restore preserves the baseline, undo protects history', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-r5-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'empty');
  mkdirSync(cwd);
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  const manager = () => new WorkspaceSnapshotManager(profile.appState, join(root, 'profile', 'snapshots'));
  const m = manager();
  const v0 = (await m.capture(cwd)).snapshot.snapshotId;
  writeFileSync(join(cwd, 'a'), 'A');
  const v1 = (await m.capture(cwd)).snapshot.snapshotId;
  writeFileSync(join(cwd, 'b'), 'B');
  const undo = (await m.restoreSnapshot(cwd, v0)).backupSnapshotId;
  assert.deepEqual(readdirSync(cwd), ['b']);
  assert.equal((await manager().status(cwd)).baseSnapshotId, v0);
  const history = (await m.list(cwd)).snapshots;
  assert.equal(history.length, 3);
  assert.equal(history.find((r) => r.snapshotId === undo).trigger, 'pre-restore');
  await m.restoreSnapshot(cwd, undo);
  assert.deepEqual(await m.status(cwd), { baseSnapshotId: undo, entries: [] });
  assert.equal(readFileSync(join(cwd, 'b'), 'utf8'), 'B');
  await m.restoreSnapshot(cwd, v1, ['b']);
  assert.equal((await m.status(cwd)).baseSnapshotId, undo);
  assert.equal((await m.capture(cwd)).created, false);
  assert.deepEqual(await m.status(cwd), { baseSnapshotId: v1, entries: [] });
});

test('Office locks at any depth survive rollback and never appear in status, diff or manifests', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-office-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'empty');
  mkdirSync(join(cwd, 'sub', 'deep'), { recursive: true });
  const profile = await openProfile(join(root, 'profile'));
  t.after(() => profile.close());
  const m = new WorkspaceSnapshotManager(profile.appState, join(root, 'profile', 'snapshots'));
  const v0 = (await m.capture(cwd)).snapshot.snapshotId;
  const paths = ['~$word.docx', 'sub/~$book.xlsx', 'sub/deep/~$deck.pptx', '~$lock'];
  for (const path of paths) writeFileSync(join(cwd, path), 'lock');
  assert.deepEqual((await m.status(cwd)).entries, []);
  writeFileSync(join(cwd, 'sub/deep/file.txt'), 'A');
  const v1 = await m.capture(cwd);
  assert.equal(v1.snapshot.fileCount, 1);
  assert.deepEqual(
    (await m.diffSnapshots(cwd, v0, v1.snapshot.snapshotId)).entries.map((e) => e.path),
    ['sub/deep/file.txt'],
  );
  await m.restoreSnapshot(cwd, v0);
  for (const path of paths) assert.equal(readFileSync(join(cwd, path), 'utf8'), 'lock');
  assert.deepEqual((await m.status(cwd)).entries, []);
});

for (const scenario of ['small-large', 'large-small', 'corrupt', 'nested', 'ignore-error'])
  test('review ' + scenario, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'review-')),
      cwd = join(root, 'project'),
      store = join(root, 'store');
    mkdirSync(cwd);
    const profile = await openProfile(join(root, 'profile'));
    t.after(async () => {
      await profile.close();
      rmSync(root, { recursive: true, force: true });
    });
    const m = new WorkspaceSnapshotManager(profile.appState, store),
      a = join(cwd, 'a'),
      b = join(cwd, 'b');
    if (scenario === 'nested') {
      mkdirSync(join(cwd, 'sub'));
      writeFileSync(join(cwd, '.gitignore'), '**/private.txt');
      writeFileSync(join(cwd, 'sub', '.ahaignore'), 'hidden*');
      for (const f of ['private.txt', 'sub/private.txt', 'sub/hidden.txt'])
        writeFileSync(join(cwd, f), 'private');
      assert.equal((await m.capture(cwd)).snapshot.fileCount, 2);
      return;
    }
    if (scenario === 'ignore-error') {
      mkdirSync(join(cwd, '.gitignore'));
      await assert.rejects(m.capture(cwd));
      return;
    }
    const large = Buffer.alloc(32 * 1024 * 1024 + 1);
    writeFileSync(a, 'first');
    writeFileSync(b, scenario === 'large-small' ? large : 'old');
    const id = (await m.capture(cwd)).snapshot.snapshotId;
    writeFileSync(a, 'changed');
    writeFileSync(b, scenario === 'small-large' ? large : 'changed');
    if (scenario === 'corrupt') {
      const h = (await m.openSnapshotFiles(cwd, id)).entries.b.sha256;
      const obj = join(store, 'objects', 'sha256', h.slice(0, 2), h);
      unlinkSync(obj);
      writeFileSync(obj, 'bad');
    }
    await assert.rejects(m.restoreSnapshot(cwd, id));
    assert.equal(readFileSync(a, 'utf8'), 'changed');
  });

test('untracked path collision blocks full and partial restore before writing', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'collision-')),
    root = join(dir, 'project');
  mkdirSync(root);
  const profile = await openProfile(join(dir, 'profile'));
  t.after(async () => {
    await profile.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const m = new WorkspaceSnapshotManager(profile.appState, join(dir, 'store'));
  const x = join(root, 'x');
  writeFileSync(x, 'target');
  const id = (await m.capture(root)).snapshot.snapshotId;
  unlinkSync(x);
  await m.capture(root);
  writeFileSync(x, 'new');
  await assert.rejects(m.restoreSnapshot(root, id), /untracked_conflict/);
  await assert.rejects(m.restoreSnapshot(root, id, ['x']), /untracked_conflict/);
  assert.equal(readFileSync(x, 'utf8'), 'new');
});

for (const mode of ['target-ignore', 'partial', 'undo-conflict', 'same-stat'])
  test('restore safety ' + mode, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'restore-')),
      root = join(dir, 'workspace'),
      a = join(root, 'a'),
      b = join(root, 'b'),
      i = join(root, '.gitignore');
    mkdirSync(root);
    const p = await openProfile(join(dir, 'profile')),
      m = new WorkspaceSnapshotManager(p.appState, join(dir, 'store'));
    t.after(async () => {
      await p.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const capture = async () => (await m.capture(root)).snapshot.snapshotId;
    const { utimesSync } = await import('node:fs');
    writeFileSync(a, 'AAA');
    utimesSync(a, 1700000000, 1700000000);
    if (mode === 'target-ignore') writeFileSync(i, 'a\n');
    const target = await capture();
    if (mode === 'same-stat') {
      writeFileSync(a, 'BBB');
      utimesSync(a, 1700000000, 1700000000);
      assert.equal((await m.status(root, target)).entries.length, 1);
      assert.equal(await m.matchesWorking(root, target), false);
      assert.notEqual((await m.capture(root)).snapshot.snapshotId, target);
      assert.notEqual((await m.capture(root, { trigger: 'pre-turn' })).snapshot.snapshotId, target);
      return;
    }
    if (mode === 'target-ignore') {
      writeFileSync(i, '#\n');
      await capture();
      await assert.rejects(m.restoreSnapshot(root, target), /ignored/);
      assert.equal(readFileSync(a, 'utf8'), 'AAA');
      assert.equal(readFileSync(i, 'utf8'), '#\n');
      return;
    }
    unlinkSync(a);
    writeFileSync(b, 'before');
    await capture();
    const r = await m.restoreSnapshot(root, target, ['a']);
    writeFileSync(b, 'after');
    if (mode === 'undo-conflict') {
      writeFileSync(a, 'BBB');
      await assert.rejects(m.restoreSnapshot(root, r.backupSnapshotId, undefined, r.undoToken), /conflict/);
      assert.equal(readFileSync(a, 'utf8'), 'BBB');
    } else {
      const undo = await m.restoreSnapshot(root, r.backupSnapshotId, undefined, r.undoToken);
      assert.equal(undo.deletedFiles, 1);
      assert.deepEqual(readdirSync(root), ['b']);
    }
    assert.equal(readFileSync(b, 'utf8'), 'after');
  });

for (const action of ['undo', 'rollback'])
  test('protection version distinguishes ' + action, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'action-')),
      cwd = join(dir, 'project');
    mkdirSync(cwd);
    const profile = await openProfile(join(dir, 'profile'));
    t.after(async () => {
      await profile.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const m = new WorkspaceSnapshotManager(profile.appState, join(dir, 'store'));
    const a = join(cwd, 'a'),
      b = join(cwd, 'b');
    writeFileSync(a, 'old');
    writeFileSync(b, 'original');
    const baseline = (await m.capture(cwd)).snapshot.snapshotId;
    writeFileSync(a, 'edited');
    const result = await m.restoreSnapshot(cwd, baseline, ['a']);
    writeFileSync(b, 'later');
    await assert.rejects(m.restoreSnapshot(cwd, result.backupSnapshotId, undefined, 'stale'), /expired/);
    assert.equal(readFileSync(a, 'utf8'), 'old');
    await m.restoreSnapshot(
      cwd,
      result.backupSnapshotId,
      undefined,
      action === 'undo' ? result.undoToken : undefined,
    );
    assert.equal(readFileSync(a, 'utf8'), 'edited');
    assert.equal(readFileSync(b, 'utf8'), action === 'undo' ? 'later' : 'original');
    assert.equal(
      (await m.status(cwd)).baseSnapshotId,
      action === 'undo' ? baseline : result.backupSnapshotId,
    );
    await assert.rejects(
      m.restoreSnapshot(cwd, result.backupSnapshotId, undefined, result.undoToken),
      /expired/,
    );
  });

async function scopedFixture(t) {
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'scope-')),
    repo = join(dir, 'repo'),
    cwd = join(repo, 'group', 'project');
  mkdirSync(cwd, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo });
  git('init', '-q');
  const p = await openProfile(join(dir, 'profile'));
  t.after(async () => {
    await p.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const m = new WorkspaceSnapshotManager(p.appState, join(dir, 'store'));
  const capture = async () => (await m.capture(cwd)).snapshot.snapshotId;
  return {
    repo,
    cwd,
    m,
    git,
    capture,
    entries: async () => Object.keys((await m.openSnapshotFiles(cwd, await capture())).entries),
  };
}
test('ancestor filters are rebased and changed inheritance cannot authorize deletion', async (t) => {
  const { repo, cwd, m, capture, entries } = await scopedFixture(t);
  writeFileSync(join(repo, '.gitignore'), '/group/project/private.dat\n');
  writeFileSync(join(repo, 'group', '.ahaignore'), 'project/hide.dat\n');
  writeFileSync(join(repo, 'sibling'), 'outside');
  for (const name of ['private.dat', 'hide.dat', 'visible']) writeFileSync(join(cwd, name), 'data');
  assert.deepEqual(await entries(), ['visible']);
  const old = await capture();
  writeFileSync(join(repo, '.gitignore'), '#\n');
  await capture();
  await assert.rejects(m.restoreSnapshot(cwd, old), /unknown_ignore_rules/);
  assert.equal(readFileSync(join(cwd, 'private.dat'), 'utf8'), 'data');
  const { symlinkSync } = await import('node:fs');
  unlinkSync(join(repo, '.gitignore'));
  symlinkSync('sibling', join(repo, '.gitignore'));
  await assert.rejects(capture(), /ignore/);
});
for (const mode of ['true', 'false', 'unknown'])
  test('git ignorecase classes ' + mode, async (t) => {
    const { git, cwd, entries, repo } = await scopedFixture(t);
    if (mode === 'unknown') rmSync(join(repo, '.git'), { recursive: true });
    else git('config', 'core.ignorecase', mode);
    writeFileSync(join(cwd, '.gitignore'), '[!A]\n[A-Z].pos\n[^A-Z].neg\n/nested/**/[!A].txt\n');
    mkdirSync(join(cwd, 'nested', 'deep'), { recursive: true });
    writeFileSync(join(cwd, 'nested', 'deep', 'a.txt'), 'data');
    for (const name of ['a', 'x.pos', 'x.neg']) writeFileSync(join(cwd, name), 'data');
    assert.deepEqual(await entries(), [
      '.gitignore',
      ...(mode === 'true' ? ['x.neg'] : mode === 'false' ? ['x.pos'] : []),
    ]);
  });
test('same-stat rule changes bind parsed bytes to the recoverable object', async (t) => {
  const { utimesSync } = await import('node:fs');
  const { m, cwd, capture } = await scopedFixture(t);
  const path = join(cwd, '.gitignore');
  const put = (x) => {
    writeFileSync(path, x);
    utimesSync(path, 1700000000, 1700000000);
  };
  writeFileSync(join(cwd, 'a'), 'file');
  put('#\n');
  await capture();
  put('a\n');
  const old = await capture();
  assert.equal(await m.matchesWorking(cwd, old), true);
  put('#\n');
  await capture();
  await assert.rejects(m.restoreSnapshot(cwd, old), /ignored_path/);
  assert.equal(readFileSync(join(cwd, 'a'), 'utf8'), 'file');
});

test('v1 missing path cannot authorize deletion even with a valid legacy digest', async (t) => {
  const { createHash } = await import('node:crypto');
  const { m, cwd, capture } = await scopedFixture(t);
  const first = await m.capture(cwd);
  const old = { rulesVersion: 1, entries: {}, skippedLarge: [] };
  const id = createHash('sha256')
    .update(JSON.stringify([1, {}, []]))
    .digest('hex');
  writeFileSync(m.manifestPath(first.workspaceId, id), JSON.stringify(old));
  writeFileSync(join(cwd, 'a'), 'protected');
  await capture();
  await assert.rejects(m.restoreSnapshot(cwd, id), /unknown_ignore_rules/);
  assert.equal(readFileSync(join(cwd, 'a'), 'utf8'), 'protected');
});

for (const mode of ['true', 'false'])
  test('class literal, ranges and negation agree with Git ' + mode, async (t) => {
    const { git, cwd, entries } = await scopedFixture(t);
    git('config', 'core.ignorecase', mode);
    const patterns = [
      '[A]',
      '[a]',
      '[!A]',
      '[!a]',
      '[A-Z]',
      '[a-z]',
      '[^A-Z]',
      '[^a-z]',
      '[Aa]',
      '[!Aa]',
      '[A-Dz]',
      '[!A-Dz]',
      'a',
      'A',
    ];
    const names = patterns.flatMap((_, i) => ['a', 'X', 'z'].map((letter) => letter + '.' + i));
    writeFileSync(join(cwd, '.gitignore'), patterns.map((p, i) => p + '.' + i).join('\n'));
    for (const name of names) writeFileSync(join(cwd, name), 'data');
    const ignored = new Set(
      git('check-ignore', '--', ...names.map((n) => 'group/project/' + n))
        .toString()
        .trim()
        .split('\n')
        .map((p) => p.split('/').at(-1)),
    );
    assert.deepEqual(
      (await entries()).sort(),
      ['.gitignore', ...names.filter((n) => !ignored.has(n))].sort(),
    );
  });

for (const name of ['.GITIGNORE', '.AHAIGNORE', '.gitignore', '.ahaignore'])
  for (const partial of [false, true])
    test('actual nested rule binding ' + name + ' partial=' + partial, async (t) => {
      const { utimesSync, existsSync } = await import('node:fs');
      const { m, cwd, capture } = await scopedFixture(t);
      const nested = join(cwd, 'nested');
      mkdirSync(nested);
      const file = join(nested, 'a'),
        rule = join(nested, name);
      const put = (s) => {
        writeFileSync(rule, s);
        utimesSync(rule, 1700000000, 1700000000);
      };
      writeFileSync(file, 'protected');
      put('#\n');
      await capture();
      put('a\n');
      const target = await capture();
      const manifest = await m.openSnapshotFiles(cwd, target);
      const active = existsSync(join(nested, name.toLowerCase()));
      assert.equal(Object.hasOwn(manifest.entries, 'nested/a'), !active);
      assert.equal(await m.matchesWorking(cwd, target), true);
      put('#\n');
      await capture();
      if (active) {
        await assert.rejects(
          m.restoreSnapshot(cwd, target, partial ? ['nested/a'] : undefined),
          /ignored|unknown_ignore/,
        );
        assert.equal(readFileSync(rule, 'utf8'), '#\n');
      } else await m.restoreSnapshot(cwd, target, partial ? ['nested/a'] : undefined);
      assert.equal(readFileSync(file, 'utf8'), 'protected');
    });
test('legacy v2 with ambiguous uppercase rule cannot delete tracked files', async (t) => {
  const { createHash } = await import('node:crypto');
  const { m, cwd, capture } = await scopedFixture(t);
  const first = await m.capture(cwd);
  const manifest = JSON.parse(readFileSync(m.manifestPath(first.workspaceId, first.snapshot.snapshotId)));
  const old = { rulesVersion: 2, ruleProof: manifest.ruleProof, entries: {}, skippedLarge: [] };
  const id = createHash('sha256')
    .update(JSON.stringify([2, old.ruleProof, {}, []]))
    .digest('hex');
  writeFileSync(m.manifestPath(first.workspaceId, id), JSON.stringify(old));
  writeFileSync(join(cwd, 'a'), 'protected');
  await capture();
  await assert.rejects(m.restoreSnapshot(cwd, id, ['a']), /unknown_ignore_rules/);
  assert.equal(readFileSync(join(cwd, 'a'), 'utf8'), 'protected');
});
for (const mode of ['true', 'false'])
  for (const parent of [true, false])
    test('UTF-8 git byte wildcards ' + mode + ' ancestor=' + parent, async (t) => {
      const { m, cwd, git, repo } = await scopedFixture(t);
      git('config', 'core.ignorecase', mode);
      const patterns = ['???.dat', '??.txt', '???.comb', '????.emoji'];
      writeFileSync(
        join(parent ? repo : cwd, '.gitignore'),
        patterns.map((p) => (parent ? 'group/project/' : '') + p).join('\n'),
      );
      const names = ['图.dat', 'é.txt', 'abc.dat', 'e\u0301.comb', '🌳.emoji'];
      for (const file of names) writeFileSync(join(cwd, file), 'synthetic');
      const ignored = git(
        '-c',
        'core.precomposeunicode=false',
        '-c',
        'core.quotePath=false',
        'check-ignore',
        '--',
        ...names.map((n) => 'group/project/' + n),
      )
        .toString()
        .trim()
        .split('\n');
      assert.equal(ignored.length, names.length);
      const v = (await m.capture(cwd, { trigger: 'pre-turn' })).snapshot.snapshotId;
      assert.deepEqual(
        Object.keys((await m.openSnapshotFiles(cwd, v)).entries),
        parent ? [] : ['.gitignore'],
      );
    });

test('case-sensitive directory treats uppercase names as ordinary, insensitive binds actual entry and detects replacement', async (t) => {
  const { build } = await import('esbuild');
  const { workspaceIgnore } = await import('../dist-electron/snapshots/ignore-rules.js');
  const { realpathSync, renameSync } = await import('node:fs');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rule-alias-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, '.GITIGNORE'), 'a\n');
  for (const sensitive of [true, false]) {
    const output = await build({
      entryPoints: ['electron/snapshots/ignore-rules.ts'],
      write: false,
      bundle: true,
      format: 'esm',
      platform: 'node',
      plugins: [
        {
          name: 'case-lookup',
          setup(b) {
            b.onResolve({ filter: /^node:fs\/promises$/ }, (args) =>
              args.namespace === 'case'
                ? { path: args.path, external: true }
                : { path: 'fs', namespace: 'case' },
            );
            b.onResolve({ filter: /git-exec\.js$/ }, () => ({ path: 'git', namespace: 'case' }));
            b.onLoad({ filter: /.*/, namespace: 'case' }, (args) => ({
              contents:
                args.path === 'git'
                  ? 'export const runGitCommand=()=>{throw Error()}'
                  : `
 import * as fs from 'node:fs/promises';
 export const {open,realpath,readdir}=fs;
 export const lstat=(p,...args)=>fs.lstat(p.endsWith('.gitignore')?p.replace(/\\.gitignore$/,"${sensitive ? '.absent' : '.GITIGNORE'}"):p,...args);
 `,
            }));
          },
        },
      ],
    });
    const { workspaceIgnore: lookup } = await import(
      'data:text/javascript;base64,' + Buffer.from(output.outputFiles[0].contents).toString('base64')
    );
    const ignore = await lookup(root);
    assert.equal(await ignore('a', false), !sensitive);
    assert.equal(ignore.rulePaths.get('.gitignore'), sensitive ? undefined : '.GITIGNORE');
    if (!sensitive) {
      writeFileSync(join(root, 'replacement'), 'a\n');
      renameSync(join(root, 'replacement'), join(root, '.GITIGNORE'));
      await assert.rejects(ignore.verify(), /changed/);
    }
  }
  const real = await workspaceIgnore(root);
  await real.verify();
});

test('first protection record never becomes an implicit active baseline, including after reopening', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'baseline-')),
    cwd = join(dir, 'workspace');
  mkdirSync(cwd);
  let p = await openProfile(join(dir, 'profile'));
  t.after(async () => {
    await p.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const m = new WorkspaceSnapshotManager(p.appState, join(dir, 'store'));
  writeFileSync(join(cwd, 'new.txt'), 'added');
  const initial = await m.status(cwd);
  assert.equal(initial.baseSnapshotId, null);
  const record = await m.capture(cwd, { trigger: 'pre-turn', activate: false });
  assert.deepEqual(await m.status(cwd), initial);
  assert.equal((await m.list(cwd)).snapshots.length, 1);
  await p.close();
  p = await openProfile(join(dir, 'profile'));
  const reopened = new WorkspaceSnapshotManager(p.appState, join(dir, 'store'));
  assert.deepEqual(await reopened.status(cwd), initial);
  assert.equal((await reopened.capture(cwd)).snapshot.snapshotId, record.snapshot.snapshotId);
  assert.equal((await reopened.status(cwd)).baseSnapshotId, record.snapshot.snapshotId);
});
