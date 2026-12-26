import type { GitStatusResult } from '../types';
import type { TaskWorktreeRef } from './workstream-panel-model';

export type GitShortcutTab = 'changes' | 'worktrees';

/** The exact worktree a Workstream shortcut asks the right panel's Git tabs to show. */
export interface GitViewTarget {
  tab: GitShortcutTab;
  workstreamId: string | null;
  taskId: string | null;
  agentId: string;
  handle: string;
  branch: string | null;
  worktreePath: string;
  repoRootPath: string | null;
  /** Banner text when the target is a repository rather than one agent's worktree. */
  label?: string;
}

export function gitViewTargetFromRef(ref: TaskWorktreeRef, tab: GitShortcutTab, taskId: string | null): GitViewTarget {
  return {
    tab,
    workstreamId: ref.workstreamId,
    taskId,
    agentId: ref.agentId,
    handle: ref.handle,
    branch: ref.branch,
    worktreePath: ref.worktreePath,
    repoRootPath: ref.repoRootPath,
  };
}

export type GitViewResolution =
  | { source: 'terminal'; cwd: string | undefined }
  | { source: 'target'; state: 'ready'; cwd: string }
  | { source: 'target'; state: 'loading'; cwd: string }
  | { source: 'target'; state: 'unavailable'; reason: string };

/**
 * Which directory the Changes / Worktrees tabs show. With an explicit target the terminal `cwd` is never
 * used: an unreadable target reports why instead of silently showing another repository.
 */
export function resolveGitView(input: {
  tab: GitShortcutTab;
  target: GitViewTarget | null;
  terminalCwd: string | undefined;
  /** Git status of `target.worktreePath` (null while it loads). */
  targetStatus: GitStatusResult | null;
}): GitViewResolution {
  const { tab, target, terminalCwd, targetStatus } = input;
  if (!target) return { source: 'terminal', cwd: terminalCwd };
  const worktreePath = target.worktreePath.trim();
  if (!worktreePath) return { source: 'target', state: 'unavailable', reason: '该任务没有可查看的工作树路径。' };
  if (tab === 'worktrees') {
    // Any worktree of the repository lists them all; the repository root is the stable choice.
    return { source: 'target', state: 'ready', cwd: target.repoRootPath?.trim() || worktreePath };
  }
  if (!targetStatus) return { source: 'target', state: 'loading', cwd: worktreePath };
  if (!targetStatus.ok) return { source: 'target', state: 'unavailable', reason: `无法读取该工作树的 Git 状态：${targetStatus.error}` };
  if (!targetStatus.isGitRepo) return { source: 'target', state: 'unavailable', reason: '该路径已不是 Git 工作树（可能已被删除或移走）。' };
  return { source: 'target', state: 'ready', cwd: worktreePath };
}

/** Short label of what the panel is showing, for the banner above the Git tabs. */
export function gitViewTargetLabel(target: GitViewTarget): string {
  if (target.label) return target.label;
  return `@${target.handle} · ${target.branch ?? '(detached)'}`;
}
