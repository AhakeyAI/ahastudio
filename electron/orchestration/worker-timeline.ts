// Protocol-agnostic process timeline for headless Workers.
// Providers translate their wire events into WorkerTimelineEvent; this module owns
// state, redaction, size caps, patches, and archival trimming.

import { randomUUID } from 'node:crypto';
import type { AgentSessionPolicy } from './agent-session-driver.js';

/**
 * First line of every system turn AhaStudio starts in an orchestrating Agent session. The session
 * view hides it (src/lib/worker-timeline-model.ts `splitSystemWake`) and labels the turn instead.
 */
export const SESSION_WAKE_HEADER =
  '[AhaStudio system wake-up — not a message from the user. The user has not replied; do not treat this as their confirmation.]';

export type WorkerTimelineTurnStatus = 'running' | 'completed' | 'interrupted' | 'failed';
export type WorkerTimelineItemStatus = 'running' | 'completed' | 'failed' | 'declined';
export type WorkerTimelineApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

interface ItemBase {
  id: string;
  startedAt: number | null;
  completedAt: number | null;
  /**
   * Fields whose full redacted text outgrew the live cap and is kept in durable history:
   * field name (`files.<n>.diff` for file diffs) → total characters.
   */
  fullText?: Record<string, number>;
}

export interface WorkerTimelineReasoningItem extends ItemBase {
  kind: 'reasoning';
  status: WorkerTimelineItemStatus;
  summary: string;
  text: string;
}

export interface WorkerTimelinePlanStep {
  step: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface WorkerTimelinePlanItem extends ItemBase {
  kind: 'plan';
  status: WorkerTimelineItemStatus;
  explanation: string | null;
  steps: WorkerTimelinePlanStep[];
  text: string;
}

export interface WorkerTimelineCommandItem extends ItemBase {
  kind: 'command';
  status: WorkerTimelineItemStatus;
  command: string;
  cwd: string | null;
  output: string;
  outputTruncated: boolean;
  /** IPC only. The token identifies this command incarnation, even across repeated provider ids. */
  liveOutput?: { token: string; preview: boolean };
  exitCode: number | null;
  durationMs: number | null;
}

export interface WorkerTimelineFileChange {
  path: string;
  change: 'add' | 'delete' | 'update';
  movePath: string | null;
  diff: string;
  added: number;
  removed: number;
  truncated: boolean;
}

export interface WorkerTimelineFileChangeItem extends ItemBase {
  kind: 'file_change';
  status: WorkerTimelineItemStatus;
  files: WorkerTimelineFileChange[];
  /** Why a failed edit was refused, when the agent said. */
  error?: string | null;
  activityFileCount?: number;
}

export interface WorkerTimelineToolCallItem extends ItemBase {
  kind: 'tool_call';
  status: WorkerTimelineItemStatus;
  toolType: 'mcp' | 'search' | 'tool';
  server: string | null;
  tool: string;
  args: string;
  progress: string | null;
  output: string;
  error: string | null;
  durationMs: number | null;
}

export interface WorkerTimelineApprovalItem extends ItemBase {
  kind: 'approval';
  approvalId: string;
  method: string;
  tool: string;
  input: string;
  reason: string | null;
  status: WorkerTimelineApprovalStatus;
  resolution: string | null;
  /** Provider facts for the approval card, already ANSI-stripped and redacted; absent for older items. */
  presentation?: WorkerTimelineApprovalPresentation;
}

export interface WorkerTimelineApprovalPresentation {
  /** `input` is the shell command itself. */
  isCommand?: boolean;
  displayName?: string;
  decisionReason?: string;
  matchedAskRule?: string;
  /** Blocked path first, deduplicated. */
  paths?: string[];
  dangerouslyDisableSandbox?: boolean;
  personOnly?: boolean;
}

export interface WorkerTimelineMessageItem extends ItemBase {
  kind: 'message';
  status: WorkerTimelineItemStatus;
  role: 'assistant' | 'user';
  text: string;
}

/** What one turn changed in project memory, for its collapsed receipt; values already redacted. */
export interface WorkerTimelineMemoryNote {
  added: string[];
  removed: string[];
  topics: string[];
  /** Facts the turn's own write lost, put back at its end. */
  restored?: string[];
  /** Lines the turn added back that a recent change took out, kept out at its end. */
  keptOut?: string[];
}

export interface WorkerTimelineNoticeItem extends ItemBase {
  kind: 'notice';
  level: 'info' | 'warning' | 'error';
  text: string;
  memory?: WorkerTimelineMemoryNote;
  /** An HTML widget version shown here; its content stays in the widget store. */
  widget?: WorkerTimelineWidgetNote;
}

export interface WorkerTimelineWidgetNote { id: string; name: string; version: number }

export interface WorkerTimelineSettlementItem extends ItemBase {
  kind: 'settlement';
  settlement: 'turn_pending_confirmation' | 'report_done';
  stopReason: string | null;
  outcome: string | null;
  verdict: string | null;
  findings: string[];
  summary: string;
  diff: string | null;
  diffSource: 'provider' | 'git' | null;
}

export type WorkerTimelineItem =
  | WorkerTimelineReasoningItem
  | WorkerTimelinePlanItem
  | WorkerTimelineCommandItem
  | WorkerTimelineFileChangeItem
  | WorkerTimelineToolCallItem
  | WorkerTimelineApprovalItem
  | WorkerTimelineMessageItem
  | WorkerTimelineNoticeItem
  | WorkerTimelineSettlementItem;

export type WorkerTimelineItemKind = WorkerTimelineItem['kind'];

export interface WorkerTimelineAttachment {
  kind: 'skill' | 'image' | 'file';
  name: string;
}

export interface WorkerTimelineTurn {
  /** Unique per timeline; a dispatch can own several turns (mailbox wake-ups). */
  key: string;
  dispatchId: string;
  turnId: string | null;
  generation: number;
  prompt: string;
  /** `system`: AhaStudio started the turn (a wake-up), not the person or a dispatch brief. */
  origin?: 'system';
  /** True when `/clear` started a fresh provider thread before this turn while keeping prior history visible. */
  freshContext?: boolean;
  /** Marks control turns initiated by slash commands (`/compact`, `/goal`). */
  commandKind?: 'compact' | 'goal';
  /** Skills and images sent with the prompt, by name. */
  attachments?: WorkerTimelineAttachment[];
  startedAt: number;
  completedAt: number | null;
  status: WorkerTimelineTurnStatus;
  stopReason: string | null;
  usage: Record<string, number> | null;
  error: string | null;
  itemsTrimmed?: boolean;
  /** Durable history holds earlier items of this turn, before this item ordinal. */
  itemsBefore?: number;
  /** Turn fields kept in full only in durable history (`prompt`) → total characters. */
  fullText?: Record<string, number>;
  items: WorkerTimelineItem[];
}

export interface WorkerTimelineSnapshot {
  workerHandle: string;
  providerSessionId: string | null;
  cliId: string;
  model: string | null;
  readOnly: boolean;
  /** Absent on timelines saved before per-Worker controls: `readOnly` decides, with network off. */
  policy?: AgentSessionPolicy;
  network?: boolean;
  alive: boolean;
  seq: number;
  /** Durable history holds turns older than the oldest one here. */
  olderHistory?: boolean;
  turns: WorkerTimelineTurn[];
}

export type WorkerTimelineHeader = Omit<WorkerTimelineSnapshot, 'turns'>;
export type WorkerTimelineTurnHeader = Omit<WorkerTimelineTurn, 'items'>;

export interface WorkerTimelinePatch {
  /** Retention applies even when the receiver only has a partial snapshot. */
  firstGeneration?: number;
  removedItems?: Array<{ turnKey: string; ids: string[] }>;
  liveBytes?: number;
  workerHandle: string;
  seq: number;
  header: WorkerTimelineHeader;
  turns: Array<WorkerTimelineTurnHeader & { items: WorkerTimelineItem[] }>;
}

type DistributivePartial<T> = T extends unknown ? Partial<T> : never;
export type WorkerTimelineItemUpdate = DistributivePartial<WorkerTimelineItem> & {
  id: string;
  kind: WorkerTimelineItemKind;
};

export type WorkerTimelineEvent =
  | { type: 'turn_started'; turnId: string; startedAt?: number }
  | { type: 'usage'; usage: Record<string, number> }
  | { type: 'item'; item: WorkerTimelineItemUpdate }
  | {
      type: 'delta';
      id: string;
      kind: 'message' | 'reasoning' | 'command' | 'plan' | 'tool_call';
      field: 'text' | 'summary' | 'output' | 'progress';
      delta: string;
    }
  | { type: 'notice'; id?: string; level: 'info' | 'warning' | 'error'; text: string; memory?: WorkerTimelineMemoryNote };

export const TIMELINE_LIMITS = {
  output: 64 * 1024,
  text: 64 * 1024,
  diff: 64 * 1024,
  args: 4 * 1024,
  prompt: 16 * 1024,
  liveBytes: 2 * 1024 * 1024,
  retainedBytes: 4 * 1024 * 1024,
  archiveBytes: 256 * 1024,
  maxTurns: 200,
  maxItemsPerTurn: 2_000,
};

const TRUNCATED_HEAD = '…[truncated]\n';
const TRUNCATED_TAIL = '\n…[truncated]';

/** Keeps the end of streamed output, where the latest lines live. */
export function capTail(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: TRUNCATED_HEAD + text.slice(text.length - limit), truncated: true };
}

