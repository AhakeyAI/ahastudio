import { createHash, randomUUID } from 'node:crypto';
import { inspectGitRepo } from '../git/git-service.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';
import type {
  AgentRuntimeRequest,
  AgentRuntimeResponse,
  AgentSessionDriver,
  AgentSessionEvents,
  AgentSessionPolicy,
  AgentTurnResult,
} from '../orchestration/agent-session-driver.js';
import { approvalToolName, headlessWorkerSupportError } from '../orchestration/headless-workers.js';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import { sameCeiling, workerCeilingLowered, samePermissionState, type AgentPermissionState, type PermissionCeiling, type WorkerPolicyCap } from '../orchestration/agent-permissions.js';
import {
  confinedWriteProblem,
  evaluatePermissionRequest,
  isFileWritePermissionTool,
  permissionFactsFromRuntime,
  summarizePermissionArgs,
  type PermissionPolicySettings,
  type PermissionRequestFacts,
} from '../orchestration/permission-policy.js';
import { WorkerTimeline, type WorkerTimelineChange, type WorkerTimelineSnapshot } from '../orchestration/worker-timeline.js';
import { prepareWorkerWorktreePlacement } from '../orchestration/worker-worktree-placement.js';
import {
  applyPeerWakeLimit,
  canSeePost,
  DEFAULT_PEER_WAKE_LIMIT,
  parsePostText,
  resolveWakeTargets,
  SWARM_NAME_PATTERN,
  memoryCandidates,
} from './swarm-board.js';
import { readTurnGitSnapshot, turnGitChanges } from '../git/worker-git.js';
import { deliverSteer, resolveSteerTurn, startTurnClassified } from '../agent-runtime/turn-delivery.js';
import type { OutboxOutcome, OutboxPort } from '../agent-runtime/delivery-ports.js';
import { loadBrainPrompt, prepareBrainPrompt, type BrainDelivery, type BrainPromptLoader } from '../agent-runtime/brain-prompt.js';
import type { AgentModelRequest, ResolvedAgentModel } from '../agent-runtime/model-settings.js';
import { removeAgentWorktree } from '../agent-runtime/worktree.js';
import { newProjectGitDeliveryConfig, type DriverIsolationCapability } from '../agent-runtime/git-delivery-policy.js';
import type { GitIntegrationRecord } from '../agent-runtime/git-delivery-tools.js';
import { captureMemberBaseline, SwarmGitDelivery, type SwarmGitOwnerSettings } from './swarm-git-delivery.js';
import type { GitApprovalDecision, GitApprovalOutcome } from '../agent-runtime/git-delivery-approvals.js';
import { AgentTokenTable, type TokenScope } from '../agent-runtime/token-table.js';
import { startAgentProcess, wireAgentEvents } from '../agent-runtime/agent-process.js';
import { pendingCoordinatorPosts } from './swarm-coordinator.js';
import { WriterFence, deliveryIncomplete, newLifecycleReceipt, remoteExited, remoteSettled, stopRemoteWriter, verifiedRemote } from '../agent-runtime/writer-fence.js';
import { AgentAdmission } from '../agent-runtime/admission.js';
import { classifyTurnFailure, usageLimitCooldownMs } from '../agent-runtime/turn-failure.js';
import { changedFilesSince, describeOverlap, type FileOverlapTracker } from '../agent-runtime/file-overlap.js';
import type { DurableTimelines } from '../agent-runtime/timeline-journal.js';
import { autonomyProblem, effectiveMemberPolicy, hardBoundaryProblem, memberNetwork, memberPermission, memberTier, networkBoundaryProblem, type HardBoundaryScope } from '../agent-runtime/autonomy.js';
import { swarmApprovedTools, SWARM_REQUIRED_TOOL } from './swarm-permissions.js';
import { buildMemberPreamble, formatPostsForPrompt } from './swarm-prompts.js';
import { swarmId, type SwarmRepository } from './swarm-store.js';
import {
  SWARM_MAIN_CHANNEL,
  SWARM_RESERVED_NAMES,
  type SwarmCaller,
  type SwarmGrantRequest,
  type SwarmChannel,
  type SwarmMember,
  type SwarmMemberRoleKind,
  type SwarmPlan,
  type SwarmPost,
  type SwarmSession,
} from './swarm-types.js';

/** What the host gives a launcher to start one member's agent session (wired to real CLIs in main). */
export interface SwarmDriverLaunchSpec {
  swarmId: string;
  memberId: string;
  memberName: string;
  roleKind: SwarmMemberRoleKind;
  cliId: string;
  cwd: string;
  policy: AgentSessionPolicy;
  permission?: AgentPermissionState;
  resumeSessionId?: string;
  developerInstructions?: string;
  /** Members are always sandboxed workers: never unsandboxed access or a persisted "always" grant. */
  executionScope: 'sandboxed-worker';
  /** The member's own Swarm MCP credentials; the token is redacted from everything the driver reports. */
  credentials: { url: string; token: string };
  approvedTools: string[];
  requiredTool: string;
  events: AgentSessionEvents;
}

export type SwarmDriverLauncher = (spec: SwarmDriverLaunchSpec) => AgentSessionDriver;

export interface SwarmServiceDeps {
  brainPrompt?: BrainPromptLoader;
  /** P4 outbox: member launches and turn dispatches are recorded before they start (the member id is its agent id). */
  outbox?: OutboxPort;
  store: SwarmRepository;
  remote?: {
    gitSource?: import('../agent-runtime/git-delivery-tools.js').ResolveRemoteSource;
    origin(): string;
    attempt(memberId: string, device: string, origin: string | undefined, id: string): string | undefined;
    findDispatch?(memberId: string, device: string, origin?: string): string | null | undefined;
    dispatch(input: { origin?: string; memberId: string; deviceId: string; cwd: string; cli: string; name: string; brief: string;
      model: string | null; effort: string | null;
      permission: import('../orchestration/agent-permissions.js').AgentPermissionState }): Promise<string>;
    timeline(taskId: string): WorkerTimelineSnapshot | null;
    status(taskId: string): import('../agent-runtime/writer-fence.js').RemoteExecutionState & { text: string | null; error?: string; receiptKey?: string; resultBranch?: string;
      round?: number; resultOid?: string; reviewPath?: string; review?: string };
    listDevices?(): { devices: Array<{ deviceId: string; name: string; availableSlots: number;
      maxSlots: number; agents: string[]; transportPath: string }>; reason?: string };
    assertCanSupplement?(taskId: string): void;
    operate(taskId: string, operation: 'stop' | 'supplement', requestId?: string, text?: string): Promise<void>;
  };
  prepareRepository?: (cwd: string) => Promise<boolean>;
  launchDriver: SwarmDriverLauncher;
  /** Asynchronous, bounded launch preparation (e.g. the sub-agent Git environment) run before `launchDriver`. */
  prepareLaunch?: (input: { cliId: string; cwd: string }) => Promise<void>;
  /** Base URL of the Swarm HTTP endpoint the MCP server calls, e.g. `http://127.0.0.1:1234/swarm`. */
  endpointUrl: () => string;
  /** Installed headless CLIs, in preference order. */
  availableClis: () => readonly string[];
  /** Applies the person's CLI / model / effort choices for members; without it the coordinator's values are used as given. */
  memberModel?: (swarmId: string, request: AgentModelRequest, refuse: (cliId: string) => string | null) => ResolvedAgentModel;
  /** What the coordinator should know about those choices (empty: nothing set). */
  memberModelGuidance?: (swarmId: string) => string;
  /** Approval prompts and questions from members the unattended permission policy does not
   * auto-answer first; the default declines approvals and blanks questions (members run unattended). */
  onMemberRequest?: (member: SwarmMember, request: AgentRuntimeRequest) => Promise<AgentRuntimeResponse>;
  onChanged?: (swarmId: string, reason: string) => void;
  /** Live process events of every member's turns, for the renderer's member session view. */
  onMemberTimeline?: (change: WorkerTimelineChange) => void;
  /** Models reported by a newly opened member driver, for populating provider model caches. */
  onDriverModels?: (cliId: string, models: CodexModelOption[]) => void;
  /** Durable member history (runtime.db); without it member timelines live in memory only. */
  history?: DurableTimelines;
  /** The Workstream that owns a Swarm, recorded with its members' history (null: the default one). */
  historyOwner?: (swarmId: string) => string | null;
  /**
   * The running turn of a main conversation: who started it and when. Confirmations made in chat
   * (blueprint, one-time grants) count only inside a turn the person's own message started.
   */
  coordinatorTurn?: (sessionId: string) => { origin: 'person' | 'system'; startedAt: number; prompt: string } | null;
  /** `start_swarm` from a lobby conversation: creates the Swarm and binds that conversation as coordinator. */
  startFromLobby?: (sessionId: string, input: { mode: 'swarm' | 'teamwork'; objective: string; title?: string }) => Promise<{ swarmId: string }>;
  /** `settings.swarmAutoCleanup` (default on): killing a member removes its clean worktree; off keeps it for later inspection. */
  autoCleanup?: () => boolean;
  /** Turn admission (running caps, usage-limit cool-downs) shared with Workstream sub-agents; absent: no cap. */
  admission?: AgentAdmission;
  /** Changed-file bookkeeping shared with Workstream sub-agents; absent: no overlap warnings. */
  overlaps?: FileOverlapTracker;
  peerWakeLimit?: number;
  maxTurnsWarning?: number;
  /** Bounded wait for the OS exit confirmation after `close()` (default `EXIT_CONFIRM_MS`). */
  exitConfirmMs?: number;
  /** The Swarm plane of the app-wide token table (U2); a private table without one. */
  tokens?: TokenScope<SwarmTokenEntry>;
  /** Delivery settings of a nested Swarm's owner (its Workstream); null for a plain Swarm. */
  gitOwnerSettings?: (swarmId: string) => SwarmGitOwnerSettings | null;
  /** Verified driver isolation for managed Git writes (default: nothing verified; ADR D7.1). */
  gitIsolation?: (cliId: string, mode?: string | null) => Partial<DriverIsolationCapability> | null;
  /** Person terminals open in a directory (cleanup keeps such worktrees). */
  terminalsAt?: (path: string) => boolean;
  now?: () => number;
}

interface AddedMember { member: SwarmMember; modelNotes: string[] }

export interface AddMemberInput {
  remoteDeviceId?: string;
  name: string;
  /** May be left out when the person chose a CLI for Swarm members. */
  cli?: string;
  brief: string;
  model?: string | null;
  effort?: string | null;
  readOnly?: boolean;
  /** `integration`: a temporary writer in the coordinator's integration worktree (resolves one conflicted merge). */
  workspace?: 'worktree' | 'inherit' | 'integration';
  /** For `inherit`: a teammate whose worktree this read-only member works in (default: the repository root). */
  inheritFrom?: string;
  channels?: string[];
  /** A tier below the Swarm ceiling for this member (e.g. `workspace-write` or `auto` under a `full-access` coordinator). */
  policy?: WorkerPolicyCap;
}

interface MemberRuntime {
  auditStart?: Awaited<ReturnType<typeof readTurnGitSnapshot>>;
  /** A host stop or a transport loss began; the slot frees only on the OS exit (`WriterFence`). */
  stopping: boolean;
  driver: AgentSessionDriver;
  token: string;
  turnKey: string | null;
  /** A fresh (not resumed) conversation still needs the team preamble in its first prompt. */
  needsPreamble: boolean;
  /** Provider compacted context: reload memory briefing on the next turn without resending the preamble. */
  needsMemoryRefresh?: boolean;
  /** Tier, 5-choice permission, and network the process was started with; a ceiling change relaunches before the next turn. */
  policy: AgentSessionPolicy;
  permission: AgentPermissionState;
  network: boolean;
  /** Provider turn id of the running turn (from its `turn_started` event); the fence for a live steer. */
  activeTurnId: string | null;
  /** When the running turn last produced a timeline event (stall warning). */
  lastActivity: number;
  /** Approval requests waiting on `onMemberRequest` (the person): the turn is paused and never steered. */
  pendingRequests: number;
  /** The person answered; the answer waits until admission gives the member its running slot back (A2). */
  resuming?: boolean;
}

/** What a Swarm MCP token stands for: a fixed caller, or a main conversation (lobby until a Swarm binds it). */
export type SwarmTokenEntry = { kind: 'caller'; caller: SwarmCaller } | { kind: 'session'; sessionId: string };

export type SwarmSteerFallbackReason = 'not_running' | 'driver_no_steer' | 'permission_paused' | 'turn_not_ready' | 'steer_rejected' | 'stopping';

/** Live-steer feedback of one `post_message(steer=true)`: who got it mid-turn, who gets a normal wake. */
export interface SwarmSteerReport {
  steered: string[];
  queued: string[];
  steerFallback: Array<{ name: string; reason: SwarmSteerFallbackReason }>;
  /** The steer may have reached these members' turns: the post is not re-delivered to them. */
  steerUnknown: Array<{ name: string; error: string }>;
  note?: string;
}

type SteerMemberOutcome = 'steered' | SwarmSteerFallbackReason | { unknown: true; error: string };

interface BoardWaiter {
  swarmId: string;
  match: (post: SwarmPost) => boolean;
  resolve: (posts: SwarmPost[]) => void;
}

const MAX_PROMPT_POSTS = 20;
const DEFAULT_MAX_TURNS_WARNING = 200;
const DEFAULT_BOARD_WAIT_MS = 60_000;
const MAX_BOARD_WAIT_MS = 600_000;
const MAX_PLAN_ITEMS = 24;
const MAX_PLAN_TEXT = 400;
/** Timeline handle of a member, distinct from v1 Worker handles and direct session ids. */
export const swarmMemberTimelineHandle = (memberId: string) => `swarm:${memberId}`;

/** Identity of a permission request for one-time grants: same tool and non-empty arguments. */
function grantKey(facts: { toolName: string; command?: string; paths?: readonly string[] }, toolInput?: string): string | null {
  const detail = (facts.command ?? (facts.paths?.length ? facts.paths.join('\n') : toolInput ?? '')).trim().replace(/\s+/g, ' ');
  if (!detail) return null;
  const hash = createHash('sha256').update(`${facts.toolName.toLowerCase()}\n${detail}`).digest('hex');
  return `sha256:${hash}`;
}

function planList(value: unknown, max = MAX_PLAN_ITEMS): string[] {
  return (Array.isArray(value) ? value : [])
    .map((item) => String(item ?? '').trim().slice(0, MAX_PLAN_TEXT)).filter(Boolean).slice(0, max);
}

const UNATTENDED_DECLINE = 'Swarm members run unattended; this action needs the person. Ask @coordinator on the board instead.';

/**
 * Swarm members run unattended, so the host answers every prompt itself: strictly confined
 * read-only inspection is allowed, everything else is denied with guidance (there is no person
 * to hold for). Writable members additionally get plain write tool calls confined to their own
 * workspace, which a real CLI sandbox would enforce itself if it had one — CLIs without one
 * (ACP) ask the host instead.
 */
const SWARM_PERMISSION_SETTINGS: PermissionPolicySettings = {
  whitelistReadOnly: true, whitelistVerification: true, unattended: true, autoDenyAlertThreshold: 0,
};

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

/**
 * Swarm 2.0 runtime (docs/architecture.md): sessions, persistent named members in four
 * states, the shared board with `@` doorbells and the ring breaker. A finished turn simply returns a
 * member to `waiting`. Managed Git delivery follows ADR D7.1 (docs/adr-d7-1-managed-git-delivery.md).
 */
