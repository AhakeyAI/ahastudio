import { createHash, randomBytes } from 'node:crypto';
import type { WorkstreamDeliveries } from './workstream-deliveries.js';
import { personTrust, workstreamCommandScope } from '../shared/person-trust.js';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import { AgentTokenTable, type TokenScope } from '../agent-runtime/token-table.js';
import { describeAdmissionBlock, describeAdmissionForecast, type AgentAdmission } from '../agent-runtime/admission.js';
import { describeOverlap, type FileOverlapTracker } from '../agent-runtime/file-overlap.js';
import { assertTaskUnblocked, BLOCKED_BY_FIELD, dependencyFieldPatch, openBlockers, PRIORITY_FIELD, taskBlockerIds, taskPriorityRank } from './workstream-task-deps.js';
import { toolDefsFor } from '../agent-runtime/tool-defs.js';
import { WORKSTREAM_TOOL_DEFS } from './workstream-tool-defs.js';
import { isWorkerPolicyCap } from '../orchestration/agent-permissions.js';
import { assertWorkerWorktreeClean } from '../orchestration/worker-worktree-placement.js';
import type { WorkerTimelineChange, WorkerTimelineMemoryNote, WorkerTimelineSnapshot } from '../orchestration/worker-timeline.js';
import type { SwarmService } from '../swarm/swarm-service.js';
import type { OutboxPort } from '../agent-runtime/delivery-ports.js';
import { AskUserQueue } from './ask-user-queue.js';
import {
  DEFAULT_SPACE_DOC_READ_MAX_BYTES,
  formatSpaceDocTextRead,
  LocalSharedSpaceProvider,
} from './local-shared-space.js';
import { SHARED_SPACE_MAX_DOC_BYTES, type SharedDocWriteResult, type SharedSpaceProvider } from './shared-space-provider.js';
import {
  buildTaskAgentPreamble,
  canServeAsOrchestrator,
  placedWorkspace,
  resolveAgentPolicy,
  resolveAgentTier,
  workspacePending,
  WorkstreamAgentRunner,
  type AgentOutcomeMeasurement,
  type AgentStallInfo,
  type PendingPermissionRequest,
  type WorkstreamDriverLauncher,
  type PreparedWorktree,
  type WorktreeFactory,
  type WorktreeFactoryInput,
} from './workstream-agent-runner.js';
import { assertWorkstreamCallWritable, workstreamToolsForCaller, type WorkstreamCaller, type WorkstreamCallerRole } from './workstream-permissions.js';
import { ORCHESTRATOR_HANDLE, type WorkstreamStore } from './workstream-store.js';
import { turnStartedMs, WorkstreamSwarmBridge, type ActiveTurnOrigin } from './workstream-swarm-bridge.js';
import { buildHandoffBrief, HANDOFF_REASON_MAX_CHARS, readHandoffGitSnapshot } from './workstream-handoff.js';
import { paginateTranscript } from './workstream-transcript.js';
import { extractMarkdownHeadings, findHeading, parseDocumentTarget } from './workstream-headings.js';
import { captureAgentBaseline, WorkstreamGitDelivery, type WorkstreamGitConfigUpdate } from './workstream-git-delivery.js';
import type { GitApprovalDecision, GitApprovalOutcome } from '../agent-runtime/git-delivery-approvals.js';
import type { DriverIsolationCapability } from '../agent-runtime/git-delivery-policy.js';
import type { GitIntegrationRecord } from '../agent-runtime/git-delivery-tools.js';
import type { DurableTimelines } from '../agent-runtime/timeline-journal.js';
import type { CodexModelOption } from '../orchestration/codex-catalog.js';
import { isCustomTaskKindId, taskModelRole, type AgentModelRole, type ResolvedAgentModel, type TaskKind, type TaskModelRole } from '../agent-runtime/model-settings.js';
import {
  discoverSkills, isSkillName, loadSkillBundle, resolveSkillDir,
  type SkillBundleResult, type SkillSearchOptions,
} from '../agent-runtime/skill-bundle.js';
import { isWidgetMessage, WIDGET_MESSAGE_REFUSAL } from '../agent-runtime/widget-message.js';
import type { AgentControl, WorkstreamAgentModels } from './workstream-agent-models.js';
import { WorkstreamObjectiveLoop, type ObjectiveAction, type ObjectiveInput, type ObjectiveView, type WorkstreamObjectives } from './workstream-objective.js';
import { WorkstreamRolloverController, type RolloverSessionPort, type RolloverTarget, type WorkstreamRolloverOptions } from './workstream-rollover.js';
import {
  WorkstreamTaskStore,
  type ListTasksPageResult,
  type UpdateTaskPatch,
} from './workstream-tasks.js';
import {
  WorkstreamError,
  type AskUserAnswers,
  type AskUserQueueItem,
  type SharedDocMime,
  type SharedSpaceDocument,
  type Workstream,
  type WorkstreamAgent,
  type WorkstreamTask,
  type WorkstreamTaskStatus,
} from './workstream-types.js';
import {
  DEFAULT_WAKE_BATCH_MAX_BYTES,
  formatBudgetedExcerpt,
  SystemWakeQueue,
  workstreamWakeResolver,
  type WakeDeliveryResult,
  type WakeFlushResult,
  type WakePrepareResult,
  type WorkstreamWakeEvent,
} from './workstream-wake-queue.js';

export type { ActiveTurnOrigin } from './workstream-swarm-bridge.js';

export interface WorkstreamServiceDeps {
  brainPrompt?: import('../agent-runtime/brain-prompt.js').BrainPromptLoader;
  store: WorkstreamStore;
  tasks?: WorkstreamTaskStore;
  space?: SharedSpaceProvider;
  /** Base URL of the loopback endpoint the MCP server calls, e.g. `http://127.0.0.1:1234/workstream`. */
  endpointUrl: () => string;
  /** `AgentSessionManager.activeTurnOrigin`: who started the conversation's running turn and when. */
  getActiveTurnOrigin?: (sessionId: string) => ActiveTurnOrigin | null;
  /** Starts one system turn on the Orchestrator conversation (W2a: `AgentSessionManager.wakeSession`). */
  deliverOrchestratorWake?: (input: { workstreamId: string; sessionId: string; prompt: string }) => Promise<WakeDeliveryResult>;
  /**
   * Resumes a stopped Orchestrator conversation before a wake is claimed (`AgentSessionManager.prepareWake`),
   * outside the wake delivery timeout, so a slow cold start is retried instead of settled as unknown.
   */
  prepareOrchestratorWake?: (input: { workstreamId: string; sessionId: string; signal: AbortSignal }) => Promise<WakePrepareResult>;
  /** The Orchestrator conversation is mid-turn or the person just sent a message. */
  isOrchestratorBusy?: (workstreamId: string, sessionId: string) => boolean;
  launchDriver?: WorkstreamDriverLauncher;
  /** Asynchronous, bounded launch preparation run before `launchDriver`. */
  prepareLaunch?: (input: { cliId: string; cwd: string }) => Promise<void>;
  createWorktree?: WorktreeFactory;
  removeWorktree?: (agent: WorkstreamAgent, repoRootPath: string) => Promise<void>;
  availableClis?: () => readonly string[];
  /** The person's CLI / model / effort choices per role; without it the coordinator's values are used as given. */
  agentModels?: WorkstreamAgentModels;
  /** The person's objectives; without it a Workstream has none and is never pushed on. */
  objectives?: WorkstreamObjectives;
  /** `WorkstreamGitHost.mergedPullRequest`; without it only ancestry proves that work was merged. */
  mergedPullRequest?: import('./workstream-git-delivery.js').WorkstreamGitHost['mergedPullRequest'];
  /** Keeps which template a Workstream was created from (null: forget it). */
  saveTemplate?: (input: { workstreamId: string; template: { id: string; version: number } | null }) => Promise<unknown>;
  /** How long everything must be quiet before an unfinished objective is pushed on (default 2 min; tests shorten it). */
  objectiveQuietMs?: number;
  /** Live timeline patches of standalone sub-agents (pushed to the renderer, coalesced). */
  onAgentTimelinePatch?: (change: WorkerTimelineChange) => void;
  /** Models reported by a newly opened sub-agent driver, for populating provider model caches. */
  onDriverModels?: (cliId: string, models: CodexModelOption[]) => void;
  /** Durable sub-agent history (runtime.db); without it each timeline is saved to its own JSON file. */
  timelineHistory?: DurableTimelines;
  /** Overrides the git-based outcome measurement (tests, remote hosts). */
  measureOutcome?: (agent: WorkstreamAgent) => Promise<AgentOutcomeMeasurement>;
  /** Hard UTF-8 byte budget for a single `SendMessage` body to the Orchestrator (default 4 KiB). */
  orchestratorMessageMaxBytes?: number;
  /** Hard UTF-8 byte budget for one coalesced wake batch (default 16 KiB). */
  wakeBatchMaxBytes?: number;
  /** Hard UTF-8 byte budget for one MCP `SpaceDoc(read)` response (default 24 KiB). */
  spaceDocReadMaxBytes?: number;
  wakeWindowMs?: number;
  /**
   * The app-wide system wake queue shared with Swarm coordinator wakes (U3). Without one the service
   * owns a private queue built from the wake options above.
   */
  wakeQueue?: SystemWakeQueue;
  /** P4 outbox for sub-agent launches and turn dispatches (runtime.db). */
  outbox?: OutboxPort;
  /** The Orchestrator conversation's generation, recorded with each persisted wake delivery. */
  orchestratorWakeGeneration?: (workstreamId: string, sessionId: string | null) => string | null;
  drainTimelines?: (workstreamId: string) => Promise<void>;
  cancelTimelineDetach?: (workstreamId: string) => void;
  assertDeletable?: (workstreamId: string) => void;
  closeOrchestrators?: (workstreamId: string) => Promise<void>;
  /** The Workstream plane of the app-wide token table (U2); a private table without one. */
  tokens?: TokenScope<CredentialRecord>;
  /** Delays between automatic retries when a wake batch overflow cannot be saved (default 2s, 4s, 8s). */
  wakeOverflowBackoffMs?: readonly number[];
  /** Delays between automatic retries when the Orchestrator refused a wake batch (default 5s, 30s, 2min, 10min). */
  wakeDeliveryBackoffMs?: readonly number[];
  dormancySweepMs?: number;
  /** Turn admission (running caps, usage-limit cool-downs) shared with the Swarm service. */
  admission?: AgentAdmission;
  /** Changed-file bookkeeping shared with the Swarm service (overlap warnings). */
  overlaps?: FileOverlapTracker;
  /** How long a running sub-agent turn may stay silent before the Orchestrator is told (0: never). */
  stallWarningMs?: () => number;
  /** Host-side bounds on a sub-agent's `open` / `startTurn` (defaults 120s / 60s; tests shorten them). */
  agentOpenTimeoutMs?: number;
  agentStartTurnTimeoutMs?: number;
  /** Delays between automatic retries of a sub-agent delivery the provider never took (default 5s, 30s, 2min). */
  agentDeliveryRetryBackoffMs?: readonly number[];
  /** The Orchestrator conversations, for idle context maintenance (W3a); late-bound, null until wired. */
  orchestratorMaintenance?: () => RolloverSessionPort | null;
  /** Thresholds and cooldown of the automatic compact / rollover (tests). */
  rollover?: WorkstreamRolloverOptions;
  /** Verified driver isolation for managed Git writes (default: nothing verified; ADR D7.1). */
  gitIsolation?: (cliId: string, mode?: string | null) => Partial<DriverIsolationCapability> | null;
  /** Person terminals open in a directory (cleanup keeps such worktrees). */
  terminalsAt?: (path: string) => boolean;
  /** Merges into target branches the person made; in memory without it. */
  deliveries?: WorkstreamDeliveries;
  /** Overrides user home/env roots for skill discovery & loading (primarily for deterministic tests). */
  skillSearch?: Pick<SkillSearchOptions, 'homeDir' | 'env'>;
  now?: () => number;
}

export interface CredentialRecord {
  token: string;
  workstreamId: string;
  agentId: string | null;
  role: WorkstreamCallerRole;
  sessionId: string | null;
  swarmId: string | null;
}

const MAX_INLINE_BINARY = 1024 * 1024;
const MAX_UI_IMAGE_BINARY = 10 * 1024 * 1024;
/** Default hard byte cap for a single `SendMessage` sent to the Orchestrator (4 KiB). */
export const DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES = 4 * 1024;
/** Read-only Shared File Space prefix where host-managed overflow payloads are stored. */
export const SYSTEM_OVERFLOW_PREFIX = 'system/overflow/';

/** File name of a wake overflow document: one per stable wake key, so retries never add documents. */
export function wakeOverflowFileName(safeAgentId: string, key: string): string {
  return `wake-${safeAgentId}-${createHash('sha256').update(key).digest('hex').slice(0, 24)}.md`;
}
const TASK_STATUSES: ReadonlySet<string> = new Set(['todo', 'in_progress', 'in_review', 'done', 'canceled']);
const OPEN_TASK_STATUSES: ReadonlySet<WorkstreamTaskStatus> = new Set(['todo', 'in_progress', 'in_review']);

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** What a new agent actually runs on, and which of the coordinator's values were not used. */
function agentModelResult(agent: WorkstreamAgent, chosen: ResolvedAgentModel): Record<string, unknown> {
  return { cliId: agent.cliId, model: agent.model, effort: agent.effort, ...(chosen.notes.length ? { modelNotes: chosen.notes } : {}) };
}

const fallbackMark = (chosen: ResolvedAgentModel): string => (chosen.limitedCli ? `，${chosen.limitedCli} 因额度切换到备用` : '');

