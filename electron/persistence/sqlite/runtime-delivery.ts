import { randomUUID } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { StorageError } from './errors.js';

// Worker-only delivery records in runtime.db (P4): MCP mutation receipts, persisted system wakes and
// the transactional outbox of external side effects. Rows are written by composable commands, so a
// business change, its receipt, its wake and its side-effect intent commit in one BEGIN IMMEDIATE.
// Nothing here starts a process, touches a file or decides that an external effect happened: SQL
// records intents and what the host observed, and recovery only reclassifies (never replays).

type Json = Record<string, unknown>;

/** Mirror of `WakeEvent['kind']` in electron/agent-runtime/wake-queue.ts (checked by tests/sqlite-p4.test.mjs). */
export const WAKE_KINDS = ['ask-user-answer', 'ask-user-dismissed', 'doc-comment', 'agent-message', 'task-in-review', 'swarm-post',
  'automation-digest', 'notice'] as const;
export const WAKE_PRIORITIES = ['P0', 'P1', 'P2'] as const;
/** queued = not sent; sending = handed to the target, no answer yet; accepted = the target took the turn;
 * confirmed = that turn ended; unknown = it may have been taken (never re-sent); dropped = never sent. */
export const WAKE_STATES = ['queued', 'sending', 'accepted', 'confirmed', 'unknown', 'dropped'] as const;
export const OUTBOX_KINDS = ['cli-launch', 'cli-turn', 'cli-steer', 'git-action', 'shared-space-write'] as const;
/** verify: the owner can check the effect against reality; receiver-dedupe: the receiver drops repeats by key;
 * manual: neither, so a lost acknowledgement becomes an unknown outcome for a person to review. */
export const OUTBOX_RECOVERY = ['verify', 'receiver-dedupe', 'manual'] as const;
export const OUTBOX_STATES = ['pending', 'sending', 'acked', 'failed', 'unknown', 'cancelled'] as const;
export const RECEIPT_STATES = ['pending', 'completed', 'failed'] as const;
/** Settled delivery rows a retention pass may delete. Open rows and every `unknown` row (reviewed or not) are never pruned. */
export const WAKE_PRUNABLE_STATES = ['confirmed', 'dropped', 'accepted'] as const;
export const OUTBOX_PRUNABLE_STATES = ['acked', 'failed', 'cancelled'] as const;
/** Set in a backup copy; the first recovery after a restore sanitizes runtime authorizations, then drops it. */
export const RESTORE_MARKER = 'restore-pending';
const EPOCH = 'delivery-epoch';

const list = (values: readonly string[]) => values.map(v => `'${v}'`).join(',');
const epochSql = `(SELECT COALESCE(MAX(revision),0) FROM domain_revisions WHERE domain='${EPOCH}')`;
const nowSql = 'CAST(unixepoch(\'subsec\')*1000 AS INTEGER)';

/** Git WAL rows (`git_pending_action` / `git_integration.pendingAction`) mirrored into the outbox inside the same statement. */
function gitTrigger(table: string, column: string, path: string, scope: string, agent: string, target: string) {
  const op = (row: string) => `json_extract(${row}.${column},'${path}.operationId')`;
  const key = (row: string) => `'${scope}:' || ${row}.id || ':' || ${op(row)}`;
  return `CREATE TRIGGER outbox_git_${table} AFTER UPDATE OF ${column} ON ${table}
    WHEN ${op('OLD')} IS NOT ${op('NEW')}
    BEGIN
      UPDATE outbox SET state='acked', reason='wal_settled', lease_until=NULL, settled_at=${nowSql}
        WHERE kind='git-action' AND state IN ('pending','sending') AND ${op('OLD')} IS NOT NULL AND dedupe_key=${key('OLD')};
      INSERT INTO outbox(id,kind,workstream_id,agent_id,target,dedupe_key,recovery,payload,state,attempts,epoch,created_at,claimed_at)
        SELECT 'git:' || ${key('NEW')}, 'git-action', (SELECT id FROM workstreams WHERE id=NEW.${table === 'workstreams' ? 'id' : 'workstream_id'}),
          ${agent}, substr(${target}, 1, 4096), ${key('NEW')}, 'verify',
          json_object('scope','${scope}','kind',json_extract(NEW.${column},'${path}.kind'),'startedAt',json_extract(NEW.${column},'${path}.startedAt')),
          'sending', 1, ${epochSql}, ${nowSql}, ${nowSql}
        WHERE ${op('NEW')} IS NOT NULL
        ON CONFLICT(kind, dedupe_key) DO NOTHING;
    END;`;
}

/** An empty branch must never reach `CHECK(length(target) BETWEEN 1 AND 4096)`: that would fence the Profile. */
const integrationTarget = `COALESCE(NULLIF(CAST(json_extract(NEW.git_integration,'$.pendingAction.branch') AS TEXT),''),
  NULLIF(CAST(json_extract(NEW.git_integration,'$.integrationBranch') AS TEXT),''), NEW.id)`;

