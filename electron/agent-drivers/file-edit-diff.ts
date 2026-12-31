import type { WorkerTimelineFileChange } from '../orchestration/worker-timeline.js';

const CONTEXT_LINES = 3;
/** Edits beyond this many changed lines show as one replaced block; the search grows with its square. */
const MAX_EDIT_DISTANCE = 1_200;

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {});

function splitLines(value: string): string[] {
  const lines = value.split(/\r?\n/u);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** One changed run: lines `[oldStart, oldEnd)` became `[newStart, newEnd)`. */
interface Change { oldStart: number; oldEnd: number; newStart: number; newEnd: number }

/** Myers' greedy line diff of `before` and `after`, as changed runs in order. */
function changedRuns(before: readonly string[], after: readonly string[]): Change[] {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head
    && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  const n = before.length - head - tail;
  const m = after.length - head - tail;
  if (n === 0 && m === 0) return [];
  const whole = [{ oldStart: head, oldEnd: head + n, newStart: head, newEnd: head + m }];
  if (n === 0 || m === 0) return whole;

  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const reach = new Int32Array(2 * max + 3);
  const at = (k: number) => k + max + 1;
  const trace: Int32Array[] = [];
  let distance = -1;
  for (let d = 0; d <= max && distance < 0; d += 1) {
    trace.push(reach.slice(at(-d) - 1, at(d) + 2));
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && reach[at(k - 1)]! < reach[at(k + 1)]!) ? reach[at(k + 1)]! : reach[at(k - 1)]! + 1;
      let y = x - k;
      while (x < n && y < m && before[head + x] === after[head + y]) { x += 1; y += 1; }
      reach[at(k)] = x;
      if (x >= n && y >= m) { distance = d; break; }
    }
  }
  if (distance < 0) return whole;

  const runs: Change[] = [];
  let x = n;
  let y = m;
  for (let d = distance; d > 0; d -= 1) {
    const row = trace[d]!;
    const from = (k: number) => row[k + d + 1]!;
    const k = x - y;
    const previous = k === -d || (k !== d && from(k - 1) < from(k + 1)) ? k + 1 : k - 1;
    const px = from(previous);
    const py = px - previous;
    const inserted = previous === k + 1;
    const step = {
      oldStart: head + px, oldEnd: head + px + (inserted ? 0 : 1), newStart: head + py, newEnd: head + py + (inserted ? 1 : 0),
    };
    const next = runs.at(-1);
    if (next && next.oldStart === step.oldEnd && next.newStart === step.newEnd) {
      next.oldStart = step.oldStart;
      next.newStart = step.newStart;
    } else runs.push(step);
    x = px;
    y = py;
  }
  return runs.reverse();
}

/**
 * A unified diff of two texts with three lines of context; `null` means a new file. When the texts are
 * a part of the file, `oldLine` / `newLine` say where that part starts.
 */
export function editUnifiedDiff(path: string, oldText: string | null, newText: string, oldLine = 1, newLine = 1): string {
  const before = oldText === null ? [] : splitLines(oldText);
  const after = splitLines(newText);
  const out = [`--- ${oldText === null ? '/dev/null' : `a/${path}`}`, `+++ b/${path}`];
  const runs = changedRuns(before, after);
  for (let i = 0; i < runs.length;) {
    let last = i;
    while (last + 1 < runs.length && runs[last + 1]!.oldStart - runs[last]!.oldEnd <= 2 * CONTEXT_LINES) last += 1;
    const start = Math.max(0, runs[i]!.oldStart - CONTEXT_LINES);
    const end = Math.min(before.length, runs[last]!.oldEnd + CONTEXT_LINES);
    const newStart = runs[i]!.newStart - (runs[i]!.oldStart - start);
    const newEnd = runs[last]!.newEnd + (end - runs[last]!.oldEnd);
    const oldCount = end - start;
    const newCount = newEnd - newStart;
    out.push(`@@ -${start + (oldCount ? oldLine : oldLine - 1)},${oldCount} +${newStart + (newCount ? newLine : newLine - 1)},${newCount} @@`);
    let cursor = start;
    for (const run of runs.slice(i, last + 1)) {
      for (; cursor < run.oldStart; cursor += 1) out.push(` ${before[cursor]}`);
      for (; cursor < run.oldEnd; cursor += 1) out.push(`-${before[cursor]}`);
      for (let line = run.newStart; line < run.newEnd; line += 1) out.push(`+${after[line]}`);
    }
    for (; cursor < end; cursor += 1) out.push(` ${before[cursor]}`);
    i = last + 1;
  }
  return out.join('\n');
}

