import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import {
  VersionedSnapshotRepository,
  type SnapshotPersistenceHealth,
} from '../persistence/versioned-snapshot-repository.js';
import { MAX_POSTS_PER_SWARM, SWARM_STATE_FILENAME, SWARM_STATE_VERSION, type SwarmRepository } from '../swarm/swarm-store.js';
import type { SwarmMember, SwarmPersistedState, SwarmPost, SwarmSession } from '../swarm/swarm-types.js';
import type { WorkstreamStore } from './workstream-store.js';
import type { WorkstreamAgent, WorkstreamAgentStatus, WorkstreamBoardEvent, WorkstreamMeshMemberState, WorkstreamTask } from './workstream-types.js';

/** Written once the legacy `swarm-state.json` was imported, so it is never imported twice. */
export const SWARM_LEGACY_IMPORT_MARKER = 'swarm-legacy-import.json';
const MAX_BOARD_SUMMARY = 8_000;

export interface WorkstreamMeshStoreDeps {
  store: WorkstreamStore;
  /** The Workstream that owns a new (or legacy-imported) Swarm; it must exist and accept writes. */
  ownerFor: (session: SwarmSession) => string | null;
  /** The task a Swarm works on (its members inherit the task and repo). */
  taskForSwarm?: (workstreamId: string, swarmId: string) => WorkstreamTask | null;
  /** The pre-P2 `<userData>/swarm-state.json`, imported read-only once and never written or deleted. */
  legacyFile?: () => string;
  now?: () => number;
}

/** Fields of a `SwarmMember` that are the agent's own fields. */
const AGENT_FIELDS = [
  'id', 'cliId', 'model', 'effort', 'readOnly', 'policyCap', 'workspaceMode', 'cwd', 'worktreePath', 'branch', 'ownsBranch',
  'baseCommit', 'providerSessionId', 'lastOutcomeUnknown', 'lastBoundaryAudit', 'lastError', 'lastTurnText', 'turnCount',
  'createdAt', 'updatedAt', 'remoteTaskId', 'remotePermissionRevoked',
] as const;
/** Fields only the mesh protocol keeps (`agent.mesh`). */
const MESH_FIELDS = [
  'remoteReceiptKeys', 'name', 'roleKind', 'state', 'brief', 'channels', 'lastSeenSeq', 'pendingWakeSeqs', 'postsThisTurn', 'grantRequests', 'grants', 'killedAt',
] as const;
const OPTIONAL_FIELDS = new Set<string>(['policyCap', 'lastBoundaryAudit', 'grantRequests', 'grants',
  'remoteTaskId', 'remotePermissionRevoked', 'remoteReceiptKeys']);

function clip(text: string, max = MAX_BOARD_SUMMARY): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

/** A board event as the Swarm post it records (older summary-only projections included). */
function postFromEvent(event: WorkstreamBoardEvent): SwarmPost | null {
  if (event.kind !== 'swarm-post' || !event.swarmSessionId || !Number.isSafeInteger(event.swarmSeq)) return null;
  const detail = event.post;
  const text = detail?.text ?? event.summary;
  return {
    seq: event.swarmSeq!,
    swarmId: event.swarmSessionId,
    channel: event.channel,
    from: event.from,
    text,
    mentions: detail?.mentions ?? [...(event.to ?? [])],
    channelMentions: detail?.channelMentions ?? [],
    refs: detail?.refs ?? event.refs.filter((r) => r.type === 'seq').map((r) => Number(r.value)).filter(Number.isSafeInteger),
    isDone: detail?.isDone ?? /^\s*\[done\]/i.test(text),
    ...(detail?.replyToSeq ? { replyToSeq: detail.replyToSeq } : {}),
    ...(detail?.blindScopeMemberId ? { blindScopeMemberId: detail.blindScopeMemberId } : {}),
    createdAt: event.createdAt,
  };
}

/**
 * Swarm storage inside the Workstreams (P2): a Swarm session is a record in its owning Workstream's
 * `swarms`, a member IS a `swarm-member` agent (protocol fields in `agent.mesh`), and a post IS a
 * `swarm-post` board event. The Swarm protocol keeps its `SwarmMember` shape: each member object is a
 * live view whose properties read and write the agent record, so there is one record per member and
 * nothing to mirror. A Swarm opens read-only with its Workstream (newer-version snapshot, I10).
 */
