import { boardVisible, type BoardScope } from '../persistence/board-access.js';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { driverCapabilities, normalizeDriverId } from '../agent-drivers/driver-capabilities.js';
import { isAgentPermissionChoice, type WorkerPolicyCap } from '../orchestration/agent-permissions.js';
import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import type { GitIntegrationRecord } from '../agent-runtime/git-delivery-tools.js';
import type { PersistenceHealth } from '../persistence/persistence-health.js';
import type { AgentInput, AgentPatch, BoardEventRecord, BoardInput, OrchestrationState, RuntimeEdit, WorkstreamPatch } from '../persistence/sqlite/client.js';
import { newProjectGitDeliveryConfig, type GitDeliveryCeiling, type GitDeliveryTargetConfig } from '../agent-runtime/git-delivery-policy.js';
import {
  WorkstreamError,
  type AskUserQueueItem,
  type Workstream,
  type WorkstreamAgent,
  type WorkstreamAgentRole,
  type WorkstreamArchiveState,
  type WorkstreamAutonomyConfig,
  type WorkstreamBoardEvent,
  type WorkstreamOutcomeInspection,
  type WorkstreamOutcomeSnapshot,
  type WorkstreamRepoBinding,
} from './workstream-types.js';

export const DEFAULT_ORCHESTRATOR_CLI = 'codex';
/** CLIs that may never act as the resident Orchestrator (D6). */
export const ORCHESTRATOR_FORBIDDEN_CLIS: ReadonlySet<string> = new Set(['opencode']);
export const UNCATEGORIZED_WORKSTREAM_TITLE = '未分类 Workstream';
export const ORCHESTRATOR_HANDLE = 'orchestrator';

const WORKSTREAM_ID_RE = /^ws_[a-z0-9]{6,32}$/;
const HANDLE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const AGENT_POLICIES: ReadonlySet<AgentSessionPolicy> = new Set(['read-only', 'workspace-write', 'full-auto']);

export function workstreamEntityId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

export function isWorkstreamId(id: unknown): id is string {
  return typeof id === 'string' && WORKSTREAM_ID_RE.test(id);
}

export function defaultWorkstreamAutonomy(): WorkstreamAutonomyConfig {
  return {
    isolateWritableTasks: true,
    memberCeiling: { policy: 'workspace-write', network: false },
    autoTeamForComplexTasks: true,
    autoCleanupAfterPublish: true,
    enabledReadConnectors: [],
    idleDormancyMs: 5 * 60_000,
    swarmMaxTurnsWarning: 40,
  };
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function samePath(a: string, b: string): boolean {
  const na = resolve(a);
  const nb = resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function requireText(value: unknown, field: string, max = 4_000): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new WorkstreamError('invalid_argument', `${field} 不能为空。`);
  }
  if (value.length > max) {
    throw new WorkstreamError('invalid_argument', `${field} 过长（上限 ${max} 字符）。`);
  }
  return value.trim();
}

function requireAbsolutePath(value: unknown, field: string): string {
  const text = requireText(value, field);
  if (!isAbsolute(text)) {
    throw new WorkstreamError('invalid_argument', `${field} 必须是绝对路径：${text}`);
  }
  return resolve(text);
}

function orchestratorCli(value: unknown): string {
  const cli = requireText(value, 'cliId', 64);
  const driver = normalizeDriverId(cli);
  const caps = driverCapabilities(driver);
  if (driver !== cli || ORCHESTRATOR_FORBIDDEN_CLIS.has(cli) || !caps.orchestration || !caps.resume) {
    throw new WorkstreamError('invalid_argument', `${cli} 不能作为 Workstream Orchestrator。`);
  }
  return cli;
}

function slugify(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'repo';
}

function tokensEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function sameSnapshot(a: WorkstreamOutcomeSnapshot, b: WorkstreamOutcomeSnapshot): boolean {
  return a.worktreeHead === b.worktreeHead && a.dirtyHash === b.dirtyHash && a.snapshotId === b.snapshotId && a.timelineSeq === b.timelineSeq;
}

export interface WorkstreamMutableState {
  workstream: Workstream;
  agents: Map<string, WorkstreamAgent>;
  askUserQueue: AskUserQueueItem[];
}
interface WorkstreamEntry {
  id: string;
  state: WorkstreamMutableState;
  revision: number;
  board: WorkstreamBoardEvent[];
  tasks: Map<string, { deleted: boolean }>;
  swarms: Map<string, { retired: boolean }>;
}
export interface WorkstreamStoreOptions {
  rootDir: () => string;
  now?: () => number;
  db: OrchestrationState;
}
export interface CreateWorkstreamInput {
  title: string;
  goal?: string;
  repos?: Array<{ rootPath: string; label?: string; kind?: 'git' | 'folder'; gitState?: 'ready' | 'unborn' | 'none'; defaultBranch?: string | null }>;
  primaryRepoId?: string | null;
  /** Defaults to the primary repo root; required when no repo is bound. */
  orchestratorCwd?: string;
  /** Orchestrator CLI (default `codex`, D6). */
  cliId?: string;
  model?: string | null;
  autonomy?: Partial<WorkstreamAutonomyConfig>;
  isDefault?: boolean;
}

export interface NewAgentInput {
  role: Exclude<WorkstreamAgentRole, 'orchestrator'>;
  title: string;
  handle: string;
  cliId: string;
  cwd: string;
  model?: string | null;
  effort?: string | null;
  policyCap?: WorkerPolicyCap;
  readOnly?: boolean;
  repoId?: string | null;
  workspaceMode?: WorkstreamAgent['workspaceMode'];
  worktreePath?: string | null;
  branch?: string | null;
  ownsBranch?: boolean;
  baseCommit?: string | null;
  taskId?: string | null;
  swarmSessionId?: string | null;
  swarmMemberId?: string | null;
  providerSessionId?: string | null;
}

/** Fields a runtime may patch directly. Crash-gate fields and archive state have dedicated methods. */
export type WorkstreamAgentPatch = Partial<Pick<WorkstreamAgent,
  | 'lastBoundaryAudit'
  | 'lastSnapshotId'
  | 'title'
  | 'renamedByUser'
  | 'status'
  | 'waitingOn'
  | 'cliId'
  | 'model'
  | 'effort'
  | 'policyCap'
  | 'readOnly'
  | 'repoId'
  | 'workspaceMode'
  | 'cwd'
  | 'worktreePath'
  | 'branch'
  | 'ownsBranch'
  | 'baseCommit'
  | 'taskId'
  | 'swarmMemberId'
  | 'providerSessionId'
  | 'lastError'
  | 'lastTurnText'
  | 'turnCount'
  | 'pendingMessageCount'
  | 'gitBaseline'
  | 'gitPendingAction'
  | 'integrationId'
>>;

/** Person-owned D7.1 delivery fields of a Workstream (config and goal) plus the host's integration record. */
export interface WorkstreamGitPatch {
  gitDeliveryConfig?: GitDeliveryTargetConfig | null;
  gitDeliveryGoal?: GitDeliveryCeiling | null;
  gitIntegration?: GitIntegrationRecord | null;
}

const GATED_AGENT_FIELDS = new Set(['lastOutcomeUnknown', 'lastOutcomeUnknownAt', 'outcomeInspection', 'archived', 'archivedAt', 'id', 'workstreamId', 'role', 'handle', 'swarmSessionId', 'createdAt', 'hostId']);
const ALLOWED_AGENT_PATCH_FIELDS = new Set([
  'lastBoundaryAudit', 'lastSnapshotId', 'title', 'renamedByUser', 'status', 'waitingOn', 'cliId', 'model', 'effort', 'policyCap', 'readOnly',
  'repoId', 'workspaceMode', 'cwd', 'worktreePath', 'branch', 'ownsBranch', 'baseCommit', 'taskId', 'swarmMemberId',
  'providerSessionId', 'lastError', 'lastTurnText', 'turnCount', 'pendingMessageCount', 'gitBaseline', 'gitPendingAction', 'integrationId',
]);

/** Why a wake is being attempted; every intent is gated the same way while the outcome is unknown. */
export type AgentWakeIntent = 'message' | 'mention' | 'system' | 'retry' | 'revive';

export type AgentWakeGate =
  | { allowed: true; agent: WorkstreamAgent }
  | {
      allowed: false;
      code: 'outcome_unknown_requires_ack' | 'agent_deleted';
      message: string;
      agent: WorkstreamAgent;
    };

export type OutcomeAcknowledgement =
  /** Person clicked 「确认并继续」 after reviewing the diff and timeline (privileged path). */
  | { via: 'person'; actor?: string }
  /** Orchestrator two-step check on another agent: the token from `recordOutcomeInspection` plus a fresh host measurement. Never valid for the Orchestrator itself. */
  | { via: 'ack-token'; ackToken: string; current: WorkstreamOutcomeSnapshot; actor?: string };

export type OutcomeAckResult =
  | { ok: true; agent: WorkstreamAgent }
  | {
      ok: false;
      code: 'not_unknown' | 'not_inspected' | 'ack_token_mismatch' | 'outcome_changed' | 'agent_deleted' | 'person_ack_required';
      message: string;
    };