export function capHead(text: string, limit: number): string {
  return text.length <= limit ? text : text.slice(0, limit) + TRUNCATED_TAIL;
}

export function diffLineStats(diff: string, change?: 'add' | 'delete' | 'update'): { added: number; removed: number } {
  if (!diff) return { added: 0, removed: 0 };
  const lines = diff.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (!/^(@@|diff --git|--- |\+\+\+ )/m.test(diff)) {
    if (change === 'add') return { added: lines.length, removed: 0 };
    if (change === 'delete') return { added: 0, removed: lines.length };
  }
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

function cloneItem<T extends WorkerTimelineItem>(item: T): T {
  return structuredClone(item);
}

function itemBytes(item: WorkerTimelineItem): number {
  return Buffer.byteLength(JSON.stringify(item));
}

const BULKY_LIMIT = 2 * 1024;

function shrinkItem(item: WorkerTimelineItem): WorkerTimelineItem {
  const next = cloneItem(item);
  switch (next.kind) {
    case 'command': {
      const capped = capTail(next.output, BULKY_LIMIT);
      next.output = capped.text;
      next.outputTruncated ||= capped.truncated;
      break;
    }
    case 'file_change':
      next.files = next.files.map((file) => file.diff.length > BULKY_LIMIT
        ? { ...file, diff: capHead(file.diff, BULKY_LIMIT), truncated: true }
        : file);
      break;
    case 'tool_call':
      next.output = capHead(next.output, BULKY_LIMIT);
      next.args = capHead(next.args, BULKY_LIMIT);
      break;
    case 'reasoning':
      next.text = capHead(next.text, BULKY_LIMIT);
      next.summary = capHead(next.summary, BULKY_LIMIT);
      break;
    case 'message':
    case 'notice':
      next.text = capHead(next.text, BULKY_LIMIT * 4);
      break;
    case 'plan':
      next.text = capHead(next.text, BULKY_LIMIT);
      break;
    case 'settlement':
      if (next.diff) next.diff = capHead(next.diff, BULKY_LIMIT * 4);
      next.summary = capHead(next.summary, BULKY_LIMIT * 4);
      break;
    case 'approval':
      next.input = capHead(next.input, BULKY_LIMIT);
      break;
  }
  return next;
}

/**
 * Returns a copy of the snapshot that serializes within maxBytes. Older turns lose bulky
 * fields first, then their items, so the most recent activity survives intact.
 *
 * `durable`: every turn and item is kept in durable history, so nothing is cut short; whole
 * oldest turns leave the copy first (`olderHistory`), then the newest turn's oldest items
 * (`itemsBefore`), and both stay readable page by page.
 */
export function trimTimelineSnapshot(snapshot: WorkerTimelineSnapshot, maxBytes: number, options: { durable?: boolean } = {}): WorkerTimelineSnapshot {
  if (options.durable) return durableWindow(snapshot, maxBytes);
  const copy: WorkerTimelineSnapshot = structuredClone(snapshot);
  let size = Buffer.byteLength(JSON.stringify(copy));
  if (size <= maxBytes) return copy;
  for (const turn of copy.turns) {
    turn.prompt = capHead(turn.prompt, BULKY_LIMIT);
  }
  size = Buffer.byteLength(JSON.stringify(copy));
  // Pass 1: shrink bulky fields, oldest first.
  for (const turn of copy.turns) {
    if (size <= maxBytes) break;
    for (let i = 0; i < turn.items.length && size > maxBytes; i += 1) {
      const before = itemBytes(turn.items[i]!);
      const shrunk = shrinkItem(turn.items[i]!);
      const after = itemBytes(shrunk);
      if (after < before) {
        turn.items[i] = shrunk;
        turn.itemsTrimmed = true;
        size -= before - after;
      }
    }
  }
  // Pass 2: drop whole items from the oldest turns, never the newest turn's settlement.
  for (let t = 0; t < copy.turns.length && size > maxBytes; t += 1) {
    const turn = copy.turns[t]!;
    const newest = t === copy.turns.length - 1;
    while (turn.items.length > 0 && size > maxBytes) {
      const index = newest ? turn.items.findIndex((item) => item.kind !== 'settlement') : 0;
      if (index < 0) break;
      const [removed] = turn.items.splice(index, 1);
      size -= itemBytes(removed!) + 1;
      turn.itemsTrimmed = true;
    }
  }
  // Pass 3: drop the oldest turn headers.
  while (copy.turns.length > 1 && Buffer.byteLength(JSON.stringify(copy)) > maxBytes) {
    copy.turns.shift();
  }
  return copy;
}

// Count from the tail before cloning. Match the old trim order and soft budget exactly:
// pagination flags are added after selection, and the last item and settlement always survive.
function durableWindow(snapshot: WorkerTimelineSnapshot, maxBytes: number): WorkerTimelineSnapshot {
  const { turns } = snapshot;
  let remaining = maxBytes - Buffer.byteLength(JSON.stringify({ ...snapshot, turns: [] }));
  let start = turns.length;
  let newest: WorkerTimelineTurn | undefined;
  while (start > 0) {
    const turn = turns[start - 1]!;
    const last = start === turns.length;
    remaining -= Buffer.byteLength(JSON.stringify({ ...turn, items: [] })) + (last ? 0 : 1);
    let first = turn.items.length;
    while (first > 0 && remaining >= 0) {
      remaining -= itemBytes(turn.items[first - 1]!) + (first === turn.items.length ? 0 : 1);
      if (remaining < 0) break;
      first--;
    }
    if (remaining < 0) {
      if (last) {
        start--;
        const settlement = turn.items.findIndex(item => item.kind === 'settlement');
        const drop = Math.min(first, settlement < 0 ? turn.items.length - 1 : settlement);
        if (drop > 0) {
          newest = { ...turn, items: turn.items.slice(drop), itemsBefore: (turn.itemsBefore ?? 0) + drop, itemsTrimmed: true };
        }
      }
      break;
    }
    start--;
  }
  return structuredClone({ ...snapshot, ...(start ? { olderHistory: true } : {}),
    turns: newest ? [newest] : turns.slice(start) });
}

/** Applies a string transform to every string in a timeline snapshot (used for re-redaction). */
export function mapTimelineStrings<T>(value: T, fn: (text: string) => string): T {
  if (typeof value === 'string') return fn(value) as T;
  if (Array.isArray(value)) return value.map((entry) => mapTimelineStrings(entry, fn)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, mapTimelineStrings(entry, fn)])) as T;
  }
  return value;
}

