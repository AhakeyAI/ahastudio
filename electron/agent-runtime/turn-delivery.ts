import { isSteerDeliveryUnknown, type AgentSessionDriver, type TurnDelivery } from '../orchestration/agent-session-driver.js';
import type { WorkerTimelineTurn } from '../orchestration/worker-timeline.js';

/**
 * Turn and steer delivery rules shared by Swarm members and Workstream sub-agents (I4): only a
 * prompt the provider explicitly never took may be delivered again; anything that may already be
 * running is consumed and never re-sent.
 */

/** A driver call the host stopped waiting for (`open`, `startTurn`); the call itself may still be running. */
export class HostTimeoutError extends Error {
  constructor(readonly phase: 'open' | 'startTurn', readonly timeoutMs: number, label: string) {
    super(`宿主等待 ${label} ${phase} 超时（${Math.round(timeoutMs / 1000)} 秒）`);
    this.name = 'HostTimeoutError';
  }
}

/**
 * Races `work` against a host-side bound (0 or less: no bound). On timeout this rejects with a
 * `HostTimeoutError`; a late rejection of `work` is swallowed and a late result ignored.
 */
export function withHostTimeout<T>(work: Promise<T>, timeoutMs: number, phase: 'open' | 'startTurn', label: string): Promise<T> {
  if (!(timeoutMs > 0)) return work;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new HostTimeoutError(phase, timeoutMs, label)), timeoutMs);
    timer.unref?.();
    work.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/**
 * Starts a turn and classifies a thrown error: only an explicit `not_accepted` may be retried; any
 * other failure may already be with the provider and counts as `unknown_acceptance`. With
 * `timeoutMs`, a `startTurn` that does not answer in time is `unknown_acceptance` too (the prompt
 * may already be with the provider, so it is never re-sent) and `onTimeout` is called.
 */
export async function startTurnClassified(
  driver: Pick<AgentSessionDriver, 'startTurn'>, input: Parameters<AgentSessionDriver['startTurn']>[0],
  opts: { timeoutMs?: number; label?: string; onTimeout?: (error: HostTimeoutError) => void } = {},
): Promise<TurnDelivery> {
  try {
    // Called synchronously, as before: the bound only limits how long the host waits for the answer.
    let work: Promise<TurnDelivery>;
    try {
      work = Promise.resolve(driver.startTurn(input));
    } catch (error) {
      work = Promise.reject(error);
    }
    return await withHostTimeout(work, opts.timeoutMs ?? 0, 'startTurn', opts.label ?? 'CLI');
  } catch (error) {
    if (error instanceof HostTimeoutError) opts.onTimeout?.(error);
    const reason = error instanceof Error ? error.message : String(error);
    return (error as { status?: unknown } | null)?.status === 'not_accepted'
      ? { status: 'not_accepted', reason }
      : { status: 'unknown_acceptance', reason };
  }
}

/** What a live steer needs from the runtime that owns the running turn. */
export interface SteerableRuntime {
  driver: Pick<AgentSessionDriver, 'steer' | 'capabilities'>;
  turnKey: string | null;
  /** Provider turn id from the running turn's `turn_started` event. */
  activeTurnId: string | null;
}

/**
 * The provider turn a steer may join, or why none can: a driver without `steer`, a compact turn, or
 * a turn whose provider id is not known yet is never steered. Callers check liveness first.
 */
export function resolveSteerTurn(rt: SteerableRuntime, activeTurn: WorkerTimelineTurn | null | undefined):
  { turnId: string } | { reason: 'driver_no_steer' | 'turn_not_ready' } {
  if (typeof rt.driver.steer !== 'function' || rt.driver.capabilities?.steer === false) return { reason: 'driver_no_steer' };
  const current = activeTurn?.dispatchId === rt.turnKey ? activeTurn : null;
  if (current?.commandKind === 'compact') return { reason: 'turn_not_ready' };
  const turnId = rt.activeTurnId ?? current?.turnId ?? null;
  return turnId ? { turnId } : { reason: 'turn_not_ready' };
}

export type SteerDelivery =
  | { outcome: 'steered' }
  /** It may already be in the turn: never deliver it again. */
  | { outcome: 'unknown'; error: string }
  /** The provider refused it: nothing reached the turn, so the caller queues it normally. */
  | { outcome: 'rejected'; error: string };

/** Injects `text` into the running provider turn and classifies the result (no auto re-send). */
export async function deliverSteer(driver: Pick<AgentSessionDriver, 'steer'>, turnId: string, text: string): Promise<SteerDelivery> {
  try {
    await driver.steer!(turnId, text);
    return { outcome: 'steered' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return isSteerDeliveryUnknown(error) ? { outcome: 'unknown', error: message } : { outcome: 'rejected', error: message };
  }
}
