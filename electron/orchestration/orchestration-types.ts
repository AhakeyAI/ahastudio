import type { AgentQuestion, AgentSessionPolicy } from './agent-session-driver.js';
import type { WorkerTimelineSnapshot } from './worker-timeline.js';

export const ORCHESTRATION_MESSAGE_TYPES = [
  'status',
  'dispatch',
  'worker_done',
  'merge_ready',
  'escalation',
  'handoff',
  'decision_gate',
  'question',
  'heartbeat',
] as const;

export type OrchestrationMessageType = (typeof ORCHESTRATION_MESSAGE_TYPES)[number];

export type OrchestrationMessagePriority = 'low' | 'normal' | 'high' | 'urgent';

export type OrchestrationTaskStatus =
  | 'pending'
  | 'ready'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'blocked';

export type OrchestrationDispatchStatus =
  | 'pending'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'circuit_broken';

export type OrchestrationWorkerReportOutcome =
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'escalated'
  | 'abandoned';

export type OrchestrationGateStatus = 'pending' | 'resolved' | 'timeout';

export type OrchestrationRunStatus = 'active' | 'completed' | 'failed' | 'stopped';

export type OrchestrationCoordinatorStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'stopped';

export type OrchestrationQuestionStatus = 'pending' | 'answered' | 'closed';

export type OrchestrationDeliveryStatus = 'pending' | 'acknowledged' | 'fenced';

export const DISPATCH_CIRCUIT_BREAK_FAILURES = 3;
export const DEFAULT_NESTED_WORKER_MAX_DEPTH = 2;
export const DEFAULT_MAX_ACTIVE_WORKERS = 8;
export const UNBOUND_RUN_ID = 'run_unbound';
export const ORCHESTRATION_MESSAGE_WAIT_DEFAULT_TIMEOUT_MS = 120_000;
export const ORCHESTRATION_DELIVERY_BATCH_LIMIT = 50;
export const AGENT_PROMPT_STALLED_ERROR = 'agent_prompt_stalled';
export const DISPATCH_HEARTBEAT_TIMEOUT_ERROR = 'heartbeat_timeout';

export type OrchestrationStartObservation =
  | 'pending'
  | 'observed'
  | 'queued'
  | 'permission'
  | 'unobserved'
  | 'unsupported';

export type OrchestrationDispatchStage =
  | 'starting'
  | 'working'
  | 'waiting_permission'
  | 'waiting_input'
  | 'needs_reconciliation'
  | 'awaiting_review'
  | 'done'
  | 'failed'
  | 'released'
  | 'stopped';

export type WorkerTurnStopReason = 'finished' | 'errored' | 'needs-input' | 'exited' | 'lost';

export type WorkerApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export interface WorkerApprovalPayload {
  approvalId: string;
  dispatchId: string;
  taskId: string;
  runId: string;
  workerHandle: string;
  ptyId: string;
  provider: string;
  eventName: string;
  toolName: string;
  toolInput?: string;
  message?: string;
  status: WorkerApprovalStatus;
  createdAt: string;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  reason?: string | null;
}

export type WorkerNativeQuestionStatus = 'pending' | 'answered' | 'skipped' | 'expired';

/** A structured question a headless Worker's own agent asked through its native protocol. */
export interface WorkerNativeQuestionPayload {
  requestId: string;
  dispatchId: string;
  taskId: string;
  runId: string;
  workerHandle: string;
  /** The driver that asked (codex, claude, antigravity, grok). */
  provider: string;
  method: string;
  questions: AgentQuestion[];
  status: WorkerNativeQuestionStatus;
  createdAt: string;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  answers?: Record<string, string[]> | null;
  reason?: string | null;
}

export type OrchestrationConfirmMode = 'chat-and-guard' | 'always-ui' | 'auto';

export const ORCHESTRATION_PEER_MESSAGING_MODES = ['controlled-p2p', 'hub-only'] as const;
export type OrchestrationPeerMessagingMode = (typeof ORCHESTRATION_PEER_MESSAGING_MODES)[number];

