import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup, type DatabaseSync } from 'node:sqlite';
import { writeFileDurableSync } from '../durable-file-write.js';
import { checkIntegrity, configureWriter, connect, immediate, probe } from './kernel.js';
import { StorageError } from './errors.js';
import { appRepository, createAppTables, verifyAppTables, type AppCall, type AppRepository } from './app-state.js';
import { createRuntimeTables, historyRepository, verifyRuntimeTables, type HistoryCall, type HistoryRepository } from './runtime-sessions.js';
import { createOrchestrationTables, orchestrationRepository, verifyOrchestrationTables, type OrchestrationCall,
  type OrchestrationRepository } from './runtime-orchestration.js';
import { RESTORE_MARKER } from './runtime-delivery.js';
import { checkSnapshotFiles, descriptorTemp, file, kinds, lockName, privateDir, protect, publish, readManifest,
  regular, restoreFiles, snapshotHashes, stage, stagingNames, verifySnapshot, type Kind, type Manifest } from './files.js';

import { createSearchChanges, verifySearchChanges } from './search-changes.js';

const version = 1;

function initialize(tmp: string, meta: Manifest, kind: Kind) {
  const db = connect(tmp, 'create');
  try {
    protect(tmp);
    db.exec('PRAGMA auto_vacuum=INCREMENTAL; PRAGMA synchronous=FULL');
    immediate(db, () => {
      db.exec(`CREATE TABLE schema_meta (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), profile_id TEXT NOT NULL,
        db_kind TEXT NOT NULL, db_id TEXT NOT NULL) STRICT`);
      db.prepare('INSERT INTO schema_meta VALUES (1,?,?,?)').run(meta.profileId, kind, meta.ids[kind]);
      if (kind === 'app-state') createAppTables(db);
      // Orchestration tables first: agent_sessions references workstreams.
      if (kind === 'runtime') createOrchestrationTables(db);
      if (kind === 'runtime') createRuntimeTables(db);
      createSearchChanges(db, kind);
      db.exec(`PRAGMA user_version=${version}`);
    });
    checkIntegrity(db);
  } finally { db.close(); }
}

function inspectDb(db: DatabaseSync, meta: Manifest, kind: Kind) {
  const v = db.prepare('PRAGMA user_version').get()?.user_version;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < version) {
    throw new StorageError('INCOMPATIBLE', 'Unsupported schema; recovery required');
  }
  if (v > version) return v; // Future layouts need not have schema_meta at all.
  const identity = db.prepare('SELECT * FROM schema_meta WHERE singleton=1').get();
  if (identity?.profile_id !== meta.profileId || identity.db_kind !== kind || identity.db_id !== meta.ids[kind]) {
    throw new StorageError('INVALID_PROFILE', 'Database identity mismatch');
  }
  checkIntegrity(db);
  if (kind === 'app-state') verifyAppTables(db);
  if (kind === 'runtime') {
    verifyOrchestrationTables(db);
    verifyRuntimeTables(db);
    if (!db.prepare('SELECT id FROM workstreams WHERE is_default=1').get()) throw new StorageError('CORRUPT', 'Default workstream missing');
  }
  verifySearchChanges(db, kind);
  return v;
}

// A normal read-only WAL connection may create -shm/-wal. With the profile lock held,
// inspect a clean file as immutable, or replay crash journals on a private copy only.
function inspect(dir: string, meta: Manifest, kind: Kind, standalone = false) {
  const path = file(dir, kind);
  if (!regular(path)) throw new StorageError('MISSING', 'Missing authoritative database');
  const journals = ['-wal', '-journal'].filter(suffix => regular(path + suffix)?.size);
  regular(`${path}-shm`);
  if (standalone && journals.length) throw new StorageError('INVALID_SNAPSHOT', 'Unexpected journal');
  const scratch = journals.length ? mkdtempSync(join(tmpdir(), 'aha-db-check-')) : undefined;
  try {
    const target = scratch ? file(scratch, kind) : path;
    if (scratch) {
      for (const suffix of ['', ...journals]) copyFileSync(path + suffix, target + suffix, constants.COPYFILE_FICLONE);
    }
    const db = connect(target, scratch ? 'write' : 'immutable');
    try { return inspectDb(db, meta, kind); } finally { db.close(); }
  } finally {
    if (scratch) {
      try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      catch (err) { process.emitWarning(`Could not remove SQLite inspection copy ${scratch}: ${err}`); }
    }
  }
}

function hasFutureSchema(dir: string, meta: Manifest, present: readonly Kind[]) {
  // A newer peer must not hide a missing or corrupt authoritative database.
  const versions = present.map(kind => inspect(dir, meta, kind));
  return versions.some(v => v > version);
}

