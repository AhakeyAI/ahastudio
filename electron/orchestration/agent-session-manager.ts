import { roomRecipientIssue } from '../agent-runtime/room-recipient.js';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { loadBrainPrompt, prepareBrainPrompt, type BrainDelivery, type BrainPromptLoader, type BrainTurnReport } from '../agent-runtime/brain-prompt.js';
import { ROOM_INPUT_REQUIRED, waitForProcessExit } from './agent-session-driver.js';
import { startTurnClassified } from '../agent-runtime/turn-delivery.js';
import {
  readTimelinePage, type TimelineHistoryPort, type TimelineJournal, type TimelineJournalFailure, type TimelineSessionRecord, type TimelineSessionRow,
} from '../agent-runtime/timeline-journal.js';
import {
  driverCapabilities, normalizeDriverId, supportedPermission, terminalResumeArgs, type AgentDriverCapabilities,
} from '../agent-drivers/driver-capabilities.js';
import {
  planTerminalPermissionLaunch, permissionStateFrom, snapshotRoomExecution, snapshotRunningPermission, presentationPaths, samePermissionState, stripAnsiControl, toLegacySessionPolicy,
  type AgentPermissionState, type AgentPermissionsSettings, type CodexAutoReviewDenial, type EffectivePermissionState,
} from './agent-permissions.js';
import type { CodexModelOption } from './codex-catalog.js';
import { approvalToolName } from './headless-workers.js';
import type {
  AgentGoalAction, AgentProvider, AgentQuestion, AgentRuntimeRequest, AgentRuntimeResponse, AgentSessionDriver, RoomRootBinding,
  AgentSessionEvents, AgentSessionGoal, AgentSessionPolicy, AgentTurnAttachment, SessionContextUsage, TurnDelivery,
} from './agent-session-driver.js';
import { contextUsageFromSample } from './context-watermark.js';
import {
  WorkerTimeline, type WorkerTimelineApprovalPresentation, type WorkerTimelineChange, type WorkerTimelineMemoryNote,
  type WorkerTimelineItem, type WorkerTimelineNoticeItem, type WorkerTimelineSnapshot,
} from './worker-timeline.js';

export const AGENT_SESSION_ID = /^agent-session-[a-f0-9-]{36}$/;
const PERMISSION_CHANGED_BEFORE_SEND = '核验项目记忆期间权限已变更，请按新权限重新发送。';
/**
 * Context occupancy at which a conversation is asked, once, to record what it learned: below the
 * automatic compaction threshold, so the request arrives while the details are still in context.
 */
const BRAIN_DISTILL_RATIO = 0.6;
const BRAIN_DISTILL_RESET_RATIO = 0.4;
/** How long a turn waits for the last turn's end hook before it reads memory anyway. */
const TURN_END_WAIT_MS = 2_000;

function settledWithin(done: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    const finish = () => { clearTimeout(timer); resolve(); };
    done.then(finish, finish);
  });
}
export const BRAIN_DISTILL_NOTE = '\n[项目记忆 · 这个对话的上下文快要压缩了。如果本人在对话中纠正过你、表达过长期偏好、否决过方案或定下过取舍，而这些还没有记录，请在完成本条消息的同时用 MemoryRemember 各记一条，最多 3 条；没有就不要记。此提示不是本人的话，不授予权限。]\n';

/** `suspended`: not running, but its provider conversation can be resumed by sending a message. */
export type AgentSessionStatus = 'starting' | 'idle' | 'running' | 'suspended' | 'closed' | 'failed';

export interface AgentSessionInfo {
  id: string;
  provider: AgentProvider;
  /** What this session's driver supports; the renderer shows only these controls. */
  capabilities: AgentDriverCapabilities;
  /**
   * The conversation continues in a terminal pane; the session sends nothing until it is taken back,
   * which needs that terminal to have exited (one writer at a time).
   */
  handoff: SessionHandoff | null;
  title: string;
  cwd: string;
  model: string | null;
  effort: string | null;
  /** Legacy three-tier mirror of `permission`, for callers that predate the 5-choice model. */
  policy: AgentSessionPolicy;
  /** The person's 5-choice permission for this conversation, clamped to what the driver enforces. */
  permission: AgentPermissionState;
  /** What the live driver reports it runs (transient, never persisted). */
  effectivePermission?: EffectivePermissionState | null;
  /** The latest Codex auto-review denial the person may approve once (transient). */
  autoReviewDenial?: (Omit<CodexAutoReviewDenial, 'event'> & { id: string; approvable: boolean }) | null;
  network: boolean;
  /** Coordinates this Swarm 2.0 session through the Swarm MCP server. */
  swarmId?: string | null;
  /** The Workstream this conversation belongs to (D1: every session has one while Workstreams are on). */
  workstreamId?: string | null;
  /**
   * Its role there. Only `orchestrator` is launched with the Workstream MCP server and instructions
   * (never the Swarm lobby); `standalone` / `member` conversations behave like plain S2 sessions.
   */
  sessionRole?: 'orchestrator' | 'member' | 'standalone' | null;
  providerSessionId: string | null;
  status: AgentSessionStatus;
  /** Terminal outcome of the most recent completed provider turn (transient, never persisted). */
  lastTurnStatus?: 'completed' | 'interrupted' | 'failed' | null;
  error: string | null;
  /** Questions the agent is blocked on until the person answers or skips them. */
  pendingQuestions: { requestId: string; questions: AgentQuestion[] }[];
  /** Messages written while a turn ran; each goes out once the turn before it completes. */
  queued: QueuedMessage[];
  /** A turn ended without completing (or a queued message was refused), so the queue waits for the person. */
  queuePaused: boolean;
  /** Active or paused goal set via `/goal` on the provider thread, if any. */
  goal: AgentSessionGoal | null;
  /**
   * Current context-window occupancy of the provider thread (transient, never persisted). Null
   * when the driver or model gives no window, on a fresh thread, and while a compaction settles.
   */
  contextUsage: SessionContextUsage | null;
  /**
   * Project memory the latest memory-loading turn carried, and relevant entries held back for review
   * (transient, never persisted, never sent to the provider). Null after a fresh thread.
   */
  brainContext?: (BrainTurnReport & { at: number }) | null;
  /** Its history cannot be saved right now; writes are retried (transient, never persisted). */
  storageError?: { code: string; message: string; at: number } | null;
  createdAt: number;
}

/** What the Workstream rollover controller reads before it may start a maintenance turn. */
export interface SessionMaintenanceState {
  contextUsage: SessionContextUsage | null;
  /** Completed turns other than `/compact` since this process started (cooldown clock). */
  regularTurns: number;
  /** The driver can compact this conversation now (it has a thread with turns to compact). */
  supportsCompact: boolean;
  /** Idle for a system turn: no turn, request, question, queued message or terminal handoff. */
  idle: boolean;
  /** A one-shot prefix is armed for the next accepted turn. */
  prefixArmed: boolean;
}

export interface SessionHandoff {
  /** The terminal now writing the conversation, once it was opened. */
  ptyId: string | null;
  at: number;
}

type ArtifactGuard={instanceId:string;token:string};
export interface QueuedMessage {
  artifactGuard?:ArtifactGuard;
  id: string;
  text: string;
  attachments: AgentTurnAttachment[];
  model?: string | null;
  effort?: string | null;
  policy?: AgentSessionPolicy;
  permission?: AgentPermissionState;
  network?: boolean;
  freshContext?: boolean;
  /** When the person submitted it (kept through the queue: confirmations are judged by this time). */
  queuedAt: number;
  /** Composed by the host (e.g. a Swarm start notice), never the person's own words. */
  hostComposed?: boolean;
}

export type DirectSnapshotDisposition = 'discard' | 'protect' | 'activate';

type MessageInput = {
  artifactGuard?:ArtifactGuard;
  dispatchAllowed?: () => boolean;
  expectedSnapshotId?: string;
  validateBeforeDispatch?: () => Promise<boolean>;
  text: string; model?: string | null; effort?: string | null; policy?: AgentSessionPolicy; network?: boolean;
  /** The 5-choice permission; wins over `policy`. */
  permission?: AgentPermissionState;
  freshContext?: boolean; attachments?: readonly AgentTurnAttachment[];
  /** Original submission time (a dequeued message keeps the time it was queued). */
  submittedAt?: number;
  /** Host-composed text: runs as a system turn and never counts as the person's message. */
  hostComposed?: boolean;
};

// The queue lives only as long as the process: after a restart nothing is sent on its own.
// Capabilities are recomputed from the driver on load; older files have no provider or handoff.
type SavedInfo = Omit<AgentSessionInfo, 'status' | 'lastTurnStatus' | 'error' | 'pendingQuestions' | 'queued' | 'queuePaused' | 'goal' | 'capabilities' | 'provider' | 'handoff' | 'permission' | 'effectivePermission' | 'autoReviewDenial' | 'contextUsage' | 'brainContext' | 'storageError'>
  & { provider?: unknown; handoff?: { ptyId?: unknown; at?: unknown } | null; permission?: unknown; brainPending?: 'first' | 'compact' };
/** A session row's payload in durable history (its timeline lives in the history tables). */
type StoredSession = SavedInfo & { hasTurns?: boolean };

interface PendingRequest {
  turnKey: string;
  request: AgentRuntimeRequest;
  resolve: (response: AgentRuntimeResponse) => void;
  onAbort?: () => void;
}

interface Session {
  roomCatalogKey?: string;
  modelStamp?: string;
  roomContextId?: string;
  roomTurnKeys?: string[];
  writerSettlement?: Promise<void>;
  writerFailure?: Error;
  roomSnapshot?: (key:string,version:string)=>void;
  roomDemo?: boolean;
  roomRoot?: RoomRootBinding;
  roomQuestionTurn?: string;
  roomPolicy?:'workspace-write'|'read-only';
  roomAnswer?: { key: string; text: string };
  roomCoordinator?: 'direct' | 'dispatch';
  brainPending?: 'first' | 'compact';
  preparingBrain?: AbortController;
  /** The last turn's end hook (memory put back, kept out) still running; the next turn reads memory after it. */
  turnEnding?: Promise<unknown>;
  toolReloading?: boolean;
  info: AgentSessionInfo;
  driver: AgentSessionDriver | null;
  retiringDriver?: AgentSessionDriver;
  roomClose?: Promise<void>;
  stopRequested?: boolean;
  timeline: WorkerTimeline;
  turns: number;
  requests: Map<string, PendingRequest>;
  /** Bumped for each provider process, so a replaced process cannot change the session. */
  generation: number;
  /** The provider accepted a turn; Codex saves a thread only then, so before it there is nothing to resume. */
  hasTurns: boolean;
  /** The person interrupted while a `/goal` turn was being started; its goal must not stay active. */
  goalTurnInterrupted?: boolean;
  /** Policy the live process was launched with; Aha MCP approvals are baked in at that point. */
  launchedPolicy: AgentSessionPolicy | null;
  denialInFlight?: boolean;
  /** The Codex auto-review event behind `info.autoReviewDenial`, kept host-side only. */
  autoReviewEvent?: Record<string, unknown> | null;
  /** The live process already has the Swarm MCP (lobby or coordinator): binding needs no restart. */
  launchedSwarmMcp?: boolean;
  /** The live process has only the project memory tools (a plain conversation). */
  launchedBrainMcp?: boolean;
  /** This context was already asked to propose what it learned before compaction. */
  brainDistillAsked?: boolean;
  /** A title the person chose that the provider has not stored yet; sent when a process is next up. */
  unsyncedName: string | null;
  /** Events of the live process, so orchestration can ask the person inside the running turn. */
  events?: AgentSessionEvents;
  /** When the person submitted the message behind the running turn (not when it was dequeued). */
  turnSubmittedAt?: number;
  /** The Workstream the live process was launched to orchestrate (its MCP server), if any. */
  launchedWorkstreamId?: string | null;
  /** The sub-agent model guidance in the live process's rules, and the last one the conversation was told. */
  modelGuidance?: { launched: string; told: string };
  /** Built and prepended to the provider prompt of the next accepted turn only (display stays clean). */
  nextTurnPrefix?: (() => string) | null;
  /** A maintenance step (compact / rollover) owns the session: no idle signal or system wake meanwhile. */
  holdIdle?: boolean;
  /** Completed non-`/compact` turns, the cooldown clock of automatic maintenance. */
  regularTurns: number;
  /** The coordinator model last asked for and what the driver made of it, so an alias is not sent again every turn. */
  appliedModel?: { asked: string; got: string | null };
  /** The provider is being replaced: the stored row stays on the old conversation until the new one is open. */
  switching?: boolean;
  /** Durable history holds turns not loaded into the timeline yet (read on first view). */
  unloaded?: boolean;
  loading?: Promise<void>;
  /** The last session row given to the history journal, to skip unchanged rewrites. */
  recorded?: string;
}

export interface AgentSessionManagerDependencies {
  roomAccountCheck?: (contextId: string, cwd: string) => import('./agent-session-driver.js').RoomAccountCheck;
  roomCatalogKey?: (provider: AgentProvider, cwd: string) => string | undefined;
  roomModelsOpened?: (provider: AgentProvider, cwd: string, key: string, rows: CodexModelOption[]) => void;
  prepareCrop?:(guard:ArtifactGuard,cwd:string)=>Promise<{path:string;cleanup:()=>Promise<void>}|undefined>;
  validateArtifact?:(guard:ArtifactGuard)=>Promise<boolean>;
  /** A direct writable folder turn acquires the shared directory lease and a pre-turn snapshot. */
  beginDirectFolderTurn?: (input: { sessionId: string; cwd: string; turnKey: string; expectedSnapshotId?:string; readOnly: boolean }) => Promise<{ finish: (mode: DirectSnapshotDisposition) => Promise<void|string> } | null>;
  brainPrompt?: BrainPromptLoader;
  launch: (
    sessionId: string, cwd: string, events: AgentSessionEvents,
    options: {
      roomPolicy?: Session['roomPolicy'];
      policy: AgentSessionPolicy; provider: AgentProvider; resumeSessionId?: string;
      /** The session's 5-choice permission; a person's own conversation always runs in `direct` scope. */
      permission?: AgentPermissionState;
      executionScope?: 'direct';
      /** Coordinator rules, for drivers that take them at launch (Claude Code) rather than in `open`. */
      developerInstructions?: string;
      /** The Swarm this coordinator session drives; it mounts `agent-mcp-server.cjs` on the Swarm plane. */
      swarmId?: string;
      /** No Swarm yet, but the Swarm MCP is mounted so the conversation can start one itself. */
      swarmLobby?: boolean;
      /** The Workstream this conversation orchestrates; it gets the Workstream MCP server. */
      workstreamId?: string;
      /** A plain conversation with no coordination MCP: only the project memory tools are mounted. */
      brainMcp?: boolean;
    },
  ) => AgentSessionDriver;
  /** Whether a plain conversation gets the project memory tools (MemoryRemember / MemoryForget / MemoryRead). */
  brainMcp?: (sessionId: string) => boolean;
  /** Standing memory rules for a plain conversation that has `brainMcp` mounted. */
  brainInstructions?: (sessionId: string) => string;
  /** Whether plain conversations get the Swarm MCP in lobby mode (they decide on teams themselves). */
  swarmLobby?: (sessionId: string) => boolean;
  /** Rules for a lobby conversation (when and how big a team to start). */
  swarmLobbyInstructions?: (sessionId: string) => string;
  /** Coordinator rules for a session bound to a Swarm; without it Swarm binding is unavailable. */
  swarmInstructions?: (sessionId: string, swarmId: string) => string;
  /** Legacy alias of `onSessionIdle`, called only for Swarm coordinator sessions (see `wakeSwarm`). */
  onSwarmCoordinatorIdle?: (sessionId: string) => void;
  /** A Swarm coordinator or Workstream Orchestrator session became idle and can take a system turn (see `wakeSession`). */
  onRoomCoordinator?: (info: AgentSessionInfo) => void;
  allowWorkbench?: (workstreamId: string, interactive: boolean) => Promise<void>;
  onSessionIdle?: (sessionId: string) => void;
  onGitRefresh?: (cwd: string) => void;
  /** Orchestrator rules for a Workstream conversation; without it Workstream binding is unavailable. */
  workstreamInstructions?: (sessionId: string, workstreamId: string) => string;
  /** What the Orchestrator's rules say about sub-agent models; a change made while it runs is told on its next turn. */
  subAgentModelGuidance?: (workstreamId: string) => string;
  /** The person's model and effort for a Workstream's Orchestrator on this provider; used by every turn that names none. */
  coordinatorModel?: (workstreamId: string, provider: AgentProvider) => { model: string | null; effort: string | null } | null;
  /** Fence the Orchestrator running marker and policy before dispatch. */
  flushOrchestration?: (workstreamId: string, dispatchOrchestrator?: boolean) => Promise<void>;
  /** The Workstream a new or adopted session belongs to when none is given (D1: the active one). */
  defaultWorkstreamId?: () => string | null;
  /**
   * The person's own message started a turn (any session); system wakes and host-composed text
   * never call this. `submittedAt` is when the person submitted it, not when the queue released it.
   */
  onPersonTurn?: (sessionId: string, submittedAt: number) => void;
  /**
   * Durable conversation history (runtime.db): every session and its full timeline, with no cap on
   * how many sessions or how much output is kept. Omitted keeps sessions in memory only.
   */
  history?: {
    journal: TimelineJournal;
    port: TimelineHistoryPort;
    /** Open direct sessions as stored at startup. */
    sessions: readonly TimelineSessionRow[];
    /** The key under which an attachment file the app manages is claimed, or null for any other path. */
    attachmentKey?: (path: string) => string | null;
  };
  modelCache?: {
    initial: Record<string, unknown>;
    inputStamp?: (provider: AgentProvider) => string | undefined;
    save: (provider: string, models: CodexModelOption[], inputStamp?: string) => Promise<void>;
  };
  /**
   * A turn ended (completed, interrupted or failed), with what it did. Called before the next queued
   * message starts, so work it queues runs ahead of that turn's own start.
   * A returned promise holds the session's next turn (up to `turnEndWaitMs`) before it reads memory.
   */
  onTurnEnded?: (sessionId: string, turn: { key: string; origin: 'person' | 'system'; prompt: string; items: readonly WorkerTimelineItem[] }) => void | Promise<unknown> | null;
  turnEndWaitMs?: number;
  /** Settings > Agent permissions, for the terminal flags of a handoff (custom arguments win). */
  agentPermissions?: () => AgentPermissionsSettings | null;
  /** Whether the host runs as POSIX root (Claude refuses bypass as root outside a sandbox). */
  isRoot?: () => boolean;
  platform?: string;
  now?: () => number;
}

