import { resolveBranchRefOid } from '../git/git-exec.js';
import { removeOwnedWorkerWorktree } from '../orchestration/worker-worktree-placement.js';

/**
 * Removes an agent's own worktree (used for person-authorized forced cleanup). Without
 * `force` a dirty worktree is refused, and the owned branch is deleted with `git branch -d` against
 * its current tip, so a branch whose commits nobody merged survives for the person to review.
 * `force` discards both.
 */
export async function removeAgentWorktree(opts: {
  worktreePath: string;
  repoRootPath: string;
  /** The agent's own branch, deleted with the worktree; null keeps every branch. */
  deleteBranch: string | null;
  force?: boolean;
  /** Tip to compare against when the branch cannot be resolved (e.g. the stored base commit). */
  fallbackOid?: string | null;
}): Promise<{ removed: boolean; removedBranch: boolean }> {
  const force = opts.force === true;
  const expectedBranchOid = force || !opts.deleteBranch
    ? null
    : (await resolveBranchRefOid(opts.repoRootPath, opts.deleteBranch) ?? opts.fallbackOid ?? null);
  const result = await removeOwnedWorkerWorktree({
    worktreePath: opts.worktreePath,
    repoRootPath: opts.repoRootPath,
    force,
    deleteBranch: opts.deleteBranch,
    expectedBranchOid,
  });
  return { removed: result.removed, removedBranch: result.removedBranch };
}

/**
 * Unified cleanup primitives (ADR D7.1; see docs/adr-d7-1-managed-git-delivery.md) shared by every
 * automatic cleanup entrypoint (`GitCleanup`, Swarm cleanup, Workstream archive, runner reclaim):
 * containment by the explicit delivery target or no unique commits since assignment, ownership,
 * activity, ignored files and link checks, with directory and branch decided separately.
 * `removeAgentWorktree` above remains only for person-authorized forced removal.
 */
export {
  evaluateWorktreeCleanup as evaluateAgentWorktreeCleanup,
  executeSafeCleanup as cleanupAgentWorktree,
  proveBranchContainedByTarget,
  type ContainmentProof,
  type MergedPullRequest,
  type SafeCleanupResult,
  type WorktreeCleanupEvaluation,
  type WorktreeCleanupInput,
} from '../git/git-merge-proof.js';