export class WorkstreamMeshStore implements SwarmRepository {
  private readonly owners = new Map<string, string>();
  private readonly memberOwners = new Map<string, string>();
  private readonly posts = new Map<string, SwarmPost[]>();
  private readonly views = new WeakMap<WorkstreamAgent, SwarmMember>();
  private mutationDepth = 0;

  constructor(private readonly deps: WorkstreamMeshStoreDeps) {}

  private get store(): WorkstreamStore {
    return this.deps.store;
  }

  private iso(): string {
    return new Date(this.deps.now?.() ?? Date.now()).toISOString();
  }

  private readOnlyError(): OrchestrationError {
    return new OrchestrationError('state_read_only', 'Swarm 所属的 Workstream 为只读（快照来自更新版本或无法读取），不能修改。');
  }

  // Loading ----------------------------------------------------------------------------------------

  /**
   * Indexes every Workstream's Swarms, members and posts, recovers members after a restart (no
   * process survives: live members become `stopped`, mid-turn ones `lastOutcomeUnknown`), then
   * imports the legacy `swarm-state.json` once.
   */
  load(): string | null {
    for (const ws of this.store.listWorkstreams()) this.loadWorkstream(ws.id);
    return this.importLegacy();
  }

  /** Indexes one Workstream (also one created or restored after startup). */
  loadWorkstream(workstreamId: string): void {
    const state = this.store.liveState(workstreamId);
    if (!state) return;
    const readOnly = this.store.isWorkstreamReadOnly(workstreamId);
    for (const session of state.swarms) {
      this.owners.set(session.id, workstreamId);
      this.posts.set(session.id, []);
    }
    for (const agent of state.agents.values()) {
      if (agent.mesh && agent.swarmSessionId) this.memberOwners.set(agent.id, workstreamId);
    }
    if (state.swarms.length > 0) this.indexPosts(workstreamId);
    if (readOnly) {
      for (const session of state.swarms) deepFreeze(session);
      return;
    }
    this.recoverAfterRestart(workstreamId);
  }

  private indexPosts(workstreamId: string): void {
    const bySeq = new Map<string, Map<number, SwarmPost>>();
    for (const event of this.store.listBoardEvents(workstreamId, { includeArchived: true })) {
      const post = postFromEvent(event);
      if (!post || !this.posts.has(post.swarmId)) continue;
      const list = bySeq.get(post.swarmId) ?? new Map<number, SwarmPost>();
      // A full post written later wins over an older summary-only projection of the same #seq.
      if (!list.has(post.seq) || event.post) list.set(post.seq, post);
      bySeq.set(post.swarmId, list);
    }
    for (const [swarmIdValue, list] of bySeq) {
      const sorted = [...list.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_POSTS_PER_SWARM);
      this.posts.set(swarmIdValue, sorted);
    }
  }

  private recoverAfterRestart(workstreamId: string): void {
    const state = this.store.liveState(workstreamId)!;
    const members = [...state.agents.values()].filter((a) => a.mesh && a.swarmSessionId);
    const sessions = state.swarms;
    const lagging = sessions.filter((s) => (this.posts.get(s.id)?.at(-1)?.seq ?? 0) >= s.nextSeq);
    const live = members.filter((a) => !a.remoteTaskId && (a.mesh!.state === 'working' || a.mesh!.state === 'waiting'));
    if (!lagging.length && !live.length) return;
    const at = this.iso();
    this.store.runMutation(workstreamId, () => {
      // Posts are appended to the board before the snapshot catches up: the board's #seq wins.
      for (const session of lagging) session.nextSeq = this.posts.get(session.id)!.at(-1)!.seq + 1;
      for (const agent of live) {
        if (agent.mesh!.state === 'working') {
          agent.lastOutcomeUnknown = true;
          agent.lastOutcomeUnknownAt = at;
          agent.lastError = '应用在本轮进行中退出，结果未知；请先核对改动再决定续做。';
        }
        agent.mesh!.state = 'stopped';
        agent.updatedAt = at;
        this.syncAgent(agent);
      }
    });
  }

