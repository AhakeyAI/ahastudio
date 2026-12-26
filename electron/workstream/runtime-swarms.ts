import { isDeepStrictEqual } from 'node:util';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import { SwarmStore, MAX_POSTS_PER_SWARM } from '../swarm/swarm-store.js';
import type { AgentPatch, SwarmInput, SwarmPatch } from '../persistence/sqlite/client.js';
import type { SwarmMember, SwarmPost, SwarmSession } from '../swarm/swarm-types.js';
import { domainEvent, type WorkstreamStore } from './workstream-store.js';
import type { WorkstreamAgent, WorkstreamAgentStatus, WorkstreamBoardEvent, WorkstreamMeshMemberState, WorkstreamTask } from './workstream-types.js';
const MAX_BOARD_SUMMARY = 8_000;
interface RuntimeSwarmDeps {
  store: WorkstreamStore;
  ownerFor: (session: SwarmSession) => string | null;
  taskForSwarm?: (workstreamId: string, swarmId: string) => WorkstreamTask | null;
  now?: () => number;
}

/** Fields of a `SwarmMember` that are the agent's own fields. */
const AGENT_FIELDS = [
  'remoteDeviceId', 'remoteOrigin', 'remoteTaskId', 'remoteAttemptId', 'remotePermissionRevoked', 'remoteReceiptKeys',
  'id', 'cliId', 'model', 'effort', 'readOnly', 'policyCap', 'workspaceMode', 'cwd', 'worktreePath', 'branch', 'ownsBranch',
  'baseCommit', 'providerSessionId', 'lastOutcomeUnknown', 'lastBoundaryAudit', 'lastError', 'lastTurnText', 'turnCount',
  'createdAt', 'updatedAt', 'gitBaseline', 'gitPendingAction', 'integrationId',
] as const;
function clip(text: string, max = MAX_BOARD_SUMMARY): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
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

function encode(session: SwarmSession, workstreamId: string): SwarmInput {
  const { id, mode, phase, title, objective, repoRootPath, targetBranch, channels, peerWakeCounts, coordinatorSessionId,
    coordinatorSeenSeq, plan, memberCeiling, gitDeliveryConfig, gitDeliveryGoal, gitIntegration, budget } = session;
  // SAFETY: the protocol's nested channel, ceiling and Git records are the worker's JSON columns.
  return { id, workstreamId, mode, phase, title, objective, repoRootPath, targetBranch, channels, peerWakeCounts, coordinatorSessionId,
    coordinatorSeenSeq, plan, memberCeiling, gitDeliveryConfig, gitDeliveryGoal, gitIntegration,
    budget: { ...budget, startedAt: Date.parse(budget.startedAt), warnedAt: budget.warnedAt ? Date.parse(budget.warnedAt) : null } } as unknown as SwarmInput;
}

function restoreObject<T extends object>(target: T, snapshot: T): void {
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(snapshot, key)) delete (target as Record<string, unknown>)[key];
  }
  Object.assign(target, structuredClone(snapshot));
}

/** Flat protocol records, never accessor proxies. Only changed fields flow back to the owning agent.
 * In particular a member cannot overwrite a newer Workstream inspection or person acknowledgement. */
