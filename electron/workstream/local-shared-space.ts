import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js';
import { VersionedSnapshotRepository } from '../persistence/versioned-snapshot-repository.js';
import {
  checkSharedSpacePath,
  SHARED_SPACE_CONFLICTS_DIRNAME,
  SHARED_SPACE_MANIFEST_FILENAME,
  SHARED_SPACE_MAX_DOC_BYTES,
  SHARED_SPACE_VERSIONS_DIRNAME,
  SETUP_NOTES_MAX_BYTES,
  SETUP_NOTES_PREFIX,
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
const MAX_VERSION_SNAPSHOT_BYTES = 512 * 1024;
const MAX_STORED_VERSIONS = 10;
/** Default single-read text budget for MCP `SpaceDoc(read)` (§5.2.2: 24 KiB). */
export const DEFAULT_SPACE_DOC_READ_MAX_BYTES = 24 * 1024;

export interface SpaceDocTextReadOptions {
  /** 1-based start line for segmented reading. */
  offsetLine?: number;
  /** 0-based UTF-8 byte offset within `offsetLine`, used to continue reading lines longer than `maxBytes`. */
  offsetByte?: number;
  /** Maximum number of lines to return when reading a segment. */
  limitLines?: number;
  /** Hard UTF-8 byte cap for the returned content (default 24 KiB). */
  maxBytes?: number;
  /** Logical path used in pagination guidance. */
  path?: string;
}

export interface SpaceDocTextReadResult {
  content: string;
  truncated: boolean;
  totalLines: number;
  totalBytes: number;
  startLine: number;
  endLine: number;
  hasMore: boolean;
  nextOffsetLine: number | null;
  /** Non-null when `nextOffsetLine` continues mid-line because a single line exceeded `maxBytes`. */
  nextOffsetByte?: number | null;
  guidance?: string;
}

function sliceUtf8Prefix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (bytes + len > maxBytes) break;
    bytes += len;
    out += ch;
  }
  return out;
}

function sliceUtf8Suffix(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const chars = [...text];
  let bytes = 0;
  let start = chars.length;
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const len = Buffer.byteLength(chars[i]!, 'utf8');
    if (bytes + len > maxBytes) break;
    bytes += len;
    start = i;
  }
  return chars.slice(start).join('');
}

function setupNotesIndex(paths: readonly string[], maxBytes: number): string {
  return `\n\n[Setup notes truncated at ${maxBytes} bytes. Read the rest with SpaceDoc(action="read", path=...):]\n${paths.map((p) => `- ${p}`).join('\n')}`;
}

function requirePositiveInt(value: number | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new WorkstreamError('invalid_argument', `${field} 必须是 >= 1 的整数（收到 ${String(value)}）。`);
  }
  return value;
}

function requireNonNegativeInt(value: number | undefined, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new WorkstreamError('invalid_argument', `${field} 必须是 >= 0 的整数（收到 ${String(value)}）。`);
  }
  return value;
}

/** Slices one line starting at UTF-8 byte offset `offsetByte` without splitting a multi-byte code point (P2-04). */
function sliceUtf8LineFromOffset(
  line: string,
  offsetByte: number,
  maxBytes: number,
): { chunk: string; chunkBytes: number; nextOffsetByte: number | null } {
  const totalLineBytes = Buffer.byteLength(line, 'utf8');
  if (offsetByte >= totalLineBytes) {
    return { chunk: '', chunkBytes: 0, nextOffsetByte: null };
  }
  if (offsetByte === 0 && totalLineBytes <= maxBytes) {
    return { chunk: line, chunkBytes: totalLineBytes, nextOffsetByte: null };
  }
  let pos = 0;
  let chunk = '';
  let chunkBytes = 0;
  for (const ch of line) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (pos + len <= offsetByte) {
      pos += len;
      continue;
    }
    if (pos < offsetByte) {
      // Unaligned caller offset landed mid-codepoint: advance to the next codepoint boundary.
      pos += len;
      continue;
    }
    if (chunkBytes + len > maxBytes) {
      return { chunk, chunkBytes, nextOffsetByte: pos };
    }
    chunk += ch;
    chunkBytes += len;
    pos += len;
  }
  return { chunk, chunkBytes, nextOffsetByte: pos < totalLineBytes ? pos : null };
}

