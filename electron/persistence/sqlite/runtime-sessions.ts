import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { immediate } from './kernel.js';
import { StorageError } from './errors.js';

// Worker-only repository for session ownership, provider identities and durable timelines.
// Every write is an idempotent upsert keyed by stable IDs, so a batch whose commit outcome is
// unknown can be retried without duplicating turns, items or text chunks.

type Json = Record<string, unknown>;
export type HistorySessionKind = 'direct' | 'workstream-agent' | 'swarm-member';
export interface HistorySessionWrite {
  id: string; kind: HistorySessionKind; workstreamId: string | null; agentId: string | null; swarmId: string | null;
  cliId: string; providerThreadId: string | null; createdAt: number; updatedAt: number;
  closedAt?: number | null;
  /** Earlier provider threads this row went through since it was last written, oldest first. */
  identities?: Array<{ cliId: string; threadId: string; at: number }>;
  /** Session metadata; null keeps the stored payload (sub-agent timelines carry none). */
  payload: Json | null;
}
export interface HistoryTurnIdentity { cliId: string; threadId: string }
export interface HistoryTurnWrite {
  sessionId: string;
  /** Monotonic per-session ordinal from the producer so out-of-order batches never invert turns. */
  ordinal?: number;
  /** Provider thread bound to this turn when known (avoids timestamp ambiguity on /clear or handoff). */
  identity?: HistoryTurnIdentity | null;
  turn: Json & { key: string; dispatchId: string; generation: number; status: string; startedAt: number };
}
export interface HistoryItemWrite {
  sessionId: string;
  turnKey: string;
  /** Zero-based arrival ordinal within the turn so retries never invert items or break `itemsBefore`. */
  ordinal?: number;
  item: Json & { id: string; kind: string };
}
/** Chunks `start..start+chunks.length` of one field's full text; `truncate` drops any later chunk. */
export interface HistoryTextWrite {
  sessionId: string; turnKey: string; itemId: string; field: string;
  start: number; offset: number; chunks: string[]; truncate: boolean;
}
export interface HistoryClaimWrite { path: string; sessionId: string; turnKey: string; at: number }
export interface HistoryBatch {
  sessions?: HistorySessionWrite[]; turns?: HistoryTurnWrite[]; items?: HistoryItemWrite[];
  texts?: HistoryTextWrite[]; claims?: HistoryClaimWrite[];
}
export interface HistorySessionRow {
  id: string; kind: HistorySessionKind; workstreamId: string | null; agentId: string | null; swarmId: string | null;
  cliId: string; epoch: number; createdAt: number; payload: Json | null;
  turnCount: number; lastGeneration: number;
}
export interface HistoryPageInput {
  sessionId: string; beforeTurn?: string | null; beforeItem?: number | null;
  maxTurns?: number; maxBytes?: number;
}
export interface HistoryPage { turns: Json[]; more: boolean; bytes: number }

export const HISTORY_PAGE_TURNS = 50;
export const HISTORY_PAGE_BYTES = 1024 * 1024;
export const HISTORY_TEXT_LIMIT = 256 * 1024;
const DEFAULT_WORKSTREAM = 'ws_default';
const TURN_STATUSES = ['running', 'completed', 'interrupted', 'failed'];

