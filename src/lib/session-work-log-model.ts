// Adapted from Orca (https://github.com/stablyai/orca),
// native-chat-tool-icon.ts, native-chat-tool-run-sentence.ts, native-chat-tool-line-label.ts,
// native-chat-tool-run-outcome.ts, native-chat-tool-summary.ts, and code-fence-language-label.ts.
// Copyright (c) 2026 Lovecast Inc. — MIT License. See THIRD_PARTY_NOTICES.md.

import type { WorkerTimelineFileChange, WorkerTimelineItem } from '../types';
import { countDiffStats, parseUnifiedDiff } from './git-panel-model';
import { unwrapShellCommand, type TimelineBlock } from './worker-timeline-model';

export type WorkCategory =
  | 'reasoning'
  | 'read'
  | 'search'
  | 'listFiles'
  | 'command'
  | 'fileChange'
  | 'webSearch'
  | 'mcpToolCall'
  | 'memory'
  | 'widget'
  | 'subAgentActivity'
  | 'todoList'
  | 'other';

export type WorkIconName =
  | 'brain'
  | 'eye'
  | 'search'
  | 'folder'
  | 'square-terminal'
  | 'pencil'
  | 'globe'
  | 'plug'
  | 'bot'
  | 'list-checks'
  | 'layout-dashboard'
  | 'wrench';

export const WORK_ICON_BY_CATEGORY: Record<WorkCategory, WorkIconName> = {
  reasoning: 'brain',
  read: 'eye',
  search: 'search',
  listFiles: 'folder',
  command: 'square-terminal',
  fileChange: 'pencil',
  webSearch: 'globe',
  mcpToolCall: 'plug',
  memory: 'brain',
  widget: 'layout-dashboard',
  subAgentActivity: 'bot',
  todoList: 'list-checks',
  other: 'wrench',
};

const MEMORY_TOOL_VERBS = new Map<string, [done: string, live: string]>([
  ['memoryread', ['Read memory', 'Reading memory']],
  ['memoryremember', ['Saved to memory', 'Saving to memory']],
  ['memoryforget', ['Removed from memory', 'Removing from memory']],
]);
const WIDGET_TOOL_VERBS = new Map<string, [done: string, live: string, failed: string]>([
  ['widgetmake', ['Made a widget', 'Making a widget', 'Tried to make a widget']],
  ['widgetedit', ['Edited the widget', 'Editing the widget', 'Tried to edit the widget']],
  ['widgetread', ['Read the widget', 'Reading the widget', 'Tried to read the widget']],
  ['widgetstate', ['Updated the widget', 'Updating the widget', 'Tried to update the widget']],
  ['widgetrun', ['Checked the widget', 'Checking the widget', 'Tried to check the widget']],
]);
// Mirrors parseAhaMcpToolName in electron/orchestration/headless-workers.ts: ACP agents (Antigravity, Grok)
// name the Aha server as `aha_orchestration` and join it with `__`, `/`, `.` or `:`.
const AHA_TOOL_PREFIX_RE = /^(?:mcp__(?:aha_orchestration|aha)__|mcp_(?:aha_orchestration|aha)_|(?:aha_orchestration|aha)(?:__|\/|\.|\s*:\s*))/;
export const memoryToolKey = (tool: string) => tool.trim().toLowerCase().replace(AHA_TOOL_PREFIX_RE, '');

/** How often the model itself read and wrote memory in these items. */
export function memoryToolUse(items: readonly WorkerTimelineItem[]): { reads: number; writes: number } {
  let reads = 0;
  let writes = 0;
  for (const item of items) {
    if (item.kind !== 'tool_call') continue;
    const key = memoryToolKey(item.tool);
    if (key === 'memoryread') reads += 1;
    else if (MEMORY_TOOL_VERBS.has(key)) writes += 1;
  }
  return { reads, writes };
}

const READ_TOOLS = new Set(['read', 'read_file', 'view_file', 'cat', 'open_file']);
const SEARCH_TOOLS = new Set([
  'search',
  'grep',
  'glob',
  'grep_search',
  'find_by_name',
  'ripgrep',
  'find_files',
]);
const LIST_TOOLS = new Set(['list', 'ls', 'list_dir', 'list_files', 'list_directory']);
const EDIT_TOOLS = new Set([
  'edit',
  'write',
  'edit_file',
  'write_file',
  'create_file',
  'delete_file',
  'apply_patch',
  'str_replace',
  'str_replace_editor',
  'search_replace',
  'patch',
  'diff',
  'multi_edit',
  'multiedit',
  'create',
  'delete',
  'notebook_edit',
  'notebookedit',
  'str_replace_based_edit_tool',
]);
// Anthropic text-editor tools multiplex `view` (a read) with edit commands.
const EDITOR_VIEW_TOOLS = new Set(['str_replace_editor', 'str_replace_based_edit_tool']);
const WEB_TOOLS = new Set(['web_search', 'websearch', 'web search', 'webfetch', 'web_fetch', 'fetch_url']);
const AGENT_TOOLS = new Set(['task', 'agent', 'subagent', 'spawn_agent', 'delegate_task']);
const PLAN_TOOLS = new Set(['todowrite', 'todo_write', 'update_plan']);
const COMMAND_TOOLS = new Set(['exec', 'bash', 'shell', 'local_shell', 'run_command', 'terminal']);

const SHELL_CHAIN_RE = /[|;&><`\n]/;
const SIMPLE_READ_CMD_RE = /^(?:cat|head|tail|nl|bat|get-content|gc|type|sed)\b/i;
const SIMPLE_SEARCH_CMD_RE = /^(?:rg|grep|egrep|fgrep|ack|ag|findstr|select-string|sls|git\s+grep)\b/i;
const SIMPLE_LIST_CMD_RE = /^(?:ls|dir|tree|get-childitem|gci|find)\b/i;
// `find` actions that delete, run, or write files make it a real command, not a listing.
const FIND_MUTATING_FLAG_RE = /(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)(?=\s|$)/;

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim())?.trim() ?? '';
}

function collapsePreview(text: string, max = 96): string {
  const one = text.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1)}…`;
}

