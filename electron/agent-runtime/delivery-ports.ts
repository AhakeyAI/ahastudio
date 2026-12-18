/**
 * Ports through which the stateless agent runtime records delivery facts (P4) without knowing where
 * they are stored: MCP mutation receipts, the persisted system-wake journal and the outbox of
 * external side effects. The host binds them to runtime.db; every staged call joins the caller's
 * current runtime batch, so it commits in the same transaction as the business change it belongs to.
 */

export type ReceiptState = 'pending' | 'completed' | 'failed';

export interface StoredReceipt {
  action: string;
  digest: string;
  state: ReceiptState;
  /** `{ status, result }` for a completed call, `{ status, body }` for a refused one; null while pending. */
  result: Record<string, unknown> | null;
}

export interface MutationReceiptPort {
  /** Committed receipt for `(scope, id)`, read after earlier staged writes settled. */
  lookup(scope: string, id: string): Promise<StoredReceipt | null>;
  /** Stages the claim (`pending`) into the current runtime batch. */
  claim(input: { scope: string; id: string; action: string; digest: string; at: number }): void;
  /** Stages the final result into the current runtime batch. */
  settle(input: { scope: string; id: string; state: 'completed' | 'failed'; result: Record<string, unknown>; at: number }): void;
  /** Commits everything staged so far; throws when it cannot. */
  flush(): Promise<void>;
  /** Waits for staged writes without rethrowing an earlier failure. */
  settleForRead(): Promise<void>;
  /** Defers automatic commits (explicit flushes still commit) so claim, change and result share one transaction. */
  hold?(): () => void;
}

/** Side effects a sub-agent runtime starts itself. Git and Shared Space intents are recorded by their own WAL rows. */
export type RuntimeOutboxKind = 'cli-launch' | 'cli-turn' | 'cli-steer';

export interface RuntimeOutboxIntent {
  kind: RuntimeOutboxKind;
  agentId: string;
  workstreamId?: string | null;
  /** What receives the effect (an agent handle, a CLI), for the person reviewing an unknown outcome. */
  target: string;
  /** Unique per effect (turn key, launch id). */
  dedupeKey: string;
  payload?: Record<string, unknown>;
}

export interface OutboxOutcome {
  /** acked: the receiver confirmed; failed: it explicitly refused (nothing happened); unknown: it may have
   * happened (never re-sent); cancelled: it was never sent. */
  state: 'acked' | 'failed' | 'unknown' | 'cancelled';
  externalRef?: string | null;
  reason?: string | null;
}

export interface OutboxPort {
  /** Stages the intent, already claimed for sending; the caller makes it durable before the effect starts. */
  begin(intent: RuntimeOutboxIntent): string;
  /** Stages what the host observed; never called for an effect that was not attempted except as `cancelled`. */
  settle(id: string, outcome: OutboxOutcome): void;
}
