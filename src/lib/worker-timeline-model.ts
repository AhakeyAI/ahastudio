// Pure helpers for the Agent session timeline: patch merging, step grouping, and formatting.
import type {
  AgentSessionInfo,
  WorkerTimelineFileChange,
  WorkerTimelineItem,
  WorkerTimelinePatch,
  WorkerTimelineSnapshot,
  WorkerTimelineTurn,
} from '../types';

// Keep only IDs for locally evicted items. Explicit host removals end an ID's lifetime.
const originalOrder = new WeakMap<WorkerTimelineItem[], readonly string[]>();
// Remember only the bytes saved, so pressure subsides when old turns leave the window.
const promptSavings = new WeakMap<WorkerTimelineTurn, number>();

/** Merges a coalesced patch (full item states) into a snapshot; stale or foreign patches are ignored. */
export function applyWorkerTimelinePatch(
  snapshot: WorkerTimelineSnapshot | null,
  patch: WorkerTimelinePatch,
): WorkerTimelineSnapshot {
  if (snapshot && snapshot.workerHandle !== patch.workerHandle) return snapshot;
  if (snapshot && patch.seq <= snapshot.seq) return snapshot;
  const first = patch.firstGeneration;
  const previous = snapshot?.turns ?? [];
  const evict = first !== undefined && previous.length > 0 && previous[0]!.generation < first;
  if (!evict && !patch.turns.length && !patch.liveBytes) return { ...patch.header, turns: previous };
  const turns = evict ? previous.filter(turn => turn.generation >= first) : [...previous];
  const byKey = patch.turns.length > 1 ? new Map(turns.map((turn, i) => [turn.key, i])) : null;
  let needsSort = false;
  for (const patchTurn of patch.turns) {
    const last = turns.at(-1);
    const index = last?.key === patchTurn.key ? turns.length - 1
      : byKey ? byKey.get(patchTurn.key) ?? -1 : turns.findIndex(turn => turn.key === patchTurn.key);
    if (index < 0) {
      if (last && compareTurns(last, patchTurn) > 0) needsSort = true;
      byKey?.set(patchTurn.key, turns.length);
      turns.push({ ...patchTurn, items: [...patchTurn.items] });
      continue;
    }
    const current = turns[index]!;
    if (compareTurns(current, patchTurn) !== 0) needsSort = true;
    const removed = patch.removedItems?.find((entry) => entry.turnKey === current.key);
    const ids = removed && new Set(removed.ids);
    if (!ids && !patchTurn.items.length) {
      turns[index] = { ...current, ...patchTurn, items: current.items };
      continue;
    }
    const items = ids ? current.items.filter((item) => !ids.has(item.id)) : [...current.items];
    // Streaming usually replaces the tail. Build a lookup only for larger batches.
    const byId = patchTurn.items.length > 4 ? new Map(items.map((item, i) => [item.id, i])) : null;
    const previousOrder = originalOrder.get(current.items);
    let order = previousOrder && ids ? previousOrder.filter(id => !ids.has(id)) : previousOrder;
    let positions: Map<string, number> | undefined;
    let restoreOrder = false;
    for (const item of patchTurn.items) {
      const at = items.at(-1)?.id === item.id ? items.length - 1
        : byId ? byId.get(item.id) ?? -1 : items.findIndex(entry => entry.id === item.id);
      if (at >= 0) {
        items[at] = item;
        continue;
      }
      byId?.set(item.id, items.length);
      items.push(item);
      if (!order) continue;
      positions ??= new Map(order.map((id, index) => [id, index]));
      if (positions.has(item.id)) restoreOrder = true;
      else positions.set(item.id, positions.size);
    }
    if (positions && restoreOrder) {
      const ranks = positions;
      items.sort((a, b) => ranks.get(a.id)! - ranks.get(b.id)!);
    }
    if (positions) order = [...positions.keys()];
    if (order && order.length > items.length) originalOrder.set(items, order);
    const { items: _patchItems, ...header } = patchTurn;
    turns[index] = { ...current, ...header, items };
  }
  if (needsSort) turns.sort(compareTurns);
  const next = { ...patch.header, turns };
  if (patch.liveBytes) trimLiveHistory(next, patch.liveBytes);
  // Metadata may also change the byte budget. Reuse the array only after checking retention.
  if (!patch.turns.length && turns.length === previous.length && turns.every((turn, i) => turn === previous[i])) {
    next.turns = previous;
  }
  return next;
}