export const ORCHESTRATION_BOARD_POST_KINDS = [
  'brief',
  'post',
  'update',
  'handoff',
  'question',
  'answer',
  'report',
  'approval',
  'stall',
  'system',
] as const;
export type OrchestrationBoardPostKind = (typeof ORCHESTRATION_BOARD_POST_KINDS)[number];

export interface OrchestrationMemberCursor {
  /** Last targeted post returned by a mentions-only wait. */
  lastMentionReadSeq?: number;
  lastReadSeq: number;
  lastPostSeq: number;
  lastDeliveredSeq: number;
}

export type OrchestrationReviewSeverity = 'P0' | 'P1' | 'P2';
export type OrchestrationReviewVerdict = 'pass' | 'reject';
export type OrchestrationReviewStatus = 'none' | 'pending' | 'passed' | 'rejected' | 'escalated';
export type OrchestrationIntegrationStatus = 'none' | 'checked' | 'merged' | 'conflict' | 'skipped';
export type OrchestrationRunIntegrationStatus = 'none' | 'active' | 'finalized' | 'conflict';

export interface OrchestrationReviewFinding {
  severity: OrchestrationReviewSeverity;
  location: string;
  title: string;
  evidence: string;
  fix?: string;
}

export interface OrchestrationReportArtifacts {
  branch?: string | null;
  worktreePath?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  snapshotOid?: string | null;
  commitsAhead?: number;
  uncommittedCount?: number;
  changedFiles?: string[];
  changedFileCount?: number;
  reviewTier?: 'L0' | 'L1' | 'L2';
  reviewTierReason?: string;
  recommendedNextStep?: string;
  reviewVerdict?: OrchestrationReviewVerdict;
  reviewFindings?: OrchestrationReviewFinding[];
  /**
   * What the author Worker was unsure of or could not verify. Only the Coordinator and a handoff
   * successor see it; reviewers never do (the review firewall hides author reports).
   */
  uncertainties?: string[];
}

export const MAX_REPORT_UNCERTAINTIES = 8;
export const MAX_REPORT_UNCERTAINTY_CHARS = 300;

export const ORCHESTRATION_TASK_KINDS = [
  'architecture',
  'implementation',
  'debug',
  'tests',
  'review',
  'research',
  'docs',
] as const;

export type OrchestrationTaskKind = (typeof ORCHESTRATION_TASK_KINDS)[number];

export interface OrchestrationIdlePaneInfo {
  ptyId: string;
  cliId: string;
  cwd: string | null;
}

export interface OrchestrationAgentRosterEntry {
  headless?: boolean;
  readOnlySandbox?: boolean;
  activeWorkers?: number;
  limitSignal?: 'usageLimited' | 'budgetLimited' | null;
  availableModels?: readonly string[];
  presetModels?: readonly string[];
  effortLevels?: readonly string[];
  cliDefaultModel?: string | null;
  cliDefaultEffort?: string | null;
  capabilitySummary?: string;
  cliId: string;
  label: string;
  command: string;
  installed: boolean;
  enabled: boolean;
  available: boolean;
  specialty: string;
  defaultModel: string | null;
  defaultEffort: string | null;
  hooksInstalled: boolean;
  mcpMode: 'launch-arg' | 'config' | 'cli-fallback';
  mcpReady: boolean;
  idlePanes: OrchestrationIdlePaneInfo[];
}

export interface OrchestrationTaskContext {
  background?: string;
  constraints?: string[];
  files?: string[];
  acceptance?: string;
}

export type OrchestrationDispatchProposalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface OrchestrationDispatchProposal {
  deps?: string[];
  codeDeps?: string[];
  baseBranch?: string;
  id: string;
  coordinatorPaneId: string;
  runId: string | null;
  role: string;
  task: string;
  taskContext?: OrchestrationTaskContext | null;
  planSummary: string;
  requestedAgent: string;
  resolvedAgent: string;
  taskKind: OrchestrationTaskKind | null;
  worktree: boolean;
  model: string | null;
  effort: string | null;
  terminal: string | null;
  /** Headless Worker permission tier, network access, and sub-Worker opt-in; the person may change them on approval. */
  policy?: AgentSessionPolicy | null;
  network?: boolean | null;
  allowSubWorkers?: boolean;
  authorizeReviews?: boolean;
  status: OrchestrationDispatchProposalStatus;
  createdAt: string;
  resolvedAt: string | null;
  reason?: string | null;
}