/** Try to parse a JSON object from tool arguments; returns null for plain strings. */
export function parseToolArgsObject(args: string): Record<string, unknown> | null {
  const trimmed = args.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const TITLED_READ_ARG_KEYS = new Set(['Path', 'StartLine', 'EndLine']);

/**
 * Antigravity reports a file read under its display title (`File /C:/repo/a.ts`), never a tool name.
 * Any argument beyond a path and line range keeps the call out, so a write can never pass as a read.
 */
function isTitledFileRead(tool: string, args: string): boolean {
  if (!/^File\s+\S/.test(tool)) return false;
  const obj = parseToolArgsObject(args);
  return typeof obj?.Path === 'string' && Object.keys(obj).every((key) => TITLED_READ_ARG_KEYS.has(key));
}

/** What a saved Antigravity write starts with; its arguments may be cut before they parse. */
const TITLED_WRITE_ARGS_RE = /^\{\s*"(?:Content"\s*:\s*"|Edits"\s*:\s*\[|Path"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*"Replacement"\s*:\s*")/;

/**
 * Timelines saved before the driver read Antigravity's diffs hold its writes as `File <path>` calls:
 * a whole file (`Content`), one replacement, or several (`Edits`).
 */
function titledFileWrite(tool: string, args: string): { path: string; whole: boolean } | null {
  const title = /^File\s+(\S.*)$/.exec(tool.trim())?.[1];
  if (!title) return null;
  const obj = parseToolArgsObject(args);
  const whole = obj ? typeof obj.Content === 'string' : /^\{\s*"Content"/.test(args);
  const writes = obj
    ? typeof obj.Path === 'string' && (whole || Array.isArray(obj.Edits) || (typeof obj.Target === 'string' && typeof obj.Replacement === 'string'))
    : TITLED_WRITE_ARGS_RE.test(args);
  if (!writes) return null;
  return { path: obj ? (obj.Path as string) : title.replace(/^\/(?=[A-Za-z]:\/)/, ''), whole };
}

/** The file an edit's arguments name, also when they were cut before they parse. A quote inside a value is escaped, so only a key matches. */
function editArgsPath(args: string): string | null {
  const raw = /"(?:file_path|filePath|path)"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(args)?.[1];
  return raw ? JSON.parse(raw) as string : null;
}

/** Whether an edit can only be shown once its full arguments are read from history. */
export function fileEditNeedsFullArgs(item: WorkerTimelineItem): boolean {
  return item.kind === 'tool_call' && Boolean(item.fullText?.args) && parseToolArgsObject(item.args) === null
    && classifyWorkItem(item) === 'fileChange';
}

function classifyShellCommand(command: string): WorkCategory {
  const unwrapped = unwrapShellCommand(command);
  // Antigravity reports MCP calls as `execute` steps that carry only this title.
  if (/^MCP Tool \S+$/.test(unwrapped)) return 'mcpToolCall';
  if (!unwrapped || SHELL_CHAIN_RE.test(unwrapped)) return 'command';
  if (SIMPLE_SEARCH_CMD_RE.test(unwrapped)) return 'search';
  if (SIMPLE_LIST_CMD_RE.test(unwrapped)) {
    return /^find\b/i.test(unwrapped) && FIND_MUTATING_FLAG_RE.test(unwrapped) ? 'command' : 'listFiles';
  }
  if (SIMPLE_READ_CMD_RE.test(unwrapped) && extractReadCommandFilePath(unwrapped) !== null) {
    return 'read';
  }
  return 'command';
}

function stripQuotes(token: string): string {
  if (token.length >= 2 && ((token[0] === '"' && token.at(-1) === '"') || (token[0] === "'" && token.at(-1) === "'"))) {
    return token.slice(1, -1);
  }
  return token;
}

function tokenizeSimpleShell(command: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"\\]|\\.)*"|'[^']*'|[^\s]+/g;
  for (const match of command.matchAll(pattern)) {
    tokens.push(match[0]);
  }
  return tokens;
}

function readFlagTakesValue(cmd: string, flag: string): boolean {
  switch (cmd) {
    case 'head':
    case 'tail':
      return /^-(?:n|c|-?lines|-?bytes)$/i.test(flag);
    case 'get-content':
    case 'gc':
      return /^-(?:totalcount|head|tail|first|last|encoding|readcount|delimiter)$/i.test(flag);
    case 'bat':
      return /^-(?:r|-?line-range|l|-?language|-?theme)$/i.test(flag);
    case 'nl':
      return /^-(?:b|w|s|v|i)$/i.test(flag);
    default:
      // `cat -n` / `cat -b` and `type` take no separate value arguments.
      return false;
  }
}

function looksLikeSingleFileTarget(target: string): boolean {
  if (!target || target === '-' || target.startsWith('$') || /[*?]/.test(target)) return false;
  return /[\\/]/.test(target) || /\.[a-z0-9]{1,10}$/i.test(target);
}

/** Extract a single file path from simple read commands like `cat -n src/a.ts`, `sed -n '1,80p' src/a.ts`, or `Get-Content src/a.ts`. */
export function extractReadCommandFilePath(unwrappedCommand: string): string | null {
  if (!unwrappedCommand || SHELL_CHAIN_RE.test(unwrappedCommand)) return null;
  if (!SIMPLE_READ_CMD_RE.test(unwrappedCommand)) return null;
  const tokens = tokenizeSimpleShell(unwrappedCommand);
  if (tokens.length < 2) return null;
  const cmd = stripQuotes(tokens[0]!).toLowerCase();

  // Strictly match read-only `sed -n '<range>p' <file>` without in-place or multi-script flags.
  if (cmd === 'sed') {
    let hasQuiet = false;
    const positional: string[] = [];
    for (let i = 1; i < tokens.length; i += 1) {
      const raw = tokens[i]!;
      if (raw === '-n' || raw === '--quiet' || raw === '--silent') {
        hasQuiet = true;
        continue;
      }
      if (raw.startsWith('-')) return null;
      positional.push(stripQuotes(raw));
    }
    if (!hasQuiet || positional.length !== 2) return null;
    if (!/^\d+(?:,(?:\d+|\$))?p$/.test(positional[0]!)) return null;
    const target = positional[1]!;
    return looksLikeSingleFileTarget(target) ? target : null;
  }

  const positional: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const raw = tokens[i]!;
    if (raw === '--') {
      for (let j = i + 1; j < tokens.length; j += 1) {
        positional.push(stripQuotes(tokens[j]!));
      }
      break;
    }
    if (raw.startsWith('-')) {
      if (readFlagTakesValue(cmd, raw)) {
        i += 1;
      }
      continue;
    }
    positional.push(stripQuotes(raw));
  }
  if (positional.length !== 1) return null;
  const target = positional[0]!;
  return looksLikeSingleFileTarget(target) ? target : null;
}

export function classifyWorkItem(item: WorkerTimelineItem): WorkCategory | null {
  switch (item.kind) {
    case 'reasoning':
      return 'reasoning';
    case 'command':
      return classifyShellCommand(item.command);
    case 'file_change':
      return 'fileChange';
    case 'plan':
      return 'todoList';
    case 'tool_call': {
      const normalized = item.tool.trim().toLowerCase();
      if (MEMORY_TOOL_VERBS.has(memoryToolKey(item.tool))) return 'memory';
      if (WIDGET_TOOL_VERBS.has(memoryToolKey(item.tool))) return 'widget';
      if (item.toolType === 'search' || WEB_TOOLS.has(normalized)) return 'webSearch';
      if (item.toolType === 'mcp' || Boolean(item.server) || normalized.startsWith('mcp__')) {
        return 'mcpToolCall';
      }
      if (READ_TOOLS.has(normalized)) return 'read';
      if (SEARCH_TOOLS.has(normalized)) return 'search';
      if (LIST_TOOLS.has(normalized)) return 'listFiles';
      if (EDITOR_VIEW_TOOLS.has(normalized) && parseToolArgsObject(item.args)?.command === 'view') return 'read';
      if (EDIT_TOOLS.has(normalized)) return 'fileChange';
      if (AGENT_TOOLS.has(normalized)) return 'subAgentActivity';
      if (PLAN_TOOLS.has(normalized)) return 'todoList';
      if (COMMAND_TOOLS.has(normalized)) return 'command';
      if (isTitledFileRead(item.tool.trim(), item.args)) return 'read';
      if (titledFileWrite(item.tool, item.args)) return 'fileChange';
      return 'other';
    }
    default:
      return null;
  }
}

export function pathBasename(filePath: string): string {
  const parts = filePath.split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? filePath;
}

export function summarizeDisplayPath(filePath: string, max = 56): string {
  const clean = filePath.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const tail = clean.slice(clean.length - (max - 1));
  const boundary = tail.search(/[\\/]/);
  return `…${boundary > 0 ? tail.slice(boundary) : tail}`;
}

/** Extract an openable file path from a work item, or null when the item does not target a single file. */
export function extractWorkItemFileTarget(
  item: WorkerTimelineItem,
): { path: string; label: string; openable: boolean } | null {
  if (item.kind === 'file_change') {
    if (item.files.length !== 1) return null;
    const file = item.files[0]!;
    const targetPath = file.movePath ?? file.path;
    if (!targetPath) return null;
    return {
      path: targetPath,
      label: summarizeDisplayPath(targetPath),
      openable: file.change !== 'delete',
    };
  }
  if (item.kind === 'command') {
    const unwrapped = unwrapShellCommand(item.command);
    const targetPath = extractReadCommandFilePath(unwrapped);
    return targetPath ? { path: targetPath, label: summarizeDisplayPath(targetPath), openable: true } : null;
  }
  if (item.kind === 'tool_call') {
    const category = classifyWorkItem(item);
    if (category !== 'read' && category !== 'fileChange') return null;
    const obj = parseToolArgsObject(item.args) ?? (category === 'fileChange' ? { path: titledFileWrite(item.tool, item.args)?.path ?? editArgsPath(item.args) } : null);
    if (!obj) return null;
    const candidate =
      obj.file_path ??
      obj.filePath ??
      obj.target_file ??
      obj.TargetFile ??
      obj.AbsolutePath ??
      obj.notebook_path ??
      obj.path ??
      obj.Path;
    if (typeof candidate !== 'string' || !candidate.trim()) return null;
    const clean = candidate.trim();
    return { path: clean, label: summarizeDisplayPath(clean), openable: true };
  }
  return null;
}

const SETTLED_CLAUSES: Record<WorkCategory, (count: number) => string> = {
  reasoning: (n) => (n === 1 ? 'thought 1 time' : `thought ${n} times`),
  read: (n) => (n === 1 ? 'read 1 file' : `read ${n} files`),
  search: (n) => (n === 1 ? '1 search' : `${n} searches`),
  listFiles: (n) => (n === 1 ? 'listed 1 directory' : `listed ${n} directories`),
  command: (n) => (n === 1 ? 'ran 1 command' : `ran ${n} commands`),
  fileChange: (n) => (n === 1 ? 'edited 1 file' : `edited ${n} files`),
  webSearch: (n) => (n === 1 ? '1 web search' : `${n} web searches`),
  mcpToolCall: (n) => (n === 1 ? '1 integration call' : `${n} integration calls`),
  memory: (n) => (n === 1 ? 'used memory once' : `used memory ${n} times`),
  widget: (n) => (n === 1 ? '1 widget step' : `${n} widget steps`),
  subAgentActivity: (n) => (n === 1 ? 'ran 1 sub-agent' : `ran ${n} sub-agents`),
  todoList: (n) => (n === 1 ? 'updated the plan' : `updated the plan ${n} times`),
  other: (n) => (n === 1 ? '1 tool call' : `${n} tool calls`),
};

const LIVE_CLAUSES: Record<WorkCategory, (count: number) => string> = {
  reasoning: () => 'thinking',
  read: (n) => (n === 1 ? 'reading 1 file' : `reading ${n} files`),
  search: (n) => (n === 1 ? 'searching' : `searching (${n})`),
  listFiles: (n) => (n === 1 ? 'listing 1 directory' : `listing ${n} directories`),
  command: (n) => (n === 1 ? 'running 1 command' : `running ${n} commands`),
  fileChange: (n) => (n === 1 ? 'editing 1 file' : `editing ${n} files`),
  webSearch: (n) => (n === 1 ? 'searching the web' : `searching the web (${n})`),
  mcpToolCall: (n) => (n === 1 ? 'calling 1 integration' : `calling ${n} integrations`),
  memory: () => 'using memory',
  widget: () => 'working on a widget',
  subAgentActivity: (n) => (n === 1 ? 'running 1 sub-agent' : `running ${n} sub-agents`),
  todoList: () => 'updating the plan',
  other: (n) => (n === 1 ? 'calling 1 tool' : `calling ${n} tools`),
};

/** Count categories in first-use order so the Chinese sentence follows the work chronologically. */
export function formatWorkRunSentence(
  items: readonly WorkerTimelineItem[],
  options: { live?: boolean } = {},
): string {
  const live = options.live === true;
  const workItems: Array<{ item: WorkerTimelineItem; category: WorkCategory }> = [];
  for (const item of items) {
    const category = classifyWorkItem(item);
    if (category !== null) {
      workItems.push({ item, category });
    }
  }
  if (workItems.length === 0) {
    return items.length > 0 ? (items.length === 1 ? '1 step' : `${items.length} steps`) : '';
  }
  // A single settled shell command reads clearest as its unwrapped command line.
  if (workItems.length === 1 && !live && workItems[0]!.item.kind === 'command' && workItems[0]!.category === 'command') {
    const unwrapped = collapsePreview(firstLine(unwrapShellCommand(workItems[0]!.item.command)), 72);
    if (unwrapped) return unwrapped;
  }
  const counts = new Map<WorkCategory, number>();
  for (const { item, category } of workItems) {
    const increment = item.kind === 'file_change' && item.files.length > 0 ? item.files.length : 1;
    counts.set(category, (counts.get(category) ?? 0) + increment);
  }
  const clauses = [...counts].map(([category, count]) =>
    (live ? LIVE_CLAUSES : SETTLED_CLAUSES)[category](count),
  );
  return clauses.join(', ');
}

export interface WorkRunSummary {
  sentence: string;
  icon: WorkIconName;
  failedCount: number;
  declinedCount: number;
  succeeded: boolean;
  latestPreview: string | null;
}

function isItemRunning(item: WorkerTimelineItem): boolean {
  if (item.kind === 'approval') return item.status === 'pending';
  return 'status' in item && item.status === 'running';
}

function isItemFailed(item: WorkerTimelineItem): boolean {
  if (item.kind === 'command') {
    return item.status === 'failed' || (item.exitCode !== null && item.exitCode !== 0);
  }
  if (item.kind === 'tool_call') {
    return item.status === 'failed' || Boolean(item.error);
  }
  if (item.kind === 'file_change') {
    return item.status === 'failed';
  }
  if (item.kind === 'approval') {
    return item.status === 'denied' || item.status === 'expired';
  }
  return false;
}

function isItemDeclined(item: WorkerTimelineItem): boolean {
  return 'status' in item && item.status === 'declined';
}

export function latestCallPreview(items: readonly WorkerTimelineItem[]): string | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i]!;
    if (item.kind === 'command') {
      const cmd = collapsePreview(firstLine(unwrapShellCommand(item.command)), 48);
      if (cmd) return cmd;
    } else if (item.kind === 'tool_call') {
      if (item.progress?.trim()) return collapsePreview(item.progress, 48);
      const target = extractWorkItemFileTarget(item);
      if (target) return pathBasename(target.path);
      const name = item.server ? `${item.server} · ${item.tool}` : item.tool;
      if (name) return name;
    }
  }
  return null;
}

