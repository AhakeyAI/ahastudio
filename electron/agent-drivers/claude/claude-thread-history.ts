import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, normalize, resolve } from 'node:path';
import type { CodexThreadSummary } from '../../orchestration/codex-thread-history.js';
import {
  SESSION_WAKE_HEADER,
  WorkerTimeline,
  type WorkerTimelineAttachment,
  type WorkerTimelineSnapshot,
} from '../../orchestration/worker-timeline.js';
import {
  asArray,
  asNonEmptyText,
  asObject,
  asText,
  translateClaudeToolResult,
  translateClaudeToolStart,
  type Obj,
  type TrackedClaudeTool,
} from './claude-protocol.js';
import { claudeConfigDir } from './claude-skills.js';

const WORKER_BRIEF = /^\s*\[Worker @/u;
const PAGE_SIZE = 50;
const MAX_SESSION_BYTES = 32 * 1024 * 1024;
const SESSION_FILE_ID = /^[\w-]+$/u;

const firstLine = (value: string) =>
  value.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? '';

const sameCwd = (a: string, b: string) => {
  const clean = (value: string) => normalize(resolve(value)).replace(/[\\/]+$/u, '');
  return process.platform === 'win32'
    ? clean(a).toLowerCase() === clean(b).toLowerCase()
    : clean(a) === clean(b);
};

/** Claude Code's project folder encoding: any char outside `[A-Za-z0-9-]` becomes `-`. */
export function encodeClaudeProjectDir(cwd: string): string {
  return normalize(cwd).replace(/[\\/]+$/u, '').replace(/[^A-Za-z0-9-]/gu, '-');
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function claudeProjectsDir(options: { configDir?: string; homeDir?: string } = {}): string {
  const configDir = options.configDir ?? claudeConfigDir(process.env, options.homeDir ?? homedir());
  return join(configDir, 'projects');
}

function resolveProjectFolder(cwd: string, options: { configDir?: string; homeDir?: string } = {}): string | null {
  const root = claudeProjectsDir(options);
  if (!existsSync(root)) return null;
  const exact = join(root, encodeClaudeProjectDir(cwd));
  if (existsSync(exact)) return exact;
  if (process.platform === 'win32') {
    const target = encodeClaudeProjectDir(cwd).toLowerCase();
    try {
      const match = readdirSync(root, { withFileTypes: true })
        .find((entry) => entry.isDirectory() && entry.name.toLowerCase() === target);
      if (match) return join(root, match.name);
    } catch {
      return null;
    }
  }
  return null;
}

interface ParsedUserBlock {
  prompt: string;
  attachments: WorkerTimelineAttachment[];
  toolResults: Obj[];
}

function extractUserContent(content: unknown): ParsedUserBlock {
  if (typeof content === 'string') {
    return { prompt: content, attachments: [], toolResults: [] };
  }
  const texts: string[] = [];
  const attachments: WorkerTimelineAttachment[] = [];
  const toolResults: Obj[] = [];
  for (const raw of asArray(content)) {
    const block = asObject(raw);
    const type = asText(block.type);
    if (type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      texts.push(block.text);
    } else if (type === 'image') {
      attachments.push({ kind: 'image', name: '图片' });
    } else if (type === 'tool_result') {
      toolResults.push(block);
    }
  }
  return { prompt: texts.join('\n\n'), attachments, toolResults };
}

/** Strips injected Aha memory headers when deriving a concise history preview/title. */
function cleanPreviewText(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('[跨项目偏好') || trimmed.startsWith('[项目记忆')) {
    const marker = '\n>>>\n';
    const last = trimmed.lastIndexOf(marker);
    if (last >= 0) {
      const rest = trimmed.slice(last + marker.length).trim();
      if (rest) return rest;
    }
  }
  return trimmed;
}

function parseJsonlRecords(filePath: string): Obj[] {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SESSION_BYTES) return [];
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const records: Obj[] = [];
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        records.push(parsed as Obj);
      }
    } catch {
      // Ignore truncated or corrupted trailing lines.
    }
  }
  return records;
}

export interface ClaudeThreadRecord {
  summary: CodexThreadSummary;
  records: Obj[];
}

