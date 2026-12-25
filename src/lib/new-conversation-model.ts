import type { AgentDriverId, AgentSessionInfo, Workstream } from '../types';
import { isSamePath } from './git-panel-model';

/** What an entry point already knows when it opens the new-Workstream dialog. */
export interface NewWorkstreamRequest {
  /** Repository preselected in the form. */
  repo?: string;
  /** Orchestrator preselected in the form (still only a starting pick). */
  orchestratorCli?: string;
  /** Opened from the quick start, which records a successful creation. */
  source?: 'quick-start';
  nonce: number;
}

/** Unique folders in first-seen order (case-insensitive on Windows paths). */
export function uniqueFolders(...lists: ReadonlyArray<readonly string[]>): string[] {
  const out: string[] = [];
  for (const list of lists) for (const path of list) if (path && !out.some((item) => isSamePath(item, path))) out.push(path);
  return out;
}

type EmptyCheck = Pick<AgentSessionInfo, 'title' | 'status' | 'sessionRole' | 'swarmId' | 'handoff' | 'queued'>;

/**
 * A person's own conversation nothing was said in yet. The host names a conversation with its first
 * message, so an untitled one is still empty; a running, ended or handed-over one never counts.
 */
export function isEmptySession(session: EmptyCheck): boolean {
  return !session.title
    && (session.status === 'idle' || session.status === 'starting' || session.status === 'suspended')
    && session.sessionRole !== 'orchestrator' && session.sessionRole !== 'member'
    && !session.swarmId && !session.handoff && !session.queued?.length;
}

/** The open tab 「新建对话」 returns to instead of stacking up blank conversations in one folder. */
export function reusableEmptyTab<W extends { id: string; type: string; workerId?: string | undefined }>(
  windows: readonly W[],
  sessions: readonly (EmptyCheck & Pick<AgentSessionInfo, 'id' | 'cwd' | 'provider'>)[],
  opts: { cwd: string | undefined; provider: AgentDriverId; hasDraft: (sessionId: string) => boolean },
): W | null {
  if (!opts.cwd) return null;
  for (const win of windows) {
    if (win.type !== 'agent-session' || !win.workerId) continue;
    const session = sessions.find((item) => item.id === win.workerId);
    if (session && session.provider === opts.provider && isEmptySession(session)
      && isSamePath(session.cwd, opts.cwd) && !opts.hasDraft(session.id)) return win;
  }
  return null;
}

/** Workstreams for Ctrl/Cmd+K: archived ones hidden, the built-in default after the person's own. */
export function quickJumpWorkstreams<T extends Pick<Workstream, 'status' | 'isDefault'>>(list: readonly T[]): T[] {
  const open = list.filter((ws) => ws.status !== 'archived');
  return [...open.filter((ws) => !ws.isDefault), ...open.filter((ws) => ws.isDefault)];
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
