import type { WorkerAutonomyTier } from '../orchestration/agent-permissions.js';
import { effectiveMemberPolicy, memberTier } from '../agent-runtime/autonomy.js';
import type { SwarmService } from './swarm-service.js';
import type { SwarmMember, SwarmPost, SwarmSession } from './swarm-types.js';

/** What the person's Swarm panel reads; the renderer mirrors these shapes in `src/types.ts`. */
export type SwarmSessionView = Omit<SwarmSession, 'peerWakeCounts'> & { lastSeq: number };

export interface SwarmMemberView {
  id: string;
  name: string;
  roleKind: SwarmMember['roleKind'];
  state: SwarmMember['state'];
  cliId: string;
  model: string | null;
  effort: string | null;
  readOnly: boolean;
  /** The tier the member effectively runs at (`full-auto` = autonomous inside its worktree). */
  policy: 'read-only' | 'workspace-write' | 'full-auto';
  /** What the member may do without the person: read-only, ask, accept-edits, or autonomous. */
  tier: WorkerAutonomyTier;
  lastSnapshotId?: string | null;
  queuedFor?: string;
  writeLockHolder?: string;
  parked?: boolean;
  workspaceMode: SwarmMember['workspaceMode'];
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  channels: string[];
  brief: string;
  pendingWakes: number;
  /** Permission requests waiting for the person (never the key). */
  grantRequests: Array<{ id: string; summary: string; reason: string; at: string }>;
  lastOutcomeUnknown: boolean;
  lastError: string | null;
  lastTurnText: string | null;
  turnCount: number;
  timelineHandle: string;
  createdAt: string;
  updatedAt: string;
  killedAt: string | null;
}

export interface SwarmSummaryView {
  id: string;
  mode: SwarmSession['mode'];
  phase: SwarmSession['phase'];
  title: string;
  objective: string;
  repoRootPath: string;
  workspaceKind: SwarmSession['workspaceKind'];
  coordinatorSessionId: string | null;
  memberCount: number;
  activeCount: number;
  lastSeq: number;
  createdAt: string;
  updatedAt: string;
}

export interface SwarmSnapshotView {
  session: SwarmSessionView;
  members: SwarmMemberView[];
  /** Posts after the requested `since`; the person sees every post. */
  posts: SwarmPost[];
  since: number;
  readOnly: boolean;
}

function tail(text: string | null, max: number): string | null {
  return text && text.length > max ? `…${text.slice(-max)}` : text;
}

export function memberView(service: SwarmService, member: SwarmMember, timelineHandle: string): SwarmMemberView {
  const session = service.store.getSession(member.swarmId);
  return {
    policy: session ? effectiveMemberPolicy(session, member) : member.readOnly ? 'read-only' : 'workspace-write',
    tier: session ? memberTier(session, member) : member.readOnly ? 'read-only' : 'ask',
    id: member.id, name: member.name, roleKind: member.roleKind, state: service.liveState(member), cliId: member.cliId,
    model: member.model, effort: member.effort, readOnly: member.readOnly, workspaceMode: member.workspaceMode, cwd: member.cwd,
    worktreePath: member.worktreePath, branch: member.branch, channels: [...member.channels], brief: member.brief,
    ...(member.lastSnapshotId ? { lastSnapshotId: member.lastSnapshotId } : {}),
    ...service.admission.writeStatus(member.id),
    ...(service.isMemberParked(member.id) ? { parked: true } : {}),
    pendingWakes: member.pendingWakeSeqs.length,
    grantRequests: (member.grantRequests ?? []).map((r) => ({ id: r.id, summary: r.summary, reason: r.reason, at: r.at })),
    lastOutcomeUnknown: member.lastOutcomeUnknown, lastError: member.lastError, lastTurnText: tail(member.lastTurnText, 600),
    turnCount: member.turnCount, timelineHandle, createdAt: member.createdAt, updatedAt: member.updatedAt, killedAt: member.killedAt,
  };
}

export function listSwarmSummaries(service: SwarmService): SwarmSummaryView[] {
  return service.store.listSessions()
    .map((session) => {
      const members = service.store.listMembers(session.id).filter((m) => m.roleKind === 'member');
      return {
        id: session.id, mode: session.mode, phase: session.phase, title: session.title, objective: session.objective,
        repoRootPath: session.repoRootPath, workspaceKind: session.workspaceKind, coordinatorSessionId: session.coordinatorSessionId ?? null,
        memberCount: members.length,
        activeCount: members.filter((m) => m.state !== 'killed').length, lastSeq: session.nextSeq - 1,
        createdAt: session.createdAt, updatedAt: session.updatedAt,
      };
    })
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function buildSwarmSnapshot(
  service: SwarmService, swarmId: string, since = 0, timelineHandle: (memberId: string) => string,
): SwarmSnapshotView {
  const session = service.requireSession(swarmId);
  const { peerWakeCounts: _counts, ...rest } = session;
  return {
    session: structuredClone({ ...rest, lastSeq: session.nextSeq - 1 }),
    members: service.store.listMembers(swarmId).map((m) => memberView(service, m, timelineHandle(m.id))),
    posts: service.store.listPosts(swarmId).filter((p) => p.seq > since).map((p) => structuredClone(p)),
    since,
    readOnly: service.store.isReadOnly() || service.store.isSessionReadOnly(swarmId),
  };
}