export class SwarmService {
  readonly store: SwarmRepository;
  private readonly audits = new Map<string, Promise<void>>();
  /** Single-writer fence (I1): one registered process per member, freed only on its OS exit. */
  private readonly runtime: WriterFence<MemberRuntime>;
  /** Members whose wakes wait behind an unconfirmed stop; the OS exit delivers them. */
  private readonly awaitingExit = new Set<string>();
  private readonly tokens: TokenScope<SwarmTokenEntry>;
  private readonly coordinatorTokens = new Map<string, string>();
  /** One Swarm MCP token per main conversation (lobby until a Swarm is bound to it). */
  private readonly sessionTokens = new Map<string, string>();
  private readonly delivering = new Set<string>();
  readonly admission: AgentAdmission;
  /** Turn keys already reported as stalled. */
  private readonly stalled = new Set<string>();
  private readonly adding = new Map<string, number>();
  /** Members with a live steer in flight: no new turn starts until it settles (no post is shown twice). */
  private readonly steering = new Map<string, Promise<void>>();
  /** Members whose worktree a host Git step (kill) is rewriting; no turn starts meanwhile (I1). */
  private readonly gitHeld = new Set<string>();
  private readonly waiters = new Set<BoardWaiter>();
  private readonly timelines = new Map<string, WorkerTimeline>();
  private disposed = false;
  /** D7.1 managed Git tools, person Git settings and restart reconciliation. */
  readonly git: SwarmGitDelivery;

  constructor(private readonly deps: SwarmServiceDeps) {
    this.store = deps.store;
    this.git = new SwarmGitDelivery({
      remoteSource: deps.remote?.gitSource?.bind(deps.remote),
      store: deps.store,
      hasLiveWriter: (memberId) => this.hasLiveWriter(memberId),
      isMemberBusy: (member) => this.isMemberBusy(member),
      isCurrentWriter: (memberId) => this.isCurrentWriter(memberId),
      ...(deps.gitOwnerSettings ? { ownerSettings: deps.gitOwnerSettings } : {}),
      ...(deps.gitIsolation ? { isolationFor: deps.gitIsolation } : {}),
      launchModeFor: (member) => {
        const session = this.store.getSession(member.swarmId);
        return session ? memberTier(session, member) : null;
      },
      ...(deps.terminalsAt ? { terminalsAt: deps.terminalsAt } : {}),
      changed: (swarmId, reason) => this.changed(swarmId, reason),
      notifyMember: (memberId, text) => {
        const member = this.store.getMember(memberId);
        const session = member ? this.store.getSession(member.swarmId) : undefined;
        if (!member || !session || member.state === 'killed' || this.store.isSessionReadOnly(session.id)) return;
        this.hostPost(session, `@${member.name} ${text}`, { wake: [member.name] });
      },
      now: () => this.iso(),
    });
    this.tokens = deps.tokens ?? new AgentTokenTable().scope<SwarmTokenEntry>('swarm');
    this.admission = deps.admission ?? new AgentAdmission({ limits: () => ({ maxRunning: 0, maxRunningPerCli: 0 }) });
    this.runtime = new WriterFence<MemberRuntime>({
      ...(deps.exitConfirmMs === undefined ? {} : { exitConfirmMs: deps.exitConfirmMs }),
      unconfirmedError: (closeError) => {
        const detail = closeError instanceof Error ? `：${closeError.message}` : '';
        return new OrchestrationError('operation_rejected', `无法确认成员进程已退出${detail}；写入栅栏保持关闭，请先在系统进程管理器中人工确认并结束残留进程后再继续。`, { reason: 'stop_unconfirmed' });
      },
      onExited: (memberId, rt, hostStopped) => this.onProcessExited(memberId, rt, hostStopped),
    });
  }

  now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  changed(swarmIdValue: string, reason: string): void {
    // Coordinator queues must invalidate a previous binding synchronously. The desktop host
    // defers renderer publication until commit and fences actual turn delivery separately.
    try {
      this.deps.onChanged?.(swarmIdValue, reason);
    } catch (error) {
      console.warn('[swarm] change listener failed:', error);
    }
  }

  availableClis(): readonly string[] {
    return this.deps.availableClis();
  }

