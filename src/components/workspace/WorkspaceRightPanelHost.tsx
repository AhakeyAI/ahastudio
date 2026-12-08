import { memo, type ComponentProps } from 'react';
import { WorkspaceRightPanel } from '../WorkspaceRightPanel';

/**
 * Mounts the right panel (Git, files, worktrees, Workstream / Swarm) only while it is open. Memoized:
 * the workspace re-renders on every terminal heartbeat, and the panel's props are kept stable.
 */
export const WorkspaceRightPanelHost = memo(function WorkspaceRightPanelHost({
  open,
  ...props
}: { open: boolean } & ComponentProps<typeof WorkspaceRightPanel>) {
  if (!open) return null;
  return <WorkspaceRightPanel {...props} />;
});
