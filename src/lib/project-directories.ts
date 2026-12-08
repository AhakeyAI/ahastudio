import type { Workstream } from '../types';
import { isSamePath } from './git-panel-model';

export const PROJECT_DIRECTORY_LIMIT = 20;

/**
 * Remembers a project folder for the sidebar. A folder already listed keeps its place, so
 * clicking a project never reorders the list; a new one goes to the top.
 */
export function rememberProjectDirectory(list: readonly string[], path: string, limit = PROJECT_DIRECTORY_LIMIT): string[] {
  if (list.some((item) => isSamePath(item, path))) return [...list];
  return [path, ...list].slice(0, limit);
}

/**
 * Orchestrator working folders that are not a project of their own Workstream (e.g. the default
 * 「未分类 Workstream」 runs in the home folder). Opening such an Orchestrator must not add the
 * folder to the sidebar's project list.
 */
export function internalOrchestratorCwds(workstreams: readonly Workstream[]): string[] {
  return workstreams
    .filter((ws) => ws.orchestratorCwd && !ws.repos.some((repo) => isSamePath(repo.rootPath, ws.orchestratorCwd)))
    .map((ws) => ws.orchestratorCwd);
}

/** True when `path` is one of `internal` and the person did not add it as a project themselves. */
export function isInternalFolder(path: string, internal: readonly string[], explicit: readonly string[]): boolean {
  return internal.some((item) => isSamePath(item, path)) && !explicit.some((item) => isSamePath(item, path));
}
