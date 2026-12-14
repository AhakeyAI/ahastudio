import { createHash, randomUUID } from 'node:crypto';
import { HubHttpError } from './connection.js';
import { encodeFrame, FrameDecoder, FrameType, FRAME_HEADER, FRAME_LIMIT, readFlow, type DirectTransportProvider,
  type PeerDataChannel, type PeerDataFrame, type TransportPathKind } from './peer-data-channel.js';
import type { CollaborationService } from './service.js';
import type { BridgeEvent, BridgeOptions, BridgePeer, DirectPath, PeerBridge } from './webrtc-bridge-host.js';
import { BRIDGE_ERRORS, BRIDGE_STAGES, ICE_STATES, WebRtcDiagnosticsLog, candidatePair, candidateTypes,
  type CandidateType, type SelectedPair } from './webrtc-diagnostics.js';

const RELAY = 'hub-ws-relay';
const SESSION = /^link-[0-9a-f]{32}$/;
const RETRY = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

interface PeerDiagnostics {
  state: 'connecting' | 'direct' | 'relay';
  reason?: 'deadline' | 'signal-forbidden' | 'bridge-closed' | 'disconnected' | 'invalid-frame' | 'peer-offline';
  stage?: typeof BRIDGE_STAGES[number];
  bridgeError?: typeof BRIDGE_ERRORS[number];
  lastSignalError?: string;
  iceState: RTCIceConnectionState;
  localCandidateTypes: CandidateType[];
  remoteCandidateTypes: CandidateType[];
  selectedPair?: SelectedPair;
  path?: DirectPath;
  attempts: number;
  updatedAt: number;
}

function signalError(error: unknown) {
  if (error instanceof HubHttpError && Number.isInteger(error.status) && error.status >= 400 && error.status < 600) {
    return 'HTTP ' + error.status;
  }
  return error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK_ERROR';
}

class DeviceStream implements PeerDataChannel {
  private decoder = new FrameDecoder();
  private closed = false;
  private readonly frames = new Set<(frame: PeerDataFrame) => void>();
  private readonly paths = new Set<(path: TransportPathKind) => void>();
  private readonly availability = new Set<(ready: boolean) => void>();

  constructor(readonly streamId: string, private readonly link: DevicePeerLink) {}

  get activePath() { return this.link.path ?? RELAY; }

  async send(frame: PeerDataFrame) {
    if (this.closed || frame.streamId !== this.streamId) throw new Error('WebRTC stream unavailable');
    await this.link.send('stream', encodeFrame(frame));
  }

  onFrame(listener: (frame: PeerDataFrame) => void) {
    this.frames.add(listener);
    return () => { this.frames.delete(listener); };
  }

  onPathChange(listener: (path: TransportPathKind) => void) {
    this.paths.add(listener);
    return () => { this.paths.delete(listener); };
  }

  onAvailability(listener: (ready: boolean) => void) {
    this.availability.add(listener);
    listener(!this.closed);
    return () => { this.availability.delete(listener); };
  }

  pathChanged(path: DirectPath) { for (const listener of this.paths) listener(path); }

  accept(packet: Buffer) {
    let frame;
    try {
      frame = this.decoder.accept(packet);
      if (frame?.frameType === FrameType.ACK_FLOW) readFlow(frame.payload);
    }
    catch { this.link.close('invalid-frame'); return; }
    if (frame) for (const listener of this.frames) listener(frame);
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.link.streams.delete(this.streamId);
    this.decoder = new FrameDecoder();
    for (const listener of this.availability) listener(false);
    this.frames.clear();
    this.paths.clear();
    this.availability.clear();
  }
}

class DevicePeerLink {
  path?: DirectPath;
  readonly streams = new Map<string, DeviceStream>();
  readonly lifetime = new AbortController();
  readonly deadline: ReturnType<typeof setTimeout>;
  private port?: BridgePeer;
  private readonly signals = new Map<string | symbol, () => Promise<unknown>>();
  private signaling = false;
  constructor(private readonly onClose: (hadPath: boolean, reason: NonNullable<PeerDiagnostics['reason']>) => void) {
    this.deadline = setTimeout(() => this.close('deadline'), 25_000);
    this.deadline.unref();
  }

