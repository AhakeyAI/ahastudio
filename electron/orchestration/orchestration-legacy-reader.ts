/**
 * Read-only viewer for the retired v1 orchestration snapshot (invariant I10).
 *
 * The v1 runtime is gone; this module only reads `<userData>/orchestration-state.json`
 * so people can still inspect their historical runs, tasks and board posts. It never
 * writes, migrates, renames or otherwise touches the file, and it treats the content
 * as foreign data with defensive narrowing — old snapshots may predate any current type.
 */
import { readFileSync } from 'node:fs';

import type {
  LegacyOrchestrationArchive,
  LegacyOrchestrationBoardEntry,
  LegacyOrchestrationRunSummary,
  LegacyOrchestrationTaskSummary,
} from './orchestration-legacy-types.js';

export type {
  LegacyOrchestrationArchive,
  LegacyOrchestrationBoardEntry,
  LegacyOrchestrationRunSummary,
  LegacyOrchestrationTaskSummary,
} from './orchestration-legacy-types.js';

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asStringOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

const COMPLETED_TASK_STATUSES = new Set(['completed', 'done', 'integrated', 'finalized']);
const FAILED_TASK_STATUSES = new Set(['failed', 'cancelled', 'killed']);

/** Read the retired v1 snapshot without ever mutating it. Pure file read; no writes. */
export function readLegacyOrchestrationState(filePath: string): LegacyOrchestrationArchive {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return {
      status: 'missing',
      diagnostic: '未找到旧版编排历史文件。',
      version: null,
      runs: [],
      tasks: [],
      board: [],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {
      status: 'unreadable',
      diagnostic: '旧版编排历史文件已损坏，无法解析。',
      version: null,
      runs: [],
      tasks: [],
      board: [],
    };
  }

  const root = asRecord(parsed);
  if (!root || !Array.isArray(root.runs)) {
    return {
      status: 'unreadable',
      diagnostic: '旧版编排历史文件的格式无法识别。',
      version: null,
      runs: [],
      tasks: [],
      board: [],
    };
  }

  const tasks: LegacyOrchestrationTaskSummary[] = [];
  for (const entry of asArray(root.tasks)) {
    const task = asRecord(entry);
    if (!task) continue;
    const id = asString(task.id);
    const runId = asString(task.runId);
    if (!id || !runId) continue;
    tasks.push({
      id,
      runId,
      title: asString(task.taskTitle) ?? asString(task.displayName) ?? '(无标题任务)',
      status: asString(task.status) ?? 'unknown',
      createdAt: asString(task.createdAt),
    });
  }

  const runs: LegacyOrchestrationRunSummary[] = [];
  for (const entry of asArray(root.runs)) {
    const run = asRecord(entry);
    if (!run) continue;
    const id = asString(run.id);
    if (!id) continue;
    const runTasks = tasks.filter((task) => task.runId === id);
    runs.push({
      id,
      objective: asString(run.objective) ?? '(无目标说明)',
      status: asString(run.status) ?? 'unknown',
      createdAt: asString(run.createdAt),
      updatedAt: asString(run.updatedAt),
      endedAt: asString(run.endedAt),
      taskCount: runTasks.length,
      completedTaskCount: runTasks.filter((task) => COMPLETED_TASK_STATUSES.has(task.status)).length,
      failedTaskCount: runTasks.filter((task) => FAILED_TASK_STATUSES.has(task.status)).length,
    });
  }

  const board: LegacyOrchestrationBoardEntry[] = [];
  for (const entry of asArray(root.messages)) {
    const message = asRecord(entry);
    if (!message) continue;
    const id = asString(message.id);
    const runId = asString(message.runId);
    if (!id || !runId) continue;
    board.push({
      id,
      runId,
      seq: asNumber(message.boardSeq) ?? asNumber(message.seq) ?? 0,
      type: asStringOrEmpty(message.type),
      fromHandle: asStringOrEmpty(message.fromHandle),
      toHandle: asStringOrEmpty(message.toHandle),
      subject: asStringOrEmpty(message.subject),
      body: asStringOrEmpty(message.body),
      createdAt: asString(message.createdAt),
    });
  }
  board.sort((a, b) => a.seq - b.seq);

  return {
    status: 'ok',
    diagnostic: null,
    version: asNumber(root.version),
    runs,
    tasks,
    board,
  };
}