export type BoardEventInput = Omit<WorkstreamBoardEvent, 'seq' | 'workstreamId' | 'createdAt' | 'channel' | 'refs' | 'taskId' | 'swarmSessionId'> &
  Partial<Pick<WorkstreamBoardEvent, 'channel' | 'refs' | 'taskId' | 'swarmSessionId'>>;

export function domainEvent(row: BoardEventRecord): WorkstreamBoardEvent {
  return { ...row, createdAt: new Date(row.createdAt).toISOString(), to: row.to ?? undefined,
    post: row.post ?? undefined, swarmSeq: row.swarmSeq ?? undefined } as WorkstreamBoardEvent;
}

/** Synchronous driver callbacks stage typed edits. One JS turn is one SQLite transaction.
 * No retries on ambiguous failure: fence all producers until the profile is reopened. */
export class WorkstreamStore {
  private readonly entries = new Map<string, WorkstreamEntry>();
  private index: { workstreamIds: string[]; activeWorkstreamId: string | null; defaultWorkstreamId: string | null } = { workstreamIds: [], activeWorkstreamId: null, defaultWorkstreamId: null };
  private readonly now: () => number;
  private readonly changeListeners = new Set<(workstreamId: string, reason: string, entityId?: string) => void>();
  /** Per-Workstream dirty marker for read-side caches, bumped synchronously by every `notifyChanged`. */
  private readonly generations = new Map<string, number>();
  private changeSeq = 0;
  /** Synchronous so the wake joins the transaction that sets the sticky I4 flag. */
  onStandaloneOutcomeUnknown?: (agent: WorkstreamAgent) => void;
  private memberChanged?: (agent: WorkstreamAgent) => void;
  onAgentChange(listener: (agent: WorkstreamAgent) => void): void { this.memberChanged = listener; }
  applyMemberPatch(id: string, agentId: string, patch: AgentPatch): void {
    const agent = this.requireAgent(id, agentId);
    if (!agent.mesh) throw new Error('Missing member protocol record');
    this.stage({ method: 'updateAgent', input: { workstreamId: id, agentId, patch, at: this.now() } });
    Object.assign(agent, structuredClone(patch), { updatedAt: this.nowIso() });
    this.notifyChanged(id, 'member', agentId);
  }
  private edits: RuntimeEdit[] = [];
  private changes: Array<[string, string, string?]> = [];
  private tail = Promise.resolve();
  private scheduled = false;
  private failed: Error | null = null;
  private failedAt: string | null = null;
  private closed = false;
  readonly db: OrchestrationState;
  readonly initialTasks = new Map<string, import('../persistence/sqlite/client.js').TaskRecord[]>();
  constructor(private readonly options: WorkstreamStoreOptions) {
    this.db = options.db;
    this.now = options.now ?? Date.now;
  }

  stage(edit: RuntimeEdit): void {
    this.assertIndexWritable();
    this.trackForeignKeys(edit);
    this.edits.push(structuredClone(edit));
    this.schedule();
  }

  private trackForeignKeys(edit: RuntimeEdit): void {
    switch (edit.method) {
      case 'createTask': {
        if (edit.allocated !== undefined) {
          this.entries.get(edit.input.workstreamId)?.tasks.set(`TASK-${edit.allocated}`, { deleted: false });
        }
        break;
      }
      case 'deleteTask': {
        const record = this.entries.get(edit.input.workstreamId)?.tasks.get(edit.input.taskId);
        if (record) record.deleted = true;
        break;
      }
      case 'createSwarm': {
        this.entries.get(edit.input.swarm.workstreamId)?.swarms.set(edit.input.swarm.id, { retired: false });
        break;
      }
      case 'setSwarmBinding': {
        const swarms = this.entries.get(edit.input.workstreamId)?.swarms;
        if (!swarms) break;
        if (edit.input.binding === 'retired') {
          const cur = swarms.get(edit.input.swarmId);
          if (cur) cur.retired = true;
          else swarms.set(edit.input.swarmId, { retired: true });
        } else {
          swarms.set(edit.input.swarmId, { retired: false });
        }
        break;
      }
      default:
        break;
    }
  }

  hasTask(workstreamId: string, taskId: string, opts: { includeDeleted?: boolean } = {}): boolean {
    const record = this.entries.get(workstreamId)?.tasks.get(taskId);
    return Boolean(record && (opts.includeDeleted || !record.deleted));
  }

  hasSwarm(workstreamId: string, swarmId: string, opts: { includeRetired?: boolean } = {}): boolean {
    const record = this.entries.get(workstreamId)?.swarms.get(swarmId);
    return Boolean(record && (opts.includeRetired || !record.retired));
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    if (this.autoSubmitHolds === 0) queueMicrotask(() => this.submit());
  }

