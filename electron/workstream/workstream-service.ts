import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import type { OrchestrationVerificationRecord } from '../orchestration/orchestration-types.js';
import type { VerificationRepoConfig } from '../orchestration/verification-config.js';
import { integrateWorkerChanges } from '../orchestration/worker-git-integration.js';
import type { WorkerTimelineChange, WorkerTimelineSnapshot } from '../orchestration/worker-timeline.js';
import type { SwarmService } from '../swarm/swarm-service.js';
import type { SwarmLandingGate } from '../swarm/swarm-types.js';
import { AskUserQueue } from './ask-user-queue.js';
import {
  DEFAULT_SPACE_DOC_READ_MAX_BYTES,
  formatSpaceDocTextRead,
  LocalSharedSpaceProvider,
} from './local-shared-space.js';
import type { SharedDocWriteResult, SharedSpaceProvider } from './shared-space-provider.js';
import {
  buildTaskAgentPreamble,
  resolveAgentPolicy,
  WorkstreamAgentRunner,
  type AgentOutcomeMeasurement,
  type PendingPermissionRequest,
  type WorkstreamDriverLauncher,
  type WorktreeFactory,
} from './workstream-agent-runner.js';
import { assertWorkstreamCallWritable, workstreamToolsForRole, type WorkstreamCaller, type WorkstreamCallerRole } from './workstream-permissions.js';
import { ORCHESTRATOR_HANDLE, type WorkstreamStore } from './workstream-store.js';
import { turnStartedMs, WorkstreamSwarmBridge, type ActiveTurnOrigin } from './workstream-swarm-bridge.js';
import {
  WorkstreamTaskStore,
  type ListTasksPageResult,
  type UpdateTaskPatch,
} from './workstream-tasks.js';
import { WorkstreamAgentVerifier } from './workstream-verification.js';
import {
  WorkstreamError,
  type AskUserAnswers,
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
  WorkstreamWakeQueue,
  type WakeDeliveryResult,
  type WorkstreamWakeEvent,
} from './workstream-wake-queue.js';

export type { ActiveTurnOrigin } from './workstream-swarm-bridge.js';

export interface WorkstreamServiceDeps {
  store: WorkstreamStore;
  tasks?: WorkstreamTaskStore;
  space?: SharedSpaceProvider;
  /** Base URL of the loopback endpoint the MCP server calls, e.g. `http://127.0.0.1:1234/workstream`. */
  endpointUrl: () => string;
  /** `AgentSessionManager.activeTurnOrigin`: who started the conversation's running turn and when. */
  getActiveTurnOrigin?: (sessionId: string) => ActiveTurnOrigin | null;
  /** Starts one system turn on the Orchestrator conversation (W2a: `AgentSessionManager.wakeSession`). */
  deliverOrchestratorWake?: (input: { workstreamId: string; sessionId: string; prompt: string }) => Promise<WakeDeliveryResult>;
  /** The Orchestrator conversation is mid-turn or the person just sent a message. */
  isOrchestratorBusy?: (workstreamId: string, sessionId: string) => boolean;
  launchDriver?: WorkstreamDriverLauncher;
  createWorktree?: WorktreeFactory;
  removeWorktree?: (agent: WorkstreamAgent, repoRootPath: string) => Promise<void>;
  availableClis?: () => readonly string[];
  /** Host verification of a standalone task-agent's own snapshot (`verify(scope="member")`); overrides the built-in verifier. */
  verifyAgentSnapshot?: (input: { workstream: Workstream; agent: WorkstreamAgent }) => Promise<Record<string, unknown>>;
  /** Person-confirmed verification settings per repository root (app settings only, I3); enables the built-in verifier. */
  getVerificationConfig?: (repoRootPath: string) => VerificationRepoConfig | null;
  /** Live timeline patches of standalone sub-agents (pushed to the renderer, coalesced). */
  onAgentTimelinePatch?: (change: WorkerTimelineChange) => void;
  /** Overrides the git-based outcome measurement (tests, remote hosts). */
  measureOutcome?: (agent: WorkstreamAgent) => Promise<AgentOutcomeMeasurement>;
  /** Hard UTF-8 byte budget for a single `SendMessage` body to the Orchestrator (default 4 KiB, §5.2.2). */
  orchestratorMessageMaxBytes?: number;
  /** Hard UTF-8 byte budget for one coalesced wake batch (default 16 KiB, §5.2.2). */
  wakeBatchMaxBytes?: number;
  /** Hard UTF-8 byte budget for one MCP `SpaceDoc(read)` response (default 24 KiB, §5.2.2). */
  spaceDocReadMaxBytes?: number;
  /** Explicit total timeout for draining verifications on `close()` (default 10 s, N-2). */
  verifyDrainTimeoutMs?: number;
  wakeWindowMs?: number;
  dormancySweepMs?: number;
  now?: () => number;
}

interface CredentialRecord {
  token: string;
  workstreamId: string;
  agentId: string | null;
  role: WorkstreamCallerRole;
  sessionId: string | null;
  swarmId: string | null;
}

