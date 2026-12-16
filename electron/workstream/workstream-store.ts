import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { driverCapabilities, normalizeDriverId } from '../agent-drivers/driver-capabilities.js';
import { isAgentPermissionChoice, type WorkerPolicyCap } from '../orchestration/agent-permissions.js';
import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import type { SwarmSession } from '../swarm/swarm-types.js';
import { persistedGitDeliveryConfig, readGitIntegrationRecord, readGitPendingAction, type GitIntegrationRecord } from '../agent-runtime/git-delivery-tools.js';
import { isGitDeliveryCeiling, newProjectGitDeliveryConfig, type GitDeliveryCeiling, type GitDeliveryTargetConfig } from '../agent-runtime/git-delivery-policy.js';
import {
  VersionedSnapshotRepository,
  type SnapshotPersistenceHealth,
} from '../persistence/versioned-snapshot-repository.js';
import {
  WorkstreamError,
  type AskUserQueueItem,
  type Workstream,
  type WorkstreamAgent,
  type WorkstreamAgentRole,
  type WorkstreamArchiveState,
  type WorkstreamAutonomyConfig,
  type WorkstreamBoardEvent,
  type WorkstreamIndexState,
  type WorkstreamOutcomeInspection,
  type WorkstreamOutcomeSnapshot,
  type WorkstreamPersistedState,
  type WorkstreamRepoBinding,
} from './workstream-types.js';

export const WORKSTREAMS_DIRNAME = 'workstreams';
export const WORKSTREAM_INDEX_FILENAME = 'index.json';
export const WORKSTREAM_STATE_FILENAME = 'workstream.json';
export const WORKSTREAM_BOARD_FILENAME = 'board-events.jsonl';
export const WORKSTREAM_BOARD_ARCHIVE_DIRNAME = 'board-archive';
export const WORKSTREAM_INDEX_VERSION = 1;
/** v2 (P2): Swarm sessions live in `swarms`, members are `swarm-member` agents with `mesh`, posts are board events. */
export const WORKSTREAM_STATE_VERSION = 2;
/** Events kept in the live `board-events.jsonl` before it rolls into `board-archive/`. */
export const MAX_ACTIVE_BOARD_EVENTS = 2_000;
/** Settled AskUser items kept per Workstream; pending ones are never pruned. */
const MAX_SETTLED_ASK_USER_ITEMS = 200;
export const DEFAULT_ORCHESTRATOR_CLI = 'codex';
/** CLIs that may never act as the resident Orchestrator (D6). */
export const ORCHESTRATOR_FORBIDDEN_CLIS: ReadonlySet<string> = new Set(['opencode', 'pi']);
export const UNCATEGORIZED_WORKSTREAM_TITLE = '未分类 Workstream';
export const ORCHESTRATOR_HANDLE = 'orchestrator';

const WORKSTREAM_ID_RE = /^ws_[a-z0-9]{6,32}$/;
const HANDLE_RE = /^[a-z][a-z0-9-]{0,31}$/;
const AGENT_POLICIES: ReadonlySet<AgentSessionPolicy> = new Set(['read-only', 'workspace-write', 'full-auto']);
const CRASH_OUTCOME_MESSAGE = '应用在本轮进行中退出，结果未知；请先核对改动再决定续做。';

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
  return a.worktreeHead === b.worktreeHead && a.dirtyHash === b.dirtyHash && a.timelineSeq === b.timelineSeq;
}

export interface WorkstreamMutableState {
  workstream: Workstream;
  agents: Map<string, WorkstreamAgent>;
  askUserQueue: AskUserQueueItem[];
  /** Live Swarm sessions owned by this Workstream (mutated in place by the mesh store). */
  swarms: SwarmSession[];
}

interface BoardLogState {
  count: number;
  firstSeq: number | null;
  lastSeq: number;
}

interface WorkstreamEntry {
  id: string;
  dir: string;
  repo: VersionedSnapshotRepository<WorkstreamPersistedState>;
  state: WorkstreamMutableState | null;
  board: BoardLogState;
}

export interface WorkstreamStoreOptions {
  /** Directory holding `index.json` and one folder per Workstream (`<userData>/workstreams`). */
  rootDir: () => string;
  now?: () => number;
  /** Max events in the live board log before rolling it into the archive (default 2,000). */
  maxActiveBoardEvents?: number;
}

export interface CreateWorkstreamInput {
  title: string;
  goal?: string;
  repos?: Array<{ rootPath: string; label?: string; defaultBranch?: string }>;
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
  | 'swarmSessionId'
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

const GATED_AGENT_FIELDS = new Set(['lastOutcomeUnknown', 'lastOutcomeUnknownAt', 'outcomeInspection', 'archived', 'archivedAt', 'id', 'workstreamId', 'role', 'handle', 'createdAt', 'hostId']);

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

export interface WorkstreamPersistenceHealthReport {
  index: SnapshotPersistenceHealth;
  workstreams: Record<string, SnapshotPersistenceHealth>;
}

/**
 * Workstreams metadata on the shared crash-safe snapshot kernel (core 4): `index.json` plus one
 * `<id>/workstream.json` per Workstream, each with its own generational backups so one corrupt
 * Workstream never drags down the others. A newer-version snapshot opens read-only (I4/I10).
 */
export class WorkstreamStore {
  private readonly entries = new Map<string, WorkstreamEntry>();
  private readonly indexRepo: VersionedSnapshotRepository<WorkstreamIndexState>;
  private index: Omit<WorkstreamIndexState, 'version'> = { workstreamIds: [], activeWorkstreamId: null, defaultWorkstreamId: null };
  private readonly now: () => number;
  private readonly maxActiveBoardEvents: number;
  private readonly changeListeners = new Set<(workstreamId: string, reason: string, entityId?: string) => void>();