  /**
   * The legacy single file is read through a view-only repository: it is never written, moved or
   * deleted. A snapshot from a newer schema is never imported (and no marker is written, so a later
   * build that understands it can). Swarms whose owner is read-only stay pending in the marker and
   * are retried on a later start; everything else is imported exactly once.
   */
  private importLegacy(): string | null {
    const legacy = this.deps.legacyFile?.();
    const marker = join(this.store.rootDir(), SWARM_LEGACY_IMPORT_MARKER);
    if (!legacy || !existsSync(legacy)) return null;
    let previous: { sessions?: string[]; pending?: string[] } | null = null;
    if (existsSync(marker)) {
      try {
        previous = JSON.parse(readFileSync(marker, 'utf8')) as { sessions?: string[]; pending?: string[] };
      } catch {
        return null;
      }
      if (!Array.isArray(previous?.pending) || previous!.pending!.length === 0) return null;
    }
    let parsedState: Partial<SwarmPersistedState> | null = null;
    const repo = new VersionedSnapshotRepository<SwarmPersistedState>({
      resolveFile: () => legacy,
      version: SWARM_STATE_VERSION,
      exportSnapshot: () => ({ version: SWARM_STATE_VERSION, sessions: [], members: [], posts: [] }),
      resetState: () => { parsedState = null; },
      logPrefix: '[swarm legacy import]',
      migrationLabel: 'swarm state',
      unreadableMessage: `Legacy ${SWARM_STATE_FILENAME} and its backups are unreadable; original files preserved`,
    });
    const notice = repo.load((parsed) => { parsedState = parsed; }, { readOnly: true });
    const health = repo.getPersistenceHealth();
    repo.close();
    const parsedVersion = (parsedState as { version?: unknown } | null)?.version;
    if (health.readOnlyReason === 'newer_snapshot' || (typeof parsedVersion === 'number' && parsedVersion > SWARM_STATE_VERSION)) {
      const skip = `Legacy ${SWARM_STATE_FILENAME} comes from a newer schema; not imported.`;
      return notice ? `${notice}\n${skip}` : skip;
    }
    if (!parsedState) return notice;
    const state = parsedState as Partial<SwarmPersistedState>;
    const retry = previous ? new Set(previous.pending) : null;
    const imported: string[] = [];
    const pending: string[] = [];
    for (const raw of state.sessions ?? []) {
      if (!raw || typeof raw.id !== 'string' || this.owners.has(raw.id) || (retry && !retry.has(raw.id))) continue;
      const owner = this.deps.ownerFor(raw);
      if (!owner || !this.store.liveState(owner) || this.store.isWorkstreamReadOnly(owner)) {
        pending.push(raw.id);
        continue;
      }
      const session = raw as SwarmSession & { phase?: string };
      if ((session.phase as string) === 'landing') session.phase = 'executing';
      try {
        this.importSession(owner, session, state.members ?? [], state.posts ?? []);
        imported.push(session.id);
      } catch (error) {
        console.warn(`[swarm] could not import legacy Swarm ${session.id}:`, error);
        pending.push(session.id);
      }
    }
    for (const owner of new Set(imported.map((id) => this.owners.get(id)!))) this.recoverAfterRestart(owner);
    try {
      mkdirSync(this.store.rootDir(), { recursive: true });
      const sessions = [...new Set([...(previous?.sessions ?? []), ...imported])];
      writeFileSync(marker, `${JSON.stringify({ importedAt: this.iso(), source: legacy, sessions, pending }, null, 2)}\n`, 'utf8');
    } catch (error) {
      console.warn('[swarm] could not record the legacy import:', error);
    }
    const summary = `Imported ${imported.length} Swarm(s) from the legacy ${SWARM_STATE_FILENAME} (left untouched)${pending.length ? `; ${pending.length} pending until their Workstream accepts writes` : ''}.`;
    return notice ? `${notice}\n${summary}` : summary;
  }

