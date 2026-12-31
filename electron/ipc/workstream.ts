import { z } from 'zod';
import type { AgentTurnAttachment } from '../orchestration/agent-session-driver.js';
import { WorkerTimelinePatchCoalescer, type WorkerTimelineChange, type WorkerTimelineSnapshot } from '../orchestration/worker-timeline.js';
import { AGENT_PERMISSION_CHOICES, DRIVER_PERMISSION_SUPPORT, clampPermissionChoice, snapshotRunningPermission } from '../orchestration/agent-permissions.js';
import { driverCapabilities, normalizeDriverId } from '../agent-drivers/driver-capabilities.js';
import type { CliSkillStatus } from '../local-tools/cli-skills.js';
import type { SwarmService } from '../swarm/swarm-service.js';
import type { WorkstreamService } from '../workstream/workstream-service.js';
import { WorkstreamError, type WorkstreamAutonomyConfig } from '../workstream/workstream-types.js';
import { buildWorkstreamSnapshot, summarizeWorkstream } from '../workstream/workstream-view.js';
import { AGENT_MODEL_ROLES, BUILTIN_TASK_MODEL_ROLES, isAgentModelRole, isTaskModelRole, taskModelRole, type AgentModelRole, type TaskModelRole } from '../agent-runtime/model-settings.js';
import { discoverSkills } from '../agent-runtime/skill-bundle.js';
import type { IpcContext } from './context.js';
import { forgetCommand, trustedCommands, workstreamCommandScope } from '../shared/person-trust.js';
import { gitApprovalId, gitCeiling, gitDeliveryConfigSchema } from './swarm.js';
import { GIT_APPROVAL_DECISIONS } from '../agent-runtime/git-delivery-approvals.js';
import { assertForwardableMessage, handleSecure, mainWindowSenderPolicy, type SenderPolicy } from './validators.js';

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
const WORKSTREAM_READ_CHANNELS: ReadonlySet<string> = new Set([
  'snapshot', 'board-since', 'ask-page', 'agent-timeline', 'git-delivery-snapshot', 'read-doc', 'agent-models', 'objective', 'skill-status',
  'delivery-review', 'trusted-commands', 'list-skills',
]);

