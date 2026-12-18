import type {
  WorkerTimelineHeader, WorkerTimelineHistorySink, WorkerTimelineItem, WorkerTimelineTextWrite, WorkerTimelineTurn,
  WorkerTimelineTurnMeta,
} from '../orchestration/worker-timeline.js';

// Batches durable timeline writes for every conversation and sub-agent timeline. Stateless with
// respect to stores: the host injects the storage port. Writes are idempotent upserts, so a batch
// that failed (or whose commit is unknown) is merged back and retried without duplicating rows.

export type TimelineSessionKind = 'direct' | 'workstream-agent' | 'swarm-member';

export interface TimelineSessionRecord {
  id: string;
  kind: TimelineSessionKind;
  workstreamId: string | null;
  agentId: string | null;
  swarmId: string | null;
  cliId: string;
  providerThreadId: string | null;
  createdAt: number;
  updatedAt: number;
  closedAt?: number | null;
  payload: Record<string, unknown> | null;
  /** Provider threads the row went through while queued, oldest first (each becomes an epoch). */
  identities?: Array<{ cliId: string; threadId: string; at: number }>;
}

/** A newer queued state of one row; earlier provider threads are kept in order, not overwritten. */
function mergeSessionRecords(older: TimelineSessionRecord, newer: TimelineSessionRecord): TimelineSessionRecord {
  const identities: NonNullable<TimelineSessionRecord['identities']> = [];
  const own = (record: TimelineSessionRecord) => (record.providerThreadId ? [{ cliId: record.cliId, threadId: record.providerThreadId, at: record.updatedAt }] : []);
  for (const step of [...(older.identities ?? []), ...own(older), ...(newer.identities ?? [])]) {
    const last = identities.at(-1);
    if (!last || last.cliId !== step.cliId || last.threadId !== step.threadId) identities.push(step);
  }
  const current = own(newer)[0];
  const last = identities.at(-1);
  if (current && last && last.cliId === current.cliId && last.threadId === current.threadId) identities.pop();
  return {
    ...newer,
    closedAt: newer.closedAt ?? older.closedAt ?? null,
    payload: newer.payload ?? older.payload,
    ...(identities.length ? { identities } : {}),
  };
}

/** A stored conversation or sub-agent row read back at startup. */
export interface TimelineSessionRow {
  id: string;
  kind: TimelineSessionKind;
  workstreamId: string | null;
  agentId: string | null;
  swarmId: string | null;
  cliId: string;
  createdAt: number;
  payload: Record<string, unknown> | null;
  turnCount: number;
  lastGeneration: number;
}

export interface TimelineAttachmentClaim { path: string; sessionId: string; turnKey: string; at: number }

export interface TimelineHistoryBatch {
  sessions: TimelineSessionRecord[];
  turns: Array<{
    sessionId: string;
    ordinal?: number;
    identity?: { cliId: string; threadId: string } | null;
    turn: Record<string, unknown> & { key: string; dispatchId: string; generation: number; status: string; startedAt: number };
  }>;
  items: Array<{ sessionId: string; turnKey: string; ordinal?: number; item: Record<string, unknown> & { id: string; kind: string } }>;
  texts: Array<WorkerTimelineTextWrite & { sessionId: string }>;
  claims: TimelineAttachmentClaim[];
}

export interface TimelinePageResult { turns: WorkerTimelineTurn[]; more: boolean; bytes: number }

/** What the journal and readers need from durable storage (the SQLite worker client in the app). */
export interface TimelineHistoryPort {
  writeHistory(batch: TimelineHistoryBatch): Promise<void>;
  historyPage(input: { sessionId: string; beforeTurn?: string | null; beforeItem?: number | null; maxTurns?: number; maxBytes?: number }): Promise<{ turns: unknown[]; more: boolean; bytes: number }>;
  historyText(input: { sessionId: string; turnKey: string; itemId: string; field: string; offset?: number; limit?: number }): Promise<{ text: string; offset: number; total: number; done: boolean }>;
}

export interface TimelineJournalFailure { code: string; message: string; sessionIds: string[]; at: number }

