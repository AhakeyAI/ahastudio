import { AgentControlPlaneServer, type ControlPlaneMount } from '../agent-runtime/control-plane.js';
import type { MutationReceiptPort } from '../agent-runtime/delivery-ports.js';
import { toolDefsFor, OFFICE_EDIT_DEF } from '../agent-runtime/tool-defs.js';
import { SWARM_TOOL_DEFS } from './swarm-tool-defs.js';
import { isWorkerPolicyCap } from '../orchestration/agent-permissions.js';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import { effectiveMemberPolicy } from '../agent-runtime/autonomy.js';
import { buildSwarmCoordinatorInstructions } from './swarm-coordinator.js';
import { assertSwarmToolAllowed, SWARM_GIT_TOOLS, swarmToolsForRole } from './swarm-permissions.js';
import type { SwarmService } from './swarm-service.js';
import type { SwarmCaller, SwarmPost } from './swarm-types.js';

const S3_ACTIONS = new Set(['title', 'models', 'model', 'channel']);

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function postView(p: SwarmPost) {
  return {
    seq: p.seq, channel: p.channel, from: p.from, text: p.text, mentions: p.mentions, refs: p.refs, isDone: p.isDone,
    ...(p.replyToSeq ? { replyTo: p.replyToSeq } : {}), createdAt: p.createdAt,
  };
}

export function isSwarmReadCall(tool: string, args: Record<string, unknown>): boolean {
  if (tool === '_context' || tool === 'read_board' || tool === 'board_wait' || tool === 'GitMergePreview') return true;
  return tool === 'swarm' && str(args.action) === 'status';
}

/** Posts the coordinator read itself never come back to it as a wake. */
function markCoordinatorRead(service: SwarmService, caller: SwarmCaller, posts: readonly SwarmPost[], channel: unknown): void {
  const last = posts.at(-1);
  // A channel-filtered read may have skipped mentions elsewhere, so only a full read counts.
  if (caller.role === 'coordinator' && last && (channel === undefined || channel === '*')) service.markCoordinatorSeen(caller.swarmId, last.seq);
}