function fileChange(path: string, change: WorkerTimelineFileChange['change'], diff: string): WorkerTimelineFileChange {
  return { path, change, movePath: null, diff, added: 0, removed: 0, truncated: false };
}

interface EditedPart { oldText: string; newText: string; oldLine?: number; newLine?: number }

function editedParts(path: string, parts: readonly EditedPart[]): WorkerTimelineFileChange {
  const hunks = parts.map((part) => editUnifiedDiff(path, part.oldText, part.newText, part.oldLine, part.newLine).split('\n').slice(2).join('\n'))
    .filter(Boolean);
  return fileChange(path, 'update', hunks.length ? [`--- a/${path}`, `+++ b/${path}`, ...hunks].join('\n') : '');
}

const lineNumber = (value: unknown) => (typeof value === 'number' && value >= 1 ? value : undefined);

/** Grok's diff holds only the replaced text and says in `_meta` where each replacement sits. */
function locatedParts(block: Obj): EditedPart[] {
  const meta = object(block._meta);
  const details = (Array.isArray(meta.details) ? meta.details : []).map(object)
    .filter((part) => typeof part.old_string === 'string' && typeof part.new_string === 'string')
    .map((part) => ({
      oldText: part.old_string as string, newText: part.new_string as string,
      oldLine: lineNumber(part.old_line), newLine: lineNumber(part.new_line),
    }));
  return details.length ? details : [{
    oldText: block.oldText as string, newText: typeof block.newText === 'string' ? block.newText : '',
    oldLine: lineNumber(meta.old_line), newLine: lineNumber(meta.new_line),
  }];
}

const PATH_KEYS = ['file_path', 'filePath', 'path', 'Path'] as const;
const CONTENT_KEYS = ['content', 'Content'] as const;
const OLD_KEYS = ['old_string', 'oldString', 'oldText', 'Target'] as const;
const NEW_KEYS = ['new_string', 'newString', 'newText', 'Replacement'] as const;
const pick = (source: Obj, keys: readonly string[]) => keys.map((key) => source[key]).find((value) => typeof value === 'string') as string | undefined;

/**
 * The change an edit tool's input asks for: a whole file, one replacement, or several. Lines count from
 * the replaced text, because the input does not say where in the file it sits.
 */
export function editInputChanges(rawInput: unknown): WorkerTimelineFileChange[] {
  const input = object(rawInput);
  const path = pick(input, PATH_KEYS);
  if (!path) return [];
  const content = pick(input, CONTENT_KEYS);
  if (content !== undefined) return [fileChange(path, 'add', editUnifiedDiff(path, null, content))];
  const edits = [input.edits, input.Edits].find(Array.isArray) as unknown[] | undefined;
  return [editedParts(path, (edits ?? [input]).map(object).flatMap((edit) => {
    const oldText = pick(edit, OLD_KEYS);
    const newText = pick(edit, NEW_KEYS);
    return oldText === undefined || newText === undefined ? [] : [{ oldText, newText }];
  }))];
}

/** An edit whose result carries its own unified patch. */
export function patchedFileChange(path: string, patch: string): WorkerTimelineFileChange {
  return fileChange(path, 'update', patch.trimEnd());
}

/**
 * The file changes of an ACP tool update: its `diff` blocks, or else an edit's input. Antigravity and
 * OpenCode send the diff on completion only, and OpenCode never sends one for a whole-file write.
 */
export function acpFileChanges(update: { kind?: string; content?: unknown; rawInput?: unknown }): WorkerTimelineFileChange[] {
  const reported = (Array.isArray(update.content) ? update.content : []).map(object)
    .filter((block) => block.type === 'diff' && typeof block.path === 'string')
    .map((block) => {
      // agy writes a Windows path as a URL path (`/C:/repo/a.ts`), which does not open.
      const path = (block.path as string).replace(/^\/(?=[A-Za-z]:[\\/])/u, '');
      // A new file has no old text; Grok sends it empty.
      return typeof block.oldText === 'string' && block.oldText
        ? editedParts(path, locatedParts(block))
        : fileChange(path, 'add', editUnifiedDiff(path, null, typeof block.newText === 'string' ? block.newText : ''));
    });
  return reported.length || update.kind !== 'edit' ? reported : editInputChanges(update.rawInput);
}
