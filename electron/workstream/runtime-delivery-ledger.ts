import type { MutationReceiptPort, OutboxOutcome, OutboxPort, RuntimeOutboxIntent, StoredReceipt } from '../agent-runtime/delivery-ports.js';
import { MUTATION_PENDING_RETENTION_MS, MUTATION_RECEIPT_RETENTION_MS } from '../agent-runtime/mutation-guard.js';
import type { StoredWake, WakeEvent, WakeJournal } from '../agent-runtime/wake-queue.js';
import type { DeliveryRecoveryReport, OutboxRecord } from '../persistence/sqlite/client.js';
import type { WorkstreamStore } from './workstream-store.js';

const WAKE_KINDS = new Set<string>(['ask-user-answer', 'ask-user-dismissed', 'doc-comment', 'agent-message', 'task-in-review', 'swarm-post',
  'automation-digest', 'notice']);
const WAKE_PRIORITIES = new Set<string>(['P0', 'P1', 'P2']);
/** A wake larger than this stays in memory only (its overflow document is the durable copy). */
const MAX_PERSISTED_WAKE_BYTES = 512 * 1024;
const OUTBOX_LEASE_MS = 10 * 60 * 1000;
const RETENTION_SWEEP_MS = 60 * 60 * 1000;
/** Default retention of settled wakes (confirmed / dropped / accepted) and outbox rows (acked / failed / cancelled). */
export const DELIVERY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Binds the agent runtime's delivery ports (P4) to runtime.db through the Workstream store: every
 * staged record joins the store's current batch (one JS turn, one SQLite transaction), so a receipt,
 * a wake or a side-effect intent commits together with the business change that produced it.
 * Recovery reclassifies what an earlier process left open; nothing here re-sends anything.
 */
export class RuntimeDeliveryLedger {
  private readonly now: () => number;
  /** 0 or less turns delivery retention off (receipt retention is unchanged). */
  private readonly deliveryRetentionMs: number;

  constructor(private readonly store: WorkstreamStore, opts: { now?: () => number; deliveryRetentionMs?: number } = {}) {
    this.now = opts.now ?? Date.now;
    this.deliveryRetentionMs = opts.deliveryRetentionMs ?? DELIVERY_RETENTION_MS;
  }

  private deliveryBefore(at: number): number | null {
    return this.deliveryRetentionMs > 0 ? Math.max(0, at - this.deliveryRetentionMs) : null;
  }

  receipts(): MutationReceiptPort {
    const { store } = this;
    return {
      lookup: async (scope, id) => {
        const row = await store.db.mutationReceipt({ scope, id });
        return row ? { action: row.action, digest: row.digest, state: row.state, result: row.result } satisfies StoredReceipt : null;
      },
      claim: (input) => store.stage({ method: 'claimMutation', input }),
      settle: (input) => store.stage({ method: 'settleMutation', input }),
      flush: () => store.flushDurable(),
      settleForRead: () => store.settleForRead(),
      hold: () => store.holdAutoSubmit(),
    };
  }

  wakeJournal(): WakeJournal {
    const { store } = this;
    return {
      record: (key: string, event: WakeEvent) => {
        if (!event.id || !WAKE_KINDS.has(event.kind) || !WAKE_PRIORITIES.has(event.priority)) return;
        if (Buffer.byteLength(event.text, 'utf8') > MAX_PERSISTED_WAKE_BYTES || key.length > 300 || (event.dedupeKey?.length ?? 0) > 300) {
          console.warn('[wake] not persisted (too large):', key, event.kind);
          return;
        }
        store.stage({ method: 'recordWake', input: { id: event.id, queueKey: key, priority: event.priority, kind: event.kind, text: event.text,
          dedupeKey: event.dedupeKey ?? null, at: this.now() } });
      },
      claim: async ({ key, deliveryId, ids, generation, leaseMs }) => {
        const at = this.now();
        store.stage({ method: 'claimWakes', input: { queueKey: key, deliveryId, ids, generation, leaseUntil: at + leaseMs, at } });
        await store.flushDurable();
      },
      settle: async ({ deliveryId, outcome, reason }) => {
        store.stage({ method: 'settleWakes', input: { deliveryId, outcome, reason: reason ?? null, at: this.now() } });
        await store.flushDurable();
      },
      confirm: (key) => store.stage({ method: 'confirmWakes', input: { queueKey: key, at: this.now() } }),
      drop: ({ key, ids, reason }) => store.stage({ method: 'dropWakes', input: { queueKey: key ?? null, ids: ids ?? null, reason, at: this.now() } }),
    };
  }

