import { createHash, randomBytes, randomUUID, type Hash } from 'node:crypto';
import { expectsAgentCommits } from '../agent-runtime/git-delivery-policy.js';
import { isCommandTrusted, trustCommand, workstreamCommandScope } from '../shared/person-trust.js';
import type { OutboxPort } from '../agent-runtime/delivery-ports.js';
import { createReadStream, existsSync, type Stats } from 'node:fs';
import { lstat as lstatAsync, readFile, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AGENT_DRIVER_CAPABILITIES,
  AGENT_DRIVER_IDS,
  supportedPolicy,
  type AgentDriverId,
} from '../agent-drivers/driver-capabilities.js';
import { runGitCommand } from '../git/git-exec.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';
import type {
  AgentRuntimeRequest,
  AgentRuntimeResponse,
  AgentSessionDriver,
  AgentSessionEvents,
  AgentSessionPolicy,
  AgentTurnResult,
  TurnDelivery,
} from '../orchestration/agent-session-driver.js';
import { EXIT_CONFIRM_MS } from '../orchestration/agent-session-driver.js';
import { approvalToolName, headlessWorkerSupportError, headlessWorkerSupports, isHeadlessWorkerDriver } from '../orchestration/headless-workers.js';
import {
  confinedWriteProblem,
  evaluatePermissionRequest,
  isFileWritePermissionTool,
  permissionFactsFromRuntime,
  summarizePermissionArgs,
  type PermissionPolicySettings,
  type PermissionRequestFacts,
} from '../orchestration/permission-policy.js';
import {
  WorkerTimeline,
  type WorkerTimelineChange,
  type WorkerTimelineEvent,
  type WorkerTimelineMemoryNote,
  type WorkerTimelineNoticeItem,
  type WorkerTimelineSnapshot,
} from '../orchestration/worker-timeline.js';
import { prepareWorkerWorktreePlacement } from '../orchestration/worker-worktree-placement.js';
import { isWorkerPolicyCap, samePermissionState, workerPermissionState, type AgentPermissionState, type WorkerAutonomyTier, type WorkerPolicyCap } from '../orchestration/agent-permissions.js';
import { readTurnGitSnapshot, turnGitChanges } from '../git/worker-git.js';
import { autonomyProblem, effectiveMemberPolicy, hardBoundaryProblem, memberNetwork, memberTier, networkBoundaryProblem, type HardBoundaryScope } from '../agent-runtime/autonomy.js';
import { startAgentProcess, wireAgentEvents } from '../agent-runtime/agent-process.js';
import { launchAgentDriver } from '../agent-runtime/driver-launcher.js';
import { deliverSteer, HostTimeoutError, resolveSteerTurn, startTurnClassified, withHostTimeout } from '../agent-runtime/turn-delivery.js';
import { buildMemoryProtocol, loadBrainPrompt, prepareBrainPrompt, type BrainDelivery, type BrainPromptLoader } from '../agent-runtime/brain-prompt.js';
import { cleanupWorkstreamAgent } from './workstream-git-delivery.js';
import { WriterFence } from '../agent-runtime/writer-fence.js';
import { AgentAdmission, type AdmissionForecast } from '../agent-runtime/admission.js';
import { classifyTurnFailure, usageLimitCooldownMs } from '../agent-runtime/turn-failure.js';
import { changedFilesSince, type FileOverlap, type FileOverlapTracker } from '../agent-runtime/file-overlap.js';
import type { DurableTimelines } from '../agent-runtime/timeline-journal.js';
import { workstreamToolsForRole } from './workstream-permissions.js';
import { ORCHESTRATOR_HANDLE, ORCHESTRATOR_FORBIDDEN_CLIS, type NewAgentInput, type WorkstreamStore } from './workstream-store.js';
import {
  WorkstreamError,
  type Workstream,
  type WorkstreamAgent,
  type WorkstreamAutonomyConfig,
  type WorkstreamOutcomeSnapshot,
  type WorkstreamTask,
} from './workstream-types.js';

/**
 * D6: a CLI may be the resident Orchestrator only when the capability table says it can orchestrate
 * through MCP/bridge tools and resume its conversation.
 */
export function canServeAsOrchestrator(cliId: unknown): boolean {
  if (typeof cliId !== 'string' || !(AGENT_DRIVER_IDS as readonly string[]).includes(cliId)) return false;
  if (ORCHESTRATOR_FORBIDDEN_CLIS.has(cliId)) return false;
  const cap = AGENT_DRIVER_CAPABILITIES[cliId as AgentDriverId];
  return cap.orchestration && cap.resume;
}

type PolicyInputs = Pick<WorkstreamAgent, 'readOnly' | 'policyCap'>;

/** The tier a sub-agent works at: the Workstream ceiling, only ever lowered by the agent's `policyCap` (I3). */
export function resolveAgentTier(autonomy: WorkstreamAutonomyConfig, agent: PolicyInputs): WorkerAutonomyTier {
  return memberTier(autonomy, agent);
}

/** The legacy three-tier view of `resolveAgentTier`. */
export function resolveAgentPolicy(autonomy: WorkstreamAutonomyConfig, agent: PolicyInputs): AgentSessionPolicy {
  return effectiveMemberPolicy(autonomy, agent);
}

export function resolveAgentNetwork(autonomy: WorkstreamAutonomyConfig, agent: PolicyInputs): boolean {
  if (resolveAgentPolicy(autonomy, agent) === 'read-only') return false;
  return memberNetwork(autonomy, agent);
}

/**
 * The tier the CLI process runs at. Read-only uses the driver's enforced tier (degrading only to
 * asking, never to running unasked). Codex keeps its OS sandbox under full-auto and Claude its own
 * auto reviewer behind the boundary hook; other CLIs stay at workspace-write and the host answers
 * their prompts with the autonomy rule.
 */
export function driverPolicyFor(cliId: string, policy: AgentSessionPolicy): AgentSessionPolicy {
  const driver = (AGENT_DRIVER_IDS as readonly string[]).includes(cliId) ? cliId as AgentDriverId : 'codex';
  if (policy === 'read-only') {
    const enforced = supportedPolicy(driver, 'read-only');
    if (enforced !== 'read-only') throw new WorkstreamError('invalid_argument', `${cliId} 不能强制只读，不能运行只读 Agent。`);
    return enforced;
  }
  return policy === 'full-auto' && (cliId === 'codex' || cliId === 'claude') ? 'full-auto' : 'workspace-write';
}

export function driverPermissionFor(autonomy: WorkstreamAutonomyConfig, agent: PolicyInputs & { cliId: string }): AgentPermissionState {
  const policy = driverPolicyFor(agent.cliId, resolveAgentPolicy(autonomy, agent));
  if (policy === 'read-only') return { permissionMode: 'ask', readOnly: true };
  if (policy === 'full-auto') return workerPermissionState(autonomy.memberCeiling, agent);
  return { permissionMode: 'ask', readOnly: false };
}

/** What the host gives a launcher to start one sub-agent's session. */
export interface WorkstreamDriverLaunchSpec {
  workstreamId: string;
  agentId: string;
  handle: string;
  role: 'task-agent' | 'listener';
  cliId: string;
  cwd: string;
  policy: AgentSessionPolicy;
  permission?: AgentPermissionState;
  network: boolean;
  /** Sub-agents are always sandboxed workers: never unsandboxed access or a persisted "always" grant. */
  executionScope: 'sandboxed-worker';
  /** The agent's own Workstream MCP credentials; the token is redacted from everything the driver reports. */
  credentials: { url: string; token: string };
  approvedTools: string[];
  requiredTool: string;
  developerInstructions: string;
  /** Provider conversation to rejoin. CLIs that resume at launch (Claude `--resume`) need it here, not only in `open`. */
  resumeSessionId: string | null;
  events: AgentSessionEvents;
}

export type WorkstreamDriverLauncher = (spec: WorkstreamDriverLaunchSpec) => AgentSessionDriver;

/** Real-CLI launcher for Workstream sub-agents on the shared agent launcher (Workstream plane). */
export function createWorkstreamDriverLauncher(opts: { mcpServerPath: string; nodePath: string | (() => string); userDataDir?: string }): WorkstreamDriverLauncher {
  return (spec) => {
    const driver = launchAgentDriver(opts, spec);
    if (!driver) throw new WorkstreamError('invalid_argument', `${spec.cliId} 不能作为 Workstream 子 Agent 运行。`);
    return driver;
  };
}

export interface WorktreeFactoryInput {
  repoRootPath: string;
  handle: string;
  taskId: string | null;
}

export interface PreparedWorktree {
  cwd: string;
  worktreePath: string;
  branch: string | null;
  baseCommit: string | null;
  ownsBranch: boolean;
}

export type WorktreeFactory = (input: WorktreeFactoryInput) => Promise<PreparedWorktree>;

const defaultWorktreeFactory: WorktreeFactory = async (input) => {
  const placed = await prepareWorkerWorktreePlacement({
    baseCwd: input.repoRootPath, taskId: input.taskId ?? input.handle, name: input.handle, worktree: true,
  });
  if (!placed.worktreePath || !placed.ownsWorktree) {
    throw new WorkstreamError('operation_rejected', `无法为 @${input.handle} 创建独立 worktree。`);
  }
  return { cwd: placed.cwd, worktreePath: placed.worktreePath, branch: placed.branch, baseCommit: placed.baseCommit, ownsBranch: placed.ownsBranch };
};

/** Store fields of a created worktree. */
export function placedWorkspace(placed: PreparedWorktree): Pick<NewAgentInput, 'workspaceMode' | 'cwd' | 'worktreePath' | 'branch' | 'baseCommit' | 'ownsBranch'> {
  return { workspaceMode: 'worktree', cwd: placed.cwd, worktreePath: placed.worktreePath, branch: placed.branch, baseCommit: placed.baseCommit, ownsBranch: placed.ownsBranch };
}

/**
 * A standalone agent whose own worktree is not created yet: recorded in worktree mode without a path
 * (its `cwd` is still the repo root, so it must never run). Durable, so a crash cannot unlock it.
 */
export function workspacePending(agent: Pick<WorkstreamAgent, 'role' | 'workspaceMode' | 'worktreePath' | 'integrationId'>): boolean {
  return (agent.role === 'task-agent' || agent.role === 'listener') && agent.workspaceMode === 'worktree' && !agent.worktreePath && !agent.integrationId;
}

export interface PendingPermissionRequest {
  id: string;
  workstreamId: string;
  agentId: string;
  handle: string;
  toolName: string;
  /** Tool plus normalized arguments; a one-time grant matches an identical retry. */
  key: string | null;
  summary: string;
  reason: string;
  at: string;
  /** A plain command the person may allow for the whole Workstream. */
  rememberable?: boolean;
}

export interface SpawnPlanInput {
  role: 'task-agent' | 'listener';
  title: string;
  handle: string;
  cliId: string;
  model?: string | null;
  effort?: string | null;
  repoId?: string | null;
  readOnly?: boolean;
  policyCap?: WorkerPolicyCap;
  taskId?: string | null;
}

export interface AgentOutcomeMeasurement {
  snapshot: WorkstreamOutcomeSnapshot;
  summary: {
    cwd: string;
    worktreeHead: string | null;
    statusPorcelain: string;
    diffStat: string;
    timelineSeq: number;
    recentTimeline: string[];
    lastTurnText: string | null;
    lastError: string | null;
    /** Set when the untracked files exceeded the hashing caps: the snapshot then never matches any measurement. */
    untrackedTruncated?: OutcomeUntrackedTruncation;
  };
}

/** Untracked files above these caps are not read: the measurement is marked truncated instead of blocking. */
export const OUTCOME_UNTRACKED_MAX_FILES = 500;
export const OUTCOME_UNTRACKED_MAX_BYTES = 32 * 1024 * 1024;
/** Prefix of the `dirtyHash` of a truncated measurement (followed by a fresh random nonce). */
export const OUTCOME_TRUNCATED_HASH_PREFIX = 'untracked-truncated:';

export interface OutcomeUntrackedTruncation {
  truncated: true;
  reason: 'files' | 'bytes';
  untrackedFiles: number;
  hashedFiles: number;
  hashedBytes: number;
  maxFiles: number;
  maxBytes: number;
  note: string;
}

export interface WorkstreamAgentRunnerDeps {
  brainPrompt?: BrainPromptLoader;
  store: WorkstreamStore;
  /** Without one, delivery fails as `not_accepted` (W2a wires the real CLIs). */
  launchDriver?: WorkstreamDriverLauncher;
  /** Asynchronous, bounded launch preparation (e.g. the sub-agent Git environment) run before `launchDriver`. */
  prepareLaunch?: (input: { cliId: string; cwd: string }) => Promise<void>;
  createWorktree?: WorktreeFactory;
  removeWorktree?: (agent: WorkstreamAgent, repoRootPath: string) => Promise<void>;
  /** Person terminals open in a directory (cleanup keeps such worktrees). */
  terminalsAt?: (path: string) => boolean;
  /** Issues the agent's in-memory Workstream MCP credentials for a fresh process. */
  issueCredentials: (agent: WorkstreamAgent) => { url: string; token: string };
  revokeCredentials: (agentId: string) => void;
  /** Installed headless CLIs; when given, spawning another CLI is refused. */
  availableClis?: () => readonly string[];
  buildPreamble?: (workstream: Workstream, agent: WorkstreamAgent, policy: AgentSessionPolicy) => string;
  /** Optional skill SOP (`SKILL.md` + `references/**`) prepended to the first turn of a fresh thread (never passed via CLI argv). */
  buildFirstTurnSkill?: (workstream: Workstream, agent: WorkstreamAgent) => string | null;
  onPermissionRequest?: (request: PendingPermissionRequest) => void;
  onPermissionSettled?: (request: PendingPermissionRequest, decision: 'accept' | 'decline', via: string) => void;
  /** `reported`: the agent told the Orchestrator during the turn; `hostInterrupted`: the host asked for this interrupt. */
  onTurnEnded?: (agent: WorkstreamAgent, result: AgentTurnResult, reported: boolean, hostInterrupted: boolean) => void;
  /**
   * A delivery failed. For `not_accepted` the messages stay queued and `retry` says when the host tries
   * again by itself (`retryInMs` null: the bounded backoff is spent and the next message retries).
   */
  onDeliveryFailed?: (agent: WorkstreamAgent, delivery: Exclude<TurnDelivery, { status: 'accepted' }>, retry?: DeliveryRetry) => void;
  /** Delays between automatic retries of a delivery the provider never took (default 5s, 30s, 2min). */
  deliveryRetryBackoffMs?: readonly number[];
  /** P4 outbox: CLI launches and turn dispatches are recorded before they start and settled with what was observed. */
  outbox?: OutboxPort;
  /** Live timeline patches of a sub-agent (the desktop coalesces them for the renderer). */
  onTimelinePatch?: (change: WorkerTimelineChange) => void;
  /** Models reported by a newly opened sub-agent driver, for populating provider model caches. */
  onDriverModels?: (cliId: string, models: CodexModelOption[]) => void;
  /**
   * Durable sub-agent history (runtime.db): every turn kept in full, read back a page at a time.
   */
  history?: DurableTimelines;
  /** Interval for the idle-dormancy sweep (0/undefined: no timer; call `stopIdleAgents` yourself). */
  dormancySweepMs?: number;
  /** Turn admission shared with Swarm members; absent: no cap and no cool-down bookkeeping across services. */
  admission?: AgentAdmission;
  /** The person paused this agent: its messages stay queued and no turn starts. */
  isPaused?: (workstreamId: string, agentId: string) => boolean;
  /** Start order when turns wait for a slot (lower first). */
  turnPriority?: (agent: WorkstreamAgent) => number;
  /**
   * A running turn that produced nothing, a delivery that has not handed its turn over, an approval
   * the person has not answered, or queued messages nothing will deliver any more (retries spent) for
   * this long is reported once through `onTurnStalled`, and once more
   * (`escalated`) at twice the limit (0: off). Never stops anything.
   */
  stallWarningMs?: () => number;
  onTurnStalled?: (agent: WorkstreamAgent, idleMs: number, info?: AgentStallInfo) => void;
  /** Host-side bound on `driver.open` (default 120s; 0 = none): the process is stopped behind the exit fence and the messages stay queued. */
  openTimeoutMs?: number;
  /** Host-side bound on `driver.startTurn` (default 60s; 0 = none): an unknown outcome, never re-sent (I4). */
  startTurnTimeoutMs?: number;
  /** `open` / `startTurn` timed out. `exitConfirmed` false: the process may still run, so its fence and running slot stay held. */
  onDeliveryTimeout?: (agent: WorkstreamAgent, info: { phase: 'open' | 'startTurn'; timeoutMs: number; exitConfirmed: boolean }) => void;
  /** Changed-file bookkeeping shared with Swarm members; absent: no overlap warnings. */
  overlaps?: FileOverlapTracker;
  onFileOverlap?: (agent: WorkstreamAgent, overlaps: FileOverlap[]) => void;
  /** Optional `lstat` seam for outcome-measurement fault injection (tests); sync or async. */
  lstat?: (path: string) => Stats | Promise<Stats>;
  /** Caps on the untracked files whose bytes an outcome measurement reads (defaults 500 files / 32 MiB). */
  outcomeHashLimits?: { maxFiles?: number; maxBytes?: number };
  now?: () => number;
}

export const DEFAULT_AGENT_OPEN_TIMEOUT_MS = 120_000;
export const DEFAULT_AGENT_START_TURN_TIMEOUT_MS = 60_000;
export const DEFAULT_DELIVERY_RETRY_BACKOFF_MS: readonly number[] = [5_000, 30_000, 120_000];

/** An automatic retry of a delivery the provider never took. */
export interface DeliveryRetry {
  /** Consecutive failed deliveries since the last accepted one (1-based). */
  attempt: number;
  /** Delay until the retry, or null once the backoff is spent. */
  retryInMs: number | null;
}

/**
 * What a stall notice is about: a silent running turn, a delivery stuck before its turn, an unanswered
 * approval, or queued messages that nothing will deliver (failed delivery with the retries spent).
 */
/** Twice the default stall reminder, for when the person turned reminders off. */
const STRANDED_FALLBACK_MS = 20 * 60_000;

export type AgentStallPhase = 'turn' | 'preparing' | 'delivering' | 'approval' | 'queued';
export interface AgentStallInfo {
  phase: AgentStallPhase;
  /** At least twice the warning limit: a louder notice, still no forced stop. */
  escalated: boolean;
}

interface QueuedMessage { id: string; text: string }
interface AgentQueue { workstreamId: string; messages: QueuedMessage[]; claimed: number }

interface AgentRuntime {
  auditStart?: Awaited<ReturnType<typeof readTurnGitSnapshot>>;
  workstreamId: string;
  driver: AgentSessionDriver;
  turnKey: string | null;
  reported?: boolean;
  /** The turn the host asked the provider to interrupt (InterruptAgent or the person). */
  interruptedTurn?: string | null;
  needsPreamble: boolean;
  /** Provider compacted context: reload memory briefing on the next turn without resending the preamble. */
  needsMemoryRefresh?: boolean;
  policy: AgentSessionPolicy;
  permission: AgentPermissionState;
  network: boolean;
  /** What the live conversation runs on; a change by the person goes along with the next turn. */
  model: string | null;
  effort: string | null;
  lastActivity: number;
  /** A host stop began: this process's events no longer change the agent, and nobody delivers to it. */
  stopping: boolean;
  /** Provider turn id of the running turn (from its `turn_started` event); the fence for a live steer. */
  activeTurnId: string | null;
}

