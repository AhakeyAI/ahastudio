import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { captureWorktreeBaseline, controlledGitCommit } from '../dist-electron/git/git-controlled-commit.js';
import { compareBranches, overlapHints, resolveRemoteDefaultBranch } from '../dist-electron/git/git-compare.js';
import {
  abortIntegrationMerge, classifyMergeTree, continueIntegrationMerge, finalizeIntegrationTarget,
  isPreviewCurrent, mergeIntoIntegration, prepareIntegrationWorktree, previewGitMerge,
} from '../dist-electron/git/git-merge.js';
import { evaluateWorktreeCleanup, executeSafeCleanup, proveBranchContainedByTarget } from '../dist-electron/git/git-merge-proof.js';
import { cleanupAgentWorktree, evaluateAgentWorktreeCleanup } from '../dist-electron/agent-runtime/worktree.js';

const run = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const tryRun = (cwd, ...args) => { try { return run(cwd, ...args); } catch { return null; } };

function fixture(t) {
  // Git reports physical paths. macOS tmpdir() may use the /var alias for /private/var.
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'aha git m2 ')));
  // rmSync does not follow links, so junction targets outside the worktrees survive.
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args) => run(repo, ...args);
  git('init', '-b', 'main');
  git('config', 'user.name', 'M2');
  git('config', 'user.email', 'm2@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n*.local\n');
  writeFileSync(join(repo, 'shared.txt'), 'line1\nline2\nline3\n');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git('add', '-A');
  git('commit', '-m', 'init');
  const remote = join(base, 'remote.git');
  git('init', '--bare', '-b', 'main', remote);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', '-u', 'origin', 'main');
  const head = (cwd = repo, ref = 'HEAD') => run(cwd, 'rev-parse', ref);
  const worktree = (name, branch, start = 'main') => {
    const path = join(base, 'wt', name);
    git('worktree', 'add', '-q', '-b', branch, path, start);
    return path;
  };
  const commitFile = (cwd, file, content, message = 'edit ' + file) => {
    writeFileSync(join(cwd, file), content);
    run(cwd, 'add', '--', file);
    run(cwd, 'commit', '-q', '-m', message);
    return head(cwd);
  };
  return { base, repo, git, head, worktree, commitFile, remote };
}

