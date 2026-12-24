import { createHash, randomUUID } from 'node:crypto';

/**
 * The one system-turn wake queue for every coordinating conversation (U3): Workstream Orchestrators
 * and plain conversations that coordinate a Swarm. One queue per wake target (a conversation), at
 * most one wake in flight per target, a 2-second aggregation window, hard byte budgets with lossless
 * overflow, and I4: a batch that may already be running is consumed and never re-sent.
 */

/**
 * Wake priorities: P0 flushes at once (the person answered an AskUser card or dispatched a
 * document comment); P1 (sub-agent / listener messages, tasks entering review, Swarm `@coordinator`
 * posts) and P2 (low-priority automation digests) gather for the 2-second window.
 */
export type WakePriority = 'P0' | 'P1' | 'P2';

/** Posts and events that arrive within this window are delivered as one system turn. */
export const COORDINATOR_WAKE_WINDOW_MS = 2_000;
const PRIORITY_ORDER: Record<WakePriority, number> = { P0: 0, P1: 1, P2: 2 };
const MAX_WAKE_EVENTS = 40;
/** Default hard byte budget for a single coalesced wake batch delivered to a coordinator (16 KiB). */
export const DEFAULT_WAKE_BATCH_MAX_BYTES = 16 * 1024;
/** Default per-event hard byte cap in a wake batch (4 KiB). */
export const DEFAULT_WAKE_EVENT_MAX_BYTES = 4 * 1024;

export interface WakeEvent {
  /** Durable identity of the wake (assigned at enqueue; kept across a restart). */
  id?: string;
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
  /**
   * While true the event stays queued (and journaled) because a related one is expected right behind it.
   * Not kept across a restart: a restored event is delivered at once.
   */
  held?: () => boolean;
}

export type WakeDeliveryResult =
  | { status: 'accepted' }
  | { status: 'not_accepted' | 'unknown_acceptance'; reason: string };

export type WakeFlushResult =
  | { status: 'empty' | 'closed' | 'in_flight' | 'suspended' | 'busy' }
  | { status: WakeDeliveryResult['status']; events: number; reason?: string; overflowRetry?: WakeOverflowRetry; deliveryRetry?: WakeDeliveryRetry };

