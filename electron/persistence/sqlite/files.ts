import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, copyFileSync, createReadStream, fsyncSync, lstatSync, mkdirSync,
  openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { publishFileDurableSync, writeFileDurableSync } from '../durable-file-write.js';
import { grantDirAcl } from '../windows-directory-acl.js';
import { StorageError } from './errors.js';
import { descriptorTemp, kinds, lockName, upgradeDirName, uuidPattern as uuid, type Kind } from './layout.js';

export { descriptorTemp, kinds, lockName, upgradeDirName, type Kind };
export const file = (dir: string, kind: Kind) => join(dir, `${kind}.db`);
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const hashes = z.strictObject({ app: sha, runtime: sha, profile: sha });
const identity = { profileId: z.uuid(), ids: z.strictObject({ 'app-state': z.uuid(), runtime: z.uuid() }) };
const version = z.int().min(1);
const manifest = z.discriminatedUnion('state', [
  z.strictObject({ ...identity, state: z.enum(['initializing', 'ready']) }),
  z.strictObject({ ...identity, state: z.literal('restoring'), hashes }),
  // Both databases are being moved from `from` to `to`; `backup` names the verified pre-upgrade
  // snapshot under `upgrade/`. Each database's own user_version records the steps it completed.
  z.strictObject({ ...identity, state: z.literal('upgrading'), upgrade: z.strictObject({
    from: version, to: version, backup: z.string().regex(/^v\d+-[0-9a-f-]{36}$/), hashes,
  }) }),
]);
export type Manifest = z.infer<typeof manifest>;

export function privateDir(dir: string) {
  const created = mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new StorageError('INVALID_PROFILE', 'Invalid profile directory');
  if (created && process.platform === 'win32') grantDirAcl(dir);
  if (process.platform !== 'win32' && (info.mode & 0o077)) throw new StorageError('PERMISSION', 'Profile directory must be private (0700)');
}

export function regular(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new StorageError('INVALID_PROFILE', 'Expected regular profile file');
  return info;
}

export function protect(path: string) {
  const info = regular(path);
  if (info && process.platform !== 'win32' && (info.mode & 0o777) !== 0o600) chmodSync(path, 0o600);
}

function json<T>(bytes: Buffer, schema: z.ZodType<T>, snapshot = false): T {
  try { return schema.parse(JSON.parse(bytes.toString('utf8'))); }
  catch { throw new StorageError(snapshot ? 'INVALID_SNAPSHOT' : 'INVALID_PROFILE', 'Invalid manifest'); }
}

export function readManifest(dir: string): Manifest {
  const path = join(dir, 'profile.json');
  if (!regular(path)) throw new StorageError('INVALID_PROFILE', 'Missing profile manifest');
  return json(readFileSync(path), manifest);
}

export function publish(dir: string, meta: Manifest) {
  writeFileDurableSync(join(dir, `.profile-${randomUUID()}.tmp`), join(dir, 'profile.json'), JSON.stringify(meta), 0o600);
}

export function stagingNames(dir: string, meta: Manifest) {
  const tmp = new RegExp(`^\\.(?:${meta.ids.runtime}|${meta.ids['app-state']})-${uuid}\\.tmp(?:-journal)?$`);
  const names = readdirSync(dir);
  const staging = names.filter(n => descriptorTemp.test(n) || tmp.test(n));
  if (meta.state === 'initializing' || meta.state === 'restoring') {
    const allowed = new Set([lockName, 'profile.json', upgradeDirName, ...kinds.map(k => `${k}.db`), ...staging]);
    if (names.some(n => !allowed.has(n))) throw new StorageError('INVALID_PROFILE', 'Unknown initialization content');
  }
  return staging;
}

// Both initialization and restore publish only complete files. On interruption the manifest
// identifies the batch, and another invocation can verify/reuse already published files.
export async function stage(dir: string, meta: Pick<Manifest, 'ids'>, kind: Kind, build: (tmp: string) => Promise<void> | void) {
  const tmp = join(dir, `.${meta.ids[kind]}-${randomUUID()}.tmp`);
  try {
    await build(tmp);
    const fd = openSync(tmp, 'r+');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    if (!publishFileDurableSync(tmp, file(dir, kind))) throw new StorageError('INVALID_PROFILE', 'Refusing to replace existing database');
  } finally {
    rmSync(tmp, { force: true });
    rmSync(`${tmp}-journal`, { force: true });
  }
}

async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function snapshotHashes(dir: string, profile = readFileSync(join(dir, 'profile.json'))) {
  return { app: await digest(file(dir, 'app-state')), runtime: await digest(file(dir, 'runtime')), profile: createHash('sha256').update(profile).digest('hex') };
}

export function checkSnapshotFiles(dir: string, complete: boolean) {
  const expected = ['profile.json', ...kinds.map(k => `${k}.db`)];
  if (complete) expected.push('snapshot.json');
  if (readdirSync(dir).length !== expected.length || !expected.every(name => lstatSync(join(dir, name), { throwIfNoEntry: false })?.isFile())) {
    throw new StorageError('INVALID_SNAPSHOT', 'Snapshot must contain only standalone files, without sidecars');
  }
}

export async function verifySnapshot(dir: string) {
  checkSnapshotFiles(dir, true);
  const expected = json(readFileSync(join(dir, 'snapshot.json')), hashes, true);
  const bytes = readFileSync(join(dir, 'profile.json'));
  const actual = await snapshotHashes(dir, bytes);
  if (actual.profile !== expected.profile || actual.app !== expected.app || actual.runtime !== expected.runtime) {
    throw new StorageError('INVALID_SNAPSHOT', 'Snapshot checksum mismatch');
  }
  const meta = json(bytes, manifest, true);
  if (meta.state !== 'ready') throw new StorageError('INVALID_SNAPSHOT', 'Incomplete snapshot');
  return { ...meta, state: 'restoring' as const, hashes: actual };
}

export async function restoreFiles(dir: string, source: string, meta: Pick<Manifest, 'ids'> & { hashes: z.infer<typeof hashes> }) {
  for (const kind of kinds) {
    const expected = kind === 'runtime' ? meta.hashes.runtime : meta.hashes.app;
    const verify = async (path: string) => {
      if (await digest(path) !== expected) throw new StorageError('INVALID_SNAPSHOT', 'Restored file checksum mismatch');
    };
    if (regular(file(dir, kind))) await verify(file(dir, kind));
    else await stage(dir, meta, kind, async tmp => {
      copyFileSync(file(source, kind), tmp, constants.COPYFILE_EXCL);
      protect(tmp);
      await verify(tmp);
    });
  }
}