const STRING_FIELDS = new Set([
  'summary', 'text', 'command', 'cwd', 'output', 'args', 'progress', 'error', 'input', 'reason',
  'resolution', 'explanation', 'stopReason', 'diff', 'tool', 'server', 'method',
]);

function defaultItem(id: string, kind: WorkerTimelineItemKind, now: number): WorkerTimelineItem {
  const base = { id, startedAt: now, completedAt: null };
  switch (kind) {
    case 'reasoning': return { ...base, kind, status: 'running', summary: '', text: '' };
    case 'plan': return { ...base, kind, status: 'running', explanation: null, steps: [], text: '' };
    case 'command': return {
      ...base, kind, status: 'running', command: '', cwd: null, output: '', outputTruncated: false,
      exitCode: null, durationMs: null,
    };
    case 'file_change': return { ...base, kind, status: 'running', files: [] };
    case 'tool_call': return {
      ...base, kind, status: 'running', toolType: 'tool', server: null, tool: '', args: '', progress: null,
      output: '', error: null, durationMs: null,
    };
    case 'approval': return {
      ...base, kind, approvalId: id, method: '', tool: '', input: '', reason: null, status: 'pending', resolution: null,
    };
    case 'message': return { ...base, kind, status: 'running', role: 'assistant', text: '' };
    case 'notice': return { ...base, kind, level: 'info', text: '' };
    case 'settlement': return {
      ...base, kind, settlement: 'turn_pending_confirmation', stopReason: null, outcome: null, verdict: null,
      findings: [], summary: '', diff: null, diffSource: null,
    };
  }
}

/** One run of a field's full text: chunks `start..` starting at character `offset`. */
export interface WorkerTimelineTextWrite {
  turnKey: string;
  /** Empty for turn-level fields such as `prompt`. */
  itemId: string;
  field: string;
  start: number;
  offset: number;
  chunks: string[];
  /** Drop stored chunks after this run (a replacement or the final run). */
  truncate: boolean;
}

export interface WorkerTimelineTurnMeta {
  /** Monotonic per-session ordinal so out-of-order batches or retries never invert turns. */
  ordinal?: number;
  /** Provider thread bound to this turn when known, for exact epoch attribution. */
  identity?: { cliId: string; threadId: string } | null;
}

/** Only supplied when redaction preserved the exact concatenation, before the live tail cap. */
export interface CommandAppend { previous: string; delta: string }

/**
 * Durable history of a timeline. It receives every change before live caps and eviction apply to
 * what it keeps: turn and item states (live references; the sink copies them when it writes) and
 * the full redacted text of fields that outgrow their live cap.
 */
export interface WorkerTimelineHistorySink {
  turn(turn: WorkerTimelineTurn, meta?: WorkerTimelineTurnMeta): void;
  item(turn: WorkerTimelineTurn, item: WorkerTimelineItem, ordinal?: number, turnMeta?: WorkerTimelineTurnMeta,
    append?: CommandAppend): void;
  text(write: WorkerTimelineTextWrite): void;
  meta?(header: WorkerTimelineHeader): void;
  /** A turn ended: what it buffered should reach storage without waiting for the batch timer. */
  settled?(turn: WorkerTimelineTurn): void;
}

// Full text is redacted on a rolling window: the newest FULL_HOLD characters stay buffered so a
// secret split across streamed fragments is still seen whole before anything is committed.
const FULL_HOLD = 16 * 1024;
const FULL_COMMIT = 64 * 1024;
const FULL_CHUNK = 64 * 1024;

const FULL_FIELDS: Partial<Record<WorkerTimelineItemKind, Record<string, number>>> = {
  command: { output: TIMELINE_LIMITS.output, command: TIMELINE_LIMITS.args },
  tool_call: { output: TIMELINE_LIMITS.output, args: TIMELINE_LIMITS.args },
  reasoning: { text: TIMELINE_LIMITS.text, summary: TIMELINE_LIMITS.text },
  message: { text: TIMELINE_LIMITS.text },
  notice: { text: TIMELINE_LIMITS.text },
  plan: { text: TIMELINE_LIMITS.text },
  settlement: { diff: TIMELINE_LIMITS.diff, summary: TIMELINE_LIMITS.text },
  approval: { input: TIMELINE_LIMITS.args },
};

function splitChunks(text: string): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += FULL_CHUNK) chunks.push(text.slice(i, i + FULL_CHUNK));
  return chunks.length ? chunks : [''];
}

interface FullStream { next: number; offset: number; tail: string }

export interface WorkerTimelineOptions {
  workerHandle: string;
  cliId: string;
  model: string | null;
  readOnly: boolean;
  policy?: AgentSessionPolicy;
  network?: boolean;
  redact?: (text: string) => string;
  now?: () => number;
  onPatch?: (patch: WorkerTimelineChange) => void;
  /** Earlier turns to continue from, e.g. a session saved before the app restarted. */
  initial?: WorkerTimelineSnapshot;
  /** Durable history; `initial` turns are written to it as new history. */
  history?: WorkerTimelineHistorySink;
  /** Highest turn generation already used in durable history (new turn keys continue after it). */
  generationBase?: number;
  /** Durable history holds turns that are not loaded into this timeline. */
  olderHistory?: boolean;
  /** Header seq to continue from when this timeline replaces a released one for the same handle (patch consumers drop seqs they already saw). */
  seqBase?: number;
}