  open(bridge: PeerBridge, options: BridgeOptions, receive: (event: BridgeEvent) => void) {
    try { this.port = bridge.open(options, receive); }
    catch { this.close('bridge-closed'); }
  }

  signal(sessionId: string, signal: unknown) { this.port?.signal(sessionId, signal); }

  relaySignal(key: string | symbol, send: () => Promise<unknown>) {
    if (this.lifetime.signal.aborted || this.signals.size >= 32 && !this.signals.has(key)) return;
    this.signals.set(key, send);
    if (!this.signaling) void this.flushSignals();
  }

  private async flushSignals() {
    this.signaling = true;
    try {
      for (const [key, send] of this.signals) {
        this.signals.delete(key);
        await send().catch(() => {});
      }
    } finally {
      this.signaling = false;
    }
  }

  async send(channel: 'stream' | 'control', packets: Uint8Array[]) {
    if (!this.path || !this.port) throw new Error('WebRTC link unavailable');
    try { await this.port.send(channel, packets); }
    catch (error) {
      // Close the peer connection so both ends stop using its direct stream routes.
      this.close();
      throw error;
    }
  }

  close(reason: NonNullable<PeerDiagnostics['reason']> = 'disconnected') {
    if (this.lifetime.signal.aborted) return;
    this.lifetime.abort();
    this.signals.clear();
    clearTimeout(this.deadline);
    const hadPath = this.path !== undefined;
    this.path = undefined;
    for (const stream of this.streams.values()) void stream.close();
    this.port?.close();
    this.onClose(hadPath, reason);
  }
}

interface PeerSlot {
  generation: number;
  failures: number;
  diagnostics: PeerDiagnostics;
  blocked?: boolean;
  retry?: ReturnType<typeof setTimeout>;
  link?: DevicePeerLink;
}

export class DevicePeerManager implements DirectTransportProvider {
  readonly id = 'webrtc-device-v1';
  private context?: NonNullable<ReturnType<CollaborationService['getWebRtcContext']>>;
  private readonly peers = new Map<string, PeerSlot>();
  private readonly paths = new Set<(peerId: string, path: TransportPathKind) => void>();
  private readonly controls = new Set<(peerId: string, payload: Uint8Array) => void>();
  private readonly diagnostics = new Set<(peerId: string) => void>();
  private readonly log?: WebRtcDiagnosticsLog;
  private cleanup: Array<() => void> = [];

  constructor(private readonly bridge: PeerBridge, logFile?: string) {
    if (logFile) this.log = new WebRtcDiagnosticsLog(logFile);
  }

