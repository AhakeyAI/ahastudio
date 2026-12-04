import { basename, dirname, join } from 'node:path';
import { FULL_GIT_OID, runGitCommand, validateGitRefName } from '../git/git-exec.js';
import { getGitStatus, listGitWorktrees, removeGitWorktree } from '../git/git-service.js';
import {
  assertCleanupKind,
  CleanupAttention,
  CleanupBranchRetained,
  CleanupDeferred,
  CleanupLocked,
  pathKey,
  type CleanupIntent,
  type CleanupResult,
} from './cleanup-outbox.js';
import { deleteOwnedWorkerBranch, deleteRunIntegrationBranch } from './worker-worktree-placement.js';

/** `<repo>.aha-worktrees/_verify-<slug>-<8 hex>` next to the main repository. */
export function isVerificationWorktreePath(repoRootPath: string, worktreePath: string): boolean {
  return pathKey(dirname(worktreePath)) === pathKey(join(dirname(repoRootPath), `${basename(repoRootPath)}.aha-worktrees`)) &&
    /^_verify-.+-[0-9a-f]{8}$/i.test(basename(worktreePath));
}

/** Distinguish an absent ref (exit 1) from an unreadable repository. */
export async function cleanupBranchOid(repo: string, branch: string): Promise<string | undefined> {
  if (!validateGitRefName(branch)) throw new CleanupAttention('Invalid cleanup branch name');
  const ref = await runGitCommand(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: repo, readOnly: true });
  if (ref.exitCode === 1) return undefined;
  if (ref.exitCode !== 0 || !FULL_GIT_OID.test(ref.stdout.trim())) throw new Error('Cannot inspect cleanup branch');
  return ref.stdout.trim();
}

/**
 * Pure Git worktree & branch cleanup executor with identity verification, cleanliness checks,
 * liveness guard fences, and CAS branch deletion. Store-agnostic; callers supply their own `guard`.
 */
export async function executeCleanup(
  e: CleanupIntent,
  force: boolean,
  guard: () => void,
): Promise<CleanupResult> {
  assertCleanupKind(e.kind);
  const { repoRootPath: cwd, worktreePath, worktreeBranch: branch } = e;
  const listed = await listGitWorktrees(cwd);
  if (!listed.ok || !listed.isGitRepo) throw new Error('Cannot list cleanup repository worktrees');
  const wt = listed.worktrees.find((w) => pathKey(w.path) === pathKey(worktreePath));
  if (branch && (e.deleteBranch || e.expectedBranchOid)) {
    if (e.deleteBranch && !branch.startsWith(e.kind === 'run_branch.cleanup' ? 'aha/run/' : 'aha/worker/')) {
      throw new CleanupAttention('Not an owned cleanup branch');
    }
    const oid = await cleanupBranchOid(cwd, branch);
    if (oid && oid !== e.expectedBranchOid) throw new CleanupAttention('Cleanup branch OID changed; refusing removal');
  }
  if (wt) {
    if (wt.isMainWorktree || wt.isBare || wt.branch !== branch || (!branch && !wt.detached) || (e.expectedReviewHead && wt.head !== e.expectedReviewHead && !force)) {
      throw new CleanupAttention('Worktree identity changed; refusing removal');
    }
    if (!force) {
      if (wt.locked) throw new CleanupLocked('Worktree locked; refusing removal');
      const status = await getGitStatus(worktreePath);
      if (!status.ok || !status.isGitRepo) throw new Error('Cannot verify worktree cleanliness');
      if (status.entries.length) throw new CleanupAttention('Worktree has uncommitted changes; refusing removal');
    }
    guard();
    const removed = await removeGitWorktree({
      cwd,
      worktreePath,
      force,
      beforeRemove: (current) => {
        guard();
        if (current.branch !== wt.branch || current.head !== wt.head || current.locked !== wt.locked) {
          throw new CleanupAttention('Worktree changed during cleanup');
        }
      },
    });
    if (!removed.ok) throw new Error(removed.error);
  }
  if (!branch || !e.deleteBranch) return { removed: true, removedBranch: false };
  try {
    if (!await cleanupBranchOid(cwd, branch)) return { removed: true, removedBranch: false };
    if (!e.expectedBranchOid) throw new CleanupAttention('Missing branch CAS evidence');
    if (!e.allowUnmerged) {
      const ancestor = await runGitCommand(['merge-base', '--is-ancestor', e.expectedBranchOid, 'HEAD'], { cwd, readOnly: true });
      if (ancestor.exitCode !== 0) throw new CleanupAttention('Branch not safely merged');
    }
    guard();
    const remove = e.kind === 'run_branch.cleanup' ? deleteRunIntegrationBranch : deleteOwnedWorkerBranch;
    const removedBranch = await remove(cwd, branch, e.expectedBranchOid, { allowSquashCasDelete: true, beforeDelete: guard });
    if (!removedBranch && await cleanupBranchOid(cwd, branch)) throw new Error('Git could not safely CAS-delete branch');
    return { removed: true, removedBranch };
  } catch (error) {
    if (error instanceof CleanupDeferred) throw error;
    throw new CleanupBranchRetained(error);
  }
}