export interface WorkstreamIpcHost {
  service: WorkstreamService;
  swarm?: SwarmService | null;
  /** The resident Orchestrator conversation (AgentSessionManager id) of a Workstream, if one exists. */
  orchestratorSessionId: (workstreamId: string) => string | null;
  /** Returns that conversation, creating and binding it on first use. */
  ensureOrchestratorSession: (workstreamId: string) => Promise<string>;
  confirmDeletion?: (workstreamId: string) => Promise<boolean>;
  /** Closes (and forgets) the Orchestrator conversation of a Workstream that is being deleted. */
  closeOrchestratorSession?: (sessionId: string) => Promise<void>;
  /** The person's message in the Orchestrator conversation (it clears the Orchestrator's own unknown outcome). */
  sendToOrchestrator: (sessionId: string, input: { text: string; attachments?: AgentTurnAttachment[]; steer?: boolean }) => Promise<{ accepted: boolean; queued?: boolean }>;
  interruptOrchestrator?: (sessionId: string) => Promise<boolean>;
  orchestratorTimeline?: (sessionId: string) => WorkerTimelineSnapshot | null | Promise<WorkerTimelineSnapshot | null>;
  /** Live timeline patches of standalone sub-agents. */
  onAgentTimeline?: (listener: (change: WorkerTimelineChange) => void) => () => void;
  /** Resolves a folder to its Git root and default branch (null: not a repository). */
  resolveRepo?: (path: string) => Promise<{ rootPath: string; defaultBranch: string } | null>;
  /** Whether a skill is in the person's own folders of a CLI. */
  skillStatus?: (cliId: string, skill: string) => Promise<CliSkillStatus>;
  /** Default Orchestrator CLI and autonomy for a new Workstream (app settings, I3). */
  defaultOrchestratorCli?: () => string | undefined;
  defaultAutonomy?: (cliId?: string) => Partial<WorkstreamAutonomyConfig>;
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
 * `workstream:*` IPC, parallel to `swarm:*` (docs/architecture.md). Every
 * action is taken as the person (`role: 'user'`): identity comes from the sender check, never from
 * renderer arguments, and every high-risk action names the real (workstreamId, agentId, requestId).
 */
export function registerWorkstreamIpc(ctx: IpcContext, host: WorkstreamIpcHost): { dispose: () => void } {
  const authorize = host.authorize ?? mainWindowSenderPolicy(() => ctx.liveWindow()?.webContents.id ?? null);
  const settleForRead = () => (typeof host.service.store.settleForRead === 'function'
    ? host.service.store.settleForRead()
    : host.service.store.flushDurable().catch(() => undefined));
  const secure = <T extends z.ZodTypeAny>(name: string, schema: T, handler: (input: z.infer<T>) => unknown) =>
    handleSecure(`workstream:${name}`, {
      authorize, schema,
      handler: async (input) => {
        const id = input && typeof input === 'object' && 'workstreamId' in input ? input.workstreamId : undefined;
        if (typeof id === 'string' && host.service.isDeleting(id)) throw new WorkstreamError('operation_rejected', '工作流正在删除。');
        const readOnlyChannel = WORKSTREAM_READ_CHANNELS.has(name);
        if (readOnlyChannel) await settleForRead();
        try {
          const result = await handler(input) as Record<string, unknown>;
          if (!readOnlyChannel) await host.service.store.flushDurable();
          return { ok: true, ...result };
        } catch (error) {
          await settleForRead();
          throw error;
        }
      },
    });
  const { service } = host;
  const person = (id: string) => service.personCaller(id);
  /** Refuse side effects before anything starts if the runtime is fenced. */
  const writable = (id: string) => {
    if (service.store.isWorkstreamReadOnly(id)) throw new WorkstreamError('state_read_only', '工作流存储不可写，当前只能查看。', { reason: 'state_read_only' });
    service.store.assertWritable(id);
  };
  const agentOf = (wsId: string, id: string) => {
    const agent = service.store.getAgent(wsId, id);
    if (!agent) throw new WorkstreamError('not_found', `Agent 不存在：${id}`);
    return agent;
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
    workstreamId, since: z.number().int().min(0).optional(), before: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(500), channel: z.string().max(40).optional(),
  }).strict().refine(input => input.since === undefined || input.before === undefined), async (input) => {
    const page = await service.store.boardPage(input.workstreamId, { after: input.since, before: input.before, limit: input.limit, channel: input.channel });
    const headSeq = (service.store.getWorkstream(input.workstreamId)?.nextBoardSeq ?? 1) - 1;
    return { headSeq, ...page };
  });
  secure('ask-page', z.object({ workstreamId, limit: z.number().int().min(1).max(200),
    status: z.enum(['pending', 'answered', 'superseded', 'dismissed', 'withdrawn']).optional(),
    after: z.object({ createdAt: z.number().int().nonnegative(), id: z.string().max(128) }).strict().nullable().optional(),
  }).strict(), ({ workstreamId, ...options }) => service.store.askPage(workstreamId, options));
  secure('agent-timeline', z.object({ workstreamId, agentId }).strict(), async (input) => {
    const agent = agentOf(input.workstreamId, input.agentId);
    if (agent.role === 'orchestrator') {
      const sessionId = host.orchestratorSessionId(input.workstreamId);
      return { timeline: sessionId ? await host.orchestratorTimeline?.(sessionId) ?? null : null };
    }
    if (agent.swarmMemberId) return { timeline: await host.swarm?.loadedMemberTimeline(agent.swarmMemberId) ?? null };
    return { timeline: await service.loadedAgentTimeline(agent) };
  });

  // D7.1 managed Git delivery (person only) -------------------------------------------------------
  secure('git-delivery-snapshot', z.object({ workstreamId }).strict(), (input) => ({ git: service.gitDeliverySnapshot(input.workstreamId) }));
  secure('git-delivery-update', z.object({
    workstreamId,
    config: gitDeliveryConfigSchema.nullable().optional(),
    goal: gitCeiling.nullable().optional(),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    const ws = await service.updateGitDelivery(input.workstreamId, {
      ...(input.config === undefined ? {} : { config: input.config }), ...(input.goal === undefined ? {} : { goal: input.goal }),
    });
    return { gitDeliveryConfig: ws.gitDeliveryConfig ?? null, gitDeliveryGoal: ws.gitDeliveryGoal ?? null };
  });
  secure('git-integration-takeover', z.object({ workstreamId }).strict(), async (input) => {
    writable(input.workstreamId);
    return { integration: await service.takeoverIntegration(input.workstreamId) };
  });
  secure('git-integration-resume', z.object({ workstreamId }).strict(), async (input) => {
    writable(input.workstreamId);
    return { integration: await service.resumeIntegration(input.workstreamId) };
  });
  secure('git-pending-settle', z.object({
    workstreamId, agentId: z.string().min(1).max(128).optional(), mode: z.enum(['reconcile', 'discard']),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    return { result: await service.settlePendingGitAction(input.workstreamId, { agentId: input.agentId ?? null, mode: input.mode }) };
  });
  // ASK approvals for sub-agent GitCommit / GitPush blocked only by isolation: answered here, by the person only.
  secure('git-approval-respond', z.object({
    workstreamId, approvalId: gitApprovalId, decision: z.enum(GIT_APPROVAL_DECISIONS),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    return { outcome: await service.respondGitApproval(input.workstreamId, input.approvalId, input.decision) };
  });
  secure('git-session-trust-revoke', z.object({ workstreamId }).strict(), (input) => {
    writable(input.workstreamId);
    return service.revokeGitSessionTrust(input.workstreamId);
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
    permission: z.object({ permissionMode: z.enum(AGENT_PERMISSION_CHOICES), readOnly: z.boolean() }).strict().optional(),
    network: z.boolean().optional(),
    gitDelivery: z.object({ config: gitDeliveryConfigSchema, goal: gitCeiling }).strict().optional(),
    template: z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{1,63}$/), version: z.number().int().min(1).max(10_000) }).strict().optional(),
  }).strict(), async (input) => {
    const settledRepos = await Promise.allSettled(input.repoPaths.map((path) => resolveRepo(path)));
    const repos: Array<{ rootPath: string; defaultBranch: string }> = [];
    for (const outcome of settledRepos) {
      if (outcome.status === 'rejected') throw outcome.reason;
      repos.push({ rootPath: outcome.value.rootPath, defaultBranch: outcome.value.defaultBranch });
    }
    const cliId = input.cliId ?? host.defaultOrchestratorCli?.();
    // The person's pick replaces the default ceiling, limited to what this CLI enforces.
    const memberCeiling = input.permission && snapshotRunningPermission({
      permission: clampPermissionChoice(DRIVER_PERMISSION_SUPPORT[normalizeDriverId(cliId)], input.permission).state, network: input.network === true,
    });
    const workstream = service.store.createWorkstream({
      title: input.title, goal: input.goal, repos, ...(cliId ? { cliId } : {}),
      autonomy: { ...host.defaultAutonomy?.(cliId), ...(memberCeiling ? { memberCeiling } : {}) },
    });
    if (input.gitDelivery) await service.updateGitDelivery(workstream.id, input.gitDelivery);
    service.store.setActiveWorkstream(workstream.id);
    if (input.template) {
      await service.store.flushDurable();
      await service.recordTemplate(workstream.id, input.template);
    }
    return { workstream: service.store.getWorkstream(workstream.id) };
  });
  secure('skill-status', z.object({
    skill: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), cliIds: z.array(z.string().regex(/^[a-z][a-z0-9-]{1,31}$/)).min(1).max(8),
  }).strict(), async (input) => ({
    status: Object.fromEntries(await Promise.all(input.cliIds.map(async (cliId) => [cliId, await host.skillStatus?.(cliId, input.skill) ?? 'unknown']))),
  }));
  secure('rename', z.object({ workstreamId, title: z.string().trim().min(1).max(200) }).strict(), (input) => {
    writable(input.workstreamId);
    return { workstream: service.store.updateWorkstream(input.workstreamId, { title: input.title }) };
  });
  secure('set-network', z.object({ workstreamId, network: z.boolean() }).strict(), (input) => {
    writable(input.workstreamId);
    const orchestrator = service.store.getAgent(input.workstreamId, service.store.getWorkstream(input.workstreamId)!.orchestratorAgentId);
    if (driverCapabilities(normalizeDriverId(orchestrator?.cliId)).network) {
      throw new WorkstreamError('operation_rejected', '这个协调者有自己的联网开关，请在对话输入框里切换。');
    }
    service.setNetwork(input.workstreamId, input.network);
    return {};
  });
  secure('archive', z.object({ workstreamId }).strict(), async (input) => {
    writable(input.workstreamId);
    return service.archiveWorkstream(input.workstreamId);
  });
  secure('restore', z.object({ workstreamId }).strict(), (input) => {
    writable(input.workstreamId);
    return service.restoreWorkstream(input.workstreamId);
  });
  // A refusal keeps its code and data (e.g. `dirty_worktrees` with the paths) so the UI can offer force.
  handleSecure('workstream:delete', {
    authorize,
    schema: z.object({ workstreamId, force: z.boolean().optional() }).strict(),
    handler: async (input: { workstreamId: string; force?: boolean }) => {
      try {
        writable(input.workstreamId);
        if (host.confirmDeletion && !await host.confirmDeletion(input.workstreamId)) {
          return { ok: false, error: '已取消删除，固定画布仍在原会话中' };
        }
        const result = await service.deleteWorkstream(input.workstreamId, {
          force: input.force === true,
          beforeRemove: async () => {
            const sessionId = host.orchestratorSessionId(input.workstreamId);
            if (sessionId) await host.closeOrchestratorSession?.(sessionId);
          },
        });
        return { ok: true, ...result };
      } catch (error) {
        if (error instanceof WorkstreamError) return { ok: false, error: error.message, code: error.code, ...(error.data ? { data: error.data } : {}) };
        throw error;
      }
    },
  });
  secure('bind-repo', z.object({ workstreamId, repoPath: absolutePath, label: z.string().trim().min(1).max(120).optional() }).strict(), async (input) => {
    const repo = await resolveRepo(input.repoPath);
    return { repo: service.store.bindRepo(input.workstreamId, { rootPath: repo.rootPath, defaultBranch: repo.defaultBranch, ...(input.label ? { label: input.label } : {}) }) };
  });
  secure('unbind-repo', z.object({ workstreamId, repoId: z.string().min(1).max(120) }).strict(), (input) => ({
    removed: service.store.unbindRepo(input.workstreamId, input.repoId),
  }));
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
    assertForwardableMessage(input.text);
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
  secure('pause-agent', z.object({ workstreamId, agentId }).strict(), async (input) => {
    writable(input.workstreamId);
    return service.personPauseAgent(input.workstreamId, agentOf(input.workstreamId, input.agentId).id);
  });
  secure('resume-agent', z.object({ workstreamId, agentId }).strict(), async (input) => {
    writable(input.workstreamId);
    return service.personResumeAgent(input.workstreamId, agentOf(input.workstreamId, input.agentId).id);
  });
  secure('change-agent-model', z.object({
    workstreamId, agentId, model: z.string().trim().min(1).max(200).nullable(), effort: z.string().trim().min(1).max(64).nullable(),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    return service.personChangeAgentModel(input.workstreamId, agentOf(input.workstreamId, input.agentId).id, { model: input.model, effort: input.effort });
  });
  secure('rename-agent', z.object({ workstreamId, agentId, title: z.string().trim().min(1).max(200) }).strict(), (input) => ({
    agent: service.renameAgent(person(input.workstreamId), { sessionId: input.agentId, title: input.title }).agent,
  }));
  secure('handoff-agent', z.object({
    workstreamId, agentId, targetCli: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/),
    model: z.string().trim().min(1).max(200).optional(), effort: z.string().trim().min(1).max(64).optional(),
    reason: z.string().max(4_000).optional(), autoStart: z.boolean().optional(),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    const agent = agentOf(input.workstreamId, input.agentId);
    const result = await service.handoffAgent(person(input.workstreamId), {
      sessionId: agent.id, targetCli: input.targetCli,
      ...(input.model === undefined ? {} : { model: input.model }),
      ...(input.effort === undefined ? {} : { effort: input.effort }),
      ...(input.reason === undefined ? {} : { reason: input.reason }),
      ...(input.autoStart === undefined ? {} : { autoStart: input.autoStart }),
    });
    return { agent: result.agent, fromCli: result.fromCli, toCli: result.toCli, started: result.started };
  });
  secure('answer-ask-user', z.object({ workstreamId, askId: z.string().regex(/^ask_[A-Za-z0-9_-]{4,64}$/), answers: askAnswers.nullable() }).strict(), (input) => (
    input.answers
      ? service.answerAskUser(input.workstreamId, input.askId, Object.fromEntries(Object.entries(input.answers).map(([k, v]) => [Number(k), v])))
      : service.dismissAskUser(input.workstreamId, input.askId)
  ));
  secure('respond-permission', z.object({
    workstreamId, agentId, requestId: z.string().regex(/^(perm_[a-f0-9]{4,32}|g[a-f0-9]{6})$/), allow: z.boolean(), reason: z.string().max(1_000).optional(),
    remember: z.boolean().optional(),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    if (input.allow && input.remember) await service.rememberAgentCommand(input.workstreamId, input.agentId, input.requestId);
    if (input.requestId.startsWith('g')) {
      return { resolved: true, result: service.respondSwarmGrantRequest(input.workstreamId, input.agentId, input.requestId, input.allow, input.reason) };
    }
    if (input.allow) return { resolved: true, result: service.grantAgentPermission(input.workstreamId, input.agentId, input.requestId, { via: 'ui' }) };
    return { resolved: service.denyAgentPermission(input.workstreamId, input.agentId, input.requestId, input.reason) };
  });
  // The person's review card: what would go into the target branch, merging it, and taking that back.
  const oid = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i);
  secure('delivery-review', z.object({ workstreamId }).strict(), (input) => service.git.deliveryReview(input.workstreamId));
  secure('deliver', z.object({ workstreamId, headOid: oid, targetOid: oid }).strict(), async (input) => {
    writable(input.workstreamId);
    return { delivery: await service.git.deliverToTarget(input.workstreamId, input) };
  });
  secure('undo-delivery', z.object({ workstreamId, deliveryId: z.string().uuid() }).strict(), async (input) => {
    writable(input.workstreamId);
    return { delivery: await service.git.undoDelivery(input.workstreamId, input.deliveryId) };
  });
  secure('request-target-update', z.object({ workstreamId }).strict(), async (input) => {
    writable(input.workstreamId);
    await host.ensureOrchestratorSession(input.workstreamId);
    service.git.requestTargetUpdate(input.workstreamId);
    return {};
  });
  const trusted = (id: string) => ({ commands: trustedCommands(workstreamCommandScope(id)) });
  secure('trusted-commands', z.object({ workstreamId }).strict(), (input) => trusted(input.workstreamId));
  secure('forget-trusted-command', z.object({ workstreamId, id: z.string().regex(/^[a-f0-9]{64}$/) }).strict(), async (input) => {
    writable(input.workstreamId);
    await forgetCommand(workstreamCommandScope(input.workstreamId), input.id);
    return trusted(input.workstreamId);
  });
  // W3a: compact the Orchestrator's context, or roll it over onto a fresh thread with the host briefing.
  secure('rollover-orchestrator', z.object({ workstreamId, mode: z.enum(['compact', 'rollover']) }).strict(), async (input) => {
    writable(input.workstreamId);
    return service.rolloverOrchestrator(input.workstreamId, input.mode);
  });
  // The model settings of one Workstream: reads and writes never touch another Workstream or the global defaults.
  const agentModels = (id: string) => {
    const models = service.agentModels;
    const kinds = models?.customKinds() ?? [];
    const role = (name: AgentModelRole) => models?.effective(id, name) ?? { setting: null, source: 'none' as const, followsTask: false };
    const taskRoles: TaskModelRole[] = [...BUILTIN_TASK_MODEL_ROLES, ...kinds.map((kind) => taskModelRole(kind.id))];
    const skillRole = (name: TaskModelRole) => models?.effectiveSkill(id, name) ?? { skill: null, source: 'none' as const };
    return {
      agentModels: {
        override: models?.override(id) ?? {},
        global: models?.global() ?? {},
        effective: Object.fromEntries([...AGENT_MODEL_ROLES, ...kinds.map((kind) => taskModelRole(kind.id))].map((name) => [name, role(name)])),
        skillOverride: models?.skillOverride(id) ?? {},
        globalSkills: models?.globalSkills() ?? {},
        effectiveSkills: Object.fromEntries(taskRoles.map((name) => [name, skillRole(name)])),
        kinds,
        orchestrator: { cliId: service.orchestratorCli(id), sessionId: host.orchestratorSessionId(id) },
      },
    };
  };
  secure('agent-models', z.object({ workstreamId }).strict(), (input) => agentModels(input.workstreamId));
  secure('set-agent-model', z.object({
    workstreamId, role: z.string().max(40).refine(isAgentModelRole, 'unknown role'),
    setting: z.object({
      cliId: z.string().max(32).nullable(), model: z.string().max(200).nullable(), effort: z.string().max(64).nullable(),
      mode: z.enum(['fixed', 'default']), follow: z.literal('task').optional(),
      fallback: z.object({
        cliId: z.string().max(32), model: z.string().max(200).nullable(), effort: z.string().max(64).nullable(),
      }).strict().optional(),
    }).strict().nullable(),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    await service.setAgentModel(input.workstreamId, input.role as AgentModelRole, input.setting);
    return agentModels(input.workstreamId);
  });
  secure('set-task-skill', z.object({
    workstreamId,
    role: z.string().max(40).refine(isTaskModelRole, 'unknown task role'),
    value: z.discriminatedUnion('mode', [
      z.object({ mode: z.literal('inherit') }).strict(),
      z.object({ mode: z.literal('none') }).strict(),
      z.object({ mode: z.literal('set'), skill: z.string().trim().min(1).max(512) }).strict(),
    ]),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    const next = input.value.mode === 'inherit' ? undefined : input.value.mode === 'none' ? null : input.value.skill;
    await service.setTaskSkill(input.workstreamId, input.role as TaskModelRole, next);
    return agentModels(input.workstreamId);
  });
  secure('list-skills', z.object({ workstreamId }).strict(), (input) => {
    const ws = service.store.getWorkstream(input.workstreamId);
    const primaryRepo = ws?.repos.find((repo) => repo.repoId === ws.primaryRepoId) ?? ws?.repos[0];
    const projectRoot = primaryRepo?.rootPath ?? ws?.orchestratorCwd ?? null;
    return { skills: discoverSkills({ projectRoot }), projectRoot };
  });
  // The objective of one Workstream: only the person sets, resumes, confirms or removes it.
  const objective = (id: string) => ({ objective: service.objectiveView(id) });
  secure('objective', z.object({ workstreamId }).strict(), (input) => objective(input.workstreamId));
  secure('set-objective', z.object({
    workstreamId, goal: z.string().trim().min(1).max(4_000), criteria: z.array(z.string().trim().min(1).max(500)).min(1).max(12),
    limits: z.object({
      maxFollowUps: z.number().int().min(1).max(200), maxHours: z.number().positive().max(720).nullable(), maxAgentTurns: z.number().int().min(1).max(10_000).nullable(),
    }).strict(),
    resumeOnRestart: z.boolean().optional(),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    // Without a conversation the objective would be stored but nobody could be woken for it.
    if (service.objectiveView(input.workstreamId).objective?.status !== 'paused') await host.ensureOrchestratorSession(input.workstreamId);
    await service.setObjective(input.workstreamId, { goal: input.goal, criteria: input.criteria, limits: input.limits, resumeOnRestart: input.resumeOnRestart });
    return objective(input.workstreamId);
  });
  secure('objective-action', z.object({
    workstreamId, action: z.enum(['pause', 'resume', 'confirm', 'reject', 'clear']), note: z.string().trim().max(1_000).optional(),
    stopAgents: z.boolean().optional(),
  }).strict(), async (input) => {
    writable(input.workstreamId);
    if (input.action === 'resume' || input.action === 'reject') await host.ensureOrchestratorSession(input.workstreamId);
    await service.actOnObjective(input.workstreamId, input.action, input.note, { stopAgents: input.stopAgents === true });
    return objective(input.workstreamId);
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
      action: 'write', path: input.path, content: input.text, ...(input.expectedVersion === undefined ? {} : { expectedVersion: input.expectedVersion }),
    })
  ));
  secure('add-doc-comment', z.object({ workstreamId, path: docPath, body: z.string().trim().min(1).max(8_000), anchorText: z.string().max(500).optional(), dispatch: z.boolean().optional() }).strict(), async (input) => {
    writable(input.workstreamId);
    const res = await service.dispatchDocComment(input.workstreamId, {
      docPath: input.path,
      body: input.body,
      ...(input.anchorText ? { anchorText: input.anchorText } : {}),
      ...(input.dispatch === undefined ? {} : { dispatch: input.dispatch }),
    });
    service.store.notifyChanged(input.workstreamId, 'doc:comment');
    return res;
  });
  secure('dispatch-doc-comment', z.object({ workstreamId, path: docPath, commentId: z.string().min(1).max(64).optional(), commentIds: z.array(z.string().min(1).max(64)).min(1).max(500).optional() }).strict(), async (input) => {
    writable(input.workstreamId);
    return service.dispatchExistingDocComments(input.workstreamId, {
      docPath: input.path,
      ...(input.commentId ? { commentId: input.commentId } : {}),
      ...(input.commentIds ? { commentIds: input.commentIds } : {}),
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
    assertForwardableMessage(input.text);
    const caller = person(input.workstreamId);
    const target = input.swarmId ?? caller.swarmId;
    if (!target) throw new WorkstreamError('operation_rejected', '还没有挂载嵌套 Swarm。');
    const res = await service.bridge.dispatch({ ...caller, swarmId: swarmOfWorkstream(input.workstreamId, target) }, 'post_message', {
      text: input.text, ...(input.channel ? { channel: input.channel } : {}),
    }) as { seq?: number };
    return { seq: res.seq ?? null };
  });
  // Push channels ------------------------------------------------------------------------------------
  const send = (channel: string, payload: unknown) => {
    const win = ctx.liveWindow();
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
  };
  const patches = new WorkerTimelinePatchCoalescer((patch) => send('workstream:agent-timeline-patch', patch), WORKSTREAM_TIMELINE_PATCH_MS, ctx.liveCommandOutputs, ctx.timelineWatches);
  const offTimeline = host.onAgentTimeline?.((change) => {
    if (ctx.liveWindow()) patches.push(change);
  }) ?? (() => {});
  // Bursts (a turn ends, a task moves, a board event lands) collapse into one refresh per Workstream.
  // The push carries every reason of the window plus the Workstream record and its sidebar counters,
  // so the renderer can patch a Workstream it is not showing without asking for a full snapshot.
  const pending = new Map<string, { reason: string; reasons: Set<string>; entityId?: string; timer: ReturnType<typeof setTimeout> }>();
  const listEntry = (id: string) => {
    const workstream = service.store.getWorkstream(id);
    if (!workstream) return {};
    try {
      return { workstream, summary: summarizeWorkstream(service, id) };
    } catch {
      return {};
    }
  };
  const offChanged = service.store.onChanged((id, reason, entityId) => {
    const entry = pending.get(id);
    if (entry) {
      entry.reason = reason;
      entry.reasons.add(reason);
      entry.entityId = entityId;
      return;
    }
    pending.set(id, {
      reason, reasons: new Set([reason]), entityId,
      timer: setTimeout(() => {
        const latest = pending.get(id);
        pending.delete(id);
        send('workstream:changed', {
          workstreamId: id, reason: latest?.reason ?? reason, reasons: [...(latest?.reasons ?? [reason])],
          ...(latest?.entityId ? { entityId: latest.entityId } : {}), ...listEntry(id),
        });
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
