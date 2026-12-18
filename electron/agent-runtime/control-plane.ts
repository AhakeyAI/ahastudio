import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { MutationReceiptPort } from './delivery-ports.js';
import {
  IDEMPOTENCY_HEADER, IDEMPOTENCY_VERSION, MUTATION_ID_HEADER, MutationGuard, MutationRefusal, validMutationId, type GuardContext,
} from './mutation-guard.js';

const MAX_BODY_BYTES = 1024 * 1024;

/** One platform's tool surface on the shared endpoint (`POST /<prefix>/<tool>`). */
export interface ControlPlaneMount<C> {
  /** URL segment, e.g. `swarm` or `workstream`. */
  prefix: string;
  /** Allowed tool-name characters for this plane. */
  toolPattern: RegExp;
  /** The caller behind a Bearer token of this plane, or null (401). */
  authenticate(token: string): C | null;
  /** `ctx.beforeCommit` (receipted calls only) must run right before the mount's own final commit. */
  dispatch(caller: C, tool: string, args: Record<string, unknown>, signal: AbortSignal, ctx?: DispatchContext): Promise<unknown>;
  /**
   * Stable identity of the caller for mutation receipts (never the rotatable token). Without it the
   * plane does not deduplicate and a `x-aha-mutation-id` header is ignored.
   */
  receiptScope?(caller: C): string | null;
  /** Read-only calls skip receipts. `_context` is always read-only. */
  isReadCall?(tool: string, args: Record<string, unknown>): boolean;
  /** The tool reaches outside runtime.db (process, Git, files, memory): commit the claim before it runs. */
  durableClaim?(tool: string, args: Record<string, unknown>): boolean;
  /** HTTP status and JSON body for a refused call; `scrub` removes the caller's token from any text. */
  failure(error: unknown, scrub: (text: string) => string): { status: number; body: Record<string, unknown> };
  /** Body for transport-level refusals (404 / 401 / 400). */
  refusal?(status: 400 | 401 | 404, error: string): Record<string, unknown>;
}

export type DispatchContext = Partial<GuardContext>;

function send(res: ServerResponse, status: number, body: unknown, idempotent = false): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(json), 'cache-control': 'no-store',
    ...(idempotent ? { [IDEMPOTENCY_HEADER]: IDEMPOTENCY_VERSION } : {}),
  });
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

const defaultRefusal = (_status: number, error: string): Record<string, unknown> => ({ ok: false, error });

/**
 * The one loopback HTTP endpoint behind `agent-mcp-server.cjs` (U2): every platform mounts its tools
 * under its own prefix and authenticates with its own plane of the shared token table. Body limits,
 * Bearer parsing, client-abort signals and token scrubbing live here once.
 */
export class AgentControlPlaneServer {
  private server: Server | null = null;
  private port = 0;
  private readonly mounts = new Map<string, ControlPlaneMount<unknown>>();
  private guard: MutationGuard | null = null;

  private gate: { promise: Promise<void>; release: () => void; holds: number } | null = null;
  private writes = 0;
  private drained: Array<() => void> = [];

  /** Resolves once no write call is executing (held calls do not count; they have not started). */
  drainWrites(): Promise<void> {
    if (this.writes === 0) return Promise.resolve();
    return new Promise((resolve) => { this.drained.push(resolve); });
  }

