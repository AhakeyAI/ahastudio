import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { normalizeRepoIdentity } from '../dist-electron/agent-runtime/git-delivery-policy.js';
import { captureWorktreeBaseline, controlledGitCommit } from '../dist-electron/git/git-controlled-commit.js';
import { bindRepository } from '../dist-electron/git/git-compare.js';
import {
  abortIntegrationMerge, alternateObjectDirectory, continueIntegrationMerge, finalizeIntegrationTarget,
  mergeIntoIntegration, prepareIntegrationWorktree, previewGitMerge,
} from '../dist-electron/git/git-merge.js';
import { evaluateWorktreeCleanup, executeSafeCleanup, proveBranchContainedByTarget } from '../dist-electron/git/git-merge-proof.js';

// Real-Git regressions for the M2-1 review findings (#1-#12).
const run = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const tryRun = (cwd, ...args) => { try { return run(cwd, ...args); } catch { return null; } };
const idle = { users: false, terminals: false, setup: false, gitWrite: false, paused: false };
const SLOW = { timeout: 300_000 };

function fixture(t, repoName = 'repo') {
  const base = mkdtempSync(join(tmpdir(), 'aha git m2 fix '));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(base, repoName);
  mkdirSync(repo);
  const git = (...args) => run(repo, ...args);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'M2');
  git('config', 'user.email', 'm2@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n*.local\n');
  writeFileSync(join(repo, 'shared.txt'), 'line1\nline2\nline3\n');
  writeFileSync(join(repo, 'f1.txt'), 'one\n');
  writeFileSync(join(repo, 'f2.txt'), 'two\n');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const head = (cwd = repo, ref = 'HEAD') => run(cwd, 'rev-parse', ref);
  const worktree = (name, branch, start = 'main') => {
    const path = join(base, 'wt', name);
    git('worktree', 'add', '-q', '-b', branch, path, start);
    return path;
  };
  const commitFiles = (cwd, files, message = 'edit') => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(join(cwd, file, '..'), { recursive: true });
      writeFileSync(join(cwd, file), content);
      run(cwd, 'add', '-f', '--', file);
    }
    run(cwd, 'commit', '-q', '-m', message);
    return head(cwd);
  };
  return { base, repo, git, head, worktree, commitFiles };
}

const markerFile = wt => join(run(wt, 'rev-parse', '--absolute-git-dir'), 'aha-integration.json');
const parentsOf = (cwd, rev = 'HEAD') => run(cwd, 'rev-list', '--parents', '-n', '1', rev).split(' ').slice(1);

test('#1 a detached or diverged worktree HEAD keeps the directory unless its commits are proven', SLOW, async t => {
  const { repo, head, worktree, commitFiles } = fixture(t);
  const wt = worktree('det', 'aha/det');
  const baseCommit = head(wt);
  run(wt, 'checkout', '-q', '--detach');
  const lone = commitFiles(wt, { 'detached.txt': 'only reachable from this HEAD\n' });
  // Recorded with its branch: the detached HEAD no longer matches the record.
  const recorded = await evaluateWorktreeCleanup({ repoPath: repo, worktreePath: wt, branch: 'aha/det', ownsWorktree: true, ownsBranch: true, baseCommit, deliveryTarget: { ref: 'main' }, activity: idle });
  assert.equal(recorded.worktree.allowed, false);
  // A worktree recorded without a branch (detached by design): its HEAD commits must be proven.
  const input = { repoPath: repo, worktreePath: wt, branch: null, ownsWorktree: true, ownsBranch: false, baseCommit, deliveryTarget: { ref: 'main' }, activity: idle };
  const kept = await evaluateWorktreeCleanup(input);
  assert.ok(kept.ok, kept.error);
  assert.equal(kept.worktree.allowed, false);
  assert.ok(kept.worktree.reasons.some(r => r.includes('HEAD')), JSON.stringify(kept.worktree.reasons));
  const refused = await executeSafeCleanup(input);
  assert.equal(refused.worktreeRemoved, false);
  assert.equal(head(wt), lone);
  // Once the detached commit is in the delivery target, the directory may go.
  run(repo, 'merge', '-q', '--ff-only', lone);
  const allowed = await evaluateWorktreeCleanup(input);
  assert.equal(allowed.worktree.allowed, true, JSON.stringify(allowed.worktree.reasons));
});

