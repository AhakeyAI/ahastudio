import WebSocket from 'ws';
import { z } from 'zod';
import { HubWsRelayConnection } from './hub-ws-relay-channel.js';
import { GIT_BUNDLE_FEATURE, HUB_BUNDLE_CHUNK } from './git-bundle-sync.js';
import { DEVICE_METRICS_FEATURE, DEVICE_METRICS_MAX_BYTES, validDeviceMetrics, type DeviceMetricsFrame, assertHubCommand, assertHubEvent, assertHubSnapshot, PEER_CONTROL_FEATURE, validIceServers, validPeerEnvelope,
  validPeerSignal, type HubCommand, type HubEvent, type IceServers, type MailboxEntry, type PeerEnvelope,
  type PeerSignal } from './protocol.js';

const API = '/api/collaboration/v2';
const peerFeatures = ',' + PEER_CONTROL_FEATURE + ',' + GIT_BUNDLE_FEATURE;
const routeId = z.string().regex(/^[0-9a-f]{32}$/);
const streamNotice = z.discriminatedUnion('type', [
  z.object({ type: z.literal('stream_route'), subscriptionId: routeId, streamId: routeId.nullable() }),
  z.object({ type: z.literal('stream_closed'), subscriptionId: routeId, code: z.string().max(80) }),
  z.object({
    type: z.literal('stream_demand'), subscriptionId: routeId, streamId: routeId,
    taskId: z.string().max(80), attemptId: z.string().max(80), terminalId: z.string().uuid(),
    activeWatchers: z.literal(0).or(z.literal(1)), peerDeviceId: z.string().max(80).optional(),
    ackedSeq: z.string().regex(/^\d{1,20}$/).optional(),
    viewerSequence: z.string().regex(/^\d{1,20}$/).optional(),
    windowBytes: z.number().int().min(0).max(1024 * 1024).optional(),
  }),
]);
export type StreamNotice = z.infer<typeof streamNotice> | (PeerSignal & { type: 'peer_signal'; fromDeviceId: string });
type MetricsNotice = { type: 'device_metrics'; fromDeviceId: string; frame: DeviceMetricsFrame };
type StationNotice = StreamNotice | MetricsNotice | (MailboxEntry & { type: 'mailbox_envelope' });

export const WEBRTC_FEATURE = 'webrtc-p2p-v1';
const FEATURES = 'stream-ws-v1,unified-meeting-v1,unified-review-fixes-v1,unified-stability-v1,unified-hardening-v1,text-artifacts-v1,delivery-review-v1,scope-revision-v1' +
  ',' + DEVICE_METRICS_FEATURE + (process.env.AHA_DISABLE_WEBRTC === '1' ? '' : ',' + WEBRTC_FEATURE);

function isMailboxEntry(value: unknown): value is MailboxEntry {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Partial<MailboxEntry>;
  return Number.isSafeInteger(entry.cursor) && entry.cursor! > 0 && validPeerEnvelope(entry.envelope);
}

function parseNotice(message: { protocol: number; generation: number; type: string; fromDeviceId?: unknown }): StationNotice {
  if (message.type === 'mailbox_envelope') {
    if (!isMailboxEntry(message)) throw new Error('无效的 Hub 信箱通知');
    return { type: message.type, cursor: message.cursor, envelope: message.envelope };
  }
  if (message.type === 'device_metrics') {
    const { fromDeviceId, frame } = message as { fromDeviceId?: unknown; frame?: unknown };
    if (typeof fromDeviceId !== 'string' || !fromDeviceId || fromDeviceId.length > 80 ||
        !validDeviceMetrics(frame) || Buffer.byteLength(JSON.stringify(frame)) > DEVICE_METRICS_MAX_BYTES) {
      throw new Error('无效的设备遥测');
    }
    return { type: message.type, fromDeviceId, frame };
  }
  if (message.type !== 'peer_signal') return streamNotice.parse(message);
  const { protocol, generation, type, fromDeviceId, ...payload } = message;
  if (typeof fromDeviceId !== 'string' || !fromDeviceId || fromDeviceId.length > 80 || !validPeerSignal(payload)) {
    throw new Error('无效的 Hub 信令');
  }
  return { ...payload, type, fromDeviceId };
}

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
  options: { token?: string; body?: unknown; generation?: number; signal?: AbortSignal; peerControl?: boolean } = {},
): Promise<unknown> {
  const { token, body, generation, signal } = options;
  const json = body === undefined ? undefined : JSON.stringify(body);
  const limit = route === '/api/collaboration/v2/mailbox/send' ? 256 * 1024 + 64 : 64_000;
  if (json && Buffer.byteLength(json) > limit) throw new Error('Hub 请求超过路由大小限制');
  const headers: Record<string, string> = { 'X-Station-Features': FEATURES + (options.peerControl ? peerFeatures : '') };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (json) headers['Content-Type'] = 'application/json';
  if (generation !== undefined) headers['X-Station-Generation'] = String(generation);
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetcher(url + route, {
    method: json === undefined ? 'GET' : 'POST', headers, body: json, redirect: 'error',
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
  });
  if (!response.ok) {
    const error = await readHubBody(response, 65536).then(bytes => JSON.parse(bytes.toString('utf8'))).catch(() => null) as { detail?: { code?: unknown } } | null;
    const code = error?.detail?.code;
    throw new HubHttpError(response.status, typeof code === 'string' && /^[A-Z0-9_]{1,80}$/.test(code) ? code : undefined);
  }
  return JSON.parse((await readHubBody(response, 16 * 1024 * 1024)).toString('utf8'));
}

