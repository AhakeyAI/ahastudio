/**
 * The one system-turn wake queue for every coordinating conversation (U3): Workstream Orchestrators
 * and plain conversations that coordinate a Swarm. One queue per wake target (a conversation), at
 * most one wake in flight per target, a 2-second aggregation window, hard byte budgets with lossless
 * overflow, and I4: a batch that may already be running is consumed and never re-sent.
 */

/**
 * Wake priorities (§5.2.1): P0 flushes at once (the person answered an AskUser card or dispatched a
 * document comment); P1 (sub-agent / listener messages, tasks entering review, Swarm `@coordinator`
 * posts) and P2 (low-priority automation digests) gather for the 2-second window.
 */
export type WakePriority = 'P0' | 'P1' | 'P2';

/** Posts and events that arrive within this window are delivered as one system turn. */
export const COORDINATOR_WAKE_WINDOW_MS = 2_000;
const PRIORITY_ORDER: Record<WakePriority, number> = { P0: 0, P1: 1, P2: 2 };
const MAX_WAKE_EVENTS = 40;
/** Default hard byte budget for a single coalesced wake batch delivered to a coordinator (§5.2.2). */
export const DEFAULT_WAKE_BATCH_MAX_BYTES = 16 * 1024;
/** Default per-event hard byte cap in a wake batch (§5.2.2: 4 KiB). */
export const DEFAULT_WAKE_EVENT_MAX_BYTES = 4 * 1024;

export interface WakeEvent {
  priority: WakePriority;
  kind: 'ask-user-answer' | 'ask-user-dismissed' | 'doc-comment' | 'agent-message' | 'task-in-review' | 'swarm-post' | 'automation-digest' | 'notice';
  /** One line (or a short block) the Orchestrator reads in the system turn. */
  text: string;
  /** Pending events with the same key are delivered once (e.g. `swarm:<id>:<seq>`). */
  dedupeKey?: string;
  /** Commits a cursor once the batch was handed over (`accepted` or `unknown_acceptance`), never on `not_accepted`. */
  consume?: () => void;
  /** Dropped at flush time when true (e.g. the Orchestrator already read that Swarm post itself). */
  stale?: () => boolean;
}

export type WakeDeliveryResult =
  | { status: 'accepted' }
  | { status: 'not_accepted' | 'unknown_acceptance'; reason: string };

export type WakeFlushResult =
  | { status: 'empty' | 'closed' | 'in_flight' | 'suspended' | 'busy' }
  | { status: WakeDeliveryResult['status']; events: number; reason?: string; overflowRetry?: WakeOverflowRetry };

/** Present when the overflow document could not be saved: the batch stays queued and a retry is (or is no longer) scheduled. */
export interface WakeOverflowRetry {
  /** Consecutive overflow persistence failures since the last success (1-based). */
  attempt: number;
  /** Delay until the automatic retry, or null once the bounded backoff is exhausted. */
  retryInMs: number | null;
}

/** Bounded backoff for failed overflow persistence; after the last delay the queue waits for the next trigger. */
export const DEFAULT_WAKE_OVERFLOW_BACKOFF_MS: readonly number[] = [2_000, 4_000, 8_000];

interface QueueState {
  events: WakeEvent[];
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: WakeEvent[] | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  overflowFailures: number;
}

/** Slices the leading UTF-8 prefix that fits within `maxBytes` without splitting code points. */
export function sliceUtf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (bytes + len > maxBytes) break;
    bytes += len;
    out += ch;
  }
  return out;
}

/** Slices the trailing UTF-8 suffix that fits within `maxBytes` without splitting code points. */
export function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = [...text];
  let bytes = 0;
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const len = Buffer.byteLength(chars[i]!, 'utf8');
    if (bytes + len > maxBytes) break;
    bytes += len;
    start = i;
  }
  return chars.slice(start).join('');
}

/**
 * Compresses an over-budget payload to head + tail excerpts plus an optional `document://` link
 * while guaranteeing the final UTF-8 byte length stays within `maxBytes` (§5.2.2).
 */