const DECLINE: AgentRuntimeResponse = { decision: 'decline' };

/** The approval card's provider facts: cleaned of ANSI/control text, blocked path first, never the raw command. */
function approvalPresentation(request: AgentRuntimeRequest): WorkerTimelineApprovalPresentation {
  const paths = presentationPaths(request.paths, request.blockedPath);
  const text = (value: unknown, max: number) => stripAnsiControl(value, max);
  const displayName = text(request.displayName, 200);
  const decisionReason = text(request.decisionReason, 2_000);
  const matchedAskRule = text(request.matchedAskRule, 500);
  return {
    ...(request.command ? { isCommand: true } : {}),
    ...(displayName ? { displayName } : {}),
    ...(decisionReason ? { decisionReason } : {}),
    ...(matchedAskRule ? { matchedAskRule } : {}),
    ...(paths.length ? { paths } : {}),
    ...(request.dangerouslyDisableSandbox ? { dangerouslyDisableSandbox: true } : {}),
    ...(request.personOnly ? { personOnly: true } : {}),
  };
}
export const MAX_QUEUED_MESSAGES = 10;
const MAX_GOAL_OBJECTIVE_CHARS = 2_000;

const GOAL_STATUS_LABELS: Record<AgentSessionGoal['status'], string> = {
  active: '进行中',
  paused: '已暂停',
  blocked: '已阻塞',
  usageLimited: '额度受限',
  budgetLimited: '预算受限',
  complete: '已完成',
};

const describeGoal = (goal: AgentSessionGoal) => `当前目标（${GOAL_STATUS_LABELS[goal.status]}）：${goal.objective}`;

/** A session's permission and its legacy mirror, clamped to what the driver enforces (never wider). */
function sessionPermission(provider: AgentProvider, input: { permission?: unknown; policy?: unknown }): {
  permission: AgentPermissionState; policy: AgentSessionPolicy;
} {
  const requested = permissionStateFrom({
    permission: input.permission && typeof input.permission === 'object' ? input.permission as Partial<AgentPermissionState> : null,
    policy: input.policy,
  });
  const permission = supportedPermission(provider, requested, 'direct').state;
  return { permission, policy: toLegacySessionPolicy(permission.permissionMode, permission.readOnly) };
}

/**
 * Conversations a person drives directly. The
 * person in the session is the only writer and the only one who answers its approvals and questions.
 */
function mergedLines(field: 'restored' | 'keptOut', previous: WorkerTimelineMemoryNote | undefined, note: WorkerTimelineMemoryNote) {
  const lines = [...new Set([...(previous?.[field] ?? []), ...(note[field] ?? [])])];
  return lines.length ? { [field]: lines } : {};
}

export class AgentSessionManager {
  private readonly cropCleanups = new Map<string, () => Promise<void>>();
  private async releaseCrop(key: string) {
    const remove = this.cropCleanups.get(key);
    this.cropCleanups.delete(key);
    await remove?.();
  }
  private readonly waitingForWriterExit=new WeakSet<Set<string>>();
  fenceWriterUntilExit(id:string) {
    const driver=this.sessions.get(id)?.driver;
    const pending=driver && this.directExitTurns.get(driver);
    if(pending) this.waitingForWriterExit.add(pending);
  }
  private readonly directExitTurns = new WeakMap<AgentSessionDriver, Set<string>>();
  private readonly directFolderTurns = new Map<string, {
    finish: (mode: DirectSnapshotDisposition) => Promise<void>;
    pending: Set<string>;
    mode: DirectSnapshotDisposition;
  }>();

  private async finishDirectFolderTurn(turnKey: string, exited=false): Promise<void> {
    const turn = this.directFolderTurns.get(turnKey);
    if (!turn) return;
    // A cancellation receipt may precede the OS exit. Only the driver's
    // exitConfirmed callback may settle an already dispatched fenced writer.
    const fenced = this.waitingForWriterExit.has(turn.pending);
    if (!exited && (fenced || turn.mode !== 'discard')) return;
    this.directFolderTurns.delete(turnKey);
    turn.pending.delete(turnKey);
    // An exit can race the driver's response. Retain recovery data without
    // advancing the baseline until the turn is known to have run.
    // Exit proves exclusion, not success. A late acceptance cannot commit a timed-out writer.
    await turn.finish(fenced ? 'protect' : turn.mode);
  }
  private readonly sessions = new Map<string, Session>();
  private readonly openingTerminal = new Set<string>();
  private readonly modelStamps = new Map<AgentProvider, string>();
  private readonly providerModels = new Map<AgentProvider, CodexModelOption[]>();
  private readonly timelineListeners = new Set<(change: WorkerTimelineChange) => void>();
  private readonly sessionListeners = new Set<(sessions: AgentSessionInfo[]) => void>();
  private readonly now: () => number;
  private readonly journal: TimelineJournal | null;
  private readonly offJournal: (() => void) | null;
  private disposing = false;

  constructor(private readonly deps: AgentSessionManagerDependencies) {
    this.now = deps.now ?? Date.now;
    this.journal = deps.history?.journal ?? null;
    this.offJournal = this.journal?.subscribe({
      failure: (failure) => this.storageFailed(failure),
      recovered: (ids) => this.storageRecovered(ids),
    }) ?? null;
    if (deps.history) this.loadHistory(deps.history.sessions);
    else this.restoreModels(deps.modelCache?.initial ?? null);
  }

  onTimelineChange(listener: (change: WorkerTimelineChange) => void): () => void {
    this.timelineListeners.add(listener);
    return () => this.timelineListeners.delete(listener);
  }

  onSessionsChanged(listener: (sessions: AgentSessionInfo[]) => void): () => void {
    this.sessionListeners.add(listener);
    return () => this.sessionListeners.delete(listener);
  }

  roomOfficeTurn(id:string,root:string) {
    const session=this.sessions.get(id);
    if (!session || session.roomCoordinator!=='direct' || session.roomPolicy!=='workspace-write' ||
        session.roomDemo || session.roomRoot?.path!==root || !session.roomRoot.valid() ||
        !['codex','claude','pi'].includes(session.info.provider) || session.info.permission.readOnly ||
        session.info.status!=='running' || this.activeTurnOrigin(id)?.origin!=='person') return;
    const turn=session.timeline.activeTurn?.dispatchId;
    return turn && this.directFolderTurns.has(turn) ? turn : undefined;
  }
  // Host-only. Neither the driver event nor unrelated session data crosses room IPC.
  roomExecution(id: string) {
    const session = this.sessions.get(id);
    if (!session?.roomPolicy) return;
    // Direct writers close their transport during settlement. The confirmed report
    // remains authoritative for that completed turn until the room retires the session.
    return snapshotRoomExecution(session.info);
  }
  roomApprovals(id: string) {
    const s = this.sessions.get(id);
    const turn = s?.timeline.activeTurn;
    if (!s || !turn || s.info.status !== 'running' || s.roomPolicy !== 'workspace-write' ||
        s.roomCoordinator === 'dispatch' || s.roomDemo || s.roomRoot?.path !== s.info.cwd ||
        !s.roomRoot.valid() || !s.driver?.alive || s.roomClose) return;
    const { permission } = snapshotRoomExecution(s.info);
    if (permission.readOnly) return;
    const pending = turn.items.filter(item => item.kind === 'approval' && item.status === 'pending' &&
      s.requests.get(item.approvalId)?.turnKey === turn.dispatchId);
    const denial = s.info.provider === 'codex' && permission.permissionMode === 'auto' ? s.info.autoReviewDenial : null;
    return { pending, denial, permission };
  }
  roomCoordinator(id: string) { return this.sessions.get(id)?.roomCoordinator; }
  roomWorkstream(id: string) {
    const s = this.sessions.get(id);
    return s?.roomCoordinator ? s.info.workstreamId : null;
  }
  async suspendCoordinator(id: string) {
    const s = this.sessions.get(id);
    if (!s || s.roomPolicy || s.info.sessionRole !== 'orchestrator') return;
    if (this.sessionBusy(id) || s.writerSettlement || s.info.queued.length) throw Error('工作台协调者正忙，请等待回合结束。');
    const driver = s.driver;
    if (!driver) return;
    s.generation++;
    s.info.status = 'starting';
    this.sessionsChanged();
    try {
      await driver.close(true);
      if (!await waitForProcessExit(driver)) throw Error('工作台协调进程退出尚未确认，请稍后重试。');
      s.driver = null;
      s.info.status = 'suspended';
    } finally {
      if (s.driver === driver) s.info.status = 'failed';
      this.sessionsChanged();
    }
  }
  roomAnswer(id: string, key: string) {
    const answer = this.sessions.get(id)?.roomAnswer;
    return answer?.key === key ? answer.text : undefined;
  }

  isRoomSession(id:string){return !!this.sessions.get(id)?.roomPolicy}
  roomNeedsInput(id: string) {
    return Boolean(this.sessions.get(id)?.roomQuestionTurn);
  }
  roomReady(id:string){
    const session=this.sessions.get(id);
    return !!session?.roomPolicy&&!roomRecipientIssue(session.info.provider)&&!session.retiringDriver&&!session.roomClose&&session.info.status==='idle'&&!!session.driver?.alive&&!this.sessionBusy(id);
  }
  list(): AgentSessionInfo[] {
    return [...this.sessions.values()].filter(session=>!session.roomPolicy).map((session) => structuredClone(session.info));
  }

  /** What is loaded now; `timeline()` also reads the newest page of durable history first. */
  getTimeline(id: string): WorkerTimelineSnapshot | null {
    return this.sessions.get(id)?.timeline.snapshot() ?? null;
  }

  /** The session's timeline with the newest page of its durable history loaded (≤ 50 turns / 1 MiB). */
  async timeline(id: string): Promise<WorkerTimelineSnapshot | null> {
    const session = this.sessions.get(id);
    if (!session) return null;
    await this.loadHistoryPage(session);
    return this.sessions.get(id)?.timeline.snapshot() ?? null;
  }

  /**
   * An older page of durable history: turns before `beforeTurn` (oldest first), or with
   * `beforeItem` the items of that turn before that ordinal.
   */
  async timelinePage(id: string, input: { beforeTurn?: string | null; beforeItem?: number | null }) {
    const { port } = this.requireHistory(id);
    await this.journal!.flush().catch(() => {});
    return readTimelinePage(port, { sessionId: id, ...input });
  }

  /** A slice of one field's full text kept in durable history (output beyond the live cap). */
  async timelineText(id: string, input: { turnKey: string; itemId: string; field: string; offset?: number; limit?: number }) {
    const { port } = this.requireHistory(id);
    await this.journal!.flush().catch(() => {});
    return port.historyText({ sessionId: id, ...input });
  }

  private requireHistory(id: string) {
    if (!this.sessions.has(id)) throw new Error('会话不存在');
    if (!this.deps.history) throw new Error('当前环境没有保存会话记录');
    return this.deps.history;
  }

  private loadHistoryPage(session: Session): Promise<void> {
    if (!session.unloaded || !this.deps.history) return Promise.resolve();
    session.loading ??= readTimelinePage(this.deps.history.port, { sessionId: session.info.id }).then((page) => {
      session.unloaded = false;
      session.timeline.hydrate(page.turns, page.more);
    }).finally(() => { session.loading = undefined; });
    return session.loading;
  }

  /** New interactive launches must not open a tab for a failed driver. Keep create()'s
   * inspection contract for callers that manage failed sessions themselves. */
  async createReady(input: Parameters<AgentSessionManager['create']>[0]): Promise<AgentSessionInfo> {
    const info = await this.create(input);
    if (info.status === 'idle') return info;
    const reason = info.error || '会话启动未完成，请重试。';
    if (info.status === 'failed') await this.close(info.id, { requireExit: true });
    throw new Error(reason);
  }

  async create(input: {
    roomThread?:string;
    roomContextId?: string;
    roomTurnKeys?: string[];
    roomSnapshot?: (key:string,version:string)=>void;
    roomDemo?: boolean;
    roomRoot?: RoomRootBinding;
    roomPolicy?:'workspace-write'|'read-only';
    roomCoordinator?: 'direct' | 'dispatch';
    roomMember?: string;
    cwd: string; policy: AgentSessionPolicy; permission?: AgentPermissionState; model?: string | null; effort?: string | null; network?: boolean;
    title?: string; provider?: AgentProvider; workstreamId?: string; sessionRole?: 'orchestrator' | 'member' | 'standalone';
  }): Promise<AgentSessionInfo> {
    const provider = normalizeDriverId(input.provider);
    const capabilities = driverCapabilities(provider);
    const roomPermission = input.permission;
    const roomReader = input.roomPolicy === 'read-only';
    const invalidPermission = roomPermission ? (
      roomPermission.readOnly !== roomReader ||
      input.policy !== toLegacySessionPolicy(roomPermission.permissionMode, roomReader) ||
      (roomReader ? roomPermission.permissionMode !== 'ask' :
        input.roomMember !== 'main' || input.roomRoot?.path !== input.cwd || !input.roomRoot.valid() ||
        !['ask', provider === 'pi' ? 'accept-edits' : 'auto', 'full-access'].includes(roomPermission.permissionMode))
    ) : input.roomPolicy !== input.policy;
    const invalidDemo = input.roomDemo && (provider !== 'codex' || input.roomPolicy !== 'read-only');
    if (input.roomPolicy && input.sessionRole === 'orchestrator' &&
      (!input.roomCoordinator || input.roomDemo || provider === 'opencode' ||
       input.roomPolicy !== (input.roomCoordinator === 'dispatch' ? 'read-only' : 'workspace-write') ||
       input.roomRoot?.path !== input.cwd || !input.roomRoot.valid())) throw Error('当前讨论室不可编排');
    if (invalidDemo || (input.roomPolicy && (
      (input.provider !== undefined && input.provider !== provider) || !capabilities.supportsReadOnly ||
      invalidPermission || !['codex', 'claude', 'pi', 'opencode'].includes(provider) ||
      (input.roomCoordinator && input.sessionRole !== 'orchestrator') ||
      (input.roomMember && input.roomMember !== 'main' && !roomReader) ||
      (provider === 'opencode' && !roomReader) ||
      (input.roomPolicy === 'read-only' && input.network)
    ))) {
      throw Error('讨论室驱动或权限不匹配');
    }
    const recipientIssue = input.roomPolicy && roomRecipientIssue(provider);
    if (recipientIssue) throw Error(recipientIssue);
    if (input.sessionRole === 'orchestrator' && (!input.workstreamId || !capabilities.orchestration || !this.workstreamsOn())) {
      throw new Error('当前会话驱动不能作为 Workstream Orchestrator');
    }
    const owner = this.ownerFor(input.workstreamId);
    const info: AgentSessionInfo = {
      id: `agent-session-${randomUUID()}`, provider, capabilities, handoff: null, title: input.title?.trim() || '', cwd: input.cwd,
      model: input.model ?? null, effort: capabilities.efforts ? input.effort ?? null : null,
      ...sessionPermission(provider, input), network: capabilities.network && (input.network ?? false),
      ...(owner ? { workstreamId: owner, sessionRole: input.sessionRole ?? 'standalone' } : {}),
      providerSessionId: null, status: 'starting', error: null, pendingQuestions: [],
      queued: [], queuePaused: false, goal: null, contextUsage: null, createdAt: this.now(),
    };
    if (this.disposing) throw new Error('应用正在退出');
    this.refuseWithoutStorage();
    const session = this.track(info, undefined, undefined, input.roomPolicy);
    if(input.roomPolicy&&input.roomThread){
      info.providerSessionId=input.roomThread;
      session.hasTurns=true;
    }
    session.roomCoordinator = input.roomCoordinator;
    session.roomDemo=input.roomDemo;
    session.roomContextId = input.roomContextId;
    if (input.roomPolicy && provider === 'codex') session.roomTurnKeys = input.roomTurnKeys ?? [];
    session.roomRoot = input.roomRoot;
    session.roomSnapshot=input.roomSnapshot;
    session.brainPending = 'first';
    this.sessionsChanged();
    if (this.journal) {
      // A conversation exists only once its record is durable.
      try {
        await this.journal.flush();
      } catch (error) {
        this.sessions.delete(info.id);
        this.recordSession(session, this.now());
        this.notifySessions();
        throw new Error(`会话记录无法保存：${error instanceof Error ? error.message : String(error)}`);
      }
      if (this.disposing) return structuredClone(info);
    }
    await this.connect(session,!!(input.roomPolicy&&input.roomThread));
    return structuredClone(info);
  }