const writer = () => true;
// Each scenario spawns hundreds of Git processes; on Windows that can pass the fast runner's 90s default.
test('controlled commit: explicit paths, baseline, hooks and post-verification', { timeout: 300_000 }, async t => {
  const { repo, worktree, head } = fixture(t);
  const wt = worktree('agent', 'aha/agent-1');
  writeFileSync(join(wt, 'preexisting.txt'), 'user work\n');
  writeFileSync(join(wt, 'mixed.txt'), 'user draft\n');
  writeFileSync(join(wt, 'setup.gen'), 'generated\n');
  const captured = await captureWorktreeBaseline({ worktreePath: wt, setupArtifacts: ['setup.gen'] });
  assert.ok(captured.ok, captured.error);
  const baseline = captured.baseline;
  assert.equal(baseline.branch, 'aha/agent-1');
  assert.equal(baseline.headOid, head(wt));
  assert.ok(baseline.entries['preexisting.txt'] && baseline.entries['setup.gen']);

  const start = head(wt);
  writeFileSync(join(wt, 'feature.txt'), 'agent output\n');
  writeFileSync(join(wt, 'shared.txt'), 'line1\nagent\nline3\n');
  writeFileSync(join(wt, 'mixed.txt'), 'user draft\nagent addition\n');
  const commit = extra => controlledGitCommit({
    worktreePath: wt, baseline, expectedBranch: 'aha/agent-1', expectedHeadOid: head(wt), paths: ['feature.txt'], message: 'feat: x', assertWriter: writer, ...extra,
  });

  for (const [paths, code] of [
    [[], 'invalid_input'], [['../repo/shared.txt'], 'path_escape'], [['.git/config'], 'path_escape'], [['sub/.git/HEAD'], 'path_escape'],
    [['-A'], 'invalid_input'], [['.env'], 'sensitive_path'], [['config/.env.production'], 'sensitive_path'], [['keys/id_rsa'], 'sensitive_path'],
    [['certs/server.pem'], 'sensitive_path'], [['.npmrc'], 'sensitive_path'],
  ]) assert.equal((await commit({ paths })).code, code, JSON.stringify(paths));
  assert.equal((await commit({ amend: true })).code, 'invalid_input');
  assert.equal((await commit({ noVerify: true })).code, 'invalid_input');
  assert.equal((await commit({ gitArgs: ['--no-verify'] })).code, 'invalid_input');
  assert.equal((await commit({ message: '  ' })).code, 'invalid_input');
  assert.equal((await commit({ assertWriter: () => false })).code, 'not_writer');
  assert.equal((await commit({ assertWriter: () => { throw new Error('x'); } })).code, 'not_writer');
  assert.equal((await commit({ expectedHeadOid: 'f'.repeat(40) })).code, 'head_mismatch');
  assert.equal((await commit({ expectedBranch: 'main' })).code, 'branch_mismatch');
  assert.equal((await commit({ paths: ['preexisting.txt'] })).code, 'preexisting_change');
  assert.equal((await commit({ paths: ['mixed.txt'] })).code, 'mixed_edit');
  assert.equal((await commit({ paths: ['setup.gen'] })).code, 'setup_artifact');
  assert.equal((await commit({ paths: ['README.md'] })).code, 'no_changes');
  writeFileSync(join(wt, 'leak.txt'), 'token = "ghp_' + 'a'.repeat(36) + '"\n');
  assert.equal((await commit({ paths: ['leak.txt'] })).code, 'secret_content');
  rmSync(join(wt, 'leak.txt'));
  if (process.platform === 'win32') assert.equal((await commit({ paths: ['FEATURE.txt'] })).code, 'path_escape');
  assert.equal(head(wt), start);
  assert.equal(run(wt, 'diff', '--cached', '--name-only'), '');

  // External edit after the caller reviewed the content.
  const reviewed = run(wt, 'hash-object', '--no-filters', 'feature.txt');
  writeFileSync(join(wt, 'feature.txt'), 'agent output\nexternal edit\n');
  assert.equal((await commit({ expectedBlobs: { 'feature.txt': reviewed } })).code, 'content_changed');
  writeFileSync(join(wt, 'feature.txt'), 'agent output\n');

  // Unrelated pre-staged entry: refused without touching the index.
  writeFileSync(join(wt, 'user-staged.txt'), 'staged by the person\n');
  run(wt, 'add', '--', 'user-staged.txt');
  const unrelated = await commit({});
  assert.equal(unrelated.code, 'unrelated_staged');
  assert.deepEqual(unrelated.paths, ['user-staged.txt']);
  assert.equal(run(wt, 'diff', '--cached', '--name-only'), 'user-staged.txt');
  run(wt, 'reset', '-q', '--', 'user-staged.txt');
  rmSync(join(wt, 'user-staged.txt'));

  // Partial staging cannot be isolated.
  run(wt, 'add', '--', 'shared.txt');
  writeFileSync(join(wt, 'shared.txt'), 'line1\nagent v2\nline3\n');
  assert.equal((await commit({ paths: ['shared.txt'] })).code, 'partial_staging');
  assert.equal(run(wt, 'diff', '--cached', '--name-only'), 'shared.txt');
  run(wt, 'add', '--', 'shared.txt');

  // Hook failure keeps edits and the staged set; nothing is reset.
  const hook = join(repo, '.git', 'hooks', 'pre-commit');
  writeFileSync(hook, '#!/bin/sh\necho blocked by hook >&2\nexit 1\n', { mode: 0o755 });
  const hooked = await commit({ paths: ['feature.txt', 'shared.txt'] });
  assert.equal(hooked.code, 'hook_failed', hooked.error);
  assert.equal(hooked.stagedPreserved, true);
  assert.equal(head(wt), start);
  assert.equal(readFileSync(join(wt, 'feature.txt'), 'utf8'), 'agent output\n');
  assert.deepEqual(run(wt, 'diff', '--cached', '--name-only').split('\n').sort(), ['feature.txt', 'shared.txt']);
  rmSync(hook);

  const done = await commit({ paths: ['feature.txt', 'shared.txt'], expectedBlobs: {
    'feature.txt': run(wt, 'hash-object', '--no-filters', 'feature.txt'), 'shared.txt': run(wt, 'hash-object', '--no-filters', 'shared.txt'),
  } });
  assert.ok(done.ok, done.error);
  assert.equal(done.parentOid, start);
  assert.equal(done.commitOid, head(wt));
  assert.deepEqual([...done.files].sort(), ['feature.txt', 'shared.txt']);
  assert.equal(run(wt, 'show', '--no-patch', '--format=%s', 'HEAD'), 'feat: x');
  assert.match(run(wt, 'status', '--porcelain'), /preexisting\.txt/);

  rmSync(join(wt, 'README.md'));
  const removed = await commit({ paths: ['README.md'], message: 'chore: drop readme' });
  assert.ok(removed.ok, removed.error);
  assert.deepEqual(removed.files, ['README.md']);
});