/** Present when the overflow document could not be saved: the batch stays queued and a retry is (or is no longer) scheduled. */
export interface WakeOverflowRetry {
  /** Consecutive overflow persistence failures since the last success (1-based). */
  attempt: number;
  /** Delay until the automatic retry, or null once the bounded backoff is exhausted. */
  retryInMs: number | null;
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Stable overflow key for one event: its durable id (kept across a restart), else its text. */
export function wakeEventOverflowKey(event: WakeEvent): string {
  return `event:${event.id ?? `text-${sha256(event.text.trim())}`}`;
}

/** Stable overflow key for a batch: the ids of its events in delivery order. */
export function wakeBatchOverflowKey(batch: readonly WakeEvent[]): string {
  return `batch:${sha256(batch.map((event) => event.id ?? `text-${sha256(event.text.trim())}`).join('\n'))}`;
}

/** Present when the target refused the batch (`not_accepted`, or it could not be prepared): it stays queued and is retried. */
export type WakeDeliveryRetry = WakeOverflowRetry;

/** Target readiness before a delivery (e.g. a stopped Orchestrator resumed onto its own conversation). */
export type WakePrepareResult = { ready: true } | { ready: false; reason: string };

/** Bounded backoff for failed overflow persistence; after the last delay the queue waits for the next trigger. */
export const DEFAULT_WAKE_OVERFLOW_BACKOFF_MS: readonly number[] = [2_000, 4_000, 8_000];

/** How long one `target.deliver` may stay unanswered before it is settled as an unknown outcome. */
export const DEFAULT_WAKE_DELIVER_TIMEOUT_MS = 90_000;

/**
 * Bounded backoff after the target refused a batch (`not_accepted`, not ready, journal unavailable). Without it
 * a refused batch would wait for an idle signal or a new event that may never come (e.g. the last report).
 */
export const DEFAULT_WAKE_DELIVERY_BACKOFF_MS: readonly number[] = [5_000, 30_000, 120_000, 600_000];

/** Safety net for held events: how often they are checked when nobody calls `recheck`. */
export const DEFAULT_WAKE_HOLD_RECHECK_MS = 5_000;

/** How long `target.prepare` (resuming a stopped conversation) may take before the batch is retried later. */
export const DEFAULT_WAKE_PREPARE_TIMEOUT_MS = 5 * 60_000;

/** A wake batch in flight for longer than the stall limit (reported once per level). */
export interface WakeInFlightStall {
  key: string;
  ageMs: number;
  /** In flight for at least twice the limit. */
  escalated: boolean;
}

interface QueueState {
  events: WakeEvent[];
  timer: ReturnType<typeof setTimeout> | null;
  /** Re-checks held events; apart from `timer`, so a new event still gets the normal window. */
  holdTimer: ReturnType<typeof setTimeout> | null;
  inFlight: WakeEvent[] | null;
  /** When the batch in flight was taken off the queue (stall sweep). */
  inFlightAt: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  overflowFailures: number;
  /** Consecutive refused deliveries since the last handed-over batch. */
  deliveryFailures: number;
  /** An idle signal arrived while a delivery was in flight (its turn may have ended before the outcome was recorded). */
  idleDuringDelivery: boolean;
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
 * while guaranteeing the final UTF-8 byte length stays within `maxBytes`.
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
  // Read back by `WAKE_FOOTER_RE` in src/lib/workstream-ui-model.ts.
  return `Act on what concerns you with the ${scope} tools, then tell the person only what is new to them: the result and what it means. If nothing is new, end the turn without a message.`;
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

/** The system-turn prompt for one batch, highest priority first, bounded by the 16 KiB hard budget. */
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
  /**
   * Makes the target ready for a turn before anything is claimed (e.g. resumes a stopped conversation).
   * Runs outside the delivery timeout, bounded by `prepareTimeoutMs`; `signal` aborts when the queue
   * stops waiting. Not ready: nothing was sent, the batch stays queued and is retried with backoff.
   */
  prepare?(signal: AbortSignal): Promise<WakePrepareResult>;
  /** Starts one system turn. A throw counts as `unknown_acceptance` unless it carries `status: 'not_accepted'`. */
  deliver(prompt: string, events: readonly WakeEvent[]): Promise<WakeDeliveryResult>;
  /**
   * Saves an over-budget batch or event and returns its document path; absent: over-budget batches are refused.
   * `key` is stable for the same wake events across retries and restarts: a target that derives the path
   * from it rewrites one document instead of leaving a new one behind on every attempt.
   */
  persistOverflow?(content: string, opts?: { key: string }): Promise<string | null>;
  /** A batch may already be running (`unknown_acceptance`): the target pauses further system wakes (I4). */
  onUnknownOutcome?(reason: string): void;
  onFlushed?(result: WakeFlushResult): void;
  /** The target conversation's current generation (process / provider thread), recorded with each delivery. */
  generation?(): string | null;
  /** Budgets for a target without overflow storage, which clips its own events instead (default: the queue's). */
  maxBatchBytes?: number;
  maxEventBytes?: number;
}

/**
 * Durable record of the queue (P4, `system_wakes` in runtime.db). `record` / `confirm` / `drop` stage
 * into the producer's current runtime batch (same transaction as the change that caused the wake);
 * `claim` commits before the target is called and `settle` commits what the target answered, so a
 * crash in between is classified as an unknown outcome, never as "not sent".
 */
export interface WakeJournal {
  record(key: string, event: WakeEvent): void;
  claim(input: { key: string; deliveryId: string; ids: string[]; generation: string | null; leaseMs: number }): Promise<void>;
  settle(input: { deliveryId: string; outcome: 'accepted' | 'not_accepted' | 'unknown'; reason?: string | null }): Promise<void>;
  /** The turns the accepted wakes started have ended (the target is idle again). */
  confirm(key: string): void;
  drop(input: { key?: string; ids?: string[]; reason: string }): void;
}

/** A persisted wake to put back into the queue after a restart (no callbacks survive; revivers may add them). */
export interface StoredWake {
  id: string;
  queueKey: string;
  priority: WakePriority;
  kind: WakeEvent['kind'];
  text: string;
  dedupeKey: string | null;
}

/** Re-attaches callbacks to a restored wake, or returns null to drop it (e.g. its source is gone). */
export type WakeReviver = (key: string, event: WakeEvent) => WakeEvent | null | undefined;

/** How long a claimed batch may stay unanswered before recovery treats it as possibly taken. */
export const WAKE_CLAIM_LEASE_MS = 10 * 60 * 1000;

/** Resolves a queue key to its target, or null when this resolver does not own the key. */
export type WakeTargetResolver = (key: string) => WakeTarget | null;

export interface SystemWakeQueueOptions {
  windowMs?: number;
  maxBatchBytes?: number;
  maxEventBytes?: number;
  /** Delays between automatic retries after the overflow document could not be saved (default 2s, 4s, 8s). */
  overflowBackoffMs?: readonly number[];
  /** Delays between automatic retries after the target refused a batch (default 5s, 30s, 2min, 10min). */
  deliveryBackoffMs?: readonly number[];
  /** Bound on `target.prepare` (default 5 min; 0 = none). */
  prepareTimeoutMs?: number;
  journal?: WakeJournal;
  /** Host-side bound on one `target.deliver` (default 90s; 0 = none). A timeout settles as `unknown_acceptance`. */
  deliverTimeoutMs?: number;
  /** Interval of the held-event safety check (default 5s). */
  holdRecheckMs?: number;
  now?: () => number;
}

/**
 * The single system-turn wake queue (docs/architecture.md). Keys name a wake target (a Workstream's
 * Orchestrator, a conversation coordinating a Swarm); producers on either platform enqueue under
 * the target's key and the registered resolvers describe how to deliver to it. At most one wake per
 * target is in flight; a busy target keeps events queued until it is idle; nothing is delivered while
 * the target's own outcome is unknown; a batch that may already be running is consumed and never
 * re-sent (I4).
 */
export class SystemWakeQueue {
  private readonly queues = new Map<string, QueueState>();
  private readonly resolvers = new Set<WakeTargetResolver>();
  private readonly revivers = new Set<WakeReviver>();
  /** In-flight batches already reported by `sweepInFlight` (`key@inFlightAt` -> level). */
  private readonly inFlightMarks = new Map<string, 'warned' | 'escalated'>();
  private closed = false;
  private journal: WakeJournal | null;

