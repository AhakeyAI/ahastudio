import { normalize, resolve } from 'node:path';
import { appClientInfo } from '../../app-identity.js';
import type { CodexThreadSummary } from '../../orchestration/codex-thread-history.js';
import {
  SESSION_WAKE_HEADER,
  WorkerTimeline,
  type WorkerTimelineFileChange,
  type WorkerTimelineItemStatus,
  type WorkerTimelineSnapshot,
} from '../../orchestration/worker-timeline.js';
import { AgentProcessHandle, spawnAgentProcess, type AgentChild } from '../agent-process.js';
import { JSON_RPC_2_ENVELOPE, JsonlRpc, JsonlRpcError, type JsonlRecord } from '../jsonl-rpc.js';
import { ACP_LAUNCH_SPECS, type AcpDialect, type AcpToolUpdate } from './acp-dialects.js';

export type AcpHistoryDriver = 'antigravity' | 'opencode';

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {});
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const textOrNull = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);

const WORKER_BRIEF = /^\s*\[Worker @/u;
const ACP_PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32000;
const LIST_TIMEOUT_MS = 15_000;
const LOAD_TIMEOUT_MS = 20_000;

const firstLine = (value: string) =>
  value.split(/\r?\n/u).map((line) => line.trim()).find(Boolean) ?? '';

const sameCwd = (a: string, b: string) => {
  const clean = (value: string) => normalize(resolve(value)).replace(/[\\/]+$/u, '');
  return process.platform === 'win32'
    ? clean(a).toLowerCase() === clean(b).toLowerCase()
    : clean(a) === clean(b);
};

function parseTimestamp(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Normalizes an ACP `session/list` response into AhaStudio history summaries. */
export function parseAcpSessionList(
  raw: unknown,
  input: { cwd: string; search?: string },
): { threads: CodexThreadSummary[]; nextCursor: string | null } {
  const root = object(raw);
  const query = input.search?.trim().toLowerCase() ?? '';
  const threads: CodexThreadSummary[] = [];

  for (const entry of array(root.sessions).map(object)) {
    const id = textOrNull(entry.sessionId) ?? textOrNull(entry.id);
    if (!id) continue;
    const cwd = textOrNull(entry.cwd) ?? input.cwd;
    if (entry.cwd && !sameCwd(cwd, input.cwd)) continue;
    const rawTitle = textOrNull(entry.title) ?? textOrNull(entry.name) ?? '';
    const rawPreview = textOrNull(entry.preview) ?? rawTitle;
    if (WORKER_BRIEF.test(rawTitle) || WORKER_BRIEF.test(rawPreview)) continue;
    if (query && !`${rawTitle}\n${rawPreview}`.toLowerCase().includes(query)) continue;
    const updatedAt = parseTimestamp(entry.updatedAt) ?? parseTimestamp(entry.createdAt) ?? Date.now();
    const createdAt = parseTimestamp(entry.createdAt) ?? updatedAt;
    threads.push({
      id,
      title: firstLine(rawTitle).slice(0, 80) || '未命名会话',
      preview: firstLine(rawPreview).slice(0, 160),
      cwd,
      createdAt,
      updatedAt,
      model: textOrNull(entry.model),
      effort: null,
    });
  }

  threads.sort((a, b) => b.updatedAt - a.updatedAt);
  return { threads, nextCursor: textOrNull(root.nextCursor) };
}

function toolOutput(update: AcpToolUpdate): string | undefined {
  const texts = array(update.content).map(object)
    .flatMap((block) => (block.type === 'content' && object(block.content).type === 'text' ? [text(object(block.content).text)] : []));
  if (texts.length) return texts.join('\n');
  if (update.rawOutput === undefined) return undefined;
  if (typeof update.rawOutput === 'string') return update.rawOutput;
  const raw = object(update.rawOutput);
  if (typeof raw.stdout === 'string' || typeof raw.stderr === 'string') {
    return [raw.stdout, raw.stderr].filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n');
  }
  try {
    return JSON.stringify(update.rawOutput);
  } catch {
    return String(update.rawOutput);
  }
}

function toolFiles(update: AcpToolUpdate): WorkerTimelineFileChange[] {
  const diffs = array(update.content).map(object)
    .filter((block) => block.type === 'diff' && typeof block.path === 'string')
    .map((block): WorkerTimelineFileChange => ({
      path: text(block.path),
      change: block.oldText == null ? 'add' : 'update',
      movePath: null,
      diff: text(block.newText),
      added: 0,
      removed: 0,
      truncated: false,
    }));
  if (diffs.length) return diffs;
  if (update.kind !== 'edit' && update.kind !== 'delete') return [];
  return array(update.locations).map(object)
    .filter((loc) => typeof loc.path === 'string')
    .map((loc): WorkerTimelineFileChange => ({
      path: text(loc.path),
      change: update.kind === 'delete' ? 'delete' : 'update',
      movePath: null,
      diff: '',
      added: 0,
      removed: 0,
      truncated: false,
    }));
}

function replayToolStatus(status: unknown): WorkerTimelineItemStatus {
  if (status === 'failed') return 'failed';
  return 'completed';
}

/**
 * Replays ACP `session/load` `session/update` notifications into a finished `WorkerTimelineSnapshot`.
 */
export function acpReplayTimeline(
  sessionId: string,
  driver: AcpHistoryDriver,
  input: {
    providerSessionId: string;
    model?: string | null;
    readOnly: boolean;
    updates: readonly Obj[];
    dialect?: AcpDialect;
    redact?: (text: string) => string;
  },
): WorkerTimelineSnapshot {
  const dialect = input.dialect ?? ACP_LAUNCH_SPECS[driver].dialect;
  let clock = Date.now();
  const timeline = new WorkerTimeline({
    workerHandle: sessionId,
    cliId: driver,
    model: input.model ?? null,
    readOnly: input.readOnly,
    now: () => clock,
    ...(input.redact ? { redact: input.redact } : {}),
  });
  timeline.setMeta({ alive: false, providerSessionId: input.providerSessionId });

  interface ReplayTurn {
    prompt: string;
    hasAssistantActivity: boolean;
    items: Array<
      | { kind: 'message'; text: string }
      | { kind: 'reasoning'; text: string }
      | { kind: 'tool'; id: string; update: AcpToolUpdate }
    >;
    toolsById: Map<string, { kind: 'tool'; id: string; update: AcpToolUpdate }>;
  }

  const turns: ReplayTurn[] = [];
  let current: ReplayTurn | null = null;

  const ensureTurn = (initialPrompt = ''): ReplayTurn => {
    if (!current) {
      current = { prompt: initialPrompt, hasAssistantActivity: false, items: [], toolsById: new Map() };
      turns.push(current);
    }
    return current;
  };

  for (const rawUpdate of input.updates) {
    const kind = text(rawUpdate.sessionUpdate);
    if (kind === 'user_message_chunk') {
      const content = object(rawUpdate.content);
      const chunk = content.type === 'text' ? text(content.text) : '';
      if (!chunk) continue;
      if (!current || current.hasAssistantActivity) {
        current = { prompt: chunk, hasAssistantActivity: false, items: [], toolsById: new Map() };
        turns.push(current);
      } else {
        current.prompt += chunk;
      }
      continue;
    }

    if (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') {
      const content = object(rawUpdate.content);
      const chunk = content.type === 'text' ? text(content.text) : '';
      if (!chunk) continue;
      const turn = ensureTurn();
      turn.hasAssistantActivity = true;
      const itemKind = kind === 'agent_thought_chunk' ? 'reasoning' : 'message';
      const last = turn.items.at(-1);
      if (last && last.kind === itemKind) {
        last.text += chunk;
      } else {
        turn.items.push({ kind: itemKind, text: chunk });
      }
      continue;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const normalized = dialect.normalizeToolUpdate?.(rawUpdate as AcpToolUpdate) ?? (rawUpdate as AcpToolUpdate);
      const toolId = textOrNull(normalized.toolCallId);
      if (!toolId) continue;
      const turn = ensureTurn();
      turn.hasAssistantActivity = true;
      const existing = turn.toolsById.get(toolId);
      if (existing) {
        existing.update = {
          ...existing.update,
          ...normalized,
          rawInput: normalized.rawInput ?? existing.update.rawInput,
          rawOutput: normalized.rawOutput ?? existing.update.rawOutput,
          content: array(normalized.content).length ? normalized.content : existing.update.content,
          locations: array(normalized.locations).length ? normalized.locations : existing.update.locations,
        };
      } else {
        const entry = { kind: 'tool' as const, id: toolId, update: normalized };
        turn.toolsById.set(toolId, entry);
        turn.items.push(entry);
      }
    }
  }

  let seq = 0;
  turns.forEach((turn, index) => {
    clock += 1;
    const wake = turn.prompt.startsWith(SESSION_WAKE_HEADER);
    timeline.beginTurn({
      dispatchId: `${sessionId}:${index + 1}`,
      prompt: turn.prompt,
      startedAt: clock,
      ...(wake ? { origin: 'system' as const } : {}),
    });
    const turnId = `acp-history-${index + 1}`;
    timeline.apply({ type: 'turn_started', turnId, startedAt: clock });

    for (const entry of turn.items) {
      if (entry.kind === 'reasoning') {
        timeline.apply({
          type: 'item',
          item: { id: `h-think-${++seq}`, kind: 'reasoning', text: entry.text, status: 'completed', completedAt: clock },
        });
      } else if (entry.kind === 'message') {
        timeline.apply({
          type: 'item',
          item: { id: `h-msg-${++seq}`, kind: 'message', role: 'assistant', text: entry.text, status: 'completed', completedAt: clock },
        });
      } else {
        const update = entry.update;
        const files = toolFiles(update);
        const rawIn = object(update.rawInput);
        const command = textOrNull(rawIn.command);
        const status = replayToolStatus(update.status);
        const output = toolOutput(update);
        const itemId = `tool:${entry.id}`;
        if (files.length > 0) {
          timeline.apply({ type: 'item', item: { id: itemId, kind: 'file_change', files, status, completedAt: clock } });
        } else if (update.kind === 'execute' || command) {
          const exitCode = typeof object(update.rawOutput).exitCode === 'number'
            ? object(update.rawOutput).exitCode as number
            : status === 'failed' ? 1 : 0;
          timeline.apply({
            type: 'item',
            item: {
              id: itemId,
              kind: 'command',
              command: command ?? textOrNull(update.title) ?? 'execute',
              cwd: textOrNull(rawIn.cwd),
              output: output ?? '',
              exitCode,
              status,
              completedAt: clock,
            },
          });
        } else {
          const toolName = dialect.toolName?.(update) ?? textOrNull(update.title) ?? textOrNull(update.kind) ?? 'tool';
          timeline.apply({
            type: 'item',
            item: {
              id: itemId,
              kind: 'tool_call',
              toolType: 'tool',
              server: null,
              tool: toolName,
              args: Object.keys(rawIn).length ? JSON.stringify(rawIn) : '',
              output: output ?? '',
              status,
              completedAt: clock,
              ...(status === 'failed' ? { error: output || '工具调用失败' } : {}),
            },
          });
        }
      }
    }

    timeline.completeTurn({ turnId, status: 'completed', error: null });
  });

  return timeline.archive();
}

async function withAcpHelper<T>(
  driver: AcpHistoryDriver,
  cwd: string,
  run: (rpc: JsonlRpc, initialized: Obj, updates: Obj[]) => Promise<T>,
  options: { timeoutMs: number; spawn?: () => AgentChild },
): Promise<T> {
  const spec = ACP_LAUNCH_SPECS[driver];
  const child = options.spawn
    ? options.spawn()
    : spawnAgentProcess({ command: spec.command, args: [...spec.args], cwd, env: { ...spec.env } });
  const proc = new AgentProcessHandle(child);
  const updates: Obj[] = [];
  const rpc = new JsonlRpc(child.stdout, child.stdin, JSON_RPC_2_ENVELOPE, {
    onRecord: (record: JsonlRecord) => {
      if (record.method === 'session/update') {
        const update = object(object(record.params).update);
        if (Object.keys(update).length > 0) updates.push(update);
      } else if (typeof record.method === 'string' && (typeof record.id === 'number' || typeof record.id === 'string')) {
        void rpc.write({ jsonrpc: '2.0', id: record.id, error: { code: -32601, message: 'Unsupported during history query' } }).catch(() => {});
      }
    },
    onClose: () => {},
  }, { requestTimeoutMs: options.timeoutMs });

  try {
    const initialized = object(await rpc.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: appClientInfo(),
    }, { timeoutMs: options.timeoutMs }));
    return await run(rpc, initialized, updates);
  } finally {
    rpc.close();
    await proc.kill().catch(() => {});
  }
}