/** One mutation's effect; item and turn are live references, cloned when a patch is flushed. */
export interface WorkerTimelineChange {
  timeline: WorkerTimeline;
  removedItem?: WorkerTimelineItem;
  turn: WorkerTimelineTurn | null;
  item: WorkerTimelineItem | null;
}

export class WorkerTimeline {
  private readonly header: WorkerTimelineHeader;
  private readonly turns: WorkerTimelineTurn[] = [];
  private readonly redact: (text: string) => string;
  private readonly now: () => number;
  private readonly onPatch?: (change: WorkerTimelineChange) => void;
  private readonly history?: WorkerTimelineHistorySink;
  private readonly streams = new Map<string, FullStream>();
  private readonly turnOrdinals = new Map<string, number>();
  private readonly turnIdentities = new Map<string, { cliId: string; threadId: string }>();
  private readonly itemOrdinals = new Map<string, { next: number; byId: Map<string, number> }>();
  private readonly retainedSizes = new WeakMap<WorkerTimelineTurn, number>();
  private nextTurnOrdinal = 0;
  private generation = 0;
  private noticeSeq = 0;

  constructor(options: WorkerTimelineOptions) {
    this.header = {
      workerHandle: options.workerHandle,
      providerSessionId: null,
      cliId: options.cliId,
      model: options.model,
      readOnly: options.readOnly,
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      ...(options.network !== undefined ? { network: options.network } : {}),
      alive: true,
      seq: Math.max(0, options.seqBase ?? 0),
      ...(options.olderHistory ? { olderHistory: true } : {}),
    };
    this.redact = options.redact ?? ((text) => text);
    this.now = options.now ?? Date.now;
    this.onPatch = options.onPatch;
    this.history = options.history;
    this.generation = Math.max(0, options.generationBase ?? 0);
    this.nextTurnOrdinal = this.generation;
    if (options.initial) {
      this.restore(options.initial);
      if (this.history) for (const turn of this.turns) {
        const meta = this.turnMeta(turn.key);
        this.history.turn(turn, meta);
        for (const item of turn.items) this.history.item(turn, item, this.itemOrdinal(turn.key, item.id), meta);
      }
      this.releaseOlderTurns();
    }
  }

  private static settleRestored(turn: WorkerTimelineTurn): WorkerTimelineTurn {
    // A turn still running when the snapshot was taken can never finish now.
    if (turn.status === 'running') {
      turn.status = 'interrupted';
      turn.stopReason = 'interrupted';
      turn.completedAt ??= turn.startedAt;
      for (const item of turn.items) {
        if ('status' in item && item.status === 'running') item.status = 'failed';
      }
    }
    return turn;
  }

  private restore(initial: WorkerTimelineSnapshot): void {
    this.header.providerSessionId = initial.providerSessionId;
    if (initial.policy !== undefined && this.header.policy === undefined) this.header.policy = initial.policy;
    if (initial.network !== undefined && this.header.network === undefined) this.header.network = initial.network;
    for (const turn of structuredClone(initial.turns)) {
      const settled = WorkerTimeline.settleRestored(turn);
      this.turns.push(settled);
      this.generation = Math.max(this.generation, settled.generation);
      const ord = Math.max(this.nextTurnOrdinal + 1, settled.generation);
      this.nextTurnOrdinal = ord;
      this.turnOrdinals.set(settled.key, ord);
      if (this.header.providerSessionId) {
        this.turnIdentities.set(settled.key, { cliId: this.header.cliId, threadId: this.header.providerSessionId });
      }
      this.seedItemOrdinals(settled);
    }
  }

  /**
   * Puts turns read back from durable history in front of the loaded ones (they are not written
   * again). `more`: history still holds older turns than these.
   */
  hydrate(turns: readonly WorkerTimelineTurn[], more: boolean): void {
    const known = new Set(this.turns.map((turn) => turn.key));
    const older = structuredClone(turns.filter((turn) => !known.has(turn.key))).map((turn) => WorkerTimeline.settleRestored(turn));
    this.turns.unshift(...older);
    for (const turn of older) {
      this.generation = Math.max(this.generation, turn.generation);
      this.nextTurnOrdinal = Math.max(this.nextTurnOrdinal, turn.generation);
      this.seedItemOrdinals(turn);
    }
    while (this.turns.length > TIMELINE_LIMITS.maxTurns) {
      this.forgetTurn(this.turns.shift());
      more = true;
    }
    if (more) this.header.olderHistory = true;
    else delete this.header.olderHistory;
    this.releaseOlderTurns();
    this.changed(null, null);
  }

  // Only the durable journal owns the full history. Estimate string storage once per
  // settled turn, never re-encode logs on each fragment. Keep the latest pair for
  // late receipts and the activity center. Never discard a pending decision.
  private releaseOlderTurns(): void {
    if (!this.history || this.turns.length <= 2) return;
    let bytes = 0;
    for (let i = this.turns.length - 1; i >= 0; i--) {
      const turn = this.turns[i]!;
      let size = this.retainedSizes.get(turn);
      if (size === undefined) {
        let chars = turn.prompt.length + (turn.error?.length ?? 0);
        for (const item of turn.items) {
          for (const value of Object.values(item)) if (typeof value === 'string') chars += value.length;
          if (item.kind === 'file_change') for (const file of item.files) chars += file.diff.length + file.path.length;
        }
        size = chars * 2;
        if (turn.status !== 'running') this.retainedSizes.set(turn, size);
      }
      bytes += size;
      if (bytes <= TIMELINE_LIMITS.retainedBytes || i >= this.turns.length - 2) continue;
      let count = 0;
      while (count <= i && !this.turns[count]!.items.some(item => item.kind === 'approval' && item.status === 'pending')) count++;
      if (count) {
        for (const old of this.turns.splice(0, count)) this.forgetTurn(old);
        this.header.olderHistory = true;
      }
      return;
    }
  }

  private seedItemOrdinals(turn: WorkerTimelineTurn): void {
    const base = turn.itemsBefore ?? 0;
    const byId = new Map<string, number>();
    turn.items.forEach((item, index) => byId.set(item.id, base + index));
    this.itemOrdinals.set(turn.key, { next: base + turn.items.length, byId });
  }

  private forgetTurn(turn: WorkerTimelineTurn | undefined): void {
    if (!turn) return;
    this.turnOrdinals.delete(turn.key);
    this.turnIdentities.delete(turn.key);
    this.itemOrdinals.delete(turn.key);
  }

  private turnMeta(turnKey: string): WorkerTimelineTurnMeta {
    const ordinal = this.turnOrdinals.get(turnKey);
    const identity = this.turnIdentities.get(turnKey);
    return {
      ...(ordinal !== undefined ? { ordinal } : {}),
      ...(identity ? { identity } : {}),
    };
  }

  private itemOrdinal(turnKey: string, itemId: string): number | undefined {
    return this.itemOrdinals.get(turnKey)?.byId.get(itemId);
  }

