import type { WorkerTimelineChange } from '../orchestration/worker-timeline.js';
import { coordinatorWakeEvents } from '../swarm/swarm-coordinator.js';
import { dispatchSwarmTool } from '../swarm/swarm-http.js';
import type { SwarmService, SwarmServiceDeps } from '../swarm/swarm-service.js';
import type { SwarmCaller, SwarmPost, SwarmSession } from '../swarm/swarm-types.js';
import { assertWorkstreamCallWritable, type WorkstreamCaller } from './workstream-permissions.js';
import { buildWorkstreamSwarmInstructions } from './workstream-swarm-instructions.js';
import { workstreamDeliveryTarget } from './workstream-git-delivery.js';
import { gitScopeKey, type GitDeliveryIssueSink } from '../agent-runtime/git-delivery-tools.js';
import type { WorkstreamStore } from './workstream-store.js';
import type { WorkstreamTaskStore } from './workstream-tasks.js';
import { WorkstreamError, type WorkstreamTask } from './workstream-types.js';
import { assertTaskUnblocked } from './workstream-task-deps.js';
import type { SystemWakeQueue } from '../agent-runtime/wake-queue.js';
import type { GitDeliveryApprovals } from '../agent-runtime/git-delivery-approvals.js';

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
  wakeQueue: SystemWakeQueue;
  getActiveTurnOrigin: (sessionId: string) => ActiveTurnOrigin | null;
  requirePersonTurnConfirmation: (sessionId: string | null, sinceIso: string | null | undefined, actionLabel: string) => string;
  /** The conversation behind the Workstream's Orchestrator credential. */
  orchestratorSessionId: (workstreamId: string) => string;
  /** Re-points the Orchestrator's existing credential at `swarmId` in memory (no restart, same token). */
  bindOrchestratorSwarm: (workstreamId: string, swarmId: string) => void;
  /** The Workstream's Git issue view; nested Swarms report their delivery problems into it. */
  gitIssueSink?: (workstreamId: string) => GitDeliveryIssueSink;
  /** The Workstream approval queue; nested Swarm members ask the same person queue under the Workstream's scope. */
  gitApprovals?: () => GitDeliveryApprovals;
  assertCurrentPlan?: (caller: WorkstreamCaller, args: Record<string, unknown>) => void;
}

type SwarmHooks = Pick<SwarmServiceDeps, 'onChanged' | 'onMemberTimeline' | 'coordinatorTurn' | 'gitOwnerSettings'>;

/** Retired v1 Swarm actions that moved work onto an integration branch (replaced by D7.1 `GitMerge`). */
const HOST_OWNED_SWARM_ACTIONS: ReadonlySet<string> = new Set(['sync', 'land']);
const CLOSED_TASK: ReadonlySet<WorkstreamTask['status']> = new Set(['done', 'canceled']);
/** Done, canceled or deleted: nothing more will be delivered for this task. */
const taskEnded = (task: Pick<WorkstreamTask, 'status' | 'deletedAt'>): boolean => CLOSED_TASK.has(task.status) || Boolean(task.deletedAt);
const MAX_SUMMARY = 8_000;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function clip(text: string, max = MAX_SUMMARY): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Zero-intrusion bridge from Workstreams to the Swarm sub-engine: `electron/swarm/` never
 * learns about Workstream tasks. The bridge subscribes to the existing `onChanged` / `onMemberTimeline`
 * hooks (handed to `SwarmService` at construction through `swarmHooks`) and:
 * - leaves member and post persistence to RuntimeSwarms;
 * - routes `@coordinator` posts into the shared system wake queue (P1) under the Workstream's key,
 *   so no plain-conversation coordinator wake competes for the same Orchestrator conversation.
 */