export interface TimelineJournalOptions {
  port: TimelineHistoryPort;
  now?: () => number;
  /** Flush at most this long after the first queued change. */
  intervalMs?: number;
  maxEntries?: number;
  maxBytes?: number;
  /** A batch failed; it stays queued and is retried. Called again on each failure. */
  onFailure?: (failure: TimelineJournalFailure) => void;
  /** Writes succeed again after a failure. */
  onRecovered?: (sessionIds: string[]) => void;
  retryDelayMs?: (attempt: number) => number;
}

export interface TimelineJournalStats {
  pendingEntries: number;
  pendingBytes: number;
  peakPendingBytes: number;
  batches: number;
  failures: number;
  lastFailure: TimelineJournalFailure | null;
}

type TurnEntry = {
  sessionId: string;
  turn: WorkerTimelineTurn;
  ordinal?: number;
  identity?: { cliId: string; threadId: string } | null;
};
type ItemEntry = {
  sessionId: string;
  turnKey: string;
  item: WorkerTimelineItem;
  turn: WorkerTimelineTurn;
  ordinal?: number;
  turnOrdinal?: number;
  turnIdentity?: { cliId: string; threadId: string } | null;
};
type TextEntry = WorkerTimelineTextWrite & { sessionId: string };

const textBytes = (write: WorkerTimelineTextWrite) => write.chunks.reduce((sum, chunk) => sum + chunk.length * 2, 64);

function describe(error: unknown) {
  const record = error as { code?: unknown; message?: unknown } | null;
  return {
    code: typeof record?.code === 'string' ? record.code : 'INTERNAL',
    message: typeof record?.message === 'string' ? record.message : String(error),
  };
}

export class TimelineJournal {
  private readonly port: TimelineHistoryPort;
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private sessions = new Map<string, TimelineSessionRecord>();
  private turns = new Map<string, TurnEntry>();
  private items = new Map<string, ItemEntry>();
  private texts: TextEntry[] = [];
  private claims: TimelineAttachmentClaim[] = [];
  private textBytes = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private inflightCount = 0;
  private failing: TimelineJournalFailure | null = null;
  private attempt = 0;
  private closed = false;
  private stopped = false;
  private readonly waiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private readonly failureListeners = new Set<(failure: TimelineJournalFailure) => void>();
  private readonly recoveredListeners = new Set<(sessionIds: string[]) => void>();
  private readonly stat: TimelineJournalStats = { pendingEntries: 0, pendingBytes: 0, peakPendingBytes: 0, batches: 0, failures: 0, lastFailure: null };

  constructor(private readonly options: TimelineJournalOptions) {
    this.port = options.port;
    this.now = options.now ?? Date.now;
    this.intervalMs = options.intervalMs ?? 100;
    this.maxEntries = options.maxEntries ?? 512;
    this.maxBytes = options.maxBytes ?? 4 * 1024 * 1024;
  }

  /** Records a conversation or sub-agent row (latest state wins until it is written). */
  session(record: TimelineSessionRecord): void {
    if (this.closed) return;
    const pending = this.sessions.get(record.id);
    const next = structuredClone(record);
    this.sessions.set(record.id, pending ? mergeSessionRecords(pending, next) : next);
    this.schedule();
  }

  claim(claim: TimelineAttachmentClaim): void {
    if (this.closed) return;
    this.claims.push(claim);
    this.schedule();
  }

