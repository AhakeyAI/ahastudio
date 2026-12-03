import { FLOW_WINDOW, FrameType, type DirectTransportProvider, type PeerDataChannel, type PeerDataFrame,
  type TransportPathKind } from './peer-data-channel.js';

type DirectOptions = Omit<Parameters<DirectTransportProvider['connect']>[0], 'streamId' | 'signal'> & {
  provider: DirectTransportProvider;
};

type Phase = 'relay' | 'probing' | 'cutover' | 'direct' | 'closed';

/** The relay stays subscribed while the direct path is active, allowing immediate replay on failure. */
export class SmartPeerChannel implements PeerDataChannel {
  private phase: Phase = 'relay';
  private direct?: PeerDataChannel;
  private probe?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private retry = 0;
  private relayReady = false;
  private applied = 0n;
  private sent = 0n;
  private directFence?: bigint;
  private cutover?: { settled: Promise<void>; finish: () => void };
  private replaying?: Promise<void>;
  private peerFence?: bigint;
  private peerConfirmed = false;
  private fenceConfirmed = false;
  private cutoverSequence = 1n << 63n;
  private replayBytes = 0;
  private replay: PeerDataFrame[] = [];
  private readonly pending = new Map<bigint, PeerDataFrame>();
  private pendingBytes = 0;
  private directCleanup: Array<() => void> = [];
  private readonly cleanup: Array<() => void>;
  private readonly frames = new Set<(frame: PeerDataFrame) => void>();
  private readonly paths = new Set<(path: TransportPathKind) => void>();
  private readonly availability = new Set<(ready: boolean) => void>();

  constructor(private readonly relay: PeerDataChannel, private readonly options?: DirectOptions) {
    this.cleanup = [
      relay.onFrame(frame => this.receive(frame, false)),
      relay.onAvailability(ready => {
        this.relayReady = ready;
        if (this.phase !== 'direct' && this.phase !== 'closed') this.reportAvailability(ready);
      }),
    ];
    this.scheduleProbe(0);
  }

  get streamId() { return this.relay.streamId; }
  get activePath(): TransportPathKind { return this.phase === 'direct' ? this.direct!.activePath : this.relay.activePath; }

  async send(frame: PeerDataFrame) {
    // Complete the relay through the advertised fence before sending later frames.
    if (this.cutover) await this.cutover.settled;
    if (this.replaying) await this.replaying;
    if (this.phase === 'closed') throw new Error('终端流已关闭');
    if (this.options && frame.sequence > this.sent) {
      this.sent = frame.sequence;
      this.replay.push(frame);
      this.replayBytes += frame.payload.byteLength + 40;
      while (this.replayBytes > FLOW_WINDOW) this.replayBytes -= this.replay.shift()!.payload.byteLength + 40;
    }
    if (this.phase === 'direct') {
      try { await this.direct!.send(frame); return; }
      catch {
        const replayed = this.fallback();
        if (replayed) { await replayed; return; }
      }
    }
    await this.relay.send(frame);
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
    listener(this.phase === 'direct' || this.relayReady);
    return () => { this.availability.delete(listener); };
  }
  private reportAvailability(ready: boolean) { for (const listener of this.availability) listener(ready); }

  async close() {
    if (this.phase === 'closed') return;
    this.phase = 'closed';
    this.finishCutover();
    clearTimeout(this.timer);
    this.probe?.abort();
    for (const stop of [...this.cleanup, ...this.directCleanup]) stop();
    this.directCleanup = [];
    this.frames.clear();
    this.paths.clear();
    this.availability.clear();
    this.pending.clear();
    this.replay = [];
    await Promise.all([this.relay.close(), this.direct?.close()]);
  }

  private receive(frame: PeerDataFrame, direct: boolean) {
    if (this.phase === 'closed' || frame.streamId !== this.streamId) return;
    if (frame.frameType === FrameType.HANDOFF_CUTOVER) {
      if (direct) this.receiveFence(frame);
      return;
    }
    if (frame.sequence <= this.applied || this.pending.has(frame.sequence)) return;
    if (frame.frameType === FrameType.SNAPSHOT || frame.frameType === FrameType.ACK_FLOW) {
      for (const [sequence, buffered] of this.pending) if (sequence <= frame.sequence) {
        this.pending.delete(sequence);
        this.pendingBytes -= buffered.payload.byteLength + 40;
      }
      this.deliver(frame);
    } else if (frame.sequence === this.applied + 1n) this.deliver(frame);
    else {
      const bytes = frame.payload.byteLength + 40;
      if (this.pendingBytes + bytes > FLOW_WINDOW) { this.fallback(); return; }
      this.pending.set(frame.sequence, frame);
      this.pendingBytes += bytes;
    }
    for (;;) {
      const next = this.pending.get(this.applied + 1n);
      if (!next) break;
      this.pending.delete(next.sequence);
      this.pendingBytes -= next.payload.byteLength + 40;
      this.deliver(next);
    }
    this.confirmFence();
  }