  /**
   * Reopens a stored provider conversation without starting a process: the session is suspended
   * with the replayed history, and the first message resumes the thread. A conversation already
   * open here is returned as it is.
   */
  adopt(input: {
    providerSessionId: string; cwd: string; title: string; policy: AgentSessionPolicy;
    model?: string | null; effort?: string | null;
    timeline: (sessionId: string) => WorkerTimelineSnapshot;
  }): AgentSessionInfo {
    const open = [...this.sessions.values()].find((session) => session.info.providerSessionId === input.providerSessionId);
    if (open) return structuredClone(open.info);
    if (this.disposing) throw new Error('应用正在退出');
    this.refuseWithoutStorage();
    const id = `agent-session-${randomUUID()}`;
    const info: AgentSessionInfo = {
      id, provider: 'codex', capabilities: driverCapabilities('codex'), handoff: null, title: input.title.trim(), cwd: input.cwd,
      model: input.model ?? null, effort: input.effort ?? null, ...sessionPermission('codex', { policy: input.policy }), network: false,
      ...(this.ownerFor(undefined) ? { workstreamId: this.ownerFor(undefined), sessionRole: 'standalone' as const } : {}),
      providerSessionId: input.providerSessionId, status: 'suspended', error: null,
      pendingQuestions: [], queued: [], queuePaused: false, goal: null, contextUsage: null, createdAt: this.now(),
    };
    const session = this.track(info, input.timeline(id));
    // The stored thread exists at the provider, so it is rejoined even if no turn replayed.
    session.hasTurns = true;
    session.timeline.setMeta({ alive: false, providerSessionId: input.providerSessionId });
    this.sessionsChanged();
    return structuredClone(info);
  }

  /**
   * Starts a turn with the person's message, resuming the provider conversation first if the
   * session was suspended or its process died. A session takes one turn at a time.
   */
  async send(id: string, input: MessageInput): Promise<TurnDelivery> {
    if (this.disposing) return { status: 'not_accepted', reason: '应用正在退出' };
    const session = this.sessions.get(id);
    const text = input.text.trim();
    const submittedAt = input.submittedAt ?? this.now();
    if (!session) return { status: 'not_accepted', reason: 'Session not found' };
    if (session.writerFailure) return {status:'not_accepted', reason:session.writerFailure.message};
    if (session.writerSettlement) return { status: 'not_accepted', reason: '旧写进程仍在退出，请稍后重试' };
    const unsaved = this.storageRefusal();
    if (unsaved) return { status: 'not_accepted', reason: unsaved };
    if (!text && !input.attachments?.length) return { status: 'not_accepted', reason: 'Message is empty' };
    const { info } = session;
    const recipientIssue = session.roomPolicy && roomRecipientIssue(info.provider);
    if (recipientIssue) return { status: 'not_accepted', reason: recipientIssue };
    if (!session.roomPolicy && info.sessionRole === 'orchestrator' && info.workstreamId && this.deps.allowWorkbench) {
      try {
        await this.deps.allowWorkbench(info.workstreamId, !input.hostComposed);
        if (this.disposing || this.sessions.get(id) !== session || session.writerSettlement)
          return { status: 'not_accepted', reason: '会话已变化，请重新发送。' };
      }
      catch (e) { return { status: 'not_accepted', reason: String(e) }; }
    }
    if (info.handoff) return { status: 'not_accepted', reason: '这个会话正在终端中继续；退出终端后点「回到这里」再发送' };
    if(session.roomPolicy && (
       (input.permission && !samePermissionState(input.permission, info.permission)) ||
       (input.policy && (input.policy !== info.policy || (!input.permission &&
         !samePermissionState(permissionStateFrom({policy: input.policy}), info.permission)))) ||
       (session.roomRoot && !session.roomRoot.valid()) ||
       (input.network !== undefined && input.network !== info.network))) {
      return {status:'not_accepted',reason:'讨论室权限不允许修改'};
    }
    const compact = !input.attachments?.length && /^\/compact\s*$/iu.test(text);
    if (compact && (input.freshContext || !session.hasTurns)) {
      return { status: 'not_accepted', reason: '还没有可压缩的对话记录' };
    }
    if (!input.permission && input.policy && !info.capabilities.policies.includes(input.policy)) {
      return { status: 'not_accepted', reason: '当前会话驱动不支持这个权限档位' };
    }
    if (input.permission && !info.capabilities.permissionModes.includes(input.permission.permissionMode)) {
      return { status: 'not_accepted', reason: '当前会话驱动不支持这个权限档位' };
    }
    if (input.permission?.readOnly && !info.capabilities.supportsReadOnly) {
      return { status: 'not_accepted', reason: '当前会话驱动不支持只读' };
    }
    if (input.network && !info.capabilities.network) return { status: 'not_accepted', reason: '当前会话驱动不支持联网开关' };
    const wantedState = input.permission || input.policy ? sessionPermission(info.provider, input) : null;
    const wanted = wantedState?.policy ?? info.policy;
    const wantedPermission = wantedState?.permission ?? info.permission;
    const applyWanted = () => { info.policy = wanted; info.permission = wantedPermission; };
    if (input.freshContext) {
      if (info.status === 'running' || info.status === 'starting' || session.driver?.busy) {
        return { status: 'not_accepted', reason: `Session is ${info.status}` };
      }
      if (info.status === 'closed') return { status: 'not_accepted', reason: 'Session is closed' };
      const previousPolicy = info.policy;
      const previousPermission = info.permission;
      const previousModel = info.model;
      const previousEffort = info.effort;
      applyWanted();
      if (input.model) info.model = input.model;
      if (input.effort !== undefined) info.effort = input.effort;
      info.goal = null;
      info.contextUsage = null;
      info.brainContext = null;
      // A briefing armed for the old thread (after a compact) does not describe the new one.
      session.nextTurnPrefix = null;
      session.brainPending = 'first';
      session.hasTurns = false;
      if (info.title) session.unsyncedName = info.title;
      if (session.driver?.alive) {
        const driver = session.driver;
        session.generation++;
        session.driver = null;
        info.status = 'starting';
        this.sessionsChanged();
        await driver.close();
      }
      await this.connect(session, false);
      if ((info.status as AgentSessionStatus) !== 'idle') {
        info.policy = previousPolicy;
        info.permission = previousPermission;
        info.model = previousModel;
        info.effort = previousEffort;
        this.sessionsChanged();
        return { status: 'not_accepted', reason: info.error ?? '无法开启新上下文' };
      }
    } else if (this.resumable(session)) {
      const previousPolicy = info.policy;
      const previousPermission = info.permission;
      const previousModel = info.model;
      const previousEffort = info.effort;
      // A resumed process is launched with the wanted permission, so nothing is left to switch.
      applyWanted();
      if (input.model) info.model = input.model;
      if (input.effort !== undefined) info.effort = input.effort;
      await this.connect(session, true, input.effort !== undefined);
      if (session.info.status !== 'idle') {
        info.policy = previousPolicy;
        info.permission = previousPermission;
        info.model = previousModel;
        info.effort = previousEffort;
        this.sessionsChanged();
        return { status: 'not_accepted', reason: session.info.error ?? 'Session did not resume' };
      }
    }
    if (!session.driver?.alive || (session.info.status !== 'idle' && session.info.status !== 'failed')) {
      return { status: 'not_accepted', reason: `Session is ${session.info.status}` };
    }
    if (session.info.status === 'failed') {
      session.info.error = null;
    }
    // A driver that fixes its tool set at launch (Pi read-only) is restarted onto the same
    // conversation when that launch-time tier changes.
    const relaunch = (info.capabilities.policyNeedsRelaunch && wanted !== session.launchedPolicy) ||
      (info.capabilities.readOnlyNeedsRelaunch && session.driver.requiresRelaunchForPermission === undefined && wantedPermission.readOnly !== (session.launchedPolicy === 'read-only')) ||
      session.driver.requiresRelaunchForPermission?.(wantedPermission) === true;
    if (relaunch) {
      const previous = info.policy;
      const previousPermission = info.permission;
      applyWanted();
      const driver = session.driver;
      session.generation++;
      session.driver = null;
      info.status = 'starting';
      this.sessionsChanged();
      await driver.close();
      await this.connect(session, true);
      // connect() moved the status on; widen the type narrowed by the assignment above.
      if ((info.status as AgentSessionStatus) !== 'idle') {
        info.policy = previous;
        info.permission = previousPermission;
        this.sessionsChanged();
        return { status: 'not_accepted', reason: info.error ?? 'Session did not restart' };
      }
    }
    if (compact) {
      if (!session.driver?.compactThread) {
        return { status: 'not_accepted', reason: '当前会话不支持压缩上下文' };
      }
      return this.startCompactTurn(session);
    }
    if (!session.info.title) {
      const firstSkill = input.attachments?.find((item) => item.type === 'skill');
      session.info.title = (text.split('\n')[0] || (firstSkill?.type === 'skill' ? `$${firstSkill.name}` : '附件')).slice(0, 60);
    }
    session.turnSubmittedAt = input.hostComposed ? undefined : submittedAt;
    const turnInput = wantedState ? { ...input, policy: wanted, permission: wantedPermission } : input;
    const delivery = await this.startTurn(session, text, turnInput, input.hostComposed ? 'system' : undefined);
    if (delivery.status === 'accepted' && !input.hostComposed) this.deps.onPersonTurn?.(id, submittedAt);
    // Codex may refuse to name a thread before its first turn; try again once it has one.
    if (delivery.status === 'accepted' && session.unsyncedName) void this.syncName(session);
    return delivery;
  }

  /**
   * Keeps a message for after the running turn. A session with nothing running takes it at once
   * instead, so a turn that just ended does not strand it; a paused queue stays where it is.
   */
  async enqueue(id: string, input: MessageInput): Promise<{ ok: true; queued: boolean } | { ok: false; error: string }> {
    if (this.disposing) return { ok: false, error: '应用正在退出' };
    if(input.artifactGuard&&!(await this.deps.validateArtifact?.(input.artifactGuard).catch(()=>false)))return {ok:false,error:'终端选区已过期，请重新选择'};
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    if (session.toolReloading) return { ok: false, error: '正在重读工具配置，请稍后发送；消息尚未加入队列' };
    const unsaved = this.storageRefusal();
    if (unsaved) return { ok: false, error: unsaved };
    const text = input.text.trim();
    if (!text && !input.attachments?.length) return { ok: false, error: '消息是空的' };
    const { info } = session;
    if (info.handoff) return { ok: false, error: '这个会话正在终端中继续；退出终端后点「回到这里」再发送' };
    const busy = info.status === 'running' || info.status === 'starting' || Boolean(session.driver?.busy);
    if (!busy && (!info.queued.length || info.queuePaused)) {
      const delivery = await this.send(id, input);
      return delivery.status === 'accepted' ? { ok: true, queued: false } : { ok: false, error: delivery.reason };
    }
    if (info.status === 'closed') return { ok: false, error: '会话已结束' };
    if (info.queued.length >= MAX_QUEUED_MESSAGES) return { ok: false, error: `最多排队 ${MAX_QUEUED_MESSAGES} 条消息` };
    info.queued.push({
      ...(input.artifactGuard?{artifactGuard:input.artifactGuard}:{}),
      id: `q_${randomUUID().replace(/-/g, '').slice(0, 12)}`, text, attachments: [...(input.attachments ?? [])],
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      ...(input.policy ? { policy: input.policy } : {}),
      ...(input.permission ? { permission: { ...input.permission } } : {}),
      ...(input.network === undefined ? {} : { network: input.network }),
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(input.hostComposed ? { hostComposed: true } : {}),
      queuedAt: input.submittedAt ?? this.now(),
    });
    this.sessionsChanged();
    return { ok: true, queued: true };
  }

