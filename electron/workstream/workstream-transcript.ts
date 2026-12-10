import type { WorkerTimelineItem, WorkerTimelineSnapshot, WorkerTimelineTurn } from '../orchestration/worker-timeline.js';
import { WorkstreamError } from './workstream-types.js';

/** Default and maximum UTF-8 budget of one `ReadAgentTranscript` page (aligned with `SpaceDoc(read)`). */
export const TRANSCRIPT_MAX_BYTES = 24 * 1024;
const TRANSCRIPT_MIN_BYTES = 1024;
export const TRANSCRIPT_DEFAULT_TURNS = 5;
export const TRANSCRIPT_MAX_TURNS = 20;
/** Per-string caps tried in order until a turn fits the page budget. */
const FIELD_CAPS = [4096, 1024, 256, 64] as const;

export interface TranscriptPageOptions {
  turnOffset?: unknown;
  limitTurns?: unknown;
  includeThinking?: unknown;
  maxBytes?: unknown;
}

export interface TranscriptTurnView {
  index: number;
  prompt: string;
  status: string;
  stopReason: string | null;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  usage: Record<string, number> | null;
  items: Array<Record<string, unknown>>;
  /** Items left out (oldest first) because the turn alone exceeded the page budget. */
  itemsOmitted?: number;
}

export interface TranscriptPage {
  totalTurns: number;
  /** Returned turns are `[startTurn, endTurn)`. */
  startTurn: number;
  endTurn: number;
  /** Some text was shortened or a turn's items were left out to stay within the budget. */
  truncated: boolean;
  /** Later turns exist after `endTurn`; continue with `turnOffset = nextTurnOffset`. */
  hasMore: boolean;
  nextTurnOffset: number | null;
  /** Earlier turns exist before `startTurn`. */
  hasOlder: boolean;
  prevTurnOffset: number | null;
  turns: TranscriptTurnView[];
}

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Keeps the first ~`cap` UTF-16 units, never ending on half of a surrogate pair. */
export function headCap(text: string | null | undefined, cap: number, flag: { cut: boolean }): string {
  const value = text ?? '';
  if (value.length <= cap) return value;
  flag.cut = true;
  const end = cap > 0 && isHighSurrogate(value.charCodeAt(cap - 1)) ? cap - 1 : cap;
  return `${value.slice(0, end)}…[+${value.length - end} chars]`;
}

/** Keeps the last ~`cap` UTF-16 units, never starting on half of a surrogate pair. */
export function tailCap(text: string | null | undefined, cap: number, flag: { cut: boolean }): string {
  const value = text ?? '';
  if (value.length <= cap) return value;
  flag.cut = true;
  let start = value.length - cap;
  if (isLowSurrogate(value.charCodeAt(start))) start += 1;
  return `[…${start} chars]${value.slice(start)}`;
}