  private autoSubmitHolds = 0;
  /**
   * Defers the end-of-turn auto commit until released, so a receipted control-plane call commits its
   * claim, business change and result in one transaction (P4). Explicit `flushDurable()` /
   * `settleForRead()` still commit at once; releasing commits whatever is still staged.
   */
  holdAutoSubmit(): () => void {
    this.autoSubmitHolds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.autoSubmitHolds -= 1;
      if (this.autoSubmitHolds === 0 && this.scheduled) queueMicrotask(() => this.submit());
    };
  }

  private submit(): void {
    if (!this.scheduled) return;
    this.scheduled = false;
    const edits = this.edits.splice(0);
    const changes = this.changes.splice(0);
    this.tail = this.tail.then(async () => {
      if (edits.length) await this.db.commitRuntime(edits);
      for (const change of changes) this.publish(...change);
    });
    void this.tail.catch(error => {
      if (!this.failed) {
        this.failed = error instanceof Error ? error : new Error(String(error));
        this.failedAt = this.nowIso();
        console.error('[workstream] runtime write failed; profile fenced', this.failed);
      }
    });
  }

  async flushDurable(): Promise<void> {
    this.submit();
    await this.tail;
  }
  /** Waits for in-flight runtime commits to settle without rethrowing historical write failures. */
  async settleForRead(): Promise<void> {
    this.submit();
    await this.tail.catch(() => undefined);
  }
  getPersistenceHealth(): PersistenceHealth | null {
    if (this.failed) {
      return { status: 'write_failed', detail: this.failed.message, supportedVersion: 1, since: this.failedAt };
    }
    if (this.closed) {
      return { status: 'read_only', detail: '编排存储已关闭。', supportedVersion: 1, since: null };
    }
    return null;
  }
  async flushWorkstreamDurable(workstreamId: string): Promise<void> {
    this.assertWritable(workstreamId);
    await this.flushDurable();
  }
  close(): void { this.submit(); this.closed = true; }
  isReadOnly(): boolean { return this.closed || !!this.failed; }
  isWorkstreamReadOnly(id: string): boolean { return this.isReadOnly() || !this.entries.has(id); }
  private assertIndexWritable(): void {
    if (this.isReadOnly()) throw new WorkstreamError('state_read_only', '编排存储已关闭或写入失败，请重新打开工作区。');
  }
  private requireEntry(id: string): WorkstreamEntry {
    const entry = this.entries.get(id);
    if (!entry) throw new WorkstreamError('not_found', `Workstream 不存在：${id}`);
    return entry;
  }
  private writableEntry(id: string): WorkstreamEntry { this.assertIndexWritable(); return this.requireEntry(id); }
  assertWritable(id: string): void { this.writableEntry(id); }
  runMutation<T>(id: string, fn: (state: WorkstreamMutableState) => T): T {
    const state = this.writableEntry(id).state;
    const result = fn(state);
    state.workstream.updatedAt = this.nowIso();
    this.notifyChanged(id, 'state');
    return result;
  }
  private patchWorkstream(id: string, patch: WorkstreamPatch): void {
    const entry = this.writableEntry(id);
    this.stage({ method: 'updateWorkstream', input: { id, patch, expectedRevision: entry.revision++, at: this.now() } });
  }

  private restoredMessages: Array<{ agentId: string; id: string; text: string; brief: boolean }> = [];

  takeRestoredMessages() {
    return this.restoredMessages.splice(0);
  }

  async load(defaults = { orchestratorCwd: process.cwd(), cliId: DEFAULT_ORCHESTRATOR_CLI }): Promise<void> {
    const db = this.db;
    await db.recoverRuntime({ at: this.now() });
    this.restoredMessages = (await db.pendingWakes({ taskAgents: true })).map(row => ({
      agentId: row.queueKey.slice('task-agent:'.length), id: row.id, text: row.text, brief: row.kind === 'notice',
    }));
    this.index = await db.appMeta();
    const iso = (at: number) => new Date(at).toISOString();
    for (const row of await db.listWorkstreams()) {
      const { revision: _revision, provisional: _p, position: _pos, ...data } = row;
      const id = row.id;
      if (!isWorkstreamId(id)) throw new Error(`Invalid Workstream id: ${id}`);
      if (row.isDefault && !data.orchestratorAgentId) {
        const at = this.nowIso();
        const agent = this.buildAgent(id, workstreamEntityId('wsa'), { role: 'orchestrator', title: 'Orchestrator',
          handle: ORCHESTRATOR_HANDLE, cliId: orchestratorCli(defaults.cliId), cwd: defaults.orchestratorCwd, workspaceMode: 'inherit' }, at);
        data.orchestratorAgentId = agent.id;
        data.orchestratorCwd = agent.cwd;
        data.gitDeliveryConfig = { ...newProjectGitDeliveryConfig() };
        // SAFETY: buildAgent produced a validated agent, including the JSON-encoded policy and Git metadata.
        await db.commitRuntime([
          { method: 'createAgent', input: { workstreamId: id, agent: agent as unknown as AgentInput, at: Date.parse(at) } },
          { method: 'updateWorkstream', input: { id, expectedRevision: row.revision++, at: Date.parse(at), patch: {
            orchestratorAgentId: agent.id, orchestratorCwd: agent.cwd, gitDeliveryConfig: data.gitDeliveryConfig } } },
        ]);
      }
      if (!data.orchestratorAgentId || !data.orchestratorCwd) throw new Error(`Missing Orchestrator: ${id}`);
      // SAFETY: the worker checks enum/JSON shapes and foreign keys; optional names and timestamps are normalized here.
      const workstream = { ...data, repos: row.repos.map(repo => ({ repoId: repo.repoId, label: repo.label, rootPath: repo.rootPath,
        hostId: repo.hostId, kind: repo.kind, gitState: repo.gitState, defaultBranch: repo.defaultBranch, addedAt: iso(repo.addedAt) })),
        createdAt: iso(row.createdAt), updatedAt: iso(row.updatedAt), archivedAt: row.archivedAt === null ? null : iso(row.archivedAt) } as unknown as Workstream;
      const agents = new Map<string, WorkstreamAgent>();
      for (const { revision: _, ...a } of await db.listAgents({ workstreamId: id, includeArchived: true })) {
        // SAFETY: agent records share the domain schema except for nullable optionals and UTC milliseconds.
        const agent = { ...a, createdAt: iso(a.createdAt), updatedAt: iso(a.updatedAt), archived: a.archived ?? undefined,
          archivedAt: a.archivedAt === null ? null : iso(a.archivedAt), lastOutcomeUnknownAt: a.lastOutcomeUnknownAt === null ? null : iso(a.lastOutcomeUnknownAt),
          policyCap: a.policyCap ?? undefined, mesh: a.mesh ?? undefined } as unknown as WorkstreamAgent;
        agents.set(a.id, agent);
      }
      const tasks = [];
      for (let afterNumber = 0; ; ) {
        const page = await db.listTasks({ workstreamId: id, includeDeleted: true, afterNumber, limit: 200 });
        tasks.push(...page.tasks);
        if (!page.more) break;
        afterNumber = page.nextAfter;
      }
      this.initialTasks.set(id, tasks);
      const taskMap = new Map(tasks.map((t) => [t.id, { deleted: t.deletedAt !== null }]));
      const swarmMap = new Map<string, { retired: boolean }>();
      for (const s of await db.listSwarms({ workstreamId: id })) swarmMap.set(s.id, { retired: false });
      for (const sid of workstream.swarmSessionIds) if (!swarmMap.has(sid)) swarmMap.set(sid, { retired: false });
      for (const a of agents.values()) if (a.swarmSessionId && !swarmMap.has(a.swarmSessionId)) swarmMap.set(a.swarmSessionId, { retired: true });
      for (const t of tasks) if (t.swarmSessionId && !swarmMap.has(t.swarmSessionId)) swarmMap.set(t.swarmSessionId, { retired: true });
      const askUserQueue: AskUserQueueItem[] = [];
      for (let after: { createdAt: number; id: string } | null = null; ; ) {
        const page = await this.askPage(id, { after, status: 'pending', limit: 200 });
        askUserQueue.push(...page.items);
        if (!page.more) break;
        after = page.cursor;
      }
      const board = (await db.boardPage({ workstreamId: id, limit: 100 })).events.map(domainEvent);
      this.entries.set(id, { id, revision: row.revision, board, tasks: taskMap, swarms: swarmMap, state: { workstream, agents, askUserQueue } });
    }
    if (!this.index.activeWorkstreamId) this.setActiveWorkstream(this.index.defaultWorkstreamId);
    await this.flushDurable();
  }

  rootDir(): string {
    return this.options.rootDir();
  }

  /**
   * Monotonic marker of the Workstream's in-memory state: it changes in the same JS turn as any
   * mutation that notifies (state, tasks, agents, AskUser), before observers are told. Read caches
   * keyed by it never serve a value older than the state they were computed from.
   */
  changeGeneration(workstreamId: string): number {
    return this.generations.get(workstreamId) ?? 0;
  }

  /** Observes committed changes (state mutations, board events, task writes); used by the desktop push channel. */
  onChanged(listener: (workstreamId: string, reason: string, entityId?: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Tells observers that something of the Workstream changed (task files and the space call this too). */
  notifyChanged(workstreamId: string, reason: string, entityId?: string): void {
    this.generations.set(workstreamId, ++this.changeSeq);
    this.changes.push([workstreamId, reason, entityId]);
    this.schedule();
  }
  private publish(workstreamId: string, reason: string, entityId?: string): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener(workstreamId, reason, entityId);
      } catch (error) {
        console.warn('[workstream] change listener failed:', error);
      }
    }
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }
  /** Validates an agent record before inserting it into memory or staging it. */
  validateAgentRecord(workstreamId: string, agent: WorkstreamAgent, opts: { skipSwarmCheck?: boolean } = {}): void {
    const entry = this.writableEntry(workstreamId);
    if (entry.state.agents.has(agent.id)) throw new WorkstreamError('duplicate', `Agent 已存在：${agent.id}`);
    if (!HANDLE_RE.test(agent.handle) || [...entry.state.agents.values()].some((a) => a.handle === agent.handle && a.archived !== 'computer-deleted')) {
      throw new WorkstreamError('duplicate', `@${agent.handle} 已存在或无效。`);
    }
    if (agent.repoId !== null && !entry.state.workstream.repos.some((r) => r.repoId === agent.repoId)) {
      throw new WorkstreamError('invalid_argument', `仓库未绑定：${agent.repoId}`);
    }
    if (agent.taskId !== null && !this.hasTask(workstreamId, agent.taskId)) {
      throw new WorkstreamError('invalid_argument', `任务不存在：${agent.taskId}`);
    }
    if (!opts.skipSwarmCheck && agent.swarmSessionId !== null && !this.hasSwarm(workstreamId, agent.swarmSessionId)) {
      throw new WorkstreamError('invalid_argument', `Swarm 不存在：${agent.swarmSessionId}`);
    }
  }

  /** Inserts a fully formed agent record (a Swarm member keeps its own id); the handle must be free. */
  insertAgentRecord(workstreamId: string, agent: WorkstreamAgent): void {
    this.validateAgentRecord(workstreamId, agent);
    // SAFETY: the worker accepts domain mesh and Git fields as JSON objects.
    this.stage({ method: 'createAgent', input: { workstreamId, agent: agent as unknown as AgentInput, at: this.now() } });
    this.runMutation(workstreamId, (state) => { state.agents.set(agent.id, agent); });
  }

  /** A free @handle in this Workstream for `name` (`name`, then `name-2`, `name-3`, …). */
  uniqueHandle(workstreamId: string, name: string): string {
    const taken = new Set([...(this.entries.get(workstreamId)?.state?.agents.values() ?? [])]
      .filter((a) => a.archived !== 'computer-deleted').map((a) => a.handle));
    if (!taken.has(name)) return name;
    for (let n = 2; ; n += 1) {
      const candidate = `${name.slice(0, 28)}-${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /** Updates the D7.1 delivery fields of a Workstream (validated by the caller). */
  updateWorkstreamGit(workstreamId: string, patch: WorkstreamGitPatch): Workstream {
    this.patchWorkstream(workstreamId, patch as WorkstreamPatch);
    return this.runMutation(workstreamId, (state) => {
      const ws = state.workstream;
      if ('gitDeliveryConfig' in patch) ws.gitDeliveryConfig = patch.gitDeliveryConfig ? clone(patch.gitDeliveryConfig) : null;
      if ('gitDeliveryGoal' in patch) ws.gitDeliveryGoal = patch.gitDeliveryGoal ?? null;
      if ('gitIntegration' in patch) ws.gitIntegration = patch.gitIntegration ? clone(patch.gitIntegration) : null;
      return clone(ws);
    });
  }

  // Workstreams ---------------------------------------------------------------------------------

  listWorkstreams(): Workstream[] {
    return [...this.entries.values()].filter((e) => e.state).map((e) => clone(e.state!.workstream));
  }

  getWorkstream(workstreamId: string): Workstream | undefined {
    const state = this.entries.get(workstreamId)?.state;
    return state ? clone(state.workstream) : undefined;
  }

  getActiveWorkstreamId(): string | null {
    return this.index.activeWorkstreamId;
  }

  getDefaultWorkstreamId(): string | null {
    return this.index.defaultWorkstreamId;
  }

  setActiveWorkstream(workstreamId: string | null): void {
    this.assertIndexWritable();
    if (workstreamId !== null) this.requireEntry(workstreamId);
    if (this.index.activeWorkstreamId === workstreamId) return;
    this.index.activeWorkstreamId = workstreamId;
    this.stage({ method: 'setActiveWorkstream', input: { workstreamId, at: this.now() } });
    if (workstreamId) this.notifyChanged(workstreamId, 'workstream:activated');
  }

  createWorkstream(input: CreateWorkstreamInput): Workstream {
    this.assertIndexWritable();
    const title = requireText(input.title, 'title', 200);
    const goal = typeof input.goal === 'string' ? input.goal.trim() : '';
    if (input.isDefault === true && this.findDefaultWorkstream()) {
      throw new WorkstreamError('duplicate', `默认的「${UNCATEGORIZED_WORKSTREAM_TITLE}」已存在，不能再创建第二个。`);
    }
    const cliId = orchestratorCli(input.cliId ?? DEFAULT_ORCHESTRATOR_CLI);
    const autonomy = this.normalizeAutonomy(input.autonomy);
    const at = this.nowIso();
    const repos: WorkstreamRepoBinding[] = [];
    for (const repo of input.repos ?? []) repos.push(this.buildRepoBinding(repos, repo, at, 'initial'));
    const primaryRepoId = input.primaryRepoId === undefined ? repos[0]?.repoId ?? null : input.primaryRepoId;
    if (primaryRepoId !== null && !repos.some((r) => r.repoId === primaryRepoId)) {
      throw new WorkstreamError('invalid_argument', `primaryRepoId 未绑定：${primaryRepoId}`);
    }
    const primaryRoot = repos.find((r) => r.repoId === primaryRepoId)?.rootPath;
    const orchestratorCwd = input.orchestratorCwd === undefined
      ? primaryRoot ?? null
      : requireAbsolutePath(input.orchestratorCwd, 'orchestratorCwd');
    if (!orchestratorCwd) {
      throw new WorkstreamError('invalid_argument', '未绑定仓库时必须提供 orchestratorCwd。');
    }

    let id = workstreamEntityId('ws');
    while (this.entries.has(id)) id = workstreamEntityId('ws');
    const orchestratorId = workstreamEntityId('wsa');
    const workstream: Workstream = {
      id,
      title,
      goal,
      status: 'active',
      isDefault: input.isDefault === true,
      repos,
      primaryRepoId,
      orchestratorAgentId: orchestratorId,
      orchestratorCwd,
      swarmSessionIds: [],
      autonomy,
      nextTaskNumber: 1,
      nextBoardSeq: 1,
      createdAt: at,
      updatedAt: at,
      archivedAt: null,
      hostId: 'local',
      gitDeliveryConfig: newProjectGitDeliveryConfig(),
      gitDeliveryGoal: null,
      gitIntegration: null,
    };
    const orchestrator = this.buildAgent(id, orchestratorId, {
      role: 'orchestrator',
      title: 'Orchestrator',
      handle: ORCHESTRATOR_HANDLE,
      cliId,
      cwd: orchestratorCwd,
      model: input.model ?? null,
      workspaceMode: 'inherit',
      repoId: primaryRepoId,
    }, at);

    // SAFETY: normalized domain objects are the JSON columns in the worker protocol.
    this.stage({ method: 'createWorkstream', input: { id, title, goal, primaryRepoId, orchestratorCwd,
      repos: repos.map(repo => ({ ...repo, addedAt: Date.parse(repo.addedAt) })), at: Date.parse(at),
      autonomy: autonomy as unknown as WorkstreamPatch['autonomy'], orchestrator: orchestrator as unknown as AgentInput,
      gitDeliveryConfig: workstream.gitDeliveryConfig as unknown as Record<string, unknown> } });
    this.entries.set(id, {
      id, revision: 1, board: [], tasks: new Map(), swarms: new Map(),
      state: { workstream, agents: new Map([[orchestrator.id, orchestrator]]), askUserQueue: [] },
    });
    this.index.workstreamIds.push(id);
    if (workstream.isDefault) this.index.defaultWorkstreamId = id;
    if (!this.index.activeWorkstreamId) this.setActiveWorkstream(id);
    this.notifyChanged(id, 'workstream:created');
    return clone(workstream);
  }

  /** Prefer another project over the permanent uncategorized fallback. */
  nextActiveWorkstreamId(excludeId?: string): string | null {
    const candidates = this.index.workstreamIds.filter(id => id !== excludeId && this.entries.get(id)?.state.workstream.status === 'active');
    return candidates.find(id => id !== this.index.defaultWorkstreamId) ?? candidates[0] ?? null;
  }
  async removeWorkstream(workstreamId: string): Promise<{ activeWorkstreamId: string | null }> {
    const entry = this.writableEntry(workstreamId);
    if (entry.state.workstream.isDefault || this.index.defaultWorkstreamId === workstreamId) {
      throw new WorkstreamError('operation_rejected', `「${entry.state.workstream.title}」是默认 Workstream，不能删除。`, { reason: 'default_workstream' });
    }
    await this.flushDurable();
    const next = this.index.activeWorkstreamId === workstreamId ? this.nextActiveWorkstreamId(workstreamId) : this.index.activeWorkstreamId;
    await this.db.deleteWorkstream({ id: workstreamId, expectedRevision: entry.revision, at: this.now() });
    this.entries.delete(workstreamId);
    this.initialTasks.delete(workstreamId);
    this.index.workstreamIds = this.index.workstreamIds.filter(id => id !== workstreamId);
    if (this.index.activeWorkstreamId !== next) this.setActiveWorkstream(next);
    this.notifyChanged(workstreamId, 'workstream:deleted');
    await this.flushDurable();
    return { activeWorkstreamId: next };
  }
  private findDefaultWorkstream(): WorkstreamMutableState | undefined {
    const indexed = this.index.defaultWorkstreamId ? this.entries.get(this.index.defaultWorkstreamId)?.state : undefined;
    return indexed ?? [...this.entries.values()].find((e) => e.state?.workstream.isDefault)?.state ?? undefined;
  }

  /** Returns the built-in 「未分类 Workstream」, creating it once (D1 strong binding). */
  ensureUncategorizedWorkstream(input: { orchestratorCwd: string; cliId?: string }): Workstream {
    const existing = this.findDefaultWorkstream();
    if (existing) return clone(existing.workstream);
    return this.createWorkstream({
      title: UNCATEGORIZED_WORKSTREAM_TITLE,
      goal: '',
      orchestratorCwd: input.orchestratorCwd,
      cliId: input.cliId,
      isDefault: true,
    });
  }

  updateWorkstream(workstreamId: string, patch: { title?: string; goal?: string; status?: Workstream['status']; autonomy?: Partial<WorkstreamAutonomyConfig> }): Workstream {
    const title = patch.title === undefined ? undefined : requireText(patch.title, 'title', 200);
    if (patch.status !== undefined && !['active', 'paused', 'archived'].includes(patch.status)) {
      throw new WorkstreamError('invalid_argument', `无效的 Workstream 状态：${String(patch.status)}`);
    }
    const autonomy = patch.autonomy ? this.normalizeAutonomy({ ...this.requireEntry(workstreamId).state.workstream.autonomy, ...patch.autonomy }) : undefined;
    this.patchWorkstream(workstreamId, { ...patch, title, goal: patch.goal?.trim(), autonomy } as WorkstreamPatch);
    return this.runMutation(workstreamId, (state) => {
      const ws = state.workstream;
      if (title !== undefined) ws.title = title;
      if (patch.goal !== undefined) ws.goal = String(patch.goal).trim();
      if (autonomy) ws.autonomy = autonomy;
      if (patch.status !== undefined && patch.status !== ws.status) {
        ws.status = patch.status;
        ws.archivedAt = patch.status === 'archived' ? this.nowIso() : null;
      }
      return clone(ws);
    });
  }

  private normalizeAutonomy(input: Partial<WorkstreamAutonomyConfig> | undefined): WorkstreamAutonomyConfig {
    const base = defaultWorkstreamAutonomy();
    const merged: WorkstreamAutonomyConfig = {
      ...base,
      ...(input ?? {}),
      memberCeiling: { ...base.memberCeiling, ...(input?.memberCeiling ?? {}) },
      enabledReadConnectors: [...new Set((input?.enabledReadConnectors ?? base.enabledReadConnectors).map(String))],
    };
    if (!AGENT_POLICIES.has(merged.memberCeiling.policy)) {
      throw new WorkstreamError('invalid_argument', `无效的权限天花板：${String(merged.memberCeiling.policy)}`);
    }
    const permission = merged.memberCeiling.permission as unknown;
    if (permission !== undefined) {
      const state = permission && typeof permission === 'object' ? permission as Record<string, unknown> : null;
      if (!state || !isAgentPermissionChoice(state.permissionMode) || typeof state.readOnly !== 'boolean') {
        throw new WorkstreamError('invalid_argument', '无效的权限天花板（permission）。');
      }
      merged.memberCeiling = { ...merged.memberCeiling, permission: { permissionMode: state.permissionMode, readOnly: state.readOnly } };
    }
    if (!Number.isSafeInteger(merged.idleDormancyMs) || merged.idleDormancyMs < 0 ||
        !Number.isSafeInteger(merged.swarmMaxTurnsWarning) || merged.swarmMaxTurnsWarning < 1) {
      throw new WorkstreamError('invalid_argument', 'idleDormancyMs / swarmMaxTurnsWarning 必须是非负整数。');
    }
    return merged;
  }

  // Repo bindings -------------------------------------------------------------------------------

  private buildRepoBinding(existing: WorkstreamRepoBinding[], input: { rootPath: string; label?: string; kind?: 'git' | 'folder'; gitState?: 'ready' | 'unborn' | 'none'; defaultBranch?: string | null }, at: string, phase: 'initial' | 'later'): WorkstreamRepoBinding {
    const rootPath = requireAbsolutePath(input.rootPath, 'rootPath');
    if (existing.some((r) => samePath(r.rootPath, rootPath))) {
      throw new WorkstreamError('duplicate', `仓库已绑定：${rootPath}`);
    }
    const label = input.label === undefined ? rootPath.split(/[\\/]/).filter(Boolean).pop() ?? 'repo' : requireText(input.label, 'label', 120);
    const kind = input.kind ?? 'git';
    const gitState = input.gitState ?? (kind === 'folder' ? 'none' : 'ready');
    if ((kind !== 'folder' && kind !== 'git') || (kind === 'folder' ? gitState !== 'none' : !['ready', 'unborn'].includes(gitState))) {
      throw new WorkstreamError('invalid_argument', '工作区类型与 Git 状态不匹配。');
    }
    const defaultBranch = kind === 'folder' ? null : input.defaultBranch == null ? 'main' : requireText(input.defaultBranch, 'defaultBranch', 200);
    const base = `repo_${slugify(label)}`;
    // Initial ids may be named in CreateWorkstreamInput.primaryRepoId. Later ids must
    // never alias a historical binding, including ones removed by older builds.
    let repoId = base;
    if (phase === 'initial') {
      for (let n = 2; existing.some((r) => r.repoId === repoId); n += 1) repoId = `${base}-${n}`;
    } else {
      repoId = `${base}_${randomUUID()}`;
    }
    return { repoId, label, rootPath, kind, gitState, defaultBranch, hostId: 'local', addedAt: at };
  }

  bindRepo(workstreamId: string, input: { rootPath: string; label?: string; kind?: 'git' | 'folder'; gitState?: 'ready' | 'unborn' | 'none'; defaultBranch?: string | null }): WorkstreamRepoBinding {
    const entry = this.writableEntry(workstreamId);
    const binding = this.buildRepoBinding(entry.state.workstream.repos, input, this.nowIso(), 'later');
    this.stage({ method: 'bindRepo', input: { workstreamId, repo: { ...binding, addedAt: Date.parse(binding.addedAt) }, at: this.now() } });
    entry.revision++;
    return this.runMutation(workstreamId, (state) => {
      state.workstream.repos.push(binding);
      state.workstream.primaryRepoId ??= binding.repoId;
      return clone(binding);
    });
  }

  /** Main-only, after native reauthorization. Keep the project and task identities. */
  relocateRepo(
    workstreamId: string, repoId: string, from: string, to: string,
    capabilities?: Pick<WorkstreamRepoBinding, 'kind' | 'gitState' | 'defaultBranch'>,
  ) {
    const repo=this.requireRepo(workstreamId,repoId);
    if(repo.rootPath!==from)throw new WorkstreamError('invalid_argument','项目绑定已变化');
    // Both fields travel in one durable updateRepo transaction.
    this.stage({ method: 'updateRepo', input: {
      workstreamId, repoId, label: repo.label, defaultBranch: repo.defaultBranch, ...capabilities,
      relocation: { from, to }, at: this.now(),
    } });
    this.runMutation(workstreamId,state=>{
      Object.assign(repo, capabilities, { rootPath: to });
      const ws=state.workstream;
      if(ws.orchestratorCwd===from)ws.orchestratorCwd=to;
      const agent=state.agents.get(ws.orchestratorAgentId);
      if(agent?.cwd===from)agent.cwd=to;
    });
  }

  updateRepo(workstreamId: string, repoId: string, patch: { label?: string; defaultBranch?: string }): WorkstreamRepoBinding {
    const repo = this.requireRepo(workstreamId, repoId);
    const label = patch.label === undefined ? undefined : requireText(patch.label, 'label', 120);
    if (repo.kind === 'folder' && patch.defaultBranch !== undefined) throw new WorkstreamError('invalid_argument', '普通文件夹没有默认分支。');
    const defaultBranch = patch.defaultBranch === undefined ? undefined : requireText(patch.defaultBranch, 'defaultBranch', 200);
    this.stage({ method: 'updateRepo', input: { workstreamId, repoId, label: label ?? repo.label, defaultBranch: defaultBranch ?? repo.defaultBranch, at: this.now() } });
    return this.runMutation(workstreamId, () => {
      if (label !== undefined) repo.label = label;
      if (defaultBranch !== undefined) repo.defaultBranch = defaultBranch;
      return clone(repo);
    });
  }

  /** Persist a fresh capability inspection before dispatch; directory contents are untouched. */
  refreshRepoCapabilities(workstreamId: string, repoId: string, capability: { kind: 'git' | 'folder'; gitState: 'ready' | 'unborn' | 'none'; defaultBranch: string | null }): WorkstreamRepoBinding {
    const repo = this.requireRepo(workstreamId, repoId);
    if (repo.kind === capability.kind && repo.gitState === capability.gitState && repo.defaultBranch === capability.defaultBranch) return clone(repo);
    this.stage({ method: 'updateRepo', input: { workstreamId, repoId, label: repo.label, ...capability, at: this.now() } });
    return this.runMutation(workstreamId, () => { Object.assign(repo, capability); return clone(repo); });
  }

  /** Unbinds a repo; the primary falls back to the first remaining repo. Agents keep their stale `repoId`. */
  unbindRepo(workstreamId: string, repoId: string): boolean {
    this.requireRepo(workstreamId, repoId);
    this.stage({ method: 'unbindRepo', input: { workstreamId, repoId, at: this.now() } });
    this.requireEntry(workstreamId).revision++;
    return this.runMutation(workstreamId, (state) => {
      const ws = state.workstream;
      ws.repos = ws.repos.filter((r) => r.repoId !== repoId);
      if (ws.primaryRepoId === repoId) ws.primaryRepoId = ws.repos[0]?.repoId ?? null;
      return true;
    });
  }

  setPrimaryRepo(workstreamId: string, repoId: string | null): void {
    if (repoId === null) this.writableEntry(workstreamId);
    else this.requireRepo(workstreamId, repoId);
    this.patchWorkstream(workstreamId, { primaryRepoId: repoId });
    this.runMutation(workstreamId, (state) => {
      state.workstream.primaryRepoId = repoId;
    });
  }

  private requireRepo(workstreamId: string, repoId: string): WorkstreamRepoBinding {
    const repo = this.writableEntry(workstreamId).state.workstream.repos.find((r) => r.repoId === repoId);
    if (!repo) throw new WorkstreamError('not_found', `仓库未绑定：${repoId}`);
    return repo;
  }

  allocateTaskNumber(id: string): number { return this.writableEntry(id).state.workstream.nextTaskNumber++; }
  // Agents --------------------------------------------------------------------------------------

  private buildAgent(
    workstreamId: string,
    id: string,
    input: Omit<NewAgentInput, 'role'> & { role: WorkstreamAgentRole },
    at: string,
  ): WorkstreamAgent {
    return {
      id,
      workstreamId,
      role: input.role,
      title: requireText(input.title, 'title', 200),
      handle: input.handle,
      status: 'idle',
      waitingOn: null,
      cliId: requireText(input.cliId, 'cliId', 64),
      model: input.model ?? null,
      effort: input.effort ?? null,
      ...(input.policyCap ? { policyCap: input.policyCap } : {}),
      readOnly: input.readOnly ?? false,
      repoId: input.repoId ?? null,
      workspaceMode: input.workspaceMode ?? 'none',
      cwd: requireAbsolutePath(input.cwd, 'cwd'),
      worktreePath: input.worktreePath ?? null,
      branch: input.branch ?? null,
      ownsBranch: input.ownsBranch ?? false,
      baseCommit: input.baseCommit ?? null,
      taskId: input.taskId ?? null,
      swarmSessionId: input.swarmSessionId ?? null,
      swarmMemberId: input.swarmMemberId ?? null,
      providerSessionId: input.providerSessionId ?? null,
      lastOutcomeUnknown: false,
      outcomeInspection: null,
      lastError: null,
      lastTurnText: null,
      turnCount: 0,
      pendingMessageCount: 0,
      hostId: 'local',
      createdAt: at,
      updatedAt: at,
    };
  }

  insertAgent(workstreamId: string, input: NewAgentInput): WorkstreamAgent {
    const entry = this.writableEntry(workstreamId);
    if ((input.role as string) === 'orchestrator') {
      throw new WorkstreamError('invalid_argument', '每个 Workstream 只有一个 Orchestrator。');
    }
    const handle = typeof input.handle === 'string' ? input.handle.trim().toLowerCase() : '';
    if (!HANDLE_RE.test(handle)) {
      throw new WorkstreamError('invalid_argument', `无效的 @handle：${String(input.handle)}`);
    }
    if ([...entry.state.agents.values()].some((a) => a.handle === handle && a.archived !== 'computer-deleted')) {
      throw new WorkstreamError('duplicate', `@${handle} 已存在。`);
    }
    if (input.repoId && !entry.state.workstream.repos.some((r) => r.repoId === input.repoId)) {
      throw new WorkstreamError('invalid_argument', `仓库未绑定：${input.repoId}`);
    }
    if (input.taskId && !this.hasTask(workstreamId, input.taskId)) {
      throw new WorkstreamError('invalid_argument', `任务不存在：${input.taskId}`);
    }
    if (input.swarmSessionId && !this.hasSwarm(workstreamId, input.swarmSessionId)) {
      throw new WorkstreamError('invalid_argument', `Swarm 不存在：${input.swarmSessionId}`);
    }
    if (input.role === 'swarm-member') throw new WorkstreamError('permission_denied', 'Swarm 成员必须通过所属团队创建。');
    const agent = this.buildAgent(workstreamId, workstreamEntityId('wsa'), { ...input, handle }, this.nowIso());
    this.insertAgentRecord(workstreamId, agent);
    return clone(agent);
  }

  /**
   * Removes an agent that never ran (rollback of a spawn whose later steps failed). Refused once the
   * agent has a provider conversation or has taken a turn.
   */
  deleteAgent(workstreamId: string, agentId: string): boolean {
    const agent = this.writableEntry(workstreamId).state.agents.get(agentId);
    if (!agent) return false;
    if (agent.role === 'orchestrator' || agent.providerSessionId || agent.turnCount > 0) {
      throw new WorkstreamError('operation_rejected', `@${agent.handle} 已经运行过，不能删除，只能归档。`);
    }
    this.stage({ method: 'discardUnstartedAgent', input: { workstreamId, agentId, at: this.now() } });
    return this.runMutation(workstreamId, (state) => state.agents.delete(agentId));
  }

  getAgent(workstreamId: string, agentId: string): WorkstreamAgent | undefined {
    const agent = this.entries.get(workstreamId)?.state?.agents.get(agentId);
    return agent ? clone(agent) : undefined;
  }

  /** Counts agents without cloning them (sidebar counters). */
  countAgents(workstreamId: string, predicate: (agent: Readonly<WorkstreamAgent>) => boolean): number {
    let count = 0;
    for (const agent of this.entries.get(workstreamId)?.state?.agents.values() ?? []) if (predicate(agent)) count += 1;
    return count;
  }

  /** The Workstream's nested Swarm ids without cloning the record. */
  nestedSwarmIds(workstreamId: string): readonly string[] {
    return [...(this.entries.get(workstreamId)?.state?.workstream.swarmSessionIds ?? [])];
  }

  listAgents(workstreamId: string, opts: { includeArchived?: boolean } = {}): WorkstreamAgent[] {
    const agents = [...(this.entries.get(workstreamId)?.state?.agents.values() ?? [])];
    return agents.filter((a) => opts.includeArchived || !a.archived).map(clone);
  }

  private requireAgent(workstreamId: string, agentId: string): WorkstreamAgent {
    const agent = this.writableEntry(workstreamId).state.agents.get(agentId);
    if (!agent) throw new WorkstreamError('not_found', `Agent 不存在：${agentId}`);
    return agent;
  }

  /** Patches runtime fields. Crash-gate and archive fields are refused here (use the dedicated methods). */
  updateAgent(workstreamId: string, agentId: string, patch: WorkstreamAgentPatch): WorkstreamAgent {
    const entry = this.writableEntry(workstreamId);
    const agent = this.requireAgent(workstreamId, agentId);
    const gated = Object.keys(patch).filter((k) => GATED_AGENT_FIELDS.has(k));
    if (gated.length > 0) {
      throw new WorkstreamError('invalid_argument', `不能直接修改受保护字段：${gated.join(', ')}`);
    }
    const unknown = Object.keys(patch).filter((k) => !ALLOWED_AGENT_PATCH_FIELDS.has(k));
    if (unknown.length > 0) {
      throw new WorkstreamError('invalid_argument', `未知的 Agent 字段：${unknown.join(', ')}`);
    }
    if (patch.waitingOn !== undefined && patch.waitingOn !== null && patch.waitingOn !== 'permission' && patch.waitingOn !== 'ask-user') {
      throw new WorkstreamError('invalid_argument', `无效的 waitingOn 状态：${String(patch.waitingOn)}`);
    }
    const activates = patch.status === 'running' || patch.status === 'pending'
      || (patch.waitingOn !== undefined && patch.waitingOn !== null);
    if (agent.archived === 'computer-deleted' && activates) {
      throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除，不能再运行。`);
    }
    if (agent.lastOutcomeUnknown && activates) {
      throw new WorkstreamError('outcome_unknown_requires_ack', `@${agent.handle} 上一轮结果未知，需先核对确认才能续做。`);
    }
    if (patch.repoId !== undefined && patch.repoId !== agent.repoId && patch.repoId !== null) {
      if (typeof patch.repoId !== 'string' || !entry.state.workstream.repos.some((r) => r.repoId === patch.repoId)) {
        throw new WorkstreamError('invalid_argument', `仓库未绑定：${String(patch.repoId)}`);
      }
    }
    if (patch.taskId !== undefined && patch.taskId !== agent.taskId && patch.taskId !== null) {
      if (typeof patch.taskId !== 'string' || !this.hasTask(workstreamId, patch.taskId)) {
        throw new WorkstreamError('invalid_argument', `任务不存在：${String(patch.taskId)}`);
      }
    }
    if (agent.role === 'orchestrator') {
      if ('cliId' in patch) patch = { ...patch, cliId: orchestratorCli(patch.cliId) };
      if ('cwd' in patch && patch.cwd !== entry.state.workstream.orchestratorCwd) {
        throw new WorkstreamError('invalid_argument', 'Orchestrator 工作目录不可更改。');
      }
    }
    const stagedPatch: Record<string, unknown> = { ...patch };
    if (patch.repoId !== undefined && patch.repoId === agent.repoId) delete stagedPatch.repoId;
    if (patch.taskId !== undefined && patch.taskId === agent.taskId) delete stagedPatch.taskId;
    this.stage({ method: 'updateAgent', input: { workstreamId, agentId, patch: stagedPatch as AgentPatch, at: this.now() } });
    const updated = this.runMutation(workstreamId, () => {
      Object.assign(agent, patch);
      agent.updatedAt = this.nowIso();
      if (agent.mesh) this.memberChanged?.(agent);
      return clone(agent);
    });
    return updated;
  }

  /** Marks a turn whose outcome is unknown (crash, or `unknown_acceptance` delivery). Sticky until acked. */
  markAgentOutcomeUnknown(workstreamId: string, agentId: string, reason: string): WorkstreamAgent {
    const agent = this.requireAgent(workstreamId, agentId);
    const first = !agent.lastOutcomeUnknown;
    this.stage({ method: 'markOutcomeUnknown', input: { workstreamId, agentId, error: reason, at: this.now() } });
    const updated = this.runMutation(workstreamId, () => {
      agent.lastOutcomeUnknown = true;
      agent.lastOutcomeUnknownAt = this.nowIso();
      agent.outcomeInspection = null;
      agent.status = 'idle';
      agent.waitingOn = null;
      agent.lastError = reason;
      agent.updatedAt = this.nowIso();
      if (agent.mesh) this.memberChanged?.(agent);
      return clone(agent);
    });
    this.appendBoardEvent(workstreamId, {
      kind: 'agent-outcome',
      from: 'host',
      to: agent.role === 'task-agent' || agent.role === 'listener' ? [agent.handle, ORCHESTRATOR_HANDLE] : [agent.handle],
      taskId: agent.taskId,
      swarmSessionId: agent.swarmSessionId,
      summary: `@${agent.handle} 本轮结果未知：${reason}`.slice(0, 8000),
    });
    if (first && (agent.role === 'task-agent' || agent.role === 'listener')) this.onStandaloneOutcomeUnknown?.(updated);
    return updated;
  }

  /**
   * Archives an agent. `keepWorkspace` maps to 'computer-kept' (revivable) vs 'computer-deleted'.
   * Never clears `lastOutcomeUnknown`: archiving and reviving cannot bypass the crash gate.
   * A running, queued or waiting agent is refused unless `force` is set; force-archiving a running
   * turn marks its outcome unknown, since nobody saw how it ended.
   */
  archiveAgent(workstreamId: string, agentId: string, opts: { keepWorkspace: boolean; force?: boolean }): WorkstreamAgent {
    const agent = this.requireAgent(workstreamId, agentId);
    if (agent.role === 'orchestrator') {
      throw new WorkstreamError('invalid_argument', 'Orchestrator 不能被归档。');
    }
    const busy = agent.status === 'running' || agent.status === 'pending' || agent.waitingOn !== null;
    if (busy && opts.force !== true) {
      const reason = { running: '执行', pending: '排队', idle: '等待审批或答复' }[agent.status];
      throw new WorkstreamError(
        'invalid_argument',
        `@${agent.handle} 仍在${reason}，请先停止或等它结束后再归档。`,
      );
    }
    const interrupted = agent.status === 'running';
    const interruptedError = '执行中被强制归档，本轮结果未知；请先核对改动再决定续做。';
    const state: WorkstreamArchiveState = opts.keepWorkspace ? 'computer-kept' : 'computer-deleted';
    if (agent.archived === 'computer-deleted' && state === 'computer-kept') {
      throw new WorkstreamError('agent_deleted', `@${agent.handle} 的工作区已删除，不能改回保留。`);
    }
    const atMs = this.now();
    const archivedAt = new Date(atMs).toISOString();
    let nextMesh: WorkstreamAgent['mesh'] | undefined;
    if (agent.mesh) {
      if (state === 'computer-deleted' && (agent.mesh.state !== 'killed' || agent.mesh.pendingWakeSeqs.length > 0 || (agent.mesh.grantRequests?.length ?? 0) > 0)) {
        nextMesh = {
          ...clone(agent.mesh), state: 'killed', pendingWakeSeqs: [],
          ...(agent.mesh.grantRequests ? { grantRequests: [] } : {}),
          killedAt: agent.mesh.killedAt ?? archivedAt,
        };
      } else if (state === 'computer-kept' && (agent.mesh.state === 'working' || agent.mesh.pendingWakeSeqs.length > 0)) {
        nextMesh = {
          ...clone(agent.mesh),
          ...(agent.mesh.state === 'working' ? { state: 'stopped' } : {}),
          pendingWakeSeqs: [],
        };
      }
    }
    this.stage({
      method: 'archiveAgent',
      input: { workstreamId, agentId, state, force: opts.force, ...(interrupted ? { error: interruptedError } : {}), at: atMs },
    });
    if (nextMesh) {
      this.stage({ method: 'updateAgent', input: { workstreamId, agentId, patch: { mesh: { ...nextMesh } }, at: atMs } });
    }
    const archived = this.runMutation(workstreamId, () => {
      agent.archived = state;
      agent.archivedAt = archivedAt;
      if (interrupted) {
        agent.lastOutcomeUnknown = true;
        agent.lastOutcomeUnknownAt = archivedAt;
        agent.lastError = interruptedError;
      }
      if (nextMesh) agent.mesh = nextMesh;
      agent.status = 'idle';
      agent.waitingOn = null;
      agent.pendingMessageCount = 0;
      // An interrupted turn or a deleted worktree invalidates any prior inspection token.
      if (interrupted || state === 'computer-deleted') agent.outcomeInspection = null;
      agent.updatedAt = archivedAt;
      if (agent.mesh) this.memberChanged?.(agent);
      return clone(agent);
    });
    if (interrupted && (agent.role === 'task-agent' || agent.role === 'listener')) this.onStandaloneOutcomeUnknown?.(archived);
    return archived;
  }

  /**
   * Pure gate for any wake (SendMessage, @mention, system retry, archive revival). While
   * `lastOutcomeUnknown` is set every intent is refused, the Orchestrator's included (I4).
   */
  checkAgentWake(workstreamId: string, agentId: string, intent: AgentWakeIntent): AgentWakeGate {
    const live = this.requireEntry(workstreamId).state.agents.get(agentId);
    if (!live) throw new WorkstreamError('not_found', `Agent 不存在：${agentId}`);
    const agent = clone(live);
    if (agent.archived === 'computer-deleted') {
      return {
        allowed: false,
        code: 'agent_deleted',
        message: `@${agent.handle} 已归档且工作区已删除，不能再唤醒。`,
        agent,
      };
    }
    if (agent.lastOutcomeUnknown) {
      let how = '请先调用 InspectAgentOutcome 核对改动并取得 ackToken，或由人在界面确认。';
      if (agent.role === 'orchestrator') how = '需由人在主对话发新消息或在界面确认后才能恢复。';
      else if (agent.outcomeInspection) how = '请携带 InspectAgentOutcome 签发的 ackToken 续做，或由人在界面确认。';
      return {
        allowed: false,
        code: 'outcome_unknown_requires_ack',
        message: `@${agent.handle} 上一轮结果未知，已拒绝本次${intent === 'revive' ? '复活' : '唤醒'}。${how}`,
        agent,
      };
    }
    return { allowed: true, agent };
  }

  /** True while the Orchestrator's own outcome is unknown: all system wakes for the Workstream pause. */
  isWakeSuspended(workstreamId: string): boolean {
    const state = this.entries.get(workstreamId)?.state;
    // A deleted or archived Workstream takes no system turns either.
    if (!state || state.workstream.status === 'archived') return true;
    return state.agents.get(state.workstream.orchestratorAgentId)?.lastOutcomeUnknown === true;
  }

  /**
   * Records a host measurement of the agent's worktree and timeline and issues a one-time `ackToken`
   * bound to it (step 1 of the Orchestrator's two-step check). A new inspection replaces the old one.
   */
  recordOutcomeInspection(workstreamId: string, agentId: string, snapshot: WorkstreamOutcomeSnapshot): WorkstreamOutcomeInspection {
    const agent = this.requireAgent(workstreamId, agentId);
    if (agent.role === 'orchestrator') {
      throw new WorkstreamError('invalid_argument', 'Orchestrator 自身的未知结果只能由人在界面确认解除，不能用 ackToken 核验。');
    }
    if (!agent.lastOutcomeUnknown) {
      throw new WorkstreamError('invalid_argument', `@${agent.handle} 的结果是已知的，无需核对。`);
    }
    if (agent.archived === 'computer-deleted') {
      throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除，无法核对。`);
    }
    if (!Number.isSafeInteger(snapshot.timelineSeq) || snapshot.timelineSeq < 0) {
      throw new WorkstreamError('invalid_argument', 'timelineSeq 必须是非负整数。');
    }
    const inspection: WorkstreamOutcomeInspection = {
      ackToken: randomBytes(24).toString('base64url'),
      inspectedAt: this.nowIso(),
      worktreeHead: snapshot.worktreeHead ?? null,
      dirtyHash: snapshot.dirtyHash ?? null,
      ...(snapshot.snapshotId !== undefined ? { snapshotId: snapshot.snapshotId } : {}),
      timelineSeq: snapshot.timelineSeq,
    };
    this.stage({ method: 'issueOutcomeInspection', input: { workstreamId, agentId, inspection: { ...inspection }, at: this.now() } });
    return this.runMutation(workstreamId, () => {
      agent.outcomeInspection = inspection;
      agent.updatedAt = inspection.inspectedAt;
      return clone(inspection);
    });
  }

  /**
   * Clears `lastOutcomeUnknown` through one of the only two legal paths: a person's UI ack, or a
   * matching one-time `ackToken` whose snapshot still equals a fresh host measurement. Any failed
   * token attempt burns the inspection, so the Orchestrator must inspect again.
   */
  acknowledgeUnknownOutcome(workstreamId: string, agentId: string, ack: OutcomeAcknowledgement): OutcomeAckResult {
    const agent = this.requireAgent(workstreamId, agentId);
    if (!agent.lastOutcomeUnknown) {
      return { ok: false, code: 'not_unknown', message: `@${agent.handle} 没有待确认的未知结果。` };
    }
    if (ack?.via !== 'person' && ack?.via !== 'ack-token') {
      throw new WorkstreamError('invalid_argument', '无效的结果确认方式。');
    }
    if (ack.via === 'ack-token') {
      if (agent.role === 'orchestrator') {
        return { ok: false, code: 'person_ack_required', message: 'Orchestrator 自身的未知结果只能由人在界面确认解除。' };
      }
      if (agent.archived === 'computer-deleted') {
        return { ok: false, code: 'agent_deleted', message: `@${agent.handle} 已归档且工作区已删除。` };
      }
      const inspection = agent.outcomeInspection;
      if (!inspection) {
        return { ok: false, code: 'not_inspected', message: `请先调用 InspectAgentOutcome 核对 @${agent.handle}。` };
      }
      let failure: OutcomeAckResult | null = null;
      if (typeof ack.ackToken !== 'string' || !tokensEqual(ack.ackToken, inspection.ackToken)) {
        failure = { ok: false, code: 'ack_token_mismatch', message: 'ackToken 不匹配；请重新核对后再试。' };
      } else if (!ack.current || !sameSnapshot(inspection, ack.current)) {
        failure = { ok: false, code: 'outcome_changed', message: `核对之后 @${agent.handle} 的工作区或时间线又有变化；请重新核对。` };
      }
      this.stage({ method: 'clearOutcomeUnknown', cleared: !failure, input: { workstreamId, agentId, at: this.now(),
        proof: { kind: 'ack-token', token: typeof ack.ackToken === 'string' ? ack.ackToken : '', current: ack.current } } });
      if (failure) {
        this.runMutation(workstreamId, () => {
          agent.outcomeInspection = null;
          agent.updatedAt = this.nowIso();
        });
        return failure;
      }
    }
    if (ack.via === 'person') this.stage({ method: 'clearOutcomeUnknown', cleared: true, input: { workstreamId, agentId, at: this.now(), proof: { kind: 'person-ui' } } });
    const updated = this.runMutation(workstreamId, () => {
      agent.lastOutcomeUnknown = false;
      agent.lastOutcomeUnknownAt = null;
      agent.outcomeInspection = null;
      agent.lastError = null;
      agent.updatedAt = this.nowIso();
      if (agent.mesh) this.memberChanged?.(agent);
      return clone(agent);
    });
    this.appendBoardEvent(workstreamId, {
      kind: 'agent-outcome',
      from: ack.via === 'person' ? 'user' : (ack.actor ?? ORCHESTRATOR_HANDLE),
      to: [agent.handle],
      taskId: agent.taskId,
      swarmSessionId: agent.swarmSessionId,
      summary: ack.via === 'person'
        ? `人已核对 @${agent.handle} 的未知结果并确认继续。`
        : `@${agent.handle} 的未知结果已经快照核验（outcome_acknowledged）。`,
    });
    return { ok: true, agent: updated };
  }

  /** Revives a 'computer-kept' agent; refused while the outcome is unknown or the workspace is gone. */
  restoreArchivedAgent(workstreamId: string, agentId: string): AgentWakeGate {
    const gate = this.checkAgentWake(workstreamId, agentId, 'revive');
    if (!gate.allowed) return gate;
    const agent = this.requireAgent(workstreamId, agentId);
    if (!agent.archived) return { allowed: true, agent: clone(agent) };
    this.stage({ method: 'restoreAgent', input: { workstreamId, agentId, at: this.now() } });
    return this.runMutation(workstreamId, () => {
      delete agent.archived;
      agent.archivedAt = null;
      agent.updatedAt = this.nowIso();
      if (agent.mesh) this.memberChanged?.(agent);
      return { allowed: true as const, agent: clone(agent) };
    });
  }

  // Nested Swarms ---------------------------------------------------------------------------------

  /** Records a nested Swarm under the Workstream (idempotent). */
  linkSwarmSession(workstreamId: string, swarmSessionId: string): void {
    const entry = this.writableEntry(workstreamId);
    const id = requireText(swarmSessionId, 'swarmSessionId', 120);
    if (entry.state.workstream.swarmSessionIds.includes(id)) return;
    if (!this.hasSwarm(workstreamId, id)) throw new WorkstreamError('not_found', `Swarm 不存在：${id}`);
    this.stage({ method: 'setSwarmBinding', input: { workstreamId, swarmId: id, binding: 'nested', at: this.now() } });
    this.runMutation(workstreamId, (state) => {
      state.workstream.swarmSessionIds.push(id);
    });
  }

  /** Synchronously unlinks (and optionally retires) a Swarm from the Workstream's nested list. */
  unlinkSwarmSession(workstreamId: string, swarmSessionId: string, binding: 'plain' | 'retired' = 'plain'): boolean {
    const entry = this.writableEntry(workstreamId);
    const id = requireText(swarmSessionId, 'swarmSessionId', 120);
    const linked = entry.state.workstream.swarmSessionIds.includes(id);
    if (binding === 'plain' && !linked) return false;
    if (!this.hasSwarm(workstreamId, id)) throw new WorkstreamError('not_found', `Swarm 不存在：${id}`);
    this.stage({ method: 'setSwarmBinding', input: { workstreamId, swarmId: id, binding, at: this.now() } });
    if (linked) {
      this.runMutation(workstreamId, (state) => {
        state.workstream.swarmSessionIds = state.workstream.swarmSessionIds.filter((s) => s !== id);
      });
    }
    return linked;
  }

  // AskUser queue storage (validated by ask-user-queue.ts) ---------------------------------------

  /** The resident (pending) cards; settled history is paged from SQLite with `askPage`. */
  listAskUserItems(workstreamId: string): AskUserQueueItem[] {
    return (this.entries.get(workstreamId)?.state?.askUserQueue ?? []).map(clone);
  }

  /** Pending cards without cloning them (sidebar counters). */
  pendingAskCount(workstreamId: string): number {
    let count = 0;
    for (const item of this.entries.get(workstreamId)?.state?.askUserQueue ?? []) if (item.status === 'pending') count += 1;
    return count;
  }

  async askPage(workstreamId: string, opts: {
    after?: { createdAt: number; id: string } | null; limit?: number; status?: string;
  } = {}, scope?: BoardScope) {
    await this.settleForRead();
    const page = await this.db.listAskUser({ workstreamId, ...opts });
    if (scope) {
      const limit = opts.limit ?? 50;
      const visible = (item: typeof page.items[number]) => scope.workstreamId === workstreamId &&
        scope.asks.has(item.id) && (!item.taskId || scope.tasks.has(item.taskId));
      const items = page.items.filter(visible);
      let next = page;
      while (scope.workstreamId === workstreamId && next.more && next.cursor && items.length <= limit) {
        next = await this.db.listAskUser({ workstreamId, status: opts.status, after: next.cursor, limit: 200 });
        items.push(...next.items.filter(visible));
      }
      page.items = items.slice(0, limit);
      page.more = items.length > limit;
      const last = page.items.at(-1);
      page.cursor = last ? { createdAt: last.createdAt, id: last.id } : opts.after ?? null;
    }
    // SAFETY: the JSON questions were validated by AskUserQueue on insertion.
    return { ...page, items: page.items.map(item => ({ ...item, createdAt: new Date(item.createdAt).toISOString(),
      answeredAt: item.answeredAt === null ? null : new Date(item.answeredAt).toISOString() } as unknown as AskUserQueueItem)) };
  }
  appendBoardEvent(workstreamId: string, input: BoardEventInput): WorkstreamBoardEvent {
    const entry = this.writableEntry(workstreamId);
    const summary = requireText(input.summary, 'summary', 8_000);
    const taskId = input.taskId ?? null;
    const swarmSessionId = input.swarmSessionId ?? null;
    if (taskId !== null && !this.hasTask(workstreamId, taskId, { includeDeleted: true })) {
      throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    }
    if (swarmSessionId !== null && !this.hasSwarm(workstreamId, swarmSessionId, { includeRetired: true })) {
      throw new WorkstreamError('not_found', `Swarm 不存在：${swarmSessionId}`);
    }
    const event = this.runMutation(workstreamId, (state) => {
      const record: WorkstreamBoardEvent = {
        ...input,
        seq: state.workstream.nextBoardSeq,
        workstreamId,
        channel: input.channel ?? 'workstream',
        taskId,
        swarmSessionId,
        refs: input.refs ?? [],
        summary,
        createdAt: this.nowIso(),
      };
      state.workstream.nextBoardSeq += 1;
      return record;
    });
    // SAFETY: a typed post is stored as the worker's JSON post column.
    this.stage({ method: 'appendBoardEvent', allocated: event.seq, input: { workstreamId, event: event as unknown as BoardInput, at: Date.parse(event.createdAt) } });
    entry.board.push(event);
    if (entry.board.length > 100) entry.board.shift();
    this.notifyChanged(workstreamId, 'board:event', String(event.seq));
    return clone(event);
  }

  listBoardEvents(id: string, opts: { since?: number; limit?: number; includeArchived?: boolean } = {}): WorkstreamBoardEvent[] {
    const events = this.requireEntry(id).board.filter(e => e.seq > (opts.since ?? 0));
    return clone(events.slice(0, opts.limit ?? events.length));
  }
  async boardPage(workstreamId: string, opts: { after?: number; before?: number; limit?: number; channel?: string }, scope?: BoardScope) {
    await this.settleForRead();
    if (!scope) {
      const page = await this.db.boardPage({ workstreamId, ...opts });
      return { ...page, events: page.events.map(domainEvent) };
    }
    // Page by visible events. A run of private rows must neither hide the next
    // public item nor turn into an empty page with a stalled cursor.
    const forward = opts.after !== undefined;
    const limit = opts.limit ?? 50;
    let cursor = opts.after ?? opts.before;
    const events: WorkstreamBoardEvent[] = [];
    while (scope.workstreamId === workstreamId) {
      const page = await this.db.boardPage({ workstreamId, channel: opts.channel, limit: 200,
        ...(forward ? { after: cursor } : { before: cursor }) });
      for (const event of forward ? page.events : page.events.reverse()) {
        if (boardVisible(scope, event)) events.push(domainEvent(event));
        if (events.length > limit) break;
      }
      if (events.length > limit || !page.more || page.cursor == null) break;
      cursor = page.cursor;
    }
    const more = events.length > limit;
    if (more) events.pop();
    const next = events.at(-1)?.seq ?? opts.after ?? opts.before ?? null;
    return { events: forward ? events : events.reverse(), more, cursor: next };
  }
}
