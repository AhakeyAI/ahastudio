import {
  COORDINATOR_WAKE_WINDOW_MS,
  formatSystemWake,
  SystemWakeQueue,
  type SystemWakeQueueOptions,
  type WakeDeliveryResult,
  type WakeEvent,
  type WakeFlushResult,
  type WakePrepareResult,
  type WakePriority,
  type WakeTarget,
} from '../agent-runtime/wake-queue.js';
import type { WorkstreamStore } from './workstream-store.js';

/**
 * Workstream view of the shared system-turn wake queue (`agent-runtime/wake-queue.ts`, U3). A
 * Workstream's Orchestrator is the wake target keyed by its `workstreamId`; plain conversations that
 * coordinate a Swarm use their own keys on the same queue, so no two producers race one conversation.
 */
export {
  DEFAULT_WAKE_BATCH_MAX_BYTES,
  DEFAULT_WAKE_EVENT_MAX_BYTES,
  DEFAULT_WAKE_OVERFLOW_BACKOFF_MS,
  formatBudgetedExcerpt,
  MAX_WAKE_BATCH,
  SystemWakeQueue,
  sliceUtf8Head,
  sliceUtf8Tail,
} from '../agent-runtime/wake-queue.js';
export type { WakeDeliveryResult, WakeDeliveryRetry, WakeFlushResult, WakeOverflowRetry, WakePrepareResult } from '../agent-runtime/wake-queue.js';

export type WorkstreamWakePriority = WakePriority;
export type WorkstreamWakeEvent = WakeEvent;
export const WORKSTREAM_WAKE_WINDOW_MS = COORDINATOR_WAKE_WINDOW_MS;

/** The system-turn prompt of an Orchestrator wake batch (`[Workstream … · system wake]`). */
export function formatWorkstreamWake(
  title: string,
  events: readonly WakeEvent[],
  remaining = 0,
  opts: { maxBytes?: number; maxEventBytes?: number; overflowPath?: string | null } = {},
): string {
  return formatSystemWake(title, events, remaining, { ...opts, scope: 'Workstream' });
}

export interface WorkstreamWakeTargetDeps {
  store: Pick<WorkstreamStore, 'isWakeSuspended' | 'markAgentOutcomeUnknown' | 'getWorkstream'>;
  /** The Orchestrator is mid-turn, or the person just sent a message: keep queueing until `notifySessionIdle`. */
  isBusy: (workstreamId: string) => boolean;
  accepts?: (workstreamId: string, event: WakeEvent) => boolean;
  /** Starts one system turn on the Orchestrator conversation. A throw counts as `unknown_acceptance` unless it carries `status: 'not_accepted'`. */
  deliverWake: (workstreamId: string, prompt: string, events: readonly WakeEvent[]) => Promise<WakeDeliveryResult>;
  /** Resumes a stopped Orchestrator before the wake is claimed, outside the delivery timeout (see `WakeTarget.prepare`). */
  prepareWake?: (workstreamId: string, signal: AbortSignal) => Promise<WakePrepareResult>;
  /**
   * Persists an over-budget wake batch or event under `system/overflow/` and returns its space path.
   * With `key` (stable for the same wake events) the path is derived from it, so retries reuse one document.
   */
  persistOverflow?: (input: { workstreamId: string; agentId: string; content: string; key?: string }) => Promise<string | null>;
  onFlushed?: (workstreamId: string, result: WakeFlushResult) => void;
  /** The Orchestrator conversation's generation, recorded with each persisted delivery. */
  generation?: (workstreamId: string) => string | null;
}

/**
 * Resolves Workstream ids (unprefixed keys) to their Orchestrator wake target: paused while the Orchestrator's own
 * outcome is unknown, and an `unknown_acceptance` wake marks that outcome unknown (I4).
 */
export function workstreamWakeResolver(deps: WorkstreamWakeTargetDeps): (key: string) => WakeTarget | null {
  return (workstreamId) => {
    // Workstream ids never contain ':'; prefixed keys belong to other targets (e.g. Swarm coordinators).
    if (workstreamId.includes(':')) return null;
    const ws = deps.store.getWorkstream(workstreamId);
    const agentId = ws?.orchestratorAgentId ?? 'orchestrator';
    return {
      scope: 'Workstream',
      title: ws?.title ?? workstreamId,
      isSuspended: () => deps.store.isWakeSuspended(workstreamId),
      isBusy: () => deps.isBusy(workstreamId),
      accepts: event => deps.accepts?.(workstreamId, event) ?? true,
      deliver: (prompt, events) => deps.deliverWake(workstreamId, prompt, events),
      ...(deps.prepareWake ? { prepare: (signal: AbortSignal) => deps.prepareWake!(workstreamId, signal) } : {}),
      generation: () => deps.generation?.(workstreamId) ?? null,
      ...(deps.persistOverflow ? { persistOverflow: (content: string, opts?: { key: string }) => deps.persistOverflow!({ workstreamId, agentId, content, ...(opts?.key ? { key: opts.key } : {}) }) } : {}),
      onUnknownOutcome: (reason) => {
        const orchestratorId = deps.store.getWorkstream(workstreamId)?.orchestratorAgentId;
        if (orchestratorId) deps.store.markAgentOutcomeUnknown(workstreamId, orchestratorId, `系统唤醒投递结果未知：${reason}`);
      },
      ...(deps.onFlushed ? { onFlushed: (result: WakeFlushResult) => deps.onFlushed!(workstreamId, result) } : {}),
    };
  };
}

export type WorkstreamWakeQueueDeps = WorkstreamWakeTargetDeps & SystemWakeQueueOptions;

/** A wake queue that serves only Workstream Orchestrators (standalone use and tests). */
export class WorkstreamWakeQueue extends SystemWakeQueue {
  constructor(deps: WorkstreamWakeQueueDeps) {
    super({
      windowMs: deps.windowMs, maxBatchBytes: deps.maxBatchBytes, maxEventBytes: deps.maxEventBytes, overflowBackoffMs: deps.overflowBackoffMs,
      deliveryBackoffMs: deps.deliveryBackoffMs, prepareTimeoutMs: deps.prepareTimeoutMs, deliverTimeoutMs: deps.deliverTimeoutMs, now: deps.now,
    });
    this.addResolver(workstreamWakeResolver(deps));
  }
}