test('#2 own upstream never proves containment; a base kept only by the branch is not a proof', SLOW, async t => {
  const { base, repo, git, head, worktree, commitFiles } = fixture(t);
  const remote = join(base, 'remote.git');
  git('init', '-q', '--bare', '-b', 'main', remote);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', '-u', 'origin', 'main');
  const wt = worktree('up', 'aha/up');
  const tip = commitFiles(wt, { 'up.txt': 'pushed\n' });
  run(wt, 'push', '-q', '-u', 'origin', 'aha/up');
  for (const targetRef of ['refs/remotes/origin/aha/up', 'aha/up', 'refs/heads/aha/up']) {
    const proof = await proveBranchContainedByTarget({ cwd: repo, tipOid: tip, sourceBranch: 'aha/up', targetRef });
    assert.equal(proof.code, 'own_upstream', targetRef);
  }
  const evaluation = await evaluateWorktreeCleanup({
    repoPath: repo, worktreePath: wt, branch: 'aha/up', ownsWorktree: true, ownsBranch: true, deliveryTarget: { ref: 'refs/remotes/origin/aha/up' }, activity: idle,
  });
  assert.equal(evaluation.branch.allowed, false);

  // The assignment base exists only on the branch: deleting it would drop the commit.
  git('checkout', '-q', '-b', 'solo');
  const solo = commitFiles(repo, { 'solo.txt': 'solo\n' });
  git('checkout', '-q', 'main');
  const soloWt = worktree('solo', 'aha/solo', solo);
  git('branch', '-q', '-D', 'solo');
  const lonely = await proveBranchContainedByTarget({ cwd: repo, tipOid: solo, sourceBranch: 'aha/solo', baseCommit: solo });
  assert.equal(lonely.proven, false);
  const result = await executeSafeCleanup({ repoPath: repo, worktreePath: soloWt, branch: 'aha/solo', ownsWorktree: true, ownsBranch: true, baseCommit: solo, activity: idle });
  assert.equal(result.branchDeleted, false);
  assert.equal(head(repo, 'refs/heads/aha/solo'), solo);
  git('tag', 'keep-solo', solo);
  assert.equal((await proveBranchContainedByTarget({ cwd: repo, tipOid: solo, sourceBranch: 'aha/solo', baseCommit: solo })).proven, true);
});

async function conflictSetup(t) {
  const fx = fixture(t);
  const { git, head, worktree, commitFiles } = fx;
  const src = worktree('src', 'aha/src');
  // shared.txt changes only on the source side: Git merges it cleanly next to the conflicts.
  const srcOid = commitFiles(src, { 'f1.txt': 'one from src\n', 'f2.txt': 'two from src\n', 'shared.txt': 'line1\nline2\nline3\nfrom src\n' });
  const clean = worktree('clean', 'aha/clean');
  const cleanOid = commitFiles(clean, { 'clean.txt': 'clean\n' });
  git('checkout', '-q', '-b', 'tgt');
  const target = commitFiles(fx.repo, { 'f1.txt': 'one from tgt\n', 'f2.txt': 'two from tgt\n' });
  git('checkout', '-q', 'main');
  const handle = { cwd: fx.repo, integrationId: 'fix-1' };
  const prepared = await prepareIntegrationWorktree({ ...handle, targetRef: 'tgt', targetOid: target });
  assert.ok(prepared.ok, prepared.error);
  return { ...fx, src, srcOid, cleanOid, target, handle, wt: prepared.worktreePath, head };
}