  /** A sink for one timeline; `meta` keeps its session row current (CLI and provider thread). */
  sink(sessionId: string, meta?: (header: WorkerTimelineHeader) => void): WorkerTimelineHistorySink {
    return {
      turn: (turn, turnMeta?: WorkerTimelineTurnMeta) => {
        if (this.closed) return;
        const key = `${sessionId}\u0000${turn.key}`;
        const prev = this.turns.get(key);
        this.turns.set(key, {
          sessionId, turn,
          ordinal: turnMeta?.ordinal ?? prev?.ordinal,
          identity: turnMeta && 'identity' in turnMeta ? turnMeta.identity : prev?.identity,
        });
        this.schedule();
      },
      item: (turn, item, ordinal?: number, turnMeta?: WorkerTimelineTurnMeta) => {
        if (this.closed) return;
        const tKey = `${sessionId}\u0000${turn.key}`;
        const prevTurn = this.turns.get(tKey);
        const turnOrdinal = turnMeta?.ordinal ?? prevTurn?.ordinal;
        const turnIdentity = turnMeta && 'identity' in turnMeta ? turnMeta.identity : prevTurn?.identity;
        this.turns.set(tKey, { sessionId, turn, ordinal: turnOrdinal, identity: turnIdentity });
        const iKey = `${sessionId}\u0000${turn.key}\u0000${item.id}`;
        const prevItem = this.items.get(iKey);
        this.items.set(iKey, {
          sessionId, turnKey: turn.key, item, turn,
          ordinal: ordinal ?? prevItem?.ordinal,
          turnOrdinal, turnIdentity,
        });
        this.schedule();
      },
      text: (write) => {
        if (this.closed) return;
        this.texts.push({ ...write, chunks: [...write.chunks], sessionId });
        this.textBytes += textBytes(write);
        this.schedule();
      },
      meta: meta ? (header) => { if (!this.closed) meta(header); } : undefined,
      settled: () => this.schedule(true),
    };
  }

  /** Called on each failed batch (writes stay queued and are retried) and once writes succeed again. */
  subscribe(listener: { failure?: (failure: TimelineJournalFailure) => void; recovered?: (sessionIds: string[]) => void }): () => void {
    if (listener.failure) this.failureListeners.add(listener.failure);
    if (listener.recovered) this.recoveredListeners.add(listener.recovered);
    return () => {
      if (listener.failure) this.failureListeners.delete(listener.failure);
      if (listener.recovered) this.recoveredListeners.delete(listener.recovered);
    };
  }

  stats(): TimelineJournalStats {
    return { ...this.stat, pendingEntries: this.entryCount(), pendingBytes: this.textBytes, lastFailure: this.stat.lastFailure && { ...this.stat.lastFailure } };
  }

  get failure(): TimelineJournalFailure | null { return this.failing && { ...this.failing }; }