/** Builds a history summary from one Claude Code session JSONL file, or null when not user-facing. */
export function summarizeClaudeSessionRecords(
  sessionId: string,
  records: readonly Obj[],
  fallback: { cwd: string; mtimeMs: number },
): CodexThreadSummary | null {
  if (!sessionId || records.length === 0) return null;
  let cwd = '';
  let customTitle = '';
  let summaryText = '';
  let firstPrompt = '';
  let createdAt: number | null = null;
  let updatedAt: number | null = null;
  let model: string | null = null;
  let hasUserTurn = false;

  for (const record of records) {
    if (record.isSidechain === true) continue;
    const ts = parseTimestamp(record.timestamp);
    if (ts !== null) {
      if (createdAt === null || ts < createdAt) createdAt = ts;
      if (updatedAt === null || ts > updatedAt) updatedAt = ts;
    }
    const recCwd = asNonEmptyText(record.cwd);
    if (recCwd && !cwd) cwd = recCwd;

    const type = asText(record.type);
    if (type === 'custom-title') {
      const value = asNonEmptyText(record.customTitle);
      if (value) customTitle = value;
    } else if (type === 'summary') {
      const value = asNonEmptyText(record.summary);
      if (value) summaryText = value;
    } else if (type === 'user' && record.isMeta !== true) {
      const msg = asObject(record.message);
      const parsed = extractUserContent(msg.content);
      if (parsed.prompt.trim() || parsed.attachments.length > 0) {
        hasUserTurn = true;
        if (!firstPrompt && parsed.prompt.trim()) {
          firstPrompt = cleanPreviewText(parsed.prompt);
        }
      }
    } else if (type === 'assistant') {
      const msg = asObject(record.message);
      const m = asNonEmptyText(msg.model);
      if (m && m !== '<synthetic>') model = m;
    }
  }

  if (!hasUserTurn) return null;
  if (WORKER_BRIEF.test(firstPrompt) || WORKER_BRIEF.test(customTitle)) return null;

  const preview = firstLine(firstPrompt).slice(0, 160);
  const title = (customTitle || firstLine(summaryText) || firstLine(firstPrompt)).slice(0, 80) || '未命名会话';
  const resolvedCwd = cwd || fallback.cwd;
  const resolvedUpdated = updatedAt ?? fallback.mtimeMs;
  const resolvedCreated = createdAt ?? resolvedUpdated;

  return {
    id: sessionId,
    title,
    preview,
    cwd: resolvedCwd,
    createdAt: resolvedCreated,
    updatedAt: resolvedUpdated,
    model,
    effort: null,
  };
}

/** Lists local Claude Code conversations for `cwd`, newest first, with optional search and offset cursor. */
export function listClaudeThreads(
  input: { cwd: string; search?: string; cursor?: string | null; limit?: number },
  options: { configDir?: string; homeDir?: string } = {},
): { threads: CodexThreadSummary[]; nextCursor: string | null } {
  const folder = resolveProjectFolder(input.cwd, options);
  if (!folder) return { threads: [], nextCursor: null };

  let entries;
  try {
    entries = readdirSync(folder, { withFileTypes: true });
  } catch {
    return { threads: [], nextCursor: null };
  }

  const files: { id: string; fullPath: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const id = entry.name.slice(0, -'.jsonl'.length);
    if (!SESSION_FILE_ID.test(id)) continue;
    const fullPath = join(folder, entry.name);
    try {
      const stat = statSync(fullPath);
      if (stat.size > 0 && stat.size <= MAX_SESSION_BYTES) {
        files.push({ id, fullPath, mtimeMs: stat.mtimeMs });
      }
    } catch {
      // Skip unreadable files.
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const query = input.search?.trim().toLowerCase() ?? '';
  const summaries: CodexThreadSummary[] = [];
  for (const file of files) {
    const records = parseJsonlRecords(file.fullPath);
    const summary = summarizeClaudeSessionRecords(file.id, records, { cwd: input.cwd, mtimeMs: file.mtimeMs });
    if (!summary) continue;
    if (summary.cwd && !sameCwd(summary.cwd, input.cwd)) continue;
    if (query && !`${summary.title}\n${summary.preview}`.toLowerCase().includes(query)) continue;
    summaries.push(summary);
  }
  summaries.sort((a, b) => b.updatedAt - a.updatedAt);

  const offset = input.cursor && /^\d+$/u.test(input.cursor) ? Number.parseInt(input.cursor, 10) : 0;
  const limit = input.limit && input.limit > 0 ? input.limit : PAGE_SIZE;
  const slice = summaries.slice(offset, offset + limit);
  const nextCursor = offset + slice.length < summaries.length ? String(offset + slice.length) : null;
  return { threads: slice, nextCursor };
}

/** Reads one Claude Code session by id (looking in `cwd`'s project folder first, then all projects). */
export function readClaudeThread(
  threadId: string,
  cwd?: string,
  options: { configDir?: string; homeDir?: string } = {},
): ClaudeThreadRecord {
  if (!SESSION_FILE_ID.test(threadId)) throw new Error('无效的 Claude 会话 ID');
  const fileName = `${threadId}.jsonl`;
  let foundPath: string | null = null;
  if (cwd) {
    const folder = resolveProjectFolder(cwd, options);
    const candidate = folder ? join(folder, fileName) : null;
    if (candidate && existsSync(candidate)) foundPath = candidate;
  }
  if (!foundPath) {
    const root = claudeProjectsDir(options);
    if (existsSync(root)) {
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const candidate = join(root, entry.name, fileName);
          if (existsSync(candidate)) {
            foundPath = candidate;
            break;
          }
        }
      } catch {
        // Fall through to not-found error.
      }
    }
  }
  if (!foundPath) throw new Error('找不到这个 Claude 历史会话文件');
  const stat = statSync(foundPath);
  const records = parseJsonlRecords(foundPath);
  const summary = summarizeClaudeSessionRecords(threadId, records, {
    cwd: cwd ?? '',
    mtimeMs: stat.mtimeMs,
  });
  if (!summary) throw new Error('这个 Claude 历史会话没有可恢复的对话内容');
  return { summary, records };
}

