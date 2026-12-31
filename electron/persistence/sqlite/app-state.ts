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
type Project = { projectId: string; commonDir: string; identity: string; lastActive: number };
type History = { id: string; at: number; undoable: boolean; by: { kind: string; of?: string } };
type SalvageWrite = { revision: number; document: Json };
const salvageDomain = (scope: string) => 'memory:salvage:' + scope;
const journalDomain = 'memory:journal';
const agentModelsPrefix = 'agent-models:';
const objectivePrefix = 'objective:';
const trustPrefix = 'person-trust:';
const deliveriesPrefix = 'git-deliveries:';
const templatePrefix = 'workstream-template:';
const forgeLinkPrefix = 'forge:link:';
// One HTML widget: its record, its state, and one document per version (big ones are read alone).
const widgetPrefix = 'widget:';
const widgetStateDomain = (id: string) => 'widget-state:' + id;
const widgetHtmlDomain = (id: string, version: number) => `widget-html:${id}:${version}`;
const widgetSnapshot = (id: string, version: number) => `widget-snapshot:${id}:${version}`;
// app_secrets has two owners: the settings document (these names) and Forge tokens (this prefix, then the host).
const settingsSecrets: readonly string[] = ['voicePolishApiKeyEncrypted', 'xfyunAsrEncrypted'];
const forgeTokenPrefix = 'forge:token:';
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