  /** Resolves once everything queued before the call is committed; rejects while writes keep failing. */
  flush(): Promise<void> {
    if (!this.entryCount() && !this.inflight) return Promise.resolve();
    if (this.stopped) {
      return Promise.reject(Object.assign(new Error(this.failing?.message ?? '会话记录已关闭'), { code: this.failing?.code ?? 'CLOSED' }));
    }
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.schedule(true);
    });
  }

  /**
   * Stops accepting changes and drains what was queued. Rejects with the last failure when the
   * queue cannot be written before `timeoutMs`, naming how much stayed unsaved.
   */
  async close(timeoutMs = 5_000): Promise<void> {
    this.closed = true;
    const deadline = this.now() + timeoutMs;
    while (this.entryCount() || this.inflight) {
      const remaining = deadline - this.now();
      if (remaining <= 0) break;
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          this.flush(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, remaining);
          }),
        ]);
      } catch {
        const retryLeft = deadline - this.now();
        if (retryLeft <= 0) break;
        await new Promise((resolve) => setTimeout(resolve, Math.min(250, retryLeft)));
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    const left = this.entryCount() + (this.inflight ? this.inflightCount : 0);
    if (left || this.inflight) {
      const count = Math.max(1, left);
      const error = Object.assign(new Error(`会话记录有 ${count} 项未能保存：${this.failing?.message ?? '写入超时'}`), { code: this.failing?.code ?? 'CLOSE_TIMEOUT' });
      for (const waiter of this.waiters.splice(0)) waiter.reject(error);
      throw error;
    }
  }

  private entryCount(): number {
    return this.sessions.size + this.turns.size + this.items.size + this.texts.length + this.claims.length;
  }

  private schedule(urgent = false): void {
    const bytes = this.textBytes;
    this.stat.peakPendingBytes = Math.max(this.stat.peakPendingBytes, bytes);
    if (this.stopped || this.inflight) return;
    if (this.failing && !urgent) return;
    if (urgent || this.entryCount() >= this.maxEntries || bytes >= this.maxBytes) {
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = null;
      queueMicrotask(() => this.run());
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.run();
      }, this.intervalMs);
      this.timer.unref?.();
    }
  }

  private take(): { batch: TimelineHistoryBatch; sessionIds: Set<string>; parts: { sessions: Map<string, TimelineSessionRecord>; turns: Map<string, TurnEntry>; items: Map<string, ItemEntry>; texts: TextEntry[]; claims: TimelineAttachmentClaim[] } } {
    const sessions = this.sessions;
    const turns = new Map<string, TurnEntry>();
    const items = new Map<string, ItemEntry>();
    const texts: TextEntry[] = [];
    const claims = this.claims;
    this.sessions = new Map();
    this.claims = [];
    let budget = this.maxEntries;
    let bytes = 0;
    // Texts keep their order; turns and items are latest-state and may go in any batch after their session.
    while (this.texts.length && (texts.length === 0 || (budget > 0 && bytes < this.maxBytes))) {
      const write = this.texts.shift()!;
      bytes += textBytes(write);
      this.textBytes -= textBytes(write);
      texts.push(write);
      budget--;
      const key = `${write.sessionId}\u0000${write.turnKey}`;
      const turn = this.turns.get(key);
      if (turn) {
        turns.set(key, turn);
        this.turns.delete(key);
      }
    }
    for (const [key, entry] of this.turns) {
      if (budget-- <= 0) break;
      turns.set(key, entry);
      this.turns.delete(key);
    }
    for (const [key, entry] of this.items) {
      if (budget-- <= 0 && items.size) break;
      items.set(key, entry);
      this.items.delete(key);
      const turnKey = `${entry.sessionId}\u0000${entry.turnKey}`;
      if (!turns.has(turnKey)) {
        turns.set(turnKey, this.turns.get(turnKey) ?? {
          sessionId: entry.sessionId, turn: entry.turn, ordinal: entry.turnOrdinal, identity: entry.turnIdentity,
        });
      }
      this.turns.delete(turnKey);
    }
    // Keep turns and items in monotonic order even when `texts` pulled a later turn ahead.
    const orderedTurns = [...turns.values()].sort((a, b) =>
      a.sessionId === b.sessionId ? (a.ordinal ?? a.turn.generation) - (b.ordinal ?? b.turn.generation) : 0);
    const orderedItems = [...items.values()].sort((a, b) =>
      a.sessionId !== b.sessionId || a.turnKey !== b.turnKey ? 0 : (a.ordinal ?? Number.MAX_SAFE_INTEGER) - (b.ordinal ?? Number.MAX_SAFE_INTEGER));
    // A text write needs its turn row, which may already be committed or arrive in this batch.
    const sessionIds = new Set<string>([...sessions.keys(), ...orderedTurns.map((e) => e.sessionId), ...texts.map((t) => t.sessionId), ...claims.map((c) => c.sessionId)]);
    const batch: TimelineHistoryBatch = {
      sessions: [...sessions.values()],
      turns: orderedTurns.map(({ sessionId, turn, ordinal, identity }) => {
        const { items: _items, ...header } = turn;
        return {
          sessionId,
          ...(ordinal === undefined ? {} : { ordinal }),
          ...(identity === undefined ? {} : { identity }),
          turn: structuredClone(header) as TimelineHistoryBatch['turns'][number]['turn'],
        };
      }),
      items: orderedItems.map(({ sessionId, turnKey, item, ordinal }) => ({
        sessionId, turnKey,
        ...(ordinal === undefined ? {} : { ordinal }),
        item: structuredClone(item) as unknown as TimelineHistoryBatch['items'][number]['item'],
      })),
      texts,
      claims,
    };
    return { batch, sessionIds, parts: { sessions, turns, items, texts, claims } };
  }

  /** Merges a failed batch back under anything queued after it (newer states win; arrival order kept). */
  private restore(parts: ReturnType<TimelineJournal['take']>['parts']): void {
    for (const [key, value] of parts.sessions) {
      const newer = this.sessions.get(key);
      this.sessions.set(key, newer ? mergeSessionRecords(value, newer) : value);
    }
    const mergedTurns = new Map<string, TurnEntry>();
    for (const [key, value] of parts.turns) mergedTurns.set(key, this.turns.get(key) ?? value);
    for (const [key, value] of this.turns) if (!mergedTurns.has(key)) mergedTurns.set(key, value);
    this.turns = mergedTurns;
    const mergedItems = new Map<string, ItemEntry>();
    for (const [key, value] of parts.items) mergedItems.set(key, this.items.get(key) ?? value);
    for (const [key, value] of this.items) if (!mergedItems.has(key)) mergedItems.set(key, value);
    this.items = mergedItems;
    this.texts = [...parts.texts, ...this.texts];
    for (const write of parts.texts) this.textBytes += textBytes(write);
    this.claims = [...parts.claims, ...this.claims];
  }

  private run(): void {
    if (this.stopped) return;
    if (this.inflight || !this.entryCount()) {
      if (!this.inflight && !this.entryCount()) this.settleWaiters();
      return;
    }
    const { batch, sessionIds, parts } = this.take();
    this.inflightCount = parts.sessions.size + parts.turns.size + parts.items.size + parts.texts.length + parts.claims.length;
    this.inflight = this.port.writeHistory(batch).then(() => {
      this.stat.batches++;
      if (this.failing) {
        const ids = this.failing.sessionIds;
        this.failing = null;
        this.attempt = 0;
        for (const listener of [this.options.onRecovered, ...this.recoveredListeners]) {
          try { listener?.(ids); } catch { /* listener errors never stop writes */ }
        }
      }
    }, (error: unknown) => {
      this.restore(parts);
      this.stat.failures++;
      this.attempt++;
      const failure: TimelineJournalFailure = { ...describe(error), sessionIds: [...new Set([...(this.failing?.sessionIds ?? []), ...sessionIds])], at: this.now() };
      this.failing = failure;
      this.stat.lastFailure = failure;
      for (const listener of [this.options.onFailure, ...this.failureListeners]) {
        try { listener?.(failure); } catch { /* listener errors never stop retries */ }
      }
      const failedError = Object.assign(new Error(failure.message), { code: failure.code });
      for (const waiter of this.waiters.splice(0)) waiter.reject(failedError);
      if (!this.stopped) {
        if (this.retryTimer) clearTimeout(this.retryTimer);
        const delay = this.options.retryDelayMs?.(this.attempt) ?? Math.min(30_000, 500 * 2 ** Math.min(6, this.attempt - 1));
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          this.schedule(true);
        }, delay);
        this.retryTimer.unref?.();
      }
    }).finally(() => {
      this.inflight = null;
      this.inflightCount = 0;
      if (this.stopped || this.failing) return;
      if (this.entryCount()) this.schedule(this.waiters.length > 0 || this.entryCount() >= this.maxEntries || this.textBytes >= this.maxBytes);
      else this.settleWaiters();
    });
  }

  private settleWaiters(): void {
    if (this.entryCount() || this.inflight) return;
    for (const waiter of this.waiters.splice(0)) waiter.resolve();
  }
}

