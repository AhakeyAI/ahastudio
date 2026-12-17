import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import type { PermissionCeiling, WorkerPolicyCap } from '../orchestration/agent-permissions.js';
import type { SwarmGrantRequest, SwarmMemberRoleKind, SwarmMemberState, SwarmSession } from '../swarm/swarm-types.js';
import type { GitIntegrationRecord, GitPendingAction } from '../agent-runtime/git-delivery-tools.js';
import type { GitDeliveryCeiling, GitDeliveryTargetConfig } from '../agent-runtime/git-delivery-policy.js';
import type { WorktreeBaseline } from '../git/git-controlled-commit.js';

/**
 * Workstreams platform domain model (docs/workstreams-plan-a-architecture.md §4.1). Every persisted
 * entity carries `hostId` (`'local'` today) and ISO-8601 timestamps; in-repo paths are POSIX-relative.
 */
export type HostId = 'local' | (string & {});

/** One local Git repository mounted into a Workstream (a Workstream binds 1..N repos). */
export interface WorkstreamRepoBinding {
  /** Stable short id, e.g. "repo_ahastudio". */
  repoId: string;
  label: string;
  /** Absolute local Git root path. */
  rootPath: string;
  defaultBranch: string;
  hostId: HostId;
  addedAt: string;
}

/** Workstream autonomy policy, capped by the app-level settings (I3) and aligned with S2.5. */
export interface WorkstreamAutonomyConfig {
  /** Writable code tasks always get their own worktree (I1). */
  isolateWritableTasks: boolean;
  /**
   * Permission ceiling inherited by sub-agents, snapshotted from the Orchestrator's running
   * permission; fed to agent-runtime/autonomy.ts. Older snapshots carry only `policy`.
   */
  memberCeiling: PermissionCeiling;
  /** Mirrors S2.5 `settings.swarmAutoTeam` (on unless the person turned it off explicitly). */
  autoTeamForComplexTasks: boolean;
  /** Mirrors S2.5 `settings.swarmAutoCleanup` (default true): clean up ended members' worktrees. */
  autoCleanupAfterPublish: boolean;
  /** Read-only external connectors enabled for this Workstream, e.g. ['github']. */
  enabledReadConnectors: string[];
  /** Idle sub-agent dormancy delay in ms (default 5 minutes). */
  idleDormancyMs: number;
  /** Soft turn-count warning line for one nested Swarm. */
  swarmMaxTurnsWarning: number;
}

/** Workstream aggregate root. */
export interface Workstream {
  /** e.g. "ws_a1b2c3d4e5f6". */
  id: string;
  title: string;
  /** Long-lived mission statement. */
  goal: string;
  status: 'active' | 'paused' | 'archived';
  /** True only for the built-in 「未分类 Workstream」 that hosts quick and migrated sessions (D1). */
  isDefault: boolean;
  repos: WorkstreamRepoBinding[];
  /** Optional default repo so single-repo flows need not pass `repoId`. */
  primaryRepoId: string | null;
  /** WorkstreamAgent.id of the single resident Orchestrator (default CLI `codex`, D6). */
  orchestratorAgentId: string;
  /** Fixed Orchestrator working directory; never drifts with sidebar repo switches (D6). */
  orchestratorCwd: string;
  /** Nested SwarmSession ids (records live in swarm-state.json). */
  swarmSessionIds: string[];
  autonomy: WorkstreamAutonomyConfig;
  /** Monotonic counter for TASK-1, TASK-2, ... */
  nextTaskNumber: number;
  /** Monotonic sequence for the unified Workstream board. */
  nextBoardSeq: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  hostId: HostId;
  /**
   * D7.1 managed Git delivery, set only by the person. Missing (a Workstream saved before D7.1) =
   * `keep-changes`; new Workstreams start at `newProjectGitDeliveryConfig()`.
   */
  gitDeliveryConfig?: GitDeliveryTargetConfig | null;
  /** The delivery level the person asked for (task goal); null = local commits only. */
  gitDeliveryGoal?: GitDeliveryCeiling | null;
  /** The Orchestrator's integration (`aha/integration/<id>`) with its write-ahead `pendingAction`. */
  gitIntegration?: GitIntegrationRecord | null;
}