  constructor(private readonly opts: SystemWakeQueueOptions = {}) {
    this.journal = opts.journal ?? null;
  }

  /** Persists every later enqueue, claim and outcome (the desktop attaches runtime.db once it is open). */
  attachJournal(journal: WakeJournal | null): void {
    this.journal = journal;
  }

  addReviver(revive: WakeReviver): () => void {
    this.revivers.add(revive);
    return () => { this.revivers.delete(revive); };
  }

  private journalCall(label: string, fn: (journal: WakeJournal) => void): void {
    if (!this.journal) return;
    try {
      fn(this.journal);
    } catch (error) {
      console.warn(`[wake] journal ${label} failed:`, error);
    }
  }

  /**
   * Puts wakes that were persisted but never handed to a target back into the queue (after a restart).
   * They are not recorded again; a reviver may re-attach callbacks or drop a wake whose source is gone.
   */
  restore(wakes: readonly StoredWake[]): number {
    if (this.closed) return 0;
    let restored = 0;
    const touched = new Set<string>();
    for (const wake of wakes) {
      let event: WakeEvent | null = { id: wake.id, priority: wake.priority, kind: wake.kind, text: wake.text,
        ...(wake.dedupeKey ? { dedupeKey: wake.dedupeKey } : {}) };
      for (const revive of this.revivers) {
        if (!event) break;
        try {
          const next: WakeEvent | null | undefined = revive(wake.queueKey, event);
          if (next !== undefined) event = next;
        } catch (error) {
          console.warn('[wake] reviver failed:', error);
        }
      }
      if (!event) {
        this.journalCall('drop', (j) => j.drop({ ids: [wake.id], reason: 'source_gone' }));
        continue;
      }
      const restoredEvent = event;
      const state = this.state(wake.queueKey);
      if (restoredEvent.dedupeKey && [...state.events, ...(state.inFlight ?? [])].some((e) => e.dedupeKey === restoredEvent.dedupeKey)) continue;
      state.events.push(restoredEvent);
      touched.add(wake.queueKey);
      restored += 1;
    }
    for (const key of touched) this.schedule(key);
    return restored;
  }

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
      state = { events: [], timer: null, holdTimer: null, inFlight: null, inFlightAt: 0, retryTimer: null, overflowFailures: 0, deliveryFailures: 0, idleDuringDelivery: false };
      this.queues.set(key, state);
    }
    return state;
  }

  enqueue(key: string, event: WakeEvent): boolean {
    if (this.closed) return false;
    const state = this.state(key);
    if (event.dedupeKey && [...state.events, ...(state.inFlight ?? [])].some((e) => e.dedupeKey === event.dedupeKey)) return false;
    event.id ??= randomUUID();
    state.events.push(event);
    this.journalCall('record', (j) => j.record(key, event));
    this.schedule(key);
    return true;
  }

  pending(key: string): readonly WakeEvent[] {
    return [...(this.queues.get(key)?.events ?? [])];
  }

  isInFlight(key: string): boolean {
    return Boolean(this.queues.get(key)?.inFlight);
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /**
   * Observability only: batches in flight for at least `limitMs` (overflow saving, the journal claim or
   * the delivery itself has not returned). Each is reported once, and once more at twice the limit,
   * with a diagnostic log line. Nothing is cancelled or re-sent here.
   */
  sweepInFlight(limitMs: number): WakeInFlightStall[] {
    const found: WakeInFlightStall[] = [];
    const live = new Set<string>();
    const now = this.now();
    for (const [key, state] of this.queues) {
      if (!state.inFlight) continue;
      const mark = `${key}@${state.inFlightAt}`;
      live.add(mark);
      const ageMs = now - state.inFlightAt;
      if (!(limitMs > 0) || ageMs < limitMs) continue;
      const level = ageMs >= 2 * limitMs ? 'escalated' : 'warned';
      const previous = this.inFlightMarks.get(mark);
      if (previous === 'escalated' || previous === level) continue;
      this.inFlightMarks.set(mark, level);
      console.warn(`[wake] delivery to ${key} has been in flight for ${Math.round(ageMs / 1000)}s (${state.inFlight.length} event(s))${level === 'escalated' ? ', over twice the stall limit' : ''}`);
      found.push({ key, ageMs, escalated: level === 'escalated' });
    }
    for (const mark of this.inFlightMarks.keys()) if (!live.has(mark)) this.inFlightMarks.delete(mark);
    return found;
  }

  /**
   * Calls the target with a host-side bound. A delivery that does not return in time may already have
   * started the turn, so it is `unknown_acceptance` (same as a crash between claim and settle); its
   * late answer is ignored and nothing is re-sent.
   */
  private deliverBounded(key: string, target: WakeTarget, prompt: string, batch: readonly WakeEvent[]): Promise<WakeDeliveryResult> {
    const started = target.deliver(prompt, batch);
    const timeoutMs = this.opts.deliverTimeoutMs ?? DEFAULT_WAKE_DELIVER_TIMEOUT_MS;
    if (!(timeoutMs > 0)) return started;
    return new Promise<WakeDeliveryResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        console.warn(`[wake] delivery to ${key} timed out after ${timeoutMs}ms; settled as unknown, not re-sent`);
        resolve({ status: 'unknown_acceptance', reason: `wake_deliver_timeout: the target did not answer within ${Math.round(timeoutMs / 1000)}s` });
      }, timeoutMs);
      timer.unref?.();
      // A late answer (or failure) after the timeout is ignored: settling twice is a no-op.
      started.then((result) => { clearTimeout(timer); resolve(result); }, (error) => { clearTimeout(timer); reject(error); });
    });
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

  /** What held an event back may be over: gives the queue the normal window, then delivers what is no longer held. */
  recheck(key: string): void {
    if (!this.closed && this.queues.get(key)?.events.length) this.schedule(key);
  }

  private isHeld(event: WakeEvent): boolean {
    try {
      return event.held?.() ?? false;
    } catch (error) {
      console.warn('[wake] hold check failed:', error);
      return false;
    }
  }

  private armHoldTimer(key: string, state: QueueState): void {
    if (state.holdTimer) return;
    state.holdTimer = setTimeout(() => {
      state.holdTimer = null;
      void this.flush(key);
    }, this.opts.holdRecheckMs ?? DEFAULT_WAKE_HOLD_RECHECK_MS);
    state.holdTimer.unref?.();
  }

  /** The target became idle (or its unknown outcome was cleared): deliver what is waiting. */
  notifySessionIdle(key: string): void {
    if (!this.closed && this.journal) {
      const target = this.target(key);
      if (target && !target.isBusy()) {
        this.journalCall('confirm', (j) => j.confirm(key));
        // Remembered until the next delivery starts: an outcome recorded after this signal still confirms.
        const live = this.queues.get(key);
        if (live) live.idleDuringDelivery = true;
      }
    }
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
    const stale: string[] = [];
    state.events = state.events.filter((event) => {
      try {
        if (!event.stale?.()) return true;
        if (event.id) stale.push(event.id);
        return false;
      } catch {
        return true;
      }
    });
    if (stale.length) this.journalCall('drop', (j) => j.drop({ ids: stale, reason: 'stale' }));
    if (state.events.length === 0) return { status: 'empty' };
    // Nobody can be reached under this key right now (e.g. the conversation went away): keep waiting.
    if (!target) return { status: 'busy' };
    if (target.isSuspended()) return { status: 'suspended' };
    if (target.isBusy()) return { status: 'busy' };
    if (state.timer) clearTimeout(state.timer);
    state.timer = null;
    if (state.retryTimer) clearTimeout(state.retryTimer);
    state.retryTimer = null;
    const held = state.events.filter((event) => this.isHeld(event));
    if (state.holdTimer) clearTimeout(state.holdTimer);
    state.holdTimer = null;
    if (held.length) this.armHoldTimer(key, state);
    if (held.length === state.events.length) return { status: 'empty' };
    const ordered = state.events
      .filter((event) => !held.includes(event))
      .map((event, index) => ({ event, index }))
      .sort((a, b) => PRIORITY_ORDER[a.event.priority] - PRIORITY_ORDER[b.event.priority] || a.index - b.index)
      .map((entry) => entry.event);
    // Only what the prompt shows counts as handed over; the rest waits for the next wake.
    const batch = ordered.slice(0, MAX_WAKE_EVENTS);
    const overflowed = ordered.slice(MAX_WAKE_EVENTS);
    // Held ones are not announced as "queued for the next wake": they may still turn stale.
    const remaining = overflowed.length;
    state.events = [...overflowed, ...held];
    state.inFlight = batch;
    state.inFlightAt = this.now();
    const { scope, title } = target;
    const maxBatchBytes = Math.max(256, target.maxBatchBytes ?? this.opts.maxBatchBytes ?? DEFAULT_WAKE_BATCH_MAX_BYTES);
    const maxEventBytes = Math.max(256, target.maxEventBytes ?? this.opts.maxEventBytes ?? DEFAULT_WAKE_EVENT_MAX_BYTES);
    const rawPrompt = buildRawWake(scope, title, batch, remaining, true, maxEventBytes);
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
    // Every overflow write is preceded by a fresh check of the target: one that turned busy (or was
    // suspended or closed) while an earlier document was saved gets no further writes for this attempt.
    const requeueIfBlocked = (): WakeFlushResult | null => {
      const status = this.closed ? 'closed' : target.isSuspended() ? 'suspended' : target.isBusy() ? 'busy' : null;
      if (!status) return null;
      state.inFlight = null;
      if (status !== 'closed') state.events = [...batch, ...state.events];
      return { status };
    };
    if (batchOverBudget) {
      overflowPath = await persist!(rawPrompt, { key: wakeBatchOverflowKey(batch) }).catch(() => null);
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
        const blocked = requeueIfBlocked();
        if (blocked) return blocked;
        const evPath = await persist!(`# Overflow Wake Event (${ev.kind})\n\n${flat}\n`, { key: wakeEventOverflowKey(ev) }).catch(() => null);
        if (!evPath) return this.overflowPersistFailed(key, state, batch);
        nextEvents.push({
          ...ev,
          text: formatBudgetedExcerpt(flat, maxEventBytes, { overflowPath: evPath, label: '单条唤醒内容' }),
        });
      }
      formattedEvents = nextEvents;
    }
    state.overflowFailures = 0;
    if (target.prepare) {
      const blocked = requeueIfBlocked();
      if (blocked) return blocked;
      const ready = await this.prepareBounded(key, target);
      if (!ready.ready) {
        if (this.closed) {
          state.inFlight = null;
          return { status: 'closed' };
        }
        return this.deliveryRefused(key, state, batch, ready.reason);
      }
    }
    if (this.closed) {
      state.inFlight = null;
      return { status: 'closed' };
    }
    // Re-check after async overflow persistence and preparation: a person message or crash may have arrived meanwhile.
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
    const prompt = formatSystemWake(title, formattedEvents, remaining, { maxBytes: maxBatchBytes, maxEventBytes, overflowPath, scope });
    const deliveryId = randomUUID();
    const journal = this.journal;
    if (journal) {
      // Durable before the target is called: from here a crash means "maybe taken", never "not sent".
      try {
        let generation: string | null = null;
        try { generation = target.generation?.() ?? null; } catch { generation = null; }
        await journal.claim({ key, deliveryId, ids: batch.flatMap((e) => (e.id ? [e.id] : [])), generation, leaseMs: WAKE_CLAIM_LEASE_MS });
      } catch (error) {
        return this.deliveryRefused(key, state, batch, `wake_journal_unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let delivery: WakeDeliveryResult;
    state.idleDuringDelivery = false;
    try {
      delivery = await this.deliverBounded(key, target, prompt, batch);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      delivery = (error as { status?: unknown } | null)?.status === 'not_accepted'
        ? { status: 'not_accepted', reason }
        : { status: 'unknown_acceptance', reason };
    }
    if (delivery.status === 'not_accepted') {
      // The provider never took it: keep the batch at the front for the next idle signal. The batch
      // stays in flight until its rows are queued again, so no second claim races the first one.
      if (journal) {
        await journal.settle({ deliveryId, outcome: 'not_accepted', reason: delivery.reason })
          .catch((error) => console.warn('[wake] journal settle failed:', error));
      }
      return this.deliveryRefused(key, state, batch, delivery.reason);
    }
    state.inFlight = null;
    state.deliveryFailures = 0;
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
    // The cursor commits and the I4 flag above share one runtime batch with this outcome.
    if (journal) {
      await journal.settle({ deliveryId, outcome: delivery.status === 'accepted' ? 'accepted' : 'unknown',
        reason: delivery.status === 'accepted' ? null : delivery.reason }).catch((error) => console.warn('[wake] journal settle failed:', error));
      // The turn may have ended before the outcome was recorded: its idle signal then confirmed nothing.
      let idle = state.idleDuringDelivery;
      try { idle ||= !target.isBusy(); } catch { /* keep the recorded signal */ }
      state.idleDuringDelivery = false;
      if (delivery.status === 'accepted' && idle && !this.closed) this.journalCall('confirm', (j) => j.confirm(key));
    }
    if (state.events.length > 0) this.schedule(key);
    return delivery.status === 'accepted'
      ? { status: 'accepted', events: batch.length }
      : { status: delivery.status, events: batch.length, reason: delivery.reason };
  }

  /** Runs `target.prepare` with its own bound; a timeout aborts it and counts as not ready (nothing was sent). */
  private async prepareBounded(key: string, target: WakeTarget): Promise<WakePrepareResult> {
    const controller = new AbortController();
    const timeoutMs = this.opts.prepareTimeoutMs ?? DEFAULT_WAKE_PREPARE_TIMEOUT_MS;
    const pending = target.prepare!(controller.signal).catch((error: unknown): WakePrepareResult => (
      { ready: false, reason: error instanceof Error ? error.message : String(error) }));
    if (!(timeoutMs > 0)) return pending;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([pending, new Promise<WakePrepareResult>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[wake] preparing ${key} did not finish within ${timeoutMs}ms; the batch stays queued`);
          controller.abort();
          resolve({ ready: false, reason: `wake_prepare_timeout: the target was not ready within ${Math.round(timeoutMs / 1000)}s` });
        }, timeoutMs);
        timer.unref?.();
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The target never took the batch: it goes back to the front untouched and a bounded backoff retries
   * it, so a refusal never waits for an idle signal or event that may not come. Once the backoff is
   * spent it waits for the next trigger.
   */
  private deliveryRefused(key: string, state: QueueState, batch: readonly WakeEvent[], reason: string): WakeFlushResult {
    state.inFlight = null;
    state.events = [...batch, ...state.events];
    state.deliveryFailures += 1;
    const backoff = this.opts.deliveryBackoffMs ?? DEFAULT_WAKE_DELIVERY_BACKOFF_MS;
    const delay = backoff[state.deliveryFailures - 1];
    const retryInMs = this.closed || delay === undefined ? null : Math.max(0, delay);
    if (retryInMs !== null) {
      if (state.retryTimer) clearTimeout(state.retryTimer);
      state.retryTimer = setTimeout(() => {
        state.retryTimer = null;
        void this.flush(key);
      }, retryInMs);
      state.retryTimer.unref?.();
    }
    return { status: 'not_accepted', events: batch.length, reason, deliveryRetry: { attempt: state.deliveryFailures, retryInMs } };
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

  /**
   * Drops every queued wake of a target and cancels its timers. With a `reason` (the target is really
   * gone) the persisted wakes are dropped too; without one (shutdown) they stay for the next start.
   */
  forget(key: string, reason?: string): void {
    if (reason) this.journalCall('drop', (j) => j.drop({ key, reason }));
    const state = this.queues.get(key);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    if (state.holdTimer) clearTimeout(state.holdTimer);
    if (state.retryTimer) clearTimeout(state.retryTimer);
    this.queues.delete(key);
  }

  close(): void {
    this.closed = true;
    for (const state of this.queues.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      if (state.holdTimer) clearTimeout(state.holdTimer);
      state.holdTimer = null;
      if (state.retryTimer) clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    this.queues.clear();
  }
}