/** Reads one history page back as timeline turns. */
export async function readTimelinePage(
  port: TimelineHistoryPort, input: { sessionId: string; beforeTurn?: string | null; beforeItem?: number | null; maxTurns?: number; maxBytes?: number },
): Promise<TimelinePageResult> {
  const page = await port.historyPage(input);
  return { turns: page.turns as WorkerTimelineTurn[], more: page.more, bytes: page.bytes };
}

/** Reads durable history after draining what is queued, so a page never misses a write made before the call. */
export class TimelineHistoryReader {
  constructor(readonly journal: TimelineJournal, readonly port: TimelineHistoryPort) {}

  /** Turns before `beforeTurn` (oldest first), or with `beforeItem` the items of that turn before that ordinal. */
  async page(sessionId: string, input: { beforeTurn?: string | null; beforeItem?: number | null } = {}): Promise<TimelinePageResult> {
    await this.journal.flush().catch(() => {});
    return readTimelinePage(this.port, { sessionId, ...input });
  }

  /** A slice of one field's full text (output, prompt or arguments beyond the live cap). */
  async text(sessionId: string, input: { turnKey: string; itemId: string; field: string; offset?: number; limit?: number }) {
    await this.journal.flush().catch(() => {});
    return this.port.historyText({ sessionId, ...input });
  }
}