/**
 * Formats a Shared File Space text document read under the §5.2.2 context budget:
 * - small documents (≤ 24 KiB) without line range return full `content`;
 * - documents > 24 KiB without line range return a head/tail preview, `totalLines`, and
 *   `offsetLine` / `limitLines` segmented-reading guidance instead of flooding the context;
 * - segmented reads (`offsetLine` / `limitLines` / `offsetByte`) return the requested slice,
 *   still bounded by `maxBytes`, and expose `nextOffsetByte` when a single line exceeds `maxBytes`.
 */
export function formatSpaceDocTextRead(text: string, opts: SpaceDocTextReadOptions = {}): SpaceDocTextReadResult {
  const offsetLine = requirePositiveInt(opts.offsetLine, 'offsetLine');
  const offsetByte = requireNonNegativeInt(opts.offsetByte, 'offsetByte');
  const limitLines = requirePositiveInt(opts.limitLines, 'limitLines');
  const maxBytes = Math.max(512, opts.maxBytes ?? DEFAULT_SPACE_DOC_READ_MAX_BYTES);
  const pathLabel = opts.path ?? '<path>';
  const lines = text === '' ? [] : text.split(/\r?\n/);
  const totalLines = lines.length;
  const totalBytes = Buffer.byteLength(text, 'utf8');
  const segmented = offsetLine !== undefined || limitLines !== undefined || offsetByte !== undefined;

  if (!segmented && totalBytes <= maxBytes) {
    return {
      content: text,
      truncated: false,
      totalLines,
      totalBytes,
      startLine: totalLines > 0 ? 1 : 0,
      endLine: totalLines,
      hasMore: false,
      nextOffsetLine: null,
      nextOffsetByte: null,
    };
  }

  if (!segmented) {
    // Whole-document read exceeds 24 KiB: return head + tail preview + segmented-reading guidance.
    const guidance = `文档共 ${totalLines} 行（${totalBytes} 字节），超过单次读取上限 ${maxBytes} 字节，已返回首尾预览。请用 SpaceDoc(action="read", path="${pathLabel}", offsetLine=1, limitLines=200) 分段读取。`;
    const separator = `\n\n…（中间内容已省略，共 ${totalLines} 行 / ${totalBytes} 字节；使用 offsetLine 与 limitLines 分段读取）…\n\n`;
    const overhead = Buffer.byteLength(separator, 'utf8');
    const available = Math.max(0, maxBytes - overhead);
    const headBudget = Math.floor(available * 0.6);
    const tailBudget = available - headBudget;

    // Prefer clean line boundaries for head and tail previews, falling back to UTF-8 slicing for giant single lines.
    const headLines: string[] = [];
    let headBytes = 0;
    for (const line of lines) {
      const add = Buffer.byteLength(line, 'utf8') + (headLines.length > 0 ? 1 : 0);
      if (headBytes + add > headBudget) break;
      headLines.push(line);
      headBytes += add;
    }
    const headPreview = headLines.length > 0 ? headLines.join('\n') : sliceUtf8Prefix(text, headBudget);

    const tailLines: string[] = [];
    let tailBytes = 0;
    for (let i = lines.length - 1; i >= headLines.length; i -= 1) {
      const line = lines[i]!;
      const add = Buffer.byteLength(line, 'utf8') + (tailLines.length > 0 ? 1 : 0);
      if (tailBytes + add > tailBudget) break;
      tailLines.unshift(line);
      tailBytes += add;
    }
    const tailPreview = tailLines.length > 0 ? tailLines.join('\n') : sliceUtf8Suffix(text, tailBudget);
    const preview = available > 0 ? `${headPreview}${separator}${tailPreview}` : sliceUtf8Prefix(text, maxBytes);
    const nextOffsetLine = headLines.length > 0 && headLines.length < totalLines ? headLines.length + 1 : 1;

    return {
      content: Buffer.byteLength(preview, 'utf8') <= maxBytes ? preview : sliceUtf8Prefix(preview, maxBytes),
      truncated: true,
      totalLines,
      totalBytes,
      startLine: totalLines > 0 ? 1 : 0,
      endLine: headLines.length,
      hasMore: true,
      nextOffsetLine,
      nextOffsetByte: null,
      guidance,
    };
  }

  // Segmented read (`offsetLine`, `limitLines`, and optional intra-line `offsetByte`).
  const startIdx = Math.min(totalLines, (offsetLine ?? 1) - 1);
  const requestedEndIdx = limitLines !== undefined ? Math.min(totalLines, startIdx + limitLines) : totalLines;
  const taken: string[] = [];
  let bytes = 0;
  let truncatedByBudget = false;
  let lineContinuation: { line: number; nextOffsetByte: number } | null = null;
  for (let i = startIdx; i < requestedEndIdx; i += 1) {
    const line = lines[i]!;
    if (i === startIdx && ((offsetByte ?? 0) > 0 || Buffer.byteLength(line, 'utf8') > maxBytes)) {
      const sliced = sliceUtf8LineFromOffset(line, offsetByte ?? 0, maxBytes);
      taken.push(sliced.chunk);
      bytes += sliced.chunkBytes;
      if (sliced.nextOffsetByte !== null) {
        truncatedByBudget = true;
        lineContinuation = { line: startIdx + 1, nextOffsetByte: sliced.nextOffsetByte };
        break;
      }
      continue;
    }
    const add = Buffer.byteLength(line, 'utf8') + (taken.length > 0 ? 1 : 0);
    if (bytes + add > maxBytes) {
      if (taken.length === 0) {
        const sliced = sliceUtf8LineFromOffset(line, 0, maxBytes);
        taken.push(sliced.chunk);
        bytes += sliced.chunkBytes;
        if (sliced.nextOffsetByte !== null) {
          lineContinuation = { line: i + 1, nextOffsetByte: sliced.nextOffsetByte };
        }
      }
      truncatedByBudget = true;
      break;
    }
    taken.push(line);
    bytes += add;
  }
  const actualEndIdx = startIdx + taken.length;
  const hasMore = lineContinuation !== null || actualEndIdx < totalLines;
  const nextOffsetLine = lineContinuation !== null
    ? lineContinuation.line
    : actualEndIdx < totalLines
      ? actualEndIdx + 1
      : null;
  const nextOffsetByte = lineContinuation?.nextOffsetByte ?? null;
  const guidance = lineContinuation
    ? `本次分段读取达到 ${maxBytes} 字节上限（第 ${lineContinuation.line} 行超出单次预算），已返回该行部分内容（共 ${totalLines} 行）。继续读取该行剩余内容请传 offsetLine=${nextOffsetLine}, offsetByte=${nextOffsetByte}。`
    : truncatedByBudget
      ? `本次分段读取达到 ${maxBytes} 字节上限，已返回第 ${startIdx + 1}-${actualEndIdx} 行（共 ${totalLines} 行）。${nextOffsetLine ? `继续读取请传 offsetLine=${nextOffsetLine}。` : ''}`
      : hasMore
        ? `已返回第 ${startIdx + 1}-${actualEndIdx} 行（共 ${totalLines} 行）。继续读取请传 offsetLine=${nextOffsetLine}。`
        : undefined;

  return {
    content: taken.join('\n'),
    truncated: truncatedByBudget,
    totalLines,
    totalBytes,
    startLine: taken.length > 0 ? startIdx + 1 : 0,
    endLine: taken.length > 0 ? actualEndIdx : 0,
    hasMore,
    nextOffsetLine,
    nextOffsetByte,
    ...(guidance ? { guidance } : {}),
  };
}

