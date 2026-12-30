import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  unlink,
  rmdir,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { renameDurable, syncDirectory } from '../persistence/durable-file-write.js';
import type { AppState } from '../persistence/sqlite/client.js';
import { inspectLocalWorkspaceDirectory } from '../git/workspace-inspect.js';
import {
  changedEntries,
  isBinary,
  type SnapshotEntry,
  type SnapshotManifest,
  unifiedFileDiff,
} from './snapshot-diff.js';
import { workspaceIgnore } from './ignore-rules.js';

const MAX_FILE = 32 * 1024 * 1024;
const MAX_FILES = 20_000;
const MAX_TOTAL = 2 * 1024 * 1024 * 1024;
const WEEK = 7 * 86_400_000;
const SHA = /^[a-f0-9]{64}$/;
type Cache = { path: string; mtimeNs: string; size: number; sha256: string };
type Trigger = 'manual' | 'pre-turn' | 'post-turn' | 'pre-restore' | 'import';

function safeRel(path: string) {
  if (
    !path ||
    path.includes('\\') ||
    path.includes('\0') ||
    isAbsolute(path) ||
    path.split('/').some((s) => !s || s === '.' || s === '..')
  )
    throw new Error('invalid_snapshot_path');
  return path;
}
function contained(root: string, target: string) {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
async function safeTarget(root: string, rel: string) {
  const path = join(root, ...safeRel(rel).split('/'));
  if (!contained(root, path)) throw new Error('snapshot_path_escape');
  let current = root;
  for (const segment of rel.split('/')) {
    current = join(current, segment);
    const item = await lstat(current).catch((e) => {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    });
    if (item?.isSymbolicLink()) throw new Error('snapshot_symlink_unsafe');
  }
  return path;
}
function digest(manifest: SnapshotManifest) {
  return createHash('sha256')
    .update(
      JSON.stringify(
        manifest.rulesVersion === 3
          ? [3, manifest.ruleProof, manifest.rulePaths, manifest.entries, manifest.skippedLarge ?? []]
          : manifest.rulesVersion === 2
            ? [2, manifest.ruleProof, manifest.entries, manifest.skippedLarge ?? []]
            : manifest.rulesVersion === 1
              ? [1, manifest.entries, manifest.skippedLarge ?? []]
              : manifest.skippedLarge?.length
                ? [manifest.entries, manifest.skippedLarge]
                : manifest.entries,
      ),
    )
    .digest('hex');
}

export function workspaceKey(root: string) {
  return createHash('sha256').update(root).digest('hex');
}
export class WorkspaceSnapshotManager {
  private previews = new Map<string, { workspaceId: string; ids: string[]; expires: number }>();
  private readonly pending = new Map<string, Promise<unknown>>();
  constructor(
    private readonly db: AppState,
    private readonly profileSnapshots: string,
    private readonly userData?: string,
    private readonly now: () => number = Date.now,
    private readonly externalLock?: (root: string, run: () => Promise<unknown>) => Promise<unknown>,
  ) {}
  private async serial<T>(root: string, run: () => Promise<T>, destructive = false): Promise<T> {
    const previous = this.pending.get(root) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(() => (destructive && this.externalLock ? (this.externalLock(root, run) as Promise<T>) : run()));
    this.pending.set(root, current);
    try {
      return await current;
    } finally {
      if (this.pending.get(root) === current) this.pending.delete(root);
    }
  }

  private objectPath(hash: string) {
    if (!SHA.test(hash)) throw new Error('invalid_snapshot_hash');
    return join(this.profileSnapshots, 'objects', 'sha256', hash.slice(0, 2), hash);
  }
  private manifestPath(workspaceId: string, snapshotId: string) {
    if (!SHA.test(workspaceId) || !SHA.test(snapshotId)) throw new Error('invalid_snapshot_id');
    return join(this.profileSnapshots, 'manifests', workspaceId, `${snapshotId}.json`);
  }
  private async workspace(cwd: string, register = false) {
    const result = await inspectLocalWorkspaceDirectory(cwd, {
      checkSelectable: true,
      userData: this.userData,
    });
    if (!result.ok) throw Object.assign(new Error(result.error), { code: result.code });
    return {
      root: result.rootPath,
      id: register ? await this.db.snapshotWorkspace(result.rootPath) : workspaceKey(result.rootPath),
    };
  }
  private async load(workspaceId: string, snapshotId: string): Promise<SnapshotManifest> {
    const raw = JSON.parse(
      await readFile(this.manifestPath(workspaceId, snapshotId), 'utf8'),
    ) as SnapshotManifest;
    if (
      !raw ||
      typeof raw.entries !== 'object' ||
      Array.isArray(raw.entries) ||
      (digest(raw) !== snapshotId &&
        (raw.rulesVersion !== undefined || digest({ entries: raw.entries }) !== snapshotId))
    )
      throw new Error('snapshot_manifest_corrupt');
    for (const [path, entry] of Object.entries(raw.entries))
      if (!safeRel(path) || !SHA.test(entry.sha256) || entry.size < 0)
        throw new Error('snapshot_manifest_corrupt');
    return raw;
  }
  private async hashFile(path: string, object: boolean, quota?: { used: number }, parsed?: Buffer) {
    const hasher = createHash('sha256');
    let bytes = 0;
    const temp = join(this.profileSnapshots, 'objects', `.tmp-${randomUUID()}`);
    let writer: Awaited<ReturnType<typeof open>> | null = null;
    if (object) {
      await mkdir(dirname(temp), { recursive: true, mode: 0o700 });
      writer = await open(temp, 'wx', 0o600);
    }
    try {
      const source = parsed ? null : await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        for await (const chunk of source ? source.createReadStream() : [parsed!]) {
          const data = chunk as Buffer;
          bytes += data.length;
          if (bytes > MAX_FILE) throw new Error('snapshot_file_too_large');
          hasher.update(data);
          if (writer) await writer.write(data);
        }
      } finally {
        await source?.close();
      }
      if (writer) await writer.sync();
      const sha256 = hasher.digest('hex');
      if (writer) {
        await writer.close();
        writer = null;
        const destination = this.objectPath(sha256);
        await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
        try {
          if (quota && quota.used + bytes > MAX_TOTAL) throw new Error('snapshot_quota_exceeded');
          await link(temp, destination);
          await syncDirectory(dirname(destination));
          if (quota) quota.used += bytes;
          await chmod(destination, 0o400);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        }
      }
      return { sha256, bytes };
    } finally {
      if (writer) await writer.close();
      if (object) await rm(temp, { force: true });
    }
  }
  private async objectUsage() {
    const base = join(this.profileSnapshots, 'objects', 'sha256');
    let bytes = 0;
    if ((await lstat(base).catch(() => null))?.isSymbolicLink())
      throw new Error('snapshot_object_path_unsafe');
    for (const prefix of await readdir(base).catch(() => [])) {
      if ((await lstat(join(base, prefix))).isSymbolicLink()) throw new Error('snapshot_object_path_unsafe');
      for (const hash of await readdir(join(base, prefix)).catch(() => [])) {
        if (SHA.test(hash)) bytes += (await stat(join(base, prefix, hash))).size;
      }
    }
    return bytes;
  }
  private async scan(
    root: string,
    workspaceId: string,
    objects: boolean,
    fresh = false,
    signal?: AbortSignal,
  ) {
    const quota = objects ? { used: await this.objectUsage() } : undefined;
    const ignore = await workspaceIgnore(root);
    const cached = new Map(
      (fresh ? [] : await this.db.snapshotCache(workspaceId)).map((row) => [row.path, row]),
    );
    const entries: Record<string, SnapshotEntry> = Object.create(null);
    const cache: Cache[] = [];
    const skippedLarge: string[] = [];
    let count = 0,
      total = 0;
    const walk = async (dir: string, prefix: string): Promise<void> => {
      for (const dirent of await readdir(dir, { withFileTypes: true })) {
        const rel = prefix ? `${prefix}/${dirent.name}` : dirent.name;
        if (await ignore(rel, dirent.isDirectory())) {
          if (ignore.ruleBytes.has(rel)) throw Error('snapshot_ignored_rules');
          continue;
        }
        if (dirent.isSymbolicLink()) continue;
        const full = join(dir, dirent.name);
        if (dirent.isDirectory()) {
          if (!(await lstat(full)).isDirectory() || !contained(root, await realpath(full)))
            throw new Error('snapshot_symlink_unsafe');
          await walk(full, rel);
          continue;
        }
        if (!dirent.isFile()) continue;
        if (++count > MAX_FILES) throw new Error('snapshot_file_limit');
        const info = await lstat(full, { bigint: true });
        if (!info.isFile()) continue;
        const size = Number(info.size);
        if (size > MAX_FILE) {
          skippedLarge.push(rel);
          continue;
        }
        total += size;
        if (total > MAX_TOTAL) throw new Error('snapshot_quota_exceeded');
        const mtimeNs = info.mtimeNs.toString();
        signal?.throwIfAborted();
        const parsed = ignore.ruleBytes.get(rel);
        if (parsed === null || (parsed && parsed.length !== size)) throw Error('snapshot_ignore_changed');
        const prior = fresh || parsed ? undefined : cached.get(rel);
        const usable =
          prior &&
          prior.mtimeNs === mtimeNs &&
          prior.size === size &&
          (!objects ||
            (await stat(this.objectPath(prior.sha256)).then(
              () => true,
              () => false,
            )));
        const sha256 = usable ? prior.sha256 : (await this.hashFile(full, objects, quota, parsed)).sha256;
        entries[rel] = { sha256, size, mode: Number(info.mode) & 0o777 };
        cache.push({ path: rel, mtimeNs, size, sha256 });
      }
    };
    await walk(root, '');
    await ignore.verify();
    for (const rel of ignore.rulePaths.values())
      if (!Object.hasOwn(entries, rel)) throw Error('snapshot_ignored_rules');
    return {
      manifest: {
        rulesVersion: 3,
        rulePaths: Object.fromEntries([...ignore.rulePaths].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
        ruleProof: ignore.ruleProof,
        entries: Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))),
        skippedLarge: skippedLarge.sort(),
      },
      cache,
      fileCount: Object.keys(entries).length,
      totalBytes: total,
    };
  }
  private frozen = new Map<
    string,
    {
      root: string;
      manifest: SnapshotManifest;
      files: Map<string, Buffer>;
      size: number;
      leases: Set<string>;
      loading: Map<string, Promise<Buffer>>;
    }
  >();
  private reserve(bytes: number, extraVersion: boolean, keep: string) {
    let total = [...this.frozen.values()].reduce((n, v) => n + v.size, bytes);
    for (const [key, v] of this.frozen) {
      if (total <= 256 * 1024 * 1024 && (!extraVersion || this.frozen.size < 64)) break;
      if (key === keep || v.leases.size || v.loading.size) continue;
      this.frozen.delete(key);
      total -= v.size;
    }
    if (total > 256 * 1024 * 1024 || (extraVersion && this.frozen.size >= 64))
      throw Error('预览内存已满，请关闭不再使用的版本');
  }
  retainPreview(root: string, version: string, lease: string) {
    this.frozen.get(workspaceKey(root) + version)?.leases.add(lease);
  }
  releasePreview(lease: string) {
    for (const preview of this.frozen.values()) preview.leases.delete(lease);
  }
  private async loadPreview(key: string, path: string, maxBytes: number) {
    const preview = this.frozen.get(key)!;
    const item = Object.hasOwn(preview.manifest.entries, path) ? preview.manifest.entries[path] : undefined;
    if (!item || !Number.isSafeInteger(maxBytes) || item.size > maxBytes)
      throw Error('snapshot_file_missing');
    const cached = preview.files.get(path);
    if (cached) return cached;
    const pending = preview.loading.get(path);
    if (pending) return pending;
    this.reserve(item.size, false, key);
    preview.size += item.size;
    const read = async () => {
      const file = await open(
        await safeTarget(preview.root, path),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size !== item.size) throw Error('preview_changed');
        const data = Buffer.alloc(item.size);
        if (
          (await file.read(data)).bytesRead !== item.size ||
          createHash('sha256').update(data).digest('hex') !== item.sha256
        )
          throw Error('preview_changed');
        preview.files.set(path, data);
        return data;
      } finally {
        await file.close();
      }
    };
    const task = read();
    preview.loading.set(path, task);
    try {
      return await task;
    } catch (e) {
      preview.size -= item.size;
      throw e;
    } finally {
      preview.loading.delete(path);
    }
  }
  async freezePreview(cwd: string, entry: string, signal?: AbortSignal, lease?: string) {
    signal?.throwIfAborted();
    const { root, id } = await this.workspace(cwd);
    const { manifest } = await this.scan(root, id, false, true, signal);
    signal?.throwIfAborted();
    if (!Object.hasOwn(manifest.entries, safeRel(entry))) throw Error('snapshot_file_missing');
    const version = digest(manifest),
      key = id + version;
    if (!this.frozen.has(key)) {
      this.reserve(0, true, key);
      this.frozen.set(key, {
        root,
        manifest,
        files: new Map(),
        size: 0,
        leases: new Set(),
        loading: new Map(),
      });
    }
    if (lease) this.retainPreview(root, version, lease);
    try {
      await this.loadPreview(key, entry, MAX_FILE);
      signal?.throwIfAborted();
      return version;
    } catch (e) {
      if (lease) this.releasePreview(lease);
      throw e;
    }
  }
  previewVersions(root: string) {
    const id = workspaceKey(root);
    return [...this.frozen.keys()].filter((k) => k.startsWith(id)).map((k) => k.slice(id.length));
  }
  async savePreview(root: string, version: string, label: string) {
    const { id } = await this.workspace(root);
    if (!this.frozen.has(id + version)) return;
    if ((await this.db.snapshotList(id, Number.MAX_SAFE_INTEGER)).some((s) => s.snapshotId === version))
      return;
    await this.serial(root, async () => {
      const scan = await this.scan(root, id, false, true);
      if (digest(scan.manifest) !== version) throw Error('工作区已变化，请刷新预览后再保存');
      await this.db.snapshotWorkspace(root);
      await this.captureUnlocked(root, id, { label }, version);
    });
  }
  onPostTurn?: (root: string, version: string, agentId: string) => void;
  async capture(
    cwd: string,
    opts: {
      trigger?: Trigger;
      activate?: boolean;
      expectedSnapshotId?: string;
      label?: string;
      pinned?: boolean;
      parentId?: string | null;
      agentId?: string;
      turnKey?: string;
    } = {},
  ) {
    const { root, id } = await this.workspace(cwd, true);
    const result = await this.serial(root, () => this.captureUnlocked(root, id, opts));
    if (opts.trigger === 'post-turn' && opts.agentId && result.snapshot.snapshotId !== opts.parentId)
      this.onPostTurn?.(root, result.snapshot.snapshotId, opts.agentId);
    return result;
  }
  private async captureUnlocked(
    root: string,
    id: string,
    opts: {
      trigger?: Trigger;
      activate?: boolean;
      expectedSnapshotId?: string;
      label?: string;
      pinned?: boolean;
      parentId?: string | null;
      agentId?: string;
      turnKey?: string;
    } = {},
    expected?: string,
  ) {
    const result = await this.scan(root, id, true, true);
    const snapshotId = digest(result.manifest);
    if (expected && snapshotId !== expected) throw Error('preview_changed');
    if (opts.expectedSnapshotId !== undefined && snapshotId !== opts.expectedSnapshotId)
      throw Error('工作区已变化，请重新选择版本');
    const parentId = opts.parentId ?? (await this.db.snapshotActive(id));
    const prior = (
      (await this.db.snapshotList(id, Number.MAX_SAFE_INTEGER)) as Array<{ snapshotId: string }>
    ).find((row) => row.snapshotId === snapshotId);
    if (prior) {
      if (opts.activate !== false && opts.trigger !== 'pre-restore')
        await this.db.snapshotActivate(id, snapshotId);
      return { workspaceId: id, snapshot: prior, created: false };
    }
    const path = this.manifestPath(id, snapshotId);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(result.manifest));
        await file.sync();
      } finally {
        await file.close();
      }
      await renameDurable(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
    const createdAt = this.now();
    await this.db.snapshotStore({
      workspaceId: id,
      snapshotId,
      parentId,
      trigger: opts.trigger ?? 'manual',
      label: opts.label ?? '',
      agentId: opts.agentId,
      turnKey: opts.turnKey,
      fileCount: result.fileCount,
      totalBytes: result.totalBytes,
      createdAt,
      pinned: opts.pinned,
      preserveBaseline: opts.activate === false || opts.trigger === 'pre-restore',
      cache: result.cache,
    });
    if (opts.activate !== false && opts.trigger !== 'pre-restore')
      await this.db.snapshotActivate(id, snapshotId);
    return {
      workspaceId: id,
      snapshot: {
        workspaceId: id,
        snapshotId,
        parentId,
        trigger: opts.trigger ?? 'manual',
        label: opts.label ?? '',
        fileCount: result.fileCount,
        totalBytes: result.totalBytes,
        createdAt,
        pinned: opts.pinned ?? false,
      },
      created: true,
    };
  }
  async list(cwd: string, limit = 100) {
    const { root, id } = await this.workspace(cwd);
    const snapshots = await this.db.snapshotList(id, limit);
    const status = await this.status(root);
    return { workspaceId: id, snapshots, dirtyCount: status.entries.length };
  }
  // The room picker only needs durable rows. Avoid a full dirty-tree scan on every open.
  private async storedEntry(id: string, version: string, path: string, checked = new Set<string>()) {
    try {
      const { entries } = await this.load(id, version);
      if (!Object.hasOwn(entries, path)) return false;
      const item = entries[path];
      // Companion edits often share the same entry. Verify its bytes once per listing.
      const key = item.sha256 + ':' + item.size;
      if (!checked.has(key)) {
        await this.checkedObject(item);
        checked.add(key);
      }
      return true;
    } catch {
      return false;
    }
  }

  async snapshotLabels(cwd: string, ids: string[]) {
    const { id } = await this.workspace(cwd);
    const rows = ids.length ? await this.db.snapshotLabels(id, [...new Set(ids)]) : [];
    return new Map(rows.map(row => [row.snapshotId, row]));
  }

  async storedVersions(cwd: string, limit?: number, entry?: string, selected?: string) {
    const { id } = await this.workspace(cwd);
    const rows = await this.db.snapshotList(id, entry ? Number.MAX_SAFE_INTEGER : limit);
    if (!entry) return { workspaceId: id, snapshots: rows };
    const path = safeRel(entry);
    const snapshots: typeof rows = [];
    const checked = new Set<string>();
    for (const row of rows) {
      if (limit && snapshots.length >= limit) {
        if (!selected) break;
        if (row.snapshotId !== selected) continue;
      }
      if (await this.storedEntry(id, String(row.snapshotId), path, checked)) snapshots.push(row);
    }
    return { workspaceId: id, snapshots };
  }

  async hasRoomVersion(cwd: string, entry: string, version: string, fromMessage: boolean) {
    const { id } = await this.workspace(cwd);
    const path = safeRel(entry);
    const preview = fromMessage && this.frozen.get(id + version);
    if (preview && Object.hasOwn(preview.manifest.entries, path)) return true;
    return (await this.db.snapshotList(id, Number.MAX_SAFE_INTEGER)).some(row => row.snapshotId === version)
      && this.storedEntry(id, version, path);
  }
  async workingVersion(cwd: string) {
    const { root, id } = await this.workspace(cwd);
    return digest((await this.scan(root, id, false, true)).manifest);
  }
  async matchesWorking(cwd: string, version: string) {
    return (await this.workingVersion(cwd)) === version;
  }
  async status(cwd: string, baseSnapshotId?: string) {
    const { root, id } = await this.workspace(cwd);
    const base = baseSnapshotId ?? (await this.db.snapshotActive(id));
    const from = base
      ? ((baseSnapshotId ? this.frozen.get(id + base)?.manifest : undefined) ?? (await this.load(id, base)))
      : { entries: {} };
    const working = (await this.scan(root, id, false, true)).manifest;
    return { baseSnapshotId: base, entries: changedEntries(from, working) };
  }
  private async resolveWorkspace(input: string) {
    if (SHA.test(input)) {
      if (!(await this.db.snapshotRoot(input))) throw new Error('snapshot_workspace_missing');
      return input;
    }
    return (await this.workspace(input)).id;
  }
  async readSnapshotBuffer(
    cwdOrWorkspaceId: string,
    snapshotId: string,
    relPath: string,
    maxBytes = MAX_FILE,
  ) {
    const path = safeRel(relPath);
    const key = await this.resolveWorkspace(cwdOrWorkspaceId);
    const preview = this.frozen.get(key + snapshotId);
    if (preview) return Buffer.from(await this.loadPreview(key + snapshotId, path, maxBytes));
    const { entries } = await this.load(key, snapshotId);
    if (!Object.hasOwn(entries, path)) throw new Error('snapshot_file_missing');
    const { sha256, size } = entries[path];
    if (
      !Number.isSafeInteger(maxBytes) ||
      !Number.isSafeInteger(size) ||
      size > Math.min(MAX_FILE, maxBytes)
    ) {
      throw new Error('snapshot_file_too_large');
    }
    return this.checkedObject({ sha256, size });
  }
  private async checkedObject({ sha256, size }: Pick<SnapshotEntry, 'sha256' | 'size'>) {
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE) throw Error('snapshot_object_corrupt');
    const file = await open(this.objectPath(sha256), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size !== size) throw new Error('snapshot_object_corrupt');
      const data = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await file.read(data, offset, size - offset, offset);
        if (!bytesRead) throw new Error('snapshot_object_corrupt');
        offset += bytesRead;
      }
      if (createHash('sha256').update(data).digest('hex') !== sha256)
        throw new Error('snapshot_object_corrupt');
      return data;
    } finally {
      await file.close();
    }
  }

  async readSnapshotFile(cwdOrWorkspaceId: string, snapshotId: string, relPath: string) {
    const id = await this.resolveWorkspace(cwdOrWorkspaceId);
    const manifest = await this.load(id, snapshotId);
    const entry = manifest.entries[safeRel(relPath)];
    if (!entry) throw new Error('snapshot_file_missing');
    const size = Math.min(entry.size, 512 * 1024);
    const file = await open(this.objectPath(entry.sha256), 'r');
    const data = Buffer.alloc(size);
    try {
      await file.read(data, 0, size, 0);
    } finally {
      await file.close();
    }
    const binary = isBinary(data);
    return {
      content: binary ? null : data.toString('utf8'),
      binary,
      size: entry.size,
      truncated: entry.size > size,
    };
  }
  async openSnapshotFiles(workspaceId: string, snapshotId: string) {
    const id = await this.resolveWorkspace(workspaceId);
    return this.load(id, snapshotId);
  }
  async diffSnapshots(
    cwd: string,
    fromSnapshotId: string | null,
    toSnapshotId: string | 'working',
    path?: string,
    contextLines = 3,
  ) {
    const { root, id } = await this.workspace(cwd);
    const from = fromSnapshotId ? await this.load(id, fromSnapshotId) : { entries: {} };
    const to =
      toSnapshotId === 'working'
        ? (await this.scan(root, id, false, true)).manifest
        : await this.load(id, toSnapshotId);
    const changes = changedEntries(from, to).filter((row) => !path || row.path === safeRel(path));
    let diff = '',
      binary = false,
      truncated = false;
    for (const change of changes) {
      const old = from.entries[change.path]
        ? await readFile(this.objectPath(from.entries[change.path]!.sha256))
        : null;
      const newer = to.entries[change.path]
        ? toSnapshotId === 'working'
          ? await readFile(await safeTarget(root, change.path))
          : await readFile(this.objectPath(to.entries[change.path]!.sha256))
        : null;
      const result = unifiedFileDiff(change.path, old, newer, contextLines);
      binary ||= result.binary;
      if (diff.length + result.diff.length > 512 * 1024) {
        truncated = true;
        break;
      }
      diff += result.diff;
    }
    return { diff, truncated, binary, path: path ?? null, entries: changes };
  }
  private undo = new Map<
    string,
    {
      backup: string;
      token: string;
      full: boolean;
      changes: Map<string, { before?: SnapshotEntry; after?: SnapshotEntry }>;
    }
  >();
  async restoreSnapshot(cwd: string, snapshotId: string, paths?: string[], undoToken?: string) {
    const { root, id } = await this.workspace(cwd, true);
    return this.serial(root, () => this.restoreUnlocked(root, id, snapshotId, paths, undoToken), true);
  }
  private async restoreUnlocked(
    root: string,
    id: string,
    snapshotId: string,
    paths?: string[],
    undoToken?: string,
  ) {
    const last = this.undo.get(id);
    const undo =
      typeof undoToken === 'string' && !paths && last?.backup === snapshotId && last.token === undoToken
        ? last
        : undefined;
    if (undoToken !== undefined && !undo) throw Error('snapshot_undo_expired');
    if (undo) paths = [...undo.changes.keys()];
    const target = await this.load(id, snapshotId);
    const active = await this.db.snapshotActive(id);
    const baseline: SnapshotManifest = active ? await this.load(id, active) : { entries: {} };
    for (const path of paths ?? [...Object.keys(baseline.entries), ...Object.keys(target.entries)])
      await safeTarget(root, path);
    const backup = await this.captureUnlocked(root, id, { trigger: 'pre-restore', label: '回滚前保护快照' });
    const backupSnapshotId = backup.snapshot.snapshotId;
    const before = await this.load(id, backupSnapshotId);
    const skipped = new Set([
      ...(before.skippedLarge ?? []),
      ...(target.skippedLarge ?? []),
      ...(baseline.skippedLarge ?? []),
    ]);
    const candidates = new Set(
      paths
        ? paths.map(safeRel)
        : [...Object.keys(baseline.entries), ...Object.keys(target.entries), ...skipped],
    );
    const ignored = await workspaceIgnore(root);
    const rules = target.rulePaths ?? {};
    const aliases = new Set(Object.keys(rules).map((key) => key.normalize('NFC').toLowerCase()));
    const targetIgnore = await workspaceIgnore(root, async (path) => {
      if (target.rulesVersion !== 3)
        return Object.hasOwn(target.entries, path) ? this.checkedObject(target.entries[path]) : null;
      if (!Object.hasOwn(rules, path)) {
        if (aliases.has(path.normalize('NFC').toLowerCase())) throw Error('snapshot_unknown_ignore_rules');
        return null;
      }
      const actual = rules[path];
      if (actual.toLowerCase() !== path.toLowerCase() || !Object.hasOwn(target.entries, actual))
        throw Error('snapshot_unknown_ignore_rules');
      return this.checkedObject(target.entries[actual]);
    });
    const selected: string[] = [];
    const fingerprint = (m: SnapshotManifest, path: string) =>
      Object.hasOwn(m.entries, path) ? m.entries[path] : undefined;
    const equal = (a?: SnapshotEntry, b?: SnapshotEntry) => a?.sha256 === b?.sha256 && a?.mode === b?.mode;
    const changes = new Map<string, { before?: SnapshotEntry; after?: SnapshotEntry }>();

    for (const rel of candidates) {
      const tracked = Object.hasOwn(baseline.entries, rel),
        hasTarget = Object.hasOwn(target.entries, rel),
        exists = Object.hasOwn(before.entries, rel);
      if (skipped.has(rel)) {
        if (tracked || hasTarget || exists || paths) throw Error('snapshot_skipped_conflict');
        continue;
      }
      const path = await safeTarget(root, rel);
      if ((await ignored(rel, false)) || (await targetIgnore(rel, false)))
        throw Error('snapshot_ignored_path');
      if (
        !hasTarget &&
        exists &&
        tracked &&
        (target.rulesVersion !== 3 ||
          !target.rulePaths ||
          target.ruleProof !== before.ruleProof ||
          targetIgnore.ruleProof !== before.ruleProof)
      )
        throw Error('snapshot_unknown_ignore_rules');
      const from = fingerprint(before, rel),
        to = fingerprint(target, rel);
      const expected = undo?.changes.get(rel);
      if (expected && (!equal(expected.after, from) || !equal(expected.before, to)))
        throw Error('snapshot_undo_conflict');
      const info = await lstat(path).catch((e) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
      if (info && !exists) throw Error('snapshot_skipped_conflict');
      if (!expected && !tracked && exists) {
        if (hasTarget && target.entries[rel].sha256 !== before.entries[rel].sha256)
          throw Error('snapshot_untracked_conflict');
        if (paths && !hasTarget) throw Error('snapshot_untracked_conflict');
        continue;
      }
      if (!expected && !hasTarget && !tracked) continue;
      if (equal(from, to)) continue;
      changes.set(rel, { before: from, after: to });
      if (hasTarget) await this.checkedObject(target.entries[rel]);
      if (exists) await this.checkedObject(before.entries[rel]);
      selected.push(rel);
    }
    const recheck = await this.scan(root, id, false, true);
    if (digest(recheck.manifest) !== backupSnapshotId) throw Error('snapshot_restore_conflict');
    let restoredFiles = 0,
      deletedFiles = 0;
    for (const rel of selected) {
      const path = await safeTarget(root, rel);
      const entry = Object.hasOwn(target.entries, rel) ? target.entries[rel] : undefined;
      if (entry) {
        await mkdir(dirname(path), { recursive: true });
        await safeTarget(root, rel);
        const temp = `${path}.${randomUUID()}.tmp`;
        const data = await this.checkedObject(entry);
        const file = await open(temp, 'wx', entry.mode);
        try {
          try {
            await file.writeFile(data);
            await file.chmod(entry.mode);
            await file.sync();
          } finally {
            await file.close();
          }
          await renameDurable(temp, path);
          restoredFiles++;
        } finally {
          await rm(temp, { force: true });
        }
      } else if (Object.hasOwn(before.entries, rel)) {
        try {
          await unlink(path);
          deletedFiles++;
        } catch (e) {
          throw e;
        }
        let parent = dirname(path);
        while (parent !== root && contained(root, parent)) {
          try {
            await rmdir(parent);
          } catch (e) {
            if (
              (e as NodeJS.ErrnoException).code !== 'ENOTEMPTY' &&
              (e as NodeJS.ErrnoException).code !== 'EEXIST' &&
              (e as NodeJS.ErrnoException).code !== 'ENOENT'
            )
              throw e;
            break;
          }
          parent = dirname(parent);
        }
      }
    }
    const full = undo?.full ?? !paths;
    const next = snapshotId;
    if (full && next) await this.db.snapshotActivate(id, next);
    const token = randomUUID();
    this.undo.set(id, { backup: backupSnapshotId, token, full, changes });
    return { backupSnapshotId, undoToken: token, restoredFiles, deletedFiles };
  }
  async pin(cwd: string, snapshotId: string, pinned: boolean) {
    const { id } = await this.workspace(cwd);
    if (!(await this.db.snapshotPin({ workspaceId: id, snapshotId, pinned })))
      throw new Error('snapshot_missing');
  }
  async reclaimPreview(cwd: string) {
    const { id } = await this.workspace(cwd);
    const rows = (await this.db.snapshotList(id, Number.MAX_SAFE_INTEGER)) as Array<{
      snapshotId: string;
      pinned: number;
      createdAt: number;
    }>;
    const baseline = await this.db.snapshotActive(id);
    const ids = rows
      .filter((row) => row.snapshotId !== baseline && !row.pinned && row.createdAt < this.now() - WEEK)
      .map((row) => row.snapshotId);
    const token = randomUUID();
    this.previews.set(token, { workspaceId: id, ids, expires: this.now() + 60_000 });
    return { token, snapshotCount: ids.length };
  }
  async reclaimConfirm(cwd: string, token: string) {
    const { root, id } = await this.workspace(cwd);
    const preview = this.previews.get(token);
    if (!preview || preview.workspaceId !== id || preview.expires < this.now())
      throw new Error('reclaim_preview_expired');
    this.previews.delete(token);
    return this.serial(root, () => this.reclaimUnlocked(id, preview.ids), true);
  }
  private async reclaimUnlocked(id: string, ids: string[]) {
    const baseline = await this.db.snapshotActive(id);
    const deleted = await this.db.snapshotDelete({
      workspaceId: id,
      snapshotIds: ids.filter((value) => value !== baseline),
      before: this.now() - WEEK,
    });
    for (const snapshotId of deleted) await rm(this.manifestPath(id, snapshotId), { force: true });
    // Only authoritative records can keep an object alive; stray manifest files are not references.
    const keep = new Set<string>();
    for (const row of await this.db.snapshotAllRecords()) {
      const manifest = await this.load(row.workspaceId, row.snapshotId);
      for (const entry of Object.values(manifest.entries)) keep.add(entry.sha256);
    }
    const ledgerPath = join(this.profileSnapshots, 'objects', 'orphans.json');
    let previous: Record<string, number> = {};
    let corrupt = false;
    try {
      const ledgerInfo = await lstat(ledgerPath);
      if (!ledgerInfo.isFile() || ledgerInfo.size > 4 * 1024 * 1024) throw new Error('orphan_ledger_corrupt');
      const decoded = JSON.parse(await readFile(ledgerPath, 'utf8')) as {
        version: number;
        orphans: Record<string, number>;
      };
      if (
        decoded.version !== 1 ||
        !decoded.orphans ||
        typeof decoded.orphans !== 'object' ||
        Array.isArray(decoded.orphans) ||
        Object.entries(decoded.orphans).some(
          ([hash, at]) => !SHA.test(hash) || !Number.isFinite(at) || at < 0,
        )
      )
        throw new Error('orphan_ledger_corrupt');
      previous = decoded.orphans;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
        corrupt = true;
        await renameDurable(ledgerPath, `${ledgerPath}.corrupt-${randomUUID()}`);
      }
    }
    const next: Record<string, number> = {};
    const base = join(this.profileSnapshots, 'objects', 'sha256');
    if ((await lstat(base).catch(() => null))?.isSymbolicLink())
      throw new Error('snapshot_object_path_unsafe');
    for (const prefix of await readdir(base).catch(() => [])) {
      if (!/^[a-f0-9]{2}$/.test(prefix)) continue;
      const directory = join(base, prefix);
      if (!(await lstat(directory)).isDirectory()) continue;
      for (const hash of await readdir(directory).catch(() => [])) {
        if (!SHA.test(hash) || hash.slice(0, 2) !== prefix || keep.has(hash)) continue;
        const path = join(directory, hash);
        const info = await lstat(path);
        if (!info.isFile() || info.size > MAX_FILE) continue;
        const first = Math.min(previous[hash] ?? this.now(), this.now());
        if (!corrupt && this.now() - first >= WEEK) await rm(path, { force: true });
        else next[hash] = first;
      }
    }
    await mkdir(dirname(ledgerPath), { recursive: true, mode: 0o700 });
    const temp = `${ledgerPath}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify({ version: 1, orphans: next }));
        await file.sync();
      } finally {
        await file.close();
      }
      await renameDurable(temp, ledgerPath);
    } finally {
      await rm(temp, { force: true });
    }
    return { deletedSnapshots: deleted.length };
  }
  async measureWorkingDigest(cwd: string) {
    const { root, id } = await this.workspace(cwd);
    const result = await this.scan(root, id, false);
    return { dirtyHash: digest(result.manifest), fileCount: result.fileCount, totalBytes: result.totalBytes };
  }
}