export function verifyAppTables(db: DatabaseSync) {
  const found = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name));
  for (const table of ['state_documents', 'state_document_parts', 'app_secrets', 'worktree_setups', 'memory_projects',
    'memory_history', 'file_operations', 'memory_tidy_up_state', 'memory_tidy_up_runs']) {
    if (!found.has(table)) throw new StorageError('CORRUPT', `Missing application table: ${table}`);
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
      const schema = 'CREATE TABLE models(provider TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT';
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      const objects = db.prepare('SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL').all();
      if (version === 0 && !objects.length) {
        immediate(db, () => db.exec(`${schema}; PRAGMA user_version=1`));
      } else if (version !== 1 || objects.length !== 1 || objects[0].sql !== schema) {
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
      for (const name of settingsSecrets) {
        const row = db.prepare('SELECT ciphertext FROM app_secrets WHERE name=?').get(name);
        if (row) secrets[name] = String(row.ciphertext);
      }
      return { ...read('settings'), secrets };
    },
    saveSettings({ document, secrets, revision }: SettingsWrite) {
      if (Object.keys(document).some(k => /apiKey|xfyunAsr/i.test(k)) ||
          Object.keys(secrets).some(k => !settingsSecrets.includes(k))) {
        throw new StorageError('INVALID_PROFILE', 'Unexpected credential field');
      }
      return immediate(db, () => {
        const next = save('settings', revision, document);
        for (const name of settingsSecrets) db.prepare('DELETE FROM app_secrets WHERE name=?').run(name);
        for (const [name, value] of Object.entries(secrets)) db.prepare('INSERT INTO app_secrets VALUES (?,?)').run(name, value);
        return next;
      });
    },
    readForgeSecrets(): { host: string; ciphertext: string }[] {
      return db.prepare('SELECT name,ciphertext FROM app_secrets WHERE substr(name,1,?)=? ORDER BY name').all(forgeTokenPrefix.length, forgeTokenPrefix)
        .map(row => ({ host: String(row.name).slice(forgeTokenPrefix.length), ciphertext: String(row.ciphertext) }));
    },
    saveForgeSecret({ host, ciphertext }: { host: string; ciphertext: string }) {
      // Current GitHub / GitLab tokens have a `_` or `-`, so requiring plain base64 catches one passed unencrypted.
      if (!/^[a-z0-9.-]+(?::\d+)?$/.test(host) || !/^[A-Za-z0-9+/]+={0,2}$/.test(ciphertext)) {
        throw new StorageError('INVALID_PROFILE', 'Invalid Forge credential');
      }
      db.prepare('INSERT INTO app_secrets VALUES (?,?) ON CONFLICT(name) DO UPDATE SET ciphertext=excluded.ciphertext')
        .run(forgeTokenPrefix + host, ciphertext);
    },
    deleteForgeSecret(host: string) {
      db.prepare('DELETE FROM app_secrets WHERE name=?').run(forgeTokenPrefix + host);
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
    projects(): Project[] {
      return db.prepare('SELECT project_id AS projectId, common_dir AS commonDir, identity, last_active AS lastActive FROM memory_projects').all() as Project[];
    },
    saveProject(p: Project) {
      db.prepare(`INSERT INTO memory_projects VALUES (?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET last_active=excluded.last_active`)
        .run(p.projectId, p.commonDir, p.identity, p.lastActive);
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
    readObjectives(): { workstreamId: string; objective: Json }[] {
      return db.prepare('SELECT domain,payload FROM state_documents WHERE substr(domain,1,?)=?').all(objectivePrefix.length, objectivePrefix)
        .map(row => ({ workstreamId: String(row.domain).slice(objectivePrefix.length), objective: parse<Json>(row.payload) }));
    },
    saveObjective({ workstreamId, objective }: { workstreamId: string; objective: Json | null }) {
      const domain = objectivePrefix + workstreamId;
      immediate(db, () => {
        if (objective) save(domain, read(domain).revision, objective);
        else db.prepare('DELETE FROM state_documents WHERE domain=?').run(domain);
      });
    },
    readTrust(): { scope: string; values: unknown }[] {
      return db.prepare('SELECT domain,payload FROM state_documents WHERE substr(domain,1,?)=?').all(trustPrefix.length, trustPrefix)
        .map(row => ({ scope: String(row.domain).slice(trustPrefix.length), values: parse<Json>(row.payload).values }));
    },
    saveTrust({ scope, values }: { scope: string; values: string[] }) {
      const domain = trustPrefix + scope;
      immediate(db, () => {
        if (values.length) save(domain, read(domain).revision, { values });
        else db.prepare('DELETE FROM state_documents WHERE domain=?').run(domain);
      });
    },
    readDeliveries(): { workstreamId: string; entries: unknown }[] {
      return db.prepare('SELECT domain,payload FROM state_documents WHERE substr(domain,1,?)=?').all(deliveriesPrefix.length, deliveriesPrefix)
        .map(row => ({ workstreamId: String(row.domain).slice(deliveriesPrefix.length), entries: parse<Json>(row.payload).entries }));
    },
    saveDeliveries({ workstreamId, entries }: { workstreamId: string; entries: Json[] }) {
      const domain = deliveriesPrefix + workstreamId;
      immediate(db, () => {
        if (entries.length) save(domain, read(domain).revision, { entries });
        else db.prepare('DELETE FROM state_documents WHERE domain=?').run(domain);
      });
    },
    /** The pull request of a conversation or Workstream (`owner`): the reference only. */
    readForgeLinks(): { owner: string; link: Json }[] {
      return db.prepare('SELECT domain,payload FROM state_documents WHERE substr(domain,1,?)=?').all(forgeLinkPrefix.length, forgeLinkPrefix)
        .map(row => ({ owner: String(row.domain).slice(forgeLinkPrefix.length), link: parse<Json>(row.payload) }));
    },
    saveForgeLink({ owner, link }: { owner: string; link: Json | null }) {
      const domain = forgeLinkPrefix + owner;
      immediate(db, () => {
        if (link) save(domain, read(domain).revision, link);
        else db.prepare('DELETE FROM state_documents WHERE domain=?').run(domain);
      });
    },
    /** What the person was already told about their linked pull requests. */
    readForgeAlerts(): Json | null {
      return read('forge:alerts').document;
    },
    saveForgeAlerts(document: Json) {
      immediate(db, () => { save('forge:alerts', read('forge:alerts').revision, document); });
    },
    /** The issues conversations and Workstreams work on: the references only. */
    readForgeIssues(): Json | null {
      return read('forge:issues').document;
    },
    saveForgeIssues(document: Json) {
      immediate(db, () => { save('forge:issues', read('forge:issues').revision, document); });
    },
    /** Which template a Workstream was created from; it cannot be worked out later. */
    saveWorkstreamTemplate({ workstreamId, template }: { workstreamId: string; template: { id: string; version: number } | null }) {
      const domain = templatePrefix + workstreamId;
      immediate(db, () => {
        if (template) save(domain, read(domain).revision, template);
        else db.prepare('DELETE FROM state_documents WHERE domain=?').run(domain);
      });
    },
    readWidgets(): Json[] {
      return db.prepare("SELECT payload FROM state_documents WHERE domain>='widget:' AND domain<'widget;'").all().map(row => parse<Json>(row.payload));
    },
    readWidgetHtml({ id, version }: { id: string; version: number }): string | null {
      const { document } = read(widgetHtmlDomain(id, version));
      return typeof document?.html === 'string' ? document.html : null;
    },
    readWidgetState(id: string) { return read(widgetStateDomain(id)); },
    readWidgetVersion({ id, version }: { id: string; version: number }) {
      const { document } = read(widgetHtmlDomain(id, version));
      const snapshot = read(widgetSnapshot(id, version)).document;
      return {
        html: typeof document?.html === 'string' ? document.html : null,
        restoredFrom: typeof document?.restoredFrom === 'number' ? document.restoredFrom : null,
        snapshot: snapshot ? { at: Number(snapshot.at), revision: Number(snapshot.revision), value: snapshot.value as Json } : null,
      };
    },
    /** The record, and with it (all or none) a new version. */
    saveWidget({ id, record, version }: { id: string; record: Json; version?: {
      number: number; html: string; restore?: { from: number; revision: number; mode: 'snapshot' | 'keep' | 'empty' };
    } }) {
      immediate(db, () => {
        const domain = widgetPrefix + id;
        const current = read(domain);
        if (version) {
          const previous = version.number - 1;
          if ((current.document?.latest ?? 0) !== previous || record.latest !== version.number) conflict();
          const state = read(widgetStateDomain(id));
          if (previous) save(widgetSnapshot(id, previous), 0, {
            at: record.updatedAt, revision: state.revision, value: state.document ?? {},
          });
          const restore = version.restore;
          if (restore) {
            const { from, revision, mode } = restore;
            if (revision !== state.revision || from < 1 || from >= previous ||
                read(widgetHtmlDomain(id, from)).document?.html !== version.html) conflict();
            const value = mode === 'snapshot' ? read(widgetSnapshot(id, from)).document?.value as Json | undefined
              : mode === 'keep' ? state.document ?? {} : {};
            if (!value) conflict();
            save(widgetStateDomain(id), revision, value);
          }
          save(widgetHtmlDomain(id, version.number), 0, { html: version.html, ...(restore && { restoredFrom: restore.from }) });
        }
        save(domain, current.revision, record);
      });
    },
    saveWidgetState({ id, revision, value }: { id: string; revision: number; value: Json }) {
      return immediate(db, () => save(widgetStateDomain(id), revision, value));
    },
    deleteWidgets(ids: string[]) {
      immediate(db, () => {
        const one = db.prepare('DELETE FROM state_documents WHERE domain=?');
        const versions = db.prepare('DELETE FROM state_documents WHERE domain>=? AND domain<?');
        for (const id of ids) {
          one.run(widgetPrefix + id);
          one.run(widgetStateDomain(id));
          versions.run(`widget-html:${id}:`, `widget-html:${id};`);
          versions.run(`widget-snapshot:${id}:`, `widget-snapshot:${id};`);
        }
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
    readModels(): Record<string, unknown> {
      try { return modelCache(root, cache => {
        checkIntegrity(cache);
        return Object.fromEntries(cache.prepare('SELECT * FROM models').all().map(r => [String(r.provider), parse(r.payload)]));
      }); } catch { return {}; }
    },
    saveModels({ provider, models }: { provider: string; models: unknown[] }) {
      const space = statfsSync(root);
      if (space.bavail * space.bsize < 256 * 1024 * 1024) return;
      modelCache(root, cache => { cache.prepare('INSERT OR REPLACE INTO models VALUES (?,?)').run(provider, JSON.stringify(models)); });
    },
  };
}

export type AppRepository = ReturnType<typeof appRepository>;
export type AppCall = { [K in keyof AppRepository]: { method: K; args: Parameters<AppRepository[K]> } }[keyof AppRepository];
export type AppState = { [K in keyof AppRepository]: (...args: Parameters<AppRepository[K]>) => Promise<ReturnType<AppRepository[K]>> };