  start(service: CollaborationService) {
    this.cleanup = [service.subscribe(() => this.synchronize(service)), service.onStreamNotice(notice => {
      if (notice.type !== 'peer_signal' || notice.providerId !== this.id || !SESSION.test(notice.sessionId) ||
          notice.toDeviceId !== this.context?.deviceId) return;
      const peer = this.peers.get(notice.fromDeviceId);
      const link = peer?.link;
      if (!link) return;
      void service.openPeerSignal(notice).then(bytes => {
        if (peer.link !== link || link.lifetime.signal.aborted) return;
        link.signal(notice.sessionId, JSON.parse(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')));
      }).catch(() => {
        if (peer.link === link && !link.lifetime.signal.aborted) {
          this.record(notice.fromDeviceId, peer, { lastSignalError: 'INVALID_SIGNAL' });
        }
      });
    })];
    this.synchronize(service);
  }

  isSupported() { return this.context !== undefined; }

  async connect({ streamId, peerDeviceId, signal }: Pick<Parameters<DirectTransportProvider['connect']>[0],
    'streamId' | 'peerDeviceId' | 'signal'>) {
    const peer = this.peers.get(peerDeviceId);
    if (!peer || peer.blocked || signal.aborted) return null;
    if (!peer.link?.path) {
      await new Promise<void>(resolve => {
        const finish = () => {
          stop();
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const stop = this.onPeerPathChange((id, path) => {
          if (id === peerDeviceId && (path !== RELAY || peer.blocked || this.peers.get(id) !== peer)) finish();
        });
        signal.addEventListener('abort', finish, { once: true });
      });
    }
    const link = peer.link;
    if (signal.aborted || this.peers.get(peerDeviceId) !== peer || !link?.path || link.streams.has(streamId)) return null;
    const stream = new DeviceStream(streamId, link);
    link.streams.set(streamId, stream);
    return stream;
  }

  getPeerPath(peerDeviceId: string): TransportPathKind { return this.peers.get(peerDeviceId)?.link?.path ?? RELAY; }

  getTransportDetail(peerId: string, path: TransportPathKind): string {
    const diag = this.peers.get(peerId)?.diagnostics;
    if (path !== RELAY) {
      const label = path === 'lan-direct' ? '局域网直连' : 'P2P 直连';
      const pair = diag?.selectedPair;
      return pair ? `${label}（${pair.local} ↔ ${pair.remote}）` : label;
    }
    if (!diag) return 'Hub 中继（无可用的设备直连）';
    if (diag.state === 'direct') return 'Hub 中继（终端流正在切换直连）';
    if (diag.lastSignalError) return `Hub 中继（信令 ${diag.lastSignalError}）`;
    const candidates = `local=${diag.localCandidateTypes.join(',') || '无'} remote=${diag.remoteCandidateTypes.join(',') || '无'}`;
    const reason = diag.reason === 'deadline' ? 'ICE 建连超时' :
      diag.bridgeError ? `WebRTC ${diag.bridgeError}` :
      diag.reason === 'peer-offline' ? '对端已离线' :
      diag.reason === 'bridge-closed' ? 'WebRTC 桥接已断开' :
      diag.reason === 'invalid-frame' ? '直连数据帧无效' :
      diag.reason === 'disconnected' ? '直连已断开' : '正在尝试直连';
    return `Hub 中继（${reason} · ICE ${diag.iceState} · ${candidates}）`;
  }

  onDiagnostics(listener: (peerId: string) => void) {
    this.diagnostics.add(listener);
    return () => { this.diagnostics.delete(listener); };
  }

  onPeerPathChange(listener: (peerId: string, path: TransportPathKind) => void) {
    this.paths.add(listener);
    return () => { this.paths.delete(listener); };
  }

  async sendControl(peerDeviceId: string, payload: Uint8Array) {
    const link = this.peers.get(peerDeviceId)?.link;
    if (!link?.path || payload.byteLength > FRAME_LIMIT) throw new Error('WebRTC control unavailable or payload too large');
    const packet = Buffer.alloc(4 + payload.byteLength);
    packet.writeUInt32BE(payload.byteLength);
    packet.set(payload, 4);
    await link.send('control', [packet]);
  }

  onControl(listener: (peerId: string, payload: Uint8Array) => void) {
    this.controls.add(listener);
    return () => { this.controls.delete(listener); };
  }

  private synchronize(service: CollaborationService) {
    const context = service.getWebRtcContext();
    const changed = this.context?.key !== context?.key || this.context?.generation !== context?.generation;
    this.context = context;
    const online = new Map(context?.peers.map(peer => [peer.id, peer.generation]));
    for (const [id, peer] of this.peers) if (changed || online.get(id) !== peer.generation) this.remove(id, peer);
    this.bridge.setActive([...online.keys()].some(id => !this.peers.get(id)?.blocked));
    for (const [id, generation] of online) {
      if (this.peers.has(id)) continue;
      const peer: PeerSlot = { generation, failures: 0, diagnostics: {
        state: 'connecting', iceState: 'new', localCandidateTypes: [], remoteCandidateTypes: [], attempts: 0, updatedAt: 0,
      } };
      this.peers.set(id, peer);
      this.open(service, id, peer);
    }
  }

  private open(service: CollaborationService, id: string, peer: PeerSlot) {
    const context = this.context;
    if (!context || this.peers.get(id) !== peer || peer.blocked) return;
    this.record(id, peer, {
      state: 'connecting', stage: undefined, iceState: 'new', localCandidateTypes: [],
      remoteCandidateTypes: [], selectedPair: undefined, bridgeError: undefined,
      lastSignalError: undefined, attempts: peer.diagnostics.attempts + 1,
    });
    const link = peer.link = new DevicePeerLink((hadPath, reason) => {
      if (this.peers.get(id) !== peer || peer.link !== link) return;
      peer.link = undefined;
      this.record(id, peer, { state: 'relay', reason, path: undefined });
      if (hadPath || peer.blocked) this.reportPath(id, RELAY);
      if (peer.blocked) {
        this.bridge.setActive([...this.peers.values()].some(slot => !slot.blocked));
        return;
      }
      const delay = RETRY[Math.min(peer.failures++, RETRY.length - 1)]!;
      peer.retry = setTimeout(() => this.open(service, id, peer), delay);
      peer.retry.unref();
    });
    link.open(this.bridge, {
      initiator: context.deviceId < id, sessionId: 'link-' + randomUUID().replaceAll('-', ''), iceServers: context.iceServers,
    }, event => {
      if (link.lifetime.signal.aborted) return;
      if (event.type === 'closed') link.close('bridge-closed');
      else if (event.type === 'signal') {
        const bytes = Buffer.from(JSON.stringify(event.signal));
        if (bytes.byteLength > 24 * 1024) {
          this.record(id, peer, { lastSignalError: 'SIGNAL_TOO_LARGE' });
          return;
        }
        const kind = (event.signal as { t?: string })?.t;
        const key = kind === 'offer' || kind === 'answer' || kind === 'ready'
          ? event.sessionId + ':' + kind : Symbol();
        link.relaySignal(key, async () => {
          try {
            await service.sendPeerSignal(event.sessionId, id, this.id, bytes, link.lifetime.signal);
            if (peer.link === link && !link.lifetime.signal.aborted) this.record(id, peer, { lastSignalError: undefined });
          } catch (error) {
            if (peer.link !== link || link.lifetime.signal.aborted) return;
            this.record(id, peer, { lastSignalError: signalError(error) });
            if (error instanceof HubHttpError && error.status === 403) {
              peer.blocked = true;
              link.close('signal-forbidden');
            }
          }
        });
      } else if (event.type === 'diag') {
        if (!BRIDGE_STAGES.includes(event.stage) || !ICE_STATES.includes(event.iceState)) return;
        this.record(id, peer, {
          stage: event.stage, iceState: event.iceState,
          localCandidateTypes: candidateTypes(event.localTypes), remoteCandidateTypes: candidateTypes(event.remoteTypes),
          selectedPair: candidatePair(event.selectedPair),
          ...(event.error && BRIDGE_ERRORS.includes(event.error) ? { bridgeError: event.error } : {}),
        });
      } else if (event.type === 'path') {
        if (event.path !== 'lan-direct' && event.path !== 'p2p-direct') return;
        clearTimeout(link.deadline);
        link.path = event.path;
        this.record(id, peer, { state: 'direct', path: event.path, reason: undefined,
          bridgeError: undefined, lastSignalError: undefined });
        peer.failures = 0;
        for (const stream of link.streams.values()) stream.pathChanged(event.path);
        this.reportPath(id, event.path);
      } else if (event.type === 'control') {
        for (const listener of this.controls) listener(id, event.payload);
      } else if (event.payload.byteLength >= FRAME_HEADER) {
        const packet = Buffer.from(event.payload.buffer, event.payload.byteOffset, event.payload.byteLength);
        link.streams.get(packet.toString('hex', 8, 24))?.accept(packet);
      }
    });
  }

  private record(id: string, peer: PeerSlot, update: Partial<PeerDiagnostics>) {
    const next = { ...peer.diagnostics, ...update };
    if (JSON.stringify(next) === JSON.stringify(peer.diagnostics)) return;
    peer.diagnostics = { ...next, updatedAt: Date.now() };
    this.log?.append({ peer: createHash('sha256').update(id).digest('hex').slice(0, 12), ...peer.diagnostics });
    for (const listener of this.diagnostics) listener(id);
  }

  private reportPath(id: string, path: TransportPathKind) {
    for (const listener of this.paths) listener(id, path);
  }

  private remove(id: string, peer: PeerSlot) {
    this.record(id, peer, { state: 'relay', path: undefined, reason: 'peer-offline' });
    this.peers.delete(id);
    clearTimeout(peer.retry);
    peer.link?.close();
    this.reportPath(id, RELAY);
  }

  close() {
    for (const stop of this.cleanup.splice(0)) stop();
    this.context = undefined;
    for (const [id, peer] of this.peers) this.remove(id, peer);
    this.paths.clear();
    this.controls.clear();
    this.diagnostics.clear();
    this.bridge.close();
    return this.log?.flush();
  }
}
