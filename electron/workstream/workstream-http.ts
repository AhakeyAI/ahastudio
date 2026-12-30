import { AgentControlPlaneServer, type ControlPlaneMount } from '../agent-runtime/control-plane.js';
import type { MutationReceiptPort } from '../agent-runtime/delivery-ports.js';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import {
  assertWorkstreamCallWritable,
  assertWorkstreamToolAllowed,
  isWorkstreamReadCall,
  WORKSTREAM_GIT_TOOLS,
  WORKSTREAM_SWARM_TOOLS,
  type WorkstreamCaller,
} from './workstream-permissions.js';
import type { WorkstreamService } from './workstream-service.js';
import { WorkstreamError } from './workstream-types.js';

/** Tools whose effects reach outside runtime.db (processes, worktrees, files): their receipt claim commits first. */
// InspectAgentOutcome runs Git across awaits: claiming first keeps the store's auto commit free meanwhile.
const WORKSTREAM_EXTERNAL_TOOLS: ReadonlySet<string> = new Set(['OfficeEdit','SpawnAgent', 'SendMessage', 'InterruptAgent', 'HandoffAgent', 'ArchiveAgent',
  'SpaceDoc', 'RequestAttention', 'StartTaskSwarm', 'InspectAgentOutcome']);

/** Executes one Workstream MCP tool for an authenticated caller; permissions are checked here, never in prompts. */
export async function dispatchWorkstreamTool(
  service: WorkstreamService, caller: WorkstreamCaller, tool: string, args: Record<string, unknown>, signal?: AbortSignal,
): Promise<unknown> {
  service.assertCoordinator?.(caller, tool, args);
  if (tool === '_context') return service.context(caller);
  const office=tool==='OfficeEdit' ? service.officeCaller?.(caller) : undefined;
  assertWorkstreamToolAllowed(caller, tool, args,!!office);
  if (service.isDeleting(caller.workstreamId)) throw new WorkstreamError('operation_rejected', '工作流正在删除。');
  // A newer-version snapshot opens read-only: every state change or side effect is refused at the entry (I10).
  assertWorkstreamCallWritable(service.store.isWorkstreamReadOnly(caller.workstreamId), tool, args);
  if (WORKSTREAM_SWARM_TOOLS.has(tool)) return service.swarmTool(caller, tool, args, signal);
  if (WORKSTREAM_GIT_TOOLS.has(tool)) return service.gitTool(caller, tool, args);
  switch (tool) {
    case 'OfficeEdit':
      if(!office || !service.roomGuard?.officeEdit)throw new WorkstreamError('permission_denied','没有 Office 改稿授权');
      return service.roomGuard.officeEdit(office,args,signal);
    case 'CreateTask': return { task: service.createTask(caller, args) };
    case 'ListTasks': return service.listTasks(caller, args);
    case 'ReadTask': {
      const task = service.readTask(caller, args);
      return { task, ...service.taskBlockInfo(task) };
    }
    case 'UpdateTask': return service.updateTaskReply(caller, args);
    case 'DeleteTask': return service.deleteTask(caller, args);
    case 'SpawnAgent': return service.spawnAgent(caller, args);
    case 'ListAgents': return service.listAgents(caller, args);
    case 'ReadAgentTranscript': return service.readAgentTranscript(caller, args);
    case 'InspectAgentOutcome': return service.inspectAgentOutcome(caller, args);
    case 'SendMessage': return service.sendMessage(caller, args);
    case 'InterruptAgent': return service.interruptAgent(caller, args);
    case 'HandoffAgent': return service.handoffAgent(caller, args);
    case 'RenameAgent': return service.renameAgent(caller, args);
    case 'ArchiveAgent': return service.archiveAgent(caller, args);
    case 'AskUser': return service.askUserQuestions(caller, args);
    case 'WithdrawAskUser': return service.withdrawAskUser(caller, args);
    case 'RequestAttention': return service.requestAttention(caller, args);
    case 'SpaceDoc': return service.spaceDoc(caller, args);
    case 'StartTaskSwarm': return service.startTaskSwarm(caller, args);
    default: throw new WorkstreamError('not_found', `未知的 Workstream 工具：${tool}`);
  }
}

