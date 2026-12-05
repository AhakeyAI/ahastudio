import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import type {
  OrchestrationReviewFinding,
  OrchestrationVerificationRecord,
} from '../orchestration/orchestration-types.js';
import type { PendingBaseSyncConflict } from '../orchestration/worker-base-sync.js';

/**
 * Swarm 2.0 domain model (docs/swarm-v2-architecture.md §4). One Swarm is a shared board plus
 * long-lived named members; there are no tasks, dispatches or follow-up chains.
 */
export type SwarmMode = 'swarm' | 'teamwork';
export type SwarmPhase = 'scoping' | 'executing' | 'landing' | 'completed';
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';
export type SwarmMemberRoleKind = 'member' | 'blind-reviewer';
export type SwarmWorkspaceMode = 'worktree' | 'inherit';
/** Who is calling a Swarm tool: the coordinator, the person, or a member by name. */
/** `lobby`: a main conversation that may start a Swarm (`start_swarm`) but coordinates none yet. */
export type SwarmCallerRole = 'coordinator' | 'user' | 'member' | 'blind-reviewer' | 'lobby';

export const SWARM_MAIN_CHANNEL = 'main';
export const SWARM_RESERVED_NAMES: ReadonlySet<string> = new Set(['coordinator', 'user', 'all', 'host', 'system']);

export interface SwarmChannel {
  name: string;
  topic: string;
  createdBy: string;
  archived: boolean;
  createdAt: string;
}

export type SwarmBlindReviewStatus = 'none' | 'running' | 'passed' | 'rejected' | 'skipped';

export interface SwarmLandingGate {
  status: 'idle' | 'verifying' | 'blind_reviewing' | 'ready' | 'awaiting_confirmation' | 'published';
  /** Integration-branch head the gate results below are bound to; any land resets them. */
  headCommit: string | null;
  verificationId: string | null;
  blindReviewRequired: boolean;
  blindReviewMemberId: string | null;
  blindReviewStatus: SwarmBlindReviewStatus;
  blindReviewCliId: string | null;
  /** True when every installed CLI already wrote code, so the reviewer could not be heterogeneous. */
  blindReviewSingleCli: boolean;
  blindReviewFindings: OrchestrationReviewFinding[];
  blindReviewSummary: string | null;
  /** Feedback nudges the reviewer already got for ending a turn without a verdict (bounded, then fail closed). */
  blindReviewNudges?: number;
  skipBlindReviewReason: string | null;
  /** When the gate started waiting for the person; a chat confirmation must come after it. */
  awaitingSince?: string | null;
  publishSummary: string | null;
  publishedCommit: string | null;
  publishedAt: string | null;
}

/** One work group of the plan; Threads on the board overview are grouped by these. */
export interface SwarmPlanThread {
  title: string;
  members: string[];
}

/**
 * Lightweight plan metadata (§5.5). For `/teamwork` it is the blueprint the person approves before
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
  targetBranch: string;
  /** `aha/run/<id>`; null until the first `land` creates it. */
  integrationBranch: string | null;
  integrationWorktreePath: string | null;
  integrationBaseCommit: string | null;
  channels: SwarmChannel[];
  /** Every CLI that wrote code landed here; the exit blind reviewer avoids all of them (I5). */
  authorCliHistory: string[];
  landingGate: SwarmLandingGate;
  /** Consecutive member-to-member wakes per unordered pair since the coordinator or person spoke. */
  peerWakeCounts: Record<string, number>;
  budget: { maxTurnsWarning: number; totalTurns: number; startedAt: string; warnedAt: string | null };
  nextSeq: number;
  /** The person's main conversation that coordinates this Swarm through `swarm-mcp-server.cjs`. */
  coordinatorSessionId?: string | null;
  /** Newest post already delivered to (or written by) the coordinator conversation. */
  coordinatorSeenSeq?: number;
  plan?: SwarmPlan | null;
  /**
   * The coordinator conversation's tier, the ceiling for every member: `full-auto` lets writers act
   * on their own inside their worktree (installs, scripts, builds) without anyone approving.
   */
  memberCeiling?: { policy: AgentSessionPolicy; network: boolean };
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
  authorCliHistory: string[];
  readOnly: boolean;
  /** A lower tier the coordinator chose for this member; the Swarm ceiling still applies. */
  policyCap?: AgentSessionPolicy;
  /** Refused requests the coordinator may get the person to grant once (newest last, bounded). */
  grantRequests?: SwarmGrantRequest[];
  /** One-shot grants the person approved in the main conversation, by request key. */
  grants?: string[];
  workspaceMode: SwarmWorkspaceMode;
  /** Where the agent runs: its own worktree, an inherited read-only path, or a blind-review snapshot. */
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  ownsBranch: boolean;
  baseCommit: string | null;
  pendingConflicts: PendingBaseSyncConflict[];
  channels: string[];
  brief: string;
  providerSessionId: string | null;
  lastSeenSeq: number;
  /** Board posts that woke this member and have not been delivered in a turn yet. */
  pendingWakeSeqs: number[];
  /** A turn whose outcome the host cannot know (crash, lost delivery); never re-sent automatically (I4). */
  lastOutcomeUnknown: boolean;
  lastError: string | null;
  lastTurnText: string | null;
  turnCount: number;
  /** Posts this member wrote during its current turn; a silent turn end tells the coordinator. */
  postsThisTurn: number;
  /** Blind reviewer only: the integration head it reviews and its read-only snapshot worktree. */
  reviewHeadCommit: string | null;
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
  /** Set on a blind reviewer's brief and report; nobody else in the team can see these posts. */
  blindScopeMemberId?: string;
  createdAt: string;
}

export interface SwarmPersistedState {
  version: number;
  sessions: SwarmSession[];
  members: SwarmMember[];
  posts: SwarmPost[];
  verifications: OrchestrationVerificationRecord[];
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
