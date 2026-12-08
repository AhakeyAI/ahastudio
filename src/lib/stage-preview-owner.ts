// Which sidebar project a main-stage file / diff preview tab belongs to. Kept apart from
// stage-preview.ts so that module stays dependency-free for the stage store and its tests.

import { isPathInside } from './git-panel-model';

export interface PreviewOwnerInput {
  /** Root the previewed path lives in (the Git root of a diff, the files root of a file). */
  rootPath: string;
  /** The folder the workspace currently shows (may be an internal Orchestrator folder). */
  selectedCwd: string | undefined;
  /** Sidebar project folders, in sidebar order. */
  projectFolders: readonly string[];
  /** Internal Orchestrator working folders; a preview tab must never be filed under one. */
  internalCwds: readonly string[];
  /** Folder an already-open tab for the same target belongs to, if any. */
  existingCwd?: string | undefined;
}

const isInternal = (path: string, internal: readonly string[]) => internal.some((dir) => isPathInside(dir, path));

/**
 * The owning folder: an open tab keeps its folder; otherwise the shown folder when it contains the
 * file, else the deepest project folder that contains it, else the file's root itself. Never an
 * internal Orchestrator folder, so opening from an Orchestrator tab cannot leak that folder into
 * the project list.
 */
export function resolvePreviewOwner(input: PreviewOwnerInput): string {
  const { rootPath, selectedCwd, projectFolders, internalCwds, existingCwd } = input;
  const usable = (path: string | undefined): path is string => Boolean(path) && !isInternal(path!, internalCwds);
  if (usable(existingCwd)) return existingCwd;
  if (usable(selectedCwd) && isPathInside(selectedCwd, rootPath)) return selectedCwd;
  const containing = projectFolders
    .filter((folder) => usable(folder) && isPathInside(folder, rootPath))
    .sort((a, b) => b.length - a.length);
  // No project holds it (e.g. a Workstream worktree outside every project): the repository itself.
  return containing[0] ?? rootPath;
}
