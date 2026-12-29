import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { writeFileDurableSync } from './durable-file-write.js';
import { SCHEMA_VERSION } from './sqlite/schema-version.js';

// Whole-group Profile backup (docs/sqlite-storage.md): one generation holds both standalone SQLite snapshots
// (made by the worker with `backup()`, integrity-checked and stamped with the restore marker), the
// Profile assets the databases reference (Memory files, Shared Space bodies, attachments) and a
// manifest with every hash. A generation is published only after the copied assets match what the
// snapshot references; restore validates a generation in an isolated directory first and switches
// the Profile only at the next start, keeping the original directory.

export const BACKUP_FORMAT = 'aha-profile-backup';
export const BACKUP_VERSION = 1;
export const DEFAULT_BACKUP_GENERATIONS = 5;
export const PENDING_RESTORE_FILE = 'restore-pending.json';
/** Profile asset roots captured with the databases (relative to the Profile directory). */
export const BACKUP_ASSET_ROOTS = ['memory', 'shared-space', 'attachments'] as const;
const DB_FILES = ['profile.json', 'app-state.db', 'runtime.db', 'snapshot.json'] as const;

export interface SnapshotReferences {
  sharedDocs: Array<{ workstreamId: string; path: string; sha256: string; sizeBytes: number }>;
  attachments: string[];
  pendingSharedWrites: number;
  pendingMemoryWrites: number;
}

/** What the backup needs from an open Profile (`openProfile(...)` from sqlite/client). */
export interface BackupSource {
  profileId: string;
  snapshot(destination: string): Promise<void>;
  snapshotReferences(source: string): Promise<SnapshotReferences>;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: typeof BACKUP_VERSION;
  id: string;
  createdAt: number;
  profileId: string;
  /** Schema version of the build that wrote the generation; older generations are upgraded after a restore. */
  schemaVersion: number;
  /** False when a referenced asset could not be captured consistently; such a generation is not restorable by default. */
  complete: boolean;
  db: Record<typeof DB_FILES[number], string>;
  assets: Array<{ path: string; sha256: string; size: number }>;
  missing: Array<{ kind: 'asset' | 'shared-doc' | 'attachment' | 'pending-write'; path: string; reason: string }>;
  checks: { quickCheck: 'ok'; foreignKeyCheck: 'ok'; references: 'ok' | 'incomplete' };
  /** Not in any generation: Git worktrees, repositories and CLI-owned history. */
  excludes: string[];
}

export interface BackupGeneration { id: string; dir: string; manifest: BackupManifest }

export class BackupError extends Error {
  constructor(readonly code: 'INVALID_BACKUP' | 'INCOMPLETE_BACKUP' | 'RESTORE_CONFLICT' | 'BUSY', message: string) { super(message); }
}

/** One backup or restore preparation at a time per process; staging directories in use are never rotated away. */
let exclusive: string | null = null;
const activeStaging = new Set<string>();

async function withExclusive<T>(label: string, fn: () => Promise<T>): Promise<T> {
  if (exclusive) throw new BackupError('BUSY', `Another ${exclusive} is running`);
  exclusive = label;
  try {
    return await fn();
  } finally {
    exclusive = null;
  }
}

async function digest(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const posix = (path: string) => path.split(sep).join('/');

/** Regular files under `root`, skipping in-flight publication artifacts (they belong to no committed state). */
async function listFiles(root: string, dir = root): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name === '.staging') continue;
      out.push(...await listFiles(root, full));
    } else if (entry.isFile() && !entry.name.endsWith('.aha-guarded') && !/\.tmp$/.test(entry.name)) {
      out.push(posix(relative(root, full)));
    }
  }
  return out.sort();
}

function inside(root: string, path: string): string {
  const full = join(root, ...path.split('/'));
  const rel = relative(root, full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) throw new BackupError('INVALID_BACKUP', `Path escapes the Profile: ${path}`);
  return full;
}

/** Copies one file and proves the copy equals the source before and after (an outside edit in between forces a retry). */
async function copyStable(source: string, target: string): Promise<{ sha256: string; size: number } | null> {
  const before = await digest(source);
  await mkdir(join(target, '..'), { recursive: true, mode: 0o700 });
  await copyFile(source, target);
  const copied = await digest(target);
  const after = await digest(source).catch(() => null);
  if (copied !== before || after !== before) return null;
  return { sha256: copied, size: (await stat(target)).size };
}