export function formatBudgetedExcerpt(
  text: string,
  maxBytes: number,
  opts: { overflowPath?: string | null; label?: string } = {},
): string {
  const trimmed = text.trim();
  const totalBytes = Buffer.byteLength(trimmed, 'utf8');
  if (totalBytes <= maxBytes) return trimmed;
  const link = opts.overflowPath ? `\n\n[查看完整内容](document://${opts.overflowPath})` : '';
  const mid = `\n\n…（${opts.label ?? '正文'}超长已截断，原文共 ${totalBytes} 字节）…\n\n`;
  const overhead = Buffer.byteLength(mid + link, 'utf8');
  const available = maxBytes - overhead;
  if (available <= 64) {
    // Extremely tight budget: preserve the overflow link if it fits, otherwise clip head.
    const linkOnly = opts.overflowPath ? `[查看完整内容](document://${opts.overflowPath})` : '';
    if (linkOnly && Buffer.byteLength(linkOnly, 'utf8') <= maxBytes) {
      const headAllowance = maxBytes - Buffer.byteLength(`\n${linkOnly}`, 'utf8');
      const head = headAllowance > 0 ? sliceUtf8Head(trimmed, headAllowance).trimEnd() : '';
      return head ? `${head}\n${linkOnly}` : linkOnly;
    }
    return sliceUtf8Head(trimmed, maxBytes);
  }
  const headBudget = Math.floor(available * 0.6);
  const tailBudget = available - headBudget;
  const head = sliceUtf8Head(trimmed, headBudget).trimEnd();
  const tail = sliceUtf8Tail(trimmed, tailBudget).trimStart();
  return `${head}${mid}${tail}${link}`;
}

function clipEvent(text: string, maxEventBytes = DEFAULT_WAKE_EVENT_MAX_BYTES): string {
  const flat = text.trim();
  return Buffer.byteLength(flat, 'utf8') > maxEventBytes
    ? formatBudgetedExcerpt(flat, maxEventBytes, { label: '单条唤醒内容' })
    : flat;
}

/** Who is woken: a Workstream Orchestrator or a conversation coordinating a Swarm (header and footer wording). */
export type WakeScope = 'Workstream' | 'Swarm';

function wakeHeader(scope: WakeScope, title: string): string {
  const safeTitle = Buffer.byteLength(title, 'utf8') > 120 ? `${sliceUtf8Head(title, 117).trimEnd()}…` : title;
  return `[${scope} ${safeTitle} · system wake]`;
}

function wakeFooter(scope: WakeScope): string {
  return `Act on what concerns you with the ${scope} tools, then give the person a one-line status here.`;
}

/** Full uncompressed batch text (used when checking the 16 KiB budget and saving to `system/overflow/`). */
function buildRawWake(
  scope: WakeScope,
  title: string,
  events: readonly WakeEvent[],
  remaining = 0,
  rawEvents = false,
  maxEventBytes = DEFAULT_WAKE_EVENT_MAX_BYTES,
): string {
  return [
    wakeHeader(scope, title),
    ...events.map((e) => `- [${e.priority}][${e.kind}] ${rawEvents ? e.text.trim() : clipEvent(e.text, maxEventBytes)}`),
    ...(remaining > 0 ? [`- …另有 ${remaining} 条更新在排队，会在下一次唤醒送达。`] : []),
    '',
    wakeFooter(scope),
  ].join('\n');
}

/** The system-turn prompt for one batch, highest priority first, bounded by the 16 KiB hard budget (§5.2.2). */
export const MAX_WAKE_BATCH = MAX_WAKE_EVENTS;

