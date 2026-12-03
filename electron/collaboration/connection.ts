import WebSocket from 'ws';
import { z } from 'zod';
import { HubWsRelayConnection } from './hub-ws-relay-channel.js';
import { assertHubCommand, assertHubEvent, assertHubSnapshot, type HubCommand, type HubEvent } from './protocol.js';

const API = '/api/collaboration/v2';
const routeId = z.string().regex(/^[0-9a-f]{32}$/);
const streamNotice = z.discriminatedUnion('type', [
  z.object({ type: z.literal('stream_route'), subscriptionId: routeId, streamId: routeId.nullable() }),
  z.object({ type: z.literal('stream_closed'), subscriptionId: routeId, code: z.string().max(80) }),
  z.object({
    type: z.literal('stream_demand'), subscriptionId: routeId, streamId: routeId,
    taskId: z.string().max(80), attemptId: z.string().max(80), terminalId: z.string().uuid(),
    activeWatchers: z.literal(0).or(z.literal(1)), peerDeviceId: z.string().max(80).optional(),
    ackedSeq: z.string().regex(/^\d{1,20}$/).optional(),
    windowBytes: z.number().int().min(0).max(1024 * 1024).optional(),
  }),
  z.object({
    type: z.literal('peer_signal'), sessionId: routeId, fromDeviceId: z.string().max(80),
    toDeviceId: z.string().max(80), providerId: z.string().max(80),
    encryptedSignal: z.object({
      v: z.literal(1), alg: z.literal('chacha20-poly1305'), keyId: z.string().min(1).max(160),
      nonce: z.string().regex(/^[A-Za-z0-9_-]{16}$/), ct: z.string().regex(/^[A-Za-z0-9_-]{22,8192}$/),
    }).strict(),
  }),
]);
export type StreamNotice = z.infer<typeof streamNotice>;

const FEATURES = 'stream-ws-v1,unified-meeting-v1,unified-review-fixes-v1,unified-stability-v1,unified-hardening-v1,text-artifacts-v1,delivery-review-v1,scope-revision-v1';

export class HubHttpError extends Error {
  constructor(readonly status: number, readonly code?: string) {
    super(code ? `Hub 请求失败 (${status}, ${code})` : `Hub 请求失败 (${status})`);
  }
}

export function normalizeHubUrl(input: string, allowLoopback = false): string {
  const url = new URL(input);
  const loopback = allowLoopback && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  if ((!loopback || url.protocol !== 'http:') && url.protocol !== 'https:') throw new Error('Hub 地址需要 HTTPS');
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Hub 地址须为服务来源地址');
  }
  return url.origin;
}