/** What the service decides for one cross-CLI handoff; the runner owns the fence and the switch. */
export interface HandoffPlan {
  targetCli: string;
  model: string | null;
  effort: string | null;
  autoStart: boolean;
  reason: string | null;
  /** Runs inside the lifecycle hold before anything stops (the I4 unknown-outcome gate). */
  gate?: (agent: WorkstreamAgent) => Promise<void>;
  /** Builds the incoming CLI's first brief, after the old process confirmed its exit. */
  buildBrief: (agent: WorkstreamAgent, context: { fromCli: string; carried: readonly string[]; timeline: WorkerTimelineSnapshot | null }) => Promise<string>;
  /** How long to wait for a delivery that is opening the old process (default 15s). */
  deliverWaitMs?: number;
}

export interface HandoffOutcome {
  agent: WorkstreamAgent;
  fromCli: string;
  toCli: string;
  started: boolean;
  /** Queued messages of the old CLI carried into the brief (never dropped). */
  carriedMessages: number;
  /** An old process was running and was stopped behind the exit fence. */
  stoppedProcess: boolean;
  brief: string;
}

export type SteerFallbackReason =
  | 'driver_no_steer' | 'permission_paused' | 'waiting_on_user' | 'queue_non_empty' | 'turn_not_ready' | 'steer_rejected' | 'stopping';

/**
 * Outcome of a live steer. `steered`: the text joined the running turn and must not be queued
 * again. `steer_unknown`: it may have joined the turn, so it must not be sent again either.
 * `not_running` / `fallback_queued`: nothing reached the provider; the caller queues it.
 */
export type SteerAgentResult =
  | { outcome: 'steered'; turnId: string }
  | { outcome: 'steer_unknown'; error: string }
  | { outcome: 'not_running' }
  | { outcome: 'fallback_queued'; reason: SteerFallbackReason };

interface HeldRequest {
  record: PendingPermissionRequest;
  /** When the request started waiting for the person (stall sweep). */
  since: number;
  resolve: (response: AgentRuntimeResponse) => void;
  /** What was asked, so a later approval is checked against the ceiling at that moment. */
  facts: PermissionRequestFacts;
  toolInput?: string;
  personOnly: boolean;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const MAX_RECENT_TIMELINE = 20;
const MAX_RECENT_REQUESTS = 20;
const PERSON_ONLY_REASON = 'only the person can answer this request';
const READ_ONLY_POLICY: PermissionPolicySettings = { whitelistReadOnly: true, whitelistVerification: false, unattended: false, autoDenyAlertThreshold: 0 };
const QUESTION_GUIDANCE = 'Workstream sub-agents do not use the CLI\'s own question prompt. A task agent with a decision only the person can make queues it with the AskUser tool (non-blocking; the answer comes back as a message); anything else goes to the Orchestrator with SendMessage. Carry on with what does not depend on it.';

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

function grantKey(facts: PermissionRequestFacts, toolInput?: string): string | null {
  const detail = (facts.command ?? (facts.paths?.length ? facts.paths.join('\n') : toolInput ?? '')).trim().replace(/\s+/g, ' ');
  return detail ? `${facts.toolName.toLowerCase()}\n${detail}` : null;
}

/** Timeline handle of a standalone sub-agent (`WorkerTimeline.workerHandle`). */
export function workstreamAgentTimelineHandle(agentId: string): string {
  return `workstream:${agentId}`;
}

const STREAM_HASH_BYTES = 1024 * 1024;
export { EXIT_CONFIRM_MS };

/**
 * Hashes a file's bytes without blocking the main process (async read; larger files streamed).
 * Returns the bytes hashed, or null once the file holds more than `budget` bytes (it may grow while read).
 */
async function hashFileInto(hash: Hash, file: string, size: number, budget: number): Promise<number | null> {
  if (size > budget) return null;
  if (size <= STREAM_HASH_BYTES) {
    const bytes = await readFile(file);
    if (bytes.length > budget) return null;
    hash.update(bytes);
    return bytes.length;
  }
  return new Promise<number | null>((resolve, reject) => {
    let read = 0;
    const stream = createReadStream(file);
    stream.on('data', (chunk) => {
      read += chunk.length;
      if (read > budget) {
        stream.destroy();
        resolve(null);
        return;
      }
      hash.update(chunk);
    });
    stream.on('end', () => resolve(read));
    stream.on('error', reject);
  });
}

function describeTimeline(event: WorkerTimelineEvent): string | null {
  switch (event.type) {
    case 'turn_started': return 'turn started';
    case 'notice': return `${event.level}: ${tail(event.text, 200)}`;
    case 'item': {
      const item: Record<string, unknown> = { ...event.item };
      const label = [item.kind, item.title ?? item.command ?? item.status].filter((v) => typeof v === 'string' && v).join(' ');
      return label ? tail(label, 200) : null;
    }
    default: return null;
  }
}

/**
 * Headless runner for standalone `task-agent`s (and resident `listener`s): workspace preparation,
 * driver launch with per-agent Workstream MCP credentials, message delivery, the permission guard
 * built on `agent-runtime/autonomy.ts`, idle dormancy, and the I4 rules for deliveries whose outcome is unknown.
 */
export class WorkstreamAgentRunner {
  private readonly audits = new Map<string, Promise<void>>();
  /** Single-writer fence (I1): one registered process per agent, freed only on its OS exit. */
  private readonly runtimes = new WriterFence<AgentRuntime>({
    unconfirmedError: (closeError) => {
      const detail = closeError instanceof Error ? `：${closeError.message}` : '';
      return new WorkstreamError('operation_rejected', `无法确认 Agent 进程已退出${detail}；写入栅栏保持关闭，请先在系统进程管理器中人工确认并结束残留进程后再继续。`, { reason: 'stop_unconfirmed' });
    },
    onExited: (agentId, rt, hostStopped) => this.onProcessExited(agentId, rt, hostStopped),
  });
  private readonly queues = new Map<string, AgentQueue>();
  /** Worktrees being created for recorded agents (SpawnAgent returns before they exist). */
  private readonly preparing = new Map<string, Promise<void>>();
  private readonly delivering = new Set<string>();
  /** When each delivery in `delivering` began (stall sweep of the delivering phase). */
  private readonly deliveringSince = new Map<string, { since: number; workstreamId: string }>();
  /**
   * Agents whose `open` / `startTurn` timed out and whose process exit could not be confirmed: the
   * process may still run, so the agent keeps its running slot until the OS confirms the exit.
   */
  private readonly fencedHold = new Set<string>();
  private readonly held = new Map<string, HeldRequest>();
  /** Answers the person gave to parked agents, handed to the CLI once the agent has its slot back (A2). */
  private readonly resuming = new Map<string, Array<{ held: HeldRequest; response: AgentRuntimeResponse }>>();
  private readonly recentRequests = new Map<string, PendingPermissionRequest>();
  private readonly grants = new Map<string, Set<string>>();
  private readonly timelineSeqs = new Map<string, number>();
  private readonly timelines = new Map<string, string[]>();
  /** Header seq of a released live timeline, so a rebuilt one keeps the renderer's patch order. */
  private readonly releasedTimelineSeqs = new Map<string, number>();
  /** Lifecycle holds (archive, interrupt): no message is queued and no turn starts meanwhile. */
  private readonly holds = new Map<string, string>();
  private readonly turnWaiters = new Map<string, Array<() => void>>();
  private readonly deliverWaiters = new Map<string, Array<() => void>>();
  private readonly workerTimelines = new Map<string, WorkerTimeline>();
  /** Handoff briefs (autoStart=false) prepended to the next delivered turn of the new CLI. */
  private readonly pendingBriefs = new Map<string, QueuedMessage>();
  private readonly sweepTimer: ReturnType<typeof setInterval> | null;
  readonly admission: AgentAdmission;
  /** Stalls already reported (turn key, `deliver:` or `approval:` key) and at which level. */
  private readonly preparingSince = new Map<string, { since: number; workstreamId: string }>();
  private readonly stallMarks = new Map<string, { agentId: string; phase: AgentStallPhase; level: 'warned' | 'escalated'; ageMs: number }>();
  /** Automatic retries of deliveries the provider never took (messages still queued). */
  private readonly retries = new Map<string, { attempt: number; timer: ReturnType<typeof setTimeout> | null }>();
  /** A hung `open` (host timeout): its queue is retried only by a new message, never by a timer or an exit. */
  private readonly manualRetry = new Set<string>();
  /** First stall sweep that found an agent's queue with nothing left to deliver it. */
  private readonly strandedSince = new Map<string, number>();
  private closed = false;