export type OrchestrationErrorCode =
  | 'invalid_argument'
  | 'not_found'
  | 'run_not_found'
  | 'duplicate_run'
  | 'task_not_found'
  | 'duplicate_task'
  | 'request_mismatch'
  | 'request_outcome_unknown'
  | 'task_not_ready'
  | 'task_cycle'
  | 'cyclic_dependency'
  | 'dispatch_not_found'
  | 'dispatch_inactive'
  | 'dispatch_fenced'
  | 'circuit_broken'
  | 'worker_busy'
  | 'worker_limit_reached'
  | 'consumer_fenced'
  | 'answer_conflict'
  | 'stale_delivery'
  | 'delivery_not_found'
  | 'gate_not_found'
  | 'gate_already_resolved'
  | 'approval_not_found'
  | 'approval_already_resolved'
  | 'proposal_not_found'
  | 'proposal_already_resolved'
  | 'worktree_failed'
  | 'coordinator_already_running'
  | 'no_agent_detected'
  | 'terminal_is_coordinator'
  | 'terminal_unavailable'
  | 'prompt_delivery_failed'
  | 'invalid_transition'
  | 'request_aborted'
  | 'operation_rejected'
  | 'state_read_only';

export class OrchestrationError extends Error {
  readonly code: OrchestrationErrorCode;
  readonly data?: Record<string, unknown>;

  constructor(code: OrchestrationErrorCode, message: string, data?: Record<string, unknown>) {
    super(message);
    this.name = 'OrchestrationError';
    this.code = code;
    this.data = data;
  }
}

export interface ReviewDecision {
  publicationCommit?: string;
  targetRef?: string;
  reason: string;
  snapshotOid: string;
  actor: 'person' | 'coordinator';
  hostId: 'local';
}
export type IntegrationIntent = { reviewDecision?: ReviewDecision; repo: string; target: string; commit: string; before: string; sourceHead: string; worktree: string; baseBranch?: string | null; baseCommit?: string | null; dispatchId?: string; members?: Record<string, string> };

export interface OrchestrationRunRecord {
  reviewDecision?: ReviewDecision;
  integrationIntent?: IntegrationIntent | null;
  finalizedBatches?: Array<{ sourceHead: string; targetCommit: string; branch: string; members: Record<string, string> }>;
  id: string;
  objective: string;
  status: OrchestrationRunStatus;
  coordinatorHandle: string;
  coordinatorPaneId: string | null;
  consumerGeneration: number;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  integrationBranch?: string | null;
  integrationWorktreePath?: string | null;
  integrationBaseCommit?: string | null;
  integrationBaseBranch?: string | null;
  integrationRepoRootPath?: string | null;
  integrationStatus?: OrchestrationRunIntegrationStatus;
  integrationHeadCommit?: string | null;
  finalizedCommit?: string | null;
  runReviewBatchId?: string | null;
  runReviewSnapshotOid?: string | null;
  runReviewBaseCommit?: string | null;
  runReviewStatus?: OrchestrationReviewStatus;
  runReviewRound?: number;
  runReviewFindings?: OrchestrationReviewFinding[];
  reviewAutoAuthorized?: boolean;
}

export interface QueuedWorkerLaunch {
  state: 'waiting' | 'claimed' | 'needs_reconciliation';
  from: string;
  coordinatorGeneration: number;
  authorizedNetwork?: boolean;
  requiresPaneMode?: boolean;
  callerPaneId?: string;
  callerCwd?: string;
  baseBranch?: string;
  agent: string;
  role: string;
  terminal?: string;
  model?: string;
  effort?: string;
  taskKind?: OrchestrationTaskKind;
  policy?: AgentSessionPolicy;
  network?: boolean;
  allowSubWorkers?: boolean;
  userInitiated?: boolean;
  worktree: boolean;
  authorizeReviews: boolean;
  reason?: string;
}

