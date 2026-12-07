import type { WorkerTimelineChange } from '../orchestration/worker-timeline.js';
import { buildSwarmCoordinatorInstructions } from '../swarm/swarm-coordinator.js';
import { dispatchSwarmTool } from '../swarm/swarm-http.js';
import type { SwarmService, SwarmServiceDeps } from '../swarm/swarm-service.js';
import type { SwarmCaller, SwarmLandingGate, SwarmMember, SwarmPost, SwarmSession } from '../swarm/swarm-types.js';
import { assertWorkstreamCallWritable, type WorkstreamCaller } from './workstream-permissions.js';
import type { WorkstreamStore } from './workstream-store.js';
import type { WorkstreamTaskStore } from './workstream-tasks.js';
import { WorkstreamError, type WorkstreamAgent, type WorkstreamAgentStatus, type WorkstreamTask } from './workstream-types.js';
import type { WorkstreamWakeQueue } from './workstream-wake-queue.js';

/**
 * Who started the running turn of a conversation and when (`AgentSessionManager.activeTurnOrigin`).
 * `startedAt` may be epoch ms or an ISO string.
 */
export interface ActiveTurnOrigin {
  origin: 'person' | 'system';
  startedAt: string | number;
  prompt?: string;
}

export function turnStartedMs(turn: Pick<ActiveTurnOrigin, 'startedAt'>): number {
  return typeof turn.startedAt === 'number' ? turn.startedAt : Date.parse(turn.startedAt);
}

/** What the bridge needs from the Workstream service (type-only coupling, like the v1 `*Host` seams). */
export interface WorkstreamSwarmBridgeHost {
  store: WorkstreamStore;
  tasks: WorkstreamTaskStore;
  wakeQueue: WorkstreamWakeQueue;
  getActiveTurnOrigin: (sessionId: string) => ActiveTurnOrigin | null;
  requirePersonTurnConfirmation: (sessionId: string | null, sinceIso: string | null | undefined, actionLabel: string) => string;
  /** The conversation behind the Workstream's Orchestrator credential. */
  orchestratorSessionId: (workstreamId: string) => string;
  /** Re-points the Orchestrator's existing credential at `swarmId` in memory (no restart, same token). */
  bindOrchestratorSwarm: (workstreamId: string, swarmId: string) => void;
}

type SwarmHooks = Pick<SwarmServiceDeps, 'onChanged' | 'onMemberTimeline' | 'coordinatorTurn'>;

const SWARM_GATE_REVIEW: ReadonlySet<SwarmLandingGate['status']> = new Set(['awaiting_confirmation']);
const CLOSED_TASK: ReadonlySet<WorkstreamTask['status']> = new Set(['done', 'canceled']);
const MAX_SUMMARY = 8_000;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function clip(text: string, max = MAX_SUMMARY): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Zero-intrusion bridge from Workstreams to the Swarm sub-engine (§5.3.2): `electron/swarm/` never
 * learns about Workstream tasks. The bridge subscribes to the existing `onChanged` / `onMemberTimeline`
 * hooks (handed to `SwarmService` at construction through `swarmHooks`) and:
 * - projects every Swarm post once into the Workstream board (`swarm-post`, keyed by `swarmSeq`);
 * - mirrors members as `swarm-member` / `blind-reviewer` WorkstreamAgents;
 * - writes the landing gate back to the linked task (`awaiting_confirmation` → `in_review`, `published` → `done`);
 * - routes `@coordinator` posts into the unified WorkstreamWakeQueue (P1), so no separate
 *   `SwarmCoordinatorBridge` competes for the same Orchestrator conversation.
 */
export class WorkstreamSwarmBridge {
  private service: SwarmService | null = null;
  private readonly projectedSeq = new Map<string, number>();
  private readonly syncing = new Set<string>();
  private readonly dirty = new Set<string>();
  private readonly scheduled = new Set<string>();
  /** One StartTaskSwarm at a time per task (and per Workstream for task-less starts), so racing calls never create two Swarms. */
  private readonly starting = new Map<string, Promise<unknown>>();
  private closed = false;

  constructor(private readonly host: WorkstreamSwarmBridgeHost) {}