export async function hubRequest(
  url: string,
  route: '/v2/auth/login' | '/v2/auth/register' | `/api/collaboration/v2/${string}`,
  fetcher: typeof fetch,
  options: { token?: string; body?: unknown; generation?: number; signal?: AbortSignal } = {},
): Promise<unknown> {
  const { token, body, generation, signal } = options;
  const json = body === undefined ? undefined : JSON.stringify(body);
  if (json && Buffer.byteLength(json) > 64_000) throw new Error('Hub 请求超过 64000 字节');
  const headers: Record<string, string> = { 'X-Station-Features': FEATURES };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (json) headers['Content-Type'] = 'application/json';
  if (generation !== undefined) headers['X-Station-Generation'] = String(generation);
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetcher(url + route, {
    method: json === undefined ? 'GET' : 'POST', headers, body: json, redirect: 'error',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null) as { detail?: { code?: unknown } } | null;
    const code = error?.detail?.code;
    throw new HubHttpError(response.status, typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : undefined);
  }
  if (!response.body) throw new Error('Hub 返回空响应');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > 16 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('Hub 响应超过 16 MiB');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export interface HubLink {
  generation: number;
  streamWs: boolean;
  signal: AbortSignal;
  current(): boolean;
}

interface ConnectionOptions {
  url: string;
  token: string;
  deviceId: string;
  fetch: typeof fetch;
  onReady(link: HubLink): Promise<void>;
  onChanged(link: HubLink): Promise<void>;
  onStreamNotice?(notice: StreamNotice): void;
  onStatus(connected: boolean, generation?: number): void;
}

export class HubConnection {
  private socket?: WebSocket;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private link?: HubLink;
  private retry = 0;
  private relay?: HubWsRelayConnection;

  constructor(private readonly options: ConnectionOptions) {}

  get connectedLink(): HubLink | undefined { return this.link; }

  start(): void {
    this.stop();
    this.retry = 0;
    this.connect();
  }

  stop(): void {
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = undefined;
    this.link = undefined;
    this.controller?.abort();
    this.relay?.stop();
    this.relay = undefined;
    socket?.close();
    this.options.onStatus(false);
  }

  command(command: HubCommand, link: HubLink | undefined = this.link, signal?: AbortSignal): Promise<unknown> {
    assertHubCommand(command);
    if (!link) return Promise.reject(new Error('Hub 尚未连接'));
    return this.request(link, 'commands', command, signal);
  }

  async snapshot(link: HubLink) {
    const value = await this.request(link, 'snapshot');
    assertHubSnapshot(value);
    return value;
  }

  async events(link: HubLink, after: number): Promise<{ cursor: number; events: HubEvent[] }> {
    const page = await this.request(link, 'events?after=' + after) as {
      protocol?: unknown; cursor?: number; events?: unknown[];
    };
    if (page?.protocol !== 2 || !Number.isSafeInteger(page.cursor) || page.cursor! < after || !Array.isArray(page.events)) {
      throw new Error('无效的 Hub 事件页');
    }
    const events = page.events.map(event => {
      assertHubEvent(event);
      return event;
    });
    return { cursor: page.cursor!, events };
  }

  async receipt(link: HubLink, command: HubCommand, signal?: AbortSignal): Promise<unknown> {
    return this.request(link, 'task-command-receipts', command, signal);
  }

  acquireStream(streamId: string) {
    const link = this.link;
    if (!link?.current()) throw new Error('Hub 尚未连接');
    this.relay ??= new HubWsRelayConnection(this.options.url.replace(/^http/, 'ws') + '/ws/stream?protocol=2', {
      Authorization: 'Bearer ' + this.options.token, 'X-Station-Device': this.options.deviceId,
      'X-Station-Generation': String(link.generation), 'X-Station-Features': FEATURES,
    });
    return this.relay.acquire(streamId);
  }

  private async request(link: HubLink, route: string, body?: unknown, signal?: AbortSignal) {
    if (!link.current()) throw new Error('Hub 连接代次已变化');
    try {
      const value = await hubRequest(this.options.url, `${API}/${route}`, this.options.fetch, {
        token: this.options.token, body, generation: link.generation,
        signal: signal ? AbortSignal.any([link.signal, signal]) : link.signal,
      });
      if (!link.current()) throw new Error('Hub 连接代次已变化');
      return value;
    } catch (error) {
      if (link.current() && error instanceof HubHttpError &&
          (error.status === 401 || error.code === 'AUTH_INVALID')) this.stop();
      throw error;
    }
  }

  private connect(): void {
    const socket = new WebSocket(this.options.url.replace(/^http/, 'ws') + '/ws/station?protocol=2', {
      headers: { Authorization: 'Bearer ' + this.options.token, 'X-Station-Device': this.options.deviceId,
        'X-Station-Features': FEATURES },
      maxPayload: 65_536, handshakeTimeout: 15_000, followRedirects: false,
    });
    this.socket = socket;
    const controller = new AbortController();
    this.controller = controller;
    let ready: HubLink | undefined;
    const earlyNotices: StreamNotice[] = [];
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const expectPong = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => socket.close(), 40_000);
    };
    let dirty = false;
    let draining = false;
    const drain = async () => {
      if (!ready || !this.link || draining) return;
      draining = true;
      try {
        while (dirty && ready.current()) {
          dirty = false;
          await this.options.onChanged(ready);
        }
      } finally { draining = false; }
    };
    const handshake = setTimeout(() => socket.close(), 15_000);
    socket.on('message', raw => {
      if (this.socket !== socket) return;
      void (async () => {
        const message = JSON.parse(raw.toString()) as {
          protocol: number; type: string; generation: number; capabilities?: unknown;
        };
        if (message.protocol !== 2 || !Number.isSafeInteger(message.generation) || message.generation < 1) {
          throw new Error('无效的 Hub 心跳协议');
        }
        if (message.type === 'ready' && !ready) {
          clearTimeout(handshake);
          const link: HubLink = {
            generation: message.generation,
            streamWs: Array.isArray(message.capabilities) && message.capabilities.includes('stream-ws-v1'),
            signal: controller.signal,
            current: () => this.socket === socket && !controller.signal.aborted,
          };
          ready = link;
          expectPong();
          heartbeat = setInterval(() => {
            if (link.current() && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ protocol: 2, type: 'ping', generation: link.generation }));
            }
          }, 15_000);
          await this.options.onReady(link);
          if (!link.current()) return;
          this.retry = 0;
          this.link = link;
          this.options.onStatus(true, link.generation);
          for (const notice of earlyNotices.splice(0)) this.options.onStreamNotice?.(notice);
          await drain();
        } else if (ready?.generation === message.generation && message.type === 'pong') {
          expectPong();
        } else if (ready?.generation === message.generation && message.type === 'changed') {
          dirty = true;
          await drain();
        } else if (ready?.generation === message.generation) {
          const notice = streamNotice.parse(message);
          if (this.link === ready) this.options.onStreamNotice?.(notice);
          else if (earlyNotices.length < 128) earlyNotices.push(notice);
          else throw new Error('终端通知队列已满');
        } else throw new Error('无效的 Hub 通知');
      })().catch(() => { if (this.socket === socket) socket.close(1013); });
    });
    socket.on('error', () => {});
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      if (this.socket === socket && [401,403,426].includes(response.statusCode ?? 0)) this.stop();
      else socket.terminate();
    });
    socket.on('close', code => {
      clearTimeout(handshake);
      clearTimeout(watchdog);
      clearInterval(heartbeat);
      controller.abort();
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.link = undefined;
      this.relay?.stop();
      this.relay = undefined;
      this.options.onStatus(false);
      if ([4001,4401,4406].includes(code)) return;
      const delay = Math.min(30_000, 500 * 2 ** Math.min(this.retry++, 6)) + Math.random() * 250;
      this.timer = setTimeout(() => this.connect(), delay);
    });
  }
}