  constructor(private readonly options: WorkstreamStoreOptions) {
    this.now = options.now ?? (() => Date.now());
    this.maxActiveBoardEvents = Math.max(1, Math.floor(options.maxActiveBoardEvents ?? MAX_ACTIVE_BOARD_EVENTS));
    this.indexRepo = new VersionedSnapshotRepository<WorkstreamIndexState>({
      resolveFile: () => join(this.rootDir(), WORKSTREAM_INDEX_FILENAME),
      version: WORKSTREAM_INDEX_VERSION,
      exportSnapshot: () => ({ version: WORKSTREAM_INDEX_VERSION, ...this.index, workstreamIds: [...this.index.workstreamIds] }),
      resetState: () => {
        this.index = { workstreamIds: [], activeWorkstreamId: null, defaultWorkstreamId: null };
      },
      backupDirName: 'index-backups',
      backupFilePrefix: 'index-',
      logPrefix: '[workstream]',
      migrationLabel: 'workstream index',
      unreadableMessage: 'Workstream index and its backups are unreadable; original files preserved',
    });
  }

  static forUserDataDir(userDataDir: () => string, options: Omit<WorkstreamStoreOptions, 'rootDir'> = {}): WorkstreamStore {
    return new WorkstreamStore({ ...options, rootDir: () => join(userDataDir(), WORKSTREAMS_DIRNAME) });
  }

  rootDir(): string {
    return this.options.rootDir();
  }

