// PR 7C: sync_base Git core. The pre-check is read-only; only a clean merge touches the worktree,
// a conflict leaves every byte as it was, and a resolved conflict keeps the Worker's version.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';

import { applyWorkerBaseSync, previewWorkerBaseSync } from '../dist-electron/orchestration/worker-base-sync.js';
import { captureWorkerSnapshotOid } from '../dist-electron/orchestration/worker-git-integration.js';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
const commitAll = (cwd, message) => {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Aha', '-c', 'user.email=aha@example.invalid', 'commit', '--quiet', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
};

function setup(t, objectFormat = 'sha1') {
  const dir = mkdtempSync(join(tmpdir(), 'aha-sync-base-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = join(dir, 'repo');
  execFileSync('git', ['init', '--quiet', '-b', 'main', `--object-format=${objectFormat}`, repo], { windowsHide: true });
  git(repo, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(repo, 'b.txt'), 'base b\n');
  writeFileSync(join(repo, '.gitignore'), 'local.env\n');
  const base = commitAll(repo, 'init');
  const wt = join(dir, 'wt');
  git(repo, 'worktree', 'add', '--quiet', '-b', 'aha/worker/w1', wt, 'main');
  return { dir, repo, wt, base };
}

/** Every file under the worktree (Git metadata excluded) with its bytes, plus HEAD and status. */
function fingerprint(wt) {
  const files = {};
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === '.git') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else files[relative(wt, full).replace(/\\/g, '/')] = readFileSync(full).toString('base64');
    }
  };
  walk(wt);
  return { files, head: git(wt, 'rev-parse', 'HEAD'), status: git(wt, 'status', '--porcelain=v1', '--untracked-files=all') };
}

async function preview(wt, targetCommit, priorConflict) {
  const snap = await captureWorkerSnapshotOid(wt);
  return previewWorkerBaseSync({ worktreePath: wt, headCommit: snap.headCommit, snapshotOid: snap.snapshotOid, targetCommit, priorConflict });
}

test('clean sync moves HEAD to the target and keeps the Worker changes uncommitted on top', async (t) => {
  const { repo, wt } = setup(t);
  writeFileSync(join(wt, 'a.txt'), 'one\ntwo (worker)\nthree\n');
  writeFileSync(join(wt, 'new.txt'), 'worker file\n');
  writeFileSync(join(repo, 'b.txt'), 'target b\n');
  const target = commitAll(repo, 'target moves');

  const before = await captureWorkerSnapshotOid(wt);
  const result = await preview(wt, target);
  assert.equal(result.status, 'clean');
  assert.deepEqual(result.changedFiles, ['b.txt']);
  assert.deepEqual(fingerprint(wt).files['b.txt'], Buffer.from('base b\n').toString('base64'), 'the pre-check writes nothing');

  const applied = await applyWorkerBaseSync(wt, result);
  assert.notEqual(applied.snapshotOid, before.snapshotOid, 'the snapshot moved');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), target);
  assert.equal(git(wt, 'rev-parse', 'refs/heads/aha/worker/w1'), target, 'the Worker branch follows');
  assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'one\ntwo (worker)\nthree\n');
  assert.equal(readFileSync(join(wt, 'b.txt'), 'utf8'), 'target b\n');
  assert.equal(readFileSync(join(wt, 'new.txt'), 'utf8'), 'worker file\n');
  const status = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: wt, encoding: 'utf8', windowsHide: true })
    .split(/\r?\n/).filter(Boolean).sort();
  assert.deepEqual(status, [' M a.txt', '?? new.txt'], 'changes stay uncommitted, nothing staged');
  assert.equal(git(wt, 'rev-parse', `${applied.snapshotOid}^{tree}`), result.mergedTreeOid);

  assert.equal((await preview(wt, target)).status, 'up_to_date', 'a second sync is a no-op');
});

