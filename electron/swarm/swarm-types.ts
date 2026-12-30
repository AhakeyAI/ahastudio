import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import type { PermissionCeiling, WorkerPolicyCap } from '../orchestration/agent-permissions.js';
import type { GitIntegrationRecord, GitPendingAction } from '../agent-runtime/git-delivery-tools.js';
import type { GitDeliveryCeiling, GitDeliveryTargetConfig } from '../agent-runtime/git-delivery-policy.js';
import type { WorktreeBaseline } from '../git/git-controlled-commit.js';

/**
 * Swarm 2.0 domain model (docs/architecture.md). One Swarm is a shared board plus
 * long-lived named members; there are no tasks, dispatches or follow-up chains.
 *
 * ADR D7.1: there is no host verification, blind review, or retired v1 publish pipeline. Members
 * edit inside their own isolated Git worktrees; commits, pushes, and integration follow the
 * person-scoped managed Git tools and ceilings (see docs/adr-d7-1-managed-git-delivery.md).
 */
export type SwarmMode = 'swarm' | 'teamwork';
export type SwarmPhase = 'scoping' | 'executing' | 'completed';
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';
export type SwarmMemberRoleKind = 'member';
export type SwarmWorkspaceMode = 'worktree' | 'shared-folder' | 'inherit';
/** Who is calling a Swarm tool: the coordinator, the person, or a member by name. */
/** `lobby`: a main conversation that may start a Swarm (`start_swarm`) but coordinates none yet. */
export type SwarmCallerRole = 'coordinator' | 'user' | 'member' | 'lobby';

export const SWARM_MAIN_CHANNEL = 'main';
export const SWARM_RESERVED_NAMES: ReadonlySet<string> = new Set(['coordinator', 'user', 'all', 'host', 'system']);

export interface SwarmChannel {
  name: string;
  topic: string;
  createdBy: string;
  archived: boolean;
  createdAt: string;
}

/** One work group of the plan; Threads on the board overview are grouped by these. */
export interface SwarmPlanThread {
  title: string;
  members: string[];
}

/**
 * Lightweight plan metadata. For `/teamwork` it is the blueprint the person approves before
 * any member may be added; for `/swarm` it only groups members into Threads on the overview.
 */
export interface SwarmPlan {
  summary: string;
  inScope: string[];
  outOfScope: string[];
  acceptanceChecks: string[];
  threads: SwarmPlanThread[];
  proposedAt: string;
  approvedAt: string | null;
  approvedBy: 'person' | null;
}

export interface SwarmSession {
  id: string;
  mode: SwarmMode;
  phase: SwarmPhase;
  title: string;
  objective: string;
  repoRootPath: string;
  workspaceKind: 'git' | 'folder';
  targetBranch: string | null;
  channels: SwarmChannel[];
  /** Consecutive member-to-member wakes per unordered pair since the coordinator or person spoke. */
  peerWakeCounts: Record<string, number>;
  budget: { maxTurnsWarning: number; totalTurns: number; startedAt: string; warnedAt: string | null };
  nextSeq: number;
  /** The person's main conversation that coordinates this Swarm through the Swarm plane of `agent-mcp-server.cjs`. */
  coordinatorSessionId?: string | null;
  /** Newest post already delivered to (or written by) the coordinator conversation. */
  coordinatorSeenSeq?: number;
  plan?: SwarmPlan | null;
  /**
   * The coordinator conversation's running permission, the ceiling for every member: `auto` /
   * `full-access` let writers act on their own inside their worktree (installs, scripts, builds),
   * `accept-edits` auto-allows only confined file edits, `ask` keeps the read-only whitelist.
   */
  memberCeiling?: PermissionCeiling;
  /** D7.1 managed Git delivery, set only by the person; missing (legacy) = `keep-changes`. */
  gitDeliveryConfig?: GitDeliveryTargetConfig | null;
  /** The delivery level the person asked for; null = local commits only. */
  gitDeliveryGoal?: GitDeliveryCeiling | null;
  /** The coordinator's integration with its write-ahead `pendingAction`. */
  gitIntegration?: GitIntegrationRecord | null;
  createdAt: string;
  updatedAt: string;
  hostId: 'local';
}

export interface SwarmMember {
  id: string;
  swarmId: string;
  name: string;
  roleKind: SwarmMemberRoleKind;
  state: SwarmMemberState;
  cliId: string;
  model: string | null;
  effort: string | null;
  readOnly: boolean;
  /** A lower tier the coordinator chose for this member; the Swarm ceiling still applies. */
  policyCap?: WorkerPolicyCap;
  /** Refused requests the coordinator may get the person to grant once (newest last, bounded). */
  grantRequests?: SwarmGrantRequest[];
  /** One-shot grants the person approved in the main conversation, by request key. */
  grants?: string[];
  workspaceMode: SwarmWorkspaceMode;
  lastSnapshotId?: string | null;
  /** Immutable identity, not a reusable display name, for a read-only inherited tree. */
  inheritedFromId?: string;
  /** Where the agent runs: its own worktree or an inherited read-only path. */
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  ownsBranch: boolean;
  baseCommit: string | null;
  /** Worktree state captured when the worktree was created; `GitCommit` refuses without it. */
  gitBaseline?: WorktreeBaseline | null;
  /** Write-ahead record of this member's own managed commit / push (I4). */
  gitPendingAction?: GitPendingAction | null;
  /** Set for a temporary integration member working in the integration worktree. */
  integrationId?: string | null;
  channels: string[];
  brief: string;
  providerSessionId: string | null;
  lastSeenSeq: number;
  /** Board posts that woke this member and have not been delivered in a turn yet. */
  pendingWakeSeqs: number[];
  /** A turn whose outcome the host cannot know (crash, lost delivery); never re-sent automatically (I4). */
  lastOutcomeUnknown: boolean;
  lastBoundaryAudit?: string;
  lastError: string | null;
  lastTurnText: string | null;
  turnCount: number;
  /** Posts this member wrote during its current turn; a silent turn end tells the coordinator. */
  postsThisTurn: number;
  createdAt: string;
  updatedAt: string;
  killedAt: string | null;
}

export interface SwarmGrantRequest {
  id: string;
  /** Tool plus normalized command or paths; an identical retry consumes a grant. */
  key: string;
  summary: string;
  reason: string;
  at: string;
}

export interface SwarmPost {
  seq: number;
  swarmId: string;
  channel: string;
  from: string;
  text: string;
  mentions: string[];
  channelMentions: string[];
  refs: number[];
  isDone: boolean;
  replyToSeq?: number;
  /** Legacy read-only blind-review scope from pre-D7 snapshots; never set on newly created posts. */
  blindScopeMemberId?: string;
  createdAt: string;
}

export interface SwarmPersistedState {
  version: number;
  sessions: SwarmSession[];
  members: SwarmMember[];
  posts: SwarmPost[];
}

export interface SwarmCaller {
  swarmId: string;
  role: SwarmCallerRole;
  /** `coordinator`, `user`, or the member name. */
  name: string;
  memberId: string | null;
  /** The person's main conversation behind a coordinator or lobby token. */
  sessionId?: string;
}