function sharedDocPath(doc: { workstreamId: string; path: string }) {
  return `shared-space/${doc.workstreamId}/${doc.path}`;
}

async function readManifest(dir: string): Promise<BackupManifest> {
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as BackupManifest;
  } catch {
    throw new BackupError('INVALID_BACKUP', 'Missing or unreadable backup manifest');
  }
  if (manifest?.format !== BACKUP_FORMAT || manifest.version !== BACKUP_VERSION || typeof manifest.id !== 'string' || !Array.isArray(manifest.assets)) {
    throw new BackupError('INVALID_BACKUP', 'Unsupported backup manifest');
  }
  return manifest;
}

async function dirSize(dir: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += await dirSize(full);
    else if (entry.isFile()) total += (await stat(full)).size;
  }
  return total;
}

export interface CreateBackupOptions {
  profileRoot: string;
  backupsRoot: string;
  /**
   * Pauses new business writes and drains writers and file publication; returns the resume function.
   * The databases are copied by one worker command, so they share a point in time even without it.
   */
  quiesce?: () => Promise<() => void>;
  keep?: number;
  /** Byte budget for all generations; the newest complete generation is never deleted to make room. */
  maxBytes?: number;
  attempts?: number;
  now?: () => number;
}

/**
 * Takes one generation: quiesce, snapshot both databases, copy the referenced assets with
 * before/after hashes, check the snapshot's references against the copies (retrying when an asset
 * changed or a publication was in flight), write the manifest durably and publish by renaming the
 * staging directory. Then rotates old generations.
 */
export function createProfileBackup(source: BackupSource, opts: CreateBackupOptions): Promise<BackupGeneration> {
  return withExclusive('backup', () => backupOnce(source, opts));
}

async function backupOnce(source: BackupSource, opts: CreateBackupOptions): Promise<BackupGeneration> {
  const now = opts.now ?? Date.now;
  await mkdir(opts.backupsRoot, { recursive: true, mode: 0o700 });
  const attempts = Math.max(1, opts.attempts ?? 3);
  let last: { staging: string; manifest: BackupManifest } | null = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const id = randomUUID();
    const staging = join(opts.backupsRoot, `.staging-${id}`);
    await mkdir(staging, { mode: 0o700 });
    activeStaging.add(staging);
    let resume: () => void = () => undefined;
    let manifest: BackupManifest;
    try {
      resume = opts.quiesce ? await opts.quiesce() : () => undefined;
      try {
        const dbDir = join(staging, 'db');
        await source.snapshot(dbDir);
        const refs = await source.snapshotReferences(dbDir);
        const assets: BackupManifest['assets'] = [];
        const missing: BackupManifest['missing'] = [];
        let unstable = refs.pendingSharedWrites > 0 || refs.pendingMemoryWrites > 0;
        if (refs.pendingSharedWrites) missing.push({ kind: 'pending-write', path: 'shared-space', reason: `${refs.pendingSharedWrites} pending write(s)` });
        if (refs.pendingMemoryWrites) missing.push({ kind: 'pending-write', path: 'memory', reason: `${refs.pendingMemoryWrites} pending write(s)` });
        // The renderer may be promoting a marked screenshot while this snapshot is taken.
        const claimed = new Set(refs.attachments);
        for (const root of BACKUP_ASSET_ROOTS) {
          for (const rel of await listFiles(join(opts.profileRoot, root))) {
            if (root === 'attachments' && /^[^/]+\/web-[0-9a-f-]{36}\.png$/i.test(rel) && !claimed.has(rel)) continue;
            const path = `${root}/${rel}`;
            const copied = await copyStable(inside(opts.profileRoot, path), inside(join(staging, 'assets'), path)).catch(() => null);
            if (!copied) { unstable = true; missing.push({ kind: root === 'attachments' ? 'attachment' : 'asset', path, reason: 'changed while copying' }); continue; }
            assets.push({ path, ...copied });
          }
        }
        const byPath = new Map(assets.map(a => [a.path, a]));
        for (const doc of refs.sharedDocs) {
          const path = sharedDocPath(doc);
          const copied = byPath.get(path);
          if (!copied || copied.sha256 !== doc.sha256) {
            missing.push({ kind: 'shared-doc', path, reason: copied ? 'hash differs from the committed version (outside edit)' : 'body missing on disk' });
            // An outside edit observed later is a real state; only a write in flight is worth a retry.
          }
        }
        for (const key of refs.attachments) {
          if (!byPath.has(`attachments/${key}`)) missing.push({ kind: 'attachment', path: `attachments/${key}`, reason: 'claimed but missing on disk' });
        }
        const db = {} as BackupManifest['db'];
        for (const name of DB_FILES) db[name] = await digest(join(dbDir, name));
        manifest = {
          format: BACKUP_FORMAT, version: BACKUP_VERSION, id, createdAt: now(), profileId: source.profileId, schemaVersion: SCHEMA_VERSION,
          complete: missing.length === 0, db, assets, missing,
          checks: { quickCheck: 'ok', foreignKeyCheck: 'ok', references: missing.length === 0 ? 'ok' : 'incomplete' },
          excludes: ['Git worktrees and repositories', 'CLI-owned conversation history', 'search.db and caches'],
        };
        if (unstable && attempt < attempts) {
          last = null;
          activeStaging.delete(staging);
          await rm(staging, { recursive: true, force: true, maxRetries: 5 });
          continue;
        }
      } finally {
        resume();
      }
      writeFileDurableSync(join(staging, '.manifest.tmp'), join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), 0o600);
    } catch (error) {
      activeStaging.delete(staging);
      await rm(staging, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
      throw error;
    }
    last = { staging, manifest };
    break;
  }
  if (!last) throw new BackupError('INCOMPLETE_BACKUP', 'Profile kept changing during the backup');
  const stamp = new Date(last.manifest.createdAt).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const dir = join(opts.backupsRoot, `${stamp}-${last.manifest.id.slice(0, 8)}${last.manifest.complete ? '' : '-incomplete'}`);
  try {
    await rename(last.staging, dir);
  } finally {
    activeStaging.delete(last.staging);
  }
  await rotateBackups(opts.backupsRoot, { keep: opts.keep, maxBytes: opts.maxBytes });
  return { id: last.manifest.id, dir, manifest: last.manifest };
}