/** HTTP status for a refused call: 403 permission, 404 missing, 400 bad argument, 409 business refusal. */
export function workstreamHttpStatus(error: unknown): number {
  if (error instanceof WorkstreamError) {
    if (error.code === 'permission_denied' || error.data?.reason === 'permission_denied') return 403;
    if (error.code === 'not_found') return 404;
    if (error.code === 'invalid_argument' || error.code === 'duplicate') return 400;
    return 409;
  }
  if (error instanceof OrchestrationError) {
    if (error.data?.reason === 'permission_denied') return 403;
    if (error.code === 'not_found') return 404;
    if (error.code === 'invalid_argument') return 400;
    return 409;
  }
  return 500;
}

/** The Workstream plane on the shared agent control-plane endpoint (`POST /workstream/<tool>`). */
export function workstreamControlMount(service: WorkstreamService): ControlPlaneMount<WorkstreamCaller> {
  return {
    prefix: 'workstream',
    toolPattern: /^[A-Za-z_]+$/,
    authenticate: (token) => service.authenticate(token),
    receiptScope: (caller) => `workstream:${caller.workstreamId}:${caller.agentId ?? 'user'}`,
    isReadCall: (tool, args) => isWorkstreamReadCall(tool, args),
    durableClaim: (tool) => WORKSTREAM_EXTERNAL_TOOLS.has(tool) || WORKSTREAM_GIT_TOOLS.has(tool) || WORKSTREAM_SWARM_TOOLS.has(tool),
    dispatch: async (caller, tool, args, signal, ctx) => {
      const settleForRead = () => (typeof service.store.settleForRead === 'function'
        ? service.store.settleForRead()
        : service.store.flushDurable().catch(() => undefined));
      const readOnlyCall = isWorkstreamReadCall(tool, args);
      if (readOnlyCall) await settleForRead();
      try {
        const result = await dispatchWorkstreamTool(service, caller, tool, args, signal);
        if (readOnlyCall) await settleForRead();
        else {
          // A receipted call commits its receipt with this final batch (P4).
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
    refusal: (status, error) => ({ ok: false, code: status === 404 ? 'not_found' : status === 401 ? 'unauthorized' : 'invalid_argument', error }),
    failure: (error, scrub) => {
      const status = workstreamHttpStatus(error);
      if (status === 500) console.warn('[workstream] tool failed:', scrub(error instanceof Error ? error.message : String(error)));
      const coded = error instanceof WorkstreamError || error instanceof OrchestrationError;
      const data = coded ? (error as WorkstreamError | OrchestrationError).data : undefined;
      return {
        status,
        body: {
          ok: false,
          code: coded ? (error as WorkstreamError | OrchestrationError).code : 'internal_error',
          error: scrub(error instanceof Error ? error.message : String(error)),
          ...(data ? { data: JSON.parse(scrub(JSON.stringify(data))) } : {}),
        },
      };
    },
  };
}

/**
 * A control-plane endpoint serving only the Workstream plane (`POST /workstream/<tool>` with
 * `Authorization: Bearer <token>`): for a standalone WorkstreamService and tests. The desktop mounts
 * the Workstream plane on the shared `AgentControlPlaneServer`; nothing it returns or logs carries a token.
 */
export class WorkstreamHttpServer {
  private readonly server = new AgentControlPlaneServer();

  constructor(service: WorkstreamService, opts: { receipts?: MutationReceiptPort } = {}) {
    if (opts.receipts) this.server.useReceipts(opts.receipts);
    this.server.mount(workstreamControlMount(service));
  }

  get url(): string {
    if (!this.server.listening) throw new Error('Workstream HTTP server is not listening');
    return this.server.url('workstream');
  }

  async listen(port = 0): Promise<string> {
    await this.server.listen(port);
    return this.url;
  }

  close(): Promise<void> {
    return this.server.close();
  }
}