function excerpt(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

const MIME_BY_EXT: Readonly<Record<string, SharedDocMime>> = {
  md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', csv: 'text/plain', json: 'application/json', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', zip: 'application/zip',
};

function knownMime(path: string): SharedDocMime | undefined {
  return MIME_BY_EXT[extname(path).slice(1).toLowerCase()];
}

/** Explicit mime, else the target path's extension, else the source file's, else text/plain. */
function mimeFor(path: string, explicit: unknown, sourceFile?: string): SharedDocMime {
  if (typeof explicit === 'string' && explicit) return explicit as SharedDocMime;
  return knownMime(path) ?? (sourceFile ? knownMime(sourceFile) : undefined) ?? 'text/plain';
}

/** Host-owned Shared File Space folder holding copies of SendMessage attachments (read-only to SpaceDoc). */
export const SYSTEM_ATTACHMENTS_PREFIX = 'system/attachments/';
export const SEND_MESSAGE_MAX_ATTACHMENTS = 8;
export const SEND_MESSAGE_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const SEND_MESSAGE_MAX_ATTACHMENTS_TOTAL_BYTES = 50 * 1024 * 1024;

interface PreparedAttachment { name: string; mime: SharedDocMime; content: Buffer }
interface SentAttachment { name: string; mime: SharedDocMime; sizeBytes: number; path: string; localPath?: string | null }

function isUtf8Text(content: Buffer): boolean {
  if (content.includes(0)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(content);
    return true;
  } catch {
    return false;
  }
}

/** A Shared File Space segment for an attachment's base name, unique within one message. */
function attachmentFileName(name: string, taken: Set<string>): string {
  let safe = name.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').replace(/[. ]+$/, '').slice(0, 120) || 'attachment';
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i.test(safe) || safe.startsWith('.')) safe = `_${safe}`;
  const dot = safe.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ''];
  let candidate = safe;
  for (let n = 2; taken.has(candidate.toLowerCase()); n += 1) candidate = `${stem}-${n}${ext}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

function attachmentBlock(sent: readonly SentAttachment[], forOrchestrator: boolean): string {
  if (sent.length === 0) return '';
  return [
    '',
    '',
    `[attachments] ${sent.length} 个附件已复制到共享空间：`,
    ...sent.map((a, i) => `${i + 1}. ${a.name}（${a.mime}，${a.sizeBytes} 字节）→ ${a.path}${a.localPath ? `；localPath: ${a.localPath}` : ''}`),
    forOrchestrator
      ? '用 SpaceDoc(action="read", path) 读取，或用自己的文件工具打开 localPath（只读副本，不要修改）。'
      : '用 SpaceDoc(action="read", path) 读取附件。',
  ].join('\n');
}

/** Board channel of RequestAttention records (kind `ask-user`). */
export const ATTENTION_CHANNEL = 'attention';
const ATTENTION_NOTE_MAX = 300;
/** Shutdown waits this long for worktrees still being created. */
const WORKSPACE_CLOSE_WAIT_MS = 20_000;

/** Real-path containment; case-insensitive on Windows, where the filesystem is. */
/** Whether `target` is `root` itself (unless `strict`) or below it; both must already be real paths. */
export function isInsideRoot(root: string, target: string, strict: boolean): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rel = relative(norm(root), norm(target));
  if (rel === '') return !strict;
  // `..notes.png` directly inside the root is a normal file name, not a parent step.
  const parentStep = rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../');
  return !parentStep && !isAbsolute(rel);
}

function isTextMime(mime: SharedDocMime): boolean {
  return mime === 'text/markdown' || mime === 'text/plain' || mime === 'application/json';
}

/** Throws the error matching a refused Shared File Space write (I8); returns the document on success. */
function spaceResult(result: SharedDocWriteResult): SharedSpaceDocument {
  if (result.ok) return result.doc;
  switch (result.code) {
    case 'version_conflict':
      throw new WorkstreamError('operation_rejected', result.message, {
        reason: 'version_conflict', currentVersion: result.currentVersion, conflictCopyPath: result.conflictCopyPath,
      });
    case 'invalid_path':
    case 'too_large':
    case 'unsupported_mime':
      throw new WorkstreamError('invalid_argument', result.message, { reason: result.code });
    case 'not_found':
      throw new WorkstreamError('not_found', result.message);
    case 'read_only':
      throw new WorkstreamError('state_read_only', result.message);
    default:
      throw new WorkstreamError('operation_rejected', result.message, { reason: result.code });
  }
}

/** Public view of an agent: the one-time `ackToken` never leaves the host this way. */
/** The host notice for one stall the runner reported (warning, or the louder 2x one); never a forced stop. */
function describeStall(agent: WorkstreamAgent, ageMs: number, info?: AgentStallInfo): string {
  const who = `@${agent.handle}${agent.taskId ? ' ' + agent.taskId : ''}${info?.escalated ? '（升级：已超过提醒阈值 2 倍）' : ''}`;
  const minutes = Math.max(1, Math.round(ageMs / 60_000));
  switch (info?.phase) {
    case 'delivering':
      return `[stalled] ${who} 的消息投递（启动进程 / 开启回合）已持续 ${minutes} 分钟仍未完成，宿主没有中断它。用 ReadAgentTranscript 看它停在哪；确实卡住再 InterruptAgent 或 HandoffAgent。`;
    case 'preparing':
      return `[stalled] ${who} 的独立 worktree 已准备 ${minutes} 分钟仍未完成。常见原因是初始化命令还在运行，或者应用窗口里的初始化确认框没有人回答。请在主对话里提醒人查看，其余工作照常推进。`;
    case 'queued':
      return `[stalled] ${who} 有 ${agent.pendingMessageCount} 条消息已排队 ${minutes} 分钟，但上次投递失败（${excerpt(agent.lastError ?? '未知原因', 300)}）且自动重试已用完，宿主不会再自己投递。再次 SendMessage 会连同排队消息一起重新投递；CLI 持续失败可 HandoffAgent 换一个。`;
    case 'approval':
      return `[waiting-approval] ${who} 已等待人审批 ${minutes} 分钟（进程保持，运行名额已让给其他 Agent），宿主不会代答也不会中断它。请在主对话里提醒人到权限面板处理，其余工作照常推进。`;
    default:
      return `[stalled] ${who} 的回合已 ${minutes} 分钟没有任何输出，宿主没有中断它。用 ReadAgentTranscript 看它停在哪；确实卡住再 InterruptAgent 或 HandoffAgent。`;
  }
}

/** One decision of the whole Workstream that waits for the person. */
export interface WorkstreamAttention {
  kind: 'objective-draft' | 'objective-review' | 'objective-paused' | 'plan' | 'deliver';
  /** Changes with what is asked, so a new request is never hidden by an old answer. */
  id: string;
  text: string;
  note: string | null;
  at: string;
  swarmId?: string;
}

export function workstreamAgentView(agent: WorkstreamAgent, pendingPermissions: PendingPermissionRequest[] = []): Record<string, unknown> {
  const { outcomeInspection, ...rest } = agent;
  return {
    ...rest,
    hasOutcomeInspection: Boolean(outcomeInspection),
    pendingPermissions: pendingPermissions.map((p) => ({ id: p.id, summary: p.summary, reason: p.reason, at: p.at, ...(p.rememberable ? { rememberable: true } : {}) })),
  };
}

/**
 * What a sub-agent (task agent, listener) sees of its peers: coordination state only. Provider
 * session ids, Git baselines / pending actions, boundary audits, permission requests and inspection
 * tokens stay with the Orchestrator and the person.
 */
export function workstreamPeerAgentView(agent: WorkstreamAgent): Record<string, unknown> {
  return {
    id: agent.id, handle: agent.handle, title: agent.title, role: agent.role, status: agent.status, waitingOn: agent.waitingOn,
    archived: agent.archived ?? null, cliId: agent.cliId, model: agent.model, readOnly: agent.readOnly, repoId: agent.repoId,
    taskId: agent.taskId, branch: agent.branch, lastOutcomeUnknown: agent.lastOutcomeUnknown, turnCount: agent.turnCount,
    pendingMessageCount: agent.pendingMessageCount, lastTurnText: agent.lastTurnText ? excerpt(agent.lastTurnText, 600) : null,
    updatedAt: agent.updatedAt,
  };
}

/**
 * Workstream runtime facade (docs/architecture.md): it composes the SQLite-backed
 * stores with the unified wake queue, the sub-agent runner and the nested-Swarm bridge, owns the
 * in-memory MCP credentials, and enforces the host-side rules prompts cannot: the I4 crash gate
 * (`lastOutcomeUnknown` + one-time `ackToken`), person-turn chat confirmations, and task/agent ownership.
 */
export class WorkstreamService {
  readonly store: WorkstreamStore;
  readonly tasks: WorkstreamTaskStore;
  readonly space: SharedSpaceProvider;
  readonly askUser: AskUserQueue;
  readonly wakeQueue: SystemWakeQueue;
  private readonly ownsWakeQueue: boolean;
  private readonly releaseWakeTargets: () => void;
  readonly runner: WorkstreamAgentRunner;
  readonly bridge: WorkstreamSwarmBridge;
  readonly rollover: WorkstreamRolloverController;
  /** Null in environments without objectives (tests). */
  readonly objectives: WorkstreamObjectiveLoop | null;
  private readonly releaseObjectiveWakes: () => void;
  private readonly releaseTaskWakes: () => void;
  /** Agents whose in_review wake waits for the report of the same turn (agent id -> turn key). */
  private readonly awaitingReport = new Map<string, string>();
  /** Fallback per-agent skill storage when `agentModels` is not wired (e.g. minimal unit tests). */
  private readonly ephemeralAgentSkills = new Map<string, string>();
  /** D7.1 managed Git tools, person Git settings and restart reconciliation. */
  readonly git: WorkstreamGitDelivery;
  private readonly ownsSpace: boolean;
  /** Credentials in the Workstream plane of the app-wide token table (U2). */
  private readonly credentials: TokenScope<CredentialRecord>;
  /** Token of each Workstream's Orchestrator and person adapter (stable for the process life). */
  private readonly orchestratorKeys = new Map<string, string>();
  private readonly userKeys = new Map<string, string>();
  private readonly deleting = new Set<string>();
  isDeleting(id: string): boolean { return this.deleting.has(id); }
  private closed = false;

  /** The person's model settings; absent in environments without them (tests). */
  get agentModels(): WorkstreamServiceDeps['agentModels'] { return this.deps.agentModels; }

  constructor(private readonly deps: WorkstreamServiceDeps) {
    this.store = deps.store;
    this.credentials = deps.tokens ?? new AgentTokenTable().scope<CredentialRecord>('workstream');
    const now = deps.now ?? (() => Date.now());
    this.tasks = deps.tasks ?? new WorkstreamTaskStore(this.store, now);
    this.ownsSpace = !deps.space;
    this.space = deps.space ?? new LocalSharedSpaceProvider({
      workstreamsRoot: () => join(this.store.rootDir(), 'shared-space'), assertWritable: (id) => this.store.assertWritable(id), now,
      db: this.store.db, flush: () => this.store.flushDurable(), settleForRead: () => this.store.settleForRead(),
    });
    this.askUser = new AskUserQueue(this.store, now);
    this.ownsWakeQueue = !deps.wakeQueue;
    this.wakeQueue = deps.wakeQueue ?? new SystemWakeQueue({
      windowMs: deps.wakeWindowMs,
      overflowBackoffMs: deps.wakeOverflowBackoffMs,
      deliveryBackoffMs: deps.wakeDeliveryBackoffMs,
      maxBatchBytes: deps.wakeBatchMaxBytes ?? DEFAULT_WAKE_BATCH_MAX_BYTES,
      maxEventBytes: deps.orchestratorMessageMaxBytes ?? DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES,
    });
    this.releaseWakeTargets = this.wakeQueue.addResolver(workstreamWakeResolver({
      store: this.store,
      isBusy: (workstreamId) => deps.isOrchestratorBusy?.(workstreamId, this.orchestratorSessionId(workstreamId)) ?? false,
      deliverWake: async (workstreamId, prompt) => {
        if (!deps.deliverOrchestratorWake) return { status: 'not_accepted', reason: 'Orchestrator 会话尚未接线（W2a）。' };
        return deps.deliverOrchestratorWake({ workstreamId, sessionId: this.orchestratorSessionId(workstreamId), prompt });
      },
      ...(deps.prepareOrchestratorWake ? {
        prepareWake: (workstreamId: string, signal: AbortSignal) =>
          deps.prepareOrchestratorWake!({ workstreamId, sessionId: this.orchestratorSessionId(workstreamId), signal }),
      } : {}),
      persistOverflow: ({ workstreamId, agentId, content, key }) => this.saveOverflowDocument(workstreamId, agentId, content, key),
      generation: (workstreamId) => deps.orchestratorWakeGeneration?.(workstreamId, this.orchestratorSessionId(workstreamId)) ?? null,
      onFlushed: (workstreamId, result) => this.onWakeFlushed(workstreamId, result),
    }));
    this.store.onStandaloneOutcomeUnknown = (agent) => {
      // While it is paused only the person can act on it, and they see it on the agent.
      if (this.isPausedByPerson(agent)) return;
      this.notifyOrchestrator(agent.workstreamId, {
        priority: 'P1', kind: 'notice',
        text: `[exited] @${agent.handle}${agent.taskId ? ' ' + agent.taskId : ''} 本轮结果未知（${excerpt(agent.lastError ?? '', 500)}）。宿主不会重发。${agent.archived === 'computer-deleted' ? '工作区已删除，请核查时间线。' : '先 InspectAgentOutcome 核对改动，再带 ackToken 续做。'}`,
      });
    };
    this.runner = new WorkstreamAgentRunner({
      brainPrompt: deps.brainPrompt,
      ...(deps.outbox ? { outbox: deps.outbox } : {}),
      store: this.store,
      launchDriver: deps.launchDriver,
      ...(deps.prepareLaunch ? { prepareLaunch: deps.prepareLaunch } : {}),
      createWorktree: deps.createWorktree,
      removeWorktree: deps.removeWorktree,
      ...(deps.terminalsAt ? { terminalsAt: deps.terminalsAt } : {}),
      availableClis: deps.availableClis,
      dormancySweepMs: deps.dormancySweepMs,
      ...(deps.admission ? { admission: deps.admission } : {}),
      ...(deps.overlaps ? { overlaps: deps.overlaps } : {}),
      ...(deps.stallWarningMs ? { stallWarningMs: deps.stallWarningMs } : {}),
      ...(deps.agentOpenTimeoutMs !== undefined ? { openTimeoutMs: deps.agentOpenTimeoutMs } : {}),
      ...(deps.agentStartTurnTimeoutMs !== undefined ? { startTurnTimeoutMs: deps.agentStartTurnTimeoutMs } : {}),
      ...(deps.agentDeliveryRetryBackoffMs ? { deliveryRetryBackoffMs: deps.agentDeliveryRetryBackoffMs } : {}),
      isPaused: (workstreamId, agentId) => Boolean(this.deps.agentModels?.control(workstreamId, agentId).paused),
      turnPriority: (agent) => taskPriorityRank(agent.taskId ? this.tasks.readTask(agent.workstreamId, agent.taskId) : null),
      onTurnStalled: (agent, idleMs, info) => this.hostNotice(agent, describeStall(agent, idleMs, info)),
      onDeliveryTimeout: (agent, { phase, timeoutMs, exitConfirmed }) => {
        if (this.closed || this.store.isWorkstreamReadOnly(agent.workstreamId)) return;
        const who = `@${agent.handle}${agent.taskId ? ' ' + agent.taskId : ''}`;
        const outcome = phase === 'open' ? '消息仍在排队，可重新发送或稍后重试' : '本轮结果未知，宿主不会重发';
        const fence = exitConfirmed ? '进程已停止并确认退出' : '进程退出尚未确认：写入栅栏与运行名额保持占用，请人在系统进程管理器中确认并结束残留进程';
        // Board only: the Orchestrator is woken once by the delivery failure / unknown-outcome notice itself.
        this.store.appendBoardEvent(agent.workstreamId, {
          kind: 'agent-outcome', from: 'host', to: [ORCHESTRATOR_HANDLE], taskId: agent.taskId,
          summary: `[stalled] ${who} 的 ${agent.cliId} ${phase} 超过 ${Math.round(timeoutMs / 1000)} 秒没有返回，宿主已按超时处理：${fence}；${outcome}。`,
        });
      },
      onFileOverlap: (agent, overlaps) => this.hostNotice(agent, describeOverlap(`@${agent.handle}${agent.taskId ? ' ' + agent.taskId : ''}`, overlaps)),
      now,
      issueCredentials: (agent) => ({ url: deps.endpointUrl(), token: this.issueAgentCredentials(agent.workstreamId, agent.id).token }),
      revokeCredentials: (agentId) => this.revokeAgentCredentials(agentId),
      buildPreamble: (ws, agent, policy) => {
        const skillName = this.agentSkillDisplayName(ws, agent);
        return buildTaskAgentPreamble(ws, agent, agent.taskId ? this.tasks.readTask(ws.id, agent.taskId) : null, policy, this.setupNotes(ws.id),
          { inspectOnly: Boolean(this.deps.agentModels?.control(ws.id, agent.id).inspectOnly), skillName });
      },
      buildFirstTurnSkill: (ws, agent) => this.buildAgentSkillPrompt(ws, agent),
      onPermissionRequest: (request) => this.onPermissionRequest(request),
      onTimelinePatch: (change) => deps.onAgentTimelinePatch?.(change),
      ...(deps.onDriverModels ? { onDriverModels: deps.onDriverModels } : {}),
      ...(deps.timelineHistory ? { history: deps.timelineHistory } : {}),
      onTurnEnded: (agent, result, reported, hostInterrupted) => {
        // Its in_review wake waited for a report that did not come: it goes out now, with a failure notice if there is one.
        if (this.awaitingReport.delete(agent.id)) this.wakeQueue.recheck(agent.workstreamId);
        const interrupted = result.stopReason === 'interrupted' && !result.error;
        const failed = !interrupted && (result.stopReason !== 'completed' || Boolean(result.error));
        // Whoever asked the host to interrupt already knows; the person's interrupt sends its own note.
        if (this.closed || (interrupted && hostInterrupted) || (!failed && !interrupted && (reported || agent.role === 'listener'))) return;
        const status = interrupted ? '[interrupted] 本轮被中断（不是宿主发起的），没有收尾'
          : failed ? `[failed] 本轮异常结束（${excerpt(result.error || result.stopReason, 500)}）` : '[silent] 本轮结束但没有汇报';
        const tail = excerpt(agent.lastTurnText?.slice(-600) ?? '', 600);
        const cooldown = failed ? this.runner.admission.cooldown(agent.cliId) : null;
        const limited = cooldown
          ? ` ${agent.cliId} 报告了用量限额，约 ${Math.max(1, Math.ceil((cooldown.until - now()) / 60_000))} 分钟内宿主不再给它开新回合；排队的消息届时自动继续，也可以 HandoffAgent 换到其他 CLI。`
          : '';
        const text = `@${agent.handle}${agent.taskId ? ' ' + agent.taskId : ''} ${status}。${tail ? '末尾输出：' + tail : ''}${limited}`;
        this.store.appendBoardEvent(agent.workstreamId, {
          kind: 'agent-outcome', from: 'host', to: [ORCHESTRATOR_HANDLE], taskId: agent.taskId, summary: text,
        });
        this.notifyOrchestrator(agent.workstreamId, { priority: 'P1', kind: 'notice', text });
      },
      onDeliveryFailed: (agent, delivery, retry) => {
        if (delivery.status !== 'not_accepted') return;
        // Only the first failure and the spent backoff wake the Orchestrator; retries in between stay quiet.
        if (retry && retry.attempt > 1 && retry.retryInMs !== null) return;
        const next = !retry
          ? '消息仍在排队，不会自动重试：再次 SendMessage 会连同排队消息一起重新投递。'
          : retry.retryInMs !== null
            ? `消息仍在排队，宿主将在 ${Math.max(1, Math.round(retry.retryInMs / 1000))} 秒后自动重试（不用重发）。`
            : `已自动重试 ${retry.attempt - 1} 次仍未送达，宿主停止重试；消息仍在排队：再次 SendMessage 会连同排队消息一起重新投递，CLI 持续失败可 HandoffAgent 换一个。`;
        this.notifyOrchestrator(agent.workstreamId, {
          priority: 'P1', kind: 'notice', text: `@${agent.handle} 的消息没有送达（${delivery.reason}），${next}`,
        });
      },
    });
    this.rollover = new WorkstreamRolloverController({
      ...deps.rollover,
      store: this.store, tasks: this.tasks, askUser: this.askUser, space: this.space,
      sessions: () => deps.orchestratorMaintenance?.() ?? null,
      objective: (workstreamId) => this.objectives?.promptLines(workstreamId, 200) ?? [],
      onSettledIdle: (workstreamId) => {
        if (!this.closed) this.wakeQueue.notifySessionIdle(workstreamId);
      },
    });
    this.git = new WorkstreamGitDelivery({
      store: this.store,
      resolveAgent: (workstreamId, ref) => this.resolveAgent(workstreamId, ref),
      hasLiveWriter: (agent) => this.hasLiveWriter(agent),
      isAgentActive: (agent) => agent.status !== 'idle' || this.runner.isRunning(agent.id) || this.runner.queuedMessages(agent.id) > 0,
      isCurrentWriter: (agent) => this.runner.hasRuntime(agent.id) && !this.runner.lifecycleHold(agent.id),
      ...(deps.gitIsolation ? { isolationFor: deps.gitIsolation } : {}),
      launchModeFor: (agent) => {
        const ws = this.store.getWorkstream(agent.workstreamId);
        return ws ? resolveAgentTier(ws.autonomy, agent) : null;
      },
      ...(deps.terminalsAt ? { terminalsAt: deps.terminalsAt } : {}),
      ...(deps.mergedPullRequest ? { mergedPullRequest: deps.mergedPullRequest } : {}),
      changed: (workstreamId, reason) => this.store.notifyChanged(workstreamId, reason),
      notifyAgent: (workstreamId, agentId, text) => this.deliverGitApprovalNotice(workstreamId, agentId, text),
      notifyOrchestrator: (workstreamId, text) => this.notifyOrchestrator(workstreamId, { priority: 'P0', kind: 'agent-message', text }),
      approvalsChanged: (workstreamId) => {
        const swarm = this.bridge?.swarm;
        const ws = this.store.getWorkstream(workstreamId);
        if (!swarm || !ws) return;
        for (const swarmId of this.ownedSwarmIds(ws)) swarm.changed(swarmId, 'swarm:git-approval');
      },
      now: () => new Date(now()).toISOString(),
    }, deps.deliveries);
    this.bridge = new WorkstreamSwarmBridge({
      gitIssueSink: (workstreamId) => this.git.issueSink(workstreamId),
      gitApprovals: () => this.git.approvals,
      store: this.store,
      tasks: this.tasks,
      wakeQueue: this.wakeQueue,
      getActiveTurnOrigin: (sessionId) => this.activeTurn(sessionId),
      requirePersonTurnConfirmation: (sessionId, sinceIso, label) => this.requirePersonTurnConfirmation(sessionId, sinceIso, label),
      orchestratorSessionId: (workstreamId) => this.orchestratorSessionId(workstreamId),
      bindOrchestratorSwarm: (workstreamId, swarmId) => this.bindOrchestratorSwarm(workstreamId, swarmId),
    });
    this.objectives = deps.objectives ? this.objectiveLoop(deps.objectives, now) : null;
    // The next idle check composes a current one; a wake from before a restart may describe an older objective.
    this.releaseObjectiveWakes = this.wakeQueue.addReviver((_key, event) => (WorkstreamObjectiveLoop.isObjectiveWake(event) ? null : undefined));
    this.releaseTaskWakes = this.wakeQueue.addReviver((workstreamId, event) => {
      const stale = this.taskWakeStale(workstreamId, event.dedupeKey);
      return stale ? { ...event, stale } : undefined;
    });
  }

  /** An agent as the Orchestrator and the person see it, with what the person decided about it. */
  agentView(agent: WorkstreamAgent, pending: PendingPermissionRequest[] = []): Record<string, unknown> {
    const view = workstreamAgentView(agent, pending);
    if (agent.role !== 'task-agent' && agent.role !== 'listener') return view;
    const control = this.deps.agentModels?.control(agent.workstreamId, agent.id) ?? {};
    const effective = this.runner.effectiveModel(agent.id);
    return {
      ...view,
      ...(control.paused ? { pausedByPerson: true } : {}),
      ...(control.paused?.withObjective ? { pausedWithObjective: true } : {}),
      ...(control.pinned ? { modelPinned: true } : {}),
      ...(control.inspectOnly ? { inspectOnly: true } : {}),
      ...(effective?.model ? { effectiveModel: effective.model } : {}),
      ...(effective?.effort ? { effectiveEffort: effective.effort } : {}),
    };
  }

  private pauseOf(agent: Pick<WorkstreamAgent, 'workstreamId' | 'id'>): AgentControl['paused'] {
    return this.deps.agentModels?.control(agent.workstreamId, agent.id).paused;
  }

  private isPausedByPerson(agent: Pick<WorkstreamAgent, 'workstreamId' | 'id'>): boolean {
    return Boolean(this.pauseOf(agent));
  }

  /** The person acting through the desktop UI: always `user`, never taken from renderer input. */
  personCaller(workstreamId: string): WorkstreamCaller {
    const ws = this.requireWorkstream(workstreamId);
    return {
      workstreamId: ws.id, role: 'user', agentId: null, handle: 'user', sessionId: null,
      swarmId: this.userSwarmId(ws.id), taskId: null, orchestratorAgentId: ws.orchestratorAgentId,
    };
  }

  private userSwarmId(workstreamId: string): string | null {
    return this.credentials.lookup(this.userKeys.get(workstreamId))?.swarmId ?? null;
  }

  /** Installed headless sub-agent CLIs (empty when the host does not report them). */
  availableClis(): string[] {
    try {
      return [...(this.deps.availableClis?.() ?? [])];
    } catch {
      return [];
    }
  }

  /** A standalone sub-agent's live timeline (in-process only). */
  agentTimeline(agentId: string): WorkerTimelineSnapshot | null {
    return this.runner.agentTimeline(agentId);
  }

  /** A standalone sub-agent's timeline with the newest page of its durable history loaded. */
  loadedAgentTimeline(agent: Pick<WorkstreamAgent, 'workstreamId' | 'id'>): Promise<WorkerTimelineSnapshot | null> {
    return this.runner.loadedAgentTimeline(agent.workstreamId, agent.id);
  }

  /** Hands buffered sub-agent output tails to durable history (before the host drains it on exit). */
  async recoverSpace(): Promise<void> {
    if (this.space instanceof LocalSharedSpaceProvider) await this.space.recover();
  }

  flushTimelineHistory(): void {
    this.runner.flushHistory();
  }

  /** Bookkeeping only: a failure never stops a Workstream from being created or deleted. */
  async recordTemplate(workstreamId: string, template: { id: string; version: number } | null): Promise<void> {
    try {
      await this.deps.saveTemplate?.({ workstreamId, template });
    } catch (error) {
      console.warn(`[workstream] could not save the template of ${workstreamId}:`, error);
    }
  }

  /** The Workstream's `setup-notes/*.md` for agent instructions ('' when none, or when they cannot be read). */
  setupNotes(workstreamId: string): string {
    try {
      return this.space.collectSetupNotes?.(workstreamId) ?? '';
    } catch (error) {
      console.warn('[workstream] could not read setup notes:', error);
      return '';
    }
  }

  /** Hooks for `new SwarmService({ ...deps, ...service.swarmHooks(downstream) })`; then call `attachSwarm`. */
  swarmHooks(downstream?: Parameters<WorkstreamSwarmBridge['swarmHooks']>[0]): ReturnType<WorkstreamSwarmBridge['swarmHooks']> {
    return this.bridge.swarmHooks(downstream);
  }

  attachSwarm(service: SwarmService): void {
    this.bridge.attach(service);
  }

  private activeTurn(sessionId: string): ActiveTurnOrigin | null {
    return this.deps.getActiveTurnOrigin?.(sessionId) ?? null;
  }

  private requireWorkstream(workstreamId: string): Workstream {
    const ws = this.store.getWorkstream(workstreamId);
    if (!ws) throw new WorkstreamError('not_found', `Workstream 不存在：${workstreamId}`);
    return ws;
  }

  /** An archived Workstream starts no new agent work until the person restores it. */
  private assertNotArchived(ws: Workstream): void {
    if (ws.status !== 'archived') return;
    throw new WorkstreamError('operation_rejected', `Workstream「${ws.title}」已归档；恢复后才能继续派发工作。`, { reason: 'workstream_archived' });
  }

  // Objective --------------------------------------------------------------------------------------

  private objectiveLoop(objectives: WorkstreamObjectives, now: () => number): WorkstreamObjectiveLoop {
    const { store } = this;
    return new WorkstreamObjectiveLoop(objectives, {
      now,
      workstream: (id) => store.getWorkstream(id),
      available: (id) => !this.closed && store.getWorkstream(id)?.status === 'active' && !store.isWorkstreamReadOnly(id) && !this.isDeleting(id),
      setGoal: async (id, goal) => {
        if (store.getWorkstream(id)?.goal !== goal) store.updateWorkstream(id, { goal });
        await store.flushWorkstreamDurable(id);
      },
      agentTurns: (id) => store.listAgents(id, { includeArchived: true })
        .reduce((sum, agent) => sum + (agent.role === 'orchestrator' ? 0 : agent.turnCount), 0),
      waitingOn: (id) => this.objectiveWaitingOn(id),
      stuckAgents: (id) => {
        const stuck = this.objectiveWorkingAgents(id).map((agent) => ({ agent, minutes: this.runner.strandedMinutes(agent.id) }));
        if (stuck.length === 0 || stuck.some(({ minutes }) => minutes === null)) return null;
        return stuck.map(({ agent, minutes }) => `@${agent.handle} 有 ${this.runner.queuedMessages(agent.id)} 条消息已 ${minutes} 分钟送不出去${agent.lastError ? `（${agent.lastError.slice(0, 200)}）` : ''}`).join('；');
      },
      orchestratorReady: (id) => {
        const sessionId = this.deps.orchestratorMaintenance?.()?.sessionFor(id);
        return Boolean(sessionId) && !store.isWakeSuspended(id) && !this.rollover.inFlight(id)
          && !(this.deps.isOrchestratorBusy?.(id, sessionId!) ?? false)
          && !this.wakeQueue.isInFlight(id) && this.wakeQueue.pending(id).length === 0
          && !this.runner.admission.cooldown(this.orchestratorCli(id));
      },
      resumeByDefault: (id) => {
        const ws = store.getWorkstream(id);
        return Boolean(ws) && resolveAgentTier(ws!.autonomy, { readOnly: false }) === 'autonomous';
      },
      orchestratorInterrupted: async (id) => {
        const sessions = this.deps.orchestratorMaintenance?.();
        const sessionId = sessions?.sessionFor(id);
        const timeline = sessionId ? await sessions?.timeline?.(sessionId) : null;
        return timeline?.turns.at(-1)?.status === 'interrupted';
      },
      progressSignature: async (id) => createHash('sha256').update(JSON.stringify([
        this.tasks.listTasks(id).map((task) => [task.id, task.status]),
        store.listAgents(id, { includeArchived: true }).filter((agent) => agent.role !== 'orchestrator').map((agent) => [agent.id, agent.turnCount]),
        (await this.space.listDocs(id)).map((doc) => [doc.path, doc.version]),
      ])).digest('hex'),
      wake: (id, event) => this.notifyOrchestrator(id, event),
      record: (id, from, summary) => {
        store.appendBoardEvent(id, { kind: 'agent-message', from: from === 'orchestrator' ? ORCHESTRATOR_HANDLE : from, to: from === 'orchestrator' ? ['user'] : [ORCHESTRATOR_HANDLE], summary });
      },
      changed: (id) => store.notifyChanged(id, 'objective'),
    }, this.deps.objectiveQuietMs);
  }

  /** What keeps an active objective from being pushed on: a decision of the person, or agents still at work. */
  private objectiveWaitingOn(workstreamId: string): 'person' | 'agents' | null {
    const ws = this.store.getWorkstream(workstreamId);
    if (!ws) return null;
    const agents = this.store.listAgents(workstreamId).filter((agent) => agent.role !== 'orchestrator');
    const planPending = ws.swarmSessionIds.some((id) => {
      const session = this.bridge.swarm?.store.getSession(id);
      return session?.phase === 'scoping' && Boolean(session.plan) && !session.plan?.approvedAt;
    });
    if (this.askUser.listPending(workstreamId).length > 0 || agents.some((agent) => agent.waitingOn || agent.mesh?.grantRequests?.length) || planPending
      || this.git.approvals.list(workstreamId).length > 0 || this.store.getAgent(workstreamId, ws.orchestratorAgentId)?.lastOutcomeUnknown) return 'person';
    if (this.objectiveWorkingAgents(workstreamId).length > 0) return 'agents';
    // Everything else is quiet and unfinished work sits behind a pause: only the person can move it.
    return agents.some((agent) => this.pauseOf(agent)?.interrupted || (this.isPausedByPerson(agent) && this.runner.queuedMessages(agent.id) > 0)) ? 'person' : null;
  }

  /** A sub-agent with an unknown outcome or paused by the person keeps its queue until someone acts, so it does not count. */
  private objectiveWorkingAgents(workstreamId: string): WorkstreamAgent[] {
    return this.store.listAgents(workstreamId).filter((agent) => agent.role !== 'orchestrator' && (this.runner.isRunning(agent.id)
      || (!agent.lastOutcomeUnknown && !this.isPausedByPerson(agent) && (agent.status !== 'idle' || this.runner.queuedMessages(agent.id) > 0))));
  }

  /** Decisions of the whole Workstream that wait for the person, beyond permission requests, asks and unknown outcomes. */
  attention(workstreamId: string): WorkstreamAttention[] {
    const ws = this.store.getWorkstream(workstreamId);
    if (!ws || ws.status === 'archived') return [];
    const items: WorkstreamAttention[] = [];
    const view = this.objectives?.view(workstreamId);
    const objective = view?.objective ?? null;
    if (view && objective) {
      const kind = objective.status === 'draft' ? 'objective-draft' : objective.status === 'proposed' ? 'objective-review'
        : objective.status === 'paused' && objective.pauseReason !== 'person' ? 'objective-paused' : null;
      if (kind) items.push({ kind, id: `${kind}:${objective.stoppedAt ?? objective.updatedAt}`, text: view.goal, note: objective.note, at: new Date(objective.stoppedAt ?? objective.updatedAt).toISOString() });
    }
    for (const swarmId of this.ownedSwarmIds(ws)) {
      const session = this.bridge?.swarm?.store.getSession(swarmId);
      if (session?.phase === 'scoping' && session.plan && !session.plan.approvedAt) {
        items.push({ kind: 'plan', id: `plan:${swarmId}:${session.plan.proposedAt}`, text: session.title, note: session.plan.summary ?? null, at: session.plan.proposedAt, swarmId });
      }
    }
    const settled = !objective || objective.status === 'achieved';
    const sessionId = this.deps.orchestratorMaintenance?.()?.sessionFor(workstreamId);
    if (settled && this.git.readyToDeliver(ws) && this.objectiveWorkingAgents(workstreamId).length === 0
      && !(sessionId && this.deps.isOrchestratorBusy?.(workstreamId, sessionId))) {
      const record = ws.gitIntegration!;
      items.push({ kind: 'deliver', id: `deliver:${record.headOid}`, text: ws.title, note: null, at: record.updatedAt });
    }
    return items;
  }

  /**
   * Keeps the `pr` links of tasks at the pull request's state. `submitted` adds it to the tasks whose branches are
   * in the integration it was opened from, and to those made from one of `issues` (their addresses), which it names.
   */
  notePullRequest(workstreamId: string, pr: { url: string; title: string; state: 'open' | 'merged' | 'closed' }, submitted = false, issues: readonly string[] = []): void {
    const ws = this.store.getWorkstream(workstreamId);
    if (!ws || this.store.isWorkstreamReadOnly(workstreamId)) return;
    const taskIds = new Set(submitted ? ws.gitIntegration?.sources.map((source) => this.store.getAgent(workstreamId, source.agentId)?.taskId) : []);
    const named = new Set(issues.map((url) => url.toLowerCase()));
    for (const task of this.tasks.listTasks(workstreamId)) {
      if (task.links.some((link) => link.kind === 'url' && named.has(link.url.toLowerCase()))) taskIds.add(task.id);
      const known = task.links.find((link) => link.kind === 'pr' && link.prUrl === pr.url);
      if (known ? known.kind === 'pr' && known.state === pr.state && known.title === pr.title : !taskIds.has(task.id)) continue;
      try {
        this.tasks.updateTask(workstreamId, task.id, { addLinks: [{ kind: 'pr', prUrl: pr.url, title: pr.title.slice(0, 300), state: pr.state }] });
      } catch (error) {
        console.warn('[workstream] could not link a pull request to a task:', error);
      }
    }
  }

  /**
   * The person files something from outside as a task (IPC only). `url` identifies it: a task that already links to it,
   * in whatever state, is returned instead of a second one. The Orchestrator is not woken; the person says when to start.
   */
  async personImportTask(workstreamId: string, { title, notes, url, label, repoId }: { title: string; notes: string; url: string; label: string; repoId: string | null }): Promise<{ taskId: string; created: boolean }> {
    this.store.assertWritable(workstreamId);
    this.assertNotArchived(this.requireWorkstream(workstreamId));
    const known = this.tasks.listTasks(workstreamId).find((task) => task.links.some((link) => link.kind === 'url' && link.url.toLowerCase() === url.toLowerCase()));
    const task = known ?? this.tasks.createTask(workstreamId, { title: title.trim().slice(0, 200) || label, notes, repoId, links: [{ kind: 'url', url, label }] });
    await this.store.flushDurable();
    return { taskId: task.id, created: !known };
  }

  /** The person turns the sub-agents' network on or off (IPC only), for an Orchestrator CLI without its own switch. */
  setNetwork(workstreamId: string, network: boolean): void {
    const ws = this.requireWorkstream(workstreamId);
    this.assertNotArchived(ws);
    const memberCeiling = { ...ws.autonomy.memberCeiling, network };
    this.store.updateWorkstream(workstreamId, { autonomy: { memberCeiling } });
    for (const swarmId of this.ownedSwarmIds(ws)) {
      if (this.bridge?.swarm?.store.getSession(swarmId)?.phase !== 'completed') this.bridge?.swarm?.setMemberCeiling(swarmId, memberCeiling);
    }
  }

  private requireObjectives(workstreamId: string): WorkstreamObjectiveLoop {
    if (!this.objectives) throw new WorkstreamError('operation_rejected', '当前环境不支持目标。');
    this.requireWorkstream(workstreamId);
    return this.objectives;
  }

  objectiveView(workstreamId: string): ObjectiveView {
    return this.requireObjectives(workstreamId).view(workstreamId);
  }

  /** The person sets or edits the objective (IPC only). */
  async setObjective(workstreamId: string, input: ObjectiveInput): Promise<void> {
    const objectives = this.requireObjectives(workstreamId);
    this.store.assertWritable(workstreamId);
    this.assertNotArchived(this.requireWorkstream(workstreamId));
    await objectives.save(workstreamId, input);
    await this.followObjective(workstreamId);
  }

  /**
   * The person pauses, resumes, confirms, sends back or removes the objective (IPC only). `stopAgents`
   * also pauses the sub-agents that are at work; they go on together with the objective.
   */
  async actOnObjective(workstreamId: string, action: ObjectiveAction, note?: string, opts: { stopAgents?: boolean } = {}): Promise<void> {
    const objectives = this.requireObjectives(workstreamId);
    this.store.assertWritable(workstreamId);
    this.assertNotArchived(this.requireWorkstream(workstreamId));
    await objectives.act(workstreamId, action, note);
    if (action === 'pause' && opts.stopAgents) await this.pauseWorkingAgents(workstreamId);
    else await this.followObjective(workstreamId);
  }

  async reportObjective(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const objectives = this.requireObjectives(caller.workstreamId);
    this.assertNotArchived(this.requireWorkstream(caller.workstreamId));
    const sessionId = caller.sessionId ?? this.orchestratorSessionId(caller.workstreamId);
    const result = await objectives.report(caller.workstreamId, args, (since, action) => this.requirePersonTurnConfirmation(sessionId, new Date(since).toISOString(), action));
    if (args.status === 'start') await this.followObjective(caller.workstreamId);
    return result;
  }

  /** The idle check of every active objective; resolves to the Workstreams that were pushed on. */
  async sweepObjectives(): Promise<string[]> {
    return this.closed ? [] : await this.objectives?.sweep() ?? [];
  }

  /** New sub-agent work the Orchestrator starts outside the person's turns stops with the objective. */
  private assertObjectiveAllowsDispatch(caller: WorkstreamCaller): void {
    if (caller.role !== 'orchestrator' || !this.objectives) return;
    const turn = this.activeTurn(caller.sessionId ?? this.orchestratorSessionId(caller.workstreamId));
    this.objectives.assertMayDispatch(caller.workstreamId, turn?.origin === 'person');
  }

  private async pauseWorkingAgents(workstreamId: string): Promise<void> {
    const agents = this.objectiveWorkingAgents(workstreamId).filter((agent) => (agent.role === 'task-agent' || agent.role === 'listener') && !this.isPausedByPerson(agent));
    const results = await Promise.allSettled(agents.map((agent) => this.pauseOne(agent, true)));
    const failed = results.flatMap((result, i) => (result.status === 'rejected'
      ? [`@${agents[i]!.handle}（${result.reason instanceof Error ? result.reason.message : String(result.reason)}）`] : []));
    if (failed.length) throw new WorkstreamError('operation_rejected', `目标已暂停，但这些子 Agent 没能停下：${failed.join('；')}`, { reason: 'agents_not_stopped' });
  }

  /** Sub-agents stopped with the objective go on with it; once it is over they wait for the person one by one. */
  private async followObjective(workstreamId: string): Promise<void> {
    const status = this.objectives?.objectives.get(workstreamId)?.status;
    if (status === 'paused' || status === 'proposed') return;
    const models = this.deps.agentModels;
    for (const agentId of models?.pausedWithObjective(workstreamId) ?? []) {
      const agent = this.store.getAgent(workstreamId, agentId);
      try {
        if (status === 'active' && agent && !agent.archived) await this.resumeOne(agent, true);
        else await this.leavePausedForPerson(workstreamId, agentId);
      } catch (error) {
        // The objective itself went on; this agent stays paused where the person can see and resume it.
        console.warn(`[workstream] could not resume @${agent?.handle ?? agentId} with the objective:`, error);
        await this.leavePausedForPerson(workstreamId, agentId).catch((failed) => console.warn('[workstream] could not detach a pause from the objective:', failed));
      }
    }
  }

  // Credentials (256-bit, in memory only, never persisted) ----------------------------------------

  private issue(record: Omit<CredentialRecord, 'token'>): CredentialRecord {
    if (this.closed) throw new WorkstreamError('operation_rejected', 'Workstream 运行时已关闭。');
    const full = { ...record, token: '' };
    full.token = this.credentials.issue(full);
    return full;
  }

  /** The caller behind a Bearer token, re-resolved against live state on every request (or null → 401). */
  authenticate(token: string | null | undefined): WorkstreamCaller | null {
    if (this.closed) return null;
    const record = this.credentials.lookup(token);
    if (!record) return null;
    const ws = this.store.getWorkstream(record.workstreamId);
    if (!ws) return null;
    const agent = record.agentId ? this.store.getAgent(ws.id, record.agentId) : undefined;
    if (record.agentId && (!agent || agent.archived)) return null;
    return {
      workstreamId: ws.id,
      role: record.role,
      agentId: record.agentId,
      handle: agent?.handle ?? 'user',
      sessionId: record.sessionId,
      swarmId: record.swarmId,
      taskId: agent?.taskId ?? null,
      orchestratorAgentId: ws.orchestratorAgentId,
    };
  }

  /**
   * The Orchestrator conversation's credentials. The token stays the same for the Workstream's life
   * in this process, so a hot-bound Swarm (StartTaskSwarm) needs no MCP restart.
   */
  orchestratorCredentials(workstreamId: string, sessionId?: string): { url: string; token: string } {
    const ws = this.requireWorkstream(workstreamId);
    let record = this.credentials.lookup(this.orchestratorKeys.get(workstreamId));
    if (!record) {
      record = this.issue({ workstreamId, agentId: ws.orchestratorAgentId, role: 'orchestrator', sessionId: sessionId ?? ws.orchestratorAgentId, swarmId: null });
      this.orchestratorKeys.set(workstreamId, record.token);
    } else if (sessionId) {
      record.sessionId = sessionId;
    }
    return { url: this.deps.endpointUrl(), token: record.token };
  }

  /** Credentials for the person's own tool calls (UI adapters, tests). */
  userCredentials(workstreamId: string): { url: string; token: string } {
    this.requireWorkstream(workstreamId);
    let record = this.credentials.lookup(this.userKeys.get(workstreamId));
    if (!record) {
      record = this.issue({ workstreamId, agentId: null, role: 'user', sessionId: null, swarmId: null });
      this.userKeys.set(workstreamId, record.token);
    }
    return { url: this.deps.endpointUrl(), token: record.token };
  }

  /** A fresh token for one sub-agent process; any older token of that agent is revoked first. */
  issueAgentCredentials(workstreamId: string, agentId: string): { url: string; token: string } {
    const agent = this.store.getAgent(workstreamId, agentId);
    if (!agent) throw new WorkstreamError('not_found', `Agent 不存在：${agentId}`);
    if (agent.role === 'orchestrator') return this.orchestratorCredentials(workstreamId);
    if (agent.archived) throw new WorkstreamError('operation_rejected', `@${agent.handle} 已归档，不能签发凭证。`);
    this.revokeAgentCredentials(agentId);
    const record = this.issue({ workstreamId, agentId, role: agent.role, sessionId: null, swarmId: agent.swarmSessionId });
    return { url: this.deps.endpointUrl(), token: record.token };
  }

  revokeAgentCredentials(agentId: string): void {
    this.credentials.revokeWhere((record) => record.agentId === agentId && record.role !== 'orchestrator');
  }

  orchestratorSessionId(workstreamId: string): string {
    const record = this.credentials.lookup(this.orchestratorKeys.get(workstreamId));
    return record?.sessionId ?? this.store.getWorkstream(workstreamId)?.orchestratorAgentId ?? workstreamId;
  }

  /** Zero-restart hot bind: the Orchestrator's existing token now also coordinates `swarmId`. */
  bindOrchestratorSwarm(workstreamId: string, swarmId: string): void {
    this.orchestratorCredentials(workstreamId);
    const record = this.credentials.lookup(this.orchestratorKeys.get(workstreamId));
    if (record) record.swarmId = swarmId;
    const user = this.credentials.lookup(this.userKeys.get(workstreamId));
    if (user) user.swarmId = swarmId;
  }

  /** Restart recovery: binds the Orchestrator conversation's identity and, when unambiguous, its nested Swarm. */
  restoreOrchestratorSession(workstreamId: string, sessionId: string): { swarmId: string | null; candidates: string[] } {
    this.orchestratorCredentials(workstreamId, sessionId);
    return this.bridge.restoreOrchestratorBinding(workstreamId, sessionId);
  }

  // Person-turn guard ------------------------------------------------------------------------------

  /**
   * Platform guard for chat confirmations (`approve_plan`, `grant`,
   * W4 connector writes): only a running turn the person's own message started strictly after the
   * request (`sinceIso`, required) counts. System wake turns and messages sent from a widget never do. Returns an excerpt for audit posts.
   */
  requirePersonTurnConfirmation(sessionId: string | null | undefined, sinceIso: string | null | undefined, actionLabel: string): string {
    const turn = sessionId ? this.activeTurn(sessionId) : null;
    const since = sinceIso ? Date.parse(sinceIso) : Number.NaN;
    const started = turn ? turnStartedMs(turn) : Number.NaN;
    // Strictly later than the request (as SwarmService does): a turn that started in the same
    // millisecond could be the one that raised the request, so it can never approve it.
    if (!turn || turn.origin !== 'person' || !Number.isFinite(started) || !Number.isFinite(since) || !(started > since)) {
      throw new WorkstreamError(
        'operation_rejected',
        `${actionLabel}需要人的确认：只有人在主对话里亲自发来的、晚于该请求的消息这一轮才算数；系统唤醒的回合不能代替人确认。请先把要点讲给人，等人回复后再调用。`,
        { reason: 'person_turn_required' },
      );
    }
    if (isWidgetMessage(turn.prompt)) throw new WorkstreamError('operation_rejected', `${actionLabel}需要人的确认：${WIDGET_MESSAGE_REFUSAL}`, { reason: 'person_turn_required' });
    return excerpt(turn.prompt ?? '');
  }

  // Wakes ------------------------------------------------------------------------------------------

  /** A host observation about a sub-agent: kept on the board and sent to the Orchestrator as one P1 wake. */
  private hostNotice(agent: WorkstreamAgent, text: string): void {
    if (this.closed || this.store.isWorkstreamReadOnly(agent.workstreamId)) return;
    this.store.appendBoardEvent(agent.workstreamId, {
      kind: 'agent-outcome', from: 'host', to: [ORCHESTRATOR_HANDLE], taskId: agent.taskId, summary: excerpt(text, 8_000),
    });
    this.notifyOrchestrator(agent.workstreamId, { priority: 'P1', kind: 'notice', text });
  }

  private notifyOrchestrator(workstreamId: string, event: WorkstreamWakeEvent): void {
    if (!this.closed) this.wakeQueue.enqueue(workstreamId, event);
  }

  /**
   * The outcome of a sub-agent's Git approval goes to the agent. When it cannot be queued (lifecycle
   * hold, archived, paused integration) it is kept on the board and the Orchestrator is woken, so a
   * commit OID or refusal is never only in a log.
   */
  private deliverGitApprovalNotice(workstreamId: string, agentId: string, text: string): void {
    const agent = this.store.getAgent(workstreamId, agentId);
    // A message would revive an archived agent; its notice is only recorded.
    if (agent?.archived) {
      try {
        this.store.appendBoardEvent(workstreamId, {
          kind: 'agent-outcome', from: 'host', to: [agent.handle], ...(agent.taskId ? { taskId: agent.taskId } : {}),
          summary: `@${agent.handle} 已归档，Git 审批通知仅记录：${excerpt(text, 600)}`,
        });
      } catch (error) {
        console.warn('[workstream] could not record a Git approval notice:', error);
      }
      return;
    }
    let failure: unknown;
    try {
      this.runner.enqueueMessage(workstreamId, agentId, text);
      return;
    } catch (error) {
      failure = error;
    }
    const handle = agent?.handle ?? agentId;
    const why = failure instanceof Error ? failure.message : String(failure);
    try {
      this.store.appendBoardEvent(workstreamId, {
        kind: 'agent-outcome', from: 'host', to: [handle, ORCHESTRATOR_HANDLE], ...(agent?.taskId ? { taskId: agent.taskId } : {}),
        summary: `未能送达 @${handle} 的 Git 审批结果（${why}）：${excerpt(text, 600)}`,
      });
    } catch (error) {
      console.warn('[workstream] could not record an undelivered Git approval notice:', error);
    }
    this.notifyOrchestrator(workstreamId, {
      priority: 'P1', kind: 'notice',
      text: `[git approval] 未能送达 @${handle}（${why}）：${excerpt(text, 600)} 需要时请转告它。`,
    });
  }

  /** Makes a stuck wake overflow visible on the board: on the first failure and again when retries are exhausted. */
  private onWakeFlushed(workstreamId: string, result: WakeFlushResult): void {
    if (this.closed || result.status !== 'not_accepted') return;
    if ('deliveryRetry' in result && result.deliveryRetry) {
      // Retries in between stay quiet; only a spent backoff is recorded for the person.
      if (result.deliveryRetry.retryInMs !== null) return;
      try {
        this.store.appendBoardEvent(workstreamId, {
          kind: 'agent-outcome', from: 'host', to: [ORCHESTRATOR_HANDLE],
          summary: `有 ${result.events} 条唤醒更新多次无法送达 Orchestrator（${excerpt(result.reason ?? '', 300)}），已停止自动重试；内容保留在队列中，打开 Orchestrator 对话或发一条消息后会继续投递。`,
        });
      } catch (error) {
        console.warn('[workstream] could not record the wake delivery failure:', error);
      }
      return;
    }
    if (!('overflowRetry' in result) || !result.overflowRetry) return;
    const { attempt, retryInMs } = result.overflowRetry;
    if (attempt > 1 && retryInMs !== null) return;
    try {
      this.store.appendBoardEvent(workstreamId, {
        kind: 'agent-outcome', from: 'host', to: [ORCHESTRATOR_HANDLE],
        summary: retryInMs !== null
          ? `有 ${result.events} 条唤醒更新超过单批上限，且无法转存到共享文档空间；内容仍在队列中，${Math.round(retryInMs / 1000)} 秒后自动重试。`
          : `有 ${result.events} 条唤醒更新仍无法转存到共享文档空间，已停止自动重试；内容保留在队列中，请确认 Workstream 可写，下次有新事件或 Orchestrator 空闲时会再次尝试。`,
      });
    } catch (error) {
      console.warn('[workstream] could not record the wake overflow failure:', error);
    }
  }

  /**
   * The Orchestrator conversation finished a turn: first the idle context maintenance (W3a), then
   * the queued system wakes. A maintenance turn defers the wakes to the idle signal that follows it,
   * so they reach the compacted or fresh thread (with the armed briefing) instead of racing it.
   */
  notifySessionIdle(workstreamId: string): void {
    if (this.closed) return;
    if (this.rollover.onOrchestratorIdle(workstreamId)) return;
    this.wakeQueue.notifySessionIdle(workstreamId);
  }

  /** The person compacts the Orchestrator's context or rolls it over onto a fresh thread (W3a). */
  async rolloverOrchestrator(workstreamId: string, mode: 'compact' | 'rollover'): Promise<{ mode: 'compact' | 'rollover'; accepted: true }> {
    return this.rollover.runManual(workstreamId, mode);
  }

  /**
   * The person changes one role's model setting for this Workstream only (null: inherit the global one).
   * Task agents and Swarm members use it from the next spawn; the Orchestrator's model and effort from its
   * next turn, and another CLI for it moves the conversation there first.
   */
  async setAgentModel(workstreamId: string, role: AgentModelRole, value: unknown): Promise<void> {
    const models = this.deps.agentModels;
    if (!models) throw new WorkstreamError('operation_rejected', '当前环境不支持模型设置。');
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    this.assertNotArchived(ws);
    if (value !== null) {
      const setting = models.parse(role, value);
      const { cliId } = setting;
      if (cliId) {
        if (role === 'coordinator' && !canServeAsOrchestrator(cliId)) throw new WorkstreamError('invalid_argument', `${cliId} 不能作为协调者。`);
        const available = this.deps.availableClis?.();
        const missing = available && [cliId, setting.fallback?.cliId].find((id) => id && !available.includes(id));
        if (missing) throw new WorkstreamError('invalid_argument', `本机未安装或未启用 ${missing}，或它不能在 Workstream 中使用。`);
      }
      if (role === 'coordinator' && cliId) await this.moveOrchestrator(ws, { cliId, model: setting.model, effort: setting.effort });
    }
    await models.set(ws.id, role, value);
    this.store.notifyChanged(ws.id, 'agent-models');
  }

  /** The person changes one task role's SKILL.md binding for this Workstream (`undefined`: inherit global, `null`: disable). */
  async setTaskSkill(workstreamId: string, role: TaskModelRole, value: string | null | undefined): Promise<void> {
    const models = this.deps.agentModels;
    if (!models) throw new WorkstreamError('operation_rejected', '当前环境不支持 Skill 设置。');
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    this.assertNotArchived(ws);
    await models.setSkill(ws.id, role, value);
    this.store.notifyChanged(ws.id, 'agent-models');
  }

  /** The CLI the Orchestrator runs on: its conversation's, or the recorded one before it has a conversation. */
  orchestratorCli(workstreamId: string): string {
    const ws = this.requireWorkstream(workstreamId);
    const sessions = this.deps.orchestratorMaintenance?.();
    const sessionId = sessions?.sessionFor(workstreamId);
    return (sessionId ? sessions?.cli?.(sessionId) : null) ?? this.store.getAgent(ws.id, ws.orchestratorAgentId)?.cliId ?? 'codex';
  }

  private async moveOrchestrator(ws: Workstream, target: RolloverTarget): Promise<void> {
    if (this.orchestratorCli(ws.id) === target.cliId) return;
    if (this.deps.orchestratorMaintenance?.()?.sessionFor(ws.id)) await this.rollover.switchCli(ws.id, target);
    this.store.updateAgent(ws.id, ws.orchestratorAgentId, target);
    this.store.appendBoardEvent(ws.id, {
      kind: 'agent-message', from: 'user', to: [ORCHESTRATOR_HANDLE], summary: `人把协调者切换到 ${target.cliId}。`,
    });
  }

  /**
   * The person sent a new message in the Orchestrator conversation: it clears the Orchestrator's own
   * unknown outcome, but only a message submitted after the flag was set (a message queued earlier
   * and released later never counts). Returns whether it cleared the flag.
   */
  notePersonMessage(workstreamId: string, submittedAt: number = this.deps.now?.() ?? Date.now()): boolean {
    const ws = this.requireWorkstream(workstreamId);
    const orchestrator = this.store.getAgent(workstreamId, ws.orchestratorAgentId);
    const flaggedAt = orchestrator?.lastOutcomeUnknownAt ? Date.parse(orchestrator.lastOutcomeUnknownAt) : Number.NaN;
    if (orchestrator?.lastOutcomeUnknown && (!Number.isFinite(flaggedAt) || submittedAt > flaggedAt)) {
      this.store.acknowledgeUnknownOutcome(workstreamId, orchestrator.id, { via: 'person', actor: 'person-message' });
      return true;
    }
    return false;
  }

  /** UI 「确认并继续」 (IPC `workstream:acknowledge-unknown-outcome`, via person). */
  acknowledgeUnknownOutcomeByPerson(workstreamId: string, agentId: string): WorkstreamAgent {
    const target = this.store.getAgent(workstreamId, agentId);
    if (target?.lastOutcomeUnknown && target.role !== 'orchestrator') this.assertWriterStopped(target);
    if (target && target.role !== 'orchestrator') this.assertNotArchived(this.requireWorkstream(workstreamId));
    const result = this.store.acknowledgeUnknownOutcome(workstreamId, agentId, { via: 'person' });
    if (!result.ok) throw new WorkstreamError('operation_rejected', result.message, { reason: result.code });
    if (agentId === this.requireWorkstream(workstreamId).orchestratorAgentId) this.wakeQueue.notifySessionIdle(workstreamId);
    else this.runner.pump(agentId);
    return result.agent;
  }

  private onPermissionRequest(request: PendingPermissionRequest): void {
    this.store.appendBoardEvent(request.workstreamId, {
      kind: 'agent-message', from: 'host', to: [ORCHESTRATOR_HANDLE, request.handle],
      summary: `@${request.handle} 等待权限审批（${request.id}）：${request.summary}（${request.reason}）`,
    });
    this.notifyOrchestrator(request.workstreamId, {
      priority: 'P1', kind: 'notice',
      text: `[permission] @${request.handle} 暂停等待审批（${request.id}）：${request.summary}（${request.reason}）。人可以在右侧成员卡审批；或先在主对话征得人同意，再在人回复的那一轮调用 swarm(action="grant", name="${request.handle}", request="${request.id}") 放行一次。`,
    });
  }

  // Agents -----------------------------------------------------------------------------------------

  /** Resolves `sessionId` (agent id) or `@handle` to an agent of the Workstream. */
  resolveAgent(workstreamId: string, ref: unknown): WorkstreamAgent {
    const value = str(ref);
    if (!value) throw new WorkstreamError('invalid_argument', '需要 sessionId（Agent id 或 @handle）。');
    const handle = value.replace(/^@/, '').toLowerCase();
    const agents = this.store.listAgents(workstreamId, { includeArchived: true });
    const agent = agents.find((a) => a.id === value) ??
      agents.filter((a) => a.handle === handle).sort((a, b) => Number(a.archived === 'computer-deleted') - Number(b.archived === 'computer-deleted'))[0];
    if (!agent) throw new WorkstreamError('not_found', `Agent 不存在：${value}`);
    return agent;
  }

  private repoRootForSkill(ws: Workstream, repoId: string | null | undefined): string | null {
    const repo = (repoId ? ws.repos.find((entry) => entry.repoId === repoId) : null)
      ?? ws.repos.find((entry) => entry.repoId === ws.primaryRepoId)
      ?? ws.repos[0];
    return repo?.rootPath ?? ws.orchestratorCwd ?? null;
  }

  private agentSkillRef(workstreamId: string, agentId: string): string | null {
    return this.deps.agentModels?.skillOf(workstreamId, agentId) ?? this.ephemeralAgentSkills.get(agentId) ?? null;
  }

  private agentSkillDisplayName(ws: Workstream, agent: WorkstreamAgent): string | null {
    const ref = this.agentSkillRef(ws.id, agent.id);
    if (!ref) return null;
    if (isSkillName(ref)) return ref;
    const projectRoot = this.repoRootForSkill(ws, agent.repoId) ?? agent.cwd;
    const resolved = resolveSkillDir(ref, { projectRoot, ...this.deps.skillSearch, allowPath: true });
    return resolved?.name ?? null;
  }

  private buildAgentSkillPrompt(ws: Workstream, agent: WorkstreamAgent): string | null {
    const ref = this.agentSkillRef(ws.id, agent.id);
    if (!ref) return null;
    // Always resolve from the authoritative repository root (never the agent's writable worktree)
    // so uncommitted project skills work for writable/inspectOnly agents and a sub-agent cannot
    // tamper with its own SOP before HandoffAgent.
    const projectRoot = this.repoRootForSkill(ws, agent.repoId) ?? agent.cwd;
    const loaded = loadSkillBundle(ref, { projectRoot, ...this.deps.skillSearch, allowPath: true, cliId: agent.cliId });
    return loaded.ok ? loaded.bundle.promptSection : null;
  }

  private resolveSpawnSkill(
    ws: Workstream, repoId: string | null | undefined, kind: TaskKind | null, rawExplicitSkill: string | undefined, cliId: string,
  ): { ref: string; explicit: boolean; loaded: SkillBundleResult } | null {
    const projectRoot = this.repoRootForSkill(ws, repoId);
    if (rawExplicitSkill !== undefined) {
      if (!isSkillName(rawExplicitSkill)) {
        throw new WorkstreamError('invalid_argument', 'SpawnAgent 的 skill 参数必须是技能名称（字母/数字开头，可含 . _ -，最多 64 字符，不能是路径）。');
      }
      const loaded = loadSkillBundle(rawExplicitSkill, { projectRoot, ...this.deps.skillSearch, allowPath: false, cliId });
      if (!loaded.ok) {
        if (loaded.missing) {
          const available = discoverSkills({ projectRoot, ...this.deps.skillSearch }).map((entry) => entry.name);
          const hint = available.length ? `当前可用：${available.slice(0, 20).join('、')}${available.length > 20 ? ' 等' : ''}` : '当前项目和全局目录中未发现任何技能';
          throw new WorkstreamError('invalid_argument', `未找到 Skill「${rawExplicitSkill}」（${hint}）。`);
        }
        throw new WorkstreamError('operation_rejected', loaded.warning);
      }
      return { ref: rawExplicitSkill, explicit: true, loaded };
    }
    const boundRef = this.deps.agentModels?.effectiveSkill(ws.id, taskModelRole(kind)).skill ?? null;
    if (!boundRef) return null;
    const loaded = loadSkillBundle(boundRef, { projectRoot, ...this.deps.skillSearch, allowPath: true, cliId });
    return { ref: boundRef, explicit: false, loaded };
  }

  private skillResultFields(skill: { ref: string; explicit: boolean; loaded: SkillBundleResult } | null): {
    fields: Record<string, unknown>;
    boardSuffix: string;
    notes: string[];
  } {
    if (!skill) return { fields: {}, boardSuffix: '', notes: [] };
    if (skill.loaded.ok) {
      const { bundle } = skill.loaded;
      const refsText = bundle.referencesIncluded.length ? `+${bundle.referencesIncluded.length} references` : '';
      return {
        fields: {
          skill: {
            ref: bundle.ref,
            name: bundle.name,
            scope: bundle.scope,
            referencesIncluded: bundle.referencesIncluded,
            ...(bundle.referencesOmitted.length ? { referencesOmitted: bundle.referencesOmitted } : {}),
            ...(bundle.skillTruncated ? { truncated: true } : {}),
          },
          ...(bundle.warnings.length ? { skillWarnings: bundle.warnings } : {}),
        },
        boardSuffix: `，Skill ${bundle.name}${refsText ? ` (${refsText})` : ''}`,
        notes: [
          `已自动注入 Skill「${bundle.name}」${bundle.referencesIncluded.length ? `及 ${bundle.referencesIncluded.length} 个参考文档` : ''}到首轮指令。`,
          ...bundle.warnings,
        ],
      };
    }
    return {
      fields: {
        skill: { ref: skill.ref, missing: skill.loaded.missing },
        skillWarnings: [skill.loaded.warning],
      },
      boardSuffix: `，Skill「${skill.ref}」未找到（已跳过）`,
      notes: [skill.loaded.warning],
    };
  }

  /** The CLI, model and effort of a new task agent: the person's choices, then the coordinator's. */
  private chooseTaskModel(ws: Workstream, args: Record<string, unknown>, kind: TaskKind | null): ResolvedAgentModel {
    const request = { cliId: str(args.cli), model: str(args.model), effort: str(args.effort) };
    const fallback = this.deps.availableClis?.()[0] ?? 'codex';
    const readOnly = args.readOnly === true || args.role === 'listener' || args.policyCap === 'read-only';
    const refuse = (cliId: string): string | null => {
      try {
        this.runner.assertSubAgentCli(ws, { readOnly, ...(isWorkerPolicyCap(args.policyCap) ? { policyCap: args.policyCap } : {}) }, cliId);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    return this.deps.agentModels?.resolve(ws.id, taskModelRole(kind), request, fallback, refuse)
      ?? { cliId: request.cliId ?? fallback, model: request.model ?? null, effort: request.effort ?? null, notes: [] };
  }

  async spawnAgent(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ws = this.requireWorkstream(caller.workstreamId);
    this.store.assertWritable(ws.id);
    this.assertNotArchived(ws);
    this.assertObjectiveAllowsDispatch(caller);
    const handle = str(args.handle)?.replace(/^@/, '').toLowerCase();
    const brief = str(args.brief);
    if (!handle) throw new WorkstreamError('invalid_argument', 'SpawnAgent 需要 handle。');
    if (!brief) throw new WorkstreamError('invalid_argument', 'SpawnAgent 需要 brief。');
    if (this.store.listAgents(ws.id, { includeArchived: true }).some((a) => a.handle === handle && a.archived !== 'computer-deleted')) {
      throw new WorkstreamError('duplicate', `@${handle} 已存在；同一任务的后续工作请用 SendMessage 复用它。`);
    }
    const taskId = str(args.taskId) ?? null;
    // Pre-check the task before any worktree exists: present, open, writable.
    let task = taskId ? this.requireAssignableTask(ws.id, taskId, '派发') : null;
    const opensTask = args.taskTitle !== undefined;
    if (opensTask && (taskId || args.integration === true)) {
      throw new WorkstreamError('invalid_argument', taskId
        ? 'taskId 与 taskTitle 只能给一个：已有任务用 taskId，新任务用 taskTitle。'
        : '临时整合 Agent 不新建任务：请去掉 taskTitle。');
    }
    const role = args.role === 'listener' ? 'listener' : 'task-agent';
    // The host knows an integration agent itself; every other kind is the coordinator's to name.
    const kind = args.integration === true ? 'integration' : this.deps.agentModels?.findKind(str(args.kind)) ?? null;
    const kindName = kind ? this.deps.agentModels?.kindLabel(kind) ?? kind : null;
    const chosen = this.chooseTaskModel(ws, args, kind);
    const { cliId } = chosen;
    if (args.skill !== undefined && args.skill !== null && typeof args.skill !== 'string') {
      throw new WorkstreamError('invalid_argument', 'SpawnAgent 的 skill 参数必须是字符串。');
    }
    const explicitSkill = str(args.skill);
    if (args.policyCap !== undefined && !isWorkerPolicyCap(args.policyCap)) {
      throw new WorkstreamError('invalid_argument', `未知的权限档位：${String(args.policyCap)}`);
    }
    if (args.integration === true) return this.spawnIntegrationAgent(caller, ws, { handle, brief, chosen, taskId, args, explicitSkill });
    const targetRepoId = args.repoId === undefined ? task?.repoId ?? undefined : (str(args.repoId) ?? null);
    const resolvedSkill = this.resolveSpawnSkill(ws, targetRepoId, kind, explicitSkill, cliId);
    const skillInfo = this.skillResultFields(resolvedSkill);
    const plan = this.runner.planAgent(ws, {
      role, title: str(args.title) ?? handle, handle, cliId, model: chosen.model, effort: chosen.effort,
      repoId: targetRepoId,
      readOnly: args.readOnly === true || args.policyCap === 'read-only',
      ...(isWorkerPolicyCap(args.policyCap) ? { policyCap: args.policyCap } : {}),
      taskId,
    });
    const inspectNote = plan.inspectOnly
      ? `${cliId} 不能强制只读，所以它改在自己的独立 worktree 里运行，并已要求它只检查、不改文件；那里只有已提交的代码，看不到主检出里未提交的改动。`
      : null;
    // Every check of the spawn has passed: a refused one leaves no card behind.
    if (opensTask) {
      task = this.createTask(caller, { title: args.taskTitle, notes: brief, repoId: plan.agent.repoId });
      plan.agent.taskId = task.id;
      if (plan.worktree) plan.worktree.taskId = task.id;
    }
    // The worktree is created in the background after the record is durable: no turn starts before it exists.
    let agent: WorkstreamAgent;
    try {
      agent = this.store.insertAgent(ws.id, plan.agent);
    } catch (error) {
      if (opensTask && task) this.tasks.deleteTask(ws.id, task.id);
      throw error;
    }
    if (task) {
      try {
        this.tasks.updateTask(ws.id, task.id, {
          assigneeAgentId: agent.id,
          addLinks: [{ kind: 'session', sessionId: agent.id, label: `@${agent.handle}` }],
          ...(task.status === 'todo' ? { status: 'in_progress' as const } : {}),
        });
      } catch (error) {
        try {
          this.store.deleteAgent(ws.id, agent.id);
          this.runner.releaseAgentTimeline(agent.id, { forget: true });
          if (opensTask) this.tasks.deleteTask(ws.id, task.id);
        } catch (rollback) {
          const detail = rollback instanceof Error ? rollback.message : String(rollback);
          throw new WorkstreamError(error instanceof WorkstreamError ? error.code : 'operation_rejected',
            `${error instanceof Error ? error.message : String(error)}；回滚未完成：未能删除 Agent 记录：${detail}`, { reason: 'spawn_rollback_incomplete' });
        }
        throw error;
      }
    }
    const policy = resolveAgentPolicy(ws.autonomy, agent);
    this.store.appendBoardEvent(ws.id, {
      kind: 'agent-message', from: caller.role === 'user' ? 'user' : caller.handle, to: [agent.handle], taskId: agent.taskId,
      summary: `派发 @${agent.handle}（${kindName ? `${kindName}，` : ''}${agent.cliId}${fallbackMark(chosen)}${skillInfo.boardSuffix}，${policy}${plan.worktree ? '，独立 worktree（后台创建中）' : ''}）：${inspectNote ? `[要求只读] ${inspectNote} ` : ''}${excerpt(brief, 400)}`,
      refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
    });
    if (agent.cliId === 'antigravity' && !agent.readOnly) {
      this.store.appendBoardEvent(ws.id, {
        kind: 'agent-outcome', from: 'host', to: [ORCHESTRATOR_HANDLE],
        summary: `[风险提示] @${agent.handle} 使用 Antigravity：它在任何权限模式下都可能不经询问写入自己工作树以外的文件。Git 提交和推送仍会被拦截，写入主检出会在回合结束后被审计标记，但写入其他工作树无法发现。需要严格隔离时请改用 Codex 或 Claude。`,
      });
    }
    // Record kind / skill / inspectOnly before enqueueMessage so an immediate pump (read-only agents) sees them on turn 1.
    if (plan.inspectOnly) {
      await this.deps.agentModels?.setControl(ws.id, agent.id, { inspectOnly: true })
        .catch((error: unknown) => console.warn('[workstream] the read-only request of a new agent was not stored:', error));
    }
    if (kind) {
      await this.deps.agentModels?.noteKind(ws.id, agent.id, kind)
        .catch((error: unknown) => console.warn('[workstream] the kind of a new agent was not stored:', error));
    }
    if (resolvedSkill?.loaded.ok) {
      if (this.deps.agentModels) {
        await this.deps.agentModels.noteSkill(ws.id, agent.id, resolvedSkill.ref)
          .catch((error: unknown) => console.warn('[workstream] the skill of a new agent was not stored:', error));
      } else {
        this.ephemeralAgentSkills.set(agent.id, resolvedSkill.ref);
      }
    }
    const taskNote = opensTask && task ? `[host] ${task.id} was opened from this brief: its notes are the text below, so you need not read the task first.\n\n` : '';
    const queued = this.runner.enqueueMessage(ws.id, agent.id, taskNote + (plan.inspectOnly
      ? `[host] This is a read-only assignment: inspect and report, do not edit files. You work in your own worktree of the committed code; uncommitted changes in the main checkout are not visible there, so say so if they matter.\n\n${brief}`
      : brief));
    await this.store.flushWorkstreamDurable(ws.id);
    if (plan.worktree) this.prepareWorkspace(ws.id, agent.id, plan.worktree);
    const queue = this.queueNotice(ws.id, agent.id);
    return {
      agentId: agent.id, handle: agent.handle, role: agent.role, kind: (isCustomTaskKindId(kind) ? kindName : kind) ?? 'other', status: queued.status, ...agentModelResult(agent, chosen), policy,
      readOnly: agent.readOnly, workspaceMode: agent.workspaceMode, taskId: agent.taskId,
      ...skillInfo.fields,
      ...(plan.worktree ? { workspace: 'preparing' } : { cwd: agent.cwd, worktreePath: agent.worktreePath }),
      ...(plan.inspectOnly ? { inspectOnly: true } : {}),
      ...queue.fields,
      note: [
        ...(opensTask && task ? [`已建任务 ${task.id}，简报就是它的说明，无需再 CreateTask。`] : []),
        ...(inspectNote ? [inspectNote] : []),
        ...skillInfo.notes,
        plan.worktree
          ? `已派发并立即返回；它的独立 worktree 正在后台创建，建好后${queue.fields.queuedFor ? '排队等空位' : '自动开始'}。创建失败会通知你。它完成、被阻塞或产出依赖物时会回报你。`
          : '已派发并立即返回；它完成、被阻塞或产出依赖物时会回报你。',
        ...queue.notes,
      ].join(''),
    };
  }

  /** Why a freshly dispatched agent will not start yet, for the tool result; empty when it can. */
  private queueNotice(workstreamId: string, agentId: string): { fields: { queuedFor?: string }; notes: string[] } {
    const agent = this.store.getAgent(workstreamId, agentId);
    const forecast = agent ? this.runner.queueForecast(agent) : null;
    if (!agent || !forecast) return { fields: {}, notes: [] };
    return {
      fields: { queuedFor: describeAdmissionForecast(forecast, agent.cliId, this.deps.now?.() ?? Date.now()) },
      notes: ['它现在要排队（原因见 queuedFor），轮到时宿主会自动开始：不要重发或改派，告诉人它在排队和原因即可。'],
    };
  }

  /**
   * Creates a spawned agent's own worktree in the background, then records it (path, branch, baseline)
   * and lets its queued brief start. A failure undoes the spawn as `computer-deleted` (handle reusable)
   * and tells the Orchestrator. A worktree that could not be recorded is removed again.
   */
  private prepareWorkspace(workstreamId: string, agentId: string, input: WorktreeFactoryInput): void {
    this.runner.trackWorkspacePreparation(agentId, workstreamId, (async () => {
      let placed: PreparedWorktree;
      try {
        placed = await this.runner.createAgentWorktree(input);
      } catch (error) {
        await this.workspaceFailed(workstreamId, agentId, error);
        return;
      }
      const baseline = await captureAgentBaseline(placed.worktreePath);
      let recorded = false;
      try {
        const agent = this.store.getAgent(workstreamId, agentId);
        if (!agent || agent.archived || !workspacePending(agent)) throw new WorkstreamError('operation_rejected', 'Agent 已不存在或已归档。');
        this.store.updateAgent(workstreamId, agentId, { ...placedWorkspace(placed), gitBaseline: baseline });
        recorded = true;
        await this.store.flushWorkstreamDurable(workstreamId);
      } catch (error) {
        if (recorded) throw error;
        const ws = this.store.getWorkstream(workstreamId);
        const repoId = ws?.repos.find((r) => r.rootPath === input.repoRootPath)?.repoId ?? null;
        const orphan = { ...this.store.getAgent(workstreamId, agentId), id: agentId, ...placedWorkspace(placed), repoId, integrationId: null, gitBaseline: baseline } as WorkstreamAgent;
        const cleanup = ws ? await this.runner.removeWorkspace(ws, orphan).then(() => null, (e: unknown) => e) : new Error('Workstream 已不存在');
        await this.workspaceFailed(workstreamId, agentId, cleanup
          ? new Error(`${error instanceof Error ? error.message : String(error)}；刚创建的 worktree ${placed.worktreePath} 未能清理：${cleanup instanceof Error ? cleanup.message : String(cleanup)}`)
          : error);
      }
    })());
  }

  /** The spawn could not get its worktree: drop the queued brief, retire the agent, tell the Orchestrator. */
  private async workspaceFailed(workstreamId: string, agentId: string, error: unknown): Promise<void> {
    const agent = this.store.getAgent(workstreamId, agentId);
    if (!agent || agent.archived || this.store.isWorkstreamReadOnly(workstreamId)) return;
    const reason = excerpt(error instanceof Error ? error.message : String(error), 600);
    this.runner.dropQueue(workstreamId, agentId);
    this.revokeAgentCredentials(agentId);
    this.store.updateAgent(workstreamId, agentId, { lastError: `独立 worktree 创建失败：${reason}` });
    this.store.archiveAgent(workstreamId, agentId, { keepWorkspace: false, force: true });
    this.runner.releaseAgentTimeline(agentId, { forget: true });
    const text = `[spawn-failed] @${agent.handle} 的独立 worktree 创建失败：${reason}。它没有开始运行，已撤销（@${agent.handle} 可以重用）；需要时请重新 SpawnAgent${agent.taskId ? `（taskId=${agent.taskId}）` : ''}。`;
    this.store.appendBoardEvent(workstreamId, {
      kind: 'agent-outcome', from: 'host', to: [ORCHESTRATOR_HANDLE], taskId: agent.taskId, summary: text,
      refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
    });
    this.notifyOrchestrator(workstreamId, { priority: 'P1', kind: 'notice', text });
    await this.store.flushWorkstreamDurable(workstreamId);
  }

  /**
   * Startup: agents recorded before their worktree existed (the app quit or crashed meanwhile) get it
   * now; one whose repository is no longer bound fails like a spawn would.
   */
  resumeWorkspacePreparation(): number {
    let resumed = 0;
    for (const ws of this.store.listWorkstreams()) {
      if (this.store.isWorkstreamReadOnly(ws.id)) continue;
      for (const agent of this.store.listAgents(ws.id)) {
        if (!workspacePending(agent) || this.runner.workspacePreparation(agent.id)) continue;
        const repo = ws.repos.find((r) => r.repoId === agent.repoId);
        resumed += 1;
        if (!repo) {
          this.runner.trackWorkspacePreparation(agent.id, ws.id, this.workspaceFailed(ws.id, agent.id, new Error('仓库已解绑')));
          continue;
        }
        this.prepareWorkspace(ws.id, agent.id, { repoRootPath: repo.rootPath, handle: agent.handle, taskId: agent.taskId });
      }
    }
    return resumed;
  }

  /**
   * A temporary integration agent (ADR D7.1): a writable task agent whose directory is the
   * Orchestrator's integration worktree. It resolves a conflicted merge under the usual worktree
   * boundary (host-owned Git subcommands stay blocked), never commits or pushes, and must be archived
   * (OS exit confirmed) before GitMerge continue / abort / finalize. One at a time per integration.
   */
  private async spawnIntegrationAgent(
    caller: WorkstreamCaller, ws: Workstream,
    input: { handle: string; brief: string; chosen: ResolvedAgentModel; taskId: string | null; args: Record<string, unknown>; explicitSkill?: string },
  ): Promise<Record<string, unknown>> {
    if (caller.role !== 'orchestrator') throw new WorkstreamError('permission_denied', '只有 Orchestrator 能派发临时整合 Agent。', { reason: 'permission_denied' });
    const record = ws.gitIntegration;
    if (!record?.worktreePath) throw new WorkstreamError('operation_rejected', '还没有整合工作树：先 GitMerge(action="prepare")。', { reason: 'no_integration' });
    if (record.paused || record.takenOverByPerson) throw new WorkstreamError('operation_rejected', '整合已暂停或被人接管，不能派发整合 Agent。', { reason: 'integration_paused' });
    if (this.git.integrationWritersLive(ws.id, record.id) || this.store.listAgents(ws.id).some((a) => a.integrationId === record.id)) {
      throw new WorkstreamError('operation_rejected', '这个整合已有一个临时整合 Agent；先归档它再派发新的。', { reason: 'integration_writer_exists' });
    }
    if (input.args.readOnly === true || input.args.role === 'listener') throw new WorkstreamError('invalid_argument', '临时整合 Agent 必须可写。');
    const repo = ws.repos.find((r) => r.rootPath === record.repoRootPath) ?? ws.repos.find((r) => r.repoId === ws.primaryRepoId);
    this.runner.assertSubAgentCli(ws, { readOnly: false, ...(isWorkerPolicyCap(input.args.policyCap) ? { policyCap: input.args.policyCap } : {}) }, input.chosen.cliId);
    const resolvedSkill = this.resolveSpawnSkill(ws, repo?.repoId ?? null, 'integration', input.explicitSkill, input.chosen.cliId);
    const skillInfo = this.skillResultFields(resolvedSkill);
    let agent = this.store.insertAgent(ws.id, {
      role: 'task-agent', title: str(input.args.title) ?? `整合 ${record.integrationBranch}`, handle: input.handle, cliId: input.chosen.cliId,
      model: input.chosen.model, effort: input.chosen.effort, readOnly: false, repoId: repo?.repoId ?? null,
      taskId: input.taskId, cwd: record.worktreePath, workspaceMode: 'worktree', worktreePath: record.worktreePath,
      branch: record.integrationBranch, ownsBranch: false, baseCommit: record.headOid,
      ...(isWorkerPolicyCap(input.args.policyCap) ? { policyCap: input.args.policyCap } : {}),
    });
    agent = this.store.updateAgent(ws.id, agent.id, { integrationId: record.id });
    if (resolvedSkill?.loaded.ok) {
      if (this.deps.agentModels) {
        await this.deps.agentModels.noteSkill(ws.id, agent.id, resolvedSkill.ref)
          .catch((error: unknown) => console.warn('[workstream] the skill of a new integration agent was not stored:', error));
      } else {
        this.ephemeralAgentSkills.set(agent.id, resolvedSkill.ref);
      }
    }
    await this.deps.agentModels?.noteKind(ws.id, agent.id, 'integration')
      .catch((error: unknown) => console.warn('[workstream] the kind of a new integration agent was not stored:', error));
    const policy = resolveAgentPolicy(ws.autonomy, agent);
    this.store.appendBoardEvent(ws.id, {
      kind: 'agent-message', from: caller.handle, to: [agent.handle], taskId: agent.taskId,
      summary: `派发临时整合 Agent @${agent.handle}（${agent.cliId}${fallbackMark(input.chosen)}${skillInfo.boardSuffix}，${policy}，整合工作树 ${record.integrationBranch}）：${excerpt(input.brief, 400)}`,
    });
    const queued = this.runner.enqueueMessage(ws.id, agent.id, input.brief);
    const queue = this.queueNotice(ws.id, agent.id);
    return {
      agentId: agent.id, handle: agent.handle, role: agent.role, status: queued.status, ...agentModelResult(agent, input.chosen), policy, integrationId: record.id,
      cwd: agent.cwd, worktreePath: agent.worktreePath,
      ...skillInfo.fields,
      ...queue.fields,
      note: [...skillInfo.notes, '它只在整合工作树里解决冲突，不提交也不推送；完成后 ArchiveAgent 让它停下，再 GitMerge(action="continue", resolvedFiles) 或 abort。', ...queue.notes].join(''),
    };
  }

  /** D7.1 managed Git tools; identity comes from the caller's token, access is recomputed every call. */
  async gitTool(caller: WorkstreamCaller, tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (tool !== 'GitMergePreview') this.assertNotArchived(this.requireWorkstream(caller.workstreamId));
    return this.git.run(caller, tool, args);
  }

  /** Person (IPC): updates the Workstream's Git delivery ceiling, targets and requested level. */
  updateGitDelivery(workstreamId: string, update: WorkstreamGitConfigUpdate): Promise<Workstream> {
    return this.git.updateConfig(workstreamId, update);
  }

  /** Person (IPC): answers one pending Git approval of a sub-agent (or nested Swarm member). */
  respondGitApproval(workstreamId: string, approvalId: string, decision: GitApprovalDecision): Promise<GitApprovalOutcome> {
    return this.git.respondApproval(workstreamId, approvalId, decision);
  }

  /** Person (IPC): ends the Workstream's session trust for managed commits / pushes. */
  revokeGitSessionTrust(workstreamId: string): { revoked: boolean } {
    return this.git.revokeSessionTrust(workstreamId);
  }

  /** Person (IPC): the integration record and pending managed Git steps, read-only. */
  gitDeliverySnapshot(workstreamId: string): Record<string, unknown> {
    return this.git.snapshot(workstreamId);
  }

  /** Person (IPC): pause durably, then stop every temporary integration agent behind its OS exit. */
  takeoverIntegration(workstreamId: string): Promise<GitIntegrationRecord> {
    return this.git.takeover(workstreamId, async (agent) => {
      this.revokeAgentCredentials(agent.id);
      this.runner.dropQueue(workstreamId, agent.id);
      await this.runner.stopAgent(agent.id);
      // A turn cut off by a host stop leaves its status behind; once the exit is confirmed it is idle,
      // or the takeover's liveness check (the snapshot's) would wait on it forever.
      const current = this.store.getAgent(workstreamId, agent.id);
      if (current && !this.hasLiveWriter(current) && !this.runner.isRunning(agent.id) && (current.status !== 'idle' || current.waitingOn)
        && !this.store.isWorkstreamReadOnly(workstreamId)) {
        this.store.updateAgent(workstreamId, agent.id, { status: 'idle', waitingOn: null, pendingMessageCount: 0 });
      }
    });
  }

  /** Person (IPC): hands a paused or taken-over integration back to the Orchestrator. */
  resumeIntegration(workstreamId: string): Promise<GitIntegrationRecord> {
    return this.git.resume(workstreamId);
  }

  /** Person (IPC): re-checks or discards a stuck pending managed Git step (an agent's, or the integration's). */
  settlePendingGitAction(workstreamId: string, input: { agentId?: string | null; mode: 'reconcile' | 'discard' }): Promise<Record<string, unknown>> {
    return this.git.settlePending(workstreamId, input);
  }

  /** Startup: reconciles write-ahead Git records of every writable Workstream (read-only ones untouched). */
  recoverGitDelivery(): Promise<Array<{ workstreamId: string; outcome: string }>> {
    return this.git.recover();
  }

  /**
   * ReadAgentTranscript: one page of a sub-agent's turns. Live timeline first (it includes the turn
   * still streaming), else the copy saved at its last turn end or exit. Read-only: creates nothing.
   */
  async readAgentTranscript(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const agent = this.resolveAgent(caller.workstreamId, args.sessionId ?? args.agentId);
    if (agent.role === 'orchestrator') {
      throw new WorkstreamError('invalid_argument', 'Orchestrator 的对话就在主对话里，ReadAgentTranscript 只读子 Agent 的过程。');
    }
    let snapshot: WorkerTimelineSnapshot | null = null;
    let source: 'live' | 'saved' | 'swarm' | 'none' = 'none';
    if (agent.role === 'swarm-member') {
      const swarm = this.bridge.swarm;
      if (agent.swarmMemberId && swarm?.store.getMember(agent.swarmMemberId)) {
        snapshot = await swarm.loadedMemberTimeline(agent.swarmMemberId);
        if (snapshot) source = 'swarm';
      }
    } else if (this.runner.durableHistory) {
      snapshot = await this.runner.loadedAgentTimeline(caller.workstreamId, agent.id);
      if (snapshot?.turns.length) source = snapshot.alive ? 'live' : 'saved';
    } else {
      snapshot = this.runner.agentTimeline(agent.id);
      if (snapshot) source = 'live';
    }
    const page = paginateTranscript(snapshot, args);
    return {
      agentId: agent.id, handle: agent.handle, role: agent.role, status: agent.status, cliId: agent.cliId, source,
      ...page,
      ...(page.totalTurns === 0 ? { note: '还没有可查看的回合记录（它尚未运行，或在本次启动前没有保存过时间线）。' }
        : snapshot?.olderHistory && !page.hasOlder ? { note: '更早的回合保存在会话记录里，这里只列出最近加载的部分。' } : {}),
    };
  }

  listAgents(caller: WorkstreamCaller, args: Record<string, unknown> = {}): Record<string, unknown> {
    const requests = this.runner.listPermissionRequests(caller.workstreamId);
    const capacity = this.runner.admission.snapshot();
    const at = this.deps.now?.() ?? Date.now();
    const coordinator = caller.role === 'orchestrator' || caller.role === 'user';
    return {
      agents: this.store.listAgents(caller.workstreamId, { includeArchived: args.includeArchived === true }).map((a) => {
        const block = this.runner.admission.waitReason(a.id);
        const stall = this.runner.stallState(a.id);
        const view = coordinator ? this.agentView(a, requests.filter((r) => r.agentId === a.id)) : workstreamPeerAgentView(a);
        return {
          ...view,
          // Parked: waiting on the person with its running slot released (not counted in capacity.running).
          ...(this.runner.isParked(a.id) ? { parked: true, runState: '等待审批（已让出运行名额）' } : {}),
          ...(!a.archived && workspacePending(a) ? { workspace: 'preparing', runState: '正在创建独立 worktree，建好后自动开始' } : {}),
          ...(this.isPausedByPerson(a) ? { runState: '人已暂停它；排队的消息保留，等人继续' } : block ? { queuedFor: describeAdmissionBlock(block) } : {}),
          ...(stall ? { stall } : {}),
        };
      }),
      capacity: {
        maxRunning: capacity.limits.maxRunning, maxRunningPerCli: capacity.limits.maxRunningPerCli,
        running: capacity.running, runningByCli: capacity.runningByCli, waiting: capacity.waiting.length,
        cooldowns: capacity.cooldowns.map((c) => ({ cli: c.cliId, minutesLeft: Math.max(1, Math.ceil((c.until - at) / 60_000)), reason: c.reason })),
      },
    };
  }

  private async measure(agent: WorkstreamAgent): Promise<AgentOutcomeMeasurement> {
    return (this.deps.measureOutcome ?? ((a) => this.runner.measureOutcome(a)))(agent);
  }

  private async outcomeRefusal(agent: WorkstreamAgent, message: string, reason: string): Promise<WorkstreamError> {
    const measured = await this.measure(agent).catch(() => null);
    return new WorkstreamError('outcome_unknown_requires_ack', message, {
      reason,
      agentId: agent.id,
      handle: agent.handle,
      role: agent.role,
      archived: agent.archived ?? null,
      lastError: agent.lastError,
      worktree: measured
        ? { cwd: measured.summary.cwd, head: measured.summary.worktreeHead, statusPorcelain: measured.summary.statusPorcelain, diffStat: measured.summary.diffStat,
          ...(measured.summary.untrackedTruncated ? { untrackedTruncated: measured.summary.untrackedTruncated } : {}) }
        : null,
      timeline: measured?.summary.recentTimeline ?? [],
      lastTurnText: agent.lastTurnText,
      next: agent.role === 'orchestrator'
        ? '只能由人在主对话发新消息或在界面确认解除。'
        : '先调用 InspectAgentOutcome 核对改动并取得 ackToken，再 SendMessage(acknowledgeUnknownOutcome=<ackToken>)。',
    });
  }

  /**
   * Step 1 of the Orchestrator's two-step outcome check (I4): the host measures the agent's worktree and
   * timeline and issues a one-time `ackToken` bound to that snapshot. Never for the Orchestrator itself.
   */
  async inspectAgentOutcome(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const agent = this.resolveAgent(caller.workstreamId, args.sessionId ?? args.agentId);
    if (agent.role === 'orchestrator') {
      throw new WorkstreamError('person_ack_required', 'Orchestrator 自身的未知结果只能由人在主对话发新消息或在界面确认解除，不能自证。', { reason: 'person_ack_required' });
    }
    if (agent.archived === 'computer-deleted') throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除，无法核对。`);
    if (agent.lastOutcomeUnknown) this.assertWriterStopped(agent);
    const measured = await this.measure(agent);
    const view = { agentId: agent.id, handle: agent.handle, lastOutcomeUnknown: agent.lastOutcomeUnknown, snapshot: measured.snapshot, ...measured.summary };
    if (!agent.lastOutcomeUnknown) return { ...view, ackToken: null, note: '结果已知，无需确认。' };
    // A truncated measurement is never bound to a token: it cannot be checked again, only by the person.
    if (measured.summary.untrackedTruncated) return { ...view, ackToken: null, note: measured.summary.untrackedTruncated.note };
    const inspection = this.store.recordOutcomeInspection(caller.workstreamId, agent.id, measured.snapshot);
    return {
      ...view,
      ackToken: inspection.ackToken,
      inspectedAt: inspection.inspectedAt,
      note: '核对 diff 与时间线后，用 SendMessage(acknowledgeUnknownOutcome=<ackToken>, message=<下一步指令>) 续做；期间若工作区或时间线再变化，令牌作废需重新核对。',
    };
  }

  /**
   * Sends a message. To the Orchestrator it becomes a P1 wake (P0 from the person); to a sub-agent
   * it queues a turn, behind the I4 gate: an unknown outcome refuses every message (and archive
   * revival) unless a matching one-time `ackToken` is presented with a fresh host measurement.
   */
  async sendMessage(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ws = this.requireWorkstream(caller.workstreamId);
    this.assertNotArchived(ws);
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!message) throw new WorkstreamError('invalid_argument', 'SendMessage 需要非空 message。');
    if (message.length > 100_000) throw new WorkstreamError('invalid_argument', 'message 过长（上限 100000 字符）。');
    const target = this.resolveAgent(ws.id, args.sessionId ?? args.to);
    const from = caller.role === 'user' ? 'user' : caller.handle;
    const steer = args.steer === true;
    if (steer && caller.role !== 'orchestrator' && caller.role !== 'user') {
      throw new WorkstreamError('permission_denied', `@${caller.handle} 不能实时引导（steer）其他 Agent。`, { reason: 'permission_denied' });
    }
    if (target.role !== 'orchestrator') this.assertObjectiveAllowsDispatch(caller);
    // Every attachment is checked and read before anything is published or delivered.
    const prepared = this.prepareAttachments(caller, args.attachments);

    if (target.role === 'orchestrator') {
      if (caller.role === 'orchestrator') throw new WorkstreamError('invalid_argument', 'Orchestrator 不能给自己发消息。');
      const reported = caller.agentId ? this.runner.reportReceipt(caller.agentId) : null;
      const maxMsgBytes = Math.max(256, this.deps.orchestratorMessageMaxBytes ?? DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES);
      const rawBytes = Buffer.byteLength(message, 'utf8');
      const senderPrefix = `@${from}${caller.taskId ? `（${caller.taskId}）` : ''}：`;
      const prefixBytes = Buffer.byteLength(senderPrefix, 'utf8');
      const sent = await this.publishAttachments(ws.id, caller, prepared, true);
      const block = attachmentBlock(sent, true);
      const blockBytes = Buffer.byteLength(block, 'utf8');
      let overflowPath: string | null = null;
      let wakeBody = message;
      if (prefixBytes + rawBytes + blockBytes > maxMsgBytes) {
        const overflowHeader = [
          `# Overflow Message from @${from}`,
          '',
          `- Workstream: ${ws.id}`,
          `- Sender: @${from}${caller.agentId ? ` (${caller.agentId})` : ''}`,
          ...(caller.taskId ? [`- Task: ${caller.taskId}`] : []),
          `- Size: ${rawBytes} bytes`,
          `- RecordedAt: ${new Date(this.deps.now?.() ?? Date.now()).toISOString()}`,
          '',
          '---',
          '',
        ].join('\n');
        overflowPath = await this.saveOverflowDocument(ws.id, caller.agentId ?? from, `${overflowHeader}${message}${block}\n`);
        if (!overflowPath) {
          throw new WorkstreamError(
            'operation_rejected',
            '消息超过单条上限且无法无损转存到共享文档空间（已拒绝发送以避免内容丢失）；请确认 Workstream 可写后重试。',
            { reason: 'overflow_persist_failed' },
          );
        }
        const bodyBudget = Math.max(64, maxMsgBytes - prefixBytes - blockBytes);
        wakeBody = formatBudgetedExcerpt(message, bodyBudget, {
          overflowPath,
          label: `@${from} 汇报正文`,
        });
      }
      const refs: Array<{ type: 'task' | 'doc'; value: string }> = [
        ...(caller.taskId ? [{ type: 'task' as const, value: caller.taskId }] : []),
        ...(overflowPath ? [{ type: 'doc' as const, value: overflowPath }] : []),
        ...sent.map((a) => ({ type: 'doc' as const, value: a.path })),
      ];
      this.store.appendBoardEvent(ws.id, {
        kind: 'agent-message', from, to: [ORCHESTRATOR_HANDLE], taskId: caller.taskId,
        summary: excerpt(`${wakeBody}${sent.length ? ` [附件 ${sent.length} 个：${sent.map((a) => a.name).join('、')}]` : ''}`, 8_000), refs,
      });
      if (caller.agentId) this.awaitingReport.delete(caller.agentId);
      this.notifyOrchestrator(ws.id, {
        priority: caller.role === 'user' ? 'P0' : 'P1', kind: 'agent-message',
        text: `${senderPrefix}${wakeBody}${block}`,
      });
      reported?.();
      return {
        delivered: 'queued',
        to: ORCHESTRATOR_HANDLE,
        ...(sent.length ? { attachments: sent.map(({ localPath: _localPath, ...a }) => a) } : {}),
        ...(overflowPath ? { overflowPath, truncated: true } : {}),
        note: overflowPath
          ? `正文超过 ${maxMsgBytes} 字节，完整内容已自动转存到 ${overflowPath}；Orchestrator 会在下一次系统唤醒时收到摘要与文档链接。`
          : 'Orchestrator 会在下一次系统唤醒时收到。',
      };
    }
    if (caller.role !== 'orchestrator' && caller.role !== 'user') {
      throw new WorkstreamError('permission_denied', `@${caller.handle} 只能给 Orchestrator 发消息。`, { reason: 'permission_denied' });
    }
    if (target.role === 'swarm-member') {
      throw new WorkstreamError('operation_rejected', `@${target.handle} 是嵌套 Swarm 成员：请用 post_message @成员名 在 Swarm 看板上沟通。`);
    }

    this.store.assertWritable(ws.id);
    const hold = this.runner.lifecycleHold(target.id);
    if (hold) throw new WorkstreamError('operation_rejected', `@${target.handle} 正在${hold}，请等它完成后再发消息。`, { reason: 'lifecycle_busy' });
    // Validate a task hand-over before anything changes (ack, revival, queue).
    const newTaskId = str(args.taskId);
    const newTask = newTaskId ? this.requireAssignableTask(ws.id, newTaskId, '分配') : null;
    if (newTask && newTask.id !== target.taskId) {
      // A busy agent keeps the task it is working on: re-assigning mid-turn would mislabel that turn.
      if (target.status !== 'idle' || target.waitingOn || this.runner.isRunning(target.id)) {
        throw new WorkstreamError('operation_rejected', `@${target.handle} 正在执行 ${target.taskId ?? '当前回合'}，请等它空闲后再改派 ${newTask.id}（或先 InterruptAgent）。`, { reason: 'agent_busy' });
      }
      // Its worktree belongs to one repository: binding a task of another repository would be wrong.
      if (target.repoId && newTask.repoId && newTask.repoId !== target.repoId && target.workspaceMode === 'worktree') {
        throw new WorkstreamError('operation_rejected', `${newTask.id} 属于仓库 ${newTask.repoId}，而 @${target.handle} 的 worktree 在 ${target.repoId}；请为它另派一个 Agent。`, { reason: 'repo_mismatch' });
      }
    }
    let agent = target;
    let acknowledged = false;
    const ackToken = str(args.acknowledgeUnknownOutcome);
    if (ackToken && agent.lastOutcomeUnknown) {
      // The old writer must have stopped before its outcome can be checked against a fresh measurement (I4).
      this.assertWriterStopped(agent);
      const measured = await this.measure(agent);
      const ack = this.store.acknowledgeUnknownOutcome(ws.id, agent.id, { via: 'ack-token', ackToken, current: measured.snapshot, actor: from });
      if (!ack.ok) {
        if (ack.code === 'person_ack_required') throw new WorkstreamError('person_ack_required', ack.message, { reason: ack.code });
        if (ack.code === 'agent_deleted') throw new WorkstreamError('agent_deleted', ack.message);
        throw await this.outcomeRefusal(this.store.getAgent(ws.id, agent.id) ?? agent, `${ack.message}（旧 ackToken 已作废）`, ack.code);
      }
      agent = ack.agent;
      acknowledged = true;
    }
    const gate = this.store.checkAgentWake(ws.id, agent.id, agent.archived ? 'revive' : 'message');
    if (!gate.allowed) {
      if (gate.code === 'agent_deleted') throw new WorkstreamError('agent_deleted', gate.message);
      throw await this.outcomeRefusal(gate.agent, gate.message, gate.code);
    }
    const sent = await this.publishAttachments(ws.id, caller, prepared, false);
    const block = attachmentBlock(sent, false);
    const attachmentResult = sent.length ? { attachments: sent.map(({ localPath: _localPath, ...a }) => a) } : {};
    let revived = false;
    if (agent.archived === 'computer-kept') {
      const restored = this.store.restoreArchivedAgent(ws.id, agent.id);
      if (!restored.allowed) throw await this.outcomeRefusal(restored.agent, restored.message, restored.code);
      revived = true;
    }
    if (newTask && newTask.id !== agent.taskId) agent = this.assignTask(ws.id, agent, newTask, from);
    else if (newTask && newTask.status === 'todo') this.tasks.updateTask(ws.id, newTask.id, { status: 'in_progress' });
    // Recorded only once the message was taken (steered, possibly steered, or queued).
    const recordBoardEvent = (): void => {
      this.store.appendBoardEvent(ws.id, {
        kind: 'agent-message', from, to: [agent.handle], taskId: agent.taskId,
        summary: `${revived ? '（复活）' : ''}${acknowledged ? '（核验后续做）' : ''}${excerpt(message, 7_600)}${sent.length ? ` [附件 ${sent.length} 个：${excerpt(sent.map((a) => a.name).join('、'), 200)}]` : ''}`,
        refs: [
          ...(agent.taskId ? [{ type: 'task' as const, value: agent.taskId }] : []),
          ...sent.map((a) => ({ type: 'doc' as const, value: a.path })),
        ],
      });
    };
    const prefix = newTask ? `[from @${from}] [task ${newTask.id}: ${newTask.title}] ` : `[from @${from}] `;
    const body = `${prefix}${message}${block}`;
    if (steer) {
      const steered = await this.runner.steerAgent(ws.id, agent.id, body);
      if (steered.outcome === 'steered') {
        recordBoardEvent();
        const current = this.store.getAgent(ws.id, agent.id) ?? agent;
        return {
          delivered: 'steered', turnId: steered.turnId, to: agent.handle, agentId: agent.id, status: current.status, revived, acknowledged, ...attachmentResult,
          ...(newTask ? { taskId: newTask.id } : {}),
        };
      }
      if (steered.outcome === 'steer_unknown') {
        // The text may already be in the running turn: re-sending it could deliver it twice.
        recordBoardEvent();
        return {
          delivered: 'steer_unknown', to: agent.handle, agentId: agent.id, revived, acknowledged, error: steered.error, ...attachmentResult,
          note: '无法确认实时引导是否送达，未自动重发；请用 ReadAgentTranscript 确认对方是否收到。',
          ...(newTask ? { taskId: newTask.id } : {}),
        };
      }
      // Nothing reached the running turn: queue it like a plain message (never lost, never doubled).
      const queued = this.runner.enqueueMessage(ws.id, agent.id, body);
      recordBoardEvent();
      const startsNow = steered.outcome === 'not_running' && this.runner.queuedMessages(agent.id) === 1;
      return {
        delivered: startsNow && !this.isPausedByPerson(agent) ? 'started' : 'queued', to: agent.handle, agentId: agent.id, status: queued.status, revived, acknowledged, ...attachmentResult,
        ...(caller.role !== 'user' && this.isPausedByPerson(agent) ? { pausedByPerson: true } : {}),
        ...(steered.outcome === 'fallback_queued' ? { steerFallbackReason: steered.reason } : {}),
        ...(newTask ? { taskId: newTask.id } : {}),
      };
    }
    const queued = this.runner.enqueueMessage(ws.id, agent.id, body);
    recordBoardEvent();
    return {
      delivered: 'queued', to: agent.handle, agentId: agent.id, status: queued.status, revived, acknowledged, ...attachmentResult,
      ...(newTask ? { taskId: newTask.id } : {}),
      ...(caller.role !== 'user' && this.isPausedByPerson(agent)
        ? { pausedByPerson: true, note: `人已暂停 @${agent.handle}：消息已排队，等人继续后才会执行。不要为同一件事另派 Agent。` } : {}),
    };
  }

  /** Where a caller may attach files from: a sub-agent only inside its own workspace; the Orchestrator from its project folders or the Shared File Space copy. */
  private attachmentRoots(caller: WorkstreamCaller): { roots: string[]; label: string; strict: boolean } {
    const ws = this.requireWorkstream(caller.workstreamId);
    if (caller.role === 'orchestrator' || caller.role === 'user') {
      const roots = [ws.orchestratorCwd, ...ws.repos.map((r) => r.rootPath)];
      if (this.space instanceof LocalSharedSpaceProvider) roots.push(this.space.spaceRoot(ws.id));
      return { roots, label: 'Orchestrator 工作目录、已绑定仓库或共享空间只读副本', strict: false };
    }
    const agent = caller.agentId ? this.store.getAgent(ws.id, caller.agentId) : undefined;
    return { roots: agent?.cwd ? [agent.cwd] : [], label: `@${caller.handle} 自己的工作区`, strict: true };
  }

  /**
   * Validates and reads SendMessage attachments: absolute paths, no `..` steps, resolved with
   * `realpathSync` so links cannot escape the caller's roots, regular files within the size caps.
   */
  private prepareAttachments(caller: WorkstreamCaller, raw: unknown): PreparedAttachment[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw) || raw.some((p) => typeof p !== 'string')) {
      throw new WorkstreamError('invalid_argument', 'attachments 必须是绝对路径字符串数组。');
    }
    if (raw.length > SEND_MESSAGE_MAX_ATTACHMENTS) {
      throw new WorkstreamError('invalid_argument', `附件最多 ${SEND_MESSAGE_MAX_ATTACHMENTS} 个（收到 ${raw.length} 个）。`, { reason: 'too_many_attachments' });
    }
    if (raw.length === 0) return [];
    const { roots, label, strict } = this.attachmentRoots(caller);
    const realRoots = roots.flatMap((root) => {
      try { return [realpathSync.native(root)]; } catch { return []; }
    });
    const prepared: PreparedAttachment[] = [];
    let total = 0;
    for (const entry of raw as string[]) {
      const rawPath = entry.trim();
      if (!rawPath) throw new WorkstreamError('invalid_argument', '附件路径不能为空。');
      if (!isAbsolute(rawPath)) throw new WorkstreamError('invalid_argument', `附件必须是绝对路径：${rawPath}`);
      if (rawPath.split(/[\\/]+/).includes('..')) {
        throw new WorkstreamError('permission_denied', `附件路径不能包含 ..：${rawPath}`, { reason: 'permission_denied' });
      }
      let real: string;
      try {
        real = realpathSync.native(rawPath);
      } catch {
        throw new WorkstreamError('invalid_argument', `附件不存在或无法访问：${rawPath}`, { reason: 'file_not_found' });
      }
      if (!realRoots.some((root) => isInsideRoot(root, real, strict))) {
        throw new WorkstreamError('permission_denied', `附件不在允许的范围内（${label}）：${rawPath}`, { reason: 'permission_denied' });
      }
      let fd: number;
      try {
        fd = openSync(real, 'r');
      } catch {
        throw new WorkstreamError('invalid_argument', `附件无法打开：${rawPath}`, { reason: 'file_not_found' });
      }
      let content: Buffer;
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) throw new WorkstreamError('invalid_argument', `附件不是普通文件：${rawPath}`);
        if (stat.size > SEND_MESSAGE_MAX_ATTACHMENT_BYTES) {
          throw new WorkstreamError('invalid_argument', `附件超过 20 MiB 上限（${stat.size} 字节）：${rawPath}`, { reason: 'too_large' });
        }
        content = readFileSync(fd);
      } finally {
        closeSync(fd);
      }
      if (content.length > SEND_MESSAGE_MAX_ATTACHMENT_BYTES) {
        throw new WorkstreamError('invalid_argument', `附件超过 20 MiB 上限（${content.length} 字节）：${rawPath}`, { reason: 'too_large' });
      }
      total += content.length;
      if (total > SEND_MESSAGE_MAX_ATTACHMENTS_TOTAL_BYTES) {
        throw new WorkstreamError('invalid_argument', '附件合计超过 50 MiB 上限。', { reason: 'too_large' });
      }
      const mime = knownMime(real) ?? knownMime(rawPath) ?? (isUtf8Text(content) ? 'text/plain' : undefined);
      if (!mime) {
        throw new WorkstreamError('invalid_argument', `不支持的附件类型（只收图片、PDF、ZIP 或 UTF-8 文本）：${rawPath}`, { reason: 'unsupported_mime' });
      }
      prepared.push({ name: basename(rawPath), mime, content });
    }
    return prepared;
  }

  /** Copies prepared attachments under one `system/attachments/<stamp>-<sender>-<rand>/` folder. */
  private async publishAttachments(workstreamId: string, caller: WorkstreamCaller, prepared: readonly PreparedAttachment[], forOrchestrator: boolean): Promise<SentAttachment[]> {
    if (prepared.length === 0) return [];
    const stamp = new Date(this.deps.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, '-');
    const sender = (caller.role === 'user' ? 'user' : caller.handle).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'user';
    const dir = `${SYSTEM_ATTACHMENTS_PREFIX}${stamp}-${sender}-${randomBytes(3).toString('hex')}/`;
    const actor = caller.role === 'user' ? 'user' : caller.agentId!;
    const taken = new Set<string>();
    const sent: SentAttachment[] = [];
    for (const item of prepared) {
      const name = attachmentFileName(item.name, taken);
      const doc = spaceResult(await this.space.writeDoc({ workstreamId, path: `${dir}${name}`, content: item.content, mime: item.mime, actor }));
      sent.push({
        name, mime: doc.mime, sizeBytes: doc.sizeBytes, path: doc.path,
        ...(forOrchestrator ? { localPath: this.space.resolveReadableLocalPath(workstreamId, doc.path) } : {}),
      });
    }
    this.store.notifyChanged(workstreamId, 'doc:attachments', dir);
    return sent;
  }

  /** A task an agent may be bound to: present, not deleted, open, writable and not owned by a nested Swarm. */
  private requireAssignableTask(workstreamId: string, taskId: string, verb: string): WorkstreamTask {
    const task = this.tasks.readTask(workstreamId, taskId);
    if (!task) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    if (this.tasks.isTaskReadOnly(workstreamId, task.id)) throw new WorkstreamError('state_read_only', `${task.id} 由更新版本写入，只能查看，不能${verb}。`);
    if (task.status === 'done' || task.status === 'canceled') throw new WorkstreamError('operation_rejected', `${task.id} 已关闭，不能再${verb}。`);
    if (task.executionMode === 'swarm') throw new WorkstreamError('operation_rejected', `${task.id} 由嵌套 Swarm 交付，不能${verb}给独立 Agent。`);
    assertTaskUnblocked(task, (id) => this.tasks.readTask(workstreamId, id), verb);
    return task;
  }

  /** Re-binds an agent to another open task (SendMessage taskId): agent.taskId, assignee, session link, todo → in_progress. */
  private assignTask(workstreamId: string, agent: WorkstreamAgent, task: WorkstreamTask, from: string): WorkstreamAgent {
    this.tasks.updateTask(workstreamId, task.id, {
      assigneeAgentId: agent.id,
      addLinks: [{ kind: 'session', sessionId: agent.id, label: `@${agent.handle}` }],
      ...(task.status === 'todo' ? { status: 'in_progress' as const } : {}),
    });
    const updated = this.store.updateAgent(workstreamId, agent.id, { taskId: task.id });
    this.store.appendBoardEvent(workstreamId, {
      kind: 'task-transition', from, to: [agent.handle], taskId: task.id,
      summary: `${task.id}「${task.title}」交给 @${agent.handle}${agent.taskId ? `（之前负责 ${agent.taskId}）` : ''}`,
      refs: [{ type: 'task', value: task.id }],
    });
    return updated;
  }

  /**
   * Whether a process of the agent may still be writing: the runner's fence for standalone agents,
   * the Swarm's fence for a nested member (the member is this agent record, P2).
   */
  private hasLiveWriter(agent: Pick<WorkstreamAgent, 'id' | 'role' | 'swarmMemberId'>): boolean {
    if (this.runner.hasLiveWriter(agent.id)) return true;
    return agent.role === 'swarm-member' && Boolean(agent.swarmMemberId) && Boolean(this.bridge.swarm?.hasLiveWriter(agent.swarmMemberId!));
  }

  /** I4: refuses outcome checks while a process of the agent may still be writing. */
  private assertWriterStopped(agent: WorkstreamAgent): void {
    if (!this.hasLiveWriter(agent)) return;
    throw new WorkstreamError(
      'operation_rejected',
      `@${agent.handle} 的旧进程还没有确认退出，现在核对的改动可能还在变化；请稍后再试。`,
      { reason: 'writer_still_running' },
    );
  }

  /**
   * HandoffAgent (W3b): moves an idle standalone sub-agent to another installed CLI on the same
   * worktree and branch. The runner holds the agent's lifecycle, checks the I4 gate, stops the old
   * process behind the OS exit fence and only then switches; this builds the handoff brief.
   */
  async handoffAgent(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ws = this.requireWorkstream(caller.workstreamId);
    this.store.assertWritable(ws.id);
    this.assertNotArchived(ws);
    this.assertObjectiveAllowsDispatch(caller);
    const target = this.resolveAgent(ws.id, args.sessionId ?? args.agentId);
    if (target.role === 'orchestrator') {
      throw new WorkstreamError('operation_rejected', 'Orchestrator 的 CLI 不能热接力；它的对话就在主对话里。', { reason: 'not_handoffable' });
    }
    if (target.role === 'swarm-member') {
      throw new WorkstreamError('operation_rejected', `@${target.handle} 属于嵌套 Swarm，CLI 由 Swarm 管理，不能用 HandoffAgent 切换。`, { reason: 'not_handoffable' });
    }
    if (target.archived) {
      throw new WorkstreamError(target.archived === 'computer-deleted' ? 'agent_deleted' : 'operation_rejected', `@${target.handle} 已归档，不能切换 CLI；先用 SendMessage 复活它。`, { reason: 'agent_archived' });
    }
    if (this.runner.workspacePreparation(target.id) || workspacePending(target)) {
      throw new WorkstreamError('operation_rejected', `@${target.handle} 的独立 worktree 还在创建，建好后再切换 CLI。`, { reason: 'workspace_preparing' });
    }
    const targetCli = str(args.targetCli) ?? '';
    if (!targetCli) throw new WorkstreamError('invalid_argument', 'HandoffAgent 需要 targetCli。');
    if (args.reason !== undefined && args.reason !== null && typeof args.reason !== 'string') {
      throw new WorkstreamError('invalid_argument', 'reason 必须是字符串。');
    }
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : null;
    if (reason && reason.length > HANDOFF_REASON_MAX_CHARS) {
      throw new WorkstreamError('invalid_argument', `reason 过长（上限 ${HANDOFF_REASON_MAX_CHARS} 字符）。`);
    }
    this.runner.assertSubAgentCli(ws, target, targetCli);
    const sameCli = targetCli === target.cliId;
    const byPerson = caller.role === 'user';
    const control = this.deps.agentModels?.control(ws.id, target.id) ?? {};
    if (byPerson) {
      const asked = { model: str(args.model) ?? null, effort: str(args.effort) ?? null };
      if (asked.model || asked.effort) this.deps.agentModels?.parse('task', { cliId: targetCli, ...asked, mode: 'fixed' });
    } else {
      this.refuseWhilePaused(target, '切换 CLI');
      const changes = !sameCli || (str(args.model) && str(args.model) !== target.model) || (str(args.effort) && str(args.effort) !== target.effort);
      if (control.pinned && changes) {
        throw new WorkstreamError('operation_rejected', `人已为 @${target.handle} 指定 ${[target.cliId, target.model, target.effort].filter(Boolean).join(' · ')}，不能改成别的 CLI、模型或推理强度；需要更换时请告诉人。`, { reason: 'agent_model_pinned' });
      }
    }
    // The person hands off to whatever they pick; the Orchestrator stays within the person's choices.
    const chosen = byPerson || control.pinned ? null
      : this.deps.agentModels?.resolveHandoff(ws.id, { cliId: targetCli, model: str(args.model), effort: str(args.effort) },
        target.integrationId ? 'integration' : this.deps.agentModels.kindOf(ws.id, target.id)) ?? null;
    // A model or effort name of one CLI means nothing to another: cleared unless given again.
    const model = chosen?.model ?? (args.model !== undefined ? (str(args.model) ?? null) : sameCli ? target.model : null);
    const effort = chosen?.effort ?? (args.effort !== undefined ? (str(args.effort) ?? null) : sameCli ? target.effort : null);
    const autoStart = args.autoStart !== false && !control.paused;
    const ackToken = str(args.acknowledgeUnknownOutcome);
    const from = caller.role === 'user' ? 'user' : caller.handle;
    const outcome = await this.runner.handoff(ws.id, target.id, {
      targetCli, model, effort, autoStart, reason,
      gate: async (agent) => {
        if (!agent.lastOutcomeUnknown) return;
        if (!ackToken) {
          throw await this.outcomeRefusal(agent, `@${agent.handle} 上一轮结果未知，不能直接切换 CLI。先 InspectAgentOutcome 核对改动，再带 acknowledgeUnknownOutcome=<ackToken> 调用 HandoffAgent（或由人在界面确认）。`, 'outcome_unknown_requires_ack');
        }
        this.assertWriterStopped(agent);
        const measured = await this.measure(agent);
        const ack = this.store.acknowledgeUnknownOutcome(ws.id, agent.id, { via: 'ack-token', ackToken, current: measured.snapshot, actor: from });
        if (!ack.ok) {
          if (ack.code === 'person_ack_required') throw new WorkstreamError('person_ack_required', ack.message, { reason: ack.code });
          if (ack.code === 'agent_deleted') throw new WorkstreamError('agent_deleted', ack.message);
          throw await this.outcomeRefusal(this.store.getAgent(ws.id, agent.id) ?? agent, `${ack.message}（旧 ackToken 已作废）`, ack.code);
        }
      },
      buildBrief: async (agent, context) => buildHandoffBrief({
        agent, fromCli: context.fromCli, toCli: targetCli, reason,
        task: agent.taskId ? this.tasks.readTask(ws.id, agent.taskId) ?? null : null,
        git: await readHandoffGitSnapshot(agent.worktreePath ?? agent.cwd),
        timeline: context.timeline,
        carried: context.carried,
      }),
    });
    const agent = outcome.agent;
    if (byPerson) {
      await this.deps.agentModels?.setControl(ws.id, agent.id, { pinned: true })
        .catch((error: unknown) => console.warn('[workstream] could not keep the person\'s model choice pinned:', error));
    }
    this.store.appendBoardEvent(ws.id, {
      kind: 'agent-message', from, to: [agent.handle, ORCHESTRATOR_HANDLE], taskId: agent.taskId,
      summary: `@${agent.handle} 热接力：${outcome.fromCli} → ${outcome.toCli}（同一工作区${agent.branch ? ` ${agent.branch}` : ''}${outcome.carriedMessages ? `，携带 ${outcome.carriedMessages} 条排队消息` : ''}${autoStart ? '' : '，等待下一条消息再开始'}）${reason ? `：${excerpt(reason, 400)}` : ''}`,
      refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
    });
    if (caller.role === 'user') {
      this.notifyOrchestrator(ws.id, {
        priority: 'P1', kind: 'notice',
        text: `[human-takeover] 人把 @${agent.handle} 从 ${outcome.fromCli} 切换到 ${outcome.toCli}${reason ? `（${excerpt(reason, 300)}）` : ''}；同一 worktree 与任务，${autoStart ? '新 CLI 已带交接包开始接力' : control.paused ? '仍处于暂停，等人继续' : '新 CLI 等待下一条消息'}。`,
      });
    }
    return {
      agent: this.agentView(agent, this.runner.listPermissionRequests(ws.id).filter((r) => r.agentId === agent.id)),
      fromCli: outcome.fromCli, toCli: outcome.toCli, model: agent.model, effort: agent.effort, started: outcome.started,
      ...(chosen?.notes.length ? { modelNotes: chosen.notes } : {}),
      worktreePath: agent.worktreePath, branch: agent.branch, carriedMessages: outcome.carriedMessages,
      note: outcome.started
        ? '已切换 CLI 并立即带交接包开始；它完成或被阻塞时会回报你。'
        : '已切换 CLI；交接包会随下一条 SendMessage 一起送达。',
    };
  }

  /**
   * Archives a sub-agent: revokes its token at once and stops its process. Never clears
   * `lastOutcomeUnknown`. Deleting a worktree with uncommitted work is refused (it is kept instead).
   */
  async archiveAgent(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ws = this.requireWorkstream(caller.workstreamId);
    this.store.assertWritable(ws.id);
    const agent = this.resolveAgent(ws.id, args.sessionId ?? args.agentId);
    if (agent.role === 'orchestrator') throw new WorkstreamError('invalid_argument', 'Orchestrator 不能被归档。');
    if (agent.role === 'swarm-member') {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 属于嵌套 Swarm：请用 swarm(action="kill") 结束它。`);
    }
    if (agent.archived === 'computer-deleted') throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除。`);
    if (caller.role !== 'user') this.refuseWhilePaused(agent, '归档');
    const keepWorkspace = args.keepWorkspace !== false;
    const force = args.force === true;
    const busy = agent.status !== 'idle' || agent.waitingOn !== null || this.runner.isRunning(agent.id);
    if (busy && !force) {
      throw new WorkstreamError('invalid_argument', `@${agent.handle} 仍在${agent.status === 'running' ? '执行' : agent.status === 'pending' ? '排队' : '等待审批'}，请等它结束后再归档（或 force=true）。`);
    }
    // A worktree still being created is recorded (or the spawn undone) first, so the archive can remove it.
    await this.runner.workspacePreparation(agent.id);
    const settled = this.store.getAgent(ws.id, agent.id) ?? agent;
    if (settled.archived === 'computer-deleted') throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除。`);
    // The hold keeps SendMessage from queueing or reviving the agent while it stops and its worktree goes (I1).
    const { archived, state, warning } = await this.runner.withLifecycleHold(agent.id, '归档', async () => {
      this.revokeAgentCredentials(agent.id);
      await this.runner.stopAgent(agent.id);
      // A spawn whose worktree never got created has no workspace to keep.
      let state: 'computer-kept' | 'computer-deleted' = keepWorkspace && !workspacePending(settled) ? 'computer-kept' : 'computer-deleted';
      let warning: string | null = null;
      if (!keepWorkspace) {
        try {
          const removed = await this.runner.removeWorkspace(ws, settled);
          if (removed.keptBranch) warning = `工作区已删除，分支 ${settled.branch} 保留（${removed.keptBranch.join('；') || '未证明已合入交付目标'}）。`;
        } catch (error) {
          state = 'computer-kept';
          warning = `工作区未删除（${error instanceof Error ? error.message : String(error)}），已改为保留归档。`;
        }
      }
      const archived = this.store.archiveAgent(ws.id, agent.id, { keepWorkspace: state === 'computer-kept', force: true });
      // The process exit is confirmed above; a revival rebuilds the live timeline from durable history.
      this.runner.releaseAgentTimeline(agent.id);
      return { archived, state, warning };
    });
    await this.deps.agentModels?.setControl(ws.id, agent.id, { paused: null, ...(state === 'computer-deleted' ? { pinned: false, inspectOnly: false } : {}) })
      .catch((error: unknown) => console.warn('[workstream] could not clear the pause of an archived agent:', error));
    this.git.pruneAgentApprovals(ws.id, agent.id, `@${agent.handle} 已归档`);
    this.store.appendBoardEvent(ws.id, {
      kind: 'agent-message', from: caller.role === 'user' ? 'user' : caller.handle, to: [agent.handle], taskId: agent.taskId,
      summary: `@${agent.handle} 已归档（${state === 'computer-kept' ? '保留工作区，可用 SendMessage 复活' : '工作区已删除'}）${warning ? `；${warning}` : ''}`,
    });
    return { agentId: archived.id, handle: archived.handle, archived: archived.archived, lastOutcomeUnknown: archived.lastOutcomeUnknown, ...(warning ? { warning } : {}) };
  }

  // Permissions ------------------------------------------------------------------------------------

  listPermissionRequests(workstreamId: string): PendingPermissionRequest[] {
    return this.runner.listPermissionRequests(workstreamId);
  }

  /**
   * One-time grant of a paused sub-agent's request: from the UI (the person) or relayed in chat by
   * the Orchestrator inside a later person turn. Hard boundaries never reach a pending request.
   */
  grantAgentPermission(
    workstreamId: string, agentId: string, requestId: string, via: { via: 'ui' } | { via: 'chat'; sessionId: string | null },
  ): Record<string, unknown> {
    const found = this.runner.findPermissionRequest(requestId);
    if (!found || found.request.workstreamId !== workstreamId || found.request.agentId !== agentId) throw new WorkstreamError('not_found', `没有编号为 ${requestId} 的权限请求。`);
    this.assertNotArchived(this.requireWorkstream(workstreamId));
    const words = via.via === 'chat' ? this.requirePersonTurnConfirmation(via.sessionId, found.request.at, '放行权限') : null;
    const result = this.runner.grantOnce(requestId, via.via, agentId);
    this.store.appendBoardEvent(workstreamId, {
      kind: 'agent-message', from: 'user', to: [found.request.handle],
      summary: `人${via.via === 'chat' ? `在主对话中同意（「${words}」）` : '在界面上'}放行一次 @${found.request.handle}：${result.granted}${result.retryNeeded ? '（请重试这一步）' : ''}`,
    });
    if (result.retryNeeded) {
      this.runner.enqueueMessage(workstreamId, found.request.agentId, `[permission granted] 人已放行一次：${result.granted}。可以重试这一步。`);
    }
    return { granted: result.granted, requestId, retryNeeded: result.retryNeeded };
  }

  /**
   * The person answers a nested Swarm member's grant request from the Workstream panel: the mirrored
   * agent must belong to a Swarm of this Workstream; the Swarm service owns the grant itself.
   */
  respondSwarmGrantRequest(workstreamId: string, agentId: string, requestId: string, allow: boolean, reason?: string): { granted: string } | { declined: string } {
    const { swarm, member } = this.ownedSwarmMember(workstreamId, agentId, requestId);
    const result = swarm.respondGrantRequest(member.swarmId, member.id, requestId, allow, reason);
    this.bridge.sync(member.swarmId);
    return result;
  }

  private ownedSwarmMember(workstreamId: string, agentId: string, requestId: string) {
    const agent = this.store.getAgent(workstreamId, agentId);
    const swarm = this.bridge.swarm;
    const member = agent?.swarmMemberId && swarm ? swarm.store.getMember(agent.swarmMemberId) : undefined;
    if (!member || !swarm) throw new WorkstreamError('not_found', `没有编号为 ${requestId} 的权限请求。`);
    if (!this.store.getWorkstream(workstreamId)?.swarmSessionIds.includes(member.swarmId)) {
      throw new WorkstreamError('permission_denied', '该请求不属于这个 Workstream 的团队。', { reason: 'permission_denied' });
    }
    return { swarm, member };
  }

  /**
   * The person allows this exact command for the whole Workstream (IPC only); the caller then answers this
   * request. Other sub-agents and Swarm members already waiting on the same command go on.
   */
  async rememberAgentCommand(workstreamId: string, agentId: string, requestId: string): Promise<void> {
    this.assertNotArchived(this.requireWorkstream(workstreamId));
    if (requestId.startsWith('g')) {
      const { swarm, member } = this.ownedSwarmMember(workstreamId, agentId, requestId);
      await swarm.trustHeldCommand(member.id, requestId);
    } else {
      const found = this.runner.findPermissionRequest(requestId);
      if (!found?.pending || found.request.workstreamId !== workstreamId || found.request.agentId !== agentId) {
        throw new WorkstreamError('not_found', `没有编号为 ${requestId} 的权限请求。`);
      }
      await this.runner.trustHeldCommand(requestId);
    }
    this.runner.releaseTrusted(workstreamId, requestId);
    this.bridge.swarm?.releaseTrusted(workstreamCommandScope(workstreamId), requestId);
  }

  denyAgentPermission(workstreamId: string, agentId: string, requestId: string, reason = '人拒绝了这个请求。'): boolean {
    const found = this.runner.findPermissionRequest(requestId);
    if (!found || found.request.workstreamId !== workstreamId || found.request.agentId !== agentId) return false;
    return this.runner.settle(requestId, 'decline', 'ui', reason);
  }

  // Tasks ------------------------------------------------------------------------------------------

  /**
   * `blockedBy` (tool argument or the reserved field) and `priority` (tool argument) as validated field changes.
   * Both reserved fields drive scheduling, so only coordinators may set them, in either form.
   */
  private dependencyPatch(caller: WorkstreamCaller, taskId: string | null, args: Record<string, unknown>): ReturnType<typeof dependencyFieldPatch> {
    const raw = args.fields && typeof args.fields === 'object' && !Array.isArray(args.fields) ? args.fields as Record<string, unknown> : {};
    const blockedBy = args.blockedBy !== undefined ? args.blockedBy : raw[BLOCKED_BY_FIELD];
    // A coordinator's raw `fields.priority` stays as written (taskPriorityRank ignores unknown values); only the tool argument is validated.
    const priority = args.priority;
    const removed = Array.isArray(args.removeFields) ? args.removeFields.map(String) : [];
    const touches = blockedBy !== undefined || priority !== undefined || raw[PRIORITY_FIELD] !== undefined
      || removed.includes(BLOCKED_BY_FIELD) || removed.includes(PRIORITY_FIELD);
    if (touches && caller.role !== 'orchestrator' && caller.role !== 'user') {
      throw new WorkstreamError('permission_denied', '只有 Orchestrator 或人可以设置任务的依赖（blockedBy）和优先级（priority）；告警级别请用 fields.severity。', { reason: 'permission_denied' });
    }
    return dependencyFieldPatch(taskId, { blockedBy, priority }, (id) => this.tasks.readTask(caller.workstreamId, id));
  }

  /** What still blocks a task, for ReadTask / ListTasks replies. */
  taskBlockInfo(task: WorkstreamTask): { blockedBy?: string[]; openBlockers?: string[] } {
    const ids = taskBlockerIds(task);
    if (!ids.length) return {};
    const open = openBlockers(task, (id) => this.tasks.readTask(task.workstreamId, id)).map((t) => t.id);
    return { blockedBy: ids, ...(open.length ? { openBlockers: open } : {}) };
  }

  /** A task closed: tell the Orchestrator which open tasks it unblocked, or left blocked for good. */
  private notifyDependents(closed: WorkstreamTask): void {
    const read = (id: string) => this.tasks.readTask(closed.workstreamId, id);
    for (const task of this.tasks.listTasks(closed.workstreamId, { statuses: ['todo', 'in_progress', 'in_review'] })) {
      if (!taskBlockerIds(task).includes(closed.id)) continue;
      const open = openBlockers(task, read);
      const text = closed.status === 'canceled'
        ? `[blocked] ${task.id}「${task.title}」依赖的 ${closed.id} 已取消，它不会自动解除阻塞：用 UpdateTask(blockedBy=[...]) 调整依赖，或取消它。`
        : open.length
          ? null
          : `[unblocked] ${task.id}「${task.title}」的前置任务已全部完成，可以派发了。`;
      if (!text) continue;
      this.store.appendBoardEvent(closed.workstreamId, {
        kind: 'task-transition', from: 'host', to: [ORCHESTRATOR_HANDLE], taskId: task.id, summary: text, refs: [{ type: 'task', value: task.id }],
      });
      const kind = closed.status === 'canceled' ? 'blocked' : task.status === 'todo' ? 'ready' : 'unblocked';
      this.notifyTask(closed.workstreamId, `task-dep:${task.id}:${closed.id}:${kind}:${closed.updatedAt}`, { priority: 'P1', kind: 'notice', text });
    }
  }

  private notifyTask(workstreamId: string, dedupeKey: string, event: WorkstreamWakeEvent): void {
    const stale = this.taskWakeStale(workstreamId, dedupeKey);
    this.notifyOrchestrator(workstreamId, { ...event, dedupeKey, ...(stale ? { stale } : {}) });
  }

  /**
   * When a queued task notice no longer tells anything true: its task was closed meanwhile, or the
   * dependency it is about changed again. The facts come from the key, so it also works after a restart.
   */
  private taskWakeStale(workstreamId: string, dedupeKey: string | undefined): (() => boolean) | null {
    const read = (id: string) => this.tasks.readTask(workstreamId, id);
    const closed = (task: WorkstreamTask | null | undefined) => !task || task.status === 'done' || task.status === 'canceled';
    const review = /^task-in-review:([^:]+):/.exec(dedupeKey ?? '');
    if (review) return () => closed(read(review[1]!));
    const dep = /^task-dep:([^:]+):([^:]+):(blocked|unblocked|ready):/.exec(dedupeKey ?? '');
    if (!dep) return null;
    return () => {
      const task = read(dep[1]!);
      if (!task || closed(task) || !taskBlockerIds(task).includes(dep[2]!)) return true;
      if (dep[3] === 'blocked') return read(dep[2]!)?.status !== 'canceled';
      // "Ready to dispatch" is old news once it was dispatched.
      return openBlockers(task, read).length > 0 || (dep[3] === 'ready' && task.status !== 'todo');
    };
  }

  createTask(caller: WorkstreamCaller, args: Record<string, unknown>): WorkstreamTask {
    const deps = this.dependencyPatch(caller, null, args);
    if (args.fields !== undefined || Object.keys(deps.fields).length) {
      const merged: Record<string, unknown> = { ...(args.fields as Record<string, unknown> | undefined), ...deps.fields };
      for (const key of deps.removeFields) delete merged[key];
      args = { ...args, fields: merged };
    }
    return this.tasks.createTask(caller.workstreamId, {
      title: args.title as string,
      ...(args.notes !== undefined ? { notes: args.notes as string } : {}),
      ...(args.status !== undefined ? { status: args.status as WorkstreamTaskStatus } : {}),
      ...(args.stage !== undefined ? { stage: args.stage as string } : {}),
      ...(args.fields !== undefined ? { fields: args.fields as WorkstreamTask['fields'] } : {}),
      ...(args.executionMode !== undefined ? { executionMode: args.executionMode as WorkstreamTask['executionMode'] } : {}),
      ...(args.repoId !== undefined ? { repoId: args.repoId as string | null } : {}),
      ...(args.deliveryTarget !== undefined ? { deliveryTarget: args.deliveryTarget as WorkstreamTask['deliveryTarget'] } : {}),
      ...(args.links !== undefined ? { links: args.links as WorkstreamTask['links'] } : {}),
      createdBySessionId: caller.agentId,
    });
  }

  listTasks(caller: WorkstreamCaller, args: Record<string, unknown> = {}): ListTasksPageResult {
    const statuses = Array.isArray(args.statuses) ? args.statuses.filter((s): s is WorkstreamTaskStatus => TASK_STATUSES.has(String(s))) : undefined;
    const page = this.tasks.listTasksPage(caller.workstreamId, {
      ...(statuses ? { statuses } : {}),
      ...(args.repoId !== undefined ? { repoId: args.repoId as string | null } : {}),
      ...(str(args.stage) ? { stage: str(args.stage) } : {}),
      ...(str(args.query) ? { query: str(args.query) } : {}),
      includeDeleted: args.includeDeleted === true && (caller.role === 'orchestrator' || caller.role === 'user'),
      ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
      ...(args.cursor !== undefined && args.cursor !== null ? { cursor: String(args.cursor) } : {}),
      ...(args.includeNotes !== undefined ? { includeNotes: args.includeNotes === true } : {}),
    });
    // SAFETY: the block info only adds keys to each returned row.
    return { ...page, tasks: page.tasks.map((task) => ({ ...task, ...this.taskBlockInfo(task as WorkstreamTask) })) as ListTasksPageResult['tasks'] };
  }

  /** DeleteTask: soft delete (hidden, number never reused). Only for tasks created by mistake or duplicates. */
  deleteTask(caller: WorkstreamCaller, args: Record<string, unknown>): Record<string, unknown> {
    const taskId = str(args.taskId) ?? '';
    const task = this.tasks.readTask(caller.workstreamId, taskId);
    if (!task) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    const deleted = this.tasks.deleteTask(caller.workstreamId, task.id);
    // A deleted task ends its nested Swarm the same way a canceled one does.
    const removed = this.tasks.readTask(caller.workstreamId, task.id, { includeDeleted: true });
    if (removed) this.bridge.taskChanged(removed);
    const released = this.releaseDependents(caller.workstreamId, task);
    return {
      deleted, taskId: task.id, note: deleted ? '已软删除；编号不会复用。' : '任务已是删除状态。',
      ...(released.length ? { removedFromBlockedBy: released } : {}),
    };
  }

  /**
   * A task was deleted: drop its id from every live task's `blockedBy` so no dangling reference stays,
   * and tell the Orchestrator about open tasks this unblocked. A deleted blocker that was already done
   * unblocked them when it closed, so it wakes nobody now.
   */
  private releaseDependents(workstreamId: string, deleted: WorkstreamTask): string[] {
    const read = (id: string) => this.tasks.readTask(workstreamId, id);
    const released: string[] = [];
    for (const task of this.tasks.listTasks(workstreamId)) {
      const ids = taskBlockerIds(task);
      if (!ids.includes(deleted.id)) continue;
      const rest = ids.filter((id) => id !== deleted.id);
      const cleaned = this.tasks.updateTask(workstreamId, task.id, rest.length
        ? { fields: { [BLOCKED_BY_FIELD]: rest.join(',') } }
        : { removeFields: [BLOCKED_BY_FIELD] });
      released.push(task.id);
      if (deleted.status === 'done' || !OPEN_TASK_STATUSES.has(cleaned.status) || openBlockers(cleaned, read).length) continue;
      const text = `[unblocked] ${cleaned.id}「${cleaned.title}」的前置任务 ${deleted.id}「${deleted.title}」已被删除（不是完成），其余前置任务均已完成，可以派发了；如果它确实依赖被删除任务的产出，请先调整。`;
      this.store.appendBoardEvent(workstreamId, {
        kind: 'task-transition', from: 'host', to: [ORCHESTRATOR_HANDLE], taskId: cleaned.id, summary: text,
        refs: [{ type: 'task', value: cleaned.id }, { type: 'task', value: deleted.id }],
      });
      this.notifyOrchestrator(workstreamId, { priority: 'P1', kind: 'notice', text });
    }
    return released;
  }

  /** RenameAgent: the person's title wins; once they renamed an agent the Orchestrator may not overwrite it. */
  renameAgent(caller: WorkstreamCaller, args: Record<string, unknown>): Record<string, unknown> {
    this.store.assertWritable(caller.workstreamId);
    const agent = this.resolveAgent(caller.workstreamId, args.sessionId ?? args.agentId);
    const title = str(args.title);
    if (!title) throw new WorkstreamError('invalid_argument', 'RenameAgent 需要非空 title。');
    if (title.length > 200) throw new WorkstreamError('invalid_argument', 'title 过长（上限 200 字符）。');
    if (agent.archived === 'computer-deleted') throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除。`);
    const byPerson = caller.role === 'user';
    if (!byPerson) {
      if (agent.role !== 'task-agent' && agent.role !== 'listener') {
        throw new WorkstreamError('operation_rejected', `只能重命名独立子 Agent；@${agent.handle} 是 ${agent.role}。`);
      }
      if (agent.renamedByUser) {
        throw new WorkstreamError('operation_rejected', `@${agent.handle} 的名字是人起的，不能覆盖。`, { reason: 'renamed_by_user' });
      }
    } else if (agent.role === 'swarm-member') {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 是嵌套 Swarm 成员，名字由 Swarm 维护。`);
    }
    const updated = this.store.updateAgent(caller.workstreamId, agent.id, { title, ...(byPerson ? { renamedByUser: true } : {}) });
    return { agent: this.agentView(updated) };
  }

  /**
   * InterruptAgent: soft-interrupts a standalone sub-agent's running turn through the stop fence.
   * Its conversation, worktree and (unless the process had to stop) credentials stay; idle is a no-op.
   */
  async interruptAgent(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.store.assertWritable(caller.workstreamId);
    const agent = this.resolveAgent(caller.workstreamId, args.sessionId ?? args.agentId);
    if (agent.role !== 'task-agent' && agent.role !== 'listener') {
      throw new WorkstreamError('operation_rejected', agent.role === 'orchestrator'
        ? 'Orchestrator 的回合由人在主对话里停止。'
        : `@${agent.handle} 属于嵌套 Swarm：请在 Swarm 看板上用 post_message 引导，或 swarm(action="kill")。`);
    }
    if (agent.archived) throw new WorkstreamError('operation_rejected', `@${agent.handle} 已归档，没有运行中的回合。`);
    if (caller.role !== 'user') this.refuseWhilePaused(agent, '中断');
    const from = caller.role === 'user' ? 'user' : caller.handle;
    const result = await this.runner.interrupt(caller.workstreamId, agent.id, { reason: `interrupted by @${from}` });
    const after = this.store.getAgent(caller.workstreamId, agent.id) ?? agent;
    if (result.interrupted || result.dropped) {
      this.store.appendBoardEvent(caller.workstreamId, {
        kind: 'agent-message', from, to: [agent.handle], taskId: agent.taskId,
        summary: `@${from} 中断了 @${agent.handle}${result.interrupted ? '的当前回合' : ''}${result.dropped ? `（丢弃 ${result.dropped} 条排队消息）` : ''}；会话与工作区保留。`,
        refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
      });
    }
    return {
      interrupted: result.interrupted, via: result.via, droppedMessages: result.dropped, status: after.status,
      lastOutcomeUnknown: after.lastOutcomeUnknown,
      note: !result.interrupted ? '它没有运行中的回合（幂等）。'
        : result.via === 'process'
          ? '回合没有正常收尾，进程已被强制停止：结果未知。先 InspectAgentOutcome 核对改动，再带 acknowledgeUnknownOutcome=<ackToken> 用 SendMessage 续派（或由人在界面确认）。'
          : '已中断，可以立刻用 SendMessage 重新指派。',
    };
  }

  /**
   * The person typed to a sub-agent directly (right-panel takeover). Delivered like the person's
   * SendMessage, then the Orchestrator gets a P1 direction-sync note so its plan does not drift.
   */
  async personSendToAgent(workstreamId: string, agentId: string, text: string, opts: { taskId?: string } = {}): Promise<Record<string, unknown>> {
    const caller = this.personCaller(workstreamId);
    const agent = this.resolveAgent(workstreamId, agentId);
    // The person asked for this agent directly: do not hold the turn behind a usage-limit cool-down.
    if (agent.role !== 'orchestrator') this.runner.admission.clearCooldown(agent.cliId);
    const wasPaused = this.isPausedByPerson(agent);
    const result = await this.sendMessage(caller, { sessionId: agent.id, message: text, ...(opts.taskId ? { taskId: opts.taskId } : {}) });
    let stillPaused = false;
    if (this.isPausedByPerson(agent)) {
      // The message is queued already: a failed write must not look like a failed send (it would be sent twice).
      try {
        await this.deps.agentModels!.setControl(workstreamId, agent.id, { paused: null });
        this.runner.pump(agent.id);
      } catch (error) {
        console.warn('[workstream] could not lift the pause:', error);
        stillPaused = true;
      }
      this.store.notifyChanged(workstreamId, 'agent-models');
    }
    if (agent.role !== 'orchestrator') {
      this.notifyOrchestrator(workstreamId, {
        priority: 'P1', kind: 'notice',
        text: `[human-takeover] 人直接给 @${agent.handle}${opts.taskId ? `（改派 ${opts.taskId}）` : agent.taskId ? `（${agent.taskId}）` : ''} 发了指令：「${excerpt(text, 300)}」${wasPaused && !stillPaused ? '，它不再暂停' : ''}。请据此更新你的计划，不要重复下达冲突的指令。`,
      });
    }
    return stillPaused ? { ...result, pausedByPerson: true } : result;
  }

  private refuseWhilePaused(agent: WorkstreamAgent, action: string): void {
    if (!this.isPausedByPerson(agent)) return;
    throw new WorkstreamError('operation_rejected',
      `人已暂停 @${agent.handle}，不能${action}。等人继续；要追加的说明可以用 SendMessage 排队。`, { reason: 'paused_by_person' });
  }

  /** The standalone, live sub-agent of a person-only control, or a refusal that says why it has none. */
  private controllableAgent(workstreamId: string, agentId: string, action: string): { agent: WorkstreamAgent; models: WorkstreamAgentModels } {
    const models = this.deps.agentModels;
    if (!models) throw new WorkstreamError('operation_rejected', `当前环境不支持${action}。`);
    this.store.assertWritable(workstreamId);
    this.assertNotArchived(this.requireWorkstream(workstreamId));
    const agent = this.resolveAgent(workstreamId, agentId);
    if (agent.role !== 'task-agent' && agent.role !== 'listener') {
      throw new WorkstreamError('operation_rejected', agent.role === 'orchestrator' ? `协调者不能这样${action}，请在主对话里操作。` : `@${agent.handle} 是嵌套 Swarm 成员，由 Swarm 管理，不能${action}。`);
    }
    if (agent.archived) throw new WorkstreamError('operation_rejected', `@${agent.handle} 已归档，不能${action}。`, { reason: 'agent_archived' });
    if (this.runner.workspacePreparation(agent.id) || workspacePending(agent)) {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 的独立 worktree 还在创建，建好后再${action}。`, { reason: 'workspace_preparing' });
    }
    return { agent, models };
  }

  /**
   * The person pauses a sub-agent: the running turn stops, queued messages stay queued, and nothing
   * starts (also after a restart) until the person resumes it or sends a new instruction.
   */
  async personPauseAgent(workstreamId: string, agentId: string): Promise<Record<string, unknown>> {
    const { agent, models } = this.controllableAgent(workstreamId, agentId, '暂停');
    if (models.control(workstreamId, agent.id).paused) {
      await this.leavePausedForPerson(workstreamId, agent.id);
      return { paused: true, interrupted: false, agent: this.agentView(agent) };
    }
    return this.pauseOne(agent);
  }

  /** Paused on its own after it stopped with the objective: it no longer goes on with it. */
  private async leavePausedForPerson(workstreamId: string, agentId: string): Promise<void> {
    const paused = this.pauseOf({ workstreamId, id: agentId });
    if (!paused?.withObjective) return;
    await this.deps.agentModels!.setControl(workstreamId, agentId, { paused: { interrupted: paused.interrupted } });
    this.store.notifyChanged(workstreamId, 'agent-models');
  }

  private async pauseOne(agent: WorkstreamAgent, withObjective = false): Promise<Record<string, unknown>> {
    const models = this.deps.agentModels;
    if (!models) throw new WorkstreamError('operation_rejected', '当前环境不支持暂停。');
    const { workstreamId } = agent;
    const paused = (interrupted: boolean): AgentControl['paused'] => ({ interrupted, ...(withObjective ? { withObjective } : {}) });
    const result = await this.runner.interrupt(workstreamId, agent.id, {
      reason: 'paused by the person', label: '暂停', keepQueue: true,
      onHeld: () => models.setControl(workstreamId, agent.id, { paused: paused(this.runner.isRunning(agent.id)) }),
    });
    await models.setControl(workstreamId, agent.id, { paused: paused(result.interrupted) });
    const after = this.store.getAgent(workstreamId, agent.id) ?? agent;
    const queued = this.runner.queuedMessages(agent.id);
    const who = `@${agent.handle}${agent.taskId ? `（${agent.taskId}）` : ''}`;
    this.store.appendBoardEvent(workstreamId, {
      kind: 'agent-message', from: 'user', to: [agent.handle, ORCHESTRATOR_HANDLE], taskId: agent.taskId,
      summary: `人${withObjective ? '暂停目标时一并' : ''}暂停了 ${who}${result.interrupted ? '，当前回合已停止' : ''}${queued ? `，${queued} 条消息继续排队` : ''}；会话与工作区保留。`,
      refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
    });
    // The Orchestrator stopped with the objective: it learns about this one from ListAgents when it goes on.
    if (!withObjective) this.notifyOrchestrator(workstreamId, {
      priority: 'P1', kind: 'notice',
      text: `[human-takeover] 人暂停了 ${who}，可能要更换模型，稍后由人继续。不要为它的工作另派 Agent，也不要切换或归档它；发给它的消息会排队，继续后再执行。`,
    });
    this.store.notifyChanged(workstreamId, 'agent-models');
    return { paused: true, interrupted: result.interrupted, via: result.via, lastOutcomeUnknown: after.lastOutcomeUnknown, agent: this.agentView(after) };
  }

  /** The person lets a paused sub-agent go on: queued messages run, an interrupted turn is picked up again. */
  async personResumeAgent(workstreamId: string, agentId: string): Promise<Record<string, unknown>> {
    return this.resumeOne(this.controllableAgent(workstreamId, agentId, '继续').agent);
  }

  private async resumeOne(agent: WorkstreamAgent, withObjective = false): Promise<Record<string, unknown>> {
    const { workstreamId } = agent;
    const paused = this.pauseOf(agent);
    if (!paused) return { resumed: false, agent: this.agentView(agent) };
    const hold = this.runner.lifecycleHold(agent.id);
    if (hold) throw new WorkstreamError('operation_rejected', `@${agent.handle} 正在${hold}，请稍后再试。`, { reason: 'lifecycle_busy' });
    if (agent.lastOutcomeUnknown) {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 上一轮结果未知；请先「确认并继续」。`, { reason: 'outcome_unknown' });
    }
    // Queued behind the pause first, so the note and the resume cannot come apart.
    const unfinished = paused.interrupted || this.runner.hasPendingBrief(agent.id);
    if (unfinished) {
      this.runner.enqueueMessage(workstreamId, agent.id,
        '[from @user] 上一轮被人暂停，现在继续。先检查工作区里已经完成的部分，再接着做没有完成的工作；如果本条之外还有新的指令，以新指令为准。');
    }
    await this.deps.agentModels!.setControl(workstreamId, agent.id, { paused: null });
    this.runner.admission.clearCooldown(agent.cliId);
    this.runner.pump(agent.id);
    const queued = this.runner.queuedMessages(agent.id);
    const who = `@${agent.handle}${agent.taskId ? `（${agent.taskId}）` : ''}`;
    const runsOn = [agent.cliId, agent.model ?? '默认模型', agent.effort].filter(Boolean).join(' · ');
    this.store.appendBoardEvent(workstreamId, {
      kind: 'agent-message', from: 'user', to: [agent.handle, ORCHESTRATOR_HANDLE], taskId: agent.taskId,
      summary: `人让 ${who} ${withObjective ? '和目标一起' : ''}继续（${runsOn}）${queued ? '' : '；没有待处理的消息，等待下一条指令'}。`,
      refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
    });
    if (!withObjective) this.notifyOrchestrator(workstreamId, {
      priority: 'P1', kind: 'notice',
      text: `[human-takeover] 人让 ${who} 继续（${runsOn}）；${queued ? '它正在接着做，不要重复派发' : '它没有待处理的消息，可以照常给它发消息'}。`,
    });
    this.store.notifyChanged(workstreamId, 'agent-models');
    return { resumed: true, agent: this.agentView(this.store.getAgent(workstreamId, agent.id) ?? agent) };
  }

  /**
   * The person picks this one agent's model and effort on its current CLI (another CLI is a handoff).
   * The conversation stays, the next turn uses them, and the Orchestrator can no longer change them.
   */
  async personChangeAgentModel(workstreamId: string, agentId: string, choice: { model: string | null; effort: string | null }): Promise<Record<string, unknown>> {
    const { agent, models } = this.controllableAgent(workstreamId, agentId, '修改模型');
    const next = models.parse('task', { cliId: agent.cliId, model: choice.model, effort: choice.effort, mode: 'fixed' });
    if (next.model === null && agent.model !== null) {
      throw new WorkstreamError('invalid_argument', '已有会话不能改回 CLI 默认模型，请选择一个具体的模型。');
    }
    if (next.model === agent.model && next.effort === agent.effort) return { changed: false, agent: this.agentView(agent) };
    const label = (value: Pick<WorkstreamAgent, 'model' | 'effort'>): string => `${value.model ?? '默认模型'} · ${value.effort ?? '默认强度'}`;
    const change = `${label(agent)} → ${label(next)}`;
    const updated = await this.runner.changeModel(workstreamId, agent.id, { model: next.model, effort: next.effort, note: `你切换了模型：${change}，从下一轮开始生效；会话保留。` });
    await models.setControl(workstreamId, agent.id, { pinned: true })
      .catch((error: unknown) => console.warn('[workstream] could not keep the person\'s model choice pinned:', error));
    this.store.appendBoardEvent(workstreamId, {
      kind: 'agent-message', from: 'user', to: [agent.handle, ORCHESTRATOR_HANDLE], taskId: agent.taskId,
      summary: `人把 @${agent.handle} 的模型改为：${change}（同一会话，下一轮生效）。`,
      refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
    });
    this.store.notifyChanged(workstreamId, 'agent-models');
    return { changed: true, agent: this.agentView(updated) };
  }

  /** The person stopped a sub-agent's turn from the UI: interrupt, then a P1 direction-sync note. */
  async personInterruptAgent(workstreamId: string, agentId: string): Promise<Record<string, unknown>> {
    const agent = this.resolveAgent(workstreamId, agentId);
    const result = await this.interruptAgent(this.personCaller(workstreamId), { sessionId: agent.id });
    if (result.interrupted || result.droppedMessages) {
      this.notifyOrchestrator(workstreamId, {
        priority: 'P1', kind: 'notice',
        text: `[human-takeover] 人手动中断了 @${agent.handle}${agent.taskId ? `（${agent.taskId}）` : ''} 的当前回合；它现在空闲待命。继续前先确认人的意图，再决定是否重新指派。`,
      });
    }
    return result;
  }

  readTask(caller: WorkstreamCaller, args: Record<string, unknown>): WorkstreamTask {
    const task = this.tasks.readTask(caller.workstreamId, String(args.taskId ?? ''));
    if (!task) throw new WorkstreamError('not_found', `任务不存在：${String(args.taskId)}`);
    return task;
  }

  updateTask(caller: WorkstreamCaller, args: Record<string, unknown>): WorkstreamTask {
    return this.updateTaskReply(caller, args).task;
  }

  /** `UpdateTask` as an agent sees it: the task, plus a project-memory hint for the task agent that just handed it in. */
  updateTaskReply(caller: WorkstreamCaller, args: Record<string, unknown>): { task: WorkstreamTask; brainNote?: string } {
    const taskId = String(args.taskId ?? '');
    const current = this.readTask(caller, { taskId });
    const from = caller.role === 'user' ? 'user' : caller.handle;
    const deps = this.dependencyPatch(caller, taskId, args);
    const append = str(args.appendNotes);
    if (append && args.notes !== undefined) throw new WorkstreamError('invalid_argument', 'notes 与 appendNotes 不能同时使用。');
    const patch: UpdateTaskPatch = {
      ...(args.title !== undefined ? { title: args.title as string } : {}),
      ...(args.notes !== undefined ? { notes: args.notes as string } : {}),
      ...(append ? { notes: `${current.notes}${current.notes ? '\n\n' : ''}[@${from} ${new Date(this.deps.now?.() ?? Date.now()).toISOString()}] ${append}` } : {}),
      ...(args.status !== undefined ? { status: args.status as WorkstreamTaskStatus } : {}),
      ...(args.stage !== undefined ? { stage: args.stage as string | null } : {}),
      ...(args.fields !== undefined || Object.keys(deps.fields).length
        ? { fields: { ...(args.fields as WorkstreamTask['fields']), ...deps.fields } } : {}),
      ...(Array.isArray(args.removeFields) || deps.removeFields.length
        ? { removeFields: [...(Array.isArray(args.removeFields) ? args.removeFields.map(String) : []), ...deps.removeFields] } : {}),
      ...(args.executionMode !== undefined ? { executionMode: args.executionMode as WorkstreamTask['executionMode'] } : {}),
      ...(args.repoId !== undefined ? { repoId: args.repoId as string | null } : {}),
      ...(args.assigneeAgentId !== undefined ? { assigneeAgentId: args.assigneeAgentId as string | null } : {}),
      ...(args.deliveryTarget !== undefined ? { deliveryTarget: args.deliveryTarget as WorkstreamTask['deliveryTarget'] } : {}),
      ...(args.addLinks !== undefined ? { addLinks: args.addLinks as WorkstreamTask['links'] } : {}),
      ...(args.removeLinks !== undefined ? { removeLinks: args.removeLinks as UpdateTaskPatch['removeLinks'] } : {}),
    };
    const updated = this.tasks.updateTask(caller.workstreamId, taskId, patch);
    if (updated.status !== current.status) this.bridge.taskChanged(updated);
    if (updated.status !== current.status && (updated.status === 'done' || updated.status === 'canceled')) this.notifyDependents(updated);
    if (updated.status === 'in_review' && current.status !== 'in_review' && caller.role !== 'orchestrator') {
      // The in_review wake is the agent's report for this turn: no extra [silent] notice when it ends.
      if (caller.agentId) this.runner.reportReceipt(caller.agentId)();
      // The report usually follows seconds to minutes later in the same turn: both make one wake.
      const { agentId } = caller;
      const turn = agentId ? this.runner.currentTurn(agentId) : null;
      if (agentId && turn) this.awaitingReport.set(agentId, turn);
      this.notifyTask(caller.workstreamId, `task-in-review:${updated.id}:${updated.updatedAt}`, {
        ...(agentId && turn ? { held: () => this.awaitingReport.get(agentId) === turn && this.runner.currentTurn(agentId) === turn && !this.runner.isParked(agentId) } : {}),
        priority: 'P1', kind: 'task-in-review',
        text: `${updated.id}「${updated.title}」被 @${from} 推入 in_review。交付前请亲自核对共享空间产物与验证输出。`,
      });
    }
    let brainNote: string | undefined;
    if (this.deps.brainPrompt && updated.status !== current.status && updated.status === 'in_review' && caller.role === 'task-agent') {
      brainNote = '任务已进入评审。如果实现或排查中踩到了值得跨任务复用的隐蔽坑或代码约束（已验证），可用 MemoryRemember 记一条 Lesson/Fact（可附 ref）；不要记进度。';
    }
    return brainNote ? { task: updated, brainNote } : { task: updated };
  }

  // AskUser (non-blocking, I7) --------------------------------------------------------------------

  askUserQuestions(caller: WorkstreamCaller, args: Record<string, unknown>): Record<string, unknown> {
    if (!caller.agentId) throw new WorkstreamError('permission_denied', '只有 Orchestrator 可以向人提问。', { reason: 'permission_denied' });
    if (args.taskId !== undefined && args.taskId !== null && (typeof args.taskId !== 'string' || !args.taskId.trim())) {
      throw new WorkstreamError('invalid_argument', 'taskId 必须是非空字符串。');
    }
    const subAgent = caller.role !== 'orchestrator';
    // A task agent's card is always bound to its own task (the permission layer refuses any other).
    const taskId = subAgent ? caller.taskId : str(args.taskId) ?? null;
    if (taskId && !this.tasks.readTask(caller.workstreamId, taskId)) {
      throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    }
    const supersedes = Array.isArray(args.supersedes) ? args.supersedes.map(String) : undefined;
    if (subAgent && supersedes) {
      for (const id of supersedes) {
        const existing = this.askUser.get(caller.workstreamId, id.trim());
        if (existing && existing.askedByAgentId !== caller.agentId) {
          throw new WorkstreamError('permission_denied', `@${caller.handle} 不能替换别人的问题卡片：${id}`, { reason: 'permission_denied' });
        }
      }
    }
    const { item, pending, superseded } = this.askUser.enqueue(caller.workstreamId, {
      askedByAgentId: caller.agentId,
      taskId,
      questions: args.questions as never,
      replacePending: args.replacePending === true,
      ...(supersedes ? { supersedes } : {}),
    });
    const visible = subAgent ? pending.filter((p) => p.askedByAgentId === caller.agentId) : pending;
    return {
      askId: item.id, status: item.status, pendingCount: visible.length, superseded,
      askedBy: { agentId: caller.agentId, handle: caller.handle }, taskId,
      note: subAgent
        ? '问题已排队给人，立即返回；继续推进不依赖它的工作。人答复或跳过后，结果会作为一条消息送回你（@orchestrator 也会收到简短知会）。'
        : '问题已排队给人，立即返回；继续推进不依赖它的工作，人答复后会以高优先级系统消息唤醒你。',
    };
  }

  /** WithdrawAskUser: lists pending cards (no askIds) or takes back pending ones; answered or skipped cards never change. */
  withdrawAskUser(caller: WorkstreamCaller, args: Record<string, unknown>): Record<string, unknown> {
    if (args.askIds !== undefined && !Array.isArray(args.askIds)) throw new WorkstreamError('invalid_argument', 'askIds 必须是字符串数组。');
    const askIds = Array.isArray(args.askIds) ? args.askIds.map(String) : [];
    if (caller.role === 'orchestrator' || !caller.agentId) return this.askUser.withdraw(caller.workstreamId, askIds);
    // Sub-agents see and take back only their own cards.
    for (const id of askIds) {
      const existing = this.askUser.get(caller.workstreamId, id.trim());
      if (existing && existing.askedByAgentId !== caller.agentId) {
        throw new WorkstreamError('permission_denied', `@${caller.handle} 不能撤回别人的问题卡片：${id}`, { reason: 'permission_denied' });
      }
    }
    const result = this.askUser.withdraw(caller.workstreamId, askIds, { askedByAgentId: caller.agentId });
    return { ...result, pending: result.pending.filter((p) => p.askedByAgentId === caller.agentId) };
  }

  /** Records a project-memory update receipt on a Workstream sub-agent's active timeline turn. */
  noteAgentMemoryUpdate(agentId: string, note: WorkerTimelineMemoryNote): void {
    this.runner.noteMemoryUpdate(agentId, note);
  }

  /** The person answered an AskUser card: recorded, then routed to whoever asked (P0). */
  answerAskUser(workstreamId: string, askId: string, answers: AskUserAnswers): Record<string, unknown> {
    const item = this.askUser.answer(workstreamId, askId, answers);
    const lines = item.questions.map((q, i) => {
      const a = item.answers?.[i];
      return `${q.header}：${[...(a?.selectedLabels ?? []), a?.customText].filter(Boolean).join('、')}`;
    });
    const routed = this.routeAskUserOutcome(workstreamId, item, {
      priority: 'P0', kind: 'ask-user-answer', verb: '答复',
      text: `人答复了问题 ${item.id}${item.taskId ? `（${item.taskId}）` : ''}：${lines.join('；')}`,
    });
    return { item, ...routed };
  }

  dismissAskUser(workstreamId: string, askId: string): Record<string, unknown> {
    const item = this.askUser.dismiss(workstreamId, askId);
    const routed = this.routeAskUserOutcome(workstreamId, item, {
      priority: 'P1', kind: 'ask-user-dismissed', verb: '跳过',
      text: `人跳过了问题 ${item.id}（${item.questions.map((q) => q.header).join(' / ')}）：按你的判断推进。`,
    });
    return { item, ...routed };
  }

  /**
   * Sends the person's answer (or skip) back to the agent that asked. The Orchestrator's own cards wake
   * it as before. A task agent's card becomes a message to that agent (reviving a kept archive) and the
   * Orchestrator gets a low-priority note; when the agent cannot take it (deleted, unknown outcome,
   * lifecycle hold, queue failure) the result goes on the board and wakes the Orchestrator instead.
   */
  private routeAskUserOutcome(
    workstreamId: string,
    item: AskUserQueueItem,
    outcome: { priority: 'P0' | 'P1'; kind: 'ask-user-answer' | 'ask-user-dismissed'; verb: string; text: string },
  ): { routedTo: 'orchestrator' | 'agent'; fallbackReason?: string } {
    const asker = this.store.getAgent(workstreamId, item.askedByAgentId);
    if (!asker || asker.role === 'orchestrator') {
      this.notifyOrchestrator(workstreamId, { priority: outcome.priority, kind: outcome.kind, dedupeKey: `ask:${item.id}`, text: outcome.text });
      return { routedTo: 'orchestrator' };
    }
    const failure = this.deliverToAsker(workstreamId, asker, `[from @user] [AskUser ${item.id}] ${outcome.text}`);
    if (failure === null) {
      this.notifyOrchestrator(workstreamId, {
        priority: 'P2', kind: 'notice', dedupeKey: `ask:${item.id}`,
        text: `（知会）@${asker.handle}${asker.taskId ? `（${asker.taskId}）` : ''} 的问题 ${item.id} 已由人${outcome.verb}，结果已送回它：${excerpt(outcome.text, 600)}`,
      });
      return { routedTo: 'agent' };
    }
    try {
      this.store.appendBoardEvent(workstreamId, {
        kind: 'agent-outcome', from: 'host', to: [asker.handle, ORCHESTRATOR_HANDLE], ...(item.taskId ? { taskId: item.taskId } : {}),
        summary: `未能把问题 ${item.id} 的${outcome.verb}结果送回 @${asker.handle}（${failure}）：${excerpt(outcome.text, 600)}`,
        ...(item.taskId ? { refs: [{ type: 'task' as const, value: item.taskId }] } : {}),
      });
    } catch (error) {
      console.warn('[workstream] could not record an undelivered AskUser outcome:', error);
    }
    this.notifyOrchestrator(workstreamId, {
      priority: outcome.priority, kind: outcome.kind, dedupeKey: `ask:${item.id}`,
      text: `[ask-user] @${asker.handle} 提出的问题 ${item.id} 已由人${outcome.verb}，但未能送回它（${failure}）：${outcome.text} 请接手或在它可用时转告。`,
    });
    return { routedTo: 'orchestrator', fallbackReason: failure };
  }

  /** Queues `body` for a sub-agent under the same gates as SendMessage; returns why it could not, or null. */
  private deliverToAsker(workstreamId: string, agent: WorkstreamAgent, body: string): string | null {
    try {
      if (this.store.isWorkstreamReadOnly(workstreamId)) return '这个 Workstream 只读';
      if (agent.archived === 'computer-deleted') return `@${agent.handle} 已归档且工作区已删除`;
      const hold = this.runner.lifecycleHold(agent.id);
      if (hold) return `@${agent.handle} 正在${hold}`;
      const gate = this.store.checkAgentWake(workstreamId, agent.id, agent.archived ? 'revive' : 'message');
      if (!gate.allowed) return gate.message;
      let revived = false;
      if (agent.archived === 'computer-kept') {
        const restored = this.store.restoreArchivedAgent(workstreamId, agent.id);
        if (!restored.allowed) return restored.message;
        revived = true;
      }
      this.runner.enqueueMessage(workstreamId, agent.id, body);
      this.store.appendBoardEvent(workstreamId, {
        kind: 'agent-message', from: 'user', to: [agent.handle], taskId: agent.taskId,
        summary: `${revived ? '（复活）' : ''}${excerpt(body, 7_900)}`,
        refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
      });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * RequestAttention: points the person at a shared document (optionally a heading) with a one-line
   * note. Recorded as an `ask-user` board event on the `attention` channel whose doc ref is the
   * `document://` target, so the Workstream panel can list and open it. Never blocks the caller.
   */
  async requestAttention(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (caller.role !== 'orchestrator' && caller.role !== 'task-agent') {
      throw new WorkstreamError('permission_denied', `${caller.role === 'user' ? '人' : `@${caller.handle}`} 不能调用 RequestAttention。`, { reason: 'permission_denied' });
    }
    const note = typeof args.note === 'string' ? args.note.replace(/\s+/g, ' ').trim() : '';
    if (!note) throw new WorkstreamError('invalid_argument', 'RequestAttention 需要非空 note。');
    if (note.length > ATTENTION_NOTE_MAX) throw new WorkstreamError('invalid_argument', `note 过长（上限 ${ATTENTION_NOTE_MAX} 字符）。`);
    const rawTarget = typeof args.target === 'string' ? args.target.trim() : '';
    const parsed = parseDocumentTarget(rawTarget);
    if (!parsed) throw new WorkstreamError('invalid_argument', `target 必须是 document://<path> 或 document://<path>#<heading>：${rawTarget || '(空)'}`);
    this.store.assertWritable(caller.workstreamId);
    const found = await this.space.getDoc(caller.workstreamId, parsed.path);
    if (!found) throw new WorkstreamError('not_found', `文档不存在：${parsed.path}`);
    const headings = found.doc.mime === 'text/markdown' ? extractMarkdownHeadings(found.content.toString('utf8')) : [];
    const heading = parsed.heading ? findHeading(headings, parsed.heading) : null;
    const ref = `document://${found.doc.path}${heading ? `#${heading.slug}` : ''}`;
    const event = this.store.appendBoardEvent(caller.workstreamId, {
      kind: 'ask-user', channel: ATTENTION_CHANNEL, from: caller.handle, to: ['user'],
      taskId: caller.role === 'task-agent' ? caller.taskId : null,
      summary: note, refs: [{ type: 'doc', value: ref }],
    });
    return {
      path: found.doc.path,
      heading: heading ? { slug: heading.slug, text: heading.text } : null,
      boardEventId: event.seq,
      ...(parsed.heading && !heading ? {
        headings: headings.map((h) => h.slug).filter(Boolean),
        note: `文档里没有标题 #${parsed.heading}，已指向文档开头；可用的标题锚点见 headings。`,
      } : {}),
    };
  }

  // Shared File Space (I8) ------------------------------------------------------------------------

  /**
   * Saves an over-budget payload under `system/overflow/`: `<timestamp>-<agentId>.md`, or with a
   * stable wake `key` `wake-<agentId>-<sha256(key)[:24]>.md`, written idempotently.
   */
  private async saveOverflowDocument(workstreamId: string, agentId: string, content: string, key?: string): Promise<string | null> {
    if (this.store.isWorkstreamReadOnly(workstreamId)) return null;
    const safeAgent = (agentId || 'host').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'host';
    const bytes = Buffer.from(content, 'utf8');
    if (key) {
      const path = `${SYSTEM_OVERFLOW_PREFIX}${wakeOverflowFileName(safeAgent, key)}`;
      return this.writeOverflowIdempotent(workstreamId, path, bytes);
    }
    const stamp = new Date(this.deps.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, '-');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const suffix = attempt === 0 ? '' : `-${randomBytes(4).toString('hex')}`;
      const path = `${SYSTEM_OVERFLOW_PREFIX}${stamp}-${safeAgent}${suffix}.md`;
      try {
        const res = await this.space.writeDoc({
          workstreamId,
          path,
          content: bytes,
          mime: 'text/markdown',
          actor: 'host',
          expectedVersion: 0,
        });
        if (res.ok) {
          this.store.notifyChanged(workstreamId, 'doc:overflow', res.doc.path);
          return res.doc.path;
        }
        if (res.code !== 'version_conflict') return null;
      } catch (error) {
        console.warn('[workstream] overflow document persistence failed:', error);
        return null;
      }
    }
    return null;
  }

  /**
   * Writes one overflow document at a fixed path: the same bytes already there are reused as is,
   * different bytes replace them. The current version is read first, because a version conflict
   * would leave a copy under `.conflicts/` on every retry.
   */
  private async writeOverflowIdempotent(workstreamId: string, path: string, bytes: Buffer): Promise<string | null> {
    try {
      const existing = await this.space.getDoc(workstreamId, path);
      if (existing && existing.content.equals(bytes)) return existing.doc.path;
      const res = await this.space.writeDoc({
        workstreamId, path, content: bytes, mime: 'text/markdown', actor: 'host', expectedVersion: existing?.doc.version ?? 0,
      });
      if (!res.ok) return null;
      this.store.notifyChanged(workstreamId, 'doc:overflow', res.doc.path);
      return res.doc.path;
    } catch (error) {
      console.warn('[workstream] overflow document persistence failed:', error);
      return null;
    }
  }

  /** Full document read for the desktop UI (no 24 KiB MCP context cap; includes localPath and text version history). */
  async readDocForUi(workstreamId: string, path: string): Promise<{
    doc: SharedSpaceDocument;
    text?: string;
    dataUrl?: string;
    localPath?: string | null;
    versions?: Array<{ version: number; text: string }>;
  }> {
    this.requireWorkstream(workstreamId);
    const found = await this.space.getDoc(workstreamId, path);
    if (!found) throw new WorkstreamError('not_found', `文档不存在：${path}`);
    const localPath = this.space.resolveReadableLocalPath(workstreamId, found.doc.path);
    if (isTextMime(found.doc.mime)) {
      const versions = this.space instanceof LocalSharedSpaceProvider
        ? this.space.listDocVersions(workstreamId, found.doc.path)
        : [];
      return {
        doc: found.doc,
        text: found.content.toString('utf8'),
        localPath,
        ...(versions.length > 0 ? { versions } : {}),
      };
    }
    const isImage = found.doc.mime.startsWith('image/');
    const inlineLimit = isImage ? MAX_UI_IMAGE_BINARY : MAX_INLINE_BINARY;
    return found.content.length <= inlineLimit
      ? { doc: found.doc, dataUrl: `data:${found.doc.mime};base64,${found.content.toString('base64')}`, localPath }
      : { doc: found.doc, localPath };
  }

  async spaceDoc(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const workstreamId = caller.workstreamId;
    const action = str(args.action);
    const path = str(args.path) ?? '';
    const actor = caller.role === 'user' ? 'user' : caller.agentId!;
    const from = caller.role === 'user' ? 'user' : caller.handle;
    // Sub-agents' native file tools are fenced off from <userData>/workstreams (hard boundary), so
    // only direct sessions get the local mirror; sub-agents read through SpaceDoc(read).
    const direct = caller.role === 'orchestrator' || caller.role === 'user';
    const localPathFor = (docPath: string): { localPath?: string | null } => (
      direct ? { localPath: this.space.resolveReadableLocalPath(workstreamId, docPath) } : {}
    );
    switch (action) {
      case 'list':
        return {
          docs: await this.space.listDocs(workstreamId, str(args.prefix)),
          ...(direct && this.space instanceof LocalSharedSpaceProvider ? {
            localMirrorDir: this.space.spaceRoot(workstreamId),
            localMirrorNote: '只读副本：可用自己的文件工具查看图片 / PDF；不要直接修改，写入一律用 SpaceDoc。',
          } : {}),
        };
      case 'read': {
        const found = await this.space.getDoc(workstreamId, path);
        if (!found) throw new WorkstreamError('not_found', `文档不存在：${path}`);
        if (isTextMime(found.doc.mime)) {
          const offsetLine = args.offsetLine === undefined ? undefined : Number(args.offsetLine);
          const offsetByte = args.offsetByte === undefined ? undefined : Number(args.offsetByte);
          const limitLines = args.limitLines === undefined ? undefined : Number(args.limitLines);
          const formatted = formatSpaceDocTextRead(found.content.toString('utf8'), {
            offsetLine,
            offsetByte,
            limitLines,
            maxBytes: this.deps.spaceDocReadMaxBytes ?? DEFAULT_SPACE_DOC_READ_MAX_BYTES,
            path: found.doc.path,
          });
          return { doc: found.doc, ...formatted, ...localPathFor(found.doc.path) };
        }
        return found.content.length <= MAX_INLINE_BINARY
          ? { doc: found.doc, contentBase64: found.content.toString('base64'), ...localPathFor(found.doc.path) }
          : {
            doc: found.doc,
            ...localPathFor(found.doc.path),
            ...(direct ? {} : {
              note: `这个二进制文档有 ${found.content.length} 字节，超过 ${MAX_INLINE_BINARY} 字节的内联上限，无法通过 SpaceDoc 返回内容；需要查看时请让 @orchestrator 检查它。`,
            }),
          };
      }
      case 'write': {
        if (path.replace(/^\/+/, '').toLowerCase().startsWith(SYSTEM_OVERFLOW_PREFIX)) {
          throw new WorkstreamError('operation_rejected', `${SYSTEM_OVERFLOW_PREFIX} 是宿主自动转存的只读溢出目录，不能写入或覆盖。`, { reason: 'overflow_read_only' });
        }
        if (path.replace(/^\/+/, '').toLowerCase().startsWith(SYSTEM_ATTACHMENTS_PREFIX)) {
          throw new WorkstreamError('operation_rejected', `${SYSTEM_ATTACHMENTS_PREFIX} 是宿主保存消息附件的只读目录，不能写入或覆盖。`, { reason: 'attachments_read_only' });
        }
        const sources = (['content', 'contentBase64', 'filePath'] as const).filter((key) => args[key] !== undefined && args[key] !== null);
        if (sources.length !== 1) {
          throw new WorkstreamError('invalid_argument', sources.length === 0
            ? 'write 需要 content（文本）、contentBase64 或 filePath 三者之一。'
            : `write 的 content / contentBase64 / filePath 只能三选一（收到 ${sources.join(', ')}）。`);
        }
        let content: Buffer;
        let sourceFile: string | undefined;
        if (sources[0] === 'filePath') {
          const read = this.readPublishableFile(caller, args.filePath);
          content = read.content;
          sourceFile = read.file;
        } else if (sources[0] === 'contentBase64') {
          if (typeof args.contentBase64 !== 'string') throw new WorkstreamError('invalid_argument', 'contentBase64 必须是字符串。');
          content = Buffer.from(args.contentBase64, 'base64');
        } else {
          if (typeof args.content !== 'string') throw new WorkstreamError('invalid_argument', 'content 必须是字符串。');
          content = Buffer.from(args.content, 'utf8');
        }
        const expectedVersion = args.expectedVersion === undefined ? undefined : Number(args.expectedVersion);
        const doc = spaceResult(await this.space.writeDoc({
          workstreamId, path, content, mime: mimeFor(path, args.mime, sourceFile), actor,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        }));
        this.publishedEvent(workstreamId, from, doc);
        return { doc };
      }
      case 'edit': {
        if (path.replace(/^\/+/, '').toLowerCase().startsWith(SYSTEM_OVERFLOW_PREFIX)) {
          throw new WorkstreamError('operation_rejected', `${SYSTEM_OVERFLOW_PREFIX} 是宿主自动转存的只读溢出目录，不能修改。`, { reason: 'overflow_read_only' });
        }
        if (path.replace(/^\/+/, '').toLowerCase().startsWith(SYSTEM_ATTACHMENTS_PREFIX)) {
          throw new WorkstreamError('operation_rejected', `${SYSTEM_ATTACHMENTS_PREFIX} 是宿主保存消息附件的只读目录，不能修改。`, { reason: 'attachments_read_only' });
        }
        if (typeof args.oldText !== 'string' || typeof args.newText !== 'string') {
          throw new WorkstreamError('invalid_argument', 'edit 需要 oldText 与 newText。');
        }
        const baseVersion = args.baseVersion ?? args.expectedVersion;
        const doc = spaceResult(await this.space.editTextDoc({
          workstreamId, path, oldText: args.oldText, newText: args.newText, actor,
          ...(baseVersion !== undefined ? { baseVersion: Number(baseVersion) } : {}),
        }));
        this.publishedEvent(workstreamId, from, doc);
        return { doc };
      }
      case 'delete': {
        if (!path.trim()) throw new WorkstreamError('invalid_argument', 'delete 需要 path。');
        let expectedVersion: number | undefined;
        if (args.expectedVersion !== undefined && args.expectedVersion !== null) {
          expectedVersion = Number(args.expectedVersion);
          if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
            throw new WorkstreamError('invalid_argument', `expectedVersion 必须是正整数：${String(args.expectedVersion)}`);
          }
        }
        if (!this.space.deleteDoc) throw new WorkstreamError('operation_rejected', '当前共享空间不支持删除文档。');
        const removed = await this.space.deleteDoc({ workstreamId, path, actor, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
        if (!removed.ok) {
          switch (removed.code) {
            case 'not_found': throw new WorkstreamError('not_found', removed.message);
            case 'version_conflict':
              throw new WorkstreamError('operation_rejected', removed.message, { reason: 'version_conflict', currentVersion: removed.currentVersion });
            case 'invalid_path': throw new WorkstreamError('invalid_argument', removed.message, { reason: 'invalid_path' });
            case 'read_only': throw new WorkstreamError('state_read_only', removed.message);
            default: throw new WorkstreamError('operation_rejected', removed.message, { reason: removed.code });
          }
        }
        this.store.appendBoardEvent(workstreamId, {
          kind: 'doc-published', from, summary: `删除 ${removed.doc.path}（v${removed.doc.version}）`,
        });
        this.store.notifyChanged(workstreamId, 'doc:deleted', removed.doc.path);
        return { deleted: true, path: removed.doc.path, version: removed.doc.version };
      }
      case 'comment': {
        const comment = await this.space.addComment(workstreamId, {
          docPath: path, author: from, body: String(args.body ?? ''),
          ...(str(args.anchorText) ? { anchorText: str(args.anchorText) } : {}),
        });
        this.store.notifyChanged(workstreamId, 'doc:comment', comment.docPath);
        return { comment };
      }
      default:
        throw new WorkstreamError('invalid_argument', `未知的 SpaceDoc action：${String(args.action)}（list | read | write | edit | delete | comment）`);
    }
  }

  /**
   * Where a caller may publish a local file from: a sub-agent only from inside its own workspace;
   * the Orchestrator and the person from its cwd, a bound repository or the OS temp folder.
   */
  private publishRoots(caller: WorkstreamCaller): { roots: string[]; label: string } {
    const ws = this.requireWorkstream(caller.workstreamId);
    if (caller.role === 'orchestrator' || caller.role === 'user') {
      return { roots: [ws.orchestratorCwd, ...ws.repos.map((r) => r.rootPath), tmpdir()], label: 'Orchestrator 工作目录、已绑定仓库或系统临时目录' };
    }
    const agent = caller.agentId ? this.store.getAgent(ws.id, caller.agentId) : undefined;
    return { roots: agent?.cwd ? [agent.cwd] : [], label: `@${caller.handle} 自己的工作区` };
  }

  /**
   * Reads a file for SpaceDoc(write, filePath): resolved with `realpathSync` (so links cannot escape),
   * a regular file inside the caller's roots, and size-checked before its bytes are read.
   */
  private readPublishableFile(caller: WorkstreamCaller, filePath: unknown): { file: string; content: Buffer } {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new WorkstreamError('invalid_argument', 'filePath 必须是非空字符串。');
    const raw = filePath.trim();
    if (!isAbsolute(raw)) throw new WorkstreamError('invalid_argument', `filePath 必须是绝对路径：${raw}`);
    let real: string;
    try {
      real = realpathSync.native(raw);
    } catch {
      throw new WorkstreamError('invalid_argument', `filePath 不存在或无法访问：${raw}`, { reason: 'file_not_found' });
    }
    const { roots, label } = this.publishRoots(caller);
    const strict = caller.role !== 'orchestrator' && caller.role !== 'user';
    const inside = roots.some((root) => {
      try {
        return isInsideRoot(realpathSync.native(root), real, strict);
      } catch {
        return false;
      }
    });
    if (!inside) {
      throw new WorkstreamError('permission_denied', `filePath 不在允许的范围内（${label}）：${raw}`, { reason: 'permission_denied' });
    }
    // One descriptor for the checks and the read, so the file cannot be swapped in between.
    let fd: number;
    try {
      fd = openSync(real, 'r');
    } catch {
      throw new WorkstreamError('invalid_argument', `filePath 无法打开：${raw}`, { reason: 'file_not_found' });
    }
    let content: Buffer;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) throw new WorkstreamError('invalid_argument', `filePath 不是普通文件：${raw}`);
      if (stat.size > SHARED_SPACE_MAX_DOC_BYTES) {
        throw new WorkstreamError('invalid_argument', `文件超过 50 MiB 上限（${stat.size} 字节）：${raw}`, { reason: 'too_large' });
      }
      content = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    if (content.length > SHARED_SPACE_MAX_DOC_BYTES) {
      throw new WorkstreamError('invalid_argument', `文件超过 50 MiB 上限（${content.length} 字节）：${raw}`, { reason: 'too_large' });
    }
    return { file: real, content };
  }

  private publishedEvent(workstreamId: string, from: string, doc: SharedSpaceDocument): void {
    this.store.appendBoardEvent(workstreamId, {
      kind: 'doc-published', from, summary: `${doc.path} 发布为 v${doc.version}`, refs: [{ type: 'doc', value: doc.path }],
    });
  }

  /** The person adds a document comment, optionally dispatching it to the Orchestrator (P0 wake, default true). */
  async dispatchDocComment(workstreamId: string, input: { docPath: string; body: string; anchorText?: string; dispatch?: boolean }): Promise<Record<string, unknown>> {
    const comment = await this.space.addComment(workstreamId, { docPath: input.docPath, author: 'user', body: input.body, ...(input.anchorText ? { anchorText: input.anchorText } : {}) });
    if (input.dispatch !== false) {
      this.notifyOrchestrator(workstreamId, {
        priority: 'P0', kind: 'doc-comment', dedupeKey: `comment:${comment.id}`,
        text: `人在 ${comment.docPath} 留下评论（${comment.id}）${comment.anchorText ? `「${excerpt(comment.anchorText, 80)}」` : ''}：${comment.body}`,
      });
    }
    return { comment };
  }

  /** Dispatches one open comment, the named ones, or every open comment on `docPath` to the Orchestrator as a P0 wake. */
  async dispatchExistingDocComments(workstreamId: string, input: { docPath: string; commentId?: string; commentIds?: readonly string[] }): Promise<{ dispatched: number; commentIds: string[] }> {
    this.store.assertWritable(workstreamId);
    const comments = await this.space.listComments(workstreamId, input.docPath);
    const wanted = input.commentIds ? new Set(input.commentIds) : null;
    const open = comments.filter((c) => c.status === 'open' && (!input.commentId || c.id === input.commentId) && (!wanted || wanted.has(c.id)));
    if (open.length === 0) {
      throw new WorkstreamError('not_found', input.commentId ? `未找到未解决评论：${input.commentId}` : `${input.docPath} 没有未解决的评论。`);
    }
    const digest = open
      .map((c) => `- (${c.id})${c.anchorText ? `「${excerpt(c.anchorText, 60)}」` : ''}：${excerpt(c.body, 300)}`)
      .join('\n');
    this.notifyOrchestrator(workstreamId, {
      priority: 'P0',
      kind: 'doc-comment',
      // The queue drops an event whose key is still waiting, so a double click never wakes the Orchestrator twice.
      dedupeKey: open.length === 1
        ? `comment:${open[0]!.id}`
        : `comments:${createHash('sha256').update(open.map((c) => c.id).sort().join('\n')).digest('hex').slice(0, 32)}`,
      text: `人要求处理文档 ${input.docPath} 的 ${open.length} 条未解决评论：\n${digest}\n请根据评论更新文档或给出回复。`,
    });
    this.store.appendBoardEvent(workstreamId, {
      kind: 'doc-published',
      from: 'user',
      to: [ORCHESTRATOR_HANDLE],
      summary: `派发 ${input.docPath} 的 ${open.length} 条文档评论给 @${ORCHESTRATOR_HANDLE} 处理`,
      refs: [{ type: 'doc', value: input.docPath }],
    });
    return { dispatched: open.length, commentIds: open.map((c) => c.id) };
  }

  // Nested Swarm --------------------------------------------------------------------------------------

  async startTaskSwarm(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.assertNotArchived(this.requireWorkstream(caller.workstreamId));
    this.assertObjectiveAllowsDispatch(caller);
    return this.bridge.startTaskSwarm(caller, args);
  }

  /**
   * Swarm primitives. `swarm(action="grant")` naming a standalone sub-agent grants its paused request
   * (person-turn checked); everything else is proxied to the hot-bound nested Swarm.
   */
  async swarmTool(caller: WorkstreamCaller, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    assertWorkstreamCallWritable(this.store.isWorkstreamReadOnly(caller.workstreamId), tool, args);
    this.assertNotArchived(this.requireWorkstream(caller.workstreamId));
    if ((caller.role === 'orchestrator' || caller.role === 'user') && tool === 'swarm' && args.action === 'grant') {
      const name = str(args.name);
      const standalone = name
        ? this.store.listAgents(caller.workstreamId).find((a) => a.handle === name.replace(/^@/, '').toLowerCase() && (a.role === 'task-agent' || a.role === 'listener'))
        : undefined;
      if (standalone) {
        const requestId = str(args.request) ?? '';
        return caller.role === 'user'
          ? this.grantAgentPermission(caller.workstreamId, standalone.id, requestId, { via: 'ui' })
          : this.grantAgentPermission(caller.workstreamId, standalone.id, requestId, { via: 'chat', sessionId: caller.sessionId });
      }
    }
    if (tool === 'post_message' || (tool === 'swarm' && args.action === 'add')) this.assertObjectiveAllowsDispatch(caller);
    return this.bridge.dispatch(caller, tool, args, signal);
  }

  /** `POST /workstream/_context`: who the caller is and which tools it sees (with their definitions, P4). */
  context(caller: WorkstreamCaller): Record<string, unknown> {
    const tools = [...workstreamToolsForCaller(caller)];
    return {
      workstreamId: caller.workstreamId, agentId: caller.agentId, role: caller.role, handle: caller.handle,
      swarmId: caller.swarmId, tools, toolDefs: toolDefsFor(WORKSTREAM_TOOL_DEFS, tools), errorFormat: 'json',
    };
  }

  // Workstream lifecycle (person only) ---------------------------------------------------------------

  private refuseDefaultLifecycle(ws: Workstream, verb: string): void {
    if (ws.isDefault || this.store.getDefaultWorkstreamId() === ws.id) {
      throw new WorkstreamError('operation_rejected', `「${ws.title}」是默认 Workstream，不能${verb}。`, { reason: 'default_workstream' });
    }
  }

  /**
   * Stops every standalone sub-agent process and nested Swarm member of a Workstream behind the OS
   * exit fence (I1). The Orchestrator conversation is left alone. A stop that cannot be confirmed
   * throws `stop_unconfirmed` and its writer fence stays closed.
   */
  /** Every Swarm the Workstream owns (U4): nested ones it coordinates and plain ones of its conversations. */
  private ownedSwarmIds(ws: Workstream): string[] {
    const owned = this.bridge.swarm?.store.sessionsOwnedBy(ws.id).map((s) => s.id) ?? [];
    return [...new Set([...ws.swarmSessionIds, ...owned])];
  }

  private async stopWorkstreamWriters(ws: Workstream, label: string): Promise<void> {
    await this.settleWorkspaces(ws.id);
    for (const agent of this.store.listAgents(ws.id, { includeArchived: true })) {
      if (agent.role === 'orchestrator' || agent.role === 'swarm-member') continue;
      this.revokeAgentCredentials(agent.id);
      await this.runner.withLifecycleHold(agent.id, label, () => this.runner.stopAgent(agent.id));
    }
    const swarm = this.bridge.swarm;
    if (swarm) {
      for (const swarmId of this.ownedSwarmIds(ws)) await swarm.suspendSwarm(swarmId);
    }
  }

  /** Waits for the Workstream's worktree preparations, so each new worktree is recorded (or removed) first. */
  private async settleWorkspaces(workstreamId: string): Promise<void> {
    await Promise.all(this.store.listAgents(workstreamId).map((agent) => this.runner.workspacePreparation(agent.id)));
  }

  /**
   * Archives a Workstream: stops its sub-agents and nested Swarm members, keeps the Orchestrator
   * conversation and every file on disk, and hands the active slot to the next active Workstream.
   */
  async archiveWorkstream(workstreamId: string): Promise<{ workstream: Workstream; activeWorkstreamId: string | null }> {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    this.refuseDefaultLifecycle(ws, '归档');
    const previous = ws.status;
    // Archived first, so nothing spawns or queues new work while the writers stop.
    if (previous !== 'archived') this.store.updateWorkstream(ws.id, { status: 'archived' });
    this.git.clearApprovals(ws.id);
    try {
      await this.stopWorkstreamWriters(ws, '归档 Workstream');
    } catch (error) {
      if (previous !== 'archived') this.store.updateWorkstream(ws.id, { status: previous });
      throw error;
    }
    if (previous !== 'archived') {
      this.store.appendBoardEvent(ws.id, { kind: 'agent-message', from: 'user', summary: 'Workstream 已归档：运行中的子 Agent 与排队的回合已停止，恢复后可继续。' });
    }
    if (this.store.getActiveWorkstreamId() === ws.id) this.store.setActiveWorkstream(this.store.nextActiveWorkstreamId(ws.id));
    return { workstream: this.requireWorkstream(ws.id), activeWorkstreamId: this.store.getActiveWorkstreamId() };
  }

  /** Restores an archived Workstream and makes it the active one. */
  restoreWorkstream(workstreamId: string): { workstream: Workstream; activeWorkstreamId: string | null } {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    if (this.isDeleting(ws.id)) throw new WorkstreamError('operation_rejected', '工作流正在删除。');
    if (ws.status === 'archived') this.store.updateWorkstream(ws.id, { status: 'active' });
    this.store.setActiveWorkstream(ws.id);
    this.wakeQueue.notifySessionIdle(ws.id);
    for (const agent of this.store.listAgents(ws.id)) {
      if (agent.role !== 'orchestrator' && agent.role !== 'swarm-member') this.runner.pump(agent.id);
    }
    return { workstream: this.requireWorkstream(ws.id), activeWorkstreamId: this.store.getActiveWorkstreamId() };
  }

  /** Worktrees owned by the Workstream's sub-agents that still exist, never a bound repository root. */
  private ownedWorktrees(ws: Workstream): string[] {
    const norm = (p: string) => (process.platform === 'win32' ? resolvePath(p).toLowerCase() : resolvePath(p));
    const roots = new Set(ws.repos.map((r) => norm(r.rootPath)));
    const seen = new Set<string>();
    const out: string[] = [];
    for (const agent of this.store.listAgents(ws.id, { includeArchived: true })) {
      if (agent.role === 'orchestrator' || agent.archived === 'computer-deleted' || !agent.worktreePath) continue;
      if (agent.role !== 'swarm-member' && agent.workspaceMode !== 'worktree') continue;
      const key = norm(agent.worktreePath);
      if (roots.has(key) || seen.has(key) || !existsSync(agent.worktreePath)) continue;
      seen.add(key);
      out.push(agent.worktreePath);
    }
    return out;
  }

  /**
   * Deletes a Workstream for good. Refused for the default and read-only Workstreams, while any
   * writer is still live, and (without `force`) while a sub-agent worktree holds uncommitted work.
   * Clean worktrees are removed; dirty ones always stay on disk. Bound repositories are never touched.
   * `beforeRemove` runs after every writer stopped (the host closes the Orchestrator conversation there).
   */
  async deleteWorkstream(
    workstreamId: string,
    opts: { force?: boolean; beforeRemove?: () => Promise<void> } = {},
  ): Promise<{ deleted: true; activeWorkstreamId: string | null; keptWorktrees: string[] }> {
    if (this.isDeleting(workstreamId)) throw new WorkstreamError('operation_rejected', '工作流正在删除。');
    this.deleting.add(workstreamId);
    try { return await this.deleteHeld(workstreamId, opts); }
    finally { this.deleting.delete(workstreamId); }
  }

  private async deleteHeld(workstreamId: string, opts: { force?: boolean; beforeRemove?: () => Promise<void> }) {
    const ws = this.requireWorkstream(workstreamId);
    this.store.assertWritable(ws.id);
    this.refuseDefaultLifecycle(ws, '删除');
    this.deps.assertDeletable?.(ws.id);
    await this.settleWorkspaces(ws.id);
    const dirty: string[] = [];
    for (const path of this.ownedWorktrees(ws)) {
      try {
        await assertWorkerWorktreeClean(path);
      } catch {
        dirty.push(path);
      }
    }
    if (dirty.length > 0 && opts.force !== true) {
      throw new WorkstreamError(
        'operation_rejected',
        `有 ${dirty.length} 个 worktree 还有未提交的改动。确认后可强制删除 Workstream（这些 worktree 会保留在磁盘上）。`,
        { reason: 'dirty_worktrees', count: dirty.length, paths: dirty },
      );
    }
    const previous = ws.status;
    if (previous !== 'archived') this.store.updateWorkstream(ws.id, { status: 'archived' });
    this.git.clearApprovals(ws.id);
    try {
      await this.store.flushWorkstreamDurable(ws.id);
      await this.stopWorkstreamWriters(ws, '删除 Workstream');
    } catch (error) {
      if (previous !== 'archived') this.store.updateWorkstream(ws.id, { status: previous });
      throw error;
    }
    const agents = this.store.listAgents(ws.id, { includeArchived: true }).filter((a) => a.role !== 'orchestrator');
    const swarm = this.bridge.swarm;
    const ownedSwarms = swarm ? this.ownedSwarmIds(ws) : [];
    const live = agents.filter((a) => this.hasLiveWriter(a));
    const liveSwarmMembers = swarm
      ? ownedSwarms.flatMap((swarmId) => swarm.store.listMembers(swarmId).filter((m) => swarm.hasLiveWriter(m.id)))
      : [];
    if (live.length > 0 || liveSwarmMembers.length > 0) {
      if (previous !== 'archived') this.store.updateWorkstream(ws.id, { status: previous });
      const names = [...new Set([...live.map((a) => `@${a.handle}`), ...liveSwarmMembers.map((m) => `@${m.name}`)])];
      throw new WorkstreamError(
        'operation_rejected',
        `${names.join('、')} 的进程还没有确认退出，不能删除 Workstream；请稍后再试。`,
        { reason: 'writer_still_running' },
      );
    }
    this.deps.assertDeletable?.(ws.id);
    await this.deps.closeOrchestrators?.(ws.id);
    await opts.beforeRemove?.();
    // Snapshot each nested Swarm's Workstream-scoped delivery target before `removeWorkstream` drops `ws`.
    const ownedSwarmTargets = new Map<string, string | null>(
      swarm
        ? ownedSwarms.map((swarmId) => {
          const session = swarm.store.getSession(swarmId);
          return [swarmId, session ? swarm.git.deliveryTarget(session) : null];
        })
        : [],
    );
    this.flushTimelineHistory();
    swarm?.flushTimelineHistory();
    let timelinesDetached = false;
    let spaceForgotten = false;
    let activeWorkstreamId: string | null;
    try {
      await this.deps.drainTimelines?.(ws.id);
      timelinesDetached = true;
      await this.space.forget?.(ws.id);
      spaceForgotten = true;
      ({ activeWorkstreamId } = await this.store.removeWorkstream(ws.id));
    } catch (error) {
      if (spaceForgotten && this.space instanceof LocalSharedSpaceProvider) this.space.cancelRemoval(ws.id);
      if (timelinesDetached) {
        this.deps.timelineHistory?.cancelDetach(ws.id);
        this.deps.cancelTimelineDetach?.(ws.id);
      }
      if (previous !== 'archived' && !this.store.isWorkstreamReadOnly(ws.id) && this.store.getWorkstream(ws.id)?.status === 'archived') {
        this.store.updateWorkstream(ws.id, { status: previous });
        await this.store.flushDurable().catch(() => undefined);
      }
      throw error;
    }
    this.deps.timelineHistory?.confirmDetach(ws.id);
    await this.deps.agentModels?.forget(ws.id).catch((error: unknown) => console.warn('[workstream] model settings of a deleted Workstream were kept:', error));
    await this.git.deliveries.forget(ws.id).catch((error: unknown) => console.warn('[workstream] deliveries of a deleted Workstream were kept:', error));
    await personTrust.clear(workstreamCommandScope(ws.id)).catch((error: unknown) => console.warn('[workstream] trusted commands of a deleted Workstream were kept:', error));
    await this.objectives?.forget(ws.id).catch((error: unknown) => console.warn('[workstream] the objective of a deleted Workstream was kept:', error));
    await this.recordTemplate(ws.id, null);
    for (const agent of agents) this.runner.releaseAgentTimeline(agent.id, { forget: true });
    const kept = new Set(dirty);
    for (const agent of agents) {
      if (agent.role === 'swarm-member' || agent.archived === 'computer-deleted' || !agent.worktreePath || kept.has(agent.worktreePath)) continue;
      try {
        await this.runner.removeWorkspace(ws, agent);
      } catch {
        if (existsSync(agent.worktreePath)) kept.add(agent.worktreePath);
      }
    }
    if (swarm) {
      for (const swarmId of ownedSwarms) {
        if (!swarm.store.getSession(swarmId)) continue;
        const deliveryTarget = ownedSwarmTargets.get(swarmId);
        for (const member of swarm.store.listMembers(swarmId)) {
          if (member.roleKind !== 'member' || !member.worktreePath || member.integrationId) continue;
          if (!kept.has(member.worktreePath)) {
            try {
              await swarm.cleanupDeletedMemberWorktree(swarmId, member, { deliveryTarget });
            } catch {
              // Dirty or unproven worktrees stay on disk and are reported below.
            }
          }
          if (existsSync(member.worktreePath)) kept.add(member.worktreePath);
        }
      }
      await swarm.forgetWorkstream(ws.id, ownedSwarms);
    }
    for (const agent of agents) this.revokeAgentCredentials(agent.id);
    this.credentials.revokeWhere((record) => record.workstreamId === ws.id);
    this.orchestratorKeys.delete(ws.id);
    this.userKeys.delete(ws.id);
    this.wakeQueue.forget(ws.id, 'workstream_deleted');
    this.rollover.forget(ws.id);
    this.tasks.invalidate(ws.id);
    if (this.space instanceof LocalSharedSpaceProvider) this.space.removeBodies(ws.id);
    return { deleted: true as const, activeWorkstreamId, keptWorktrees: [...kept] };
  }
  /**
   * Observability only: Orchestrator system wakes in flight for at least `limitMs` (the delivery has a
   * host bound; what remains stuck is overflow saving or the durable claim). Recorded on the board once,
   * and once more at twice the limit; nothing is cancelled or re-sent.
   */
  sweepStalledWakes(limitMs: number): string[] {
    if (this.closed) return [];
    const found: string[] = [];
    for (const stall of this.wakeQueue.sweepInFlight(limitMs)) {
      const ws = this.store.getWorkstream(stall.key);
      if (!ws || this.store.isWorkstreamReadOnly(ws.id)) continue;
      found.push(ws.id);
      this.store.appendBoardEvent(ws.id, {
        kind: 'agent-outcome', from: 'host', to: [ORCHESTRATOR_HANDLE],
        summary: `[stalled] 给 Orchestrator 的系统唤醒已 ${Math.max(1, Math.round(stall.ageMs / 60_000))} 分钟没有完成投递${stall.escalated ? '（超过提醒阈值 2 倍）' : ''}，之后的系统唤醒都在排队。宿主不会重发或强制中断；请人查看 Orchestrator 会话状态。`,
      });
    }
    return found;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.credentials.clear();
    this.orchestratorKeys.clear();
    this.userKeys.clear();
    this.store.onStandaloneOutcomeUnknown = undefined;
    this.releaseWakeTargets();
    this.releaseObjectiveWakes();
    this.releaseTaskWakes();
    if (this.ownsWakeQueue) this.wakeQueue.close();
    else for (const ws of this.store.listWorkstreams()) this.wakeQueue.forget(ws.id);
    this.bridge.close();
    // A worktree that is still being created is recorded before the store flushes (bounded; a later one is resumed at startup).
    const preparing = this.runner.workspacePreparations();
    if (preparing.length) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(preparing), new Promise<void>((resolve) => { timer = setTimeout(resolve, WORKSPACE_CLOSE_WAIT_MS); })]);
      clearTimeout(timer);
    }
    try {
      await this.runner.close();
    } finally {
      if (this.ownsSpace && this.space instanceof LocalSharedSpaceProvider) await this.space.close();
      await this.store.flushDurable();
    }
  }
}
