import { Suspense, lazy, memo, type ComponentProps } from 'react';
import type { WorkspaceRightPanel } from '../WorkspaceRightPanel';

const LazyWorkspaceRightPanel = lazy(() =>
  import('../WorkspaceRightPanel').then((m) => ({ default: m.WorkspaceRightPanel })),
);

/**
 * Mounts and code-splits the right panel (Git, files, worktrees, Workstream / Swarm, Memory) only
 * while it is open. Memoized so workspace terminal heartbeats never re-render it unnecessarily.
 */
export const WorkspaceRightPanelHost = memo(function WorkspaceRightPanelHost({
  open,
  ...props
}: { open: boolean } & ComponentProps<typeof WorkspaceRightPanel>) {
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <LazyWorkspaceRightPanel {...props} />
    </Suspense>
  );
});
