import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { OrchestrationError } from '../orchestration/orchestration-types.js';
import { effectiveMemberPolicy } from './swarm-autonomy.js';
import { buildSwarmCoordinatorInstructions } from './swarm-coordinator.js';
import { assertSwarmToolAllowed, swarmToolsForRole } from './swarm-permissions.js';
import type { SwarmService } from './swarm-service.js';
import type { SwarmCaller, SwarmPost } from './swarm-types.js';

const MAX_BODY_BYTES = 1024 * 1024;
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
    const tools = caller.sessionId ? ['start_swarm', ...swarmToolsForRole('coordinator')] : swarmToolsForRole(caller.role);
    return { swarmId: caller.swarmId, role: caller.role, name: caller.name, tools };
  }
  if (tool === 'start_swarm') {
    if (!caller.sessionId) throw new OrchestrationError('operation_rejected', '只有主对话可以启动 Swarm。', { reason: 'permission_denied' });
    const started = await service.startFromLobby(caller, args);
    const session = service.requireSession(started.swarmId);
    return { ...started, instructions: buildSwarmCoordinatorInstructions(session, service.availableClis()) };
  }
  assertSwarmToolAllowed(caller, tool, args);
  switch (tool) {
    case 'swarm': {
      const action = str(args.action) ?? '';
      if (action === 'status') return service.status(caller.swarmId);
      if (action === 'add') {
        const member = await service.addMember(caller, {
          name: str(args.name) ?? '', cli: str(args.cli) ?? '', brief: str(args.brief) ?? '',
          model: str(args.model) ?? null, effort: str(args.effort) ?? null, readOnly: args.readOnly === true,
          ...(args.workspace === 'inherit' || args.workspace === 'worktree' ? { workspace: args.workspace } : {}),
          ...(str(args.inheritFrom) ? { inheritFrom: str(args.inheritFrom) } : {}),
          ...(Array.isArray(args.channels) ? { channels: args.channels.map(String) } : {}),
          ...(args.policy === 'workspace-write' || args.policy === 'full-auto' || args.policy === 'read-only' ? { policy: args.policy } : {}),
        });
        return { name: member.name, cli: member.cliId, state: member.state, worktreePath: member.worktreePath, cwd: member.cwd, policy: effectiveMemberPolicy(service.requireSession(caller.swarmId), member) };
      }
      if (action === 'kill') {
        await service.killMember(caller.swarmId, str(args.name) ?? '', { force: args.force === true });
        return { killed: str(args.name) };
      }
      if (action === 'sync') return service.landing.sync(caller.swarmId, str(args.name) ?? '');
      if (action === 'land') return service.landing.land(caller.swarmId, str(args.name) ?? '', str(args.message));
      if (action === 'plan') return { plan: service.setPlan(caller, args) };
      if (action === 'approve_plan') return { phase: service.approvePlanFromChat(caller.swarmId).phase };
      if (action === 'grant') return service.grantFromChat(caller.swarmId, str(args.name) ?? '', str(args.request) ?? '');
      if (S3_ACTIONS.has(action)) throw new OrchestrationError('operation_rejected', `swarm(action="${action}") 将在 Phase S3 开放。`);
      throw new OrchestrationError('invalid_argument', `未知的 swarm action：${action}`);
    }
    case 'post_message': {
      if (caller.role === 'blind-reviewer' && (args.verdict !== undefined || args.findings !== undefined)) {
        return service.landing.submitBlindReview(caller, { text: str(args.text), verdict: args.verdict, findings: args.findings });
      }
      const result = service.postMessage(caller, {
        text: str(args.text) ?? '',
        ...(str(args.channel) ? { channel: str(args.channel) } : {}),
        ...(Number.isSafeInteger(args.replyTo) ? { replyTo: args.replyTo as number } : {}),
      });
      return args.steer === true ? { ...result, note: 'steer 实时纠偏将在 Phase S3 开放；消息已排队到对方本轮结束后。' } : result;
    }
    case 'read_board': {
      const posts = service.readBoard(caller, {
        ...(str(args.channel) ? { channel: str(args.channel) } : {}),
        ...(Number.isFinite(Number(args.since)) ? { since: Number(args.since) } : {}),
        ...(Array.isArray(args.seqs) ? { seqs: args.seqs.map(Number) } : {}),
        ...(Number.isFinite(Number(args.limit)) ? { limit: Number(args.limit) } : {}),
      });
      if (opts.persistCursor !== false) markCoordinatorRead(service, caller, posts, args.channel);
      return { posts: posts.map(postView), lastSeq: service.requireSession(caller.swarmId).nextSeq - 1 };
    }
    case 'board_wait': {
      const posts = await service.boardWait(caller, {
        since: Number(args.since) || 0,
        ...(str(args.channel) ? { channel: str(args.channel) } : {}),
        mentionsOnly: args.mentions_only !== false,
        ...(Number.isFinite(Number(args.timeoutMs)) ? { timeoutMs: Number(args.timeoutMs) } : {}),
      }, signal);
      if (opts.persistCursor !== false) markCoordinatorRead(service, caller, posts, args.channel);
      return { posts: posts.map(postView), timedOut: posts.length === 0, lastSeq: service.requireSession(caller.swarmId).nextSeq - 1 };
    }
    case 'verify': {
      const record = await service.landing.verify(caller, {
        ...(args.scope === 'member' || args.scope === 'integration' ? { scope: args.scope } : {}),
        ...(str(args.name) ? { name: str(args.name) } : {}),
      });
      return { verificationId: record.id, status: record.status, snapshotOid: record.snapshotOid };
    }
    case 'publish_to_main': {
      if (str(args.confirmHead)) {
        if (caller.role !== 'coordinator') throw new OrchestrationError('operation_rejected', '只有协调者可以转达人的合入确认。', { reason: 'permission_denied' });
        return { landingGate: await service.landing.confirmPublishFromChat(caller, str(args.confirmHead)!) };
      }
      const gate = await service.landing.publishToMain(caller, {
        summary: str(args.summary) ?? '',
        ...(str(args.skipBlindReviewReason) ? { skipBlindReviewReason: str(args.skipBlindReviewReason) } : {}),
      });
      return { landingGate: gate };
    }
    default:
      throw new OrchestrationError('not_found', `Unknown Swarm tool: ${tool}`);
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

function statusFor(error: unknown): number {
  if (!(error instanceof OrchestrationError)) return 500;
  if (error.data?.reason === 'permission_denied') return 403;
  if (error.code === 'not_found') return 404;
  if (error.code === 'invalid_argument') return 400;
  return 409;
}

/**
 * Loopback-only HTTP endpoint for `swarm-mcp-server.cjs` (`POST /swarm/<tool>`, `Authorization:
 * Bearer <AHA_SWARM_TOKEN>`). It is separate from the v1 orchestration endpoint on purpose.
 */
export class SwarmHttpServer {
  private server: Server | null = null;
  private port = 0;

  constructor(private readonly service: SwarmService) {}

  get url(): string {
    if (!this.server) throw new Error('Swarm HTTP server is not listening');
    return `http://127.0.0.1:${this.port}/swarm`;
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
    const match = /^\/swarm\/([a-z_]+)$/.exec(req.url ?? '');
    if (req.method !== 'POST' || !match) {
      send(res, 404, { ok: false, error: 'Not Found' });
      req.resume();
      return;
    }
    const auth = req.headers.authorization;
    const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : null;
    const caller = this.service.authenticate(token);
    if (!caller) {
      send(res, 401, { ok: false, error: 'Unauthorized' });
      req.resume();
      return;
    }
    req.setTimeout(0);
    res.setTimeout(0);
    let args: Record<string, unknown>;
    try {
      args = await readBody(req);
    } catch (error) {
      send(res, 400, { ok: false, error: error instanceof Error ? error.message : 'Bad Request' });
      return;
    }
    const abort = new AbortController();
    const onClose = () => { if (!res.writableFinished) abort.abort(); };
    res.once('close', onClose);
    try {
      const result = await dispatchSwarmTool(this.service, caller, match[1]!, args, abort.signal);
      if (!res.writableEnded) send(res, 200, { ok: true, result });
    } catch (error) {
      if (!res.writableEnded) {
        send(res, statusFor(error), {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof OrchestrationError ? { code: error.code, ...(error.data ? { data: error.data } : {}) } : {}),
        });
      }
    } finally {
      res.removeListener('close', onClose);
    }
  }
}