  /**
   * Holds every new write call (read-only calls still run) until each returned function is called,
   * e.g. while a whole-Profile backup drains writers. Calls already running are not interrupted.
   */
  hold(): () => void {
    if (!this.gate) {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => { release = resolve; });
      this.gate = { promise, release, holds: 0 };
    }
    const gate = this.gate;
    gate.holds += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--gate.holds === 0 && this.gate === gate) {
        this.gate = null;
        gate.release();
      }
    };
  }

  /** Enables the MCP idempotency protocol for every plane that names a receipt scope. */
  useReceipts(port: MutationReceiptPort): void {
    this.guard = new MutationGuard(port);
  }

  mount<C>(mount: ControlPlaneMount<C>): void {
    if (this.mounts.has(mount.prefix)) throw new Error(`Control-plane prefix already mounted: ${mount.prefix}`);
    this.mounts.set(mount.prefix, mount as ControlPlaneMount<unknown>);
  }

  get listening(): boolean {
    return this.server !== null;
  }

  /** `http://127.0.0.1:<port>/<prefix>` for one mounted plane. */
  url(prefix: string): string {
    if (!this.server) throw new Error('Agent control-plane server is not listening');
    return `http://127.0.0.1:${this.port}/${prefix}`;
  }

  async listen(port = 0): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => { void this.handle(req, res); });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => resolve());
    });
    this.server = server;
    this.port = (server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const match = /^\/([a-z]+)\/([^/?#]+)$/.exec(req.url ?? '');
    const mount = match ? this.mounts.get(match[1]!) : undefined;
    const refusal = (status: 400 | 401 | 404, error: string) => (mount?.refusal ?? defaultRefusal)(status, error);
    if (req.method !== 'POST' || !match || !mount || !mount.toolPattern.test(match[2]!)) {
      send(res, 404, refusal(404, 'Not Found'));
      req.resume();
      return;
    }
    const auth = req.headers.authorization;
    const token = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    const caller = token ? mount.authenticate(token) : null;
    if (!caller) {
      send(res, 401, refusal(401, 'Unauthorized'));
      req.resume();
      return;
    }
    req.setTimeout(0);
    res.setTimeout(0);
    let args: Record<string, unknown>;
    try {
      args = await readBody(req);
    } catch (error) {
      send(res, 400, refusal(400, error instanceof Error ? error.message : 'Bad Request'));
      return;
    }
    const abort = new AbortController();
    const onClose = () => { if (!res.writableFinished) abort.abort(); };
    res.once('close', onClose);
    const scrub = (text: string) => text.split(token).join('[redacted]');
    const tool = match[2]!;
    let counted = false;
    const rawId = req.headers[MUTATION_ID_HEADER];
    const mutationId = typeof rawId === 'string' ? rawId : undefined;
    const scope = this.guard && mount.receiptScope ? mount.receiptScope(caller) : null;
    const idempotent = Boolean(scope);
    try {
      if (mutationId !== undefined && !validMutationId(mutationId)) {
        send(res, 400, refusal(400, 'Invalid mutation id'), idempotent);
        return;
      }
      const readCall = tool === '_context' || (mount.isReadCall?.(tool, args) ?? false);
      if (!readCall) {
        // Held (e.g. during a backup): wait, but give up on a client that went away meanwhile.
        while (this.gate && !abort.signal.aborted) {
          const gate = this.gate.promise;
          await new Promise<void>((resolve) => {
            abort.signal.addEventListener('abort', () => resolve(), { once: true });
            void gate.then(resolve);
          });
        }
        if (abort.signal.aborted || res.writableEnded || res.destroyed) return;
        this.writes += 1;
        counted = true;
      }
      if (this.guard && scope && mutationId && !readCall) {
        const outcome = await this.guard.execute(
          { scope, id: mutationId, action: `${mount.prefix}/${tool}`, args, durableClaim: mount.durableClaim?.(tool, args) ?? true, now: Date.now() },
          (ctx) => mount.dispatch(caller, tool, args, abort.signal, ctx),
          (error) => mount.failure(error, scrub),
        );
        if (res.writableEnded) return;
        const mutation = { id: mutationId, replayed: outcome.replayed };
        if (outcome.ok) send(res, 200, { ok: true, result: outcome.result, mutation }, true);
        else send(res, outcome.status, { ...outcome.body, mutation }, true);
        return;
      }
      const result = await mount.dispatch(caller, tool, args, abort.signal);
      if (!res.writableEnded) send(res, 200, { ok: true, result }, idempotent);
    } catch (error) {
      if (!res.writableEnded) {
        if (error instanceof MutationRefusal) {
          send(res, error.status, { ok: false, code: error.code, error: error.message, mutation: { id: mutationId, replayed: false } }, idempotent);
        } else {
          const { status, body } = mount.failure(error, scrub);
          send(res, status, body, idempotent);
        }
      }
    } finally {
      res.removeListener('close', onClose);
      if (counted && --this.writes === 0) {
        for (const resolve of this.drained.splice(0)) resolve();
      }
    }
  }
}