/** Published generations, newest first (staging leftovers and unreadable directories are skipped). */
export async function listBackups(backupsRoot: string): Promise<BackupGeneration[]> {
  const out: BackupGeneration[] = [];
  for (const entry of await readdir(backupsRoot, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = join(backupsRoot, entry.name);
    try {
      const manifest = await readManifest(dir);
      out.push({ id: manifest.id, dir, manifest });
    } catch { /* not a generation */ }
  }
  return out.sort((a, b) => b.manifest.createdAt - a.manifest.createdAt);
}

/**
 * Keeps the newest `keep` complete generations within `maxBytes`; never deletes the newest complete
 * generation. Incomplete generations older than the newest complete one and staging leftovers of
 * interrupted backups (never published) are removed.
 */
export async function rotateBackups(backupsRoot: string, opts: { keep?: number; maxBytes?: number } = {}): Promise<string[]> {
  const keep = Math.max(1, opts.keep ?? DEFAULT_BACKUP_GENERATIONS);
  const all = await listBackups(backupsRoot);
  const complete = all.filter(g => g.manifest.complete);
  const newest = complete[0];
  const removed: string[] = [];
  const drop = async (g: BackupGeneration) => {
    await rm(g.dir, { recursive: true, force: true, maxRetries: 5 });
    removed.push(g.dir);
  };
  for (const g of complete.slice(keep)) await drop(g);
  if (newest) for (const g of all.filter(g => !g.manifest.complete && g.manifest.createdAt < newest.manifest.createdAt)) await drop(g);
  if (opts.maxBytes !== undefined) {
    const kept = complete.slice(0, keep);
    let total = 0;
    const sizes = new Map<string, number>();
    for (const g of kept) { const size = await dirSize(g.dir); sizes.set(g.dir, size); total += size; }
    for (const g of kept.slice(1).reverse()) {
      if (total <= opts.maxBytes) break;
      total -= sizes.get(g.dir) ?? 0;
      await drop(g);
    }
  }
  for (const entry of await readdir(backupsRoot, { withFileTypes: true }).catch(() => [])) {
    if (entry.isDirectory() && entry.name.startsWith('.staging-') && !activeStaging.has(join(backupsRoot, entry.name))) {
      await rm(join(backupsRoot, entry.name), { recursive: true, force: true, maxRetries: 5 });
      removed.push(join(backupsRoot, entry.name));
    }
  }
  return removed;
}

/** Re-hashes every file of a generation against its manifest; refuses extras, gaps and changed bytes. */
export async function verifyBackup(dir: string): Promise<BackupManifest> {
  const manifest = await readManifest(dir);
  const dbFiles = (await readdir(join(dir, 'db')).catch(() => [])).sort();
  if (dbFiles.join('\n') !== [...DB_FILES].sort().join('\n')) throw new BackupError('INVALID_BACKUP', 'Snapshot files differ from the manifest');
  for (const name of DB_FILES) {
    if (await digest(join(dir, 'db', name)) !== manifest.db[name]) throw new BackupError('INVALID_BACKUP', `Checksum mismatch: db/${name}`);
  }
  const listed = new Map(manifest.assets.map(a => [a.path, a]));
  const present = await listFiles(join(dir, 'assets'));
  if (present.length !== listed.size || present.some(p => !listed.has(p))) throw new BackupError('INVALID_BACKUP', 'Asset files differ from the manifest');
  for (const asset of manifest.assets) {
    const full = inside(join(dir, 'assets'), asset.path);
    if (!BACKUP_ASSET_ROOTS.some(root => asset.path.startsWith(`${root}/`))) throw new BackupError('INVALID_BACKUP', `Unexpected asset: ${asset.path}`);
    if (await digest(full) !== asset.sha256) throw new BackupError('INVALID_BACKUP', `Checksum mismatch: ${asset.path}`);
  }
  return manifest;
}

export interface OpenForRestore {
  (directory: string, restoreFrom: string): Promise<{ readOnly: boolean; profileId: string; close(): Promise<void> }>;
}

/**
 * Restores a verified generation into an isolated sibling directory of the Profile (never over the
 * live one): the worker validates the snapshot and publishes the databases, then the assets are
 * copied and re-hashed. Returns the prepared directory; `requestRestore` arms the switch.
 */
export function prepareRestore(input: PrepareInput) {
  return withExclusive('restore', () => prepareOnce(input));
}

/** The isolated directory an armed restore will switch in, if any. */
async function armedTarget(profilesRoot: string): Promise<string | null> {
  try {
    const marker = JSON.parse(await readFile(join(profilesRoot, PENDING_RESTORE_FILE), 'utf8')) as { target?: unknown };
    return typeof marker.target === 'string' ? marker.target : null;
  } catch {
    return null;
  }
}

interface PrepareInput {
  generationDir: string; profilesRoot: string; openProfile: OpenForRestore; allowIncomplete?: boolean;
  /** Startup recovery only (the Profile is closed): first drop a pending restore the next start can never apply. */
  discardStale?: boolean;
}

/** The armed restore, or null when none is armed; a marker or prepared copy that cannot be applied throws. */
async function pendingRestore(profilesRoot: string) {
  let text: string;
  try {
    text = await readFile(join(profilesRoot, PENDING_RESTORE_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new BackupError('INVALID_BACKUP', `Unreadable pending restore marker: ${(error as Error).message}`);
  }
  let marker: { target?: unknown; generation?: unknown };
  try { marker = JSON.parse(text); } catch { throw new BackupError('INVALID_BACKUP', 'Corrupt pending restore marker'); }
  if (typeof marker?.target !== 'string' || !/^\.restore-[0-9a-f-]{36}$/.test(marker.target)) {
    throw new BackupError('INVALID_BACKUP', 'Invalid pending restore marker');
  }
  const prepared = join(profilesRoot, marker.target);
  const exists = Boolean(await lstat(prepared).catch(() => null));
  if (exists && !(await lstat(join(prepared, 'profile.json')).catch(() => null))) throw new BackupError('INVALID_BACKUP', 'Prepared restore is incomplete');
  return { target: marker.target, generation: typeof marker.generation === 'string' ? marker.generation : null, prepared, exists };
}

/** Removes a marker that can never be applied; its prepared copy becomes an orphan that `prepareOnce` removes. */
async function discardStaleRestore(profilesRoot: string) {
  try {
    await pendingRestore(profilesRoot);
  } catch (error) {
    if (!(error instanceof BackupError)) throw error;
    await rm(join(profilesRoot, PENDING_RESTORE_FILE), { force: true });
  }
}

async function prepareOnce(input: PrepareInput) {
  const manifest = await verifyBackup(input.generationDir);
  if (!manifest.complete && !input.allowIncomplete) throw new BackupError('INCOMPLETE_BACKUP', 'This generation is incomplete; restoring it needs explicit consent');
  if (input.discardStale) await discardStaleRestore(input.profilesRoot);
  const armed = await armedTarget(input.profilesRoot);
  if (armed) throw new BackupError('RESTORE_CONFLICT', `A restore is already armed for the next start: ${armed}`);
  // Isolated copies no marker refers to are leftovers of an interrupted preparation (never used): remove them.
  for (const name of await readdir(input.profilesRoot).catch(() => [])) {
    if (/^\.restore-[0-9a-f-]{36}$/.test(name)) await rm(join(input.profilesRoot, name), { recursive: true, force: true, maxRetries: 5 });
  }
  const target = join(input.profilesRoot, `.restore-${manifest.id}`);
  if (await lstat(target).catch(() => null)) throw new BackupError('RESTORE_CONFLICT', `A prepared restore already exists: ${target}`);
  try {
    const opened = await input.openProfile(target, join(input.generationDir, 'db'));
    await opened.close();
    if (opened.readOnly) throw new BackupError('INVALID_BACKUP', 'The backup was written by a newer version; it can only be read there');
    for (const asset of manifest.assets) {
      const to = inside(target, asset.path);
      await mkdir(join(to, '..'), { recursive: true, mode: 0o700 });
      await copyFile(inside(join(input.generationDir, 'assets'), asset.path), to);
      if (await digest(to) !== asset.sha256) throw new BackupError('INVALID_BACKUP', `Restored asset differs: ${asset.path}`);
    }
  } catch (error) {
    // The isolated copy is ours and was never used; the live Profile is untouched.
    await rm(target, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    throw error;
  }
  return { target, manifest };
}

/** Arms the switch for the next start (after the person confirmed and the app stopped its writers). */
export function requestRestore(profilesRoot: string, prepared: { target: string; manifest: BackupManifest }, at = Date.now()) {
  const marker = { target: relative(profilesRoot, prepared.target), generation: prepared.manifest.id, profileId: prepared.manifest.profileId, at };
  writeFileDurableSync(join(profilesRoot, `.${PENDING_RESTORE_FILE}.tmp`), join(profilesRoot, PENDING_RESTORE_FILE), JSON.stringify(marker), 0o600);
  return marker;
}

async function latestPreserved(profilesRoot: string, name: string): Promise<string | null> {
  const names = (await readdir(profilesRoot).catch(() => [])).filter(n => n.startsWith(`${name}.before-restore-`)).sort();
  return names.length ? join(profilesRoot, names.at(-1)!) : null;
}

/**
 * Runs before the Profile is opened. Switches a prepared restore in by renames only: the current
 * Profile directory is kept as `<name>.before-restore-<time>` (never deleted, also when it is corrupt),
 * then the prepared directory becomes the Profile. Each step can be repeated after a crash.
 */
export async function applyPendingRestore(profilesRoot: string, name = 'default', at = Date.now()): Promise<{ applied: boolean; preservedAs: string | null; generation: string | null }> {
  const markerPath = join(profilesRoot, PENDING_RESTORE_FILE);
  // Only an absent marker means "nothing armed"; a truncated or unreadable one must stop the start.
  const pending = await pendingRestore(profilesRoot);
  if (!pending) return { applied: false, preservedAs: null, generation: null };
  const { prepared } = pending;
  const live = join(profilesRoot, name);
  let preservedAs: string | null = null;
  if (pending.exists) {
    if (await lstat(live).catch(() => null)) {
      preservedAs = join(profilesRoot, `${name}.before-restore-${new Date(at).toISOString().replace(/[-:.]/g, '')}`);
      await rename(live, preservedAs);
    }
    await rename(prepared, live);
  }
  // Backup generations live under the Profile: carry them over so earlier generations stay restorable.
  const previous = preservedAs ?? (await latestPreserved(profilesRoot, name));
  if (previous && await lstat(join(previous, 'backups')).catch(() => null) && !(await lstat(join(live, 'backups')).catch(() => null))) {
    await rename(join(previous, 'backups'), join(live, 'backups'));
  }
  await rm(markerPath, { force: true });
  return { applied: true, preservedAs, generation: pending.generation };
}
