import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FULL_GIT_OID, runGitCommand } from '../git/git-exec.js';
import { OrchestrationError } from './orchestration-types.js';
import {
  captureWorkerSnapshotOid,
  detectIgnoredFileCollisions,
  detectMergeTreeConflicts,
  isGitCommitAncestor,
} from './worker-git-integration.js';

/**
 * `manage_worker action="sync_base"` Git steps (PR 7C). The preview is read-only: it merges the
 * Worker's immutable snapshot with the target base in memory (`git merge-tree`). Only a clean
 * preview is applied, and only while the worktree still holds that exact snapshot; a conflict
 * leaves every byte of the worktree as it was.
 */
export type WorkerBaseSyncStatus = 'clean' | 'up_to_date' | 'conflict' | 'unverifiable';

/**
 * A file an earlier sync handed to the original Worker: the target it must be rebased onto and the
 * snapshot it conflicted in. Entries accumulate across attempts (partial fixes, a target that moved
 * on with new conflicts) until one sync succeeds, so a resolved file is never merged against its old
 * target again.
 */
export interface PendingBaseSyncConflict {
  file: string;
  targetCommit: string;
  snapshotOid: string;
}

export const MAX_PENDING_BASE_SYNC_CONFLICTS = 200;

export interface WorkerBaseSyncPreview {
  status: WorkerBaseSyncStatus;
  headCommit: string;
  snapshotOid: string;
  targetCommit: string;
  mergeBase: string | null;
  mergedTreeOid: string | null;
  conflictFiles: string[];
  ignoredCollisionFiles: string[];
  /** Files of a prior conflict the Worker has not touched since; nothing is applied while any remain. */
  unresolvedFiles: string[];
  /** Files of a prior conflict whose Worker version is taken as already rebased onto that target. */
  resolvedFiles: string[];
  /** Repository-relative POSIX paths the sync rewrites in the worktree. */
  changedFiles: string[];
  /** What a sync that did not apply must remember for the next attempt; empty after a clean result. */
  pendingConflicts: PendingBaseSyncConflict[];
  reason?: string;
}

const SYNTHETIC_COMMIT_ENV = {
  GIT_AUTHOR_NAME: 'AhaStation Sync',
  GIT_AUTHOR_EMAIL: 'sync@ahastation.local',
  GIT_AUTHOR_DATE: '1970-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'AhaStation Sync',
  GIT_COMMITTER_EMAIL: 'sync@ahastation.local',
  GIT_COMMITTER_DATE: '1970-01-01T00:00:00Z',
};

async function git(cwd: string, args: string[], opts: { env?: Record<string, string>; readOnly?: boolean } = {}): Promise<string> {
  const res = await runGitCommand(args, { cwd, timeoutMs: 30_000, ...opts });
  if (res.exitCode !== 0) throw new Error(res.stderr.trim() || res.stdout.trim() || `git ${args[0]} failed`);
  return res.stdout;
}

async function treeOf(cwd: string, commit: string): Promise<string> {
  return (await git(cwd, ['rev-parse', '--verify', `${commit}^{tree}`], { readOnly: true })).trim();
}

/** The blob at `path` in `commit`, or null when the path is absent. */
async function blobAt(cwd: string, commit: string, path: string): Promise<string | null> {
  const res = await runGitCommand(['rev-parse', '--verify', '--quiet', `${commit}:${path}`], { cwd, readOnly: true, timeoutMs: 10_000 });
  const oid = res.exitCode === 0 ? res.stdout.trim() : '';
  return FULL_GIT_OID.test(oid) ? oid : null;
}

async function commitExists(cwd: string, oid: string): Promise<boolean> {
  const res = await runGitCommand(['cat-file', '-e', `${oid}^{commit}`], { cwd, readOnly: true, timeoutMs: 10_000 }).catch(() => null);
  return Boolean(res && res.exitCode === 0);
}

/**
 * A merge base in which the prior conflict files already hold the version from the target the
 * Worker resolved against, so the Worker's resolution of those files wins over that target while
 * every other path, and any later target change to those files, still merges three-way.
 */