async function validateSnapshot(source: string) {
  const meta = await verifySnapshot(source);
  for (const kind of kinds) {
    if (inspect(source, meta, kind, true) !== version) throw new StorageError('INCOMPATIBLE', 'Incompatible snapshot');
  }
  return meta;
}

function hasProfileContent(dir: string) {
  return readdirSync(dir).some(n => n !== lockName && !descriptorTemp.test(n));
}

function startBatch(dir: string, restore?: Awaited<ReturnType<typeof validateSnapshot>>): Manifest {
  if (!hasProfileContent(dir)) {
    const meta = restore ?? { state: 'initializing' as const, profileId: randomUUID(), ids: { 'app-state': randomUUID(), runtime: randomUUID() } };
    publish(dir, meta);
    return meta;
  }
  const meta = readManifest(dir);
  if (restore && (meta.state !== 'restoring' || JSON.stringify(meta.hashes) !== JSON.stringify(restore.hashes))) {
    throw new StorageError('INVALID_PROFILE', 'Restore requires an empty destination or the original snapshot');
  }
  if (!restore && meta.state === 'restoring') throw new StorageError('RESTORE_REQUIRED', 'Retry with the original snapshot');
  return meta;
}

async function prepare(dir: string, meta: Manifest, source?: string) {
  const leftovers = stagingNames(dir, meta);
  if (meta.state === 'restoring' && source !== undefined) await restoreFiles(dir, source, meta);
  const missing = kinds.filter(k => !regular(file(dir, k)));
  if (missing.length && meta.state !== 'initializing') throw new StorageError('MISSING', 'Missing authoritative database');
  if (hasFutureSchema(dir, meta, kinds.filter(k => !missing.includes(k)))) return false;
  for (const kind of missing) {
    await stage(dir, meta, kind, tmp => initialize(tmp, meta, kind));
    inspect(dir, meta, kind);
  }
  if (meta.state !== 'ready') publish(dir, { profileId: meta.profileId, ids: meta.ids, state: 'ready' });
  for (const name of leftovers) rmSync(join(dir, name), { force: true });
  return true;
}

/** All calls are serialized by the worker. The OS releases the lock on process death. */
export class Profile {
  private lock?: DatabaseSync;
  private readonly writers = new Map<Kind, DatabaseSync>();
  private meta?: Manifest;
  private app?: AppRepository;
  private history?: HistoryRepository;
  private orchestration?: OrchestrationRepository;

  application({ method, args }: AppCall) {
    if (!this.app) throw new StorageError('READ_ONLY', 'No writable profile');
    if (!Object.hasOwn(this.app, method)) throw new StorageError('INTERNAL', 'Unknown app operation');
    const run = this.app[method] as (...params: AppCall['args']) => unknown;
    return run(...args);
  }

  runtime({ method, args }: HistoryCall) {
    if (!this.history) throw new StorageError('READ_ONLY', 'No writable profile');
    if (!Object.hasOwn(this.history, method)) throw new StorageError('INTERNAL', 'Unknown runtime operation');
    const run = this.history[method] as (...params: HistoryCall['args']) => unknown;
    return run(...args);
  }

  orchestrate({ method, args }: OrchestrationCall) {
    if (!this.orchestration) throw new StorageError('READ_ONLY', 'No writable profile');
    if (!Object.hasOwn(this.orchestration, method)) throw new StorageError('INTERNAL', 'Unknown orchestration operation');
    const run = this.orchestration[method] as (...params: OrchestrationCall['args']) => unknown;
    return run(...args);
  }