test('a conflict leaves the worktree byte for byte unchanged and lists the files', async (t) => {
  const { repo, wt } = setup(t);
  writeFileSync(join(wt, 'a.txt'), 'one\ntwo (worker)\nthree\n');
  writeFileSync(join(wt, 'untracked.txt'), 'keep me\n');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo (target)\nthree\n');
  writeFileSync(join(repo, 'b.txt'), 'target b\n');
  const target = commitAll(repo, 'target conflicts');

  const before = fingerprint(wt);
  const result = await preview(wt, target);
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.conflictFiles, ['a.txt']);
  assert.equal(result.mergedTreeOid, null);
  await assert.rejects(applyWorkerBaseSync(wt, result), /Only a clean sync preview/);
  assert.deepEqual(fingerprint(wt), before, 'no conflict markers, no half merge, HEAD unchanged');
  assert.equal(existsSync(join(wt, 'a.txt.orig')), false);
});

test('a resolved conflict keeps the Worker version of those files and still merges the rest', async (t) => {
  const { repo, wt } = setup(t);
  writeFileSync(join(wt, 'a.txt'), 'one\ntwo (worker)\nthree\n');
  writeFileSync(join(repo, 'a.txt'), 'one\ntwo (target)\nthree\n');
  const target = commitAll(repo, 'target conflicts');
  const first = await preview(wt, target);
  assert.equal(first.status, 'conflict');
  const prior = { targetCommit: target, snapshotOid: first.snapshotOid, files: first.conflictFiles };

  // Untouched since the conflict: reported again, nothing applied.
  const untouched = await preview(wt, target, prior);
  assert.equal(untouched.status, 'conflict');
  assert.deepEqual(untouched.unresolvedFiles, ['a.txt']);

  // The Worker ports the target change into its version; meanwhile the target moves elsewhere.
  writeFileSync(join(wt, 'a.txt'), 'one\ntwo (target + worker)\nthree\n');
  writeFileSync(join(repo, 'b.txt'), 'later target b\n');
  const later = commitAll(repo, 'target moves again');
  const resolved = await preview(wt, later, prior);
  assert.equal(resolved.status, 'clean', resolved.reason);
  assert.deepEqual(resolved.resolvedFiles, ['a.txt']);
  await applyWorkerBaseSync(wt, resolved);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), later);
  assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'one\ntwo (target + worker)\nthree\n');
  assert.equal(readFileSync(join(wt, 'b.txt'), 'utf8'), 'later target b\n');
  assert.equal(git(wt, 'diff', '--name-only', 'HEAD'), 'a.txt', 'only the Worker change remains on top of the base');
});

test('incoming tracked files never overwrite ignored local files', async (t) => {
  const { repo, wt } = setup(t);
  writeFileSync(join(wt, 'local.env'), 'SECRET=worker\n');
  writeFileSync(join(repo, 'local.env'), 'TRACKED=1\n');
  git(repo, 'add', '-f', 'local.env');
  const target = commitAll(repo, 'track local.env');
  const before = fingerprint(wt);
  const result = await preview(wt, target);
  assert.equal(result.status, 'conflict');
  assert.deepEqual(result.ignoredCollisionFiles, ['local.env']);
  assert.deepEqual(fingerprint(wt), before);
});

test('apply refuses when the worktree changed after the pre-check', async (t) => {
  const { repo, wt } = setup(t);
  writeFileSync(join(repo, 'b.txt'), 'target b\n');
  const target = commitAll(repo, 'target');
  const result = await preview(wt, target);
  assert.equal(result.status, 'clean');
  writeFileSync(join(wt, 'late.txt'), 'written after the check\n');
  await assert.rejects(applyWorkerBaseSync(wt, result), (error) => error.data?.code === 'worktree_still_changing');
  assert.equal(git(wt, 'rev-parse', 'HEAD'), result.headCommit);
  assert.ok(existsSync(join(wt, 'late.txt')));
});

test('sync works in a SHA-256 repository (64-hex object ids)', async (t) => {
  const { repo, wt } = setup(t, 'sha256');
  writeFileSync(join(wt, 'a.txt'), 'one\ntwo (worker)\nthree\n');
  writeFileSync(join(repo, 'b.txt'), 'target b\n');
  const target = commitAll(repo, 'target');
  assert.match(target, /^[0-9a-f]{64}$/);
  const result = await preview(wt, target);
  assert.equal(result.status, 'clean');
  const applied = await applyWorkerBaseSync(wt, result);
  assert.match(applied.snapshotOid, /^[0-9a-f]{64}$/);
  assert.equal(git(wt, 'rev-parse', 'HEAD'), target);
});