/** Semantic summary, whole-run icon, outcome badges, and live preview for a group of work items. */
export function summarizeWorkRun(
  items: readonly WorkerTimelineItem[],
  options: { live?: boolean } = {},
): WorkRunSummary {
  const live = options.live ?? items.some(isItemRunning);
  let sharedCategory: WorkCategory | null = null;
  let mixed = false;
  let failedCount = 0;
  let declinedCount = 0;
  let anyRunning = false;

  for (const item of items) {
    const category = classifyWorkItem(item);
    if (category !== null) {
      if (sharedCategory === null) sharedCategory = category;
      else if (sharedCategory !== category) mixed = true;
    }
    if (isItemRunning(item)) anyRunning = true;
    if (isItemDeclined(item)) declinedCount += 1;
    else if (isItemFailed(item)) failedCount += 1;
  }

  const icon: WorkIconName = !mixed && sharedCategory ? WORK_ICON_BY_CATEGORY[sharedCategory] : 'wrench';
  const sentence = formatWorkRunSentence(items, { live });
  return {
    sentence,
    icon,
    failedCount,
    declinedCount,
    succeeded: !live && !anyRunning && failedCount === 0 && declinedCount === 0,
    latestPreview: live ? latestCallPreview(items) : null,
  };
}

export interface WorkItemLineDescriptor {
  icon: WorkIconName;
  verb: string;
  target: string;
  targetTitle: string;
  codeStyle: boolean;
  fileTarget: { path: string; label: string; openable: boolean } | null;
}

