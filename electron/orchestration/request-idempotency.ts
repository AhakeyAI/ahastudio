import { createHash } from 'node:crypto';
import { OrchestrationError } from './orchestration-types.js';

/**
 * Write actions a caller may retry with the same `requestId` after a dropped connection or a
 * repeated click: the retry returns the first call's result instead of running the action again.
 */
export const IDEMPOTENT_ORCHESTRATION_ACTIONS: ReadonlySet<string> = new Set([
  'worker-start',
  'worker-integrate',
  'run-finalize',
  'worker-release',
  'approve',
  'deny',
  'delegate-task',
  'role-message',
  'role-manage',
  'worker-reconcile',
]);

/** Whether this specific `(action, payload)` call is a mutating write eligible for `RequestReceipts`. */
export function isIdempotentOrchestrationRequest(action: string, payload: Record<string, unknown>): boolean {
  if (!IDEMPOTENT_ORCHESTRATION_ACTIONS.has(action)) return false;
  if (action === 'role-manage' && payload.action === 'read') return false;
  if (action === 'worker-reconcile' && payload.action === 'inspect') return false;
  if ((action === 'worker-integrate' || action === 'run-finalize') && payload.mode === 'check') return false;
  return true;
}

const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_CAPACITY = 500;

/** Fields that change how a result is printed, not what the action does. */
const PRESENTATION_FIELDS = new Set(['requestId', 'receiptText', 'full']);

interface Receipt<T> {
  payloadHash: string;
  createdAt: number;
  /** Settles with the first call's outcome; concurrent retries share it. */
  outcome: Promise<T>;
  settled: boolean;
  controller: AbortController;
  activeWaiters: number;
}

function createAbortError(reason?: unknown): unknown {
  if (reason !== undefined) return reason;
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function requestPayloadHash(payload: Record<string, unknown>): string {
  const material = Object.fromEntries(Object.entries(payload).filter(([key]) => !PRESENTATION_FIELDS.has(key)));
  return createHash('sha256').update(canonicalJson(material)).digest('hex');
}

/** The caller's `requestId`, or null when the call opted out of idempotency. */
export function parseRequestId(payload: Record<string, unknown>): string | null {
  const raw = payload.requestId;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !REQUEST_ID.test(raw)) {
    throw new OrchestrationError('invalid_argument', 'requestId must be 8-128 characters of letters, digits, ".", "_", ":" or "-".');
  }
  return raw;
}

/**
 * Receipts keyed by (action, caller fingerprint, requestId). Only successful outcomes are kept, so
 * a retry after a failure runs the action again; a retry with a different payload is refused with
 * `request_mismatch`. Receipts live for the app's lifetime, bounded by age and count.
 */
export class RequestReceipts<T> {
  private readonly receipts = new Map<string, Receipt<T>>();

  constructor(
    private readonly clock: () => number = Date.now,
    private readonly ttlMs = DEFAULT_TTL_MS,
    private readonly capacity = DEFAULT_CAPACITY,
  ) {}

