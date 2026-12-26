import { createHash } from 'node:crypto';
import type { MutationReceiptPort } from './delivery-ports.js';

/** Header carrying the caller's business identity for one tool call, reused verbatim on every retry. */
export const MUTATION_ID_HEADER = 'x-aha-mutation-id';
/** Response header telling the MCP proxy that ambiguous transport failures may be retried with the same id. */
export const IDEMPOTENCY_HEADER = 'x-aha-idempotency';
export const IDEMPOTENCY_VERSION = 'mutation-id-v1';
/** Settled receipts are kept far longer than any client retry window (the MCP proxy retries for at most 30 s). */
export const MUTATION_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** Unknown (still pending) receipts stay for review even longer. */
export const MUTATION_PENDING_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Replays never return more than this; a larger stored result is replaced by a marker. */
export const MAX_RECEIPT_RESULT_BYTES = 256 * 1024;

const MUTATION_ID = /^[A-Za-z0-9._:-]{8,200}$/;

export function validMutationId(value: unknown): value is string {
  return typeof value === 'string' && MUTATION_ID.test(value);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).filter(k => (value as Record<string, unknown>)[k] !== undefined).sort()
      .map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Normalized digest of one call: action plus arguments with sorted keys (never the transport or token). */
export function mutationDigest(action: string, args: Record<string, unknown>): string {
  return createHash('sha256').update(canonical({ action, args })).digest('hex');
}

/** A refusal decided by the receipt protocol itself (not by the tool). */
export class MutationRefusal extends Error {
  constructor(readonly status: number, readonly code: 'mutation_conflict' | 'mutation_outcome_unknown' | 'receipt_unavailable', message: string) {
    super(message);
  }
}

export type GuardOutcome =
  | { ok: true; result: unknown; replayed: boolean }
  | { ok: false; status: number; body: Record<string, unknown>; replayed: boolean };

export interface GuardCall {
  scope: string;
  id: string;
  action: string;
  args: Record<string, unknown>;
  /** The tool reaches outside runtime.db (process, Git, files, memory): the claim commits before it runs. */
  durableClaim: boolean;
  now: number;
}

export interface GuardContext {
  /** The mount calls this right before its own final commit, so the receipt joins that transaction. */
  beforeCommit(outcome: { ok: true; result: unknown } | { ok: false; error: unknown }): void;
}

function bounded(result: unknown): unknown {
  const text = JSON.stringify(result ?? null);
  return Buffer.byteLength(text, 'utf8') > MAX_RECEIPT_RESULT_BYTES
    ? { resultOmitted: true, bytes: Buffer.byteLength(text, 'utf8'), note: '原结果过大，重放时不再返回；操作已执行，请用读取工具查看当前状态。' }
    : result ?? null;
}

/**
 * Server half of the MCP idempotency protocol. One `(caller scope, mutationId)` executes at most once:
 * a retry with the same arguments receives the stored result, different arguments are refused, and a
 * call whose earlier attempt never finished (crash, storage failure, internal error) is reported as an
 * unknown outcome instead of running again. Calls without a mutation id never reach this class.
 */
export class MutationGuard {
  private readonly inFlight = new Map<string, { digest: string; outcome: Promise<GuardOutcome> }>();

  constructor(private readonly port: MutationReceiptPort) {}

  async execute(
    call: GuardCall,
    run: (ctx: GuardContext) => Promise<unknown>,
    failureOf: (error: unknown) => { status: number; body: Record<string, unknown> },
  ): Promise<GuardOutcome> {
    const digest = mutationDigest(call.action, call.args);
    const key = `${call.scope}\u0000${call.id}`;
    const live = this.inFlight.get(key);
    if (live) {
      if (live.digest !== digest) throw new MutationRefusal(409, 'mutation_conflict', '同一 mutationId 已用于不同的调用参数，已拒绝。');
      return { ...await live.outcome, replayed: true };
    }
    const outcome = this.first(call, digest, run, failureOf);
    this.inFlight.set(key, { digest, outcome });
    try {
      return await outcome;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async first(
    call: GuardCall, digest: string, run: (ctx: GuardContext) => Promise<unknown>,
    failureOf: (error: unknown) => { status: number; body: Record<string, unknown> },
  ): Promise<GuardOutcome> {
    const { port } = this;
    await port.settleForRead();
    const prior = await port.lookup(call.scope, call.id);
    if (prior) {
      if (prior.action !== call.action || prior.digest !== digest) {
        throw new MutationRefusal(409, 'mutation_conflict', '同一 mutationId 已用于不同的调用参数，已拒绝。');
      }
      if (prior.state === 'pending' || !prior.result) {
        throw new MutationRefusal(409, 'mutation_outcome_unknown', '此前使用同一 mutationId 的调用没有确认结束，结果未知；宿主不会再次执行，请先用读取工具核对当前状态。');
      }
      return prior.state === 'completed'
        ? { ok: true, result: prior.result.result ?? null, replayed: true }
        : { ok: false, status: Number(prior.result.status) || 409, body: (prior.result.body ?? {}) as Record<string, unknown>, replayed: true };
    }
    // A runtime.db-only tool: claim, change and result ride the mount's final commit together.
    const release = call.durableClaim ? () => undefined : port.hold?.() ?? (() => undefined);
    try {
      return await this.run(call, digest, run, failureOf);
    } finally {
      release();
    }
  }

  private async run(
    call: GuardCall, digest: string, run: (ctx: GuardContext) => Promise<unknown>,
    failureOf: (error: unknown) => { status: number; body: Record<string, unknown> },
  ): Promise<GuardOutcome> {
    const { port } = this;
    port.claim({ scope: call.scope, id: call.id, action: call.action, digest, at: call.now });
    if (call.durableClaim) {
      try {
        await port.flush();
      } catch (error) {
        throw new MutationRefusal(503, 'receipt_unavailable', `无法持久化调用收据，已拒绝执行：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    let staged = false;
    const stage = (outcome: { ok: true; result: unknown } | { ok: false; error: unknown }) => {
      if (staged) return;
      if (outcome.ok) {
        port.settle({ scope: call.scope, id: call.id, state: 'completed', result: { status: 200, result: bounded(outcome.result) }, at: Date.now() });
        staged = true;
        return;
      }
      const failure = failureOf(outcome.error);
      // A 5xx may have left partial effects behind: the receipt stays pending, i.e. unknown.
      if (failure.status >= 500) return;
      port.settle({ scope: call.scope, id: call.id, state: 'failed', result: { status: failure.status, body: failure.body }, at: Date.now() });
      staged = true;
    };
    let result: unknown;
    try {
      result = await run({ beforeCommit: stage });
    } catch (error) {
      const failure = failureOf(error);
      try { stage({ ok: false, error }); } catch { /* the store is fenced; the receipt stays pending */ }
      await port.settleForRead();
      return { ok: false, status: failure.status, body: failure.body, replayed: false };
    }
    stage({ ok: true, result });
    await port.flush();
    return { ok: true, result, replayed: false };
  }
}
