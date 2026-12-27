import { randomUUID } from 'node:crypto';
import { constants, copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { backup, type DatabaseSync } from 'node:sqlite';
import { writeFileDurableSync } from '../durable-file-write.js';
import { runFileOperationWithWindowsRetry } from '../../shared/windows-retry-file-operations.js';
import { checkIntegrity, configureWriter, connect, immediate, probe } from './kernel.js';
import { StorageError } from './errors.js';
import { appRepository, createAppTables, verifyAppTables, type AppCall, type AppRepository } from './app-state.js';
import { createRuntimeTables, historyRepository, verifyRuntimeTables, type HistoryCall, type HistoryRepository } from './runtime-sessions.js';
import { createOrchestrationTables, orchestrationRepository, verifyOrchestrationTables, type OrchestrationCall,
  type OrchestrationRepository } from './runtime-orchestration.js';
import { RESTORE_MARKER } from './runtime-delivery.js';
import { checkSnapshotFiles, descriptorTemp, file, kinds, lockName, privateDir, protect, publish, readManifest,
  regular, restoreFiles, snapshotHashes, stage, stagingNames, upgradeDirName, verifySnapshot, type Kind, type Manifest } from './files.js';
import { checkPlan, runStep, SCHEMA_PLAN, verifySteps, type SchemaPlan, type SchemaStep } from './upgrade.js';
import { isProfileContent } from './layout.js';

import { createSearchChanges, verifySearchChanges } from './search-changes.js';

type Identity = Pick<Manifest, 'profileId' | 'ids'>;
const ready = (meta: Identity): Manifest => ({ profileId: meta.profileId, ids: meta.ids, state: 'ready' });

function verifyCurrent(db: DatabaseSync, meta: Identity, kind: Kind, plan: SchemaPlan, v: number) {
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
  verifySteps(db, kind, plan, v);
}

function transactionalStep(db: DatabaseSync, kind: Kind, step: SchemaStep, check: (db: DatabaseSync) => void) {
  // SQLite rebuilds of referenced tables need foreign_keys disabled before BEGIN. The step checks
  // foreign_key_check before commit; this connection is closed if the transaction fails.
  const rebuild = kind === 'runtime' && step.to === 2;
  if (rebuild) db.exec('PRAGMA foreign_keys=OFF');
  try { immediate(db, () => runStep(db, kind, step, check)); }
  finally { if (rebuild) db.exec('PRAGMA foreign_keys=ON'); }
}

function initialize(tmp: string, meta: Identity, kind: Kind, plan: SchemaPlan) {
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
      db.exec('PRAGMA user_version=1');
    });
    // A new database takes the same steps as an upgraded one, before it is ever published.
    for (const step of plan.steps) transactionalStep(db, kind, step, d => verifyCurrent(d, meta, kind, plan, step.to));
    checkIntegrity(db);
  } finally { db.close(); }
}

function inspectDb(db: DatabaseSync, meta: Identity, kind: Kind, plan: SchemaPlan) {
  const v = db.prepare('PRAGMA user_version').get()?.user_version;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) {
    throw new StorageError('INCOMPATIBLE', 'Unsupported schema; recovery required');
  }
  if (v > plan.target) return v; // Future layouts need not have schema_meta at all.
  verifyCurrent(db, meta, kind, plan, v);
  return v;
}

// A normal read-only WAL connection may create -shm/-wal. With the profile lock held,
// inspect a clean file as immutable, or replay crash journals on a private copy only.
function inspect(dir: string, meta: Identity, kind: Kind, plan: SchemaPlan, standalone = false) {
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
    try { return inspectDb(db, meta, kind, plan); } finally { db.close(); }
  } finally {
    if (scratch) {
      try { rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
      catch (err) { process.emitWarning(`Could not remove SQLite inspection copy ${scratch}: ${err}`); }
    }
  }
}

/** A newer build's databases, or its unfinished upgrade, keep the whole group read-only. */
function isFuture(dir: string, meta: Manifest, present: readonly Kind[], plan: SchemaPlan) {
  if (meta.state === 'upgrading' && meta.upgrade.to > plan.target) return true;
  // A newer peer must not hide a missing or corrupt authoritative database.
  const versions = present.map(kind => inspect(dir, meta, kind, plan));
  return versions.some(v => v > plan.target);
}

async function validateSnapshot(source: string, plan: SchemaPlan) {
  const meta = await verifySnapshot(source);
  // Older snapshots are accepted and upgraded after the restore, behind a fresh pre-upgrade backup.
  for (const kind of kinds) {
    if (inspect(source, meta, kind, plan, true) > plan.target) throw new StorageError('INCOMPATIBLE', 'Incompatible snapshot');
  }
  return meta;
}