  /**
   * Hooks to pass into `new SwarmService({ ...deps, ...bridge.swarmHooks(downstream) })`. Existing
   * listeners (the renderer's change feed, the plain chat `coordinatorTurn`) keep working through `downstream`.
   */
  swarmHooks(downstream: Partial<SwarmHooks> = {}): SwarmHooks {
    return {
      onChanged: (swarmId, reason) => {
        downstream.onChanged?.(swarmId, reason);
        this.sync(swarmId);
      },
      onMemberTimeline: (change: WorkerTimelineChange) => {
        downstream.onMemberTimeline?.(change);
        // Turn-level changes (begin / end) move a member between running and idle; item deltas do not.
        if (change.item) return;
        const handle = change.timeline.workerHandle;
        const memberId = handle.startsWith('swarm:') ? handle.slice('swarm:'.length) : null;
        const swarmId = memberId ? this.service?.store.getMember(memberId)?.swarmId : undefined;
        if (swarmId) this.scheduleSync(swarmId);
      },
      coordinatorTurn: (sessionId) => {
        const turn = this.host.getActiveTurnOrigin(sessionId);
        if (turn) return { origin: turn.origin, startedAt: turnStartedMs(turn), prompt: turn.prompt ?? '' };
        return downstream.coordinatorTurn?.(sessionId) ?? null;
      },
    };
  }

  /** Attaches the SwarmService built with `swarmHooks` and catches up every linked Swarm. */
  attach(service: SwarmService): void {
    this.service = service;
    for (const ws of this.host.store.listWorkstreams()) {
      for (const swarmId of ws.swarmSessionIds) this.sync(swarmId);
    }
  }

  get swarm(): SwarmService | null {
    return this.service;
  }

  private requireService(): SwarmService {
    if (!this.service) throw new WorkstreamError('operation_rejected', 'Swarm 子引擎尚未接线，无法使用嵌套 Swarm。');
    return this.service;
  }

  workstreamForSwarm(swarmId: string): string | null {
    return this.host.store.listWorkstreams().find((ws) => ws.swarmSessionIds.includes(swarmId))?.id ?? null;
  }

  private taskForSwarm(workstreamId: string, swarmId: string): WorkstreamTask | null {
    return this.host.tasks.listTasks(workstreamId).find((t) => t.swarmSessionId === swarmId) ?? null;
  }

  // Projection -----------------------------------------------------------------------------------

  private scheduleSync(swarmId: string): void {
    if (this.closed || this.scheduled.has(swarmId)) return;
    this.scheduled.add(swarmId);
    setImmediate(() => {
      this.scheduled.delete(swarmId);
      this.sync(swarmId);
    });
  }

  /** Brings the Workstream view of one nested Swarm up to date. Idempotent and re-entrancy safe. */
  sync(swarmId: string): void {
    if (this.closed || !this.service) return;
    if (this.syncing.has(swarmId)) {
      this.dirty.add(swarmId);
      return;
    }
    const workstreamId = this.workstreamForSwarm(swarmId);
    if (!workstreamId || this.host.store.isWorkstreamReadOnly(workstreamId)) return;
    this.syncing.add(swarmId);
    try {
      do {
        this.dirty.delete(swarmId);
        const session = this.service.store.getSession(swarmId);
        if (!session) return;
        const task = this.taskForSwarm(workstreamId, swarmId);
        this.step(() => this.projectPosts(workstreamId, session, task));
        this.step(() => this.mirrorMembers(workstreamId, session, task));
        this.step(() => this.writeBackGate(workstreamId, session, task));
        this.step(() => this.routeCoordinatorPosts(workstreamId, session));
      } while (this.dirty.has(swarmId) && !this.closed);
    } finally {
      this.syncing.delete(swarmId);
    }
  }

  private step(fn: () => void): void {
    try {
      fn();
    } catch (error) {
      console.warn('[workstream] swarm bridge sync failed:', error);
    }
  }

