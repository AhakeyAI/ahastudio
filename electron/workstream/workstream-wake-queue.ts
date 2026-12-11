import { COORDINATOR_WAKE_WINDOW_MS } from '../swarm/swarm-coordinator.js';
import type { WorkstreamStore } from './workstream-store.js';

/**
 * Wake priorities (§5.2.1): P0 flushes at once (the person answered an AskUser card or dispatched a
 * document comment); P1 (sub-agent / listener messages, tasks entering review, nested Swarm
 * `@coordinator` posts) and P2 (low-priority automation digests) gather for the 2-second window.
 */
export type WorkstreamWakePriority = 'P0' | 'P1' | 'P2';

export const WORKSTREAM_WAKE_WINDOW_MS = COORDINATOR_WAKE_WINDOW_MS;
const PRIORITY_ORDER: Record<WorkstreamWakePriority, number> = { P0: 0, P1: 1, P2: 2 };
const MAX_WAKE_EVENTS = 40;
/** Default hard byte budget for a single coalesced wake batch delivered to the Orchestrator (§5.2.2). */
export const DEFAULT_WAKE_BATCH_MAX_BYTES = 16 * 1024;
/** Default per-event hard byte cap in a wake batch (§5.2.2: 4 KiB). */
export const DEFAULT_WAKE_EVENT_MAX_BYTES = 4 * 1024;

export interface WorkstreamWakeEvent {
  priority: WorkstreamWakePriority;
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

export interface WorkstreamWakeQueueDeps {
  store: Pick<WorkstreamStore, 'isWakeSuspended' | 'markAgentOutcomeUnknown' | 'getWorkstream'>;
  /** The Orchestrator is mid-turn, or the person just sent a message: keep queueing until `notifySessionIdle`. */
  isBusy: (workstreamId: string) => boolean;
  /** Starts one system turn on the Orchestrator conversation. A throw counts as `unknown_acceptance` unless it carries `status: 'not_accepted'`. */
  deliverWake: (workstreamId: string, prompt: string, events: readonly WorkstreamWakeEvent[]) => Promise<WakeDeliveryResult>;
  /** Persists an over-budget wake batch to `system/overflow/<timestamp>-<agentId>.md` and returns its space path (§5.2.2). */
  persistOverflow?: (input: { workstreamId: string; agentId: string; content: string }) => Promise<string | null>;
  onFlushed?: (workstreamId: string, result: WakeFlushResult) => void;
  windowMs?: number;
  maxBatchBytes?: number;
  maxEventBytes?: number;
  /** Delays between automatic retries after the overflow document could not be saved (default 2s, 4s, 8s). */
  overflowBackoffMs?: readonly number[];
}

interface QueueState {
  events: WorkstreamWakeEvent[];
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: WorkstreamWakeEvent[] | null;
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

/** Full uncompressed batch text (used when checking the 16 KiB budget and saving to `system/overflow/`). */
function buildRawWorkstreamWake(
  title: string,
  events: readonly WorkstreamWakeEvent[],
  remaining = 0,
  rawEvents = false,
  maxEventBytes = DEFAULT_WAKE_EVENT_MAX_BYTES,
): string {
  const safeTitle = Buffer.byteLength(title, 'utf8') > 120 ? `${sliceUtf8Head(title, 117).trimEnd()}…` : title;
  return [
    `[Workstream ${safeTitle} · system wake]`,
    ...events.map((e) => `- [${e.priority}][${e.kind}] ${rawEvents ? e.text.trim() : clipEvent(e.text, maxEventBytes)}`),
    ...(remaining > 0 ? [`- …另有 ${remaining} 条更新在排队，会在下一次唤醒送达。`] : []),
    '',
    'Act on what concerns you with the Workstream tools, then give the person a one-line status here.',
  ].join('\n');
}

/** The system-turn prompt for one batch, highest priority first, bounded by the 16 KiB hard budget (§5.2.2). */
export const MAX_WAKE_BATCH = MAX_WAKE_EVENTS;

export function formatWorkstreamWake(
  title: string,
  events: readonly WorkstreamWakeEvent[],
  remaining = 0,
  opts: { maxBytes?: number; maxEventBytes?: number; overflowPath?: string | null } = {},
): string {
  const maxBytes = Math.max(256, opts.maxBytes ?? DEFAULT_WAKE_BATCH_MAX_BYTES);
  const maxEventBytes = Math.max(256, opts.maxEventBytes ?? DEFAULT_WAKE_EVENT_MAX_BYTES);
  const full = buildRawWorkstreamWake(title, events, remaining, false, maxEventBytes);
  if (Buffer.byteLength(full, 'utf8') <= maxBytes && !opts.overflowPath) return full;

  const safeTitle = Buffer.byteLength(title, 'utf8') > 120 ? `${sliceUtf8Head(title, 117).trimEnd()}…` : title;
  const header = `[Workstream ${safeTitle} · system wake]`;
  const remainingLine = remaining > 0 ? `- …另有 ${remaining} 条更新在排队，会在下一次唤醒送达。` : '';
  const footer = 'Act on what concerns you with the Workstream tools, then give the person a one-line status here.';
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

/**
 * The single system-turn wake queue of each Workstream's Orchestrator (§5.2.1). At most one wake per
 * Workstream is in flight (single-flight); a busy Orchestrator keeps events queued until it is idle;
 * nothing is delivered while the Orchestrator's own outcome is unknown; and a batch that may already
 * be running (`unknown_acceptance`) is consumed and never re-sent (I4).
 */
export class WorkstreamWakeQueue {
  private readonly queues = new Map<string, QueueState>();
  private closed = false;

  constructor(private readonly deps: WorkstreamWakeQueueDeps) {}

  private state(workstreamId: string): QueueState {
    let state = this.queues.get(workstreamId);
    if (!state) {
      state = { events: [], timer: null, inFlight: null, retryTimer: null, overflowFailures: 0 };
      this.queues.set(workstreamId, state);
    }
    return state;
  }

  enqueue(workstreamId: string, event: WorkstreamWakeEvent): boolean {
    if (this.closed) return false;
    const state = this.state(workstreamId);
    if (event.dedupeKey && [...state.events, ...(state.inFlight ?? [])].some((e) => e.dedupeKey === event.dedupeKey)) return false;
    state.events.push(event);
    this.schedule(workstreamId);
    return true;
  }

  pending(workstreamId: string): readonly WorkstreamWakeEvent[] {
    return [...(this.queues.get(workstreamId)?.events ?? [])];
  }

  isInFlight(workstreamId: string): boolean {
    return Boolean(this.queues.get(workstreamId)?.inFlight);
  }

  /** P0 flushes now; otherwise one window timer per Workstream (not reset by later events). */
  private schedule(workstreamId: string): void {
    const state = this.state(workstreamId);
    if (this.closed || state.events.length === 0) return;
    if (state.events.some((e) => e.priority === 'P0')) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
      void this.flush(workstreamId);
      return;
    }
    if (state.timer) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.flush(workstreamId);
    }, this.deps.windowMs ?? WORKSTREAM_WAKE_WINDOW_MS);
  }