/** Who owns a sub-agent timeline (Workstream sub-agent or Swarm member); its handle is the session id. */
export interface TimelineOwner {
  id: string;
  kind: Exclude<TimelineSessionKind, 'direct'>;
  workstreamId: string | null;
  agentId: string | null;
  swarmId: string | null;
  cliId: string;
}

type Hydratable = { hydrate(turns: readonly WorkerTimelineTurn[], more: boolean): void };

/**
 * Durable history of sub-agent timelines: one session row per owner, kept current as the CLI or
 * provider thread changes (each new thread is a new epoch), and the newest page loaded on first view.
 */
export class DurableTimelines extends TimelineHistoryReader {
  private readonly stored = new Map<string, TimelineSessionRow>();
  private readonly owners = new Map<string, TimelineOwner & { providerThreadId: string | null }>();
  private readonly recorded = new Map<string, string>();
  private readonly detached = new Set<string>();
  private readonly detachedSnapshots = new Map<string, {
    stored: Map<string, TimelineSessionRow>;
    owners: Map<string, TimelineOwner & { providerThreadId: string | null }>;
    generations: Map<string, number>;
    recorded: Map<string, string>;
    unloaded: Set<string>;
  }>();
  private readonly unloaded = new Set<string>();
  private readonly loading = new Map<string, Promise<void>>();
  /** Highest turn generation stored or written per owner (a timeline rebuilt later continues after it). */
  private readonly generations = new Map<string, number>();

  /** `rows`: every stored sub-agent row, closed ones included, so new turns never reuse an old key. */
  constructor(journal: TimelineJournal, port: TimelineHistoryPort, rows: readonly TimelineSessionRow[] = [], private readonly now: () => number = Date.now) {
    super(journal, port);
    for (const row of rows) {
      this.stored.set(row.id, row);
      if (row.turnCount > 0) this.generations.set(row.id, row.lastGeneration);
    }
  }

  /** Options for the owner's new `WorkerTimeline`: its sink and where its stored history ends. */
  bind(owner: TimelineOwner, providerThreadId: string | null): { history: WorkerTimelineHistorySink; generationBase?: number; olderHistory?: boolean } {
    if (owner.workstreamId && this.detached.has(owner.workstreamId)) throw new Error('Timeline owner has been removed');
    const generation = this.generations.get(owner.id);
    this.owners.set(owner.id, { ...owner, providerThreadId: providerThreadId ?? null });
    this.record(owner.id);
    if (generation !== undefined) this.unloaded.add(owner.id);
    const sink = this.journal.sink(owner.id, (header) => {
        const current = this.owners.get(owner.id);
        if (!current) return;
        current.cliId = header.cliId;
        current.providerThreadId = header.providerSessionId ?? null;
        this.record(owner.id);
    });
    return {
      history: {
        ...sink,
        text: write => { if (this.owners.has(owner.id)) sink.text?.(write); },
        turn: (turn, turnMeta) => { if (!this.owners.has(owner.id)) return; this.saw(owner.id, turn.generation); sink.turn(turn, turnMeta); },
        item: (turn, item, ordinal, turnMeta) => { if (!this.owners.has(owner.id)) return; this.saw(owner.id, turn.generation); sink.item(turn, item, ordinal, turnMeta); },
      },
      ...(generation === undefined ? {} : { generationBase: generation, olderHistory: true }),
    };
  }

  private saw(id: string, generation: number): void {
    if (generation > (this.generations.get(id) ?? -1)) this.generations.set(id, generation);
  }