function compareTurns(a: WorkerTimelineTurn, b: WorkerTimelineTurn): number {
  return a.generation - b.generation || a.startedAt - b.startedAt;
}

// Patch objects are immutable. Count only changed payloads, never re-encode the whole history.
const sizes = new WeakMap<object, number>();
const encoder = new TextEncoder();
function bytes(value: object): number {
  const cached = sizes.get(value);
  if (cached !== undefined) return cached;
  const size = encoder.encode(JSON.stringify(value)).length;
  sizes.set(value, size);
  return size;
}

function turnBytes(turn: WorkerTimelineTurn): number {
  const cached = sizes.get(turn);
  if (cached !== undefined) return cached;
  const size = bytes({ ...turn, items: [] }) +
    turn.items.reduce((sum, item, index) => sum + bytes(item) + (index ? 1 : 0), 0);
  sizes.set(turn, size);
  return size;
}

/** Bound the race between subscribing and obtaining the authoritative snapshot.
 * If a dropped change is newer than the read, request a fresh base before publishing. */
export function createTimelineReplay() {
  let patches: WorkerTimelinePatch[] = [];
  let size = 0, dropped = -1;
  return {
    push(patch: WorkerTimelinePatch) {
      size += bytes({ ...patch, turns: [] });
      for (const turn of patch.turns) size += turnBytes(turn);
      if (patches.length >= 128 || size > 4 * 1024 * 1024) {
        dropped = Math.max(dropped, patch.seq, ...patches.map(p => p.seq));
        patches = [];
        size = 0;
      } else patches.push(patch);
    },
    take(seq: number): WorkerTimelinePatch[] | null {
      const result = seq >= dropped ? patches : null;
      patches = [];
      dropped = -1;
      size = 0;
      return result;
    },
  };
}

/** Shares the immutable item/turn size cache with patch trimming. */
export function timelineBytes(snapshot: WorkerTimelineSnapshot): number {
  const cached = sizes.get(snapshot);
  if (cached !== undefined) return cached;
  const size = bytes({ ...snapshot, turns: [] }) +
    snapshot.turns.reduce((sum, turn, i) => sum + turnBytes(turn) + (i ? 1 : 0), 0);
  sizes.set(snapshot, size);
  return size;
}

// Mirror the host's prompt cap once under pressure, including subsequent full turn headers.
// Only the new snapshot is mutable. Live work and the latest result may exceed the soft budget.
function trimLiveHistory(snapshot: WorkerTimelineSnapshot, budget: number): void {
  const { turns } = snapshot;
  let excess = bytes({ ...snapshot, turns: [] }) - budget;
  let saved = 0;
  for (const [i, turn] of turns.entries()) {
    excess += turnBytes(turn) + (i ? 1 : 0);
    saved += promptSavings.get(turn) ?? 0;
  }
  if (excess + saved <= 0) return;
  const limit = 2 * 1024;
  for (const [i, turn] of turns.entries()) {
    if (turn.prompt.length <= limit || promptSavings.has(turn)) continue;
    const prompt = turn.prompt.slice(0, limit) + '\n…[truncated]';
    if (prompt === turn.prompt) continue;
    const shortened = { ...turn, prompt };
    const delta = turnBytes(turn) - turnBytes(shortened);
    promptSavings.set(shortened, delta);
    turns[i] = shortened;
    excess -= delta;
  }
  for (let i = 0; i < turns.length && excess > 0; i++) {
    const turn = turns[i]!;
    const newest = i === turns.length - 1;
    // Reserve the new flag and the last item's missing comma before choosing what to drop.
    let remaining = excess + (turn.itemsTrimmed ? 0 : ',"itemsTrimmed":true'.length);
    const items = turn.items.filter((item, index) => {
      if (remaining <= 0 || itemRunning(item)) return true;
      if (newest && (index === turn.items.length - 1 || item.kind === 'settlement')) return true;
      remaining -= bytes(item) + (index < turn.items.length - 1 ? 1 : 0);
      return false;
    });
    if (items.length === turn.items.length) continue;
    originalOrder.set(items, originalOrder.get(turn.items) ?? turn.items.map(item => item.id));
    const trimmed = { ...turn, items, itemsTrimmed: true };
    if (promptSavings.has(turn)) promptSavings.set(trimmed, promptSavings.get(turn)!);
    turns[i] = trimmed;
    excess -= turnBytes(turn) - turnBytes(trimmed);
  }
  // Account for large headers even after all removable items are gone.
  for (let i = 0; i < turns.length - 1 && excess > 0;) {
    const turn = turns[i]!;
    if (turn.items.length) {
      i++;
      continue;
    }
    excess -= turnBytes(turn) + 1;
    turns.splice(i, 1);
  }
}