export type WorkstreamAgentRole =
  | 'orchestrator'
  | 'task-agent'
  | 'swarm-member'
  | 'listener';

/** External run state: running / pending (queued for delivery) / idle (zero-cost standby). */
export type WorkstreamAgentStatus = 'idle' | 'pending' | 'running';

/** Blocks only this agent, never the rest of the Workstream (I7). */
export type WorkstreamWaitingOn = 'permission' | 'ask-user' | null;

export type WorkstreamArchiveState = 'computer-kept' | 'computer-deleted';

export type AgentWorkspaceMode = 'worktree' | 'inherit' | 'none';

/** Host-measured snapshot that a crash-recovery `ackToken` is bound to (§5.1, I4). */
export interface WorkstreamOutcomeSnapshot {
  worktreeHead: string | null;
  dirtyHash: string | null;
  timelineSeq: number;
}

export interface WorkstreamOutcomeInspection extends WorkstreamOutcomeSnapshot {
  ackToken: string;
  inspectedAt: string;
}

export interface WorkstreamAgent {
  /** e.g. "wsa_..." (also the sessionId used by SendMessage). */
  id: string;
  workstreamId: string;
  role: WorkstreamAgentRole;
  title: string;
  /** Set when the person renamed the agent; the Orchestrator's RenameAgent is then refused (W2a). */
  renamedByUser?: boolean;
  /** Unique lowercase @handle within the Workstream. */
  handle: string;
  status: WorkstreamAgentStatus;
  waitingOn: WorkstreamWaitingOn;
  archived?: WorkstreamArchiveState;
  archivedAt?: string | null;
  cliId: string;
  model: string | null;
  effort: string | null;
  /** Optional tighter cap; may only be below `autonomy.memberCeiling.policy`. */
  policyCap?: WorkerPolicyCap;
  readOnly: boolean;
  repoId: string | null;
  workspaceMode: AgentWorkspaceMode;
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  ownsBranch: boolean;
  baseCommit: string | null;
  /** e.g. "TASK-3". */
  taskId: string | null;
  /** Non-null when role is 'swarm-member'. */
  swarmSessionId: string | null;
  swarmMemberId: string | null;
  providerSessionId: string | null;
  /** Sticky crash flag (I4): only a person ack or a matching `ackToken` clears it; archiving never does. */
  lastOutcomeUnknown: boolean;
  lastBoundaryAudit?: string;
  /** When `lastOutcomeUnknown` was set; a person message clears it only if submitted after this. */
  lastOutcomeUnknownAt?: string | null;
  /** One-time inspection token, issued only while `lastOutcomeUnknown` is true. */
  outcomeInspection?: WorkstreamOutcomeInspection | null;
  /** Mesh (Swarm) protocol state of a `swarm-member`; the member IS this agent record (U4/P2). */
  mesh?: WorkstreamMeshMemberState;
  /** Worktree state captured when the worktree was created; `GitCommit` refuses without it. */
  gitBaseline?: WorktreeBaseline | null;
  /** Write-ahead record of this agent's own managed commit / push (I4). */
  gitPendingAction?: GitPendingAction | null;
  /** Set for a temporary integration agent working in the integration worktree. */
  integrationId?: string | null;
  lastError: string | null;
  lastTurnText: string | null;
  turnCount: number;
  pendingMessageCount: number;
  hostId: HostId;
  createdAt: string;
  updatedAt: string;
}

/** First-class task; `workstreams/<wsId>/tasks/<taskId>/task.json` is its only source of truth. */
export type WorkstreamTaskStatus = 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';

