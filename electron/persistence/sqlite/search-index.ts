import { join } from 'node:path';
import { runFileOperationWithWindowsRetry } from '../../shared/windows-retry-file-operations.js';
import { rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { checkIntegrity, configureWriter, connect, immediate } from './kernel.js';
import { protect, regular, type Kind } from './files.js';
import { describeError, StorageError } from './errors.js';
import type { Sources } from './search-sources.js';
import type { SearchScope } from '../board-access.js';

const schema = `CREATE TABLE progress(profile TEXT PRIMARY KEY, runtime INTEGER NOT NULL, app INTEGER NOT NULL) STRICT;
  CREATE TABLE docs(id INTEGER PRIMARY KEY,key TEXT UNIQUE NOT NULL,owner TEXT NOT NULL,digest TEXT NOT NULL) STRICT;
  CREATE INDEX file_keys ON docs(key) WHERE json_extract(key,'$[0]') IN ('memory','space');
  CREATE INDEX ownership ON docs(owner) WHERE owner<>'';
  CREATE VIRTUAL TABLE words USING fts5(tokens, tokenize='unicode61', content='', contentless_delete=1);
  CREATE VIRTUAL TABLE grams USING fts5(tokens, tokenize='trigram', content='', contentless_delete=1);
  PRAGMA user_version=1`;

const han = /\p{Script=Han}+/gu;
function tokens(text: string) {
  const short = new Set<string>();
  const runs = text.match(han) ?? [];
  for (const run of runs) {
    const chars = [...run];
    for (let i = 0; i < chars.length; i++) {
      short.add(chars[i]);
      if (i) short.add(chars[i-1] + chars[i]);
    }
  }
  const latin = text.replace(han, ' ');
  const split = latin.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2');
  return [latin + ' ' + (split === latin ? '' : split) + ' ' + [...short].join(' '), runs.join(' ')];
}

// Only quoted literals joined by host operators. Punctuation is a separator, never FTS syntax.
function queryTerms(input: string) {
  const words: string[] = [], grams: string[] = [];
  const quote = (s: string) => '"' + s.replaceAll('"', '""') + '"';
  for (const term of input.match(han) ?? []) ([...term].length < 3 ? words : grams).push(quote(term));
  for (const term of input.replace(han, ' ').match(/[\p{L}\p{N}]+/gu) ?? []) words.push(quote(term));
  return [words.join(' AND '), grams.join(' AND ')];
}

export class Gap extends Error {}
const incompatible = () => new StorageError('INCOMPATIBLE', 'Invalid search index');
const suffixes = ['-wal','-shm','-journal',''];

export class SearchIndex {
  private db?: DatabaseSync;
  private readonly path: string;
  private statements?: ReturnType<typeof prepare>;
  constructor(private readonly sources: Sources, private readonly profile: string) {
    this.path = join(sources.root, 'search.db');
  }

  close() {
    this.statements = undefined;
    this.db?.close();
    this.db = undefined;
  }

  get isOpen() { return !!this.statements && !!this.db?.isOpen; }

  open(reset: boolean) {
    try {
      this.openChecked(reset);
    } catch (err) {
      // In particular, a failed WAL exclusivity probe must release its own connection.
      this.close();
      throw err;
    }
  }

  private openChecked(reset: boolean) {
    if (this.statements && !reset && regular(this.path)?.nlink === 1) return;
    this.close();
    for (const suffix of suffixes) {
      if ((regular(this.path + suffix)?.nlink ?? 1) !== 1) throw new StorageError('INVALID_PROFILE', 'Linked search database');
    }
    if (regular(this.path)) {
      try {
        const db = this.db = connect(this.path, 'write');
        db.exec('PRAGMA busy_timeout=100');
        if (!reset) {
          if (db.prepare('PRAGMA user_version').get()?.user_version !== 1) throw incompatible();
          checkIntegrity(db);
          const ddl = new Set(db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL").all().map(r => r.sql));
          if (schema.split(';').map(s => s.trim()).some(s => s.startsWith('CREATE') && !ddl.has(s))) throw incompatible();
          const stmts = prepare(db);
          const state = stmts.state.get();
          if (state?.profile !== this.profile || Number(state.runtime) < 0) throw incompatible();
          db.exec("INSERT INTO words(words) VALUES('integrity-check'); INSERT INTO grams(grams) VALUES('integrity-check')");
          this.configure(db);
          this.statements = stmts;
          return;
        }
      } catch (err) {
        if (!['CORRUPT','INCOMPATIBLE'].includes(describeError(err).code) && (err as { errcode?: number }).errcode !== 1) throw err;
      }
      // The Profile lock fences all host connections. Also refuse a busy SQLite file
      // (e.g. an external inspector), including WAL readers, before dropping the handle.
      try {
        this.db?.exec('PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE; ROLLBACK');
      } catch (err) {
        if (describeError(err).code !== 'CORRUPT') throw err;
      }
      this.close();
    }
    for (const suffix of suffixes) {
      runFileOperationWithWindowsRetry(() => rmSync(this.path + suffix, { force: true }));
    }
    const db = this.db = connect(this.path, 'create');
    protect(this.path);
    this.configure(db);
    immediate(db, () => {
      db.exec(schema);
      db.prepare('INSERT INTO progress VALUES(?,-1,-1)').run(this.profile);
    });
    this.statements = prepare(db);
  }

  private configure(db: DatabaseSync) {
    configureWriter(db);
    db.exec('PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=100');
    if (db.prepare('PRAGMA synchronous').get()?.synchronous !== 1) throw incompatible();
  }

  state() {
    const row = this.statements!.state.get()!;
    return { runtime: Number(row.runtime), 'app-state': Number(row.app) };
  }

  save(runtime: number, app: number) {
    const stmt = this.db!.prepare('UPDATE progress SET runtime=?,app=?');
    stmt.setReadBigInts(true);
    stmt.run(runtime, app);
  }

  files() {
    return this.db!.prepare(`SELECT key FROM docs WHERE json_extract(key,'$[0]') IN ('memory','space')`).all().map(x => String(x.key));
  }

  batch(keys: string[], advance?: { kind: Kind; seq: number }) {
    const sql = this.statements!;
    if (keys.some(k => k.startsWith('["promote",'))) throw new Gap();
    const updates = [...new Set(keys)].map(key => ({ key, doc: this.sources.read(key) }));
    immediate(this.db!, () => {
      const remove = (id: number) => {
        sql.unword.run(id);
        sql.ungram.run(id);
        sql.remove.run(id);
      };
      for (const { key, doc } of updates) {
        const old = sql.old.get(key);
        if (!doc && (key.startsWith('["session",') || key.startsWith('["task",'))) {
          for (const row of sql.owned.all(key)) remove(Number(row.id));
        }
        if (old && old.digest === doc?.digest && old.owner === doc?.owner) continue;
        if (old) remove(Number(old.id));
        if (doc) {
          const id = sql.add.run(key, doc.owner, doc.digest).lastInsertRowid;
          const [words, grams] = tokens(doc.body);
          sql.words.run(id, words);
          if (grams) sql.grams.run(id, grams);
        }
      }
      if (advance) (advance.kind === 'runtime' ? sql.runtime : sql.app).run(advance.seq);
    });
  }

  query(input: string, cancel: Int32Array, scope?: SearchScope) {
    const start = performance.now();
    const [word, gram] = queryTerms(input);
    const hits: { label: string; snippet: string }[] = [];
    let truncated = false;
    if (word || gram) {
      const table = word ? 'words' : 'grams';
      const both = word && gram;
      // Merge ordered FTS posting lists instead of restarting a trigram scan per word hit.
      const stmt = this.db!.prepare(`SELECT d.key,d.digest,f.pos FROM (
          SELECT rowid AS pos FROM ${table} WHERE ${table} MATCH ? AND rowid<?
          ${both ? 'INTERSECT SELECT rowid AS pos FROM grams WHERE grams MATCH ? AND rowid<?' : ''}
          ORDER BY pos DESC LIMIT 64
        ) f CROSS JOIN docs d ON d.id=f.pos ORDER BY f.pos DESC`);
      let before = Number.MAX_SAFE_INTEGER;
      for (let i = 0; i < 16; i++) {
        if (Atomics.load(cancel, 0)) throw new Error('cancelled');
        const rows = stmt.all(word || gram, before, ...(both ? [gram,before] : []));
        for (const row of rows) {
          if (Atomics.load(cancel, 0)) throw new Error('cancelled');
          const doc = this.sources.read(String(row.key), scope);
          if (!doc || doc.digest !== row.digest) continue;
          const body = doc.body.slice(doc.body.indexOf('\n') + 1);
          const pos = body.toLowerCase().indexOf(input.toLowerCase());
          const from = Math.max(0, pos - 48);
          hits.push({ label: doc.label.slice(0,160), snippet: (from ? '…' : '') + body.slice(from, from + 240) + (body.length > from + 240 ? '…' : '') });
          if (hits.length === 50) break;
        }
        if (hits.length === 50 || rows.length < 64) break;
        before = Number(rows.at(-1)!.pos);
        truncated = i === 15;
      }
    }
    return { hits, truncated, dbMs: performance.now() - start };
  }
}

function prepare(db: DatabaseSync) {
  // FTS shadow-table writes can leave a 64-bit lastInsertRowid even on DELETE.
  const change = (sql: string) => {
    const stmt = db.prepare(sql);
    stmt.setReadBigInts(true);
    return stmt;
  };
  return {
    state: db.prepare('SELECT * FROM progress'),
    runtime: change('UPDATE progress SET runtime=?'), app: change('UPDATE progress SET app=?'),
    old: db.prepare('SELECT * FROM docs WHERE key=?'),
    owned: db.prepare("SELECT id FROM docs WHERE owner=? AND owner<>''"),
    add: db.prepare('INSERT INTO docs(key,owner,digest) VALUES(?,?,?)'),
    remove: change('DELETE FROM docs WHERE id=?'),
    words: change('INSERT INTO words(rowid,tokens) VALUES(?,?)'),
    grams: change('INSERT INTO grams(rowid,tokens) VALUES(?,?)'),
    unword: change('DELETE FROM words WHERE rowid=?'),
    ungram: change('DELETE FROM grams WHERE rowid=?'),
  };
}
