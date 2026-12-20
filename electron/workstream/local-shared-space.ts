import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js';
import { sqliteSharedSpace } from '../persistence/sqlite-shared-space.js';
import type { OrchestrationState, SharedDocRecord, SharedCommentRecord } from '../persistence/sqlite/client.js';
import {
  checkSharedSpacePath,
  SHARED_SPACE_CONFLICTS_DIRNAME,
  SHARED_SPACE_MAX_DOC_BYTES,
  SHARED_SPACE_VERSIONS_DIRNAME,
  SETUP_NOTES_MAX_BYTES,
  SETUP_NOTES_PREFIX,
  type SharedDocDeleteResult,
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

interface SpaceEntry { root: string; docs: Map<string, SharedSpaceDocument> }
type Failure = Extract<SharedDocWriteResult, { ok: false }>;

function sha256(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function docKey(path: string): string {
  // One logical doc per file even on case-insensitive filesystems.
  return path.toLowerCase();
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
  db: OrchestrationState;
  flush?: () => Promise<void>;
  /** Drains pending runtime commits without throwing historical write failures (read paths). */
  settleForRead?: () => Promise<void>;
  workstreamsRoot: () => string;
  /** Optional host gate, e.g. `WorkstreamStore.assertWritable`; a throw maps to `read_only`. */
  assertWritable?: (workstreamId: string) => void;
  now?: () => number;
  /** File reader seam for fault injection (EBUSY / EACCES); defaults to `readFileSync`. */
  readFile?: (file: string) => Buffer;
}

function document(row: SharedDocRecord): SharedSpaceDocument {
  return { ...row, mime: row.mime as SharedDocMime, createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString() };
}
function commentView(row: SharedCommentRecord): SharedDocComment {
  return { id: row.id, docPath: row.docPath, author: row.author, body: row.body, status: row.status,
    ...(row.anchorText ? { anchorText: row.anchorText } : {}), createdAt: new Date(row.createdAt).toISOString(),
    resolvedAt: row.resolvedAt === null ? null : new Date(row.resolvedAt).toISOString() };
}
export class LocalSharedSpaceProvider implements SharedSpaceProvider {
  readonly kind = 'local' as const;
  private readonly spaces = new Map<string, SpaceEntry>();
  private readonly now: () => number;
  private readonly readFile: (file: string) => Buffer;

  private coordinator?: ReturnType<typeof sqliteSharedSpace>;
  private readonly active = new Map<string, Set<Promise<unknown>>>();
  private readonly removing = new Set<string>();
  private readonly revisions = new Map<string, number>();
  private revisionSeq = 0;
  private bump(id: string): void {
    this.revisions.set(id, ++this.revisionSeq);
  }
  changeRevision(workstreamId: string): number {
    return this.revisions.get(workstreamId) ?? 0;
  }
  private get db(): OrchestrationState {
    return this.options.db;
  }
  private get files() {
    return this.coordinator ??= sqliteSharedSpace(this.db, this.options.workstreamsRoot(), { now: this.now });
  }
  async recover(): Promise<void> {
    await this.files.recover();
    for (const ws of await this.db.listWorkstreams()) {
      this.bump(ws.id);
      await this.listDocs(ws.id);
    }
  }
  constructor(private readonly options: LocalSharedSpaceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.readFile = options.readFile ?? ((file) => readFileSync(file));
  }

  spaceRoot(workstreamId: string): string {
    if (!isWorkstreamId(workstreamId)) {
      throw new WorkstreamError('invalid_argument', `无效的 Workstream id：${String(workstreamId)}`);
    }
    return join(this.options.workstreamsRoot(), workstreamId);
  }
  private open(id: string): SpaceEntry {
    const root = this.spaceRoot(id);
    if ([dirname(root), root].some(path => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())) {
      throw new WorkstreamError('invalid_argument', '共享空间路径不能经过符号链接。');
    }
    const entry = this.spaces.get(id) ?? { root, docs: new Map<string, SharedSpaceDocument>() };
    this.spaces.set(id, entry);
    return entry;
  }
  private isWritable(id: string): boolean {
    try { this.options.assertWritable?.(id); return true; }
    catch { return false; }
  }
  private async flushForRead(): Promise<void> {
    if (this.options.settleForRead) {
      await this.options.settleForRead();
    } else if (this.options.flush) {
      await this.options.flush().catch(() => undefined);
    }
  }
  private openForWrite(id: string): SpaceEntry | Failure {
    try { this.options.assertWritable?.(id); } catch { return { ok: false, code: 'read_only', message: '共享空间不可写。' }; }
    try { return this.open(id); } catch { return { ok: false, code: 'invalid_path', message: '共享空间路径无效。' }; }
  }
  private async track<T>(id: string, work: () => Promise<T>, mode: 'read' | 'write' = 'write'): Promise<T> {
    if (this.removing.has(id)) throw new WorkstreamError('state_read_only', '共享空间正在删除。');
    const active = this.active.get(id) ?? new Set<Promise<unknown>>();
    this.active.set(id, active);
    const drain = mode === 'read' ? () => this.flushForRead() : this.options.flush;
    if (mode === 'write') this.bump(id);
    const pending = Promise.resolve().then(drain).then(work);
    active.add(pending);
    try { return await pending; } finally {
      active.delete(pending);
      if (mode === 'write') this.bump(id);
    }
  }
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

  async listDocs(workstreamId: string, prefix = ''): Promise<SharedSpaceDocument[]> {
    await this.flushForRead();
    const entry = this.open(workstreamId);
    const rows = await this.db.listSharedDocs({ workstreamId, prefix });
    const docs = rows.map(document);
    for (const doc of docs) entry.docs.set(docKey(doc.path), doc);
    return structuredClone(docs);
  }
  async getDoc(workstreamId: string, path: string): Promise<{ doc: SharedSpaceDocument; content: Buffer } | null> {
    if (!checkSharedSpacePath(path).ok) return null;
    return this.track(workstreamId, async () => {
      const found = await this.files.read({ workstreamId, path }).catch(error => {
        if (error.code === 'PERMISSION') return null;
        throw error;
      });
      if (!found?.content) return null;
      let row: SharedDocRecord | null = found.doc;
      if (!found.matches && this.isWritable(workstreamId)) {
        row = await this.observe(found.doc, found.content);
        if (!row) throw new WorkstreamError('operation_rejected', '共享文档正在变更，请重试。');
      }
      const doc = document(row);
      this.open(workstreamId).docs.set(docKey(doc.path), doc);
      return { doc: structuredClone(doc), content: found.content };
    }, 'read');
  }
  private async observe(row: SharedDocRecord, bytes: Buffer) {
    this.options.assertWritable?.(row.workstreamId);
    this.bump(row.workstreamId);
    try {
      return await this.db.observeSharedEdit({ workstreamId: row.workstreamId, id: row.id, version: row.version,
        sha256: sha256(bytes), sizeBytes: bytes.length, at: this.now() });
    } finally {
      this.bump(row.workstreamId);
    }
  }
  writeDoc(input: Parameters<SharedSpaceProvider['writeDoc']>[0]): Promise<SharedDocWriteResult> {
    const entry = this.openForWrite(input.workstreamId);
    if ('ok' in entry) return Promise.resolve(entry);
    return this.track(input.workstreamId, () => this.write(input), 'write');
  }
  private async write(input: {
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
    const previous = await this.db.getSharedDoc({ workstreamId: input.workstreamId, path: input.path });
    const path = previous?.path ?? input.path;
    const resolved = this.resolveForWrite(entry, path);
    if ('ok' in resolved) return resolved;
    if (previous && previous.version === input.expectedVersion) {
      try {
        const bytes = this.readFile(resolved.file);
        if (sha256(bytes) === previous.sha256) this.archivePreviousTextVersion(entry, document(previous), resolved.file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return busyFailure(path, error);
      }
    }
    const result = await this.files.write({ ...input, path, content });
    if (!result.ok) {
      if (result.code === 'conflict' && result.doc) entry.docs.set(docKey(path), document(result.doc));
      const saved = result.code === 'conflict' ? result.conflictCopy : null;
      const conflictCopyPath = saved ?? this.saveConflictCopy(entry, path, content);
      return { ok: false, code: 'version_conflict', currentVersion: result.currentVersion, conflictCopyPath,
        message: path + ' 版本冲突，未覆盖；副本已保存到 ' + conflictCopyPath };
    }
    const doc = document(result.doc);
    entry.docs.set(docKey(path), doc);
    return { ok: true, doc: structuredClone(doc) };
  }
  editTextDoc(input: Parameters<SharedSpaceProvider['editTextDoc']>[0]): Promise<SharedDocWriteResult> {
    const entry = this.openForWrite(input.workstreamId);
    if ('ok' in entry) return Promise.resolve(entry);
    return this.track(input.workstreamId, () => this.edit(input), 'write');
  }
  private async edit(input: {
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
    const row = await this.db.getSharedDoc({ workstreamId: input.workstreamId, path: input.path });
    if (!row) return { ok: false, code: 'not_found', message: `文档不存在：${input.path}` };
    let existing = document(row);
    if (!SHARED_DOC_TEXT_MIMES.has(existing.mime)) {
      return { ok: false, code: 'unsupported_mime', message: `${existing.path} 不是文本文档，不能局部编辑。` };
    }
    if (typeof input.oldText !== 'string' || !input.oldText || typeof input.newText !== 'string') {
      return { ok: false, code: 'edit_no_match', message: 'oldText 不能为空。' };
    }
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
      const observed = await this.observe(row, disk);
      if (!observed) return this.editConflict(entry, existing, input, '磁盘文件已在外部修改，请重新核对');
      existing = document(observed);
      entry.docs.set(docKey(existing.path), existing);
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
    return this.write({ workstreamId: input.workstreamId, path: existing.path, content: next, mime: existing.mime, actor: input.actor, expectedVersion: existing.version });
  }

  deleteDoc(input: { workstreamId: string; path: string; actor: string; expectedVersion?: number }): Promise<SharedDocDeleteResult> {
    const entry = this.openForWrite(input.workstreamId);
    if ('ok' in entry) return Promise.resolve({ ok: false, code: entry.code === 'read_only' ? 'read_only' : 'invalid_path', message: entry.message });
    const check = checkSharedSpacePath(input.path);
    if (!check.ok) return Promise.resolve({ ok: false, code: 'invalid_path', message: check.message });
    return this.track(input.workstreamId, async () => {
      let removed: Awaited<ReturnType<ReturnType<typeof sqliteSharedSpace>['remove']>>;
      try {
        removed = await this.files.remove({ workstreamId: input.workstreamId, path: input.path,
          ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}) });
      } catch (error) {
        if ((error as { code?: string }).code === 'CONFLICT') {
          return { ok: false, code: 'busy', message: `${input.path} 有尚未完成的写入，未删除；请稍后重试。` };
        }
        if ((error as { code?: string }).code === 'PERMISSION') {
          return { ok: false, code: 'invalid_path', message: `路径越出共享空间或经过符号链接：${input.path}` };
        }
        throw error;
      }
      if (!removed.ok) {
        if (removed.code === 'not_found') return { ok: false, code: 'not_found', message: `文档不存在：${input.path}` };
        return { ok: false, code: 'version_conflict', currentVersion: removed.currentVersion,
          message: `${input.path} 当前是 v${removed.currentVersion}，与 expectedVersion=${String(input.expectedVersion)} 不符，未删除；请重新读取后再决定。` };
      }
      entry.docs.delete(docKey(removed.doc.path));
      return { ok: true, doc: document(removed.doc) };
    }, 'write');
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
    await this.flushForRead();
    return (await this.db.listSharedComments({ workstreamId, docPath })).map(commentView);
  }
  async addComment(
    workstreamId: string,
    comment: Omit<SharedDocComment, 'id' | 'status' | 'createdAt' | 'resolvedAt'>,
  ): Promise<SharedDocComment> {
    this.options.assertWritable?.(workstreamId);
    if (typeof comment.body !== 'string' || !comment.body.trim() || comment.body.length > 8_000) {
      throw new WorkstreamError('invalid_argument', '评论内容不能为空且不超过 8000 字符。');
    }
    if (typeof comment.author !== 'string' || !comment.author.trim()) {
      throw new WorkstreamError('invalid_argument', '评论作者不能为空。');
    }
    return this.track(workstreamId, async () => {
      const doc = await this.db.getSharedDoc({ workstreamId, path: comment.docPath });
      if (!doc) throw new WorkstreamError('not_found', `文档不存在：${comment.docPath}`);
      return commentView((await this.db.addSharedComment({ workstreamId,
        id: `cmt_${randomUUID().slice(0, 12)}`, docPath: doc.path, anchorText: comment.anchorText?.slice(0, 500),
        author: comment.author.trim(), body: comment.body.trim(), at: this.now() })).comment);
    });
  }
  async resolveComment(workstreamId: string, id: string): Promise<SharedDocComment | null> {
    this.options.assertWritable?.(workstreamId);
    return this.track(workstreamId, async () => {
      const current = await this.db.sharedComment({ id });
      if (current?.workstreamId !== workstreamId) return null;
      return commentView((await this.db.resolveSharedComment({ workstreamId, id, at: this.now() })).comment);
    });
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

  async forget(id: string): Promise<void> {
    this.bump(id);
    this.removing.add(id);
    await Promise.allSettled(this.active.get(id) ?? []);
    this.active.delete(id);
  }
  cancelRemoval(id: string): void {
    this.removing.delete(id);
    this.bump(id);
  }
  removeBodies(id: string): void {
    this.bump(id);
    const root = this.open(id).root;
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    this.spaces.delete(id);
    this.removing.delete(id);
  }
  async close(): Promise<void> {
    for (const id of this.active.keys()) await this.forget(id);
    this.spaces.clear();
  }
}