export type TimelineBlock =
  | { type: 'item'; item: WorkerTimelineItem }
  | {
      type: 'group';
      id: string;
      items: WorkerTimelineItem[];
      running: boolean;
      durationMs: number | null;
    };

function itemRunning(item: WorkerTimelineItem): boolean {
  if (item.kind === 'approval') return item.status === 'pending';
  return 'status' in item && item.status === 'running';
}

/** True while some step of the turn is visibly in progress, so no separate "working" line is needed. */
export function turnHasLiveItem(turn: Pick<WorkerTimelineTurn, 'items'>): boolean {
  return turn.items.some(itemRunning);
}

/** Factory turn footer time: `just now`, `5m ago`, `2h ago`, `3d ago`; empty for missing timestamps. */
export function formatRelativeTime(timestamp: number | null | undefined, now: number): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '';
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  if (days < 365) return `${Math.min(11, Math.floor(days / 30))}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}

export function formatSeconds(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Compact duration for row trailers and live timers: 1.2s, 42s, 3m 05s, 1h 02m. */
export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  const clamped = Math.max(0, ms);
  if (clamped < 10_000) return `${(clamped / 1000).toFixed(1)}s`;
  const seconds = Math.floor(clamped / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** Whole-second elapsed time for a ticking timer, so the text only changes once per second. */
export function formatElapsed(startedAt: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return formatDuration(seconds * 1000);
}

export interface DispatchPromptParts {
  /** The task text a person would recognize as "what was asked". */
  body: string;
  /** Orchestration header and protocol lines wrapped around the body; null for plain prompts. */
  system: string | null;
  followUp: boolean;
}

const PREAMBLE_HEAD_RE = /^\[(?:Worker|ORCHESTRATION)\b[^\]]*\]\s*$/;
const PREAMBLE_META_RE = /^(?:Workspace|Branch|Full Brief File): |^Read full context file first\.$/;
// Matched against the exact protocol lines, so a task that merely starts a bullet the same way stays whole.
const PREAMBLE_TAIL_RE =
  /^(?:- Need clarification or blocked\? Call MCP tool |- When finished or blocked, call MCP tool |- Board: mention only the member who must act next |- Never write `\[done\]` in posts or summaries; |- Read-only sandbox: |- Read-only task \(no sandbox enforcement on this terminal\): |- Verify key task assumptions against the codebase; |- For substantial or multi-file changes with non-obvious tradeoffs, |- Parallel writable siblings are active: |- If you are stuck looping on the same blocker |- Before editing, spend ~30 seconds checking |- For a medium or large change, first post a 3-line plan |- Stay inside your own files\. |- If the same error survives 2 attempts |- In `report_done`, put anything you are unsure about |- Do not run `git commit`; |- Sub-tasks permitted: use MCP tools |Use MCP ask_coordinator or report_done\.$|Dispatch Capability: |Use \S+ orchestration worker-done with --capability )/;
const SPEC_OPEN_RE = /^=== (?:TASK SPECIFICATION|FOLLOW-UP INSTRUCTIONS) ===$/;
const SPEC_CLOSE_RE = /^=== END (?:TASK SPECIFICATION|FOLLOW-UP INSTRUCTIONS) ===$/;

// The header line electron/orchestration/coordinator-prompt.ts puts on a session wake-up.
const SYSTEM_WAKE_HEAD_RE = /^\[AhaStudio system wake-up\b[^\]]*\]$/;

/** Splits a system wake-up prompt into the messages it carries and the header meant for the agent. */
export function splitSystemWake(prompt: string): { body: string; header: string | null } {
  const text = prompt.replace(/\r\n?/g, '\n');
  const newline = text.indexOf('\n');
  const head = newline < 0 ? text : text.slice(0, newline);
  const body = newline < 0 ? '' : text.slice(newline + 1).trim();
  if (!SYSTEM_WAKE_HEAD_RE.test(head.trim()) || !body) return { body: text.trim(), header: null };
  return { body, header: head.trim() };
}

/**
 * Separates a dispatch prompt into the task itself and the orchestration wrapper built by
 * electron/orchestration/worker-dispatch-preamble.ts. Anything unrecognized stays in the body.
 */
export function splitDispatchPrompt(prompt: string): DispatchPromptParts {
  const text = prompt.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const plain: DispatchPromptParts = { body: text.trim(), system: null, followUp: false };
  if (!PREAMBLE_HEAD_RE.test(lines[0] ?? '')) return plain;
  const followUp = /follow-up/i.test(lines[0]!);
  const joinSystem = (parts: string[]) => parts.join('\n').replace(/\n{3,}/g, '\n\n').trim();

  const open = lines.findIndex((line) => SPEC_OPEN_RE.test(line));
  if (open >= 0) {
    let close = lines.length - 1;
    while (close > open && !SPEC_CLOSE_RE.test(lines[close]!)) close -= 1;
    const body = close > open ? lines.slice(open + 1, close).join('\n').trim() : '';
    if (!body) return plain;
    return { body, system: joinSystem([...lines.slice(0, open), '', ...lines.slice(close + 1)]), followUp };
  }

  let start = 1;
  while (start < lines.length && PREAMBLE_META_RE.test(lines[start]!)) start += 1;
  let end = lines.length;
  while (end > start && (!lines[end - 1]!.trim() || PREAMBLE_TAIL_RE.test(lines[end - 1]!))) end -= 1;
  const body = lines.slice(start, end).join('\n').trim();
  if (!body) return plain;
  return { body, system: joinSystem([...lines.slice(0, start), '', ...lines.slice(end)]), followUp };
}

const SHELL_NAMES = new Set(['bash', 'zsh', 'sh', 'dash', 'pwsh', 'powershell']);

/** Shows `bash -lc "npm test"` as `npm test`; commands that are not a shell wrapper are returned as is. */
export function unwrapShellCommand(command: string): string {
  const trimmed = command.trim();
  const match = /^("[^"]+"|\S+)\s+(?:-[\w-]+\s+)*?-(?:c|lc|command)\s+([\s\S]+)$/i.exec(trimmed);
  if (!match) return trimmed;
  const exe = match[1]!.replace(/^"|"$/g, '').split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, '');
  if (!SHELL_NAMES.has(exe)) return trimmed;
  let inner = match[2]!.trim();
  const quote = inner[0];
  if ((quote === '"' || quote === "'") && inner.length > 1 && inner.endsWith(quote)) {
    inner = inner.slice(1, -1);
    // Inside double quotes the shell reads \" \\ \$ \` as the bare character.
    if (quote === '"') inner = inner.replace(/\\(["\\$`])/g, '$1');
  }
  return inner.trim() || trimmed;
}