  /** Commits every buffered full-text tail to durable history (e.g. before the app exits). */
  flushHistory(): void {
    for (const [key, stream] of this.streams) {
      const [turnKey, itemId, field] = key.split('\u0000') as [string, string, string];
      this.commitStream(turnKey, itemId, field, stream, false);
    }
  }

  get firstGeneration(): number | undefined { return this.turns[0]?.generation; }
  get workerHandle(): string { return this.header.workerHandle; }
  get activeTurn(): WorkerTimelineTurn | null {
    const last = this.turns.at(-1);
    return last && last.status === 'running' ? last : null;
  }

  getHeader(): WorkerTimelineHeader { return { ...this.header }; }

  hasDispatch(dispatchId: string): boolean {
    return this.turns.some((turn) => turn.dispatchId === dispatchId);
  }

  setMeta(
    meta: Partial<Pick<WorkerTimelineHeader, 'alive' | 'providerSessionId' | 'cliId' | 'model' | 'readOnly' | 'policy' | 'network'>>,
  ): void {
    Object.assign(this.header, meta);
    if (meta.policy !== undefined) this.header.readOnly = meta.policy === 'read-only';
    this.changed(null, null);
    // If a driver reports its thread id during a running turn (e.g. Claude/ACP after /clear or handoff),
    // bind that identity to the active turn immediately so its epoch follows the new thread.
    const active = this.activeTurn;
    if (active && this.header.providerSessionId && !this.turnIdentities.has(active.key)) {
      this.turnIdentities.set(active.key, { cliId: this.header.cliId, threadId: this.header.providerSessionId });
      this.history?.turn(active, this.turnMeta(active.key));
    }
  }

