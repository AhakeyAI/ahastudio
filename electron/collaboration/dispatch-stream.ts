import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { Snapshot } from '../terminal-daemon/protocol.js';
import type { LocalTerminalData } from '../local-terminal-sessions.js';
import type { CollaborationService } from './service.js';

const MAX_FRAME_DATA = 512 * 1024;
const MAX_EVENTS = 4096;
const MAX_TERMINALS = 64;
const POLL_INTERVAL = 400;
const remotePane = /^local-remote-[a-f0-9]{32}$/;
const cursor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const identity = z.object({
  subscriptionId: z.string().regex(/^[a-f0-9]{32}$/),
  taskId: z.string().min(1).max(80),
  attemptId: z.string().min(1).max(80),
  terminalId: z.string().uuid(),
});

export const dispatchStreamWatch = z.object({
  subscriptions: z.array(identity.extend({
    dispatchId: z.string().min(1).max(80),
    afterSequence: cursor.nullable(),
    sequence: cursor.nullable(),
  })).max(64),
});

interface Frame {
  kind: 'snapshot' | 'output';
  sequence: number;
  afterSequence: number | null;
  data: string;
}

interface Chunk {
  sequence: number;
  data: string;
  bytes: number;
}

interface History {
  checkpoint?: Pick<Chunk, 'sequence' | 'data'>;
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

  constructor(private readonly redact: (data: string) => string) {}

  get active(): boolean { return this.histories.size > 0; }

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
    history.checkpoint = { sequence, data: clean };
  }

  data(event: LocalTerminalData, decoded: string): void {
    if (!remotePane.test(event.ptyId)) return;
    const history = this.history(event.ptyId);
    if (event.sequence <= (history.output.at(-1)?.sequence ?? history.checkpoint?.sequence ?? 0)) return;
    const data = tail(this.redact(decoded));
    const bytes = Buffer.byteLength(data);
    history.output.push({ sequence: event.sequence, data, bytes });
    history.bytes += bytes;
    while (history.bytes > MAX_FRAME_DATA || history.output.length > MAX_EVENTS) {
      history.bytes -= history.output.shift()!.bytes;
    }
  }

  exit(ptyId: string): void {
    this.histories.delete(ptyId);
  }

  frame(ptyId: string, afterSequence: number | null): Frame | undefined {
    const history = this.histories.get(ptyId);
    const checkpoint = history?.checkpoint;
    if (!history || !checkpoint) return;
    const newest = Math.max(checkpoint.sequence, history.output.at(-1)?.sequence ?? 0);
    if (afterSequence === newest) return;
    const start = afterSequence === null ? -1 : history.output.findIndex(chunk => chunk.sequence === afterSequence + 1);
    if (start >= 0 && afterSequence !== null) {
      const chunks: string[] = [];
      let sequence = afterSequence;
      for (const chunk of history.output.slice(start)) {
        if (chunk.sequence !== sequence + 1) break;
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

export class RemoteTerminalPublisher {
  private readonly signal = new AbortController();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly collaboration: CollaborationService,
    private readonly output: RemoteTerminalOutput,
    private readonly bindings: () => SourceBinding[],
  ) {
    this.schedule();
  }

  close(): void {
    clearTimeout(this.timer);
    this.signal.abort();
  }

  private schedule(): void {
    if (this.signal.signal.aborted) return;
    this.timer = setTimeout(() => void this.poll().catch(() => {}).finally(() => this.schedule()), POLL_INTERVAL);
    this.timer.unref();
  }

  private async poll(): Promise<void> {
    if (!this.output.active || !this.collaboration.getStatus().connected) return;
    const bindings = this.bindings();
    if (!bindings.length) return;
    for (const binding of bindings) {
      if (!binding.registered && !this.signal.signal.aborted) {
        const { taskId, attemptId, terminalId, dispatchId } = binding;
        const key = createHash('sha256').update(JSON.stringify([terminalId, dispatchId])).digest('hex');
        await this.collaboration.send('task.event', {
          taskId, attemptId, status: 'running', remoteDispatchId: dispatchId, dispatchTerminalId: terminalId,
        }, 'terminal:' + key).catch(() => undefined);
      }
    }
    if (!bindings.some(binding => binding.registered) || this.signal.signal.aborted) return;
    const watch = dispatchStreamWatch.parse(await this.collaboration.dispatchStream({ operation: 'watch' }, this.signal.signal));
    const current = this.bindings();
    await Promise.allSettled(watch.subscriptions.map(async (subscription) => {
      const { taskId, attemptId, terminalId, subscriptionId, dispatchId } = subscription;
      const binding = current.find(binding => binding.registered && binding.taskId === taskId &&
        binding.attemptId === attemptId && binding.terminalId === terminalId && binding.dispatchId === dispatchId);
      if (!binding) return;
      const frame = this.output.frame(binding.ptyId, subscription.sequence ?? subscription.afterSequence);
      if (!frame) return;
      await this.collaboration.dispatchStream({
        operation: 'publish', taskId, attemptId, terminalId, subscriptionId, frame,
      }, this.signal.signal);
    }));
  }
}
