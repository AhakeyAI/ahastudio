import { isSamePath } from './git-panel-model';

/**
 * Sidebar grouping of terminal windows by project folder. The v1 orchestration parent-child
 * worker lineage is retired (W4b): windows are flat, but a terminal opened inside an
 * auto-managed `<repo>.aha-worktrees/<branch>` directory still groups under its main
 * repository folder so worktree terminals stay with their project.
 */
export interface SidebarWindowLineageItem<TWin extends { id: string; cwd?: string }> {
  win: TWin;
  effectiveFolder: string | undefined;
  depth: number;
}

export function isAutoManagedWorktreeFolder(path: string): boolean {
  return /[\\/][^\\/]+\.aha-worktrees(?:[\\/]|$)/i.test(path);
}

export function inferMainRepoFromAutoWorktree(path: string | undefined): string | null {
  if (!path) return null;
  const match = /^(.*?)([\\/])([^\\/]+)\.aha-worktrees(?:[\\/].*)?$/i.exec(path);
  if (!match) return null;
  const parentDir = match[1] ?? '';
  const sep = match[2] ?? '/';
  const repoName = match[3] ?? '';
  if (!repoName) return null;
  return parentDir ? `${parentDir}${sep}${repoName}` : `${sep}${repoName}`;
}

export function buildSidebarWindowLineage<TWin extends { id: string; cwd?: string }>(
  windows: readonly TWin[],
  defaultCwd?: string,
): SidebarWindowLineageItem<TWin>[] {
  return windows.map((win) => {
    const cwd = win.cwd;
    const mainRepo = cwd && isAutoManagedWorktreeFolder(cwd) ? inferMainRepoFromAutoWorktree(cwd) : null;
    return {
      win,
      effectiveFolder: mainRepo ?? cwd ?? defaultCwd,
      depth: 0,
    };
  });
}

export function filterLineageForFolder<TWin extends { id: string; cwd?: string }>(
  lineage: readonly SidebarWindowLineageItem<TWin>[],
  folderPath: string | undefined,
): SidebarWindowLineageItem<TWin>[] {
  if (!folderPath) return [];
  return lineage.filter(
    (item) => Boolean(item.effectiveFolder && isSamePath(item.effectiveFolder, folderPath)),
  );
}

/** Renderer terminal leaf id for a PTY a companion CLI spawned through terminal control (`local-<terminalId>`). */
export function leafIdForSpawnedPty(ptyId: string): string | null {
  if (!ptyId.startsWith('local-')) return null;
  const leafId = ptyId.slice('local-'.length);
  return /^[a-zA-Z0-9._-]{1,128}$/.test(leafId) ? leafId : null;
}