/** Lists past conversations from an ACP agent (`session/list`). */
export async function listAcpThreads(
  driver: AcpHistoryDriver,
  input: { cwd: string; search?: string; cursor?: string | null },
  options: { timeoutMs?: number; spawn?: () => AgentChild } = {},
): Promise<{ threads: CodexThreadSummary[]; nextCursor: string | null }> {
  const timeoutMs = options.timeoutMs ?? LIST_TIMEOUT_MS;
  const normalizedCwd = resolve(input.cwd);
  return withAcpHelper(driver, normalizedCwd, async (rpc, initialized) => {
    const caps = object(initialized.agentCapabilities);
    const sessionCaps = object(caps.sessionCapabilities ?? caps.session_capabilities);
    if (!('list' in sessionCaps)) {
      throw new Error(`${ACP_LAUNCH_SPECS[driver].label} 当前版本不支持列出历史会话`);
    }
    try {
      const result = await rpc.request('session/list', {
        cwd: normalizedCwd,
        ...(input.cursor ? { cursor: input.cursor } : {}),
      }, { timeoutMs });
      return parseAcpSessionList(result, { cwd: normalizedCwd, search: input.search });
    } catch (error) {
      if (error instanceof JsonlRpcError && error.code === AUTH_REQUIRED) {
        const spec = ACP_LAUNCH_SPECS[driver];
        throw new Error(`${spec.label} 需要先登录：请在终端运行 ${spec.command} 完成登录后重试`);
      }
      throw error;
    }
  }, { timeoutMs, ...(options.spawn ? { spawn: options.spawn } : {}) });
}