  /** Observes committed changes (state mutations, board events, task writes); used by the desktop push channel. */
  onChanged(listener: (workstreamId: string, reason: string, entityId?: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Tells observers that something of the Workstream changed (task files and the space call this too). */
  notifyChanged(workstreamId: string, reason: string, entityId?: string): void {
    for (const listener of [...this.changeListeners]) {
      try {
        listener(workstreamId, reason, entityId);
      } catch (error) {
        console.warn('[workstream] change listener failed:', error);
      }
    }
  }

  workstreamDir(workstreamId: string): string {
    if (!isWorkstreamId(workstreamId)) {
      throw new WorkstreamError('invalid_argument', `无效的 Workstream id：${String(workstreamId)}`);
    }
    return join(this.rootDir(), workstreamId);
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  // Loading & crash recovery ------------------------------------------------------------------

  /**
   * Loads the index and every Workstream. No agent process survives a restart: a `running` agent
   * becomes `idle` with a sticky `lastOutcomeUnknown`, its inspection token is dropped, and a host
   * board event records it (I4). Returns recovery notices (backup fallbacks, read-only snapshots).
   */
  load(): string[] {
    const notices: string[] = [];
    this.entries.clear();
    const indexNotice = this.indexRepo.load((parsed) => {
      this.index = {
        workstreamIds: Array.isArray(parsed.workstreamIds) ? parsed.workstreamIds.filter(isWorkstreamId) : [],
        activeWorkstreamId: isWorkstreamId(parsed.activeWorkstreamId) ? parsed.activeWorkstreamId : null,
        defaultWorkstreamId: isWorkstreamId(parsed.defaultWorkstreamId) ? parsed.defaultWorkstreamId : null,
      };
    });
    if (indexNotice) notices.push(indexNotice);

    // Adopt Workstream folders the index missed (crash between the two writes), so none goes dark.
    const ids = [...this.index.workstreamIds];
    for (const name of this.listWorkstreamDirs()) {
      if (!ids.includes(name)) ids.push(name);
    }
    for (const id of ids) {
      const entry = this.openEntry(id);
      const notice = entry.repo.load((parsed) => {
        entry.state = this.hydrateState(id, parsed);
      }, { readOnly: this.indexRepo.isReadOnly() });
      if (notice) notices.push(notice);
      if (!entry.state && !entry.repo.isReadOnly()) {
        console.warn(`[workstream] ${id} has no readable workstream.json; skipped`);
        continue;
      }
      this.entries.set(id, entry);
      entry.board = this.scanBoardLog(entry);
    }

    const indexChanged = ids.some((id) => this.entries.has(id) && !this.index.workstreamIds.includes(id)) ||
      this.index.workstreamIds.some((id) => !this.entries.has(id));
    if (!this.indexRepo.isReadOnly()) {
      if (indexChanged) {
        this.indexRepo.runMutation(() => {
          this.index.workstreamIds = ids.filter((id) => this.entries.has(id));
          if (this.index.activeWorkstreamId && !this.entries.has(this.index.activeWorkstreamId)) this.index.activeWorkstreamId = null;
          if (this.index.defaultWorkstreamId && !this.entries.has(this.index.defaultWorkstreamId)) this.index.defaultWorkstreamId = null;
          this.indexRepo.persist();
        });
      }
      for (const entry of this.entries.values()) {
        if (entry.state && !entry.repo.isReadOnly()) this.recoverAfterRestart(entry);
      }
    }
    return notices;
  }

  private listWorkstreamDirs(): string[] {
    try {
      return readdirSync(this.rootDir(), { withFileTypes: true })
        .filter((d) => d.isDirectory() && isWorkstreamId(d.name) &&
          (existsSync(join(this.rootDir(), d.name, WORKSTREAM_STATE_FILENAME)) ||
           existsSync(join(this.rootDir(), d.name, `${WORKSTREAM_STATE_FILENAME}.bak`)) ||
           existsSync(join(this.rootDir(), d.name, 'workstream-backups'))))
        .map((d) => d.name)
        .sort();
    } catch {
      return [];
    }
  }

  private openEntry(id: string): WorkstreamEntry {
    const dir = this.workstreamDir(id);
    const entry: WorkstreamEntry = {
      id,
      dir,
      state: null,
      board: { count: 0, firstSeq: null, lastSeq: 0 },
      repo: null as unknown as VersionedSnapshotRepository<WorkstreamPersistedState>,
    };
    entry.repo = new VersionedSnapshotRepository<WorkstreamPersistedState>({
      resolveFile: () => join(dir, WORKSTREAM_STATE_FILENAME),
      version: WORKSTREAM_STATE_VERSION,
      // v1 → v2 only adds the optional `swarms` list (Swarm members and posts join existing records).
      migrations: { 1: (state) => ({ ...state, swarms: Array.isArray(state.swarms) ? state.swarms : [] }) },
      exportSnapshot: () => this.exportState(entry),
      resetState: () => {
        entry.state = null;
      },
      backupDirName: 'workstream-backups',
      backupFilePrefix: 'workstream-',
      logPrefix: `[workstream ${id}]`,
      migrationLabel: 'workstream state',
      unreadableMessage: `Workstream ${id} snapshot and its backups are unreadable; original files preserved`,
    });
    return entry;
  }

  private hydrateState(id: string, parsed: Partial<WorkstreamPersistedState>): WorkstreamMutableState {
    const workstream = parsed.workstream;
    if (!workstream || typeof workstream !== 'object' || workstream.id !== id) {
      throw new Error(`workstream.json does not describe ${id}`);
    }
    const agents = new Map<string, WorkstreamAgent>();
    for (const agent of Array.isArray(parsed.agents) ? parsed.agents : []) {
      if (!agent || typeof agent.id !== 'string') continue;
      // Retired field of older snapshots (v1 blind-review author tracking): dropped on load.
      delete (agent as WorkstreamAgent & { authorCliHistory?: unknown }).authorCliHistory;
      if (agent.gitPendingAction !== undefined) agent.gitPendingAction = readGitPendingAction(agent.gitPendingAction);
      agents.set(agent.id, agent);
    }
    return {
      workstream: {
        ...workstream,
        isDefault: workstream.isDefault === true,
        repos: Array.isArray(workstream.repos) ? workstream.repos : [],
        swarmSessionIds: Array.isArray(workstream.swarmSessionIds) ? workstream.swarmSessionIds : [],
        autonomy: { ...defaultWorkstreamAutonomy(), ...(workstream.autonomy ?? {}) },
        // A Workstream saved before D7.1 has no config: it stays absent (keep-changes), never upgraded.
        ...(workstream.gitDeliveryConfig !== undefined ? { gitDeliveryConfig: persistedGitDeliveryConfig(workstream.gitDeliveryConfig) } : {}),
        ...(workstream.gitDeliveryGoal !== undefined ? { gitDeliveryGoal: isGitDeliveryCeiling(workstream.gitDeliveryGoal) ? workstream.gitDeliveryGoal : null } : {}),
        ...(workstream.gitIntegration !== undefined ? { gitIntegration: readGitIntegrationRecord(workstream.gitIntegration) } : {}),
      },
      agents,
      // Older snapshots may carry an (always empty) W4 `automations` array; it is ignored.
      askUserQueue: Array.isArray(parsed.askUserQueue) ? parsed.askUserQueue : [],
      swarms: Array.isArray(parsed.swarms) ? parsed.swarms.filter((s) => s && typeof s.id === 'string') : [],
    };
  }

  private exportState(entry: WorkstreamEntry): WorkstreamPersistedState {
    const state = entry.state;
    if (!state) throw new Error(`Workstream ${entry.id} has no state to export`);
    return {
      version: WORKSTREAM_STATE_VERSION,
      workstream: state.workstream,
      agents: [...state.agents.values()],
      askUserQueue: state.askUserQueue,
      swarms: state.swarms,
    };
  }

  private recoverAfterRestart(entry: WorkstreamEntry): void {
    const state = entry.state!;
    const at = this.nowIso();
    const crashed: WorkstreamAgent[] = [];
    let anyChanged = false;
    entry.repo.runMutation(() => {
      // Seq numbers already on disk in the append-only log win over a lagging snapshot.
      if (state.workstream.nextBoardSeq <= entry.board.lastSeq) {
        state.workstream.nextBoardSeq = entry.board.lastSeq + 1;
        anyChanged = true;
      }
      for (const agent of state.agents.values()) {
        let changed = false;
        if (agent.status === 'running') {
          agent.lastOutcomeUnknown = true;
          agent.lastOutcomeUnknownAt = at;
          agent.lastError = CRASH_OUTCOME_MESSAGE;
          crashed.push(agent);
          changed = true;
        }
        if (agent.status !== 'idle') {
          agent.status = 'idle';
          changed = true;
        }
        if (agent.waitingOn !== null) {
          agent.waitingOn = null;
          changed = true;
        }
        if (agent.pendingMessageCount !== 0) {
          // The in-memory delivery queue does not survive a restart.
          agent.pendingMessageCount = 0;
          changed = true;
        }
        if (agent.outcomeInspection) {
          // Inspection tokens are bound to a live host measurement and never outlive the process.
          agent.outcomeInspection = null;
          changed = true;
        }
        if (changed) {
          agent.updatedAt = at;
          anyChanged = true;
        }
      }
      if (anyChanged) entry.repo.persist();
    });
    // A clean cold start writes nothing; a recovery is durable before its board events are logged.
    if (!anyChanged) return;
    entry.repo.flushSync();
    for (const agent of crashed) {
      this.appendBoardEvent(entry.id, {
        kind: 'agent-outcome',
        from: 'host',
        to: [agent.handle],
        taskId: agent.taskId,
        swarmSessionId: agent.swarmSessionId,
        summary: `@${agent.handle} 在应用退出时仍在执行，本轮结果未知；需核对改动后才能续做。`,
      });
    }
  }

  // Persistence plumbing ------------------------------------------------------------------------

  isReadOnly(): boolean {
    return this.indexRepo.isReadOnly();
  }

  isWorkstreamReadOnly(workstreamId: string): boolean {
    const entry = this.entries.get(workstreamId);
    return this.isReadOnly() || !entry || entry.repo.isReadOnly();
  }

  getPersistenceHealth(): WorkstreamPersistenceHealthReport {
    const workstreams: Record<string, SnapshotPersistenceHealth> = {};
    for (const entry of this.entries.values()) workstreams[entry.id] = entry.repo.getPersistenceHealth();
    return { index: this.indexRepo.getPersistenceHealth(), workstreams };
  }

  private requireEntry(workstreamId: string): WorkstreamEntry & { state: WorkstreamMutableState } {
    const entry = this.entries.get(workstreamId);
    if (!entry || !entry.state) {
      throw new WorkstreamError('not_found', `Workstream 不存在：${workstreamId}`);
    }
    return entry as WorkstreamEntry & { state: WorkstreamMutableState };
  }

  private assertIndexWritable(): void {
    if (this.indexRepo.isReadOnly()) {
      throw new WorkstreamError('state_read_only', 'Workstream 索引为只读（快照来自更新版本或无法读取），不能修改。');
    }
  }

  private writableEntry(workstreamId: string): WorkstreamEntry & { state: WorkstreamMutableState } {
    this.assertIndexWritable();
    const entry = this.entries.get(workstreamId);
    if (entry && entry.repo.isReadOnly()) {
      throw new WorkstreamError('state_read_only', `Workstream ${workstreamId} 为只读（快照来自更新版本或无法读取），不能修改。`);
    }
    return this.requireEntry(workstreamId);
  }

  /** Throws `state_read_only` unless the Workstream accepts writes. */
  assertWritable(workstreamId: string): void {
    this.writableEntry(workstreamId);
  }

  /**
   * Runs a synchronous batch of edits to one Workstream's live state and schedules one snapshot
   * write. Validate before mutating: there is no rollback on throw.
   */
  runMutation<T>(workstreamId: string, fn: (state: WorkstreamMutableState) => T): T {
    const entry = this.writableEntry(workstreamId);
    return entry.repo.runMutation(() => {
      const result = fn(entry.state);
      entry.state.workstream.updatedAt = this.nowIso();
      entry.repo.persist();
      this.notifyChanged(workstreamId, 'state');
      return result;
    });
  }

  /**
   * The live state of one Workstream for the mesh store, which mutates Swarm records in place (only
   * inside `runMutation`). Null for an unknown Workstream; read-only ones must not be mutated.
   */
  liveState(workstreamId: string): WorkstreamMutableState | null {
    return this.entries.get(workstreamId)?.state ?? null;
  }

  /** Inserts a fully formed agent record (a Swarm member keeps its own id); the handle must be free. */
  insertAgentRecord(workstreamId: string, agent: WorkstreamAgent): void {
    const entry = this.writableEntry(workstreamId);
    if (entry.state.agents.has(agent.id)) throw new WorkstreamError('duplicate', `Agent 已存在：${agent.id}`);
    if (!HANDLE_RE.test(agent.handle) || [...entry.state.agents.values()].some((a) => a.handle === agent.handle && a.archived !== 'computer-deleted')) {
      throw new WorkstreamError('duplicate', `@${agent.handle} 已存在或无效。`);
    }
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

  /** Synchronously commits one Workstream snapshot (used before crash-sensitive side effects). */
  flushWorkstreamSync(workstreamId: string): void {
    this.writableEntry(workstreamId).repo.flushSync();
  }

  /** Durably commits one Workstream snapshot; throws when it cannot (callers refuse the side effect). */
  async flushWorkstreamDurable(workstreamId: string): Promise<void> {
    await this.writableEntry(workstreamId).repo.flushDurable();
  }

  /** Updates the D7.1 delivery fields of a Workstream (validated by the caller). */
  updateWorkstreamGit(workstreamId: string, patch: WorkstreamGitPatch): Workstream {
    return this.runMutation(workstreamId, (state) => {
      const ws = state.workstream;
      if ('gitDeliveryConfig' in patch) ws.gitDeliveryConfig = patch.gitDeliveryConfig ? clone(patch.gitDeliveryConfig) : null;
      if ('gitDeliveryGoal' in patch) ws.gitDeliveryGoal = patch.gitDeliveryGoal ?? null;
      if ('gitIntegration' in patch) ws.gitIntegration = patch.gitIntegration ? clone(patch.gitIntegration) : null;
      return clone(ws);
    });
  }

  async flushDurable(): Promise<void> {
    if (!this.indexRepo.isReadOnly()) await this.indexRepo.flushDurable();
    for (const entry of this.entries.values()) {
      if (!entry.repo.isReadOnly()) await entry.repo.flushDurable();
    }
  }

  close(): void {
    if (!this.indexRepo.isReadOnly()) this.indexRepo.close();
    for (const entry of this.entries.values()) {
      if (!entry.repo.isReadOnly() && entry.state) entry.repo.close();
    }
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
    this.indexRepo.runMutation(() => {
      this.index.activeWorkstreamId = workstreamId;
      this.indexRepo.persist();
    });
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
    const orchestratorCwd = input.orchestratorCwd !== undefined
      ? requireAbsolutePath(input.orchestratorCwd, 'orchestratorCwd')
      : primaryRoot ?? null;
    if (!orchestratorCwd) {
      throw new WorkstreamError('invalid_argument', '未绑定仓库时必须提供 orchestratorCwd。');
    }

    let id = workstreamEntityId('ws');
    while (this.entries.has(id) || existsSync(join(this.rootDir(), id))) id = workstreamEntityId('ws');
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

    const entry = this.openEntry(id);
    entry.state = { workstream, agents: new Map([[orchestrator.id, orchestrator]]), askUserQueue: [], swarms: [] };
    // Publish the Workstream file before the index entry; a crash in between is adopted on load.
    mkdirSync(entry.dir, { recursive: true });
    entry.repo.flushSync();
    this.entries.set(id, entry);
    this.indexRepo.runMutation(() => {
      this.index.workstreamIds.push(id);
      if (workstream.isDefault && !this.index.defaultWorkstreamId) this.index.defaultWorkstreamId = id;
      if (!this.index.activeWorkstreamId) this.index.activeWorkstreamId = id;
      this.indexRepo.persist();
    });
    this.indexRepo.flushSync();
    this.notifyChanged(id, 'workstream:created');
    return clone(workstream);
  }

  /** The first non-archived Workstream in index order other than `excludeId`, or null. */
  nextActiveWorkstreamId(excludeId?: string): string | null {
    for (const id of this.index.workstreamIds) {
      if (id === excludeId) continue;
      const state = this.entries.get(id)?.state;
      if (state && state.workstream.status !== 'archived') return id;
    }
    return null;
  }

  /**
   * Removes a Workstream from the index and deletes `<root>/<id>` (its state, board, tasks and
   * Shared File Space). The caller stops every writer first; repositories and worktrees are never
   * touched here. The default Workstream cannot be removed.
   */
  async removeWorkstream(workstreamId: string): Promise<{ activeWorkstreamId: string | null }> {
    const entry = this.writableEntry(workstreamId);
    if (entry.state.workstream.isDefault || this.index.defaultWorkstreamId === workstreamId) {
      throw new WorkstreamError('operation_rejected', `「${entry.state.workstream.title}」是默认 Workstream，不能删除。`, { reason: 'default_workstream' });
    }
    await entry.repo.discard();
    this.entries.delete(workstreamId);
    // Rename first: load() adopts any folder named like a Workstream id, so a crash before the index
    // write must not leave one behind. A tombstone name is never adopted and is removed right after.
    const tombstone = `${entry.dir}.deleted-${this.now()}`;
    let doomed = entry.dir;
    if (existsSync(entry.dir)) {
      try {
        renameSync(entry.dir, tombstone);
        doomed = tombstone;
      } catch (error) {
        console.warn(`[workstream] could not rename ${entry.dir} before deletion:`, error);
      }
    }
    this.indexRepo.runMutation(() => {
      this.index.workstreamIds = this.index.workstreamIds.filter((id) => id !== workstreamId);
      if (this.index.activeWorkstreamId === workstreamId) this.index.activeWorkstreamId = this.nextActiveWorkstreamId(workstreamId);
      this.indexRepo.persist();
    });
    this.indexRepo.flushSync();
    rmSync(doomed, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    this.notifyChanged(workstreamId, 'workstream:deleted');
    return { activeWorkstreamId: this.index.activeWorkstreamId };
  }

  private findDefaultWorkstream(): WorkstreamMutableState | undefined {
    const indexed = this.index.defaultWorkstreamId ? this.entries.get(this.index.defaultWorkstreamId)?.state : undefined;
    return indexed ?? [...this.entries.values()].find((e) => e.state?.workstream.isDefault)?.state ?? undefined;
  }

  /** Returns the built-in 「未分类 Workstream」, creating it once (D1 strong binding). */
  ensureUncategorizedWorkstream(input: { orchestratorCwd: string; cliId?: string }): Workstream {
    const existing = this.findDefaultWorkstream();
    if (existing) {
      if (this.index.defaultWorkstreamId !== existing.workstream.id && !this.indexRepo.isReadOnly()) {
        this.indexRepo.runMutation(() => {
          this.index.defaultWorkstreamId = existing.workstream.id;
          this.indexRepo.persist();
        });
      }
      return clone(existing.workstream);
    }
    return this.createWorkstream({
      title: UNCATEGORIZED_WORKSTREAM_TITLE,
      goal: '',
      orchestratorCwd: input.orchestratorCwd,
      cliId: input.cliId,
      isDefault: true,
    });
  }

  updateWorkstream(workstreamId: string, patch: { title?: string; goal?: string; status?: Workstream['status']; autonomy?: Partial<WorkstreamAutonomyConfig> }): Workstream {
    const title = patch.title !== undefined ? requireText(patch.title, 'title', 200) : undefined;
    if (patch.status !== undefined && !['active', 'paused', 'archived'].includes(patch.status)) {
      throw new WorkstreamError('invalid_argument', `无效的 Workstream 状态：${String(patch.status)}`);
    }
    const autonomy = patch.autonomy ? this.normalizeAutonomy({ ...this.requireEntry(workstreamId).state.workstream.autonomy, ...patch.autonomy }) : undefined;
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

  private buildRepoBinding(existing: WorkstreamRepoBinding[], input: { rootPath: string; label?: string; defaultBranch?: string }, at: string, phase: 'initial' | 'later'): WorkstreamRepoBinding {
    const rootPath = requireAbsolutePath(input.rootPath, 'rootPath');
    if (existing.some((r) => samePath(r.rootPath, rootPath))) {
      throw new WorkstreamError('duplicate', `仓库已绑定：${rootPath}`);
    }
    const label = input.label !== undefined ? requireText(input.label, 'label', 120) : rootPath.split(/[\\/]/).filter(Boolean).pop() ?? 'repo';
    const defaultBranch = input.defaultBranch !== undefined ? requireText(input.defaultBranch, 'defaultBranch', 200) : 'main';
    const base = `repo_${slugify(label)}`;
    // Initial ids may be named in CreateWorkstreamInput.primaryRepoId. Later ids must
    // never alias a historical binding, including ones removed by older builds.
    let repoId = base;
    if (phase === 'initial') {
      for (let n = 2; existing.some((r) => r.repoId === repoId); n += 1) repoId = `${base}-${n}`;
    } else {
      repoId = `${base}_${randomUUID()}`;
    }
    return { repoId, label, rootPath, defaultBranch, hostId: 'local', addedAt: at };
  }

  bindRepo(workstreamId: string, input: { rootPath: string; label?: string; defaultBranch?: string }): WorkstreamRepoBinding {
    const entry = this.writableEntry(workstreamId);
    const binding = this.buildRepoBinding(entry.state.workstream.repos, input, this.nowIso(), 'later');
    return this.runMutation(workstreamId, (state) => {
      state.workstream.repos.push(binding);
      state.workstream.primaryRepoId ??= binding.repoId;
      return clone(binding);
    });
  }

  updateRepo(workstreamId: string, repoId: string, patch: { label?: string; defaultBranch?: string }): WorkstreamRepoBinding {
    const repo = this.requireRepo(workstreamId, repoId);
    const label = patch.label !== undefined ? requireText(patch.label, 'label', 120) : undefined;
    const defaultBranch = patch.defaultBranch !== undefined ? requireText(patch.defaultBranch, 'defaultBranch', 200) : undefined;
    return this.runMutation(workstreamId, () => {
      if (label !== undefined) repo.label = label;
      if (defaultBranch !== undefined) repo.defaultBranch = defaultBranch;
      return clone(repo);
    });
  }

  /** Unbinds a repo; the primary falls back to the first remaining repo. Agents keep their stale `repoId`. */
  unbindRepo(workstreamId: string, repoId: string): boolean {
    this.requireRepo(workstreamId, repoId);
    return this.runMutation(workstreamId, (state) => {
      const ws = state.workstream;
      ws.repos = ws.repos.filter((r) => r.repoId !== repoId);
      if (ws.primaryRepoId === repoId) ws.primaryRepoId = ws.repos[0]?.repoId ?? null;
      return true;
    });
  }

  setPrimaryRepo(workstreamId: string, repoId: string | null): void {
    if (repoId !== null) this.requireRepo(workstreamId, repoId);
    else this.writableEntry(workstreamId);
    this.runMutation(workstreamId, (state) => {
      state.workstream.primaryRepoId = repoId;
    });
  }

  private requireRepo(workstreamId: string, repoId: string): WorkstreamRepoBinding {
    const repo = this.writableEntry(workstreamId).state.workstream.repos.find((r) => r.repoId === repoId);
    if (!repo) throw new WorkstreamError('not_found', `仓库未绑定：${repoId}`);
    return repo;
  }

  // Monotonic counters --------------------------------------------------------------------------

  /**
   * Reserves the next task number and commits it synchronously, so a crash can never hand the same
   * number out twice. `isTaken` lets the task store skip numbers whose folder already exists.
   */
  allocateTaskNumber(workstreamId: string, isTaken: (n: number) => boolean = () => false): number {
    const number = this.runMutation(workstreamId, (state) => {
      let n = state.workstream.nextTaskNumber;
      while (isTaken(n)) n += 1;
      state.workstream.nextTaskNumber = n + 1;
      return n;
    });
    this.flushWorkstreamSync(workstreamId);
    return number;
  }

  /** Raises `nextTaskNumber` to at least `minNext` (used after scanning task folders on load). */
  ensureTaskNumberAtLeast(workstreamId: string, minNext: number): void {
    const entry = this.requireEntry(workstreamId);
    if (entry.state.workstream.nextTaskNumber >= minNext || this.isWorkstreamReadOnly(workstreamId)) return;
    this.runMutation(workstreamId, (state) => {
      state.workstream.nextTaskNumber = minNext;
    });
  }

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
    const agent = this.buildAgent(workstreamId, workstreamEntityId('wsa'), { ...input, handle }, this.nowIso());
    return this.runMutation(workstreamId, (state) => {
      state.agents.set(agent.id, agent);
      return clone(agent);
    });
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
    return this.runMutation(workstreamId, (state) => state.agents.delete(agentId));
  }

  getAgent(workstreamId: string, agentId: string): WorkstreamAgent | undefined {
    const agent = this.entries.get(workstreamId)?.state?.agents.get(agentId);
    return agent ? clone(agent) : undefined;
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
    const agent = this.requireAgent(workstreamId, agentId);
    const gated = Object.keys(patch).filter((k) => GATED_AGENT_FIELDS.has(k));
    if (gated.length > 0) {
      throw new WorkstreamError('invalid_argument', `不能直接修改受保护字段：${gated.join(', ')}`);
    }
    if (agent.archived === 'computer-deleted' && (patch.status === 'running' || patch.status === 'pending')) {
      throw new WorkstreamError('agent_deleted', `@${agent.handle} 已归档且工作区已删除，不能再运行。`);
    }
    if (agent.lastOutcomeUnknown && (patch.status === 'running' || patch.status === 'pending')) {
      throw new WorkstreamError('outcome_unknown_requires_ack', `@${agent.handle} 上一轮结果未知，需先核对确认才能续做。`);
    }
    if (agent.role === 'orchestrator') {
      if ('cliId' in patch) patch = { ...patch, cliId: orchestratorCli(patch.cliId) };
      if ('cwd' in patch && patch.cwd !== this.requireEntry(workstreamId).state.workstream.orchestratorCwd) {
        throw new WorkstreamError('invalid_argument', 'Orchestrator 工作目录不可更改。');
      }
    }
    const updated = this.runMutation(workstreamId, () => {
      Object.assign(agent, patch);
      agent.updatedAt = this.nowIso();
      return clone(agent);
    });
    if (patch.status === 'running') this.flushWorkstreamSync(workstreamId);
    return updated;
  }

  /** Marks a turn whose outcome is unknown (crash, or `unknown_acceptance` delivery). Sticky until acked. */
  markAgentOutcomeUnknown(workstreamId: string, agentId: string, reason: string): WorkstreamAgent {
    const agent = this.requireAgent(workstreamId, agentId);
    const updated = this.runMutation(workstreamId, () => {
      agent.lastOutcomeUnknown = true;
      agent.lastOutcomeUnknownAt = this.nowIso();
      agent.outcomeInspection = null;
      agent.status = 'idle';
      agent.waitingOn = null;
      agent.lastError = reason;
      agent.updatedAt = this.nowIso();
      return clone(agent);
    });
    this.flushWorkstreamSync(workstreamId);
    this.appendBoardEvent(workstreamId, {
      kind: 'agent-outcome',
      from: 'host',
      to: [agent.handle],
      taskId: agent.taskId,
      swarmSessionId: agent.swarmSessionId,
      summary: `@${agent.handle} 本轮结果未知：${reason}`,
    });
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
      throw new WorkstreamError(
        'invalid_argument',
        `@${agent.handle} 仍在${agent.status === 'running' ? '执行' : agent.status === 'pending' ? '排队' : '等待审批或答复'}，请先停止或等它结束后再归档。`,
      );
    }
    const interrupted = agent.status === 'running';
    const state: WorkstreamArchiveState = opts.keepWorkspace ? 'computer-kept' : 'computer-deleted';
    if (agent.archived === 'computer-deleted' && state === 'computer-kept') {
      throw new WorkstreamError('agent_deleted', `@${agent.handle} 的工作区已删除，不能改回保留。`);
    }
    return this.runMutation(workstreamId, () => {
      agent.archived = state;
      agent.archivedAt = this.nowIso();
      if (interrupted) {
        agent.lastOutcomeUnknown = true;
        agent.lastOutcomeUnknownAt = this.nowIso();
        agent.lastError = '执行中被强制归档，本轮结果未知；请先核对改动再决定续做。';
      }
      agent.status = 'idle';
      agent.waitingOn = null;
      agent.pendingMessageCount = 0;
      // The inspection is bound to the worktree; once it is gone the token can no longer match.
      if (state === 'computer-deleted') agent.outcomeInspection = null;
      agent.updatedAt = agent.archivedAt;
      return clone(agent);
    });
  }

  /**
   * Pure gate for any wake (SendMessage, @mention, system retry, archive revival). While
   * `lastOutcomeUnknown` is set every intent is refused, the Orchestrator's included (§5.1).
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
      const how = agent.role === 'orchestrator'
        ? '需由人在主对话发新消息或在界面确认后才能恢复。'
        : agent.outcomeInspection
        ? '请携带 InspectAgentOutcome 签发的 ackToken 续做，或由人在界面确认。'
        : '请先调用 InspectAgentOutcome 核对改动并取得 ackToken，或由人在界面确认。';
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
      timelineSeq: snapshot.timelineSeq,
    };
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
      const failure: OutcomeAckResult | null =
        typeof ack.ackToken !== 'string' || !tokensEqual(ack.ackToken, inspection.ackToken)
          ? { ok: false, code: 'ack_token_mismatch', message: 'ackToken 不匹配；请重新核对后再试。' }
          : !ack.current || !sameSnapshot(inspection, ack.current)
            ? { ok: false, code: 'outcome_changed', message: `核对之后 @${agent.handle} 的工作区或时间线又有变化；请重新核对。` }
            : null;
      if (failure) {
        this.runMutation(workstreamId, () => {
          agent.outcomeInspection = null;
          agent.updatedAt = this.nowIso();
        });
        return failure;
      }
    }
    const updated = this.runMutation(workstreamId, () => {
      agent.lastOutcomeUnknown = false;
      agent.lastOutcomeUnknownAt = null;
      agent.outcomeInspection = null;
      agent.lastError = null;
      agent.updatedAt = this.nowIso();
      return clone(agent);
    });
    this.flushWorkstreamSync(workstreamId);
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
    return this.runMutation(workstreamId, () => {
      delete agent.archived;
      agent.archivedAt = null;
      agent.updatedAt = this.nowIso();
      return { allowed: true as const, agent: clone(agent) };
    });
  }

  // Nested Swarms ---------------------------------------------------------------------------------

  /** Records a nested Swarm under the Workstream (idempotent). */
  linkSwarmSession(workstreamId: string, swarmSessionId: string): void {
    const id = requireText(swarmSessionId, 'swarmSessionId', 120);
    if (this.requireEntry(workstreamId).state.workstream.swarmSessionIds.includes(id)) return;
    this.runMutation(workstreamId, (state) => {
      state.workstream.swarmSessionIds.push(id);
    });
  }

  // AskUser queue storage (validated by ask-user-queue.ts) ---------------------------------------

  listAskUserItems(workstreamId: string): AskUserQueueItem[] {
    return (this.entries.get(workstreamId)?.state?.askUserQueue ?? []).map(clone);
  }

  /** Drops the oldest settled AskUser items beyond the retention cap; call inside `runMutation`. */
  pruneAskUserQueue(state: WorkstreamMutableState): void {
    const settled = state.askUserQueue.filter((i) => i.status !== 'pending');
    const excess = settled.length - MAX_SETTLED_ASK_USER_ITEMS;
    if (excess <= 0) return;
    const drop = new Set(settled.slice(0, excess).map((i) => i.id));
    state.askUserQueue = state.askUserQueue.filter((i) => !drop.has(i.id));
  }

  // Board event log -----------------------------------------------------------------------------

  private boardFile(entry: WorkstreamEntry): string {
    return join(entry.dir, WORKSTREAM_BOARD_FILENAME);
  }

  private boardArchiveDir(entry: WorkstreamEntry): string {
    return join(entry.dir, WORKSTREAM_BOARD_ARCHIVE_DIRNAME);
  }

  private static parseBoardLines(raw: string): WorkstreamBoardEvent[] {
    const events: WorkstreamBoardEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as WorkstreamBoardEvent;
        if (Number.isSafeInteger(event?.seq)) events.push(event);
      } catch {
        // A torn final line from a crash mid-append is skipped, never fatal.
      }
    }
    return events;
  }

  private scanBoardLog(entry: WorkstreamEntry): BoardLogState {
    let raw = '';
    try {
      raw = readFileSync(this.boardFile(entry), 'utf8');
    } catch {
      // No live log yet.
    }
    const events = WorkstreamStore.parseBoardLines(raw);
    let lastSeq = events.reduce((max, e) => Math.max(max, e.seq), 0);
    for (const name of this.listBoardArchives(entry)) {
      const match = /^board-events-\d+-(\d+)\.jsonl$/.exec(name);
      if (match) lastSeq = Math.max(lastSeq, Number(match[1]));
    }
    if (raw && !raw.endsWith('\n') && !entry.repo.isReadOnly() && !this.indexRepo.isReadOnly()) {
      this.appendRaw(this.boardFile(entry), '\n');
    }
    return { count: events.length, firstSeq: events[0]?.seq ?? null, lastSeq };
  }

  private listBoardArchives(entry: WorkstreamEntry): string[] {
    try {
      return readdirSync(this.boardArchiveDir(entry)).filter((n) => n.endsWith('.jsonl')).sort();
    } catch {
      return [];
    }
  }

  private appendRaw(file: string, text: string): void {
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /** Appends one event with the next board seq (durable, fsync'd); rolls the live log at the cap. */
  appendBoardEvent(workstreamId: string, input: BoardEventInput): WorkstreamBoardEvent {
    const entry = this.writableEntry(workstreamId);
    const summary = requireText(input.summary, 'summary', 8_000);
    const event = this.runMutation(workstreamId, (state) => {
      const record: WorkstreamBoardEvent = {
        ...input,
        seq: state.workstream.nextBoardSeq,
        workstreamId,
        channel: input.channel ?? 'workstream',
        taskId: input.taskId ?? null,
        swarmSessionId: input.swarmSessionId ?? null,
        refs: input.refs ?? [],
        summary,
        createdAt: this.nowIso(),
      };
      state.workstream.nextBoardSeq += 1;
      return record;
    });
    mkdirSync(entry.dir, { recursive: true });
    if (entry.board.count >= this.maxActiveBoardEvents && entry.board.firstSeq !== null) {
      const archiveDir = this.boardArchiveDir(entry);
      mkdirSync(archiveDir, { recursive: true });
      const pad = (n: number) => String(n).padStart(10, '0');
      renameSync(this.boardFile(entry), join(archiveDir, `board-events-${pad(entry.board.firstSeq)}-${pad(entry.board.lastSeq)}.jsonl`));
      entry.board = { count: 0, firstSeq: null, lastSeq: entry.board.lastSeq };
    }
    this.appendRaw(this.boardFile(entry), `${JSON.stringify(event)}\n`);
    entry.board.count += 1;
    entry.board.firstSeq ??= event.seq;
    entry.board.lastSeq = event.seq;
    this.notifyChanged(workstreamId, 'board:event', String(event.seq));
    return clone(event);
  }

  /** Events with `seq > since`, oldest first; reads archives only when the range reaches into them. */
  listBoardEvents(workstreamId: string, opts: { since?: number; limit?: number; includeArchived?: boolean } = {}): WorkstreamBoardEvent[] {
    const entry = this.requireEntry(workstreamId);
    const since = opts.since ?? 0;
    const events: WorkstreamBoardEvent[] = [];
    const needArchives = opts.includeArchived || (entry.board.firstSeq !== null ? since + 1 < entry.board.firstSeq : true);
    if (needArchives) {
      for (const name of this.listBoardArchives(entry)) {
        events.push(...WorkstreamStore.parseBoardLines(readFileSync(join(this.boardArchiveDir(entry), name), 'utf8')));
      }
    }
    try {
      events.push(...WorkstreamStore.parseBoardLines(readFileSync(this.boardFile(entry), 'utf8')));
    } catch {
      // No live log yet.
    }
    const filtered = events.filter((e) => e.seq > since).sort((a, b) => a.seq - b.seq);
    return opts.limit !== undefined ? filtered.slice(0, Math.max(0, opts.limit)) : filtered;
  }

  boardArchiveCount(workstreamId: string): number {
    return this.listBoardArchives(this.requireEntry(workstreamId)).length;
  }
}