  /**
   * The person picked a permission for this conversation. A live process takes it in place when its
   * driver can; one that can only take it at launch is restarted onto the same conversation now if
   * idle, or before its next turn otherwise. Never wider than the driver enforces.
   */
  async setPermission(id: string, state: AgentPermissionState): Promise<
    { ok: true; permission: AgentPermissionState; effective: EffectivePermissionState | null; pending: boolean } | { ok: false; error: string }
  > {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    const { info } = session;
    if (info.status === 'closed') return { ok: false, error: '会话已结束' };
    if (!info.capabilities.permissionModes.includes(state.permissionMode)) return { ok: false, error: '当前会话驱动不支持这个权限档位' };
    if (state.readOnly && !info.capabilities.supportsReadOnly) return { ok: false, error: '当前会话驱动不支持只读' };
    const previous = {
      permission: info.permission,
      policy: info.policy,
      effectivePermission: info.effectivePermission ? structuredClone(info.effectivePermission) : null,
    };
    const next = sessionPermission(info.provider, { permission: state });
    // A turn prepared under an older tier must not override the person's newer selection.
    if (!samePermissionState(info.permission, next.permission)) session.preparingBrain?.abort(PERMISSION_CHANGED_BEFORE_SEND);
    info.permission = next.permission;
    info.policy = next.policy;
    const driver = session.driver;
    let pending = false;
    try {
      if (driver?.alive && !info.handoff) {
        if (info.status === 'starting') {
          driver.permissionPickedWhileStarting?.(next.permission);
          // No handshake confirmation yet: whatever the driver reports stays pending (counted as ask
          // for sub-agent ceilings) until the open lands, or a conservative ask with no report.
          const reported = driver.runningPermissionMode?.();
          info.effectivePermission = reported ? { ...structuredClone(reported), pendingNextTurn: true } : {
            requested: { ...next.permission },
            effective: previous.effectivePermission?.effective ?? {
              permissionMode: 'ask', readOnly: previous.permission.readOnly || next.permission.readOnly,
            },
            reported: previous.effectivePermission?.reported ?? null,
            pendingNextTurn: true,
            fallbackReason: previous.effectivePermission?.fallbackReason ?? null,
            activeMode: previous.effectivePermission?.activeMode ?? null,
          };
          pending = true;
        } else if (driver.applyPermissionMode) {
          const result = await driver.applyPermissionMode(next.permission);
          info.effectivePermission = result.state;
          const idle = info.status === 'idle' && !driver.busy && session.requests.size === 0 && session.driver === driver;
          if (result.status === 'needs-relaunch' && idle) {
            await this.relaunch(session);
          } else {
            pending = result.status !== 'applied';
          }
        } else {
          pending = true;
        }
      }
    } catch (error) {
      // Never leave a stricter intent on display while the old, wider driver keeps accepting sends.
      info.permission = previous.permission;
      info.policy = previous.policy;
      info.effectivePermission = session.driver?.alive
        ? session.driver.runningPermissionMode?.() ?? previous.effectivePermission
        : null;
      this.sessionsChanged();
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    this.sessionsChanged();
    return {
      ok: true, permission: { ...info.permission }, pending,
      effective: info.effectivePermission ? structuredClone(info.effectivePermission) : null,
    };
  }

  /** The person approves one retry of the action Codex's auto review denied. */
  async approveAutoReviewDenial(id: string, denialId: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const session = this.sessions.get(id);
    const denial = session?.info.autoReviewDenial;
    if (!session || !denial || denial.id !== denialId) return { ok: false, error: '没有可批准的自动审查拒绝' };
    const event = session.autoReviewEvent;
    if (!event || !session.driver?.alive || !session.driver.approveAutoReviewDenial) return { ok: false, error: '当前会话不能批准这个操作' };
    if (session.roomPolicy) {
      if (this.roomApprovals(id)?.denial?.id !== denialId || session.denialInFlight) return { ok: false, error: '审批已失效' };
      session.denialInFlight = true;
    }
    const approved = await session.driver.approveAutoReviewDenial(event).finally(() => { session.denialInFlight = false; });
    if (session.info.autoReviewDenial !== denial) return { ok: false, error: '审批已变化' };
    if (!approved) return { ok: false, error: 'Codex 未接受这次批准' };
    session.info.autoReviewDenial = null;
    session.autoReviewEvent = null;
    this.sessionsChanged();
    return { ok: true };
  }

  /** Restarts the idle process onto the same conversation, e.g. for a permission only set at launch. */
  private async relaunch(session: Session): Promise<void> {
    const driver = session.driver;
    session.generation++;
    session.driver = null;
    session.info.status = 'starting';
    this.sessionsChanged();
    await driver?.close();
    await this.connect(session, true);
    const replacement = session.driver as AgentSessionDriver | null;
    const running = replacement?.runningPermissionMode?.() ?? session.info.effectivePermission;
    if ((session.info.status as string) !== 'idle' || !replacement?.alive || replacement.busy || !running ||
        running.pendingNextTurn || !samePermissionState(running.requested, session.info.permission)) {
      throw new Error(session.info.error ?? '权限切换后，会话未能恢复到已确认的运行状态');
    }
  }

  /** The conversation changed its project memory in this turn (or in the turn `turnKey`, already
   *  ended, from its turn end): one collapsed receipt per turn, merged. */
  noteMemoryUpdate(id: string, note: WorkerTimelineMemoryNote, turnKey?: string) {
    const session = this.sessions.get(id);
    const turn = turnKey ? session?.timeline.turnByKey(turnKey) : session?.timeline.activeTurn;
    if (!session || !turn) return;
    const noticeId = `memory:${turn.key}`;
    const previous = turn.items.find((item): item is WorkerTimelineNoticeItem => item.kind === 'notice' && item.id === noticeId)?.memory;
    const merged: WorkerTimelineMemoryNote = {
      // A line added then forgotten in the same turn (or the reverse) nets out of the receipt.
      added: [...(previous?.added ?? []).filter((line) => !note.removed.includes(line)), ...note.added.filter((line) => !previous?.removed.includes(line))],
      removed: [...(previous?.removed ?? []).filter((line) => !note.added.includes(line)), ...note.removed.filter((line) => !previous?.added.includes(line))],
      topics: [...new Set([...(previous?.topics ?? []), ...note.topics])],
      ...mergedLines('restored', previous, note),
      ...mergedLines('keptOut', previous, note),
    };
    const parts = [merged.added.length && `新增 ${merged.added.length} 条`, merged.removed.length && `移出 ${merged.removed.length} 条`,
      merged.topics.length && `${merged.topics.length} 个主题文件`, merged.restored?.length && `放回 ${merged.restored.length} 条`,
      merged.keptOut?.length && `拦下 ${merged.keptOut.length} 条`].filter(Boolean);
    session.timeline.noticeOnTurn(turn.key, { id: noticeId, level: 'info', text: `记忆已更新${parts.length ? ` · ${parts.join(' / ')}` : ''}`, memory: merged });
    // A receipt on an ended turn is saved now; a running turn's is saved with the turn.
    if (turn.status !== 'running') this.sessionsChanged();
  }

  /** Takes a message out of the queue (to edit or drop it) and returns it. */
  unqueue(id: string, messageId: string): QueuedMessage | null {
    const session = this.sessions.get(id);
    const index = session?.info.queued.findIndex((message) => message.id === messageId) ?? -1;
    if (!session || index < 0) return null;
    const [message] = session.info.queued.splice(index, 1);
    if (!session.info.queued.length) session.info.queuePaused = false;
    this.sessionsChanged();
    return message!;
  }

  /** Lets a paused queue go on; the next message is sent now if nothing is running. */
  resumeQueue(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    session.info.queuePaused = false;
    this.sessionsChanged();
    this.drainQueue(session);
    return true;
  }

  /** Sends the next queued message if the session can take a turn; true when one went out. */
  private drainQueue(session: Session): boolean {
    const { info } = session;
    if (session.writerSettlement || info.queuePaused || !info.queued.length || this.disposing) return false;
    const ready = (info.status === 'idle' || info.status === 'failed') && Boolean(session.driver?.alive) && !session.driver?.busy && session.requests.size === 0;
    if (!ready && !this.resumable(session)) return false;
    const unsaved = (session.roomPolicy && roomRecipientIssue(info.provider)) || this.storageRefusal();
    if (unsaved) {
      info.queuePaused = true;
      info.error = unsaved;
      this.sessionsChanged();
      return false;
    }
    const next = info.queued.shift()!;
    this.sessionsChanged();
    const { id: _id, queuedAt, ...message } = next;
    // send() moves the status off idle before its first await, so nothing else takes this turn.
    void this.send(info.id, { ...message, submittedAt: queuedAt }).then((delivery) => {
      if (delivery.status === 'accepted' || !this.sessions.has(info.id)) return;
      if (delivery.status === 'not_accepted' && (delivery.reason === PERMISSION_CHANGED_BEFORE_SEND || Boolean(this.storageRefusal()))) {
        info.queued.unshift(next);
        info.error = delivery.reason;
      }
      info.queuePaused = true;
      this.sessionsChanged();
    });
    return true;
  }

  private async startTurn(
    session: Session, text: string,
    input: {
      artifactGuard?: ArtifactGuard;
      dispatchAllowed?: () => boolean;
      expectedSnapshotId?: string;
      validateBeforeDispatch?: () => Promise<boolean>;
      model?: string | null; effort?: string | null; policy?: AgentSessionPolicy; permission?: AgentPermissionState; network?: boolean;
      freshContext?: boolean; attachments?: readonly AgentTurnAttachment[];
    },
    origin?: 'system',
    display?: { prompt?: string; commandKind?: 'compact' | 'goal' },
    options?: { skipPrefix?: boolean },
  ): Promise<TurnDelivery> {
    const { info, timeline } = session;
    const recipientIssue = session.roomPolicy && roomRecipientIssue(info.provider);
    if (recipientIssue) return { status: 'not_accepted', reason: recipientIssue };
    const chosen = this.coordinatorModel(info);
    if (chosen) {
      const applied = session.appliedModel?.asked === chosen.model && session.appliedModel?.got === info.model;
      input = {
        ...input,
        ...(!input.model && chosen.model && !applied ? { model: chosen.model } : {}),
        ...(input.effort === undefined && chosen.effort ? { effort: chosen.effort } : {}),
      };
    }
    const driver = session.driver!;
    const turnKey = `${info.id}:${++session.turns}`;
    const armedPrefix = session.roomPolicy || options?.skipPrefix ? null : session.nextTurnPrefix ?? null;
    let prefix = '';
    if (armedPrefix) {
      try {
        prefix = armedPrefix().trim();
      } catch (error) {
        console.warn('[agent-sessions] next-turn prefix failed:', error);
      }
    }
    const rollover = Boolean(options?.skipPrefix);
    const pending = session.brainPending;
    const briefing = rollover || Boolean(armedPrefix) || pending === 'compact';
    const firstPerson = pending === 'first' && !origin && !display?.commandKind;
    const firstBudget = firstPerson ? { kind: 'first' as const } : null;
    const budget = briefing ? { kind: 'rollover' as const } : firstBudget;
    const exposure: BrainDelivery = {};
    let memory = '';
    let loadedBrain = false;
    // General memory, corrections and workbench handoff prefixes carry no
    // authenticated room recipient. Room history is composed by RoomHost.
    const brainPrompt = budget && !session.roomPolicy && !session.roomDemo ? this.deps.brainPrompt : undefined;
    // The last turn's memory turn end may still be writing the file this turn hears from and starts at (Orca's
    // createBotTurnEndWait): wait for it, but never past the bound.
    const ending = session.turnEnding;
    if ((budget && brainPrompt) || ending) {
      // Reserve the turn before the first await so permission changes abort cleanly before dispatch.
      const controller = new AbortController();
      const generation = session.generation;
      session.preparingBrain = controller;
      info.status = 'starting';
      this.sessionsChanged();
      if (ending) await settledWithin(ending, this.deps.turnEndWaitMs ?? TURN_END_WAIT_MS);
      const hasMemoryTools = Boolean(session.launchedWorkstreamId || session.launchedSwarmMcp || session.launchedBrainMcp);
      const prepared = budget && brainPrompt ? await loadBrainPrompt(brainPrompt, {
        target: { kind: 'session', id: info.id }, text: prefix ? `${text}\n${prefix}` : text, budget, delivery: exposure,
        hasQuery: hasMemoryTools, canWrite: hasMemoryTools, signal: controller.signal,
      }) : '';
      if (session.preparingBrain === controller) session.preparingBrain = undefined;
      if (this.disposing || this.sessions.get(info.id) !== session || generation !== session.generation ||
          session.driver !== driver || !driver.alive || info.status !== 'starting') {
        return { status: 'not_accepted', reason: '会话已变化，消息未发送' };
      }
      info.status = 'idle';
      if (controller.signal.aborted) {
        const reason = controller.signal.reason === PERMISSION_CHANGED_BEFORE_SEND
          ? PERMISSION_CHANGED_BEFORE_SEND : '已取消发送';
        info.error = reason;
        if (info.queued.length) info.queuePaused = true;
        this.sessionsChanged();
        return { status: 'not_accepted', reason };
      }
      memory = prepared;
      loadedBrain = Boolean(budget && brainPrompt);
    }
    const hasMemoryTools = Boolean(session.launchedWorkstreamId || session.launchedSwarmMcp || session.launchedBrainMcp);
    const correction = session.roomPolicy || loadedBrain ? undefined : this.deps.brainPrompt?.correction?.(info.id, { hasQuery: hasMemoryTools, canWrite: hasMemoryTools });
    if (correction) memory = correction.text + memory;
    const guidance = session.roomPolicy || display?.commandKind ? null : this.changedModelGuidance(session, briefing);
    if (guidance) memory = `${guidance.text}${memory}`;
    const personTurn = !origin && !display?.commandKind;
    let recall: ReturnType<NonNullable<BrainPromptLoader['recall']>>;
    if (personTurn && !session.roomPolicy) {
      // A first or post-compaction turn's briefing already recalled for this message: only the save nudge is left.
      try {
        recall = loadedBrain
          ? (hasMemoryTools ? this.deps.brainPrompt?.recall?.(info.id, text, { canWrite: true, hintOnly: true }) : undefined)
          : this.deps.brainPrompt?.recall?.(info.id, text, { canWrite: hasMemoryTools });
      } catch { /* Never block a turn on memory. */ }
    }
    if (recall) memory += recall.text;
    // Before the context is compacted, ask once for the lessons that would otherwise be summarized away.
    const occupancy = info.contextUsage?.ratio ?? 0;
    if (occupancy < BRAIN_DISTILL_RESET_RATIO) session.brainDistillAsked = false;
    const proposes = !session.roomPolicy && Boolean(this.deps.brainPrompt) && Boolean(session.launchedBrainMcp || session.launchedSwarmMcp || session.launchedWorkstreamId);
    const distill = !origin && !display?.commandKind && !briefing && !session.brainDistillAsked && occupancy >= BRAIN_DISTILL_RATIO && proposes;
    if (distill) memory += BRAIN_DISTILL_NOTE;
    const preamble = prefix ? `${prefix}${memory}\n\n` : memory;
    const providerPrompt = rollover ? text + memory : preamble + text;
    const attachments = [...(input.attachments ?? [])];
    const previousPolicy = info.policy;
    const previousPermission = info.permission;
    const nextPermission = input.permission ?? (input.policy ? sessionPermission(info.provider, { policy: input.policy }).permission : null);
    if (nextPermission) {
      info.permission = nextPermission;
      info.policy = toLegacySessionPolicy(nextPermission.permissionMode, nextPermission.readOnly);
    }
    const dispatchPermission = info.permission;
    const dispatchOwner = info.workstreamId;
    const permissionChanged = nextPermission !== null && !samePermissionState(nextPermission, previousPermission);
    const runningPermission = driver.runningPermissionMode?.() ?? info.effectivePermission ?? null;
    const needsPermissionSync = permissionChanged || (runningPermission !== null && (
      runningPermission.pendingNextTurn || !samePermissionState(runningPermission.requested, info.permission)
    ));
    info.error = null;
    info.lastTurnStatus = null;
    info.status = 'running';
    const begun = timeline.beginTurn({
      dispatchId: turnKey, prompt: display?.prompt ?? text, ...(origin ? { origin } : {}),
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(display?.commandKind ? { commandKind: display.commandKind } : {}),
      attachments: attachments.map((item) => item.type === 'skill'
        ? { kind: 'skill' as const, name: item.name }
        : { kind: item.type === 'localImage' ? 'image' as const : 'file' as const, name: item.name || basename(item.path) }),
    });
    this.claimAttachments(info.id, begun.key, attachments);
    // A synchronous completion may drain the queue before startTurn resolves.
    if (budget) session.brainPending = undefined;
    this.sessionsChanged();
    let refusal = info.workstreamId && this.deps.flushOrchestration
      ? await this.dispatchRefusal(session, info.workstreamId, turnKey) : null;
    // A room dispatch has a native read-only sandbox. Only its direct phase can write the root.
    const direct = session.roomCoordinator === 'direct' || (info.sessionRole !== 'orchestrator' && !info.swarmId);
    if (!refusal && direct && this.deps.beginDirectFolderTurn) {
      try {
        const turn = await this.deps.beginDirectFolderTurn({ sessionId: info.id, cwd: info.cwd, turnKey, expectedSnapshotId:input.expectedSnapshotId, readOnly: info.permission.readOnly });
        if (turn) {
          let pending = this.directExitTurns.get(driver);
          if (!pending) {
            const keys = new Set<string>();
            this.directExitTurns.set(driver, keys);
            pending = keys;
            void driver.exitConfirmed?.then(() => Promise.all([...keys].map(key => this.finishDirectFolderTurn(key,true))))
              .catch(() => console.warn('[agent-session] folder exit snapshot failed'));
          }
          pending.add(turnKey);
          let settle!: () => void;
          const settlement = new Promise<void>(resolve => { settle = resolve; });
          session.writerSettlement = settlement;
          this.directFolderTurns.set(turnKey, { pending, mode: 'discard', finish: async mode => {
            try {
              const version=await turn.finish(mode);
              if (mode==='activate' && version) session.roomSnapshot?.(turnKey,version);
            } catch (cause) {
              session.writerFailure = new Error('写后快照保存失败，回合结果未知，请核查项目文件后再继续', { cause });
              info.error = session.writerFailure.message;
              info.queuePaused = true;
              this.sessionsChanged();
              throw session.writerFailure;
            } finally {
              if (session.writerSettlement === settlement) session.writerSettlement = undefined;
              settle();
              if (!session.writerFailure && !session.roomPolicy && !this.disposing) this.drainQueue(session);
            }
          } });
        }
      } catch (error) { refusal = { status: 'not_accepted', reason: error instanceof Error ? error.message : String(error) }; }
    }
    if(!refusal && input.validateBeforeDispatch && !(await Promise.resolve().then(input.validateBeforeDispatch).catch(()=>false)))
      refusal={status:'not_accepted',reason:'工作区或权限已变化，未派发'};
    if(!refusal&&input.artifactGuard&&!(await this.deps.validateArtifact?.(input.artifactGuard).catch(()=>false)))refusal={status:'not_accepted',reason:'终端选区已过期，未派发，请重新圈选'};
    if(!refusal&&input.dispatchAllowed&&!input.dispatchAllowed())refusal={status:'not_accepted',reason:'讨论权限已变化，未派发'};
    if (this.sessions.get(info.id) !== session || session.driver !== driver || timeline.activeTurn?.dispatchId !== turnKey) {
      await this.finishDirectFolderTurn(turnKey);
      return { status: 'not_accepted', reason: '会话已停止' };
    }
    let crop: {path:string;cleanup:()=>Promise<void>}|undefined;
    if(!refusal && input.artifactGuard && this.deps.prepareCrop){
      try {
        crop=await this.deps.prepareCrop(input.artifactGuard,info.cwd);
        if(crop){
          if (!driver.exitConfirmed || !await this.deps.validateArtifact?.(input.artifactGuard) || session.driver!==driver || !driver.alive)
            throw Error();
          attachments.push({type:'localImage',path:crop.path});
          this.cropCleanups.set(turnKey, crop.cleanup);
          void driver.exitConfirmed.then(() => this.releaseCrop(turnKey)).catch(() => {});
        }
      } catch {
        await crop?.cleanup();
        refusal={status:'not_accepted',reason:'裁片无效或来源已变化'};
      }
    }
    const settle = refusal ? undefined : exposure.begin?.();
    const lease = this.directFolderTurns.get(turnKey);
    if (lease && !refusal) lease.mode = 'protect';
    const delivery: TurnDelivery = refusal ?? await startTurnClassified(driver, {
      ...(session.roomPolicy && info.provider === 'codex' ? {
        // Account verification in the recipient is asynchronous. Recheck
        // local ownership and authority after it, immediately before delivery.
        dispatchAllowed: () => !this.disposing && this.sessions.get(info.id) === session && !session.roomClose &&
          session.driver === driver && timeline.activeTurn?.dispatchId === turnKey && info.status === 'running' &&
          info.workstreamId === dispatchOwner && samePermissionState(dispatchPermission, info.permission) &&
          (!session.roomRoot || session.roomRoot.valid()) && (input.dispatchAllowed?.() ?? true),
      } : session.roomPolicy && input.dispatchAllowed ? { dispatchAllowed: input.dispatchAllowed } : {}),
      turnKey, prompt: providerPrompt, ...(attachments.length ? { attachments } : {}),
      effort: input.effort === undefined ? info.effort : input.effort,
      ...(input.model && input.model !== info.model ? { model: input.model } : {}),
      ...(needsPermissionSync ? { policy: info.policy, permission: info.permission, executionScope: 'direct' as const } : {}),
      ...(input.network !== undefined && input.network !== info.network ? { network: input.network } : {}),
    });
    // Only a successful terminal result can request activation. Acceptance is not a result.
    if (delivery.status === 'not_accepted') {
      await this.releaseCrop(turnKey);
      if (lease) lease.mode = 'discard';
      await this.finishDirectFolderTurn(turnKey);
    }
    settle?.(delivery.status !== 'not_accepted');
    if (delivery.status !== 'not_accepted' && distill) session.brainDistillAsked = true;
    if (delivery.status === 'accepted') {
      correction?.accepted();
      guidance?.accepted();
      recall?.accepted();
      if (loadedBrain) {
        const report = exposure.report;
        info.brainContext = report && report.included.length ? { ...report, at: this.now() } : null;
      } else if (recall?.item) {
        const item = recall.item;
        const kept = info.brainContext?.included ?? [];
        const earlier = kept.find((entry) => entry.id === item.id)?.lines ?? [];
        const lines = [...earlier, ...(item.lines ?? [])];
        info.brainContext = { included: [...kept.filter((entry) => entry.id !== item.id), { ...item, note: `${lines.length} 条`, lines }], at: this.now() };
        timeline.noticeOnTurn(begun.key, { id: `recall:${begun.key}`, level: 'info', text: `已带入 ${item.lines?.length ?? 0} 条相关记忆` });
      }
      session.hasTurns = true;
      // One-shot: consumed only by a turn the provider took (a re-armed prefix stays for the next one).
      if (armedPrefix && session.nextTurnPrefix === armedPrefix) session.nextTurnPrefix = null;
      if (driver.sessionId) info.providerSessionId = driver.sessionId;
      if (driver.runningPermissionMode) info.effectivePermission = driver.runningPermissionMode();
      if (driver.provider === 'codex') {
        if (input.model) info.model = input.model;
        if (input.effort !== undefined) info.effort = input.effort;
      } else {
        if (input.model) info.model = driver.effectiveModel ?? input.model;
        if (driver.effectiveEffort !== undefined) info.effort = driver.effectiveEffort;
        else if (input.effort !== undefined) info.effort = input.effort;
      }
      if (input.model) session.appliedModel = { asked: input.model, got: info.model };
      if (input.network !== undefined) info.network = input.network;
      timeline.setMeta({
        model: info.model, readOnly: info.policy === 'read-only',
        ...(info.providerSessionId ? { providerSessionId: info.providerSessionId } : {}),
      });
    } else {
      if (budget && delivery.status === 'not_accepted') session.brainPending = pending;
      // A newer person selection during the commit barrier must survive a refused dispatch.
      if (info.permission === dispatchPermission) {
        info.policy = previousPolicy;
        info.permission = previousPermission;
      }
      timeline.endActiveTurn('failed', delivery.reason);
      // Unknown acceptance leaves the provider thread in an unknown state; do not send into it again.
      if (delivery.status === 'unknown_acceptance') {
        info.error = delivery.reason;
        info.lastTurnStatus = 'failed';
        await driver.close();
      } else if (info.status === 'running') {
        info.status = 'idle';
      }
    }
    this.sessionsChanged();
    if (delivery.status !== 'accepted') this.coordinatorSettled(session);
    return delivery;
  }

  private async dispatchRefusal(session: Session, owner: string, key: string): Promise<TurnDelivery | null> {
    const permission = { ...session.info.permission };
    try {
      await this.deps.flushOrchestration!(owner, session.info.sessionRole === 'orchestrator');
    } catch (error) {
      return { status: 'not_accepted', reason: String(error) };
    }
    if (this.disposing || session.timeline.activeTurn?.dispatchId !== key || session.info.workstreamId !== owner ||
        !samePermissionState(permission, session.info.permission)) {
      return { status: 'not_accepted', reason: '工作流状态或权限已变化，请重试。' };
    }
    return null;
  }

  private async startCompactTurn(session: Session, origin?: 'system'): Promise<TurnDelivery> {
    const { info, timeline } = session;
    const driver = session.driver!;
    const turnKey = `${info.id}:${++session.turns}`;
    info.error = null;
    info.lastTurnStatus = null;
    info.status = 'running';
    // The pre-compact reading is stale from here on; the next regular turn measures again.
    const previousUsage = info.contextUsage;
    info.contextUsage = null;
    timeline.beginTurn({ dispatchId: turnKey, prompt: '/compact', commandKind: 'compact', ...(origin ? { origin } : {}) });
    this.sessionsChanged();
    const refusal = info.workstreamId && this.deps.flushOrchestration
      ? await this.dispatchRefusal(session, info.workstreamId, turnKey) : null;
    if (session.driver !== driver || timeline.activeTurn?.dispatchId !== turnKey) return { status: 'not_accepted', reason: '会话已停止' };
    const delivery = refusal ?? await driver.compactThread!(turnKey, () =>
      !this.disposing && this.sessions.get(info.id) === session && !session.roomClose && session.driver === driver &&
      timeline.activeTurn?.dispatchId === turnKey && (!session.roomRoot || session.roomRoot.valid()));
    if (delivery.status !== 'accepted') {
      if (delivery.status === 'not_accepted' && info.contextUsage === null) info.contextUsage = previousUsage;
      timeline.endActiveTurn('failed', delivery.reason);
      if (delivery.status === 'unknown_acceptance') {
        info.error = delivery.reason;
        info.lastTurnStatus = 'failed';
        await driver.close();
      } else if (info.status === 'running') {
        info.status = 'idle';
      }
    }
    this.sessionsChanged();
    if (delivery.status !== 'accepted') this.coordinatorSettled(session);
    return delivery;
  }

  /**
   * Starts the turn that works on a paused goal, then activates the goal (T3 Code's order). If the
   * person interrupted the turn before the activation landed, the goal is paused again.
   */
  private async startGoalTurn(session: Session, prompt: string, shown: string): Promise<TurnDelivery> {
    const driver = session.driver!;
    session.goalTurnInterrupted = false;
    const delivery = await this.startTurn(session, prompt, {}, undefined, { prompt: shown, commandKind: 'goal' });
    if (delivery.status !== 'accepted' || !driver.setGoal) return delivery;
    session.info.goal = await driver.setGoal({ status: 'active' });
    if (session.goalTurnInterrupted) session.info.goal = await driver.setGoal({ status: 'paused' });
    this.sessionsChanged();
    return delivery;
  }

  /** Reads, sets, pauses, resumes, or clears the session's Codex goal (`/goal`). */
  async runGoal(id: string, action: AgentGoalAction): Promise<
    { ok: true; goal: AgentSessionGoal | null; message: string } | { ok: false; error: string }
  > {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    const { info } = session;
    if (info.status === 'closed') return { ok: false, error: '会话已结束' };
    if (info.handoff) return { ok: false, error: '这个会话正在终端中继续；退出终端后点「回到这里」再操作目标' };
    if (action.type === 'set') {
      const objective = action.objective.trim();
      if (!objective) return { ok: false, error: '请输入目标内容' };
      if ([...objective].length > MAX_GOAL_OBJECTIVE_CHARS) {
        return { ok: false, error: `目标内容最多 ${MAX_GOAL_OBJECTIVE_CHARS} 个字符` };
      }
    }
    if (action.type === 'show' && !session.driver?.alive && !session.hasTurns) {
      return { ok: true, goal: null, message: '当前没有设定目标' };
    }
    if (!session.driver?.alive) {
      if (this.resumable(session)) {
        await this.connect(session, true);
      }
      if (!session.driver?.alive) {
        return { ok: false, error: info.error ?? '会话未连接' };
      }
    }
    const driver = session.driver;
    if (!driver.getGoal || !driver.setGoal || !driver.clearGoal) {
      return { ok: false, error: '当前会话不支持 /goal 命令' };
    }
    try {
      if (action.type === 'show') {
        const goal = await driver.getGoal();
        info.goal = goal;
        this.sessionsChanged();
        return { ok: true, goal, message: goal ? describeGoal(goal) : '当前没有设定目标' };
      }
      if (action.type === 'clear') {
        const cleared = await driver.clearGoal();
        info.goal = null;
        this.sessionsChanged();
        return { ok: true, goal: null, message: cleared ? '已清除会话目标' : '当前没有设定目标' };
      }
      if (action.type === 'pause') {
        const current = await driver.getGoal();
        if (!current) {
          info.goal = null;
          this.sessionsChanged();
          return { ok: true, goal: null, message: '当前没有设定目标' };
        }
        const goal = await driver.setGoal({ status: 'paused' });
        info.goal = goal;
        this.sessionsChanged();
        return { ok: true, goal, message: '已暂停目标推进' };
      }
      if (action.type === 'resume') {
        const unsaved = this.storageRefusal();
        if (unsaved) return { ok: false, error: unsaved };
        const current = await driver.getGoal();
        if (!current) {
          info.goal = null;
          this.sessionsChanged();
          return { ok: false, error: '当前没有设定目标' };
        }
        if (info.status === 'running' || driver.busy) {
          return { ok: false, error: '当前有进行中的轮次，请等本轮结束后再继续目标' };
        }
        // The goal stays paused until our own turn is running, so Codex cannot start one first.
        const delivery = await this.startGoalTurn(
          session, `Continue working toward the active thread goal: ${current.objective}`, '/goal resume',
        );
        if (delivery.status !== 'accepted') return { ok: false, error: delivery.reason };
        return { ok: true, goal: info.goal, message: '已继续推进目标' };
      }
      const unsaved = this.storageRefusal();
      if (unsaved) return { ok: false, error: unsaved };
      if (info.status === 'running' || driver.busy) {
        return { ok: false, error: '请等本轮结束后再设定新目标' };
      }
      const objective = action.objective.trim();
      const current = await driver.getGoal();
      if (current) await driver.clearGoal();
      // Keep paused until our turn starts so Codex does not race an extra turn.
      info.goal = await driver.setGoal({ objective, status: 'paused' });
      if (!info.title) info.title = objective.split('\n')[0]!.slice(0, 60);
      this.sessionsChanged();
      const delivery = await this.startGoalTurn(
        session,
        `This thread's goal is already set. Do not call create_goal. Start working on it now: ${objective}`,
        `/goal ${objective}`,
      );
      if (delivery.status !== 'accepted') return { ok: false, error: delivery.reason };
      if (session.unsyncedName) void this.syncName(session);
      return { ok: true, goal: info.goal, message: '已设定并开始推进目标' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Uploads this thread and Codex logs to OpenAI (`/feedback [reason]`). */
  async uploadFeedback(
    id: string,
    reason?: string,
    fallback?: (threadId: string, reason?: string) => Promise<{ feedbackId: string }>,
  ): Promise<{ ok: true; feedbackId: string } | { ok: false; error: string }> {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    if (!session.info.providerSessionId || !session.hasTurns) {
      return { ok: false, error: '请先发送至少一条消息后再提交反馈' };
    }
    try {
      if (session.driver?.alive && session.driver.uploadFeedback) {
        const res = await session.driver.uploadFeedback(reason);
        return { ok: true, feedbackId: res.feedbackId };
      }
      if (fallback) {
        const res = await fallback(session.info.providerSessionId, reason);
        return { ok: true, feedbackId: res.feedbackId };
      }
      return { ok: false, error: '当前会话未连接，无法上传反馈' };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /** Who started the running turn and when (Swarm chat confirmations accept only the person's turns). */
  activeTurnOrigin(id: string): { origin: 'person' | 'system'; startedAt: number; prompt: string } | null {
    const session = this.sessions.get(id);
    const turn = session?.timeline.activeTurn;
    if (!turn) return null;
    // A person turn counts from when the person submitted the message, never from when a queue released it.
    return turn.origin === 'system'
      ? { origin: 'system', startedAt: turn.startedAt, prompt: turn.prompt }
      : { origin: 'person', startedAt: Math.min(session!.turnSubmittedAt ?? turn.startedAt, turn.startedAt), prompt: turn.prompt };
  }

  /** Whether a Swarm coordinator or Workstream Orchestrator session can take a system turn now (no turn, request, or queue). */
  sessionIdle(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session || !(session.info.swarmId || this.orchestratorOf(session.info)) || session.info.handoff) return false;
    const { info, driver } = session;
    return !session.holdIdle && info.status === 'idle' && Boolean(driver?.alive) && !driver?.busy && session.requests.size === 0 &&
      !(info.queued.length && !info.queuePaused);
  }

  /** Legacy name: `sessionIdle` restricted to Swarm coordinator sessions. */
  swarmCoordinatorIdle(id: string): boolean {
    return Boolean(this.sessions.get(id)?.info.swarmId) && this.sessionIdle(id);
  }

  /**
   * Whether the session is busy with the person right now (a turn, a pending request, messages the
   * person queued), so system wakes must wait for `onSessionIdle`. A suspended session is not busy.
   */
  pendingWriter(id: string) {
    return this.sessions.get(id)?.writerSettlement;
  }

  sessionBusy(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    const { info, driver } = session;
    return Boolean(session.holdIdle) || info.status === 'running' || info.status === 'starting' || Boolean(driver?.busy) || session.requests.size > 0 ||
      Boolean(info.queued.length && !info.queuePaused) || Boolean(info.handoff);
  }

  /** Maintenance facts of a session for the Workstream rollover controller (null: unknown session). */
  maintenanceState(id: string): SessionMaintenanceState | null {
    const session = this.sessions.get(id);
    if (!session || (session.roomPolicy && roomRecipientIssue(session.info.provider))) return null;
    const { info, driver } = session;
    return {
      contextUsage: info.contextUsage ? { ...info.contextUsage } : null,
      regularTurns: session.regularTurns,
      supportsCompact: info.capabilities.compact && session.hasTurns && (!driver?.alive || Boolean(driver.compactThread)),
      idle: this.sessionIdle(id) && info.queued.length === 0 && info.pendingQuestions.length === 0,
      prefixArmed: Boolean(session.nextTurnPrefix),
    };
  }

  /**
   * Arms (or with null clears) a one-shot prefix built when the next turn starts and prepended to
   * that turn's provider prompt only. It is consumed only when the provider accepts the turn.
   */
  armNextTurnPrefix(id: string, build: (() => string) | null): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    session.nextTurnPrefix = build;
    return true;
  }

  /** Why the session cannot take a maintenance step now, or null when it can. */
  private maintenanceRefusal(session: Session): string | null {
    const { info } = session;
    const recipientIssue = session.roomPolicy && roomRecipientIssue(info.provider);
    if (recipientIssue) return recipientIssue;
    if (info.handoff) return '这个会话正在终端中继续，回到这里后才能维护上下文';
    if (info.status === 'closed') return '会话已结束';
    if (session.holdIdle) return '正在维护上下文，请稍候';
    if (info.status === 'running' || info.status === 'starting' || session.driver?.busy) return '当前有进行中的回合，请等本轮结束后再操作';
    if (session.requests.size > 0 || info.pendingQuestions.length > 0) return '会话正在等待批准或回答，请先处理后再操作';
    if (info.queued.length > 0) return '还有排队的消息，请等它们发出后再操作';
    return null;
  }

  /**
   * Starts a system `/compact` turn on an idle conversation (a suspended one is resumed onto its own
   * thread first). Never counts as the person's message.
   */
  async compactSession(id: string): Promise<TurnDelivery> {
    const unsaved = this.storageRefusal();
    if (unsaved) return { status: 'not_accepted', reason: unsaved };
    const session = this.sessions.get(id);
    if (!session) return { status: 'not_accepted', reason: '会话不存在' };
    const { info } = session;
    const refusal = this.maintenanceRefusal(session);
    if (refusal) return { status: 'not_accepted', reason: refusal };
    if (!info.capabilities.compact) return { status: 'not_accepted', reason: '当前会话不支持压缩上下文' };
    if (!session.hasTurns) return { status: 'not_accepted', reason: '还没有可压缩的对话记录' };
    if (this.resumable(session)) {
      session.holdIdle = true;
      try {
        await this.connect(session, true);
      } finally {
        session.holdIdle = false;
      }
    }
    const driver = session.driver;
    if (!driver?.alive || info.status !== 'idle' || driver.busy || session.requests.size > 0 || info.queued.length > 0) {
      // Idle signals were held during the resume: release what waited on them.
      if (!this.drainQueue(session)) this.coordinatorSettled(session);
      return { status: 'not_accepted', reason: info.error ?? `Session is ${info.status}` };
    }
    if (!driver.compactThread) return { status: 'not_accepted', reason: '当前会话不支持压缩上下文' };
    return this.startCompactTurn(session, 'system');
  }

  /**
   * Stateless rollover: replaces the provider thread with a fresh one (same session id, same
   * timeline) and starts a system turn with `prompt`, showing `displayPrompt` in the timeline.
   * No idle signal or system wake can slip in between the fresh thread and that turn. If the fresh
   * thread cannot start, the old thread stays resumable. Never counts as the person's message.
   */
  async rolloverSession(id: string, prompt: string, options: { displayPrompt?: string } = {}): Promise<TurnDelivery> {
    return this.replaceThread(id, prompt, options);
  }

  /**
   * Continues an idle conversation on another provider: same session id and timeline, a fresh provider
   * thread, and one system turn with `prompt` (none when the conversation never had a turn). The new
   * process starts only after the old one's OS exit is confirmed; until it is open the stored
   * conversation stays the old one, and a failed start leaves that one resumable.
   */
  async switchProvider(
    id: string, target: { provider: AgentProvider; model: string | null; effort: string | null }, prompt: string, options: { displayPrompt?: string } = {},
  ): Promise<{ switched: boolean; delivery: TurnDelivery }> {
    const before = this.sessions.get(id)?.info.provider;
    const delivery = await this.replaceThread(id, prompt, options, target);
    return { switched: before !== target.provider && this.sessions.get(id)?.info.provider === target.provider, delivery };
  }

  private async replaceThread(
    id: string, prompt: string, options: { displayPrompt?: string },
    target?: { provider: AgentProvider; model: string | null; effort: string | null },
  ): Promise<TurnDelivery> {
    const unsaved = this.storageRefusal();
    if (unsaved) return { status: 'not_accepted', reason: unsaved };
    const session = this.sessions.get(id);
    const text = prompt.trim();
    if (!session) return { status: 'not_accepted', reason: '会话不存在' };
    if (!text) return { status: 'not_accepted', reason: 'Nothing to deliver' };
    const refusal = this.maintenanceRefusal(session);
    if (refusal) return { status: 'not_accepted', reason: refusal };
    const { info } = session;
    const capabilities = target ? driverCapabilities(target.provider) : null;
    if (capabilities && !capabilities.orchestration && this.orchestratorOf(info)) {
      return { status: 'not_accepted', reason: '这个 CLI 不能作为协调者' };
    }
    if (capabilities && info.permission.readOnly && !capabilities.supportsReadOnly) {
      return { status: 'not_accepted', reason: '当前会话是只读，而这个 CLI 不能强制只读；请先切换权限' };
    }
    const identity = {
      provider: info.provider, capabilities: info.capabilities, model: info.model, effort: info.effort,
      permission: info.permission, policy: info.policy, network: info.network,
    };
    const previous = {
      hasTurns: session.hasTurns, providerSessionId: info.providerSessionId, goal: info.goal, usage: info.contextUsage, prefix: session.nextTurnPrefix ?? null,
    };
    session.holdIdle = true;
    try {
      info.goal = null;
      info.contextUsage = null;
      session.nextTurnPrefix = null;
      session.hasTurns = false;
      if (info.title) session.unsyncedName = info.title;
      if (session.driver?.alive) {
        const driver = session.driver;
        session.generation++;
        session.driver = null;
        info.status = 'starting';
        this.sessionsChanged();
        await driver.close(Boolean(target));
        if (target && !await waitForProcessExit(driver)) throw new Error('原协调者进程尚未确认退出，没有切换');
      }
      if (target && capabilities) {
        session.switching = true;
        session.appliedModel = undefined;
        Object.assign(info, {
          provider: target.provider, capabilities, model: target.model, effort: capabilities.efforts ? target.effort : null,
          ...sessionPermission(target.provider, { permission: info.permission }), network: capabilities.network && info.network,
        });
      }
      await this.connect(session, false);
    } catch (error) {
      info.error = error instanceof Error ? error.message : String(error);
    } finally {
      session.holdIdle = false;
    }
    if ((info.status as AgentSessionStatus) !== 'idle' || !session.driver?.alive) {
      // The old thread was never replaced at the provider: keep it resumable.
      if (!session.driver?.alive && (info.status === 'starting' || info.status === 'idle')) info.status = 'failed';
      session.hasTurns = previous.hasTurns;
      info.providerSessionId = previous.providerSessionId;
      info.goal = previous.goal;
      info.contextUsage = previous.usage;
      session.nextTurnPrefix = previous.prefix;
      if (session.switching) {
        Object.assign(info, identity);
        session.appliedModel = undefined;
        session.switching = false;
      }
      this.sessionsChanged();
      if (!this.drainQueue(session)) this.coordinatorSettled(session);
      return { status: 'not_accepted', reason: info.error ?? '无法开启新上下文' };
    }
    if (session.switching) {
      session.switching = false;
      this.sessionsChanged();
      if (!previous.hasTurns) {
        session.brainPending = 'first';
        if (!this.drainQueue(session)) this.coordinatorSettled(session);
        return { status: 'accepted' };
      }
    }
    session.turnSubmittedAt = undefined;
    const delivery = await this.startTurn(
      session, text, { freshContext: true }, 'system', { prompt: options.displayPrompt?.trim() || text }, { skipPrefix: true },
    );
    // The fresh thread is already in place: whatever turn comes next must carry the briefing.
    if (delivery.status !== 'accepted') session.nextTurnPrefix = () => text;
    else if (session.unsyncedName) void this.syncName(session);
    return delivery;
  }

  /**
   * Starts a system turn in an idle Swarm coordinator or Workstream Orchestrator session. A Swarm
   * coordinator is never resumed by a wake; a suspended Workstream Orchestrator (resident by design)
   * is resumed onto its own conversation first. Never counts as the person's message.
   */
  async wakeSession(id: string, prompt: string): Promise<TurnDelivery> {
    const unsaved = this.storageRefusal();
    if (unsaved) return { status: 'not_accepted', reason: unsaved };
    const session = this.sessions.get(id);
    const text = prompt.trim();
    if (!session || !text) return { status: 'not_accepted', reason: 'Nothing to deliver' };
    if (!this.sessionIdle(id) && this.orchestratorOf(session.info) && !this.sessionBusy(id) && this.resumable(session)) {
      await this.connect(session, true);
    }
    if (!this.sessionIdle(id)) return { status: 'not_accepted', reason: 'Session is not idle for a system turn' };
    const { info } = session;
    if (this.needsPermissionRelaunch(session)) {
      await this.relaunchOnConversation(session);
      if (!this.sessionIdle(id)) {
        return { status: 'not_accepted', reason: info.error ?? 'Session did not restart for pending permission change' };
      }
    }
    return this.startTurn(session, text, {}, 'system');
  }

  /**
   * Readies a Workstream Orchestrator for a system wake before the wake is claimed: a stopped one is
   * resumed onto its own conversation and a pending permission change relaunches it, so the slow part
   * runs outside the wake delivery timeout and `wakeSession` only starts the turn. When the queue stops
   * waiting (`signal`) and the resume still finishes, the idle signal goes out so the wakes follow.
   */
  async prepareWake(id: string, signal?: AbortSignal): Promise<{ ready: true } | { ready: false; reason: string }> {
    const unsaved = this.storageRefusal();
    if (unsaved) return { ready: false, reason: unsaved };
    const session = this.sessions.get(id);
    if (!session) return { ready: false, reason: '会话不存在' };
    const { info } = session;
    // Swarm coordinators and plain conversations are never resumed by a wake: `wakeSession` decides.
    if (!this.orchestratorOf(info)) return { ready: true };
    if (!this.sessionIdle(id)) {
      if (this.sessionBusy(id) || !this.resumable(session)) return { ready: false, reason: info.error ?? `Session is ${info.status}` };
      await this.connect(session, true);
    }
    if (this.sessionIdle(id) && this.needsPermissionRelaunch(session)) await this.relaunchOnConversation(session);
    if (this.sessionIdle(id)) {
      if (!signal?.aborted) return { ready: true };
      this.coordinatorSettled(session);
      return { ready: false, reason: 'the wake stopped waiting before the session was ready' };
    }
    // The person queued messages while it resumed: they go first, the wakes follow their idle signal.
    this.drainQueue(session);
    return { ready: false, reason: info.error ?? `Session is ${info.status}` };
  }

  private needsPermissionRelaunch(session: Session): boolean {
    const { info } = session;
    return (info.capabilities.policyNeedsRelaunch && info.policy !== session.launchedPolicy) ||
      (info.capabilities.readOnlyNeedsRelaunch && session.driver?.requiresRelaunchForPermission === undefined && info.permission.readOnly !== (session.launchedPolicy === 'read-only')) ||
      session.driver?.requiresRelaunchForPermission?.(info.permission) === true;
  }

  private async relaunchOnConversation(session: Session): Promise<void> {
    const driver = session.driver;
    session.generation++;
    session.driver = null;
    session.info.status = 'starting';
    this.sessionsChanged();
    await driver?.close();
    await this.connect(session, true);
  }

  /** The conversation's process generation and provider thread, recorded with each persisted system wake (P4). */
  wakeGeneration(id: string): string | null {
    const session = this.sessions.get(id);
    return session ? `${session.generation}:${session.info.providerSessionId ?? '-'}` : null;
  }

  /** Legacy name: `wakeSession` restricted to idle Swarm coordinator sessions (never resumes a stopped one). */
  async wakeSwarm(id: string, prompt: string): Promise<TurnDelivery> {
    if (!this.swarmCoordinatorIdle(id)) return { status: 'not_accepted', reason: 'Session is not an idle Swarm coordinator' };
    return this.wakeSession(id, prompt);
  }

  /**
   * Binds (or unbinds) this conversation as a Workstream's resident Orchestrator between turns. A
   * running process is replaced and the same conversation resumed with the Workstream MCP server
   * and instructions (never the Swarm lobby). Drops any Swarm binding.
   */
  async setWorkstream(id: string, workstreamId: string | null): Promise<{ ok: true } | { ok: false; error: string }> {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    const { info } = session;
    const launchedMatches = !session.driver?.alive || (session.launchedWorkstreamId ?? null) === workstreamId;
    if ((this.orchestratorOf(info) ?? null) === workstreamId && launchedMatches) return { ok: true };
    if (workstreamId && (!info.capabilities.orchestration || !this.workstreamsOn())) {
      return { ok: false, error: '当前会话驱动不能作为 Workstream Orchestrator' };
    }
    if (info.handoff) return { ok: false, error: '会话正在终端中继续，回到这里后才能绑定 Workstream' };
    if (info.status === 'starting' || info.status === 'running' || session.driver?.busy || session.requests.size > 0) {
      return { ok: false, error: '请等本轮结束后再绑定 Workstream' };
    }
    if (info.status === 'closed') return { ok: false, error: '这个会话已经结束' };
    const previous = { workstreamId: info.workstreamId ?? null, sessionRole: info.sessionRole ?? null, swarmId: info.swarmId ?? null };
    info.swarmId = null;
    if (workstreamId) {
      info.workstreamId = workstreamId;
      info.sessionRole = 'orchestrator';
    } else if (info.sessionRole === 'orchestrator') {
      info.sessionRole = 'standalone';
    }
    const driver = session.driver;
    if (!driver?.alive) {
      this.sessionsChanged();
      return { ok: true };
    }
    session.generation++;
    session.driver = null;
    info.status = 'starting';
    this.sessionsChanged();
    await driver.close();
    await this.connect(session, true);
    if ((info.status as AgentSessionStatus) === 'idle') return { ok: true };
    const error = info.error ?? '会话没有恢复';
    Object.assign(info, previous);
    this.sessionsChanged();
    return { ok: false, error };
  }

  /**
   * Binds (or unbinds) this conversation as the coordinator of a Swarm between turns. A running
   * process is replaced and the same conversation resumed with the Swarm MCP server; a session
   * that is not running takes the binding on its next start.
   */
  async setSwarm(id: string, swarmId: string | null): Promise<{ ok: true } | { ok: false; error: string }> {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    const { info } = session;
    if ((info.swarmId ?? null) === swarmId) return { ok: true };
    if (this.orchestratorOf(info)) return { ok: false, error: 'Workstream Orchestrator 的嵌套 Swarm 由 Workstream 热绑定（StartTaskSwarm / /swarm），不在这里切换' };
    if (swarmId && !info.capabilities.orchestration) return { ok: false, error: '当前会话驱动不支持作为 Swarm 协调者' };
    if (swarmId && !this.deps.swarmInstructions) return { ok: false, error: 'Swarm 当前不可用' };
    if (info.handoff) return { ok: false, error: '会话正在终端中继续，回到这里后才能启动 Swarm' };
    // A process started with the Swarm MCP (lobby) keeps its tools: the host only rebinds its token,
    // which is also what `start_swarm` does from inside a running turn.
    const rebindOnly = Boolean(session.driver?.alive) && Boolean(session.launchedSwarmMcp) &&
      (Boolean(swarmId) || this.lobbyFor(info));
    if (!rebindOnly && (info.status === 'starting' || info.status === 'running' || session.driver?.busy || session.requests.size > 0)) {
      return { ok: false, error: '请等本轮结束后再启动 Swarm' };
    }
    if (info.status === 'closed') return { ok: false, error: '这个会话已经结束' };
    const previous = { swarmId: info.swarmId ?? null };
    info.swarmId = swarmId;
    const driver = session.driver;
    if (!driver?.alive || rebindOnly) {
      this.sessionsChanged();
      if (swarmId && driver?.alive && info.status === 'idle') this.coordinatorSettled(session);
      return { ok: true };
    }
    session.generation++;
    session.driver = null;
    info.status = 'starting';
    this.sessionsChanged();
    await driver.close();
    await this.connect(session, true);
    if ((info.status as AgentSessionStatus) === 'idle') return { ok: true };
    const error = info.error ?? '会话没有恢复';
    info.swarmId = previous.swarmId;
    this.sessionsChanged();
    return { ok: false, error };
  }

  /** Requests an in-place tool config reload on the active Codex thread between turns. */
  async reloadTools(id: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    const { info, driver } = session;
    if (info.provider !== 'codex') return { ok: false, error: '当前宿主不支持工具热重载，请正常退出后从历史恢复同一会话' };
    if (info.handoff) return { ok: false, error: '会话正在终端中继续，回到这里后再重载工具' };
    if (!driver?.alive) return { ok: true }; // The next ordinary resume reads the configuration.
    if (info.status !== 'idle' || driver.busy || session.requests.size || info.queued.length > 0) {
      return { ok: false, error: '请等当前回合、批准请求和消息队列结束后再重载' };
    }
    if (!driver.reloadTools) return { ok: false, error: '当前宿主不支持工具热重载，请正常退出后从历史恢复同一会话' };
    session.toolReloading = true;
    info.status = 'starting'; // Blocks concurrent sends, reloads, and coordinator wakes.
    this.sessionsChanged();
    try {
      await driver.reloadTools();
      return { ok: true };
    } catch {
      return { ok: false, error: '工具未能重载；原会话保留，请正常退出后从历史恢复，勿同时打开两个入口' };
    } finally {
      session.toolReloading = false;
      if (session.driver === driver && info.status === 'starting' && driver.alive) info.status = 'idle';
      this.sessionsChanged();
    }
  }

  async steer(id: string, expectedTurnId: string, text: string) {
    const session = this.sessions.get(id);
    const issue = session?.roomPolicy && roomRecipientIssue(session.info.provider);
    if (issue) throw Error(issue);
    if (session?.info.status !== 'running' || session.info.handoff || !session.driver?.steer ||
        session.timeline.activeTurn?.turnId !== expectedTurnId || session.timeline.activeTurn?.commandKind === 'compact') {
      throw new Error('此会话当前无法接收即时引导，指令未发送');
    }
    return session.driver.steer(expectedTurnId, text);
  }

  async interrupt(id: string): Promise<boolean> {
    const session = this.sessions.get(id);
    if (session) session.goalTurnInterrupted = true;
    if (session?.preparingBrain) {
      session.preparingBrain.abort();
      return true;
    }
    return (await session?.driver?.interrupt()) ?? false;
  }

  /**
   * Retitles the session. The title is kept here at once; the provider thread is renamed too, now
   * if its process is up, otherwise the next time it starts. `synced` says whether that happened.
   */
  async rename(id: string, title: string): Promise<{ ok: true; synced: boolean } | { ok: false; error: string }> {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    const name = title.replace(/\s+/gu, ' ').trim();
    if (!name) return { ok: false, error: '标题不能为空' };
    session.info.title = name;
    session.unsyncedName = name;
    this.sessionsChanged();
    return { ok: true, synced: await this.syncName(session) };
  }

  private async syncName(session: Session): Promise<boolean> {
    const { driver, unsyncedName: name } = session;
    if (!name || !driver?.alive || !driver.sessionId || !driver.setName) return false;
    const synced = await driver.setName(name);
    // A newer rename while this one was in flight keeps its own pending name.
    if (synced && session.unsyncedName === name) session.unsyncedName = null;
    return synced;
  }

  /** Answers an approval the agent is waiting on. Returns false if it is no longer pending. */
  respond(id: string, requestId: string, allow: boolean, reason?: string): boolean {
    const session = this.sessions.get(id);
    const pending = session?.requests.get(requestId);
    if (!session || !pending || pending.request.kind !== 'approval' || pending.request.signal.aborted ||
        (session.roomPolicy && !this.roomApprovals(id)?.pending.some(item => item.kind === 'approval' && item.approvalId === requestId))) return false;
    this.settleRequest(session, requestId, allow ? 'approved' : 'denied', reason ?? null);
    pending.resolve(allow ? { decision: 'accept' } : { decision: 'decline', ...(reason === undefined ? {} : { reason }) });
    return true;
  }

  /** Answers (or, with null, skips) a question the agent is waiting on. */
  answer(id: string, requestId: string, answers: Record<string, string[]> | null): boolean {
    const session = this.sessions.get(id);
    const pending = session?.requests.get(requestId);
    if (!session || !pending || pending.request.kind !== 'question') return false;
    const asked = pending.request.questions ?? [];
    if (answers && asked.some((question) => !answers[question.id]?.some((value) => value.trim()))) return false;
    this.settleRequest(session, requestId, answers ? 'approved' : 'denied', null);
    if (answers) {
      const text = asked.map((question) => `${question.header || question.prompt}：${answers[question.id]!.join('、')}`).join('\n');
      session.timeline.apply({ type: 'notice', id: `answer:${requestId}`, level: 'info', text: `已回答提问\n${text}` });
    }
    pending.resolve(answers ? { answers } : DECLINE);
    return true;
  }

  /**
   * Ends the session and removes it from the list. Durable history keeps its record as closed
   * (its attachment claims are released); without durable history its saved state is forgotten.
   */
  async close(id: string, options: { requireExit?: boolean } = {}): Promise<void> {
    const session = this.sessions.get(id);
    if (!session) return;
    if (session.roomPolicy) {
      if(session.roomClose)return session.roomClose;
      const attempt=this.closeSession(id,session,{ requireExit: true });
      session.roomClose=attempt;
      try{await attempt}finally{if(session.roomClose===attempt)session.roomClose=undefined}
      return;
    }
    return this.closeSession(id,session,options);
  }

  private async closeSession(id:string,session:Session,options:{requireExit?:boolean}) {
    if (this.openingTerminal.has(id) || (options.requireExit && session.info.handoff)) throw new Error('终端仍持有会话');
    session.generation++;
    session.preparingBrain?.abort();
    const driver = session.retiringDriver ?? session.driver;
    if(session.roomPolicy && options.requireExit && driver)session.retiringDriver=driver;
    if(!session.stopRequested){
      await driver?.close(true);
      if(session.retiringDriver)session.stopRequested=true;
    }
    if (options.requireExit && driver && (!await waitForProcessExit(driver) || (session.driver && session.driver !== driver))) {
      throw new Error('Orchestrator 进程尚未确认退出');
    }
    if (options.requireExit) await session.writerSettlement;
    const failure = session.writerFailure;
    this.sessions.delete(id);
    if (this.journal) {
      session.timeline.flushHistory();
      this.recordSession(session, this.now());
    }
    this.sessionsChanged();
    if (options.requireExit && failure) throw failure;
  }

  /** Stops every session's process but keeps them, so they can be resumed after a restart. */
  async dispose(): Promise<void> {
    this.disposing = true;
    for (const session of this.sessions.values()) session.preparingBrain?.abort();
    await Promise.all([...this.sessions.values()].map((session) => session.driver?.close(true)));
    this.offJournal?.();
    if (this.journal) {
      for (const session of this.sessions.values()) {
        session.timeline.flushHistory();
        this.recordSession(session);
      }
      // The host closes the shared journal after every producer stopped; this only drains our part early.
      await this.journal.flush().catch((error) => console.warn('[agent-sessions] history not saved yet:', error));
    }
  }

  private track(info: AgentSessionInfo, initial?: WorkerTimelineSnapshot, stored?: TimelineSessionRow, roomPolicy?: Session['roomPolicy']): Session {
    // Room history has its own redacted store. Never restore a room worker as a standalone session.
    const session: Session = {
      roomPolicy,
      info, driver: null, requests: new Map(), generation: 0, launchedPolicy: null, unsyncedName: null, regularTurns: 0,
      turns: stored?.turnCount ?? initial?.turns.length ?? 0,
      // A turn that never reached the provider ends failed with no turn id and no output.
      hasTurns: initial?.turns.some((turn) => turn.status !== 'failed' || turn.turnId !== null || turn.items.length > 0) ?? false,
      ...(stored && stored.turnCount > 0 ? { unloaded: true } : {}),
      timeline: null!,
    };
    // The session row is queued before any turn, so a batch never holds a turn without its session.
    if (this.journal && !stored) this.recordSession(session);
    session.timeline = new WorkerTimeline({
      workerHandle: info.id, cliId: info.provider, model: info.model, readOnly: info.policy === 'read-only',
      redact: (text) => session.driver?.redactText(text) ?? text,
      now: this.now,
      initial,
      ...(this.journal && !roomPolicy ? { history: this.journal.sink(info.id) } : {}),
      ...(stored ? { generationBase: stored.lastGeneration, olderHistory: stored.turnCount > 0 } : {}),
      onPatch: (change) => {
        for (const listener of this.timelineListeners) listener(change);
      },
    });
    this.sessions.set(info.id, session);
    return session;
  }

  private resumable(session: Session): boolean {
    const { status, providerSessionId, handoff } = session.info;
    return !handoff && Boolean(providerSessionId) && !session.driver?.alive && (status === 'suspended' || status === 'failed');
  }

  /** The last model list a provider reported, from any session or the persisted catalog. */
  providerModelList(provider: AgentProvider): CodexModelOption[] {
    const read = this.deps.modelCache?.inputStamp;
    if (read) {
      const stamp = read(provider);
      if (!stamp) return []; // A startup version probe may still be pending.
      if (this.modelStamps.get(provider) !== stamp) {
        this.providerModels.delete(provider);
        this.modelStamps.delete(provider);
        return [];
      }
    }
    return structuredClone(this.providerModels.get(provider) ?? []);
  }

  // Unlike the workbench cache this must never use metadata from another
  // provider environment, project, or previous application process.
  roomLiveModels(provider: AgentProvider, key?: string) {
    if (key) for (const session of this.sessions.values()) {
      if (session.roomCatalogKey !== key || session.info.provider !== provider || !session.driver?.alive ||
          session.driver.closing || !session.roomPolicy || session.roomDemo) continue;
      const rows = session.driver.models?.();
      if (rows?.length) return structuredClone(rows);
    }
    return [];
  }

  refreshLiveModels(provider: AgentProvider) {
    for (const session of this.sessions.values()) {
      if (session.info.provider !== provider || !session.driver?.alive || session.driver.closing) continue;
      if (this.deps.modelCache?.inputStamp && session.modelStamp !== this.deps.modelCache.inputStamp(provider)) continue;
      const models = session.driver.models?.();
      if (!models?.length) continue;
      this.rememberModels(provider, models, session.modelStamp);
      return true;
    }
    return false;
  }

  forgetModels(provider: AgentProvider) {
    this.providerModels.delete(provider);
    this.modelStamps.delete(provider);
    void this.deps.modelCache?.save(provider, [], '').catch(() => console.warn('[models] cache removal skipped'));
  }

  /** Keeps a model list read outside a session (Codex's own catalog). */
  rememberModels(provider: AgentProvider, models: CodexModelOption[], launchStamp?: string): void {
    const stamp = this.deps.modelCache?.inputStamp?.(provider);
    if (!models.length || (this.deps.modelCache?.inputStamp && (!stamp || stamp !== launchStamp))) return;
    if (stamp === this.modelStamps.get(provider) && JSON.stringify(models) === JSON.stringify(this.providerModels.get(provider))) return;
    if (stamp) this.modelStamps.set(provider, stamp);
    this.providerModels.set(provider, structuredClone(models));
    void this.deps.modelCache?.save(provider, models, stamp).catch(() => console.warn('[models] cache write skipped'));
  }

  /**
   * Models the session's driver offers: the live process first, then another live session of the
   * same provider, then the last persisted catalog for that provider so suspended tabs can pick a
   * model before resuming. Codex sessions read theirs from `CodexCatalog` instead.
   */
  models(id: string): CodexModelOption[] {
    const session = this.sessions.get(id);
    if (!session) return [];
    const provider = session.info.provider;
    const stamp = this.deps.modelCache?.inputStamp?.(provider);
    if (this.deps.modelCache?.inputStamp && !stamp) return [];
    const live = session.modelStamp === stamp && session.driver?.alive ? session.driver.models?.() : undefined;
    if (live && live.length > 0) return live;
    for (const other of this.sessions.values()) {
      if (other.info.provider === provider && other.driver?.alive &&
          other.modelStamp === stamp) {
        const offered = other.driver.models?.();
        if (offered && offered.length > 0) return offered;
      }
    }
    return this.providerModelList(provider);
  }

  /**
   * Suspends the native process so a terminal pane can continue the same conversation with the
   * CLI's own resume flags. Only one writer at a time: nothing is sent from here until `reclaim`.
   */
  async handoffToTerminal(id: string): Promise<
    { ok: true; cliId: AgentProvider; args: string[]; cwd: string; notice: string | null } | { ok: false; error: string }
  > {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    const { info } = session;
    if (!info.capabilities.terminalResume) return { ok: false, error: '当前会话驱动不支持在终端中继续' };
    if (info.handoff) return { ok: false, error: '这个会话已经在终端中继续' };
    if (info.swarmId) return { ok: false, error: '这个会话正在协调 Swarm，不能在终端中继续' };
    if (this.orchestratorOf(info)) return { ok: false, error: 'Workstream Orchestrator 会话不能在终端中继续' };
    if (!info.providerSessionId || !session.hasTurns) return { ok: false, error: '请先发送至少一条消息，终端才能接着这个会话' };
    if (info.status === 'starting' || info.status === 'running' || session.driver?.busy || session.requests.size > 0) {
      return { ok: false, error: '请等本轮结束后再在终端中继续' };
    }
    if (info.status === 'closed') return { ok: false, error: '会话已结束' };
    const resumeArgs = terminalResumeArgs(info.provider, info.providerSessionId);
    if (!resumeArgs) return { ok: false, error: '无法生成终端恢复命令' };
    if (info.provider === 'opencode' && info.permission.readOnly) {
      return { ok: false, error: 'OpenCode 没有可验证的终端只读启动参数。为避免恢复后获得写权限，已取消终端交接；当前只读会话保持运行。请继续在此窗口使用，或先明确切换到其他权限。' };
    }
    // The terminal keeps the conversation's own permission; hand-written custom flags still win.
    const permissionLaunch = planTerminalPermissionLaunch({
      agent: info.provider, settings: this.deps.agentPermissions?.() ?? null, state: info.permission,
      platform: this.deps.platform ?? process.platform, isRoot: this.deps.isRoot?.() === true, env: [process.env],
    });
    const args = [...resumeArgs, ...permissionLaunch.args];
    const driver = session.driver;
    session.generation++;
    this.openingTerminal.add(id);
    info.handoff = { ptyId: null, at: this.now() };
    info.status = 'suspended';
    info.error = null;
    if (info.queued.length) info.queuePaused = true;
    session.timeline.setMeta({ alive: false });
    this.sessionsChanged();
    // Neither a closed transport nor a timed-out close is evidence of OS exit. Keep the
    // handoff lock through terminal.open and reject reclaim until the pane has been bound.
    try {
      await driver?.close();
      if (driver && !await waitForProcessExit(driver)) throw new Error('原会话进程尚未确认退出');
      session.driver = null;
      await this.journal?.flush();
    } catch (error) {
      this.openingTerminal.delete(id);
      return { ok: false, error: String(error) };
    }
    return { ok: true, cliId: info.provider, args, cwd: info.cwd, notice: permissionLaunch.notice };
  }

  /** Records the terminal pane that took the conversation, so reclaiming can check it exited. */
  bindHandoff(id: string, ptyId: string): boolean {
    const handoff = this.sessions.get(id)?.info.handoff;
    if (!handoff || handoff.ptyId) return false;
    this.openingTerminal.delete(id);
    handoff.ptyId = ptyId;
    this.sessionsChanged();
    return true;
  }

  /** Only the host knows that terminal.open failed without starting a pane. */
  cancelTerminalOpen(id: string): void {
    if (this.openingTerminal.delete(id)) this.reclaim(id, () => false);
  }

  /** Takes the conversation back once the terminal stopped writing to it; the next message resumes it here. */
  reclaim(id: string, isPtyAlive: (ptyId: string) => boolean): { ok: true } | { ok: false; error: string } {
    const session = this.sessions.get(id);
    if (!session) return { ok: false, error: '会话不存在' };
    const { handoff } = session.info;
    if (!handoff) return { ok: true };
    if (this.openingTerminal.has(id) || (session.driver && !session.driver.processExited)) {
      return { ok: false, error: '终端交接未完成或原会话进程尚未确认退出' };
    }
    if (handoff.ptyId && isPtyAlive(handoff.ptyId)) {
      return { ok: false, error: '终端里的会话还在运行：请先退出该 CLI 或关闭终端，再回到这里' };
    }
    session.driver = null;
    session.info.handoff = null;
    session.info.status = 'suspended';
    this.sessionsChanged();
    return { ok: true };
  }

  /**
   * Starts the provider process and opens (or, with `resume`, rejoins) the conversation. A thread
   * that never took a turn cannot be rejoined, so it is replaced by a new one.
   */
  private async connect(session: Session, resume = false, explicitEffort = false): Promise<void> {
    if (this.disposing) return;
    const { info, timeline } = session;
    const rejoin = resume && Boolean(info.providerSessionId) && session.hasTurns;
    info.status = 'starting';
    info.error = null;
    // A new process confirms its own state; the last one's must not stand in during the handshake.
    info.effectivePermission = null;
    if (resume) this.sessionsChanged();
    const generation = ++session.generation;
    const chosen = this.coordinatorModel(info);
    const model = chosen?.model ?? info.model;
    const effort = chosen?.effort ?? info.effort;
    try {
      const recipientIssue = session.roomPolicy && roomRecipientIssue(info.provider);
      if (recipientIssue) throw Error(recipientIssue);
      if (info.workstreamId && this.deps.flushOrchestration) {
        await this.deps.flushOrchestration(info.workstreamId);
        if (this.disposing || session.generation !== generation || this.sessions.get(info.id) !== session) return;
      }
      const workstreamId = this.orchestratorOf(info);
      const swarmId = !workstreamId && info.swarmId && this.deps.swarmInstructions ? info.swarmId : null;
      if (workstreamId && !session.roomPolicy) await this.deps.allowWorkbench?.(workstreamId, false);
      const lobby = !session.roomPolicy && !workstreamId && !swarmId && this.lobbyFor(info);
      const brainMcp = !session.roomPolicy && !workstreamId && !swarmId && !lobby && info.capabilities.orchestration && this.deps.brainMcp?.(info.id) === true;
      const guidance = workstreamId ? this.deps.subAgentModelGuidance?.(workstreamId) ?? null : null;
      let developerInstructions: string | undefined;
      if (workstreamId) developerInstructions = this.deps.workstreamInstructions!(info.id, workstreamId);
      else if (swarmId) developerInstructions = this.deps.swarmInstructions!(info.id, swarmId);
      else if (lobby) developerInstructions = this.deps.swarmLobbyInstructions?.(info.id);
      else if (brainMcp) developerInstructions = this.deps.brainInstructions?.(info.id);
      const events = this.eventsFor(session, generation);
      session.events = events;
      if (session.roomPolicy === 'workspace-write' && (info.provider === 'claude' || info.provider === 'pi') &&
          (session.roomRoot?.path !== info.cwd || !session.roomRoot.valid())) {
        throw Error('项目目录已失效，请重新绑定项目目录');
      }
      session.modelStamp = this.deps.modelCache?.inputStamp?.(info.provider);
      session.roomCatalogKey = session.roomPolicy && !session.roomDemo
        ? this.deps.roomCatalogKey?.(info.provider, info.cwd) : undefined;
      const driver = this.deps.launch(info.id, info.cwd, events, {
        ...(session.roomPolicy ? {roomPolicy:session.roomPolicy} : {}),
        policy: info.policy, permission: { ...info.permission }, executionScope: 'direct', provider: info.provider,
        ...(developerInstructions ? { developerInstructions } : {}),
        ...(workstreamId ? { workstreamId } : {}),
        ...(swarmId ? { swarmId } : {}),
        ...(lobby ? { swarmLobby: true } : {}),
        ...(brainMcp ? { brainMcp: true } : {}),
        ...(rejoin && info.providerSessionId ? { resumeSessionId: info.providerSessionId } : {}),
      });
      session.driver = driver;
      session.launchedPolicy = info.policy;
      session.launchedSwarmMcp = Boolean(swarmId) || lobby;
      session.launchedBrainMcp = brainMcp;
      session.launchedWorkstreamId = workstreamId;
      session.modelGuidance = guidance === null ? undefined : { launched: guidance, told: guidance };
      info.provider = driver.provider;
      const openedId = await driver.open({
        cwd: info.cwd, model, policy: info.policy, permission: { ...info.permission }, executionScope: 'direct',
        network: info.network,
        ...(session.roomPolicy?{roomPolicy:session.roomPolicy,roomDemo:session.roomDemo,roomRoot:session.roomRoot}:{}),
        ...(session.roomTurnKeys ? { roomTurnKeys: session.roomTurnKeys } : {}),
        ...(session.roomPolicy && !session.roomDemo && info.provider === 'codex' && this.deps.roomAccountCheck
          ? { roomAccountCheck:this.deps.roomAccountCheck(session.roomContextId ?? '',info.cwd) } : {}),
        ...(rejoin || effort ? { effort } : {}),
        ...(rejoin ? { restoreSavedEffort: !explicitEffort && !chosen?.effort } : {}),
        ...(developerInstructions ? { developerInstructions } : {}),
        ...(rejoin && info.providerSessionId ? { resumeSessionId: info.providerSessionId } : {}),
      });
      if (this.disposing || session.driver !== driver || session.generation !== generation) {
        await driver.close(true).catch(() => {});
        if (session.driver === driver) session.driver = null;
        return;
      }
      info.providerSessionId = openedId;
      // A rejoined thread gets no opening briefing; bind its project so the next turn hears memory changes.
      if (rejoin) await prepareBrainPrompt(this.deps.brainPrompt, { kind: 'session', id: info.id });
      if (this.disposing || session.driver !== driver || session.generation !== generation) {
        await driver.close(true).catch(() => {});
        if (session.driver === driver) session.driver = null;
        return;
      }
      if (!driver.alive) throw new Error(info.error ?? 'The agent closed while starting');
      if (!rejoin && session.generation === generation) {
        this.deps.brainPrompt?.reset?.(info.id);
        info.brainContext = null;
      }
      const offeredModels = session.driver.models?.() ?? [];
      if (session.roomCatalogKey && session.roomPolicy && !session.roomDemo && info.provider !== 'codex') {
        if (offeredModels.length) this.deps.roomModelsOpened?.(info.provider, info.cwd, session.roomCatalogKey,
          structuredClone(offeredModels));
        if (model || effort) {
          const chosen = offeredModels.find(row => model ? row.model === model : row.isDefault);
          if (!chosen || driver.effectiveModel !== chosen.model ||
              (effort && (!chosen.efforts.some(e => e.value === effort) || driver.effectiveEffort !== effort)))
            throw Error('会话无法确认所选模型或思考档位，未发送。请重新核对。');
        }
      }
      if (offeredModels.length && session.modelStamp === this.deps.modelCache?.inputStamp?.(info.provider))
        this.rememberModels(info.provider, offeredModels, session.modelStamp);
      // What the provider actually uses, e.g. a default from the person's own config.
      info.model = session.driver.effectiveModel ?? model;
      info.effort = session.driver.provider !== 'codex' && session.driver.effectiveEffort !== undefined
        ? session.driver.effectiveEffort
        : (session.driver.effectiveEffort ?? effort);
      info.effectivePermission = session.driver.runningPermissionMode?.() ?? null;
      info.status = 'idle';
      timeline.setMeta({ alive: true, cliId: info.provider, model: info.model, providerSessionId: info.providerSessionId });
      void this.syncName(session);
    } catch (error) {
      if (this.disposing) {
        await session.driver?.close(true).catch(() => {});
        return;
      }
      const reason = error instanceof Error ? error.message : String(error);
      info.status = 'failed';
      info.error = rejoin ? `无法恢复会话：${reason}` : reason;
      timeline.setMeta({ alive: false });
      await session.driver?.close();
    }
    this.sessionsChanged();
    this.coordinatorSettled(session);
  }

  private workstreamsOn(): boolean {
    return Boolean(this.deps.workstreamInstructions);
  }

  /** The Workstream this session orchestrates, or null (not an Orchestrator, or Workstreams are off). */
  private orchestratorOf(info: AgentSessionInfo): string | null {
    return this.workstreamsOn() && info.sessionRole === 'orchestrator' && info.workstreamId ? info.workstreamId : null;
  }

  /**
   * The rules are fixed when the process starts, so a later change of the person's model settings or
   * task kinds is told once. A turn after a compaction hears it again: the earlier note may be gone.
   */
  private changedModelGuidance(session: Session, contextRenewed: boolean): { text: string; accepted: () => void } | null {
    const known = session.modelGuidance;
    const workstreamId = session.launchedWorkstreamId;
    if (!known || !workstreamId) return null;
    const now = this.deps.subAgentModelGuidance?.(workstreamId) ?? '';
    if (now === known.told && !(contextRenewed && now !== known.launched)) return null;
    const body = now || 'The person removed their sub-agent model settings: cli / model / effort are yours to choose, and SpawnAgent `kind` takes research | review | test | other.';
    return {
      text: `[Host notice, not from the person] The settings for sub-agent models and task kinds changed. This replaces what your instructions said about them:\n${body}\n\n`,
      accepted: () => { known.told = now; },
    };
  }

  private coordinatorModel(info: AgentSessionInfo): { model: string | null; effort: string | null } | null {
    const workstreamId = this.orchestratorOf(info);
    if (this.isRoomSession(info.id)) return null;
    return workstreamId ? this.deps.coordinatorModel?.(workstreamId, info.provider) ?? null : null;
  }

  /** D1 ownership for a new session: the given Workstream, else the active / default one while Workstreams are on. */
  private ownerFor(workstreamId: string | undefined): string | null {
    if (workstreamId) return workstreamId;
    return this.workstreamsOn() ? this.deps.defaultWorkstreamId?.() ?? null : null;
  }

  /** Plain conversations (not a Workstream Orchestrator) get the Swarm MCP in lobby mode when enabled. */
  private lobbyFor(info: AgentSessionInfo): boolean {
    return !this.orchestratorOf(info) && info.capabilities.orchestration && Boolean(this.deps.swarmLobbyInstructions) &&
      this.deps.swarmLobby?.(info.id) === true;
  }

  private coordinatorSettled(session: Session): void {
    if (session.holdIdle) return;
    const idle = session.info.status === 'idle';
    if (idle && (session.info.swarmId || this.orchestratorOf(session.info))) this.deps.onSessionIdle?.(session.info.id);
    if (session.info.swarmId && idle) this.deps.onSwarmCoordinatorIdle?.(session.info.id);
  }

  private eventsFor(session: Session, generation: number): AgentSessionEvents {
    const { info, timeline } = session;
    const current = () => session.generation === generation;
    const onRoomQuestion = (key: string) => {
      if (!current() || !session.roomPolicy || session.roomQuestionTurn || timeline.activeTurn?.dispatchId !== key) return;
      session.roomQuestionTurn = key;
      info.error = ROOM_INPUT_REQUIRED;
      this.fenceWriterUntilExit(info.id);
      // Let the protocol send its cancellation first. The normal close path
      // owns exit confirmation and the protected snapshot, even on timeout.
      const driver = session.driver;
      setImmediate(() => {
        if (current() && driver && session.driver === driver) void driver.close(true).catch(() => {});
      });
    };
    return {
      onRoomQuestion,
      onTurnStarted: () => {},
      onTimeline: (turnKey, event) => {
        if (current() && timeline.activeTurn?.dispatchId === turnKey) timeline.apply(event);
      },
      onContextUsage: (sample) => {
        // A compaction's own samples describe the old window; the next regular turn measures again.
        if (!current() || timeline.activeTurn?.commandKind === 'compact') return;
        const usage = contextUsageFromSample(info.provider, info.model, sample, this.now);
        if (!usage) return;
        info.contextUsage = usage;
        this.notifySessions();
      },
      onContextCompacted: () => {
        if (!current()) return;
        session.brainPending = 'compact';
        session.brainDistillAsked = false;
      },
      onGoalChanged: (goal) => {
        if (!current()) return;
        info.goal = goal;
        this.notifySessions();
      },
      onPermissionStateChanged: (state) => {
        if (!current()) return;
        info.effectivePermission = structuredClone(state);
        this.notifySessions();
      },
      onAutoReviewDenied: (_turnKey, denial) => {
        if (!current() || (session.roomPolicy && (!_turnKey || timeline.activeTurn?.dispatchId !== _turnKey ||
            !this.roomApprovals(info.id) || info.permission.permissionMode !== 'auto'))) return;
        const { event, ...shown } = denial;
        info.autoReviewDenial = { ...shown, id: `ard_${randomUUID().replace(/-/g, '').slice(0, 12)}`, approvable: Boolean(event) };
        session.autoReviewEvent = event;
        this.notifySessions();
      },
      onTurnCompleted: (turnKey, result) => {
        void this.releaseCrop(turnKey).catch(() => {});
        if (!current()) return;
        if (session.roomQuestionTurn === turnKey) {
          result = { ...result, stopReason: 'failed', error: ROOM_INPUT_REQUIRED };
        }
        this.deps.onGitRefresh?.(info.cwd);
        this.cancelRequests(session, 'Turn ended');
        if (session.driver?.sessionId && session.driver.sessionId !== info.providerSessionId) {
          info.providerSessionId = session.driver.sessionId;
          timeline.setMeta({ providerSessionId: info.providerSessionId });
        }
        if (session.driver && session.driver.provider !== 'codex' && session.driver.effectiveModel && session.driver.effectiveModel !== info.model) {
          info.model = session.driver.effectiveModel;
          timeline.setMeta({ model: info.model });
        }
        if (timeline.activeTurn?.commandKind === 'compact') info.contextUsage = null;
        else session.regularTurns++;
        let turnStatus: 'completed' | 'interrupted' | 'failed' = 'failed';
        if (result.stopReason === 'interrupted') turnStatus = 'interrupted';
        else if (result.stopReason === 'completed' && !result.error) turnStatus = 'completed';
        if (turnStatus === 'completed' && timeline.activeTurn?.commandKind === 'compact') {
          session.brainPending = 'compact';
        }
        const ended = timeline.activeTurn;
        if (session.roomPolicy && info.provider === 'codex' && ended?.dispatchId === turnKey) {
          session.roomAnswer = { key: turnKey, text: turnStatus === 'completed' ? result.finalText : '' };
        }
        timeline.completeTurn({
          turnId: result.turnId, stopReason: result.stopReason, usage: result.usage, error: result.error,
          status: turnStatus,
        });
        info.lastTurnStatus = turnStatus;
        if (info.status === 'running') {
          if (turnStatus === 'failed') {
            // Preserve abnormal provider turn failure instead of folding back to `idle` (P1-07 / N-1).
            info.status = 'failed';
            info.error = result.error ?? `回合未正常完成（${result.stopReason}）`;
          } else {
            info.status = 'idle';
          }
        }
        if (turnStatus !== 'completed' && info.queued.length) info.queuePaused = true;
        if (ended) {
          const hadFolderTurn = this.directFolderTurns.has(turnKey);
          const lease = this.directFolderTurns.get(turnKey);
          const folderEnding = lease ? session.writerSettlement : null;
          if (lease) {
            lease.mode = turnStatus === 'completed' ? 'activate' : 'protect';
            // The OS exit listener owns settlement. Closing starts here, independently of room polling.
            void session.driver?.close().catch(() => { this.waitingForWriterExit.add(lease.pending); });
          }
          try {
            const memoryEnding = session.roomPolicy ? undefined : this.deps.onTurnEnded?.(info.id, { key: ended.key, origin: ended.origin === 'system' ? 'system' : 'person', prompt: ended.prompt, items: ended.items });
            const ending = hadFolderTurn ? Promise.all([memoryEnding, folderEnding]) : memoryEnding;
            if (ending && typeof ending.then === 'function') {
              session.turnEnding = ending;
              const clear = () => { if (session.turnEnding === ending) session.turnEnding = undefined; };
              ending.then(clear, clear);
            }
          } catch (error) {
            console.warn('[agent-session] turn end hook failed:', error);
            void folderEnding?.catch(failure => console.warn('[agent-session] folder snapshot failed:', failure));
          }
        }
        this.sessionsChanged();
        if (!this.drainQueue(session)) this.coordinatorSettled(session);
      },
      onRequest: (turnKey, request) => {
        if (!current() || request.signal.aborted) return Promise.resolve(DECLINE);
        if (session.roomPolicy && request.kind === 'question') {
          onRoomQuestion(turnKey);
          return Promise.resolve(DECLINE);
        }
        if (session.roomPolicy && (timeline.activeTurn?.dispatchId !== turnKey || !this.roomApprovals(info.id)))
          return Promise.resolve(DECLINE);
        const requestId = `req_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        return new Promise<AgentRuntimeResponse>((resolve) => {
          const onAbort = () => {
            if (!session.requests.has(requestId)) return;
            this.settleRequest(session, requestId, 'expired', 'Request cancelled');
            resolve(DECLINE);
          };
          session.requests.set(requestId, { turnKey, request, resolve, onAbort });
          request.signal.addEventListener('abort', onAbort, { once: true });
          if (request.kind === 'question') {
            info.pendingQuestions.push({ requestId, questions: request.questions ?? [] });
            this.sessionsChanged();
            return;
          }
          timeline.upsertApproval({
            approvalId: requestId, dispatchId: turnKey, method: request.method,
            tool: approvalToolName(request.method),
            input: request.toolInput, reason: request.message ?? null, status: 'pending',
            presentation: approvalPresentation(request),
          });
        });
      },
      onExit: (reason) => {
        if (!current()) return;
        if (session.roomQuestionTurn) reason = ROOM_INPUT_REQUIRED;
        this.cancelRequests(session, reason);
        const expected = Boolean(session.driver?.closing) && !info.error;
        timeline.endActiveTurn(expected ? 'interrupted' : 'failed', reason);
        timeline.setMeta({ alive: false });
        if (info.status !== 'failed') {
          const stopped = expected ? (session.writerSettlement && info.providerSessionId ? 'suspended' : 'closed') : 'failed';
          info.status = this.disposing && info.providerSessionId ? 'suspended' : stopped;
          if (info.status === 'failed') info.error ??= reason;
        }
        if (info.queued.length) info.queuePaused = true;
        if (this.sessions.has(info.id)) this.sessionsChanged();
      },
    };
  }

  private settleRequest(session: Session, requestId: string, status: 'approved' | 'denied' | 'expired', reason: string | null): void {
    const pending = session.requests.get(requestId);
    if (!pending) return;
    session.requests.delete(requestId);
    if (pending.onAbort) pending.request.signal.removeEventListener('abort', pending.onAbort);
    if (pending.request.kind === 'question') {
      session.info.pendingQuestions = session.info.pendingQuestions.filter((entry) => entry.requestId !== requestId);
      this.sessionsChanged();
      return;
    }
    session.timeline.upsertApproval({
      approvalId: requestId, dispatchId: pending.turnKey, method: pending.request.method,
      tool: approvalToolName(pending.request.method),
      input: pending.request.toolInput, reason: pending.request.message ?? null, status, resolution: reason,
      presentation: approvalPresentation(pending.request),
    });
  }

  private cancelRequests(session: Session, reason: string): void {
    for (const [requestId, pending] of [...session.requests]) {
      this.settleRequest(session, requestId, 'expired', reason);
      pending.resolve(DECLINE);
    }
  }

  /** Open sessions from durable history; their turns stay in storage until a view asks for them. */
  private loadHistory(rows: readonly TimelineSessionRow[]): void {
    this.restoreModels(this.deps.modelCache?.initial ?? null);
    for (const row of rows) {
      const entry = row.payload as StoredSession | null;
      if (!entry || entry.id !== row.id || !AGENT_SESSION_ID.test(row.id) || !entry.providerSessionId) {
        // Never reached a provider thread, so there is nothing to resume: keep its history, closed.
        this.journal!.session({
          id: row.id, kind: 'direct', workstreamId: row.workstreamId, agentId: null, swarmId: row.swarmId, cliId: row.cliId,
          providerThreadId: null, createdAt: row.createdAt, updatedAt: this.now(), closedAt: this.now(), payload: null,
        });
        continue;
      }
      const { brainPending, hasTurns, ...rest } = entry;
      const session = this.track(this.restoreInfo(rest), undefined, row);
      session.hasTurns = hasTurns ?? row.turnCount > 0;
      if (brainPending === 'first' || brainPending === 'compact') session.brainPending = brainPending;
      session.timeline.setMeta({ alive: false, providerSessionId: entry.providerSessionId });
      session.recorded = this.sessionRow(session).key;
    }
  }

  private restoreInfo(rest: SavedInfo): AgentSessionInfo {
    // Ownership alone never grants Orchestrator privileges to a restored conversation.
    const role = rest.sessionRole === 'orchestrator' || rest.sessionRole === 'member' ? rest.sessionRole : 'standalone';
    const owner = typeof rest.workstreamId === 'string' ? rest.workstreamId : this.ownerFor(undefined);
    // Sessions saved before multiple drivers carry no provider (or a placeholder): they are Codex.
    const provider = normalizeDriverId(rest.provider);
    const capabilities = driverCapabilities(provider);
    const supportedRole = role === 'orchestrator' && !capabilities.orchestration ? 'standalone' : role;
    const handoff = rest.handoff && typeof rest.handoff.at === 'number'
      ? { ptyId: typeof rest.handoff.ptyId === 'string' ? rest.handoff.ptyId : null, at: rest.handoff.at }
      : null;
    return {
      ...rest, provider, capabilities, handoff, ...sessionPermission(provider, rest),
      network: capabilities.network && rest.network === true,
      swarmId: capabilities.orchestration && typeof rest.swarmId === 'string' && role !== 'orchestrator' ? rest.swarmId : null,
      workstreamId: owner,
      sessionRole: owner ? supportedRole : null,
      status: 'suspended', error: null, pendingQuestions: [], queued: [], queuePaused: false, goal: null, contextUsage: null,
    };
  }

  private restoreModels(savedModels: Record<string, unknown> | null): void {
    if (savedModels) {
      for (const [key, saved] of Object.entries(savedModels)) {
        const provider = normalizeDriverId(key);
        let list = saved;
        if (this.deps.modelCache?.inputStamp) {
          const entry = saved as { inputStamp?: unknown; models?: unknown } | null;
          if (provider !== key || typeof entry?.inputStamp !== 'string' || !entry.inputStamp) continue;
          list = entry.models;
          this.modelStamps.set(provider, entry.inputStamp);
        }
        if (provider !== key || !Array.isArray(list)) continue;
        const valid = list.filter((entry): entry is CodexModelOption => (
          Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry) &&
          typeof (entry as CodexModelOption).id === 'string' &&
          typeof (entry as CodexModelOption).displayName === 'string' &&
          Array.isArray((entry as CodexModelOption).efforts)
        ));
        if (valid.length > 0) this.providerModels.set(provider, valid);
      }
    }
  }


  /** The durable row of a session; `key` identifies its content apart from the update time. */
  private sessionRow(session: Session, closedAt?: number): { record: TimelineSessionRecord; key: string } {
    const { info, brainPending, hasTurns } = session;
    const {
      status: _status, lastTurnStatus: _lastTurnStatus, error: _error, pendingQuestions: _questions, queued: _queued, queuePaused: _paused, goal: _goal,
      capabilities: _capabilities, effectivePermission: _effective, autoReviewDenial: _denial, contextUsage: _contextUsage,
      brainContext: _brainContext, storageError: _storageError, ...rest
    } = info;
    const payload: StoredSession = { ...rest, hasTurns, ...(brainPending ? { brainPending } : {}) };
    const record: TimelineSessionRecord = {
      id: info.id, kind: 'direct', workstreamId: info.workstreamId ?? null, agentId: null, swarmId: info.swarmId ?? null,
      cliId: info.provider, providerThreadId: info.providerSessionId, createdAt: info.createdAt, updatedAt: this.now(),
      ...(closedAt ? { closedAt } : {}), payload: { ...payload },
    };
    return { record, key: JSON.stringify([payload, closedAt ?? null]) };
  }

  private recordSession(session: Session, closedAt?: number): void {
    if (!this.journal || session.roomPolicy || (session.switching && !closedAt)) return;
    const { record, key } = this.sessionRow(session, closedAt);
    if (key === session.recorded) return;
    session.recorded = key;
    this.journal.session(record);
  }

  private claimAttachments(sessionId: string, turnKey: string, attachments: readonly AgentTurnAttachment[]): void {
    const keyOf = this.deps.history?.attachmentKey;
    if (!this.journal || !keyOf || this.isRoomSession(sessionId)) return;
    for (const attachment of attachments) {
      if (attachment.type === 'skill') continue;
      const path = keyOf(attachment.path);
      if (path) this.journal.claim({ path, sessionId, turnKey, at: this.now() });
    }
  }

  /** Why a new durable step is refused right now (history writes keep failing), or null. */
  private storageRefusal(): string | null {
    const failure = this.journal?.failure;
    return failure ? `会话记录暂时无法保存（${failure.message}），请处理后重试` : null;
  }

  private refuseWithoutStorage(): void {
    const refusal = this.storageRefusal();
    if (refusal) throw new Error(refusal);
  }

  private storageFailed(failure: TimelineJournalFailure): void {
    // The shared journal blocks new durable writes across every direct conversation until recovery,
    // so every open conversation shows the banner rather than refusing sends without explanation.
    let changed = false;
    for (const session of this.sessions.values()) {
      if (session.info.status === 'closed') continue;
      session.info.storageError = { code: failure.code, message: failure.message, at: failure.at };
      changed = true;
    }
    if (changed) this.notifySessions();
  }

  private storageRecovered(_ids: string[]): void {
    if (this.journal?.failure) return;
    let changed = false;
    for (const session of this.sessions.values()) {
      if (!session.info.storageError) continue;
      session.info.storageError = null;
      changed = true;
    }
    if (changed) this.notifySessions();
  }

  private sessionsChanged(): void {
    if (this.journal && !this.disposing) for (const session of this.sessions.values()) this.recordSession(session);
    this.notifySessions();
  }

  private notifySessions(): void {
    for (const session of this.sessions.values()) {
      if (session.roomCoordinator) this.deps.onRoomCoordinator?.(session.info);
    }
    const sessions = this.list();
    for (const listener of this.sessionListeners) listener(sessions);
  }
}
