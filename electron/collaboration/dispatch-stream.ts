import { createHash } from 'node:crypto';
import type { StreamNotice } from './connection.js';
import { FRAME_LIMIT, FrameType, readFlow, type PeerDataFrame } from './peer-data-channel.js';
import type { SmartPeerChannel } from './smart-peer-channel.js';
import type { Snapshot } from '../terminal-daemon/protocol.js';
import type { LocalTerminalData } from '../local-terminal-sessions.js';
import type { CollaborationService } from './service.js';

const MAX_FRAME_DATA = FRAME_LIMIT - 5;
const MAX_EVENTS = 4096;
const MAX_TERMINALS = 64;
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
}

function tail(data: string): string {
  const bytes = Buffer.from(data, 'utf8');
  let offset = Math.max(0, bytes.length - MAX_FRAME_DATA);
  while (offset < bytes.length && (bytes[offset]! & 0xc0) === 0x80) offset++;
  return bytes.toString('utf8', offset);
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
    const snapshot = await this.reader?.(ptyId);
    if (snapshot) this.attached(snapshot);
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
      history = { output: [], bytes: 0 };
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
    // A non-empty screen snapshot replaces replay on the normal daemon attach path.
    const data = replay ? Buffer.from(replay, 'base64').toString('utf8') : screenSnapshot
      ? (screenSnapshot.modes.alternateScreen ? screenSnapshot.scrollbackAnsi + '\x1b[?1049h\x1b[2J\x1b[H' : '') +
        screenSnapshot.snapshotAnsi + screenSnapshot.rehydrateSequences + (screenSnapshot.pendingEscapeTailAnsi ?? '')
      : '';
    const clean = tail(this.redact(data));
    const geometry = snapshot.cols && snapshot.rows ? {
      cols: snapshot.cols, rows: snapshot.rows, alternate: screenSnapshot?.modes.alternateScreen,
    } : undefined;
    history.checkpoint = { sequence, data: clean, geometry };
    this.changed(ptyId);
  }

  data(event: LocalTerminalData, decoded: string): void {
    if (!remotePane.test(event.ptyId)) return;
    const history = this.history(event.ptyId);
    if (event.sequence <= Math.max(history.output.at(-1)?.sequence ?? 0, history.checkpoint?.sequence ?? 0)) return;
    const data = tail(this.redact(decoded));
    const bytes = Buffer.byteLength(data);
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
    const newest = Math.max(checkpoint.sequence, history.output.at(-1)?.sequence ?? 0);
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
    const recent = history.output.filter(chunk => chunk.sequence > checkpoint.sequence);
    const replay = recent.length === 0 || recent[0]!.sequence === checkpoint.sequence + 1 ? checkpoint.data : '';
    return {
      kind: 'snapshot', afterSequence: null, sequence: newest,
      data: encode(tail(replay + recent.map(chunk => chunk.data).join(''))),
      ...(checkpoint.geometry ? { geometry: checkpoint.geometry } : {}),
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
  channel: SmartPeerChannel;
  ready: boolean;
  cursor: number | null;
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
  private readonly cleanup: Array<() => void>;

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
    for (const stop of this.cleanup) stop();
    this.registrations.clear();
    for (const streamId of this.streams.keys()) this.remove(streamId);
  }

  synchronize() {
    if (!this.collaboration.getStatus().connected) {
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
    const { relay, channel } = this.collaboration.openPeerChannel(demand.streamId, demand.peerDeviceId, 'responder');
    const publisher: Publishing = {
      demand, channel, ready: false, reading: false, cursor: null, next: 0n, acknowledged: 0n,
      window: demand.windowBytes ?? 0,
    };
    this.streams.set(demand.streamId, publisher);
    relay.onError(() => this.remove(demand.streamId));
    channel.onFrame(frame => {
      if (frame.frameType !== FrameType.ACK_FLOW) return;
      const { acked, window } = readFlow(frame.payload);
      this.acknowledge(publisher, acked, window);
    });
    channel.onAvailability(ready => {
      publisher.ready = ready;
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
    let frame = publisher.snapshot ?? this.output.frame(binding.ptyId, publisher.cursor);
    const geometry = this.output.geometry(binding.ptyId);
    const changedSize = geometry && publisher.geometry &&
      (geometry.cols !== publisher.geometry.cols || geometry.rows !== publisher.geometry.rows);
    if (changedSize) frame = this.output.frame(binding.ptyId, null);
    if (frame?.kind === 'snapshot' && !publisher.snapshot && !changedSize) {
      publisher.reading = true;
      try { await this.output.refresh(binding.ptyId); }
      finally { publisher.reading = false; }
      if (!publisher.ready || this.output.isResizing(binding.ptyId) ||
          this.streams.get(publisher.demand.streamId) !== publisher) return;
      frame = this.output.frame(binding.ptyId, null);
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
      const needsResize = !publisher.snapshot && publisher.geometry &&
        (size.cols !== publisher.geometry.cols || size.rows !== publisher.geometry.rows);
      if (needsResize) {
        kind = FrameType.RESIZE;
        payload = header.subarray(0, 4);
        publisher.snapshot = frame;
      } else {
        kind = FrameType.SNAPSHOT;
        payload = Buffer.concat([header, payload]);
      }
    }
    if (payload.length + 40 > publisher.window) return;
    if (kind !== FrameType.RESIZE) {
      publisher.snapshot = undefined;
      publisher.cursor = frame.sequence;
      if (frame.geometry) publisher.geometry = frame.geometry;
    }
    publisher.inFlight = { streamId: publisher.demand.streamId,
      frameType: kind, sequence: ++publisher.next, payload };
    this.send(publisher, publisher.inFlight);
  }
}