  private lastProjectedSeq(workstreamId: string, swarmId: string): number {
    const cached = this.projectedSeq.get(swarmId);
    if (cached !== undefined) return cached;
    const last = this.host.store.listBoardEvents(workstreamId, { includeArchived: true })
      .filter((e) => e.kind === 'swarm-post' && e.swarmSessionId === swarmId)
      .reduce((max, e) => Math.max(max, e.swarmSeq ?? 0), 0);
    this.projectedSeq.set(swarmId, last);
    return last;
  }

  private projectPosts(workstreamId: string, session: SwarmSession, task: WorkstreamTask | null): void {
    const service = this.requireService();
    let last = this.lastProjectedSeq(workstreamId, session.id);
    for (const post of service.store.listPosts(session.id)) {
      if (post.seq <= last) continue;
      this.host.store.appendBoardEvent(workstreamId, {
        kind: 'swarm-post',
        channel: post.channel,
        from: post.from,
        ...(post.mentions.length ? { to: [...post.mentions] } : {}),
        summary: clip(post.text || '(empty)'),
        taskId: task?.id ?? null,
        swarmSessionId: session.id,
        swarmSeq: post.seq,
        refs: post.refs.map((seq) => ({ type: 'seq' as const, value: String(seq) })),
        ...(post.blindScopeMemberId ? { blindScopeAgentId: this.mirrorAgentId(workstreamId, post.blindScopeMemberId) ?? `swarm:${post.blindScopeMemberId}` } : {}),
      });
      last = post.seq;
      this.projectedSeq.set(session.id, last);
    }
  }

  private mirrorAgentId(workstreamId: string, memberId: string): string | null {
    return this.host.store.listAgents(workstreamId, { includeArchived: true }).find((a) => a.swarmMemberId === memberId)?.id ?? null;
  }