export type WorkstreamTaskLink =
  | { kind: 'session'; sessionId: string; label?: string }
  | { kind: 'pr'; prUrl: string; title?: string; state?: 'open' | 'merged' | 'closed' }
  | { kind: 'document'; path: string; label?: string }
  | { kind: 'url'; url: string; label?: string }
  | { kind: 'experiment'; path: string; label?: string }
  | { kind: 'swarm'; swarmSessionId: string; label?: string };

export type WorkstreamTaskFieldValue = string | number | boolean | null;

export type WorkstreamTaskDeliveryTarget = 'local-main' | 'pr-only' | 'none';

export interface WorkstreamTask {
  /** e.g. "TASK-3". */
  id: string;
  workstreamId: string;
  title: string;
  /** Markdown spec, acceptance criteria and updates. */
  notes: string;
  status: WorkstreamTaskStatus;
  /** Optional free-form stage label, e.g. "scoping" | "implementing" | "verifying". */
  stage?: string;
  /** Extra structured fields such as priority, severity, dedupeKey, sourceAlertId. */
  fields?: Record<string, WorkstreamTaskFieldValue>;
  executionMode: 'standalone' | 'swarm';
  repoId: string | null;
  assigneeAgentId: string | null;
  swarmSessionId?: string | null;
  deliveryTarget: WorkstreamTaskDeliveryTarget;
  links: WorkstreamTaskLink[];
  createdBySessionId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  /** Soft-delete marker: hidden from default listings, number never reused. */
  deletedAt?: string | null;
}

/** A `tasks/TASK-N/task.json` that could not be read; listed so it can be repaired, never blocking the rest (W2a). */
export interface UnreadableWorkstreamTask {
  taskId: string;
  path: string;
  reason: string;
}

/** Non-blocking AskUser queue (I7). */
export interface AskUserOption {
  label: string;
  description: string;
}

export interface AskUserQuestionItem {
  /** Short chip label, <= 12 chars. */
  header: string;
  question: string;
  /** 1-4 sentences explaining the stakes and the interim work. */
  context: string;
  multiSelect: boolean;
  options: AskUserOption[];
}

export type AskUserAnswers = Record<number, { selectedLabels: string[]; customText?: string }>;

export interface AskUserQueueItem {
  /** e.g. "ask_...". */
  id: string;
  workstreamId: string;
  askedByAgentId: string;
  taskId: string | null;
  /** `withdrawn`: the asker took the card back (WithdrawAskUser) before the person answered. */
  status: 'pending' | 'answered' | 'superseded' | 'dismissed' | 'withdrawn';
  supersededById?: string | null;
  questions: AskUserQuestionItem[];
  answers?: AskUserAnswers;
  createdAt: string;
  answeredAt: string | null;
}

/** Shared File Space document metadata with optimistic versioning (I8). */
export type SharedDocMime =
  | 'text/markdown'
  | 'text/plain'
  | 'application/json'
  | 'image/png'
  | 'image/jpeg'
  | 'image/gif'
  | 'image/webp'
  | 'application/pdf'
  | 'application/zip';

export const SHARED_DOC_TEXT_MIMES: ReadonlySet<SharedDocMime> = new Set<SharedDocMime>([
  'text/markdown',
  'text/plain',
  'application/json',
]);

export const SHARED_DOC_MIMES: ReadonlySet<SharedDocMime> = new Set<SharedDocMime>([
  ...SHARED_DOC_TEXT_MIMES,
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'application/pdf',
  'application/zip',
]);

export interface SharedSpaceDocument {
  /** Stable doc id, e.g. "doc_...". */
  id: string;
  workstreamId: string;
  /** Logical POSIX path inside the space, e.g. "setup-notes/env.md". */
  path: string;
  mime: SharedDocMime;
  sizeBytes: number;
  /** Monotonic positive integer starting at 1. */
  version: number;
  sha256: string;
  createdByAgentId: string | 'user';
  updatedByAgentId: string | 'user';
  createdAt: string;
  updatedAt: string;
}

