import { createHash } from 'node:crypto';
import type { StreamNotice } from './connection.js';
import { FLOW_WINDOW, FRAME_LIMIT, FrameType, readFlow, type PeerDataChannel, type PeerDataFrame } from './peer-data-channel.js';
import type { Snapshot } from '../terminal-daemon/protocol.js';
import { advanceTerminalEscapeBoundary } from '../shared/terminal/protocol/escape/terminal-partial-escape-tail.js';
import type { LocalTerminalData } from '../local-terminal-sessions.js';
import type { CollaborationService } from './service.js';

const MAX_FRAME_DATA = FRAME_LIMIT - 5;
const MAX_EVENTS = 4096;
const MAX_TERMINALS = 64;
const RESET_ATTRIBUTES = '\x1b[0m';
const ENTER_ALTERNATE = '\x1b[?1049h\x1b[2J\x1b[H';
const remotePane = /^local-remote-[a-f0-9]{32}$/;
type Geometry = { cols: number; rows: number; alternate?: boolean };
interface Frame {
  kind: 'snapshot' | 'output';
  sequence: number;
  afterSequence: number | null;
  data: string;
  geometry?: Geometry;
}

interface Chunk {
  sequence: number;
  data: string;
  bytes: number;
}

interface History {
  checkpoint?: Pick<Chunk, 'sequence' | 'data'> & { geometry?: Geometry };
  output: Chunk[];
  bytes: number;
  latest: number;
  refreshId: number;
}

function trimOldLines(data: string, budget: number): string {
  let remaining = Buffer.byteLength(data);
  if (remaining <= budget) return data;
  const available = budget - Buffer.byteLength(RESET_ATTRIBUTES);
  if (available <= 0) return '';

  let boundary = '';
  let start = 0;
  for (let end = data.indexOf('\n'); end >= 0; end = data.indexOf('\n', start)) {
    const line = data.slice(start, end + 1);
    remaining -= Buffer.byteLength(line);
    boundary = advanceTerminalEscapeBoundary(boundary, line);
    start = end + 1;
    // A newline inside OSC/DCS or a pending CSI is not a replay boundary.
    if (!boundary && remaining <= available) {
      return remaining ? RESET_ATTRIBUTES + data.slice(start) : '';
    }
  }
  return '';
}

function screenReplay(screen: NonNullable<Snapshot['screenSnapshot']>, redact: (data: string) => string): string {
  const enter = screen.modes.alternateScreen ? ENTER_ALTERNATE : '';
  const end = redact(screen.rehydrateSequences + (screen.pendingEscapeTailAnsi ?? ''));
  const visible = trimOldLines(redact(screen.snapshotAnsi), MAX_FRAME_DATA - Buffer.byteLength(enter + end));
  const scrollback = enter
    ? trimOldLines(redact(screen.scrollbackAnsi), MAX_FRAME_DATA - Buffer.byteLength(enter + visible + end))
    : '';
  return scrollback + enter + visible + end;
}

function encode(data: string): string {
  return Buffer.from(data, 'utf8').toString('base64');
}

/** Observes the existing controlling connection. The cache contains redacted text only. */
export class RemoteTerminalOutput {
  private readonly histories = new Map<string, History>();
  private readonly changes = new Set<(ptyId: string) => void>();
  private readonly resizing = new Map<string, number>();
  private reader?: (ptyId: string) => Promise<Snapshot | undefined>;

  setSnapshotReader(reader: (ptyId: string) => Promise<Snapshot | undefined>) { this.reader = reader; }

  async refresh(ptyId: string) {
    if (!this.reader) return false;
    const history = this.history(ptyId);
    const request = ++history.refreshId;
    const snapshot = await this.reader(ptyId);
    if (!snapshot || this.histories.get(ptyId) !== history || history.refreshId !== request) return false;
    this.attached(snapshot);
    return !snapshot.exited;
  }

  subscribe(listener: (ptyId: string) => void) {
    this.changes.add(listener);
    return () => { this.changes.delete(listener); };
  }

  private changed(ptyId: string) { for (const listener of this.changes) listener(ptyId); }

  async duringResize<T extends { ok: boolean }>(ptyId: string, resize: () => Promise<T>): Promise<T> {
    if (!remotePane.test(ptyId)) return resize();
    this.resizing.set(ptyId, (this.resizing.get(ptyId) ?? 0) + 1);
    try {
      const result = await resize();
      if (result.ok) await this.refresh(ptyId).catch(() => undefined);
      return result;
    } finally {
      const pending = (this.resizing.get(ptyId) ?? 1) - 1;
      if (pending) this.resizing.set(ptyId, pending);
      else { this.resizing.delete(ptyId); this.changed(ptyId); }
    }
  }

