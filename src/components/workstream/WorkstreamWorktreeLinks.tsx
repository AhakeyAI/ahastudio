import { GitBranch, GitFork } from 'lucide-react';
import type { TaskWorktreeRef } from '../../lib/workstream-panel-model';

export type GitShortcutTab = 'changes' | 'worktrees';

/** Branch / worktree chips of one task with shortcuts to the right panel's Changes and Worktrees tabs. */
export function WorkstreamWorktreeLinks({
  refs,
  onOpenGitTab,
}: {
  refs: readonly TaskWorktreeRef[];
  onOpenGitTab?: (tab: GitShortcutTab) => void;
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
          </li>
        ))}
      </ul>
      {onOpenGitTab && (
        <div className="ws-wt-actions">
          <button type="button" className="swarm-mini-btn" onClick={() => onOpenGitTab('changes')}>
            <GitBranch size={11} /> 查看变更
          </button>
          <button type="button" className="swarm-mini-btn" onClick={() => onOpenGitTab('worktrees')}>
            <GitFork size={11} /> 打开工作树
          </button>
        </div>
      )}
      <p className="swarm-muted ws-wt-hint">改动保留在各 Agent 自己的 worktree / 分支里；宿主不会自动合入主线或推送，请在 Git / IDE / PR 中自行审查与合并。</p>
    </div>
  );
}