  outbox(): OutboxPort {
    const { store } = this;
    return {
      begin: (intent: RuntimeOutboxIntent) => {
        const at = this.now();
        const id = `${intent.kind}:${intent.dedupeKey}`;
        store.stage({ method: 'beginOutbox', input: { id, kind: intent.kind, workstreamId: intent.workstreamId ?? null, agentId: intent.agentId,
          target: intent.target.slice(0, 4096) || intent.agentId, dedupeKey: intent.dedupeKey, recovery: 'manual', payload: intent.payload ?? {},
          state: 'sending', leaseUntil: at + OUTBOX_LEASE_MS, at } });
        return id;
      },
      settle: (id: string, outcome: OutboxOutcome) => {
        store.stage({ method: 'settleOutbox', input: { id, state: outcome.state, externalRef: outcome.externalRef ?? null,
          reason: outcome.reason ? outcome.reason.slice(0, 2000) : null, at: this.now() } });
      },
    };
  }

  /** Startup or reopen: one recovery transaction (new delivery epoch, crash reclassification, receipt and delivery retention). */
  async recover(): Promise<DeliveryRecoveryReport> {
    const at = this.now();
    await this.store.settleForRead();
    return this.store.db.recoverDelivery({ at, settledBefore: Math.max(0, at - MUTATION_RECEIPT_RETENTION_MS),
      pendingBefore: Math.max(0, at - MUTATION_PENDING_RETENTION_MS), deliveryBefore: this.deliveryBefore(at) });
  }

  /** One retention pass: settled receipts plus settled wakes / outbox rows; open and `unknown` rows always stay. */
  async pruneRetention(): Promise<{ receipts: number; wakes: number; outbox: number }> {
    const at = this.now();
    const receipts = await this.store.db.pruneReceipts({ settledBefore: Math.max(0, at - MUTATION_RECEIPT_RETENTION_MS),
      pendingBefore: Math.max(0, at - MUTATION_PENDING_RETENTION_MS) });
    const before = this.deliveryBefore(at);
    const settled = before === null ? { wakesPruned: 0, outboxPruned: 0 } : await this.store.db.pruneDelivery({ settledBefore: before });
    return { receipts: receipts.pruned, wakes: settled.wakesPruned, outbox: settled.outboxPruned };
  }

  /** Persisted wakes never handed to a target, for `SystemWakeQueue.restore`. */
  async pendingWakes(): Promise<StoredWake[]> {
    return (await this.store.db.pendingWakes()).map(w => ({ id: w.id, queueKey: w.queueKey, priority: w.priority, kind: w.kind, text: w.text,
      dedupeKey: w.dedupeKey }));
  }

  /** After Shared Space and Git recovery: verifiable intents of an older run that are still open cannot be verified any more. */
  async sweep(): Promise<{ unknown: string[] }> {
    await this.store.settleForRead();
    return this.store.db.sweepDelivery({ at: this.now() });
  }

  async openReviews(workstreamId: string | null = null): Promise<OutboxRecord[]> {
    await this.store.settleForRead();
    return this.store.db.listOutbox({ review: 'open', workstreamId });
  }

  /** A person reviewed an unknown outcome (never re-sent; the row stays `unknown`). */
  async resolveReview(id: string, note: string | null = null): Promise<void> {
    await this.store.settleForRead();
    await this.store.db.resolveOutboxReview({ id, note, at: this.now() });
  }

  /** Periodic receipt and delivery retention for a long-running process; returns the stop function. */
  startRetention(intervalMs = RETENTION_SWEEP_MS): () => void {
    const timer = setInterval(() => {
      if (this.store.isReadOnly()) return;
      void this.pruneRetention().catch((error) => console.warn('[delivery] retention failed:', error));
    }, intervalMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }
}