function hasProfileContent(dir: string) {
  return readdirSync(dir, { withFileTypes: true }).some(entry => !entry.isFile() || isProfileContent(entry.name));
}

function startBatch(dir: string, allowCreate: boolean, restore?: Awaited<ReturnType<typeof validateSnapshot>>) {
  if (!hasProfileContent(dir)) {
    if (!restore && !allowCreate) throw new StorageError('INVALID_PROFILE', 'Profile disappeared before open');
    const meta = restore ?? { state: 'initializing' as const, profileId: randomUUID(), ids: { 'app-state': randomUUID(), runtime: randomUUID() } };
    publish(dir, meta);
    return { meta, created: !restore };
  }
  const meta = readManifest(dir);
  if (restore && (meta.state !== 'restoring' || JSON.stringify(meta.hashes) !== JSON.stringify(restore.hashes))) {
    throw new StorageError('INVALID_PROFILE', 'Restore requires an empty destination or the original snapshot');
  }
  if (!restore && meta.state === 'restoring') throw new StorageError('RESTORE_REQUIRED', 'Retry with the original snapshot');
  return { meta, created: false };
}

/**
 * Standalone copies of both databases plus `profile.json` and `snapshot.json`. A restored copy must
 * not revive the old run's authorizations: the first recovery after a restore sanitizes them.
 */
async function writeSnapshot(destination: string, meta: Identity, plan: SchemaPlan, source: (kind: Kind) => DatabaseSync) {
  mkdirSync(destination, { mode: 0o700 });
  for (const kind of kinds) {
    const path = file(destination, kind);
    await backup(source(kind), path);
    protect(path);
    const copy = connect(path, 'write');
    try {
      if (copy.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') {
        throw new StorageError('INVALID_SNAPSHOT', 'Cannot produce standalone database');
      }
      if (kind === 'runtime') {
        copy.prepare(`INSERT INTO domain_revisions VALUES (?,1) ON CONFLICT(domain) DO UPDATE SET revision=1`).run(RESTORE_MARKER);
      }
    } finally { copy.close(); }
    inspect(destination, meta, kind, plan, true);
  }
  publish(destination, ready(meta));
  checkSnapshotFiles(destination, false);
  const hashes = await snapshotHashes(destination);
  writeFileDurableSync(join(destination, '.snapshot.tmp'), join(destination, 'snapshot.json'), JSON.stringify(hashes), 0o600);
  return hashes;
}

function upgradeFailure(kind: Kind, from: number, to: number, error: unknown): StorageError {
  const reason = error instanceof Error ? error.message : String(error);
  return new StorageError('UPGRADE_FAILED', `${kind}.db v${from}→v${to}: ${reason}`);
}

/**
 * Backs up both databases, then runs each step as its own transaction until both reach the target.
 * The manifest stays `upgrading` until then, so an interrupted or failed upgrade resumes from the
 * versions the databases already committed, or is rolled back as a group from the backup.
 */