  async open(directory: string, restoreFrom?: string) {
    if (this.lock) throw new StorageError('BUSY', 'Profile already open');
    const restore = restoreFrom === undefined ? undefined : await validateSnapshot(restoreFrom);
    privateDir(directory);
    const dir = realpathSync(directory);
    const lockPath = join(dir, lockName);
    if (regular(join(dir, 'snapshot.json'))) throw new StorageError('INVALID_PROFILE', 'Restore snapshots into a separate directory');
    // A profile predating the in-directory lock must not gain a file on a diagnostic open.
    // Never authorize writing on this preliminary check; repeat validation under the lock.
    if (!regular(lockPath) && hasProfileContent(dir)) {
      const current = readManifest(dir);
      if (!restore && current.state === 'ready' && hasFutureSchema(dir, current, kinds)) {
        return { profileId: current.profileId, readOnly: true };
      }
    }
    // Do not open/close a separate fd on the lock: POSIX close drops process-wide locks.
    this.lock = connect(lockPath, 'create');
    try {
      protect(lockPath);
      // This empty database is never committed. Avoid even a transient rollback journal.
      this.lock.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE');
      const meta = startBatch(dir, restore);
      if (!await prepare(dir, meta, restoreFrom)) {
        this.close();
        return { profileId: meta.profileId, readOnly: true };
      }
      this.meta = { profileId: meta.profileId, ids: meta.ids, state: 'ready' };
      for (const kind of kinds) {
        const path = file(dir, kind);
        protect(path);
        const db = connect(path, 'write');
        this.writers.set(kind, db);
        configureWriter(db);
        for (const suffix of ['-shm', '-wal']) protect(path + suffix);
      }
      this.app = appRepository(this.writers.get('app-state')!, dir);
      this.history = historyRepository(this.writers.get('runtime')!);
      this.orchestration = orchestrationRepository(this.writers.get('runtime')!);
      return { profileId: meta.profileId, readOnly: false };
    } catch (error) {
      try { this.close(); }
      catch (cleanupError) { process.emitWarning(`Secondary SQLite close failure: ${cleanupError}`); }
      throw error;
    }
  }

  probe() {
    const db = this.writers.get('runtime');
    if (!db) throw new StorageError('READ_ONLY', 'No writable profile');
    return probe(db);
  }

  async snapshot(destination: string) {
    if (!this.meta || this.writers.size !== kinds.length) throw new StorageError('READ_ONLY', 'No writable profile');
    mkdirSync(destination, { mode: 0o700 });
    for (const [kind, db] of this.writers) {
      const path = file(destination, kind);
      await backup(db, path);
      protect(path);
      const copy = connect(path, 'write');
      try {
        if (copy.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
          throw new StorageError('INVALID_SNAPSHOT', 'Cannot produce standalone database');
        }
        // A restored copy must not revive the old run's authorizations: the first recovery sanitizes them.
        if (kind === 'runtime') {
          copy.prepare(`INSERT INTO domain_revisions VALUES (?,1) ON CONFLICT(domain) DO UPDATE SET revision=1`).run(RESTORE_MARKER);
        }
      } finally { copy.close(); }
      inspect(destination, this.meta, kind, true);
    }
    publish(destination, this.meta);
    checkSnapshotFiles(destination, false);
    const hashes = await snapshotHashes(destination);
    writeFileDurableSync(join(destination, '.snapshot.tmp'), join(destination, 'snapshot.json'), JSON.stringify(hashes), 0o600);
  }

  /**
   * Business references of a finished snapshot (read from its own standalone copies), for the
   * whole-group backup to check against the copied Profile assets before it publishes a generation.
   */
  snapshotReferences(source: string) {
    if (!this.meta) throw new StorageError('READ_ONLY', 'No writable profile');
    checkSnapshotFiles(source, true);
    const runtime = connect(file(source, 'runtime'), 'immutable');
    const app = connect(file(source, 'app-state'), 'immutable');
    try {
      const sharedDocs = runtime.prepare('SELECT workstream_id, path, sha256, size_bytes FROM shared_space_docs ORDER BY workstream_id, path_key').all()
        .map(row => ({ workstreamId: String(row.workstream_id), path: String(row.path), sha256: String(row.sha256), sizeBytes: Number(row.size_bytes) }));
      const attachments = runtime.prepare('SELECT DISTINCT path FROM session_attachment_claims WHERE released_at IS NULL ORDER BY path').all().map(row => String(row.path));
      const pendingSharedWrites = Number(runtime.prepare("SELECT COUNT(*) AS n FROM file_operations WHERE state='pending'").get()!.n);
      const pendingMemoryWrites = Number(app.prepare('SELECT COUNT(*) AS n FROM file_operations').get()!.n);
      return { sharedDocs, attachments, pendingSharedWrites, pendingMemoryWrites };
    } finally { runtime.close(); app.close(); }
  }

  close() {
    const failures: string[] = [];
    for (const [kind, db] of this.writers) {
      try {
        db.exec('PRAGMA busy_timeout=250');
        const result = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (result?.busy !== 0) failures.push(`${kind}: checkpoint busy; WAL retained`);
      } catch (err) { failures.push(`${kind}: ${err}`); }
      try { db.close(); } catch (err) { failures.push(`${kind}: ${err}`); }
    }
    this.app = undefined;
    this.history = undefined;
    this.orchestration = undefined;
    this.writers.clear();
    this.meta = undefined;
    try { this.lock?.close(); } catch (err) { failures.push(`lock: ${err}`); }
    this.lock = undefined;
    if (failures.length) throw new StorageError('CLOSE_FAILED', failures.join('; '));
  }
}