export class WorkstreamSwarmBridge {
  private service: SwarmService | null = null;
  private readonly syncing = new Set<string>();
  private readonly dirty = new Set<string>();
  private readonly scheduled = new Set<string>();
  private readonly closing = new Set<string>();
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
      // A nested Swarm's members commit and push under their Workstream's person settings (legacy: keep-changes).
      gitOwnerSettings: (swarmId) => {
        const owner = this.workstreamForSwarm(swarmId);
        const ws = owner ? this.host.store.getWorkstream(owner) : undefined;
        if (!ws) return downstream.gitOwnerSettings?.(swarmId) ?? null;
        return {
          config: ws.gitDeliveryConfig ?? null, goal: ws.gitDeliveryGoal ?? null, deliveryTarget: workstreamDeliveryTarget(ws, ws.primaryRepoId),
          scopeKey: gitScopeKey('workstream', ws.id),
          ...(this.host.gitIssueSink ? { issues: this.host.gitIssueSink(ws.id) } : {}),
          ...(this.host.gitApprovals ? { approvals: this.host.gitApprovals() } : {}),
        };
      },
    };
  }

  /** Attaches the SwarmService built with `swarmHooks` and catches up every linked Swarm. */
  attach(service: SwarmService): void {
    this.service = service;
    for (const ws of this.host.store.listWorkstreams()) {
      if (!ws.swarmSessionIds.length || this.host.store.isWorkstreamReadOnly(ws.id)) continue;
      // Reconcile tasks closed or deleted by an older build before restoring the coordinator binding.
      const closedNow: string[] = [];
      for (const task of this.host.tasks.listTasks(ws.id, { includeDeleted: true })) {
        const session = task.swarmSessionId && taskEnded(task) ? service.store.getSession(task.swarmSessionId) : undefined;
        if (!session || session.phase === 'completed') continue;
        this.taskChanged(task);
        if (service.store.getSession(session.id)?.phase === 'completed') closedNow.push(`${session.title}（${task.id}）`);
      }
      if (closedNow.length) {
        try {
          this.host.store.appendBoardEvent(ws.id, {
            kind: 'agent-outcome', from: 'host',
            summary: `启动时关闭了 ${closedNow.length} 个任务已结束的嵌套 Swarm：${clip(closedNow.join('、'), 1_500)}。成员已停止，工作树都保留。`,
          });
        } catch (error) {
          console.warn('[workstream] could not record the Swarms closed at startup:', error);
        }
      }
      for (const swarmId of ws.swarmSessionIds) this.sync(swarmId);
    }
  }

  taskChanged(task: WorkstreamTask): void {
    const id = task.swarmSessionId;
    if (!id || !this.service || this.workstreamForSwarm(id) !== task.workstreamId) return;
    if (!taskEnded(task)) this.closing.delete(id);
    else {
      this.closing.add(id);
      this.sync(id);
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
        if (this.closing.has(swarmId) && this.service.tryComplete(swarmId)) this.closing.delete(swarmId);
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

  /** `@coordinator` posts join the unified wake queue (P1); delivery commits the Swarm's coordinator cursor. */
  private routeCoordinatorPosts(workstreamId: string, session: SwarmSession): void {
    const service = this.requireService();
    if (!session.coordinatorSessionId) return;
    for (const event of coordinatorWakeEvents(service, session, { prefixTitle: true })) this.host.wakeQueue.enqueue(workstreamId, event);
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
        '这个 Workstream 关闭了「Workstream 自动组 Swarm」：只有人用 /swarm 或 /teamwork 明确要求时才能拉起嵌套 Swarm。请改为 SpawnAgent 委派，或先问人。',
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
    if (task) assertTaskUnblocked(task, (id) => this.host.tasks.readTask(workstreamId, id), '拉起 Swarm');
    const repoId = str(args.repoId) ?? task?.repoId ?? workstream.primaryRepoId;
    const repo = workstream.repos.find((r) => r.repoId === repoId);
    if (!repo) throw new WorkstreamError('invalid_argument', repoId ? `仓库未绑定：${repoId}` : '嵌套 Swarm 需要绑定仓库（repoId）。');
    const title = str(args.title) ?? task?.title ?? objective.slice(0, 80);

    const session = await service.prepareSwarm({
      title, objective, repoPath: repo.rootPath,
      ...((repo.kind === 'git' && repo.gitState === 'ready') ? { targetBranch: str(args.targetBranch) ?? repo.defaultBranch ?? undefined } : {}), mode,
      coordinatorSessionId: sessionId, memberCeiling: structuredClone(workstream.autonomy.memberCeiling),
    });
    this.host.assertCurrentPlan?.(caller, args);
    // Git inspection yielded. Revalidate the owner, task and policy before staging a single transaction.
    const latest = this.host.store.getWorkstream(workstreamId);
    if (!latest || latest.status === 'archived' || (!explicit && !latest.autonomy.autoTeamForComplexTasks) ||
        !latest.repos.some(r => r.repoId === repo.repoId && r.rootPath === repo.rootPath)) {
      throw new WorkstreamError('operation_rejected', '工作流状态已变化，请重新发起组队。');
    }
    if (task) {
      task = this.host.tasks.readTask(workstreamId, task.id);
      if (!task || CLOSED_TASK.has(task.status)) throw new WorkstreamError('operation_rejected', '任务已关闭。');
    }
    session.memberCeiling = structuredClone(latest.autonomy.memberCeiling);
    service.store.insertSession(session, workstreamId);
    this.host.store.linkSwarmSession(workstreamId, session.id);
    const link = { kind: 'swarm' as const, swarmSessionId: session.id, label: session.title };
    task = task
      ? this.host.tasks.updateTask(workstreamId, task.id, {
        executionMode: 'swarm', swarmSessionId: session.id, addLinks: [link],
        ...(task.status === 'todo' ? { status: 'in_progress' as const } : {}),
        ...(session.workspaceKind === 'git' && task.deliveryTarget === 'none' ? { deliveryTarget: 'local-main' as const } : {}),
      })
      : this.host.tasks.createTask(workstreamId, {
        title, notes: objective, status: 'in_progress', executionMode: 'swarm', repoId: repo.repoId, swarmSessionId: session.id,
        deliveryTarget: session.workspaceKind === 'folder' ? 'none' : 'local-main', links: [link], createdBySessionId: sessionId,
      });
    const reason = str(args.reason);
    if (session.workspaceKind === 'folder') service.hostPost(session, '[workspace] 普通文件夹模式：可写成员按目录单写者串行运行，回合前后自动保存版本快照。');
    service.hostPost(session, `[start] Workstream Orchestrator 为 ${task.id} 拉起${mode === 'teamwork' ? '先出蓝图的团队' : '嵌套团队'}${reason ? `：${clip(reason, 400)}` : '。'}`);
    this.host.store.appendBoardEvent(workstreamId, {
      kind: 'task-transition', from: caller.role === 'user' ? 'user' : caller.handle, taskId: task.id, swarmSessionId: session.id,
      summary: `${task.id} 升级为嵌套 Swarm ${session.id}（${mode}）${reason ? `：${clip(reason, 400)}` : ''}`,
      refs: [{ type: 'task', value: task.id }],
    });
    await this.host.store.flushWorkstreamDurable(workstreamId);
    this.host.bindOrchestratorSwarm(workstreamId, session.id);
    this.sync(session.id);
    return this.startResult(session, task, false);
  }

  private startResult(session: SwarmSession, task: WorkstreamTask, reused: boolean): Record<string, unknown> {
    const service = this.requireService();
    const others = this.activeSwarms(task.workstreamId, session.coordinatorSessionId ?? null).filter((id) => id !== session.id);
    return {
      swarmId: session.id, taskId: task.id, mode: session.mode, phase: session.phase, reused,
      ...(others.length ? { note: `你同时还在协调 ${others.join('、')}：调用 swarm / post_message / read_board / board_wait 时用 swarmId 指明团队。` } : {}),
      instructions: buildWorkstreamSwarmInstructions(session, task, service.availableClis(), '', service.memberModelGuidance(session.id)),
    };
  }

  // Swarm primitives -------------------------------------------------------------------------------

  /** Unfinished nested Swarms of the Workstream that `sessionId` coordinates. */
  private activeSwarms(workstreamId: string, sessionId: string | null): string[] {
    const service = this.service;
    const workstream = this.host.store.getWorkstream(workstreamId);
    if (!service || !workstream) return [];
    return workstream.swarmSessionIds.filter((id) => {
      const session = service.store.getSession(id);
      return Boolean(session && session.phase !== 'completed' && (!sessionId || session.coordinatorSessionId === sessionId));
    });
  }

  private swarmCallerFor(caller: WorkstreamCaller, args: Record<string, unknown>): SwarmCaller {
    const service = this.requireService();
    if (caller.role === 'orchestrator' || caller.role === 'user') {
      const explicit = str(args.swarmId) ?? null;
      if (caller.role === 'orchestrator' && !explicit) {
        // Several teams at once: never route a call to whichever was started last.
        const active = this.activeSwarms(caller.workstreamId, caller.sessionId ?? null);
        if (active.length > 1) {
          const list = active.map((id) => `${id}（${service.store.getSession(id)?.title ?? ''}）`).join('、');
          throw new WorkstreamError('operation_rejected', `你同时协调着 ${active.length} 个嵌套 Swarm，请用 swarmId 指明是哪一个：${list}。`, { reason: 'swarm_ambiguous', candidates: active });
        }
      }
      const swarmId = explicit ?? caller.swarmId ?? null;
      if (!swarmId) throw new WorkstreamError('operation_rejected', '还没有挂载嵌套 Swarm：先调用 StartTaskSwarm。', { reason: 'no_swarm' });
      if (this.workstreamForSwarm(swarmId) !== caller.workstreamId) throw new WorkstreamError('permission_denied', `Swarm ${swarmId} 不属于这个 Workstream。`, { reason: 'permission_denied' });
      return caller.role === 'orchestrator'
        ? { swarmId, role: 'coordinator', name: 'coordinator', memberId: null, ...(caller.sessionId ? { sessionId: caller.sessionId } : {}) }
        : { swarmId, role: 'user', name: 'user', memberId: null };
    }
    if (caller.role === 'swarm-member') {
      const agent = caller.agentId ? this.host.store.getAgent(caller.workstreamId, caller.agentId) : undefined;
      const member = agent?.swarmMemberId ? service.store.getMember(agent.swarmMemberId) : undefined;
      if (!member || member.state === 'killed') throw new WorkstreamError('operation_rejected', '对应的 Swarm 成员已结束。');
      return { swarmId: member.swarmId, role: member.roleKind, name: member.name, memberId: member.id };
    }
    throw new WorkstreamError('permission_denied', `${caller.role} 不能调用 Swarm 原语。`, { reason: 'permission_denied' });
  }

  /**
   * Proxies one Swarm primitive to `dispatchSwarmTool`. Chat confirmations (`approve_plan`, `grant`) first pass the platform person-turn guard; the Swarm then checks again.
   */
  async dispatch(caller: WorkstreamCaller, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    // Read-only snapshots (I10) keep status / read_board / board_wait; every Swarm change is refused here.
    const readOnly = this.host.store.isWorkstreamReadOnly(caller.workstreamId);
    assertWorkstreamCallWritable(readOnly, tool, args);
    const blocked = str(args.action);
    if (tool === 'swarm' && blocked && HOST_OWNED_SWARM_ACTIONS.has(blocked)) {
      throw new WorkstreamError('operation_rejected', `Workstream 不提供 swarm(action="${blocked}")：成员在自己的工作树里提交（GitCommit），整合只通过 GitMergePreview / GitMerge 在独立的整合工作树里进行，并受人设置的交付上限约束；主机不会自动合入或发布。`, { reason: 'host_owned_step' });
    }
    const service = this.requireService();
    const swarmCaller = this.swarmCallerFor(caller, args);
    const { swarmId: _ignored, ...swarmArgs } = args;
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