async function upgrade(dir: string, meta: Manifest, plan: SchemaPlan, versions: Map<Kind, number>) {
  let current = meta;
  if (current.state !== 'upgrading') {
    const from = Math.min(...versions.values());
    const name = `v${from}-${randomUUID()}`;
    mkdirSync(join(dir, upgradeDirName), { recursive: true, mode: 0o700 });
    const writers = new Map<Kind, DatabaseSync>();
    let hashes;
    try {
      for (const kind of kinds) writers.set(kind, connect(file(dir, kind), 'write'));
      hashes = await writeSnapshot(join(dir, upgradeDirName, name), current, plan, kind => writers.get(kind)!);
    } finally {
      for (const db of writers.values()) db.close();
    }
    current = { profileId: meta.profileId, ids: meta.ids, state: 'upgrading', upgrade: { from, to: plan.target, backup: name, hashes } };
    publish(dir, current);
  }
  for (const step of plan.steps) {
    for (const kind of kinds) {
      if (versions.get(kind) !== step.to - 1) continue;
      const db = connect(file(dir, kind), 'write');
      try {
        configureWriter(db);
        transactionalStep(db, kind, step, d => verifyCurrent(d, current, kind, plan, step.to));
      } catch (error) {
        throw upgradeFailure(kind, step.to - 1, step.to, error);
      } finally { db.close(); }
      versions.set(kind, step.to);
    }
  }
  for (const kind of kinds) {
    const v = inspect(dir, current, kind, plan);
    if (v !== plan.target) throw upgradeFailure(kind, v, plan.target, new Error('version not reached'));
  }
  publish(dir, ready(current));
  // Keep only the snapshot taken before this upgrade; rollback leftovers stay for diagnosis.
  const keep = current.state === 'upgrading' ? current.upgrade.backup : '';
  let names: string[] = [];
  try { names = readdirSync(join(dir, upgradeDirName)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  for (const name of names) {
    if (/^v\d+-[0-9a-f-]{36}$/.test(name) && name !== keep) rmSync(join(dir, upgradeDirName, name), { recursive: true, force: true, maxRetries: 5 });
  }
}

async function prepare(dir: string, meta: Manifest, plan: SchemaPlan, source?: string) {
  const leftovers = stagingNames(dir, meta);
  if (meta.state === 'restoring' && source !== undefined) await restoreFiles(dir, source, meta);
  const missing = kinds.filter(k => !regular(file(dir, k)));
  if (missing.length && meta.state !== 'initializing') throw new StorageError('MISSING', 'Missing authoritative database');
  const present = kinds.filter(k => !missing.includes(k));
  if (isFuture(dir, meta, present, plan)) return false;
  const versions = new Map(present.map(kind => [kind, inspect(dir, meta, kind, plan)] as const));
  for (const kind of missing) {
    await stage(dir, meta, kind, tmp => initialize(tmp, meta, kind, plan));
    versions.set(kind, inspect(dir, meta, kind, plan));
  }
  if (meta.state === 'upgrading' || [...versions.values()].some(v => v < plan.target)) await upgrade(dir, meta, plan, versions);
  else if (meta.state !== 'ready') publish(dir, ready(meta));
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
  private readonly plan: SchemaPlan;

  constructor(plan: SchemaPlan = SCHEMA_PLAN) {
    this.plan = checkPlan(plan);
  }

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

  /** Holds the exclusive lock (never authorizing a write before the checks that follow). */
  private acquire(dir: string) {
    const lockPath = join(dir, lockName);
    // Do not open/close a separate fd on the lock: POSIX close drops process-wide locks.
    this.lock = connect(lockPath, 'create');
    protect(lockPath);
    // This empty database is never committed. Avoid even a transient rollback journal.
    this.lock.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE');
  }

  async open(directory: string, restoreFrom?: string, allowCreate = true, expectedSnapshot?: Awaited<ReturnType<typeof validateSnapshot>>['hashes']) {
    if (this.lock) throw new StorageError('BUSY', 'Profile already open');
    const restore = restoreFrom === undefined ? undefined : await validateSnapshot(restoreFrom, this.plan);
    if (expectedSnapshot && (!restore || restore.hashes.app !== expectedSnapshot.app || restore.hashes.runtime !== expectedSnapshot.runtime
      || restore.hashes.profile !== expectedSnapshot.profile)) throw new StorageError('INVALID_SNAPSHOT', 'Snapshot changed after confirmation');
    if (!restore && !allowCreate && !regular(join(directory, 'profile.json'))) {
      throw new StorageError('INVALID_PROFILE', 'Missing profile manifest');
    }
    privateDir(directory);
    const dir = realpathSync(directory);
    const lockPath = join(dir, lockName);
    if (regular(join(dir, 'snapshot.json'))) throw new StorageError('INVALID_PROFILE', 'Restore snapshots into a separate directory');
    // A profile predating the in-directory lock must not gain a file on a diagnostic open.
    // Never authorize writing on this preliminary check; repeat validation under the lock.
    if (!regular(lockPath) && hasProfileContent(dir)) {
      const current = readManifest(dir);
      if (!restore && (current.state === 'ready' || current.state === 'upgrading')) {
        // A missing database is MISSING (still without a lock file), never hidden behind read-only.
        if (!kinds.every(kind => regular(file(dir, kind)))) throw new StorageError('MISSING', 'Missing authoritative database');
        if (isFuture(dir, current, kinds, this.plan)) return { profileId: current.profileId, readOnly: true, created: false };
      }
    }
    try {
      this.acquire(dir);
      const { meta, created } = startBatch(dir, allowCreate, restore);
      if (!await prepare(dir, meta, this.plan, restoreFrom)) {
        this.close();
        return { profileId: meta.profileId, readOnly: true, created: false };
      }
      this.meta = ready(meta);
      for (const kind of kinds) {
        const path = file(dir, kind);
        protect(path);
        const db = connect(path, 'write');
        this.writers.set(kind, db);
        configureWriter(db);
        for (const suffix of ['-shm', '-wal']) protect(path + suffix);
      }
      // External bytes must carry the recovery fence even if their manifest was rewritten to match.
      if (expectedSnapshot && !this.writers.get('runtime')!.prepare('SELECT 1 FROM domain_revisions WHERE domain=?').get(RESTORE_MARKER)) {
        throw new StorageError('INVALID_SNAPSHOT', 'Missing restore marker');
      }
      this.app = appRepository(this.writers.get('app-state')!, dir);
      this.history = historyRepository(this.writers.get('runtime')!);
      this.orchestration = orchestrationRepository(this.writers.get('runtime')!);
      return { profileId: meta.profileId, readOnly: false, created };
    } catch (error) {
      try { this.close(); }
      catch (cleanupError) { process.emitWarning(`Secondary SQLite close failure: ${cleanupError}`); }
      throw error;
    }
  }

  /**
   * Puts both databases back to the verified pre-upgrade snapshot as one group. The databases the
   * failed upgrade left (with their journals) move to `upgrade/failed-<id>/` and are never deleted.
   */
  async rollbackUpgrade(directory: string) {
    if (this.lock) throw new StorageError('BUSY', 'Profile already open');
    const dir = realpathSync(directory);
    try {
      this.acquire(dir);
      const meta = readManifest(dir);
      if (meta.state !== 'upgrading') throw new StorageError('INVALID_PROFILE', 'No unfinished upgrade to roll back');
      // Only a build that understands the pre-upgrade version may put it back (and verify it).
      if (meta.upgrade.from > this.plan.target) throw new StorageError('INCOMPATIBLE', 'The upgrade started from a newer Schema');
      const source = join(dir, upgradeDirName, meta.upgrade.backup);
      const snapshot = await verifySnapshot(source);
      if (snapshot.profileId !== meta.profileId || JSON.stringify(snapshot.ids) !== JSON.stringify(meta.ids)
        || JSON.stringify(snapshot.hashes) !== JSON.stringify(meta.upgrade.hashes)) {
        throw new StorageError('INVALID_SNAPSHOT', 'Pre-upgrade backup does not belong to this upgrade');
      }
      for (const kind of kinds) {
        if (inspect(source, meta, kind, this.plan, true) > this.plan.target) throw new StorageError('INCOMPATIBLE', 'Pre-upgrade backup is newer than this build');
      }
      const aside = join(dir, upgradeDirName, `failed-${randomUUID()}`);
      mkdirSync(aside, { mode: 0o700 });
      for (const kind of kinds) {
        for (const suffix of ['', '-wal', '-shm', '-journal']) {
          const path = file(dir, kind) + suffix;
          if (regular(path)) runFileOperationWithWindowsRetry(() => renameSync(path, join(aside, basename(path))));
        }
      }
      await restoreFiles(dir, source, { ids: meta.ids, hashes: meta.upgrade.hashes });
      const versions = kinds.map(kind => inspect(dir, meta, kind, this.plan));
      publish(dir, ready(meta));
      return { versions: Object.fromEntries(kinds.map((kind, i) => [kind, versions[i]])), setAside: basename(aside) };
    } finally {
      this.close();
    }
  }

  probe() {
    const db = this.writers.get('runtime');
    if (!db) throw new StorageError('READ_ONLY', 'No writable profile');
    return probe(db);
  }

  async snapshot(destination: string) {
    if (!this.meta || this.writers.size !== kinds.length) throw new StorageError('READ_ONLY', 'No writable profile');
    await writeSnapshot(destination, this.meta, this.plan, kind => this.writers.get(kind)!);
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
      return this.readReferences(runtime, app);
    } finally { runtime.close(); app.close(); }
  }

  /** Query the validated, isolated restore itself. The external source may already have changed. */
  restoreReferences() {
    const runtime = this.writers.get('runtime');
    const app = this.writers.get('app-state');
    if (!runtime || !app) throw new StorageError('READ_ONLY', 'No writable profile');
    return this.readReferences(runtime, app);
  }

  private readReferences(runtime: DatabaseSync, app: DatabaseSync) {
    const sharedDocs = runtime.prepare('SELECT workstream_id, path, sha256, size_bytes FROM shared_space_docs ORDER BY workstream_id, path_key').all()
      .map(row => ({ workstreamId: String(row.workstream_id), path: String(row.path), sha256: String(row.sha256), sizeBytes: Number(row.size_bytes) }));
    const attachments = runtime.prepare('SELECT DISTINCT path FROM session_attachment_claims WHERE released_at IS NULL ORDER BY path').all().map(row => String(row.path));
    const pendingSharedWrites = Number(runtime.prepare("SELECT COUNT(*) AS n FROM file_operations WHERE state='pending'").get()!.n);
    const pendingMemoryWrites = Number(app.prepare('SELECT COUNT(*) AS n FROM file_operations').get()!.n);
    return { sharedDocs, attachments, pendingSharedWrites, pendingMemoryWrites };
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