  /** A free @handle for `name` among `taken` (`name`, then `name-2`, `name-3`, …). */
  private static pickHandle(name: string, taken: Set<string>): string {
    let handle = name;
    for (let n = 2; taken.has(handle); n += 1) handle = `${name.slice(0, 28)}-${n}`;
    taken.add(handle);
    return handle;
  }

  /**
   * One legacy Swarm into its owner, atomically: every record is built and checked first, posts not
   * yet on the board are appended (the board is keyed by #seq, so a retry never doubles them), then
   * the session, its members (each taking over the handle, title and task of the mirror an older
   * bridge kept for it) and the mirror removals land in one snapshot write. A failure before that
   * write leaves the Workstream untouched and the Swarm pending.
   */
  private importSession(owner: string, session: SwarmSession, members: readonly SwarmMember[], posts: readonly SwarmPost[]): void {
    const live = this.store.liveState(owner)!;
    const mirrors = new Map([...live.agents.values()].filter((a) => a.swarmMemberId && !a.mesh).map((a) => [a.swarmMemberId!, a]));
    const taken = new Set([...live.agents.values()]
      .filter((a) => a.archived !== 'computer-deleted' && !(a.swarmMemberId && mirrors.get(a.swarmMemberId) === a && members.some((m) => m.id === a.swarmMemberId)))
      .map((a) => a.handle));
    const records: Array<{ agent: WorkstreamAgent; mirror: WorkstreamAgent | null }> = [];
    for (const raw of members) {
      if (!raw || raw.swarmId !== session.id) continue;
      const member = raw as SwarmMember & { roleKind?: string; authorCliHistory?: unknown };
      delete member.authorCliHistory;
      if ((member.roleKind as string) === 'blind-reviewer' && member.state !== 'killed') {
        member.state = 'killed';
        member.killedAt = member.killedAt ?? member.updatedAt;
      }
      if (live.agents.has(member.id)) throw new Error(`agent ${member.id} already exists`);
      const mirror = mirrors.get(member.id) ?? null;
      const agent = this.agentFor(owner, session, member, mirror);
      agent.handle = mirror && !taken.has(mirror.handle) ? WorkstreamMeshStore.pickHandle(mirror.handle, taken) : WorkstreamMeshStore.pickHandle(member.name, taken);
      records.push({ agent, mirror });
    }
    // Posts first: indexed by #seq, so a crash before the snapshot write never duplicates them on retry.
    this.owners.set(session.id, owner);
    this.posts.set(session.id, []);
    try {
      this.indexPosts(owner);
      const known = new Set((this.posts.get(session.id) ?? []).map((p) => p.seq));
      for (const post of [...posts].filter((p) => p && p.swarmId === session.id && !known.has(p.seq)).sort((x, y) => x.seq - y.seq)) {
        this.appendBoardPost(owner, session, post);
      }
      const lastSeq = this.posts.get(session.id)?.at(-1)?.seq ?? 0;
      this.store.runMutation(owner, (st) => {
        if (lastSeq >= session.nextSeq) session.nextSeq = lastSeq + 1;
        st.swarms.push(session);
        for (const { agent, mirror } of records) {
          if (mirror) st.agents.delete(mirror.id);
          st.agents.set(agent.id, agent);
        }
      });
    } catch (error) {
      this.owners.delete(session.id);
      this.posts.delete(session.id);
      throw error;
    }
    for (const { agent } of records) this.memberOwners.set(agent.id, owner);
  }

  // Member records -----------------------------------------------------------------------------------

  /** The run state the Workstream shows for a member, derived from its protocol state. */
  private syncAgent(agent: WorkstreamAgent): void {
    const mesh = agent.mesh!;
    if (mesh.state === 'killed') {
      if (agent.archived !== 'computer-deleted') {
        agent.archived = 'computer-deleted';
        agent.archivedAt = mesh.killedAt ?? agent.updatedAt;
      }
      agent.status = 'idle';
      agent.waitingOn = null;
      return;
    }
    const status: WorkstreamAgentStatus = mesh.state === 'working' ? 'running' : mesh.pendingWakeSeqs.length > 0 ? 'pending' : 'idle';
    // An unknown outcome keeps the member idle until the coordinator or the person resumes it (I4).
    agent.status = agent.lastOutcomeUnknown && status !== 'idle' && mesh.state !== 'working' ? 'idle' : status;
  }