  beginTurn(input: {
    dispatchId: string; prompt: string; startedAt?: number; origin?: 'system';
    freshContext?: boolean; commandKind?: 'compact' | 'goal';
    attachments?: readonly WorkerTimelineAttachment[];
  }): WorkerTimelineTurn {
    const running = this.activeTurn;
    if (running) this.finishTurn(running, { status: 'interrupted', stopReason: 'superseded' });
    this.generation += 1;
    const prompt = this.redact(input.prompt);
    const turn: WorkerTimelineTurn = {
      key: `${input.dispatchId}#${this.generation}`,
      dispatchId: input.dispatchId,
      turnId: null,
      generation: this.generation,
      prompt: capHead(prompt, TIMELINE_LIMITS.prompt),
      ...(this.history && prompt.length > TIMELINE_LIMITS.prompt ? { fullText: { prompt: prompt.length } } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      ...(input.freshContext ? { freshContext: true } : {}),
      ...(input.commandKind ? { commandKind: input.commandKind } : {}),
      ...(input.attachments?.length
        ? { attachments: input.attachments.map((item) => ({ kind: item.kind, name: capHead(this.redact(item.name), 200) })) }
        : {}),
      startedAt: input.startedAt ?? this.now(),
      completedAt: null,
      status: 'running',
      stopReason: null,
      usage: null,
      error: null,
      items: [],
    };
    const ord = Math.max(this.nextTurnOrdinal + 1, this.generation);
    this.nextTurnOrdinal = ord;
    this.turnOrdinals.set(turn.key, ord);
    this.itemOrdinals.set(turn.key, { next: 0, byId: new Map() });
    if (this.header.providerSessionId) {
      this.turnIdentities.set(turn.key, { cliId: this.header.cliId, threadId: this.header.providerSessionId });
    }
    this.turns.push(turn);
    while (this.turns.length > TIMELINE_LIMITS.maxTurns) {
      this.forgetTurn(this.turns.shift());
      if (this.history) this.header.olderHistory = true;
    }
    this.releaseOlderTurns();
    this.changed(turn, null);
    if (this.history && prompt.length > TIMELINE_LIMITS.prompt) {
      this.history.text({ turnKey: turn.key, itemId: '', field: 'prompt', start: 0, offset: 0, chunks: splitChunks(prompt), truncate: true });
    }
    return turn;
  }

  apply(event: WorkerTimelineEvent): void {
    const turn = this.activeTurn;
    if (!turn) return;
    switch (event.type) {
      case 'turn_started':
        if (!turn.turnId) {
          turn.turnId = event.turnId;
          this.changed(turn, null);
        }
        return;
      case 'usage':
        turn.usage = { ...event.usage };
        this.changed(turn, null);
        return;
      case 'item':
        this.upsertItem(turn, event.item);
        return;
      case 'delta':
        this.appendDelta(turn, event);
        return;
      case 'notice': {
        const id = event.id ?? `notice-${++this.noticeSeq}`;
        this.upsertItem(turn, { id, kind: 'notice', level: event.level, text: event.text, ...(event.memory ? { memory: event.memory } : {}), completedAt: this.now() });
        return;
      }
    }
  }

  /** A notice on the turn `turnKey`, running or ended (a turn end's own receipt); false once it is gone. */
  noticeOnTurn(turnKey: string, notice: { id: string; level: 'info' | 'warning' | 'error'; text: string; memory?: WorkerTimelineMemoryNote; widget?: WorkerTimelineWidgetNote }): boolean {
    const turn = this.turns.find((entry) => entry.key === turnKey);
    if (!turn) return false;
    this.upsertItem(turn, { id: notice.id, kind: 'notice', level: notice.level, text: notice.text, ...(notice.memory ? { memory: notice.memory } : {}), ...(notice.widget ? { widget: notice.widget } : {}), completedAt: this.now() });
    return true;
  }

  /** The turn `turnKey`, if the timeline still has it. */
  turnByKey(turnKey: string): WorkerTimelineTurn | null {
    return this.turns.find((entry) => entry.key === turnKey) ?? null;
  }

  completeTurn(input: {
    turnId?: string | null;
    status: WorkerTimelineTurnStatus;
    stopReason?: string | null;
    usage?: Record<string, number> | null;
    error?: string | null;
  }): void {
    const turn = this.activeTurn;
    if (!turn) return;
    if (input.turnId && turn.turnId && input.turnId !== turn.turnId) return;
    this.finishTurn(turn, input);
  }

  /** Ends the running turn after a transport loss or stop, without a provider completion event. */
  endActiveTurn(status: 'interrupted' | 'failed', reason: string): void {
    const turn = this.activeTurn;
    if (turn) this.finishTurn(turn, { status, stopReason: status, error: reason });
  }

  upsertApproval(input: {
    approvalId: string;
    dispatchId: string;
    method: string;
    tool: string;
    input?: string;
    reason?: string | null;
    status: WorkerTimelineApprovalStatus;
    resolution?: string | null;
    presentation?: WorkerTimelineApprovalPresentation;
  }): void {
    const id = `approval:${input.approvalId}`;
    const existing = this.findItem(id);
    const turn = existing?.turn ?? this.turnForDispatch(input.dispatchId);
    if (!turn) return;
    this.upsertItem(turn, {
      id, kind: 'approval', approvalId: input.approvalId, method: input.method, tool: input.tool,
      input: input.input ?? '', reason: input.reason ?? null, status: input.status,
      resolution: input.resolution ?? null,
      ...(input.presentation && Object.keys(input.presentation).length ? { presentation: input.presentation } : {}),
      ...(input.status !== 'pending' ? { completedAt: this.now() } : {}),
    });
  }

  addSettlement(dispatchId: string, settlement: Omit<WorkerTimelineSettlementItem, 'id' | 'kind' | 'startedAt' | 'completedAt'>): void {
    const turn = this.turnForDispatch(dispatchId);
    if (!turn) return;
    const now = this.now();
    this.upsertItem(turn, {
      id: `settlement:${turn.key}:${settlement.settlement}`, kind: 'settlement', ...settlement,
      startedAt: now, completedAt: now,
    });
  }

  /** Compact read model for activity rows. Never merge it into a detail snapshot. */
  activity(): WorkerTimelineSnapshot {
    return { ...this.header, turns: this.turns.slice(-2).map(turn => {
      const items: WorkerTimelineItem[] = [];
      let events = 0, assistant = false, current = false;
      for (let i = turn.items.length - 1; i >= 0; i--) {
        const item = turn.items[i]!;
        const event = item.kind === 'command' || item.kind === 'tool_call' || item.kind === 'file_change'
          || item.kind === 'approval' || (item.kind === 'notice' && item.level === 'error');
        const reply = item.kind === 'message' && item.role === 'assistant' && (turn.status === 'running' || Boolean(item.text.trim()));
        const step = reply || item.kind === 'reasoning' || item.kind === 'plan' || (event && item.kind !== 'notice');
        const pending = item.kind === 'approval' && item.status === 'pending';
        if (!pending && !(event && events < 8) && !(reply && !assistant) && !(step && !current)) continue;
        if (event) events++;
        current ||= step;
        switch (item.kind) {
          case 'approval': items.push(pending ? structuredClone(item) : { ...item, input: item.input.slice(0, 80), presentation: undefined, reason: null }); break;
          case 'command': items.push({ ...item, command: item.command.slice(0, 128), output: '', cwd: null }); break;
          case 'tool_call': items.push({ ...item, tool: item.tool.slice(0, 128), args: '', output: '', error: null, progress: null }); break;
          case 'file_change': items.push({ ...item, files: [], activityFileCount: item.files.length }); break;
          case 'message':
            assistant = true;
            items.push({ ...item, text: turn.status === 'running' ? '' : item.text.slice(0, 512) });
            break;
          case 'notice': items.push({ ...item, memory: undefined, widget: undefined, text: item.text.slice(0, 96) }); break;
          case 'plan': items.push({ ...item, text: '', explanation: null, steps: [] }); break;
          case 'reasoning': items.push({ ...item, text: '', summary: '' }); break;
        }
      }
      return { ...turn, items: items.reverse(), attachments: undefined, prompt: turn.prompt.slice(0, 128), error: turn.error?.slice(0, 512) ?? null };
    }) };
  }

  snapshot(maxBytes = TIMELINE_LIMITS.liveBytes): WorkerTimelineSnapshot {
    return trimTimelineSnapshot({ ...this.header, turns: this.turns }, maxBytes, { durable: Boolean(this.history) });
  }

  archive(maxBytes = TIMELINE_LIMITS.archiveBytes): WorkerTimelineSnapshot {
    return trimTimelineSnapshot({ ...this.header, turns: this.turns }, maxBytes, { durable: Boolean(this.history) });
  }

  private turnForDispatch(dispatchId: string): WorkerTimelineTurn | null {
    for (let i = this.turns.length - 1; i >= 0; i -= 1) {
      if (this.turns[i]!.dispatchId === dispatchId) return this.turns[i]!;
    }
    return null;
  }

  private findItem(id: string): { turn: WorkerTimelineTurn; item: WorkerTimelineItem } | null {
    for (let t = this.turns.length - 1; t >= 0; t -= 1) {
      const turn = this.turns[t]!;
      const item = turn.items.find((entry) => entry.id === id);
      if (item) return { turn, item };
    }
    return null;
  }

  private findInTurn(turn: WorkerTimelineTurn, id: string): { turn: WorkerTimelineTurn; item: WorkerTimelineItem } | null {
    const item = turn.items.find((entry) => entry.id === id);
    return item ? { turn, item } : null;
  }

  private finishTurn(turn: WorkerTimelineTurn, input: {
    turnId?: string | null;
    status: WorkerTimelineTurnStatus;
    stopReason?: string | null;
    usage?: Record<string, number> | null;
    error?: string | null;
  }): void {
    if (turn.status !== 'running') return;
    turn.status = input.status;
    turn.turnId ??= input.turnId ?? null;
    turn.stopReason = input.stopReason ?? input.status;
    if (input.usage) turn.usage = { ...input.usage };
    turn.error = input.error ? capHead(this.redact(input.error), TIMELINE_LIMITS.text) : null;
    turn.completedAt = this.now();
    for (const item of turn.items) {
      if ('status' in item && item.status === 'running') {
        item.status = input.status === 'completed' ? 'completed' : 'failed';
        item.completedAt ??= turn.completedAt;
        this.changed(turn, item);
      }
    }
    this.finishStreams(turn.key, null);
    this.changed(turn, null);
    this.history?.settled?.(turn);
  }

  // Provider item ids are only trusted to be unique within one turn, so lookups stay turn-scoped.
  private upsertItem(turn: WorkerTimelineTurn, update: WorkerTimelineItemUpdate): void {
    let removedItem: WorkerTimelineItem | undefined;
    let found = this.findInTurn(turn, update.id);
    if (!found) {
      if (turn.items.length >= TIMELINE_LIMITS.maxItemsPerTurn) {
        removedItem = turn.items.shift();
        turn.itemsTrimmed = true;
        // History keeps every item in arrival order, so the evicted count is the first live ordinal.
        if (this.history) turn.itemsBefore = (turn.itemsBefore ?? 0) + 1;
      }
      const created = defaultItem(update.id, update.kind, this.now());
      turn.items.push(created);
      let tracker = this.itemOrdinals.get(turn.key);
      if (!tracker) {
        tracker = { next: turn.itemsBefore ?? 0, byId: new Map() };
        this.itemOrdinals.set(turn.key, tracker);
      }
      tracker.byId.set(created.id, tracker.next++);
      found = { turn, item: created };
    }
    if (found.item.kind === 'tool_call' && update.kind === 'file_change') found.item = this.toFileChange(turn, found.item);
    const { item } = found;
    if (item.kind !== update.kind) return;
    const limits = this.history ? FULL_FIELDS[item.kind] : undefined;
    for (const [key, raw] of Object.entries(update)) {
      if (key === 'id' || key === 'kind' || raw === undefined) continue;
      let value: unknown = raw;
      if (typeof value === 'string' && STRING_FIELDS.has(key)) value = this.redact(value);
      if (typeof value === 'string' && limits?.[key] !== undefined) {
        // A completion event with an empty or provider-truncated summary must not wipe fuller streamed deltas.
        if (!this.replaceFull(found.turn, item, key, value, limits[key]!)) continue;
      }
      if (key === 'files' && this.history && Array.isArray(value)) {
        (value as WorkerTimelineFileChange[]).forEach((file, index) => {
          const diff = this.redact(typeof file?.diff === 'string' ? file.diff : '');
          this.replaceFull(found.turn, item, `files.${index}.diff`, diff, TIMELINE_LIMITS.diff);
        });
      }
      (item as unknown as Record<string, unknown>)[key] = value;
    }
    this.normalize(item);
    this.changed(found.turn, item, removedItem);
    if ('status' in item && item.status !== 'running' && item.kind !== 'approval') this.finishStreams(found.turn.key, item);
  }

  /** An agent may name the files only after it opened the call; the step keeps its id and place. */
  private toFileChange(turn: WorkerTimelineTurn, call: WorkerTimelineItem): WorkerTimelineItem {
    for (const field of Object.keys(call.fullText ?? {})) {
      this.history?.text({ turnKey: turn.key, itemId: call.id, field, start: 0, offset: 0, chunks: [], truncate: true });
      this.streams.delete(streamKey(turn.key, call.id, field));
    }
    const item = defaultItem(call.id, 'file_change', call.startedAt ?? this.now());
    turn.items[turn.items.indexOf(call)] = item;
    return item;
  }

  private appendDelta(turn: WorkerTimelineTurn, event: Extract<WorkerTimelineEvent, { type: 'delta' }>): void {
    if (!event.delta) return;
    let found = this.findInTurn(turn, event.id);
    if (!found) {
      this.upsertItem(turn, { id: event.id, kind: event.kind } as WorkerTimelineItemUpdate);
      found = this.findInTurn(turn, event.id);
      if (!found) return;
    }
    const record = found.item as unknown as Record<string, unknown>;
    const current = typeof record[event.field] === 'string' ? record[event.field] as string : '';
    // Redact the joined text: a secret can straddle two streamed fragments.
    const raw = current + event.delta;
    const joined = this.redact(raw);
    record[event.field] = joined;
    const limit = this.history ? FULL_FIELDS[found.item.kind]?.[event.field] : undefined;
    if (limit !== undefined) {
      const key = streamKey(found.turn.key, found.item.id, event.field);
      const stream = this.streams.get(key);
      if (stream) {
        stream.tail = this.redact(stream.tail + event.delta);
        this.commitStream(found.turn.key, found.item.id, event.field, stream, false, FULL_COMMIT);
        this.noteFull(found.item, event.field, stream.offset + stream.tail.length);
      } else if (joined.length > limit) {
        const started: FullStream = { next: 0, offset: 0, tail: joined };
        this.streams.set(key, started);
        this.commitStream(found.turn.key, found.item.id, event.field, started, false, FULL_COMMIT);
        this.noteFull(found.item, event.field, started.offset + started.tail.length);
      }
    }
    this.normalize(found.item);
    const append = found.item.kind === 'command' && event.field === 'output' && joined === raw
      ? { previous: current, delta: event.delta } : undefined;
    this.changed(found.turn, found.item, undefined, append);
  }

  /**
   * A field set as a whole: replaces stored full text unless a fuller streamed version already exists.
   * Returns false when the incoming value is shorter than active streamed output and should be ignored.
   */
  private replaceFull(turn: WorkerTimelineTurn, item: WorkerTimelineItem, field: string, text: string, limit: number): boolean {
    const key = streamKey(turn.key, item.id, field);
    const stream = this.streams.get(key);
    if (stream && text.length < stream.offset + stream.tail.length) return false;
    if (!text && item.fullText?.[field]) return false;
    if (text.length <= limit) {
      if (item.fullText?.[field] !== undefined) {
        this.history!.text({ turnKey: turn.key, itemId: item.id, field, start: 0, offset: 0, chunks: [], truncate: true });
        this.streams.delete(key);
        const rest = { ...item.fullText };
        delete rest[field];
        if (Object.keys(rest).length) item.fullText = rest;
        else delete item.fullText;
      }
      return true;
    }
    const chunks = splitChunks(text);
    this.history!.text({ turnKey: turn.key, itemId: item.id, field, start: 0, offset: 0, chunks, truncate: true });
    this.streams.set(key, { next: chunks.length, offset: text.length, tail: '' });
    this.noteFull(item, field, text.length);
    return true;
  }

  private noteFull(item: WorkerTimelineItem, field: string, chars: number): void {
    item.fullText = { ...item.fullText, [field]: chars };
  }

  /** Writes the committed part of a stream; `keep` characters stay buffered unless the tail exceeds `threshold`. */
  private commitStream(turnKey: string, itemId: string, field: string, stream: FullStream, final: boolean, threshold = 0): void {
    if (!this.history) return;
    const keep = final || threshold === 0 ? 0 : FULL_HOLD;
    if (!final && stream.tail.length <= threshold) return;
    const commit = stream.tail.slice(0, stream.tail.length - keep);
    if (!commit && !final) return;
    const chunks = commit ? splitChunks(commit) : [];
    this.history.text({ turnKey, itemId, field, start: stream.next, offset: stream.offset, chunks, truncate: final });
    stream.next += chunks.length;
    stream.offset += commit.length;
    stream.tail = stream.tail.slice(commit.length);
  }

  /** Final runs for one item (or every item of a turn) once it stops streaming. */
  private finishStreams(turnKey: string, item: WorkerTimelineItem | null): void {
    const prefix = item ? `${turnKey}\u0000${item.id}\u0000` : `${turnKey}\u0000`;
    for (const [key, stream] of [...this.streams]) {
      if (!key.startsWith(prefix)) continue;
      const [, itemId, field] = key.split('\u0000') as [string, string, string];
      if (stream.tail) this.commitStream(turnKey, itemId, field, stream, true);
      this.streams.delete(key);
    }
  }

  /** Re-applies caps after a mutation; redaction runs on each fragment before it is stored. */
  private normalize(item: WorkerTimelineItem): void {
    switch (item.kind) {
      case 'command': {
        const capped = capTail(item.output, TIMELINE_LIMITS.output);
        item.output = capped.text;
        item.outputTruncated ||= capped.truncated;
        item.command = capHead(item.command, TIMELINE_LIMITS.args);
        break;
      }
      case 'file_change':
        if (item.error) item.error = capHead(item.error, TIMELINE_LIMITS.args);
        item.files = item.files.map((file) => {
          const raw = this.redact(file.diff ?? '');
          const stats = diffLineStats(raw, file.change);
          const diff = capHead(raw, TIMELINE_LIMITS.diff);
          return {
            ...file, path: this.redact(file.path), movePath: file.movePath ? this.redact(file.movePath) : null,
            diff, truncated: file.truncated || diff.length !== raw.length,
            added: file.added || stats.added, removed: file.removed || stats.removed,
          };
        });
        break;
      case 'tool_call':
        item.args = capHead(item.args, TIMELINE_LIMITS.args);
        item.output = capHead(item.output, TIMELINE_LIMITS.output);
        if (item.progress) item.progress = capHead(item.progress, TIMELINE_LIMITS.args);
        break;
      case 'reasoning':
        item.text = capHead(item.text, TIMELINE_LIMITS.text);
        item.summary = capHead(item.summary, TIMELINE_LIMITS.text);
        break;
      case 'message':
      case 'notice':
        item.text = capHead(item.text, TIMELINE_LIMITS.text);
        break;
      case 'plan':
        item.text = capHead(item.text, TIMELINE_LIMITS.text);
        item.steps = item.steps.slice(0, 100).map((step) => ({ ...step, step: capHead(this.redact(step.step), 1_000) }));
        break;
      case 'settlement':
        item.diff = item.diff === null ? null : capHead(item.diff, TIMELINE_LIMITS.diff);
        item.summary = capHead(item.summary, TIMELINE_LIMITS.text);
        item.findings = item.findings.slice(0, 50).map((finding) => capHead(this.redact(finding), 2_000));
        break;
      case 'approval':
        item.input = capHead(item.input, TIMELINE_LIMITS.args);
        break;
    }
  }

  private changed(turn: WorkerTimelineTurn | null, item: WorkerTimelineItem | null, removedItem?: WorkerTimelineItem, append?: CommandAppend): void {
    this.header.seq += 1;
    if (turn && turn.status !== 'running') this.retainedSizes.delete(turn);
    if (this.history) {
      if (turn) {
        const meta = this.turnMeta(turn.key);
        this.history.turn(turn, meta);
        if (item) this.history.item(turn, item, this.itemOrdinal(turn.key, item.id), meta, append);
      } else {
        this.history.meta?.({ ...this.header });
      }
    }
    this.onPatch?.({ timeline: this, turn, item, removedItem });
  }
}

const streamKey = (turnKey: string, itemId: string, field: string) => `${turnKey}\u0000${itemId}\u0000${field}`;

const COMMAND_PREVIEW_CHARS = 2048;

// One per desktop IPC context. Keep neither the timeline nor a copy of its output alive.
// Only the main window can redeem the token. Reads never flush the shared journal.
export class LiveCommandOutputs {
  private readonly tokens = new WeakMap<WorkerTimelineCommandItem, string>();
  private readonly entries = new Map<string, { item: WeakRef<WorkerTimelineCommandItem>; viewers: number }>();