export function formatSystemWake(
  title: string,
  events: readonly WakeEvent[],
  remaining = 0,
  opts: { maxBytes?: number; maxEventBytes?: number; overflowPath?: string | null; scope?: WakeScope } = {},
): string {
  const scope = opts.scope ?? 'Workstream';
  const maxBytes = Math.max(256, opts.maxBytes ?? DEFAULT_WAKE_BATCH_MAX_BYTES);
  const maxEventBytes = Math.max(256, opts.maxEventBytes ?? DEFAULT_WAKE_EVENT_MAX_BYTES);
  const full = buildRawWake(scope, title, events, remaining, false, maxEventBytes);
  if (Buffer.byteLength(full, 'utf8') <= maxBytes && !opts.overflowPath) return full;

  const header = wakeHeader(scope, title);
  const remainingLine = remaining > 0 ? `- …另有 ${remaining} 条更新在排队，会在下一次唤醒送达。` : '';
  const footer = wakeFooter(scope);
  // Per-event 4 KiB cap first, then the batch budget: head/tail excerpting of the joined body must never
  // surface one event's full text just because the whole batch spilled.
  const body = events.map((e) => `- [${e.priority}][${e.kind}] ${clipEvent(e.text, maxEventBytes)}`).join('\n');
  const frameLines = [header, '', ...(remainingLine ? [remainingLine] : []), '', footer];
  const frameOverhead = Buffer.byteLength(frameLines.join('\n'), 'utf8');
  const bodyBudget = Math.max(0, maxBytes - frameOverhead);
  const linkOnly = opts.overflowPath ? `[查看完整内容](document://${opts.overflowPath})` : '';
  if (linkOnly && bodyBudget < Buffer.byteLength(linkOnly, 'utf8')) {
    const compact = `${header}\n${linkOnly}`;
    return Buffer.byteLength(compact, 'utf8') <= maxBytes ? compact : linkOnly;
  }
  let compactBody = formatBudgetedExcerpt(body, bodyBudget, {
    overflowPath: opts.overflowPath ?? null,
    label: `本批 ${events.length} 条唤醒更新`,
  });
  // Clipping events can bring a spilled batch back under budget; the saved full copy must stay linked.
  if (linkOnly && !compactBody.includes(linkOnly)) {
    const allowed = bodyBudget - Buffer.byteLength(`\n\n${linkOnly}`, 'utf8');
    compactBody = `${formatBudgetedExcerpt(body, allowed, { label: `本批 ${events.length} 条唤醒更新` })}\n\n${linkOnly}`;
  }
  const assembled = [
    header,
    compactBody,
    ...(remainingLine ? [remainingLine] : []),
    '',
    footer,
  ].join('\n');
  if (Buffer.byteLength(assembled, 'utf8') <= maxBytes) return assembled;
  if (linkOnly) {
    const fallback = `${header}\n${formatBudgetedExcerpt(body, Math.max(0, maxBytes - Buffer.byteLength(`${header}\n`, 'utf8')), { overflowPath: opts.overflowPath })}`;
    if (Buffer.byteLength(fallback, 'utf8') <= maxBytes) return fallback;
  }
  return sliceUtf8Head(assembled, maxBytes);
}

/** One wake target (a coordinating conversation), resolved at flush time so it always reads live state. */
export interface WakeTarget {
  scope: WakeScope;
  title: string;
  /** The target's own last turn has an unknown outcome: nothing is delivered until a person clears it. */
  isSuspended(): boolean;
  /** Mid-turn, or the person just sent a message: keep queueing until `notifySessionIdle`. */
  isBusy(): boolean;
  /** Starts one system turn. A throw counts as `unknown_acceptance` unless it carries `status: 'not_accepted'`. */
  deliver(prompt: string, events: readonly WakeEvent[]): Promise<WakeDeliveryResult>;
  /** Saves an over-budget batch or event and returns its document path; absent: over-budget batches are refused. */
  persistOverflow?(content: string): Promise<string | null>;
  /** A batch may already be running (`unknown_acceptance`): the target pauses further system wakes (I4). */
  onUnknownOutcome?(reason: string): void;
  onFlushed?(result: WakeFlushResult): void;
  /** Budgets for a target without overflow storage, which clips its own events instead (default: the queue's). */
  maxBatchBytes?: number;
  maxEventBytes?: number;
}

/** Resolves a queue key to its target, or null when this resolver does not own the key. */
export type WakeTargetResolver = (key: string) => WakeTarget | null;

export interface SystemWakeQueueOptions {
  windowMs?: number;
  maxBatchBytes?: number;
  maxEventBytes?: number;
  /** Delays between automatic retries after the overflow document could not be saved (default 2s, 4s, 8s). */
  overflowBackoffMs?: readonly number[];
}

/**
 * The single system-turn wake queue (§5.2.1, U3). Keys name a wake target (a Workstream's
 * Orchestrator, a conversation coordinating a Swarm); producers on either platform enqueue under
 * the target's key and the registered resolvers describe how to deliver to it. At most one wake per
 * target is in flight; a busy target keeps events queued until it is idle; nothing is delivered while
 * the target's own outcome is unknown; a batch that may already be running is consumed and never
 * re-sent (I4).
 */
export class SystemWakeQueue {
  private readonly queues = new Map<string, QueueState>();
  private readonly resolvers = new Set<WakeTargetResolver>();
  private closed = false;

  constructor(private readonly opts: SystemWakeQueueOptions = {}) {}

  /** Registers how to reach some keys; returns the unregister function. */
  addResolver(resolve: WakeTargetResolver): () => void {
    this.resolvers.add(resolve);
    return () => { this.resolvers.delete(resolve); };
  }