export interface LoadedAcpThread {
  sessionId: string;
  cwd: string;
  title: string;
  model: string | null;
  updates: Obj[];
}

/** Loads one past ACP conversation via `session/load` and returns its replayed updates. */
export async function loadAcpThread(
  driver: AcpHistoryDriver,
  input: { sessionId: string; cwd: string; title?: string },
  options: { timeoutMs?: number; spawn?: () => AgentChild } = {},
): Promise<LoadedAcpThread> {
  const timeoutMs = options.timeoutMs ?? LOAD_TIMEOUT_MS;
  const normalizedCwd = resolve(input.cwd);
  return withAcpHelper(driver, normalizedCwd, async (rpc, _initialized, updates) => {
    let loaded: Obj;
    try {
      loaded = object(await rpc.request('session/load', {
        sessionId: input.sessionId,
        cwd: normalizedCwd,
        mcpServers: [],
      }, { timeoutMs }));
    } catch (error) {
      if (error instanceof JsonlRpcError && error.code === AUTH_REQUIRED) {
        const spec = ACP_LAUNCH_SPECS[driver];
        throw new Error(`${spec.label} 需要先登录：请在终端运行 ${spec.command} 完成登录后重试`);
      }
      throw error;
    }
    const model = textOrNull(object(loaded.models).currentModelId)
      ?? array(loaded.configOptions).map(object).find((c) => c.category === 'model' || c.id === 'model')?.currentValue as string | undefined
      ?? null;
    const firstUser = updates
      .filter((u) => u.sessionUpdate === 'user_message_chunk')
      .map((u) => text(object(u.content).text))
      .join('');
    const title = textOrNull(input.title) || firstLine(firstUser).slice(0, 80) || '未命名会话';
    return {
      sessionId: input.sessionId,
      cwd: normalizedCwd,
      title,
      model: typeof model === 'string' && model.trim() ? model.trim() : null,
      updates,
    };
  }, { timeoutMs, ...(options.spawn ? { spawn: options.spawn } : {}) });
}