export interface SharedDocComment {
  id: string;
  docPath: string;
  /** Optional quoted snippet or heading slug. */
  anchorText?: string;
  /** 'user' or an agent handle. */
  author: 'user' | string;
  body: string;
  status: 'open' | 'resolved';
  createdAt: string;
  resolvedAt: string | null;
}

/** Alias kept for callers that name it after the space. */
export type SharedSpaceComment = SharedDocComment;

/** Unified board event (Workstream lifecycle events plus projected Swarm posts). */
export type WorkstreamBoardEventKind =
  | 'task-transition'
  | 'agent-message'
  | 'agent-outcome'
  | 'swarm-post'
  | 'ask-user'
  | 'doc-published'
  | 'automation-run';

/** What only the mesh (Swarm board) protocol keeps for a member; every shared field lives on the agent. */
export interface WorkstreamMeshMemberState {
  /** The member's @name inside its Swarm (the agent `handle` is unique per Workstream and may differ). */
  name: string;
  roleKind: SwarmMemberRoleKind;
  state: SwarmMemberState;
  brief: string;
  channels: string[];
  lastSeenSeq: number;
  /** Board posts that woke this member and have not been delivered in a turn yet. */
  pendingWakeSeqs: number[];
  postsThisTurn: number;
  grantRequests?: SwarmGrantRequest[];
  grants?: string[];
  killedAt: string | null;
}

/** The full Swarm post carried by a `swarm-post` board event (the board is the post's only record). */
export interface WorkstreamBoardPost {
  text: string;
  mentions: string[];
  channelMentions: string[];
  refs: number[];
  isDone: boolean;
  replyToSeq?: number;
  blindScopeMemberId?: string;
}

export interface WorkstreamBoardEvent {
  /** Monotonic per Workstream. */
  seq: number;
  workstreamId: string;
  kind: WorkstreamBoardEventKind;
  taskId: string | null;
  swarmSessionId: string | null;
  /** Original #seq when projected from a SwarmPost. */
  swarmSeq?: number;
  /** 'workstream' or a Swarm channel name. */
  channel: string;
  /** 'user' | 'host' | agent handle. */
  from: string;
  to?: string[];
  summary: string;
  refs: Array<{ type: 'task' | 'doc' | 'seq' | 'pr'; value: string }>;
  /** `swarm-post` events written since P2 carry the whole post; older projections only the summary. */
  post?: WorkstreamBoardPost;
  createdAt: string;
}

/** Persisted shape of `workstreams/index.json`. */
export interface WorkstreamIndexState {
  version: number;
  workstreamIds: string[];
  activeWorkstreamId: string | null;
  defaultWorkstreamId: string | null;
}

/** Persisted shape of `workstreams/<id>/workstream.json`. */
export interface WorkstreamPersistedState {
  version: number;
  workstream: Workstream;
  agents: WorkstreamAgent[];
  askUserQueue: AskUserQueueItem[];
  /** Swarms this Workstream owns (schema v2): nested ones and those of its plain conversations. */
  swarms?: SwarmSession[];
}

export type WorkstreamErrorCode =
  | 'invalid_argument'
  | 'not_found'
  | 'duplicate'
  | 'state_read_only'
  | 'outcome_unknown_requires_ack'
  | 'agent_deleted'
  /** The caller's role may not call this tool or pass these arguments (HTTP 403). */
  | 'permission_denied'
  /** A valid request the host refuses in the current state (HTTP 409). */
  | 'operation_rejected'
  /** Only a person (UI ack or a new person message) may clear the Orchestrator's own unknown outcome. */
  | 'person_ack_required';

export class WorkstreamError extends Error {
  readonly code: WorkstreamErrorCode;
  readonly data?: Record<string, unknown>;

  constructor(code: WorkstreamErrorCode, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = 'WorkstreamError';
    this.code = code;
    this.data = data;
  }
}
