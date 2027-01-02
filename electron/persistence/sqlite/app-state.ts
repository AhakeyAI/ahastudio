import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { lstatSync, mkdirSync, rmSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { checkIntegrity, connect, immediate } from './kernel.js';
import { describeError, StorageError } from './errors.js';
import { protect } from './files.js';
import { runFileOperationWithWindowsRetry } from '../../shared/windows-retry-file-operations.js';

// Only the worker constructs this repository. No SQL or functions in RPC.
type Json = Record<string, unknown>;
type SettingsWrite = { revision: number; document: Json; secrets: Record<string, string> };
type WorkspaceWrite = { revision: number; document: Json; windows: Json[] };
type Setup = { revision: string; command: string; trustedHead: string | null };
type Project = { projectId: string; commonDir: string; identity: string; lastActive: number; kind?: 'git' | 'folder'; folderRoot?: string | null };
type History = { id: string; at: number; undoable: boolean; by: { kind: string; of?: string } };
type SalvageWrite = { revision: number; document: Json };
const salvageDomain = (scope: string) => 'memory:salvage:' + scope;
const journalDomain = 'memory:journal';
const agentModelsPrefix = 'agent-models:';
type Operation = { salvage?: SalvageWrite; id: string; scope: string; path: string; before: string | null; after: string; row: History | null };
type Run = { seq?: number; startedAt: number; endedAt?: number; error?: string };
type Tidy = { runs: Run[] };

function conflict(): never { throw new StorageError('CONFLICT', 'State changed; refresh before retrying'); }
const parse = <T>(text: unknown): T => JSON.parse(String(text));

// Created in the same transaction as schema_meta, before publishing either DB.
export function createAppTables(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE state_documents(domain TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
    CREATE TABLE state_document_parts(domain TEXT NOT NULL REFERENCES state_documents(domain), part_key TEXT NOT NULL,
      ordinal INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(domain,part_key)) STRICT;
    CREATE INDEX layout_order ON state_document_parts(domain,ordinal);
    CREATE TABLE app_secrets(name TEXT PRIMARY KEY, ciphertext TEXT NOT NULL) STRICT;
    CREATE TABLE worktree_setups(common_dir TEXT PRIMARY KEY, revision TEXT NOT NULL, command TEXT NOT NULL, trusted_head TEXT) STRICT;
    CREATE TABLE memory_projects(project_id TEXT PRIMARY KEY, common_dir TEXT UNIQUE NOT NULL, identity TEXT UNIQUE NOT NULL,
      last_active INTEGER NOT NULL) STRICT;
    CREATE TABLE memory_history(seq INTEGER PRIMARY KEY, scope TEXT NOT NULL, id TEXT UNIQUE NOT NULL, created_at INTEGER NOT NULL,
      undoable INTEGER NOT NULL, undone_at INTEGER, payload TEXT NOT NULL) STRICT;
    CREATE INDEX history_scope ON memory_history(scope,seq DESC);
    CREATE TABLE file_operations(id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, payload TEXT NOT NULL) STRICT;
    CREATE TABLE memory_tidy_up_state(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL) STRICT;
    CREATE TABLE memory_tidy_up_runs(seq INTEGER PRIMARY KEY, scope TEXT NOT NULL REFERENCES memory_tidy_up_state(scope),
      started_at INTEGER NOT NULL, ended_at INTEGER, error TEXT) STRICT;
    CREATE INDEX tidy_scope ON memory_tidy_up_runs(scope,seq DESC);
  `);
}

export function migrateAppV2(db: DatabaseSync) {
  db.exec(`
    ALTER TABLE memory_projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'git' CHECK(kind IN ('git','folder'));
    ALTER TABLE memory_projects ADD COLUMN folder_root TEXT;
    CREATE UNIQUE INDEX memory_projects_folder_root ON memory_projects(folder_root) WHERE folder_root IS NOT NULL;
    CREATE TABLE snapshot_workspaces(workspace_id TEXT PRIMARY KEY, root_path TEXT UNIQUE NOT NULL,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
    CREATE TABLE snapshot_records(workspace_id TEXT NOT NULL REFERENCES snapshot_workspaces(workspace_id) ON DELETE CASCADE,
      snapshot_id TEXT NOT NULL, parent_id TEXT,
      trigger TEXT NOT NULL CHECK(trigger IN ('manual','pre-turn','post-turn','pre-restore','import')),
      label TEXT NOT NULL DEFAULT '', agent_id TEXT, turn_key TEXT,
      file_count INTEGER NOT NULL CHECK(file_count >= 0), total_bytes INTEGER NOT NULL CHECK(total_bytes >= 0),
      created_at INTEGER NOT NULL, pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
      PRIMARY KEY(workspace_id,snapshot_id)) STRICT;
    CREATE TABLE snapshot_stat_cache(workspace_id TEXT NOT NULL REFERENCES snapshot_workspaces(workspace_id) ON DELETE CASCADE,
      rel_path TEXT NOT NULL, mtime_ns INTEGER NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL,
      PRIMARY KEY(workspace_id,rel_path)) STRICT;
  `);
}

export function verifyAppTables(db: DatabaseSync) {
  const found = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  const required = ['state_documents', 'state_document_parts', 'app_secrets', 'worktree_setups', 'memory_projects',
    'memory_history', 'file_operations', 'memory_tidy_up_state', 'memory_tidy_up_runs'];
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 2) required.push('snapshot_workspaces', 'snapshot_records', 'snapshot_stat_cache');
  for (const table of required) {
    if (!found.has(table)) throw new StorageError('CORRUPT', `Missing application table: ${table}`);
  }
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 2) {
    const columns = new Set(db.prepare('PRAGMA table_info(memory_projects)').all().map(row => String(row.name)));
    if (!columns.has('kind') || !columns.has('folder_root')) throw new StorageError('CORRUPT', 'Missing memory project v2 columns');
  }
}

function clearModels(root: string) {
  const dir = join(root, 'caches');
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const suffix of ['-wal', '-shm', '-journal', '']) {
    runFileOperationWithWindowsRetry(() => rmSync(join(dir, 'model-catalog.db' + suffix), { force: true }));
  }
}

function modelCache<T>(root: string, use: (db: DatabaseSync) => T) {
  const dir = join(root, 'caches');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'model-catalog.db');
  const run = () => {
    const db = connect(path, 'create');
    try {
      protect(path);
      const schema = 'CREATE TABLE models(provider TEXT PRIMARY KEY, payload TEXT NOT NULL, inputStamp TEXT NOT NULL) STRICT';
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      const objects = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all();
      if (version === 0 && !objects.length) {
        immediate(db, () => db.exec(`${schema}; PRAGMA user_version=2`));
      } else if (version !== 2 || objects.length !== 1 || objects[0].sql !== schema) {
        throw new StorageError('CORRUPT', 'Incompatible model cache');
      }
      return use(db);
    } finally { db.close(); }
  };
  try { return run(); }
  catch (error) {
    if (describeError(error).code !== 'CORRUPT' && !(error instanceof SyntaxError)) throw error;
    // Only this disposable cache may be rebuilt, after closing its only connection.
    clearModels(root);
    return run();
  }
}

export function appRepository(db: DatabaseSync, root: string) {
  const read = (domain: string) => {
    const row = db.prepare('SELECT revision,payload FROM state_documents WHERE domain=?').get(domain);
    return { revision: Number(row?.revision ?? 0), document: row ? parse<Json>(row.payload) : null };
  };
  const save = (domain: string, revision: number, doc: Json) => {
    if (read(domain).revision !== revision) conflict();
    db.prepare(`INSERT INTO state_documents VALUES (?,?,?) ON CONFLICT(domain) DO UPDATE SET
      revision=excluded.revision,payload=excluded.payload`).run(domain, revision + 1, JSON.stringify(doc));
    return revision + 1;
  };
  // A pending publication reserves its salvage revision until reconciled.
  const checkSalvage = (scope: string, revision: number) => {
    if (read(salvageDomain(scope)).revision !== revision ||
        db.prepare(`SELECT 1 FROM file_operations WHERE json_extract(payload,'$.scope')=?
          AND json_extract(payload,'$.salvage') IS NOT NULL`).get(scope)) conflict();
  };
  const history = (scope: string, row: History) => {
    if (row.by.kind === 'undo' && row.by.of) {
      const result = db.prepare('UPDATE memory_history SET undone_at=? WHERE scope=? AND id=? AND undoable=1 AND undone_at IS NULL')
        .run(row.at, scope, row.by.of);
      if (!result.changes) conflict();
    }
    db.prepare('INSERT INTO memory_history(scope,id,created_at,undoable,payload) VALUES (?,?,?,?,?)')
      .run(scope, row.id, row.at, Number(row.undoable), JSON.stringify(row));
  };
  return {
    readSettings() {
      const secrets: Record<string, string> = {};
      for (const row of db.prepare('SELECT * FROM app_secrets').all()) secrets[String(row.name)] = String(row.ciphertext);
      return { ...read('settings'), secrets };
    },
    saveSettings({ document, secrets, revision }: SettingsWrite) {
      if (Object.keys(document).some(k => /apiKey|xfyunAsr/i.test(k)) ||
          Object.keys(secrets).some(k => !['voicePolishApiKeyEncrypted', 'xfyunAsrEncrypted'].includes(k))) {
        throw new StorageError('INVALID_PROFILE', 'Unexpected credential field');
      }
      return immediate(db, () => {
        const next = save('settings', revision, document);
        db.exec('DELETE FROM app_secrets');
        for (const [name, value] of Object.entries(secrets)) db.prepare('INSERT INTO app_secrets VALUES (?,?)').run(name, value);
        return next;
      });
    },
    readWorkspace() {
      const { revision, document } = read('workspace');
      const windows = db.prepare("SELECT payload FROM state_document_parts WHERE domain='workspace' ORDER BY ordinal").all();
      return { revision, state: document && { ...document, windows: windows.map(w => parse<Json>(w.payload)) } };
    },
    saveWorkspace({ document, windows, revision }: WorkspaceWrite) {
      return immediate(db, () => {
        const next = save('workspace', revision, document);
        const upsert = db.prepare(`INSERT INTO state_document_parts VALUES ('workspace',?,?,?) ON CONFLICT(domain,part_key)
          DO UPDATE SET ordinal=excluded.ordinal,payload=excluded.payload WHERE ordinal<>excluded.ordinal OR payload<>excluded.payload`);
        const ids = new Set<string>();
        windows.forEach((win, ordinal) => {
          if (typeof win.id !== 'string' || ids.has(win.id)) throw new StorageError('INVALID_PROFILE', 'Invalid workspace window ID');
          ids.add(win.id);
          upsert.run(win.id, ordinal, JSON.stringify(win));
        });
        db.prepare("DELETE FROM state_document_parts WHERE domain='workspace' AND part_key NOT IN (SELECT value FROM json_each(?))")
          .run(JSON.stringify([...ids]));
        return next;
      });
    },
    readSetup(commonDir: string): Setup | null {
      const row = db.prepare('SELECT revision,command,trusted_head AS trustedHead FROM worktree_setups WHERE common_dir=?').get(commonDir);
      return row ? row as Setup : null;
    },
    saveSetup({ commonDir, command, revision }: { commonDir: string; command: string; revision: string }) {
      if (command) db.prepare('INSERT OR REPLACE INTO worktree_setups VALUES (?,?,?,NULL)').run(commonDir, revision, command);
      else db.prepare('DELETE FROM worktree_setups WHERE common_dir=?').run(commonDir);
    },
    trustSetup({ commonDir, revision, head }: { commonDir: string; revision: string; head: string }) {
      if (!db.prepare('UPDATE worktree_setups SET trusted_head=? WHERE common_dir=? AND revision=?').run(head, commonDir, revision).changes) conflict();
    },
    snapshotWorkspace(rootPath: string) {
      const id = createHash('sha256').update(rootPath).digest('hex');
      const now = Date.now();
      db.prepare(`INSERT INTO snapshot_workspaces(workspace_id,root_path,created_at,updated_at) VALUES(?,?,?,?)
        ON CONFLICT(workspace_id) DO UPDATE SET updated_at=excluded.updated_at`).run(id, rootPath, now, now);
      return id;
    },
    snapshotRoot(workspaceId: string): string | null {
      return String(db.prepare('SELECT root_path FROM snapshot_workspaces WHERE workspace_id=?').get(workspaceId)?.root_path ?? '') || null;
    },
    snapshotCache(workspaceId: string) {
      return db.prepare('SELECT rel_path AS path,CAST(mtime_ns AS TEXT) AS mtimeNs,size,sha256 FROM snapshot_stat_cache WHERE workspace_id=?')
        .all(workspaceId) as Array<{ path: string; mtimeNs: string; size: number; sha256: string }>;
    },
    snapshotActive(workspaceId: string) {
      const active = read('snapshot:active:' + workspaceId).document?.snapshotId;
      if (typeof active === 'string' || active === null) return active;
      const latest = db.prepare('SELECT snapshot_id FROM snapshot_records WHERE workspace_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(workspaceId);
      return latest ? String(latest.snapshot_id) : null;
    },
    snapshotActivate(workspaceId: string, snapshotId: string) {
      const key = 'snapshot:active:' + workspaceId;
      if (!db.prepare('SELECT 1 FROM snapshot_records WHERE workspace_id=? AND snapshot_id=?').get(workspaceId, snapshotId)) throw new Error('snapshot_missing');
      save(key, read(key).revision, { snapshotId });
    },
    snapshotList(workspaceId: string, limit = 100) {
      return db.prepare(`SELECT workspace_id AS workspaceId,snapshot_id AS snapshotId,parent_id AS parentId,trigger,label,
        agent_id AS agentId,turn_key AS turnKey,file_count AS fileCount,total_bytes AS totalBytes,
        created_at AS createdAt,pinned FROM snapshot_records WHERE workspace_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?`)
        .all(workspaceId, Math.max(limit, 1));
    },
    snapshotLabels(workspaceId: string, ids: string[]) {
      return db.prepare(`SELECT snapshot_id AS snapshotId,label,pinned FROM snapshot_records
        WHERE workspace_id=? AND snapshot_id IN (SELECT value FROM json_each(?))`)
        .all(workspaceId, JSON.stringify(ids)) as Array<{ snapshotId: string; label: string; pinned: number }>;
    },
    snapshotAllRecords() {
      return db.prepare('SELECT workspace_id AS workspaceId,snapshot_id AS snapshotId,pinned FROM snapshot_records').all() as Array<{ workspaceId: string; snapshotId: string; pinned: number }>;
    },
    snapshotStore(input: { workspaceId: string; snapshotId: string; parentId: string | null; trigger: string;
      label: string; agentId?: string | null; turnKey?: string | null; preserveBaseline?: boolean; fileCount: number; totalBytes: number;
      createdAt: number; pinned?: boolean; cache: Array<{ path: string; mtimeNs: string; size: number; sha256: string }> }) {
      immediate(db, () => {
        // Older workspaces fall back to their newest row. Freeze that choice (including
        // an empty history) before inserting a protection record, in this transaction.
        if (input.preserveBaseline) {
          const key = 'snapshot:active:' + input.workspaceId;
          const state = read(key);
          if (state.document?.snapshotId === undefined) {
            const latest = db.prepare('SELECT snapshot_id FROM snapshot_records WHERE workspace_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(input.workspaceId);
            save(key, state.revision, { snapshotId: latest ? String(latest.snapshot_id) : null });
          }
        }
        db.prepare(`INSERT OR IGNORE INTO snapshot_records(workspace_id,snapshot_id,parent_id,trigger,label,agent_id,turn_key,
          file_count,total_bytes,created_at,pinned) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
          .run(input.workspaceId, input.snapshotId, input.parentId, input.trigger, input.label,
            input.agentId ?? null, input.turnKey ?? null, input.fileCount, input.totalBytes, input.createdAt, input.pinned ? 1 : 0);
        const stmt = db.prepare(`INSERT INTO snapshot_stat_cache(workspace_id,rel_path,mtime_ns,size,sha256) VALUES(?,?,?,?,?)
          ON CONFLICT(workspace_id,rel_path) DO UPDATE SET mtime_ns=excluded.mtime_ns,size=excluded.size,sha256=excluded.sha256`);
        for (const row of input.cache) stmt.run(input.workspaceId, row.path, BigInt(row.mtimeNs), row.size, row.sha256);
        db.prepare(`DELETE FROM snapshot_stat_cache WHERE workspace_id=? AND rel_path NOT IN
          (SELECT value FROM json_each(?))`).run(input.workspaceId, JSON.stringify(input.cache.map(r => r.path)));
      });
    },
    snapshotPin(input: { workspaceId: string; snapshotId: string; pinned: boolean }) {
      return db.prepare('UPDATE snapshot_records SET pinned=? WHERE workspace_id=? AND snapshot_id=?')
        .run(input.pinned ? 1 : 0, input.workspaceId, input.snapshotId).changes > 0;
    },
    snapshotDelete(input: { workspaceId: string; snapshotIds: string[]; before: number }) {
      return immediate(db, () => {
        const deleted: string[] = [];
        const stmt = db.prepare('DELETE FROM snapshot_records WHERE workspace_id=? AND snapshot_id=? AND pinned=0 AND created_at<?');
        for (const id of input.snapshotIds) if (stmt.run(input.workspaceId, id, input.before).changes) deleted.push(id);
        return deleted;
      });
    },
    projects(): Project[] {
      return db.prepare('SELECT project_id AS projectId, common_dir AS commonDir, identity, last_active AS lastActive, kind, folder_root AS folderRoot FROM memory_projects').all() as Project[];
    },
    saveProject(p: Project) {
      db.prepare(`INSERT INTO memory_projects(project_id,common_dir,identity,last_active,kind,folder_root) VALUES (?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET common_dir=excluded.common_dir,identity=excluded.identity,last_active=excluded.last_active,kind=excluded.kind,folder_root=excluded.folder_root`)
        .run(p.projectId, p.commonDir, p.identity, p.lastActive, p.kind ?? 'git', p.folderRoot ?? null);
    },
    readAgentModels(): { workstreamId: string; settings: Json }[] {
      return db.prepare('SELECT domain,payload FROM state_documents WHERE substr(domain,1,?)=?').all(agentModelsPrefix.length, agentModelsPrefix)
        .map(row => ({ workstreamId: String(row.domain).slice(agentModelsPrefix.length), settings: parse<Json>(row.payload) }));
    },
    saveAgentModels({ workstreamId, settings }: { workstreamId: string; settings: Json | null }) {
      const domain = agentModelsPrefix + workstreamId;
      immediate(db, () => {
        if (settings) save(domain, read(domain).revision, settings);
        else db.prepare('DELETE FROM state_documents WHERE domain=?').run(domain);
      });
    },
    readSalvage(scope: string) { return read(salvageDomain(scope)); },
    readJournal() {
      const { document, revision } = read(journalDomain);
      if (!revision) return undefined;
      if (!document || (document.since !== null && !Number.isSafeInteger(document.since))) {
        throw new StorageError('CORRUPT', 'Invalid memory journal watermark');
      }
      return document.since as number | null;
    },
    initializeMemory({ since, records }: { since: number | null; records: { scope: string; document: Json }[] }) {
      immediate(db, () => {
        // The first journal row also marks the atomic adoption of both Profile v1 sidecars.
        save(journalDomain, 0, { since });
        for (const { scope, document } of records) save(salvageDomain(scope), 0, document);
      });
    },
    saveJournal(since: number) {
      immediate(db, () => save(journalDomain, read(journalDomain).revision, { since }));
    },
    appendHistory({ scope, row, salvage }: { scope: string; row: History | null; salvage?: SalvageWrite }) {
      immediate(db, () => {
        if (salvage) {
          checkSalvage(scope, salvage.revision);
          save(salvageDomain(scope), salvage.revision, salvage.document);
        }
        if (row) history(scope, row);
      });
    },
    history({ scope, before }: { scope: string; before?: number }) {
      return db.prepare('SELECT seq,payload FROM memory_history WHERE scope=? AND seq<? ORDER BY seq DESC LIMIT 100')
        .all(scope, before ?? Number.MAX_SAFE_INTEGER).map(row => ({ seq: Number(row.seq), row: parse<unknown>(row.payload) }));
    },
    pendingFiles() { return db.prepare('SELECT payload FROM file_operations').all().map(r => parse<Operation>(r.payload)); },
    beginFile(op: Operation) {
      if (op.salvage) checkSalvage(op.scope, op.salvage.revision);
      const result = db.prepare('INSERT INTO file_operations VALUES (?,?,?) ON CONFLICT DO NOTHING')
        .run(op.id, process.platform === 'win32' ? op.path.toLowerCase() : op.path, JSON.stringify(op));
      if (!result.changes) conflict();
    },
    finishFile({ id, applied }: { id: string; applied: boolean }) {
      immediate(db, () => {
        const pending = db.prepare('SELECT payload FROM file_operations WHERE id=?').get(id);
        if (!pending) conflict();
        const op = parse<Operation>(pending.payload);
        if (applied && op.salvage) save(salvageDomain(op.scope), op.salvage.revision, op.salvage.document);
        if (applied && op.row) history(op.scope, op.row);
        db.prepare('DELETE FROM file_operations WHERE id=?').run(id);
      });
    },
    readTidy(scope: string) {
      const row = db.prepare('SELECT * FROM memory_tidy_up_state WHERE scope=?').get(scope);
      const runs = db.prepare(`SELECT seq,started_at AS startedAt,ended_at AS endedAt,error FROM memory_tidy_up_runs
        WHERE scope=? ORDER BY seq DESC LIMIT 30`).all(scope).reverse().map(r => ({ seq: Number(r.seq), startedAt: Number(r.startedAt),
          ...(r.endedAt === null ? {} : { endedAt: Number(r.endedAt) }), ...(r.error ? { error: String(r.error) } : {}) }));
      return { revision: Number(row?.revision ?? 0), state: { ...(row ? parse<Json>(row.payload) : {}), runs } };
    },
    saveTidy({ scope, revision, state }: { scope: string; revision: number; state: Tidy }) {
      immediate(db, () => {
        const { runs, ...rest } = state;
        const current = db.prepare('SELECT revision FROM memory_tidy_up_state WHERE scope=?').get(scope);
        if ((current?.revision ?? 0) !== revision) conflict();
        db.prepare(`INSERT INTO memory_tidy_up_state VALUES (?,?,?) ON CONFLICT(scope) DO UPDATE SET revision=excluded.revision,payload=excluded.payload`)
          .run(scope, revision + 1, JSON.stringify(rest));
        // Rows returned by readTidy carry their durable identity. A timestamp is not an ID.
        const insert = db.prepare('INSERT INTO memory_tidy_up_runs(scope,started_at,ended_at,error) VALUES (?,?,?,?)');
        const finish = db.prepare(`UPDATE memory_tidy_up_runs SET ended_at=?,error=?
          WHERE scope=? AND seq=? AND started_at=? AND ended_at IS NULL`);
        for (const run of runs) {
          if (run.seq === undefined) insert.run(scope, run.startedAt, run.endedAt ?? null, run.error ?? null);
          else if (run.endedAt !== undefined) finish.run(run.endedAt, run.error ?? null, scope, run.seq, run.startedAt);
        }
      });
    },
    recoverTidy({ now, message }: { now: number; message: string }) {
      db.prepare('UPDATE memory_tidy_up_runs SET ended_at=?,error=? WHERE ended_at IS NULL').run(now, message);
    },
    clearModels() { clearModels(root); },
    readModels(stamped = false): Record<string, unknown> {
      try { return modelCache(root, cache => {
        checkIntegrity(cache);
        return Object.fromEntries(cache.prepare('SELECT * FROM models').all().map(r => [String(r.provider),
          stamped ? { inputStamp: r.inputStamp, models: parse(r.payload) } : parse(r.payload)]));
      }); } catch { return {}; }
    },
    saveModels({ provider, models, inputStamp = '' }: { provider: string; models: unknown[]; inputStamp?: string }) {
      const space = statfsSync(root);
      if (space.bavail * space.bsize < 256 * 1024 * 1024) return;
      modelCache(root, cache => { cache.prepare('INSERT OR REPLACE INTO models VALUES (?,?,?)').run(provider, JSON.stringify(models), inputStamp); });
    },
  };
}

export type AppRepository = ReturnType<typeof appRepository>;
export type AppCall = { [K in keyof AppRepository]: { method: K; args: Parameters<AppRepository[K]> } }[keyof AppRepository];
export type AppState = { [K in keyof AppRepository]: (...args: Parameters<AppRepository[K]>) => Promise<ReturnType<AppRepository[K]>> };