test('compare, overlap hints and merge-tree preview with isolated objects', { timeout: 300_000 }, async t => {
  const { repo, git, head, commitFile } = fixture(t);
  const base = head();
  git('branch', 'ff', base);
  git('branch', 'clean', base);
  git('branch', 'conflict', base);
  git('checkout', '-q', 'ff');
  commitFile(repo, 'ff.txt', 'ff\n');
  git('checkout', '-q', 'clean');
  commitFile(repo, 'clean.txt', 'clean\n');
  commitFile(repo, 'shared.txt', 'line1\nline2\nline3\nclean tail\n');
  git('checkout', '-q', 'conflict');
  commitFile(repo, 'shared.txt', 'line1\nCONFLICT\nline3\n');
  git('checkout', '-q', 'main');
  git('branch', 'merged', 'HEAD');
  commitFile(repo, 'shared.txt', 'line1\nMAIN\nline3\n');
  git('checkout', '-q', '--orphan', 'orphan');
  git('rm', '-rfq', '.');
  commitFile(repo, 'orphan.txt', 'o\n');
  git('checkout', '-q', '-f', 'main');

  const cmp = await compareBranches({ cwd: repo, sourceRef: 'clean', targetRef: 'main' });
  assert.ok(cmp.ok, cmp.error);
  assert.equal(cmp.mergeBase, base);
  assert.equal(cmp.sourceOid.length, 40);
  assert.equal(cmp.uniqueCommits.length, 2);
  assert.deepEqual(cmp.outcomeFiles.map(f => f.path).sort(), ['clean.txt', 'shared.txt']);
  assert.equal(cmp.uncommitted, null);
  const hints = await overlapHints({ cwd: repo, targetRef: 'main', sourceRefs: ['clean', 'conflict', 'ff'] });
  assert.ok(hints.ok);
  assert.deepEqual(hints.overlaps, [{ path: 'shared.txt', sources: ['clean', 'conflict'] }]);
  assert.equal(await resolveRemoteDefaultBranch(repo, 'origin'), null);
  git('remote', 'set-head', 'origin', 'main');
  assert.equal(await resolveRemoteDefaultBranch(repo, 'origin'), 'main');

  const preview = (sourceRef, extra = {}) => previewGitMerge({ cwd: repo, sourceRef, targetRef: 'main', ...extra });
  assert.equal((await previewGitMerge({ cwd: repo, sourceRef: 'main', targetRef: 'merged' })).status, 'fast-forward');
  assert.equal((await preview('merged')).status, 'already-merged');
  assert.equal((await preview('orphan')).status, 'unrelated-histories');
  const clean = await preview('ff');
  assert.equal(clean.status, 'mergeable');
  const conflict = await preview('conflict');
  assert.equal(conflict.status, 'conflict');
  assert.deepEqual(conflict.conflictFiles, ['shared.txt']);
  assert.equal(conflict.binding.targetOid, head());
  assert.equal(conflict.binding.sourceOid, head(repo, 'conflict'));
  // The simulated merges' objects never reached the shared store.
  assert.ok(conflict.treeOid && clean.treeOid);
  assert.equal(tryRun(repo, 'cat-file', '-e', conflict.treeOid), null);
  assert.equal(tryRun(repo, 'cat-file', '-e', clean.treeOid), null);
  // Stale bindings are refused and invalidated.
  assert.equal((await preview('ff', { expectedTargetOid: base })).code, 'stale_oid');
  assert.equal(await isPreviewCurrent(repo, clean.binding), true);
  commitFile(repo, 'main2.txt', 'x\n');
  assert.equal(await isPreviewCurrent(repo, clean.binding), false);
  assert.equal((await preview('nope')).code, 'source_missing');
  assert.equal((await preview('--output=x')).code, 'source_missing');
  assert.equal((await preview('conflict', { timeoutMs: 1 })).status, 'unknown');

  // Strict classification: truncation, odd exit codes, or garbage are never "mergeable".
  const tree = 'a'.repeat(40);
  assert.equal(classifyMergeTree({ exitCode: 0, stdout: tree + '\0', truncated: true }).status, 'unknown');
  assert.equal(classifyMergeTree({ exitCode: 2, stdout: tree + '\0', truncated: false }).status, 'unknown');
  assert.equal(classifyMergeTree({ exitCode: 0, stdout: 'garbage', truncated: false }).status, 'unknown');
  assert.equal(classifyMergeTree({ exitCode: 1, stdout: tree + '\0\0', truncated: false }).status, 'unknown');
  assert.deepEqual(classifyMergeTree({ exitCode: 1, stdout: `${tree}\0a.txt\0b.txt\0\0msg`, truncated: false }).conflictFiles, ['a.txt', 'b.txt']);
});
test('integration worktree: prepare with dirty main, merge, conflict continue/abort, finalize guards', { timeout: 300_000 }, async t => {
  const { repo, git, head, commitFile, worktree } = fixture(t);
  const a = worktree('a', 'aha/a');
  const b = worktree('b', 'aha/b');
  const c = worktree('c', 'aha/c');
  const aOid = commitFile(a, 'a.txt', 'a\n');
  const bOid = commitFile(b, 'shared.txt', 'line1\nfrom b\nline3\n');
  const cOid = commitFile(c, 'shared.txt', 'line1\nfrom c\nline3\n');
  const target = head();
  git('branch', 'deliver', target);
  // The person's main checkout is dirty; nothing below may touch it.
  writeFileSync(join(repo, 'README.md'), '# repo\nperson edit\n');
  writeFileSync(join(repo, 'notes.txt'), 'untracked person file\n');

  const handle = { cwd: repo, integrationId: 'run-1' };
  const prepared = await prepareIntegrationWorktree({ ...handle, targetRef: 'main', targetOid: target });
  assert.ok(prepared.ok, prepared.error);
  assert.equal(prepared.status, 'created');
  assert.equal(prepared.branch, 'aha/integration/run-1');
  assert.equal(prepared.headOid, target);
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), '# repo\nperson edit\n');
  assert.equal((await prepareIntegrationWorktree({ ...handle, targetRef: 'main', targetOid: target })).status, 'recovered');
  assert.equal((await prepareIntegrationWorktree({ ...handle, targetRef: 'main', targetOid: target.slice(0, 12) })).status, 'invalid_input');
  assert.equal((await prepareIntegrationWorktree({ cwd: repo, integrationId: '../x', targetRef: 'main', targetOid: target })).status, 'invalid_input');
  const squatter = join(repo + '.aha-worktrees', 'integration-run-2');
  mkdirSync(squatter, { recursive: true });
  writeFileSync(join(squatter, 'mine.txt'), 'not yours\n');
  assert.equal((await prepareIntegrationWorktree({ cwd: repo, integrationId: 'run-2', targetRef: 'main', targetOid: target })).status, 'not_owned');
  assert.ok(existsSync(join(squatter, 'mine.txt')));
  // A worktree of ours without the ownership marker is refused too.
  const foreign = join(repo + '.aha-worktrees', 'foreign');
  git('worktree', 'add', '-q', '-b', 'aha/integration/run-3', foreign, 'main');
  assert.equal((await mergeIntoIntegration({ cwd: repo, integrationId: 'run-3', worktreePath: foreign, operationId: 'x', expectedHeadOid: target, sourceOid: aOid })).status, 'not_owned');

  const wt = prepared.worktreePath;
  const ff = await mergeIntoIntegration({ ...handle, operationId: 'op-a', expectedHeadOid: target, sourceOid: aOid, sourceRef: 'aha/a' });
  assert.equal(ff.status, 'fast-forward');
  assert.equal(ff.headOid, aOid);
  assert.equal((await mergeIntoIntegration({ ...handle, operationId: 'op-a', expectedHeadOid: aOid, sourceOid: aOid })).status, 'already-merged');
  assert.equal((await mergeIntoIntegration({ ...handle, operationId: 'op-b', expectedHeadOid: target, sourceOid: bOid })).status, 'head_mismatch');
  assert.equal((await mergeIntoIntegration({ ...handle, operationId: 'op-b', expectedHeadOid: aOid, sourceOid: bOid, sourceRef: 'aha/a' })).status, 'source_mismatch');
  const merged = await mergeIntoIntegration({ ...handle, operationId: 'op-b', expectedHeadOid: aOid, sourceOid: bOid, sourceRef: 'aha/b' });
  assert.equal(merged.status, 'merged');
  assert.deepEqual(run(wt, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1), [aOid, bOid]);

  const conflict = await mergeIntoIntegration({ ...handle, operationId: 'op-c', expectedHeadOid: merged.headOid, sourceOid: cOid });
  assert.equal(conflict.status, 'conflict');
  assert.deepEqual(conflict.conflictFiles, ['shared.txt']);
  assert.equal(conflict.mergeHeadOid, cOid);
  assert.equal(conflict.headOid, merged.headOid);
  assert.equal(conflict.worktreePath, wt);
  assert.equal(run(wt, 'rev-parse', 'MERGE_HEAD'), cOid);
  const cont = (extra = {}) => continueIntegrationMerge({ ...handle, operationId: 'op-c', expectedHeadOid: merged.headOid, expectedMergeHeadOid: cOid, resolvedFiles: ['shared.txt'], ...extra });
  assert.equal((await mergeIntoIntegration({ ...handle, operationId: 'op-d', expectedHeadOid: merged.headOid, sourceOid: aOid })).status, 'merge_in_progress');
  assert.equal((await cont({ expectedMergeHeadOid: bOid })).status, 'merge_head_mismatch');
  assert.equal((await cont({ operationId: 'other' })).status, 'operation_mismatch');
  assert.equal((await cont({ resolvedFiles: [] })).status, 'unmerged_paths');
  assert.equal((await cont({ resolvedFiles: ['shared.txt', 'a.txt'] })).status, 'invalid_input');
  assert.equal((await cont()).status, 'unresolved_markers');
  assert.equal(run(wt, 'rev-parse', 'MERGE_HEAD'), cOid);

  // Abort refuses when something outside the merge changed, and preserves everything.
  writeFileSync(join(wt, 'a.txt'), 'external write\n');
  const refused = await abortIntegrationMerge({ ...handle, operationId: 'op-c', expectedHeadOid: merged.headOid, expectedMergeHeadOid: cOid });
  assert.equal(refused.status, 'external_changes');
  assert.deepEqual(refused.paths, ['a.txt']);
  assert.equal(run(wt, 'rev-parse', 'MERGE_HEAD'), cOid);
  assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'external write\n');
  writeFileSync(join(wt, 'a.txt'), 'a\n');
  assert.equal((await abortIntegrationMerge({ ...handle, operationId: 'nope', expectedHeadOid: merged.headOid, expectedMergeHeadOid: cOid })).status, 'operation_mismatch');
  const aborted = await abortIntegrationMerge({ ...handle, operationId: 'op-c', expectedHeadOid: merged.headOid, expectedMergeHeadOid: cOid });
  assert.equal(aborted.status, 'aborted');
  assert.equal(tryRun(wt, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'), null);

  // A merge undone outside the engine: continue never degrades into a plain commit.
  assert.equal((await mergeIntoIntegration({ ...handle, operationId: 'op-c2', expectedHeadOid: merged.headOid, sourceOid: cOid })).status, 'conflict');
  run(wt, 'merge', '--abort');
  assert.equal((await continueIntegrationMerge({ ...handle, operationId: 'op-c2', expectedHeadOid: merged.headOid, expectedMergeHeadOid: cOid, resolvedFiles: ['shared.txt'] })).status, 'no_merge_in_progress');
  assert.equal(head(wt), merged.headOid);
  // That call already cleared the record of the merge undone by hand.
  assert.equal((await abortIntegrationMerge({ ...handle, operationId: 'op-c2', expectedHeadOid: merged.headOid, expectedMergeHeadOid: cOid })).status, 'operation_mismatch');

  // Resolve for real and continue: a true two-parent merge commit.
  assert.equal((await mergeIntoIntegration({ ...handle, operationId: 'op-c3', expectedHeadOid: merged.headOid, sourceOid: cOid })).status, 'conflict');
  writeFileSync(join(wt, 'shared.txt'), 'line1\nfrom b and c\nline3\n');
  const done = await continueIntegrationMerge({ ...handle, operationId: 'op-c3', expectedHeadOid: merged.headOid, expectedMergeHeadOid: cOid, resolvedFiles: ['shared.txt'] });
  assert.equal(done.status, 'merged', done.error);
  assert.deepEqual(run(wt, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1), [merged.headOid, cOid]);
  const final = done.headOid;

  // Finalize guards: dirty target checkout, moved target, busy checkout, unverified head.
  const finalize = (extra = {}) => finalizeIntegrationTarget({ ...handle, verifiedHeadOid: final, targetBranch: 'main', expectedTargetOid: target, isWorktreeBusy: () => false, ...extra });
  assert.equal((await finalize()).status, 'target_dirty');
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), '# repo\nperson edit\n');
  assert.equal(head(), target);
  assert.equal((await finalize({ expectedTargetOid: aOid })).status, 'target_moved');
  assert.equal((await finalize({ verifiedHeadOid: merged.headOid })).status, 'head_mismatch');
  git('checkout', '--', 'README.md');
  rmSync(join(repo, 'notes.txt'));
  assert.equal((await finalize({ isWorktreeBusy: () => true })).status, 'target_busy');
  assert.equal((await finalize({ isWorktreeBusy: () => { throw new Error('unknown'); } })).status, 'target_busy');
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'main');
  const ok = await finalize();
  assert.equal(ok.status, 'finalized', ok.error);
  assert.equal(head(), final);
  assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'line1\nfrom b and c\nline3\n');
  assert.equal(git('symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal((await finalize()).status, 'target_moved');

  // A target no worktree checks out moves with a compare-and-swap ref update.
  const deliver = await finalize({ targetBranch: 'deliver' });
  assert.equal(deliver.status, 'finalized');
  assert.equal(deliver.updatedWorktree, null);
  assert.equal(head(repo, 'deliver'), final);
});
test('unified cleanup: pushed-but-unmerged branches survive, proofs, ignored files and links', { timeout: 300_000 }, async t => {
  const { base, repo, git, head, commitFile, worktree } = fixture(t);
  const wt = worktree('agent', 'aha/agent-1');
  const baseCommit = head(wt);
  const tip = commitFile(wt, 'work.txt', 'work\n');
  run(wt, 'push', '-q', '-u', 'origin', 'aha/agent-1');
  const idle = { users: false, terminals: false, setup: false, gitWrite: false, paused: false };
  const input = extra => ({
    repoPath: repo, worktreePath: wt, branch: 'aha/agent-1', ownsWorktree: true, ownsBranch: true, baseCommit,
    deliveryTarget: { ref: 'main' }, activity: idle, ...extra,
  });

  // Pushed to its own upstream and clean, but not in the delivery target: the branch stays.
  const proof = await proveBranchContainedByTarget({ cwd: repo, tipOid: tip, targetRef: 'main', baseCommit });
  assert.equal(proof.proven, false);
  assert.equal(proof.code, 'not_contained');
  // The branch's own upstream / push ref is never accepted as the delivery target.
  for (const targetRef of ['refs/remotes/origin/aha/agent-1', 'aha/agent-1', 'refs/heads/aha/agent-1']) {
    const own = await proveBranchContainedByTarget({ cwd: repo, tipOid: tip, sourceBranch: 'aha/agent-1', targetRef });
    assert.equal(own.proven, false, targetRef);
    assert.equal(own.code, 'own_upstream', targetRef);
  }
  const evaluation = await evaluateWorktreeCleanup(input());
  assert.ok(evaluation.ok, evaluation.error);
  // A clean directory may go (its commits live on in the branch); the branch itself must stay.
  assert.equal(evaluation.worktree.allowed, true, JSON.stringify(evaluation.worktree.reasons));
  assert.equal(evaluation.branch.allowed, false);
  assert.ok(evaluation.branch.reasons.includes('分支有未合入交付目标的提交'));

  // Unknown activity or ownership keeps the worktree.
  const unknown = await evaluateWorktreeCleanup(input({ activity: {}, ownsWorktree: false }));
  assert.ok(unknown.worktree.reasons.some(r => r.includes('无法确认')));
  assert.ok(unknown.worktree.reasons.includes('工作树不归本任务所有'));
  assert.equal((await evaluateWorktreeCleanup(input({ expectedRepoIdentity: 'other' }))).worktree.reasons[0], '仓库身份不一致');

  // Merge into the delivery target: now both may go, guarded by the ignored/untracked/link checks.
  git('merge', '-q', '--ff-only', 'aha/agent-1');
  writeFileSync(join(wt, 'scratch.txt'), 'untracked\n');
  assert.ok((await evaluateWorktreeCleanup(input())).worktree.reasons.some(r => r.includes('未跟踪')));
  rmSync(join(wt, 'scratch.txt'));
  writeFileSync(join(wt, 'keys.local'), 'ignored but precious\n');
  const ignored = await evaluateWorktreeCleanup(input());
  assert.ok(ignored.worktree.reasons.some(r => r.includes('keys.local')), JSON.stringify(ignored.worktree.reasons));
  assert.equal(ignored.branch.allowed, false);
  assert.equal((await evaluateWorktreeCleanup(input({ disposableIgnored: ['keys.local'] }))).worktree.allowed, true);
  rmSync(join(wt, 'keys.local'));

  // Links: only the verified task-created node_modules junction is unlinked, never followed.
  const deps = join(base, 'deps', 'node_modules');
  mkdirSync(join(deps, 'pkg'), { recursive: true });
  writeFileSync(join(deps, 'pkg', 'index.js'), 'module.exports = 1;\n');
  const other = join(base, 'elsewhere');
  mkdirSync(other);
  writeFileSync(join(other, 'user.txt'), 'user data\n');
  symlinkSync(deps, join(wt, 'node_modules'), 'junction');
  const nm = { created: true, expectedTarget: deps };
  assert.ok((await evaluateWorktreeCleanup(input())).worktree.reasons.some(r => r.includes('node_modules')), 'unverified link keeps the worktree');
  assert.ok((await evaluateWorktreeCleanup(input({ nodeModulesJunction: { created: true, expectedTarget: other } }))).worktree.reasons.some(r => r.includes('node_modules')));
  symlinkSync(other, join(wt, 'unknown-link'), 'junction');
  const linked = await evaluateWorktreeCleanup(input({ nodeModulesJunction: nm }));
  assert.ok(linked.worktree.reasons.includes('未知的目录链接：unknown-link'), JSON.stringify(linked.worktree.reasons));
  assert.ok(!linked.worktree.reasons.some(r => r.includes('node_modules')), 'the verified junction itself is not a reason');
  const keptForLink = await executeSafeCleanup(input({ nodeModulesJunction: nm }));
  assert.equal(keptForLink.worktreeRemoved, false);
  assert.equal(keptForLink.branchDeleted, false);
  assert.ok(existsSync(join(wt, 'node_modules')));
  rmSync(join(wt, 'unknown-link'));
  assert.ok(existsSync(join(other, 'user.txt')));

  // Stale expectations keep everything.
  const stale = await executeSafeCleanup(input({ nodeModulesJunction: nm, expectedBranchOid: baseCommit }));
  assert.equal(stale.worktreeRemoved || stale.branchDeleted, false);
  const moved = await executeSafeCleanup(input({ nodeModulesJunction: nm, deliveryTarget: { ref: 'main', expectedOid: baseCommit } }));
  assert.equal(moved.branchDeleted, false);
  assert.equal(moved.worktreeRemoved, true, 'directory and branch are decided separately');
  assert.ok(existsSync(join(deps, 'pkg', 'index.js')), 'junction target untouched');
  assert.equal(existsSync(wt), false);
  assert.equal(head(repo, 'refs/heads/aha/agent-1'), tip);

  // Branch-only cleanup after the directory is gone, with an atomic verified delete.
  const branchOnly = await cleanupAgentWorktree(input());
  assert.equal(branchOnly.worktreeRemoved, false);
  assert.equal(branchOnly.branchDeleted, true, JSON.stringify(branchOnly.kept));
  assert.equal(tryRun(repo, 'rev-parse', '--verify', '--quiet', 'refs/heads/aha/agent-1'), null);
  assert.equal(head(repo, 'refs/remotes/origin/aha/agent-1'), tip);
});