  private agentFor(owner: string, session: SwarmSession, member: SwarmMember, mirror: WorkstreamAgent | null): WorkstreamAgent {
    const task = mirror?.taskId ? null : this.deps.taskForSwarm?.(owner, session.id) ?? null;
    const mesh: WorkstreamMeshMemberState = {
      name: member.name, roleKind: member.roleKind, state: member.state, brief: member.brief, channels: [...member.channels],
      lastSeenSeq: member.lastSeenSeq, pendingWakeSeqs: [...member.pendingWakeSeqs], postsThisTurn: member.postsThisTurn,
      ...(member.grantRequests ? { grantRequests: member.grantRequests } : {}),
      ...(member.grants ? { grants: member.grants } : {}),
      ...(member.remoteReceiptKeys ? { remoteReceiptKeys: [...member.remoteReceiptKeys] } : {}),
      killedAt: member.killedAt,
    };
    const agent: WorkstreamAgent = {
      id: member.id,
      workstreamId: owner,
      role: 'swarm-member',
      ...(member.remoteTaskId ? { remoteTaskId: member.remoteTaskId } : {}),
      ...(member.remotePermissionRevoked ? { remotePermissionRevoked: true } : {}),
      title: mirror?.title ?? `@${member.name}（${session.title}）`,
      ...(mirror?.renamedByUser ? { renamedByUser: true } : {}),
      handle: mirror?.handle ?? this.store.uniqueHandle(owner, member.name),
      status: 'idle',
      waitingOn: null,
      cliId: member.cliId,
      model: member.model,
      effort: member.effort,
      ...(member.policyCap ? { policyCap: member.policyCap } : {}),
      readOnly: member.readOnly,
      repoId: mirror?.repoId ?? task?.repoId ?? null,
      workspaceMode: member.workspaceMode,
      cwd: member.cwd,
      worktreePath: member.worktreePath,
      branch: member.branch,
      ownsBranch: member.ownsBranch,
      baseCommit: member.baseCommit,
      taskId: mirror?.taskId ?? task?.id ?? null,
      swarmSessionId: session.id,
      swarmMemberId: member.id,
      providerSessionId: member.providerSessionId,
      lastOutcomeUnknown: member.lastOutcomeUnknown,
      ...(member.lastOutcomeUnknown ? { lastOutcomeUnknownAt: member.updatedAt } : {}),
      ...(member.lastBoundaryAudit ? { lastBoundaryAudit: member.lastBoundaryAudit } : {}),
      lastError: member.lastError,
      lastTurnText: member.lastTurnText,
      turnCount: member.turnCount,
      pendingMessageCount: 0,
      hostId: 'local',
      createdAt: member.createdAt,
      updatedAt: member.updatedAt,
      mesh,
    };
    this.syncAgent(agent);
    return agent;
  }

  /**
   * Turns `target` into a live `SwarmMember` view of `agent`: every property reads and writes the
   * agent record (or its `mesh`), so the Swarm protocol keeps its shape while the agent stays the
   * only record. Writes to a member of a read-only Workstream are refused.
   */
  private bindView(target: Record<string, unknown>, agent: WorkstreamAgent): SwarmMember {
    const owner = () => agent.workstreamId;
    const guard = () => {
      if (this.store.isWorkstreamReadOnly(owner())) throw this.readOnlyError();
    };
    const define = (key: string, get: () => unknown, set: (value: unknown) => void) => {
      Object.defineProperty(target, key, { enumerable: true, configurable: true, get, set: (value) => { guard(); set(value); } });
    };
    const record = agent as unknown as Record<string, unknown>;
    const mesh = () => agent.mesh as unknown as Record<string, unknown>;
    for (const key of AGENT_FIELDS) {
      define(key, () => record[key], (value) => {
        if (value === undefined && OPTIONAL_FIELDS.has(key)) delete record[key];
        else record[key] = value;
        if (key === 'lastOutcomeUnknown') {
          if (value) agent.lastOutcomeUnknownAt ??= this.iso();
          else {
            agent.lastOutcomeUnknownAt = null;
            agent.outcomeInspection = null;
          }
        }
      });
    }
    define('swarmId', () => agent.swarmSessionId, (value) => { agent.swarmSessionId = value as string; });
    for (const key of MESH_FIELDS) {
      define(key, () => mesh()[key], (value) => {
        if (value === undefined && OPTIONAL_FIELDS.has(key)) delete mesh()[key];
        else mesh()[key] = value;
      });
    }
    const view = target as unknown as SwarmMember;
    this.views.set(agent, view);
    return view;
  }