export interface OrchestrationTaskRecord {
  codeDeps?: string[];
  queuedLaunch?: QueuedWorkerLaunch;
  workerLaunchIntent?: {
    id: string;
    state: 'starting' | 'needs_reconciliation';
    cwd: string;
    worktreePath: string | null;
    branch: string | null;
    repoRootPath: string | null;
  };
  id: string;
  runId: string;
  spec: string;
  taskContext?: OrchestrationTaskContext | null;
  taskTitle: string;
  displayName: string;
  deps: string[];
  priority: OrchestrationMessagePriority;
  status: OrchestrationTaskStatus;
  /** Set while `blocked` for a reason the store resolves on its own, e.g. `dependency_failed:<taskId>`. */
  blockedReason?: string | null;
  /** Created together with its worker; nothing re-dispatches it, so a failed dispatch fails it. */
  singleShot?: boolean;
  worktreePath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CodexPilotTurnRecord {
  turnId: string;
  stopReason: string;
  finalText: string;
  diff: string | null;
  usage: Record<string, number> | null;
  error: string | null;
}

export interface OrchestrationDispatchRecord {
  reviewDecision?: ReviewDecision;
  /** The first prompt may have crossed the transport boundary without a durable receipt. */
  initialDeliveryPending?: true;
  executionMode?: 'codex-app-server';
  providerSessionId?: string;
  /** Headless Workers only: the directory the provider conversation was opened in, where it resumes. */
  providerCwd?: string;
  /**
   * Every Coding Agent that wrote this wave of the task, accumulated across cross-CLI handoffs.
   * Reviews avoid all of them; absent means only `cliId` wrote it.
   */
  authorCliIds?: string[];
  /**
   * Review round limit after a salvage handoff (`MAX_ADVERSARIAL_REVIEW_ROUNDS` + 1); inherited by
   * the lineage's follow-ups. Absent means the regular limit and an unused salvage.
   */
  reviewRoundLimit?: number;
  /**
   * Set when integration kept this Worker resident instead of releasing it: its worktree stays,
   * and the next follow-up starts a new wave on a fresh branch from `targetBranch`.
   */
  residentAfterIntegration?: { targetBranch: string; integratedBranchOid: string | null; integratedSnapshotOid: string } | null;
  /**
   * The latest `manage_worker action="sync_base"` outcome for this dispatch (PR 7C). `synced` moved
   * the worktree onto `targetCommit`; `conflict` left it untouched and lists the files the original
   * Worker was asked to resolve, which the next sync takes from the Worker as already rebased.
   */
  baseSync?: OrchestrationBaseSyncRecord;
  /** Headless Workers only. Records without them are read-only exactly when the timeline says so, with network off. */
  workerPolicy?: AgentSessionPolicy;
  /** Whether the Worker's launch mode enforces a read-only sandbox (headless read-only or sandboxed Codex PTY). */
  readOnly?: boolean;
  /** True when a Worker in this unmerged wave had write capability before its permission tier was lowered to read-only. */
  hadWriteAccess?: boolean;
  workerNetwork?: boolean;
  allowSubWorkers?: boolean;
  /**
   * Snapshot only, never stored: whether a headless Worker's process is alive and a turn is running,
   * and whether a Worker without a process can be woken in place from its provider conversation.
   */
  headlessLive?: { alive: boolean; busy: boolean; dormant: boolean };
  codexTurn?: CodexPilotTurnRecord;
  codexDeliveryFailure?: 'unknown_acceptance' | 'not_accepted';
  id: string;
  taskId: string;
  runId: string;
  creator: string;
  creatorRunId: string | null;
  creatorDispatchId?: string | null;
  parentPaneId?: string | null;
  depth: number;
  assigneeHandle: string;
  assigneePaneId: string | null;
  processIncarnation: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseCommit?: string | null;
  repoRootPath?: string | null;
  briefFilePath?: string | null;
  ownsWorktree?: boolean;
  ownsBranch?: boolean;
  isDetachedReviewWorktree?: boolean;
  reviewOfDispatchId?: string | null;
  reviewOfRunId?: string | null;
  reviewFocus?: string | null;
  reviewBatchId?: string | null;
  reviewSnapshotOid?: string | null;
  reviewBaseCommit?: string | null;
  reviewStatus?: OrchestrationReviewStatus;
  reviewRound?: number;
  reviewFindings?: OrchestrationReviewFinding[];
  reviewMutatedWorkspace?: boolean;
  integrationStatus?: OrchestrationIntegrationStatus;
  integratedCommit?: string | null;
  noChanges?: boolean;
  reconciliationDiff?: string | null;
  /**
   * The Coordinator's (or person's) verdict on a turn with an unknown result, recorded once after a
   * read-only evidence check; the host never resends the turn on its own.
   */
  reconciliation?: OrchestrationReconciliationVerdictRecord;
  taskKind?: OrchestrationTaskKind;
  integratedTargetBranch?: string | null;
  ownsPane?: boolean;
  cliId?: string | null;
  model?: string | null;
  effort?: string | null;
  processGeneration?: number;
  stage?: OrchestrationDispatchStage;
  turnStopReportedGeneration?: number | null;
  followUpMessageId?: string;
  followUpOfDispatchId?: string | null;
  retained?: boolean;
  releasedAt?: string | null;
  archivedOutput?: string | null;
  /** Redacted, size-capped process timeline of a headless Worker; omitted from renderer snapshots. */
  archivedTimeline?: WorkerTimelineSnapshot | null;
  /** Renderer snapshots carry this flag instead of the archived timeline itself. */
  hasArchivedTimeline?: boolean;
  status: OrchestrationDispatchStatus;
  failureCount: number;
  lastFailureReason: string | null;
  failureSummary: string | null;
  lastHeartbeatAt: string | null;
  consumerGeneration: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  startObservation?: OrchestrationStartObservation;
  startObservationReason?: string | null;
  turnStartedAt?: string | null;
  /** Last time a prompt was actually written to the assignee; null when never delivered. */
  promptSentAt?: string | null;
  /** workingSequence captured when the turn was queued behind an already-working pane. */
  queuedWorkingBaseline?: number | null;
  /** When the one-shot "no progress" advisory was emitted; prevents repeated warnings. */
  staleWarningAt?: string | null;
}

export interface OrchestrationBaseSyncRecord {
  status: 'synced' | 'conflict';
  at: string;
  /** `aha/run/<runId>` while the Run branch is live, otherwise the recorded target branch. */
  targetRef: string;
  targetCommit: string;
  previousBaseCommit: string | null;
  /** After `synced`: the new worktree snapshot. After `conflict`: the snapshot that conflicted. */
  snapshotOid: string;
  previousSnapshotOid: string | null;
  /** Files this attempt reported (conflicting, or untouched since they were handed over). */
  conflictFiles: string[];
  /**
   * After `conflict`: every file handed to the Worker since the last successful sync, each with the
   * target it must be rebased onto and the snapshot it conflicted in. The next sync takes the
   * Worker's version of each against its own target.
   */
  pendingConflicts?: Array<{ file: string; targetCommit: string; snapshotOid: string }>;
  hostId: 'local';
  actor: 'coordinator' | 'person';
}

export interface OrchestrationTaskWithDispatch extends OrchestrationTaskRecord {
  latestDispatch: OrchestrationDispatchRecord | null;
}

export interface OrchestrationGateRecord {
  id: string;
  taskId: string;
  runId: string;
  requesterDispatchId: string | null;
  requesterHandle: string | null;
  question: string;
  options: string[];
  status: OrchestrationGateStatus;
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface OrchestrationMessageRecord {
  receipts?: Record<string, 'notified' | 'delivered' | 'replied'>;
  id: string;
  runId: string;
  seq: number;
  boardSeq?: number;
  type: OrchestrationMessageType;
  priority: OrchestrationMessagePriority;
  fromHandle: string;
  toHandle: string;
  fromRole?: string;
  mentions?: string[];
  refs?: number[];
  kind?: OrchestrationBoardPostKind;
  artifacts?: OrchestrationReportArtifacts | null;
  subject: string;
  body: string;
  payload: string | null;
  threadId: string | null;
  deliveredAt: string | null;
  read: boolean;
  createdAt: string;
  lifecycleRejectedReason: string | null;
}

export interface OrchestrationReportFollowUp {
  kind: 'send' | 'worker_start';
  dispatchId?: string;
  active?: boolean;
}

export interface OrchestrationExposedMessage {
  id: string;
  runId: string;
  boardSeq?: number;
  type: OrchestrationMessageType;
  priority: OrchestrationMessagePriority;
  fromHandle: string;
  toHandle: string;
  fromRole?: string;
  mentions?: string[];
  refs?: number[];
  kind?: OrchestrationBoardPostKind;
  artifacts?: OrchestrationReportArtifacts | null;
  subject: string;
  body: string;
  payload: string | null;
  threadId: string | null;
  deliveredAt: string | null;
  createdAt: string;
  lifecycleRejectedReason: string | null;
  followUp?: OrchestrationReportFollowUp;
}

export interface OrchestrationDeliveryRecord {
  id: string;
  runId: string;
  mailboxHandle: string;
  consumerHandle?: string;
  messageIds: string[];
  status: OrchestrationDeliveryStatus;
  consumerGeneration: number;
  createdAt: string;
  acknowledgedAt: string | null;
}

export interface OrchestrationQuestionRecord {
  messageId: string;
  runId: string;
  dispatchId: string;
  fromHandle: string;
  toHandle: string;
  question: string;
  options: string[];
  status: OrchestrationQuestionStatus;
  answerBody: string | null;
  answerMessageId: string | null;
  answeredBy: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface OrchestrationCoordinatorRunRecord {
  id: string;
  runId: string;
  spec: string;
  status: OrchestrationCoordinatorStatus;
  coordinatorHandle: string;
  pollIntervalMs: number;
  maxConcurrent: number;
  startedAt: string;
  endedAt: string | null;
  error: string | null;
}

export type OrchestrationTaskShowResult = {
  task: OrchestrationTaskRecord;
  latestDispatch: OrchestrationDispatchRecord | null;
  dispatches: OrchestrationDispatchRecord[];
  gates: OrchestrationGateRecord[];
};

export type OrchestrationCoordinatorStatusResult = {
  running: boolean;
  runId: string | null;
  coordinatorRun: OrchestrationCoordinatorRunRecord | null;
  activeCoordinatorRun: OrchestrationCoordinatorRunRecord | null;
  run: OrchestrationRunRecord | null;
  taskCounts: {
    total: number;
    pending: number;
    ready: number;
    dispatched: number;
    blocked: number;
    completed: number;
    failed: number;
  };
  activeDispatches: number;
  pendingGates: number;
};

/**
 * Single-writer lock on a headless Worker identity and the directory it writes, taken before
 * AhaStation reopens the Worker's provider conversation. A claim left over from an earlier app
 * process is `stale` until its recorded process is gone, so a resume never races a survivor.
 */
export interface OrchestrationResumeClaim {
  id: string;
  workerId: string;
  runId: string;
  /** The settled dispatch whose conversation is being resumed. */
  dispatchId: string;
  cwd: string;
  driver: string;
  providerSessionId: string;
  status: 'pending' | 'active' | 'stale';
  /** The agent process (Windows: its job launcher; POSIX: its process group leader), once started. */
  pid: number | null;
  /** Reserved for remote control: which host and who took the claim. */
  hostId: string;
  actor: 'orchestrator' | 'person';
  createdAt: string;
  updatedAt: string;
}

/**
 * A cross-CLI handoff of a headless Worker's task to another Coding Agent in the same worktree.
 * Recorded `pending` and made durable before the new agent starts, `active` once it has a
 * conversation, and `completed` when the follow-up dispatch exists. One found `pending` or
 * `active` after a restart becomes `needs_attention` and is never resumed automatically.
 */
export interface OrchestrationWorkerHandoff {
  id: string;
  runId: string;
  sourceDispatchId: string;
  sourceWorkerId: string;
  fromCli: string;
  toCli: string;
  cwd: string;
  status: 'pending' | 'active' | 'completed' | 'failed' | 'needs_attention';
  targetWorkerId: string;
  targetDispatchId: string | null;
  providerSessionId: string | null;
  /** The worktree snapshot both quiescence checks agreed on. */
  snapshotOid: string | null;
  /** The redacted, size-capped context the new agent started from. */
  context: string;
  /** Model and effort before and after; a same-CLI handoff changes at least one. */
  fromModel?: string | null;
  fromEffort?: string | null;
  toModel?: string | null;
  toEffort?: string | null;
  reason: string | null;
  /** When the Coordinator was told an interrupted handoff needs a person. */
  announcedAt: string | null;
  hostId: string;
  actor: 'orchestrator' | 'person';
  createdAt: string;
  updatedAt: string;
}

export type OrchestrationReconciliationVerdict = 'continue' | 'restart' | 'abandon';

export interface OrchestrationReconciliationVerdictRecord {
  verdict: OrchestrationReconciliationVerdict;
  /** The `reconciliation_inspected` evidence the verdict rests on. */
  evidenceId: string;
  snapshotOid: string | null;
  summary: string;
  at: string;
  actor: 'coordinator' | 'person';
  hostId: 'local';
}

export type OrchestrationObservationFactKind =
  | 'turn_started' | 'turn_completed' | 'approval' | 'native_question' | 'snapshot'
  | 'dormant' | 'resumed' | 'handoff' | 'integrated' | 'wave_started' | 'cleanup_dismissed' | 'review_decision' | 'single_cli_review'
  | 'verification' | 'permission_auto' | 'salvage_handoff' | 'reconciliation_inspected' | 'reconciliation_verdict'
  | 'auto_publish' | 'base_sync';

/** Verification policy for one repository: gate merges (`required`), report only (`advisory`), or `off`. */
export type OrchestrationVerificationPolicy = 'required' | 'advisory' | 'off';
export type OrchestrationVerificationScope = 'worker' | 'run';
/**
 * `interrupted`: AhaStation stopped while the record was queued or running; it may be re-run.
 * `error`: the host could not run the commands at all (worktree, copy or spawn failure).
 */
export type OrchestrationVerificationStatus = 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'interrupted';

export interface OrchestrationVerificationCommandResult {
  name: string;
  required: boolean;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  /** Redacted, size-capped end of the combined stdout/stderr. */
  outputTail: string;
}

/**
 * A host-run verification of one immutable snapshot (red line 12). It only counts for its
 * `snapshotOid` and the `configHash` it ran with; any change to either makes it stale.
 */
export interface OrchestrationVerificationRecord {
  id: string;
  runId: string;
  /** The implementation dispatch for `worker` scope; null for `run` scope. */
  dispatchId: string | null;
  scope: OrchestrationVerificationScope;
  snapshotOid: string;
  configHash: string;
  policy: OrchestrationVerificationPolicy;
  status: OrchestrationVerificationStatus;
  results: OrchestrationVerificationCommandResult[];
  /** Host-side failure detail (status `error` / `interrupted`), redacted. */
  error?: string;
  trigger: 'auto' | 'manual';
  /** Main repository root on `hostId`; command output never contains paths outside the worktree. */
  repoRootPath: string;
  /** Directory name of the detached verification worktree next to the repository (`_verify-*`). */
  worktreeName: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** When the Coordinator was told the result; it is told once. */
  announcedAt: string | null;
  hostId: 'local';
  actor: 'orchestrator' | 'coordinator' | 'person';
}

/**
 * Append-only record of something that happened to a Worker attempt, for audit and recovery.
 * Facts are never edited; `data` holds small, already-redacted values only.
 */
export interface OrchestrationObservationFact {
  seq: number;
  runId: string;
  dispatchId: string | null;
  workerId: string | null;
  kind: OrchestrationObservationFactKind;
  at: string;
  data: Record<string, string | number | boolean | null>;
}

export interface OrchestrationRequestReceipt {
  key: string;
  payloadHash: string;
  createdAt: number;
  status: 'started' | 'completed';
}

export interface OrchestrationPersistedState {
  requestReceipts?: OrchestrationRequestReceipt[];
  version: number;
  nextSequence: number;
  currentRunByConsumer: Record<string, string>;
  runs: OrchestrationRunRecord[];
  tasks: OrchestrationTaskRecord[];
  dispatches: OrchestrationDispatchRecord[];
  gates: OrchestrationGateRecord[];
  messages: OrchestrationMessageRecord[];
  deliveries: OrchestrationDeliveryRecord[];
  boardReadersByMessageId?: Record<string, string[]>;
  consumerReadByMessageId?: Record<string, string[]>;
  consumerDeliveredByMessageId?: Record<string, string[]>;
  questions: OrchestrationQuestionRecord[];
  coordinatorRuns: OrchestrationCoordinatorRunRecord[];
  /** Per-dispatch worker credentials, keyed by dispatch id. Never part of the UI snapshot. */
  capabilities?: Record<string, string>;
  deferredDispatchPrompts?: Record<string, { ptyId: string; prompt: string; submit: boolean }>;
  nextBoardSeqByRun?: Record<string, number>;
  memberCursorsByRun?: Record<string, Record<string, OrchestrationMemberCursor>>;
  resumeClaims?: OrchestrationResumeClaim[];
  workerHandoffs?: OrchestrationWorkerHandoff[];
  cleanupOutbox?: import('./cleanup-outbox.js').OrchestrationCleanupOutboxEntry[];
  observationFacts?: OrchestrationObservationFact[];
  nextObservationFactSeq?: number;
  verifications?: OrchestrationVerificationRecord[];
}

export type OrchestrationPersistenceStatus = 'ok' | 'write_failed' | 'recovered_from_backup' | 'state_unreadable' | 'read_only';

export interface OrchestrationPersistenceHealth {
  status: OrchestrationPersistenceStatus;
  detail: string | null;
  readOnlyReason?: 'newer_snapshot' | 'migration_failed' | 'state_unreadable';
  snapshotVersion?: number;
  /** Read-only mode only: false when the snapshot could not even be hydrated for viewing. */
  historyAvailable?: boolean;
  supportedVersion: number;
  since: string | null;
}

export interface OrchestrationSnapshot {
  cleanupAttention?: Array<Pick<import('./cleanup-outbox.js').OrchestrationCleanupOutboxEntry,
    'id' | 'kind' | 'runId' | 'dispatchId' | 'worktreePath' | 'attempts' | 'lastError' | 'updatedAt' | 'nextAttemptAt'> & {
      status: 'needs_attention' | 'pending'; branch: string | null;
    }>;
  runs: OrchestrationRunRecord[];
  tasks: OrchestrationTaskWithDispatch[];
  dispatches: OrchestrationDispatchRecord[];
  gates: OrchestrationGateRecord[];
  messages: OrchestrationMessageRecord[];
  questions: OrchestrationQuestionRecord[];
  openApprovals?: WorkerApprovalPayload[];
  openNativeQuestions?: WorkerNativeQuestionPayload[];
  pendingProposals?: OrchestrationDispatchProposal[];
  orchestrationModePanes?: string[];
  memberCursorsByRun?: Record<string, Record<string, OrchestrationMemberCursor>>;
  coordinatorRuns: OrchestrationCoordinatorRunRecord[];
  activeCoordinatorRun: OrchestrationCoordinatorRunRecord | null;
  currentRunByConsumer: Record<string, string>;
  persistenceHealth?: OrchestrationPersistenceHealth;
  verifications?: OrchestrationVerificationRecord[];
}
