import { basename, dirname, join } from 'node:path';
import { CleanupAttention, CleanupDeferred, pathKey, type CleanupIntent } from './cleanup-outbox.js';
import { cleanupBranchOid, executeCleanup, isVerificationWorktreePath } from './cleanup-git-executor.js';
import { ACTIVE_DISPATCH_STATUSES } from './orchestration-lifecycle-graph.js';
import type { OrchestrationStore } from './orchestration-store.js';
import { resolveRunIntegrationWorktreePath } from './worker-git-integration.js';
import { formatRunIntegrationBranchName } from './worker-worktree-placement.js';

export { cleanupBranchOid, executeCleanup, isVerificationWorktreePath };

export function guardCleanup(store: OrchestrationStore, e: CleanupIntent, live: (id: string) => boolean) {
  const path = pathKey(e.worktreePath);
  if (store.listResumeClaims().some(c => pathKey(c.cwd) === path || c.dispatchId === e.dispatchId)) throw new CleanupDeferred('Workspace has an unresolved resume claim');
  if (e.kind === 'run_branch.cleanup') {
    const run = store.getRun(e.runId);
    if (!run || !run.integrationRepoRootPath || pathKey(run.integrationRepoRootPath) !== pathKey(e.repoRootPath) || (run.integrationWorktreePath && pathKey(run.integrationWorktreePath) !== path) || (run.integrationBranch && run.integrationBranch !== e.worktreeBranch)) throw new CleanupAttention('Run no longer owns cleanup repository');
    if (e.worktreeBranch !== formatRunIntegrationBranchName(e.runId) || path !== pathKey(resolveRunIntegrationWorktreePath(e.repoRootPath, e.runId))) throw new CleanupAttention('Run cleanup identity mismatch');
    return;
  }
  if (e.kind === 'verify_worktree.cleanup') {
    // Host-owned detached worktree of one verification record; never a Worker's or a branch.
    const record = store.listVerifications({ runId: e.runId }).find(r => r.worktreeName === basename(path) && pathKey(r.repoRootPath) === pathKey(e.repoRootPath));
    if (!record || e.dispatchId || e.worktreeBranch || e.deleteBranch || !isVerificationWorktreePath(e.repoRootPath, e.worktreePath)) throw new CleanupAttention('Not an owned verification worktree');
    if (record.status === 'queued' || record.status === 'running') throw new CleanupDeferred('Verification still running');
    return;
  }
  const d = e.dispatchId && store.getDispatchContext(e.dispatchId);
  if (!d || d.runId !== e.runId || !d.worktreePath || pathKey(d.worktreePath) !== path || (d.repoRootPath && pathKey(d.repoRootPath) !== pathKey(e.repoRootPath)) || (!d.ownsWorktree && !(e.deleteBranch && d.ownsBranch) && !d.releasedAt)) throw new CleanupAttention('Worker cleanup identity mismatch');
  if (store.listDispatches().some(other => other.id !== d.id && !other.releasedAt && other.ownsWorktree && other.worktreePath && pathKey(other.worktreePath) === path && !store.listDispatchAncestorIds(d.id).includes(other.id))) throw new CleanupDeferred('Workspace owned by another dispatch');
  const current = store.resolveDispatchLineage(d.id) ?? d;
  if (current.id !== d.id || current.residentAfterIntegration || ACTIVE_DISPATCH_STATUSES.has(current.status) || live(current.assigneePaneId ?? current.assigneeHandle)) throw new CleanupDeferred('Workspace may still be in use');
  if (e.kind === 'review_worktree.cleanup') {
    if (!d.isDetachedReviewWorktree || e.worktreeBranch || e.deleteBranch || pathKey(dirname(path)) !== pathKey(join(dirname(e.repoRootPath), `${basename(e.repoRootPath)}.aha-worktrees`)) || !/^_review-.+-[0-9a-f]{8}$/i.test(basename(path))) throw new CleanupAttention('Not an owned review worktree');
  } else if (d.isDetachedReviewWorktree || e.worktreeBranch !== (d.branch ?? null) || (e.deleteBranch && !d.ownsBranch)) throw new CleanupAttention('Worker branch ownership mismatch');
}
