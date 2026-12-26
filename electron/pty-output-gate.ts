// Coalesces visible PTY output into bounded binary frames and throttles hidden
// terminal tabs. Small hidden bursts flush on reveal; heavy floods drop raw
// bytes and recover from the emulator's bounded screen snapshot instead.

export const PTY_OUTPUT_FLUSH_MS = 16;
export const PTY_OUTPUT_MAX_BATCH_BYTES = 64 * 1024;
export const PTY_HIDDEN_BUFFER_MAX_BYTES = 256 * 1024;
const MAX_RESTORE_OVERFLOW_RETRIES = 2;

export interface PtyOutputPacket {
  ptyId: string;
  data: Uint8Array;
  sequence: number;
}

export interface PtySnapshotLike {
  ptyId: string;
  sequence: number;
  exited?: boolean;
}

export interface PtyOutputGateOptions<TSnapshot extends PtySnapshotLike> {
  sendData: (packet: PtyOutputPacket) => void;
  sendRestore: (snapshot: TSnapshot) => void;
  sendExit: (event: { ptyId: string; exitCode: number | null }) => void;
  getSnapshot: (ptyId: string) => Promise<TSnapshot | null> | TSnapshot | null;
  /** Visible PTYs in the main window. Without a registry, every PTY is visible (still coalesced). */
  watches?: Set<string>;
  flushMs?: number;
  maxBatchBytes?: number;
  hiddenMaxBytes?: number;
}

interface Chunk {
  bytes: Buffer;
  sequence: number;
}

interface Entry<TSnapshot extends PtySnapshotLike> {
  chunks: Chunk[];
  bytes: number;
  needsRestore: boolean;
  restoreToken: number;
  restoring: boolean;
  restoreChunks: Chunk[];
  restoreBytes: number;
  restoreOverflowed: boolean;
  exited: boolean;
  hiddenRestore: TSnapshot | null;
}