  /** Runtime recovery and hydration precede service startup. */
  async start(): Promise<void> {}

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const waiter of this.waiters) waiter.resolve([]);
    this.waiters.clear();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.audits.values(), ...this.runtime.ids().map(memberId => this.stopRuntime(memberId))]),
        new Promise<void>(resolve => { timer = setTimeout(resolve, 5_000); }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    this.tokens.clear();
    this.coordinatorTokens.clear();
    this.sessionTokens.clear();
  }

  // Credentials ----------------------------------------------------------------------------------

  private issueToken(caller: SwarmCaller): string {
    return this.tokens.issue({ kind: 'caller', caller });
  }

  /** Whether project memory is wired on this host (enables post-Swarm memory distillation hints). */
  get hasBrainPrompt(): boolean {
    return Boolean(this.deps.brainPrompt);
  }

  /** What members offered for memory in their `[done]` posts, newest last. */
  memoryCandidates(swarmId: string): { from: string; seq: number; fact: string }[] {
    return this.store.listPosts(swarmId).filter((post) => post.isDone && post.from !== 'coordinator')
      .flatMap((post) => memoryCandidates(post.text).map((fact) => ({ from: post.from, seq: post.seq, fact }))).slice(-20);
  }

  /** The caller a Swarm MCP token belongs to, or null (tokens live in memory and die with the app). */
  authenticate(token: string | null | undefined): SwarmCaller | null {
    const entry = this.tokens.lookup(token);
    if (!entry) return null;
    if (entry.kind === 'session') {
      const { sessionId } = entry;
      const bound = this.boundSwarmFor(sessionId);
      return bound
        ? { swarmId: bound.id, role: 'coordinator', name: 'coordinator', memberId: null, sessionId }
        : { swarmId: '', role: 'lobby', name: 'coordinator', memberId: null, sessionId };
    }
    const { caller } = entry;
    if (caller.memberId) {
      const member = this.store.getMember(caller.memberId);
      if (!member || member.state === 'killed' || this.runtime.get(member.id)?.token !== token) return null;
    }
    return caller;
  }

  /** Swarm MCP credentials for the coordinator session of `swarmId`. */
  coordinatorCredentials(swarmIdValue: string): { url: string; token: string } {
    this.requireSession(swarmIdValue);
    let token = this.coordinatorTokens.get(swarmIdValue);
    if (!token) {
      token = this.issueToken({ swarmId: swarmIdValue, role: 'coordinator', name: 'coordinator', memberId: null });
      this.coordinatorTokens.set(swarmIdValue, token);
    }
    return { url: this.deps.endpointUrl(), token };
  }

  /**
   * Swarm MCP credentials for a main conversation. The token stays the same for the conversation's
   * life: it acts as a lobby until a Swarm binds the conversation, then as that Swarm's coordinator,
   * so starting a team needs no process restart.
   */
  sessionCredentials(sessionId: string): { url: string; token: string } {
    let token = this.sessionTokens.get(sessionId);
    if (!token) {
      token = this.tokens.issue({ kind: 'session', sessionId });
      this.sessionTokens.set(sessionId, token);
    }
    return { url: this.deps.endpointUrl(), token };
  }

  /** The newest Swarm a main conversation coordinates, if any. */
  boundSwarmFor(sessionId: string): SwarmSession | null {
    return this.store.listSessions()
      .filter((s) => s.coordinatorSessionId === sessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
  }

  /** `start_swarm` from a lobby conversation; only a turn the person started may spawn a team. */
  async startFromLobby(caller: SwarmCaller, input: Record<string, unknown>): Promise<{ swarmId: string; mode: string; phase: string }> {
    if (!caller.sessionId || !this.deps.startFromLobby) throw new OrchestrationError('operation_rejected', '这个会话不能启动 Swarm。');
    const turn = this.deps.coordinatorTurn?.(caller.sessionId);
    if (!turn || turn.origin !== 'person') {
      throw new OrchestrationError('operation_rejected', '只有在人亲自发来的消息这一轮里才能启动 Swarm；系统唤醒的回合不能拉起团队。', { reason: 'person_turn_required' });
    }
    const mode = input.mode === 'teamwork' ? 'teamwork' : 'swarm';
    const objective = String(input.objective ?? '').trim();
    if (!objective) throw new OrchestrationError('invalid_argument', 'start_swarm 需要 objective。');
    const title = String(input.title ?? '').trim();
    // `/swarm` already created this conversation's Swarm before the turn: hand that one back.
    const fresh = this.boundSwarmFor(caller.sessionId);
    const reusable = fresh && fresh.phase !== 'completed' && this.store.listMembers(fresh.id).length === 0 &&
      !this.store.listPosts(fresh.id).some((p) => p.from === 'coordinator');
    const { swarmId } = reusable ? { swarmId: fresh.id } : await this.deps.startFromLobby(caller.sessionId, { mode, objective, ...(title ? { title } : {}) });
    const session = this.requireSession(swarmId);
    const reason = String(input.reason ?? '').trim();
    if (reason) this.hostPost(session, `[start] 协调者判断需要${mode === 'teamwork' ? '先出蓝图的团队' : '团队并行'}：${reason.slice(0, 400)}`);
    return { swarmId, mode: session.mode, phase: session.phase };
  }

  /**
   * The person's own words behind a chat confirmation: the coordinator's running turn must have been
   * started by the person's message after `since`. Returns an excerpt for the audit post.
   */
  requirePersonConfirmation(session: SwarmSession, since: string | null | undefined, what: string): string {
    const sessionId = session.coordinatorSessionId;
    const turn = sessionId ? this.deps.coordinatorTurn?.(sessionId) : null;
    if (!turn || turn.origin !== 'person' || (since && turn.startedAt <= Date.parse(since))) {
      throw new OrchestrationError(
        'operation_rejected',
        `${what}需要人的确认：只有人在主对话里亲自发来的、晚于该请求的消息这一轮才算数。请先把要点讲给人，等人回复后再调用。`,
        { reason: 'person_turn_required' },
      );
    }
    const text = turn.prompt.replace(/\s+/g, ' ').trim();
    return text.length > 120 ? `${text.slice(0, 119)}…` : text;
  }

  /** `swarm(action="approve_plan")`: the person approved the blueprint in the main conversation. */
  approvePlanFromChat(swarmIdValue: string): SwarmSession {
    const session = this.requireSession(swarmIdValue);
    if (!session.plan || session.plan.approvedAt) throw new OrchestrationError('operation_rejected', '没有待确认的蓝图。');
    const words = this.requirePersonConfirmation(session, session.plan.proposedAt, '启动团队');
    return this.approvePlan(swarmIdValue, session.plan.proposedAt, { chatWords: words });
  }

  /** `swarm(action="grant")`: a one-time grant the person approved in the main conversation. */
  grantFromChat(swarmIdValue: string, name: string, requestId: string): { granted: string } {
    const session = this.requireSession(swarmIdValue);
    const member = this.requireMember(swarmIdValue, name);
    const request = member.grantRequests?.find((r) => r.id === requestId);
    if (!request) throw new OrchestrationError('not_found', `@${member.name} 没有编号为 ${requestId} 的权限请求。`);
    const words = this.requirePersonConfirmation(session, request.at, '放行权限');
    return this.grantRequest(session, member, request, `人在主对话中同意（「${words}」）`);
  }

  /**
   * The shared half of approving a grant request: refuses a read-only tier, stores the hashed key
   * (legacy plaintext keys from older snapshots are hashed here so the next identical request still
   * matches), drops the request and wakes the member with how the person approved.
   */
  private grantRequest(session: SwarmSession, member: SwarmMember, request: SwarmGrantRequest & { key: string }, how: string): { granted: string } {
    if (memberTier(session, member) === 'read-only') {
      throw new OrchestrationError('operation_rejected', '主对话是只读权限，不能再放行写入操作。');
    }
    const key = request.key.startsWith('sha256:') ? request.key : `sha256:${createHash('sha256').update(request.key).digest('hex')}`;
    this.store.runMutation(() => {
      member.grants = [...new Set([...(member.grants ?? []), key])].slice(-10);
      member.grantRequests = (member.grantRequests ?? []).filter((r) => r.id !== request.id);
    });
    this.hostPost(session, `@${member.name} [permission granted] ${how}放行一次：${request.summary}。可以重试这一步。`, { wake: [member.name] });
    return { granted: request.summary };
  }

  /** The person answers a member's grant request from the panel; no chat confirmation is needed. */
  respondGrantRequest(swarmIdValue: string, memberId: string, requestId: string, allow: boolean, reason?: string): { granted: string } | { declined: string } {
    const session = this.requireSession(swarmIdValue);
    const member = this.store.listMembers(session.id).find((m) => m.id === memberId && m.state !== 'killed');
    if (!member) throw new OrchestrationError('not_found', `成员 ${memberId} 不存在或已结束。`);
    const request = member.grantRequests?.find((r) => r.id === requestId);
    if (!request) throw new OrchestrationError('not_found', `@${member.name} 没有编号为 ${requestId} 的权限请求。`);
    if (allow) return this.grantRequest(session, member, request, '人在界面上');
    this.store.runMutation(() => {
      member.grantRequests = (member.grantRequests ?? []).filter((r) => r.id !== requestId);
    });
    this.hostPost(session, `@coordinator [permission declined] 人拒绝放行 @${member.name}：${request.summary}${reason ? `（${reason}）` : ''}`);
    return { declined: request.summary };
  }

  // Lookups --------------------------------------------------------------------------------------

  requireSession(id: string): SwarmSession {
    const session = this.store.getSession(id);
    if (!session) throw new OrchestrationError('not_found', `Swarm ${id} 不存在。`);
    return session;
  }

  requireMember(swarmIdValue: string, name: string): SwarmMember {
    const member = this.store.findMember(swarmIdValue, String(name ?? '').trim().toLowerCase());
    if (!member) throw new OrchestrationError('not_found', `成员 @${name} 不存在或已结束。`);
    return member;
  }

  /** True while a process of this member may still write: registered, or a host stop in flight (I1/I4). */
  hasLiveWriter(memberId: string): boolean {
    const member = this.store.getMember(memberId);
    return member?.remoteTaskId ? !remoteExited(this.deps.remote, member) : this.runtime.hasLiveWriter(memberId);
  }

  /** The member's registered process is the single writer of its worktree (not stopping, no host Git hold). */
  isCurrentWriter(memberId: string): boolean {
    const rt = this.runtime.get(memberId);
    return Boolean(rt && !rt.stopping && !this.gitHeld.has(memberId));
  }

  isMemberBusy(member: SwarmMember): boolean {
    return this.liveState(member) === 'working' || this.gitHeld.has(member.id);
  }

  /**
   * Runs a host Git step on an idle member's worktree while holding it: wakes that arrive meanwhile
   * queue and are delivered once the step ends, so a turn never writes the tree the host is
   * rewriting (I1). The idle check and the claim are one synchronous step.
   */
  async holdMemberWorktree<T>(member: SwarmMember, fn: () => Promise<T>): Promise<T> {
    if (this.isMemberBusy(member)) {
      throw new OrchestrationError('operation_rejected', `@${member.name} 正在工作中；等它本轮结束（回到 waiting）再同步或落盘（单写者，I1）。`, { reason: 'member_busy' });
    }
    this.gitHeld.add(member.id);
    try {
      return await fn();
    } finally {
      this.gitHeld.delete(member.id);
      this.pump(member.id);
    }
  }

  // Sessions -------------------------------------------------------------------------------------

  /** Prepare without publishing so the host can stage nested ownership, task and posts together. */
  async prepareSwarm(input: {
    title: string; objective: string; repoPath: string; targetBranch?: string; mode?: 'swarm' | 'teamwork';
    coordinatorSessionId?: string | null;
    memberCeiling?: PermissionCeiling;
  }): Promise<SwarmSession> {
    let inspected = await inspectGitRepo(input.repoPath);
    if (inspected.ok && (!inspected.isGitRepo || !inspected.head) && await this.deps.prepareRepository?.(input.repoPath)) {
      inspected = await inspectGitRepo(input.repoPath);
    }
    if (!inspected.ok || !inspected.isGitRepo || !inspected.rootPath || !inspected.head) {
      throw new OrchestrationError('invalid_argument', `${input.repoPath} 不是带提交的 Git 仓库。`);
    }
    const targetBranch = input.targetBranch?.trim() || inspected.branch;
    if (!targetBranch) throw new OrchestrationError('invalid_argument', '主仓处于分离 HEAD，请指定 targetBranch。');
    const at = this.iso();
    const session: SwarmSession = {
      id: swarmId('sw'),
      mode: input.mode ?? 'swarm',
      // `/teamwork` scopes first: no member starts until the person approves the blueprint.
      phase: input.mode === 'teamwork' ? 'scoping' : 'executing',
      title: input.title.trim().slice(0, 120) || 'Swarm',
      objective: input.objective.trim().slice(0, 4_000),
      repoRootPath: inspected.rootPath,
      targetBranch,
      channels: [{ name: SWARM_MAIN_CHANNEL, topic: 'Team board', createdBy: 'host', archived: false, createdAt: at }],
      peerWakeCounts: {},
      budget: { maxTurnsWarning: this.deps.maxTurnsWarning ?? DEFAULT_MAX_TURNS_WARNING, totalTurns: 0, startedAt: at, warnedAt: null },
      nextSeq: 1,
      coordinatorSessionId: input.coordinatorSessionId ?? null,
      coordinatorSeenSeq: 0,
      ...(input.memberCeiling ? { memberCeiling: structuredClone(input.memberCeiling) } : {}),
      // New Swarms start from the new-project delivery default; records without the field stay keep-changes.
      gitDeliveryConfig: newProjectGitDeliveryConfig(),
      gitDeliveryGoal: null,
      gitIntegration: null,
      plan: null,
      createdAt: at,
      updatedAt: at,
      hostId: 'local',
    };
    return session;
  }

  async createSwarm(input: Parameters<SwarmService['prepareSwarm']>[0]): Promise<SwarmSession> {
    const session = await this.prepareSwarm(input);
    this.store.insertSession(session);
    await this.store.flushDurable();
    this.changed(session.id, 'swarm:created');
    return session;
  }

  status(swarmIdValue: string): Record<string, unknown> {
    const session = this.requireSession(swarmIdValue);
    return {
      id: session.id,
      remoteDevices: this.deps.remote?.listDevices?.() ?? { devices: [] },
      title: session.title,
      phase: session.phase,
      mode: session.mode,
      objective: session.objective,
      plan: session.plan ?? null,
      targetBranch: session.targetBranch,
      memberCeiling: session.memberCeiling ?? { policy: 'workspace-write', network: false },
      budget: session.budget,
      lastSeq: session.nextSeq - 1,
      members: this.store.listMembers(session.id).filter((m) => m.state !== 'killed').map((m) => ({
        name: m.name,
        roleKind: m.roleKind,
        state: this.liveState(m),
        cli: m.cliId,
        model: m.model,
        readOnly: m.readOnly,
        policy: effectiveMemberPolicy(session, m),
        tier: memberTier(session, m),
        workspace: m.workspaceMode,
        worktreePath: m.worktreePath,
        channels: m.channels,
        pendingWakes: m.pendingWakeSeqs.length,
        turnCount: m.turnCount,
        lastOutcomeUnknown: m.lastOutcomeUnknown,
        lastError: m.lastError,
        remoteDelivery: m.remoteTaskId && !m.remotePermissionRevoked ? verifiedRemote(this.deps.remote, m)?.status(m.remoteTaskId) : undefined,
        remoteStatus: m.remoteTaskId ? verifiedRemote(this.deps.remote, m)?.status(m.remoteTaskId).status : undefined,
        lastTurnText: m.remoteTaskId ? verifiedRemote(this.deps.remote, m)?.status(m.remoteTaskId).text?.slice(-400) ?? null
          : m.lastTurnText ? tail(m.lastTurnText, 400) : null,
      })),
    };
  }

  /** The live state the person sees: a member whose turn is being delivered already counts as working. */
  liveState(member: SwarmMember): SwarmMember['state'] {
    if (member.state !== 'killed' && (member.remoteDeviceId || member.remoteTaskId)) {
      if (this.placing.has(member.id) || this.supplements.has(member.id)) return 'working';
      const state = verifiedRemote(this.deps.remote, member)?.status(member.remoteTaskId!);
      if (!state?.status) return remoteSettled(this.deps.remote, member) ? 'stopped' : 'working';
      if (deliveryIncomplete(state) ||
          (state.receiptKey && !member.remotePermissionRevoked && !member.remoteReceiptKeys?.includes(state.receiptKey))) return 'working';
      if (state.status === 'snapshot-ready' && !member.remotePermissionRevoked && !state.stopRequested &&
          state.phase === 'imported' && state.receiptKey) return 'waiting';
      return remoteExited(this.deps.remote, member) ? 'stopped' : 'working';
    }
    return this.delivering.has(member.id) && member.state !== 'working' && member.state !== 'killed' ? 'working' : member.state;
  }

  private readonly supplements = new Map<string, number>();
  private readonly placing = new Map<string, SwarmMember>();

  isPlacingRemote(id: string): boolean {
    return this.placing.has(id);
  }

  remoteRevoked(id: string) {
    return (this.placing.get(id) ?? this.store.getMember(id))?.remotePermissionRevoked === true;
  }

  private readonly remoteMemberStates = new Map<string, string>();

  refreshRemoteMembers(): void {
    if (!this.deps.remote) return;
    const present = new Set<string>();
    for (const session of this.store.listSessions()) {
      let changed = false;
      for (const member of this.store.listMembers(session.id)) {
        if (this.placing.has(member.id)) continue;
        if (member.remoteDeviceId && (!member.remoteTaskId || !member.remoteAttemptId)) {
          const id = this.deps.remote.findDispatch?.(member.id, member.remoteDeviceId, member.remoteOrigin);
          if (!id || (member.remoteTaskId && member.remoteTaskId !== id)) continue;
          const attempt = this.deps.remote.attempt(member.id, member.remoteDeviceId, member.remoteOrigin, id);
          if (!attempt) continue;
          this.store.runMutation(() => {
            member.remoteTaskId = id;
            member.remoteAttemptId = attempt;
            member.lastError = null;
          });
        }
        if (!member.remoteTaskId) continue;
        if (!verifiedRemote(this.deps.remote, member)) continue;
        present.add(member.id);
        const remote = this.deps.remote.status(member.remoteTaskId);
        const proof = newLifecycleReceipt(member, remote);
        if (proof && !this.store.isReadOnly()) {
          this.store.runMutation(() => { member.remoteReceiptKeys = [...member.remoteReceiptKeys ?? [], proof]; });
        }
        if (member.state === 'killed') continue;
        if (member.remotePermissionRevoked && remote.status && !remote.stopRequested && !remoteExited(this.deps.remote, member)) {
          void this.deps.remote.operate(member.remoteTaskId, 'stop').catch(error => console.warn('[swarm] Remote stop failed', error));
        }
        const state = JSON.stringify(remote);
        if (remote.status && !this.store.isReadOnly()) {
          const error = remote.error ?? null;
          if (member.lastError !== error) this.store.runMutation(() => { member.lastError = error; });
          if (session.phase !== 'completed' && !member.remotePermissionRevoked && remote.receiptKey &&
              !member.remoteReceiptKeys?.includes(remote.receiptKey)) {
            const key = remote.receiptKey;
            const result = remote.resultBranch ? ['审查分支', remote.resultBranch, remote.resultOid, remote.review].join(' ') :
              remote.error ?? '远端任务已结束。';
            const text = ['@coordinator ' + member.name + ' 的远端回执', result, remote.text]
              .filter(Boolean).join('\n');
            this.store.runMutation(() => {
              member.remoteReceiptKeys = [...member.remoteReceiptKeys ?? [], key];
              this.hostPost(session, text, { coordinatorOnly: true });
            });
          }
        }
        if (this.remoteMemberStates.get(member.id) === state) continue;
        this.remoteMemberStates.set(member.id, state);
        changed = true;
      }
      if (changed) this.changed(session.id, 'member:remote-status');
    }
    for (const id of this.remoteMemberStates.keys()) {
      if (!present.has(id)) this.remoteMemberStates.delete(id);
    }
  }

  /** Close only a quiescent team. Completion never kills a turn or removes a worktree. */
  tryComplete(swarmIdValue: string): boolean {
    const session = this.requireSession(swarmIdValue);
    if (session.phase === 'completed') return true;
    if (this.disposed || !this.store.canDispatch(session.id) || this.adding.has(session.id)) return false;
    const members = this.store.listMembers(session.id).filter(m => m.state !== 'killed');
    // Closing makes queued coordinator wakes stale. Keep the team until the receipt is seen.
    if (session.coordinatorSessionId && members.some(m => m.remoteDeviceId) &&
        pendingCoordinatorPosts(this, session.id).some(post => post.from === 'host')) return false;
    if (members.some(m => this.isMemberBusy(m) || this.steering.has(m.id) || m.pendingWakeSeqs.length ||
        m.lastOutcomeUnknown || m.gitPendingAction || m.integrationId)) return false;
    this.store.runMutation(() => {
      session.phase = 'completed';
      session.updatedAt = this.iso();
      for (const member of members) {
        member.state = 'stopped';
        member.grants = [];
        member.grantRequests = [];
        member.updatedAt = session.updatedAt;
      }
    });
    // Let the enclosing task/board mutation commit first. The writer fence remains
    // in place until the OS confirms each idle process has exited.
    if (members.length) setImmediate(() => {
      if (this.disposed || this.store.getSession(session.id)?.phase !== 'completed') return;
      void this.store.flushDurable().then(() => Promise.all(members.map(m => {
        if (!m.remoteDeviceId) return this.stopRuntime(m.id);
        if (m.remoteTaskId && this.liveState(m) === 'waiting') {
          return verifiedRemote(this.deps.remote, m)?.operate(m.remoteTaskId, 'stop');
        }
      })))
        .catch(error => console.warn('[swarm] completed team stop failed:', error));
    });
    this.changed(session.id, 'swarm:completed');
    return true;
  }

  private requireActiveSession(id: string): SwarmSession {
    const session = this.requireSession(id);
    if (session.phase === 'completed') throw new OrchestrationError('operation_rejected', '团队已完成，请启动新团队。');
    return session;
  }

  /** Binds the person's main conversation as this Swarm's coordinator. */
  bindCoordinatorSession(swarmIdValue: string, sessionId: string | null): void {
    const session = this.requireSession(swarmIdValue);
    this.store.runMutation(() => {
      session.coordinatorSessionId = sessionId;
      session.updatedAt = this.iso();
    });
    this.changed(session.id, 'swarm:coordinator');
  }

  /**
   * Follows the coordinator conversation's tier and network. Members pick it up at their next turn
   * (a process started under the old tier is relaunched on the same conversation first).
   */
  setMemberCeiling(swarmIdValue: string, ceiling: PermissionCeiling): boolean {
    const session = this.store.getSession(swarmIdValue);
    const current = session?.memberCeiling;
    if (!session || this.store.isReadOnly() || (current && sameCeiling(current, ceiling) && (current.permission !== undefined || ceiling.permission === undefined))) return false;
    this.store.runMutation(() => {
      for (const member of this.store.listMembers(session.id)) {
        if (member.swarmId === session.id && (member.remoteDeviceId || member.remoteTaskId) &&
            workerCeilingLowered(current, ceiling, member)) member.remotePermissionRevoked = true;
      }
      session.memberCeiling = structuredClone(ceiling);
      session.updatedAt = this.iso();
      if (memberTier(session, { readOnly: false }) === 'read-only') {
        for (const member of this.store.listMembers(session.id)) {
          member.grants = [];
          member.grantRequests = [];
        }
      }
    });
    this.changed(session.id, 'swarm:ceiling');
    this.refreshRemoteMembers();
    if (memberTier(session, { readOnly: false }) !== 'read-only') {
      for (const member of this.store.listMembers(session.id)) {
        if (member.state !== 'killed' && member.state !== 'working' && member.pendingWakeSeqs.length > 0) {
          this.pump(member.id);
        }
      }
    }
    return true;
  }

  /** Records that the coordinator conversation has seen the board up to `seq`. */
  markCoordinatorSeen(swarmIdValue: string, seq: number): void {
    const session = this.store.getSession(swarmIdValue);
    if (!session || (session.coordinatorSeenSeq ?? 0) >= seq) return;
    this.store.runMutation(() => { session.coordinatorSeenSeq = seq; });
    this.changed(session.id, 'board:seen');
  }

  /**
   * `swarm(action="plan")`: the coordinator's lightweight plan. In `/teamwork` scoping it is the
   * blueprint awaiting the person's approval; a new proposal replaces an unapproved one.
   */
  setPlan(caller: SwarmCaller, input: Record<string, unknown>): SwarmPlan {
    const session = this.requireActiveSession(caller.swarmId);
    const summary = String(input.summary ?? '').trim().slice(0, 4_000);
    const threads = (Array.isArray(input.threads) ? input.threads : []).slice(0, MAX_PLAN_ITEMS).flatMap((raw) => {
      const item = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const title = String(item.title ?? '').trim().slice(0, 120);
      const members = planList(item.members).map((name) => name.replace(/^@/, '').toLowerCase()).filter((name) => SWARM_NAME_PATTERN.test(name));
      return title ? [{ title, members }] : [];
    });
    if (!summary && threads.length === 0) throw new OrchestrationError('invalid_argument', 'plan 需要 summary 或 threads。');
    const previous = session.plan;
    const plan: SwarmPlan = {
      summary, threads,
      inScope: planList(input.inScope), outOfScope: planList(input.outOfScope), acceptanceChecks: planList(input.acceptanceChecks),
      proposedAt: this.iso(),
      // Once approved, the coordinator may refine Threads during execution without a new approval.
      approvedAt: previous?.approvedAt ?? null,
      approvedBy: previous?.approvedBy ?? null,
    };
    this.store.runMutation(() => {
      session.plan = plan;
      session.updatedAt = plan.proposedAt;
    });
    if (session.phase === 'scoping') {
      this.hostPost(session, `[blueprint] 协调者提交了团队蓝图（${threads.length} 个工作组），等待人确认：点「启动团队」，或在主对话里直接回复确认。`);
    }
    this.changed(session.id, 'swarm:plan');
    return plan;
  }

  /** The person's approval of a `/teamwork` blueprint: the Swarm leaves scoping and may add members. */
  approvePlan(swarmIdValue: string, proposedAt: string, via: { chatWords?: string } = {}): SwarmSession {
    const session = this.requireSession(swarmIdValue);
    const plan = session.plan;
    if (!plan || plan.proposedAt !== proposedAt) {
      throw new OrchestrationError('operation_rejected', '蓝图已被协调者更新，请查看最新版本后再确认。');
    }
    if (session.phase !== 'scoping') return session;
    this.store.runMutation(() => {
      plan.approvedAt = this.iso();
      plan.approvedBy = 'person';
      session.phase = 'executing';
      session.updatedAt = plan.approvedAt;
    });
    // Approved in chat the coordinator is already in that turn; from the card it must be woken.
    this.hostPost(session, via.chatWords
      ? `[blueprint approved] 人在主对话中确认了团队蓝图（「${via.chatWords}」），可以按工作组 swarm(action="add") 拉起成员开工。`
      : '@coordinator [blueprint approved] 人已确认团队蓝图，可以按工作组 swarm(action="add") 拉起成员开工。');
    this.changed(session.id, 'swarm:plan-approved');
    return session;
  }

  // Members --------------------------------------------------------------------------------------

  private ensureChannels(session: SwarmSession, names: readonly string[], createdBy: string): string[] {
    const clean = [...new Set(names.map((n) => String(n).trim().toLowerCase().replace(/^#/, '')).filter(Boolean))];
    for (const name of clean) {
      if (!SWARM_NAME_PATTERN.test(name)) throw new OrchestrationError('invalid_argument', `频道名无效：${name}`);
      if (!session.channels.some((c) => c.name === name)) {
        const channel: SwarmChannel = { name, topic: '', createdBy, archived: false, createdAt: this.iso() };
        session.channels.push(channel);
      }
    }
    return clean.filter((n) => n !== SWARM_MAIN_CHANNEL);
  }

  /** `swarm(action="add")`: a persistent named member that lives until `kill`, briefed on the board. */
  async addMember(caller: SwarmCaller, input: AddMemberInput): Promise<SwarmMember> {
    return (await this.addMemberWithNotes(caller, input)).member;
  }

  /** `addMember` plus what the coordinator should know about the model it really got. */
  async addMemberWithNotes(caller: SwarmCaller, input: AddMemberInput): Promise<AddedMember> {
    const session = this.requireActiveSession(caller.swarmId);
    this.adding.set(session.id, (this.adding.get(session.id) ?? 0) + 1);
    try {
      return await this.addMemberHeld(caller, input, session);
    } finally {
      const remaining = this.adding.get(session.id)! - 1;
      if (remaining) this.adding.set(session.id, remaining);
      else {
        this.adding.delete(session.id);
        if (!this.store.listMembers(session.id).some(m => m.state !== 'killed')) this.changed(session.id, 'swarm:idle');
      }
    }
  }

  memberModelGuidance(swarmIdValue: string): string {
    return this.deps.memberModelGuidance?.(swarmIdValue) ?? '';
  }

  /** The CLI, model and effort of a new member: the person's choices, then the coordinator's. */
  private chooseModel(swarmIdValue: string, input: Pick<AddMemberInput, 'cli' | 'model' | 'effort' | 'remoteDeviceId'>, policy: AgentSessionPolicy): ResolvedAgentModel {
    const request = { cliId: input.cli?.trim() || null, model: input.model?.trim() || null, effort: input.effort?.trim() || null };
    const refuse = (cliId: string) => input.remoteDeviceId
      ? (cliId === 'codex' ? null : '远端仅支持隔离的 Codex。')
      : this.cliProblem(cliId, policy);
    const chosen = this.deps.memberModel?.(swarmIdValue, request, refuse) ?? { ...request, cliId: request.cliId ?? '', notes: [] };
    if (!chosen.cliId) throw new OrchestrationError('invalid_argument', 'add 需要 cli。');
    const problem = refuse(chosen.cliId);
    if (problem) throw new OrchestrationError('invalid_argument', problem);
    return chosen;
  }

  private cliProblem(cliId: string, policy: AgentSessionPolicy): string | null {
    return headlessWorkerSupportError(cliId, policy)?.message ?? (this.availableClis().includes(cliId) ? null : `本机未安装或未启用 ${cliId}。`);
  }

  private announceFallback(session: SwarmSession, name: string, chosen: ResolvedAgentModel): void {
    if (chosen.limitedCli) this.hostPost(session, `[备用配置] @${name}：${chosen.notes[0]}`);
  }

  private async addMemberHeld(caller: SwarmCaller, input: AddMemberInput, session: SwarmSession): Promise<AddedMember> {
    if (!this.store.canDispatch(session.id)) throw new OrchestrationError('operation_rejected', '团队所属工作流已归档或不可写。');
    if (session.phase === 'scoping') {
      throw new OrchestrationError('operation_rejected', '/teamwork 仍在蓝图阶段：先用 swarm(action="plan") 提交蓝图，等人确认后再 add 成员。', { reason: 'blueprint_pending' });
    }
    const name = String(input.name ?? '').trim().toLowerCase();
    if (!SWARM_NAME_PATTERN.test(name) || SWARM_RESERVED_NAMES.has(name)) {
      throw new OrchestrationError('invalid_argument', `成员名无效或被保留：${input.name}`);
    }
    if (this.store.findMember(session.id, name)) throw new OrchestrationError('invalid_argument', `已有成员 @${name}。`);
    const brief = String(input.brief ?? '').trim();
    if (!brief) throw new OrchestrationError('invalid_argument', 'add 需要 brief。');
    const readOnly = input.readOnly === true;
    if (!readOnly && memberTier(session, { readOnly: false }) === 'read-only') {
      throw new OrchestrationError('operation_rejected', '主对话是只读权限，这个 Swarm 只能添加只读成员（readOnly=true）。');
    }
    if (input.policy !== undefined && !['read-only', 'workspace-write', 'full-auto'].includes(input.policy)) {
      throw new OrchestrationError('invalid_argument', `未知的权限档位：${String(input.policy)}`);
    }
    if (input.policy === 'read-only' && !readOnly) {
      throw new OrchestrationError('invalid_argument', '只读档位请用 readOnly=true 添加成员。');
    }
    if (input.remoteDeviceId !== undefined && input.workspace === 'integration') {
      throw new OrchestrationError('invalid_argument', '不能在远端执行本机整合任务。');
    }
    if (input.workspace === 'integration') return this.addIntegrationMember(caller, session, { name, brief, readOnly, input });
    const workspaceMode = input.workspace ?? (readOnly ? 'inherit' : 'worktree');
    if (!readOnly && workspaceMode !== 'worktree') {
      throw new OrchestrationError('invalid_argument', '可写成员必须使用独立 worktree（单写者，I1）。');
    }
    const remoteDeviceId = input.remoteDeviceId?.trim();
    if (input.remoteDeviceId !== undefined && !remoteDeviceId) throw new OrchestrationError('invalid_argument', '远端设备 ID 无效。');
    if (remoteDeviceId && !this.deps.remote) throw new OrchestrationError('invalid_argument', '跨设备派发不可用。');
    const chosen = this.chooseModel(session.id, input, readOnly ? 'read-only' : 'workspace-write');
    const { cliId } = chosen;
    if (remoteDeviceId && cliId !== 'codex') throw new OrchestrationError('invalid_argument', '远端仅支持隔离的 Codex。');

    const memberId = swarmId('swm');
    let cwd = session.repoRootPath;
    let worktree: { worktreePath: string | null; branch: string | null; baseCommit: string | null; ownsBranch: boolean } = {
      worktreePath: null, branch: null, baseCommit: null, ownsBranch: false,
    };
    let gitBaseline: SwarmMember['gitBaseline'] = null;
    if (!remoteDeviceId && workspaceMode === 'worktree') {
      const placed = await prepareWorkerWorktreePlacement({
        baseCwd: session.repoRootPath,
        taskId: memberId,
        name: `swarm-${name}`,
        worktree: true,
        baseBranch: session.targetBranch,
      });
      if (!placed.worktreePath) throw new OrchestrationError('worktree_failed', '无法为成员创建 worktree。');
      cwd = placed.worktreePath;
      worktree = { worktreePath: placed.worktreePath, branch: placed.branch, baseCommit: placed.baseCommit, ownsBranch: placed.ownsBranch };
      // Taken before the member's first turn so GitCommit can tell its edits from setup.
      gitBaseline = await captureMemberBaseline(placed.worktreePath);
    } else if (!remoteDeviceId && input.inheritFrom) {
      const source = this.requireMember(session.id, input.inheritFrom);
      if (!source.worktreePath) throw new OrchestrationError('invalid_argument', `@${source.name} 没有独立 worktree 可继承。`);
      cwd = source.worktreePath;
    }

    const at = this.iso();
    const member: SwarmMember = {
      id: memberId, swarmId: session.id, name, roleKind: 'member', state: 'waiting', cliId,
      ...(remoteDeviceId ? { remoteDeviceId, remoteOrigin: this.deps.remote?.origin() } : {}),
      model: chosen.model, effort: chosen.effort,
      readOnly, ...(!readOnly && input.policy ? { policyCap: input.policy } : {}), workspaceMode, cwd, ...worktree,
      ...(gitBaseline ? { gitBaseline } : {}), channels: [], brief,
      // A member joining mid-Swarm starts from its brief, not the history before it.
      providerSessionId: null, lastSeenSeq: session.nextSeq - 1, pendingWakeSeqs: [], lastOutcomeUnknown: false, lastError: null,
      lastTurnText: null, turnCount: 0, postsThisTurn: 0, createdAt: at, updatedAt: at, killedAt: null,
    };
    this.store.runMutation(() => {
      member.channels = this.ensureChannels(session, input.channels ?? [], caller.name);
      this.store.insertMember(member);
    });
    if (remoteDeviceId && this.deps.remote) {
      const tier = memberTier(session, member);
      this.placing.set(memberId, member);
      try {
        await this.store.flushDurable();
        const remoteTaskId = await this.deps.remote.dispatch({ memberId, deviceId: remoteDeviceId, origin: member.remoteOrigin,
          cwd: session.repoRootPath, cli: cliId, name, model: member.model, effort: member.effort,
          brief: brief + '\n\nYou are working in an isolated worktree on a remote device. ' +
            'Reply directly with a plain-text summary of your changes and checks. ' +
            'Do not run aha or aha.cmd or try to post to the origin device’s board. The origin host posts your receipt. ' +
            'Use local files only. Never use SpaceDoc, connectors or external publishing, including on follow-ups.',
          permission: {
            permissionMode: tier === 'autonomous' ? 'auto' : tier === 'accept-edits' ? 'accept-edits' : 'ask',
            readOnly: tier === 'read-only',
          },
        });
        const remoteAttemptId = this.deps.remote.attempt(memberId, remoteDeviceId, member.remoteOrigin, remoteTaskId);
        this.store.runMutation(() => {
          member.remoteTaskId = remoteTaskId;
          member.remoteAttemptId = remoteAttemptId;
        });
        await this.store.flushDurable();
      } catch (error) {
        this.store.runMutation(() => {
          member.lastError = error instanceof Error ? error.message : String(error);
          member.state = 'stopped';
        });
        await this.store.flushDurable();
        throw error;
      } finally {
        this.placing.delete(memberId);
      }
    }
    if (!member.remoteTaskId) this.postMessage(caller, { text: `@${name} ${brief}`, channel: member.channels[0] ?? SWARM_MAIN_CHANNEL });
    if (member.remoteTaskId) this.refreshRemoteMembers();
    this.announceFallback(session, name, chosen);
    if (cliId === 'antigravity' && !readOnly) {
      this.hostPost(session, `[风险提示] @${name} 使用 Antigravity：它在任何权限模式下都可能不经询问写入自己工作树以外的文件。Git 提交和推送仍会被拦截，写入主检出会在回合结束后被审计标记，但写入其他工作树无法发现。需要严格隔离时请改用 Codex 或 Claude。`);
    }
    this.changed(session.id, 'member:added');
    return { member, modelNotes: chosen.notes };
  }

  /**
   * `swarm(action="add", workspace="integration")` (ADR D7.1): a temporary writer whose directory is
   * the coordinator's integration worktree. It resolves one conflicted merge under the usual worktree
   * boundary (host-owned Git subcommands stay blocked), never commits or pushes, and must be killed
   * (OS exit confirmed) before GitMerge continue / abort / finalize. One at a time per integration.
   */
  private async addIntegrationMember(
    caller: SwarmCaller, session: SwarmSession, opts: { name: string; brief: string; readOnly: boolean; input: AddMemberInput },
  ): Promise<AddedMember> {
    if (caller.role !== 'coordinator') throw new OrchestrationError('operation_rejected', '只有协调者能添加临时整合成员。', { reason: 'permission_denied' });
    if (opts.readOnly) throw new OrchestrationError('invalid_argument', '临时整合成员必须可写。');
    const record = this.git.integration(session);
    if (!record?.worktreePath) throw new OrchestrationError('operation_rejected', '还没有整合工作树：先 GitMerge(action="prepare")。', { reason: 'no_integration' });
    if (record.paused || record.takenOverByPerson) throw new OrchestrationError('operation_rejected', '整合已暂停或被人接管，不能添加整合成员。', { reason: 'integration_paused' });
    if (this.git.integrationWritersLive(session.id, record.id)) {
      throw new OrchestrationError('operation_rejected', '这个整合已有一个临时整合成员；先 kill 它再添加新的。', { reason: 'integration_writer_exists' });
    }
    if (memberTier(session, { readOnly: false }) === 'read-only') throw new OrchestrationError('operation_rejected', '主对话是只读权限，不能添加可写的整合成员。');
    const chosen = this.chooseModel(session.id, opts.input, 'workspace-write');
    const { cliId, model, effort } = chosen;
    if (opts.input.policy !== undefined && !['workspace-write', 'full-auto'].includes(opts.input.policy)) {
      throw new OrchestrationError('invalid_argument', `未知的权限档位：${String(opts.input.policy)}`);
    }
    const at = this.iso();
    const member: SwarmMember = {
      id: swarmId('swm'), swarmId: session.id, name: opts.name, roleKind: 'member', state: 'waiting', cliId,
      model, effort, readOnly: false,
      ...(opts.input.policy ? { policyCap: opts.input.policy } : {}), workspaceMode: 'worktree', cwd: record.worktreePath,
      worktreePath: record.worktreePath, branch: record.integrationBranch, ownsBranch: false, baseCommit: record.headOid,
      integrationId: record.id, channels: [], brief: opts.brief,
      providerSessionId: null, lastSeenSeq: session.nextSeq - 1, pendingWakeSeqs: [], lastOutcomeUnknown: false, lastError: null,
      lastTurnText: null, turnCount: 0, postsThisTurn: 0, createdAt: at, updatedAt: at, killedAt: null,
    };
    this.store.runMutation(() => {
      member.channels = this.ensureChannels(session, opts.input.channels ?? [], caller.name);
      this.store.insertMember(member);
    });
    this.postMessage(caller, {
      text: `@${opts.name} [integration] 你在整合工作树 ${record.integrationBranch} 里解决冲突：只编辑冲突文件，不要提交或推送；完成后在板上回报，协调者会 kill 你再继续合并。\n${opts.brief}`,
      channel: member.channels[0] ?? SWARM_MAIN_CHANNEL,
    });
    this.announceFallback(session, opts.name, chosen);
    this.changed(session.id, 'member:added');
    return { member, modelNotes: chosen.notes };
  }

  /**
   * Whether the member occupies an admission slot: a delivery or a working turn, unless it is parked
   * on the person (`onMemberRequest` pending, or answered and waiting for its slot back). A parked
   * member keeps its process and writer fence (A2).
   */
  private memberHoldsSlot(memberId: string): boolean {
    const rt = this.runtime.get(memberId);
    if (rt && (rt.pendingRequests > 0 || rt.resuming)) return false;
    return this.delivering.has(memberId) || this.store.getMember(memberId)?.state === 'working';
  }

  /** Whether the member is parked on the person (its running slot released). */
  isMemberParked(memberId: string): boolean {
    const rt = this.runtime.get(memberId);
    return Boolean(rt && (rt.pendingRequests > 0 || rt.resuming));
  }

  /** Whether the member could start a queued turn right now (admission asks before holding others back for it). */
  private mayDeliver(memberId: string): boolean {
    const member = this.store.getMember(memberId);
    if (this.disposed || !member || this.gitHeld.has(memberId) || this.steering.has(memberId)) return false;
    if (member.lastOutcomeUnknown || member.state === 'killed' || member.state === 'working' || member.pendingWakeSeqs.length === 0) return false;
    const session = this.store.getSession(member.swarmId);
    return Boolean(session && session.phase !== 'completed' && this.store.canDispatch(session.id) && !this.git.integrationHalt(session, member));
  }

  /**
   * Posts `@coordinator [stalled]` once for each running turn that produced nothing for `limitMs`.
   * A member waiting for the host to answer a request is not stalled. Never stops the turn.
   */
  sweepStalled(limitMs: number): string[] {
    const found: string[] = [];
    const live = new Set<string>();
    for (const [memberId, rt] of this.runtime.entries()) {
      const turnKey = rt.turnKey;
      if (!turnKey) continue;
      live.add(turnKey);
      if (!(limitMs > 0) || rt.stopping || this.stalled.has(turnKey)) continue;
      if (rt.pendingRequests > 0 || rt.resuming) {
        rt.lastActivity = this.now();
        continue;
      }
      const idleMs = this.now() - rt.lastActivity;
      const member = this.store.getMember(memberId);
      const session = member ? this.store.getSession(member.swarmId) : undefined;
      if (idleMs < limitMs || !member || !session || member.state !== 'working' || this.store.isReadOnly()) continue;
      this.stalled.add(turnKey);
      found.push(member.name);
      this.hostPost(session, `@coordinator [stalled] @${member.name} 的回合已 ${Math.round(idleMs / 60_000)} 分钟没有任何输出，宿主没有中断它。先看它的时间线；确实卡住再 kill 或换一个成员接手。`);
    }
    for (const key of this.stalled) if (!live.has(key)) this.stalled.delete(key);
    this.admission.poke();
    return found;
  }

  /** `swarm(action="kill")`: ends the member for good; its worktree goes unless it still holds unmerged work. */
  async killMember(swarmIdValue: string, name: string, opts: { force?: boolean } = {}): Promise<void> {
    const member = this.requireMember(swarmIdValue, name);
    if (this.gitHeld.has(member.id)) {
      throw new OrchestrationError('operation_rejected', `@${member.name} 的 worktree 正在清理，结束后再 kill。`, { reason: 'member_busy' });
    }
    // Kill may stop a working member, but nothing may restart it while its worktree is removed.
    this.gitHeld.add(member.id);
    try {
      await this.killMemberHeld(swarmIdValue, member, opts);
    } finally {
      this.gitHeld.delete(member.id);
    }
    this.git.pruneMemberApprovals(swarmIdValue, member.id, `@${member.name} 已结束`);
  }

  private async killMemberHeld(swarmIdValue: string, member: SwarmMember, opts: { force?: boolean }): Promise<void> {
    if (member.remoteDeviceId || member.remoteTaskId) {
      await this.retireMember(member, 'killed');
      return;
    }
    await this.stopRuntime(member.id);
    // The process is gone (OS exit confirmed); clear `working` before the cleanup proof inspects activity.
    if (member.state === 'working') {
      this.store.runMutation(() => {
        member.state = 'stopped';
        member.updatedAt = this.iso();
      });
    }
    // An integration member works in the host-owned integration worktree: kill never removes it.
    if (member.worktreePath && !member.integrationId) {
      if (opts.force === true) {
        // Person-only: discards the worktree and its branch.
        await removeAgentWorktree({
          worktreePath: member.worktreePath,
          repoRootPath: this.requireSession(swarmIdValue).repoRootPath,
          force: true,
          deleteBranch: member.ownsBranch ? member.branch : null,
          fallbackOid: member.baseCommit,
        });
      } else if (this.deps.autoCleanup?.() !== false) {
        // The unified proof: a dirty or unproven worktree refuses the kill; a branch that is not
        // contained by the delivery target (e.g. only pushed to its own upstream) is kept.
        const session = this.requireSession(swarmIdValue);
        const result = await this.git.cleanupMember(session, member);
        if (result && !result.ok) throw new OrchestrationError('operation_rejected', `无法清理 @${member.name} 的 worktree：${result.error}`);
        if (result && !result.worktreeRemoved) {
          const reasons = result.kept.find((k) => k.object === 'worktree')?.reasons ?? [];
          throw new OrchestrationError('operation_rejected', `@${member.name} 的 worktree 已保留（${reasons.join('；') || '未证明可安全删除'}）；改动留给人审阅，人可以在界面上强制结束。`, { reason: 'worktree_kept', reasons });
        }
        const branchKept = result?.kept.find((k) => k.object === 'branch');
        if (result && member.ownsBranch && member.branch && !result.branchDeleted && branchKept) {
          this.hostPost(session, `[cleanup] @${member.name} 的工作树已删除，分支 ${member.branch} 保留：${branchKept.reasons.join('；')}`);
        }
      }
    }
    await this.retireMember(member, 'killed');
  }

  // Managed Git delivery (D7.1) ------------------------------------------------------------------------

  /** One managed Git tool for an authenticated caller; identity comes from the token, access is recomputed per call. */
  gitTool(caller: SwarmCaller, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.git.run(caller, tool, args);
  }

  /** Person (IPC): a plain Swarm's delivery ceiling, targets and requested level. */
  async updateGitDelivery(swarmIdValue: string, update: Parameters<SwarmGitDelivery['updateConfig']>[1]): Promise<SwarmSession> {
    const session = await this.git.updateConfig(swarmIdValue, update);
    this.changed(session.id, 'swarm:git-config');
    return session;
  }

  /** Person (IPC): answers one pending Git approval (a nested Swarm's lives in its Workstream's queue). */
  async respondGitApproval(swarmIdValue: string, approvalId: string, decision: GitApprovalDecision): Promise<GitApprovalOutcome> {
    const outcome = await this.git.respondApproval(swarmIdValue, approvalId, decision);
    this.changed(swarmIdValue, 'swarm:git-approval');
    return outcome;
  }

  /** Person (IPC): ends session trust for managed commits / pushes (a nested Swarm's is its Workstream's). */
  revokeGitSessionTrust(swarmIdValue: string): { revoked: boolean } {
    const result = this.git.revokeSessionTrust(swarmIdValue);
    this.changed(swarmIdValue, 'swarm:git-approval');
    return result;
  }

  /** Person (IPC): integration record and pending managed Git steps, read-only. */
  gitDeliverySnapshot(swarmIdValue: string): Record<string, unknown> {
    return this.git.snapshot(swarmIdValue);
  }

  /** Person (IPC): pause durably, then retire every temporary integration member behind its OS exit. */
  async takeoverIntegration(swarmIdValue: string): Promise<GitIntegrationRecord> {
    const record = await this.git.takeover(swarmIdValue, (member) => this.retireMember(member, 'killed'));
    this.changed(swarmIdValue, 'swarm:git-takeover');
    return record;
  }

  /** Person (IPC): hands a paused or taken-over integration back to the coordinator. */
  async resumeIntegration(swarmIdValue: string): Promise<GitIntegrationRecord> {
    const record = await this.git.resume(swarmIdValue);
    // Wakes held while the integration was paused are delivered now.
    for (const member of this.store.listMembers(swarmIdValue)) {
      if (member.integrationId === record.id && member.pendingWakeSeqs.length > 0) this.pump(member.id);
    }
    this.changed(swarmIdValue, 'swarm:git-resume');
    return record;
  }

  /** Person (IPC): re-checks or discards a stuck pending managed Git step (a member's, or the integration's). */
  async settlePendingGitAction(swarmIdValue: string, input: { memberId?: string | null; mode: 'reconcile' | 'discard' }): Promise<Record<string, unknown>> {
    const result = await this.git.settlePending(swarmIdValue, input);
    this.changed(swarmIdValue, 'swarm:git-settle');
    return result;
  }

  /** Startup: reconciles write-ahead Git records of every writable Swarm (read-only ones untouched). */
  recoverGitDelivery(): Promise<Array<{ swarmId: string; outcome: string }>> {
    return this.git.recover();
  }

  /** Marks a member killed without touching Git. */
  async retireMember(member: SwarmMember, reason: string): Promise<void> {
    if (this.placing.has(member.id)) throw new Error('远端派发尚未确认。');
    if (member.remoteDeviceId || member.remoteTaskId) await stopRemoteWriter(this.deps.remote, member);
    this.deps.overlaps?.forget(member.id);
    await this.stopRuntime(member.id);
    this.admission.forget(member.id);
    this.store.runMutation(() => {
      member.state = 'killed';
      member.killedAt = this.iso();
      member.updatedAt = member.killedAt;
      member.pendingWakeSeqs = [];
      member.grantRequests = [];
    });
    await this.store.flushDurable();
    this.changed(member.swarmId, `member:${reason}`);
  }

  private async stopRuntime(memberId: string): Promise<void> {
    const rt = this.runtime.get(memberId);
    if (!rt) return;
    // A parked member waiting for its slot back takes none: its answer is moot once the process stops.
    this.admission.cancelReadmit(memberId);
    const timeline = this.timelines.get(memberId);
    timeline?.endActiveTurn('interrupted', 'stopped');
    timeline?.setMeta({ alive: false });
    this.tokens.revoke(rt.token);
    // Joins a stop in flight; throws `stop_unconfirmed` while the OS exit stays unconfirmed.
    await this.runtime.stop(memberId);
  }

  /**
   * Stops the runtime before a relaunch inside `deliver`. False when the OS exit stays unconfirmed:
   * the wake stays pending and the exit confirmation pumps it (`releaseExited`).
   */
  private stopForRelaunch(memberId: string): Promise<boolean> {
    return this.stopRuntime(memberId).then(() => true, () => {
      this.awaitingExit.add(memberId);
      return false;
    });
  }

  /**
   * The OS confirmed the exit of a still-registered process (a stop that timed out, a lost
   * transport, or a process that died on its own): its writer slot is free, held wakes may go out.
   */
  private onProcessExited(memberId: string, rt: MemberRuntime, hostStopped: boolean): void {
    if (!hostStopped) this.onDriverExitBookkeeping(memberId, rt, 'process exited');
    const member = this.store.getMember(memberId);
    if (!member) return;
    this.changed(member.swarmId, 'member:exit-confirmed');
    // Only wakes the fence held back go out now (never a relaunch loop after a crash).
    if (this.awaitingExit.delete(memberId)) this.pump(memberId);
  }

  /**
   * Stops every member runtime of a Swarm (each behind its OS exit confirmation) and drops pending
   * wakes, without killing members or touching Git. Used when the owner of the Swarm is shelved.
   */
  async suspendSwarm(swarmIdValue: string): Promise<string[]> {
    const session = this.store.getSession(swarmIdValue);
    if (!session) return [];
    if ([...this.placing.values()].some(member => member.swarmId === session.id)) throw new Error('远端派发尚未确认。');
    const stopped: string[] = [];
    for (const member of this.store.listMembers(session.id)) {
      if (member.state === 'killed' || member.roleKind !== 'member') continue;
      if (member.remoteDeviceId || member.remoteTaskId) await stopRemoteWriter(this.deps.remote, member);
      await this.stopRuntime(member.id);
      this.store.runMutation(() => {
        member.pendingWakeSeqs = [];
        if (member.state !== 'stopped') {
          member.state = 'stopped';
          member.updatedAt = this.iso();
        }
      });
      stopped.push(member.name);
    }
    this.changed(session.id, 'swarm:suspended');
    return stopped;
  }

  /**
   * Forgets a Swarm whose owner is gone. Refused (returns false) while any worker member is still
   * live or holds a runtime, so a record is never dropped under a running process.
   */
  async removeSession(swarmIdValue: string): Promise<boolean> {
    const session = this.store.getSession(swarmIdValue);
    if (!session) return false;
    if ([...this.placing.values()].some(member => member.swarmId === session.id)) return false;
    const members = this.store.listMembers(session.id);
    if (members.some((m) => this.runtime.has(m.id) || (m.roleKind === 'member' && m.state !== 'killed'))) return false;
    for (const member of members) {
      this.timelines.delete(member.id);
      this.deps.history?.close(swarmMemberTimelineHandle(member.id));
    }
    this.coordinatorTokens.delete(session.id);
    this.tokens.revokeWhere((entry) => entry.kind === 'caller' && entry.caller.swarmId === session.id);
    this.git.clearApprovals(session.id);
    this.store.removeSession(session.id);
    await this.store.flushDurable();
    this.changed(session.id, 'swarm:removed');
    return true;
  }

  /** Removes a member's clean worktree after its owning Workstream was deleted; dirty worktrees stay on disk. */
  async cleanupDeletedMemberWorktree(
    swarmIdValue: string,
    member: SwarmMember,
    opts: { deliveryTarget?: string | null } = {},
  ): Promise<void> {
    const session = this.store.getSession(swarmIdValue);
    if (!session || !member.worktreePath || member.integrationId) return;
    if (this.deps.autoCleanup?.() === false) return;
    await this.git.cleanupMember(session, member, {
      ignoreOtherMembers: true,
      ...(opts.deliveryTarget !== undefined ? { deliveryTarget: opts.deliveryTarget } : {}),
    });
  }

  /** Releases in-memory Swarms, timelines and tokens after their owning Workstream was deleted in storage. */
  async forgetWorkstream(workstreamId: string, swarmIds: readonly string[]): Promise<void> {
    const ids = [...new Set([...swarmIds, ...this.store.sessionsOwnedBy(workstreamId).map((s) => s.id)])];
    for (const id of ids) {
      for (const member of this.store.listMembers(id)) {
        this.timelines.delete(member.id);
        this.deps.history?.close(swarmMemberTimelineHandle(member.id));
      }
      this.coordinatorTokens.delete(id);
      this.tokens.revokeWhere((entry) => entry.kind === 'caller' && entry.caller.swarmId === id);
    }
    await this.store.forgetWorkstream(workstreamId);
    for (const id of ids) {
      if (this.store.getSession(id)) this.store.removeSession(id);
      this.changed(id, 'swarm:removed');
    }
  }

  /** Lets a member that has been idle for `idleMs` go dormant; a later `@name` resumes its conversation. */
  async stopIdleMembers(idleMs: number): Promise<string[]> {
    const stopped: string[] = [];
    for (const session of this.store.listSessions()) {
      for (const member of this.store.listMembers(session.id)) {
        if (member.state !== 'waiting' || this.delivering.has(member.id) || member.roleKind !== 'member') continue;
        if (this.now() - Date.parse(member.updatedAt) < idleMs || !member.providerSessionId) continue;
        await this.stopRuntime(member.id);
        this.store.runMutation(() => {
          member.state = 'stopped';
          member.updatedAt = this.iso();
        });
        stopped.push(member.name);
      }
    }
    return stopped;
  }

  // Board ----------------------------------------------------------------------------------------

  /** `post_message`: records a post and rings every doorbell it names, behind the board guards. */
  postMessage(caller: SwarmCaller, input: { text: string; channel?: string; replyTo?: number }): {
    seq: number; woke: string[]; wokeCoordinator: boolean; skipped: Array<{ target: string; reason: string }>; pingPongLimited: string[];
  } {
    const session = this.requireActiveSession(caller.swarmId);
    const text = String(input.text ?? '').trim().slice(0, 20_000);
    if (!text) throw new OrchestrationError('invalid_argument', 'post_message 需要 text。');
    const member = caller.memberId ? this.store.getMember(caller.memberId) ?? null : null;
    const channel = String(input.channel ?? SWARM_MAIN_CHANNEL).trim().toLowerCase().replace(/^#/, '') || SWARM_MAIN_CHANNEL;
    if (!session.channels.some((c) => c.name === channel)) throw new OrchestrationError('invalid_argument', `频道 #${channel} 不存在。`);
    if (caller.role === 'member' && channel !== SWARM_MAIN_CHANNEL && !member?.channels.includes(channel)) {
      throw new OrchestrationError('operation_rejected', `@${caller.name} 未订阅 #${channel}。`);
    }
    const parsed = parsePostText(text);
    const resolution = resolveWakeTargets({ author: caller, parsed, members: this.store.listMembers(session.id) });
    return this.store.runMutation(() => {
      const eligible = resolution.members.filter(name => {
        const target = this.store.findMember(session.id, name);
        if (target?.remoteDeviceId && !target.remoteTaskId) throw new Error('远端派发尚未确认。');
        const taskId = target?.remoteTaskId;
        if (!taskId) return true;
        try {
          if (!this.deps.remote || !target || !verifiedRemote(this.deps.remote, target)) throw new OrchestrationError('operation_rejected', '跨设备服务不可用或任务身份已变化。');
          if (target?.remotePermissionRevoked) throw new Error('远端权限已降低，请重新派发。');
          this.deps.remote.assertCanSupplement?.(taskId);
          return true;
        } catch (error) {
          resolution.skipped.push({ target: '@' + name, reason: error instanceof Error ? error.message : String(error) });
          return false;
        }
      });
      const { allowed, tripped } = applyPeerWakeLimit(session, caller, eligible, this.deps.peerWakeLimit ?? DEFAULT_PEER_WAKE_LIMIT);
      const post = this.store.appendPost(session, {
        channel,
        from: caller.name,
        text,
        mentions: parsed.mentions,
        channelMentions: parsed.channelMentions,
        refs: parsed.refs,
        isDone: parsed.isDone,
        ...(Number.isSafeInteger(input.replyTo) && (input.replyTo as number) > 0 ? { replyToSeq: input.replyTo } : {}),
      });
      if (member) {
        member.postsThisTurn += 1;
        member.updatedAt = post.createdAt;
      }
      session.updatedAt = post.createdAt;
      if (caller.role === 'user') {
        // The person asked for these members directly: do not hold them behind a usage-limit cool-down.
        for (const name of allowed) {
          const woken = this.store.findMember(session.id, name);
          if (woken) this.admission.clearCooldown(woken.cliId);
        }
      }
      for (const name of allowed) this.enqueueWake(session.id, name, post.seq);
      this.notifyWaiters(post);
      if (tripped.length > 0) {
        this.hostPost(session, `@coordinator [ping-pong limit] @${caller.name} 与 ${tripped.map((n) => `@${n}`).join(' ')} 已连续互相唤醒 ${this.deps.peerWakeLimit ?? DEFAULT_PEER_WAKE_LIMIT} 次，本次未唤醒对方（#${post.seq}）。请裁决后再 @ 他们。`);
      }
      this.changed(session.id, 'board:post');
      return { seq: post.seq, woke: allowed, wokeCoordinator: resolution.coordinator, skipped: resolution.skipped, pingPongLimited: tripped };
    });
  }

  /**
   * `post_message(steer=true)`: posts as usual, then injects the post into the running turn of each
   * directly @mentioned (or @all) member through `driver.steer`. The steer payload carries every
   * unread post up to this one, and those seqs leave the member's wake queue only once the provider
   * accepted them: nothing is skipped, and nothing is shown again in its next turn. Every member it
   * could not steer keeps the normal wake. Only the coordinator and the person may steer.
   */
  async postMessageWithSteer(caller: SwarmCaller, input: { text: string; channel?: string; replyTo?: number }):
    Promise<ReturnType<SwarmService['postMessage']> & SwarmSteerReport> {
    const result = this.postMessage(caller, input);
    if (caller.role !== 'coordinator' && caller.role !== 'user') {
      return { ...result, steered: [], queued: result.woke, steerFallback: [], steerUnknown: [], note: '只有协调者或人可以实时引导（steer）成员；消息已按普通唤醒排队。' };
    }
    const session = this.requireSession(caller.swarmId);
    const post = this.store.listPosts(session.id).find((p) => p.seq === result.seq);
    const direct = new Set(post?.mentions ?? []);
    const targets = result.woke.filter((name) => direct.has(name) || direct.has('all'));
    // Each target is fenced synchronously (before any await) so no board drain can race the steer.
    const outcomes = await Promise.all(targets.map((name) => this.steerMember(session, name, result.seq, caller.name)));
    const steered = targets.filter((_, i) => outcomes[i] === 'steered');
    const steerUnknown = targets.flatMap((name, i) => {
      const outcome = outcomes[i]!;
      return typeof outcome === 'object' ? [{ name, error: outcome.error }] : [];
    });
    const steerFallback = targets.flatMap((name, i) => {
      const outcome = outcomes[i]!;
      return outcome === 'steered' || typeof outcome === 'object' ? [] : [{ name, reason: outcome }];
    });
    const taken = new Set([...steered, ...steerUnknown.map((u) => u.name)]);
    return { ...result, steered, queued: result.woke.filter((name) => !taken.has(name)), steerFallback, steerUnknown };
  }

  private steerMember(session: SwarmSession, name: string, seq: number, from: string): Promise<SteerMemberOutcome> {
    const member = this.store.findMember(session.id, name);
    const rt = member ? this.runtime.get(member.id) : undefined;
    if (!member || !rt || rt.turnKey === null || member.state !== 'working') return Promise.resolve('not_running');
    if (rt.stopping || this.gitHeld.has(member.id) || this.disposed || this.git.integrationHalt(session, member)) return Promise.resolve('stopping');
    if (rt.pendingRequests > 0 || rt.resuming) return Promise.resolve('permission_paused');
    const target = resolveSteerTurn(rt, this.timelines.get(member.id)?.activeTurn);
    if ('reason' in target) return Promise.resolve(target.reason);
    const { turnId } = target;
    if (this.steering.has(member.id)) return Promise.resolve('turn_not_ready');
    const caller: SwarmCaller = { swarmId: session.id, role: member.roleKind, name: member.name, memberId: member.id };
    const posts = this.store.listPosts(session.id)
      .filter((p) => p.seq <= seq && (p.seq > member.lastSeenSeq || member.pendingWakeSeqs.includes(p.seq)) && p.from !== member.name && canSeePost(p, caller, member))
      .slice(-MAX_PROMPT_POSTS);
    if (!posts.some((p) => p.seq === seq)) return Promise.resolve('turn_not_ready');
    const included = new Set(posts.map((p) => p.seq));
    const payload = `[Live steer from @${from} into your current turn; adjust course now and keep going]\n${formatPostsForPrompt(posts)}`;
    // Reserve the seqs: a turn that ends mid-steer must not deliver them again as a new turn.
    const reserved = member.pendingWakeSeqs.filter((s) => included.has(s));
    try {
      this.store.runMutation(() => { member.pendingWakeSeqs = member.pendingWakeSeqs.filter((s) => !included.has(s)); });
    } catch {
      // The store went away or turned read-only after the post was written: keep the normal wake.
      return Promise.resolve('stopping');
    }
    const markSeen = (): void => {
      this.store.runMutation(() => {
        member.lastSeenSeq = Math.max(member.lastSeenSeq, seq);
        member.updatedAt = this.iso();
      });
    };
    const turnKey = rt.turnKey;
    const restoreWake = () => {
      this.store.runMutation(() => {
        member.pendingWakeSeqs = [...new Set([...reserved, ...member.pendingWakeSeqs])].sort((a, b) => a - b);
      });
    };
    const run = (async (): Promise<SteerMemberOutcome> => {
      // The post, the receipt claim, the reservation and the steer intent are durable before the provider sees anything.
      const outboxId = this.deps.outbox?.begin({ kind: 'cli-steer', agentId: member.id, target: `@${member.name} (${member.cliId})`,
        dedupeKey: `${member.id}:${turnId}:${seq}:${randomUUID().slice(0, 8)}`, payload: { swarmId: session.id, turnId, seqs: [...included] } }) ?? null;
      const settleSteer = (outcome: OutboxOutcome) => {
        if (outboxId && !this.store.isReadOnly()) this.deps.outbox!.settle(outboxId, outcome);
      };
      try {
        await this.store.flushDurable();
      } catch (error) {
        try { restoreWake(); } catch { /* store fenced: the wake is gone with it */ }
        console.warn('[swarm] live steer not sent: could not persist its intent:', error);
        return 'stopping';
      }
      if (this.runtime.get(member.id) !== rt || rt.turnKey !== turnKey || rt.stopping || this.disposed) {
        settleSteer({ state: 'cancelled', reason: 'turn_changed_before_send' });
        try { restoreWake(); } catch (mutationError) { console.warn('[swarm] could not restore the wake after a canceled steer:', mutationError); }
        return 'turn_not_ready';
      }
      const sent = await deliverSteer(rt.driver, turnId, payload);
      settleSteer(sent.outcome === 'steered' ? { state: 'acked', externalRef: turnId }
        : { state: sent.outcome === 'unknown' ? 'unknown' : 'failed', reason: sent.error });
      if (sent.outcome === 'unknown') {
        // It may already be in the turn: never re-deliver it (the drivers' no-auto-resend rule).
        try { markSeen(); } catch (mutationError) { console.warn('[swarm] could not record an unknown steer:', mutationError); }
        console.warn(`[swarm] live steer to @${member.name} outcome unknown; not re-sent:`, sent.error);
        return { unknown: true, error: sent.error };
      }
      if (sent.outcome === 'rejected') {
        try {
          restoreWake();
        } catch (mutationError) {
          console.warn('[swarm] could not restore the wake after a refused steer:', mutationError);
        }
        console.warn(`[swarm] live steer to @${member.name} not accepted:`, sent.error);
        return 'steer_rejected';
      }
      try {
        markSeen();
      } catch (mutationError) {
        console.warn('[swarm] could not record a steer:', mutationError);
      }
      this.timelines.get(member.id)?.apply({ type: 'notice', level: 'info', text: `@${from} 实时引导已注入本轮（#${[...included].join(', #')}）` });
      this.changed(session.id, 'member:steered');
      return 'steered';
    })();
    const settled = run.then(() => undefined, () => undefined).finally(() => {
      if (this.steering.get(member.id) === settled) this.steering.delete(member.id);
      this.pump(member.id);
    });
    this.steering.set(member.id, settled);
    return run;
  }

  /** A host notice. It wakes the coordinator through its mentions and only the members named in `wake`. */
  hostPost(session: SwarmSession, text: string, opts: { wake?: readonly string[]; coordinatorOnly?: boolean } = {}): SwarmPost {
    return this.store.runMutation(() => {
      const parsed = opts.coordinatorOnly ? { mentions: ['coordinator'], refs: [] } : parsePostText(text);
      const post = this.store.appendPost(session, {
        channel: SWARM_MAIN_CHANNEL, from: 'host', text, mentions: parsed.mentions, channelMentions: [], refs: parsed.refs,
        isDone: false,
      });
      for (const name of opts.wake ?? []) {
        // Host notices never resume a member whose last turn has an unknown outcome (I4).
        if (this.store.findMember(session.id, name)?.lastOutcomeUnknown) continue;
        this.enqueueWake(session.id, name, post.seq);
      }
      this.notifyWaiters(post);
      this.changed(session.id, 'board:host');
      return post;
    });
  }

  private enqueueWake(swarmIdValue: string, name: string, seq: number): void {
    const member = this.store.findMember(swarmIdValue, name);
    if (!member) return;
    if (this.store.getSession(swarmIdValue)?.phase === 'completed') return;
    if (member.remoteDeviceId && !member.remoteTaskId) return;
    if (member.remoteTaskId) {
      const post = this.store.listPosts(swarmIdValue).find(item => item.seq === seq);
      const remote = verifiedRemote(this.deps.remote, member);
      if (post && !member.remotePermissionRevoked && remote) {
        this.supplements.set(member.id, (this.supplements.get(member.id) ?? 0) + 1);
        void remote.operate(member.remoteTaskId, 'supplement', member.id + ':' + seq, post.text).catch(error => {
          const session = this.store.getSession(swarmIdValue);
          if (!session || this.store.isReadOnly()) return;
          this.hostPost(session, '@coordinator ' + member.name + ' 的远端追问未送达。' +
            (error instanceof Error ? error.message : String(error)), { coordinatorOnly: true });
        }).finally(() => {
          const count = this.supplements.get(member.id)! - 1;
          if (count) this.supplements.set(member.id, count);
          else this.supplements.delete(member.id);
          if (!this.disposed) this.changed(swarmIdValue, 'member:remote-status');
        });
      }
      return;
    }
    if (!member.pendingWakeSeqs.includes(seq)) member.pendingWakeSeqs.push(seq);
    this.pump(member.id);
  }

  readBoard(caller: SwarmCaller, input: { channel?: string; since?: number; seqs?: number[]; limit?: number }): SwarmPost[] {
    const session = this.requireSession(caller.swarmId);
    const member = caller.memberId ? this.store.getMember(caller.memberId) ?? null : null;
    const channel = input.channel === undefined ? null : String(input.channel).replace(/^#/, '').toLowerCase();
    const limit = Math.max(1, Math.min(200, Math.floor(Number(input.limit) || 50)));
    const seqs = Array.isArray(input.seqs) ? new Set(input.seqs.map(Number)) : null;
    const since = Number(input.since) || 0;
    const visible = this.store.listPosts(session.id).filter((p) => canSeePost(p, caller, member) &&
      (seqs ? seqs.has(p.seq) : p.seq > since) && (!channel || channel === '*' || p.channel === channel));
    return seqs ? visible : visible.slice(-limit);
  }

  /** `board_wait`: resolves with the first visible posts after `since` that concern the caller. */
  boardWait(caller: SwarmCaller, input: { since?: number; channel?: string; mentionsOnly?: boolean; timeoutMs?: number }, signal?: AbortSignal): Promise<SwarmPost[]> {
    const session = this.requireSession(caller.swarmId);
    const member = caller.memberId ? this.store.getMember(caller.memberId) ?? null : null;
    const since = Number(input.since) || 0;
    const channel = input.channel ? String(input.channel).replace(/^#/, '').toLowerCase() : null;
    const mentionsOnly = input.mentionsOnly !== false;
    const self = caller.role === 'user' ? 'coordinator' : caller.name;
    const match = (p: SwarmPost) => p.seq > since && p.from !== caller.name && canSeePost(p, caller, member) &&
      (!channel || p.channel === channel) &&
      (!mentionsOnly || p.mentions.includes(self) || (caller.role === 'member' && Boolean(member?.pendingWakeSeqs.includes(p.seq))));
    const ready = this.store.listPosts(session.id).filter(match);
    if (ready.length > 0 || this.disposed) return Promise.resolve(ready);
    const timeoutMs = Math.max(0, Math.min(MAX_BOARD_WAIT_MS, Number(input.timeoutMs) || DEFAULT_BOARD_WAIT_MS));
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter: BoardWaiter = {
        swarmId: session.id,
        match,
        resolve: (posts) => {
          if (timer) clearTimeout(timer);
          this.waiters.delete(waiter);
          signal?.removeEventListener('abort', onAbort);
          resolve(posts);
        },
      };
      const onAbort = () => waiter.resolve([]);
      timer = setTimeout(() => waiter.resolve([]), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.add(waiter);
    });
  }

  private notifyWaiters(post: SwarmPost): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.swarmId === post.swarmId && waiter.match(post)) waiter.resolve([post]);
    }
  }

  // Member timelines ------------------------------------------------------------------------------

  /** A member's process timeline as loaded in this process (see `loadedMemberTimeline`). */
  memberTimeline(memberId: string): WorkerTimelineSnapshot | null {
    const member = this.store.getMember(memberId);
    if (member?.remoteTaskId) return verifiedRemote(this.deps.remote, member)?.timeline(member.remoteTaskId) ?? null;
    return member ? this.timelineFor(member).snapshot() : null;
  }

  /** A member's timeline with the newest page of its durable history loaded. */
  async loadedMemberTimeline(memberId: string): Promise<WorkerTimelineSnapshot | null> {
    const member = this.store.getMember(memberId);
    if (!member) return null;
    const timeline = this.timelineFor(member);
    await this.deps.history?.load(swarmMemberTimelineHandle(member.id), timeline);
    return timeline.snapshot();
  }

  /** Hands buffered member output tails to durable history (before the host drains it on exit). */
  flushTimelineHistory(): void {
    for (const timeline of this.timelines.values()) timeline.flushHistory();
  }

  private timelineFor(member: SwarmMember): WorkerTimeline {
    let timeline = this.timelines.get(member.id);
    if (!timeline) {
      timeline = new WorkerTimeline({
        workerHandle: swarmMemberTimelineHandle(member.id), cliId: member.cliId, model: member.model, readOnly: member.readOnly,
        policy: member.readOnly ? 'read-only' : 'workspace-write',
        ...(this.deps.history?.bind({
          id: swarmMemberTimelineHandle(member.id), kind: 'swarm-member', workstreamId: this.historyOwner(member.swarmId),
          agentId: member.id, swarmId: member.swarmId, cliId: member.cliId,
        }, member.providerSessionId ?? null) ?? {}),
        redact: (text) => this.runtime.get(member.id)?.driver.redactText(text) ?? text,
        now: () => this.now(),
        onPatch: (change) => {
          try {
            this.deps.onMemberTimeline?.(change);
          } catch (error) {
            console.warn('[swarm] timeline listener failed:', error);
          }
        },
      });
      timeline.setMeta({ alive: this.runtime.has(member.id), providerSessionId: member.providerSessionId });
      this.timelines.set(member.id, timeline);
    }
    return timeline;
  }

  private historyOwner(swarmIdValue: string): string | null {
    try {
      return this.deps.historyOwner?.(swarmIdValue) ?? null;
    } catch {
      return null;
    }
  }

  // Turn delivery --------------------------------------------------------------------------------

  /** Delivers pending wakes once the member is idle; posts that arrive mid-turn wait for its end. */
  pump(memberId: string): void {
    if (this.disposed) return;
    setImmediate(() => { void this.deliver(memberId); });
  }

  private async deliver(memberId: string): Promise<void> {
    if (this.audits.has(memberId)) await this.audits.get(memberId);
    if (this.disposed || this.delivering.has(memberId) || this.gitHeld.has(memberId) || this.steering.has(memberId)) return;
    const member = this.store.getMember(memberId);
    if (!member || member.remoteDeviceId || member.remoteTaskId || member.lastOutcomeUnknown || member.state === 'killed' || member.state === 'working' || member.pendingWakeSeqs.length === 0) return;
    const session = this.store.getSession(member.swarmId);
    if (!session || session.phase === 'completed' || !this.store.canDispatch(session.id)) return;
    // Wakes stay pending; resuming the integration delivers them.
    if (this.git.integrationHalt(session, member)) return;
    this.delivering.add(memberId);
    let seqs: number[] = [];
    let failed = false;
    let retry = false;
    /** Held back by admission: the wakes stay pending and admission pumps the member again. */
    let gated = false;
    let admitted = false;
    let outboxId: string | null = null;
    /** Set immediately before the provider is called: only from then on may a failure be "unknown". */
    let sent = false;
    const settleOutbox = (outcome: OutboxOutcome) => {
      if (outboxId && !this.store.isReadOnly()) this.deps.outbox!.settle(outboxId, outcome);
      outboxId = null;
    };
    try {
      await this.store.flushDurable();
      if (this.disposed || member.lastOutcomeUnknown || !this.store.canDispatch(session.id) ||
          this.store.getMember(memberId) !== member || this.store.getMember(memberId)?.state === 'killed' || !member.pendingWakeSeqs.length) return;
      if (this.runtime.get(memberId)?.stopping || this.runtime.isStopInFlight(memberId)) {
        retry = await this.stopForRelaunch(memberId);
        return;
      }
      if (!this.admission.admit({
        id: memberId, cliId: member.cliId,
        eligible: () => this.mayDeliver(memberId),
        running: () => this.memberHoldsSlot(memberId),
        pump: () => this.pump(memberId),
      })) {
        gated = true;
        return;
      }
      admitted = true;
      const policy = this.driverPolicy(session, member);
      const permission = this.driverPermission(session, member);
      const unsupported = policy === 'read-only' ? headlessWorkerSupportError(member.cliId, policy) : null;
      if (unsupported) {
        // Keep the old runtime fenced and the wake pending; never fall back to a writable driver.
        const reason = `Coordinator is read-only; ${unsupported.message}`;
        const announce = member.state !== 'stopped' || member.lastError !== reason;
        this.store.runMutation(() => {
          member.state = 'stopped';
          member.lastError = reason;
          member.updatedAt = this.iso();
        });
        if (announce) this.hostPost(session, `@coordinator [permission paused] @${member.name} 已暂停：${reason}`);
        return;
      }
      let rt = this.runtime.get(memberId);
      if (rt && (rt.policy !== policy || !samePermissionState(rt.permission, permission) || rt.network !== memberNetwork(session, member))) {
        // The tier changed since this process started: rejoin the same conversation under the new one.
        if (!await this.stopForRelaunch(memberId)) return;
        rt = undefined;
      }
      if (!this.store.canDispatch(session.id) || this.gitHeld.has(memberId) || member.lastOutcomeUnknown ||
          this.store.getMember(memberId)?.state === 'killed') return;
      rt ??= await this.startDriver(session, member) ?? undefined;
      // A kill that began while the driver was starting owns the worktree now.
      if (!rt || this.gitHeld.has(memberId) || !this.store.canDispatch(session.id) || this.store.getMember(memberId)?.state === 'killed') return;
      // The ceiling may have dropped while the driver opened: never hand a new turn to a wider runtime.
      if (this.runtimeIsStale(member, rt)) {
        retry = await this.stopForRelaunch(memberId);
        return;
      }
      seqs = [...member.pendingWakeSeqs];
      const turnKey = `${member.id}:${member.turnCount + 1}:${randomUUID().slice(0, 8)}`;
      const prompt = this.composePrompt(session, member, seqs, rt.needsPreamble);
      const freshThread = rt.needsPreamble;
      this.store.runMutation(() => {
        member.state = 'working';
        member.pendingWakeSeqs = member.pendingWakeSeqs.filter((s) => !seqs.includes(s));
        member.postsThisTurn = 0;
        member.lastSeenSeq = Math.max(member.lastSeenSeq, session.nextSeq - 1);
        member.lastError = null;
        member.updatedAt = this.iso();
      });
      rt.turnKey = turnKey;
      rt.lastActivity = this.now();
      rt.activeTurnId = null;
      rt.needsPreamble = false;
      const timeline = this.timelineFor(member);
      timeline.beginTurn({ dispatchId: turnKey, prompt, origin: 'system' });
      // The dispatch intent commits with the working marker, before anything reaches the provider.
      outboxId = this.deps.outbox?.begin({ kind: 'cli-turn', agentId: member.id, target: `@${member.name} (${member.cliId})`, dedupeKey: turnKey,
        payload: { cliId: member.cliId, swarmId: session.id, seqs } }) ?? null;
      await this.store.flushDurable();
      rt.auditStart = await readTurnGitSnapshot(member.cwd);
      const exposure: BrainDelivery = {};
      const loadFreshMemory = freshThread || rt.needsMemoryRefresh === true;
      if (!loadFreshMemory) await prepareBrainPrompt(this.deps.brainPrompt, { kind: 'member', id: member.id, swarmId: session.id });
      const memory = loadFreshMemory && this.deps.brainPrompt ? await loadBrainPrompt(this.deps.brainPrompt, {
        target: { kind: 'member', id: member.id, swarmId: session.id }, delivery: exposure,
        text: `${member.brief}\n${session.objective}`,
        budget: freshThread ? { kind: 'first' } : { kind: 'rollover' },
        hasQuery: true, canWrite: false,
      }) : '';
      if (this.disposed || this.gitHeld.has(memberId) || rt.stopping || this.runtime.get(memberId) !== rt || rt.turnKey !== turnKey || !this.store.canDispatch(session.id) || member.lastOutcomeUnknown ||
          this.store.getMember(memberId)?.state !== 'working') {
        settleOutbox({ state: 'cancelled', reason: 'dispatch_aborted_before_send' });
        return;
      }
      if (this.runtimeIsStale(member, rt)) {
        settleOutbox({ state: 'cancelled', reason: 'ceiling_changed_before_send' });
        // Lowered while the turn was being persisted: put the wake back and reopen under the new tier.
        timeline.endActiveTurn('interrupted', 'ceiling changed before the turn started');
        this.store.runMutation(() => {
          if (rt.turnKey === turnKey) rt.turnKey = null;
          if (member.state === 'working') member.state = 'waiting';
          member.pendingWakeSeqs = [...new Set([...seqs, ...member.pendingWakeSeqs])];
        });
        retry = await this.stopForRelaunch(memberId);
        return;
      }
      // A thrown start may already be with the provider: it counts as unknown, never re-sent (I4).
      const correction = loadFreshMemory ? undefined : this.deps.brainPrompt?.correction?.(member.id, { hasQuery: true, canWrite: false });
      // A follow-up @mention recalls what the waking posts are about; members only read memory, so no save nudge.
      let recall: ReturnType<NonNullable<BrainPromptLoader['recall']>> | undefined;
      if (!loadFreshMemory) {
        const wanted = new Set(seqs);
        const asked = this.store.listPosts(session.id).filter((p) => wanted.has(p.seq) && p.from !== member.name).map((p) => p.text).join('\n').slice(0, 2048);
        if (asked) {
          try { recall = this.deps.brainPrompt?.recall?.(member.id, asked, { canWrite: false }); } catch { /* Never block a turn on memory. */ }
        }
      }
      const settle = exposure.begin?.();
      sent = true;
      const delivery = await startTurnClassified(rt.driver, { turnKey, prompt: (correction?.text ?? '') + (recall?.text ?? '') + (memory ?? '') + prompt, permission: rt.permission });
      settle?.(delivery.status !== 'not_accepted');
      const deliveredTurnId = (delivery as { turnId?: unknown }).turnId;
      settleOutbox(delivery.status === 'accepted'
        ? { state: 'acked', externalRef: typeof deliveredTurnId === 'string' ? deliveredTurnId : null }
        : { state: delivery.status === 'unknown_acceptance' ? 'unknown' : 'failed', reason: delivery.reason });
      if (delivery.status === 'accepted') {
        correction?.accepted();
        recall?.accepted();
        rt.needsMemoryRefresh = false;
        // Only the owning Workstream's verified acknowledgement may clear an unknown outcome.
        return;
      }
      failed = true;
      timeline.endActiveTurn('failed', delivery.reason);
      if (this.disposed || this.gitHeld.has(memberId) || this.store.getMember(memberId)?.state === 'killed') return;
      const lost = delivery.status === 'unknown_acceptance';
      if (!lost) rt.needsPreamble = freshThread;
      this.store.runMutation(() => {
        if (rt.turnKey === turnKey) rt.turnKey = null;
        if (member.state === 'working') member.state = 'waiting';
        // Only a prompt the provider never took may be delivered again (I4).
        if (lost) member.lastOutcomeUnknown = true;
        else member.pendingWakeSeqs = [...new Set([...seqs, ...member.pendingWakeSeqs])];
        member.lastError = delivery.reason;
      });
      this.hostPost(session, `@coordinator [delivery ${lost ? 'unknown' : 'failed'}] @${member.name}：${delivery.reason}${lost ? '（可能已开始执行，宿主不会重发；请先查看 status/diff）' : ''}`);
    } catch (error) {
      failed = true;
      const reason = error instanceof Error ? error.message : String(error);
      this.timelines.get(memberId)?.endActiveTurn('failed', reason);
      // Thrown before the provider was called: the dispatch intent is canceled, never left "sending"
      // (a restart would read it as unknown and lock the member), and the wake seqs stay pending.
      if (!sent && outboxId) settleOutbox({ state: 'cancelled', reason: `failed_before_send: ${reason}`.slice(0, 500) });
      if (this.store.isReadOnly() || this.gitHeld.has(memberId) || !this.store.getMember(memberId) || this.store.getMember(memberId)?.state === 'killed') return;
      const runtime = this.runtime.get(memberId);
      if (!sent && runtime?.turnKey && seqs.length) runtime.turnKey = null;
      this.store.runMutation(() => {
        if (member.state !== 'killed') member.state = 'stopped';
        if (!sent && seqs.length) member.pendingWakeSeqs = [...new Set([...seqs, ...member.pendingWakeSeqs])];
        member.lastError = reason;
      });
      this.hostPost(session, `@coordinator [launch failed] @${member.name}（${member.cliId}）无法启动：${reason}`);
    } finally {
      this.delivering.delete(memberId);
      const fresh = this.store.getMember(memberId);
      if (fresh?.state === 'waiting' && !fresh.pendingWakeSeqs.length) this.changed(session.id, 'member:idle');
      if (!gated && fresh && fresh.state !== 'killed' && fresh.pendingWakeSeqs.length > 0 && (retry || (fresh.state === 'waiting' && !failed))) this.pump(memberId);
      if (admitted) this.admission.poke();
    }
  }

  /** The runtime was opened under a different tier or network than the member's latest ceiling allows. */
  private runtimeIsStale(member: SwarmMember, rt: MemberRuntime): boolean {
    const latest = this.store.getSession(member.swarmId);
    if (!latest || rt.stopping || this.runtime.get(member.id) !== rt) return true;
    return rt.policy !== this.driverPolicy(latest, member)
      || !samePermissionState(rt.permission, this.driverPermission(latest, member))
      || rt.network !== memberNetwork(latest, member);
  }

  private composePrompt(session: SwarmSession, member: SwarmMember, seqs: readonly number[], withPreamble: boolean): string {
    const caller: SwarmCaller = { swarmId: session.id, role: member.roleKind, name: member.name, memberId: member.id };
    const wanted = new Set(seqs);
    const posts = this.store.listPosts(session.id)
      .filter((p) => (wanted.has(p.seq) || p.seq > member.lastSeenSeq) && p.from !== member.name && canSeePost(p, caller, member))
      .slice(-MAX_PROMPT_POSTS);
    const board = formatPostsForPrompt(posts);
    const roster = this.store.listMembers(session.id).filter((m) => m.state !== 'killed' && m.roleKind === 'member');
    return withPreamble ? `${buildMemberPreamble(session, member, roster, effectiveMemberPolicy(session, member) === 'full-auto')}\n\n${board}` : board;
  }

  private readableMemberRoots(swarmIdValue: string): string[] {
    return this.store.listMembers(swarmIdValue)
      .filter((m) => m.state !== 'killed' && m.worktreePath)
      .map((m) => m.worktreePath!);
  }

  private boundaryScope(session: SwarmSession, member: SwarmMember): HardBoundaryScope {
    return {
      worktreePath: member.cwd,
      repoRootPath: session.repoRootPath,
      ...(member.readOnly ? { readableRoots: this.readableMemberRoots(session.id) } : {}),
    };
  }

  /** Launches and registers one member process (not opened yet). */
  private launchMember(session: SwarmSession, member: SwarmMember, resumeId: string | null): MemberRuntime {
    const caller: SwarmCaller = { swarmId: session.id, role: member.roleKind, name: member.name, memberId: member.id };
    const token = this.issueToken(caller);
    let rt: MemberRuntime | null = null;
    const events = wireAgentEvents(this.runtime, member.id, () => rt, {
      boundary: (facts) => {
        const latestSession = this.store.getSession(session.id) ?? session;
        const latestMember = this.store.getMember(member.id) ?? member;
        return hardBoundaryProblem(facts, this.boundaryScope(latestSession, latestMember))
          ?? networkBoundaryProblem(facts, memberNetwork(latestSession, latestMember));
      },
      onTimeline: (live, turnKey, event) => {
        live.lastActivity = this.now();
        const timeline = this.timelines.get(member.id);
        if (timeline?.activeTurn?.dispatchId === turnKey) timeline.apply(event);
      },
      onTurnCompleted: (_current, turnKey, result) => this.onTurnCompleted(member.id, turnKey, result),
      onRequest: (_live, request) => this.onRequest(member.id, request),
      onContextCompacted: (live) => {
        this.deps.brainPrompt?.reset?.(member.id);
        live.needsMemoryRefresh = true;
      },
      onLost: (current, reason) => this.onDriverExitBookkeeping(member.id, current, reason),
    });
    const policy = this.driverPolicy(session, member);
    const permission = this.driverPermission(session, member);
    const network = memberNetwork(session, member);
    let driver: AgentSessionDriver;
    try {
      driver = this.deps.launchDriver({
        ...(resumeId ? { resumeSessionId: resumeId } : {}),
        ...(this.memberInstructions(session, member) ? { developerInstructions: this.memberInstructions(session, member)! } : {}),
        swarmId: session.id, memberId: member.id, memberName: member.name, roleKind: member.roleKind, cliId: member.cliId,
        cwd: member.cwd, policy, permission, executionScope: 'sandboxed-worker', credentials: { url: this.deps.endpointUrl(), token },
        approvedTools: swarmApprovedTools(member.roleKind), requiredTool: SWARM_REQUIRED_TOOL, events,
      });
    } catch (error) {
      this.tokens.revoke(token);
      throw error;
    }
    rt = { driver, token, turnKey: null, needsPreamble: true, policy, permission, network, activeTurnId: null, pendingRequests: 0, stopping: false, lastActivity: this.now() };
    this.runtime.register(member.id, rt);
    return rt;
  }

  private memberInstructions(session: SwarmSession, member: SwarmMember): string | undefined {
    if (member.roleKind !== 'member') return undefined;
    const roster = this.store.listMembers(session.id).filter((m) => m.state !== 'killed' && m.roleKind === 'member');
    return buildMemberPreamble(session, member, roster, effectiveMemberPolicy(session, member) === 'full-auto');
  }

  /**
   * Starts the member's process on the shared resume-or-fresh path: a stored conversation is
   * rejoined; if that fails, the resuming process is stopped and a fresh one opens a new conversation.
   */
  private async startDriver(session: SwarmSession, member: SwarmMember): Promise<MemberRuntime | null> {
    const developerInstructions = this.memberInstructions(session, member);
    // The launch intent is durable before a process can exist; an unconfirmed exit keeps it unknown.
    const launchId = this.deps.outbox?.begin({ kind: 'cli-launch', agentId: member.id, target: `@${member.name} (${member.cliId})`,
      dedupeKey: `${member.id}:launch:${randomUUID().slice(0, 12)}`, payload: { cliId: member.cliId, swarmId: session.id, resume: Boolean(member.providerSessionId) } }) ?? null;
    if (launchId) await this.store.flushDurable();
    const settleLaunch = (outcome: OutboxOutcome) => {
      if (launchId && !this.store.isReadOnly()) this.deps.outbox!.settle(launchId, outcome);
    };
    if (this.disposed || this.gitHeld.has(member.id) || member.state === 'killed' || !this.store.canDispatch(session.id)) {
      settleLaunch({ state: 'cancelled', reason: 'launch_aborted_before_start' });
      return null;
    }
    let started: Awaited<ReturnType<typeof startAgentProcess<MemberRuntime>>>;
    try {
      started = await startAgentProcess<MemberRuntime>({
        resumeId: member.providerSessionId,
        ...(this.deps.prepareLaunch ? { prepare: () => this.deps.prepareLaunch!({ cliId: member.cliId, cwd: member.cwd }) } : {}),
        launch: (resume) => this.launchMember(session, member, resume),
        open: (rt, resume) => rt.driver.open({
          cwd: member.cwd, model: member.model, effort: member.effort, policy: rt.policy, permission: rt.permission, network: rt.network,
          executionScope: 'sandboxed-worker',
          ...(resume ? { resumeSessionId: resume } : {}),
          ...(developerInstructions ? { developerInstructions } : {}),
        }),
        stop: (rt) => (this.runtime.isCurrent(member.id, rt) ? this.stopRuntime(member.id) : Promise.resolve()),
        mayRetry: () => !this.disposed && !this.gitHeld.has(member.id) && member.state !== 'killed' && !this.runtime.has(member.id),
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      settleLaunch(this.runtime.has(member.id) ? { state: 'unknown', reason } : { state: 'failed', reason });
      throw error;
    }
    settleLaunch({ state: 'acked', externalRef: started.sessionId });
    const offeredModels = started.rt.driver.models?.() ?? [];
    if (offeredModels.length > 0) this.deps.onDriverModels?.(member.cliId, offeredModels);
    if (this.disposed || this.gitHeld.has(member.id) || this.store.getMember(member.id)?.state === 'killed') {
      if (this.runtime.isCurrent(member.id, started.rt)) await this.stopRuntime(member.id).catch(() => undefined);
      return null;
    }
    if (started.resumed) started.rt.needsPreamble = false;
    else this.deps.brainPrompt?.reset?.(member.id);
    this.store.runMutation(() => {
      member.providerSessionId = started.sessionId;
      if (member.state === 'stopped') member.state = 'waiting';
    });
    this.timelineFor(member).setMeta({ alive: true, providerSessionId: started.sessionId, model: started.rt.driver.effectiveModel ?? member.model });
    return started.rt;
  }

  /** Tells the coordinator once per distinct refused request, redacted before saving or posting. */
  private recordGrantRequest(
    session: SwarmSession, member: SwarmMember, facts: PermissionRequestFacts, toolInput: string, key: string, reason: string,
  ): void {
    if (member.grantRequests?.some((r) => r.key === key)) return;
    const argsSummary = summarizePermissionArgs(facts, toolInput, 260);
    const summary = argsSummary ? `${facts.toolName}: ${argsSummary}` : facts.toolName;
    const request = { id: `g${randomUUID().slice(0, 6)}`, key, summary: tail(summary, 300), reason: tail(reason, 300), at: this.iso() };
    this.store.runMutation(() => { member.grantRequests = [...(member.grantRequests ?? []), request].slice(-20); });
    this.hostPost(session, `@coordinator [permission] @${member.name} 的请求被自动拒绝：${request.summary}（${request.reason}）。如确有必要：先在主对话里征得人的同意，再在人回复的那一轮调用 swarm(action="grant", name="${member.name}", request="${request.id}") 放行一次。`);
  }

  /**
   * The tier the member's CLI runs at. Codex keeps its OS sandbox under `full-auto` (approvals
   * off, writes still confined) and Claude its own `auto` reviewer behind the boundary hook, so
   * they run there directly; other CLIs stay at `workspace-write` and the host answers their
   * prompts with the autonomy rule instead.
   */
  private driverPolicy(session: SwarmSession, member: SwarmMember): AgentSessionPolicy {
    const effective = effectiveMemberPolicy(session, member);
    if (effective === 'read-only') return 'read-only';
    return effective === 'full-auto' && (member.cliId === 'codex' || member.cliId === 'claude') ? 'full-auto' : 'workspace-write';
  }

  private driverPermission(session: SwarmSession, member: SwarmMember): AgentPermissionState {
    const policy = this.driverPolicy(session, member);
    if (policy === 'read-only') return { permissionMode: 'ask', readOnly: true };
    if (policy === 'full-auto') return memberPermission(session, member);
    return { permissionMode: 'ask', readOnly: false };
  }

  private onTurnCompleted(memberId: string, turnKey: string, result: AgentTurnResult): void {
    const rt = this.runtime.get(memberId);
    const member = this.store.getMember(memberId);
    if (!rt || rt.stopping || !member || rt.turnKey !== turnKey) return;
    rt.turnKey = null;
    rt.activeTurnId = null;
    this.timelines.get(memberId)?.completeTurn({
      turnId: result.turnId, stopReason: result.stopReason, usage: result.usage, error: result.error,
      status: result.stopReason === 'completed' || result.stopReason === 'interrupted' ? result.stopReason : 'failed',
    });
    const session = this.store.getSession(member.swarmId);
    if (!session) return;
    const silent = member.postsThisTurn === 0;
    this.store.runMutation(() => {
      if (member.state === 'working') member.state = 'waiting';
      member.turnCount += 1;
      member.lastTurnText = result.finalText ? tail(result.finalText, 2_000) : null;
      member.lastError = result.error;
      member.providerSessionId = rt.driver.sessionId ?? member.providerSessionId;
      member.updatedAt = this.iso();
      session.budget.totalTurns += 1;
    });
    if (rt.auditStart) {
      const audit = turnGitChanges(member.cwd, rt.auditStart).then(changes => {
        if (!changes.length || this.store.isReadOnly()) return;
        this.store.runMutation(() => { member.lastBoundaryAudit = changes.join('；'); });
        this.hostPost(session, `[回合审计] @${member.name} 本轮期间：${member.lastBoundaryAudit}`);
      }).catch(error => console.warn('[swarm] turn audit failed:', error)).finally(() => this.audits.delete(memberId));
      this.audits.set(memberId, audit);
    }
    if (silent && member.state !== 'killed') {
      const text = result.finalText ? tail(result.finalText.trim(), 600) : '(无输出)';
      this.hostPost(session, `@coordinator [silent] @${member.name} 本轮结束但没有在看板发帖${result.error ? `（错误：${result.error}）` : ''}。末尾输出：${text}`);
    }
    if (session.budget.totalTurns >= session.budget.maxTurnsWarning && !session.budget.warnedAt) {
      this.store.runMutation(() => { session.budget.warnedAt = this.iso(); });
      this.hostPost(session, `@coordinator [budget] 本 Swarm 已累计 ${session.budget.totalTurns} 轮（软预算 ${session.budget.maxTurnsWarning}）。请主动收敛：收尾剩余工作并向人汇报，由人在「变更 / 工作树」里审阅合并。`);
    }
    this.stalled.delete(turnKey);
    const failure = classifyTurnFailure(result);
    if (failure?.kind === 'usage-limit') {
      const cooldownMs = usageLimitCooldownMs(failure);
      this.admission.noteLimit(member.cliId, this.now() + cooldownMs, result.error ?? result.stopReason);
      this.hostPost(session, `@coordinator [limit] @${member.name} 的 ${member.cliId} 报告了用量限额，约 ${Math.max(1, Math.ceil(cooldownMs / 60_000))} 分钟内宿主不再给这个 CLI 的成员开新回合；待投的唤醒届时自动继续，也可以改用其他 CLI 的成员。`);
    }
    this.checkOverlap(session, member);
    this.changed(session.id, 'member:turn-completed');
    this.admission.poke();
    this.pump(memberId);
  }

  /** Compares what this writer changed with the other live writers of the same repository (warning only). */
  private checkOverlap(session: SwarmSession, member: SwarmMember): void {
    const tracker = this.deps.overlaps;
    if (!tracker || member.readOnly || !member.worktreePath || member.integrationId || member.state === 'killed') return;
    void changedFilesSince(member.worktreePath, member.baseCommit).then((files) => {
      const live = this.store.getMember(member.id);
      const current = this.store.getSession(session.id);
      if (this.disposed || !files || !live || live.state === 'killed' || !current || current.phase === 'completed' || this.store.isReadOnly()) return;
      const found = tracker.update({ id: member.id, scope: current.repoRootPath, label: `@${member.name}`, files });
      if (found.length) this.hostPost(current, `@coordinator ${describeOverlap(`@${member.name}`, found)}`);
    }).catch(error => console.warn('[swarm] overlap check failed:', error));
  }

  private onDriverExitBookkeeping(memberId: string, rt: MemberRuntime, reason: string): void {
    this.admission.poke();
    const exitedTimeline = this.timelines.get(memberId);
    exitedTimeline?.endActiveTurn('failed', reason);
    exitedTimeline?.setMeta({ alive: false });
    this.tokens.revoke(rt.token);
    const member = this.store.getMember(memberId);
    if (!member || member.state === 'killed') return;
    const session = this.store.getSession(member.swarmId);
    const midTurn = member.state === 'working';
    this.store.runMutation(() => {
      member.state = 'stopped';
      member.lastError = reason;
      if (midTurn) member.lastOutcomeUnknown = true;
      member.updatedAt = this.iso();
    });
    if (session && midTurn) {
      this.hostPost(session, `@coordinator [exited] @${member.name} 的 ${member.cliId} 进程在本轮中退出：${reason}。结果未知，宿主不会重发；请查看改动后再 @ 它续做或 kill。`);
    }
  }

  private async onRequest(memberId: string, request: AgentRuntimeRequest): Promise<AgentRuntimeResponse> {
    const questionGuidance = 'Swarm members do not ask the person directly. Post the question to @coordinator on the board with post_message and carry on with what does not depend on it.';
    const member = this.store.getMember(memberId);
    if (!member) return { decision: 'decline', reason: request.kind === 'question' ? questionGuidance : UNATTENDED_DECLINE };
    if (request.kind !== 'question') {
      const verdict = this.answerApprovalByPolicy(member, request);
      if (verdict) {
        const accepted = 'decision' in verdict && verdict.decision === 'accept';
        const reason = !accepted && 'reason' in verdict && verdict.reason ? `（${tail(verdict.reason, 200)}）` : '';
        this.timelines.get(member.id)?.apply({
          type: 'notice', level: accepted ? 'info' : 'warning',
          text: `宿主权限策略${accepted ? '已允许' : '已拒绝'}：${approvalToolName(request.method)}${reason}`,
        });
        return verdict;
      }
    }
    if (this.deps.onMemberRequest) {
      const rt = this.runtime.get(memberId);
      if (rt) {
        rt.pendingRequests += 1;
        // Parked: the running slot goes to someone else while the person decides.
        this.admission.poke();
      }
      let response: AgentRuntimeResponse;
      try {
        response = await this.deps.onMemberRequest(member, request);
      } catch (error) {
        if (rt) rt.pendingRequests = Math.max(0, rt.pendingRequests - 1);
        this.admission.poke();
        throw error;
      }
      if (!rt) return response;
      rt.pendingRequests = Math.max(0, rt.pendingRequests - 1);
      // Another request still waits on the person: the member stays parked, this answer goes out now.
      if (rt.pendingRequests > 0) return response;
      rt.resuming = true;
      const admitted = await new Promise<boolean>((resolve) => this.admission.readmit({
        id: memberId, cliId: member.cliId,
        eligible: () => !this.disposed && this.runtime.get(memberId) === rt && !rt.stopping && rt.turnKey !== null,
        running: () => this.memberHoldsSlot(memberId),
      }, resolve));
      rt.resuming = false;
      if (!admitted) this.admission.poke();
      return admitted ? response : { decision: 'decline', reason: 'the member stopped before it could resume' };
    }
    return { decision: 'decline', reason: request.kind === 'question' ? questionGuidance : UNATTENDED_DECLINE };
  }

  /**
   * The unattended policy answer for one approval request, or null when it must wait for the
   * person's `onMemberRequest` hook (unreachable with the unattended Swarm settings, kept for
   * the S2 wiring). Confined writes and the read-only/verification whitelist accept; everything
   * else declines with guidance the member can adapt to.
   */
  private answerApprovalByPolicy(member: SwarmMember, request: AgentRuntimeRequest): AgentRuntimeResponse | null {
    const facts = permissionFactsFromRuntime(approvalToolName(request.method), request);
    const session = this.store.getSession(member.swarmId);
    // Hard I1/I2 invariants (worktree confinement, host-owned Git steps, no escalation) apply at
    // every tier and can never be granted or bypassed by a one-time grant.
    if (session) {
      const boundary = hardBoundaryProblem(facts, this.boundaryScope(session, member));
      if (boundary) {
        console.warn(`[swarm] auto-denied ${facts.toolName} for @${member.name}: ${boundary}`);
        return { decision: 'decline', reason: `Not allowed for Swarm members: ${boundary}. Do it another way inside your own worktree, or ask @coordinator on the board.` };
      }
    }
    const fallbackTier = member.readOnly ? 'read-only' : 'ask';
    const tier = session ? memberTier(session, member) : fallbackTier;
    if (request.personOnly) {
      // Only the person answers this exact request (e.g. a tool that needs their interaction): no
      // tier, allowlist or earlier same-key grant stands in for that answer.
      if (this.deps.onMemberRequest) return null;
      return { decision: 'decline', reason: 'Not answered for Swarm members: only the person can answer this request, and nobody is attending this member. Do it another way, or ask @coordinator on the board.' };
    }
    const key = grantKey(facts, request.toolInput);
    if (key && tier !== 'read-only' && member.grants?.includes(key)) {
      this.store.runMutation(() => { member.grants = (member.grants ?? []).filter((g) => g !== key); });
      return { decision: 'accept' };
    }
    // `accept-edits` and `autonomous` members get plain edits confined to their own worktree.
    if ((tier === 'accept-edits' || tier === 'autonomous') && isFileWritePermissionTool(facts.toolName) && !confinedWriteProblem(facts, member.cwd)) {
      return { decision: 'accept' };
    }
    if (session && tier === 'autonomous') {
      // Autonomous members: known worktree tools run; unknown external tools or disabled network are
      // refused and may be granted once by the person.
      const problem = autonomyProblem(facts, { ...this.boundaryScope(session, member), network: memberNetwork(session, member) });
      if (!problem) return { decision: 'accept' };
      console.warn(`[swarm] auto-denied ${facts.toolName} for @${member.name}: ${problem}`);
      const grantable = key !== null && member.roleKind === 'member';
      if (grantable) this.recordGrantRequest(session, member, facts, request.toolInput, key, problem);
      return { decision: 'decline', reason: `Not allowed for Swarm members: ${problem}.${grantable ? ' The coordinator can ask the person to grant it once; carry on with the rest meanwhile.' : ' Do it another way inside your own worktree, or ask @coordinator on the board.'}` };
    }
    const decision = evaluatePermissionRequest(facts, {
      settings: SWARM_PERMISSION_SETTINGS,
      // Every member workspace is confined to its own root: a member's worktree or the teammate's
      // worktree it inherits; read-only reviewers may also inspect active sibling member worktrees.
      worktreePath: member.cwd,
      ...(session && member.readOnly ? { readableRoots: this.readableMemberRoots(session.id) } : {}),
      verificationCommands: [],
      blockedInstruction: 'If the work cannot continue without it, post @coordinator on the board naming the exact command or access you need.',
    });
    if (decision.decision === 'allow') return { decision: 'accept' };
    if (decision.decision === 'deny') {
      // Unattended debugging needs a trail: one line per auto-denial, args already redacted.
      console.warn(`[swarm] auto-denied ${facts.toolName} for @${member.name}: ${decision.reason}`);
      // A read-only tier (the member's own flag or the coordinator's ceiling) never queues a write grant.
      if (session && member.roleKind === 'member' && tier !== 'read-only' && key) {
        this.recordGrantRequest(session, member, facts, request.toolInput, key, decision.reason);
      }
      return { decision: 'decline', reason: decision.guidance ?? decision.reason };
    }
    return null;
  }
}
