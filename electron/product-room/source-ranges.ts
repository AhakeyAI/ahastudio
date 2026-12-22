import { z } from 'zod';
import { digest } from './history.js';
import { fingerprint } from './versions.js';
import { numberedSummary, summaryId, type Evidence } from './evidence.js';
import { blockedRange, credentialLines } from './credential-guard.js';

// Coordinates are one-based inclusive lines, and zero-based [startByte,endByte)
// UTF-8 offsets. A selected line keeps its original terminator. A leading UTF-8
// BOM belongs to the unchanged file prefix, not to replacement text.
type SourceRange = Readonly<{
  id: string;
  file: string;
  buildId: string;
  fileDigest: string;
  start: number;
  end: number;
  startByte: number;
  endByte: number;
  sourceDigest: string;
}>;

interface Binding {
  kind: string;
  threadId: string;
  focusRef: string;
  buildId: string;
}
interface RangeScope extends Binding {
  turnKey: string;
  enabled: boolean;
  files: ReadonlyMap<string, Uint8Array>;
}

// Supplied by the host, never parsed out of a model request or the visible page.
export interface RangeGrant {
  turnKey: string;
  approvedIds: readonly string[];
  current: () => RangeScope | undefined;
}

const evidenceId = z.string().regex(/^(?:e[a-f0-9]{12}|f[a-f0-9]{16})$/);
const approved = z.array(evidenceId).min(1).max(40);
export const evidenceReadArgs = z.strictObject({ ids: z.array(evidenceId).min(1).max(4) });
const maxReadBytes = 12_000;

function sourcePath(file: string) {
  return file.length <= 1024 && /\.(?:[cm]?[jt]sx?|html?|css)$/i.test(file)
    && !/[\\:?#%\u0000-\u001f\u007f]/.test(file)
    && (file.includes('/')||!/^(?:package.*|.*config.*|manifest)\.\w+$/i.test(file))
    && file.split('/').every(segment => segment && !segment.startsWith('.') && !/[ .]$/.test(segment)
      && !/^(?:node_modules|dist|build|vendor)$/i.test(segment)
      && !/secret|credential|password|(?:private|api)[-_]?key|^token[^/]*\.json$/i.test(segment));
}

function checkExcerpt(entry: Evidence, lines: readonly string[]) {
  const { file, start, end, id, code } = entry;
  if (id.startsWith('f')) {
    const numbered = lines.slice(start - 1, end).map((line, i) => (start + i) + ' ' + line).join('\n');
    return code === numbered && id === 'f' + digest(JSON.stringify([file, start, end, code])).slice(0, 16);
  }
  // Numbered snippets omit blank/punctuation lines. Never include hidden
  // intervening statements from another snippet when resolving a sparse group.
  const numbers: number[] = [];
  for (let line = start; line <= end; line++) {
    const text = lines[line - 1].trim().slice(0, 280);
    if (text && !/^[{}(),;]+$/.test(text)) numbers.push(line);
  }
  return end-start < 5 && numbers[0] === start && numbers.at(-1) === end
    && numberedSummary(lines, numbers) === code && id === summaryId(file, code);
}

function bindRange(files: RangeScope['files'], buildId: string, entry: Evidence): SourceRange {
  const { id, file, start, end } = entry;
  if (!sourcePath(file) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 1 || end < start || entry.line !== start) throw Error('原文路径或行号无效');
  const bytes = files.get(file);
  if (!bytes || bytes.length > 600_000 || bytes.includes(0)) throw Error('原文仅支持受限的 UTF-8 源文件');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw Error('原文仅支持受限的 UTF-8 源文件'); }
  const lines = text.split(/\r?\n/);
  if (end > lines.length || !checkExcerpt(entry, lines)) throw Error('证据与当前版本原文不符');
  // Verify the complete source, including bytes omitted by the compact display.
  // Subsequent reads pin both the file and the exact range by digest.
  if (blockedRange(credentialLines(lines), start, end)) throw Error('原文包含疑似凭据，无法读取');
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  let startByte = bom ? 3 : 0;
  let endByte = startByte;
  // Scan actual bytes instead of recomputing offsets from normalized text.
  for (let line = 1; line <= end; line++) {
    if (line === start) startByte = endByte;
    const newline = bytes.indexOf(10, endByte);
    endByte = newline < 0 ? bytes.length : newline + 1;
  }
  if (endByte <= startByte || endByte - startByte > maxReadBytes) throw Error('原文为空或超出本轮读取预算');
  const sourceDigest = digest(bytes.subarray(startByte, endByte));
  return Object.freeze({ id, file, buildId, fileDigest: digest(bytes), start, end, startByte, endByte, sourceDigest });
}

// C1 range capability. No filesystem reads, path/range arguments, extra dynamic
// tools or permission changes. The ordinary context planner never opens this.
export function prepareSourceRanges(binding: Binding, entries: readonly Evidence[], grant: RangeGrant) {
  const { kind, threadId, buildId, focusRef } = binding;
  const { turnKey, current } = grant;
  const ids = approved.parse(grant.approvedIds);
  if (!kind || !threadId || !focusRef || !turnKey || !/^[a-f0-9]{64}$/.test(buildId) || new Set(ids).size !== ids.length)
    throw Error('原文授权范围无效');
  let closed = false;
  const verify = () => {
    const scope = closed ? undefined : current();
    if (!scope || scope.enabled !== true || scope.turnKey !== turnKey || scope.threadId !== threadId ||
        scope.kind !== kind || scope.focusRef !== focusRef || scope.buildId !== buildId ||
        fingerprint(scope.files) !== buildId) {
      closed = true;
      throw Error('原文授权、选区或版本已变化');
    }
    return scope.files;
  };
  const files = verify();
  const table = new Map<string, SourceRange>();
  for (const id of ids) {
    const matches = entries.filter(e => e.id === id);
    if (matches.length !== 1) throw Error('原文不在本轮唯一证据范围内');
    table.set(id, bindRange(files, buildId, matches[0]));
  }
  let remaining = maxReadBytes;
  let calls = 0;
  return {
    ranges: Object.freeze([...table.values()]),
    close() { closed = true; },
    read(key: string, name: string, args: unknown) {
      if (key !== turnKey || name !== 'room_read_evidence' || ++calls > 8) throw Error('请求不在本轮原文授权范围内');
      const request = evidenceReadArgs.safeParse(args);
      if (!request.success) throw Error('仅允许按证据 ID 读取本轮原文');
      const snapshot = verify();
      let used = 0;
      const result = [...new Set(request.data.ids)].map(id => {
        const range = table.get(id);
        if (!range) throw Error('原文未获授权');
        const bytes = snapshot.get(range.file);
        if (!bytes || digest(bytes) !== range.fileDigest) throw Error('原文文件摘要已变化');
        const raw = bytes.subarray(range.startByte, range.endByte);
        if (digest(raw) !== range.sourceDigest) throw Error('原文摘要已变化');
        used += raw.length;
        if (used > remaining) throw Error('超出本轮原文读取预算');
        return { ...range, code: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw) };
      });
      remaining -= used;
      return result;
    },
  };
}
