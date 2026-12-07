import { GitBranch, GitFork } from 'lucide-react';
import { gitViewTargetFromRef, type GitViewTarget } from '../../lib/git-view-target';
import type { TaskWorktreeRef } from '../../lib/workstream-panel-model';

export type { GitShortcutTab, GitViewTarget } from '../../lib/git-view-target';

/**
 * Branch / worktree rows of one task. Every row has its own shortcuts, and each shortcut carries that
 * row's exact worktree so the right panel never falls back to the terminal's repository.
 */
export function WorkstreamWorktreeLinks({
  refs,
  taskId = null,
  onOpenGitTarget,
}: {
  refs: readonly TaskWorktreeRef[];
  taskId?: string | null;
  onOpenGitTarget?: (target: GitViewTarget) => void;
}) {
  if (refs.length === 0) return null;
  return (
    <div className="ws-wt-links">
      <ul className="ws-wt-list">
        {refs.map((ref) => (
          <li key={ref.worktreePath} title={ref.worktreePath}>
            <GitBranch size={11} aria-hidden="true" />
            <code>{ref.branch ?? '(detached)'}</code>
            <span className="swarm-muted">@{ref.handle}{ref.archived ? ' · 已归档' : ''}</span>
            {onOpenGitTarget && (
              <span className="ws-wt-actions">
                <button
                  type="button"
                  className="swarm-mini-btn"
                  title={`查看 ${ref.worktreePath} 的变更`}
                  onClick={() => onOpenGitTarget(gitViewTargetFromRef(ref, 'changes', taskId))}
                >
                  <GitBranch size={11} /> 查看变更
                </button>
                <button
                  type="button"
                  className="swarm-mini-btn"
                  title={`在 ${ref.repoRootPath ?? ref.worktreePath} 的工作树列表中查看`}
                  onClick={() => onOpenGitTarget(gitViewTargetFromRef(ref, 'worktrees', taskId))}
                >
                  <GitFork size={11} /> 打开工作树
                </button>
              </span>
            )}
          </li>
        ))}
      </ul>
      <p className="swarm-muted ws-wt-hint">改动保留在各 Agent 自己的 worktree / 分支里；宿主不会自动提交、合入主线或推送，请在右栏「变更」「工作树」或 Git / IDE / PR 中自行审查、提交与合并。</p>
    </div>
  );
}
