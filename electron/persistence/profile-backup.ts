import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream, lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { publishFileDurableSync, renameDurableSync, writeFileDurableSync } from './durable-file-write.js';
import { uuidPattern } from './sqlite/layout.js';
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

export type BackupManifest = z.infer<typeof backupSchema>;

export interface BackupGeneration { id: string; dir: string; manifest: BackupManifest }

export class BackupError extends Error {
  constructor(readonly code: 'INVALID_BACKUP' | 'INCOMPLETE_BACKUP' | 'RESTORE_CONFLICT' | 'BUSY' | 'INCOMPATIBLE', message: string) { super(message); }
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

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const backupSchema = z.strictObject({
  format: z.literal(BACKUP_FORMAT), version: z.literal(BACKUP_VERSION),
  id: z.uuid().lowercase(), profileId: z.uuid(), createdAt: z.int().min(0).max(8.64e15), schemaVersion: z.int().positive(),
  complete: z.boolean(),
  db: z.strictObject({ 'profile.json': sha256, 'app-state.db': sha256, 'runtime.db': sha256, 'snapshot.json': sha256 }),
  assets: z.array(z.strictObject({ path: z.string(), sha256, size: z.int().nonnegative() })),
  missing: z.array(z.strictObject({
    kind: z.enum(['asset', 'shared-doc', 'attachment', 'pending-write']), path: z.string().min(1), reason: z.string(),
  })),
  checks: z.strictObject({ quickCheck: z.literal('ok'), foreignKeyCheck: z.literal('ok'), references: z.enum(['ok', 'incomplete']) }),
  excludes: z.array(z.string()),
});

async function readManifest(dir: string): Promise<BackupManifest> {
  try {
    const path = join(dir, 'manifest.json');
    if (!(await lstat(dir)).isDirectory() || !(await lstat(path)).isFile()) throw new Error();
    const manifest = backupSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    if (manifest.complete !== (manifest.missing.length === 0) || manifest.complete !== (manifest.checks.references === 'ok')) throw new Error();
    return manifest;
  } catch {
    throw new BackupError('INVALID_BACKUP', 'Missing, invalid or unsupported backup manifest');
  }
}

async function statIfPresent(path: string) {
  try { return await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Unlike backup capture, verification must never silently skip a link, a special file or a read error. */
async function checkedFiles(root: string, dir = root, skipBackups = false): Promise<string[]> {
  if (!(await lstat(dir)).isDirectory()) throw new BackupError('INVALID_BACKUP', 'Expected an ordinary directory');
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (skipBackups && entry.name === 'backups' && entry.isDirectory()) continue;
    if (entry.isDirectory()) files.push(...await checkedFiles(root, full));
    else if (entry.isFile()) files.push(posix(relative(root, full)));
    else throw new BackupError('INVALID_BACKUP', 'Unexpected link or special file');
  }
  return files.sort();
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
        for (const root of BACKUP_ASSET_ROOTS) {
          for (const rel of await listFiles(join(opts.profileRoot, root))) {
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
  if (manifest.schemaVersion > SCHEMA_VERSION) throw new BackupError('INCOMPATIBLE', 'Unsupported backup schema');
  const dbFiles = await checkedFiles(join(dir, 'db'));
  if (dbFiles.length !== DB_FILES.length || !DB_FILES.every(name => dbFiles.includes(name))) {
    throw new BackupError('INVALID_BACKUP', 'Snapshot files differ from the manifest');
  }
  for (const name of DB_FILES) {
    if (await digest(join(dir, 'db', name)) !== manifest.db[name]) throw new BackupError('INVALID_BACKUP', `Checksum mismatch: db/${name}`);
  }
  const assets = join(dir, 'assets');
  const present = new Set(await statIfPresent(assets) ? await checkedFiles(assets) : []);
  for (const asset of manifest.assets) {
    const parts = asset.path.split('/');
    if (!BACKUP_ASSET_ROOTS.some(root => parts[0] === root) || parts.length < 2
      || parts.some(p => !p || p === '.' || p === '..' || /[\\:\0]/.test(p)) || !present.delete(asset.path)) {
      throw new BackupError('INVALID_BACKUP', 'Unexpected, duplicate or missing asset');
    }
    const full = inside(assets, asset.path);
    if (await digest(full) !== asset.sha256 || (await lstat(full)).size !== asset.size) {
      throw new BackupError('INVALID_BACKUP', 'Checksum mismatch: ' + asset.path);
    }
  }
  if (present.size) throw new BackupError('INVALID_BACKUP', 'Unlisted asset files');
  return manifest;
}

export interface OpenForRestore {
  (directory: string, restoreFrom: string, options: { expectedSnapshot: { app: string; runtime: string; profile: string } }):
    Promise<{ readOnly: boolean; profileId: string; close(): Promise<void>; restoreReferences(): Promise<SnapshotReferences> }>;
}

/**
 * Restores a verified generation into an isolated sibling directory of the Profile (never over the
 * live one): the worker validates the snapshot and publishes the databases, then the assets are
 * copied and re-hashed. Returns the prepared directory; `requestRestore` arms the switch.
 */
export function prepareRestore(input: PrepareInput) {
  return withExclusive('restore', () => prepareOnce(input));
}

interface PrepareInput {
  generationDir: string; profilesRoot: string; openProfile: OpenForRestore; allowIncomplete?: boolean;
  /** Bind consent to the exact generation verified before showing the dialog. */
  confirmed?: BackupManifest;
}

const restoreName = new RegExp(`^\\.restore-${uuidPattern}(?:-${uuidPattern})?$`);
const pendingSchema = z.strictObject({
  target: z.string().regex(restoreName), generation: z.uuid(), profileId: z.uuid(), at: z.int(),
  fingerprint: sha256,
}).refine(marker => marker.target === `.restore-${marker.generation}` || marker.target.startsWith(`.restore-${marker.generation}-`));

async function preparedFingerprint(dir: string, profileId: string, switched = false) {
  const files = await checkedFiles(dir, dir, switched);
  if (!['profile.json', 'app-state.db', 'runtime.db'].every(name => files.includes(name))) {
    throw new BackupError('INVALID_BACKUP', 'Prepared restore is incomplete');
  }
  const meta = JSON.parse(await readFile(join(dir, 'profile.json'), 'utf8'));
  if (meta?.state !== 'ready' || meta.profileId !== profileId) throw new BackupError('INVALID_BACKUP', 'Unexpected restored Profile');
  const hash = createHash('sha256');
  for (const name of files) hash.update(JSON.stringify([name, await digest(join(dir, name))]));
  return hash.digest('hex');
}

/** A missing target can mean a crash after the second rename. Prove that the live copy is the prepared one. */
async function pendingRestore(profilesRoot: string, name = 'default') {
  const path = join(profilesRoot, PENDING_RESTORE_FILE);
  try {
    const file = await statIfPresent(path);
    if (!file) return null;
    if (!file.isFile() || !(await lstat(profilesRoot)).isDirectory()) throw new Error();
    const marker = pendingSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    const prepared = join(profilesRoot, marker.target);
    const exists = !!await statIfPresent(prepared);
    const actual = await preparedFingerprint(exists ? prepared : join(profilesRoot, name), marker.profileId, !exists);
    if (marker.fingerprint !== actual) throw new Error();
    return { prepared, exists, generation: marker.generation };
  } catch (error) {
    // A temporary read failure blocks startup but does not prove the old request is stale.
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code && code !== 'ENOENT' && code !== 'ENOTDIR' && !(error instanceof BackupError)) throw error;
    throw new BackupError('INVALID_BACKUP', 'Invalid pending restore marker or prepared copy');
  }
}

function conflict(): never {
  throw new BackupError('RESTORE_CONFLICT', 'A restore is already armed for the next start');
}

// Only closed-Profile recovery may replace a stale marker. Bind that decision to the same file and
// bytes, and re-check the prepared copy in case it became usable while the replacement was built.
function markerVersion(path: string) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file?.isFile()) conflict();
  return { id: [file.dev, file.ino, file.ctimeNs].join(':'), bytes: readFileSync(path) };
}

async function requireStale(root: string, name: string) {
  try { await pendingRestore(root, name); }
  catch (error) {
    if (error instanceof BackupError && error.code === 'INVALID_BACKUP') return;
    throw error;
  }
  conflict();
}

export function armStartupRestore(input: PrepareInput, name: string) {
  return withExclusive('restore', async () => {
    const path = join(input.profilesRoot, PENDING_RESTORE_FILE);
    const stale = await statIfPresent(path) ? markerVersion(path) : undefined;
    if (stale) await requireStale(input.profilesRoot, name);
    const prepared = await prepareOnce(input, !!stale);
    if (stale) await requireStale(input.profilesRoot, name);
    publishRestore(input.profilesRoot, prepared, Date.now(), stale);
    if (stale) {
      // Never sweep arbitrary siblings or follow a malformed marker outside the staging namespace.
      let old: unknown;
      try { old = JSON.parse(stale.bytes.toString())?.target; } catch { /* truncated marker */ }
      if (typeof old === 'string' && restoreName.test(old) && old !== basename(prepared.target)) {
        await rm(join(input.profilesRoot, old), { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
      }
    }
    return prepared.manifest;
  });
}

async function prepareOnce(input: PrepareInput, replacing = false) {
  const manifest = await verifyBackup(input.generationDir);
  if (input.confirmed && JSON.stringify(input.confirmed) !== JSON.stringify(manifest)) {
    throw new BackupError('INVALID_BACKUP', 'Backup changed after confirmation');
  }
  if (!manifest.complete && !(input.allowIncomplete && input.confirmed)) {
    throw new BackupError('INCOMPLETE_BACKUP', 'This generation is incomplete; restoring it needs explicit consent');
  }
  await mkdir(input.profilesRoot, { recursive: true, mode: 0o700 });
  if (!(await lstat(input.profilesRoot)).isDirectory()) throw new BackupError('INVALID_BACKUP', 'Invalid profiles directory');
  if (!replacing && await statIfPresent(join(input.profilesRoot, PENDING_RESTORE_FILE))) conflict();
  const source = relative(await realpath(input.profilesRoot), await realpath(input.generationDir));
  if (restoreName.test(source.split(sep)[0])) throw new BackupError('INVALID_BACKUP', 'Cannot restore from a staging directory');
  // A second attempt for the very same generation must never reuse the first attempt's directory.
  const target = inside(input.profilesRoot, `.restore-${manifest.id}-${randomUUID()}`);
  await mkdir(target, { mode: 0o700 });
  try {
    const sourceDb = join(input.generationDir, 'db');
    const opened = await input.openProfile(target, sourceDb, { expectedSnapshot: {
      app: manifest.db['app-state.db'], runtime: manifest.db['runtime.db'], profile: manifest.db['profile.json'],
    } });
    try {
      if (opened.profileId !== manifest.profileId || opened.readOnly) throw new BackupError('INVALID_BACKUP', 'Incompatible Profile');
      // A missing file cannot be hidden by removing its manifest entry or changing the complete flag.
      const refs = await opened.restoreReferences();
      const assets = new Map(manifest.assets.map(asset => [asset.path, asset.sha256]));
      const declared = new Set(manifest.missing.map(item => item.path));
      const missing = [
        ...refs.sharedDocs.filter(doc => assets.get(sharedDocPath(doc)) !== doc.sha256).map(sharedDocPath),
        ...refs.attachments.map(key => `attachments/${key}`).filter(path => !assets.has(path)),
        ...(refs.pendingSharedWrites ? ['shared-space'] : []),
        ...(refs.pendingMemoryWrites ? ['memory'] : []),
      ];
      if (missing.some(path => !declared.has(path))) throw new BackupError('INVALID_BACKUP', 'Undeclared missing assets');
    } finally { await opened.close(); }
    for (const asset of manifest.assets) {
      const to = inside(target, asset.path);
      await mkdir(join(to, '..'), { recursive: true, mode: 0o700 });
      await copyFile(inside(join(input.generationDir, 'assets'), asset.path), to, constants.COPYFILE_EXCL);
      if (await digest(to) !== asset.sha256) throw new BackupError('INVALID_BACKUP', `Restored asset differs: ${asset.path}`);
    }
    return { target, manifest, fingerprint: await preparedFingerprint(target, manifest.profileId) };
  } catch (error) {
    // The isolated copy is ours and was never used; the live Profile is untouched.
    await rm(target, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
    throw error;
  }
}

/** Publish once without overwriting another pending request, even if it arrived during preparation. */
export function requestRestore(profilesRoot: string, prepared: Awaited<ReturnType<typeof prepareRestore>>, at = Date.now()) {
  return publishRestore(profilesRoot, prepared, at);
}

function publishRestore(profilesRoot: string, prepared: Awaited<ReturnType<typeof prepareRestore>>, at: number,
  stale?: ReturnType<typeof markerVersion>) {
  const marker = pendingSchema.parse({ target: relative(profilesRoot, prepared.target), generation: prepared.manifest.id,
    profileId: prepared.manifest.profileId, fingerprint: prepared.fingerprint, at });
  const tmp = join(profilesRoot, `.${PENDING_RESTORE_FILE}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(marker), { flag: 'wx', mode: 0o600, flush: true });
    const path = join(profilesRoot, PENDING_RESTORE_FILE);
    if (stale) {
      const current = markerVersion(path);
      if (current.id !== stale.id || !current.bytes.equals(stale.bytes)) conflict();
      renameDurableSync(tmp, path); // No unlink gap, including after the first directory rename.
    } else if (!publishFileDurableSync(tmp, path)) conflict();
  } finally { rmSync(tmp, { force: true }); }
  return marker;
}

async function latestPreserved(profilesRoot: string, name: string): Promise<string | null> {
  const names = (await readdir(profilesRoot, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && entry.name.startsWith(`${name}.before-restore-`)).map(entry => entry.name).sort();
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
  const pending = await pendingRestore(profilesRoot, name);
  if (!pending) return { applied: false, preservedAs: null, generation: null };
  const { prepared } = pending;
  const live = join(profilesRoot, name);
  let preservedAs: string | null = null;
  if (pending.exists) {
    if (await statIfPresent(live)) {
      preservedAs = join(profilesRoot, `${name}.before-restore-${new Date(at).toISOString().replace(/[-:.]/g, '')}`);
      if (await statIfPresent(preservedAs)) throw new BackupError('RESTORE_CONFLICT', 'Existing preserved Profile');
      await rename(live, preservedAs);
    }
    await rename(prepared, live);
  }
  // Backup generations live under the Profile: carry them over so earlier generations stay restorable.
  const previous = preservedAs ?? (await latestPreserved(profilesRoot, name));
  if (previous && (await lstat(previous)).isDirectory() && (await statIfPresent(join(previous, 'backups')))?.isDirectory()
    && !await statIfPresent(join(live, 'backups'))) {
    await rename(join(previous, 'backups'), join(live, 'backups'));
  }
  await rm(markerPath, { force: true });
  return { applied: true, preservedAs, generation: pending.generation };
}