  private view(agent: WorkstreamAgent): SwarmMember {
    return this.views.get(agent) ?? this.bindView({}, agent);
  }

  private liveAgent(memberId: string): WorkstreamAgent | undefined {
    const owner = this.memberOwners.get(memberId);
    const agent = owner ? this.store.liveState(owner)?.agents.get(memberId) : undefined;
    return agent?.mesh ? agent : undefined;
  }

  // SwarmRepository ------------------------------------------------------------------------------

  isReadOnly(): boolean {
    return false;
  }

  isSessionReadOnly(swarmIdValue: string): boolean {
    const owner = this.owners.get(swarmIdValue);
    return owner !== undefined && this.store.isWorkstreamReadOnly(owner);
  }

  getPersistenceHealth(): SnapshotPersistenceHealth {
    return this.store.getPersistenceHealth().index;
  }

  /** Runs a synchronous batch of edits to live records and schedules one write per touched Workstream. */
  runMutation<T>(fn: () => T): T {
    this.mutationDepth += 1;
    let result: T;
    try {
      result = fn();
    } finally {
      this.mutationDepth -= 1;
      if (this.mutationDepth === 0) this.commit();
    }
    return result;
  }

  /** Persists every writable Workstream that holds Swarm records, re-deriving each member's run state. */
  private commit(): void {
    const touched = new Set([...this.owners.values(), ...this.memberOwners.values()]);
    for (const workstreamId of touched) {
      if (!this.store.liveState(workstreamId) || this.store.isWorkstreamReadOnly(workstreamId)) continue;
      this.store.runMutation(workstreamId, (state) => {
        for (const agent of state.agents.values()) if (agent.mesh && agent.swarmSessionId) this.syncAgent(agent);
      });
    }
  }

  flushDurable(): Promise<void> {
    return this.store.flushDurable();
  }

  /** The Workstream store is owned (and closed) by the Workstream service. */
  close(): void {}

  getSession(id: string): SwarmSession | undefined {
    const owner = this.owners.get(id);
    return owner ? this.store.liveState(owner)?.swarms.find((s) => s.id === id) : undefined;
  }

  listSessions(): SwarmSession[] {
    return [...this.owners.keys()].map((id) => this.getSession(id)).filter((s): s is SwarmSession => Boolean(s));
  }

  insertSession(session: SwarmSession): void {
    const owner = this.deps.ownerFor(session);
    // Only an existing Workstream may own it: a removed one's folder must never be recreated.
    if (!owner || !this.store.liveState(owner)) throw new OrchestrationError('operation_rejected', '没有可写的 Workstream 承接这个 Swarm。');
    if (this.store.isWorkstreamReadOnly(owner)) throw this.readOnlyError();
    this.store.runMutation(owner, (state) => { state.swarms.push(session); });
    this.owners.set(session.id, owner);
    this.posts.set(session.id, []);
  }

  /** Drops a Swarm session (its members were retired first; their archived records and posts stay as history). */
  removeSession(id: string): boolean {
    const owner = this.owners.get(id);
    if (!owner) return false;
    if (this.store.isWorkstreamReadOnly(owner)) throw this.readOnlyError();
    this.store.runMutation(owner, (state) => {
      state.swarms = state.swarms.filter((s) => s.id !== id);
      for (const agent of state.agents.values()) {
        if (agent.mesh && agent.swarmSessionId === id) this.memberOwners.delete(agent.id);
      }
    });
    this.owners.delete(id);
    this.posts.delete(id);
    return true;
  }

  getMember(id: string): SwarmMember | undefined {
    const agent = this.liveAgent(id);
    return agent ? this.view(agent) : undefined;
  }