const MAX_INLINE_BINARY = 1024 * 1024;
const MAX_UI_IMAGE_BINARY = 10 * 1024 * 1024;
/** Default hard byte cap for a single `SendMessage` sent to the Orchestrator (§5.2.2: 4 KiB). */
export const DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES = 4 * 1024;
/** Read-only Shared File Space prefix where host-managed overflow payloads are stored (§5.2.2). */
export const SYSTEM_OVERFLOW_PREFIX = 'system/overflow/';
const TASK_STATUSES: ReadonlySet<string> = new Set(['todo', 'in_progress', 'in_review', 'done', 'canceled']);

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function tokenKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sameToken(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function excerpt(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function mimeFor(path: string, explicit: unknown): SharedDocMime {
  if (typeof explicit === 'string' && explicit) return explicit as SharedDocMime;
  const ext = path.toLowerCase().split('.').pop() ?? '';
  const byExt: Record<string, SharedDocMime> = {
    md: 'text/markdown', markdown: 'text/markdown', json: 'application/json', png: 'image/png', jpg: 'image/jpeg',
    jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf', zip: 'application/zip',
  };
  return byExt[ext] ?? 'text/plain';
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
export function workstreamAgentView(agent: WorkstreamAgent, pendingPermissions: PendingPermissionRequest[] = []): Record<string, unknown> {
  const { outcomeInspection, ...rest } = agent;
  return {
    ...rest,
    hasOutcomeInspection: Boolean(outcomeInspection),
    pendingPermissions: pendingPermissions.map((p) => ({ id: p.id, summary: p.summary, reason: p.reason, at: p.at })),
  };
}

/**
 * Workstream runtime facade (docs/workstreams-plan-a-architecture.md §5–§6): it composes the W1a
 * stores with the unified wake queue, the sub-agent runner and the nested-Swarm bridge, owns the
 * in-memory MCP credentials, and enforces the host-side rules prompts cannot: the I4 crash gate
 * (`lastOutcomeUnknown` + one-time `ackToken`), person-turn chat confirmations, and task/agent ownership.
 */
export class WorkstreamService {
  readonly store: WorkstreamStore;
  readonly tasks: WorkstreamTaskStore;
  readonly space: SharedSpaceProvider;
  readonly askUser: AskUserQueue;
  readonly wakeQueue: WorkstreamWakeQueue;
  readonly runner: WorkstreamAgentRunner;
  readonly bridge: WorkstreamSwarmBridge;
  readonly verifier: WorkstreamAgentVerifier | null;
  private readonly ownsSpace: boolean;
  private readonly credentials = new Map<string, CredentialRecord>();
  private readonly orchestratorKeys = new Map<string, string>();
  private readonly userKeys = new Map<string, string>();
  private closed = false;

  constructor(private readonly deps: WorkstreamServiceDeps) {
    this.store = deps.store;
    const now = deps.now ?? (() => Date.now());
    this.tasks = deps.tasks ?? new WorkstreamTaskStore(this.store, now);
    this.ownsSpace = !deps.space;
    this.space = deps.space ?? new LocalSharedSpaceProvider({
      workstreamsRoot: () => this.store.rootDir(), assertWritable: (id) => this.store.assertWritable(id), now,
    });
    this.askUser = new AskUserQueue(this.store, now);
    this.wakeQueue = new WorkstreamWakeQueue({
      store: this.store,
      windowMs: deps.wakeWindowMs,
      maxBatchBytes: deps.wakeBatchMaxBytes ?? DEFAULT_WAKE_BATCH_MAX_BYTES,
      maxEventBytes: deps.orchestratorMessageMaxBytes ?? DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES,
      isBusy: (workstreamId) => deps.isOrchestratorBusy?.(workstreamId, this.orchestratorSessionId(workstreamId)) ?? false,
      deliverWake: async (workstreamId, prompt) => {
        if (!deps.deliverOrchestratorWake) return { status: 'not_accepted', reason: 'Orchestrator 会话尚未接线（W2a）。' };
        return deps.deliverOrchestratorWake({ workstreamId, sessionId: this.orchestratorSessionId(workstreamId), prompt });
      },
      persistOverflow: ({ workstreamId, agentId, content }) => this.saveOverflowDocument(workstreamId, agentId, content),
    });
    this.runner = new WorkstreamAgentRunner({
      store: this.store,
      launchDriver: deps.launchDriver,
      createWorktree: deps.createWorktree,
      removeWorktree: deps.removeWorktree,
      availableClis: deps.availableClis,
      dormancySweepMs: deps.dormancySweepMs,
      now,
      issueCredentials: (agent) => ({ url: deps.endpointUrl(), token: this.issueAgentCredentials(agent.workstreamId, agent.id).token }),
      revokeCredentials: (agentId) => this.revokeAgentCredentials(agentId),
      buildPreamble: (ws, agent, policy) => buildTaskAgentPreamble(ws, agent, agent.taskId ? this.tasks.readTask(ws.id, agent.taskId) : null, policy),
      onPermissionRequest: (request) => this.onPermissionRequest(request),
      onTimelinePatch: (change) => deps.onAgentTimelinePatch?.(change),
      onDeliveryFailed: (agent, delivery) => this.notifyOrchestrator(agent.workstreamId, {
        priority: 'P1', kind: 'notice',
        text: delivery.status === 'unknown_acceptance'
          ? `@${agent.handle} 的消息投递结果未知（${delivery.reason}）：宿主不会重发。先 InspectAgentOutcome 核对改动，再带 ackToken 续做。`
          : `@${agent.handle} 的消息没有送达（${delivery.reason}），消息仍在排队。`,
      }),
    });
    this.bridge = new WorkstreamSwarmBridge({
      store: this.store,
      tasks: this.tasks,
      wakeQueue: this.wakeQueue,
      getActiveTurnOrigin: (sessionId) => this.activeTurn(sessionId),
      requirePersonTurnConfirmation: (sessionId, sinceIso, label) => this.requirePersonTurnConfirmation(sessionId, sinceIso, label),
      orchestratorSessionId: (workstreamId) => this.orchestratorSessionId(workstreamId),
      bindOrchestratorSwarm: (workstreamId, swarmId) => this.bindOrchestratorSwarm(workstreamId, swarmId),
    });
    this.verifier = deps.getVerificationConfig && !deps.verifyAgentSnapshot
      ? new WorkstreamAgentVerifier({
        getVerificationConfig: deps.getVerificationConfig,
        now,
        outboxFile: () => join(this.store.rootDir(), 'verify-cleanup-outbox.json'),
        onChanged: (workstreamId, reason) => {
          if (!this.closed) this.store.notifyChanged(workstreamId, reason);
        },
        onSettled: ({ workstreamId, agentId, taskId, snapshotOid, record, summary }) =>
          this.onAgentVerificationSettled(workstreamId, agentId, taskId, snapshotOid, record, summary),
      })
      : null;
  }

  /** Start-up reconciliation of host-owned leftovers (verification worktree cleanups). */
  async recover(): Promise<void> {
    await this.verifier?.recover().catch((error) => console.warn('[workstream] verify cleanup recovery failed:', error));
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
    const key = this.userKeys.get(workstreamId);
    return (key ? this.credentials.get(key)?.swarmId : null) ?? null;
  }

  /** A standalone sub-agent's live timeline (in-process only). */
  agentTimeline(agentId: string): WorkerTimelineSnapshot | null {
    return this.runner.agentTimeline(agentId);
  }

  private onAgentVerificationSettled(
    workstreamId: string,
    agentId: string,
    taskId: string | null,
    snapshotOid: string,
    record: OrchestrationVerificationRecord,
    summary: string,
  ): void {
    if (this.closed || this.store.isWorkstreamReadOnly(workstreamId)) return;
    const agent = this.store.getAgent(workstreamId, agentId);
    if (!agent) return;
    if (taskId) {
      const task = this.tasks.readTask(workstreamId, taskId);
      if (
        task &&
        !task.swarmSessionId &&
        task.landingGate &&
        task.landingGate.status !== 'published' &&
        (!task.landingGate.headCommit || task.landingGate.headCommit === snapshotOid)
      ) {
        if (record.status === 'passed') {
          this.tasks.updateTask(workstreamId, task.id, {
            landingGate: { ...task.landingGate, verificationId: record.id },
          });
        } else {
          // I6: a non-passing rerun must never keep `awaiting_confirmation` greenlit or masquerade as passed after restart.
          const configured = this.verifier?.verification.configFor(record.repoRootPath);
          const demoteToIdle = configured?.config.policy === 'required' || task.landingGate.status === 'verifying';
          this.tasks.updateTask(workstreamId, task.id, {
            landingGate: {
              ...task.landingGate,
              ...(demoteToIdle ? { status: 'idle' as const, verificationId: record.id } : { verificationId: null }),
            },
          });
        }
      }
    }
    // Bound to the task the verification was started for, not the agent's task now.
    this.store.appendBoardEvent(workstreamId, {
      kind: 'verification', from: 'host', to: [agent.handle], taskId,
      summary: `@${agent.handle} 的${summary}${taskId ? `（${taskId}）` : ''}（${record.id}）`,
      refs: taskId ? [{ type: 'task', value: taskId }] : [],
    });
    if (agent.archived || agent.lastOutcomeUnknown || this.runner.lifecycleHold(agentId)) return;
    try {
      this.runner.enqueueMessage(workstreamId, agentId, `[verify]${taskId && taskId !== agent.taskId ? `（针对 ${taskId}）` : ''} ${summary}`);
    } catch (error) {
      console.warn('[workstream] could not deliver a verification result:', error);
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

  // Credentials (256-bit, in memory only, never persisted) ----------------------------------------

  private issue(record: Omit<CredentialRecord, 'token'>): CredentialRecord {
    if (this.closed) throw new WorkstreamError('operation_rejected', 'Workstream 运行时已关闭。');
    const token = randomBytes(32).toString('hex');
    const full = { ...record, token };
    this.credentials.set(tokenKey(token), full);
    return full;
  }

  /** The caller behind a Bearer token, re-resolved against live state on every request (or null → 401). */
  authenticate(token: string | null | undefined): WorkstreamCaller | null {
    if (!token || this.closed) return null;
    const record = this.credentials.get(tokenKey(token));
    if (!record || !sameToken(record.token, token)) return null;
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
    const key = this.orchestratorKeys.get(workstreamId);
    let record = key ? this.credentials.get(key) : undefined;
    if (!record) {
      record = this.issue({ workstreamId, agentId: ws.orchestratorAgentId, role: 'orchestrator', sessionId: sessionId ?? ws.orchestratorAgentId, swarmId: null });
      this.orchestratorKeys.set(workstreamId, tokenKey(record.token));
    } else if (sessionId) {
      record.sessionId = sessionId;
    }
    return { url: this.deps.endpointUrl(), token: record.token };
  }

  /** Credentials for the person's own tool calls (UI adapters, tests). */
  userCredentials(workstreamId: string): { url: string; token: string } {
    this.requireWorkstream(workstreamId);
    const key = this.userKeys.get(workstreamId);
    let record = key ? this.credentials.get(key) : undefined;
    if (!record) {
      record = this.issue({ workstreamId, agentId: null, role: 'user', sessionId: null, swarmId: null });
      this.userKeys.set(workstreamId, tokenKey(record.token));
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
    for (const [key, record] of this.credentials) {
      if (record.agentId === agentId && record.role !== 'orchestrator') this.credentials.delete(key);
    }
  }

  orchestratorSessionId(workstreamId: string): string {
    const key = this.orchestratorKeys.get(workstreamId);
    const record = key ? this.credentials.get(key) : undefined;
    return record?.sessionId ?? this.store.getWorkstream(workstreamId)?.orchestratorAgentId ?? workstreamId;
  }

  /** Zero-restart hot bind: the Orchestrator's existing token now also coordinates `swarmId`. */
  bindOrchestratorSwarm(workstreamId: string, swarmId: string): void {
    this.orchestratorCredentials(workstreamId);
    const record = this.credentials.get(this.orchestratorKeys.get(workstreamId)!);
    if (record) record.swarmId = swarmId;
    const userKey = this.userKeys.get(workstreamId);
    const user = userKey ? this.credentials.get(userKey) : undefined;
    if (user) user.swarmId = swarmId;
  }

  /** Restart recovery: binds the Orchestrator conversation's identity and, when unambiguous, its nested Swarm. */
  restoreOrchestratorSession(workstreamId: string, sessionId: string): { swarmId: string | null; candidates: string[] } {
    this.orchestratorCredentials(workstreamId, sessionId);
    return this.bridge.restoreOrchestratorBinding(workstreamId, sessionId);
  }

  // Person-turn guard ------------------------------------------------------------------------------

  /**
   * Platform guard for chat confirmations (`approve_plan`, `grant`, `publish_to_main(confirmHead)`,
   * W4 connector writes): only a running turn the person's own message started strictly after the
   * request (`sinceIso`, required) counts. System wake turns never do. Returns an excerpt for audit posts.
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
    return excerpt(turn.prompt ?? '');
  }

  // Wakes ------------------------------------------------------------------------------------------

  private notifyOrchestrator(workstreamId: string, event: WorkstreamWakeEvent): void {
    if (!this.closed) this.wakeQueue.enqueue(workstreamId, event);
  }

  /** The Orchestrator conversation finished a turn: deliver queued system wakes. */
  notifySessionIdle(workstreamId: string): void {
    this.wakeQueue.notifySessionIdle(workstreamId);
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

  async spawnAgent(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const ws = this.requireWorkstream(caller.workstreamId);
    this.store.assertWritable(ws.id);
    const handle = str(args.handle)?.replace(/^@/, '').toLowerCase();
    const brief = str(args.brief);
    if (!handle) throw new WorkstreamError('invalid_argument', 'SpawnAgent 需要 handle。');
    if (!brief) throw new WorkstreamError('invalid_argument', 'SpawnAgent 需要 brief。');
    if (this.store.listAgents(ws.id, { includeArchived: true }).some((a) => a.handle === handle && a.archived !== 'computer-deleted')) {
      throw new WorkstreamError('duplicate', `@${handle} 已存在；同一任务的后续工作请用 SendMessage 复用它。`);
    }
    const taskId = str(args.taskId) ?? null;
    // Pre-check the task before any worktree exists: present, open, writable.
    const task = taskId ? this.requireAssignableTask(ws.id, taskId, '派发') : null;
    const role = args.role === 'listener' ? 'listener' : 'task-agent';
    const cliId = str(args.cli) ?? this.deps.availableClis?.()[0] ?? 'codex';
    const prepared = await this.runner.prepareAgent(ws, {
      role, title: str(args.title) ?? handle, handle, cliId, model: str(args.model) ?? null, effort: str(args.effort) ?? null,
      repoId: args.repoId === undefined ? task?.repoId ?? undefined : (str(args.repoId) ?? null), readOnly: args.readOnly === true,
      ...(args.policyCap !== undefined ? { policyCap: args.policyCap as 'workspace-write' | 'full-auto' } : {}),
      taskId,
    });
    let agent: WorkstreamAgent | null = null;
    try {
      // The worktree took time: the task may have been closed, deleted or become read-only meanwhile.
      if (task) this.requireAssignableTask(ws.id, task.id, '派发');
      agent = this.store.insertAgent(ws.id, prepared);
      if (task) {
        this.tasks.updateTask(ws.id, task.id, {
          assigneeAgentId: agent.id,
          addLinks: [{ kind: 'session', sessionId: agent.id, label: `@${agent.handle}` }],
          ...(task.status === 'todo' ? { status: 'in_progress' as const } : {}),
        });
      }
    } catch (error) {
      // Roll back what this spawn created: the agent record, then its fresh worktree (checked, never ignored).
      const problems: string[] = [];
      if (agent) {
        try {
          this.store.deleteAgent(ws.id, agent.id);
        } catch (rollback) {
          problems.push(`未能删除 Agent 记录：${rollback instanceof Error ? rollback.message : String(rollback)}`);
        }
      }
      if (prepared.workspaceMode === 'worktree' && prepared.worktreePath) {
        const orphan = { ...prepared, id: agent?.id ?? 'pending', workspaceMode: 'worktree', worktreePath: prepared.worktreePath, branch: prepared.branch ?? null,
          ownsBranch: prepared.ownsBranch ?? false, baseCommit: prepared.baseCommit ?? null, repoId: prepared.repoId ?? null } as WorkstreamAgent;
        try {
          await this.runner.removeWorkspace(ws, orphan);
        } catch (cleanup) {
          problems.push(`未能清理刚创建的 worktree ${prepared.worktreePath}：${cleanup instanceof Error ? cleanup.message : String(cleanup)}`);
        }
      }
      if (problems.length === 0) throw error;
      const message = `${error instanceof Error ? error.message : String(error)}；回滚未完成：${problems.join('；')}`;
      throw new WorkstreamError(error instanceof WorkstreamError ? error.code : 'operation_rejected', message, { reason: 'spawn_rollback_incomplete' });
    }
    const policy = resolveAgentPolicy(ws.autonomy, agent);
    this.store.appendBoardEvent(ws.id, {
      kind: 'agent-message', from: caller.role === 'user' ? 'user' : caller.handle, to: [agent.handle], taskId: agent.taskId,
      summary: `派发 @${agent.handle}（${agent.cliId}，${policy}${agent.worktreePath ? '，独立 worktree' : ''}）：${excerpt(brief, 400)}`,
      refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
    });
    const queued = this.runner.enqueueMessage(ws.id, agent.id, brief);
    return {
      agentId: agent.id, handle: agent.handle, role: agent.role, status: queued.status, cliId: agent.cliId, policy,
      readOnly: agent.readOnly, workspaceMode: agent.workspaceMode, cwd: agent.cwd, worktreePath: agent.worktreePath, taskId: agent.taskId,
      note: '已派发并立即返回；它完成、被阻塞或产出依赖物时会回报你。',
    };
  }

  listAgents(caller: WorkstreamCaller, args: Record<string, unknown> = {}): Record<string, unknown> {
    const requests = this.runner.listPermissionRequests(caller.workstreamId);
    return {
      agents: this.store.listAgents(caller.workstreamId, { includeArchived: args.includeArchived === true })
        .map((a) => workstreamAgentView(a, requests.filter((r) => r.agentId === a.id))),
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
        ? { cwd: measured.summary.cwd, head: measured.summary.worktreeHead, statusPorcelain: measured.summary.statusPorcelain, diffStat: measured.summary.diffStat }
        : null,
      timeline: measured?.summary.recentTimeline ?? [],
      lastTurnText: agent.lastTurnText,
      next: agent.role === 'orchestrator'
        ? '只能由人在主对话发新消息或在界面确认解除。'
        : '先调用 InspectAgentOutcome 核对改动并取得 ackToken，再 SendMessage(acknowledgeUnknownOutcome=<ackToken>)。',
    });
  }

  /**
   * Step 1 of the Orchestrator's two-step check (§5.1): the host measures the agent's worktree and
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
    const message = typeof args.message === 'string' ? args.message.trim() : '';
    if (!message) throw new WorkstreamError('invalid_argument', 'SendMessage 需要非空 message。');
    if (message.length > 100_000) throw new WorkstreamError('invalid_argument', 'message 过长（上限 100000 字符）。');
    const target = this.resolveAgent(ws.id, args.sessionId ?? args.to);
    const from = caller.role === 'user' ? 'user' : caller.handle;

    if (target.role === 'orchestrator') {
      if (caller.role === 'orchestrator') throw new WorkstreamError('invalid_argument', 'Orchestrator 不能给自己发消息。');
      const maxMsgBytes = Math.max(256, this.deps.orchestratorMessageMaxBytes ?? DEFAULT_ORCHESTRATOR_MESSAGE_MAX_BYTES);
      const rawBytes = Buffer.byteLength(message, 'utf8');
      const senderPrefix = `@${from}${caller.taskId ? `（${caller.taskId}）` : ''}：`;
      const prefixBytes = Buffer.byteLength(senderPrefix, 'utf8');
      let overflowPath: string | null = null;
      let wakeBody = message;
      if (prefixBytes + rawBytes > maxMsgBytes) {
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
        overflowPath = await this.saveOverflowDocument(ws.id, caller.agentId ?? from, `${overflowHeader}${message}\n`);
        const bodyBudget = Math.max(64, maxMsgBytes - prefixBytes);
        wakeBody = formatBudgetedExcerpt(message, bodyBudget, {
          overflowPath,
          label: `@${from} 汇报正文`,
        });
      }
      const refs: Array<{ type: 'task' | 'doc'; value: string }> = [
        ...(caller.taskId ? [{ type: 'task' as const, value: caller.taskId }] : []),
        ...(overflowPath ? [{ type: 'doc' as const, value: overflowPath }] : []),
      ];
      this.store.appendBoardEvent(ws.id, {
        kind: 'agent-message', from, to: [ORCHESTRATOR_HANDLE], taskId: caller.taskId,
        summary: excerpt(wakeBody, 8_000), refs,
      });
      this.notifyOrchestrator(ws.id, {
        priority: caller.role === 'user' ? 'P0' : 'P1', kind: 'agent-message',
        text: `${senderPrefix}${wakeBody}`,
      });
      return {
        delivered: 'queued',
        to: ORCHESTRATOR_HANDLE,
        ...(overflowPath ? { overflowPath, truncated: true } : {}),
        note: overflowPath
          ? `正文超过 ${maxMsgBytes} 字节，完整内容已自动转存到 ${overflowPath}；Orchestrator 会在下一次系统唤醒时收到摘要与文档链接。`
          : 'Orchestrator 会在下一次系统唤醒时收到。',
      };
    }
    if (caller.role !== 'orchestrator' && caller.role !== 'user') {
      throw new WorkstreamError('permission_denied', `@${caller.handle} 只能给 Orchestrator 发消息。`, { reason: 'permission_denied' });
    }
    if (target.role === 'swarm-member' || target.role === 'blind-reviewer') {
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
    let revived = false;
    if (agent.archived === 'computer-kept') {
      const restored = this.store.restoreArchivedAgent(ws.id, agent.id);
      if (!restored.allowed) throw await this.outcomeRefusal(restored.agent, restored.message, restored.code);
      revived = true;
    }
    if (newTask && newTask.id !== agent.taskId) agent = this.assignTask(ws.id, agent, newTask, from);
    else if (newTask && newTask.status === 'todo') this.tasks.updateTask(ws.id, newTask.id, { status: 'in_progress' });
    this.store.appendBoardEvent(ws.id, {
      kind: 'agent-message', from, to: [agent.handle], taskId: agent.taskId,
      summary: `${revived ? '（复活）' : ''}${acknowledged ? '（核验后续做）' : ''}${excerpt(message, 7_900)}`,
      refs: agent.taskId ? [{ type: 'task', value: agent.taskId }] : [],
    });
    const prefix = newTask ? `[from @${from}] [task ${newTask.id}: ${newTask.title}] ` : `[from @${from}] `;
    const queued = this.runner.enqueueMessage(ws.id, agent.id, `${prefix}${message}`);
    return {
      delivered: 'queued', to: agent.handle, agentId: agent.id, status: queued.status, revived, acknowledged,
      ...(newTask ? { taskId: newTask.id } : {}),
    };
  }

  /** A task an agent may be bound to: present, not deleted, open, writable and not owned by a nested Swarm. */
  private requireAssignableTask(workstreamId: string, taskId: string, verb: string): WorkstreamTask {
    const task = this.tasks.readTask(workstreamId, taskId);
    if (!task) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    if (this.tasks.isTaskReadOnly(workstreamId, task.id)) throw new WorkstreamError('state_read_only', `${task.id} 由更新版本写入，只能查看，不能${verb}。`);
    if (task.status === 'done' || task.status === 'canceled') throw new WorkstreamError('operation_rejected', `${task.id} 已关闭，不能再${verb}。`);
    if (task.executionMode === 'swarm') throw new WorkstreamError('operation_rejected', `${task.id} 由嵌套 Swarm 交付，不能${verb}给独立 Agent。`);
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

  /** I4: refuses outcome checks while a process of the agent may still be writing. */
  private assertWriterStopped(agent: WorkstreamAgent): void {
    if (!this.runner.hasLiveWriter(agent.id)) return;
    throw new WorkstreamError(
      'operation_rejected',
      `@${agent.handle} 的旧进程还没有确认退出，现在核对的改动可能还在变化；请稍后再试。`,
      { reason: 'writer_still_running' },
    );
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
    if (agent.role === 'swarm-member' || agent.role === 'blind-reviewer') {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 属于嵌套 Swarm：请用 swarm(action="kill") 结束它。`);
    }
    if (agent.archived === 'computer-deleted') throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除。`);
    const keepWorkspace = args.keepWorkspace !== false;
    const force = args.force === true;
    const busy = agent.status !== 'idle' || agent.waitingOn !== null || this.runner.isRunning(agent.id);
    if (busy && !force) {
      throw new WorkstreamError('invalid_argument', `@${agent.handle} 仍在${agent.status === 'running' ? '执行' : agent.status === 'pending' ? '排队' : '等待审批'}，请等它结束后再归档（或 force=true）。`);
    }
    // The hold keeps SendMessage from queueing or reviving the agent while it stops and its worktree goes (I1).
    const { archived, state, warning } = await this.runner.withLifecycleHold(agent.id, '归档', async () => {
      this.revokeAgentCredentials(agent.id);
      await this.runner.stopAgent(agent.id);
      let state: 'computer-kept' | 'computer-deleted' = keepWorkspace ? 'computer-kept' : 'computer-deleted';
      let warning: string | null = null;
      if (!keepWorkspace) {
        try {
          await this.runner.removeWorkspace(ws, agent);
        } catch (error) {
          state = 'computer-kept';
          warning = `工作区未删除（${error instanceof Error ? error.message : String(error)}），已改为保留归档。`;
        }
      }
      return { archived: this.store.archiveAgent(ws.id, agent.id, { keepWorkspace: state === 'computer-kept', force: true }), state, warning };
    });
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

  denyAgentPermission(workstreamId: string, agentId: string, requestId: string, reason = '人拒绝了这个请求。'): boolean {
    const found = this.runner.findPermissionRequest(requestId);
    if (!found || found.request.workstreamId !== workstreamId || found.request.agentId !== agentId) return false;
    return this.runner.settle(requestId, 'decline', 'ui', reason);
  }

  // Tasks ------------------------------------------------------------------------------------------

  createTask(caller: WorkstreamCaller, args: Record<string, unknown>): WorkstreamTask {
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
    return this.tasks.listTasksPage(caller.workstreamId, {
      ...(statuses ? { statuses } : {}),
      ...(args.repoId !== undefined ? { repoId: args.repoId as string | null } : {}),
      ...(str(args.stage) ? { stage: str(args.stage) } : {}),
      ...(str(args.query) ? { query: str(args.query) } : {}),
      includeDeleted: args.includeDeleted === true && (caller.role === 'orchestrator' || caller.role === 'user'),
      ...(args.limit !== undefined ? { limit: Number(args.limit) } : {}),
      ...(args.cursor !== undefined && args.cursor !== null ? { cursor: String(args.cursor) } : {}),
      ...(args.includeNotes !== undefined ? { includeNotes: args.includeNotes === true } : {}),
    });
  }

  /** DeleteTask: soft delete (hidden, number never reused). Only for tasks created by mistake or duplicates. */
  deleteTask(caller: WorkstreamCaller, args: Record<string, unknown>): Record<string, unknown> {
    const taskId = str(args.taskId) ?? '';
    const task = this.tasks.readTask(caller.workstreamId, taskId);
    if (!task) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    const deleted = this.tasks.deleteTask(caller.workstreamId, task.id);
    return { deleted, taskId: task.id, note: deleted ? '已软删除；编号不会复用。' : '任务已是删除状态。' };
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
    } else if (agent.role === 'swarm-member' || agent.role === 'blind-reviewer') {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 是嵌套 Swarm 成员，名字由 Swarm 维护。`);
    }
    const updated = this.store.updateAgent(caller.workstreamId, agent.id, { title, ...(byPerson ? { renamedByUser: true } : {}) });
    return { agent: workstreamAgentView(updated) };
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
    const result = await this.sendMessage(caller, { sessionId: agent.id, message: text, ...(opts.taskId ? { taskId: opts.taskId } : {}) });
    if (agent.role !== 'orchestrator') {
      this.notifyOrchestrator(workstreamId, {
        priority: 'P1', kind: 'notice',
        text: `[human-takeover] 人直接给 @${agent.handle}${opts.taskId ? `（改派 ${opts.taskId}）` : agent.taskId ? `（${agent.taskId}）` : ''} 发了指令：「${excerpt(text, 300)}」。请据此更新你的计划，不要重复下达冲突的指令。`,
      });
    }
    return result;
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
    const taskId = String(args.taskId ?? '');
    const current = this.readTask(caller, { taskId });
    const from = caller.role === 'user' ? 'user' : caller.handle;
    const append = str(args.appendNotes);
    if (append && args.notes !== undefined) throw new WorkstreamError('invalid_argument', 'notes 与 appendNotes 不能同时使用。');
    const patch: UpdateTaskPatch = {
      ...(args.title !== undefined ? { title: args.title as string } : {}),
      ...(args.notes !== undefined ? { notes: args.notes as string } : {}),
      ...(append ? { notes: `${current.notes}${current.notes ? '\n\n' : ''}[@${from} ${new Date(this.deps.now?.() ?? Date.now()).toISOString()}] ${append}` } : {}),
      ...(args.status !== undefined ? { status: args.status as WorkstreamTaskStatus } : {}),
      ...(args.stage !== undefined ? { stage: args.stage as string | null } : {}),
      ...(args.fields !== undefined ? { fields: args.fields as WorkstreamTask['fields'] } : {}),
      ...(Array.isArray(args.removeFields) ? { removeFields: args.removeFields.map(String) } : {}),
      ...(args.executionMode !== undefined ? { executionMode: args.executionMode as WorkstreamTask['executionMode'] } : {}),
      ...(args.repoId !== undefined ? { repoId: args.repoId as string | null } : {}),
      ...(args.assigneeAgentId !== undefined ? { assigneeAgentId: args.assigneeAgentId as string | null } : {}),
      ...(args.deliveryTarget !== undefined ? { deliveryTarget: args.deliveryTarget as WorkstreamTask['deliveryTarget'] } : {}),
      ...(args.addLinks !== undefined ? { addLinks: args.addLinks as WorkstreamTask['links'] } : {}),
      ...(args.removeLinks !== undefined ? { removeLinks: args.removeLinks as UpdateTaskPatch['removeLinks'] } : {}),
    };
    const updated = this.tasks.updateTask(caller.workstreamId, taskId, patch);
    if (updated.status === 'in_review' && current.status !== 'in_review' && caller.role !== 'orchestrator') {
      this.notifyOrchestrator(caller.workstreamId, {
        priority: 'P1', kind: 'task-in-review',
        text: `${updated.id}「${updated.title}」被 @${from} 推入 in_review。交付前请亲自核对共享空间产物与验证输出。`,
      });
    }
    return updated;
  }

  // AskUser (non-blocking, I7) --------------------------------------------------------------------

  askUserQuestions(caller: WorkstreamCaller, args: Record<string, unknown>): Record<string, unknown> {
    if (!caller.agentId) throw new WorkstreamError('permission_denied', '只有 Orchestrator 可以向人提问。', { reason: 'permission_denied' });
    const { item, pending, superseded } = this.askUser.enqueue(caller.workstreamId, {
      askedByAgentId: caller.agentId,
      taskId: str(args.taskId) ?? null,
      questions: args.questions as never,
      replacePending: args.replacePending === true,
      ...(Array.isArray(args.supersedes) ? { supersedes: args.supersedes.map(String) } : {}),
    });
    return {
      askId: item.id, status: item.status, pendingCount: pending.length, superseded,
      note: '问题已排队给人，立即返回；继续推进不依赖它的工作，人答复后会以高优先级系统消息唤醒你。',
    };
  }

  /** The person answered an AskUser card: recorded, then delivered to the Orchestrator as a P0 wake. */
  answerAskUser(workstreamId: string, askId: string, answers: AskUserAnswers): Record<string, unknown> {
    const item = this.askUser.answer(workstreamId, askId, answers);
    const lines = item.questions.map((q, i) => {
      const a = item.answers?.[i];
      return `${q.header}：${[...(a?.selectedLabels ?? []), a?.customText].filter(Boolean).join('、')}`;
    });
    this.notifyOrchestrator(workstreamId, {
      priority: 'P0', kind: 'ask-user-answer', dedupeKey: `ask:${item.id}`,
      text: `人答复了问题 ${item.id}${item.taskId ? `（${item.taskId}）` : ''}：${lines.join('；')}`,
    });
    return { item };
  }

  dismissAskUser(workstreamId: string, askId: string): Record<string, unknown> {
    const item = this.askUser.dismiss(workstreamId, askId);
    this.notifyOrchestrator(workstreamId, {
      priority: 'P1', kind: 'ask-user-dismissed', dedupeKey: `ask:${item.id}`,
      text: `人跳过了问题 ${item.id}（${item.questions.map((q) => q.header).join(' / ')}）：按你的判断推进。`,
    });
    return { item };
  }

  // Shared File Space (I8) ------------------------------------------------------------------------

  /** Saves an over-budget payload under `system/overflow/<timestamp>-<agentId>.md` (§5.2.2). */
  private async saveOverflowDocument(workstreamId: string, agentId: string, content: string): Promise<string | null> {
    if (this.store.isWorkstreamReadOnly(workstreamId)) return null;
    const stamp = new Date(this.deps.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, '-');
    const safeAgent = (agentId || 'host').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'host';
    const bytes = Buffer.from(content, 'utf8');
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const suffix = attempt === 0 ? '' : `-${attempt}`;
      const path = `${SYSTEM_OVERFLOW_PREFIX}${stamp}-${safeAgent}${suffix}.md`;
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
    }
    return null;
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
    switch (action) {
      case 'list':
        return { docs: await this.space.listDocs(workstreamId, str(args.prefix)) };
      case 'read': {
        const found = await this.space.getDoc(workstreamId, path);
        if (!found) throw new WorkstreamError('not_found', `文档不存在：${path}`);
        if (isTextMime(found.doc.mime)) {
          const offsetLine = args.offsetLine === undefined ? undefined : Number(args.offsetLine);
          const limitLines = args.limitLines === undefined ? undefined : Number(args.limitLines);
          const formatted = formatSpaceDocTextRead(found.content.toString('utf8'), {
            offsetLine,
            limitLines,
            maxBytes: this.deps.spaceDocReadMaxBytes ?? DEFAULT_SPACE_DOC_READ_MAX_BYTES,
            path: found.doc.path,
          });
          return { doc: found.doc, ...formatted };
        }
        return found.content.length <= MAX_INLINE_BINARY
          ? { doc: found.doc, contentBase64: found.content.toString('base64') }
          : { doc: found.doc, localPath: this.space.resolveReadableLocalPath(workstreamId, found.doc.path) };
      }
      case 'write': {
        if (path.replace(/^\/+/, '').toLowerCase().startsWith(SYSTEM_OVERFLOW_PREFIX)) {
          throw new WorkstreamError('operation_rejected', `${SYSTEM_OVERFLOW_PREFIX} 是宿主自动转存的只读溢出目录，不能写入或覆盖。`, { reason: 'overflow_read_only' });
        }
        const content = typeof args.contentBase64 === 'string'
          ? Buffer.from(args.contentBase64, 'base64')
          : typeof args.content === 'string' ? Buffer.from(args.content, 'utf8') : null;
        if (!content) throw new WorkstreamError('invalid_argument', 'write 需要 content（文本）或 contentBase64。');
        const expectedVersion = args.expectedVersion === undefined ? undefined : Number(args.expectedVersion);
        const doc = spaceResult(await this.space.writeDoc({
          workstreamId, path, content, mime: mimeFor(path, args.mime), actor,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        }));
        this.publishedEvent(workstreamId, from, doc);
        return { doc };
      }
      case 'edit': {
        if (path.replace(/^\/+/, '').toLowerCase().startsWith(SYSTEM_OVERFLOW_PREFIX)) {
          throw new WorkstreamError('operation_rejected', `${SYSTEM_OVERFLOW_PREFIX} 是宿主自动转存的只读溢出目录，不能修改。`, { reason: 'overflow_read_only' });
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
      case 'comment': {
        const comment = await this.space.addComment(workstreamId, {
          docPath: path, author: from, body: String(args.body ?? ''),
          ...(str(args.anchorText) ? { anchorText: str(args.anchorText) } : {}),
        });
        return { comment };
      }
      default:
        throw new WorkstreamError('invalid_argument', `未知的 SpaceDoc action：${String(args.action)}（list | read | write | edit | comment）`);
    }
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

  /** Dispatches one open comment (or all open comments on `docPath`) to the Orchestrator as a P0 wake. */
  async dispatchExistingDocComments(workstreamId: string, input: { docPath: string; commentId?: string }): Promise<{ dispatched: number }> {
    this.store.assertWritable(workstreamId);
    const comments = await this.space.listComments(workstreamId, input.docPath);
    const open = comments.filter((c) => c.status === 'open' && (!input.commentId || c.id === input.commentId));
    if (open.length === 0) {
      throw new WorkstreamError('not_found', input.commentId ? `未找到未解决评论：${input.commentId}` : `${input.docPath} 没有未解决的评论。`);
    }
    const digest = open
      .map((c) => `- (${c.id})${c.anchorText ? `「${excerpt(c.anchorText, 60)}」` : ''}：${excerpt(c.body, 300)}`)
      .join('\n');
    this.notifyOrchestrator(workstreamId, {
      priority: 'P0',
      kind: 'doc-comment',
      text: `人要求处理文档 ${input.docPath} 的 ${open.length} 条未解决评论：\n${digest}\n请根据评论更新文档或给出回复。`,
    });
    this.store.appendBoardEvent(workstreamId, {
      kind: 'doc-published',
      from: 'user',
      to: [ORCHESTRATOR_HANDLE],
      summary: `派发 ${input.docPath} 的 ${open.length} 条文档评论给 @${ORCHESTRATOR_HANDLE} 处理`,
      refs: [{ type: 'doc', value: input.docPath }],
    });
    return { dispatched: open.length };
  }

  // Automations (W4: read-only in W1b) -------------------------------------------------------------

  automation(caller: WorkstreamCaller, args: Record<string, unknown>): Record<string, unknown> {
    const action = str(args.action);
    const own = (a: { delivery: { mode: string; targetAgentId?: string } }) =>
      caller.role !== 'listener' || (a.delivery.mode === 'deliver-to-session' && a.delivery.targetAgentId === caller.agentId);
    const automations = this.store.listAutomations(caller.workstreamId);
    switch (action) {
      case 'list':
        return { automations: automations.filter(own) };
      case 'read': {
        const found = automations.find((a) => a.id === str(args.automationId ?? args.id));
        if (!found) throw new WorkstreamError('not_found', `自动化不存在：${String(args.automationId ?? args.id)}`);
        if (!own(found)) throw new WorkstreamError('permission_denied', 'Listener 只能读取投递给自己的自动化游标。', { reason: 'permission_denied' });
        return { automation: found };
      }
      case 'create':
      case 'edit':
      case 'delete':
      case 'run':
        throw new WorkstreamError('operation_rejected', `Automation(action="${action}") 将在 W4 开放；目前只能 list / read。`, { reason: 'not_available' });
      default:
        throw new WorkstreamError('invalid_argument', `未知的 Automation action：${String(args.action)}`);
    }
  }

  // Nested Swarm --------------------------------------------------------------------------------------

  startTaskSwarm(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.bridge.startTaskSwarm(caller, args);
  }

  /**
   * Swarm primitives. A task-agent's `verify` checks its own snapshot; `swarm(action="grant")` naming
   * a standalone sub-agent grants its paused request (person-turn checked); everything else is
   * proxied to the hot-bound nested Swarm.
   */
  async swarmTool(caller: WorkstreamCaller, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    assertWorkstreamCallWritable(this.store.isWorkstreamReadOnly(caller.workstreamId), tool, args);
    if (caller.role === 'task-agent' && tool === 'verify') {
      const ws = this.requireWorkstream(caller.workstreamId);
      const agent = this.store.getAgent(ws.id, caller.agentId!);
      if (!agent) throw new WorkstreamError('not_found', 'Agent 不存在。');
      return this.verifyAgent(ws, agent, 'orchestrator');
    }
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
    return this.bridge.dispatch(caller, tool, args, signal);
  }

  /** Host verification of a standalone agent's own worktree snapshot (commands come only from app settings, I3). */
  async verifyAgent(
    workstream: Workstream,
    agent: WorkstreamAgent,
    actor: 'person' | 'orchestrator',
    opts: { taskId?: string | null } = {},
  ): Promise<Record<string, unknown>> {
    this.store.assertWritable(workstream.id);
    if (agent.archived === 'computer-deleted') {
      throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除，无法运行宿主验证。`);
    }
    const hold = this.runner.lifecycleHold(agent.id);
    if (hold) {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 正在${hold}，请等它完成后再运行宿主验证。`, { reason: 'lifecycle_busy' });
    }
    if (agent.workspaceMode !== 'worktree' || !agent.worktreePath) throw new WorkstreamError('operation_rejected', `@${agent.handle} 没有独立 worktree，无需宿主验证。`);
    if (this.deps.verifyAgentSnapshot) return this.deps.verifyAgentSnapshot({ workstream, agent });
    if (!this.verifier) throw new WorkstreamError('operation_rejected', '宿主验证不可用；请把需要验证的内容告诉 Orchestrator。', { reason: 'not_available' });
    return this.verifier.verifyAgent(workstream, agent, actor, opts);
  }

  /**
   * Real Git exit gate for a standalone writable task-agent (`deliveryTarget === 'local-main'`, I2/I6).
   * Verifies single-writer stop, `expectedSnapshotOid === headCommit`, in-memory merge-tree safety,
   * and integrates into the local target branch via `integrateWorkerChanges` without ever pushing.
   */
  async confirmStandaloneTaskLanding(workstreamId: string, taskId: string, headCommit: string): Promise<SwarmLandingGate> {
    this.store.assertWritable(workstreamId);
    const ws = this.requireWorkstream(workstreamId);
    const initialTask = this.tasks.readTask(ws.id, taskId);
    if (!initialTask) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    if (initialTask.deliveryTarget !== 'local-main') {
      throw new WorkstreamError('operation_rejected', `${initialTask.id} 的交付目标不是 local-main，无需本地合入闸门。`);
    }
    if (initialTask.swarmSessionId) {
      throw new WorkstreamError('operation_rejected', `${initialTask.id} 绑定了嵌套 Swarm，请走 Swarm 出口闸门。`);
    }
    const initialGate = initialTask.landingGate;
    if (!initialGate || initialGate.status !== 'awaiting_confirmation' || !initialGate.headCommit) {
      throw new WorkstreamError('operation_rejected', `${initialTask.id} 当前不在等待确认合入状态。`);
    }
    if (initialGate.headCommit !== headCommit) {
      throw new WorkstreamError('operation_rejected', `提交已变化（期望 ${headCommit.slice(0, 10)}，当前 ${initialGate.headCommit.slice(0, 10)}），请重新核对后再确认。`);
    }
    const initialAgent = (initialTask.assigneeAgentId ? this.store.getAgent(ws.id, initialTask.assigneeAgentId) : undefined)
      ?? this.store.listAgents(ws.id).find((a) => a.taskId === initialTask.id && !a.readOnly && Boolean(a.worktreePath));
    if (!initialAgent || initialAgent.readOnly || !initialAgent.worktreePath) {
      throw new WorkstreamError('operation_rejected', `${initialTask.id} 没有可合入的独立 worktree，无法执行本地合入。`);
    }

    // Hold the agent lifecycle lock across the Git integration and optional post-publish cleanup (I1).
    return this.runner.withLifecycleHold(initialAgent.id, '合入', async () => {
      this.store.assertWritable(workstreamId);
      const currentWs = this.requireWorkstream(ws.id);
      const task = this.tasks.readTask(ws.id, taskId);
      if (!task) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
      if (task.deliveryTarget !== 'local-main') {
        throw new WorkstreamError('operation_rejected', `${task.id} 的交付目标不是 local-main，无需本地合入闸门。`);
      }
      if (task.swarmSessionId) {
        throw new WorkstreamError('operation_rejected', `${task.id} 绑定了嵌套 Swarm，请走 Swarm 出口闸门。`);
      }
      const gate = task.landingGate;
      if (!gate || gate.status !== 'awaiting_confirmation' || !gate.headCommit) {
        throw new WorkstreamError('operation_rejected', `${task.id} 当前不在等待确认合入状态。`);
      }
      if (gate.headCommit !== headCommit) {
        throw new WorkstreamError('operation_rejected', `提交已变化（期望 ${headCommit.slice(0, 10)}，当前 ${gate.headCommit.slice(0, 10)}），请重新核对后再确认。`);
      }
      const agent = this.store.getAgent(ws.id, initialAgent.id);
      if (!agent || agent.readOnly || !agent.worktreePath) {
        throw new WorkstreamError('operation_rejected', `${task.id} 没有可合入的独立 worktree，无法执行本地合入。`);
      }
      if (agent.lastOutcomeUnknown) {
        throw await this.outcomeRefusal(agent, `@${agent.handle} 上一轮结果未知（I4 门禁），请先核对并确认结果后再合入。`, 'outcome_unknown_requires_ack');
      }
      if (this.runner.hasLiveWriter(agent.id)) {
        throw new WorkstreamError('operation_rejected', `@${agent.handle} 仍在写入 worktree，请等其回合结束后再合入。`);
      }
      const repo = currentWs.repos.find((r) => r.repoId === (agent.repoId ?? task.repoId));
      if (!repo) {
        throw new WorkstreamError('operation_rejected', `找不到 ${task.id} 绑定的目标仓库，无法合入。`);
      }
      // I5: exit blind review gate must not be rejected or unfulfilled.
      if (gate.blindReviewStatus === 'rejected') {
        throw new WorkstreamError('operation_rejected', `${task.id} 的出口盲审已驳回（I5），修复并重新验证后再合入。`);
      }
      if (gate.blindReviewRequired && !gate.skipBlindReviewReason && gate.blindReviewStatus !== 'passed') {
        throw new WorkstreamError('operation_rejected', `${task.id} 尚未通过出口盲审（I5），不能合入本地 ${repo.defaultBranch}。`);
      }
      // I6: host verification must not be running/failed, and required repos must have passed verification on this head.
      if (this.verifier) {
        const configured = this.verifier.verification.configFor(repo.rootPath);
        const matchingRecords = this.verifier.listForWorkstream(ws.id).filter(
          (v) => v.snapshotOid === headCommit && (v.dispatchId === agent.id || (Boolean(gate.verificationId) && v.id === gate.verificationId)),
        );
        if (matchingRecords.some((v) => v.status === 'queued' || v.status === 'running')) {
          throw new WorkstreamError('operation_rejected', `${task.id} 当前提交的宿主验证正在运行中，请等待完成后再确认合入。`);
        }
        const latest = matchingRecords.at(-1) ?? null;
        if (latest && (latest.status === 'failed' || latest.status === 'error' || (latest.status === 'interrupted' && configured?.config.policy === 'required'))) {
          throw new WorkstreamError('operation_rejected', `${task.id} 当前提交的宿主验证未通过（${latest.status}），不能合入本地 ${repo.defaultBranch}（I6）。`);
        }
        if (configured && configured.config.policy === 'required') {
          const passedInMemory = matchingRecords.some((v) => v.status === 'passed' && v.configHash === configured.configHash);
          const passedPersisted = matchingRecords.length === 0 && Boolean(gate.verificationId);
          if (!passedInMemory && !passedPersisted) {
            throw new WorkstreamError('operation_rejected', `${task.id} 所属仓库已启用必需宿主验证，当前提交尚无通过的验证记录，不能合入本地 ${repo.defaultBranch}（I6）。`);
          }
        }
      }
      const result = await integrateWorkerChanges({
        targetRepoPath: repo.rootPath,
        worktreePath: agent.worktreePath,
        recordedBaseCommit: agent.baseCommit,
        expectedSnapshotOid: headCommit,
        expectedTargetRef: `refs/heads/${repo.defaultBranch}`,
        mode: 'squash',
        commitMessage: `${task.id}: ${task.title}\n\n${gate.publishSummary ?? ''}`.trim(),
      });
      if (!result.integrated && !result.noChanges) {
        throw new WorkstreamError('operation_rejected', result.message, { conflictFiles: result.conflictFiles });
      }
      const nowIso = new Date((this.deps.now ?? Date.now)()).toISOString();
      const publishedGate: SwarmLandingGate = {
        ...gate,
        status: 'published',
        publishedCommit: result.integratedCommit ?? headCommit,
        publishedAt: nowIso,
      };
      this.tasks.updateTask(ws.id, task.id, { landingGate: publishedGate, status: 'done' });
      await this.store.flushDurable();
      this.store.appendBoardEvent(ws.id, {
        kind: 'landing',
        from: 'user',
        taskId: task.id,
        summary: `人确认合入 ${task.id} 至本地 ${repo.defaultBranch}（${(publishedGate.publishedCommit ?? headCommit).slice(0, 10)}，未推送远端）`,
        refs: [{ type: 'task', value: task.id }],
      });

      // §7.5: honor autoCleanupAfterPublish (swarmAutoCleanup) by removing clean worktrees after publish; dirty ones stay kept.
      if (currentWs.autonomy.autoCleanupAfterPublish && !agent.archived) {
        try {
          this.revokeAgentCredentials(agent.id);
          await this.runner.stopAgent(agent.id);
          let removedWorkspace = false;
          let keepReason: string | null = null;
          try {
            await this.runner.removeWorkspace(currentWs, agent);
            removedWorkspace = true;
          } catch (error) {
            keepReason = error instanceof Error ? error.message : String(error);
          }
          this.store.archiveAgent(ws.id, agent.id, { keepWorkspace: !removedWorkspace, force: true });
          this.store.appendBoardEvent(ws.id, {
            kind: 'landing',
            from: 'host',
            to: [agent.handle],
            taskId: task.id,
            summary: removedWorkspace
              ? `[cleanup] 合入后已自动归档 @${agent.handle} 并清理干净 worktree。`
              : `[cleanup] 合入后已归档 @${agent.handle}，但保留了 worktree（${keepReason ?? '存在未提交改动'}）。`,
            refs: [{ type: 'task', value: task.id }],
          });
        } catch (error) {
          console.warn('[workstream] standalone post-publish cleanup skipped:', error);
        }
      }

      return publishedGate;
    });
  }

  /** `POST /workstream/_context`: who the caller is and which tools it sees. */
  context(caller: WorkstreamCaller): Record<string, unknown> {
    return {
      workstreamId: caller.workstreamId, agentId: caller.agentId, role: caller.role, handle: caller.handle,
      swarmId: caller.swarmId, tools: [...workstreamToolsForRole(caller.role)],
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.credentials.clear();
    this.orchestratorKeys.clear();
    this.userKeys.clear();
    this.wakeQueue.close();
    this.bridge.close();
    // Running verifications finish (with explicit total timeout) and clean their worktrees before the runtime goes away.
    await this.verifier?.drainAndDispose(this.deps.verifyDrainTimeoutMs).catch(() => this.verifier?.dispose());
    try {
      await this.runner.close();
    } finally {
      if (this.ownsSpace && this.space instanceof LocalSharedSpaceProvider) this.space.close();
    }
  }
}
