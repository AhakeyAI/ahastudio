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
const MAX_EVENT_CHARS = 4_000;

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
  | { status: WakeDeliveryResult['status']; events: number; reason?: string };

export interface WorkstreamWakeQueueDeps {
  store: Pick<WorkstreamStore, 'isWakeSuspended' | 'markAgentOutcomeUnknown' | 'getWorkstream'>;
  /** The Orchestrator is mid-turn, or the person just sent a message: keep queueing until `notifySessionIdle`. */
  isBusy: (workstreamId: string) => boolean;
  /** Starts one system turn on the Orchestrator conversation. A throw counts as `unknown_acceptance` unless it carries `status: 'not_accepted'`. */
  deliverWake: (workstreamId: string, prompt: string, events: readonly WorkstreamWakeEvent[]) => Promise<WakeDeliveryResult>;
  onFlushed?: (workstreamId: string, result: WakeFlushResult) => void;
  windowMs?: number;
}

interface QueueState {
  events: WorkstreamWakeEvent[];
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: WorkstreamWakeEvent[] | null;
}

function clip(text: string): string {
  const flat = text.trim();
  return flat.length > MAX_EVENT_CHARS ? `${flat.slice(0, MAX_EVENT_CHARS)}…` : flat;
}

/** The system-turn prompt for one batch, highest priority first. */
export const MAX_WAKE_BATCH = MAX_WAKE_EVENTS;

export function formatWorkstreamWake(title: string, events: readonly WorkstreamWakeEvent[], remaining = 0): string {
  return [
    `[Workstream ${title} · system wake]`,
    ...events.map((e) => `- [${e.priority}][${e.kind}] ${clip(e.text)}`),
    ...(remaining > 0 ? [`- …另有 ${remaining} 条更新在排队，会在下一次唤醒送达。`] : []),
    '',
    'Act on what concerns you with the Workstream tools, then give the person a one-line status here.',
  ].join('\n');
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
      state = { events: [], timer: null, inFlight: null };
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
    const ordered = state.events
      .map((event, index) => ({ event, index }))
      .sort((a, b) => PRIORITY_ORDER[a.event.priority] - PRIORITY_ORDER[b.event.priority] || a.index - b.index)
      .map((entry) => entry.event);
    // Only what the prompt shows counts as handed over; the rest waits for the next wake.
    const batch = ordered.slice(0, MAX_WAKE_EVENTS);
    state.events = ordered.slice(MAX_WAKE_EVENTS);
    state.inFlight = batch;
    const title = this.deps.store.getWorkstream(workstreamId)?.title ?? workstreamId;
    let delivery: WakeDeliveryResult;
    try {
      delivery = await this.deps.deliverWake(workstreamId, formatWorkstreamWake(title, batch, state.events.length), batch);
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

  close(): void {
    this.closed = true;
    for (const state of this.queues.values()) {
      if (state.timer) clearTimeout(state.timer);
      state.timer = null;
    }
    this.queues.clear();
  }
}