  async run(
    key: { action: string; caller: string; requestId: string },
    payload: Record<string, unknown>,
    execute: (signal: AbortSignal) => Promise<T>,
    options?: { signal?: AbortSignal; shouldCache?: (value: T) => boolean },
  ): Promise<{ value: T; replayed: boolean }> {
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      throw createAbortError(callerSignal.reason);
    }
    this.prune();
    const id = `${key.action}\u0000${key.caller}\u0000${key.requestId}`;
    const payloadHash = requestPayloadHash(payload);
    const existing = this.receipts.get(id);
    if (existing) {
      if (existing.payloadHash !== payloadHash) {
        throw new OrchestrationError('request_mismatch', `requestId ${key.requestId} was already used for a different ${key.action} request.`);
      }
      const value = await this.awaitOutcome(id, existing, callerSignal);
      return { value, replayed: true };
    }
    const controller = new AbortController();
    let receipt!: Receipt<T>;
    const outcome = Promise.resolve()
      .then(() => execute(controller.signal))
      .then(
        (value) => {
          if (options?.shouldCache && !options.shouldCache(value)) {
            if (this.receipts.get(id) === receipt) this.receipts.delete(id);
          } else {
            receipt.settled = true;
          }
          return value;
        },
        (error) => {
          if (this.receipts.get(id) === receipt) this.receipts.delete(id);
          throw error;
        },
      );
    receipt = {
      payloadHash,
      createdAt: this.clock(),
      outcome,
      settled: false,
      controller,
      activeWaiters: 0,
    };
    this.receipts.set(id, receipt);
    const value = await this.awaitOutcome(id, receipt, callerSignal);
    return { value, replayed: false };
  }

  private awaitOutcome(id: string, receipt: Receipt<T>, callerSignal?: AbortSignal): Promise<T> {
    if (receipt.settled || !callerSignal) {
      if (receipt.settled) return receipt.outcome;
      receipt.activeWaiters += 1;
      return receipt.outcome.finally(() => {
        receipt.activeWaiters = Math.max(0, receipt.activeWaiters - 1);
      });
    }
    if (callerSignal.aborted) {
      return Promise.reject(createAbortError(callerSignal.reason));
    }
    receipt.activeWaiters += 1;
    return new Promise<T>((resolve, reject) => {
      let finished = false;
      const onAbort = () => {
        if (finished) return;
        finished = true;
        receipt.activeWaiters = Math.max(0, receipt.activeWaiters - 1);
        if (!receipt.settled && receipt.activeWaiters === 0 && !receipt.controller.signal.aborted) {
          if (this.receipts.get(id) === receipt) this.receipts.delete(id);
          receipt.controller.abort(callerSignal.reason);
        }
        reject(createAbortError(callerSignal.reason));
      };
      callerSignal.addEventListener('abort', onAbort, { once: true });
      receipt.outcome.then(
        (value) => {
          if (finished) return;
          finished = true;
          callerSignal.removeEventListener('abort', onAbort);
          receipt.activeWaiters = Math.max(0, receipt.activeWaiters - 1);
          resolve(value);
        },
        (error) => {
          if (finished) return;
          finished = true;
          callerSignal.removeEventListener('abort', onAbort);
          receipt.activeWaiters = Math.max(0, receipt.activeWaiters - 1);
          reject(error);
        },
      );
    });
  }

  get size(): number {
    return this.receipts.size;
  }

  private prune(): void {
    const oldest = this.clock() - this.ttlMs;
    for (const [id, receipt] of this.receipts) {
      if (receipt.settled && receipt.createdAt < oldest) this.receipts.delete(id);
    }
    if (this.receipts.size < this.capacity) return;
    for (const [id, receipt] of this.receipts) {
      if (this.receipts.size < this.capacity) break;
      if (receipt.settled) this.receipts.delete(id);
    }
  }
}

export interface DurableRequestReceipt {
  key: string;
  payloadHash: string;
  createdAt: number;
  status: 'started' | 'completed';
}

export interface DurableRequestReceiptStore {
  getReceipts(): readonly DurableRequestReceipt[];
  setReceipts(receipts: DurableRequestReceipt[]): void;
  now(): number;
  persist(): void;
  flushDurable(): Promise<void>;
}

/**
 * Crash-safe durable write idempotency (I4): records `started` on disk before the side effect runs.
 * Re-using a key after a completed write returns `'completed'`; re-using a key left `started` after
 * a crash refuses with `request_outcome_unknown` so the host never blindly replays an uncertain write.
 */
export async function beginDurableRequest(
  store: DurableRequestReceiptStore,
  key: string,
  payloadHash: string,
  options: { ttlMs?: number; capacity?: number } = {},
): Promise<'new' | 'completed'> {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const capacity = options.capacity ?? DEFAULT_CAPACITY;
  const now = store.now();
  const active = store.getReceipts().filter((r) => now - r.createdAt < ttlMs).map((r) => ({ ...r }));
  const previous = active.find((r) => r.key === key);
  if (previous) {
    store.setReceipts(active);
    if (previous.payloadHash !== payloadHash) {
      throw new OrchestrationError('request_mismatch', 'Request ID reused with different input');
    }
    if (previous.status !== 'completed') {
      throw new OrchestrationError('request_outcome_unknown', '上次操作的结果未知，请先核对任务状态。');
    }
    await store.flushDurable();
    return 'completed';
  }
  if (active.length >= capacity) {
    const oldest = active.findIndex((r) => r.status === 'completed');
    if (oldest < 0) {
      store.setReceipts(active);
      throw new OrchestrationError('operation_rejected', '待核对的请求已达上限');
    }
    active.splice(oldest, 1);
  }
  active.push({ key, payloadHash, createdAt: now, status: 'started' });
  store.setReceipts(active);
  store.persist();
  await store.flushDurable();
  return 'new';
}

/** Marks a durable request receipt completed, or removes it when the write failed before side effects. */
export async function finishDurableRequest(
  store: DurableRequestReceiptStore,
  key: string,
  completed: boolean,
): Promise<void> {
  const receipts = store.getReceipts().map((r) => ({ ...r }));
  const index = receipts.findIndex((r) => r.key === key);
  if (index < 0) return;
  if (completed) receipts[index]!.status = 'completed';
  else receipts.splice(index, 1);
  store.setReceipts(receipts);
  store.persist();
  await store.flushDurable();
}