/** Executes one Swarm MCP tool for an authenticated caller; permissions are checked here, never in prompts. */
export async function dispatchSwarmTool(
  service: SwarmService, caller: SwarmCaller, tool: string, args: Record<string, unknown>, signal?: AbortSignal,
  /** `persistCursor: false`: a read-only owner (I10) reads the board without moving the coordinator cursor. */
  opts: { persistCursor?: boolean } = {},
): Promise<unknown> {
  if (tool === '_context') {
    // A main conversation sees the coordinator tools from the start, so binding a Swarm needs no
    // restart (clients cache this list); the host still refuses them until a Swarm exists.
    const tools = caller.sessionId ? ['start_swarm', ...swarmToolsForRole('coordinator')] : [...swarmToolsForRole(caller.role)];
    if(service.officeCaller?.(caller))tools.push('OfficeEdit');
    return { swarmId: caller.swarmId, role: caller.role, name: caller.name, tools, toolDefs: toolDefsFor({...SWARM_TOOL_DEFS,OfficeEdit:OFFICE_EDIT_DEF}, tools), errorFormat: 'text' };
  }
  if (tool === 'start_swarm') {
    if (!caller.sessionId) throw new OrchestrationError('operation_rejected', '只有主对话可以启动 Swarm。', { reason: 'permission_denied' });
    const started = await service.startFromLobby(caller, args);
    const session = service.requireSession(started.swarmId);
    return { ...started, instructions: buildSwarmCoordinatorInstructions(session, service.availableClis(), '', service.memberModelGuidance(session.id)) };
  }
  if(tool==='OfficeEdit') {
    const scope=service.officeCaller?.(caller);
    if(!scope || !service.roomGuard?.officeEdit)throw new OrchestrationError('operation_rejected','没有 Office 改稿授权',{reason:'permission_denied'});
    return service.roomGuard.officeEdit(scope,args,signal);
  }
  assertSwarmToolAllowed(caller, tool, args);
  if (SWARM_GIT_TOOLS.has(tool)) return service.gitTool(caller, tool, args);
  switch (tool) {
    case 'swarm': {
      const action = str(args.action) ?? '';
      if (action === 'status') return service.status(caller.swarmId);
      if (action === 'complete') {
        if (!service.tryComplete(caller.swarmId)) {
          throw new OrchestrationError('operation_rejected', '团队还有进行中的工作、待投消息或待核查的结果，暂时不能结束。');
        }
        if (!service.hasBrainPrompt) return { phase: 'completed' };
        const candidates = service.memoryCandidates(caller.swarmId);
        return {
          phase: 'completed',
          ...(candidates.length > 0 ? { memoryCandidates: candidates } : {}),
          memoryHint: candidates.length > 0
            ? '团队已结束。成员提交了上面的记忆候选：逐条核实，仍然成立且值得跨会话复用的用 MemoryRemember 记下，其余略过。'
            : '团队已结束。如果本次协作产出了值得跨会话复用的决策、约束或教训，请核实后用 MemoryRemember 记下；没有则略过。',
        };
      }
      if (action === 'add') {
        if (args.policy !== undefined && !isWorkerPolicyCap(args.policy)) {
          throw new OrchestrationError('invalid_argument', `未知的权限档位：${String(args.policy)}`);
        }
        const { member, modelNotes } = await service.addMemberWithNotes(caller, {
          name: str(args.name) ?? '', brief: str(args.brief) ?? '',
          cli: str(args.cli) ?? '', model: str(args.model) ?? null, effort: str(args.effort) ?? null, readOnly: args.readOnly === true || args.policy === 'read-only',
          ...(args.workspace === 'inherit' || args.workspace === 'worktree' || args.workspace === 'integration' ? { workspace: args.workspace } : {}),
          ...(str(args.inheritFrom) ? { inheritFrom: str(args.inheritFrom) } : {}),
          ...(Array.isArray(args.channels) ? { channels: args.channels.map(String) } : {}),
          ...(isWorkerPolicyCap(args.policy) ? { policy: args.policy } : {}),
        });
        return {
          name: member.name, cli: member.cliId, model: member.model, effort: member.effort, ...(modelNotes.length ? { modelNotes } : {}), state: member.state, worktreePath: member.worktreePath, cwd: member.cwd,
          policy: effectiveMemberPolicy(service.requireSession(caller.swarmId), member),
          ...(member.integrationId ? { integrationId: member.integrationId } : {}),
        };
      }
      if (action === 'kill') {
        await service.killMember(caller.swarmId, str(args.name) ?? '', { force: caller.role === 'user' && args.force === true });
        return { killed: str(args.name) };
      }
      if (action === 'plan') return { plan: service.setPlan(caller, args) };
      if (action === 'approve_plan') return { phase: service.approvePlanFromChat(caller.swarmId).phase };
      if (action === 'grant') return service.grantFromChat(caller.swarmId, str(args.name) ?? '', str(args.request) ?? '');
      if (S3_ACTIONS.has(action)) throw new OrchestrationError('operation_rejected', `swarm(action="${action}") 将在 Phase S3 开放。`);
      throw new OrchestrationError('invalid_argument', `未知的 swarm action：${action}`);
    }
    case 'post_message': {
      const input = {
        text: str(args.text) ?? '',
        ...(str(args.channel) ? { channel: str(args.channel) } : {}),
        ...(Number.isSafeInteger(args.replyTo) ? { replyTo: args.replyTo as number } : {}),
      };
      return args.steer === true ? service.postMessageWithSteer(caller, input) : service.postMessage(caller, input);
    }
    case 'read_board': {
      const posts = service.readBoard(caller, {
        ...(str(args.channel) ? { channel: str(args.channel) } : {}),
        ...(Number.isFinite(Number(args.since)) ? { since: Number(args.since) } : {}),
        ...(Array.isArray(args.seqs) ? { seqs: args.seqs.map(Number) } : {}),
        ...(Number.isFinite(Number(args.limit)) ? { limit: Number(args.limit) } : {}),
      });
      if (opts.persistCursor !== false && !service.store.isReadOnly() && !service.store.isSessionReadOnly(caller.swarmId)) {
        markCoordinatorRead(service, caller, posts, args.channel);
      }
      return { posts: posts.map(postView), lastSeq: service.requireSession(caller.swarmId).nextSeq - 1 };
    }
    case 'board_wait': {
      const posts = await service.boardWait(caller, {
        since: Number(args.since) || 0,
        ...(str(args.channel) ? { channel: str(args.channel) } : {}),
        mentionsOnly: args.mentions_only !== false,
        ...(Number.isFinite(Number(args.timeoutMs)) ? { timeoutMs: Number(args.timeoutMs) } : {}),
      }, signal);
      if (opts.persistCursor !== false && !service.store.isReadOnly() && !service.store.isSessionReadOnly(caller.swarmId)) {
        markCoordinatorRead(service, caller, posts, args.channel);
      }
      return { posts: posts.map(postView), timedOut: posts.length === 0, lastSeq: service.requireSession(caller.swarmId).nextSeq - 1 };
    }
    default:
      throw new OrchestrationError('not_found', `Unknown Swarm tool: ${tool}`);
  }
}