  isResizing(ptyId: string) { return this.resizing.has(ptyId); }

  geometry(ptyId: string) { return this.histories.get(ptyId)?.checkpoint?.geometry; }

  constructor(private readonly redact: (data: string) => string) {}

  private history(ptyId: string): History {
    let history = this.histories.get(ptyId);
    if (!history) {
      if (this.histories.size >= MAX_TERMINALS) this.histories.delete(this.histories.keys().next().value!);
      history = { output: [], bytes: 0, latest: 0, refreshId: 0 };
      this.histories.set(ptyId, history);
    }
    return history;
  }

  attached(snapshot: Snapshot): void {
    const { ptyId, sequence, replay, screenSnapshot } = snapshot;
    if (!remotePane.test(ptyId)) return;
    if (snapshot.exited) { this.exit(ptyId); return; }
    const history = this.history(ptyId);
    if (history.checkpoint && history.checkpoint.sequence > sequence) return;
    // A serialized screen preserves cursor state and parser continuation across attach.
    const clean = screenSnapshot ? screenReplay(screenSnapshot, this.redact)
      : trimOldLines(this.redact(Buffer.from(replay, 'base64').toString('utf8')), MAX_FRAME_DATA);
    history.latest = Math.max(history.latest, sequence);
    const geometry = snapshot.cols && snapshot.rows ? {
      cols: snapshot.cols, rows: snapshot.rows, alternate: screenSnapshot?.modes.alternateScreen,
    } : undefined;
    history.checkpoint = { sequence, data: clean, geometry };
    this.changed(ptyId);
  }

  data(event: LocalTerminalData, decoded: string): void {
    if (!remotePane.test(event.ptyId)) return;
    const history = this.history(event.ptyId);
    if (event.sequence <= history.latest) return;
    history.latest = event.sequence;
    const data = this.redact(decoded);
    const bytes = Buffer.byteLength(data);
    if (bytes > MAX_FRAME_DATA) {
      // Leave a cursor gap so the publisher requests a full screen instead of clipping a delta.
      history.output = [];
      history.bytes = 0;
      this.changed(event.ptyId);
      return;
    }
    history.output.push({ sequence: event.sequence, data, bytes });
    history.bytes += bytes;
    while (history.bytes > MAX_FRAME_DATA || history.output.length > MAX_EVENTS) {
      history.bytes -= history.output.shift()!.bytes;
    }
    this.changed(event.ptyId);
  }

  exit(ptyId: string): void {
    this.histories.delete(ptyId);
    this.changed(ptyId);
  }

  frame(ptyId: string, afterSequence: number | null): Frame | undefined {
    const history = this.histories.get(ptyId);
    const checkpoint = history?.checkpoint;
    if (!history || !checkpoint || this.isResizing(ptyId)) return;
    const newest = history.latest;
    if (afterSequence === newest) return;
    const start = afterSequence === null ? -1 : history.output.findIndex(chunk => chunk.sequence === afterSequence + 1);
    if (start >= 0 && afterSequence !== null) {
      const chunks: string[] = [];
      let sequence = afterSequence;
      let bytes = 0;
      for (const chunk of history.output.slice(start)) {
        if (chunk.sequence !== sequence + 1 || (chunks.length && bytes + chunk.bytes > 16 * 1024)) break;
        bytes += chunk.bytes;
        chunks.push(chunk.data);
        sequence = chunk.sequence;
      }
      // If the daemon reattached across a gap, the next request sends its newer checkpoint.
      return { kind: 'output', afterSequence, sequence, data: encode(chunks.join('')) };
    }
    return this.snapshotFrame(ptyId);
  }

  snapshotFrame(ptyId: string): Frame | undefined {
    const checkpoint = this.histories.get(ptyId)?.checkpoint;
    if (!checkpoint || this.isResizing(ptyId)) return;
    return {
      kind: 'snapshot', afterSequence: null, sequence: checkpoint.sequence,
      data: encode(checkpoint.data), ...(checkpoint.geometry ? { geometry: checkpoint.geometry } : {}),
    };
  }
}

interface SourceBinding {
  ptyId: string;
  terminalId: string;
  taskId: string;
  attemptId: string;
  dispatchId: string;
  registered: boolean;
}

type Demand = Extract<StreamNotice, { type: 'stream_demand' }>;