  private uniqueHandle(workstreamId: string, name: string): string {
    const taken = new Set(this.host.store.listAgents(workstreamId, { includeArchived: true })
      .filter((a) => a.archived !== 'computer-deleted').map((a) => a.handle));
    if (!taken.has(name)) return name;
    for (let n = 2; ; n += 1) {
      const candidate = `${name.slice(0, 28)}-${n}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /** SwarmMember state → Workstream run state (§5.1). */
  private mirrorStatus(member: SwarmMember): WorkstreamAgentStatus {
    const live = this.requireService().liveState(member);
    if (live === 'working') return 'running';
    return member.pendingWakeSeqs.length > 0 ? 'pending' : 'idle';
  }

  private mirrorMembers(workstreamId: string, session: SwarmSession, task: WorkstreamTask | null): void {
    const service = this.requireService();
    const agents = this.host.store.listAgents(workstreamId, { includeArchived: true });
    for (const member of service.store.listMembers(session.id)) {
      let agent: WorkstreamAgent | undefined = agents.find((a) => a.swarmMemberId === member.id);
      if (!agent) {
        if (member.state === 'killed') continue;
        agent = this.host.store.insertAgent(workstreamId, {
          role: member.roleKind === 'blind-reviewer' ? 'blind-reviewer' : 'swarm-member',
          title: `@${member.name}（${session.title}）`,
          handle: this.uniqueHandle(workstreamId, member.name),
          cliId: member.cliId,
          cwd: member.cwd,
          model: member.model,
          effort: member.effort,
          readOnly: member.readOnly,
          repoId: task?.repoId ?? null,
          workspaceMode: member.workspaceMode,
          worktreePath: member.worktreePath,
          branch: member.branch,
          ownsBranch: false,
          baseCommit: member.baseCommit,
          taskId: task?.id ?? null,
          swarmSessionId: session.id,
          swarmMemberId: member.id,
          providerSessionId: member.providerSessionId,
        });
      }
      if (member.state === 'killed') {
        if (agent.archived === 'computer-deleted') continue;
        if (agent.status !== 'idle' || agent.waitingOn) this.host.store.updateAgent(workstreamId, agent.id, { status: 'idle', waitingOn: null });
        this.host.store.archiveAgent(workstreamId, agent.id, { keepWorkspace: false, force: true });
        continue;
      }
      const status = this.mirrorStatus(member);
      const patch = {
        ...(status !== agent.status ? { status } : {}),
        ...(member.providerSessionId !== agent.providerSessionId ? { providerSessionId: member.providerSessionId } : {}),
        ...(member.worktreePath !== agent.worktreePath ? { worktreePath: member.worktreePath } : {}),
        ...(member.turnCount !== agent.turnCount ? { turnCount: member.turnCount } : {}),
        ...(member.lastTurnText !== agent.lastTurnText ? { lastTurnText: member.lastTurnText } : {}),
        ...(member.lastError !== agent.lastError ? { lastError: member.lastError } : {}),
        ...(member.authorCliHistory.join() !== agent.authorCliHistory.join() ? { authorCliHistory: [...member.authorCliHistory] } : {}),
      };
      if (Object.keys(patch).length === 0) continue;
      // A mirror whose Workstream crash flag is still set stays idle until a person acknowledges it;
      // the Swarm itself remains the authority over the member's I4 state.
      if (agent.lastOutcomeUnknown && (status === 'running' || status === 'pending')) delete (patch as { status?: unknown }).status;
      if (Object.keys(patch).length) this.host.store.updateAgent(workstreamId, agent.id, patch);
    }
  }

  private writeBackGate(workstreamId: string, session: SwarmSession, task: WorkstreamTask | null): void {
    if (!task || task.deletedAt) return;
    const gate = session.landingGate;
    const previous = task.landingGate ?? null;
    if (JSON.stringify(previous) === JSON.stringify(gate)) return;
    const entering = previous?.status !== gate.status;
    const status = SWARM_GATE_REVIEW.has(gate.status) && task.status !== 'in_review' && !CLOSED_TASK.has(task.status)
      ? 'in_review' as const
      : gate.status === 'published' && !CLOSED_TASK.has(task.status) ? 'done' as const : undefined;
    this.host.tasks.updateTask(workstreamId, task.id, { landingGate: structuredClone(gate), ...(status ? { status } : {}) });
    if (entering && gate.status === 'awaiting_confirmation') {
      this.host.store.appendBoardEvent(workstreamId, {
        kind: 'landing', from: 'host', taskId: task.id, swarmSessionId: session.id,
        summary: `${task.id} 的嵌套 Swarm 出口闸门已全部绿灯（集成头 ${gate.headCommit?.slice(0, 10) ?? '?'}），等待人确认合入 ${session.targetBranch}。`,
        refs: [{ type: 'task', value: task.id }],
      });
    }
    if (entering && gate.status === 'published') {
      this.host.store.appendBoardEvent(workstreamId, {
        kind: 'landing', from: 'host', taskId: task.id, swarmSessionId: session.id,
        summary: `${task.id} 已发布到本地 ${session.targetBranch} @ ${gate.publishedCommit?.slice(0, 10) ?? '(no changes)'}（未推送远端）。`,
        refs: [{ type: 'task', value: task.id }],
      });
    }
  }

  /** `@coordinator` posts join the unified wake queue (P1); delivery commits the Swarm's coordinator cursor. */
  private routeCoordinatorPosts(workstreamId: string, session: SwarmSession): void {
    const service = this.requireService();
    if (!session.coordinatorSessionId) return;
    const seen = session.coordinatorSeenSeq ?? 0;
    const pending = service.store.listPosts(session.id)
      .filter((p) => p.seq > seen && p.from !== 'coordinator' && p.mentions.includes('coordinator'));
    for (const post of pending) {
      this.host.wakeQueue.enqueue(workstreamId, {
        priority: 'P1',
        kind: 'swarm-post',
        text: `[Swarm ${session.title}] #${post.seq} @${post.from}: ${post.text}`,
        dedupeKey: `swarm:${session.id}:${post.seq}`,
        consume: () => service.markCoordinatorSeen(session.id, post.seq),
        stale: () => (service.store.getSession(session.id)?.coordinatorSeenSeq ?? 0) >= post.seq,
      });
    }
  }

  /**
   * After a restart the Orchestrator's credential has no Swarm bound. It is rebound only when exactly
   * one unfinished Swarm of this Workstream is coordinated by `sessionId`; with several, nothing is
   * bound (old requests are never routed to whichever came last) and StartTaskSwarm(taskId) picks one.
   */
  restoreOrchestratorBinding(workstreamId: string, sessionId: string): { swarmId: string | null; candidates: string[] } {
    const service = this.service;
    const workstream = this.host.store.getWorkstream(workstreamId);
    if (!service || !workstream) return { swarmId: null, candidates: [] };
    const candidates = workstream.swarmSessionIds.filter((id) => {
      const session = service.store.getSession(id);
      return Boolean(session && session.phase !== 'completed' && session.coordinatorSessionId === sessionId);
    });
    if (candidates.length !== 1) return { swarmId: null, candidates };
    this.host.bindOrchestratorSwarm(workstreamId, candidates[0]!);
    return { swarmId: candidates[0]!, candidates };
  }

  // StartTaskSwarm ---------------------------------------------------------------------------------

  /**
   * Starts (or reuses) a nested Swarm for a task and hot-binds it to the Orchestrator's existing
   * credential, so the same MCP process can call the Swarm primitives right away (no restart).
   */
  async startTaskSwarm(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const key = `${caller.workstreamId}:${str(args.taskId) ?? '*'}`;
    for (;;) {
      const running = this.starting.get(key);
      if (!running) break;
      await running.catch(() => undefined);
    }
    const run = this.startTaskSwarmOnce(caller, args);
    this.starting.set(key, run);
    try {
      return await run;
    } finally {
      if (this.starting.get(key) === run) this.starting.delete(key);
    }
  }

  private async startTaskSwarmOnce(caller: WorkstreamCaller, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const service = this.requireService();
    const workstreamId = caller.workstreamId;
    const workstream = this.host.store.getWorkstream(workstreamId);
    if (!workstream) throw new WorkstreamError('not_found', `Workstream 不存在：${workstreamId}`);
    this.host.store.assertWritable(workstreamId);
    if (args.mode !== undefined && args.mode !== 'swarm' && args.mode !== 'teamwork') {
      throw new WorkstreamError('invalid_argument', `mode 只能是 swarm 或 teamwork：${String(args.mode)}`);
    }
    const mode = args.mode === 'teamwork' ? 'teamwork' : 'swarm';
    const objective = str(args.objective);
    if (!objective) throw new WorkstreamError('invalid_argument', 'StartTaskSwarm 需要 objective。');
    const sessionId = caller.role === 'orchestrator' ? caller.sessionId : this.host.orchestratorSessionId(workstreamId);
    if (!sessionId) throw new WorkstreamError('operation_rejected', '没有可绑定的 Orchestrator 会话。');
    const turn = caller.role === 'orchestrator' ? this.host.getActiveTurnOrigin(sessionId) : null;
    const explicit = caller.role === 'user' || (turn?.origin === 'person' && /^\s*\/(?:swarm|teamwork)\b/i.test(turn.prompt ?? ''));
    if (!explicit && !workstream.autonomy.autoTeamForComplexTasks) {
      throw new WorkstreamError(
        'operation_rejected',
        '这个 Workstream 关闭了「复杂任务自动组队」：只有人用 /swarm 或 /teamwork 明确要求时才能拉起嵌套 Swarm。请改为 SpawnAgent 委派，或先问人。',
        { reason: 'auto_team_disabled' },
      );
    }

    let task = str(args.taskId) ? this.host.tasks.readTask(workstreamId, str(args.taskId)!) : null;
    if (str(args.taskId) && !task) throw new WorkstreamError('not_found', `任务不存在：${String(args.taskId)}`);
    if (task && CLOSED_TASK.has(task.status)) throw new WorkstreamError('operation_rejected', `${task.id} 已${task.status === 'done' ? '完成' : '取消'}，不能再拉起 Swarm。`);
    const existing = task?.swarmSessionId ? service.store.getSession(task.swarmSessionId) : undefined;
    if (task && existing && existing.phase !== 'completed') {
      if (existing.coordinatorSessionId !== sessionId) service.bindCoordinatorSession(existing.id, sessionId);
      this.host.store.linkSwarmSession(workstreamId, existing.id);
      this.host.bindOrchestratorSwarm(workstreamId, existing.id);
      this.sync(existing.id);
      return this.startResult(existing, task, true);
    }
    const repoId = str(args.repoId) ?? task?.repoId ?? workstream.primaryRepoId;
    const repo = workstream.repos.find((r) => r.repoId === repoId);
    if (!repo) throw new WorkstreamError('invalid_argument', repoId ? `仓库未绑定：${repoId}` : '嵌套 Swarm 需要绑定仓库（repoId）。');
    const title = str(args.title) ?? task?.title ?? objective.slice(0, 80);

    const session = await service.createSwarm({
      title, objective, repoPath: repo.rootPath, targetBranch: str(args.targetBranch) ?? repo.defaultBranch, mode,
      coordinatorSessionId: sessionId, memberCeiling: { ...workstream.autonomy.memberCeiling },
    });
    this.host.store.linkSwarmSession(workstreamId, session.id);
    const link = { kind: 'swarm' as const, swarmSessionId: session.id, label: session.title };
    task = task
      ? this.host.tasks.updateTask(workstreamId, task.id, {
        executionMode: 'swarm', swarmSessionId: session.id, addLinks: [link],
        ...(task.status === 'todo' ? { status: 'in_progress' as const } : {}),
        ...(task.deliveryTarget === 'none' ? { deliveryTarget: 'local-main' as const } : {}),
      })
      : this.host.tasks.createTask(workstreamId, {
        title, notes: objective, status: 'in_progress', executionMode: 'swarm', repoId: repo.repoId, swarmSessionId: session.id,
        deliveryTarget: 'local-main', links: [link], createdBySessionId: sessionId,
      });
    const reason = str(args.reason);
    service.hostPost(session, `[start] Workstream Orchestrator 为 ${task.id} 拉起${mode === 'teamwork' ? '先出蓝图的团队' : '嵌套团队'}${reason ? `：${clip(reason, 400)}` : '。'}`);
    this.host.store.appendBoardEvent(workstreamId, {
      kind: 'task-transition', from: caller.role === 'user' ? 'user' : caller.handle, taskId: task.id, swarmSessionId: session.id,
      summary: `${task.id} 升级为嵌套 Swarm ${session.id}（${mode}）${reason ? `：${clip(reason, 400)}` : ''}`,
      refs: [{ type: 'task', value: task.id }],
    });
    this.host.bindOrchestratorSwarm(workstreamId, session.id);
    this.sync(session.id);
    return this.startResult(session, task, false);
  }

  private startResult(session: SwarmSession, task: WorkstreamTask, reused: boolean): Record<string, unknown> {
    const service = this.requireService();
    return {
      swarmId: session.id, taskId: task.id, mode: session.mode, phase: session.phase, reused,
      instructions: [
        buildSwarmCoordinatorInstructions(session, service.availableClis()),
        '',
        `Workstream link: this Swarm delivers ${task.id}. Its landing gate is mirrored onto the task (in_review when it waits for the person, done once published). Keep using the Workstream tools for everything outside this Swarm.`,
      ].join('\n'),
    };
  }

  // Swarm primitives -------------------------------------------------------------------------------

  private swarmCallerFor(caller: WorkstreamCaller, args: Record<string, unknown>): SwarmCaller {
    const service = this.requireService();
    if (caller.role === 'orchestrator' || caller.role === 'user') {
      const swarmId = caller.swarmId ?? (caller.role === 'user' ? str(args.swarmId) ?? null : null);
      if (!swarmId) throw new WorkstreamError('operation_rejected', '还没有挂载嵌套 Swarm：先调用 StartTaskSwarm。', { reason: 'no_swarm' });
      if (this.workstreamForSwarm(swarmId) !== caller.workstreamId) throw new WorkstreamError('permission_denied', `Swarm ${swarmId} 不属于这个 Workstream。`, { reason: 'permission_denied' });
      return caller.role === 'orchestrator'
        ? { swarmId, role: 'coordinator', name: 'coordinator', memberId: null, ...(caller.sessionId ? { sessionId: caller.sessionId } : {}) }
        : { swarmId, role: 'user', name: 'user', memberId: null };
    }
    if (caller.role === 'swarm-member' || caller.role === 'blind-reviewer') {
      const agent = caller.agentId ? this.host.store.getAgent(caller.workstreamId, caller.agentId) : undefined;
      const member = agent?.swarmMemberId ? service.store.getMember(agent.swarmMemberId) : undefined;
      if (!member || member.state === 'killed') throw new WorkstreamError('operation_rejected', '对应的 Swarm 成员已结束。');
      return { swarmId: member.swarmId, role: member.roleKind, name: member.name, memberId: member.id };
    }
    throw new WorkstreamError('permission_denied', `${caller.role} 不能调用 Swarm 原语。`, { reason: 'permission_denied' });
  }

  /**
   * Enforces parent task `deliveryTarget === 'local-main'` on every nested Swarm publish entry point
   * (chat `publish_to_main`, `workstream:confirm-landing`, and `swarm:confirm-publish`, P1-05).
   * Plain S2 Swarms not owned by any Workstream are unaffected.
   */
  assertSwarmAllowsLocalMainPublish(swarmId: string): void {
    const workstreamId = this.workstreamForSwarm(swarmId);
    if (!workstreamId) return;
    const task = this.taskForSwarm(workstreamId, swarmId);
    if (task && task.deliveryTarget !== 'local-main') {
      throw new WorkstreamError(
        'operation_rejected',
        `${task.id} 的交付目标为 ${task.deliveryTarget}（非 local-main），禁止合入本地主线分支。`,
        { reason: 'delivery_target_not_local_main', taskId: task.id, deliveryTarget: task.deliveryTarget },
      );
    }
  }

  /**
   * Proxies one Swarm primitive to `dispatchSwarmTool`. Chat confirmations (`approve_plan`, `grant`,
   * `publish_to_main(confirmHead)`) first pass the platform person-turn guard; the Swarm then checks again.
   */
  async dispatch(caller: WorkstreamCaller, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    // Read-only snapshots (I10) keep status / read_board / board_wait; every Swarm change is refused here.
    const readOnly = this.host.store.isWorkstreamReadOnly(caller.workstreamId);
    assertWorkstreamCallWritable(readOnly, tool, args);
    const service = this.requireService();
    const swarmCaller = this.swarmCallerFor(caller, args);
    if (tool === 'publish_to_main') {
      this.assertSwarmAllowsLocalMainPublish(swarmCaller.swarmId);
    }
    const { swarmId: _ignored, taskId: _ignoredTaskId, ...swarmArgs } = args;
    if (caller.role === 'orchestrator') {
      const session = service.requireSession(swarmCaller.swarmId);
      const action = str(args.action);
      if (tool === 'swarm' && action === 'approve_plan') {
        if (!session.plan || session.plan.approvedAt) throw new WorkstreamError('operation_rejected', '没有待确认的蓝图。');
        this.host.requirePersonTurnConfirmation(caller.sessionId, session.plan.proposedAt, '启动团队');
      } else if (tool === 'swarm' && action === 'grant') {
        const member = service.requireMember(session.id, str(args.name) ?? '');
        const request = member.grantRequests?.find((r) => r.id === str(args.request));
        if (!request) throw new WorkstreamError('not_found', `@${member.name} 没有编号为 ${String(args.request)} 的权限请求。`);
        this.host.requirePersonTurnConfirmation(caller.sessionId, request.at, '放行权限');
      } else if (tool === 'publish_to_main' && str(args.confirmHead)) {
        const gate = session.landingGate;
        if (gate.status !== 'awaiting_confirmation' || !gate.awaitingSince) {
          throw new WorkstreamError('operation_rejected', '出口闸门还没有等待人确认，不能转达合入确认。');
        }
        this.host.requirePersonTurnConfirmation(caller.sessionId, gate.awaitingSince, '合入主线');
      }
    }
    try {
      return await dispatchSwarmTool(service, swarmCaller, tool, swarmArgs, signal, { persistCursor: !readOnly });
    } finally {
      if (!readOnly) this.sync(swarmCaller.swarmId);
    }
  }

  /** Posts visible to the Orchestrator since `seq` (used by tests and the renderer adapter). */
  listPosts(swarmId: string): readonly SwarmPost[] {
    return this.requireService().store.listPosts(swarmId);
  }

  close(): void {
    this.closed = true;
  }
}