const PRIMARY_ARG_KEYS = ['query', 'pattern', 'url', 'directory', 'command', 'cmd', 'description'] as const;

function extractPrimaryArg(args: string): string {
  const obj = parseToolArgsObject(args);
  if (obj) {
    for (const key of PRIMARY_ARG_KEYS) {
      const value = obj[key];
      if (typeof value === 'string' && value.trim()) {
        return collapsePreview(value, 80);
      }
    }
    // No headline argument: a short `key value` list reads better than raw JSON.
    const pairs = Object.entries(obj)
      .filter(([, value]) => value !== null && value !== undefined && value !== '')
      .slice(0, 3)
      .map(([key, value]) => `${key} ${plainArgValue(value, 32)}`);
    return collapsePreview(pairs.join(' · '), 80);
  }
  return collapsePreview(firstLine(args), 80);
}

function plainArgValue(value: unknown, max: number): string {
  if (typeof value === 'string') return collapsePreview(firstLine(value), max);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.length === 1 ? '1 item' : `${value.length} items`;
  return '{…}';
}

/** Semantic verb, icon, target text, and optional clickable file pill for a command or tool call row. */
export function describeWorkItemLine(
  item: Extract<WorkerTimelineItem, { kind: 'command' | 'tool_call' }>,
): WorkItemLineDescriptor {
  const category = classifyWorkItem(item) ?? 'other';
  const icon = WORK_ICON_BY_CATEGORY[category];
  const live = item.status === 'running';
  const failed = isItemFailed(item);
  const fileTarget = extractWorkItemFileTarget(item);

  if (item.kind === 'command') {
    const unwrapped = unwrapShellCommand(item.command);
    const preview = collapsePreview(firstLine(unwrapped), 96);
    if (category === 'read' && fileTarget) {
      return {
        icon,
        verb: live ? 'Reading' : failed ? 'Tried to read' : 'Read',
        target: fileTarget.label,
        targetTitle: fileTarget.path,
        codeStyle: false,
        fileTarget,
      };
    }
    if (category === 'search') {
      return {
        icon,
        verb: live ? 'Searching' : failed ? 'Search failed' : 'Searched',
        target: preview,
        targetTitle: unwrapped,
        codeStyle: true,
        fileTarget: null,
      };
    }
    if (category === 'listFiles') {
      return {
        icon,
        verb: live ? 'Listing' : failed ? 'List failed' : 'Listed',
        target: preview,
        targetTitle: unwrapped,
        codeStyle: true,
        fileTarget: null,
      };
    }
    return {
      icon,
      verb: live ? 'Running' : '',
      target: preview,
      targetTitle: unwrapped,
      codeStyle: true,
      fileTarget: null,
    };
  }

  // Tool call
  const argPreview = live && item.progress?.trim() ? collapsePreview(item.progress, 80) : extractPrimaryArg(item.args);
  if (category === 'webSearch') {
    const isFetch = item.tool.trim().toLowerCase().includes('fetch');
    return {
      icon,
      verb: isFetch
        ? live ? 'Fetching' : failed ? 'Tried to fetch' : 'Fetched'
        : live ? 'Searching the web' : failed ? 'Tried to search the web' : 'Searched the web',
      target: argPreview,
      targetTitle: argPreview,
      codeStyle: false,
      fileTarget: null,
    };
  }
  if (category === 'read' && fileTarget) {
    return {
      icon,
      verb: live ? 'Reading' : failed ? 'Tried to read' : 'Read',
      target: fileTarget.label,
      targetTitle: fileTarget.path,
      codeStyle: false,
      fileTarget,
    };
  }
  if (category === 'fileChange' && fileTarget) {
    return {
      icon,
      verb: live ? 'Editing' : failed ? 'Tried to edit' : 'Edited',
      target: fileTarget.label,
      targetTitle: fileTarget.path,
      codeStyle: false,
      fileTarget,
    };
  }
  if (category === 'search') {
    return {
      icon,
      verb: live ? 'Searching' : failed ? 'Tried to search' : 'Searched',
      target: argPreview,
      targetTitle: argPreview,
      codeStyle: false,
      fileTarget: null,
    };
  }
  if (category === 'listFiles') {
    return {
      icon,
      verb: live ? 'Listing' : failed ? 'Tried to list' : 'Listed',
      target: argPreview,
      targetTitle: argPreview,
      codeStyle: false,
      fileTarget: null,
    };
  }
  if (category === 'memory') {
    const [done, running] = MEMORY_TOOL_VERBS.get(memoryToolKey(item.tool))!;
    const args = parseToolArgsObject(item.args);
    const about = [args?.fact, args?.topic, args?.query].find((value): value is string => typeof value === 'string' && value.trim() !== '') ?? '';
    return { icon, verb: live ? running : done, target: about, targetTitle: about, codeStyle: false, fileTarget: null };
  }
  if (category === 'widget') {
    const [done, running, tried] = WIDGET_TOOL_VERBS.get(memoryToolKey(item.tool))!;
    const args = parseToolArgsObject(item.args);
    const guide = args?.what === 'guide';
    const about = typeof args?.name === 'string' ? args.name.trim() : !guide && typeof args?.what === 'string' ? args.what : '';
    return {
      icon,
      verb: guide ? (live ? 'Reading the widget guide' : 'Read the widget guide') : live ? running : failed ? tried : done,
      target: about, targetTitle: about, codeStyle: false, fileTarget: null,
    };
  }
  if (category === 'mcpToolCall') {
    const label = item.server ? `${item.server} · ${item.tool}` : item.tool;
    return {
      icon,
      verb: label,
      target: argPreview,
      targetTitle: argPreview,
      codeStyle: false,
      fileTarget: null,
    };
  }
  if (category === 'subAgentActivity') {
    return {
      icon,
      verb: live ? 'Running sub-agent' : 'Sub-agent',
      target: argPreview || item.tool,
      targetTitle: argPreview || item.tool,
      codeStyle: false,
      fileTarget: null,
    };
  }
  return {
    icon,
    verb: item.server ? `${item.server} · ${item.tool}` : item.tool,
    target: argPreview,
    targetTitle: argPreview,
    codeStyle: false,
    fileTarget: null,
  };
}

// ---- Factory-style exploration groups, file-edit rows, and command rows ----

const EXPLORATION_CATEGORIES = new Set<WorkCategory>(['reasoning', 'read', 'search', 'listFiles', 'webSearch']);

/**
 * Pure exploration (reasoning, reads, searches, listings, web lookups) folds into `Explored ...` groups.
 * Failed or declined steps stay standalone so a collapsed group never hides a failure.
 */
export function isExplorationItem(item: WorkerTimelineItem): boolean {
  return foldRole(item) === 'explore';
}

/** Commands and tool calls that fold once several follow each other; failures never do. */
const ACTION_CATEGORIES = new Set<WorkCategory>(['command', 'mcpToolCall', 'other']);
const MIN_FOLDED_ACTIONS = 2;

