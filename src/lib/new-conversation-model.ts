import type { Workstream } from '../types';
import { isSamePath } from './git-panel-model';

/** Which tab the new-conversation dialog opens on, plus anything an entry point already knows. */
export type NewConversationTab = 'workstream' | 'session';

let lastTab: NewConversationTab = 'workstream';

/** The tab Ctrl/Cmd+N opens on: whichever the person used last. */
export function lastNewConversationTab(): NewConversationTab {
  return lastTab;
}

export function rememberNewConversationTab(tab: NewConversationTab): void {
  lastTab = tab;
}

export interface NewConversationRequest {
  tab: NewConversationTab;
  /** Repositories preselected on the Workstream tab. */
  repos?: readonly string[];
  /** Working folder preselected on the single-agent tab. */
  cwd?: string;
  /** Orchestrator preselected on the Workstream tab (still only a starting pick). */
  orchestratorCli?: string;
  /** Opened from the quick start, which records a successful creation. */
  source?: 'quick-start';
  nonce: number;
}

export type SessionSurfaceChoice = 'desktop' | 'terminal' | 'shell';

const folderName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;

/** Unique folders in first-seen order (case-insensitive on Windows paths). */
export function uniqueFolders(...lists: ReadonlyArray<readonly string[]>): string[] {
  const out: string[] = [];
  for (const list of lists) for (const path of list) if (path && !out.some((item) => isSamePath(item, path))) out.push(path);
  return out;
}

/** Workstreams for Ctrl/Cmd+K: archived ones hidden, the built-in default after the person's own. */
export function quickJumpWorkstreams<T extends Pick<Workstream, 'status' | 'isDefault'>>(list: readonly T[]): T[] {
  const open = list.filter((ws) => ws.status !== 'archived');
  return [...open.filter((ws) => !ws.isDefault), ...open.filter((ws) => ws.isDefault)];
}

export function filterFolders(folders: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...folders];
  return folders.filter((path) => path.toLowerCase().includes(q));
}

/**
 * Person-created, non-archived Workstreams that already bind this repository. The built-in default
 * Workstream holds every loose folder, so it never counts as "already used".
 */
export function workstreamsForRepo(path: string, workstreams: readonly Workstream[]): Workstream[] {
  return workstreams.filter((ws) =>
    !ws.isDefault && ws.status !== 'archived' && ws.repos.some((repo) => isSamePath(repo.rootPath, path)));
}

export interface RepoConflict {
  path: string;
  workstream: Workstream;
}

export function repoConflicts(selected: readonly string[], workstreams: readonly Workstream[]): RepoConflict[] {
  const out: RepoConflict[] = [];
  for (const path of selected) {
    const owner = workstreamsForRepo(path, workstreams)[0];
    if (owner) out.push({ path, workstream: owner });
  }
  return out;
}

/** A Workstream without a typed title is named after its first (primary) repository. */
export function workstreamTitle(typed: string, repos: readonly string[]): string {
  return typed.trim() || (repos[0] ? folderName(repos[0]) : '');
}

/** Keeps the wanted surface when the agent supports it; otherwise the closest one it does. */
export function resolveSessionSurface(
  agent: { desktop: boolean; terminal: boolean } | null | undefined,
  wanted: SessionSurfaceChoice,
): SessionSurfaceChoice {
  if (wanted === 'shell' || !agent) return wanted;
  if (wanted === 'desktop' && !agent.desktop) return agent.terminal ? 'terminal' : 'desktop';
  if (wanted === 'terminal' && !agent.terminal) return agent.desktop ? 'desktop' : 'terminal';
  return wanted;
}
