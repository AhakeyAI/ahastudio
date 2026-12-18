import WebSocket, { type RawData } from 'ws';
import { encodeFrame, FrameDecoder, FRAME_HEADER, FLOW_WINDOW, type PeerDataChannel, type PeerDataFrame, StreamProtocolError } from './peer-data-channel.js';

export class HubWsRelayChannel implements PeerDataChannel {
  readonly activePath = 'hub-ws-relay';
  private readonly frames = new Set<(frame: PeerDataFrame) => void>();
  private readonly availability = new Set<(ready: boolean) => void>();
  private readonly errors = new Set<(error: StreamProtocolError) => void>();
  private decoder = new FrameDecoder();

  constructor(readonly streamId: string, private readonly connection: HubWsRelayConnection) {}

  send(frame: PeerDataFrame): Promise<void> {
    if (frame.streamId !== this.streamId) return Promise.reject(new StreamProtocolError());
    return this.connection.send(this, frame);
  }

  onFrame(listener: (frame: PeerDataFrame) => void) {
    this.frames.add(listener);
    return () => { this.frames.delete(listener); };
  }

  onPathChange() { return () => {}; }

  onAvailability(listener: (ready: boolean) => void) {
    this.availability.add(listener);
    listener(this.connection.ready);
    return () => { this.availability.delete(listener); };
  }

  onError(listener: (error: StreamProtocolError) => void) {
    this.errors.add(listener);
    return () => { this.errors.delete(listener); };
  }

  accept(packet: Buffer) {
    try {
      const frame = this.decoder.accept(packet);
      if (frame) for (const listener of this.frames) listener(frame);
    } catch (error) {
      this.fail(error instanceof StreamProtocolError ? error : new StreamProtocolError());
    }
  }

  fail(reason: StreamProtocolError) {
    for (const listener of this.errors) listener(reason);
    void this.close();
  }

  setReady(value: boolean) {
    if (!value) this.decoder = new FrameDecoder();
    for (const listener of this.availability) listener(value);
  }

  async close() {
    this.connection.release(this);
    this.frames.clear();
    this.availability.clear();
    this.errors.clear();
  }
}

export class HubWsRelayConnection {
  private readonly channels = new Map<string, HubWsRelayChannel>();
  private socket?: WebSocket;
  private idle?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setTimeout>;
  private retry = 0;
  private terminalError?: StreamProtocolError;
  private lastPong = 0;
  private heartbeat?: ReturnType<typeof setInterval>;

  constructor(private readonly url: string, private readonly headers: Record<string, string>) {}

  get ready() { return this.socket?.readyState === WebSocket.OPEN; }

  acquire(streamId: string) {
    const previous = this.channels.get(streamId);
    if (previous) return previous;
    clearTimeout(this.idle);
    const channel = new HubWsRelayChannel(streamId, this);
    this.channels.set(streamId, channel);
    const error = this.terminalError;
    if (error) queueMicrotask(() => channel.fail(error));
    else if (!this.socket && !this.timer) this.connect();
    return channel;
  }

  release(channel: HubWsRelayChannel) {
    if (this.channels.get(channel.streamId) !== channel) return;
    this.channels.delete(channel.streamId);
    if (this.channels.size) return;
    clearTimeout(this.idle);
    this.idle = setTimeout(() => this.stop(), 30_000);
    this.idle.unref();
  }

  stop() {
    clearTimeout(this.timer);
    clearTimeout(this.idle);
    clearInterval(this.heartbeat);
    this.timer = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.terminate();
    for (const channel of this.channels.values()) channel.setReady(false);
    this.channels.clear();
  }

  async send(channel: HubWsRelayChannel, frame: PeerDataFrame) {
    const socket = this.socket;
    if (!socket || !this.ready || this.channels.get(channel.streamId) !== channel) throw new Error('终端流未连接');
    const packets = encodeFrame(frame);
    if (socket.bufferedAmount + packets.reduce((sum, packet) => sum + packet.length, 0) > FLOW_WINDOW * 2) {
      socket.terminate();
      throw new Error('终端流发送队列已满');
    }
    // Enqueue all fragments synchronously so another stream can only interleave at a frame boundary.
    await Promise.all(packets.map(packet => new Promise<void>((resolve, reject) => {
      socket.send(packet, { binary: true }, error => error ? reject(error) : resolve());
    })));
  }

  private connect() {
    const socket = this.socket = new WebSocket(this.url, {
      headers: this.headers, maxPayload: 128 * 1024, handshakeTimeout: 10_000,
      followRedirects: false, perMessageDeflate: false,
    });
    socket.on('open', () => {
      if (this.socket !== socket) return;
      this.retry = 0;
      this.lastPong = Date.now();
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastPong > 35_000) socket.terminate();
        else socket.ping();
      }, 15_000);
      this.heartbeat.unref();
      for (const channel of this.channels.values()) channel.setReady(true);
    });
    socket.on('pong', () => { this.lastPong = Date.now(); });
    socket.on('message', (raw: RawData, binary: boolean) => {
      if (this.socket !== socket || !binary) { socket.terminate(); return; }
      const packet = Buffer.isBuffer(raw) ? raw : Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw);
      if (packet.length < FRAME_HEADER) { socket.terminate(); return; }
      this.channels.get(packet.toString('hex', 8, 24))?.accept(packet);
    });
    socket.on('unexpected-response', (_, response) => {
      response.resume();
      if (this.socket === socket && [401, 403, 426].includes(response.statusCode ?? 0)) {
        const error = this.terminalError = new StreamProtocolError(response.statusCode === 426 ? 'STREAM_UPGRADE_REQUIRED' : 'AUTH_INVALID');
        for (const channel of this.channels.values()) channel.fail(error);
      }
      socket.terminate();
    });
    socket.on('error', () => {});
    socket.on('close', code => {
      if (this.socket !== socket) return;
      this.socket = undefined;
      clearInterval(this.heartbeat);
      if (code === 4401 || code === 4406) {
        const error = this.terminalError = new StreamProtocolError(
          code === 4401 ? 'AUTH_INVALID' : 'STREAM_UPGRADE_REQUIRED',
        );
        for (const channel of this.channels.values()) channel.fail(error);
        return;
      }
      for (const channel of this.channels.values()) channel.setReady(false);
      if (!this.channels.size) return;
      this.timer = setTimeout(() => {
        this.timer = undefined;
        if (this.channels.size) this.connect();
      }, Math.min(10_000, 200 * 2 ** Math.min(6, this.retry++)));
      this.timer.unref();
    });
  }
}