/**
 * Replays a stored Claude Code JSONL conversation into an AhaStudio `WorkerTimelineSnapshot`.
 * Everything in it is finished; nothing is live.
 */
export function claudeThreadTimeline(
  sessionId: string,
  thread: ClaudeThreadRecord,
  options: { model: string | null; readOnly: boolean; redact?: (text: string) => string },
): WorkerTimelineSnapshot {
  let clock = thread.summary.createdAt;
  const timeline = new WorkerTimeline({
    workerHandle: sessionId,
    cliId: 'claude',
    model: options.model ?? thread.summary.model,
    readOnly: options.readOnly,
    now: () => clock,
    ...(options.redact ? { redact: options.redact } : {}),
  });
  timeline.setMeta({ alive: false, providerSessionId: thread.summary.id });

  let turnIndex = 0;
  let inTurn = false;
  let itemSeq = 0;
  const trackedTools = new Map<string, { tracked: TrackedClaudeTool; done: boolean }>();

  const finishOpenTurn = () => {
    if (!inTurn) return;
    const turnId = `claude-history-${turnIndex}`;
    // Any tool call without a matching tool_result in stored history is no longer running.
    for (const [, entry] of trackedTools) {
      if (entry.done) continue;
      entry.done = true;
      const doneEvent = translateClaudeToolResult(turnId, entry.tracked, '', false, undefined, false, clock);
      if (doneEvent) timeline.apply(doneEvent);
    }
    trackedTools.clear();
    timeline.completeTurn({ turnId, status: 'completed', error: null });
    inTurn = false;
  };

  for (const record of thread.records) {
    if (record.isSidechain === true) continue;
    const ts = parseTimestamp(record.timestamp);
    if (ts !== null) clock = ts;
    const type = asText(record.type);

    if (type === 'user' && record.isMeta !== true) {
      const msg = asObject(record.message);
      const parsed = extractUserContent(msg.content);

      // Tool results belong to the currently open turn.
      if (parsed.toolResults.length > 0 && inTurn) {
        const turnId = `claude-history-${turnIndex}`;
        for (const result of parsed.toolResults) {
          const toolUseId = asNonEmptyText(result.tool_use_id);
          const entry = toolUseId ? trackedTools.get(toolUseId) : undefined;
          if (!entry) continue;
          entry.done = true;
          const event = translateClaudeToolResult(
            turnId,
            entry.tracked,
            result.content,
            result.is_error === true,
            record.toolUseResult,
            false,
            clock,
          );
          if (event) timeline.apply(event);
        }
      }

      if (parsed.prompt.trim() || parsed.attachments.length > 0) {
        finishOpenTurn();
        turnIndex++;
        const prompt = cleanPreviewText(parsed.prompt);
        const wake = prompt.startsWith(SESSION_WAKE_HEADER);
        timeline.beginTurn({
          dispatchId: `${sessionId}:${turnIndex}`,
          prompt: prompt || (parsed.attachments.length ? `[${parsed.attachments.map((a) => basename(a.name)).join(', ')}]` : ''),
          startedAt: clock,
          ...(wake ? { origin: 'system' as const } : {}),
          ...(parsed.attachments.length ? { attachments: parsed.attachments } : {}),
        });
        timeline.apply({ type: 'turn_started', turnId: `claude-history-${turnIndex}`, startedAt: clock });
        inTurn = true;
      }
      continue;
    }

    if (type === 'assistant') {
      if (!inTurn) continue;
      const msg = asObject(record.message);
      if (asNonEmptyText(msg.model) === '<synthetic>') continue;
      const turnId = `claude-history-${turnIndex}`;
      for (const rawBlock of asArray(msg.content)) {
        const block = asObject(rawBlock);
        const blockType = asText(block.type);
        if (blockType === 'thinking') {
          const thinking = asText(block.thinking);
          if (thinking) {
            timeline.apply({
              type: 'item',
              item: {
                id: `h-think-${++itemSeq}`,
                kind: 'reasoning',
                text: thinking,
                status: 'completed',
                completedAt: clock,
              },
            });
          }
        } else if (blockType === 'text') {
          const body = asText(block.text);
          if (body) {
            timeline.apply({
              type: 'item',
              item: {
                id: `h-msg-${++itemSeq}`,
                kind: 'message',
                role: 'assistant',
                text: body,
                status: 'completed',
                completedAt: clock,
              },
            });
          }
        } else if (blockType === 'tool_use') {
          const toolId = asNonEmptyText(block.id) ?? `h-tool-${++itemSeq}`;
          const toolName = asNonEmptyText(block.name) ?? 'tool';
          const toolInput = asObject(block.input);
          const translated = translateClaudeToolStart(turnId, toolId, toolName, toolInput);
          trackedTools.set(toolId, { tracked: translated.tracked, done: false });
          if (translated.event) timeline.apply(translated.event);
        }
      }
    }
  }

  finishOpenTurn();
  return timeline.archive();
}