export class RuntimeSwarms extends SwarmStore {
  private owners = new Map<string, string>();
  private revisions = new Map<string, number>();
  private depth = 0;
  private pendingCommits: Array<() => void> = [];
  private postSnapshots: Map<string, SwarmPost[] | undefined> | null = null;
  private stagedSessionIds: Set<string> | null = null;
  constructor(private readonly deps: RuntimeSwarmDeps) {
    super(deps.now);
    deps.store.onAgentChange(agent => {
      const member = this.members.get(agent.id);
      if (member) this.refreshMember(agent, member);
    });
  }
  private get store(): WorkstreamStore { return this.deps.store; }
  private refreshMember(agent: WorkstreamAgent, member: SwarmMember): void {
    for (const key of AGENT_FIELDS) Object.assign(member, { [key]: structuredClone(agent[key]) });
    if (agent.archived === 'computer-deleted') {
      member.state = 'killed';
      member.killedAt = agent.mesh?.killedAt ?? member.killedAt ?? agent.archivedAt ?? agent.updatedAt;
      member.pendingWakeSeqs = [];
      if (member.grantRequests) member.grantRequests = [];
    } else if (agent.archived === 'computer-kept' && agent.mesh) {
      if (agent.mesh.state === 'stopped' && member.state === 'working') member.state = 'stopped';
      if (agent.mesh.pendingWakeSeqs.length === 0) member.pendingWakeSeqs = [];
    }
  }
  async hydrate(): Promise<void> {
    const db = this.store.db;
    for (const { id: workstreamId } of this.store.listWorkstreams()) {
      for (const row of await db.listSwarms({ workstreamId })) {
        const { revision, workstreamId: owner, ...data } = row;
        // SAFETY: encode's inverse; the only scalar conversion is epoch milliseconds to ISO timestamps.
        const session = { ...data, createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString(),
          budget: { ...data.budget, startedAt: new Date(data.budget.startedAt).toISOString(),
            warnedAt: data.budget.warnedAt === null ? null : new Date(data.budget.warnedAt).toISOString() } } as unknown as SwarmSession;
        this.sessions.set(row.id, session);
        this.owners.set(row.id, owner);
        this.revisions.set(row.id, revision);
        const events = await db.swarmTail({ workstreamId, swarmId: row.id, limit: MAX_POSTS_PER_SWARM });
        this.posts.set(row.id, events.map(event => postFromEvent(domainEvent(event))!));
      }
      for (const agent of this.store.listAgents(workstreamId, { includeArchived: true })) {
        if (!agent.mesh || !agent.swarmSessionId || !this.sessions.has(agent.swarmSessionId)) continue;
        const member = { ...agent.mesh, swarmId: agent.swarmSessionId } as SwarmMember;
        this.refreshMember(agent, member);
        this.members.set(agent.id, member);
      }
    }
  }
  override isReadOnly(): boolean { return this.store.isReadOnly(); }
  override isSessionReadOnly(id: string): boolean { return this.store.isWorkstreamReadOnly(this.owners.get(id) ?? ''); }
  override ownerOf(id: string): string | null { return this.owners.get(id) ?? null; }
  override sessionsOwnedBy(owner: string): SwarmSession[] { return this.listSessions().filter(s => this.ownerOf(s.id) === owner); }
  override flushDurable(): Promise<void> { return this.store.flushDurable(); }
  override settleForRead(): Promise<void> { return this.store.settleForRead(); }
  override async forgetWorkstream(workstreamId: string): Promise<void> {
    for (const [swarmId, owner] of [...this.owners]) {
      if (owner !== workstreamId) continue;
      this.owners.delete(swarmId);
      this.revisions.delete(swarmId);
      this.sessions.delete(swarmId);
      this.posts.delete(swarmId);
      for (const [memberId, member] of [...this.members]) {
        if (member.swarmId === swarmId) this.members.delete(memberId);
      }
    }
  }
  override insertSession(session: SwarmSession, ownerId?: string): void {
    const workstreamId = ownerId ?? this.deps.ownerFor(session);
    if (!workstreamId) throw new OrchestrationError('operation_rejected', '没有可写的 Workstream 承接这个 Swarm。');
    this.store.assertWritable(workstreamId);
    if (this.store.getWorkstream(workstreamId)?.status === 'archived') throw new OrchestrationError('operation_rejected', '工作流已归档。');
    if (this.sessions.has(session.id)) throw new OrchestrationError('operation_rejected', `Swarm 已存在：${session.id}`);
    const at = Date.parse(session.createdAt);
    const commit = () => {
      this.store.stage({ method: 'createSwarm', input: { swarm: encode(session, workstreamId), at } });
      this.store.stage({ method: 'setSwarmBinding', input: { workstreamId, swarmId: session.id, binding: 'plain', at } });
    };
    if (this.depth > 0) {
      this.pendingCommits.push(commit);
      this.stagedSessionIds?.add(session.id);
    } else {
      commit();
    }
    this.sessions.set(session.id, session);
    this.owners.set(session.id, workstreamId);
    this.revisions.set(session.id, 1);
  }
  override removeSession(id: string): boolean {
    const workstreamId = this.ownerOf(id);
    if (!workstreamId || !this.sessions.has(id)) return false;
    this.store.unlinkSwarmSession(workstreamId, id, 'retired');
    this.owners.delete(id);
    this.revisions.delete(id);
    return super.removeSession(id);
  }
  override insertMember(member: SwarmMember): void {
    const owner = this.ownerOf(member.swarmId);
    const session = this.getSession(member.swarmId);
    if (!owner || !session) throw new OrchestrationError('not_found', 'Swarm 不存在');
    if (!this.canDispatch(session.id)) throw new OrchestrationError('operation_rejected', '工作流已归档或不可写。');
    if (this.members.has(member.id)) throw new OrchestrationError('operation_rejected', `成员已存在：${member.id}`);
    const agent = this.agentFor(owner, session, member);
    this.store.validateAgentRecord(owner, agent, { skipSwarmCheck: this.stagedSessionIds?.has(session.id) === true });
    if (this.depth > 0) {
      this.pendingCommits.push(() => this.store.insertAgentRecord(owner, agent));
    } else {
      this.store.insertAgentRecord(owner, agent);
    }
    this.members.set(member.id, member);
  }
  override canDispatch(id: string): boolean {
    const owner = this.ownerOf(id);
    return Boolean(owner && !this.store.isWorkstreamReadOnly(owner) && this.store.getWorkstream(owner)?.status !== 'archived');
  }
  override runMutation<T>(fn: () => T): T {
    if (this.depth) return fn();
    if (this.isReadOnly()) throw new OrchestrationError('state_read_only', '编排存储不可写');
    const sessionRefs = new Map(this.sessions);
    const sessions = new Map<string, SwarmSession>();
    for (const [id, session] of this.sessions) sessions.set(id, structuredClone(session));
    const memberRefs = new Map(this.members);
    const members = new Map<string, SwarmMember>();
    for (const [id, member] of this.members) members.set(id, structuredClone(member));
    const ownerSnapshots = new Map(this.owners);
    const revisionSnapshots = new Map(this.revisions);
    const postSnapshots = new Map<string, SwarmPost[] | undefined>();
    this.postSnapshots = postSnapshots;
    this.stagedSessionIds = new Set();
    this.pendingCommits = [];
    const rollback = () => {
      this.sessions.clear();
      for (const [id, ref] of sessionRefs) {
        restoreObject(ref, sessions.get(id)!);
        this.sessions.set(id, ref);
      }
      this.members.clear();
      for (const [id, ref] of memberRefs) {
        restoreObject(ref, members.get(id)!);
        this.members.set(id, ref);
      }
      this.owners = new Map(ownerSnapshots);
      this.revisions = new Map(revisionSnapshots);
      for (const [swarmId, list] of postSnapshots) {
        if (list === undefined) this.posts.delete(swarmId);
        else this.posts.set(swarmId, list);
      }
      this.pendingCommits = [];
      this.postSnapshots = null;
      this.stagedSessionIds = null;
    };
    let result: T;
    const sessionUpdates: Array<{ workstreamId: string; swarmId: string; expectedRevision: number; patch: SwarmPatch }> = [];
    const memberUpdates: Array<{
      owner: string; id: string; member: SwarmMember; patch: AgentPatch;
      markUnknownReason: string | null; archiveDeleted: boolean;
    }> = [];
    try {
      this.depth++;
      try { result = fn(); } finally { this.depth--; }
      for (const [id, session] of this.sessions) {
        const old = sessions.get(id);
        if (!old || isDeepStrictEqual(session, old)) continue;
        const workstreamId = this.owners.get(id);
        if (!workstreamId) throw new OrchestrationError('not_found', `Swarm 不存在：${id}`);
        this.store.assertWritable(workstreamId);
        const expectedRevision = this.revisions.get(id)!;
        const { id: _id, workstreamId: _owner, ...values } = encode(session, workstreamId);
        const prior = encode(old, workstreamId);
        const patch = Object.fromEntries(Object.entries(values).filter(([k, v]) => !isDeepStrictEqual(v, prior[k as keyof SwarmInput]))) as SwarmPatch;
        if (Object.keys(patch).length) sessionUpdates.push({ workstreamId, swarmId: id, expectedRevision, patch });
      }
      for (const [id, member] of this.members) {
        const old = members.get(id);
        if (!old || isDeepStrictEqual(member, old)) continue;
        const owner = this.owners.get(member.swarmId);
        const session = this.sessions.get(member.swarmId);
        const agent = owner ? this.store.getAgent(owner, id) : undefined;
        if (!owner || !session || !agent) throw new OrchestrationError('not_found', `成员不存在：${id}`);
        this.store.assertWritable(owner);
        if (old.lastOutcomeUnknown && !member.lastOutcomeUnknown) {
          throw new OrchestrationError('operation_rejected', '请先核对并确认未知结果。');
        }
        const next = this.agentFor(owner, session, member);
        if (agent.archived === 'computer-deleted' && (member.state !== 'killed' || member.pendingWakeSeqs.length > 0 || next.status === 'running' || next.status === 'pending')) {
          throw new OrchestrationError('operation_rejected', '成员已归档且工作区已删除，不能再唤醒或修改运行状态。');
        }
        // `syncAgent` forces `next.status = 'idle'` when `lastOutcomeUnknown` is set, so guard `member.state` directly.
        if ((old.lastOutcomeUnknown || member.lastOutcomeUnknown) && member.state === 'working') {
          throw new OrchestrationError('operation_rejected', '成员上一轮结果未知，需先核对确认才能续做。');
        }
        const patch: AgentPatch = { mesh: { ...next.mesh! }, status: next.status, waitingOn: next.waitingOn };
        for (const key of AGENT_FIELDS) {
          if (key === 'id' || key === 'createdAt' || key === 'updatedAt' || key === 'lastOutcomeUnknown') continue;
          if (!isDeepStrictEqual(old[key], member[key])) Object.assign(patch, { [key]: member[key] ?? null });
        }
        memberUpdates.push({
          owner, id, member, patch,
          markUnknownReason: !old.lastOutcomeUnknown && member.lastOutcomeUnknown ? (member.lastError ?? '结果未知') : null,
          archiveDeleted: member.state === 'killed' && agent.archived !== 'computer-deleted',
        });
      }
    } catch (error) {
      rollback();
      throw error;
    }
    const commits = this.pendingCommits.splice(0);
    this.postSnapshots = null;
    this.stagedSessionIds = null;
    for (const commit of commits) commit();
    for (const update of sessionUpdates) {
      this.store.stage({ method: 'updateSwarm', input: { ...update, at: this.now() } });
      this.revisions.set(update.swarmId, update.expectedRevision + 1);
    }
    for (const update of memberUpdates) {
      if (update.markUnknownReason !== null) this.store.markAgentOutcomeUnknown(update.owner, update.id, update.markUnknownReason);
      this.store.applyMemberPatch(update.owner, update.id, update.patch);
      this.refreshMember(this.store.getAgent(update.owner, update.id)!, update.member);
      if (update.archiveDeleted) this.store.archiveAgent(update.owner, update.id, { keepWorkspace: false, force: true });
    }
    return result;
  }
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
    let status: WorkstreamAgentStatus = 'idle';
    if (mesh.state === 'working') status = 'running';
    else if (mesh.pendingWakeSeqs.length > 0) status = 'pending';
    // An unknown outcome keeps the member idle until the coordinator or the person resumes it (I4).
    agent.status = agent.lastOutcomeUnknown ? 'idle' : status;
  }

  private agentFor(owner: string, session: SwarmSession, member: SwarmMember): WorkstreamAgent {
    const task = this.deps.taskForSwarm?.(owner, session.id) ?? null;
    const ws = this.store.getWorkstream(owner);
    const repoId = task?.repoId && ws?.repos.some((r) => r.repoId === task.repoId) ? task.repoId : null;
    const mesh: WorkstreamMeshMemberState = {
      name: member.name, roleKind: member.roleKind, state: member.state, brief: member.brief, channels: [...member.channels],
      lastSeenSeq: member.lastSeenSeq, pendingWakeSeqs: [...member.pendingWakeSeqs], postsThisTurn: member.postsThisTurn,
      ...(member.grantRequests ? { grantRequests: structuredClone(member.grantRequests) } : {}),
      ...(member.grants ? { grants: [...member.grants] } : {}),
      killedAt: member.killedAt,
    };
    const agent: WorkstreamAgent = {
      id: member.id,
      workstreamId: owner,
      role: 'swarm-member',
      title: `@${member.name}（${session.title}）`,
      handle: this.store.uniqueHandle(owner, member.name),
      status: 'idle',
      waitingOn: null,
      remoteDeviceId: member.remoteDeviceId,
      remoteOrigin: member.remoteOrigin,
      remoteTaskId: member.remoteTaskId,
      remoteAttemptId: member.remoteAttemptId,
      remotePermissionRevoked: member.remotePermissionRevoked,
      remoteReceiptKeys: member.remoteReceiptKeys,
      cliId: member.cliId,
      model: member.model,
      effort: member.effort,
      ...(member.policyCap ? { policyCap: member.policyCap } : {}),
      readOnly: member.readOnly,
      repoId,
      workspaceMode: member.workspaceMode,
      cwd: member.cwd,
      worktreePath: member.worktreePath,
      branch: member.branch,
      ownsBranch: member.ownsBranch,
      baseCommit: member.baseCommit,
      taskId: task?.id ?? null,
      swarmSessionId: session.id,
      swarmMemberId: member.id,
      providerSessionId: member.providerSessionId,
      lastOutcomeUnknown: member.lastOutcomeUnknown,
      ...(member.lastOutcomeUnknown ? { lastOutcomeUnknownAt: member.updatedAt } : {}),
      ...(member.lastBoundaryAudit ? { lastBoundaryAudit: member.lastBoundaryAudit } : {}),
      ...(member.gitBaseline ? { gitBaseline: member.gitBaseline } : {}),
      ...(member.gitPendingAction ? { gitPendingAction: member.gitPendingAction } : {}),
      ...(member.integrationId ? { integrationId: member.integrationId } : {}),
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


  override appendPost(session: SwarmSession, input: Omit<SwarmPost, 'seq' | 'swarmId' | 'createdAt'>): SwarmPost {
    const owner = this.owners.get(session.id);
    if (!owner) throw new OrchestrationError('not_found', `Swarm 不存在：${session.id}`);
    this.store.assertWritable(owner);
    if (this.postSnapshots && !this.postSnapshots.has(session.id)) {
      const existing = this.posts.get(session.id);
      this.postSnapshots.set(session.id, existing ? [...existing] : undefined);
    }
    const post = super.appendPost(session, input);
    const task = this.deps.taskForSwarm?.(owner, session.id) ?? null;
    const event = {
      kind: 'swarm-post' as const,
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
    };
    if (this.depth > 0) {
      this.pendingCommits.push(() => this.store.appendBoardEvent(owner, event));
    } else {
      this.store.appendBoardEvent(owner, event);
    }
    return post;
  }
}
