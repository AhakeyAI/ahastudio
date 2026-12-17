import { DatabaseSync } from 'node:sqlite';
import { isMainThread } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { StorageError } from './errors.js';

const flags = { create: 'rwc', write: 'rw', read: 'ro', immutable: 'ro&immutable=1' };
export function connect(path: string, mode: keyof typeof flags): DatabaseSync {
  const readOnly = mode === 'read' || mode === 'immutable';
  if (isMainThread && !(process.type === 'utility' && readOnly)) throw new Error('SQLite requires a worker');
  // Never use immutable on a live WAL: it ignores commits not checkpointed into the base file.
  const db = new DatabaseSync(`${pathToFileURL(path).href}?mode=${flags[mode]}`, { readOnly });
  try {
    db.exec('PRAGMA busy_timeout=1000; PRAGMA foreign_keys=ON; PRAGMA mmap_size=0; PRAGMA trusted_schema=OFF');
    if (readOnly) db.exec('PRAGMA query_only=ON');
    else db.exec('PRAGMA checkpoint_fullfsync=ON');
    return db;
  } catch (error) { db.close(); throw error; }
}

export function configureWriter(db: DatabaseSync) {
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
  for (const [name, expected] of Object.entries({ journal_mode: 'wal', synchronous: 2, checkpoint_fullfsync: 1, foreign_keys: 1, mmap_size: 0 })) {
    const row = db.prepare(`PRAGMA ${name}`).get();
    if (!row || Object.values(row)[0] !== expected) throw new Error(`Unsupported SQLite setting: ${name}`);
  }
}

export function immediate<T>(db: DatabaseSync, fn: () => T): T {
  if (fn.constructor.name === 'AsyncFunction') throw new TypeError('Async transaction');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    if (result && typeof (result as { then?: unknown }).then === 'function') throw new TypeError('Async transaction');
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function checkIntegrity(db: DatabaseSync) {
  const rows = db.prepare('PRAGMA quick_check').all();
  if (rows.length !== 1 || rows[0].quick_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new StorageError('CORRUPT', 'Database integrity check failed');
  }
}

// Connection-local capability probe. No writes to profile tables or FTS extension loading.
export function probe(db: DatabaseSync) {
  const stmt = db.prepare('SELECT 9223372036854775807 AS n');
  stmt.setReadBigInts(true);
  if (stmt.get()?.n !== 9223372036854775807n) throw new Error('Unsafe integer binding');
  db.exec(`CREATE TEMP TABLE rollback_check(n INTEGER UNIQUE)`);
  try {
    immediate(db, () => db.exec('INSERT INTO rollback_check VALUES(1),(1)'));
  } catch (err) {
    if ((err as { errcode?: number }).errcode !== 2067) throw err;
  }
  if (db.isTransaction || db.prepare('SELECT * FROM rollback_check').get()) throw new Error('Rollback failed');
  db.exec(`DROP TABLE rollback_check;
    CREATE VIRTUAL TABLE temp.words USING fts5(text);
    CREATE VIRTUAL TABLE temp.vocab USING fts5vocab(words,'row');
    INSERT INTO words VALUES ('hello');`);
  if (db.prepare('SELECT term FROM vocab').get()?.term !== 'hello') throw new Error('FTS5 failed');
  db.exec(`DROP TABLE vocab; DROP TABLE words;
    CREATE VIRTUAL TABLE temp.grams USING fts5(text, tokenize='trigram');
    INSERT INTO grams VALUES ('修复数据库迁移失败')`);
  const trigram = !!db.prepare("SELECT rowid FROM grams WHERE grams MATCH '数据库'").get();
  // P5 uses a bounded literal scan for short queries inside an already authorized scope.
  const shortQuery = !!db.prepare('SELECT rowid FROM grams WHERE instr(text, ?) > 0').get('迁移');
  db.exec('DROP TABLE grams');
  if (!trigram || !shortQuery) throw new Error('FTS probe failed');
  return { node: process.versions.node, sqlite: String(db.prepare('SELECT sqlite_version() AS v').get()?.v), trigram, shortQuery };
}