  /** The Orchestrator became idle (or its unknown outcome was cleared): deliver what is waiting. */
  notifySessionIdle(workstreamId: string): void {
    const state = this.queues.get(workstreamId);
    if (this.closed || !state || state.events.length === 0 || state.inFlight || state.timer) return;
    void this.flush(workstreamId);
  }

  async flush(workstreamId: string): Promise<WakeFlushResult> {
    const result = await this.flushOnce(workstreamId);
    try {
      this.deps.onFlushed?.(workstreamId, result);
    } catch (error) {
      console.warn('[workstream] wake listener failed:', error);
    }
    return result;
  }

  private async flushOnce(workstreamId: string): Promise<WakeFlushResult> {
    if (this.closed) return { status: 'closed' };
    const state = this.state(workstreamId);
    if (state.inFlight) return { status: 'in_flight' };
    state.events = state.events.filter((event) => {
      try {
        return !event.stale?.();
      } catch {
        return true;
      }
    });
    if (state.events.length === 0) return { status: 'empty' };
    // The Orchestrator's own last turn has an unknown outcome: no system turn until a person clears it.
    if (this.deps.store.isWakeSuspended(workstreamId)) return { status: 'suspended' };
    if (this.deps.isBusy(workstreamId)) return { status: 'busy' };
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
    const ws = this.deps.store.getWorkstream(workstreamId);
    const title = ws?.title ?? workstreamId;
    const maxBatchBytes = Math.max(256, this.deps.maxBatchBytes ?? DEFAULT_WAKE_BATCH_MAX_BYTES);
    const maxEventBytes = Math.max(256, this.deps.maxEventBytes ?? DEFAULT_WAKE_EVENT_MAX_BYTES);
    const rawPrompt = buildRawWorkstreamWake(title, batch, state.events.length, true, maxEventBytes);
    let overflowPath: string | null = null;
    let formattedEvents: readonly WorkstreamWakeEvent[] = batch;
    const batchOverBudget = Buffer.byteLength(rawPrompt, 'utf8') > maxBatchBytes;
    const hasOversizedEvent = batch.some((e) => Buffer.byteLength(e.text.trim(), 'utf8') > maxEventBytes);
    if (batchOverBudget) {
      if (!this.deps.persistOverflow) {
        state.inFlight = null;
        state.events = [...batch, ...state.events];
        return { status: 'not_accepted', events: batch.length, reason: 'overflow_persist_unavailable' };
      }
      overflowPath = await this.deps.persistOverflow({
        workstreamId,
        agentId: ws?.orchestratorAgentId ?? 'orchestrator',
        content: rawPrompt,
      }).catch(() => null);
      if (!overflowPath) return this.overflowPersistFailed(workstreamId, state, batch);
    } else if (hasOversizedEvent) {
      if (!this.deps.persistOverflow) {
        state.inFlight = null;
        state.events = [...batch, ...state.events];
        return { status: 'not_accepted', events: batch.length, reason: 'overflow_persist_unavailable' };
      }
      // Persist oversized individual wake events (e.g. long doc-comment / swarm-post / notice) so nothing is silently truncated.
      const nextEvents: WorkstreamWakeEvent[] = [];
      for (const ev of batch) {
        const flat = ev.text.trim();
        if (Buffer.byteLength(flat, 'utf8') <= maxEventBytes) {
          nextEvents.push(ev);
          continue;
        }
        const evPath = await this.deps.persistOverflow({
          workstreamId,
          agentId: ws?.orchestratorAgentId ?? 'orchestrator',
          content: `# Overflow Wake Event (${ev.kind})\n\n${flat}\n`,
        }).catch(() => null);
        if (!evPath) return this.overflowPersistFailed(workstreamId, state, batch);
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
    if (this.deps.store.isWakeSuspended(workstreamId)) {
      state.inFlight = null;
      state.events = [...batch, ...state.events];
      return { status: 'suspended' };
    }
    if (this.deps.isBusy(workstreamId)) {
      state.inFlight = null;
      state.events = [...batch, ...state.events];
      return { status: 'busy' };
    }
    const prompt = formatWorkstreamWake(title, formattedEvents, state.events.length, { maxBytes: maxBatchBytes, maxEventBytes, overflowPath });
    let delivery: WakeDeliveryResult;
    try {
      delivery = await this.deps.deliverWake(workstreamId, prompt, batch);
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
        console.warn('[workstream] wake cursor commit failed:', error);
      }
    }
    if (delivery.status === 'unknown_acceptance' && !this.closed) {
      // It may already be running: consumed, never re-sent, and further system wakes pause (I4).
      const orchestratorId = this.deps.store.getWorkstream(workstreamId)?.orchestratorAgentId;
      if (orchestratorId) {
        try {
          this.deps.store.markAgentOutcomeUnknown(workstreamId, orchestratorId, `系统唤醒投递结果未知：${delivery.reason}`);
        } catch (error) {
          console.warn('[workstream] could not mark the Orchestrator outcome unknown:', error);
        }
      }
    }
    if (state.events.length > 0) this.schedule(workstreamId);
    return delivery.status === 'accepted'
      ? { status: 'accepted', events: batch.length }
      : { status: delivery.status, events: batch.length, reason: delivery.reason };
  }

  /**
   * Lossless guarantee (P1-08 / N-02): never deliver a truncated wake or consume a cursor when the
   * overflow document cannot be saved. The batch goes back to the front untouched and a bounded
   * backoff retries it; once the backoff is exhausted it waits for the next trigger.
   */
  private overflowPersistFailed(workstreamId: string, state: QueueState, batch: readonly WorkstreamWakeEvent[]): WakeFlushResult {
    state.inFlight = null;
    state.events = [...batch, ...state.events];
    state.overflowFailures += 1;
    const backoff = this.deps.overflowBackoffMs ?? DEFAULT_WAKE_OVERFLOW_BACKOFF_MS;
    const delay = backoff[state.overflowFailures - 1];
    const retryInMs = this.closed || delay === undefined ? null : Math.max(0, delay);
    if (retryInMs !== null) {
      if (state.retryTimer) clearTimeout(state.retryTimer);
      state.retryTimer = setTimeout(() => {
        state.retryTimer = null;
        void this.flush(workstreamId);
      }, retryInMs);
    }
    return {
      status: 'not_accepted', events: batch.length, reason: 'overflow_persist_failed',
      overflowRetry: { attempt: state.overflowFailures, retryInMs },
    };
  }

  /** Drops every queued wake of a deleted Workstream and cancels its timers. */
  forget(workstreamId: string): void {
    const state = this.queues.get(workstreamId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    if (state.retryTimer) clearTimeout(state.retryTimer);
    this.queues.delete(workstreamId);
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