export function createRuntimeTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE agent_sessions(id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('direct','workstream-agent','swarm-member')),
      workstream_id TEXT NOT NULL REFERENCES workstreams(id), owner_workstream TEXT, agent_id TEXT, swarm_id TEXT,
      cli_id TEXT NOT NULL, epoch INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      closed_at INTEGER, payload TEXT) STRICT;
    CREATE INDEX sessions_open ON agent_sessions(kind, closed_at, created_at);
    CREATE INDEX sessions_workstream ON agent_sessions(workstream_id, created_at);
    CREATE TABLE agent_provider_identities(session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      epoch INTEGER NOT NULL, provider TEXT NOT NULL, account_scope TEXT NOT NULL, thread_id TEXT NOT NULL,
      bound_at INTEGER NOT NULL, superseded_at INTEGER, PRIMARY KEY(session_id, epoch)) STRICT;
    CREATE INDEX provider_thread ON agent_provider_identities(provider, account_scope, thread_id, bound_at);
    CREATE TABLE session_turns(session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE, turn_key TEXT NOT NULL,
      ordinal INTEGER NOT NULL, epoch INTEGER NOT NULL, dispatch_id TEXT NOT NULL, turn_id TEXT, generation INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','completed','interrupted','failed')),
      started_at INTEGER NOT NULL, completed_at INTEGER, header TEXT NOT NULL,
      PRIMARY KEY(session_id, turn_key), UNIQUE(session_id, ordinal)) STRICT;
    CREATE INDEX turns_running ON session_turns(status) WHERE status='running';
    CREATE TABLE session_items(session_id TEXT NOT NULL, turn_key TEXT NOT NULL, item_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
      kind TEXT NOT NULL, status TEXT, bytes INTEGER NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(session_id, turn_key, item_id), UNIQUE(session_id, turn_key, ordinal),
      FOREIGN KEY(session_id, turn_key) REFERENCES session_turns(session_id, turn_key) ON DELETE CASCADE) STRICT;
    CREATE TABLE session_blobs(session_id TEXT NOT NULL, turn_key TEXT NOT NULL, item_id TEXT NOT NULL, field TEXT NOT NULL,
      chunk INTEGER NOT NULL, offset INTEGER NOT NULL, chars INTEGER NOT NULL, text TEXT NOT NULL,
      PRIMARY KEY(session_id, turn_key, item_id, field, chunk),
      FOREIGN KEY(session_id, turn_key) REFERENCES session_turns(session_id, turn_key) ON DELETE CASCADE) STRICT;
    CREATE INDEX blob_offset ON session_blobs(session_id, turn_key, item_id, field, offset);
    CREATE TABLE session_attachment_claims(path TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
      turn_key TEXT NOT NULL, claimed_at INTEGER NOT NULL, released_at INTEGER, PRIMARY KEY(path, session_id, turn_key)) STRICT;
    CREATE INDEX claims_session ON session_attachment_claims(session_id) WHERE released_at IS NULL;
  `);
}

export const RUNTIME_TABLES = ['workstreams', 'agent_sessions', 'agent_provider_identities', 'session_turns', 'session_items',
  'session_blobs', 'session_attachment_claims'];

export function verifyRuntimeTables(db: DatabaseSync) {
  const found = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  for (const table of RUNTIME_TABLES) {
    if (!found.has(table)) throw new StorageError('CORRUPT', `Missing runtime table: ${table}`);
  }
}

const parse = <T>(text: unknown): T => JSON.parse(String(text));
const int = (value: unknown) => Number(value ?? 0);
function invalid(message: string): never { throw new StorageError('INVALID_PROFILE', message); }

export function historyRepository(db: DatabaseSync) {
  const cache = new Map<string, StatementSync>();
  const sql = (text: string) => {
    let stmt = cache.get(text);
    if (!stmt) cache.set(text, stmt = db.prepare(text));
    return stmt;
  };

  function writeSession(s: HistorySessionWrite) {
    if (!s.id || !s.cliId) invalid('Invalid session record');
    const workstream = s.workstreamId ?? DEFAULT_WORKSTREAM;
    // Until the runtime switches to orchestration commands (P3B), a session may name a Workstream that
    // has no row yet; it gets a provisional owner row that createWorkstream later completes in place.
    if (workstream !== DEFAULT_WORKSTREAM) {
      sql("INSERT INTO workstreams(id,title,is_default,provisional,status) VALUES (?,?,0,1,'active') ON CONFLICT(id) DO NOTHING")
        .run(workstream, workstream.slice(0, 200));
    }
    const existing = sql('SELECT epoch FROM agent_sessions WHERE id=?').get(s.id);
    let epoch = int(existing?.epoch);
    const steps = [...(s.identities ?? []), ...(s.providerThreadId ? [{ cliId: s.cliId, threadId: s.providerThreadId, at: s.updatedAt }] : [])];
    const bound: typeof steps = [];
    let current = epoch ? sql('SELECT provider,thread_id FROM agent_provider_identities WHERE session_id=? AND epoch=?').get(s.id, epoch) : undefined;
    for (const step of steps) {
      if (current && current.thread_id === step.threadId && current.provider === step.cliId) continue;
      epoch += 1;
      bound.push(step);
      current = { provider: step.cliId, thread_id: step.threadId };
    }
    sql(`INSERT INTO agent_sessions(id,kind,workstream_id,owner_workstream,agent_id,swarm_id,cli_id,epoch,created_at,updated_at,closed_at,payload)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET workstream_id=excluded.workstream_id,
      owner_workstream=excluded.owner_workstream, agent_id=excluded.agent_id, swarm_id=excluded.swarm_id, cli_id=excluded.cli_id,
      epoch=excluded.epoch, updated_at=MAX(updated_at, excluded.updated_at), closed_at=COALESCE(excluded.closed_at, closed_at),
      payload=COALESCE(excluded.payload, payload)`)
      .run(s.id, s.kind, workstream, s.workstreamId, s.agentId, s.swarmId, s.cliId, epoch, s.createdAt, s.updatedAt,
        s.closedAt ?? null, s.payload ? JSON.stringify(s.payload) : null);
    if (s.closedAt) sql('UPDATE session_attachment_claims SET released_at=? WHERE session_id=? AND released_at IS NULL').run(s.closedAt, s.id);
    let next = epoch - bound.length;
    for (const step of bound) {
      next += 1;
      sql('UPDATE agent_provider_identities SET superseded_at=? WHERE session_id=? AND superseded_at IS NULL').run(step.at, s.id);
      sql(`INSERT INTO agent_provider_identities VALUES (?,?,?,'',?,?,NULL)`).run(s.id, next, step.cliId, step.threadId, step.at);
    }
  }

  function resolveTurnEpoch(sessionId: string, turn: HistoryTurnWrite['turn'], identity?: HistoryTurnIdentity | null): number {
    if (identity) {
      // Exact identity first: prefer the latest binding at/before turn start (handles A -> B -> A),
      // else the matching binding even if the driver reported its thread id after the turn started.
      const atStart = sql(`SELECT MAX(epoch) AS epoch FROM agent_provider_identities
        WHERE session_id=? AND provider=? AND thread_id=? AND bound_at<=?`).get(sessionId, identity.cliId, identity.threadId, turn.startedAt);
      if (atStart?.epoch !== null && atStart?.epoch !== undefined) return int(atStart.epoch);
      const anyMatch = sql(`SELECT MAX(epoch) AS epoch FROM agent_provider_identities
        WHERE session_id=? AND provider=? AND thread_id=?`).get(sessionId, identity.cliId, identity.threadId);
      if (anyMatch?.epoch !== null && anyMatch?.epoch !== undefined) return int(anyMatch.epoch);
    }
    if (turn.freshContext === true) {
      // A `/clear` or rollover turn belongs to the new thread bound at or after it began, never the old one.
      const fresh = sql('SELECT MIN(epoch) AS epoch FROM agent_provider_identities WHERE session_id=? AND bound_at>=?').get(sessionId, turn.startedAt);
      return fresh?.epoch !== null && fresh?.epoch !== undefined ? int(fresh.epoch) : 0;
    }
    const at = sql('SELECT MAX(epoch) AS epoch FROM agent_provider_identities WHERE session_id=? AND bound_at<=?').get(sessionId, turn.startedAt);
    if (at?.epoch !== null && at?.epoch !== undefined) return int(at.epoch);
    const first = sql('SELECT MIN(epoch) AS epoch FROM agent_provider_identities WHERE session_id=?').get(sessionId);
    return int(first?.epoch);
  }

  function writeTurn({ sessionId, turn, ordinal, identity }: HistoryTurnWrite) {
    if (!TURN_STATUSES.includes(turn.status)) invalid('Invalid turn status');
    if (ordinal !== undefined && (!Number.isSafeInteger(ordinal) || ordinal < 0)) invalid('Invalid turn ordinal');
    const { items: _items, ...header } = turn as Json;
    const epoch = resolveTurnEpoch(sessionId, turn, identity);
    const existing = sql('SELECT epoch FROM session_turns WHERE session_id=? AND turn_key=?').get(sessionId, turn.key);
    if (existing) {
      // Keep a confirmed non-zero epoch unless an explicit identity (or initial 0 -> >0 backfill) updates it.
      const nextEpoch = epoch > 0 && (int(existing.epoch) === 0 || Boolean(identity)) ? epoch : int(existing.epoch);
      sql('UPDATE session_turns SET epoch=?,turn_id=?,status=?,completed_at=?,header=? WHERE session_id=? AND turn_key=?')
        .run(nextEpoch, (turn.turnId as string | null) ?? null, turn.status, (turn.completedAt as number | null) ?? null,
          JSON.stringify(header), sessionId, turn.key);
      return;
    }
    const turnOrdinal = ordinal ?? int(sql('SELECT COALESCE(MAX(ordinal),-1)+1 AS n FROM session_turns WHERE session_id=?').get(sessionId)?.n);
    sql(`INSERT INTO session_turns(session_id,turn_key,ordinal,epoch,dispatch_id,turn_id,generation,status,started_at,completed_at,header)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(sessionId, turn.key, turnOrdinal, epoch, turn.dispatchId, (turn.turnId as string | null) ?? null, turn.generation, turn.status,
        turn.startedAt, (turn.completedAt as number | null) ?? null, JSON.stringify(header));
  }

  function writeItem({ sessionId, turnKey, item, ordinal }: HistoryItemWrite) {
    if (ordinal !== undefined && (!Number.isSafeInteger(ordinal) || ordinal < 0)) invalid('Invalid item ordinal');
    const payload = JSON.stringify(item);
    const status = typeof item.status === 'string' ? item.status : null;
    const bytes = Buffer.byteLength(payload);
    const existing = sql('SELECT 1 FROM session_items WHERE session_id=? AND turn_key=? AND item_id=?').get(sessionId, turnKey, item.id);
    if (existing) {
      sql('UPDATE session_items SET kind=?,status=?,bytes=?,payload=? WHERE session_id=? AND turn_key=? AND item_id=?')
        .run(item.kind, status, bytes, payload, sessionId, turnKey, item.id);
      return;
    }
    const itemOrdinal = ordinal ?? int(sql('SELECT COALESCE(MAX(ordinal),-1)+1 AS n FROM session_items WHERE session_id=? AND turn_key=?').get(sessionId, turnKey)?.n);
    sql(`INSERT INTO session_items(session_id,turn_key,item_id,ordinal,kind,status,bytes,payload)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(sessionId, turnKey, item.id, itemOrdinal, item.kind, status, bytes, payload);
  }

  function writeText(t: HistoryTextWrite) {
    if (!Number.isSafeInteger(t.start) || t.start < 0 || !Number.isSafeInteger(t.offset) || t.offset < 0) invalid('Invalid text chunk');
    let offset = t.offset;
    t.chunks.forEach((text, i) => {
      sql('INSERT OR REPLACE INTO session_blobs VALUES (?,?,?,?,?,?,?,?)')
        .run(t.sessionId, t.turnKey, t.itemId, t.field, t.start + i, offset, text.length, text);
      offset += text.length;
    });
    if (t.truncate) {
      sql('DELETE FROM session_blobs WHERE session_id=? AND turn_key=? AND item_id=? AND field=? AND chunk>=?')
        .run(t.sessionId, t.turnKey, t.itemId, t.field, t.start + t.chunks.length);
    }
  }

  function readTurn(sessionId: string, row: Json, beforeItem: number | null, budget: number) {
    const header = parse<Json>(row.header);
    const items: Json[] = [];
    let bytes = 0;
    let first: number | null = null;
    const rows = sql(`SELECT ordinal,bytes,payload FROM session_items WHERE session_id=? AND turn_key=? AND ordinal<?
      ORDER BY ordinal DESC`).iterate(sessionId, String(row.turn_key), beforeItem ?? Number.MAX_SAFE_INTEGER);
    let more = false;
    for (const item of rows) {
      const size = int(item.bytes);
      if (items.length && bytes + size > budget) { more = true; break; }
      items.push(parse<Json>(item.payload));
      bytes += size;
      first = int(item.ordinal);
    }
    items.reverse();
    const turn: Json = { ...header, items };
    if (more && first !== null) turn.itemsBefore = first;
    else delete turn.itemsBefore;
    return { turn, bytes: bytes + String(row.header).length, partial: more };
  }

  return {
    writeHistory(batch: HistoryBatch) {
      immediate(db, () => {
        for (const s of batch.sessions ?? []) writeSession(s);
        for (const t of batch.turns ?? []) writeTurn(t);
        for (const i of batch.items ?? []) writeItem(i);
        for (const t of batch.texts ?? []) writeText(t);
        for (const c of batch.claims ?? []) {
          // A claim of a session already closed (closed in the same batch) is released at once.
          sql('INSERT INTO session_attachment_claims VALUES (?1,?2,?3,?4,(SELECT closed_at FROM agent_sessions WHERE id=?2)) ON CONFLICT DO NOTHING')
            .run(c.path, c.sessionId, c.turnKey, c.at);
        }
      });
    },
    /** Startup only: a turn still running in storage can never finish now. */
    recoverHistory({ now }: { now: number }) {
      return immediate(db, () => {
        const running = sql("SELECT session_id,turn_key,header FROM session_turns WHERE status='running'").all();
        for (const row of running) {
          const header = parse<Json>(row.header);
          const completedAt = (header.completedAt as number | null) ?? (header.startedAt as number);
          Object.assign(header, { status: 'interrupted', stopReason: 'interrupted', completedAt });
          sql("UPDATE session_turns SET status='interrupted',completed_at=?,header=? WHERE session_id=? AND turn_key=?")
            .run(completedAt, JSON.stringify(header), row.session_id, row.turn_key);
          const items = sql("SELECT item_id,payload FROM session_items WHERE session_id=? AND turn_key=? AND status='running'")
            .all(row.session_id, row.turn_key);
          for (const item of items) {
            const payload = JSON.stringify({ ...parse<Json>(item.payload), status: 'failed' });
            sql("UPDATE session_items SET status='failed',payload=?,bytes=? WHERE session_id=? AND turn_key=? AND item_id=?")
              .run(payload, Buffer.byteLength(payload), row.session_id, row.turn_key, item.item_id);
          }
        }
        return { turns: running.length, at: now };
      });
    },
    historySessions({ kind, includeClosed = false }: { kind: HistorySessionKind; includeClosed?: boolean }): HistorySessionRow[] {
      return sql(`SELECT s.*, (SELECT COUNT(*) FROM session_turns t WHERE t.session_id=s.id) AS turn_count,
          (SELECT COALESCE(MAX(generation),0) FROM session_turns t WHERE t.session_id=s.id) AS last_generation
        FROM agent_sessions s WHERE kind=? AND (? OR closed_at IS NULL) ORDER BY created_at`)
        .all(kind, includeClosed ? 1 : 0).map(row => ({
          id: String(row.id), kind: row.kind as HistorySessionKind, workstreamId: (row.owner_workstream as string | null) ?? null,
          agentId: (row.agent_id as string | null) ?? null, swarmId: (row.swarm_id as string | null) ?? null, cliId: String(row.cli_id),
          epoch: int(row.epoch), createdAt: int(row.created_at), payload: row.payload === null ? null : parse<Json>(row.payload),
          turnCount: int(row.turn_count), lastGeneration: int(row.last_generation),
        }));
    },
    /**
     * One page of turns, oldest first, ending before `beforeTurn` (or the newest). A turn larger than
     * the byte budget returns its newest items with `itemsBefore`, and `beforeItem` continues inside it.
     */
    historyPage({ sessionId, beforeTurn, beforeItem, maxTurns = HISTORY_PAGE_TURNS, maxBytes = HISTORY_PAGE_BYTES }: HistoryPageInput): HistoryPage {
      const limitTurns = Math.min(Math.max(1, maxTurns), HISTORY_PAGE_TURNS);
      const budget = Math.min(Math.max(1, maxBytes), HISTORY_PAGE_BYTES);
      const anchor = beforeTurn
        ? sql('SELECT ordinal FROM session_turns WHERE session_id=? AND turn_key=?').get(sessionId, beforeTurn)
        : undefined;
      if (beforeTurn && !anchor) throw new StorageError('MISSING', 'Turn not found');
      const turns: Json[] = [];
      let bytes = 0;
      let more = false;
      if (anchor && beforeItem !== undefined && beforeItem !== null) {
        // Continue inside the anchor turn first.
        const row = sql('SELECT * FROM session_turns WHERE session_id=? AND turn_key=?').get(sessionId, beforeTurn!)!;
        const read = readTurn(sessionId, row, beforeItem, budget);
        return { turns: [read.turn], more: read.partial || Boolean(sql('SELECT 1 FROM session_turns WHERE session_id=? AND ordinal<?')
          .get(sessionId, int(anchor.ordinal))), bytes: read.bytes };
      }
      const rows = sql('SELECT * FROM session_turns WHERE session_id=? AND ordinal<? ORDER BY ordinal DESC LIMIT ?')
        .all(sessionId, anchor ? int(anchor.ordinal) : Number.MAX_SAFE_INTEGER, limitTurns + 1);
      for (const [index, row] of rows.entries()) {
        if (index === limitTurns || (turns.length && bytes >= budget)) { more = true; break; }
        const read = readTurn(sessionId, row, null, Math.max(1, budget - bytes));
        if (turns.length && read.partial) { more = true; break; }
        turns.push(read.turn);
        bytes += read.bytes;
        if (read.partial) { more = index + 1 < rows.length; break; }
      }
      return { turns: turns.reverse(), more, bytes };
    },
    historyText({ sessionId, turnKey, itemId, field, offset = 0, limit = HISTORY_TEXT_LIMIT }: {
      sessionId: string; turnKey: string; itemId: string; field: string; offset?: number; limit?: number;
    }) {
      const size = Math.min(Math.max(1, limit), HISTORY_TEXT_LIMIT);
      const last = sql('SELECT offset+chars AS total FROM session_blobs WHERE session_id=? AND turn_key=? AND item_id=? AND field=? ORDER BY chunk DESC LIMIT 1')
        .get(sessionId, turnKey, itemId, field);
      if (!last) return { text: '', offset, total: 0, done: true };
      const total = int(last.total);
      const start = Math.min(Math.max(0, offset), total);
      const rows = sql(`SELECT offset,text FROM session_blobs WHERE session_id=? AND turn_key=? AND item_id=? AND field=?
        AND offset<? AND offset+chars>? ORDER BY offset`).all(sessionId, turnKey, itemId, field, start + size, start);
      let text = '';
      for (const row of rows) text += String(row.text).slice(Math.max(0, start - int(row.offset)));
      text = text.slice(0, size);
      return { text, offset: start, total, done: start + text.length >= total };
    },
    historyByThread({ provider, threadId }: { provider: string; threadId: string }) {
      return sql(`SELECT session_id AS sessionId, epoch, superseded_at AS supersededAt FROM agent_provider_identities
        WHERE provider=? AND account_scope='' AND thread_id=? ORDER BY bound_at`).all(provider, threadId)
        .map(row => ({ sessionId: String(row.sessionId), epoch: int(row.epoch), current: row.supersededAt === null }));
    },
    historyIdentities(sessionId: string) {
      return sql('SELECT epoch,provider,thread_id AS threadId,bound_at AS boundAt,superseded_at AS supersededAt FROM agent_provider_identities WHERE session_id=? ORDER BY epoch')
        .all(sessionId).map(row => ({ epoch: int(row.epoch), provider: String(row.provider), threadId: String(row.threadId),
          boundAt: int(row.boundAt), supersededAt: row.supersededAt === null ? null : int(row.supersededAt) }));
    },
    /**
     * Claim state of attachment paths (attachment-root relative): `live` while any session still
     * holds it, else when its last claim was released. Paths never claimed are left out.
     */
    attachmentClaims(paths: string[]) {
      const states: Array<{ path: string; live: boolean; releasedAt: number | null }> = [];
      for (const path of paths) {
        const row = sql(`SELECT SUM(released_at IS NULL) AS live, MAX(released_at) AS released, COUNT(*) AS claims
          FROM session_attachment_claims WHERE path=?`).get(path);
        if (!row || !int(row.claims)) continue;
        states.push({ path, live: int(row.live) > 0, releasedAt: row.released === null ? null : int(row.released) });
      }
      return states;
    },
    /** Drops released claims of files already removed; a live claim keeps its rows. */
    forgetAttachments(paths: string[]) {
      immediate(db, () => {
        for (const path of paths) {
          sql(`DELETE FROM session_attachment_claims WHERE path=?1 AND NOT EXISTS
            (SELECT 1 FROM session_attachment_claims WHERE path=?1 AND released_at IS NULL)`).run(path);
        }
      });
    },
  };
}

export type HistoryRepository = ReturnType<typeof historyRepository>;
export type HistoryCall = { [K in keyof HistoryRepository]: { method: K; args: Parameters<HistoryRepository[K]> } }[keyof HistoryRepository];
export type HistoryState = { [K in keyof HistoryRepository]: (...args: Parameters<HistoryRepository[K]>) => Promise<ReturnType<HistoryRepository[K]>> };
