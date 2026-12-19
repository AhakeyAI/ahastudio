import { DEFAULT_TASK_PRIORITY } from '../agent-runtime/admission.js';
import { isTaskId } from './workstream-tasks.js';
import { WorkstreamError, type WorkstreamTask, type WorkstreamTaskFieldValue } from './workstream-types.js';

/**
 * Task dependencies and priority, kept in two reserved task fields so no schema change is needed:
 * `blockedBy` ("TASK-1,TASK-3") and `priority` (urgent | high | normal | low). The host validates
 * them on write, refuses to dispatch a task whose blockers are not done, and starts waiting turns in
 * priority order.
 */
export const BLOCKED_BY_FIELD = 'blockedBy';
export const PRIORITY_FIELD = 'priority';
export const TASK_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type TaskPriority = typeof TASK_PRIORITIES[number];
const MAX_BLOCKERS = 32;

type ReadTask = (taskId: string) => WorkstreamTask | null;

export function taskPriorityRank(task: Pick<WorkstreamTask, 'fields'> | null | undefined): number {
  const rank = TASK_PRIORITIES.indexOf(String(task?.fields?.[PRIORITY_FIELD] ?? '').toLowerCase() as TaskPriority);
  return rank < 0 ? DEFAULT_TASK_PRIORITY : rank;
}

export function taskBlockerIds(task: Pick<WorkstreamTask, 'id' | 'fields'> | null | undefined): string[] {
  const raw = task?.fields?.[BLOCKED_BY_FIELD];
  if (typeof raw !== 'string') return [];
  return [...new Set(raw.split(/[\s,]+/).filter((id) => isTaskId(id) && id !== task!.id))];
}

/** Blockers that still hold the task back: anything not `done` (a deleted or missing blocker does not count). */
export function openBlockers(task: Pick<WorkstreamTask, 'id' | 'fields'>, read: ReadTask): WorkstreamTask[] {
  return taskBlockerIds(task).map(read).filter((t): t is WorkstreamTask => Boolean(t) && !t!.deletedAt && t!.status !== 'done');
}

function reaches(from: string, target: string, read: ReadTask, seen = new Set<string>()): boolean {
  if (from === target) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  return taskBlockerIds(read(from)).some((id) => reaches(id, target, read, seen));
}

/**
 * Validates `blockedBy` / `priority` given as tool arguments or as raw reserved fields and returns
 * the field changes that record them. `taskId` is null for a task being created.
 */
export function dependencyFieldPatch(
  taskId: string | null, args: { blockedBy?: unknown; priority?: unknown }, read: ReadTask,
): { fields: Record<string, WorkstreamTaskFieldValue>; removeFields: string[] } {
  const fields: Record<string, WorkstreamTaskFieldValue> = {};
  const removeFields: string[] = [];
  if (args.blockedBy !== undefined) {
    const list = args.blockedBy === null ? [] : Array.isArray(args.blockedBy) ? args.blockedBy : String(args.blockedBy).split(/[\s,]+/).filter(Boolean);
    const ids = [...new Set(list.map((id) => String(id).trim().toUpperCase()))];
    if (ids.length > MAX_BLOCKERS) throw new WorkstreamError('invalid_argument', `blockedBy 最多 ${MAX_BLOCKERS} 个任务。`);
    for (const id of ids) {
      if (!isTaskId(id)) throw new WorkstreamError('invalid_argument', `blockedBy 里的任务编号无效：${id}`);
      if (id === taskId) throw new WorkstreamError('invalid_argument', `${id} 不能依赖自己。`);
      const blocker = read(id);
      if (!blocker || blocker.deletedAt) throw new WorkstreamError('not_found', `blockedBy 里的任务不存在：${id}`);
      if (taskId && reaches(id, taskId, read)) throw new WorkstreamError('invalid_argument', `${id} 已经（直接或间接）依赖 ${taskId}，不能形成循环依赖。`);
    }
    if (ids.length) fields[BLOCKED_BY_FIELD] = ids.join(',');
    else removeFields.push(BLOCKED_BY_FIELD);
  }
  if (args.priority !== undefined) {
    const priority = args.priority === null ? 'normal' : String(args.priority).trim().toLowerCase();
    if (!TASK_PRIORITIES.includes(priority as TaskPriority)) {
      throw new WorkstreamError('invalid_argument', `priority 只能是 ${TASK_PRIORITIES.join(' | ')}：${String(args.priority)}`);
    }
    if (priority === 'normal') removeFields.push(PRIORITY_FIELD);
    else fields[PRIORITY_FIELD] = priority;
  }
  return { fields, removeFields };
}

/** Refuses to dispatch a task whose blockers are not done. */
export function assertTaskUnblocked(task: WorkstreamTask, read: ReadTask, verb: string): void {
  const open = openBlockers(task, read);
  if (!open.length) return;
  throw new WorkstreamError(
    'operation_rejected',
    `${task.id} 还被 ${open.map((t) => `${t.id}（${t.status}）`).join('、')} 阻塞，不能${verb}。先完成前置任务，或用 UpdateTask(blockedBy=[...]) 调整依赖。`,
    { reason: 'task_blocked', blockedBy: open.map((t) => t.id) },
  );
}