function toUint8Array(buf: Buffer): Uint8Array {
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export class PtyOutputGate<TSnapshot extends PtySnapshotLike = PtySnapshotLike> {
  private readonly entries = new Map<string, Entry<TSnapshot>>();
  private readonly flushMs: number;
  private readonly maxBatchBytes: number;
  private readonly hiddenMaxBytes: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(private readonly options: PtyOutputGateOptions<TSnapshot>) {
    this.flushMs = Math.max(0, options.flushMs ?? PTY_OUTPUT_FLUSH_MS);
    this.maxBatchBytes = Math.max(1024, options.maxBatchBytes ?? PTY_OUTPUT_MAX_BATCH_BYTES);
    this.hiddenMaxBytes = Math.max(this.maxBatchBytes, options.hiddenMaxBytes ?? PTY_HIDDEN_BUFFER_MAX_BYTES);
  }

  private isVisible(ptyId: string): boolean {
    return !this.options.watches || this.options.watches.has(ptyId);
  }

  private ensureEntry(ptyId: string): Entry<TSnapshot> {
    let entry = this.entries.get(ptyId);
    if (!entry) {
      entry = {
        chunks: [],
        bytes: 0,
        needsRestore: false,
        restoreToken: 0,
        restoring: false,
        restoreChunks: [],
        restoreBytes: 0,
        restoreOverflowed: false,
        exited: false,
        hiddenRestore: null,
      };
      this.entries.set(ptyId, entry);
    }
    return entry;
  }

  private scheduleFlush(): void {
    if (this.timer || this.disposed) return;
    this.timer = setTimeout(() => this.flush(), this.flushMs);
  }

  private emitChunks(ptyId: string, chunks: readonly Chunk[]): void {
    let i = 0;
    while (i < chunks.length) {
      let end = i + 1;
      let total = chunks[i]!.bytes.length;
      // Flush on whole-chunk boundaries so each packet carries a strictly increasing sequence.
      while (end < chunks.length && total + chunks[end]!.bytes.length <= this.maxBatchBytes) {
        total += chunks[end]!.bytes.length;
        end += 1;
      }
      const sequence = chunks[end - 1]!.sequence;
      const data = end - i === 1
        ? toUint8Array(chunks[i]!.bytes)
        : toUint8Array(Buffer.concat(chunks.slice(i, end).map((chunk) => chunk.bytes), total));
      this.options.sendData({ ptyId, data, sequence });
      i = end;
    }
  }

  private flushEntry(ptyId: string, entry: Entry<TSnapshot>): void {
    if (entry.chunks.length === 0) return;
    const chunks = entry.chunks;
    entry.chunks = [];
    entry.bytes = 0;
    this.emitChunks(ptyId, chunks);
    if (entry.exited && !entry.needsRestore && !entry.restoring && entry.chunks.length === 0) {
      this.entries.delete(ptyId);
    }
  }

  private startRestore(ptyId: string, entry: Entry<TSnapshot>, attempt = 0): void {
    const token = ++entry.restoreToken;
    entry.restoring = true;
    entry.restoreChunks = [];
    entry.restoreBytes = 0;
    entry.restoreOverflowed = false;
    let pending: Promise<TSnapshot | null> | TSnapshot | null;
    try {
      pending = this.options.getSnapshot(ptyId);
    } catch {
      entry.restoring = false;
      return;
    }
    void Promise.resolve(pending)
      .then(
        (snapshot) => {
          if (this.disposed || this.entries.get(ptyId) !== entry || entry.restoreToken !== token) return;
          if (!this.isVisible(ptyId)) {
            entry.restoring = false;
            entry.restoreChunks = [];
            entry.restoreBytes = 0;
            entry.restoreOverflowed = false;
            return;
          }
          const effective = snapshot ?? entry.hiddenRestore;
          const overflowed = entry.restoreOverflowed;
          const trailing = entry.restoreChunks;
          entry.restoring = false;
          entry.restoreChunks = [];
          entry.restoreBytes = 0;
          entry.restoreOverflowed = false;
          if (!effective) {
            entry.needsRestore = false;
            entry.hiddenRestore = null;
            if (trailing.length) this.emitChunks(ptyId, trailing);
            if (entry.exited) this.entries.delete(ptyId);
            return;
          }
          // Re-fetch bounded times if live flood outpaced the async snapshot read.
          if (overflowed && !effective.exited && attempt < MAX_RESTORE_OVERFLOW_RETRIES) {
            this.startRestore(ptyId, entry, attempt + 1);
            return;
          }
          entry.needsRestore = false;
          entry.hiddenRestore = null;
          this.options.sendRestore(effective);
          const after = trailing.filter((chunk) => chunk.sequence > effective.sequence);
          if (after.length) this.emitChunks(ptyId, after);
          if (entry.exited && entry.chunks.length === 0) this.entries.delete(ptyId);
        },
        () => {
          if (this.disposed || this.entries.get(ptyId) !== entry || entry.restoreToken !== token) return;
          entry.restoring = false;
          entry.restoreChunks = [];
          entry.restoreBytes = 0;
          entry.restoreOverflowed = false;
          // Keep needsRestore so a subsequent visibility toggle can retry cleanly.
        },
      );
  }

  /** Accepts decoded raw bytes for one PTY chunk (already ingested by status/runtime trackers). */
  push(ptyId: string, bytes: Buffer, sequence: number): void {
    if (this.disposed || bytes.length === 0) return;
    const entry = this.ensureEntry(ptyId);
    if (entry.restoring) {
      if (entry.restoreOverflowed) return;
      if (entry.restoreBytes + bytes.length > this.hiddenMaxBytes) {
        entry.restoreOverflowed = true;
        entry.restoreChunks = [];
        entry.restoreBytes = 0;
        return;
      }
      entry.restoreChunks.push({ bytes, sequence });
      entry.restoreBytes += bytes.length;
      return;
    }
    if (this.isVisible(ptyId)) {
      entry.chunks.push({ bytes, sequence });
      entry.bytes += bytes.length;
      if (entry.bytes >= this.maxBatchBytes) {
        this.flushEntry(ptyId, entry);
      } else {
        this.scheduleFlush();
      }
      return;
    }
    if (entry.needsRestore) return;
    if (entry.bytes + bytes.length > this.hiddenMaxBytes) {
      entry.needsRestore = true;
      entry.chunks = [];
      entry.bytes = 0;
      return;
    }
    entry.chunks.push({ bytes, sequence });
    entry.bytes += bytes.length;
  }

  /** Flushes all visible pending batches immediately. */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.disposed) return;
    for (const [ptyId, entry] of [...this.entries.entries()]) {
      if (!this.isVisible(ptyId) || entry.restoring || entry.chunks.length === 0) continue;
      this.flushEntry(ptyId, entry);
    }
  }

  /**
   * Called after `shell-pty:create` returns an authoritative snapshot to the renderer.
   * Drops older buffered chunks so pre-snapshot bytes are never coalesced with post-snapshot bytes.
   */
  onSnapshotSent(ptyId: string, sequence: number): void {
    const entry = this.entries.get(ptyId);
    if (!entry) return;
    entry.restoreToken += 1;
    entry.restoring = false;
    entry.restoreChunks = [];
    entry.restoreBytes = 0;
    entry.restoreOverflowed = false;
    entry.needsRestore = false;
    entry.hiddenRestore = null;
    if (entry.chunks.length > 0) {
      const kept = entry.chunks.filter((chunk) => chunk.sequence > sequence);
      entry.chunks = kept;
      entry.bytes = kept.reduce((sum, chunk) => sum + chunk.bytes.length, 0);
    }
    if (entry.exited && entry.chunks.length === 0) this.entries.delete(ptyId);
  }

  /** Handles an out-of-band restore (e.g. daemon reconnect). Hidden PTYs defer until reveal. */
  onRestore(snapshot: TSnapshot): void {
    if (this.disposed) return;
    const entry = this.ensureEntry(snapshot.ptyId);
    entry.restoreToken += 1;
    entry.restoring = false;
    entry.restoreChunks = [];
    entry.restoreBytes = 0;
    entry.restoreOverflowed = false;
    entry.chunks = [];
    entry.bytes = 0;
    if (this.isVisible(snapshot.ptyId)) {
      entry.needsRestore = false;
      entry.hiddenRestore = null;
      this.options.sendRestore(snapshot);
    } else {
      entry.needsRestore = true;
      entry.hiddenRestore = snapshot;
    }
  }

  /** Flushes any visible output before delivering exit; hidden tails stay queued until reveal. */
  onExit(event: { ptyId: string; exitCode: number | null }): void {
    if (this.disposed) return;
    const entry = this.entries.get(event.ptyId);
    if (entry) {
      entry.exited = true;
      if (this.isVisible(event.ptyId) && !entry.restoring) {
        this.flushEntry(event.ptyId, entry);
        if (!entry.needsRestore && entry.chunks.length === 0) this.entries.delete(event.ptyId);
      }
    }
    this.options.sendExit(event);
  }

  /** Toggles renderer visibility for one PTY. Reveal flushes buffered bytes or restores on overflow. */
  setVisible(ptyId: string, visible: boolean): void {
    if (this.disposed || !this.options.watches) return;
    if (!visible) {
      this.options.watches.delete(ptyId);
      const entry = this.entries.get(ptyId);
      if (entry?.restoring) {
        entry.restoreToken += 1;
        entry.restoring = false;
        entry.restoreChunks = [];
        entry.restoreBytes = 0;
        entry.restoreOverflowed = false;
      }
      return;
    }
    const alreadyVisible = this.options.watches.has(ptyId);
    this.options.watches.add(ptyId);
    const entry = this.entries.get(ptyId);
    if (!entry) return;
    if (alreadyVisible && entry.restoring) return;
    if (entry.needsRestore) {
      this.startRestore(ptyId, entry);
    } else if (entry.chunks.length > 0) {
      this.flushEntry(ptyId, entry);
    } else if (entry.exited) {
      this.entries.delete(ptyId);
    }
  }

  /** Drops all state for a killed or closed PTY. */
  forget(ptyId: string): void {
    this.options.watches?.delete(ptyId);
    const entry = this.entries.get(ptyId);
    if (!entry) return;
    entry.restoreToken += 1;
    this.entries.delete(ptyId);
  }

  /** Clears watches and queued buffers after a renderer navigation or crash recovery. */
  resetWatches(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.options.watches?.clear();
    for (const entry of this.entries.values()) entry.restoreToken += 1;
    this.entries.clear();
  }

  /** Diagnostic snapshot for tests and benchmarks. */
  stats(): { entries: number; bufferedBytes: number; needsRestore: number; watched: number } {
    let bufferedBytes = 0;
    let needsRestore = 0;
    for (const entry of this.entries.values()) {
      bufferedBytes += entry.bytes + entry.restoreBytes;
      if (entry.needsRestore) needsRestore += 1;
    }
    return {
      entries: this.entries.size,
      bufferedBytes,
      needsRestore,
      watched: this.options.watches?.size ?? 0,
    };
  }

  dispose(): void {
    this.disposed = true;
    this.resetWatches();
  }
}