function statusFor(error: unknown): number {
  if (!(error instanceof OrchestrationError)) return 500;
  if (error.data?.reason === 'permission_denied') return 403;
  if (error.code === 'not_found') return 404;
  if (error.code === 'invalid_argument') return 400;
  return 409;
}

/** The Swarm plane on the shared agent control-plane endpoint (`POST /swarm/<tool>`). */
export function swarmControlMount(service: SwarmService): ControlPlaneMount<SwarmCaller> {
  return {
    prefix: 'swarm',
    toolPattern: /^[A-Za-z_]+$/,
    authenticate: (token) => service.authenticate(token),
    receiptScope: (caller) => caller.role === 'lobby' || !caller.swarmId
      ? `swarm-lobby:${caller.sessionId ?? caller.name}`
      : `swarm:${caller.swarmId}:${caller.memberId ?? caller.role}${caller.sessionId ? `:${caller.sessionId}` : ''}`,
    isReadCall: (tool, args) => isSwarmReadCall(tool, args),
    // Members, worktrees, processes and Git are external; posts and plans live in runtime.db.
    durableClaim: (tool, args) => tool === 'OfficeEdit' || tool === 'start_swarm' || SWARM_GIT_TOOLS.has(tool)
      || (tool === 'swarm' && ['add', 'kill'].includes(str(args.action) ?? ''))
      // A live steer reaches the provider (driver.steer) mid-call.
      || (tool === 'post_message' && args.steer === true),
    dispatch: async (caller, tool, args, signal, ctx) => {
      const settleForRead = () => (service.store.settleForRead
        ? service.store.settleForRead()
        : service.store.flushDurable().catch(() => undefined));
      const readOnlyCall = isSwarmReadCall(tool, args);
      if (readOnlyCall) await settleForRead();
      try {
        const result = await dispatchSwarmTool(service, caller, tool, args, signal, {
          persistCursor: !service.store.isReadOnly() && (!caller.swarmId || !service.store.isSessionReadOnly(caller.swarmId)),
        });
        if (readOnlyCall) await settleForRead();
        else {
          ctx?.beforeCommit?.({ ok: true, result });
          await service.store.flushDurable();
        }
        return result;
      } catch (error) {
        if (!readOnlyCall) ctx?.beforeCommit?.({ ok: false, error });
        await settleForRead();
        throw error;
      }
    },
    failure: (error, scrub) => ({
      status: statusFor(error),
      body: {
        ok: false,
        error: scrub(error instanceof Error ? error.message : String(error)),
        ...(error instanceof OrchestrationError ? { code: error.code, ...(error.data ? { data: JSON.parse(scrub(JSON.stringify(error.data))) } : {}) } : {}),
      },
    }),
  };
}

/**
 * A control-plane endpoint serving only the Swarm plane (`POST /swarm/<tool>`, `Authorization:
 * Bearer <token>`): for a standalone SwarmService and tests. The desktop mounts the Swarm plane on
 * the shared `AgentControlPlaneServer` instead.
 */
export class SwarmHttpServer {
  private readonly server = new AgentControlPlaneServer();

  constructor(service: SwarmService, opts: { receipts?: MutationReceiptPort } = {}) {
    if (opts.receipts) this.server.useReceipts(opts.receipts);
    this.server.mount(swarmControlMount(service));
  }

  get url(): string {
    if (!this.server.listening) throw new Error('Swarm HTTP server is not listening');
    return this.server.url('swarm');
  }

  async listen(port = 0): Promise<string> {
    await this.server.listen(port);
    return this.url;
  }

  close(): Promise<void> {
    return this.server.close();
  }
}