export function createDeliveryTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE system_wakes(
      id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 128),
      queue_key TEXT NOT NULL CHECK(length(queue_key) BETWEEN 1 AND 300),
      seq INTEGER NOT NULL CHECK(seq >= 1),
      priority TEXT NOT NULL CHECK(priority IN (${list(WAKE_PRIORITIES)})),
      kind TEXT NOT NULL CHECK(kind IN (${list(WAKE_KINDS)})),
      text TEXT NOT NULL, dedupe_key TEXT CHECK(dedupe_key IS NULL OR length(dedupe_key) BETWEEN 1 AND 300),
      state TEXT NOT NULL CHECK(state IN (${list(WAKE_STATES)})),
      delivery_id TEXT, target_generation TEXT, attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
      lease_until INTEGER, reason TEXT, epoch INTEGER NOT NULL CHECK(epoch >= 0),
      created_at INTEGER NOT NULL CHECK(created_at >= 0), claimed_at INTEGER, settled_at INTEGER,
      CHECK((state IN ('sending','accepted','confirmed','unknown')) = (delivery_id IS NOT NULL)),
      CHECK((state='sending') = (lease_until IS NOT NULL)),
      CHECK((state IN ('queued','sending')) = (settled_at IS NULL))) STRICT;
    CREATE UNIQUE INDEX system_wakes_seq ON system_wakes(seq);
    CREATE UNIQUE INDEX system_wakes_dedupe ON system_wakes(queue_key, dedupe_key) WHERE dedupe_key IS NOT NULL AND state IN ('queued','sending');
    CREATE INDEX system_wakes_open ON system_wakes(state, queue_key, seq) WHERE state IN ('queued','sending','accepted');
    CREATE INDEX system_wakes_delivery ON system_wakes(delivery_id) WHERE delivery_id IS NOT NULL;

    CREATE TABLE outbox(
      id TEXT PRIMARY KEY CHECK(length(id) BETWEEN 1 AND 400),
      kind TEXT NOT NULL CHECK(kind IN (${list(OUTBOX_KINDS)})),
      workstream_id TEXT REFERENCES workstreams(id) ON DELETE SET NULL,
      agent_id TEXT, target TEXT NOT NULL CHECK(length(target) BETWEEN 1 AND 4096),
      dedupe_key TEXT NOT NULL CHECK(length(dedupe_key) BETWEEN 1 AND 400),
      recovery TEXT NOT NULL CHECK(recovery IN (${list(OUTBOX_RECOVERY)})),
      payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object'),
      caller_scope TEXT, mutation_id TEXT,
      state TEXT NOT NULL CHECK(state IN (${list(OUTBOX_STATES)})),
      attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0), lease_until INTEGER, epoch INTEGER NOT NULL CHECK(epoch >= 0),
      external_ref TEXT, result TEXT CHECK(result IS NULL OR json_valid(result)), reason TEXT,
      review TEXT CHECK(review IS NULL OR review IN ('open','resolved')), reviewed_at INTEGER, review_note TEXT,
      created_at INTEGER NOT NULL CHECK(created_at >= 0), claimed_at INTEGER, settled_at INTEGER,
      UNIQUE(kind, dedupe_key),
      CHECK((caller_scope IS NULL) = (mutation_id IS NULL)),
      CHECK((state='unknown') = (review IS NOT NULL)),
      CHECK((review='resolved') = (reviewed_at IS NOT NULL)),
      CHECK((state IN ('pending','sending')) = (settled_at IS NULL)),
      CHECK(state<>'pending' OR attempts=0 OR recovery='receiver-dedupe')) STRICT;
    CREATE INDEX outbox_open ON outbox(state, epoch, created_at) WHERE state IN ('pending','sending');
    CREATE INDEX outbox_review ON outbox(review, created_at, id) WHERE review='open';
    CREATE INDEX outbox_agent ON outbox(agent_id, created_at) WHERE agent_id IS NOT NULL;
    CREATE INDEX outbox_settled ON outbox(settled_at) WHERE settled_at IS NOT NULL;

    ${gitTrigger('workstream_agents', 'git_pending_action', '$', 'agent', 'NEW.id',
      "COALESCE(NULLIF(CAST(json_extract(NEW.git_pending_action,'$.branch') AS TEXT),''), NULLIF(NEW.branch,''), NEW.id)")}
    ${gitTrigger('workstreams', 'git_integration', '$.pendingAction', 'workstream', 'NULL', integrationTarget)}
    ${gitTrigger('swarms', 'git_integration', '$.pendingAction', 'swarm', 'NULL', integrationTarget)}

    CREATE TRIGGER outbox_space_begin AFTER INSERT ON file_operations WHEN NEW.state='pending'
    BEGIN
      INSERT INTO outbox(id,kind,workstream_id,target,dedupe_key,recovery,payload,state,attempts,epoch,created_at,claimed_at)
        VALUES ('space:' || NEW.id, 'shared-space-write', NEW.workstream_id, NEW.path, NEW.id, 'verify',
          json_object('docId',NEW.doc_id,'beforeSha',NEW.before_sha,'afterSha',NEW.after_sha,'baseVersion',NEW.base_version,'actor',NEW.actor),
          'sending', 1, ${epochSql}, NEW.created_at, NEW.created_at)
        ON CONFLICT(kind, dedupe_key) DO NOTHING;
    END;
    CREATE TRIGGER outbox_space_settle AFTER DELETE ON file_operations WHEN OLD.state='pending'
    BEGIN
      UPDATE outbox SET lease_until=NULL, settled_at=${nowSql},
        state=CASE WHEN EXISTS(SELECT 1 FROM shared_space_docs WHERE id=OLD.doc_id AND sha256=OLD.after_sha AND version=OLD.base_version+1)
          THEN 'acked' ELSE 'cancelled' END,
        reason=CASE WHEN EXISTS(SELECT 1 FROM shared_space_docs WHERE id=OLD.doc_id AND sha256=OLD.after_sha AND version=OLD.base_version+1)
          THEN 'published' ELSE 'unchanged' END
        WHERE kind='shared-space-write' AND dedupe_key=OLD.id AND state IN ('pending','sending');
    END;
    CREATE TRIGGER outbox_space_conflict AFTER UPDATE OF state ON file_operations WHEN OLD.state='pending' AND NEW.state='conflict'
    BEGIN
      UPDATE outbox SET state='failed', reason='conflict', lease_until=NULL, settled_at=NEW.settled_at,
        result=json_object('conflictCopy',NEW.conflict_copy,'diskSha',NEW.disk_sha)
        WHERE kind='shared-space-write' AND dedupe_key=NEW.id AND state IN ('pending','sending');
    END;
  `);
}

export const DELIVERY_TABLES = ['system_wakes', 'outbox'];
const DELIVERY_TRIGGERS = ['outbox_git_workstream_agents', 'outbox_git_workstreams', 'outbox_git_swarms', 'outbox_space_begin',
  'outbox_space_settle', 'outbox_space_conflict'];

export function verifyDeliveryTables(db: DatabaseSync) {
  const found = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','trigger')").all().map(row => row.name));
  const receipts = new Set(db.prepare("SELECT name FROM pragma_table_info('mutation_receipts')").all().map(row => row.name));
  if (!receipts.has('state') || [...DELIVERY_TABLES, ...DELIVERY_TRIGGERS].some(name => !found.has(name))) {
    throw new StorageError('INCOMPATIBLE', 'Pre-release runtime layout; create a new test profile');
  }
}

// ---------------------------------------------------------------------------------------------

export interface ReceiptRecord {
  scope: string; id: string; action: string; digest: string; state: typeof RECEIPT_STATES[number];
  result: Json | null; createdAt: number; settledAt: number | null;
}
export interface WakeRecord {
  id: string; queueKey: string; seq: number; priority: typeof WAKE_PRIORITIES[number]; kind: typeof WAKE_KINDS[number];
  text: string; dedupeKey: string | null; state: typeof WAKE_STATES[number]; deliveryId: string | null; targetGeneration: string | null;
  attempts: number; leaseUntil: number | null; reason: string | null; epoch: number; createdAt: number; claimedAt: number | null; settledAt: number | null;
}
export interface OutboxRecord {
  id: string; kind: typeof OUTBOX_KINDS[number]; workstreamId: string | null; agentId: string | null; target: string; dedupeKey: string;
  recovery: typeof OUTBOX_RECOVERY[number]; payload: Json; mutation: { scope: string; id: string } | null;
  state: typeof OUTBOX_STATES[number]; attempts: number; leaseUntil: number | null; epoch: number; externalRef: string | null;
  result: Json | null; reason: string | null; review: 'open' | 'resolved' | null; reviewedAt: number | null; reviewNote: string | null;
  createdAt: number; claimedAt: number | null; settledAt: number | null;
}
export interface OutboxIntentInput {
  id: string; kind: typeof OUTBOX_KINDS[number]; workstreamId?: string | null; agentId?: string | null; target: string; dedupeKey: string;
  recovery: typeof OUTBOX_RECOVERY[number]; payload?: Json; mutation?: { scope: string; id: string } | null;
  /** `sending` when the caller sends right after this commit (claimed in the same transaction). */
  state: 'pending' | 'sending'; leaseUntil?: number | null; at: number;
}
export interface DeliveryRecoveryReport {
  epoch: number; restored: boolean;
  wakes: { queued: number; unknown: string[]; dropped: number };
  outbox: { unknown: string[]; cancelled: string[]; requeued: string[] };
  receipts: { pending: number; pruned: number };
  /** Settled wakes and outbox rows dropped by retention (0 when no `deliveryBefore` was given). */
  delivery: { wakesPruned: number; outboxPruned: number };
}

/** Helpers the orchestration repository lends to delivery recovery (Board events and I4 flags). */
export interface DeliveryHost {
  sql(query: string): StatementSync;
  tx<T>(fn: () => T): T;
  appendBoard(workstreamId: string, input: { kind: 'agent-outcome'; from: string; to?: string[]; summary: string; swarmSessionId?: string | null; taskId?: string | null }, at: number): unknown;
  bump(workstreamId: string): number;
}

function invalid(message: string): never { throw new StorageError('CONSTRAINT', message); }
function time(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(`Invalid ${name}`);
  return value;
}
function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value || value.length > max) invalid(`Invalid ${name}`);
  return value;
}
function oneOf<T extends string>(value: unknown, values: readonly T[], name: string): T {
  if (!(values as readonly unknown[]).includes(value)) invalid(`Invalid ${name}`);
  return value as T;
}
const parseOrNull = (value: unknown): Json | null => (value === null || value === undefined ? null : JSON.parse(String(value)));
const num = (value: unknown) => Number(value);
const numOrNull = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const str = (value: unknown) => (value === null || value === undefined ? null : String(value));
const json = (value: unknown, name: string) => {
  const out = JSON.stringify(value ?? null);
  if (out.length > 1024 * 1024) invalid(`${name} too large`);
  return out;
};

function receiptRow(row: Json): ReceiptRecord {
  return { scope: String(row.caller_scope), id: String(row.mutation_id), action: String(row.action), digest: String(row.args_digest),
    state: row.state as ReceiptRecord['state'], result: parseOrNull(row.result), createdAt: num(row.created_at), settledAt: numOrNull(row.settled_at) };
}
function wakeRow(row: Json): WakeRecord {
  return { id: String(row.id), queueKey: String(row.queue_key), seq: num(row.seq), priority: row.priority as WakeRecord['priority'],
    kind: row.kind as WakeRecord['kind'], text: String(row.text), dedupeKey: str(row.dedupe_key), state: row.state as WakeRecord['state'],
    deliveryId: str(row.delivery_id), targetGeneration: str(row.target_generation), attempts: num(row.attempts), leaseUntil: numOrNull(row.lease_until),
    reason: str(row.reason), epoch: num(row.epoch), createdAt: num(row.created_at), claimedAt: numOrNull(row.claimed_at), settledAt: numOrNull(row.settled_at) };
}
function outboxRow(row: Json): OutboxRecord {
  return { id: String(row.id), kind: row.kind as OutboxRecord['kind'], workstreamId: str(row.workstream_id), agentId: str(row.agent_id),
    target: String(row.target), dedupeKey: String(row.dedupe_key), recovery: row.recovery as OutboxRecord['recovery'],
    payload: parseOrNull(row.payload) ?? {}, mutation: row.caller_scope ? { scope: String(row.caller_scope), id: String(row.mutation_id) } : null,
    state: row.state as OutboxRecord['state'], attempts: num(row.attempts), leaseUntil: numOrNull(row.lease_until), epoch: num(row.epoch),
    externalRef: str(row.external_ref), result: parseOrNull(row.result), reason: str(row.reason), review: str(row.review) as OutboxRecord['review'],
    reviewedAt: numOrNull(row.reviewed_at), reviewNote: str(row.review_note), createdAt: num(row.created_at), claimedAt: numOrNull(row.claimed_at),
    settledAt: numOrNull(row.settled_at) };
}

// Both the outbox and the runtime recovery pass can discover a crash. The first pass
// that sets the sticky flag records the wake in that same transaction.
export function recordAgentRecovery(sql: DeliveryHost['sql'], row: Json, at: number, notice?: string) {
  if (row.role !== 'task-agent' && row.role !== 'listener') return;
  const message = notice ?? `[exited] @${row.handle}${row.task_id ? ' ' + row.task_id : ''} 在应用退出时仍有未确认的操作，结果未知。先 InspectAgentOutcome 核对改动，再带 ackToken 续做。宿主不会重发已投递的消息。`;
  sql(`INSERT INTO system_wakes(id,queue_key,seq,priority,kind,text,state,epoch,created_at)
    VALUES (?,?,(SELECT COALESCE(MAX(seq),0)+1 FROM system_wakes),'P1','notice',?,'queued',${epochSql},?)`)
    .run(randomUUID(), String(row.workstream_id), message, at);
}

export function deliveryRepository(host: DeliveryHost) {
  const { sql, tx } = host;
  const epoch = () => num(sql(`SELECT ${epochSql} AS e`).get()!.e);

  /** I4 after a restart: the agent may have run, so it stays idle until a person or a verified inspection clears it. */
  function markUnknown(agentId: string, reason: string, at: number, notify = true) {
    const row = sql('SELECT workstream_id, role, handle, task_id, swarm_id, last_outcome_unknown FROM workstream_agents WHERE id=? AND archived IS NOT \'computer-deleted\'')
      .get(agentId);
    if (!row) return null;
    if (row.last_outcome_unknown !== 1) {
      sql(`UPDATE workstream_agents SET last_outcome_unknown=1, last_outcome_unknown_at=?, outcome_inspection=NULL, status='idle', waiting_on=NULL,
        last_error=?, mesh=CASE WHEN json_extract(mesh,'$.state') IN ('working','waiting') THEN json_set(mesh,'$.state','stopped') ELSE mesh END,
        revision=revision+1, updated_at=MAX(updated_at,?) WHERE id=?`).run(at, reason, at, agentId);
      if (notify) recordAgentRecovery(sql, row, at);
      host.bump(String(row.workstream_id));
    }
    return { workstreamId: String(row.workstream_id), handle: String(row.handle), taskId: str(row.task_id), swarmId: str(row.swarm_id) };
  }

  function unknownOutbox(row: Json, reason: string, at: number) {
    sql("UPDATE outbox SET state='unknown', review='open', reason=?, lease_until=NULL, settled_at=? WHERE id=?").run(reason, at, String(row.id));
    const wsId = str(row.workstream_id);
    const agent = row.agent_id && (row.kind === 'cli-launch' || row.kind === 'cli-turn' || row.kind === 'cli-steer')
      ? markUnknown(String(row.agent_id), '应用在外部调用未确认时退出，结果未知；宿主不会重发，请核对后再续做。', at, reason !== 'restored_from_backup') : null;
    const workstreamId = agent?.workstreamId ?? wsId;
    if (workstreamId && sql('SELECT 1 FROM workstreams WHERE id=?').get(workstreamId)) {
      host.appendBoard(workstreamId, { kind: 'agent-outcome', from: 'host', ...(agent ? { to: [agent.handle], taskId: agent.taskId, swarmSessionId: agent.swarmId } : {}),
        summary: `[恢复核查] ${row.kind} ${String(row.target).slice(0, 200)} 在应用退出前已发出但未确认（${reason}）；宿主不会重发，结果需人工核查。` }, at);
      host.bump(workstreamId);
    }
    return String(row.id);
  }

  /**
   * Retention of settled delivery rows (`settled_at` before the cut-off). `queued` / `sending` wakes,
   * `pending` / `sending` intents and every `unknown` row stay: an unknown outcome is evidence for a
   * person, never garbage. The newest wake is kept so `MAX(seq)+1` never hands out a used seq again.
   */
  function pruneSettledDelivery(before: number) {
    const cut = time(before, 'deliveryBefore');
    const wakesPruned = Number(sql(`DELETE FROM system_wakes WHERE state IN (${list(WAKE_PRUNABLE_STATES)}) AND settled_at IS NOT NULL
      AND settled_at<? AND seq<(SELECT MAX(seq) FROM system_wakes)`).run(cut).changes);
    const outboxPruned = Number(sql(`DELETE FROM outbox WHERE state IN (${list(OUTBOX_PRUNABLE_STATES)}) AND review IS NULL
      AND settled_at IS NOT NULL AND settled_at<?`).run(cut).changes);
    return { wakesPruned, outboxPruned };
  }

  function sanitizeRestored(at: number, report: DeliveryRecoveryReport) {
    report.restored = true;
    report.wakes.dropped += sql(`UPDATE system_wakes SET state='dropped', reason='restored_from_backup', settled_at=? WHERE state='queued'`).run(at).changes as number;
    for (const row of sql("SELECT id FROM outbox WHERE state='pending'").all()) report.outbox.cancelled.push(String(row.id));
    sql(`UPDATE outbox SET state='cancelled', reason='restored_from_backup', settled_at=? WHERE state='pending'`).run(at);
    for (const row of sql("SELECT * FROM outbox WHERE state='sending' ORDER BY created_at, id").all()) {
      report.outbox.unknown.push(unknownOutbox(row, 'restored_from_backup', at));
    }
    // A backup is not an ordinary restart. Neither queued prompts nor a new crash wake
    // for a previously accepted turn may reactivate work from the old run.
    sql(`UPDATE workstream_agents SET pending_message_count=0, revision=revision+1 WHERE pending_message_count<>0`).run();
    for (const row of sql("SELECT id FROM workstream_agents WHERE status='running' AND role IN ('task-agent','listener')").all()) {
      const reason = '从备份恢复时发现未完成的回合，结果未知，请先核对改动。';
      const agent = markUnknown(String(row.id), reason, at, false);
      if (agent) host.appendBoard(agent.workstreamId, { kind: 'agent-outcome', from: 'host', to: [agent.handle, 'orchestrator'],
        taskId: agent.taskId, summary: `@${agent.handle} ${reason}` }, at);
    }
    // One-time authorizations of the old run never become executable again.
    sql(`UPDATE workstream_agents SET outcome_inspection=NULL, revision=revision+1 WHERE outcome_inspection IS NOT NULL`).run();
    sql(`UPDATE workstream_agents SET mesh=json_remove(mesh,'$.grants','$.grantRequests'), revision=revision+1
      WHERE mesh IS NOT NULL AND (json_type(mesh,'$.grants') IS NOT NULL OR json_type(mesh,'$.grantRequests') IS NOT NULL)`).run();
    const pause = (table: string) => sql(`UPDATE ${table} SET git_integration=json_set(git_integration,'$.paused',json('true'),
      '$.pauseReason',CASE WHEN json_extract(git_integration,'$.takenOverByPerson') THEN json_extract(git_integration,'$.pauseReason') ELSE 'restored_from_backup' END),
      revision=revision+1 WHERE git_integration IS NOT NULL`).run();
    pause('workstreams');
    pause('swarms');
    sql('DELETE FROM domain_revisions WHERE domain=?').run(RESTORE_MARKER);
  }

  return {
    // Receipts -----------------------------------------------------------------------------------
    /** Records that a receipted call started. A second claim of the same key keeps the first. */
    claimMutation(input: { scope: string; id: string; action: string; digest: string; at: number }) {
      return tx(() => {
        sql(`INSERT INTO mutation_receipts(caller_scope,mutation_id,action,args_digest,state,result,created_at,settled_at)
          VALUES (?,?,?,?,'pending',NULL,?,NULL) ON CONFLICT DO NOTHING`).run(text(input.scope, 'mutation scope', 200),
          text(input.id, 'mutation id', 200), text(input.action, 'action', 200), text(input.digest, 'digest', 64), time(input.at, 'at'));
        return {};
      });
    },
    settleMutation(input: { scope: string; id: string; state: 'completed' | 'failed'; result: Json; at: number }) {
      return tx(() => {
        sql(`UPDATE mutation_receipts SET state=?, result=?, settled_at=? WHERE caller_scope=? AND mutation_id=? AND state='pending'`)
          .run(oneOf(input.state, ['completed', 'failed'] as const, 'receipt state'), json(input.result, 'receipt result'), time(input.at, 'at'), input.scope, input.id);
        return {};
      });
    },
    mutationReceipt({ scope, id }: { scope: string; id: string }): ReceiptRecord | null {
      const row = sql('SELECT * FROM mutation_receipts WHERE caller_scope=? AND mutation_id=?').get(scope, id);
      return row ? receiptRow(row) : null;
    },
    /** Retention: settled receipts outlive the longest client retry window; unknown (pending) ones are kept longer for review. */
    pruneReceipts({ settledBefore, pendingBefore }: { settledBefore: number; pendingBefore: number }) {
      return tx(() => {
        const settled = sql("DELETE FROM mutation_receipts WHERE state<>'pending' AND created_at<?").run(time(settledBefore, 'settledBefore')).changes;
        const pending = sql("DELETE FROM mutation_receipts WHERE state='pending' AND created_at<?").run(time(pendingBefore, 'pendingBefore')).changes;
        return { pruned: Number(settled) + Number(pending) };
      });
    },
    /** Periodic retention of settled wakes and outbox rows (see `pruneSettledDelivery`). */
    pruneDelivery({ settledBefore }: { settledBefore: number }) {
      return tx(() => pruneSettledDelivery(settledBefore));
    },

    // System wakes -------------------------------------------------------------------------------
    recordWake(input: { id: string; queueKey: string; priority: string; kind: string; text: string; dedupeKey?: string | null; at: number }) {
      return tx(() => {
        sql(`INSERT INTO system_wakes(id,queue_key,seq,priority,kind,text,dedupe_key,state,epoch,created_at)
          VALUES (?,?,(SELECT COALESCE(MAX(seq),0)+1 FROM system_wakes),?,?,?,?,'queued',${epochSql},?) ON CONFLICT DO NOTHING`)
          .run(text(input.id, 'wake id', 128), text(input.queueKey, 'queue key', 300), oneOf(input.priority, WAKE_PRIORITIES, 'priority'),
            oneOf(input.kind, WAKE_KINDS, 'wake kind'), String(input.text ?? ''), input.dedupeKey ?? null, time(input.at, 'at'));
        return {};
      });
    },
    /** Durable before the target is called: a crash from here on is never read as "not sent". */
    claimWakes(input: { queueKey: string; deliveryId: string; ids: string[]; generation?: string | null; leaseUntil: number; at: number }) {
      return tx(() => {
        const stmt = sql(`UPDATE system_wakes SET state='sending', delivery_id=?, target_generation=?, attempts=attempts+1, lease_until=?, claimed_at=?
          WHERE id=? AND queue_key=? AND state='queued'`);
        let claimed = 0;
        for (const id of input.ids) {
          claimed += Number(stmt.run(text(input.deliveryId, 'delivery id', 128), input.generation ?? null, time(input.leaseUntil, 'leaseUntil'),
            time(input.at, 'at'), id, input.queueKey).changes);
        }
        if (input.queueKey.startsWith('task-agent:') && claimed !== input.ids.length) {
          throw new StorageError('CONFLICT', 'Task agent queue changed before dispatch');
        }
        return { claimed };
      });
    },
    settleWakes(input: { deliveryId: string; outcome: 'accepted' | 'not_accepted' | 'unknown'; reason?: string | null; at: number }) {
      return tx(() => {
        const at = time(input.at, 'at');
        const outcome = oneOf(input.outcome, ['accepted', 'not_accepted', 'unknown'] as const, 'wake outcome');
        const changes = outcome === 'not_accepted'
          ? sql(`UPDATE system_wakes SET state='queued', delivery_id=NULL, lease_until=NULL, reason=? WHERE delivery_id=? AND state='sending'`)
            .run(input.reason ?? null, input.deliveryId).changes
          : sql(`UPDATE system_wakes SET state=?, lease_until=NULL, reason=?, settled_at=? WHERE delivery_id=? AND state='sending'`)
            .run(outcome, input.reason ?? null, at, input.deliveryId).changes;
        return { settled: Number(changes) };
      });
    },
    /** The turn a wake started has ended (the target went idle again). */
    confirmWakes(input: { queueKey: string; at: number }) {
      return tx(() => ({ confirmed: Number(sql(`UPDATE system_wakes SET state='confirmed', settled_at=? WHERE queue_key=? AND state='accepted'`)
        .run(time(input.at, 'at'), input.queueKey).changes) }));
    },
    dropWakes(input: { queueKey?: string | null; ids?: string[] | null; reason: string; at: number }) {
      return tx(() => {
        const at = time(input.at, 'at');
        let dropped = 0;
        if (input.ids) {
          const stmt = sql(`UPDATE system_wakes SET state='dropped', reason=?, settled_at=? WHERE id=? AND state='queued'`);
          for (const id of input.ids) dropped += Number(stmt.run(input.reason, at, id).changes);
        } else if (input.queueKey) {
          dropped = Number(sql(`UPDATE system_wakes SET state='dropped', reason=?, settled_at=? WHERE queue_key=? AND state='queued'`)
            .run(input.reason, at, input.queueKey).changes);
        }
        return { dropped };
      });
    },
    /** Wakes never handed to a target, oldest first (restored into the in-memory queue after a restart). */
    pendingWakes({ taskAgents = false }: { taskAgents?: boolean } = {}): WakeRecord[] {
      // A task prompt is delivered only by its runner, never as a coordinator system turn.
      return sql(`SELECT * FROM system_wakes WHERE state='queued' AND queue_key ${taskAgents ? '' : 'NOT'} GLOB 'task-agent:*' ORDER BY seq`).all().map(wakeRow);
    },
    listWakes({ queueKey = null, states = null, limit = 200 }: { queueKey?: string | null; states?: string[] | null; limit?: number } = {}): WakeRecord[] {
      const rows = sql('SELECT * FROM system_wakes WHERE (? IS NULL OR queue_key=?) ORDER BY seq DESC LIMIT ?')
        .all(queueKey, queueKey, Math.min(1000, Math.max(1, limit))).map(wakeRow);
      return (states ? rows.filter(r => states.includes(r.state)) : rows).reverse();
    },

    // Outbox -------------------------------------------------------------------------------------
    beginOutbox(input: OutboxIntentInput) {
      return tx(() => {
        const at = time(input.at, 'at');
        const state = oneOf(input.state, ['pending', 'sending'] as const, 'outbox state');
        if (state === 'sending' && input.leaseUntil != null) time(input.leaseUntil, 'leaseUntil');
        sql(`INSERT INTO outbox(id,kind,workstream_id,agent_id,target,dedupe_key,recovery,payload,caller_scope,mutation_id,state,attempts,lease_until,epoch,created_at,claimed_at)
          VALUES (?,?,(SELECT id FROM workstreams WHERE id=COALESCE(?,(SELECT workstream_id FROM workstream_agents WHERE id=?))),?,?,?,?,?,?,?,?,?,?,${epochSql},?,?)
          ON CONFLICT(kind, dedupe_key) DO NOTHING`)
          .run(text(input.id, 'outbox id', 400), oneOf(input.kind, OUTBOX_KINDS, 'outbox kind'), input.workstreamId ?? null, input.agentId ?? null, input.agentId ?? null,
            text(input.target, 'target', 4096), text(input.dedupeKey, 'dedupe key', 400), oneOf(input.recovery, OUTBOX_RECOVERY, 'recovery'),
            json(input.payload ?? {}, 'payload'), input.mutation?.scope ?? null, input.mutation?.id ?? null, state, state === 'sending' ? 1 : 0,
            state === 'sending' ? input.leaseUntil ?? null : null, at, state === 'sending' ? at : null);
        return {};
      });
    },
    claimOutbox(input: { id: string; leaseUntil?: number | null; at: number }) {
      return tx(() => ({ claimed: Number(sql(`UPDATE outbox SET state='sending', attempts=attempts+1, lease_until=?, claimed_at=? WHERE id=? AND state='pending'`)
        .run(input.leaseUntil ?? null, time(input.at, 'at'), input.id).changes) }));
    },
    settleOutbox(input: { id: string; state: 'acked' | 'failed' | 'unknown' | 'cancelled'; externalRef?: string | null; result?: Json | null; reason?: string | null; at: number }) {
      return tx(() => {
        const state = oneOf(input.state, ['acked', 'failed', 'unknown', 'cancelled'] as const, 'outbox state');
        const changes = sql(`UPDATE outbox SET state=?, review=?, external_ref=COALESCE(?,external_ref), result=?, reason=?, lease_until=NULL, settled_at=?
          WHERE id=? AND state IN ('pending','sending')`).run(state, state === 'unknown' ? 'open' : null, input.externalRef ?? null,
          input.result == null ? null : json(input.result, 'result'), input.reason ?? null, time(input.at, 'at'), input.id).changes;
        return { settled: Number(changes) };
      });
    },
    /** A person reviewed an unknown outcome; the row stays `unknown` (it is never re-sent). */
    resolveOutboxReview(input: { id: string; note?: string | null; at: number }) {
      return tx(() => {
        const changes = sql(`UPDATE outbox SET review='resolved', reviewed_at=?, review_note=? WHERE id=? AND review='open'`)
          .run(time(input.at, 'at'), input.note == null ? null : String(input.note).slice(0, 2000), input.id).changes;
        if (!changes) throw new StorageError('MISSING', `No open review: ${input.id}`);
        return { resolved: true };
      });
    },
    getOutbox({ id }: { id: string }): OutboxRecord | null {
      const row = sql('SELECT * FROM outbox WHERE id=?').get(id);
      return row ? outboxRow(row) : null;
    },
    listOutbox({ states = null, review = null, workstreamId = null, kind = null, limit = 200 }:
      { states?: string[] | null; review?: 'open' | 'resolved' | null; workstreamId?: string | null; kind?: string | null; limit?: number } = {}): OutboxRecord[] {
      const rows = sql(`SELECT * FROM outbox WHERE (? IS NULL OR review=?) AND (? IS NULL OR workstream_id=?) AND (? IS NULL OR kind=?)
        ORDER BY created_at DESC, id DESC LIMIT ?`).all(review, review, workstreamId, workstreamId, kind, kind, Math.min(1000, Math.max(1, limit))).map(outboxRow);
      return (states ? rows.filter(r => states.includes(r.state)) : rows).reverse();
    },

    // Recovery -----------------------------------------------------------------------------------
    /**
     * Startup or reopen after a crash, in one transaction: a new delivery epoch; after a restore the old
     * run's authorizations are dropped; anything that was mid-send in an older epoch is reclassified,
     * never replayed: a wake or a manual side effect becomes `unknown` (and its target agent is marked
     * outcome-unknown), an unsent manual intent is cancelled, a receiver-dedupe intent may be sent again,
     * verifiable intents wait for their owner's reconciliation (see `sweepDelivery`).
     */
    recoverDelivery({ at, settledBefore, pendingBefore, deliveryBefore }:
      { at: number; settledBefore: number; pendingBefore: number; deliveryBefore?: number | null }): DeliveryRecoveryReport {
      return tx(() => {
        time(at, 'at');
        const next = num(sql(`INSERT INTO domain_revisions VALUES ('${EPOCH}',1) ON CONFLICT(domain) DO UPDATE SET revision=revision+1 RETURNING revision`).get()!.revision);
        const report: DeliveryRecoveryReport = { epoch: next, restored: false, wakes: { queued: 0, unknown: [], dropped: 0 },
          outbox: { unknown: [], cancelled: [], requeued: [] }, receipts: { pending: 0, pruned: 0 },
          delivery: { wakesPruned: 0, outboxPruned: 0 } };
        if (sql('SELECT 1 FROM domain_revisions WHERE domain=?').get(RESTORE_MARKER)) sanitizeRestored(at, report);
        for (const row of sql("SELECT * FROM system_wakes WHERE state='sending' AND epoch<? ORDER BY seq").all(next)) {
          sql(`UPDATE system_wakes SET state='unknown', reason='restart_during_delivery', lease_until=NULL, settled_at=? WHERE id=?`).run(at, String(row.id));
          report.wakes.unknown.push(String(row.id));
          const key = String(row.queue_key);
          // The in-memory queue consumes a batch whose acceptance is unknown; recovery does the same.
          const post = /^swarm:([^:]+):(\d+)$/.exec(String(row.dedupe_key ?? ''));
          if (post) sql('UPDATE swarms SET coordinator_seen_seq=MAX(COALESCE(coordinator_seen_seq,0),?) WHERE id=?').run(Number(post[2]), post[1]);
          if (!key.includes(':')) {
            const ws = sql('SELECT orchestrator_agent_id FROM workstreams WHERE id=?').get(key);
            if (ws?.orchestrator_agent_id) markUnknown(String(ws.orchestrator_agent_id), '系统唤醒在应用退出时仍在投递，结果未知；需本人确认后才会继续唤醒。', at);
          }
        }
        report.wakes.queued = num(sql("SELECT COUNT(*) AS n FROM system_wakes WHERE state='queued'").get()!.n);
        for (const row of sql("SELECT * FROM outbox WHERE state IN ('pending','sending') AND epoch<? ORDER BY created_at, id").all(next)) {
          if (row.recovery === 'manual' && row.state === 'sending') report.outbox.unknown.push(unknownOutbox(row, 'restart_before_ack', at));
          else if (row.recovery === 'manual') {
            sql(`UPDATE outbox SET state='cancelled', reason='not_sent_before_restart', settled_at=? WHERE id=?`).run(at, String(row.id));
            report.outbox.cancelled.push(String(row.id));
          } else if (row.recovery === 'receiver-dedupe' && row.state === 'sending') {
            sql(`UPDATE outbox SET state='pending', lease_until=NULL, reason='requeued_after_restart' WHERE id=?`).run(String(row.id));
            report.outbox.requeued.push(String(row.id));
          }
        }
        report.receipts.pruned = Number(sql("DELETE FROM mutation_receipts WHERE state<>'pending' AND created_at<?").run(time(settledBefore, 'settledBefore')).changes)
          + Number(sql("DELETE FROM mutation_receipts WHERE state='pending' AND created_at<?").run(time(pendingBefore, 'pendingBefore')).changes);
        report.receipts.pending = num(sql("SELECT COUNT(*) AS n FROM mutation_receipts WHERE state='pending'").get()!.n);
        // After reclassification, so rows this pass turned `unknown` are already out of reach.
        if (deliveryBefore != null) report.delivery = pruneSettledDelivery(deliveryBefore);
        return report;
      });
    },
    /** After the owners' own reconciliation (Shared Space recovery, Git WAL recovery): what is still open from an older epoch cannot be verified. */
    sweepDelivery({ at }: { at: number }) {
      return tx(() => {
        const current = epoch();
        const unknown: string[] = [];
        for (const row of sql("SELECT * FROM outbox WHERE state IN ('pending','sending') AND recovery='verify' AND epoch<? ORDER BY created_at, id").all(current)) {
          unknown.push(unknownOutbox(row, 'not_verified_after_restart', time(at, 'at')));
        }
        return { unknown };
      });
    },
    deliveryEpoch() {
      return epoch();
    },
  };
}

export type DeliveryRepository = ReturnType<typeof deliveryRepository>;