  /** Loads the newest stored page (≤ 50 turns / 1 MiB) into a bound timeline, once. */
  load(id: string, timeline: Hydratable): Promise<void> {
    const pending = this.loading.get(id);
    if (pending || !this.unloaded.has(id)) return pending ?? Promise.resolve();
    const read = this.journal.flush().catch(() => {}).then(() => readTimelinePage(this.port, { sessionId: id })).then((page) => {
      this.unloaded.delete(id);
      timeline.hydrate(page.turns, page.more);
    }).finally(() => this.loading.delete(id));
    this.loading.set(id, read);
    return read;
  }

  /** Called after all producers stopped and their final journal writes committed. */
  detachWorkstream(workstreamId: string): void {
    this.detached.add(workstreamId);
    const snapshot = this.detachedSnapshots.get(workstreamId) ?? {
      stored: new Map<string, TimelineSessionRow>(),
      owners: new Map<string, TimelineOwner & { providerThreadId: string | null }>(),
      generations: new Map<string, number>(),
      recorded: new Map<string, string>(),
      unloaded: new Set<string>(),
    };
    const saveMeta = (id: string) => {
      const gen = this.generations.get(id);
      if (gen !== undefined) {
        snapshot.generations.set(id, gen);
        this.generations.delete(id);
      }
      const rec = this.recorded.get(id);
      if (rec !== undefined) {
        snapshot.recorded.set(id, rec);
        this.recorded.delete(id);
      }
      if (this.unloaded.delete(id)) snapshot.unloaded.add(id);
    };
    for (const [id, owner] of [...this.stored]) {
      if (owner.workstreamId !== workstreamId) continue;
      snapshot.stored.set(id, owner);
      this.stored.delete(id);
      saveMeta(id);
    }
    for (const [id, owner] of [...this.owners]) {
      if (owner.workstreamId !== workstreamId) continue;
      snapshot.owners.set(id, owner);
      this.owners.delete(id);
      const stored = this.stored.get(id);
      if (stored) {
        snapshot.stored.set(id, stored);
        this.stored.delete(id);
      }
      saveMeta(id);
    }
    this.detachedSnapshots.set(workstreamId, snapshot);
  }

  /** Reverses a tentative `detachWorkstream` when DB deletion failed so the surviving Workstream stays usable. */
  cancelDetach(workstreamId: string): void {
    this.detached.delete(workstreamId);
    const snapshot = this.detachedSnapshots.get(workstreamId);
    if (!snapshot) return;
    this.detachedSnapshots.delete(workstreamId);
    for (const [id, row] of snapshot.stored) this.stored.set(id, row);
    for (const [id, owner] of snapshot.owners) this.owners.set(id, owner);
    for (const [id, gen] of snapshot.generations) this.generations.set(id, gen);
    for (const [id, rec] of snapshot.recorded) this.recorded.set(id, rec);
    for (const id of snapshot.unloaded) this.unloaded.add(id);
  }

  /** Drops the rollback snapshot once the owning Workstream is permanently deleted from storage. */
  confirmDetach(workstreamId: string): void {
    this.detachedSnapshots.delete(workstreamId);
  }

  /** The owner is gone: its record stays, closed. */
  close(id: string): void {
    this.record(id, this.now());
    this.owners.delete(id);
    this.unloaded.delete(id);
  }

  private record(id: string, closedAt?: number): void {
    const owner = this.owners.get(id);
    if (!owner) return;
    const key = JSON.stringify([owner, closedAt ?? null]);
    if (this.recorded.get(id) === key) return;
    this.recorded.set(id, key);
    const now = this.now();
    this.journal.session({
      id, kind: owner.kind, workstreamId: owner.workstreamId, agentId: owner.agentId, swarmId: owner.swarmId, cliId: owner.cliId,
      providerThreadId: owner.providerThreadId, createdAt: this.stored.get(id)?.createdAt ?? now, updatedAt: now,
      ...(closedAt ? { closedAt } : {}), payload: null,
    });
  }
}