  listMembers(swarmIdValue: string): SwarmMember[] {
    const owner = this.owners.get(swarmIdValue);
    const agents = owner ? [...(this.store.liveState(owner)?.agents.values() ?? [])] : [];
    return agents.filter((a) => a.mesh && a.swarmSessionId === swarmIdValue).map((a) => this.view(a));
  }

  /** The live (not killed) member with this name. */
  findMember(swarmIdValue: string, name: string): SwarmMember | undefined {
    return this.listMembers(swarmIdValue).find((m) => m.name === name && m.state !== 'killed');
  }

  /** Creates the member's agent record and turns `member` itself into a live view of it. */
  insertMember(member: SwarmMember): void {
    const owner = this.owners.get(member.swarmId);
    const session = this.getSession(member.swarmId);
    if (!owner || !session) throw new OrchestrationError('not_found', `Swarm 不存在：${member.swarmId}`);
    if (this.store.isWorkstreamReadOnly(owner)) throw this.readOnlyError();
    const agent = this.agentFor(owner, session, member, null);
    this.store.insertAgentRecord(owner, agent);
    this.memberOwners.set(member.id, owner);
    this.bindView(member as unknown as Record<string, unknown>, this.store.liveState(owner)!.agents.get(member.id)!);
  }

  listPosts(swarmIdValue: string): readonly SwarmPost[] {
    return this.posts.get(swarmIdValue) ?? [];
  }

  getPost(swarmIdValue: string, seq: number): SwarmPost | undefined {
    return this.listPosts(swarmIdValue).find((p) => p.seq === seq);
  }

  private appendBoardPost(owner: string, session: SwarmSession, post: SwarmPost): void {
    const task = this.deps.taskForSwarm?.(owner, session.id) ?? null;
    this.store.appendBoardEvent(owner, {
      kind: 'swarm-post',
      channel: post.channel,
      from: post.from,
      ...(post.mentions.length ? { to: [...post.mentions] } : {}),
      summary: clip(post.text || '(empty)'),
      taskId: task?.id ?? null,
      swarmSessionId: session.id,
      swarmSeq: post.seq,
      refs: post.refs.map((seq) => ({ type: 'seq' as const, value: String(seq) })),
      post: {
        text: post.text, mentions: [...post.mentions], channelMentions: [...post.channelMentions], refs: [...post.refs], isDone: post.isDone,
        ...(post.replyToSeq ? { replyToSeq: post.replyToSeq } : {}),
        ...(post.blindScopeMemberId ? { blindScopeMemberId: post.blindScopeMemberId } : {}),
      },
    });
    const list = this.posts.get(session.id) ?? [];
    list.push(post);
    if (list.length > MAX_POSTS_PER_SWARM) list.splice(0, list.length - MAX_POSTS_PER_SWARM);
    this.posts.set(session.id, list);
  }

  /** Appends a post with the next `#seq` as a durable board event; call inside `runMutation`. */
  appendPost(session: SwarmSession, post: Omit<SwarmPost, 'seq' | 'swarmId' | 'createdAt'>): SwarmPost {
    const owner = this.owners.get(session.id);
    if (!owner) throw new OrchestrationError('not_found', `Swarm 不存在：${session.id}`);
    if (this.store.isWorkstreamReadOnly(owner)) throw this.readOnlyError();
    const record: SwarmPost = { ...post, seq: session.nextSeq, swarmId: session.id, createdAt: this.iso() };
    session.nextSeq += 1;
    this.appendBoardPost(owner, session, record);
    if (this.mutationDepth === 0) this.commit();
    return record;
  }

  ownerOf(swarmIdValue: string): string | null {
    return this.owners.get(swarmIdValue) ?? null;
  }

  sessionsOwnedBy(workstreamId: string): SwarmSession[] {
    return [...this.store.liveState(workstreamId)?.swarms ?? []];
  }

  async forgetWorkstream(workstreamId: string): Promise<void> {
    for (const [id, owner] of [...this.owners]) {
      if (owner !== workstreamId) continue;
      this.owners.delete(id);
      this.posts.delete(id);
    }
    for (const [id, owner] of [...this.memberOwners]) if (owner === workstreamId) this.memberOwners.delete(id);
  }
}
