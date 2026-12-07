import { ipcMain } from 'electron';
import { z } from 'zod';
import type { AgentTurnAttachment } from '../orchestration/agent-session-driver.js';
import { WorkerTimelinePatchCoalescer, type WorkerTimelineChange, type WorkerTimelineSnapshot } from '../orchestration/worker-timeline.js';
import type { SwarmService } from '../swarm/swarm-service.js';
import type { SwarmCaller } from '../swarm/swarm-types.js';
import type { WorkstreamService } from '../workstream/workstream-service.js';
import { WorkstreamError, type WorkstreamAutonomyConfig } from '../workstream/workstream-types.js';
import { buildWorkstreamSnapshot } from '../workstream/workstream-view.js';
import type { IpcContext } from './context.js';
import { handleSecure, mainWindowSenderPolicy, type SenderPolicy } from './validators.js';

const workstreamId = z.string().regex(/^ws_[a-z0-9]{6,32}$/);
const agentId = z.string().regex(/^wsa_[a-z0-9]{6,32}$/);
const taskId = z.string().regex(/^TASK-[1-9]\d{0,8}$/);
const swarmId = z.string().regex(/^sw_[A-Za-z0-9_-]{1,64}$/);
const absolutePath = z.string().min(1).max(1_024).refine((p) => /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(p), 'absolute path required');
const docPath = z.string().min(1).max(512);
const attachments = z.array(z.discriminatedUnion('type', [
  z.object({ type: z.literal('skill'), name: z.string().min(1).max(200), path: absolutePath }).strict(),
  z.object({ type: z.literal('localImage'), path: absolutePath, name: z.string().max(260).optional() }).strict(),
  z.object({ type: z.literal('file'), path: absolutePath, name: z.string().max(260).optional() }).strict(),
])).max(20);
const askAnswers = z.record(
  z.string().regex(/^\d{1,2}$/),
  z.object({ selectedLabels: z.array(z.string().max(200)).max(20), customText: z.string().max(4_000).optional() }).strict(),
);
export const WORKSTREAM_CHANGE_THROTTLE_MS = 120;
export const WORKSTREAM_TIMELINE_PATCH_MS = 40;

export interface WorkstreamIpcHost {
  service: WorkstreamService;
  swarm?: SwarmService | null;
  /** The resident Orchestrator conversation (AgentSessionManager id) of a Workstream, if one exists. */
  orchestratorSessionId: (workstreamId: string) => string | null;
  /** Returns that conversation, creating and binding it on first use. */
  ensureOrchestratorSession: (workstreamId: string) => Promise<string>;
  /** The person's message in the Orchestrator conversation (it clears the Orchestrator's own unknown outcome). */
  sendToOrchestrator: (sessionId: string, input: { text: string; attachments?: AgentTurnAttachment[]; steer?: boolean }) => Promise<{ accepted: boolean; queued?: boolean }>;
  interruptOrchestrator?: (sessionId: string) => Promise<boolean>;
  orchestratorTimeline?: (sessionId: string) => WorkerTimelineSnapshot | null;
  /** Live timeline patches of standalone sub-agents. */
  onAgentTimeline?: (listener: (change: WorkerTimelineChange) => void) => () => void;
  /** Resolves a folder to its Git root and default branch (null: not a repository). */
  resolveRepo?: (path: string) => Promise<{ rootPath: string; defaultBranch: string } | null>;
  /** Default Orchestrator CLI and autonomy for a new Workstream (app settings, I3). */
  defaultOrchestratorCli?: () => string | undefined;
  defaultAutonomy?: () => Partial<WorkstreamAutonomyConfig>;
  /** After `/swarm` or `/teamwork` mounted a nested Swarm: tell the Orchestrator in its conversation. */
  announceSwarmStart?: (input: { workstreamId: string; sessionId: string; swarmId: string; taskId: string; mode: 'swarm' | 'teamwork'; objective: string }) => Promise<void>;
  /**
   * The same attachment / skill authorization as `agent-sessions:send` (files saved for that
   * session, skills listed for its folder), run before anything reaches the provider.
   */
  checkAttachments?: (sessionId: string, attachments: readonly AgentTurnAttachment[]) => Promise<void>;
  /** Overrides the main-window sender policy (tests). */
  authorize?: SenderPolicy;
}

