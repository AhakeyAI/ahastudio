import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import {
  assertWorkstreamCallWritable,
  assertWorkstreamToolAllowed,
  WORKSTREAM_SWARM_TOOLS,
  type WorkstreamCaller,
} from './workstream-permissions.js';
import type { WorkstreamService } from './workstream-service.js';
import { WorkstreamError } from './workstream-types.js';

const MAX_BODY_BYTES = 1024 * 1024;

/** Executes one Workstream MCP tool for an authenticated caller; permissions are checked here, never in prompts. */
export async function dispatchWorkstreamTool(
  service: WorkstreamService, caller: WorkstreamCaller, tool: string, args: Record<string, unknown>, signal?: AbortSignal,
): Promise<unknown> {
  if (tool === '_context') return service.context(caller);
  assertWorkstreamToolAllowed(caller, tool, args);
  // A newer-version snapshot opens read-only: every state change or side effect is refused at the entry (I10).
  assertWorkstreamCallWritable(service.store.isWorkstreamReadOnly(caller.workstreamId), tool, args);
  if (WORKSTREAM_SWARM_TOOLS.has(tool)) return service.swarmTool(caller, tool, args, signal);
  switch (tool) {
    case 'CreateTask': return { task: service.createTask(caller, args) };
    case 'ListTasks': return service.listTasks(caller, args);
    case 'ReadTask': return { task: service.readTask(caller, args) };
    case 'UpdateTask': return { task: service.updateTask(caller, args) };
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
    case 'SpaceDoc': return service.spaceDoc(caller, args);
    case 'StartTaskSwarm': return service.startTaskSwarm(caller, args);
    default: throw new WorkstreamError('not_found', `未知的 Workstream 工具：${tool}`);
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json), 'cache-control': 'no-store' });
  res.end(json);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        const parsed: unknown = raw ? JSON.parse(raw) : {};
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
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

function scrub(text: string, token: string): string {
  return token ? text.split(token).join('[redacted]') : text;
}

/**
 * Loopback-only endpoint for `workstream-mcp-server.cjs`: `POST /workstream/_context` and
 * `POST /workstream/<tool>` with `Authorization: Bearer <AHA_WS_TOKEN>`. Separate from the Swarm
 * and v1 endpoints; nothing it returns or logs carries a token.
 */
export class WorkstreamHttpServer {
  private server: Server | null = null;
  private port = 0;

  constructor(private readonly service: WorkstreamService) {}

  get url(): string {
    if (!this.server) throw new Error('Workstream HTTP server is not listening');
    return `http://127.0.0.1:${this.port}/workstream`;
  }

  async listen(port = 0): Promise<string> {
    if (this.server) return this.url;
    const server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
    return this.url;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const match = /^\/workstream\/([A-Za-z_]+)$/.exec(req.url ?? '');
    if (req.method !== 'POST' || !match) {
      send(res, 404, { ok: false, code: 'not_found', error: 'Not Found' });
      req.resume();
      return;
    }
    const auth = req.headers.authorization;
    const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const caller = this.service.authenticate(token);
    if (!caller) {
      send(res, 401, { ok: false, code: 'unauthorized', error: 'Unauthorized' });
      req.resume();
      return;
    }
    req.setTimeout(0);
    res.setTimeout(0);
    let args: Record<string, unknown>;
    try {
      args = await readBody(req);
    } catch (error) {
      send(res, 400, { ok: false, code: 'invalid_argument', error: error instanceof Error ? error.message : 'Bad Request' });
      return;
    }
    const abort = new AbortController();
    const onClose = () => { if (!res.writableFinished) abort.abort(); };
    res.once('close', onClose);
    try {
      const result = await dispatchWorkstreamTool(this.service, caller, match[1]!, args, abort.signal);
      if (!res.writableEnded) send(res, 200, { ok: true, result });
    } catch (error) {
      const status = workstreamHttpStatus(error);
      if (status === 500) console.warn('[workstream] tool failed:', scrub(error instanceof Error ? error.message : String(error), token));
      if (!res.writableEnded) {
        const coded = error instanceof WorkstreamError || error instanceof OrchestrationError;
        const data = coded ? (error as WorkstreamError | OrchestrationError).data : undefined;
        send(res, status, {
          ok: false,
          code: coded ? (error as WorkstreamError | OrchestrationError).code : 'internal_error',
          error: scrub(error instanceof Error ? error.message : String(error), token),
          ...(data ? { data: JSON.parse(scrub(JSON.stringify(data), token)) } : {}),
        });
      }
    } finally {
      res.removeListener('close', onClose);
    }
  }
}