  constructor(private readonly deps: WorkstreamAgentRunnerDeps) {
    const restored = deps.store.takeRestoredMessages();
    if (restored.length) {
      const owners = new Map(deps.store.listWorkstreams().flatMap(ws =>
        deps.store.listAgents(ws.id).map(agent => [agent.id, ws.id] as const)));
      for (const { agentId, id, text, brief } of restored) {
        const workstreamId = owners.get(agentId);
        if (!workstreamId) continue;
        if (brief) this.pendingBriefs.set(agentId, { id, text });
        else this.queueFor(workstreamId, agentId).messages.push({ id, text });
      }
    }
    this.admission = deps.admission ?? new AgentAdmission({ limits: () => ({ maxRunning: 0, maxRunningPerCli: 0 }) });
    const sweep = deps.dormancySweepMs ?? 0;
    this.sweepTimer = sweep > 0 ? setInterval(() => { void this.sweepDormancy(); }, sweep) : null;
    this.sweepTimer?.unref?.();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private repoRoot(workstream: Workstream, repoId: string | null): string {
    return workstream.repos.find((r) => r.repoId === repoId)?.rootPath ?? workstream.orchestratorCwd;
  }

  // Workspace preparation -------------------------------------------------------------------------

  /**
   * Validates a spawn and prepares the workspace: read-only agents (and listeners) work in the repo
   * root without a worktree; writable agents need a bound repo and get their own Git worktree while
   * `isolateWritableTasks` is on (I1). Returns the store input; nothing is persisted here.
   */
  async prepareAgent(workstream: Workstream, input: SpawnPlanInput): Promise<NewAgentInput> {
    const plan = this.planAgent(workstream, input);
    if (!plan.worktree) return plan.agent;
    const placed = await this.createAgentWorktree(plan.worktree);
    return { ...plan.agent, ...placedWorkspace(placed) };
  }

  /**
   * The synchronous half of `prepareAgent`: every validation, and the worktree still to create. A
   * worktree agent is recorded with `worktreePath: null` (see `workspacePending`) until it exists.
   * `inspectOnly`: read-only was asked for on a CLI that cannot enforce it, so the agent is recorded as
   * writable in its own worktree and has to be told not to edit.
   */
  planAgent(workstream: Workstream, input: SpawnPlanInput): { agent: NewAgentInput; worktree: WorktreeFactoryInput | null; inspectOnly: boolean } {
    let policyCap = input.policyCap;
    if (policyCap !== undefined && !isWorkerPolicyCap(policyCap)) {
      throw new WorkstreamError('invalid_argument', `无效的 policyCap：${String(policyCap)}`);
    }
    let readOnly = input.role === 'listener' || input.readOnly === true || policyCap === 'read-only';
    const cliId = String(input.cliId ?? '').trim();
    const inspectOnly = input.role === 'task-agent' && readOnly && isHeadlessWorkerDriver(cliId) && !headlessWorkerSupports(cliId, 'read-only');
    if (inspectOnly) {
      // The main checkout is out of the question; its own worktree is the only place it may run.
      const obstacle = resolveAgentPolicy(workstream.autonomy, { readOnly: false }) === 'read-only' ? '这个 Workstream 的权限天花板是只读'
        : !workstream.autonomy.isolateWritableTasks ? '这个 Workstream 关闭了独立 worktree 隔离'
          : !(input.repoId === undefined ? workstream.primaryRepoId : input.repoId) ? '没有绑定仓库' : null;
      if (obstacle) {
        throw new WorkstreamError('invalid_argument',
          `${cliId} 不能强制只读，只能改在独立 worktree 里运行；但${obstacle}，所以无法派发。请换用 codex、claude 或 pi；如果 CLI 是人在设置里固定的，请告诉人。`,
          { reason: 'read_only_unsupported' });
      }
      readOnly = false;
      if (policyCap === 'read-only') policyCap = undefined;
    }
    const policy = resolveAgentPolicy(workstream.autonomy, { readOnly, policyCap });
    if (!readOnly && policy === 'read-only') {
      throw new WorkstreamError('operation_rejected', '这个 Workstream 的权限天花板是只读，只能派发只读 Agent（readOnly=true）。');
    }
    this.assertSubAgentCli(workstream, { readOnly, policyCap }, cliId);
    const repoId = input.repoId === undefined ? workstream.primaryRepoId : input.repoId;
    const repo = repoId ? workstream.repos.find((r) => r.repoId === repoId) : undefined;
    if (repoId && !repo) throw new WorkstreamError('invalid_argument', `仓库未绑定：${repoId}`);
    const base: NewAgentInput = {
      role: input.role, title: input.title, handle: input.handle, cliId, model: input.model ?? null, effort: input.effort ?? null,
      readOnly, repoId: repo?.repoId ?? null, taskId: input.taskId ?? null, cwd: repo?.rootPath ?? workstream.orchestratorCwd,
      workspaceMode: 'inherit', ...(policyCap ? { policyCap } : {}),
    };
    if (readOnly) return { agent: base, worktree: null, inspectOnly };
    if (!repo) {
      throw new WorkstreamError('invalid_argument', '可写 task-agent 需要绑定仓库（repoId）；只产出共享文档的任务请用 readOnly=true。');
    }
    if (!workstream.autonomy.isolateWritableTasks) return { agent: base, worktree: null, inspectOnly };
    return {
      agent: { ...base, workspaceMode: 'worktree', worktreePath: null },
      worktree: { repoRootPath: repo.rootPath, handle: input.handle, taskId: input.taskId ?? null },
      inspectOnly,
    };
  }

  /** Creates a sub-agent's own worktree (slow on large repositories: a full checkout). */
  createAgentWorktree(input: WorktreeFactoryInput): Promise<PreparedWorktree> {
    return (this.deps.createWorktree ?? defaultWorktreeFactory)(input);
  }

  /**
   * Tracks a worktree being created for a recorded agent: no turn starts until it settles (and, after
   * a crash, until `workspacePending` clears). Queued messages are pumped again when it settles.
   */
  trackWorkspacePreparation(agentId: string, workstreamId: string, work: Promise<void>): void {
    const since = { since: this.now(), workstreamId };
    this.preparingSince.set(agentId, since);
    const tracked = work.catch((error) => console.error('[workstream] workspace preparation failed:', error)).finally(() => {
      if (this.preparing.get(agentId) === tracked) this.preparing.delete(agentId);
      if (this.preparingSince.get(agentId) === since) this.preparingSince.delete(agentId);
      this.repumpQueued(agentId);
    });
    this.preparing.set(agentId, tracked);
  }

  /** The worktree preparation in flight for this agent, if any (never rejects). */
  workspacePreparation(agentId: string): Promise<void> | undefined {
    return this.preparing.get(agentId);
  }

  /** Every preparation in flight (shutdown waits for them, bounded). */
  workspacePreparations(): Promise<void>[] {
    return [...this.preparing.values()];
  }

  /**
   * Whether `cliId` may run this sub-agent: a headless-capable CLI at the agent's tier and, when the
   * host reports them, one of the installed CLIs. Shared by SpawnAgent and HandoffAgent.
   */
  assertSubAgentCli(workstream: Workstream, agent: PolicyInputs, rawCliId: string): void {
    const cliId = String(rawCliId ?? '').trim();
    if (!cliId) throw new WorkstreamError('invalid_argument', '需要指定 CLI。');
    const policy = resolveAgentPolicy(workstream.autonomy, agent);
    const readOnly = agent.readOnly || policy === 'read-only';
    // A read-only agent runs in the main checkout, so its CLI must enforce read-only itself; a
    // degraded workspace-write tier there would let it edit the person's working tree.
    const refusal = headlessWorkerSupportError(cliId, readOnly ? 'read-only' : driverPolicyFor(cliId, policy));
    if (refusal) {
      throw new WorkstreamError('invalid_argument', agent.readOnly
        ? `${cliId} 不能强制只读，不能作为只读 Agent（它会在主检出目录里运行）。请换用 codex、claude 或 pi。`
        : refusal.message);
    }
    const installed = this.deps.availableClis?.();
    if (installed && !installed.includes(cliId)) throw new WorkstreamError('invalid_argument', `本机未安装或未启用 ${cliId}。`);
  }

  /**
   * Removes an archived agent's own worktree through the unified cleanup proof (`cleanupAgentWorktree`):
   * the directory goes only when clean and unused, the branch only when the delivery target contains it
   * or it has no commits since assignment (a branch pushed to its own upstream but not merged is kept).
   * Throws when the directory is kept; a kept branch is reported in the result. Never forces. A
   * temporary integration agent works in the host-owned integration worktree and never removes it.
   */
  async removeWorkspace(workstream: Workstream, agent: WorkstreamAgent): Promise<{ worktreeRemoved: boolean; branchDeleted: boolean; keptBranch: string[] | null }> {
    if (agent.workspaceMode !== 'worktree' || !agent.worktreePath || agent.integrationId) return { worktreeRemoved: false, branchDeleted: false, keptBranch: null };
    const repoRoot = this.repoRoot(workstream, agent.repoId);
    if (this.deps.removeWorktree) {
      await this.deps.removeWorktree(agent, repoRoot);
      return { worktreeRemoved: true, branchDeleted: agent.ownsBranch, keptBranch: null };
    }
    if (!existsSync(agent.worktreePath)) return { worktreeRemoved: false, branchDeleted: false, keptBranch: null };
    const live = this.hasLiveWriter(agent.id) || this.isRunning(agent.id);
    const result = await cleanupWorkstreamAgent({
      ws: workstream, agent, repoRootPath: repoRoot,
      activity: { users: live, terminals: this.deps.terminalsAt?.(agent.worktreePath) ?? false },
    });
    if (!result.ok) throw new WorkstreamError('operation_rejected', `无法清理 @${agent.handle} 的 worktree：${result.error}`);
    if (!result.worktreeRemoved && existsSync(agent.worktreePath)) {
      const reasons = result.kept.find((k) => k.object === 'worktree')?.reasons ?? [];
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 的 worktree 已保留：${reasons.join('；') || agent.worktreePath}`, { reason: 'worktree_kept', reasons });
    }
    const keptBranch = agent.ownsBranch && agent.branch && !result.branchDeleted ? result.kept.find((k) => k.object === 'branch')?.reasons ?? [] : null;
    return { worktreeRemoved: result.worktreeRemoved, branchDeleted: result.branchDeleted, keptBranch };
  }

  // Delivery -------------------------------------------------------------------------------------

  isRunning(agentId: string): boolean {
    return this.delivering.has(agentId) || Boolean(this.runtimes.get(agentId)?.turnKey);
  }

  /** The key of the turn running now, or null (also while the host is stopping the process). */
  currentTurn(agentId: string): string | null {
    const rt = this.runtimes.get(agentId);
    return rt && !rt.stopping ? rt.turnKey : null;
  }

  /** Why this agent's queued work would have to wait, counting agents that are still being prepared. */
  queueForecast(agent: WorkstreamAgent): AdmissionForecast | null {
    const priorityOf = (candidate: WorkstreamAgent) => this.deps.turnPriority?.(candidate);
    const others = [...this.queues].flatMap(([id, queue]) => {
      if (id === agent.id || !(this.wantsTurn(id) || this.delivering.has(id)) || this.isParked(id) || this.runtimes.get(id)?.turnKey) return [];
      const other = this.deps.store.getAgent(queue.workstreamId, id);
      return other ? [{ id, cliId: other.cliId, priority: priorityOf(other) }] : [];
    });
    return this.admission.forecast({ id: agent.id, cliId: agent.cliId, priority: priorityOf(agent) }, others);
  }

  hasRuntime(agentId: string): boolean {
    return this.runtimes.has(agentId);
  }

  /**
   * Waiting on the person: a held approval, or an answer waiting for the agent's slot back. A parked
   * agent keeps its process and writer fence but releases its admission slot (A2).
   */
  isParked(agentId: string): boolean {
    return this.resuming.has(agentId) || [...this.held.values()].some((h) => h.record.agentId === agentId);
  }

  /**
   * Whether the agent occupies an admission slot: a delivery or turn that is not parked, or a process
   * whose timed-out `open` / `startTurn` left an unconfirmed exit (held until the OS confirms it).
   */
  private holdsSlot(agentId: string): boolean {
    if (this.fencedHold.has(agentId)) return true;
    return !this.isParked(agentId) && (this.delivering.has(agentId) || Boolean(this.runtimes.get(agentId)?.turnKey));
  }

  /** The stall the last sweep reported for this agent, if it is still going on. */
  stallState(agentId: string): { phase: AgentStallPhase; minutes: number; escalated: boolean } | null {
    let found: { phase: AgentStallPhase; level: 'warned' | 'escalated'; ageMs: number } | null = null;
    for (const mark of this.stallMarks.values()) {
      if (mark.agentId !== agentId || (found && found.level === 'escalated')) continue;
      found = mark;
    }
    return found ? { phase: found.phase, minutes: Math.max(1, Math.round(found.ageMs / 60_000)), escalated: found.level === 'escalated' } : null;
  }

  /**
   * Minutes this agent's queue has had nothing left to deliver it, once the last stall reminder is out
   * (with reminders off: after `STRANDED_FALLBACK_MS`); null before that or when it can still go out.
   */
  strandedMinutes(agentId: string): number | null {
    const since = this.strandedSince.get(agentId);
    if (since === undefined || !this.isStranded(agentId)) return null;
    const age = this.now() - since;
    const reminders = (this.deps.stallWarningMs?.() ?? 0) > 0;
    const spent = reminders ? this.stallMarks.get(`queued:${agentId}:${since}`)?.level === 'escalated' : age >= STRANDED_FALLBACK_MS;
    return spent ? Math.max(1, Math.round(age / 60_000)) : null;
  }

  /**
   * True while a process of this agent may still write: a runtime is registered (possibly with a
   * stop that could not be confirmed) or a host stop is in flight. Outcome checks wait for false (I4).
   */
  hasLiveWriter(agentId: string): boolean {
    return this.runtimes.hasLiveWriter(agentId);
  }

  /** The lifecycle step holding this agent (archive, interrupt), if any. */
  lifecycleHold(agentId: string): string | null {
    return this.holds.get(agentId) ?? null;
  }

  /** Called after the desktop has restored permissions, Git records and the MCP endpoint. */
  resumePendingMessages(): void {
    for (const id of this.queues.keys()) if (this.mayStart(id)) this.pump(id);
  }

  private queueFor(workstreamId: string, agentId: string): AgentQueue {
    let queue = this.queues.get(agentId);
    if (!queue) {
      queue = { workstreamId, messages: [], claimed: 0 };
      this.queues.set(agentId, queue);
    }
    return queue;
  }

  private recordMessage(agentId: string, text: string, deferredBrief = false): QueuedMessage {
    const id = randomUUID();
    this.deps.store.stage({ method: 'recordWake', input: {
      id, queueKey: `task-agent:${agentId}`, priority: 'P1', kind: deferredBrief ? 'notice' : 'agent-message', text, at: this.now(),
    } });
    return { id, text };
  }

  private discardMessages(agentId: string, ids: string[], reason: string): void {
    if (ids.length) this.deps.store.stage({ method: 'dropWakes', input: { queueKey: `task-agent:${agentId}`, ids, reason, at: this.now() } });
  }

  /** Bind an async report to the turn that started it, even if saving overflow takes a while. */
  reportReceipt(agentId: string): () => void {
    const rt = this.runtimes.get(agentId);
    const turn = rt?.turnKey;
    return () => { if (turn && rt?.turnKey === turn) rt.reported = true; };
  }

  queuedMessages(agentId: string): number {
    return this.queues.get(agentId)?.messages.length ?? 0;
  }

  /** Queues a message and returns at once (fire and forget); the turn starts when the agent is idle. */
  enqueueMessage(workstreamId: string, agentId: string, message: string): WorkstreamAgent {
    if (this.closed) throw new WorkstreamError('operation_rejected', 'Workstream 运行时已关闭。');
    const hold = this.holds.get(agentId);
    if (hold) throw new WorkstreamError('operation_rejected', `这个 Agent 正在${hold}，请稍后再发消息。`, { reason: 'lifecycle_busy' });
    const halted = this.integrationHalt(workstreamId, agentId);
    if (halted) throw new WorkstreamError('operation_rejected', `${halted}：临时整合 Agent 不接收消息，也不会开始新的回合；由人恢复整合后再发。`, { reason: 'integration_paused' });
    const queue = this.queueFor(workstreamId, agentId);
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    const updated = this.deps.store.updateAgent(workstreamId, agentId, {
      pendingMessageCount: queue.messages.length + 1 - queue.claimed,
      ...(agent?.status === 'idle' ? { status: 'pending' as const } : {}),
    });
    queue.messages.push(this.recordMessage(agentId, message));
    // A new message gets a fresh retry budget and is tried at once.
    this.clearRetry(agentId);
    this.pump(agentId);
    return updated;
  }

  /**
   * Injects `text` into the agent's running provider turn (`driver.steer`). Never queues: on
   * `not_running` / `fallback_queued` the caller queues the message itself, so it is neither lost
   * nor doubled. A turn paused on a permission request or question, a compact turn, a stopping
   * process, a turn whose provider id is not known yet, or an agent with messages already queued
   * (a steer would overtake them) is never steered.
   */
  async steerAgent(workstreamId: string, agentId: string, text: string): Promise<SteerAgentResult> {
    const rt = this.runtimes.get(agentId);
    const fallback = (reason: SteerFallbackReason): SteerAgentResult => ({ outcome: 'fallback_queued', reason });
    if (this.queuedMessages(agentId) > 0) return fallback('queue_non_empty');
    if (!rt || rt.workstreamId !== workstreamId || rt.turnKey === null) {
      // A delivery that is opening the process takes the queued message into its turn.
      if (this.delivering.has(agentId)) return fallback('turn_not_ready');
      return rt?.stopping || this.runtimes.isStopInFlight(agentId) ? fallback('stopping') : { outcome: 'not_running' };
    }
    if (rt.stopping || this.runtimes.isStopInFlight(agentId) || this.holds.has(agentId) || this.closed || this.integrationHalt(workstreamId, agentId)) return fallback('stopping');
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    if (!agent || agent.lastOutcomeUnknown) return fallback('turn_not_ready');
    if (agent.waitingOn === 'permission' || this.isParked(agentId)) return fallback('permission_paused');
    if (agent.waitingOn === 'ask-user') return fallback('waiting_on_user');
    const target = resolveSteerTurn(rt, this.workerTimelines.get(agentId)?.activeTurn);
    if ('reason' in target) return fallback(target.reason);
    const { turnId } = target;
    const turnKey = rt.turnKey;
    const sent = await deliverSteer(rt.driver, turnId, text);
    if (sent.outcome === 'unknown') {
      // It may already be in the turn: never queue it again (the drivers' no-auto-resend rule).
      this.bumpTimeline(agentId, `live steer outcome unknown (${tail(sent.error, 160)}); not re-sent`);
      return { outcome: 'steer_unknown', error: sent.error };
    }
    if (sent.outcome === 'rejected') {
      this.bumpTimeline(agentId, `live steer not accepted (${tail(sent.error, 160)}); queued for the next turn`);
      return fallback('steer_rejected');
    }
    if (this.runtimes.get(agentId) === rt && rt.turnKey === turnKey) rt.lastActivity = this.now();
    this.bumpTimeline(agentId, `live steer injected into turn ${turnId}`);
    return { outcome: 'steered', turnId };
  }

  /** Drops the queued (not yet delivered) messages; returns how many were dropped. */
  dropQueue(workstreamId: string, agentId: string): number {
    const messages = this.queues.get(agentId)?.messages ?? [];
    const dropped = messages.length;
    this.discardMessages(agentId, messages.map(m => m.id), 'queue_dropped');
    this.clearRetry(agentId);
    this.queues.delete(agentId);
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    if (agent && !this.deps.store.isWorkstreamReadOnly(workstreamId) && (agent.pendingMessageCount !== 0 || agent.status === 'pending')) {
      this.deps.store.updateAgent(workstreamId, agentId, {
        pendingMessageCount: 0, ...(agent.status === 'pending' ? { status: 'idle' as const } : {}),
      });
    }
    return dropped;
  }

  pump(agentId: string): void {
    if (this.closed) return;
    setImmediate(() => {
      void this.deliver(agentId).catch(error => console.error('[workstream] dispatch stopped:', error));
    });
  }

  /** Re-enters dispatch for messages that are still queued once nothing blocks them any more. */
  private repumpQueued(agentId: string): void {
    // A runtime that is stopping (lost transport, unconfirmed stop) pumps again from its exit hook.
    if (this.queuedMessages(agentId) === 0 || this.manualRetry.has(agentId) || this.holds.has(agentId) || this.runtimes.isStopInFlight(agentId) || this.runtimes.get(agentId)?.stopping) return;
    this.pump(agentId);
  }

  /**
   * A delivery the provider never took left its messages queued: try again after a bounded backoff, so
   * a transient launch, open or `not_accepted` failure does not strand the queue until the next message.
   */
  private scheduleRetry(agentId: string): DeliveryRetry {
    const backoff = this.deps.deliveryRetryBackoffMs ?? DEFAULT_DELIVERY_RETRY_BACKOFF_MS;
    const entry = this.retries.get(agentId) ?? { attempt: 0, timer: null };
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    entry.attempt += 1;
    const delay = this.closed ? undefined : backoff[entry.attempt - 1];
    if (delay !== undefined) {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        this.pump(agentId);
      }, Math.max(0, delay));
      entry.timer.unref?.();
    }
    this.retries.set(agentId, entry);
    return { attempt: entry.attempt, retryInMs: delay ?? null };
  }

  private clearRetry(agentId: string): void {
    const entry = this.retries.get(agentId);
    if (entry?.timer) clearTimeout(entry.timer);
    this.retries.delete(agentId);
    this.manualRetry.delete(agentId);
  }

  /**
   * Not-accepted failure bookkeeping: a retry only while the messages are still queued for this agent.
   * A hung CLI (`open` timed out) is never relaunched by itself: the next message retries it.
   */
  private retryAfterFailure(workstreamId: string, agentId: string, hung = false): DeliveryRetry | undefined {
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    if (!agent || agent.lastOutcomeUnknown || this.deps.store.isWorkstreamReadOnly(workstreamId) || this.queuedMessages(agentId) === 0) return undefined;
    if (hung) {
      this.clearRetry(agentId);
      this.manualRetry.add(agentId);
      return undefined;
    }
    return this.scheduleRetry(agentId);
  }

  /**
   * A temporary integration agent whose integration is paused or taken over by the person must not
   * start a turn, take a steer, or relaunch: the person may be editing the integration worktree.
   */
  integrationHalt(workstreamId: string, agentId: string): string | null {
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    if (!agent?.integrationId) return null;
    const record = this.deps.store.getWorkstream(workstreamId)?.gitIntegration;
    if (!record || record.id !== agent.integrationId) return null;
    if (record.takenOverByPerson) return '整合已由人接管';
    return record.paused ? '整合已暂停' : null;
  }

  /** Whether a queued turn may start now: not closed, not held, and the agent is live and gate-free. */
  private mayStart(agentId: string): boolean {
    if (!this.wantsTurn(agentId) || this.preparing.has(agentId)) return false;
    const agent = this.deps.store.getAgent(this.queues.get(agentId)!.workstreamId, agentId);
    return Boolean(agent && !workspacePending(agent));
  }

  /** `mayStart` apart from a workspace that is still being created. */
  private wantsTurn(agentId: string): boolean {
    const queue = this.queues.get(agentId);
    if (queue && this.deps.isPaused?.(queue.workstreamId, agentId)) return false;
    if (this.closed || this.holds.has(agentId) || !queue || queue.messages.length === 0 || this.deps.store.isWorkstreamReadOnly(queue.workstreamId)) return false;
    const agent = this.deps.store.getAgent(queue.workstreamId, agentId);
    // Archived or unknown-outcome agents, and every agent of an archived Workstream, never start a
    // turn; the service gates before queueing, this is the last chokepoint.
    const workstream = this.deps.store.getWorkstream(queue.workstreamId);
    return Boolean(workstream && workstream.status !== 'archived' && agent && !agent.archived && !agent.lastOutcomeUnknown);
  }

  private async settleStop(agentId: string): Promise<void> {
    await this.runtimes.settle(agentId);
  }

  private async deliver(agentId: string): Promise<void> {
    if (this.audits.has(agentId)) await this.audits.get(agentId);
    if (this.closed || this.delivering.has(agentId) || this.runtimes.get(agentId)?.turnKey) return;
    const pending = this.queues.get(agentId);
    if (!pending?.messages.length) return;
    this.delivering.add(agentId);
    this.deliveringSince.set(agentId, { since: this.now(), workstreamId: pending.workstreamId });
    let admitted = false;
    let rollbackFreshMemory = () => {};
    try {
      // Single-writer fence: a host stop in flight (dormancy, interrupt, archive) finishes first.
      await this.settleStop(agentId);
      const queued = this.queues.get(agentId);
      const halted = queued ? this.integrationHalt(queued.workstreamId, agentId) : null;
      if (queued && halted) {
        // Kept messages would count as a live writer and block the person's resume.
        const dropped = this.dropQueue(queued.workstreamId, agentId);
        this.bumpTimeline(agentId, `${halted}; ${dropped} queued message(s) dropped, no turn started`);
        return;
      }
      if (!this.mayStart(agentId)) return;
      const queue = this.queues.get(agentId)!;
      const { workstreamId } = queue;
      await this.deps.store.flushWorkstreamDurable(workstreamId);
      if (this.queues.get(agentId) !== queue || !this.mayStart(agentId)) return;
      const gated = this.deps.store.getAgent(workstreamId, agentId)!;
      // Messages stay queued; the gate pumps this agent again when a slot frees or the cool-down ends.
      if (!this.admission.admit({
        id: agentId, cliId: gated.cliId, priority: this.deps.turnPriority?.(gated),
        eligible: () => this.mayStart(agentId) && !this.runtimes.get(agentId)?.turnKey && !this.integrationHalt(workstreamId, agentId),
        running: () => this.holdsSlot(agentId),
        pump: () => this.pump(agentId),
      })) return;
      admitted = true;
      const workstream = this.deps.store.getWorkstream(workstreamId)!;
      const agent = this.deps.store.getAgent(workstreamId, agentId)!;
      let rt: AgentRuntime;
      let policy: AgentSessionPolicy;
      const canWriteMemory = agent.role === 'task-agent';
      const memoryTarget = { kind: 'agent' as const, id: agentId, workstreamId };
      const memoryText = queue.messages.map(m => m.text).join('\n').slice(0, 2048);
      const exposure: BrainDelivery = {};
      let memoryAbort: AbortController | null = null;
      let auditPromise: Promise<Awaited<ReturnType<typeof readTurnGitSnapshot>>> | null = null;
      let preloadedMemoryPromise: Promise<string> | null = null;
      let fallbackMemoryPromise: Promise<string> | null = null;
      let freshMemoryLoaded = false;
      let freshThread = false;
      let memorySettled = false;
      let preparedBrainPromise: Promise<void> | null = null;
      rollbackFreshMemory = () => {
        if (!freshMemoryLoaded || memorySettled) return;
        freshMemoryLoaded = false;
        memorySettled = true;
        if (freshThread || !exposure.begin) {
          this.deps.brainPrompt?.reset?.(agent.id);
        } else {
          try {
            exposure.begin()(false);
          } catch {
            this.deps.brainPrompt?.reset?.(agent.id);
          }
        }
      };
      const abandonPreload = async () => {
        memoryAbort?.abort();
        await Promise.allSettled([auditPromise, preloadedMemoryPromise, fallbackMemoryPromise, preparedBrainPromise]);
        rollbackFreshMemory();
      };
      try {
        policy = resolveAgentPolicy(workstream.autonomy, agent);
        const permission = driverPermissionFor(workstream.autonomy, agent);
        const network = resolveAgentNetwork(workstream.autonomy, agent);
        let current = this.runtimes.get(agentId);
        if (current && (current.stopping || current.policy !== driverPolicyFor(agent.cliId, policy) || !samePermissionState(current.permission, permission) || current.network !== network)) {
          // A stop that was never confirmed, or the ceiling changed: rejoin the conversation in a fresh process.
          await this.stopInstance(agentId, current, 'restarting under a new tier');
          current = undefined;
        }
        if (!current && this.runtimes.has(agentId)) throw new Error('上一个进程尚未确认退出。');

        // Overlap memory preparation/loading with driver startup. Only warm processes start the boundary
        // Git snapshot up front; cold starts take the snapshot after `startDriver()` so user edits during
        // multi-second CLI cold boot are not misreported as first-turn boundary drift (M1).
        if (current) {
          auditPromise = readTurnGitSnapshot(agent.cwd).catch(() => ({ statuses: new Map<string, string>() }));
          freshThread = current.needsPreamble;
          const loadFresh = current.needsPreamble || current.needsMemoryRefresh === true;
          if (loadFresh && this.deps.brainPrompt) {
            freshMemoryLoaded = true;
            memoryAbort = new AbortController();
            preloadedMemoryPromise = loadBrainPrompt(this.deps.brainPrompt, {
              target: memoryTarget, delivery: exposure, text: memoryText,
              budget: current.needsPreamble ? { kind: 'first' } : { kind: 'rollover' },
              hasQuery: true, canWrite: canWriteMemory, signal: memoryAbort.signal,
            }).catch(() => '');
          } else {
            preparedBrainPromise = prepareBrainPrompt(this.deps.brainPrompt, memoryTarget).catch(() => undefined);
          }
          rt = current;
        } else if (!agent.providerSessionId) {
          // Fresh agent start: guaranteed non-resumed (`needsPreamble === true`), so reset before loading opening memory in parallel.
          freshThread = true;
          this.deps.brainPrompt?.reset?.(agent.id);
          if (this.deps.brainPrompt) {
            freshMemoryLoaded = true;
            memoryAbort = new AbortController();
            preloadedMemoryPromise = loadBrainPrompt(this.deps.brainPrompt, {
              target: memoryTarget, delivery: exposure, text: memoryText,
              budget: { kind: 'first' }, hasQuery: true, canWrite: canWriteMemory, signal: memoryAbort.signal,
            }).catch(() => '');
          }
          rt = await this.startDriver(workstream, agent, policy, permission, network, { skipBrainReset: true });
        } else {
          // Resuming an existing conversation: prepare memory binding concurrently; if resume falls back to fresh, load below.
          preparedBrainPromise = prepareBrainPrompt(this.deps.brainPrompt, memoryTarget).catch(() => undefined);
          rt = await this.startDriver(workstream, agent, policy, permission, network);
        }
      } catch (error) {
        await abandonPreload();
        // Nothing was handed to the provider yet, so the messages stay queued.
        const reason = error instanceof Error ? error.message : String(error);
        // A timed-out open already stopped its process behind the exit fence (`startAgentProcess`).
        if (error instanceof HostTimeoutError) this.onHostTimeout(workstreamId, agentId, error);
        const current = this.deps.store.getAgent(workstreamId, agentId);
        if (current && !current.lastOutcomeUnknown && !this.deps.store.isWorkstreamReadOnly(workstreamId)) {
          this.deps.store.updateAgent(workstreamId, agentId, { status: 'idle', pendingMessageCount: queue.messages.length, lastError: reason });
        }
        this.deps.onDeliveryFailed?.(current ?? agent, { status: 'not_accepted', reason }, this.retryAfterFailure(workstreamId, agentId, error instanceof HostTimeoutError));
        return;
      }
      freshThread = rt.needsPreamble;
      const loadFreshMemory = rt.needsPreamble || rt.needsMemoryRefresh === true;
      if (!auditPromise) {
        auditPromise = readTurnGitSnapshot(agent.cwd).catch(() => ({ statuses: new Map<string, string>() }));
      }
      if (!freshMemoryLoaded && loadFreshMemory && this.deps.brainPrompt) {
        freshMemoryLoaded = true;
        memoryAbort = new AbortController();
        fallbackMemoryPromise = (preparedBrainPromise ?? Promise.resolve())
          .then(() =>
            loadBrainPrompt(this.deps.brainPrompt, {
              target: memoryTarget, delivery: exposure, text: memoryText,
              budget: rt.needsPreamble ? { kind: 'first' } : { kind: 'rollover' },
              hasQuery: true, canWrite: canWriteMemory, signal: memoryAbort!.signal,
            }),
          )
          .catch(() => '');
      }
      const memory = await (
        preloadedMemoryPromise
        ?? fallbackMemoryPromise
        ?? (preparedBrainPromise ?? prepareBrainPrompt(this.deps.brainPrompt, memoryTarget)).then(() => '')
      );
      // Re-check after the await: an archive, interrupt, stop or shutdown may have begun meanwhile.
      if (this.queues.get(agentId) !== queue || !this.mayStart(agentId) || this.runtimes.get(agentId) !== rt || rt.stopping) {
        rollbackFreshMemory();
        if (this.runtimes.get(agentId) === rt && !rt.stopping && !this.holds.has(agentId) && !this.closed) {
          await this.stopInstance(agentId, rt, 'superseded before the turn started').catch(() => undefined);
        }
        return;
      }
      // The ceiling may have dropped while the driver opened: the messages stay queued, the wider
      // process stops behind the exit fence, and the next delivery reopens under the latest tier.
      const latestWorkstream = this.deps.store.getWorkstream(workstreamId);
      const latestAgent = this.deps.store.getAgent(workstreamId, agentId);
      if (!latestWorkstream || !latestAgent) {
        rollbackFreshMemory();
        return;
      }
      policy = resolveAgentPolicy(latestWorkstream.autonomy, latestAgent);
      const latestPermission = driverPermissionFor(latestWorkstream.autonomy, latestAgent);
      if (rt.policy !== driverPolicyFor(latestAgent.cliId, policy) || !samePermissionState(rt.permission, latestPermission) || rt.network !== resolveAgentNetwork(latestWorkstream.autonomy, latestAgent)) {
        rollbackFreshMemory();
        await this.stopInstance(agentId, rt, 'ceiling changed before the turn started').catch((error) => {
          this.bumpTimeline(agentId, `could not confirm the old process stopped: ${error instanceof Error ? error.message : String(error)}`);
        });
        if (!this.runtimes.has(agentId)) this.pump(agentId);
        return;
      }
      const turnKey = `${agentId}:${agent.turnCount + 1}:${randomUUID().slice(0, 8)}`;
      // Claim a fixed prefix. Messages arriving during the durable flush belong to the next turn.
      const brief = this.pendingBriefs.get(agentId);
      const ids = queue.messages.map(m => m.id);
      queue.claimed = ids.length;
      if (brief) ids.unshift(brief.id);
      const deliveryId = randomUUID();
      const at = this.now();
      this.deps.store.stage({ method: 'claimWakes', input: {
        queueKey: `task-agent:${agentId}`, deliveryId, ids, at, leaseUntil: at + 600_000,
      } });
      const settleMessages = (outcome: 'accepted' | 'not_accepted' | 'unknown') => {
        if (this.deps.store.isWorkstreamReadOnly(workstreamId)) return;
        this.deps.store.stage({ method: 'settleWakes', input: { deliveryId, outcome, at: this.now() } });
        if (outcome === 'not_accepted' && this.queues.get(agentId) !== queue) {
          this.discardMessages(agentId, ids.filter(id => id !== this.pendingBriefs.get(agentId)?.id), 'queue_dropped_during_send');
        }
      };
      // The dispatch intent commits with the running marker, before anything reaches the provider.
      const outboxId = this.deps.outbox?.begin({ kind: 'cli-turn', agentId, workstreamId, target: `@${latestAgent.handle} (${latestAgent.cliId})`,
        dedupeKey: turnKey, payload: { cliId: latestAgent.cliId, messages: queue.messages.length } }) ?? null;
      const cancelOutbox = (reason: string) => {
        settleMessages('not_accepted');
        if (outboxId && !this.deps.store.isWorkstreamReadOnly(workstreamId)) this.deps.outbox!.settle(outboxId, { state: 'cancelled', reason });
      };
      this.deps.store.updateAgent(workstreamId, agentId, { status: 'running', pendingMessageCount: 0, lastError: null });
      let auditStart: Awaited<ReturnType<typeof readTurnGitSnapshot>>;
      try {
        [, auditStart] = await Promise.all([
          this.deps.store.flushWorkstreamDurable(workstreamId),
          auditPromise,
        ]);
      } catch (error) {
        await abandonPreload();
        throw error;
      }
      rt.auditStart = auditStart;
      const claimed = queue.claimed;
      queue.claimed = 0;
      if (this.queues.get(agentId) !== queue || !this.mayStart(agentId) || this.runtimes.get(agentId) !== rt || rt.stopping || this.integrationHalt(workstreamId, agentId)) {
        rollbackFreshMemory();
        cancelOutbox('dispatch_aborted_before_send');
        // The marker was durable but dispatch never began. Do not strand a canceled delivery as running.
        if (!this.deps.store.isWorkstreamReadOnly(workstreamId) && this.deps.store.getAgent(workstreamId, agentId)?.status === 'running') {
          const pending = this.queuedMessages(agentId);
          this.deps.store.updateAgent(workstreamId, agentId, { status: pending ? 'pending' : 'idle', pendingMessageCount: pending });
        }
        return;
      }
      const currentWs = this.deps.store.getWorkstream(workstreamId)!;
      const currentAgent = this.deps.store.getAgent(workstreamId, agentId)!;
      if (rt.policy !== driverPolicyFor(currentAgent.cliId, resolveAgentPolicy(currentWs.autonomy, currentAgent)) ||
          !samePermissionState(rt.permission, driverPermissionFor(currentWs.autonomy, currentAgent)) ||
          rt.network !== resolveAgentNetwork(currentWs.autonomy, currentAgent)) {
        rollbackFreshMemory();
        cancelOutbox('ceiling_changed_before_send');
        this.deps.store.updateAgent(workstreamId, agentId, { status: 'pending', pendingMessageCount: queue.messages.length });
        await this.stopInstance(agentId, rt, 'ceiling changed during durable dispatch');
        this.pump(agentId);
        return;
      }
      let messages: QueuedMessage[] = [];
      let handoffBrief: string | undefined;
      let prompt: string;
      let correction: ReturnType<NonNullable<NonNullable<WorkstreamAgentRunnerDeps['brainPrompt']>['correction']>> | undefined;
      let recall: ReturnType<NonNullable<NonNullable<WorkstreamAgentRunnerDeps['brainPrompt']>['recall']>> | undefined;
      let settle: ((delivered: boolean) => void) | undefined;
      try {
        messages = queue.messages.splice(0, claimed);
        const joined = messages.length === 1 ? messages[0]!.text : messages.map((m, i) => `(${i + 1}) ${m.text}`).join('\n\n');
        handoffBrief = brief?.text;
        const body = handoffBrief ? `${handoffBrief}\n\n---\n\n${joined}` : joined;
        const skillSection = rt.needsPreamble ? this.deps.buildFirstTurnSkill?.(latestWorkstream, latestAgent)?.trim() || '' : '';
        prompt = rt.needsPreamble
          ? `${this.preamble(latestWorkstream, latestAgent, policy)}\n\n${skillSection ? `${skillSection}\n\n` : ''}${memory ?? ''}${body}`
          : `${memory ?? ''}${body}`;
        rt.reported = false;
        rt.turnKey = turnKey;
        rt.activeTurnId = null;
        rt.lastActivity = this.now();
        this.bumpTimeline(agentId, 'turn delivered');
        this.timelineFor(agent).beginTurn({ dispatchId: turnKey, prompt: body });
        correction = loadFreshMemory ? undefined : this.deps.brainPrompt?.correction?.(agentId, { hasQuery: true, canWrite: canWriteMemory });
        // A follow-up (SendMessage) recalls what its new instructions are about; messages from the
        // Orchestrator or the host are not the person's words, so they never carry the save nudge.
        if (!loadFreshMemory) {
          try { recall = this.deps.brainPrompt?.recall?.(agentId, joined.slice(0, 2048), { canWrite: false }); } catch { /* Never block a turn on memory. */ }
        }
        settle = exposure.begin?.();
        memorySettled = true;
      } catch (error) {
        // Nothing reached the provider: roll back preloaded memory, cancel the intent (never "unknown"), and keep messages queued.
        if (settle) {
          settle(false);
        } else {
          rollbackFreshMemory();
        }
        const reason = error instanceof Error ? error.message : String(error);
        cancelOutbox(`failed_before_send: ${reason}`.slice(0, 500));
        if (rt.turnKey === turnKey) {
          rt.turnKey = null;
          rt.activeTurnId = null;
        }
        this.workerTimelines.get(agentId)?.endActiveTurn('failed', reason);
        queue.messages.unshift(...messages);
        if (!this.deps.store.isWorkstreamReadOnly(workstreamId) && this.deps.store.getAgent(workstreamId, agentId)) {
          this.deps.store.updateAgent(workstreamId, agentId, { status: 'idle', pendingMessageCount: queue.messages.length, lastError: reason });
        }
        this.deps.onDeliveryFailed?.(this.deps.store.getAgent(workstreamId, agentId) ?? agent, { status: 'not_accepted', reason }, this.retryAfterFailure(workstreamId, agentId));
        return;
      }
      // The prompt may already be with the provider: only an explicit not_accepted may be retried (I4).
      // A startTurn that does not answer in time is unknown too: never re-sent.
      const turnTimeout: { error: HostTimeoutError | null } = { error: null };
      const delivery = await startTurnClassified(rt.driver, { turnKey, prompt: (correction?.text ?? '') + (recall?.text ?? '') + prompt, permission: rt.permission,
        ...(currentAgent.model && currentAgent.model !== rt.model ? { model: currentAgent.model } : {}),
        ...(currentAgent.effort !== rt.effort ? { effort: currentAgent.effort } : {}),
      }, {
        timeoutMs: this.deps.startTurnTimeoutMs ?? DEFAULT_AGENT_START_TURN_TIMEOUT_MS, label: latestAgent.cliId,
        onTimeout: (error) => { turnTimeout.error = error; },
      });
      settleMessages(delivery.status === 'unknown_acceptance' ? 'unknown' : delivery.status);
      settle?.(delivery.status !== 'not_accepted');
      if (outboxId && !this.deps.store.isWorkstreamReadOnly(workstreamId)) {
        const turnId = (delivery as { turnId?: unknown }).turnId;
        this.deps.outbox!.settle(outboxId, delivery.status === 'accepted'
          ? { state: 'acked', externalRef: typeof turnId === 'string' ? turnId : null }
          : { state: delivery.status === 'unknown_acceptance' ? 'unknown' : 'failed', reason: delivery.reason });
      }
      // Only a turn the provider never took keeps the brief for the retry.
      if (handoffBrief && delivery.status !== 'not_accepted') this.pendingBriefs.delete(agentId);
      if (delivery.status === 'accepted') {
        this.clearRetry(agentId);
        correction?.accepted();
        recall?.accepted();
        rt.needsPreamble = false;
        rt.needsMemoryRefresh = false;
        rt.model = currentAgent.model;
        rt.effort = currentAgent.effort;
        const deliveredTurnId = (delivery as { turnId?: unknown }).turnId;
        // A fast driver can complete before startTurn resolves. Its first confirm then
        // preceded settlement, and its pump may have found this dispatch still in flight.
        if (rt.turnKey !== turnKey && !this.deps.store.isWorkstreamReadOnly(workstreamId) &&
            (this.deps.store.getAgent(workstreamId, agentId)?.turnCount ?? 0) > agent.turnCount) {
          this.deps.store.stage({ method: 'confirmWakes', input: { queueKey: `task-agent:${agentId}`, at: this.now() } });
          this.pump(agentId);
        }
        if (rt.turnKey === turnKey && typeof deliveredTurnId === 'string' && deliveredTurnId) rt.activeTurnId ??= deliveredTurnId;
        return;
      }
      if (rt.turnKey === turnKey) {
        rt.turnKey = null;
        rt.activeTurnId = null;
      }
      this.workerTimelines.get(agentId)?.endActiveTurn('failed', delivery.reason);
      if (delivery.status === 'unknown_acceptance') {
        // It may be running already: the messages are consumed and never re-sent (I4). The old
        // writer is stopped and its exit awaited before anyone may inspect or acknowledge it.
        this.deps.store.markAgentOutcomeUnknown(workstreamId, agentId, `消息投递结果未知：${delivery.reason}`);
        await this.stopInstance(agentId, rt, 'delivery outcome unknown').catch((error) => {
          this.bumpTimeline(agentId, `could not confirm the old process stopped: ${error instanceof Error ? error.message : String(error)}`);
        });
        if (turnTimeout.error) this.onHostTimeout(workstreamId, agentId, turnTimeout.error);
      } else {
        if (this.queues.get(agentId) !== queue) return;
        queue.messages.unshift(...messages);
        this.deps.store.updateAgent(workstreamId, agentId, { status: 'idle', pendingMessageCount: queue.messages.length, lastError: delivery.reason });
      }
      this.deps.onDeliveryFailed?.(this.deps.store.getAgent(workstreamId, agentId) ?? agent, delivery,
        delivery.status === 'not_accepted' ? this.retryAfterFailure(workstreamId, agentId) : undefined);
    } finally {
      rollbackFreshMemory();
      this.delivering.delete(agentId);
      this.deliveringSince.delete(agentId);
      this.release(this.deliverWaiters, agentId);
      if (admitted) this.admission.poke();
    }
  }

  /**
   * `open` / `startTurn` timed out and its process was stopped behind the exit fence. An exit that
   * could not be confirmed keeps the fence closed and the running slot held until the OS confirms it.
   */
  private onHostTimeout(workstreamId: string, agentId: string, error: HostTimeoutError): void {
    const exitConfirmed = !this.runtimes.hasLiveWriter(agentId);
    if (!exitConfirmed) this.fencedHold.add(agentId);
    this.bumpTimeline(agentId, `${error.message}; ${exitConfirmed ? 'process stopped, exit confirmed' : 'process exit not confirmed: writer fence and running slot stay held'}`);
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    if (!agent || this.deps.store.isWorkstreamReadOnly(workstreamId)) return;
    try {
      this.deps.onDeliveryTimeout?.(agent, { phase: error.phase, timeoutMs: error.timeoutMs, exitConfirmed });
    } catch (listenerError) {
      console.warn('[workstream] delivery timeout listener failed:', listenerError);
    }
  }

  /** The OS confirmed the exit of a timed-out process: its running slot frees. */
  private releaseFencedHold(agentId: string): void {
    if (!this.runtimes.hasLiveWriter(agentId) && this.fencedHold.delete(agentId)) this.admission.poke();
  }

  private preamble(workstream: Workstream, agent: WorkstreamAgent, policy: AgentSessionPolicy): string {
    return (this.deps.buildPreamble ?? ((ws, a, p) => buildTaskAgentPreamble(ws, a, null, p)))(workstream, agent, policy);
  }

  private boundaryScope(workstream: Workstream, agent: WorkstreamAgent): HardBoundaryScope {
    return {
      worktreePath: agent.cwd,
      repoRootPath: this.repoRoot(workstream, agent.repoId),
      forbiddenRoots: [...workstream.repos.map((r) => r.rootPath), this.deps.store.rootDir()],
    };
  }

  /** Launches one process for the agent and registers it as the agent's runtime (not opened yet). */
  private launchRuntime(
    workstream: Workstream, agent: WorkstreamAgent, policy: AgentSessionPolicy, permission: AgentPermissionState, network: boolean, resumeSessionId: string | null,
  ): AgentRuntime {
    if (!this.deps.launchDriver) throw new Error('子 Agent 驱动尚未接线（W2a）。');
    const credentials = this.deps.issueCredentials(agent);
    const role = agent.role === 'listener' ? 'listener' : 'task-agent';
    let rt: AgentRuntime | null = null;
    const events = wireAgentEvents(this.runtimes, agent.id, () => rt, {
      boundary: (facts) => {
        const ws = this.deps.store.getWorkstream(workstream.id) ?? workstream;
        const currentAgent = this.deps.store.getAgent(ws.id, agent.id) ?? agent;
        return hardBoundaryProblem(facts, this.boundaryScope(ws, currentAgent))
          ?? networkBoundaryProblem(facts, resolveAgentNetwork(ws.autonomy, currentAgent));
      },
      onTimeline: (live, turnKey, event) => {
        live.lastActivity = this.now();
        this.bumpTimeline(agent.id, describeTimeline(event));
        const timeline = this.workerTimelines.get(agent.id);
        if (timeline?.activeTurn?.dispatchId === turnKey) timeline.apply(event);
      },
      onTurnCompleted: (current, turnKey, result) => this.onTurnCompleted(agent.id, current, turnKey, result),
      onRequest: (_live, request) => this.onRequest(workstream.id, agent.id, request),
      onContextCompacted: (live) => {
        this.deps.brainPrompt?.reset?.(agent.id);
        live.needsMemoryRefresh = true;
      },
      onLost: (current, reason) => this.onDriverLost(agent.id, current, reason),
    });
    const driverPolicy = driverPolicyFor(agent.cliId, policy);
    let driver: AgentSessionDriver;
    try {
      driver = this.deps.launchDriver({
        workstreamId: workstream.id, agentId: agent.id, handle: agent.handle, role, cliId: agent.cliId, cwd: agent.cwd,
        policy: driverPolicy, permission, network, executionScope: 'sandboxed-worker', credentials, approvedTools: [...workstreamToolsForRole(role)],
        requiredTool: 'SendMessage',
        developerInstructions: this.preamble(workstream, agent, policy), resumeSessionId, events,
      });
    } catch (error) {
      this.deps.revokeCredentials(agent.id);
      throw error;
    }
    rt = { workstreamId: workstream.id, driver, turnKey: null, needsPreamble: true, policy: driverPolicy, permission, network, model: agent.model, effort: agent.effort, lastActivity: this.now(), stopping: false, activeTurnId: null };
    // Only the OS exit releases the writer slot (a lost transport or a timed-out close does not).
    this.runtimes.register(agent.id, rt);
    return rt;
  }

  private openRuntime(rt: AgentRuntime, workstream: Workstream, agent: WorkstreamAgent, policy: AgentSessionPolicy, resumeSessionId: string | null): Promise<string> {
    return withHostTimeout(rt.driver.open({
      cwd: agent.cwd, model: agent.model, effort: agent.effort, policy: rt.policy, permission: rt.permission, network: rt.network, executionScope: 'sandboxed-worker',
      developerInstructions: this.preamble(workstream, agent, policy),
      ...(resumeSessionId ? { resumeSessionId } : {}),
    }), this.deps.openTimeoutMs ?? DEFAULT_AGENT_OPEN_TIMEOUT_MS, 'open', agent.cliId);
  }

  /**
   * Starts the agent's process. A stored conversation is rejoined; if that fails, the process that
   * was launched to resume (Claude takes `--resume` at launch and cannot drop it) is stopped and a
   * fresh process opens a new conversation, which gets the preamble again and is reported as such.
   */
  private async startDriver(
    workstream: Workstream, agent: WorkstreamAgent, policy: AgentSessionPolicy, permission: AgentPermissionState, network: boolean,
    opts?: { skipBrainReset?: boolean },
  ): Promise<AgentRuntime> {
    const resumeId = agent.providerSessionId;
    const resuming = new WeakSet<AgentRuntime>();
    // The launch intent is durable before a process can exist; an unconfirmed exit keeps it unknown.
    const launchId = this.deps.outbox?.begin({ kind: 'cli-launch', agentId: agent.id, workstreamId: workstream.id,
      target: `@${agent.handle} (${agent.cliId})`, dedupeKey: `${agent.id}:launch:${randomUUID().slice(0, 12)}`,
      payload: { cliId: agent.cliId, resume: Boolean(resumeId) } }) ?? null;
    if (launchId) await this.deps.store.flushDurable();
    const settleLaunch = (outcome: Parameters<OutboxPort['settle']>[1]) => {
      if (launchId && !this.deps.store.isWorkstreamReadOnly(workstream.id)) this.deps.outbox!.settle(launchId, outcome);
    };
    let started: Awaited<ReturnType<typeof startAgentProcess<AgentRuntime>>>;
    // A hung CLI is not retried in a fresh conversation: that would drop the stored one on a hang.
    let openTimedOut = false;
    try {
      started = await startAgentProcess<AgentRuntime>({
        resumeId,
        ...(this.deps.prepareLaunch ? { prepare: () => this.deps.prepareLaunch!({ cliId: agent.cliId, cwd: agent.cwd }) } : {}),
        launch: (resume) => {
          const rt = this.launchRuntime(workstream, agent, policy, permission, network, resume);
          if (resume) resuming.add(rt);
          return rt;
        },
        open: (rt, resume) => this.openRuntime(rt, workstream, agent, policy, resume).catch((error: unknown) => {
          if (error instanceof HostTimeoutError) openTimedOut = true;
          throw error;
        }),
        stop: (rt) => this.stopInstance(agent.id, rt, resuming.has(rt) ? 'resume failed' : 'open failed').then(() => undefined),
        mayRetry: () => !openTimedOut && !this.closed && !this.holds.has(agent.id) && !this.runtimes.has(agent.id),
        // Recorded before the fresh start, so a fresh start that also fails never loses why the resume failed.
        onResumeFailed: (reason) => {
          this.bumpTimeline(agent.id, `could not resume conversation ${resumeId} (${tail(reason, 160)}); starting a new one in a fresh process`);
          this.timelineFor(agent).setMeta({ alive: false });
          this.deps.store.updateAgent(workstream.id, agent.id, { lastError: `无法恢复原会话（${tail(reason, 200)}），已在新进程中开启新会话。` });
        },
      });
    } catch (error) {
      // Exit confirmed (or never launched): nothing runs. Still registered: the process may be alive.
      settleLaunch(this.runtimes.has(agent.id)
        ? { state: 'unknown', reason: error instanceof Error ? error.message : String(error) }
        : { state: 'failed', reason: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    settleLaunch({ state: 'acked', externalRef: started.sessionId });
    const offeredModels = started.rt.driver.models?.() ?? [];
    if (offeredModels.length > 0) this.deps.onDriverModels?.(agent.cliId, offeredModels);
    if (started.resumed) started.rt.needsPreamble = false;
    else if (!opts?.skipBrainReset) this.deps.brainPrompt?.reset?.(agent.id);
    this.deps.store.updateAgent(workstream.id, agent.id, { providerSessionId: started.sessionId });
    this.timelineFor(agent).setMeta({ alive: true, providerSessionId: started.sessionId });
    return started.rt;
  }

  private onTurnCompleted(agentId: string, rt: AgentRuntime, turnKey: string, result: AgentTurnResult): void {
    if (this.runtimes.get(agentId) !== rt || rt.stopping || rt.turnKey !== turnKey) return;
    rt.turnKey = null;
    rt.activeTurnId = null;
    rt.lastActivity = this.now();
    this.bumpTimeline(agentId, `turn ${result.stopReason}${result.error ? `: ${tail(result.error, 160)}` : ''}`);
    this.workerTimelines.get(agentId)?.completeTurn({
      turnId: result.turnId, stopReason: result.stopReason, usage: result.usage, error: result.error,
      status: result.stopReason === 'completed' || result.stopReason === 'interrupted' ? result.stopReason : 'failed',
    });
    this.release(this.turnWaiters, agentId);
    const agent = this.deps.store.getAgent(rt.workstreamId, agentId);
    if (!agent || this.deps.store.isWorkstreamReadOnly(rt.workstreamId)) return;
    this.deps.store.stage({ method: 'confirmWakes', input: { queueKey: `task-agent:${agentId}`, at: this.now() } });
    const queued = this.queuedMessages(agentId);
    const updated = this.deps.store.updateAgent(rt.workstreamId, agentId, {
      status: queued > 0 ? 'pending' : 'idle',
      turnCount: agent.turnCount + 1,
      lastTurnText: result.finalText ? tail(result.finalText, 2_000) : null,
      lastError: result.error,
      providerSessionId: rt.driver.sessionId ?? agent.providerSessionId,
      pendingMessageCount: queued,
    });
    if (rt.auditStart) {
      const audit = turnGitChanges(agent.cwd, rt.auditStart).then(changes => {
        if (!changes.length || !this.deps.store.getAgent(rt.workstreamId, agentId) || this.deps.store.isWorkstreamReadOnly(rt.workstreamId)) return;
        const lastBoundaryAudit = changes.join('；');
        this.deps.store.updateAgent(rt.workstreamId, agentId, { lastBoundaryAudit });
        this.deps.store.appendBoardEvent(rt.workstreamId, {
          kind: 'agent-outcome', from: 'host', to: [ORCHESTRATOR_HANDLE],
          summary: `[回合审计] @${agent.handle} 本轮期间：${lastBoundaryAudit}`,
        });
      }).catch(error => console.warn('[workstream] turn audit failed:', error)).finally(() => this.audits.delete(agentId));
      this.audits.set(agentId, audit);
    }
    this.stallMarks.delete(turnKey);
    const failure = classifyTurnFailure(result);
    if (failure?.kind === 'usage-limit') {
      this.admission.noteLimit(agent.cliId, this.now() + usageLimitCooldownMs(failure), result.error ?? result.stopReason);
    }
    this.checkOverlap(updated);
    try {
      this.deps.onTurnEnded?.(updated, result, Boolean(rt.reported), rt.interruptedTurn === turnKey);
    } catch (error) {
      console.warn('[workstream] turn listener failed:', error);
    }
    this.pump(agentId);
    this.admission.poke();
  }

  /** Compares what this writer changed with the other live writers of the same repository (warning only). */
  private checkOverlap(agent: WorkstreamAgent): void {
    const tracker = this.deps.overlaps;
    if (!tracker || agent.readOnly || agent.workspaceMode !== 'worktree' || !agent.worktreePath || agent.integrationId) return;
    void changedFilesSince(agent.worktreePath, agent.baseCommit).then((files) => {
      const live = this.deps.store.getAgent(agent.workstreamId, agent.id);
      const workstream = this.deps.store.getWorkstream(agent.workstreamId);
      if (this.closed || !files || !live || live.archived || !workstream || this.deps.store.isWorkstreamReadOnly(workstream.id)) return;
      const found = tracker.update({ id: agent.id, scope: this.repoRoot(workstream, live.repoId), label: `@${live.handle}`, files });
      if (found.length) this.deps.onFileOverlap?.(live, found);
    }).catch(error => console.warn('[workstream] overlap check failed:', error));
  }

  /**
   * Observability only (never stops anything): reports a running turn that produced nothing, a
   * delivery that has not handed its turn over (opening the process, starting the turn), and an
   * approval the person has not answered, once at `stallWarningMs` and once more at twice it.
   */
  sweepStalled(): string[] {
    const limit = this.deps.stallWarningMs?.() ?? 0;
    const found: string[] = [];
    const live = new Set<string>();
    const now = this.now();
    const report = (key: string, agentId: string, workstreamId: string, phase: AgentStallPhase, ageMs: number) => {
      live.add(key);
      if (!(limit > 0) || ageMs < limit) return;
      const level = ageMs >= 2 * limit ? 'escalated' : 'warned';
      const previous = this.stallMarks.get(key);
      if (previous) previous.ageMs = ageMs;
      if (previous && (previous.level === 'escalated' || previous.level === level)) return;
      const agent = this.deps.store.getAgent(workstreamId, agentId);
      if (!agent || agent.archived) return;
      this.stallMarks.set(key, { agentId, phase, level, ageMs });
      found.push(agentId);
      try {
        this.deps.onTurnStalled?.(agent, ageMs, { phase, escalated: level === 'escalated' });
      } catch (error) {
        console.warn('[workstream] stall listener failed:', error);
      }
    };
    for (const [agentId, { since, workstreamId }] of this.preparingSince) report(`prepare:${agentId}:${since}`, agentId, workstreamId, 'preparing', now - since);
    for (const [agentId, { since, workstreamId }] of this.deliveringSince) {
      // Once the turn key is set the turn clock below covers it.
      if (this.runtimes.get(agentId)?.turnKey) continue;
      report(`deliver:${agentId}:${since}`, agentId, workstreamId, 'delivering', now - since);
    }
    for (const [agentId, rt] of this.runtimes.entries()) {
      if (rt.turnKey) live.add(rt.turnKey);
      if (rt.stopping || !this.runtimes.isCurrent(agentId, rt)) continue;
      let oldest: HeldRequest | null = null;
      for (const held of this.held.values()) if (held.record.agentId === agentId && (!oldest || held.since < oldest.since)) oldest = held;
      // Waiting for the person is not a stall of the turn: its clock restarts when the answer goes out.
      if (oldest || this.resuming.has(agentId)) {
        rt.lastActivity = now;
        if (oldest) report(`approval:${oldest.record.id}`, agentId, rt.workstreamId, 'approval', now - oldest.since);
        continue;
      }
      const agent = this.deps.store.getAgent(rt.workstreamId, agentId);
      if (!agent || agent.waitingOn) {
        rt.lastActivity = now;
        continue;
      }
      if (rt.turnKey) report(rt.turnKey, agentId, rt.workstreamId, 'turn', now - rt.lastActivity);
    }
    // Queued messages that nothing will deliver: a failed delivery whose automatic retries are spent.
    for (const [agentId, queue] of this.queues) {
      if (!this.isStranded(agentId)) continue;
      const since = this.strandedSince.get(agentId) ?? now;
      this.strandedSince.set(agentId, since);
      report(`queued:${agentId}:${since}`, agentId, queue.workstreamId, 'queued', now - since);
    }
    for (const agentId of [...this.strandedSince.keys()]) if (!this.isStranded(agentId)) this.strandedSince.delete(agentId);
    for (const key of this.stallMarks.keys()) if (!live.has(key)) this.stallMarks.delete(key);
    return found;
  }

  /**
   * Messages are queued and may start, yet no delivery, turn, admission wait, pending retry or
   * approval will start them: only a new message (or the person) moves them now.
   */
  private isStranded(agentId: string): boolean {
    return this.queuedMessages(agentId) > 0 && this.mayStart(agentId) && !this.delivering.has(agentId) &&
      !this.runtimes.get(agentId)?.turnKey && !this.runtimes.isStopInFlight(agentId) && !this.retries.get(agentId)?.timer &&
      this.admission.waitReason(agentId) === null && !this.admission.isReadmitting(agentId) && !this.isParked(agentId);
  }

  /**
   * The transport ended (or the process died) without a host stop. It stays registered as a possible
   * writer until the OS confirms the exit, so no new process starts and no outcome check runs meanwhile (I1/I4).
   */
  private onDriverLost(agentId: string, rt: AgentRuntime, reason: string): void {
    this.release(this.turnWaiters, agentId);
    this.onUnexpectedExitBookkeeping(agentId, rt, reason);
    // A process that was already gone freed its slot at once: messages queued meanwhile go out now.
    this.repumpQueued(agentId);
  }

  /** The OS confirmed the process gone: the writer slot of that runtime is free. */
  private onProcessExited(agentId: string, rt: AgentRuntime, hostStopped: boolean): void {
    this.release(this.turnWaiters, agentId);
    this.releaseFencedHold(agentId);
    // Exited without a host stop or a transport notice: same as an unexpected exit.
    if (!hostStopped) this.onUnexpectedExitBookkeeping(agentId, rt, 'process exited');
    // A delivery refused while this process could still write ("not confirmed exited") can go now.
    this.repumpQueued(agentId);
  }

  private onUnexpectedExitBookkeeping(agentId: string, rt: AgentRuntime, reason: string): void {
    this.deps.revokeCredentials(agentId);
    this.declineHeld(agentId, 'agent process exited');
    const midTurn = rt.turnKey !== null;
    rt.turnKey = null;
    rt.activeTurnId = null;
    this.admission.poke();
    const timeline = this.workerTimelines.get(agentId);
    if (midTurn) timeline?.endActiveTurn('failed', reason);
    timeline?.setMeta({ alive: false });
    const agent = this.deps.store.getAgent(rt.workstreamId, agentId);
    if (!agent || agent.archived === 'computer-deleted' || this.deps.store.isWorkstreamReadOnly(rt.workstreamId)) return;
    if (midTurn) this.deps.store.markAgentOutcomeUnknown(rt.workstreamId, agentId, `${agent.cliId} 进程在本轮中退出：${reason}`);
    else if (agent.status !== 'idle' || agent.waitingOn) this.deps.store.updateAgent(rt.workstreamId, agentId, { status: 'idle', waitingOn: null, lastError: reason });
  }

  private release(waiters: Map<string, Array<() => void>>, agentId: string): void {
    const list = waiters.get(agentId);
    waiters.delete(agentId);
    for (const resolve of list ?? []) resolve();
  }

  private waitOn(waiters: Map<string, Array<() => void>>, agentId: string, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
      const list = waiters.get(agentId) ?? [];
      list.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
      waiters.set(agentId, list);
    });
  }

  // Live timeline and runtime.db history -------------------------------------------------------------

  private timelineFor(agent: Pick<WorkstreamAgent, 'id' | 'workstreamId' | 'cliId' | 'model' | 'readOnly' | 'providerSessionId'>): WorkerTimeline {
    let timeline = this.workerTimelines.get(agent.id);
    if (!timeline) {
      // Continue the saved history after a restart, so the next save never drops earlier turns.
      const handle = workstreamAgentTimelineHandle(agent.id);
      timeline = new WorkerTimeline({
        workerHandle: handle, cliId: agent.cliId, model: agent.model, readOnly: agent.readOnly,
        policy: agent.readOnly ? 'read-only' : 'workspace-write',
        ...(this.deps.history?.bind({
          id: handle, kind: 'workstream-agent', workstreamId: agent.workstreamId, agentId: agent.id, swarmId: null, cliId: agent.cliId,
        }, agent.providerSessionId ?? null) ?? {}),
        ...(this.releasedTimelineSeqs.has(agent.id) ? { seqBase: this.releasedTimelineSeqs.get(agent.id) } : {}),
        redact: (text) => this.runtimes.get(agent.id)?.driver.redactText(text) ?? text,
        now: () => this.now(),
        onPatch: (change) => {
          try {
            this.deps.onTimelinePatch?.(change);
          } catch (error) {
            console.warn('[workstream] timeline listener failed:', error);
          }
        },
      });
      this.releasedTimelineSeqs.delete(agent.id);
      timeline.setMeta({ alive: this.runtimes.has(agent.id), providerSessionId: agent.providerSessionId });
      this.workerTimelines.set(agent.id, timeline);
    }
    return timeline;
  }

  /** A sub-agent's live timeline in this process, or null if it never ran here. */
  agentTimeline(agentId: string): WorkerTimelineSnapshot | null {
    return this.workerTimelines.get(agentId)?.snapshot() ?? null;
  }

  /**
   * A sub-agent's timeline with the newest page of its durable history loaded; creates no process.
   * Without durable history: the live timeline only.
   */
  async loadedAgentTimeline(workstreamId: string, agentId: string): Promise<WorkerTimelineSnapshot | null> {
    const history = this.deps.history;
    const agent = history ? this.deps.store.getAgent(workstreamId, agentId) : undefined;
    if (!history || !agent) return this.agentTimeline(agentId);
    const timeline = this.timelineFor(agent);
    await history.load(workstreamAgentTimelineHandle(agentId), timeline);
    return timeline.snapshot();
  }

  get durableHistory(): boolean { return Boolean(this.deps.history); }

  /** Hands every buffered output tail to durable history (before the app drains it on exit). */
  flushHistory(): void {
    for (const timeline of this.workerTimelines.values()) timeline.flushHistory();
  }

  /**
   * Frees an agent's in-memory timelines once its process is stopped, after handing buffered output
   * to durable history. An archived agent (`forget: false`) can be revived: its outcome seq is kept
   * (ackTokens bind it, so it must never move backwards) and a rebuilt live timeline continues from
   * the released header seq and reloads its turns from durable history. `forget: true` (the agent
   * or its Workstream is gone) drops every trace. Without durable history the live timeline is the
   * only transcript, so an archived agent keeps it.
   */
  releaseAgentTimeline(agentId: string, opts: { forget?: boolean } = {}): void {
    if (!opts.forget && !this.deps.history) return;
    const timeline = this.workerTimelines.get(agentId);
    if (timeline) {
      timeline.flushHistory();
      this.workerTimelines.delete(agentId);
      if (!opts.forget) this.releasedTimelineSeqs.set(agentId, timeline.getHeader().seq);
    }
    this.timelines.delete(agentId);
    if (opts.forget) {
      this.timelineSeqs.delete(agentId);
      this.releasedTimelineSeqs.delete(agentId);
    }
  }

  /** Test and diagnostics view of what the runner still holds in memory for one agent. */
  timelineFootprint(agentId: string): { live: boolean; recent: number; seq: boolean; released: boolean } {
    return {
      live: this.workerTimelines.has(agentId),
      recent: this.timelines.get(agentId)?.length ?? 0,
      seq: this.timelineSeqs.has(agentId),
      released: this.releasedTimelineSeqs.has(agentId),
    };
  }

  // Timeline bookkeeping (in memory; the inspection token is bound to it) -------------------------

  private bumpTimeline(agentId: string, line: string | null): void {
    this.timelineSeqs.set(agentId, (this.timelineSeqs.get(agentId) ?? 0) + 1);
    if (!line) return;
    const list = this.timelines.get(agentId) ?? [];
    list.push(`${this.iso()} ${line}`);
    this.timelines.set(agentId, list.slice(-MAX_RECENT_TIMELINE));
  }

  timelineSeq(agentId: string): number {
    return this.timelineSeqs.get(agentId) ?? 0;
  }

  recentTimeline(agentId: string): string[] {
    return [...(this.timelines.get(agentId) ?? [])];
  }

  /**
   * Measures what the agent's workspace looks like right now: HEAD, a hash over the dirty state
   * (porcelain status, tracked diff and untracked file contents) and the timeline seq. The
   * Orchestrator's `ackToken` is bound to exactly this snapshot (I4).
   *
   * Fail-closed: for an agent that owns a workspace or repository, a missing directory, a failed
   * `git status` / `git diff` or a truncated diff throws `outcome_unmeasurable` instead of producing a
   * hash that could match later. Untracked files are read asynchronously (streamed above 1 MiB) up
   * to `OUTCOME_UNTRACKED_MAX_FILES` files and `OUTCOME_UNTRACKED_MAX_BYTES` bytes; beyond that the
   * measurement carries `untrackedTruncated` and a nonce `dirtyHash` that never equals any other
   * measurement, so it can never be read as clean or as unchanged.
   */
  async measureOutcome(agent: WorkstreamAgent): Promise<AgentOutcomeMeasurement> {
    const cwd = agent.worktreePath ?? agent.cwd;
    const strict = Boolean(agent.worktreePath || agent.workspaceMode === 'worktree' || agent.repoId);
    const timelineSeq = this.timelineSeq(agent.id);
    const base = { cwd, timelineSeq, recentTimeline: this.recentTimeline(agent.id), lastTurnText: agent.lastTurnText, lastError: agent.lastError };
    const empty: AgentOutcomeMeasurement = {
      snapshot: { worktreeHead: null, dirtyHash: null, timelineSeq },
      summary: { ...base, worktreeHead: null, statusPorcelain: '', diffStat: '' },
    };
    const unmeasurable = (why: string) => new WorkstreamError(
      'operation_rejected',
      `无法完整测量 @${agent.handle ?? agent.id} 的工作区（${why}），不能签发或核验 ackToken；请修复后重试，或由人在界面核对后确认。`,
      { reason: 'outcome_unmeasurable', cwd },
    );
    if (!existsSync(cwd)) {
      if (strict) throw unmeasurable('目录不存在');
      return empty;
    }
    const git = (args: string[], maxBytes = 4 * 1024 * 1024) => runGitCommand(args, { cwd, readOnly: true, timeoutMs: 30_000, maxBytes });
    const status = await git(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--untracked-files=all', '-z'], 16 * 1024 * 1024).catch(() => null);
    if (!status || status.exitCode !== 0 || status.truncated) {
      if (strict) {
        if (!status) throw unmeasurable('git status 无法运行');
        throw unmeasurable(status.truncated ? 'git status 输出被截断' : `git status 退出码 ${status.exitCode}`);
      }
      return empty;
    }
    const headRes = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    // Exit 1 is an unborn HEAD (no commit yet); anything else means HEAD could not be read.
    if (headRes.exitCode !== 0 && headRes.exitCode !== 1) throw unmeasurable(`无法读取 HEAD（退出码 ${headRes.exitCode}）`);
    const head = headRes.exitCode === 0 ? headRes.stdout.trim() || null : null;
    const range = head ? ['HEAD'] : [];
    // The index and the working tree are bound separately: two `MM` states whose staged content
    // differs must not share a hash. Either diff failing or truncating fails the measurement.
    const staged = await git(['-c', 'core.quotepath=false', 'diff', '--cached', '--binary', '--no-ext-diff'], 16 * 1024 * 1024);
    if (staged.exitCode !== 0 || staged.truncated) throw unmeasurable(staged.truncated ? 'git diff --cached 输出超过上限被截断' : `git diff --cached 退出码 ${staged.exitCode}`);
    const unstaged = await git(['-c', 'core.quotepath=false', 'diff', '--binary', '--no-ext-diff'], 16 * 1024 * 1024);
    if (unstaged.exitCode !== 0 || unstaged.truncated) throw unmeasurable(unstaged.truncated ? 'git diff 输出超过上限被截断' : `git diff 退出码 ${unstaged.exitCode}`);
    const stat = await git(['-c', 'core.quotepath=false', 'diff', '--stat', ...range]);
    const hash = createHash('sha256').update(status.stdout).update('\0index\0').update(staged.stdout).update('\0worktree\0').update(unstaged.stdout).update('\0');
    // `-z` entries are `XY path`, NUL-separated and never quoted (renames add the source as its own entry).
    const entries = status.stdout.split('\0').filter(Boolean);
    const untracked = entries.filter((entry) => entry.startsWith('?? ')).map((entry) => entry.slice(3));
    const maxFiles = this.deps.outcomeHashLimits?.maxFiles ?? OUTCOME_UNTRACKED_MAX_FILES;
    const maxBytes = this.deps.outcomeHashLimits?.maxBytes ?? OUTCOME_UNTRACKED_MAX_BYTES;
    let hashedFiles = 0;
    let hashedBytes = 0;
    let overflow: 'files' | 'bytes' | null = untracked.length > maxFiles ? 'files' : null;
    for (const rel of overflow ? [] : untracked) {
      const file = join(cwd, rel);
      hash.update(`\0${rel}\0`);
      try {
        // Never follow a symlink (it may point outside the worktree): bind its literal target instead.
        const info = await (this.deps.lstat ?? lstatAsync)(file);
        if (info.isSymbolicLink()) hash.update(`symlink:${await readlink(file)}`);
        else if (info.isFile()) {
          const read = await hashFileInto(hash, file, info.size, maxBytes - hashedBytes);
          if (read === null) {
            overflow = 'bytes';
            break;
          }
          hashedFiles += 1;
          hashedBytes += read;
        } else hash.update(`${info.isDirectory() ? 'dir' : 'other'}:${info.size}`);
      } catch (error) {
        // A path that vanished while measuring means the tree is still changing: measure again later.
        throw unmeasurable((error as NodeJS.ErrnoException | null)?.code === 'ENOENT' ? `未跟踪文件 ${rel} 在测量中消失` : `无法读取未跟踪文件 ${rel}`);
      }
    }
    const statusText = entries.join('\n');
    const summary = { ...base, worktreeHead: head, statusPorcelain: tail(statusText, 4_000), diffStat: tail(stat.stdout.trim(), 4_000) };
    if (overflow) {
      const limit = overflow === 'files'
        ? `${untracked.length} 个未跟踪文件超过 ${maxFiles} 个上限`
        : `未跟踪文件内容超过 ${Math.round(maxBytes / (1024 * 1024))} MiB 上限`;
      // Fail-closed: a partial hash could match a later state whose unread files changed, so this
      // snapshot is bound to a fresh nonce instead (never null, never equal to another measurement).
      return {
        snapshot: { worktreeHead: head, dirtyHash: `${OUTCOME_TRUNCATED_HASH_PREFIX}${randomBytes(16).toString('hex')}`, timelineSeq },
        summary: { ...summary, untrackedTruncated: {
          truncated: true, reason: overflow, untrackedFiles: untracked.length, hashedFiles, hashedBytes, maxFiles, maxBytes,
          note: `${limit}，未完整哈希（工作区并非干净）；此快照不会与任何后续测量匹配，不能用 ackToken 核验，需由人在界面核对后确认，或清理 / 忽略这些文件后重试。`,
        } },
      };
    }
    return { snapshot: { worktreeHead: head, dirtyHash: hash.digest('hex'), timelineSeq }, summary };
  }

  // Permission guard -----------------------------------------------------------------------------

  /**
   * The host's answer to one approval request, or `hold` to pause only this agent (I7). Hard I1/I2
   * boundaries (outside the own worktree, main checkout / sibling worktrees, host-owned Git steps,
   * sandbox escalation) are declined at every tier and can never be granted.
   */
  permissionVerdict(workstream: Workstream, agent: WorkstreamAgent, facts: PermissionRequestFacts, toolInput?: string, personOnly = false):
    | { kind: 'accept' }
    | { kind: 'decline'; reason: string; hard: boolean }
    | { kind: 'hold'; reason: string; key: string | null } {
    const scope = this.boundaryScope(workstream, agent);
    const boundary = hardBoundaryProblem(facts, scope);
    if (boundary) return { kind: 'decline', reason: boundary, hard: true };
    const key = grantKey(facts, toolInput);
    const tier = resolveAgentTier(workstream.autonomy, agent);
    // Read-only by the agent's own flag or by the inherited Workstream ceiling: same rules, and no
    // earlier one-time write grant is consumed.
    if (agent.readOnly || tier === 'read-only') {
      if (isFileWritePermissionTool(facts.toolName)) {
        return { kind: 'decline', reason: agent.readOnly ? 'this agent is read-only' : 'the Workstream ceiling is read-only', hard: true };
      }
      if (personOnly) return { kind: 'hold', reason: PERSON_ONLY_REASON, key: null };
      const verdict = evaluatePermissionRequest(facts, { settings: READ_ONLY_POLICY, worktreePath: agent.cwd, verificationCommands: [] });
      return verdict.decision === 'allow' ? { kind: 'accept' } : { kind: 'hold', reason: verdict.reason, key };
    }
    // Only the person answers this exact request (held under its own id); no tier and no earlier
    // same-key grant stands in for that answer.
    if (personOnly) return { kind: 'hold', reason: PERSON_ONLY_REASON, key: null };
    // The network switch wins over a remembered command: with it off the person is asked again.
    if (isCommandTrusted(workstreamCommandScope(workstream.id), facts.command)
      && !networkBoundaryProblem(facts, workstream.autonomy.memberCeiling.network === true)) return { kind: 'accept' };
    const grants = this.grants.get(agent.id);
    if (key && grants?.has(key)) {
      grants.delete(key);
      return { kind: 'accept' };
    }

    if (tier === 'autonomous') {
      const problem = autonomyProblem(facts, { ...scope, network: resolveAgentNetwork(workstream.autonomy, agent) });
      return problem ? { kind: 'hold', reason: problem, key } : { kind: 'accept' };
    }
    // `accept-edits`: plain file edits confined to the agent's own worktree; nothing else.
    if (tier === 'accept-edits' && isFileWritePermissionTool(facts.toolName) && !confinedWriteProblem(facts, agent.cwd)) return { kind: 'accept' };
    const verdict = evaluatePermissionRequest(facts, { settings: READ_ONLY_POLICY, worktreePath: agent.cwd, verificationCommands: [] });
    return verdict.decision === 'allow' ? { kind: 'accept' } : { kind: 'hold', reason: verdict.reason, key };
  }

  private async onRequest(workstreamId: string, agentId: string, request: AgentRuntimeRequest): Promise<AgentRuntimeResponse> {
    const workstream = this.deps.store.getWorkstream(workstreamId);
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    if (request.kind === 'question') {
      this.bumpTimeline(agentId, `native question declined: ${QUESTION_GUIDANCE}`);
      return { decision: 'decline', reason: QUESTION_GUIDANCE };
    }
    if (!workstream || !agent || agent.archived) return { decision: 'decline', reason: 'agent is archived' };
    const facts = permissionFactsFromRuntime(approvalToolName(request.method), request);
    const verdict = this.permissionVerdict(workstream, agent, facts, request.toolInput, request.personOnly === true);
    if (verdict.kind === 'accept') return { decision: 'accept' };
    if (verdict.kind === 'decline') {
      this.bumpTimeline(agentId, `host declined ${facts.toolName}: ${verdict.reason}`);
      return { decision: 'decline', reason: `Not allowed for Workstream sub-agents: ${verdict.reason}. This boundary cannot be granted; do it another way inside your own workspace or tell the Orchestrator with SendMessage.` };
    }
    const summary = summarizePermissionArgs(facts, request.toolInput, 260);
    const record: PendingPermissionRequest = {
      id: `perm_${randomBytes(4).toString('hex')}`, workstreamId, agentId, handle: agent.handle, toolName: facts.toolName,
      key: verdict.key, summary: tail(summary ? `${facts.toolName}: ${summary}` : facts.toolName, 300), reason: tail(verdict.reason, 300), at: this.iso(),
      rememberable: Boolean(facts.command?.trim()) && request.personOnly !== true && !this.effectiveReadOnly(workstreamId, agentId)
        && !networkBoundaryProblem(facts, workstream.autonomy.memberCeiling.network === true),
    };
    return new Promise<AgentRuntimeResponse>((resolve) => {
      const onAbort = () => this.settleHeld(record.id, 'decline', 'aborted', 'the turn ended before a decision', false);
      this.held.set(record.id, { record, since: this.now(), resolve, facts, toolInput: request.toolInput, personOnly: request.personOnly === true, signal: request.signal, onAbort });
      // Parked: the process and its writer fence stay, but the running slot goes to someone else (A2).
      this.admission.poke();
      this.recentRequests.set(record.id, record);
      while (this.recentRequests.size > MAX_RECENT_REQUESTS) this.recentRequests.delete(this.recentRequests.keys().next().value!);
      request.signal.addEventListener('abort', onAbort, { once: true });
      try {
        this.deps.store.updateAgent(workstreamId, agentId, { waitingOn: 'permission' });
      } catch (error) {
        console.warn('[workstream] could not mark waitingOn=permission:', error);
      }
      this.bumpTimeline(agentId, `waiting for permission ${record.id}: ${record.summary}`);
      try {
        this.deps.onPermissionRequest?.({ ...record });
      } catch (error) {
        console.warn('[workstream] permission listener failed:', error);
      }
    });
  }

  listPermissionRequests(workstreamId?: string): PendingPermissionRequest[] {
    return [...this.held.values()].map((h) => ({ ...h.record })).filter((r) => !workstreamId || r.workstreamId === workstreamId);
  }

  findPermissionRequest(requestId: string): { request: PendingPermissionRequest; pending: boolean } | null {
    const held = this.held.get(requestId);
    if (held) return { request: { ...held.record }, pending: true };
    const recent = this.recentRequests.get(requestId);
    return recent ? { request: { ...recent }, pending: false } : null;
  }

  /** The person approved or denied a held request (right-side panel, or a chat grant already person-checked). */
  settle(requestId: string, decision: 'accept' | 'decline', via: string, reason?: string): boolean {
    return this.settleHeld(requestId, decision, via, reason, true);
  }

  /**
   * Settles one held request. `resume`: the turn carries on after the answer, so once the agent's
   * last held request is answered the answer waits until admission gives the parked agent its slot
   * back (ahead of every other waiter). Without `resume` (the turn ended, the process is stopping or
   * the host shuts down) the answer goes out at once and no slot is taken.
   */
  private settleHeld(requestId: string, decision: 'accept' | 'decline', via: string, reason: string | undefined, resume: boolean): boolean {
    const held = this.held.get(requestId);
    if (!held) return false;
    const problem = decision === 'accept' ? this.settlementProblem(held) : null;
    if (problem) {
      // The ceiling dropped after the request was raised: an approval now would exceed it.
      this.settleHeld(requestId, 'decline', 'host', `Not allowed for Workstream sub-agents: ${problem}.`, resume);
      return false;
    }
    this.held.delete(requestId);
    if (held.onAbort) held.signal?.removeEventListener('abort', held.onAbort);
    const response: AgentRuntimeResponse = decision === 'accept' ? { decision: 'accept' } : { decision: 'decline', ...(reason ? { reason } : {}) };
    const { workstreamId, agentId } = held.record;
    const stillHeld = [...this.held.values()].some((h) => h.record.agentId === agentId);
    // With another request still waiting on the person the agent stays parked: answer this one now.
    if (resume && !stillHeld) this.resumeParked(workstreamId, agentId, held, response);
    else held.resolve(response);
    if (!stillHeld) {
      const agent = this.deps.store.getAgent(workstreamId, agentId);
      if (agent?.waitingOn === 'permission' && !this.deps.store.isWorkstreamReadOnly(workstreamId)) {
        try {
          this.deps.store.updateAgent(workstreamId, agentId, { waitingOn: null });
        } catch (error) {
          console.warn('[workstream] could not clear waitingOn:', error);
        }
      }
    }
    this.bumpTimeline(agentId, `permission ${requestId} ${decision === 'accept' ? 'granted' : 'declined'} (${via})`);
    try {
      this.deps.onPermissionSettled?.({ ...held.record }, decision, via);
    } catch (error) {
      console.warn('[workstream] permission listener failed:', error);
    }
    return true;
  }

  /** Allows this exact command for every agent of the Workstream from now on. */
  async trustHeldCommand(requestId: string): Promise<void> {
    const held = this.held.get(requestId);
    if (!held?.record.rememberable) throw new WorkstreamError('operation_rejected', '这个请求不能记住，只能放行一次。');
    const { workstreamId, summary } = held.record;
    await trustCommand(workstreamCommandScope(workstreamId), held.facts.command!, summary);
  }

  /** Lets waiting requests go on whose command is trusted by now, except the one being answered. */
  releaseTrusted(workstreamId: string, exceptId: string): void {
    for (const other of [...this.held.values()]) {
      if (other.record.id === exceptId || other.record.workstreamId !== workstreamId || !other.record.rememberable) continue;
      if (isCommandTrusted(workstreamCommandScope(workstreamId), other.facts.command)) this.settle(other.record.id, 'accept', 'trusted');
    }
  }

  /** A one-time grant: settles the held request, or lets an identical retry through once. Hard boundaries never reach here. */
  grantOnce(requestId: string, via: string, expectedAgentId: string): { granted: string; retryNeeded: boolean } {
    const found = this.findPermissionRequest(requestId);
    if (!found || found.request.agentId !== expectedAgentId) throw new WorkstreamError('not_found', `没有编号为 ${requestId} 的权限请求。`);
    if (found.pending) {
      const held = this.held.get(requestId)!;
      const problem = this.settlementProblem(held);
      // A refused accept declines the held request, so the agent is not left waiting on it.
      if (!this.settle(requestId, 'accept', via)) {
        throw new WorkstreamError('operation_rejected', `权限上限已降为只读，不能再放行这个请求（${problem ?? 'request already settled'}）。`, { reason: 'read_only_ceiling' });
      }
      return { granted: found.request.summary, retryNeeded: false };
    }
    if (!found.request.key) throw new WorkstreamError('operation_rejected', '这个请求没有可匹配的参数，无法一次性放行重试。');
    if (this.effectiveReadOnly(found.request.workstreamId, found.request.agentId)) {
      throw new WorkstreamError('operation_rejected', '权限上限是只读，不能一次性放行写入重试。', { reason: 'read_only_ceiling' });
    }
    const grants = this.grants.get(found.request.agentId) ?? new Set<string>();
    grants.add(found.request.key);
    this.grants.set(found.request.agentId, grants);
    return { granted: found.request.summary, retryNeeded: true };
  }

  /** Whether this agent's effective tier is read-only now: its own flag or the inherited ceiling. */
  private effectiveReadOnly(workstreamId: string, agentId: string): boolean {
    const workstream = this.deps.store.getWorkstream(workstreamId);
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    return !workstream || !agent || agent.readOnly || resolveAgentTier(workstream.autonomy, agent) === 'read-only';
  }

  /** Why accepting a held request would exceed the agent's latest ceiling, or null when it may be accepted. */
  private settlementProblem(held: HeldRequest): string | null {
    const { workstreamId, agentId } = held.record;
    const workstream = this.deps.store.getWorkstream(workstreamId);
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    if (!workstream || !agent || agent.archived) return 'the agent is gone';
    if (!this.effectiveReadOnly(workstreamId, agentId)) return null;
    // A process opened under a wider tier would run the approved step with its old sandbox.
    const rt = this.runtimes.get(agentId);
    if (rt && rt.policy !== 'read-only') return 'the Workstream ceiling became read-only after this request was raised';
    const verdict = this.permissionVerdict(workstream, agent, held.facts, held.toolInput, held.personOnly);
    return verdict.kind === 'decline' ? verdict.reason : null;
  }

  /**
   * After a Workstream ceiling change: agents now read-only lose their cached one-time grants, and
   * their held requests are declined unless the read-only rules allow them and the process already
   * runs read-only (a wider process would run the approved step under its old sandbox).
   */
  enforceCeiling(workstreamId: string): void {
    for (const agent of this.deps.store.listAgents(workstreamId)) {
      if (!this.effectiveReadOnly(workstreamId, agent.id)) continue;
      this.grants.delete(agent.id);
      for (const held of [...this.held.values()]) {
        if (held.record.agentId !== agent.id) continue;
        const problem = this.settlementProblem(held);
        if (problem) this.settle(held.record.id, 'decline', 'host', `Not allowed for Workstream sub-agents: ${problem}.`);
      }
    }
  }

  private declineHeld(agentId: string, reason: string): void {
    for (const held of [...this.held.values()]) {
      if (held.record.agentId === agentId) this.settleHeld(held.record.id, 'decline', 'host', reason, false);
    }
    // An answer still waiting for the slot is moot now: decline it and end the readmit (no slot taken).
    this.admission.cancelReadmit(agentId);
    this.flushResume(agentId, false);
  }

  /** The person answered a parked agent's last held request: it re-enters admission first (A2). */
  private resumeParked(workstreamId: string, agentId: string, held: HeldRequest, response: AgentRuntimeResponse): void {
    const list = this.resuming.get(agentId) ?? [];
    list.push({ held, response });
    this.resuming.set(agentId, list);
    const rt = this.runtimes.get(agentId);
    this.admission.readmit({
      id: agentId,
      cliId: this.deps.store.getAgent(workstreamId, agentId)?.cliId ?? '',
      eligible: () => this.resuming.has(agentId) && !this.closed && Boolean(rt) && this.runtimes.isCurrent(agentId, rt!) && !rt!.stopping &&
        (rt!.turnKey !== null || this.delivering.has(agentId)),
      running: () => this.holdsSlot(agentId),
    }, (admitted) => this.flushResume(agentId, admitted));
  }

  /** Hands the parked agent's answers to its CLI (admitted) or declines them (it stopped meanwhile). */
  private flushResume(agentId: string, admitted: boolean): void {
    const list = this.resuming.get(agentId);
    if (!list) return;
    this.resuming.delete(agentId);
    for (const { held, response } of list) {
      if (!admitted) {
        held.resolve({ decision: 'decline', reason: 'the agent stopped before it could resume' });
        continue;
      }
      // The ceiling may have dropped while the agent waited for its slot.
      const problem = 'decision' in response && response.decision === 'accept' ? this.settlementProblem(held) : null;
      if (problem) this.bumpTimeline(agentId, `permission ${held.record.id} declined on resume: ${problem}`);
      held.resolve(problem ? { decision: 'decline', reason: `Not allowed for Workstream sub-agents: ${problem}.` } : response);
    }
    if (admitted) this.bumpTimeline(agentId, 'resumed after the approval (running slot taken back)');
    else this.admission.poke();
  }

  // Lifecycle ------------------------------------------------------------------------------------

  /** Stops the agent's process (keeping `providerSessionId` and the worktree) and revokes its token. */
  async stopRuntime(agentId: string, reason = 'agent stopped'): Promise<{ midTurn: boolean }> {
    return this.stopInstance(agentId, null, reason);
  }

  /**
   * The single-writer stop (I1): declines held requests, revokes the token and closes the process,
   * keeping the runtime registered until `close` confirms the exit. A stop already in flight is
   * joined; `expected` limits the stop to that runtime (a newer one is left alone). When the exit
   * cannot be confirmed the runtime stays registered (so nobody delivers or acknowledges) and this throws.
   */
  private async stopInstance(agentId: string, expected: AgentRuntime | null, reason: string): Promise<{ midTurn: boolean }> {
    if (this.runtimes.isStopInFlight(agentId)) {
      try {
        await this.runtimes.stop(agentId);
      } finally {
        this.releaseFencedHold(agentId);
      }
      return { midTurn: false };
    }
    const rt = this.runtimes.get(agentId);
    if (expected && rt !== expected) return { midTurn: false };
    this.declineHeld(agentId, reason);
    this.deps.revokeCredentials(agentId);
    if (!rt) return { midTurn: false };
    const midTurn = rt.turnKey !== null;
    try {
      await this.runtimes.stop(agentId, rt);
      rt.turnKey = null;
      rt.activeTurnId = null;
      const timeline = this.workerTimelines.get(agentId);
      if (midTurn) timeline?.endActiveTurn('interrupted', reason);
      timeline?.setMeta({ alive: false });
    } finally {
      // Waiters learn the outcome now, also when the stop is refused as `stop_unconfirmed`.
      this.release(this.turnWaiters, agentId);
      this.releaseFencedHold(agentId);
    }
    return { midTurn };
  }

  /** Archive path: drops queued messages too. */
  async stopAgent(agentId: string): Promise<void> {
    const queue = this.queues.get(agentId);
    if (queue) this.dropQueue(queue.workstreamId, agentId);
    const brief = this.pendingBriefs.get(agentId);
    if (brief) this.discardMessages(agentId, [brief.id], 'agent_stopped');
    this.pendingBriefs.delete(agentId);
    this.grants.delete(agentId);
    this.clearRetry(agentId);
    this.strandedSince.delete(agentId);
    this.deps.overlaps?.forget(agentId);
    await this.stopRuntime(agentId);
    this.admission.forget(agentId);
  }

  /**
   * Runs one lifecycle step (archive, interrupt) exclusively: while it runs no message is queued
   * for the agent and no turn starts, so an archive can never be revived halfway (I1).
   */
  async withLifecycleHold<T>(agentId: string, label: string, fn: () => Promise<T>): Promise<T> {
    const current = this.holds.get(agentId);
    if (current) throw new WorkstreamError('operation_rejected', `这个 Agent 正在${current}，请稍后再试。`, { reason: 'lifecycle_busy' });
    this.holds.set(agentId, label);
    try {
      return await fn();
    } finally {
      this.holds.delete(agentId);
      // Turns that ended during the hold could not start the queued messages (a failed handoff keeps them).
      this.repumpQueued(agentId);
    }
  }

  /**
   * Soft interrupt (InterruptAgent): drops queued messages, then ends the running turn. The provider
   * is asked to stop the turn first; if it cannot (or does not finish in time) the process is stopped
   * through the fence and its exit confirmed. The conversation and worktree are kept, the agent
   * falls back to idle, and an idle agent is a no-op.
   * A pause keeps the queue and runs `onHeld` inside the hold, before anything is stopped.
   */
  async interrupt(workstreamId: string, agentId: string, opts: { timeoutMs?: number; reason?: string; label?: string; keepQueue?: boolean; onHeld?: () => Promise<void> } = {}):
    Promise<{ interrupted: boolean; via: 'turn' | 'process' | 'none'; dropped: number }> {
    return this.withLifecycleHold(agentId, opts.label ?? '中断', async () => {
      await opts.onHeld?.();
      const dropped = opts.keepQueue ? 0 : this.dropQueue(workstreamId, agentId);
      // A delivery that already started its turn finishes handing it over; one still opening stops itself.
      if (this.delivering.has(agentId)) await this.waitOn(this.deliverWaiters, agentId, opts.timeoutMs ?? 15_000);
      const rt = this.runtimes.get(agentId);
      if (!rt || rt.stopping || !rt.turnKey) return { interrupted: false, via: 'none' as const, dropped };
      const turnKey = rt.turnKey;
      const ended = this.waitOn(this.turnWaiters, agentId, opts.timeoutMs ?? 15_000);
      rt.interruptedTurn = turnKey;
      const asked = await rt.driver.interrupt().catch(() => false);
      if (asked && await ended && (this.runtimes.get(agentId) !== rt || rt.turnKey !== turnKey)) {
        this.bumpTimeline(agentId, `turn interrupted (${opts.reason ?? 'interrupt'})`);
        return { interrupted: true, via: 'turn' as const, dropped };
      }
      // The provider could not stop the turn: stop the process and wait until it has exited.
      await this.stopInstance(agentId, rt, opts.reason ?? 'interrupted');
      // No turn-completion receipt: the host cannot know how far a multi-step write got, so the
      // outcome is sticky-unknown (I4) even though the process is confirmed gone.
      if (this.deps.store.getAgent(workstreamId, agentId) && !this.deps.store.isWorkstreamReadOnly(workstreamId)) {
        this.deps.store.markAgentOutcomeUnknown(workstreamId, agentId, '本轮被强制中断（进程已停止，会话与工作区保留）；续做前须 InspectAgentOutcome + ackToken 或由人确认。');
      }
      this.bumpTimeline(agentId, `process stopped to interrupt the turn (${opts.reason ?? 'interrupt'})`);
      return { interrupted: true, via: 'process' as const, dropped };
    });
  }

  /**
   * Cross-CLI hot handoff (W3b): switches an idle sub-agent to another CLI on the same workspace.
   * Inside the lifecycle hold (no message, interrupt, archive or second handoff meanwhile) the I4
   * gate runs first, then the old process is stopped and its OS-level exit awaited (I1). When the
   * exit cannot be confirmed nothing changes: the CLI, conversation and queue stay as they were.
   * Afterwards the agent keeps its id, handle, task, worktree, branch and timeline, drops the old
   * provider conversation, and the new CLI gets the brief (with any queued messages) as its first turn.
   */
  async handoff(workstreamId: string, agentId: string, plan: HandoffPlan): Promise<HandoffOutcome> {
    if (this.closed) throw new WorkstreamError('operation_rejected', 'Workstream 运行时已关闭。');
    return this.withLifecycleHold(agentId, '切换 CLI', async () => {
      // A delivery that is opening the old process finishes first (it cannot start a turn under the hold).
      if (this.delivering.has(agentId)) await this.waitOn(this.deliverWaiters, agentId, plan.deliverWaitMs ?? 15_000);
      const before = this.deps.store.getAgent(workstreamId, agentId);
      if (!before) throw new WorkstreamError('not_found', `Agent 不存在：${agentId}`);
      if (this.delivering.has(agentId) || this.isRunning(agentId) || before.status === 'running' || before.waitingOn) {
        throw new WorkstreamError('operation_rejected', `@${before.handle} 正在执行回合；请先 InterruptAgent（或等它结束）再切换 CLI。`, { reason: 'agent_busy' });
      }
      await plan.gate?.(before);
      const fromCli = before.cliId;
      let stoppedProcess = false;
      if (this.hasLiveWriter(agentId)) {
        stoppedProcess = true;
        let failure: unknown = null;
        try {
          await this.stopInstance(agentId, null, `handoff to ${plan.targetCli}`);
        } catch (error) {
          failure = error;
        }
        if (this.hasLiveWriter(agentId)) {
          const detail = failure instanceof Error ? `：${failure.message}` : '';
          this.bumpTimeline(agentId, `handoff to ${plan.targetCli} aborted: the old process exit was not confirmed`);
          throw new WorkstreamError('operation_rejected', `无法确认 @${before.handle} 的旧 ${fromCli} 进程已退出，已放弃切换 CLI（CLI、会话与排队消息均未改动）${detail}`, { reason: 'stop_unconfirmed' });
        }
        if (failure) throw failure;
      } else {
        // No process: still make sure no stale prompt or token of the old CLI survives.
        this.declineHeld(agentId, `handoff to ${plan.targetCli}`);
        this.deps.revokeCredentials(agentId);
      }
      this.grants.delete(agentId);
      const current = this.deps.store.getAgent(workstreamId, agentId) ?? before;
      const queue = this.queues.get(agentId);
      const carried = queue?.messages.map(m => m.text) ?? [];
      const earlierBrief = this.pendingBriefs.get(agentId);
      if (earlierBrief) carried.unshift(earlierBrief.text);
      const timelineSnapshot = await this.loadedAgentTimeline(workstreamId, agentId);
      const brief = await plan.buildBrief(current, { fromCli, carried, timeline: timelineSnapshot });
      // Commit: the brief already carries the queued messages, so the queue is replaced, never lost.
      this.deps.store.stage({ method: 'dropWakes', input: { queueKey: `task-agent:${agentId}`, reason: 'handoff', at: this.now() } });
      this.queues.delete(agentId);
      this.pendingBriefs.delete(agentId);
      const message = this.recordMessage(agentId, brief, !plan.autoStart);
      if (plan.autoStart) this.queueFor(workstreamId, agentId).messages.push(message);
      else this.pendingBriefs.set(agentId, message);
      const updated = this.deps.store.updateAgent(workstreamId, agentId, {
        cliId: plan.targetCli, model: plan.model, effort: plan.effort, providerSessionId: null,
        status: plan.autoStart ? 'pending' : 'idle', waitingOn: null, lastError: null,
        pendingMessageCount: plan.autoStart ? 1 : 0,
      });
      const timeline = this.timelineFor(updated);
      timeline.setMeta({ cliId: plan.targetCli, model: plan.model, providerSessionId: null, alive: false });
      timeline.beginTurn({
        dispatchId: `handoff:${agentId}:${randomUUID().slice(0, 8)}`, origin: 'system',
        prompt: `[handoff] ${fromCli} → ${plan.targetCli}${plan.reason ? `：${tail(plan.reason, 400)}` : ''}`,
      });
      timeline.apply({
        type: 'notice', level: 'info',
        text: `CLI 热接力：${fromCli} → ${plan.targetCli}；同一 worktree${current.branch ? `（${current.branch}）` : ''}，新 CLI 开启新会话${carried.length ? `，携带 ${carried.length} 条排队消息` : ''}。`,
      });
      timeline.completeTurn({ status: 'completed', stopReason: 'handoff' });
      this.bumpTimeline(agentId, `handoff ${fromCli} → ${plan.targetCli}${stoppedProcess ? ' (old process exit confirmed)' : ''}`);
      // Starts after the hold is released (pump defers to the next macrotask).
      if (plan.autoStart) this.pump(agentId);
      return { agent: updated, fromCli, toCli: plan.targetCli, started: plan.autoStart, carriedMessages: carried.length, stoppedProcess, brief };
    });
  }

  /** The model and effort the agent's live process reports; null when it has none. */
  effectiveModel(agentId: string): { model: string | null; effort: string | null } | null {
    const rt = this.runtimes.get(agentId);
    if (!rt || rt.stopping) return null;
    // The driver still reports the previous choice until the next turn takes the new one along.
    const agent = this.deps.store.getAgent(rt.workstreamId, agentId);
    if (agent && (agent.model !== rt.model || agent.effort !== rt.effort)) return null;
    return { model: rt.driver.effectiveModel ?? null, effort: rt.driver.effectiveEffort ?? null };
  }

  /** A handoff brief waits for the next message (`autoStart: false`). */
  hasPendingBrief(agentId: string): boolean {
    return this.pendingBriefs.has(agentId);
  }

  /**
   * The person picks another model or effort on the same CLI. The conversation, worktree and queue
   * stay; the next turn (or the next process) takes the new values along.
   */
  async changeModel(workstreamId: string, agentId: string, next: { model: string | null; effort: string | null; note: string }): Promise<WorkstreamAgent> {
    if (this.closed) throw new WorkstreamError('operation_rejected', 'Workstream 运行时已关闭。');
    return this.withLifecycleHold(agentId, '修改模型', async () => {
      if (this.delivering.has(agentId)) await this.waitOn(this.deliverWaiters, agentId, 15_000);
      const before = this.deps.store.getAgent(workstreamId, agentId);
      if (!before) throw new WorkstreamError('not_found', `Agent 不存在：${agentId}`);
      if (this.delivering.has(agentId) || this.isRunning(agentId) || before.status === 'running' || this.isParked(agentId)) {
        throw new WorkstreamError('operation_rejected', `@${before.handle} 正在执行回合；请先暂停再切换模型。`, { reason: 'agent_busy' });
      }
      if (before.lastOutcomeUnknown) {
        throw new WorkstreamError('operation_rejected', `@${before.handle} 上一轮结果未知；请先「确认并继续」，再切换模型。`, { reason: 'outcome_unknown' });
      }
      // No turn parameter means "back to the CLI's own effort": only a fresh process returns there.
      if (before.effort && !next.effort && this.runtimes.has(agentId)) await this.stopInstance(agentId, null, 'reasoning effort reset');
      const updated = this.deps.store.updateAgent(workstreamId, agentId, { model: next.model, effort: next.effort, lastError: null });
      const timeline = this.timelineFor(updated);
      timeline.setMeta({ model: next.model });
      timeline.beginTurn({ dispatchId: `model:${agentId}:${randomUUID().slice(0, 8)}`, origin: 'system', prompt: '人切换了模型' });
      timeline.apply({ type: 'notice', level: 'info', text: next.note });
      timeline.completeTurn({ status: 'completed', stopReason: 'model-changed' });
      this.bumpTimeline(agentId, 'model changed by the person');
      // A delivery the old model refused gets a fresh try when the hold ends.
      this.clearRetry(agentId);
      return updated;
    });
  }

  /**
   * Idle agents past their Workstream's dormancy delay release their process (keeping the
   * conversation and worktree); a later SendMessage resumes it. Each runtime is judged by its own
   * Workstream's `idleDormancyMs` (0 disables dormancy there); `overrideIdleMs` applies one delay to all.
   * Every candidate is re-checked right before its stop, and only that runtime instance is stopped.
   */
  async stopIdleAgents(overrideIdleMs?: number): Promise<string[]> {
    const stopped: string[] = [];
    for (const [agentId, rt] of this.runtimes.entries()) {
      if (!this.runtimes.isCurrent(agentId, rt) || rt.stopping) continue;
      const idleMs = overrideIdleMs ?? this.deps.store.getWorkstream(rt.workstreamId)?.autonomy.idleDormancyMs ?? 0;
      if (!(idleMs > 0) || rt.turnKey || this.delivering.has(agentId) || this.holds.has(agentId)) continue;
      // The queue of a paused agent waits for the person, so it does not keep the process.
      if (this.queuedMessages(agentId) > 0 && !this.deps.isPaused?.(rt.workstreamId, agentId)) continue;
      if (this.isParked(agentId)) continue;
      if (this.now() - rt.lastActivity < idleMs) continue;
      const agent = this.deps.store.getAgent(rt.workstreamId, agentId);
      if (!agent?.providerSessionId) continue;
      try {
        await this.stopInstance(agentId, rt, 'idle dormancy');
      } catch (error) {
        console.warn('[workstream] dormancy stop failed:', error);
        continue;
      }
      if (this.runtimes.get(agentId) !== rt) stopped.push(agentId);
    }
    return stopped;
  }

  /** Records a collapsed project-memory update receipt on a sub-agent's active turn timeline. */
  noteMemoryUpdate(agentId: string, note: WorkerTimelineMemoryNote): void {
    const timeline = this.workerTimelines.get(agentId);
    const turn = timeline?.activeTurn;
    if (!timeline || !turn) return;
    const noticeId = `memory:${turn.key}`;
    const previous = turn.items.find((item): item is WorkerTimelineNoticeItem => item.kind === 'notice' && item.id === noticeId)?.memory;
    const merged: WorkerTimelineMemoryNote = {
      added: [...(previous?.added ?? []).filter((line) => !note.removed.includes(line)), ...note.added.filter((line) => !previous?.removed.includes(line))],
      removed: [...(previous?.removed ?? []).filter((line) => !note.added.includes(line)), ...note.removed.filter((line) => !previous?.added.includes(line))],
      topics: [...new Set([...(previous?.topics ?? []), ...note.topics])],
    };
    const parts = [
      merged.added.length && `新增 ${merged.added.length} 条`,
      merged.removed.length && `移出 ${merged.removed.length} 条`,
      merged.topics.length && `${merged.topics.length} 个主题文件`,
    ].filter(Boolean);
    timeline.noticeOnTurn(turn.key, { id: noticeId, level: 'info', text: `记忆已更新${parts.length ? ` · ${parts.join(' / ')}` : ''}`, memory: merged });
    this.bumpTimeline(agentId, 'memory updated');
  }

  private async sweepDormancy(): Promise<void> {
    await this.stopIdleAgents().catch(() => undefined);
    this.sweepStalled();
    this.admission.poke();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const agentId of [...this.retries.keys()]) this.clearRetry(agentId);
    for (const held of [...this.held.values()]) this.settleHeld(held.record.id, 'decline', 'host', 'host shutting down', false);
    for (const agentId of [...this.resuming.keys()]) {
      this.admission.cancelReadmit(agentId);
      this.flushResume(agentId, false);
    }
    // Keep queue identity until any in-flight pre-send cancellation has settled.
    const [, { released, unconfirmed }] = await Promise.all([
      Promise.all(this.audits.values()),
      this.runtimes.closeAll((agentId) => this.deps.revokeCredentials(agentId)),
    ]);
    for (const [agentId] of released) {
      this.release(this.turnWaiters, agentId);
      this.fencedHold.delete(agentId);
    }
    // Never clear the table on a failed shutdown: what is left may still be writing.
    if (unconfirmed.length) {
      throw new WorkstreamError('operation_rejected', `关闭时无法确认 ${unconfirmed.length} 个子 Agent 进程已退出：${unconfirmed.join(', ')}；写入栅栏保持关闭，请先在系统进程管理器中人工确认并结束残留进程后再继续。`, { reason: 'stop_unconfirmed', agentIds: unconfirmed });
    }
  }
}

// Prompts ----------------------------------------------------------------------------------------

/**
 * The Orchestrator's system rules: how it talks with the person, what it hands out and to how many, and
 * how it accepts work. Rare procedures live in the tool descriptions (`workstream-tool-defs.ts`) and in the
 * notices that raise them. Hard rules (permissions, worktrees, gates, crash acks) are enforced by the host.
 */
export function buildWorkstreamOrchestratorInstructions(
  workstream: Workstream,
  opts: {
    availableClis?: readonly string[]; tasks?: readonly WorkstreamTask[]; setupNotes?: string; memoryEnabled?: boolean; modelGuidance?: string; objective?: readonly string[];
    /** Widget tools mounted on this conversation; empty or absent while the person has widgets off. */
    widgetTools?: readonly string[];
  } = {},
): string {
  const repos = workstream.repos.map((r) => `- ${r.repoId}${r.repoId === workstream.primaryRepoId ? ' (primary)' : ''}: ${r.label} — ${r.rootPath} (target ${r.defaultBranch})`);
  const open = (opts.tasks ?? []).filter((t) => t.status !== 'done' && t.status !== 'canceled').slice(0, 20)
    .map((t) => `- ${t.id} [${t.status}] ${t.title}`);
  const autonomy = workstream.autonomy;
  return [
    `You are @orchestrator of the AhaStudio Workstream "${workstream.title}" (${workstream.id}). You talk with the person in this conversation, plan the work, hand it to sub-agents and check what comes back.`,
    ...(workstream.goal ? [`Mission: ${workstream.goal}`] : []),
    ...(opts.objective ?? []),
    `Your working directory: ${workstream.orchestratorCwd}. Installed sub-agent CLIs: ${(opts.availableClis ?? []).join(', ') || '(none)'}.`,
    'Repositories:',
    ...(repos.length ? repos : ['- (none bound)']),
    ...(open.length ? ['Open tasks:', ...open] : []),
    '',
    'Tools (Workstream MCP): CreateTask, ListTasks, ReadTask, UpdateTask, DeleteTask, SpawnAgent, ListAgents, ReadAgentTranscript, InspectAgentOutcome, SendMessage, InterruptAgent, HandoffAgent, RenameAgent, ArchiveAgent, AskUser, WithdrawAskUser, RequestAttention, ReportObjective, SpaceDoc, GitMergePreview, GitMerge, GitPush, GitCleanup, StartTaskSwarm (then also swarm, post_message, read_board, board_wait)'
      + `${opts.memoryEnabled !== false ? ', MemoryRead, MemoryRemember, MemoryForget' : ''}${opts.widgetTools?.length ? `, ${opts.widgetTools.join(', ')}` : ''}. Each tool's description holds its detailed rules: read it before an unusual step.`,
    '',
    'Talking with the person:',
    '- Start with the conclusion, then what it rests on, then what you suggest. After an investigation say what was found, how serious it is and what to do next; "it is finished" is not a result.',
    '- Use the person\'s own words. Leave out internal names (tool, field and status names, agent handles) unless the person uses them; say what they mean instead, such as "waiting for your review".',
    '- When you make a choice for them that changes what they get, say what you chose and why, so they can object. Ordinary implementation details need no mention.',
    '- Write only when there is something new to them. When a wake brings nothing new (a late or repeated report, a notice you already dealt with), end the turn without a message. Never remind twice about the same thing.',
    '',
    'Do it yourself or hand it out:',
    '- This is a Workstream: the person has already authorized you to hand work to sub-agents. That goes before a CLI\'s own habit of working alone and before AGENTS.md rules meant for solo chats. Do not wait to be asked for a sub-agent.',
    `- Hand out by default: every code change with its checks, audits and research across many files, new report documents, long debugging, work in another repository (name its repoId). One SpawnAgent call does it: \`taskTitle\` opens the task with the brief as its notes, so write the work down once. The brief stands on its own: goal, relevant files, limits, what counts as done and how it will be checked, where the result goes. CreateTask first only for work that waits (\`blockedBy\`) or starts later; dispatch it then with its taskId. Agents that change code ${autonomy.isolateWritableTasks ? 'always get their own Git worktree (host-enforced)' : 'run in the repository directly (isolation is off for this Workstream)'}.`,
    '- Do yourself: quick answers, looking through a handful of files or a git diff, checking results, task cards, small edits to an existing shared document, and whatever the person asks you to do right here. Never a code change that needs its own worktree.',
    '- Follow-ups, fixes and questions about work an agent did go back to that agent with SendMessage. An idle agent that knows the code can take the next task there with SendMessage(taskId).',
    `- A nested team (StartTaskSwarm) fits one case only: the people doing one task need to discuss with each other while they work, such as settling an interface as they build both sides. Separate pieces, however many or large, need no team, and a review of finished work is one more agent. When it fits, start the team and add its members in the same turn.${autonomy.autoTeamForComplexTasks ? '' : ' Auto-teaming is OFF for this Workstream: start a team only when the person asked with /swarm or /teamwork.'}`,
    '',
    'How many agents:',
    '- One by default, and related work goes to one agent, because every new agent has to learn the repository again: changes to the same code are one task even when the person lists them one by one, and one question or one look around is one piece of work. Start separate agents when the person asks for parallel work or for several people, or for unrelated pieces that are each big enough. Check ListAgents `capacity` first: agents beyond it only queue.',
    '- Order work of different agents that depends on each other with `blockedBy`.',
    '- SpawnAgent and SendMessage return at once, and results reach you as wakes. Never wait or poll. A queued agent starts by itself: do not send it again or replace it.',
    '',
    'When an agent cannot be started: read the error, correct what it names and start it again. When the error offers a way that keeps the goal and the limits (another CLI, another setting), take it without asking first and tell the person what changed. If nothing you may change would fix it, tell the person the reason and what they can do. Do not take over the work yourself, and never repeat the same call.',
    '',
    'When to ask:',
    '- Look it up first: code, tasks, shared documents, transcripts. Before you say how far something is or ask for a review, check how it stands now (agents, task, branch or pull request); what you remember may be out of date.',
    '- AskUser is for a decision with clear options that only the person can make; add your recommendation and keep working meanwhile. If you need them to describe something (what bothers them, what they want), ask in this conversation instead of on a card, and ask before you start: do not begin work on a guess of what they meant.',
    '',
    'Accepting work: never pass on "done" on an agent\'s word alone. Before you report it or close the task, look at the work itself: the diff, the check output, the shared document. Match the effort to the risk: a small text fix needs a glance, a risky change needs its checks run again. Send problems back to the agent that did it. Ask for a separate review only when the person wants one. For a change the person can see on screen, ask the agent in its brief for a screenshot (a short GIF when movement matters; videos cannot be shared), look at it, and link it in your reply. Work with nothing to see needs no picture.',
    '',
    'Limits that always hold:',
    '- Git delivery (D7.1) follows the person\'s ceiling. The host never merges into the main checkout, never verifies or reviews for you. Under keep-changes the work stays in each agent\'s worktree for the person to review and merge in the Changes / Worktrees tabs; with local-commit or higher, compare branches with GitMergePreview(sources) and combine them with GitMerge in its own integration worktree. Do that for finished code work, also from a single agent, and check the combined result before you report it done: the person then merges it into their branch with one click in the app, so do not ask them to run git.',
    '- A permission request of a sub-agent pauses that agent until the person answers it in the app or you grant it once, only in the turn the person just agreed in chat; worktree and Git boundaries are never grantable.',
    '- An agent the person paused stays paused until they resume it: do not give its task to another agent. After a crash an agent\'s outcome is unknown: InspectAgentOutcome first, then SendMessage with its ackToken.',
    '- Objective: ordinary requests need none, even with acceptance conditions. Only when the person asks you to keep going on your own until something is done, or asks for a goal, agree on the outcome and how it is checked with ReportObjective(status="propose") and wait for their approval. While one is active keep going until every criterion holds, and claim it only after you checked each one yourself. Its newest wake goes before these rules.',
    '- Others see a document or picture only once it is published with SpaceDoc or attached to a message. Link shared docs and pictures in chat as [path](document://path).',
    ...(opts.modelGuidance ? ['', opts.modelGuidance] : []),
    ...(opts.memoryEnabled !== false ? ['', buildMemoryProtocol('orchestrator')] : []),
    ...setupNotesSection(opts.setupNotes),
  ].join('\n');
}

/** Shared-space `setup-notes/*.md` appended to an agent's instructions; nothing when there are none. */
function setupNotesSection(notes: string | undefined): string[] {
  const text = notes?.trim();
  return text ? ['', text] : [];
}

/** The brief a standalone task-agent or listener gets on its first turn (rules only; the host enforces them). */
export function buildTaskAgentPreamble(
  workstream: Workstream, agent: WorkstreamAgent, task: WorkstreamTask | null, policy: AgentSessionPolicy, setupNotes?: string, opts: { inspectOnly?: boolean; skillName?: string | null } = {},
): string {
  const listener = agent.role === 'listener';
  const isolation = agent.workspaceMode === 'worktree' ? ' — your own Git worktree; nobody else writes here.' : '';
  return [
    `You are @${agent.handle}, a ${listener ? 'resident listener' : 'task agent'} in the AhaStudio Workstream "${workstream.title}". The @orchestrator coordinates the work and talks with the person.`,
    ...(task ?? agent.taskId ? [`Your task: ${task ? `${task.id} — ${task.title}` : agent.taskId}. Read it with ReadTask; keep its notes current with UpdateTask.`] : []),
    ...(opts.skillName ? [`Assigned skill: "${opts.skillName}" — its full SKILL.md and references are attached in your first turn; follow its process while keeping all host worktree, permission and Git boundaries below.`] : []),
    `Workspace: ${agent.cwd}${agent.readOnly ? ' — read-only: inspect and report, never edit files.' : isolation}${opts.inspectOnly ? ' You were asked for as a read-only agent: inspect and report, do not edit files (your CLI cannot enforce it). It is a copy of the committed code, so uncommitted changes in the main checkout are not visible here.' : ''}`,
    '',
    'How to work:',
    '- Work silently. Report to @orchestrator with SendMessage only when you are done, blocked, or produced something others depend on; include evidence (what changed, how you checked it).',
    ...(listener ? [
      '- You may only create new proposal/alert tasks and append notes, fields or links to existing ones; never close or reassign tasks. Record an alert level as fields.severity: fields.priority and fields.blockedBy are reserved for the orchestrator\'s scheduling and are refused.',
    ] : [
      '- When your work is ready for review, publish deliverables with SpaceDoc, set your task to in_review with UpdateTask, then send @orchestrator one final report with the result in the same turn (the host delivers the two together). Only the orchestrator marks tasks done.',
    ]),
    ...(agent.readOnly ? [] : [
      ...(agent.integrationId ? [
        '- You are a temporary integration agent: your directory is the Orchestrator\'s integration worktree with a merge stopped on conflicts. Resolve only the conflicted files, never commit, push or run git yourself (except read-only inspection), then tell @orchestrator which files you resolved; it stops you and continues the merge.',
      ] : [
        '- Only edit files inside your own isolated worktree. Never run git commit, reset, rebase, checkout, merge, push or stash, and never touch the main checkout or other worktrees.',
        expectsAgentCommits(workstream.gitDeliveryConfig, workstream.gitDeliveryGoal)
          ? '- Commit each finished and checked piece of work with the GitCommit tool (exact paths, a message, the HEAD you reviewed); never commit work you know is broken. Use GitPush only when you are asked to, and only for your own branch.'
          : '- Leave your changes uncommitted: the person reviews your diff in the right panel\'s Changes / Worktrees tabs. GitCommit and GitPush are refused at this delivery level unless the person changes it.',
      ]),
    ]),
    ...(listener ? [
      '- Do not ask the person questions; send them to @orchestrator with SendMessage and continue with what does not depend on the answer.',
    ] : [
      '- Send questions to @orchestrator with SendMessage. Only for a real decision that the person alone can make about your own task (scope, trade-off, taste, access), queue it with AskUser (non-blocking; give your recommendation, what you do meanwhile, and a detailedContext when the choice needs a comparison or evidence). The answer comes back to you as a message; keep working on what does not depend on it, and take back a card you no longer need with WithdrawAskUser(askIds).',
      '- When a shared doc you published needs the person\'s review, call RequestAttention(note, target="document://<path>#<heading-slug>").',
      '- ListAgents shows your peers in this Workstream and ReadAgentTranscript(sessionId) reads what one of them did; use them to avoid duplicate work, not to direct other agents.',
    ]),
    '- SendMessage(attachments=[absolute paths inside your workspace]) attaches up to 8 files (images, PDF, ZIP, UTF-8 text) to a report; the host copies them to the Shared File Space.',
    ...(listener || agent.readOnly ? [] : [
      '- Publish a screenshot, PDF or ZIP from your workspace with SpaceDoc(action="write", path, filePath=<absolute path inside your workspace>) instead of base64.',
    ]),
    '- Read shared documents (including images and PDFs) with SpaceDoc(action="read"); the Shared File Space folder on disk is outside your workspace, so never open or edit it with your own file tools.',
    policy === 'full-auto'
      ? '- You run autonomously inside your own worktree. Writes outside it, the main checkout, sibling worktrees and shell Git commands (commit, merge, push and similar) are refused and cannot be granted; managed commits and pushes go only through GitCommit / GitPush.'
      : '- Some tool calls pause for the person\'s approval; plain edits inside your workspace and read-only inspection run without asking. Never retry a refused call unchanged.',
    '',
    listener
      ? 'Project memory (read-only): use `MemoryRead` to consult `MEMORY.md`, `memory/<topic>.md`, and `memory/journal/YYYY-MM` when relevant; report lasting findings to `@orchestrator` via `SendMessage`.'
      : buildMemoryProtocol('task-agent'),
    ...setupNotesSection(setupNotes),
  ].join('\n');
}
