import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js';
import { VersionedSnapshotRepository } from '../persistence/versioned-snapshot-repository.js';
import {
  checkSharedSpacePath,
  SHARED_SPACE_CONFLICTS_DIRNAME,
  SHARED_SPACE_MANIFEST_FILENAME,
  SHARED_SPACE_MAX_DOC_BYTES,
  type SharedDocWriteResult,
  type SharedSpaceProvider,
} from './shared-space-provider.js';
import { isWorkstreamId } from './workstream-store.js';
import {
  SHARED_DOC_MIMES,
  SHARED_DOC_TEXT_MIMES,
  WorkstreamError,
  type SharedDocComment,
  type SharedDocMime,
  type SharedSpaceDocument,
} from './workstream-types.js';

export const SHARED_SPACE_DIRNAME = 'space';
export const SHARED_SPACE_MANIFEST_VERSION = 1;

interface SpaceManifestState {
  version: number;
  docs: SharedSpaceDocument[];
  comments: SharedDocComment[];
}

interface SpaceEntry {
  root: string;
  repo: VersionedSnapshotRepository<SpaceManifestState>;
  docs: Map<string, SharedSpaceDocument>;
  comments: SharedDocComment[];
}

type Failure = Extract<SharedDocWriteResult, { ok: false }>;

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function docKey(path: string): string {
  // One logical doc per file even on case-insensitive filesystems.
  return path.toLowerCase();
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export interface LocalSharedSpaceOptions {
  /** Directory holding one folder per Workstream (`<userData>/workstreams`). */
  workstreamsRoot: () => string;
  /** Optional host gate, e.g. `WorkstreamStore.assertWritable`; a throw maps to `read_only`. */
  assertWritable?: (workstreamId: string) => void;
  now?: () => number;
  /** File reader seam for fault injection (EBUSY / EACCES); defaults to `readFileSync`. */
  readFile?: (file: string) => Buffer;
}

/**
 * Local Shared File Space under `<workstreamsRoot>/<id>/space/` (D3). Content is published with a
 * durable temp+fsync+rename before `.space-manifest.json` (core 4 snapshot kernel) records the new
 * version; on open, any file whose bytes no longer match the manifest (crash between the two steps,
 * or an out-of-band edit) is re-registered as a new version, never discarded.
 */
export class LocalSharedSpaceProvider implements SharedSpaceProvider {
  readonly kind = 'local' as const;
  private readonly spaces = new Map<string, SpaceEntry>();
  private readonly now: () => number;
  private readonly readFile: (file: string) => Buffer;

  constructor(private readonly options: LocalSharedSpaceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.readFile = options.readFile ?? ((file) => readFileSync(file));
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  spaceRoot(workstreamId: string): string {
    if (!isWorkstreamId(workstreamId)) {
      throw new WorkstreamError('invalid_argument', `无效的 Workstream id：${String(workstreamId)}`);
    }
    return join(this.options.workstreamsRoot(), workstreamId, SHARED_SPACE_DIRNAME);
  }

  private open(workstreamId: string): SpaceEntry {
    const existing = this.spaces.get(workstreamId);
    if (existing) return existing;
    // Reads never create `space/`; the folder appears with the first accepted write.
    const root = this.spaceRoot(workstreamId);
    const entry: SpaceEntry = {
      root,
      docs: new Map(),
      comments: [],
      repo: null as unknown as VersionedSnapshotRepository<SpaceManifestState>,
    };
    entry.repo = new VersionedSnapshotRepository<SpaceManifestState>({
      resolveFile: () => join(root, SHARED_SPACE_MANIFEST_FILENAME),
      version: SHARED_SPACE_MANIFEST_VERSION,
      exportSnapshot: () => ({
        version: SHARED_SPACE_MANIFEST_VERSION,
        docs: [...entry.docs.values()],
        comments: entry.comments,
      }),
      resetState: () => {
        entry.docs.clear();
        entry.comments = [];
      },
      backupDirName: '.space-manifest-backups',
      backupFilePrefix: 'space-manifest-',
      logPrefix: `[workstream-space ${workstreamId}]`,
      migrationLabel: 'shared space manifest',
      unreadableMessage: `Shared space manifest for ${workstreamId} and its backups are unreadable; original files preserved`,
    });
    entry.repo.load((parsed) => {
      entry.docs.clear();
      for (const doc of Array.isArray(parsed.docs) ? parsed.docs : []) {
        if (doc && typeof doc.path === 'string') entry.docs.set(docKey(doc.path), doc);
      }
      entry.comments = Array.isArray(parsed.comments) ? parsed.comments : [];
    });
    this.spaces.set(workstreamId, entry);
    if (!entry.repo.isReadOnly()) this.reconcile(workstreamId, entry);
    return entry;
  }

  /** Re-aligns the manifest with the bytes on disk after a crash between content and manifest writes. */
  private reconcile(workstreamId: string, entry: SpaceEntry): void {
    let changed = false;
    for (const [key, doc] of [...entry.docs]) {
      const file = this.safeFile(entry, doc.path);
      if (!file) {
        console.warn(`[workstream-space ${workstreamId}] ${doc.path} now resolves through a link or outside the space; kept in manifest, not read`);
        continue;
      }
      let content: Buffer;
      try {
        content = this.readFile(file);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          console.warn(`[workstream-space ${workstreamId}] ${doc.path} is missing on disk; dropped from manifest`);
          entry.docs.delete(key);
          changed = true;
        } else {
          // EBUSY / EACCES / EPERM (antivirus, sync clients, locks): never drop an index entry for a file that may exist.
          console.warn(`[workstream-space ${workstreamId}] could not read ${doc.path} (${code ?? 'error'}); kept in manifest`);
        }
        continue;
      }
      const digest = sha256(content);
      if (digest !== doc.sha256) {
        entry.docs.set(key, {
          ...doc,
          version: doc.version + 1,
          sha256: digest,
          sizeBytes: content.length,
          updatedByAgentId: 'host-recovery',
          updatedAt: this.nowIso(),
        });
        changed = true;
      }
    }
    if (changed) this.commitManifest(entry);
  }

  private commitManifest(entry: SpaceEntry): void {
    entry.repo.runMutation(() => entry.repo.persist());
    entry.repo.flushSync();
  }

  /**
   * Resolves a validated logical path to an absolute file path, refusing any symlink or junction on
   * the way and any real path that lands outside the space root. Returns null when unsafe.
   */
  private safeFile(entry: SpaceEntry, logicalPath: string): string | null {
    const check = checkSharedSpacePath(logicalPath);
    return check.ok ? this.safeSegments(entry, check.segments) : null;
  }

  /** Link/escape walk shared by user paths and host-owned paths such as `.conflicts/`. */
  private safeSegments(entry: SpaceEntry, segments: string[]): string | null {
    let rootReal: string;
    try {
      rootReal = realpathSync.native(entry.root);
    } catch {
      return null;
    }
    let current = entry.root;
    let deepestExisting = entry.root;
    for (const segment of segments) {
      current = join(current, segment);
      let stat;
      try {
        stat = lstatSync(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        return null;
      }
      if (stat.isSymbolicLink()) return null;
      deepestExisting = current;
    }
    try {
      if (!isInside(rootReal, realpathSync.native(deepestExisting))) return null;
    } catch {
      return null;
    }
    return join(entry.root, ...segments);
  }

  private writableFailure(workstreamId: string, entry: SpaceEntry): Failure | null {
    if (entry.repo.isReadOnly()) {
      return { ok: false, code: 'read_only', message: '共享空间索引为只读（来自更新版本或无法读取），不能写入。' };
    }
    try {
      this.options.assertWritable?.(workstreamId);
    } catch (error) {
      return { ok: false, code: 'read_only', message: error instanceof Error ? error.message : String(error) };
    }
    return null;
  }

  /** Call only after `writableFailure` passed: it creates `space/` on the first write. */
  private resolveForWrite(entry: SpaceEntry, path: string): { file: string } | Failure {
    const check = checkSharedSpacePath(path);
    if (!check.ok) return { ok: false, code: 'invalid_path', message: check.message };
    mkdirSync(entry.root, { recursive: true });
    const file = this.safeFile(entry, path);
    if (!file) return { ok: false, code: 'invalid_path', message: `路径越出共享空间或经过符号链接：${path}` };
    try {
      if (lstatSync(file).isDirectory()) return { ok: false, code: 'invalid_path', message: `目标是目录：${path}` };
    } catch {
      // New file.
    }
    return { file };
  }

  /** Saves refused bytes under `.conflicts/` so no write is ever silently lost (I8). */
  private saveConflictCopy(entry: SpaceEntry, path: string, content: Buffer | string, suffix = ''): string {
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    const slash = path.lastIndexOf('/');
    const name = path.slice(slash + 1);
    const dot = name.lastIndexOf('.');
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : '';
    const dir = slash >= 0 ? `${path.slice(0, slash)}/` : '';
    const rel = `${SHARED_SPACE_CONFLICTS_DIRNAME}/${dir}${stem}.conflict-${stamp}-${randomUUID().slice(0, 8)}${suffix}${ext}`;
    const file = this.safeSegments(entry, rel.split('/'));
    if (!file) throw new WorkstreamError('invalid_argument', `冲突副本区经过符号链接或越出共享空间：${rel}`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileDurableSync(durableWriteTempPath(file), file, content);
    return rel;
  }

  private publish(
    workstreamId: string,
    entry: SpaceEntry,
    file: string,
    path: string,
    content: Buffer,
    mime: SharedDocMime,
    actor: string,
    previous: SharedSpaceDocument | undefined,
  ): SharedSpaceDocument {
    mkdirSync(dirname(file), { recursive: true });
    writeFileDurableSync(durableWriteTempPath(file), file, content);
    const at = this.nowIso();
    const doc: SharedSpaceDocument = previous
      ? { ...previous, mime, sizeBytes: content.length, version: previous.version + 1, sha256: sha256(content), updatedByAgentId: actor, updatedAt: at }
      : {
          id: `doc_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
          workstreamId,
          path,
          mime,
          sizeBytes: content.length,
          version: 1,
          sha256: sha256(content),
          createdByAgentId: actor,
          updatedByAgentId: actor,
          createdAt: at,
          updatedAt: at,
        };
    entry.docs.set(docKey(path), doc);
    this.commitManifest(entry);
    return clone(doc);
  }

  async listDocs(workstreamId: string, prefix?: string): Promise<SharedSpaceDocument[]> {
    const entry = this.open(workstreamId);
    const normalized = prefix ? prefix.replace(/^\/+/, '') : '';
    return [...entry.docs.values()]
      .filter((d) => !normalized || d.path.startsWith(normalized))
      .sort((a, b) => a.path.localeCompare(b.path))
      .map(clone);
  }

  async getDoc(workstreamId: string, docPath: string): Promise<{ doc: SharedSpaceDocument; content: Buffer } | null> {
    const entry = this.open(workstreamId);
    const doc = entry.docs.get(docKey(String(docPath)));
    const file = doc ? this.safeFile(entry, doc.path) : null;
    if (!doc || !file) return null;
    let content: Buffer;
    try {
      content = this.readFile(file);
    } catch {
      return null;
    }
    if (sha256(content) !== doc.sha256 && !entry.repo.isReadOnly()) {
      this.reconcile(workstreamId, entry);
      const current = entry.docs.get(docKey(doc.path));
      return current ? { doc: clone(current), content } : null;
    }
    return { doc: clone(doc), content };
  }

  async writeDoc(input: {
    workstreamId: string;
    path: string;
    content: Buffer;
    mime: SharedDocMime;
    actor: string;
    expectedVersion?: number;
  }): Promise<SharedDocWriteResult> {
    const entry = this.open(input.workstreamId);
    const check = checkSharedSpacePath(input.path);
    if (!check.ok) return { ok: false, code: 'invalid_path', message: check.message };
    if (!SHARED_DOC_MIMES.has(input.mime)) {
      return { ok: false, code: 'unsupported_mime', message: `不支持的文件类型：${String(input.mime)}` };
    }
    const content = Buffer.isBuffer(input.content) ? input.content : Buffer.from(input.content);
    if (content.length > SHARED_SPACE_MAX_DOC_BYTES) {
      return { ok: false, code: 'too_large', message: `文件超过 50 MiB 上限（${content.length} 字节）。` };
    }
    const readOnly = this.writableFailure(input.workstreamId, entry);
    if (readOnly) return readOnly;

    const existing = entry.docs.get(docKey(input.path));
    // Re-resolve the stored name: on case-sensitive filesystems `existing.path` may be a different
    // directory than `input.path`, so its own link/escape walk is what guards the real target.
    const resolved = this.resolveForWrite(entry, existing?.path ?? input.path);
    if ('ok' in resolved) return resolved;
    const currentVersion = existing?.version ?? 0;
    const expected = input.expectedVersion;
    const conflict = existing ? expected !== existing.version : expected !== undefined && expected !== 0;
    if (conflict) {
      const conflictCopyPath = this.saveConflictCopy(entry, existing?.path ?? input.path, content);
      return {
        ok: false,
        code: 'version_conflict',
        currentVersion,
        conflictCopyPath,
        message: existing && expected === undefined
          ? `${existing.path} 已存在（v${currentVersion}）；整篇覆盖必须携带 expectedVersion。你的内容已保存到 ${conflictCopyPath}。`
          : `${input.path} 当前是 v${currentVersion}，与 expectedVersion=${String(expected)} 不符；未覆盖，你的内容已保存到 ${conflictCopyPath}。`,
      };
    }
    // An existing doc keeps its original path casing so one file never has two names.
    const doc = this.publish(input.workstreamId, entry, resolved.file, existing?.path ?? input.path, content, input.mime, input.actor, existing);
    return { ok: true, doc };
  }

  async editTextDoc(input: {
    workstreamId: string;
    path: string;
    oldText: string;
    newText: string;
    actor: string;
    baseVersion?: number;
  }): Promise<SharedDocWriteResult> {
    const entry = this.open(input.workstreamId);
    const check = checkSharedSpacePath(input.path);
    if (!check.ok) return { ok: false, code: 'invalid_path', message: check.message };
    const existing = entry.docs.get(docKey(input.path));
    if (!existing) return { ok: false, code: 'not_found', message: `文档不存在：${input.path}` };
    if (!SHARED_DOC_TEXT_MIMES.has(existing.mime)) {
      return { ok: false, code: 'unsupported_mime', message: `${existing.path} 不是文本文档，不能局部编辑。` };
    }
    if (typeof input.oldText !== 'string' || !input.oldText || typeof input.newText !== 'string') {
      return { ok: false, code: 'edit_no_match', message: 'oldText 不能为空。' };
    }
    const readOnly = this.writableFailure(input.workstreamId, entry);
    if (readOnly) return readOnly;
    const resolved = this.resolveForWrite(entry, existing.path);
    if ('ok' in resolved) return resolved;
    const file = resolved.file;
    let current: string;
    try {
      current = this.readFile(file).toString('utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, code: 'not_found', message: `${existing.path} 已不在磁盘上。` };
      }
      throw error;
    }
    const base = input.baseVersion;
    const stale = base !== undefined && base !== existing.version;
    const matches = countOccurrences(current, input.oldText);
    if (base !== undefined && base > existing.version) {
      return this.editConflict(entry, existing, input, `baseVersion=${base} 比当前 v${existing.version} 还新`);
    }
    if (matches !== 1) {
      if (stale) {
        return this.editConflict(entry, existing, input, `基于 v${base} 的修改在当前 v${existing.version} 中${matches === 0 ? '找不到原文' : '原文出现多次'}`);
      }
      return {
        ok: false,
        code: 'edit_no_match',
        message: matches === 0 ? `oldText 在 ${existing.path} 中找不到。` : `oldText 在 ${existing.path} 中出现 ${matches} 次，请提供更多上下文。`,
      };
    }
    const at = current.indexOf(input.oldText);
    const next = Buffer.from(current.slice(0, at) + input.newText + current.slice(at + input.oldText.length), 'utf8');
    if (next.length > SHARED_SPACE_MAX_DOC_BYTES) {
      return { ok: false, code: 'too_large', message: '编辑后文件超过 50 MiB 上限。' };
    }
    const doc = this.publish(input.workstreamId, entry, file, existing.path, next, existing.mime, input.actor, existing);
    return { ok: true, doc };
  }

  private editConflict(
    entry: SpaceEntry,
    existing: SharedSpaceDocument,
    input: { oldText: string; newText: string; actor: string; baseVersion?: number },
    why: string,
  ): Failure {
    const record = JSON.stringify({ path: existing.path, baseVersion: input.baseVersion ?? null, currentVersion: existing.version, actor: input.actor, oldText: input.oldText, newText: input.newText }, null, 2);
    const conflictCopyPath = this.saveConflictCopy(entry, `${existing.path}.edit.json`, record);
    return {
      ok: false,
      code: 'version_conflict',
      currentVersion: existing.version,
      conflictCopyPath,
      message: `${why}；未修改原文，编辑内容已保存到 ${conflictCopyPath}。请重新读取后再改。`,
    };
  }

  async listComments(workstreamId: string, docPath?: string): Promise<SharedDocComment[]> {
    const entry = this.open(workstreamId);
    const key = docPath === undefined ? null : docKey(docPath);
    return entry.comments.filter((c) => key === null || docKey(c.docPath) === key).map(clone);
  }

  async addComment(
    workstreamId: string,
    comment: Omit<SharedDocComment, 'id' | 'status' | 'createdAt' | 'resolvedAt'>,
  ): Promise<SharedDocComment> {
    const entry = this.open(workstreamId);
    const doc = entry.docs.get(docKey(String(comment.docPath)));
    if (!doc) throw new WorkstreamError('not_found', `文档不存在：${String(comment.docPath)}`);
    if (typeof comment.body !== 'string' || !comment.body.trim() || comment.body.length > 8_000) {
      throw new WorkstreamError('invalid_argument', '评论内容不能为空且不超过 8000 字符。');
    }
    if (typeof comment.author !== 'string' || !comment.author.trim()) {
      throw new WorkstreamError('invalid_argument', '评论作者不能为空。');
    }
    const failure = this.writableFailure(workstreamId, entry);
    if (failure) throw new WorkstreamError('state_read_only', failure.message);
    const record: SharedDocComment = {
      id: `cmt_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      docPath: doc.path,
      ...(comment.anchorText ? { anchorText: String(comment.anchorText).slice(0, 500) } : {}),
      author: comment.author.trim(),
      body: comment.body.trim(),
      status: 'open',
      createdAt: this.nowIso(),
      resolvedAt: null,
    };
    entry.comments.push(record);
    this.commitManifest(entry);
    return clone(record);
  }

  async resolveComment(workstreamId: string, commentId: string): Promise<SharedDocComment | null> {
    const entry = this.open(workstreamId);
    const comment = entry.comments.find((c) => c.id === commentId);
    if (!comment) return null;
    if (comment.status === 'resolved') return clone(comment);
    const failure = this.writableFailure(workstreamId, entry);
    if (failure) throw new WorkstreamError('state_read_only', failure.message);
    comment.status = 'resolved';
    comment.resolvedAt = this.nowIso();
    this.commitManifest(entry);
    return clone(comment);
  }

  resolveReadableLocalPath(workstreamId: string, docPath: string): string | null {
    if (!isWorkstreamId(workstreamId)) return null;
    const entry = this.open(workstreamId);
    const doc = entry.docs.get(docKey(String(docPath)));
    return doc ? this.safeFile(entry, doc.path) : null;
  }

  close(): void {
    for (const entry of this.spaces.values()) {
      // A space that was only read has no folder yet; closing must not create one with an empty manifest.
      if (!entry.repo.isReadOnly() && existsSync(entry.root)) entry.repo.close();
    }
    this.spaces.clear();
  }
}