  private deliver(frame: PeerDataFrame) {
    this.applied = frame.sequence;
    for (const listener of this.frames) listener(frame);
  }

  private scheduleProbe(delay: number) {
    clearTimeout(this.timer);
    if (!this.options?.provider.isSupported() || this.phase !== 'relay') return;
    this.timer = setTimeout(() => void this.connect(), delay);
    this.timer.unref();
  }

  private async connect() {
    const options = this.options!;
    this.phase = 'probing';
    const controller = this.probe = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 5_000);
    deadline.unref();
    let direct: PeerDataChannel | null = null;
    try {
      const connecting = options.provider.connect({ ...options, streamId: this.streamId, signal: controller.signal });
      const expired = new Promise<null>(resolve => controller.signal.addEventListener('abort', () => resolve(null), { once: true }));
      direct = await Promise.race([connecting, expired]);
      if (!direct) void connecting.then(path => path?.close()).catch(() => {});
    } catch { /* Probe failure leaves the relay available. */ }
    finally { clearTimeout(deadline); }
    if (this.phase !== 'probing') { await direct?.close(); return; }
    if (!direct || direct.streamId !== this.streamId) {
      await direct?.close();
      this.phase = 'relay';
      this.scheduleProbe(Math.min(30_000, 500 * 2 ** Math.min(6, this.retry++)));
      return;
    }
    this.direct = direct;
    this.phase = 'cutover';
    let finish!: () => void;
    const settled = new Promise<void>(resolve => { finish = resolve; });
    this.cutover = { settled, finish };
    this.directFence = this.sent;
    this.directCleanup = [direct.onFrame(frame => this.receive(frame, true))];
    const availability = direct.onAvailability(ready => { if (!ready) this.fallback(); });
    if (this.direct !== direct) { availability(); return; }
    this.directCleanup.push(availability);
    this.timer = setTimeout(() => this.fallback(), 5_000);
    this.timer.unref();
    this.sendFence(0, this.directFence);
  }

  private sendFence(kind: number, fence: bigint) {
    const payload = Buffer.alloc(9);
    payload[0] = kind;
    payload.writeBigUInt64BE(fence, 1);
    void this.direct?.send({ streamId: this.streamId, frameType: FrameType.HANDOFF_CUTOVER,
      sequence: this.cutoverSequence++, payload }).catch(() => this.fallback());
  }

  private receiveFence(frame: PeerDataFrame) {
    if (this.phase !== 'cutover' || frame.payload.byteLength !== 9) return;
    const data = Buffer.from(frame.payload);
    const fence = data.readBigUInt64BE(1);
    if (data[0] === 0) this.peerFence = fence;
    else if (data[0] === 1 && fence === this.directFence) this.peerConfirmed = true;
    this.confirmFence();
  }

  private confirmFence() {
    if (this.phase !== 'cutover' || this.peerFence === undefined || this.applied < this.peerFence) return;
    if (!this.fenceConfirmed) {
      this.fenceConfirmed = true;
      this.sendFence(1, this.peerFence);
    }
    if (this.peerConfirmed) {
      clearTimeout(this.timer);
      this.phase = 'direct';
      this.finishCutover();
      this.retry = 0;
      for (const listener of this.paths) listener(this.activePath);
      this.reportAvailability(true);
    }
  }

  private finishCutover() {
    this.cutover?.finish();
    this.cutover = undefined;
  }

  private fallback() {
    if (this.phase !== 'cutover' && this.phase !== 'direct') return this.replaying;
    const wasDirect = this.phase === 'direct';
    this.phase = 'relay';
    const direct = this.direct;
    this.direct = undefined;
    for (const stop of this.directCleanup.splice(0)) stop();
    void direct?.close().catch(() => {});
    this.peerFence = undefined;
    this.peerConfirmed = this.fenceConfirmed = false;
    // Replay the bounded tail before releasing newer frames to the relay.
    if (wasDirect && this.relayReady) {
      this.replaying = (async () => {
        for (const frame of this.replay) await this.relay.send(frame);
      })().finally(() => { this.replaying = undefined; });
      void this.replaying.catch(() => {});
    }
    this.finishCutover();
    if (wasDirect) for (const listener of this.paths) listener(this.activePath);
    this.reportAvailability(this.relayReady);
    this.scheduleProbe(Math.min(30_000, 500 * 2 ** Math.min(6, this.retry++)));
    return this.replaying;
  }
}