interface SpaceManifestState {
  version: number;
  docs: SharedSpaceDocument[];
  comments: SharedDocComment[];
}

interface SpaceEntry {
  root: string;
  parentReadOnly: boolean;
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

/** A non-ENOENT read failure (EBUSY / EACCES / EPERM ...) as a retryable result, never a throw. */
function busyFailure(path: string, error: unknown): Failure {
  const code = (error as NodeJS.ErrnoException).code ?? 'error';
  return { ok: false, code: 'busy', message: `暂时无法读取 ${path}（${code}），未做任何修改；请稍后重试。` };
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
 * durable temp+fsync+rename. New documents reserve their manifest entry before publication;
 * updates publish content first. On open, reconciliation drops missing reservations and
 * advances versions for content changed since the last manifest commit.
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

  private safeStorageRoot(root: string): boolean {
    // The configured workstreams directory is the trust anchor. Never follow a linked
    // Workstream, space, manifest or backup location during load, recovery or shutdown.
    const metadata = join(root, SHARED_SPACE_MANIFEST_FILENAME);
    for (const path of [dirname(root), root, metadata, metadata + '.bak', join(root, '.space-manifest-backups')]) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) return false;
    }
    return true;
  }

  private parentReadOnly(workstreamId: string): boolean {
    try {
      this.options.assertWritable?.(workstreamId);
      return false;
    } catch {
      return true;
    }
  }

  private open(workstreamId: string): SpaceEntry {
    const existing = this.spaces.get(workstreamId);

    // Reads never create `space/`; the folder appears with the first accepted write.
    const root = this.spaceRoot(workstreamId);
    if (!this.safeStorageRoot(root)) throw new WorkstreamError('invalid_argument', '共享空间或其索引经过符号链接。');
    const parentReadOnly = this.parentReadOnly(workstreamId);
    if (existing && existing.parentReadOnly === parentReadOnly) return existing;
    const entry: SpaceEntry = {
      root,
      parentReadOnly,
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
    }, { readOnly: parentReadOnly });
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

  private openForWrite(workstreamId: string): SpaceEntry | Failure {
    try {
      return this.open(workstreamId);
    } catch (error) {
      if (error instanceof WorkstreamError && error.code === 'invalid_argument') {
        return { ok: false, code: 'invalid_path', message: error.message };
      }
      throw error;
    }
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

  private document(
    workstreamId: string,
    path: string,
    content: Buffer,
    mime: SharedDocMime,
    actor: string,
    previous: SharedSpaceDocument | undefined,
  ): SharedSpaceDocument {
    const at = this.nowIso();
    return previous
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
  }

  /** Saves a lightweight snapshot of the prior text version under `.versions/<docId>/v<N>.txt` for UI diffing. */
  private archivePreviousTextVersion(entry: SpaceEntry, previous: SharedSpaceDocument, file: string): void {
    if (!SHARED_DOC_TEXT_MIMES.has(previous.mime) || previous.sizeBytes > MAX_VERSION_SNAPSHOT_BYTES) return;
    try {
      const priorBytes = this.readFile(file);
      if (priorBytes.length > MAX_VERSION_SNAPSHOT_BYTES) return;
      const target = this.safeSegments(entry, [SHARED_SPACE_VERSIONS_DIRNAME, previous.id, `v${previous.version}.txt`]);
      if (!target) return;
      mkdirSync(dirname(target), { recursive: true });
      writeFileDurableSync(durableWriteTempPath(target), target, priorBytes);
      // Trim older snapshots beyond MAX_STORED_VERSIONS.
      const dir = dirname(target);
      const versions = readdirSync(dir)
        .map((name) => ({ name, num: /^v(\d+)\.txt$/.exec(name)?.[1] ? Number(/^v(\d+)\.txt$/.exec(name)![1]) : -1 }))
        .filter((item) => item.num > 0)
        .sort((a, b) => a.num - b.num);
      for (const stale of versions.slice(0, Math.max(0, versions.length - MAX_STORED_VERSIONS))) {
        rmSync(join(dir, stale.name), { force: true });
      }
    } catch {
      // Best-effort history archive: never block a document update.
    }
  }

  /** Lists stored prior text versions for a document (oldest to newest), for UI version Diff. */
  listDocVersions(workstreamId: string, docPath: string): Array<{ version: number; text: string }> {
    const entry = this.open(workstreamId);
    const doc = entry.docs.get(docKey(String(docPath)));
    if (!doc || !SHARED_DOC_TEXT_MIMES.has(doc.mime)) return [];
    const dir = this.safeSegments(entry, [SHARED_SPACE_VERSIONS_DIRNAME, doc.id]);
    if (!dir || !existsSync(dir)) return [];
    try {
      return readdirSync(dir)
        .map((name) => ({ name, version: /^v(\d+)\.txt$/.exec(name)?.[1] ? Number(/^v(\d+)\.txt$/.exec(name)![1]) : -1 }))
        .filter((item) => item.version > 0 && item.version < doc.version)
        .sort((a, b) => a.version - b.version)
        .flatMap((item) => {
          const full = this.safeSegments(entry, [SHARED_SPACE_VERSIONS_DIRNAME, doc.id, item.name]);
          if (!full) return [];
          try {
            return [{ version: item.version, text: this.readFile(full).toString('utf8') }];
          } catch {
            return [];
          }
        });
    } catch {
      return [];
    }
  }

  private publish(
    workstreamId: string, entry: SpaceEntry, file: string, path: string, content: Buffer,
    mime: SharedDocMime, actor: string, previous: SharedSpaceDocument | undefined,
  ): SharedSpaceDocument {
    const doc = this.document(workstreamId, path, content, mime, actor, previous);
    const key = docKey(path);
    mkdirSync(dirname(file), { recursive: true });
    if (!previous) {
      // Reserve metadata first. After a crash, reconcile either finds the published bytes or
      // drops this reservation on ENOENT. A successful first publication is always discoverable.
      entry.docs.set(key, doc);
      try {
        this.commitManifest(entry);
        writeFileDurableSync(durableWriteTempPath(file), file, content);
      } catch (error) {
        entry.docs.delete(key);
        throw error;
      }
    } else {
      this.archivePreviousTextVersion(entry, previous, file);
      writeFileDurableSync(durableWriteTempPath(file), file, content);
      entry.docs.set(key, doc);
      this.commitManifest(entry);
    }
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
    const entry = this.openForWrite(input.workstreamId);
    if ('ok' in entry) return entry;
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

    let existing = entry.docs.get(docKey(input.path));
    // Re-resolve the stored name: on case-sensitive filesystems `existing.path` may be a different
    // directory than `input.path`, so its own link/escape walk is what guards the real target.
    const resolved = this.resolveForWrite(entry, existing?.path ?? input.path);
    if ('ok' in resolved) return resolved;
    // The manifest can lag behind an external editor or a pre-upgrade interrupted create.
    let disk: Buffer | undefined;
    try {
      disk = this.readFile(resolved.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return busyFailure(existing?.path ?? input.path, error);
    }
    let changedOnDisk = false;
    if (disk && (!existing || sha256(disk) !== existing.sha256)) {
      existing = this.document(input.workstreamId, existing?.path ?? input.path, disk, existing?.mime ?? input.mime, 'host-recovery', existing);
      entry.docs.set(docKey(existing.path), existing);
      this.commitManifest(entry);
      changedOnDisk = true;
    } else if (!disk && existing) {
      return { ok: false, code: 'not_found', message: '文档已从磁盘移除，请重新读取。' };
    }
    const currentVersion = existing?.version ?? 0;
    const expected = input.expectedVersion;
    const conflict = existing ? expected !== existing.version : expected !== undefined && expected !== 0;
    if (changedOnDisk || conflict) {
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
    const entry = this.openForWrite(input.workstreamId);
    if ('ok' in entry) return entry;
    const check = checkSharedSpacePath(input.path);
    if (!check.ok) return { ok: false, code: 'invalid_path', message: check.message };
    let existing = entry.docs.get(docKey(input.path));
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
    let disk: Buffer;
    try {
      disk = this.readFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: false, code: 'not_found', message: `${existing.path} 已不在磁盘上。` };
      }
      return busyFailure(existing.path, error);
    }
    if (sha256(disk) !== existing.sha256) {
      // Bytes changed outside the provider: record them as their own version first, so the
      // caller's baseVersion is judged against what is really on disk (stale -> replay or conflict).
      existing = this.document(input.workstreamId, existing.path, disk, existing.mime, 'host-recovery', existing);
      entry.docs.set(docKey(existing.path), existing);
      this.commitManifest(entry);
    }
    const current = disk.toString('utf8');
    const base = input.baseVersion;
    const stale = base !== undefined && base !== existing.version;
    const at = current.indexOf(input.oldText);
    const ambiguous = at >= 0 && current.indexOf(input.oldText, at + 1) >= 0;
    if (base !== undefined && base > existing.version) {
      return this.editConflict(entry, existing, input, `baseVersion=${base} 比当前 v${existing.version} 还新`);
    }
    if (at < 0 || ambiguous) {
      if (stale) {
        return this.editConflict(entry, existing, input, `基于 v${base} 的修改在当前 v${existing.version} 中${at < 0 ? '找不到原文' : '原文出现多次'}`);
      }
      return {
        ok: false,
        code: 'edit_no_match',
        message: at < 0 ? `oldText 在 ${existing.path} 中找不到。` : `oldText 在 ${existing.path} 中出现多次，请提供更多上下文。`,
      };
    }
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

  /**
   * `setup-notes/*.md` in path order, joined within `maxBytes` (UTF-8, never splitting a character).
   * Notes that do not fit are listed by path so agents can SpaceDoc(read) them. Reading never creates
   * the space; no notes yields ''.
   */
  collectSetupNotes(workstreamId: string, maxBytes = SETUP_NOTES_MAX_BYTES): string {
    if (!isWorkstreamId(workstreamId) || !(maxBytes > 0)) return '';
    const entry = this.open(workstreamId);
    const notes = [...entry.docs.values()]
      .filter((d) => d.path.toLowerCase().startsWith(SETUP_NOTES_PREFIX) && d.path.toLowerCase().endsWith('.md'))
      .map((d) => d.path)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (notes.length === 0) return '';
    const header = `Setup notes for this Workstream (Shared File Space ${SETUP_NOTES_PREFIX}; follow them):`;
    const sections: string[] = [];
    let used = Buffer.byteLength(header, 'utf8');
    let firstLeft = notes.length;
    for (let i = 0; i < notes.length; i += 1) {
      const file = this.safeFile(entry, notes[i]!);
      let body = '';
      try {
        body = file ? this.readFile(file).toString('utf8').trim() : '';
      } catch {
        body = '';
      }
      const section = `\n\n### ${notes[i]}\n${body || '(unreadable or empty)'}`;
      const size = Buffer.byteLength(section, 'utf8');
      if (used + size > maxBytes) {
        firstLeft = i;
        // Keep as much of the first note that does not fit as the budget allows after the index.
        const rest = notes.slice(i);
        const index = setupNotesIndex(rest, maxBytes);
        const room = maxBytes - used - Buffer.byteLength(index, 'utf8') - Buffer.byteLength('…', 'utf8');
        if (room > 160) sections.push(`${sliceUtf8Prefix(section, room)}…`);
        break;
      }
      sections.push(section);
      used += size;
    }
    let out = header + sections.join('');
    if (firstLeft < notes.length) {
      const index = setupNotesIndex(notes.slice(firstLeft), maxBytes);
      const room = maxBytes - Buffer.byteLength(index, 'utf8');
      out = (room > 0 ? sliceUtf8Prefix(out, room) : '') + index;
    }
    return Buffer.byteLength(out, 'utf8') <= maxBytes ? out : sliceUtf8Prefix(out, maxBytes);
  }

  /** Forgets a deleted Workstream's space without writing its manifest again. */
  async forget(workstreamId: string): Promise<void> {
    const entry = this.spaces.get(workstreamId);
    this.spaces.delete(workstreamId);
    await entry?.repo.discard();
  }

  close(): void {
    for (const [workstreamId, entry] of this.spaces) {
      // A space that was only read has no folder yet; closing must not create one with an empty manifest.
      if (!this.parentReadOnly(workstreamId) && !entry.repo.isReadOnly() && this.safeStorageRoot(entry.root) && existsSync(entry.root)) entry.repo.close();
    }
    this.spaces.clear();
  }
}