interface Publishing {
  demand: Demand;
  channel: PeerDataChannel;
  peer?: true;
  ready: boolean;
  cursor: number | null;
  // Geometry announced to the viewer, including a RESIZE whose snapshot is pending.
  geometry?: Geometry;
  next: bigint;
  acknowledged: bigint;
  window: number;
  inFlight?: PeerDataFrame;
  snapshot?: Frame;
  reading: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export class RemoteTerminalPublisher {
  private readonly streams = new Map<string, Publishing>();
  private readonly registrations = new Set<string>();
  private readonly peerConnecting = new Set<string>();
  private readonly cleanup: Array<() => void>;
  private closed = false;

  constructor(
    private readonly collaboration: CollaborationService,
    private readonly output: RemoteTerminalOutput,
    private readonly bindings: () => SourceBinding[],
  ) {
    this.cleanup = [
      output.subscribe(ptyId => {
        for (const publisher of this.streams.values()) {
          if (this.binding(publisher.demand)?.ptyId === ptyId) this.schedule(publisher);
        }
      }),
      collaboration.subscribe(() => this.synchronize()),
      collaboration.onStreamNotice(notice => { if (notice.type === 'stream_demand') this.demand(notice); }),
    ];
  }

  close() {
    this.closed = true;
    for (const stop of this.cleanup) stop();
    this.registrations.clear();
    for (const streamId of this.streams.keys()) this.remove(streamId);
  }

  synchronize() {
    if (this.closed || !this.collaboration.getStatus().connected) {
      for (const streamId of this.streams.keys()) this.remove(streamId);
      return;
    }
    for (const binding of this.bindings()) {
      if (binding.registered || this.registrations.has(binding.dispatchId)) continue;
      const { taskId, attemptId, terminalId, dispatchId } = binding;
      this.registrations.add(dispatchId);
      const key = createHash('sha256').update(JSON.stringify([terminalId, dispatchId])).digest('hex');
      void this.collaboration.send('task.event', {
        taskId, attemptId, status: 'running', remoteDispatchId: dispatchId, dispatchTerminalId: terminalId,
      }, 'terminal:' + key).catch(() => undefined).finally(() => this.registrations.delete(dispatchId));
    }
    const watches = this.collaboration.getPeerTerminalWatches();
    const wanted = new Set(watches.map(watch => watch.streamId));
    for (const [streamId, publisher] of this.streams) {
      if (publisher.peer && (!wanted.has(streamId) || !this.binding(publisher.demand))) this.remove(streamId);
    }
    for (const watch of watches) {
      const demand: Demand = { type: 'stream_demand', ...watch, activeWatchers: 1,
        subscriptionId: watch.streamId, windowBytes: FLOW_WINDOW };
      if (this.streams.has(watch.streamId) || this.peerConnecting.has(watch.streamId) || !this.binding(demand)) continue;
      this.peerConnecting.add(watch.streamId);
      void this.collaboration.connectPeerTerminal(watch.peerDeviceId, watch.streamId).then(channel => {
        if (!channel) return;
        if (this.closed || !this.binding(demand) ||
            !this.collaboration.getPeerTerminalWatches().some(item => item.streamId === watch.streamId)) {
          void channel.close();
          return;
        }
        this.publishTo(demand, channel, true);
      }).catch(() => {}).finally(() => this.peerConnecting.delete(watch.streamId));
    }
    for (const publisher of this.streams.values()) this.schedule(publisher);
  }

  private binding(demand: Demand) {
    return this.bindings().find(row => row.registered && row.taskId === demand.taskId &&
      row.attemptId === demand.attemptId && row.terminalId === demand.terminalId);
  }

  private remove(streamId: string) {
    const publisher = this.streams.get(streamId);
    if (!publisher) return;
    this.streams.delete(streamId);
    clearTimeout(publisher.timer);
    void publisher.channel.close();
  }

  private demand(demand: Demand) {
    if (!demand.activeWatchers) { this.remove(demand.streamId); return; }
    const previous = this.streams.get(demand.streamId);
    const acked = BigInt(demand.ackedSeq ?? '0');
    if (previous) {
      this.acknowledge(previous, acked, demand.windowBytes ?? 0);
      // A data socket reconnect may have lost the outstanding frame.
      if (previous.ready && previous.inFlight) this.send(previous, previous.inFlight);
      return;
    }
    if (!demand.peerDeviceId) return;
    // The first ACK may have reached the Hub before the publisher's data socket existed.
    const { relay, channel } = this.collaboration.openPeerChannel(demand.streamId, demand.peerDeviceId, 'responder',
      BigInt(demand.viewerSequence ?? '0'));
    relay.onError(() => this.remove(demand.streamId));
    this.publishTo(demand, channel);
  }

  private publishTo(demand: Demand, channel: PeerDataChannel, peer?: true) {
    const publisher: Publishing = {
      demand, channel, peer, ready: false, reading: false, cursor: null, next: 0n, acknowledged: 0n,
      window: demand.windowBytes ?? 0,
    };
    this.streams.set(demand.streamId, publisher);
    channel.onFrame(frame => {
      if (frame.frameType !== FrameType.ACK_FLOW) return;
      const { acked, window } = readFlow(frame.payload);
      this.acknowledge(publisher, acked, window);
    });
    channel.onAvailability(ready => {
      publisher.ready = ready;
      if (!ready && peer) this.remove(demand.streamId);
      if (!ready) return;
      if (publisher.inFlight) this.send(publisher, publisher.inFlight);
      else this.schedule(publisher);
    });
  }

  private acknowledge(publisher: Publishing, acked: bigint, window: number) {
    if (acked < publisher.acknowledged || acked > publisher.next) return;
    publisher.acknowledged = acked;
    publisher.window = window;
    if (publisher.inFlight && acked >= publisher.inFlight.sequence) publisher.inFlight = undefined;
    this.schedule(publisher);
  }

  private schedule(publisher: Publishing) {
    if (publisher.timer || !publisher.ready || publisher.inFlight || publisher.reading) return;
    publisher.timer = setTimeout(() => {
      publisher.timer = undefined;
      void this.publish(publisher).catch(() => this.remove(publisher.demand.streamId));
    }, 32);
    publisher.timer.unref();
  }

  private send(publisher: Publishing, frame: PeerDataFrame) {
    void publisher.channel.send(frame).catch(() => {
      // Keep the outstanding frame until the reconnect cursor confirms it.
    });
  }

  private async publish(publisher: Publishing) {
    if (!publisher.ready || publisher.inFlight || this.streams.get(publisher.demand.streamId) !== publisher) return;
    const binding = this.binding(publisher.demand);
    if (!binding || this.output.isResizing(binding.ptyId)) return;
    const geometry = this.output.geometry(binding.ptyId);
    const changedSize = geometry && publisher.geometry &&
      (geometry.cols !== publisher.geometry.cols || geometry.rows !== publisher.geometry.rows);
    if (changedSize) publisher.snapshot = undefined;
    let frame = publisher.snapshot ?? this.output.frame(binding.ptyId, publisher.cursor);
    if (!publisher.snapshot && (changedSize || frame?.kind === 'snapshot' || publisher.cursor === null)) {
      publisher.reading = true;
      let refreshed: boolean;
      try { refreshed = await this.output.refresh(binding.ptyId); }
      finally { publisher.reading = false; }
      if (!publisher.ready || this.streams.get(publisher.demand.streamId) !== publisher) return;
      if (!refreshed) {
        // A concurrent resize may have finished while this read was pending.
        if (this.output.geometry(binding.ptyId) !== geometry) this.schedule(publisher);
        return;
      }
      frame = this.output.snapshotFrame(binding.ptyId);
    }
    if (!frame) return;
    let kind: number = FrameType.OUTPUT;
    let payload = Buffer.from(frame.data, 'base64');
    if (frame.kind === 'snapshot') {
      const size = frame.geometry;
      if (!size) return;
      const header = Buffer.alloc(5);
      header.writeUInt16BE(size.cols);
      header.writeUInt16BE(size.rows, 2);
      header[4] = size.alternate ? 1 : 0;
      const needsResize = publisher.geometry &&
        (size.cols !== publisher.geometry.cols || size.rows !== publisher.geometry.rows);
      if (needsResize) {
        kind = FrameType.RESIZE;
        payload = header.subarray(0, 4);
      } else {
        kind = FrameType.SNAPSHOT;
        payload = Buffer.concat([header, payload]);
      }
    }
    if (payload.length + 40 > publisher.window) return;
    if (kind === FrameType.RESIZE) {
      publisher.snapshot = frame;
    } else {
      publisher.snapshot = undefined;
      publisher.cursor = frame.sequence;
    }
    if (frame.geometry) publisher.geometry = frame.geometry;
    publisher.inFlight = { streamId: publisher.demand.streamId,
      frameType: kind, sequence: ++publisher.next, payload };
    this.send(publisher, publisher.inFlight);
  }
}