test('#3 pending merges reconcile with Git: finished by hand, hook refusals, and crash adoption', SLOW, async t => {
  const { repo, wt, handle, target, srcOid, cleanOid } = await conflictSetup(t);
  // (a) The person finishes a conflicted merge by hand: the engine reports it merged and moves on.
  const conflict = await mergeIntoIntegration({ ...handle, operationId: 'op-1', expectedHeadOid: target, sourceOid: srcOid });
  assert.equal(conflict.status, 'conflict');
  writeFileSync(join(wt, 'f1.txt'), 'one merged\n');
  writeFileSync(join(wt, 'f2.txt'), 'two merged\n');
  run(wt, 'add', '--', 'f1.txt', 'f2.txt');
  run(wt, 'commit', '-q', '--no-edit');
  const manual = run(wt, 'rev-parse', 'HEAD');
  const done = await continueIntegrationMerge({ ...handle, operationId: 'op-1', expectedHeadOid: target, expectedMergeHeadOid: srcOid, resolvedFiles: [] });
  assert.equal(done.status, 'merged', done.error);
  assert.equal(done.headOid, manual);
  assert.equal(JSON.parse(readFileSync(markerFile(wt), 'utf8')).pendingMerge, null);

  // (c) A pre-merge-commit hook refuses the merge commit: continue / abort can still address it.
  const hook = join(repo, '.git', 'hooks', 'pre-merge-commit');
  writeFileSync(hook, '#!/bin/sh\necho refused by hook >&2\nexit 1\n', { mode: 0o755 });
  const refused = await mergeIntoIntegration({ ...handle, operationId: 'op-2', expectedHeadOid: manual, sourceOid: cleanOid, strategy: 'no-ff' });
  assert.equal(refused.status, 'hook_failed', refused.error);
  assert.equal(refused.mergeHeadOid, cleanOid);
  assert.equal(refused.headOid, manual);
  assert.equal(refused.operationId, 'op-2');
  assert.equal(run(wt, 'rev-parse', 'MERGE_HEAD'), cleanOid);
  const aborted = await abortIntegrationMerge({ ...handle, operationId: 'op-2', expectedHeadOid: manual, expectedMergeHeadOid: cleanOid });
  assert.equal(aborted.status, 'aborted', aborted.error);
  assert.equal(tryRun(wt, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD'), null);

  // (b) A crash after `git merge` started but before the record saw MERGE_HEAD: adopted on the next call.
  assert.equal((await mergeIntoIntegration({ ...handle, operationId: 'op-3', expectedHeadOid: manual, sourceOid: cleanOid, strategy: 'no-ff' })).status, 'hook_failed');
  rmSync(hook);
  const marker = JSON.parse(readFileSync(markerFile(wt), 'utf8'));
  marker.pendingMerge.mergeHeadOid = null;
  writeFileSync(markerFile(wt), JSON.stringify(marker));
  const adopted = await continueIntegrationMerge({ ...handle, operationId: 'op-3', expectedHeadOid: manual, expectedMergeHeadOid: cleanOid, resolvedFiles: [] });
  assert.equal(adopted.status, 'merged', adopted.error);
  assert.deepEqual(parentsOf(wt), [manual, cleanOid]);
  // Nothing is left pending: a later call is not blocked.
  assert.equal((await mergeIntoIntegration({ ...handle, operationId: 'op-4', expectedHeadOid: adopted.headOid, sourceOid: cleanOid })).status, 'already-merged');
});

test('#4 continue scans every conflicted file and refuses writes outside the merge', SLOW, async t => {
  const { wt, handle, target, srcOid } = await conflictSetup(t);
  const conflict = await mergeIntoIntegration({ ...handle, operationId: 'op', expectedHeadOid: target, sourceOid: srcOid });
  assert.deepEqual([...conflict.conflictFiles].sort(), ['f1.txt', 'f2.txt']);
  const cont = (resolvedFiles = ['f1.txt']) => continueIntegrationMerge({ ...handle, operationId: 'op', expectedHeadOid: target, expectedMergeHeadOid: srcOid, resolvedFiles });
  writeFileSync(join(wt, 'f1.txt'), 'one resolved\n');
  // f2 was staged by hand with its markers still in: not named, but still scanned.
  run(wt, 'add', '--', 'f2.txt');
  const markers = await cont();
  assert.equal(markers.status, 'unresolved_markers');
  assert.deepEqual(markers.paths, ['f2.txt']);
  // Deleted, then replaced by a directory: no crash, nothing to scan.
  run(wt, 'rm', '-q', '-f', '--', 'f2.txt');
  mkdirSync(join(wt, 'f2.txt'));
  // Staged and unstaged edits outside the merge are refused.
  writeFileSync(join(wt, 'README.md'), '# staged outside\n');
  run(wt, 'add', '--', 'README.md');
  const staged = await cont();
  assert.equal(staged.status, 'external_changes');
  assert.deepEqual(staged.paths, ['README.md']);
  run(wt, 'reset', '-q', '--', 'README.md');
  const unstaged = await cont();
  assert.equal(unstaged.status, 'external_changes');
  assert.deepEqual(unstaged.paths, ['README.md']);
  assert.equal(run(wt, 'rev-parse', 'MERGE_HEAD'), srcOid);
  run(wt, 'checkout', '--', 'README.md');
  const done = await cont();
  assert.equal(done.status, 'merged', done.error);
  assert.deepEqual(parentsOf(wt), [target, srcOid]);
  assert.equal(tryRun(wt, 'cat-file', '-e', 'HEAD:f2.txt'), null);
});

test('#5 #8 #12 finalize refuses ignored collisions and unknown busy state; prepare is confined', SLOW, async t => {
  const { base, repo, head, worktree, commitFiles } = fixture(t);
  const target = head();
  const src = worktree('src', 'aha/src');
  const srcOid = commitFiles(src, { 'cache.local': 'tracked now\n', 'node_modules/pkg.txt': 'vendored\n', 'ok.txt': 'ok\n' });
  const handle = { cwd: repo, integrationId: 'fin-1' };

  // #12: outside `.aha-worktrees`, and a recovery for another target ref, are refused.
  assert.equal((await prepareIntegrationWorktree({ ...handle, worktreePath: join(base, 'elsewhere'), targetRef: 'main', targetOid: target })).status, 'invalid_input');
  assert.equal((await prepareIntegrationWorktree({ ...handle, worktreePath: repo + '.aha-worktrees', targetRef: 'main', targetOid: target })).status, 'invalid_input');
  assert.equal(existsSync(join(base, 'elsewhere')), false);
  const prepared = await prepareIntegrationWorktree({ ...handle, targetRef: 'main', targetOid: target });
  assert.ok(prepared.ok, prepared.error);
  run(repo, 'branch', 'other', target);
  assert.equal((await prepareIntegrationWorktree({ ...handle, targetRef: 'other', targetOid: target })).status, 'not_owned');
  assert.equal((await prepareIntegrationWorktree({ ...handle, targetRef: 'main', targetOid: target })).status, 'recovered');

  const ff = await mergeIntoIntegration({ ...handle, operationId: 'op', expectedHeadOid: target, sourceOid: srcOid });
  assert.equal(ff.status, 'fast-forward');
  const finalize = (extra = {}) => finalizeIntegrationTarget({ ...handle, verifiedHeadOid: srcOid, targetBranch: 'main', expectedTargetOid: target, isWorktreeBusy: () => false, ...extra });

  // #8: a checked-out target with no busy probe fails closed.
  assert.equal((await finalize({ isWorktreeBusy: undefined })).status, 'target_busy');
  assert.equal((await finalize({ isWorktreeBusy: () => undefined })).status, 'target_busy');

  // #5: an ignored file at an incoming path, or an ignored directory above one, would be overwritten.
  writeFileSync(join(repo, 'cache.local'), 'precious local cache\n');
  const file = await finalize();
  assert.equal(file.status, 'target_dirty');
  assert.deepEqual(file.paths, ['cache.local']);
  rmSync(join(repo, 'cache.local'));
  mkdirSync(join(repo, 'node_modules'));
  writeFileSync(join(repo, 'node_modules', 'local.js'), 'installed\n');
  const dir = await finalize();
  assert.equal(dir.status, 'target_dirty');
  assert.deepEqual(dir.paths, ['node_modules']);
  assert.equal(head(), target);
  assert.equal(readFileSync(join(repo, 'node_modules', 'local.js'), 'utf8'), 'installed\n');
  rmSync(join(repo, 'node_modules'), { recursive: true });
  // Unrelated ignored files do not block.
  writeFileSync(join(repo, 'unrelated.local'), 'keep me\n');
  const ok = await finalize();
  assert.equal(ok.status, 'finalized', ok.error);
  assert.equal(head(), srcOid);
  assert.equal(readFileSync(join(repo, 'unrelated.local'), 'utf8'), 'keep me\n');
});

test('#6 #7 controlled commit binds the baseline and re-verifies the staged blobs', SLOW, async t => {
  const { repo, head, worktree, commitFiles } = fixture(t);
  const wt = worktree('agent', 'aha/agent');
  const sibling = worktree('sibling', 'aha/sibling');
  const siblingOid = commitFiles(sibling, { 'sib.txt': 'sib\n' });
  const own = await captureWorktreeBaseline({ worktreePath: wt });
  assert.ok(own.ok, own.error);
  assert.equal(own.baseline.repoIdentity, (await bindRepository(wt)).repoIdentity);
  const foreign = await captureWorktreeBaseline({ worktreePath: sibling });
  writeFileSync(join(wt, 'feature.txt'), 'agent output\n');
  const commit = extra => controlledGitCommit({
    worktreePath: wt, baseline: own.baseline, expectedBranch: 'aha/agent', expectedHeadOid: head(wt), paths: ['feature.txt'], message: 'feat: x', assertWriter: () => true, ...extra,
  });
  // #6: another worktree's baseline, a forged repository identity, or a HEAD that is not an ancestor.
  assert.equal((await commit({ baseline: { ...foreign.baseline, branch: 'aha/agent' } })).code, 'baseline_mismatch');
  assert.equal((await commit({ baseline: { ...own.baseline, repoIdentity: 'f'.repeat(64) } })).code, 'baseline_mismatch');
  assert.equal((await commit({ baseline: { ...own.baseline, repoIdentity: undefined } })).code, 'baseline_mismatch');
  assert.equal((await commit({ baseline: { ...own.baseline, headOid: siblingOid } })).code, 'baseline_mismatch');
  assert.equal(run(wt, 'diff', '--cached', '--name-only'), '');

  // #7: the file changes while `git add` runs (a clean filter stands in for a concurrent writer).
  run(repo, 'config', 'filter.tamper.clean', 'sh -c \'cat; printf tampered >> "$1"\' _ %f');
  mkdirSync(join(repo, '.git', 'info'), { recursive: true });
  writeFileSync(join(repo, '.git', 'info', 'attributes'), 'feature.txt filter=tamper\n');
  const reviewed = run(wt, 'hash-object', '--no-filters', 'feature.txt');
  const start = head(wt);
  const raced = await commit({ expectedBlobs: { 'feature.txt': reviewed } });
  assert.equal(raced.code, 'content_changed', raced.error);
  assert.equal(raced.stagedPreserved, true);
  assert.deepEqual(raced.paths, ['feature.txt']);
  assert.equal(head(wt), start);
  rmSync(join(repo, '.git', 'info', 'attributes'));
  run(wt, 'reset', '-q', '--', 'feature.txt');
  writeFileSync(join(wt, 'feature.txt'), 'agent output\n');
  const ok = await commit({ expectedBlobs: { 'feature.txt': reviewed } });
  assert.ok(ok.ok, ok.error);
  assert.equal(run(wt, 'show', 'HEAD:feature.txt'), 'agent output');
});

test('#9 preview works from a repository path containing the alternates delimiter', SLOW, async t => {
  assert.equal(alternateObjectDirectory('C:\\a;b\\.git\\objects', 'win32'), '"C:\\\\a;b\\\\.git\\\\objects"');
  assert.equal(alternateObjectDirectory('C:\\plain\\.git\\objects', 'win32'), 'C:\\plain\\.git\\objects');
  assert.equal(alternateObjectDirectory('/a:b/.git/objects', 'linux'), '"/a:b/.git/objects"');
  assert.equal(alternateObjectDirectory('/a"b/.git/objects', 'linux'), '"/a\\"b/.git/objects"');
  assert.equal(alternateObjectDirectory('/plain/.git/objects', 'linux'), '/plain/.git/objects');
  const name = process.platform === 'win32' ? 'semi;colon repo' : 'co:lon;repo';
  const { repo, git, commitFiles } = fixture(t, name);
  git('checkout', '-q', '-b', 'side');
  commitFiles(repo, { 'shared.txt': 'line1\nside\nline3\n' });
  git('checkout', '-q', 'main');
  commitFiles(repo, { 'shared.txt': 'line1\nmain\nline3\n' });
  const preview = await previewGitMerge({ cwd: repo, sourceRef: 'side', targetRef: 'main' });
  assert.equal(preview.status, 'conflict', preview.reason);
  assert.deepEqual(preview.conflictFiles, ['shared.txt']);
  // Identity hashing of a canonical common dir matches the bound repository.
  assert.equal(normalizeRepoIdentity(realpathSync.native(join(repo, '.git'))), (await bindRepository(repo)).repoIdentity);
});

test('#11 a failed worktree removal puts the unlinked node_modules junction back', SLOW, async t => {
  const { base, repo, git, worktree } = fixture(t);
  const wt = worktree('jx', 'aha/jx');
  const baseCommit = run(wt, 'rev-parse', 'HEAD');
  // `git worktree remove` refuses a worktree with a populated submodule, after the junction is unlinked.
  const lib = join(base, 'lib');
  mkdirSync(lib);
  run(lib, 'init', '-q', '-b', 'main');
  run(lib, '-c', 'user.name=M2', '-c', 'user.email=m2@example.test', 'commit', '-q', '--allow-empty', '-m', 'lib');
  run(wt, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'sub');
  run(wt, 'commit', '-q', '-m', 'add submodule');
  git('merge', '-q', '--ff-only', 'aha/jx');
  const deps = join(base, 'deps', 'node_modules');
  mkdirSync(join(deps, 'pkg'), { recursive: true });
  writeFileSync(join(deps, 'pkg', 'index.js'), 'module.exports = 1;\n');
  symlinkSync(deps, join(wt, 'node_modules'), 'junction');
  const result = await executeSafeCleanup({
    repoPath: repo, worktreePath: wt, branch: 'aha/jx', ownsWorktree: true, ownsBranch: false, baseCommit, deliveryTarget: { ref: 'main' },
    activity: idle, nodeModulesJunction: { created: true, expectedTarget: deps },
  });
  assert.ok(result.ok, result.error);
  assert.equal(result.evaluation.worktree.allowed, true, JSON.stringify(result.evaluation.worktree.reasons));
  assert.equal(result.worktreeRemoved, false);
  assert.equal(result.unlinkedJunctions.length, 1);
  assert.deepEqual(result.restoredJunctions, result.unlinkedJunctions);
  assert.ok(lstatSync(join(wt, 'node_modules')).isSymbolicLink());
  assert.equal(readFileSync(join(wt, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'module.exports = 1;\n');
  assert.ok(existsSync(join(wt, 'sub', '.git')));
});

test('#2b own refs: a renamed push destination is refused, a tracked delivery target still proves', SLOW, async t => {
  const withRemote = fx => {
    const remote = join(fx.base, 'remote.git');
    fx.git('init', '-q', '--bare', '-b', 'main', remote);
    fx.git('remote', 'add', 'origin', remote);
    fx.git('push', '-q', '-u', 'origin', 'main');
    return fx;
  };
  // (a) `aha/t` pushes to `feature-x`: its @{push} is refs/remotes/origin/feature-x, never a target.
  const a = withRemote(fixture(t));
  const wt = a.worktree('t', 'aha/t');
  const tip = a.commitFiles(wt, { 't.txt': 't\n' });
  a.git('config', 'remote.origin.push', 'refs/heads/aha/t:refs/heads/feature-x');
  run(wt, 'push', '-q', 'origin');
  assert.equal(run(a.repo, 'rev-parse', '--symbolic-full-name', 'aha/t@{push}'), 'refs/remotes/origin/feature-x');
  assert.equal(a.head(a.repo, 'refs/remotes/origin/feature-x'), tip);
  const renamed = await proveBranchContainedByTarget({ cwd: a.repo, tipOid: tip, sourceBranch: 'aha/t', targetRef: 'refs/remotes/origin/feature-x' });
  assert.equal(renamed.proven, false);
  assert.equal(renamed.code, 'own_upstream');

  // (b) `aha/t2` was started from origin/main and tracks it; once merged there, origin/main proves it.
  const b = withRemote(fixture(t));
  const wt2 = join(b.base, 'wt', 't2');
  b.git('worktree', 'add', '-q', '-b', 'aha/t2', wt2, 'origin/main');
  assert.equal(run(b.repo, 'rev-parse', '--symbolic-full-name', 'aha/t2@{upstream}'), 'refs/remotes/origin/main');
  const tip2 = b.commitFiles(wt2, { 't2.txt': 't2\n' });
  run(wt2, 'push', '-q', 'origin', 'aha/t2:main');
  const delivered = await proveBranchContainedByTarget({ cwd: b.repo, tipOid: tip2, sourceBranch: 'aha/t2', targetRef: 'refs/remotes/origin/main' });
  assert.equal(delivered.proven, true, delivered.reason);
});

test('#4b continue refuses edits to files Git merged cleanly', SLOW, async t => {
  const { wt, handle, target, srcOid } = await conflictSetup(t);
  const conflict = await mergeIntoIntegration({ ...handle, operationId: 'op', expectedHeadOid: target, sourceOid: srcOid });
  assert.equal(conflict.status, 'conflict');
  assert.ok(!conflict.conflictFiles.includes('shared.txt'));
  const recorded = JSON.parse(readFileSync(markerFile(wt), 'utf8')).pendingMerge.cleanTouchedBlobs;
  assert.equal(recorded['shared.txt'], run(wt, 'rev-parse', ':0:shared.txt'));
  const mergedText = readFileSync(join(wt, 'shared.txt'), 'utf8');
  writeFileSync(join(wt, 'f1.txt'), 'one resolved\n');
  writeFileSync(join(wt, 'f2.txt'), 'two resolved\n');
  const cont = () => continueIntegrationMerge({ ...handle, operationId: 'op', expectedHeadOid: target, expectedMergeHeadOid: srcOid, resolvedFiles: ['f1.txt', 'f2.txt'] });
  writeFileSync(join(wt, 'shared.txt'), mergedText + 'injected\n');
  const onDisk = await cont();
  assert.equal(onDisk.status, 'external_changes');
  assert.deepEqual(onDisk.paths, ['shared.txt']);
  run(wt, 'add', '--', 'shared.txt');
  const inIndex = await cont();
  assert.equal(inIndex.status, 'external_changes');
  assert.deepEqual(inIndex.paths, ['shared.txt']);
  assert.equal(run(wt, 'rev-parse', 'MERGE_HEAD'), srcOid);
  writeFileSync(join(wt, 'shared.txt'), mergedText);
  run(wt, 'add', '--', 'shared.txt');
  const done = await cont();
  assert.equal(done.status, 'merged', done.error);
  assert.equal(run(wt, 'show', 'HEAD:shared.txt'), mergedText.trim());
});