/** The step a running group is currently on, used for its live header label. */
export function liveGroupItem(block: Extract<TimelineBlock, { type: 'group' }>): WorkerTimelineItem {
  for (let i = block.items.length - 1; i >= 0; i -= 1) {
    if (itemRunning(block.items[i]!)) return block.items[i]!;
  }
  return block.items[block.items.length - 1]!;
}

export function groupSummary(block: Extract<TimelineBlock, { type: 'group' }>): string {
  const steps = `已执行 ${block.items.length} 步`;
  if (block.running) return `${steps} · 进行中`;
  return block.durationMs !== null ? `${steps} · 耗时 ${formatSeconds(block.durationMs)}` : steps;
}

export function fileChangeTotals(files: readonly WorkerTimelineFileChange[]): { added: number; removed: number } {
  return files.reduce((sum, file) => ({ added: sum.added + file.added, removed: sum.removed + file.removed }), {
    added: 0,
    removed: 0,
  });
}

export function formatTokenCount(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

/** Sums per-turn token usage across the session. */
/**
 * Whether the current Codex thread holds a turn: turns before the last `/clear` belong to a thread
 * that is no longer used, and a turn that never reached Codex (failed with no turn id) does not count.
 */
export function currentThreadHasTurns(turns: readonly WorkerTimelineTurn[]): boolean {
  let start = 0;
  turns.forEach((turn, index) => {
    if (turn.freshContext) start = index;
  });
  return turns.slice(start).some((turn) => turn.turnId !== null || turn.status !== 'failed');
}

export function totalTokenUsage(snapshot: WorkerTimelineSnapshot | null): { input: number; output: number; total: number } | null {
  if (!snapshot) return null;
  let input = 0;
  let output = 0;
  let total = 0;
  let seen = false;
  for (const turn of snapshot.turns) {
    if (!turn.usage) continue;
    seen = true;
    input += turn.usage.inputTokens ?? 0;
    output += turn.usage.outputTokens ?? 0;
    total += turn.usage.totalTokens ?? (turn.usage.inputTokens ?? 0) + (turn.usage.outputTokens ?? 0);
  }
  return seen ? { input, output, total } : null;
}

export function activeTimelineTurn(snapshot: WorkerTimelineSnapshot | null): WorkerTimelineTurn | null {
  const last = snapshot?.turns.at(-1);
  return last && last.status === 'running' ? last : null;
}

export type PlanItem = Extract<WorkerTimelineItem, { kind: 'plan' }>;

/**
 * The checklist docked above the composer: the latest step plan of the newest turn, while that turn
 * runs or some step is unfinished. An older turn's plan never lingers once a new turn starts.
 */
export function activePlan(snapshot: WorkerTimelineSnapshot | null): PlanItem | null {
  const turn = snapshot?.turns.at(-1);
  if (!turn) return null;
  for (let i = turn.items.length - 1; i >= 0; i -= 1) {
    const item = turn.items[i]!;
    if (item.kind !== 'plan' || item.steps.length === 0) continue;
    return turn.status === 'running' || item.steps.some((step) => step.status !== 'completed') ? item : null;
  }
  return null;
}

type ApprovalItem = Extract<WorkerTimelineItem, { kind: 'approval' }>;
const approvalsByItems = new WeakMap<WorkerTimelineItem[], ApprovalItem[]>();

export function pendingApprovals(snapshot: WorkerTimelineSnapshot | null): ApprovalItem[] {
  const pending: ApprovalItem[] = [];
  for (const { items } of snapshot?.turns ?? []) {
    let approvals = approvalsByItems.get(items);
    if (!approvals) {
      approvals = items.filter((item): item is ApprovalItem => item.kind === 'approval' && item.status === 'pending');
      approvalsByItems.set(items, approvals);
    }
    if (approvals.length) pending.push(...approvals);
  }
  return pending;
}

export type DiffLineKind = 'add' | 'del' | 'hunk' | 'meta' | 'ctx';

export function classifyDiffLines(diff: string): Array<{ kind: DiffLineKind; text: string }> {
  return diff.split('\n').map((text) => {
    if (text.startsWith('@@')) return { kind: 'hunk', text };
    if (text.startsWith('+++') || text.startsWith('---') || text.startsWith('diff --git') || text.startsWith('index ')) {
      return { kind: 'meta', text };
    }
    if (text.startsWith('+')) return { kind: 'add', text };
    if (text.startsWith('-')) return { kind: 'del', text };
    return { kind: 'ctx', text };
  });
}

const PLAIN_FENCES = new Set(['text', 'txt', 'plain', 'plaintext', 'console', 'output']);

/** Language id from a fence info string (` ```ts title=x `), or null when there is nothing to highlight. */
export function fenceLanguage(info: string | null | undefined): string | null {
  const lang = info?.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
  if (!/^[a-z0-9+#._-]{1,32}$/.test(lang)) return null;
  return PLAIN_FENCES.has(lang) ? null : lang;
}

/** Splits a multi-file `git diff` into one unified diff per file; headerless input stays whole. */
export function splitDiffByFile(diff: string): Array<{ path: string; diff: string }> {
  const lines = diff.replace(/\r\n/g, '\n').split('\n');
  const files: Array<{ path: string; lines: string[] }> = [];
  for (const line of lines) {
    const header = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (header || files.length === 0) files.push({ path: header?.[2] ?? '', lines: [] });
    const current = files.at(-1)!;
    const renamed = /^\+\+\+ b\/(.+)$/.exec(line);
    if (renamed && current.lines.every((prev) => !prev.startsWith('@@'))) current.path = renamed[1]!;
    current.lines.push(line);
  }
  return files
    .map((file) => ({ path: file.path, diff: file.lines.join('\n') }))
    .filter((file) => file.diff.trim());
}

/** Whether the scroll position counts as "at the bottom" for stick-to-bottom behavior. */
export function isNearBottom(el: { scrollTop: number; scrollHeight: number; clientHeight: number }, threshold = 48): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

export const STANDALONE_SESSION_STATUS_LABELS: Record<AgentSessionInfo['status'], string> = {
  starting: '启动中',
  idle: '就绪',
  running: '工作中',
  suspended: '待恢复',
  closed: '已结束',
  failed: '失败',
};

/** Task events delimit remote turns. Timeline snapshots can still describe the previous turn. */
export function deriveSessionStageBadge(opts: {
  infoStatus?: AgentSessionInfo['status'];
  remote?: import('./stage-window-store').StageWindow['remote'];
  hasOpenApproval?: boolean;
  hasOpenQuestion?: boolean;
}) {
  const { remote } = opts;
  if (remote) {
    if (remote.availability === 'revoked') return { stageLabel: '授权已撤销', stageTone: 'failed' };
    if (remote.availability === 'waiting') return { stageLabel: '等待重连', stageTone: 'waiting_input' };
    if (remote.stopping && remote.status !== 'stop-unconfirmed') return { stageLabel: '停止中', stageTone: 'awaiting_review' };
    if (remote.tooLarge) return { stageLabel: '成果超出 32 MiB', stageTone: 'failed' };
    if (remote.pending) return { stageLabel: '成果待回传', stageTone: 'awaiting_review' };
    if (remote.offline) return { stageLabel: '等待重连', stageTone: 'waiting_input' };
    switch (remote.status) {
      case 'received': return { stageLabel: '启动中', stageTone: 'starting' };
      case 'running':
        if (remote.attention === 'approval' || opts.hasOpenApproval) return { stageLabel: '等待确认', stageTone: 'waiting_permission' };
        if (remote.attention === 'question' || opts.hasOpenQuestion) return { stageLabel: '等待答复', stageTone: 'waiting_input' };
        return { stageLabel: '工作中', stageTone: 'working' };
      case 'snapshot-ready': return { stageLabel: '待命', stageTone: 'done' };
      case 'stop-unconfirmed': return { stageLabel: '退出待确认', stageTone: 'awaiting_review' };
      case 'stopped': return { stageLabel: '已停止', stageTone: 'dormant' };
      case 'released': return { stageLabel: '已释放', stageTone: 'dormant' };
      case 'failed': return { stageLabel: '失败', stageTone: 'failed' };
      case 'rejected': return { stageLabel: '已拒绝', stageTone: 'failed' };
      case 'reconcile': return { stageLabel: '待核对', stageTone: 'awaiting_review' };
      default: return { stageLabel: '连接中', stageTone: 'starting' };
    }
  }
  return {
    stageTone: opts.infoStatus === 'running' ? 'working' : opts.infoStatus === 'failed' ? 'failed' : undefined,
    stageLabel: opts.infoStatus ? STANDALONE_SESSION_STATUS_LABELS[opts.infoStatus] : '已结束',
  };
}