/**
 * `workstream:*` IPC, parallel to `swarm:*` (docs/workstreams-plan-a-architecture.md §6.3). Every
 * action is taken as the person (`role: 'user'`): identity comes from the sender check, never from
 * renderer arguments, and every high-risk action names the real (workstreamId, agentId, requestId).
 */
export function registerWorkstreamIpc(ctx: IpcContext, host: WorkstreamIpcHost): { dispose: () => void } {
  const authorize = host.authorize ?? mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);
  const secure = <T extends z.ZodTypeAny>(name: string, schema: T, handler: (input: z.infer<T>) => unknown) =>
    handleSecure(`workstream:${name}`, {
      authorize, schema,
      handler: async (input) => ({ ok: true, ...(await handler(input) as Record<string, unknown>) }),
    });
  const { service } = host;
  const person = (id: string) => service.personCaller(id);
  /** I10: newer-version snapshots open read-only; side effects are refused before anything starts. */
  const writable = (id: string) => {
    if (service.store.isWorkstreamReadOnly(id)) throw new WorkstreamError('state_read_only', '这个 Workstream 的快照来自更新版本，只能查看。', { reason: 'state_read_only' });
    service.store.assertWritable(id);
  };
  const agentOf = (wsId: string, id: string) => {
    const agent = service.store.getAgent(wsId, id);
    if (!agent) throw new WorkstreamError('not_found', `Agent 不存在：${id}`);
    return agent;
  };
  const requireSwarm = (): SwarmService => {
    if (!host.swarm) throw new WorkstreamError('operation_rejected', 'Swarm 子引擎不可用。');
    return host.swarm;
  };
  const swarmOfWorkstream = (wsId: string, id: string) => {
    if (!service.store.getWorkstream(wsId)?.swarmSessionIds.includes(id)) throw new WorkstreamError('permission_denied', `Swarm ${id} 不属于这个 Workstream。`);
    service.store.assertWritable(wsId);
    return id;
  };

  // Reads ----------------------------------------------------------------------------------------
  secure('snapshot', z.object({ workstreamId: workstreamId.optional() }).strict(), async (input) => ({
    snapshot: await buildWorkstreamSnapshot(service, {
      workstreamId: input.workstreamId ?? null, swarm: host.swarm ?? null, orchestratorSessionId: host.orchestratorSessionId,
    }),
  }));
  secure('board-since', z.object({
    workstreamId, since: z.number().int().min(0), limit: z.number().int().min(1).max(500), channel: z.string().max(40).optional(),
  }).strict(), (input) => {
    const events = service.store.listBoardEvents(input.workstreamId, { since: input.since, limit: input.limit, includeArchived: true })
      .filter((e) => !input.channel || e.channel === input.channel);
    const headSeq = (service.store.getWorkstream(input.workstreamId)?.nextBoardSeq ?? 1) - 1;
    return { headSeq, events };
  });
  secure('agent-timeline', z.object({ workstreamId, agentId }).strict(), (input) => {
    const agent = agentOf(input.workstreamId, input.agentId);
    if (agent.role === 'orchestrator') {
      const sessionId = host.orchestratorSessionId(input.workstreamId);
      return { timeline: sessionId ? host.orchestratorTimeline?.(sessionId) ?? null : null };
    }
    if (agent.swarmMemberId) return { timeline: host.swarm?.memberTimeline(agent.swarmMemberId) ?? null };
    return { timeline: service.agentTimeline(agent.id) };
  });

  // Workstreams and repositories ------------------------------------------------------------------
  const resolveRepo = async (path: string) => {
    const resolved = host.resolveRepo ? await host.resolveRepo(path) : { rootPath: path, defaultBranch: 'main' };
    if (!resolved) throw new WorkstreamError('invalid_argument', `不是 Git 仓库：${path}`);
    return resolved;
  };
  secure('set-active', z.object({ workstreamId }).strict(), (input) => {
    service.store.setActiveWorkstream(input.workstreamId);
    return {};
  });
  secure('create', z.object({
    title: z.string().trim().min(1).max(200), goal: z.string().max(4_000), repoPaths: z.array(absolutePath).min(1).max(12),
    cliId: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/).optional(),
  }).strict(), async (input) => {
    const repos = [];
    for (const path of input.repoPaths) {
      const repo = await resolveRepo(path);
      repos.push({ rootPath: repo.rootPath, defaultBranch: repo.defaultBranch });
    }
    const cliId = input.cliId ?? host.defaultOrchestratorCli?.();
    const workstream = service.store.createWorkstream({
      title: input.title, goal: input.goal, repos, ...(cliId ? { cliId } : {}), autonomy: host.defaultAutonomy?.() ?? {},
    });
    service.store.setActiveWorkstream(workstream.id);
    return { workstream: service.store.getWorkstream(workstream.id) };
  });
  secure('bind-repo', z.object({ workstreamId, repoPath: absolutePath, label: z.string().trim().min(1).max(120).optional() }).strict(), async (input) => {
    const repo = await resolveRepo(input.repoPath);
    return { repo: service.store.bindRepo(input.workstreamId, { rootPath: repo.rootPath, defaultBranch: repo.defaultBranch, ...(input.label ? { label: input.label } : {}) }) };
  });
  secure('unbind-repo', z.object({ workstreamId, repoId: z.string().min(1).max(120) }).strict(), (input) => ({
    removed: service.store.unbindRepo(input.workstreamId, input.repoId),
  }));
  // D1: read-only import of the legacy sidebar folders into the built-in 「未分类 Workstream」 (the old data stays as it is).
  secure('import-legacy', z.object({ directories: z.array(absolutePath).max(50) }).strict(), async (input) => {
    const defaultId = service.store.getDefaultWorkstreamId();
    const ws = defaultId ? service.store.getWorkstream(defaultId) : undefined;
    if (!ws) throw new WorkstreamError('not_found', '默认的「未分类 Workstream」不存在。');
    const imported: string[] = [];
    const skipped: string[] = [];
    for (const path of input.directories) {
      const repo = host.resolveRepo ? await host.resolveRepo(path).catch(() => null) : { rootPath: path, defaultBranch: 'main' };
      const bound = service.store.getWorkstream(ws.id)!.repos;
      const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
      if (!repo || bound.some((r) => same(r.rootPath, repo.rootPath))) {
        skipped.push(path);
        continue;
      }
      try {
        service.store.bindRepo(ws.id, { rootPath: repo.rootPath, defaultBranch: repo.defaultBranch });
        imported.push(repo.rootPath);
      } catch {
        skipped.push(path);
      }
    }
    return { workstreamId: ws.id, imported, skipped };
  });
  secure('ensure-orchestrator', z.object({ workstreamId }).strict(), async (input) => {
    // Starting the Orchestrator CLI is a side effect: refused on a read-only Workstream (I10).
    writable(input.workstreamId);
    return { sessionId: await host.ensureOrchestratorSession(input.workstreamId) };
  });

  // Conversation, tasks and decisions (always as the person) ----------------------------------------
  secure('send-to-agent', z.object({
    workstreamId, agentId, text: z.string().trim().min(1).max(100_000), taskId: taskId.optional(),
    attachments: attachments.optional(), steer: z.boolean().optional(),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    const agent = agentOf(input.workstreamId, input.agentId);
    if (input.attachments?.length && agent.role !== 'orchestrator') {
      throw new WorkstreamError('invalid_argument', '子 Agent 的消息暂不支持附件。');
    }
    if (agent.role === 'orchestrator') {
      const sessionId = await host.ensureOrchestratorSession(input.workstreamId);
      if (input.attachments?.length) {
        if (!host.checkAttachments) throw new WorkstreamError('invalid_argument', '当前环境不支持附件。');
        await host.checkAttachments(sessionId, input.attachments);
      }
      const delivery = await host.sendToOrchestrator(sessionId, {
        text: input.text, ...(input.attachments ? { attachments: input.attachments } : {}), ...(input.steer ? { steer: true } : {}),
      });
      return { accepted: delivery.accepted, queued: delivery.queued ?? false };
    }
    const result = await service.personSendToAgent(input.workstreamId, agent.id, input.text, input.taskId ? { taskId: input.taskId } : {});
    return { accepted: true, result };
  });
  secure('interrupt-agent', z.object({ workstreamId, agentId }).strict(), async (input) => {
    writable(input.workstreamId);
    const agent = agentOf(input.workstreamId, input.agentId);
    if (agent.role === 'orchestrator') {
      const sessionId = host.orchestratorSessionId(input.workstreamId);
      return { interrupted: sessionId && host.interruptOrchestrator ? await host.interruptOrchestrator(sessionId) : false };
    }
    const result = await service.personInterruptAgent(input.workstreamId, agent.id);
    return { interrupted: result.interrupted === true, result };
  });
  secure('rename-agent', z.object({ workstreamId, agentId, title: z.string().trim().min(1).max(200) }).strict(), (input) => ({
    agent: service.renameAgent(person(input.workstreamId), { sessionId: input.agentId, title: input.title }).agent,
  }));
  secure('answer-ask-user', z.object({ workstreamId, askId: z.string().regex(/^ask_[A-Za-z0-9_-]{4,64}$/), answers: askAnswers.nullable() }).strict(), (input) => (
    input.answers
      ? service.answerAskUser(input.workstreamId, input.askId, Object.fromEntries(Object.entries(input.answers).map(([k, v]) => [Number(k), v])))
      : service.dismissAskUser(input.workstreamId, input.askId)
  ));
  secure('respond-permission', z.object({
    workstreamId, agentId, requestId: z.string().regex(/^perm_[a-f0-9]{4,32}$/), allow: z.boolean(), reason: z.string().max(1_000).optional(),
  }).strict(), (input) => {
    writable(input.workstreamId);
    if (input.allow) return { resolved: true, result: service.grantAgentPermission(input.workstreamId, input.agentId, input.requestId, { via: 'ui' }) };
    return { resolved: service.denyAgentPermission(input.workstreamId, input.agentId, input.requestId, input.reason) };
  });
  secure('acknowledge-unknown-outcome', z.object({ workstreamId, agentId }).strict(), (input) => ({
    agent: service.acknowledgeUnknownOutcomeByPerson(input.workstreamId, input.agentId),
  }));
  secure('update-task-status', z.object({
    workstreamId, taskId, status: z.enum(['todo', 'in_progress', 'in_review', 'done', 'canceled']),
  }).strict(), (input) => ({ task: service.updateTask(person(input.workstreamId), { taskId: input.taskId, status: input.status }) }));
  secure('delete-task', z.object({ workstreamId, taskId }).strict(), (input) => service.deleteTask(person(input.workstreamId), { taskId: input.taskId }));
  secure('archive-agent', z.object({ workstreamId, agentId, keepWorkspace: z.boolean(), force: z.boolean().optional() }).strict(), async (input) => {
    await service.archiveAgent(person(input.workstreamId), { sessionId: input.agentId, keepWorkspace: input.keepWorkspace, force: input.force === true });
    return { agent: service.store.getAgent(input.workstreamId, input.agentId) };
  });

  // Shared File Space -----------------------------------------------------------------------------
  secure('read-doc', z.object({ workstreamId, path: docPath }).strict(), async (input) => (
    service.readDocForUi(input.workstreamId, input.path)
  ));
  secure('write-doc', z.object({ workstreamId, path: docPath, text: z.string().max(5 * 1024 * 1024), expectedVersion: z.number().int().positive().optional() }).strict(), async (input) => (
    service.spaceDoc(person(input.workstreamId), {
      action: 'write', path: input.path, content: input.text, ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
    })
  ));
  secure('add-doc-comment', z.object({ workstreamId, path: docPath, body: z.string().trim().min(1).max(8_000), anchorText: z.string().max(500).optional(), dispatch: z.boolean().optional() }).strict(), async (input) => {
    writable(input.workstreamId);
    const res = await service.dispatchDocComment(input.workstreamId, {
      docPath: input.path,
      body: input.body,
      ...(input.anchorText ? { anchorText: input.anchorText } : {}),
      ...(input.dispatch !== undefined ? { dispatch: input.dispatch } : {}),
    });
    service.store.notifyChanged(input.workstreamId, 'doc:comment');
    return res;
  });
  secure('dispatch-doc-comment', z.object({ workstreamId, path: docPath, commentId: z.string().min(1).max(64).optional() }).strict(), async (input) => {
    writable(input.workstreamId);
    return service.dispatchExistingDocComments(input.workstreamId, {
      docPath: input.path,
      ...(input.commentId ? { commentId: input.commentId } : {}),
    });
  });
  secure('resolve-doc-comment', z.object({ workstreamId, commentId: z.string().min(1).max(64) }).strict(), async (input) => {
    writable(input.workstreamId);
    const comment = await service.space.resolveComment(input.workstreamId, input.commentId);
    if (!comment) throw new WorkstreamError('not_found', `评论不存在：${input.commentId}`);
    service.store.notifyChanged(input.workstreamId, 'doc:comment');
    return { comment };
  });

  // Nested Swarm and the single exit gate (I6) -------------------------------------------------------
  secure('start-swarm', z.object({
    workstreamId, taskId: taskId.optional(), mode: z.enum(['swarm', 'teamwork']), repoId: z.string().min(1).max(120).optional(),
    objective: z.string().trim().min(1).max(4_000),
  }).strict(), async (input) => {
    const sessionId = await host.ensureOrchestratorSession(input.workstreamId);
    service.orchestratorCredentials(input.workstreamId, sessionId);
    const started = await service.startTaskSwarm(person(input.workstreamId), {
      mode: input.mode, objective: input.objective, ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.repoId ? { repoId: input.repoId } : {}),
    });
    const swarm = String(started.swarmId);
    const task = String(started.taskId);
    await host.announceSwarmStart?.({ workstreamId: input.workstreamId, sessionId, swarmId: swarm, taskId: task, mode: input.mode, objective: input.objective });
    return { swarmId: swarm, taskId: task };
  });
  secure('post-board', z.object({ workstreamId, swarmId: swarmId.optional(), channel: z.string().max(40).optional(), text: z.string().trim().min(1).max(20_000) }).strict(), async (input) => {
    const caller = person(input.workstreamId);
    const target = input.swarmId ?? caller.swarmId;
    if (!target) throw new WorkstreamError('operation_rejected', '还没有挂载嵌套 Swarm。');
    const res = await service.bridge.dispatch({ ...caller, swarmId: swarmOfWorkstream(input.workstreamId, target) }, 'post_message', {
      text: input.text, ...(input.channel ? { channel: input.channel } : {}),
    }) as { seq?: number };
    return { seq: res.seq ?? null };
  });
  const swarmTarget = (wsId: string, targetType: 'task' | 'swarm', targetId: string) => {
    if (targetType === 'swarm') return swarmOfWorkstream(wsId, targetId);
    const task = service.tasks.readTask(wsId, targetId);
    if (!task?.swarmSessionId) throw new WorkstreamError('operation_rejected', `${targetId} 没有绑定嵌套 Swarm 或可验证的独立 Agent。`);
    return swarmOfWorkstream(wsId, task.swarmSessionId);
  };
  secure('confirm-landing', z.object({
    workstreamId, targetType: z.enum(['task', 'swarm']), targetId: z.string().min(1).max(80), headCommit: z.string().regex(/^[0-9a-f]{7,64}$/),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    if (input.targetType === 'task') {
      const task = service.tasks.readTask(input.workstreamId, input.targetId);
      if (!task) throw new WorkstreamError('not_found', `任务不存在：${input.targetId}`);
      if (task.deliveryTarget !== 'local-main') {
        throw new WorkstreamError('operation_rejected', `${task.id} 的交付目标不是 local-main，无需本地合入闸门。`);
      }
      if (task.swarmSessionId) {
        const id = swarmOfWorkstream(input.workstreamId, task.swarmSessionId);
        service.bridge.assertSwarmAllowsLocalMainPublish(id);
        const gate = await requireSwarm().landing.confirmPublish(id, input.headCommit);
        service.bridge.sync(id);
        return { gate };
      }
      // Standalone writable task-agent exit gate: runs real Git integration via integrateWorkerChanges (I2/I6).
      const gate = await service.confirmStandaloneTaskLanding(input.workstreamId, task.id, input.headCommit);
      return { gate };
    }
    const id = swarmTarget(input.workstreamId, input.targetType, input.targetId);
    service.bridge.assertSwarmAllowsLocalMainPublish(id);
    const gate = await requireSwarm().landing.confirmPublish(id, input.headCommit);
    service.bridge.sync(id);
    return { gate };
  });
  secure('trigger-verification', z.object({
    workstreamId, targetType: z.enum(['task', 'swarm', 'agent']), targetId: z.string().min(1).max(80),
  }).strict(), async (input) => {
    const ws = service.store.getWorkstream(input.workstreamId);
    if (!ws) throw new WorkstreamError('not_found', `Workstream 不存在：${input.workstreamId}`);
    writable(ws.id);
    if (input.targetType === 'agent') {
      const res = await service.verifyAgent(ws, agentOf(ws.id, input.targetId), 'person');
      return { verificationId: res.verificationId ?? null };
    }
    const task = input.targetType === 'task' ? service.tasks.readTask(ws.id, input.targetId) : null;
    if (task && !task.swarmSessionId) {
      const assigned = task.assigneeAgentId ? service.store.getAgent(ws.id, task.assigneeAgentId) : undefined;
      const standaloneAgent = (assigned && assigned.archived !== 'computer-deleted' ? assigned : undefined)
        ?? service.store.listAgents(ws.id, { includeArchived: true }).find(
          (a) => a.taskId === task.id && !a.readOnly && a.archived !== 'computer-deleted' && Boolean(a.worktreePath),
        )
        ?? assigned;
      if (standaloneAgent) {
        const res = await service.verifyAgent(ws, standaloneAgent, 'person', { taskId: task.id });
        return { verificationId: res.verificationId ?? null };
      }
    }
    const id = swarmTarget(ws.id, input.targetType, input.targetId);
    const caller: SwarmCaller = { swarmId: id, role: 'user', name: 'user', memberId: null };
    const record = await requireSwarm().landing.verify(caller, { scope: 'integration' });
    return { verificationId: record.id };
  });

  // Automations (W4) ---------------------------------------------------------------------------------
  const w4 = (): never => { throw new WorkstreamError('operation_rejected', '自动化将在 W4 开放。', { reason: 'not_available' }); };
  secure('upsert-automation', z.object({ workstreamId, automation: z.record(z.string(), z.unknown()) }).strict(), w4);
  secure('run-automation', z.object({ workstreamId, automationId: z.string().min(1).max(64) }).strict(), w4);

  // Push channels ------------------------------------------------------------------------------------
  const send = (channel: string, payload: unknown) => {
    const win = ctx.liveWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  };
  const patches = new WorkerTimelinePatchCoalescer((patch) => send('workstream:agent-timeline-patch', patch), WORKSTREAM_TIMELINE_PATCH_MS);
  const offTimeline = host.onAgentTimeline?.((change) => {
    if (ctx.liveWindow()) patches.push(change);
  }) ?? (() => {});
  // Bursts (a turn ends, a task moves, a board event lands) collapse into one refresh per Workstream.
  const pending = new Map<string, { reason: string; entityId?: string; timer: ReturnType<typeof setTimeout> }>();
  const offChanged = service.store.onChanged((id, reason, entityId) => {
    const entry = pending.get(id);
    if (entry) {
      entry.reason = reason;
      entry.entityId = entityId;
      return;
    }
    pending.set(id, {
      reason, entityId,
      timer: setTimeout(() => {
        const latest = pending.get(id);
        pending.delete(id);
        send('workstream:changed', { workstreamId: id, reason: latest?.reason ?? reason, ...(latest?.entityId ? { entityId: latest.entityId } : {}) });
      }, WORKSTREAM_CHANGE_THROTTLE_MS),
    });
  });

  return {
    dispose: () => {
      offTimeline();
      offChanged();
      patches.dispose();
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
    },
  };
}

/**
 * Minimal rollback handler registered when `orchestration.workstreamsEnabled === false` (P2-07).
 * Answers the renderer's initial `workstream:snapshot` probe cleanly with `{ ok: false, disabled: true }`
 * instead of letting Electron log an unhandled "No handler registered for 'workstream:snapshot'" error.
 */
export function registerDisabledWorkstreamIpc(
  ctx: IpcContext,
  opts?: { authorize?: SenderPolicy },
): { dispose: () => void } {
  const authorize = opts?.authorize ?? mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);
  handleSecure('workstream:snapshot', {
    authorize,
    schema: z.object({ workstreamId: workstreamId.optional() }).strict(),
    handler: () => ({ ok: false, disabled: true, error: 'Workstreams 已关闭' }),
  });
  return {
    dispose: () => {
      ipcMain.removeHandler('workstream:snapshot');
    },
  };
}