async function buildResolvedMergeBase(cwd: string, mergeBase: string, entries: readonly PendingBaseSyncConflict[]): Promise<string> {
  const tempDir = mkdtempSync(join(tmpdir(), 'aha-sync-base-'));
  const env = { ...SYNTHETIC_COMMIT_ENV, GIT_INDEX_FILE: join(tempDir, 'index') };
  try {
    await git(cwd, ['read-tree', mergeBase], { env });
    for (const { file, targetCommit } of entries) {
      const entry = (await git(cwd, ['ls-tree', '-z', targetCommit, '--', file], { readOnly: true })).split('\0')[0] ?? '';
      const match = /^(\d{6}) blob ([0-9a-f]{40,64})\t/.exec(entry);
      if (match) await git(cwd, ['update-index', '--add', '--cacheinfo', `${match[1]},${match[2]},${file}`], { env });
      else if (!entry) await git(cwd, ['update-index', '--force-remove', '--', file], { env });
      else throw new Error(`${file} is not a regular file in ${targetCommit.slice(0, 10)}`);
    }
    const tree = (await git(cwd, ['write-tree'], { env })).trim();
    return (await git(cwd, ['commit-tree', tree, '-p', mergeBase, '-m', 'AhaStation sync_base resolved merge base'], { env })).trim();
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Read-only: what merging `targetCommit` into the Worker's snapshot would do. */
export async function previewWorkerBaseSync(opts: {
  worktreePath: string;
  headCommit: string;
  snapshotOid: string;
  targetCommit: string;
  pendingConflicts?: readonly PendingBaseSyncConflict[] | null;
}): Promise<WorkerBaseSyncPreview> {
  const { worktreePath: cwd, headCommit, snapshotOid, targetCommit } = opts;
  for (const oid of [headCommit, snapshotOid, targetCommit]) {
    if (!FULL_GIT_OID.test(oid)) throw new OrchestrationError('invalid_argument', `Invalid Git object id: ${oid}`);
  }
  const base: WorkerBaseSyncPreview = {
    status: 'up_to_date', headCommit, snapshotOid, targetCommit, mergeBase: null, mergedTreeOid: null,
    conflictFiles: [], ignoredCollisionFiles: [], unresolvedFiles: [], resolvedFiles: [], changedFiles: [], pendingConflicts: [],
  };
  if (headCommit === targetCommit || await isGitCommitAncestor(cwd, targetCommit, headCommit)) return base;
  const mergeBaseRes = await runGitCommand(['merge-base', targetCommit, snapshotOid], { cwd, readOnly: true, timeoutMs: 15_000 });
  const mergeBase = mergeBaseRes.exitCode === 0 ? mergeBaseRes.stdout.trim() : '';
  if (!FULL_GIT_OID.test(mergeBase)) {
    return { ...base, status: 'unverifiable', reason: 'The Worker snapshot and the target base share no common Git ancestor.' };
  }

  // Entries whose target was rewritten (no longer an ancestor of this target) merge normally again.
  const pending: PendingBaseSyncConflict[] = [];
  for (const entry of opts.pendingConflicts ?? []) {
    if (!FULL_GIT_OID.test(entry.targetCommit) || !FULL_GIT_OID.test(entry.snapshotOid)) continue;
    if (pending.some((e) => e.file === entry.file)) continue;
    if (entry.targetCommit === targetCommit || await isGitCommitAncestor(cwd, entry.targetCommit, targetCommit)) pending.push({ ...entry });
  }
  const unresolvedFiles: string[] = [];
  for (const entry of pending) {
    // A conflict snapshot that is gone (garbage-collected) cannot prove the file is untouched.
    if (await commitExists(cwd, entry.snapshotOid) &&
        await blobAt(cwd, entry.snapshotOid, entry.file) === await blobAt(cwd, snapshotOid, entry.file)) unresolvedFiles.push(entry.file);
  }
  if (unresolvedFiles.length > 0) {
    return {
      ...base, status: 'conflict', mergeBase, conflictFiles: unresolvedFiles, unresolvedFiles, pendingConflicts: pending,
      reason: 'The Worker has not changed these conflicting files since they were reported.',
    };
  }
  let mergeBaseOverride: string | undefined;
  if (pending.length > 0) {
    try {
      mergeBaseOverride = await buildResolvedMergeBase(cwd, mergeBase, pending);
    } catch (error) {
      return { ...base, status: 'unverifiable', mergeBase, pendingConflicts: pending, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const resolvedFiles = pending.map((e) => e.file);

  const merged = await detectMergeTreeConflicts(cwd, targetCommit, snapshotOid, mergeBaseOverride);
  if (merged.status !== 'clean' || !merged.treeOid) {
    const status = merged.status === 'clean' ? 'unverifiable' : merged.status;
    // A file that conflicts again (its target moved on) is re-reported against this target.
    const reported = status === 'conflict' ? merged.conflictFiles : [];
    return {
      ...base, status, mergeBase, conflictFiles: merged.conflictFiles,
      resolvedFiles: resolvedFiles.filter((f) => !reported.includes(f)),
      pendingConflicts: [
        ...pending.filter((e) => !reported.includes(e.file)),
        ...reported.map((file) => ({ file, targetCommit, snapshotOid })),
      ].slice(0, MAX_PENDING_BASE_SYNC_CONFLICTS),
      ...(merged.reason ? { reason: merged.reason } : {}),
    };
  }
  // Incoming tracked files must not silently replace ignored local files (e.g. `.env`) in the worktree.
  const ignoredCollisionFiles = await detectIgnoredFileCollisions(cwd, snapshotOid, snapshotOid, merged.treeOid);
  if (ignoredCollisionFiles.length > 0) {
    return {
      ...base, status: 'conflict', mergeBase, conflictFiles: [], ignoredCollisionFiles, resolvedFiles, pendingConflicts: pending,
      reason: 'Incoming files would overwrite ignored local files in the Worker worktree.',
    };
  }
  const changed = await git(cwd, ['diff', '--name-only', '-z', snapshotOid, merged.treeOid], { readOnly: true });
  return {
    ...base, status: 'clean', mergeBase, mergedTreeOid: merged.treeOid, resolvedFiles,
    changedFiles: changed.split('\0').map((p) => p.replace(/\\/g, '/')).filter(Boolean),
  };
}

async function writeWorktree(cwd: string, tree: string, head: string): Promise<void> {
  await git(cwd, ['read-tree', '--reset', '-u', tree]);
  await git(cwd, ['reset', '--quiet', '--soft', head]);
  // Back to "uncommitted changes on top of HEAD", the shape Workers leave for integration.
  await git(cwd, ['reset', '--quiet']);
}

/**
 * Writes a clean preview into the worktree: HEAD moves to the target base and the merged tree is
 * left as uncommitted changes. Refuses when the worktree moved since the preview, and restores the
 * previous snapshot if the result does not match the merged tree exactly.
 */
export async function applyWorkerBaseSync(worktreePath: string, preview: WorkerBaseSyncPreview): Promise<{ snapshotOid: string }> {
  if (preview.status !== 'clean' || !preview.mergedTreeOid) {
    throw new OrchestrationError('operation_rejected', 'Only a clean sync preview can be applied.');
  }
  const live = await captureWorkerSnapshotOid(worktreePath);
  if (live.snapshotOid !== preview.snapshotOid || live.headCommit !== preview.headCommit) {
    throw new OrchestrationError('operation_rejected',
      `Files in ${worktreePath} changed after the sync pre-check. The worktree was left as it is; retry once it is quiet.`,
      { code: 'worktree_still_changing' });
  }
  const previousTree = await treeOf(worktreePath, preview.snapshotOid);
  try {
    await writeWorktree(worktreePath, preview.mergedTreeOid, preview.targetCommit);
    const after = await captureWorkerSnapshotOid(worktreePath);
    if (!after.snapshotOid || after.headCommit !== preview.targetCommit ||
        await treeOf(worktreePath, after.snapshotOid) !== preview.mergedTreeOid) {
      throw new Error('the synced worktree does not match the merged tree');
    }
    return { snapshotOid: after.snapshotOid };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    try {
      await writeWorktree(worktreePath, previousTree, preview.headCommit);
      const restored = await captureWorkerSnapshotOid(worktreePath, { rejectStagedDivergence: false });
      if (!restored.snapshotOid || await treeOf(worktreePath, restored.snapshotOid) !== previousTree) throw new Error('restored tree differs');
    } catch (restoreError) {
      throw new OrchestrationError('worktree_failed',
        `Sync base failed (${detail}) and the previous worktree state could not be restored (${restoreError instanceof Error ? restoreError.message : String(restoreError)}). Inspect ${worktreePath} before continuing; the previous snapshot is ${preview.snapshotOid}.`,
        { code: 'sync_restore_failed', snapshotOid: preview.snapshotOid });
    }
    throw new OrchestrationError('worktree_failed', `Sync base failed: ${detail}. The worktree was restored to its previous state.`,
      { code: 'sync_apply_failed' });
  }
}