function foldRole(item: WorkerTimelineItem): 'explore' | 'action' | null {
  if (item.kind !== 'reasoning' && item.kind !== 'command' && item.kind !== 'tool_call') return null;
  if (isItemFailed(item) || isItemDeclined(item)) return null;
  const category = classifyWorkItem(item);
  if (category === null) return null;
  return EXPLORATION_CATEGORIES.has(category) ? 'explore' : ACTION_CATEGORIES.has(category) ? 'action' : null;
}

/**
 * Collapses consecutive quiet steps into one group. Exploration folds even as a single read or search;
 * a lone command or tool call keeps its own row, and two or more fold together with the exploration
 * around them. A run holding only reasoning stays plain rows. `standalone` items (Workstream cards) never fold.
 */
export function groupTimelineItems(
  items: readonly WorkerTimelineItem[],
  standalone?: (item: WorkerTimelineItem) => boolean,
): TimelineBlock[] {
  const blocks: TimelineBlock[] = [];
  let run: Array<{ item: WorkerTimelineItem; action: boolean }> = [];
  const pushGroup = (members: WorkerTimelineItem[]) => {
    if (members.length === 0) return;
    if (members.every((item) => item.kind === 'reasoning')) {
      for (const item of members) blocks.push({ type: 'item', item });
      return;
    }
    const starts = members.map((item) => item.startedAt).filter((v): v is number => typeof v === 'number');
    const ends = members.map((item) => item.completedAt).filter((v): v is number => typeof v === 'number');
    const running = members.some(isItemRunning);
    blocks.push({
      type: 'group',
      id: `group:${members[0]!.id}`,
      items: members,
      running,
      durationMs: starts.length && ends.length && !running ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : null,
    });
  };
  const flush = () => {
    if (run.filter((step) => step.action).length >= MIN_FOLDED_ACTIONS) {
      pushGroup(run.map((step) => step.item));
    } else {
      let explored: WorkerTimelineItem[] = [];
      for (const step of run) {
        if (!step.action) {
          explored.push(step.item);
          continue;
        }
        pushGroup(explored);
        explored = [];
        blocks.push({ type: 'item', item: step.item });
      }
      pushGroup(explored);
    }
    run = [];
  };
  for (const item of items) {
    const role = standalone?.(item) ? null : foldRole(item);
    if (role) run.push({ item, action: role === 'action' });
    else {
      flush();
      blocks.push({ type: 'item', item });
    }
  }
  flush();
  return blocks;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const EXPLORE_NOUNS: Partial<Record<WorkCategory, [string, string]>> = {
  read: ['file', 'files'],
  search: ['search', 'searches'],
  listFiles: ['directory', 'directories'],
  webSearch: ['web search', 'web searches'],
};

/**
 * Group summary, a bold verb plus counts: `Explored 7 searches and thought 1 time`, or
 * `Ran 5 commands and 2 tool calls, explored 3 files` once the group holds real actions.
 */
export function summarizeExploration(
  items: readonly WorkerTimelineItem[],
  options: { live?: boolean } = {},
): { prefix: string; rest: string } {
  const counts = new Map<WorkCategory, number>();
  let thoughts = 0;
  let commands = 0;
  let tools = 0;
  for (const item of items) {
    const category = classifyWorkItem(item);
    if (category === 'reasoning') thoughts += 1;
    else if (category === 'command') commands += 1;
    else if (category && ACTION_CATEGORIES.has(category)) tools += 1;
    else if (category && EXPLORE_NOUNS[category]) counts.set(category, (counts.get(category) ?? 0) + 1);
  }
  const parts = [...counts].map(([category, n]) => plural(n, ...EXPLORE_NOUNS[category]!));
  const live = options.live === true;
  if (commands + tools > 0) {
    const ran = commands > 0
      ? [plural(commands, 'command', 'commands'), ...(tools > 0 ? [plural(tools, 'tool call', 'tool calls')] : [])].join(' and ')
      : plural(tools, 'tool', 'tools');
    const explored = parts.length > 0 ? `, explored ${parts.join(', ')}` : '';
    const thought = thoughts > 0 ? `${explored ? ' and' : ','} thought ${plural(thoughts, 'time', 'times')}` : '';
    return { prefix: commands > 0 ? (live ? 'Running' : 'Ran') : live ? 'Calling' : 'Called', rest: ran + explored + thought };
  }
  if (parts.length === 0) {
    return { prefix: live ? 'Thinking' : 'Thought', rest: thoughts > 1 ? plural(thoughts, 'time', 'times') : '' };
  }
  let rest = parts.join(', ');
  if (thoughts > 0) rest += ` and thought ${plural(thoughts, 'time', 'times')}`;
  return { prefix: live ? 'Exploring' : 'Explored', rest };
}

export interface ExploreLineDescriptor {
  category: 'read' | 'search' | 'listFiles' | 'webSearch';
  verb: string;
  /** Quoted search pattern, file path, directory, or query. */
  target: string;
  /** Trailing muted text such as `in src` or `, limit: 120`. */
  suffix: string;
  /** Workspace file the target opens, when it names one. */
  openPath: string | null;
  /** First line that was read (1-based), when it names one. */
  openLine?: number;
  title: string;
}

function stringArg(obj: Record<string, unknown> | null, ...keys: string[]): string | null {
  if (!obj) return null;
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

function numberArg(obj: Record<string, unknown> | null, key: string): number | null {
  const value = obj?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const SEARCH_FLAGS_WITH_VALUE = /^(?:-[gtTmABCef]|--(?:glob|type|type-not|max-count|after-context|before-context|context|regexp|file|max-depth|include|exclude))$/;

function parseSearchCommand(unwrapped: string): { pattern: string; path: string | null } | null {
  const tokens = tokenizeSimpleShell(unwrapped).map(stripQuotes);
  let i = 1;
  if (/^git$/i.test(tokens[0] ?? '') && /^grep$/i.test(tokens[1] ?? '')) i = 2;
  const positional: string[] = [];
  let pattern: string | null = null;
  let path: string | null = null;
  for (; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (/^-(?:pattern)$/i.test(token)) { pattern = tokens[i + 1] ?? null; i += 1; continue; }
    if (/^-(?:path|literalpath)$/i.test(token)) { path = tokens[i + 1] ?? null; i += 1; continue; }
    if (token === '-e' || token === '--regexp') { pattern = tokens[i + 1] ?? null; i += 1; continue; }
    if (SEARCH_FLAGS_WITH_VALUE.test(token)) { i += 1; continue; }
    if (token.startsWith('-')) continue;
    positional.push(token);
  }
  if (pattern === null) pattern = positional.shift() ?? null;
  if (path === null) path = positional[0] ?? null;
  return pattern ? { pattern, path } : null;
}

function quotePattern(pattern: string, max = 32): string {
  const one = pattern.replace(/\s+/g, ' ').trim();
  return `"${one.length <= max ? one : `${one.slice(0, max)}…`}"`;
}

/**
 * Path as a log line shows it: relative inside the working directory; a long outside path keeps its
 * tail, the part that tells files apart. Without a working directory the path stays as reported.
 */
export function displayPathIn(filePath: string, cwd: string | null | undefined): string {
  if (!cwd) return filePath;
  const slashed = (value: string) => value.replace(/\\/g, '/').replace(/^\/(?=[a-z]:)/i, '');
  const root = slashed(cwd).replace(/\/+$/, '');
  const target = slashed(filePath);
  if (!root) return filePath;
  const fold = (value: string) => (/^[a-z]:/i.test(root) ? value.toLowerCase() : value);
  if (fold(target).replace(/\/+$/, '') === fold(root)) return '.';
  if (fold(target).startsWith(`${fold(root)}/`)) return target.slice(root.length + 1);
  return /^(?:[a-z]:|\/)/i.test(target) ? summarizeDisplayPath(filePath, 72) : filePath;
}

/** Factory child line inside an `Explored` group: `Read <path>`, `Grepped for "x" in <path>`, `Listed <dir>`. */
export function describeExploreLine(
  item: Extract<WorkerTimelineItem, { kind: 'command' | 'tool_call' }>,
  cwd?: string | null,
): ExploreLineDescriptor | null {
  const category = classifyWorkItem(item);
  if (category !== 'read' && category !== 'search' && category !== 'listFiles' && category !== 'webSearch') return null;
  const live = item.status === 'running';
  const obj = item.kind === 'tool_call' ? parseToolArgsObject(item.args) : null;
  const unwrapped = item.kind === 'command' ? unwrapShellCommand(item.command) : '';
  const raw = item.kind === 'command' ? unwrapped : extractPrimaryArg(item.args);

  if (category === 'read') {
    const path = extractWorkItemFileTarget(item)?.path ?? stringArg(obj, 'file_path', 'filePath', 'path') ?? raw;
    const extras: string[] = [];
    const offset = numberArg(obj, 'offset');
    const limit = numberArg(obj, 'limit');
    if (offset !== null) extras.push(`offset: ${offset}`);
    if (limit !== null) extras.push(`limit: ${limit}`);
    const startLine = numberArg(obj, 'StartLine');
    const endLine = numberArg(obj, 'EndLine');
    if (startLine !== null && endLine !== null) extras.push(`lines ${startLine}-${endLine}`);
    const sedLine = item.kind === 'command' ? /^sed\s.*?(?:^|\s)['"]?(\d+)(?:,(?:\d+|\$))?p['"]?(?:\s|$)/.exec(unwrapped)?.[1] : undefined;
    const openLine = startLine ?? offset ?? (sedLine ? Number(sedLine) : null);
    return {
      category, verb: live ? 'Reading' : 'Read', target: displayPathIn(path, cwd), suffix: extras.length ? `, ${extras.join(', ')}` : '',
      openPath: path || null, ...(openLine !== null && openLine > 0 ? { openLine: Math.floor(openLine) } : {}),
      title: item.kind === 'command' ? unwrapped : path,
    };
  }
  if (category === 'search') {
    const parsed = item.kind === 'command'
      ? parseSearchCommand(unwrapped)
      : (() => {
          const pattern = stringArg(obj, 'pattern', 'query', 'regex', 'glob', 'Query', 'Pattern');
          return pattern ? { pattern, path: stringArg(obj, 'path', 'directory', 'dir', 'SearchPath', 'cwd') } : null;
        })();
    return {
      category, verb: live ? 'Grepping for' : 'Grepped for',
      target: parsed ? quotePattern(parsed.pattern) : collapsePreview(firstLine(raw), 80),
      suffix: parsed?.path ? ` in ${displayPathIn(parsed.path, cwd)}` : '', openPath: null,
      title: item.kind === 'command' ? unwrapped : formatLazyToolArgs(item.args),
    };
  }
  if (category === 'listFiles') {
    let dir = stringArg(obj, 'path', 'directory', 'dir', 'DirectoryPath', 'target_directory');
    if (!dir && item.kind === 'command') {
      dir = tokenizeSimpleShell(unwrapped).slice(1).map(stripQuotes).find((token) => !token.startsWith('-')) ?? '.';
    }
    return { category, verb: live ? 'Listing' : 'Listed', target: dir ? displayPathIn(dir, cwd) : raw, suffix: '', openPath: null, title: raw };
  }
  const fetch = item.kind === 'tool_call' && item.tool.toLowerCase().includes('fetch');
  return {
    category, verb: fetch ? (live ? 'Fetching' : 'Fetched') : live ? 'Searching web' : 'Searched web',
    target: stringArg(obj, 'query', 'url', 'q') ?? raw, suffix: '', openPath: null, title: raw,
  };
}

export interface FileEditInfo {
  change: 'add' | 'update' | 'delete';
  path: string;
  movePath: string | null;
  basename: string;
  added: number;
  removed: number;
  changedLines: number;
  diff: string;
  truncated: boolean;
}

function toEditInfo(
  change: FileEditInfo['change'],
  path: string,
  diff: string,
  stats?: { added: number; removed: number },
  extra: { movePath?: string | null; truncated?: boolean } = {},
): FileEditInfo {
  const { added, removed } = stats ?? countDiffStats(parseUnifiedDiff(diff));
  const target = extra.movePath ?? path;
  return {
    change,
    path,
    movePath: extra.movePath ?? null,
    basename: pathBasename(target),
    added,
    removed,
    changedLines: change === 'add' ? added : change === 'delete' ? removed : added + removed,
    diff,
    truncated: extra.truncated ?? false,
  };
}

/** Normalizes one Codex `file_change` entry into the shared Factory edit-row model. */
export function fileEditFromChange(file: WorkerTimelineFileChange): FileEditInfo {
  return toEditInfo(file.change, file.path, file.diff, { added: file.added, removed: file.removed }, {
    movePath: file.movePath,
    truncated: file.truncated,
  });
}

function splitApplyPatch(patch: string): FileEditInfo[] {
  const files: Array<{ change: FileEditInfo['change']; path: string; movePath: string | null; lines: string[] }> = [];
  for (const line of patch.replace(/\r\n/g, '\n').split('\n')) {
    const header = /^\*\*\* (Update|Add|Delete) File:\s*(.+)$/.exec(line);
    if (header) {
      files.push({ change: header[1] === 'Add' ? 'add' : header[1] === 'Delete' ? 'delete' : 'update', path: header[2]!.trim(), movePath: null, lines: [line] });
      continue;
    }
    const current = files.at(-1);
    if (!current) continue;
    const move = /^\*\*\* Move to:\s*(.+)$/.exec(line);
    if (move) current.movePath = move[1]!.trim();
    else if (!line.startsWith('*** End Patch')) current.lines.push(line);
  }
  return files.map((file) => {
    const diff = convertApplyPatchToUnifiedDiff(['*** Begin Patch', ...file.lines, '*** End Patch'].join('\n')) ?? '';
    return toEditInfo(file.change, file.path, diff, undefined, { movePath: file.movePath });
  });
}

const WRITE_TOOL_NAMES = new Set(['write', 'write_file', 'create_file', 'create']);
const DELETE_TOOL_NAMES = new Set(['delete_file', 'delete']);

/**
 * Normalized edit rows for a Codex `file_change` or a file-editing `tool_call` (Claude Code / Pi / ACP
 * `Edit`, `Write`, `MultiEdit`, `apply_patch`, `str_replace_editor`, ...). Diffs are synthesized
 * from `old_string`/`new_string` or `content` when the tool reports none.
 */
export function extractFileEdits(item: WorkerTimelineItem): FileEditInfo[] {
  if (item.kind === 'file_change') return item.files.map(fileEditFromChange);
  if (item.kind !== 'tool_call' || classifyWorkItem(item) !== 'fileChange') return [];
  const tool = item.tool.trim().toLowerCase();
  const obj = parseToolArgsObject(item.args);
  const patchText = stringArg(obj, 'patch', 'input') ?? (/^\s*\*\*\* Begin Patch/.test(item.args) ? item.args : null);
  if (patchText && /\*\*\* (?:Update|Add|Delete) File:/.test(patchText)) {
    const files = splitApplyPatch(patchText);
    if (files.length) return files;
  }
  const titled = titledFileWrite(item.tool, item.args);
  const path = titled?.path ?? stringArg(obj, 'file_path', 'filePath', 'path', 'target_file', 'TargetFile', 'notebook_path', 'AbsolutePath') ?? (obj ? null : editArgsPath(item.args)) ?? '';
  const command = stringArg(obj, 'command');
  let change: FileEditInfo['change'] = WRITE_TOOL_NAMES.has(tool) || command === 'create' || titled?.whole
    ? 'add'
    : DELETE_TOOL_NAMES.has(tool) ? 'delete' : 'update';
  let diff: string | null = null;
  if (change === 'add') {
    const content = ['content', 'file_text', 'contents', 'text', 'CodeContent', 'Content']
      .map((key) => obj?.[key])
      .find((value): value is string => typeof value === 'string') ?? null;
    diff = content !== null ? synthesizeAddedFileDiff(content) : null;
  } else if (change === 'update') {
    const edits = Array.isArray(obj?.edits) ? (obj!.edits as unknown[])
      : titled && obj ? (Array.isArray(obj.Edits) ? (obj.Edits as unknown[]) : [obj])
        : null;
    if (edits) {
      const hunks = edits
        .map((edit) => (edit && typeof edit === 'object' ? (edit as Record<string, unknown>) : null))
        .map((edit) => {
          const oldVal = edit?.old_string ?? edit?.oldString ?? edit?.oldText ?? edit?.old_str ?? edit?.Target;
          const newVal = edit?.new_string ?? edit?.newString ?? edit?.newText ?? edit?.new_str ?? edit?.Replacement;
          return typeof oldVal === 'string' && typeof newVal === 'string' ? synthesizeReplacementDiff(oldVal, newVal) : null;
        })
        .filter((hunk): hunk is string => Boolean(hunk));
      diff = hunks.length ? hunks.join('\n') : null;
    }
    diff ??= extractInlineDiffFromText(item.args);
  }
  diff ??= extractInlineDiffFromText(item.output) ?? '';
  if (change === 'update' && !obj?.old_string && diff && /^@@ -0,0 /m.test(diff)) change = 'add';
  return [toEditInfo(change, path, diff)];
}

/** Factory action phrase for an edit row: `Write 157 lines`, `Edit 1 line`, `Edit file`, `Delete file`. */
export function formatFileEditAction(edit: Pick<FileEditInfo, 'change' | 'changedLines'>, failed = false): string {
  const lines = edit.changedLines;
  const count = `${lines} ${lines === 1 ? 'line' : 'lines'}`;
  if (edit.change === 'delete') return 'Delete file';
  if (edit.change === 'add') return !failed && lines > 0 ? `Write ${count}` : 'Write file';
  return !failed && lines > 0 ? `Edit ${count}` : 'Edit file';
}

const COMMAND_SUMMARY_ARG_KEYS = ['summary', 'description', 'title'] as const;
/** Git global options that take a separate value (`-C <dir>`, `-c key=val`, `--git-dir <dir>`). */
const GIT_GLOBAL_VALUE_FLAGS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env']);

function capitalize(text: string): string {
  return text ? text[0]!.toUpperCase() + text.slice(1) : text;
}

function stripCdPrefix(command: string): string {
  return command.replace(/^(?:cd|Set-Location|pushd)\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*/i, '');
}

/**
 * Concise human title for a real shell command row. Tool-provided `summary`/`description` wins;
 * otherwise common git / package-manager invocations read as `Git status` or `Run typecheck`.
 * `derived` is false when the title is the raw command itself.
 */
export function summarizeCommandTitle(command: string, args?: string): { title: string; derived: boolean } {
  const obj = args ? parseToolArgsObject(args) : null;
  for (const key of COMMAND_SUMMARY_ARG_KEYS) {
    const value = obj?.[key];
    if (typeof value === 'string' && value.trim()) return { title: collapsePreview(value, 96), derived: true };
  }
  const unwrapped = stripCdPrefix(firstLine(unwrapShellCommand(command)));
  if (!/[|;><`]/.test(unwrapped) && !/&&/.test(unwrapped)) {
    const tokens = tokenizeSimpleShell(unwrapped).map(stripQuotes);
    const exe = (tokens[0] ?? '').split(/[\\/]/).pop()!.toLowerCase().replace(/\.(?:exe|cmd)$/, '');
    let rest = tokens.slice(1);
    if (exe === 'git') {
      while (rest[0]?.startsWith('-')) rest = rest.slice(GIT_GLOBAL_VALUE_FLAGS.has(rest[0]) ? 2 : 1);
      if (rest[0]) return { title: `Git ${rest[0]}`, derived: true };
    }
    if (exe === 'npm' || exe === 'pnpm' || exe === 'yarn' || exe === 'bun') {
      rest = rest.filter((token) => !token.startsWith('-'));
      const verb = rest[0];
      if (verb === 'run' && rest[1]) return { title: `Run ${rest[1]}`, derived: true };
      if (verb === 'test' || verb === 't') return { title: 'Run tests', derived: true };
      if (verb === 'install' || verb === 'ci' || verb === 'i' || (exe === 'yarn' && !verb)) {
        return { title: 'Install dependencies', derived: true };
      }
      if (verb && exe !== 'npm') return { title: `Run ${verb}`, derived: true };
    }
    if ((exe === 'npx' || exe === 'pnpx' || exe === 'bunx') && rest.find((t) => !t.startsWith('-'))) {
      return { title: `Run ${rest.find((t) => !t.startsWith('-'))}`, derived: true };
    }
    if ((exe === 'node' && rest.includes('--test')) || exe === 'pytest' || exe === 'vitest' || exe === 'jest') {
      return { title: 'Run tests', derived: true };
    }
    if (exe === 'tsc') return { title: 'Run tsc', derived: true };
    if (exe === 'cargo' || exe === 'go' || exe === 'make') {
      const sub = rest.find((token) => !token.startsWith('-'));
      if (sub) return { title: `${capitalize(exe)} ${sub}`, derived: true };
    }
  }
  return { title: collapsePreview(unwrapped || command, 96), derived: false };
}

const MAX_TOOL_DETAIL_CHARS = 4000;

/** Lazily pretty-print JSON tool arguments for expanded details, bounded to keep huge payloads light. */
/**
 * Tool arguments as readable text: a JSON object becomes `key: value` lines (strings unquoted, nested
 * values as indented JSON); anything else is shown as it is.
 */
export function formatLazyToolArgs(args: string): string {
  const trimmed = args.trim();
  if (!trimmed) return '';
  let formatted = trimmed;
  const obj = parseToolArgsObject(trimmed);
  if (obj) {
    formatted = Object.entries(obj)
      .map(([key, value]) => {
        if (typeof value === 'string') return value.includes('\n') ? `${key}:\n${value.replace(/^/gm, '  ')}` : `${key}: ${value}`;
        if (value === null || typeof value !== 'object') return `${key}: ${String(value)}`;
        return `${key}:\n${JSON.stringify(value, null, 2).replace(/^/gm, '  ')}`;
      })
      .join('\n');
  } else if (trimmed.startsWith('[')) {
    try {
      formatted = JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      formatted = trimmed;
    }
  }
  return formatted.length > MAX_TOOL_DETAIL_CHARS
    ? `${formatted.slice(0, MAX_TOOL_DETAIL_CHARS)}…`
    : formatted;
}

const UNIFIED_HUNK_LINE_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m;
const STANDALONE_DIFF_START_RE = /^(?:diff --git |--- [^\n]+\n\+\+\+ |@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@|\*\*\* Begin Patch\b)/;

function splitDiffLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** Convert Codex `*** Begin Patch` blocks into standard unified hunks that `parseUnifiedDiff` highlights cleanly. */
function convertApplyPatchToUnifiedDiff(patch: string): string | null {
  const lines = patch.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inHunk = false;
  let hunkHeaderTail = '';
  let hunkLines: string[] = [];
  let sawChange = false;

  const flushHunk = () => {
    if (!inHunk) return;
    let oldCount = 0;
    let newCount = 0;
    for (const line of hunkLines) {
      if (line.startsWith('+')) newCount += 1;
      else if (line.startsWith('-')) oldCount += 1;
      else if (!line.startsWith('\\')) {
        oldCount += 1;
        newCount += 1;
      }
    }
    if (oldCount > 0 || newCount > 0) {
      out.push(`@@ -${oldCount > 0 ? 1 : 0},${oldCount} +${newCount > 0 ? 1 : 0},${newCount} @@${hunkHeaderTail}`);
      out.push(...hunkLines);
      sawChange = true;
    }
    inHunk = false;
    hunkHeaderTail = '';
    hunkLines = [];
  };

  for (const line of lines) {
    if (line.startsWith('*** Begin Patch') || line.startsWith('*** End Patch')) {
      flushHunk();
      continue;
    }
    const fileMatch = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/.exec(line);
    if (fileMatch) {
      flushHunk();
      const file = fileMatch[1]!.trim();
      out.push(`--- a/${file}`, `+++ b/${file}`);
      continue;
    }
    if (line.startsWith('*** Move to:')) {
      continue;
    }
    if (line.startsWith('@@')) {
      flushHunk();
      inHunk = true;
      hunkHeaderTail = line.length > 2 ? line.slice(2) : '';
      continue;
    }
    if (inHunk) {
      if (line.startsWith('+') || line.startsWith('-') || line.startsWith(' ') || line.startsWith('\\')) {
        hunkLines.push(line);
      } else if (line === '') {
        hunkLines.push(' ');
      }
    } else if (line.startsWith('+') || line.startsWith('-')) {
      // `*** Add File` blocks in apply_patch omit an explicit `@@` header.
      inHunk = true;
      hunkHeaderTail = '';
      hunkLines.push(line);
    }
  }
  flushHunk();
  return sawChange ? out.join('\n') : null;
}

const REPLACEMENT_CONTEXT_LINES = 3;

/**
 * Unified hunk for an exact-string replacement (Claude/Pi `Edit`): lines shared at the start and end
 * stay as context, so the stats count only lines that actually changed.
 */
function synthesizeReplacementDiff(oldText: string, newText: string): string | null {
  if (oldText === newText) return null;
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);
  if (oldLines.length === 0 && newLines.length === 0) return null;
  let head = 0;
  while (head < oldLines.length && head < newLines.length && oldLines[head] === newLines[head]) head += 1;
  let tail = 0;
  while (
    tail < oldLines.length - head &&
    tail < newLines.length - head &&
    oldLines[oldLines.length - 1 - tail] === newLines[newLines.length - 1 - tail]
  ) tail += 1;
  const before = oldLines.slice(Math.max(0, head - REPLACEMENT_CONTEXT_LINES), head);
  const after = oldLines.slice(oldLines.length - tail, oldLines.length - tail + Math.min(tail, REPLACEMENT_CONTEXT_LINES));
  const removed = oldLines.slice(head, oldLines.length - tail);
  const added = newLines.slice(head, newLines.length - tail);
  if (removed.length === 0 && added.length === 0) return null;
  const start = head - before.length + 1;
  return [
    `@@ -${start},${before.length + removed.length + after.length} +${start},${before.length + added.length + after.length} @@`,
    ...before.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...after.map((line) => ` ${line}`),
  ].join('\n');
}

function synthesizeAddedFileDiff(content: string): string | null {
  const lines = splitDiffLines(content);
  if (lines.length === 0) return null;
  return [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join('\n');
}

function normalizeStandaloneDiff(text: string): string | null {
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmedStart = normalized.replace(/^\s+/, '');
  if (!STANDALONE_DIFF_START_RE.test(trimmedStart)) return null;
  if (trimmedStart.startsWith('*** Begin Patch')) {
    return convertApplyPatchToUnifiedDiff(trimmedStart);
  }
  return UNIFIED_HUNK_LINE_RE.test(trimmedStart) ? trimmedStart : null;
}

/** Detect an inline unified diff inside a tool call's arguments or standalone diff output when expanded. */
export function extractInlineDiffFromText(text: string): string | null {
  if (!text) return null;
  const standalone = normalizeStandaloneDiff(text);
  if (standalone) return standalone;
  const obj = parseToolArgsObject(text);
  if (!obj) return null;
  if (typeof obj.patch === 'string' && obj.patch.trim()) {
    const patch = obj.patch.replace(/\r\n/g, '\n');
    const converted = normalizeStandaloneDiff(patch);
    if (converted) return converted;
    if (patch.includes('@@')) return convertApplyPatchToUnifiedDiff(patch);
  }
  const pairs: Array<[unknown, unknown]> = [
    [obj.old_string, obj.new_string],
    [obj.oldString, obj.newString],
    [obj.old_str, obj.new_str],
    [obj.oldText, obj.newText],
  ];
  for (const [oldVal, newVal] of pairs) {
    if (typeof oldVal === 'string' && typeof newVal === 'string') {
      const diff = synthesizeReplacementDiff(oldVal, newVal);
      if (diff) return diff;
    }
  }
  return null;
}

const FENCE_LANGUAGE_LABELS: Record<string, string> = {
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  js: 'JavaScript',
  javascript: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  jsx: 'JSX',
  py: 'Python',
  python: 'Python',
  rs: 'Rust',
  rust: 'Rust',
  go: 'Go',
  golang: 'Go',
  sh: 'Shell',
  shell: 'Shell',
  bash: 'Bash',
  zsh: 'Zsh',
  ps1: 'PowerShell',
  pwsh: 'PowerShell',
  powershell: 'PowerShell',
  bat: 'Batch',
  cmd: 'Batch',
  json: 'JSON',
  jsonc: 'JSONC',
  json5: 'JSON5',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  ini: 'INI',
  xml: 'XML',
  html: 'HTML',
  css: 'CSS',
  scss: 'SCSS',
  less: 'Less',
  md: 'Markdown',
  markdown: 'Markdown',
  mdx: 'MDX',
  sql: 'SQL',
  graphql: 'GraphQL',
  gql: 'GraphQL',
  diff: 'Diff',
  patch: 'Diff',
  c: 'C',
  cpp: 'C++',
  'c++': 'C++',
  cxx: 'C++',
  cs: 'C#',
  csharp: 'C#',
  java: 'Java',
  kt: 'Kotlin',
  kotlin: 'Kotlin',
  swift: 'Swift',
  rb: 'Ruby',
  ruby: 'Ruby',
  php: 'PHP',
  dart: 'Dart',
  lua: 'Lua',
  zig: 'Zig',
  dockerfile: 'Dockerfile',
  docker: 'Dockerfile',
  makefile: 'Makefile',
  cmake: 'CMake',
  proto: 'Protobuf',
  prisma: 'Prisma',
  vue: 'Vue',
  svelte: 'Svelte',
  text: '纯文本',
  txt: '纯文本',
  plain: '纯文本',
  plaintext: '纯文本',
};

/** Human-friendly display label for a fenced code block language tag. */
export function codeFenceLanguageLabel(tag: string): string {
  const clean = tag.trim().split(/\s+/)[0] ?? '';
  if (!clean) return '代码';
  return FENCE_LANGUAGE_LABELS[clean.toLowerCase()] ?? clean;
}