  read(token: string, action: 'read' | 'open' | 'close'): string | null {
    const entry = this.entries.get(token);
    const item = entry?.item.deref();
    if (!entry || !item) {
      if (entry) this.entries.delete(token);
      return null;
    }
    if (action === 'close') {
      entry.viewers = Math.max(0, entry.viewers - 1);
      return null;
    }
    if (action === 'open') entry.viewers++;
    return item.output;
  }

  forget(item: WorkerTimelineItem): void {
    if (item.kind !== 'command') return;
    const token = this.tokens.get(item);
    if (token) this.entries.delete(token);
    this.tokens.delete(item);
  }

  project(item: WorkerTimelineItem): WorkerTimelineItem {
    if (item.kind !== 'command') return item;
    if (item.status !== 'running' || item.output.length <= COMMAND_PREVIEW_CHARS) {
      this.forget(item);
      return item;
    }
    let token = this.tokens.get(item);
    if (!token || !this.entries.has(token)) {
      if (this.entries.size >= 256) {
        for (const [key, entry] of this.entries) {
          const current = entry.item.deref();
          if (!current || current.status !== 'running') this.entries.delete(key);
        }
        // Fall back to normal full patches rather than evicting an active viewer.
        if (this.entries.size >= 256) return item;
      }
      token = randomUUID();
      this.tokens.set(item, token);
      this.entries.set(token, { item: new WeakRef(item), viewers: 0 });
    }
    const preview = this.entries.get(token)!.viewers === 0;
    let start = preview ? item.output.length - COMMAND_PREVIEW_CHARS : 0;
    if (start && /[\uDC00-\uDFFF]/.test(item.output[start]!)) start++;
    return { ...item, output: item.output.slice(start), liveOutput: { token, preview } };
  }