  private target(key: string): WakeTarget | null {
    for (const resolve of this.resolvers) {
      try {
        const target = resolve(key);
        if (target) return target;
      } catch (error) {
        console.warn('[wake] target resolver failed:', error);
      }
    }
    return null;
  }

  private state(key: string): QueueState {
    let state = this.queues.get(key);
    if (!state) {
      state = { events: [], timer: null, inFlight: null, retryTimer: null, overflowFailures: 0 };
      this.queues.set(key, state);
    }
    return state;
  }

  enqueue(key: string, event: WakeEvent): boolean {
    if (this.closed) return false;
    const state = this.state(key);
    if (event.dedupeKey && [...state.events, ...(state.inFlight ?? [])].some((e) => e.dedupeKey === event.dedupeKey)) return false;
    state.events.push(event);
    this.schedule(key);
    return true;
  }

  pending(key: string): readonly WakeEvent[] {
    return [...(this.queues.get(key)?.events ?? [])];
  }

  isInFlight(key: string): boolean {
    return Boolean(this.queues.get(key)?.inFlight);
  }

  /** P0 flushes now; otherwise one window timer per target (not reset by later events). */
  private schedule(key: string): void {
    const state = this.state(key);
    if (this.closed || state.events.length === 0) return;
    if (state.events.some((e) => e.priority === 'P0')) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      void this.flush(key);
      return;
    }
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.flush(key);
    }, this.opts.windowMs ?? COORDINATOR_WAKE_WINDOW_MS);
  }

  /** The target became idle (or its unknown outcome was cleared): deliver what is waiting. */
  notifySessionIdle(key: string): void {
    const state = this.queues.get(key);
    if (this.closed || !state || state.events.length === 0 || state.inFlight || state.timer) return;
    void this.flush(key);
  }

  async flush(key: string): Promise<WakeFlushResult> {
    const target = this.target(key);
    const result = await this.flushOnce(key, target);
    try {
      target?.onFlushed?.(result);
    } catch (error) {
      console.warn('[wake] flush listener failed:', error);
    }
    return result;
  }

  private async flushOnce(key: string, target: WakeTarget | null): Promise<WakeFlushResult> {
    if (this.closed) return { status: 'closed' };
    const state = this.state(key);
    if (state.inFlight) return { status: 'in_flight' };
    state.events = state.events.filter((event) => {
      try {
        return !event.stale?.();
      } catch {
        return true;
      }
    });
    if (state.events.length === 0) return { status: 'empty' };
    // Nobody can be reached under this key right now (e.g. the conversation went away): keep waiting.
    if (!target) return { status: 'busy' };
    if (target.isSuspended()) return { status: 'suspended' };
    if (target.isBusy()) return { status: 'busy' };
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    const ordered = state.events
      .map((event, index) => ({ event, index }))
      .sort((a, b) => PRIORITY_ORDER[a.event.priority] - PRIORITY_ORDER[b.event.priority] || a.index - b.index)
      .map((entry) => entry.event);
    // Only what the prompt shows counts as handed over; the rest waits for the next wake.
    const batch = ordered.slice(0, MAX_WAKE_EVENTS);
    state.events = ordered.slice(MAX_WAKE_EVENTS);
    state.inFlight = batch;
    const { scope, title } = target;
    const maxBatchBytes = Math.max(256, target.maxBatchBytes ?? this.opts.maxBatchBytes ?? DEFAULT_WAKE_BATCH_MAX_BYTES);
    const maxEventBytes = Math.max(256, target.maxEventBytes ?? this.opts.maxEventBytes ?? DEFAULT_WAKE_EVENT_MAX_BYTES);
    const rawPrompt = buildRawWake(scope, title, batch, state.events.length, true, maxEventBytes);
    let overflowPath: string | null = null;
    let formattedEvents: readonly WakeEvent[] = batch;
    const batchOverBudget = Buffer.byteLength(rawPrompt, 'utf8') > maxBatchBytes;
    const hasOversizedEvent = batch.some((e) => Buffer.byteLength(e.text.trim(), 'utf8') > maxEventBytes);
    const persist = target.persistOverflow?.bind(target);
    if ((batchOverBudget || hasOversizedEvent) && !persist) {
      state.inFlight = null;
      state.events = [...batch, ...state.events];
      return { status: 'not_accepted', events: batch.length, reason: 'overflow_persist_unavailable' };
    }
    if (batchOverBudget) {
      overflowPath = await persist!(rawPrompt).catch(() => null);
      if (!overflowPath) return this.overflowPersistFailed(key, state, batch);
    } else if (hasOversizedEvent) {
      // Persist oversized individual wake events (e.g. long doc-comment / swarm-post / notice) so nothing is silently truncated.
      const nextEvents: WakeEvent[] = [];
      for (const ev of batch) {
        const flat = ev.text.trim();
        if (Buffer.byteLength(flat, 'utf8') <= maxEventBytes) {
          nextEvents.push(ev);
          continue;
        }
        const evPath = await persist!(`# Overflow Wake Event (${ev.kind})\n\n${flat}\n`).catch(() => null);
        if (!evPath) return this.overflowPersistFailed(key, state, batch);
        nextEvents.push({
          ...ev,
          text: formatBudgetedExcerpt(flat, maxEventBytes, { overflowPath: evPath, label: '单条唤醒内容' }),
        });
      }
      formattedEvents = nextEvents;
    }
    state.overflowFailures = 0;
    if (this.closed) {
      state.inFlight = null;
      return { status: 'closed' };
    }
    // Re-check after async overflow persistence: a person message or crash may have arrived meanwhile.
    if (target.isSuspended()) {
      state.inFlight = null;
      state.events = [...batch, ...state.events];
      return { status: 'suspended' };
    }
    if (target.isBusy()) {
      state.inFlight = null;
      state.events = [...batch, ...state.events];
      return { status: 'busy' };
    }
    const prompt = formatSystemWake(title, formattedEvents, state.events.length, { maxBytes: maxBatchBytes, maxEventBytes, overflowPath, scope });
    let delivery: WakeDeliveryResult;
    try {
      delivery = await target.deliver(prompt, batch);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      delivery = (error as { status?: unknown } | null)?.status === 'not_accepted'
        ? { status: 'not_accepted', reason }
        : { status: 'unknown_acceptance', reason };
    } finally {
      state.inFlight = null;
    }
    if (delivery.status === 'not_accepted') {
      // The provider never took it: keep the batch at the front for the next idle signal.
      state.events = [...batch, ...state.events];
      return { status: 'not_accepted', events: batch.length, reason: delivery.reason };
    }
    for (const event of batch) {
      try {
        event.consume?.();
      } catch (error) {
        console.warn('[wake] cursor commit failed:', error);
      }
    }
    if (delivery.status === 'unknown_acceptance' && !this.closed) {
      // It may already be running: consumed, never re-sent, and further system wakes pause (I4).
      try {
        target.onUnknownOutcome?.(delivery.reason);
      } catch (error) {
        console.warn('[wake] could not mark the target outcome unknown:', error);
      }
    }
    if (state.events.length > 0) this.schedule(key);
    return delivery.status === 'accepted'
      ? { status: 'accepted', events: batch.length }
      : { status: delivery.status, events: batch.length, reason: delivery.reason };
  }

  /**
   * Lossless guarantee (P1-08 / N-02): never deliver a truncated wake or consume a cursor when the
   * overflow document cannot be saved. The batch goes back to the front untouched and a bounded
   * backoff retries it; once the backoff is exhausted it waits for the next trigger.
   */
  private overflowPersistFailed(key: string, state: QueueState, batch: readonly WakeEvent[]): WakeFlushResult {
    state.inFlight = null;
    state.events = [...batch, ...state.events];
    state.overflowFailures += 1;
    const backoff = this.opts.overflowBackoffMs ?? DEFAULT_WAKE_OVERFLOW_BACKOFF_MS;
    const delay = backoff[state.overflowFailures - 1];
    const retryInMs = this.closed || delay === undefined ? null : Math.max(0, delay);
    if (retryInMs !== null) {
      if (state.retryTimer) clearTimeout(state.retryTimer);
      state.retryTimer = setTimeout(() => {
        state.retryTimer = null;
        void this.flush(key);
      }, retryInMs);
    }
    return {
      status: 'not_accepted', events: batch.length, reason: 'overflow_persist_failed',
      overflowRetry: { attempt: state.overflowFailures, retryInMs },
    };
  }

  /** Drops every queued wake of a target that is gone and cancels its timers. */
  forget(key: string): void {
    const state = this.queues.get(key);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    if (state.retryTimer) clearTimeout(state.retryTimer);
    this.queues.delete(key);
  }

  close(): void {
    this.closed = true;
    for (const state of this.queues.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      if (state.retryTimer) clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    this.queues.clear();
  }
}