test('unified cleanup: no-unique-commits proof, unowned branches and checked-out branches', { timeout: 300_000 }, async t => {
  const { repo, head, worktree, commitFile } = fixture(t);
  const idle = { users: false, terminals: false, setup: false, gitWrite: false, paused: false };
  const empty = worktree('empty', 'aha/empty');
  const baseCommit = head(empty);
  const unowned = await evaluateAgentWorktreeCleanup({ repoPath: repo, worktreePath: empty, branch: 'aha/empty', ownsWorktree: true, ownsBranch: false, baseCommit, activity: idle });
  assert.equal(unowned.worktree.allowed, true);
  assert.ok(unowned.branch.reasons.includes('分支不归本任务所有'));
  const result = await cleanupAgentWorktree({ repoPath: repo, worktreePath: empty, branch: 'aha/empty', ownsWorktree: true, ownsBranch: true, baseCommit, activity: idle });
  assert.equal(result.worktreeRemoved, true);
  assert.equal(result.branchDeleted, true);
  assert.equal(result.evaluation.branch.proof.via, 'no-unique-commits');

  // Committed work with no delivery target is never deleted on a base-commit proof.
  const busy = worktree('busy', 'aha/busy');
  commitFile(busy, 'x.txt', 'x\n');
  const kept = await executeSafeCleanup({ repoPath: repo, worktreePath: busy, branch: 'aha/busy', ownsWorktree: true, ownsBranch: true, baseCommit, activity: { ...idle, users: true } });
  assert.equal(kept.worktreeRemoved, false);
  assert.equal(kept.branchDeleted, false);
  assert.ok(kept.kept.find(k => k.object === 'worktree').reasons.includes('仍有使用者'));
  assert.ok(existsSync(join(busy, 'x.txt')));
});