function iso(ms: number | null | undefined): string | null {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function compactItem(item: WorkerTimelineItem, cap: number, includeThinking: boolean, flag: { cut: boolean }): Record<string, unknown> | null {
  switch (item.kind) {
    case 'reasoning':
      return includeThinking ? { kind: 'reasoning', text: headCap(item.summary || item.text, cap, flag) } : null;
    case 'plan':
      return { kind: 'plan', explanation: item.explanation ? headCap(item.explanation, cap, flag) : null, steps: item.steps.map((s) => `[${s.status}] ${headCap(s.step, cap, flag)}`) };
    case 'command':
      return {
        kind: 'command', status: item.status, command: headCap(item.command, cap, flag), cwd: item.cwd, exitCode: item.exitCode,
        durationMs: item.durationMs, output: tailCap(item.output, cap, flag),
      };
    case 'file_change':
      return {
        kind: 'file_change', status: item.status,
        files: item.files.map((f) => ({ path: f.path, change: f.change, added: f.added, removed: f.removed, ...(f.movePath ? { movePath: f.movePath } : {}), diff: headCap(f.diff, cap, flag) })),
      };
    case 'tool_call':
      return {
        kind: 'tool_call', status: item.status, server: item.server, tool: item.tool, args: headCap(item.args, cap, flag),
        output: tailCap(item.output, cap, flag), error: item.error ? headCap(item.error, cap, flag) : null,
      };
    case 'approval':
      return { kind: 'approval', status: item.status, tool: item.tool, input: headCap(item.input, cap, flag), reason: item.reason, resolution: item.resolution };
    case 'message':
      return { kind: 'message', role: item.role, text: tailCap(item.text, cap, flag) };
    case 'notice':
      return { kind: 'notice', level: item.level, text: headCap(item.text, cap, flag) };
    case 'settlement':
      return { kind: 'settlement', settlement: item.settlement, outcome: item.outcome, summary: headCap(item.summary, cap, flag) };
    default:
      return { kind: (item as { kind: string }).kind };
  }
}

function compactTurn(turn: WorkerTimelineTurn, index: number, cap: number, includeThinking: boolean, flag: { cut: boolean }): TranscriptTurnView {
  return {
    index,
    prompt: headCap(turn.prompt, cap, flag),
    status: turn.status,
    stopReason: turn.stopReason,
    startedAt: iso(turn.startedAt),
    endedAt: iso(turn.completedAt),
    error: turn.error ? headCap(turn.error, cap, flag) : null,
    usage: turn.usage,
    items: turn.items.map((item) => compactItem(item, cap, includeThinking, flag)).filter((i): i is Record<string, unknown> => i !== null),
  };
}

function intArg(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new WorkstreamError('invalid_argument', `${field} 必须是 >= 0 的整数（收到 ${String(value)}）。`);
  return n;
}

/** A turn view for a page that is still empty: shortened, then stripped of its oldest items, to fit alone. */
function fitAlone(turn: WorkerTimelineTurn, index: number, used: number, maxBytes: number, includeThinking: boolean, flag: { cut: boolean }): TranscriptTurnView {
  let view = compactTurn(turn, index, FIELD_CAPS[0], includeThinking, flag);
  if (used + bytes(view) <= maxBytes) return view;
  for (const cap of FIELD_CAPS.slice(1)) {
    view = compactTurn(turn, index, cap, includeThinking, flag);
    if (used + bytes(view) <= maxBytes) break;
  }
  let omitted = 0;
  while (view.items.length && used + bytes(view) > maxBytes) {
    view.items.shift();
    omitted += 1;
    view.itemsOmitted = omitted;
  }
  if (omitted) flag.cut = true;
  return view;
}

/**
 * One page of a sub-agent's timeline, within `maxBytes` UTF-8 bytes of JSON.
 * - Without `turnOffset` (latest mode) the page always ends at the newest turn (shortened if it
 *   alone is too big) and adds older turns, up to `limitTurns`, while they fit; page backwards
 *   with `prevTurnOffset`.
 * - With `turnOffset` the page walks forward from it; a turn that would not fit ends the page
 *   (it leads the next one, `nextTurnOffset`), and only a page's first turn is shortened.
 */
export function paginateTranscript(snapshot: WorkerTimelineSnapshot | null, opts: TranscriptPageOptions = {}): TranscriptPage {
  const all = snapshot?.turns ?? [];
  const total = all.length;
  const limit = Math.min(TRANSCRIPT_MAX_TURNS, Math.max(1, intArg(opts.limitTurns, 'limitTurns') ?? TRANSCRIPT_DEFAULT_TURNS));
  const requested = intArg(opts.maxBytes, 'maxBytes');
  const maxBytes = Math.min(TRANSCRIPT_MAX_BYTES, Math.max(TRANSCRIPT_MIN_BYTES, requested ?? TRANSCRIPT_MAX_BYTES));
  const includeThinking = opts.includeThinking === true;
  const offset = intArg(opts.turnOffset, 'turnOffset');
  const turns: TranscriptTurnView[] = [];
  let used = 2;
  let truncated = false;
  let start: number;
  if (offset === undefined) {
    // Latest mode: newest first, so the turn the caller most needs is never the one dropped.
    start = total;
    for (let index = total - 1; index >= Math.max(0, total - limit); index -= 1) {
      const turn = all[index]!;
      const flag = { cut: false };
      let view: TranscriptTurnView;
      if (!turns.length) {
        view = fitAlone(turn, index, used, maxBytes, includeThinking, flag);
      } else {
        view = compactTurn(turn, index, FIELD_CAPS[0], includeThinking, flag);
        if (used + 1 + bytes(view) > maxBytes) break;
      }
      truncated ||= flag.cut;
      used += (turns.length ? 1 : 0) + bytes(view);
      turns.unshift(view);
      start = index;
    }
  } else {
    start = Math.min(total, offset);
    const stop = Math.min(total, start + limit);
    for (let index = start; index < stop; index += 1) {
      const turn = all[index]!;
      const flag = { cut: false };
      let view: TranscriptTurnView;
      if (!turns.length) {
        view = fitAlone(turn, index, used, maxBytes, includeThinking, flag);
      } else {
        view = compactTurn(turn, index, FIELD_CAPS[0], includeThinking, flag);
        if (used + 1 + bytes(view) > maxBytes) break;
      }
      truncated ||= flag.cut;
      used += (turns.length ? 1 : 0) + bytes(view);
      turns.push(view);
    }
  }
  const end = start + turns.length;
  return {
    totalTurns: total,
    startTurn: start,
    endTurn: end,
    truncated,
    hasMore: end < total,
    nextTurnOffset: end < total ? end : null,
    hasOlder: start > 0,
    prevTurnOffset: start > 0 ? Math.max(0, start - limit) : null,
    turns,
  };
}