  clear(): void { this.entries.clear(); }
}

/**
 * Merges per-mutation changes per worker and flushes one patch per worker at most every
 * intervalMs, so streamed deltas do not flood the renderer.
 */
export class WorkerTimelinePatchCoalescer {
  private readonly pending = new Map<string, {
    timeline: WorkerTimeline;
    turns: Map<string, { turn: WorkerTimelineTurn; items: Map<string, WorkerTimelineItem>; removed?: Set<string> }>;
  }>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(
    private readonly send: (patch: WorkerTimelinePatch) => void,
    private readonly intervalMs = 40,
    private readonly outputs?: LiveCommandOutputs,
    private readonly watches?: ReadonlySet<string>,
  ) {}

  /** False when there is no detail viewer. The caller may still publish activity. */
  push(change: WorkerTimelineChange): boolean {
    if (this.disposed) return false;
    if (change.removedItem) this.outputs?.forget(change.removedItem);
    if (change.item?.kind === 'command' && change.item.status !== 'running') this.outputs?.forget(change.item);
    if (this.watches && !this.watches.has(change.timeline.workerHandle)) return false;
    let entry = this.pending.get(change.timeline.workerHandle);
    if (!entry) {
      entry = { timeline: change.timeline, turns: new Map() };
      this.pending.set(change.timeline.workerHandle, entry);
    }
    if (change.turn) {
      let turnEntry = entry.turns.get(change.turn.key);
      if (!turnEntry) {
        turnEntry = { turn: change.turn, items: new Map() };
        entry.turns.set(change.turn.key, turnEntry);
      }
      if (change.removedItem) {
        // A pending update must not resurrect an item evicted before this flush.
        turnEntry.items.delete(change.removedItem.id);
        (turnEntry.removed ??= new Set()).add(change.removedItem.id);
      }
      if (change.item) turnEntry.items.set(change.item.id, change.item);
    }
    this.timer ??= setTimeout(() => this.flush(), this.intervalMs);
    return true;
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const batches = [...this.pending.values()];
    this.pending.clear();
    for (const { timeline, turns } of batches) {
      if (this.watches && !this.watches.has(timeline.workerHandle)) continue;
      const header = timeline.getHeader();
      const firstGeneration = timeline.firstGeneration;
      const retained = [...turns.values()].filter(({ turn }) =>
        firstGeneration === undefined || turn.generation >= firstGeneration);
      const removedItems = retained.flatMap(({ turn, removed }) =>
        removed ? [{ turnKey: turn.key, ids: [...removed] }] : []);
      const patch: WorkerTimelinePatch = {
        firstGeneration,
        liveBytes: TIMELINE_LIMITS.liveBytes,
        ...(removedItems.length ? { removedItems } : {}),
        workerHandle: header.workerHandle,
        seq: header.seq,
        header,
        turns: retained.map(({ turn, items }) => {
          const { items: _all, ...turnHeader } = turn;
          return { ...structuredClone(turnHeader), items: [...items.values()].map((item) => structuredClone(this.outputs?.project(item) ?? item)) };
        }),
      };
      try {
        this.send(patch);
      } catch (error) {
        console.warn('[orchestration] worker timeline patch failed:', error);
      }
    }
  }

  clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.pending.clear();
  }

  dispose(): void {
    this.clear();
    this.disposed = true;
  }
}