async function readHubBody(response: Response, limit: number): Promise<Buffer> {
  if (!response.body) throw new Error('Hub 返回空响应');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw new Error('Hub 响应超过路由大小限制');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export interface HubLink {
  generation: number;
  streamWs: boolean;
  peerControl?: boolean;
  gitBundle?: boolean;
  deviceMetrics?: boolean;
  iceServers?: IceServers;
  signal: AbortSignal;
  current(): boolean;
}

interface ConnectionOptions {
  url: string;
  token: string;
  deviceId: string;
  fetch: typeof fetch;
  peerControl?: boolean;
  onReady(link: HubLink): Promise<void>;
  onChanged(link: HubLink): Promise<void>;
  onStreamNotice?(notice: StreamNotice): void;
  onMetrics?(notice: MetricsNotice): void;
  onMailbox?(entry: MailboxEntry): void;
  onStatus(connected: boolean, generation?: number, rejected?: string): void;
}

export class HubConnection {
  private socket?: WebSocket;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private link?: HubLink;
  private retry = 0;
  private lastGenerationRecovery = -Infinity;
  private relay?: HubWsRelayConnection;

  constructor(private readonly options: ConnectionOptions) {}

  get connectedLink(): HubLink | undefined { return this.link; }

  start(): void {
    this.stop();
    this.retry = 0;
    this.connect();
  }

  stop(rejected?: string): void {
    clearTimeout(this.timer);
    const socket = this.socket;
    this.socket = undefined;
    this.link = undefined;
    this.controller?.abort();
    this.relay?.stop();
    this.relay = undefined;
    socket?.close();
    this.options.onStatus(false, undefined, rejected);
  }

  command(command: HubCommand, link: HubLink | undefined = this.link, signal?: AbortSignal): Promise<unknown> {
    assertHubCommand(command);
    if (!link) return Promise.reject(new Error('Hub 尚未连接'));
    return this.request(link, 'commands', command, signal, command.action);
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

  async sendMailbox(link: HubLink, envelope: PeerEnvelope) {
    await this.request(link, 'mailbox/send', { envelope });
  }

  async pollMailbox(link: HubLink, after: number) {
    const page = await this.request(link, 'mailbox/poll?after=' + after) as
      { messages?: unknown[]; cursor?: number; hasMore?: boolean };
    if (!Array.isArray(page?.messages) || !page.messages.every(isMailboxEntry) ||
        !Number.isSafeInteger(page.cursor) || page.cursor! < after || typeof page.hasMore !== 'boolean' ||
        (page.hasMore && page.cursor === after)) throw new Error('无效的 Hub 信箱结果');
    return { messages: page.messages, cursor: page.cursor!, hasMore: page.hasMore };
  }

  async acknowledgeMailbox(link: HubLink, cursors: number[]) {
    await this.request(link, 'mailbox/ack', { cursors });
  }

  bundleCommand(link: HubLink, suffix: string, body: Record<string, unknown>, signal?: AbortSignal) {
    if (!link.gitBundle || (suffix && !/^[a-f0-9]{32}\/(?:complete|ack)$/.test(suffix))) {
      throw new Error('Hub Git bundle 路由不可用。');
    }
    return this.request(link, 'git-bundles' + (suffix ? '/' + suffix : ''), body, signal);
  }

  async bundleChunk(link: HubLink, id: string, part: number, bytes?: Uint8Array, signal?: AbortSignal): Promise<Buffer | undefined> {
    if (!link.gitBundle || !link.current() || !/^[a-f0-9]{32}$/.test(id) ||
        !Number.isSafeInteger(part) || part < 0 || part >= 64 || bytes && bytes.byteLength > HUB_BUNDLE_CHUNK) {
      throw new Error('Hub Git bundle 分片参数无效。');
    }
    const response = await this.options.fetch(this.options.url + API + '/git-bundles/' + id + '/chunks/' + part, {
      method: bytes ? 'PUT' : 'GET', redirect: 'error',
      headers: { Authorization: 'Bearer ' + this.options.token, 'X-Station-Device': this.options.deviceId,
        'X-Station-Generation': String(link.generation), ...(bytes ? { 'Content-Type': 'application/octet-stream' } : {}) },
      ...(bytes ? { body: Uint8Array.from(bytes) } : {}),
      signal: AbortSignal.any([link.signal, AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      let code: string | undefined;
      if (response.status === 409) {
        const body = await readHubBody(response, 2048).catch(() => undefined);
        try {
          if (body && JSON.parse(body.toString('utf8'))?.detail?.code === 'CONNECTION_GENERATION_CHANGED') {
            code = 'CONNECTION_GENERATION_CHANGED';
          }
        } catch { /* Ignore malformed error bodies. */ }
      } else await response.body?.cancel();
      const error = new HubHttpError(response.status, code ?? 'GIT_BUNDLE_CHUNK_FAILED');
      this.recoverStationRequest(link, error);
      throw error;
    }
    const result = await readHubBody(response, bytes ? 2048 : HUB_BUNDLE_CHUNK);
    if (!link.current()) throw new Error('Hub 连接代次已变化。');
    return bytes ? undefined : result;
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

  private async request(link: HubLink, route: string, body?: unknown, signal?: AbortSignal, action?: HubCommand['action']) {
    if (!link.current()) throw new Error('Hub 连接代次已变化');
    try {
      const value = await hubRequest(this.options.url, `${API}/${route}`, this.options.fetch, {
        token: this.options.token, body, generation: link.generation,
        signal: signal ? AbortSignal.any([link.signal, signal]) : link.signal, peerControl: this.options.peerControl,
      });
      if (!link.current()) throw new Error('Hub 连接代次已变化');
      return value;
    } catch (error) {
      if (error instanceof HubHttpError) this.recoverStationRequest(link, error, action);
      throw error;
    }
  }

  private recoverStationRequest(link: HubLink, error: HubHttpError, action?: HubCommand['action']) {
    if (this.link !== link || !link.current()) return;
    // A peer may have gone offline before its presence update arrived. The caller handles this refusal.
    if (action === 'peer.signal' && error.status === 403 && error.code === 'STREAM_FORBIDDEN') return;
    if ([401, 403, 426].includes(error.status) || error.code === 'AUTH_INVALID') {
      this.stop(error.status === 426 ? 'upgrade-required' : 'identity-rejected');
    }
    if (error.status === 409 && error.code === 'CONNECTION_GENERATION_CHANGED' &&
        performance.now() - this.lastGenerationRecovery >= 2_000) {
      this.lastGenerationRecovery = performance.now();
      this.socket?.terminate();
    }
  }

  private connect(): void {
    const socket = new WebSocket(this.options.url.replace(/^http/, 'ws') + '/ws/station?protocol=2', {
      headers: { Authorization: 'Bearer ' + this.options.token, 'X-Station-Device': this.options.deviceId,
        'X-Station-Features': FEATURES + (this.options.peerControl ? peerFeatures : '') },
      maxPayload: this.options.peerControl ? 256 * 1024 + 1024 : 65_536, handshakeTimeout: 15_000, followRedirects: false,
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
          protocol: number; type: string; generation: number; capabilities?: unknown; iceServers?: unknown;
        };
        if (message.protocol !== 2 || !Number.isSafeInteger(message.generation) || message.generation < 1) {
          throw new Error('无效的 Hub 心跳协议');
        }
        if (message.type === 'ready' && !ready) {
          clearTimeout(handshake);
          const features = Array.isArray(message.capabilities) ? message.capabilities : [];
          const link: HubLink = {
            generation: message.generation,
            streamWs: features.includes('stream-ws-v1'),
            deviceMetrics: features.includes(DEVICE_METRICS_FEATURE),
            peerControl: this.options.peerControl && features.includes(PEER_CONTROL_FEATURE),
            gitBundle: this.options.peerControl && features.includes(PEER_CONTROL_FEATURE) && features.includes(GIT_BUNDLE_FEATURE),
            iceServers: features.includes(WEBRTC_FEATURE) && validIceServers(message.iceServers)
              ? message.iceServers : undefined,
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
          const notice = parseNotice(message);
          if (notice.type === 'mailbox_envelope') {
            if (this.link === ready && ready?.peerControl) this.options.onMailbox?.(notice);
          } else if (notice.type === 'device_metrics') {
            if (this.link === ready && ready.deviceMetrics) this.options.onMetrics?.(notice);
          } else if (this.link === ready) this.options.onStreamNotice?.(notice);
          else if (earlyNotices.length < 128) earlyNotices.push(notice);
          else throw new Error('终端通知队列已满');
        } else throw new Error('无效的 Hub 通知');
      })().catch(() => { if (this.socket === socket) socket.close(1013); });
    });
    socket.on('error', () => {});
    socket.on('unexpected-response', (_request, response) => {
      response.resume();
      if (this.socket === socket && [401,403,426].includes(response.statusCode ?? 0)) this.stop(response.statusCode === 426 ? 'upgrade-required' : 'identity-rejected');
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
      if ([4001,4401,4406].includes(code)) {
        this.options.onStatus(false, undefined, code === 4406 ? 'upgrade-required' : 'identity-rejected');
        return;
      }
      this.options.onStatus(false);
      const delay = Math.min(30_000, 500 * 2 ** Math.min(this.retry++, 6)) + Math.random() * 250;
      this.timer = setTimeout(() => this.connect(), delay);
    });
  }
}
