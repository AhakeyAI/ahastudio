import type { WorkstreamStore } from './workstream-store.js';
import {
  WorkstreamError,
  type UnreadableWorkstreamTask,
  type WorkstreamTask,
  type WorkstreamTaskDeliveryTarget,
  type WorkstreamTaskFieldValue,
  type WorkstreamTaskLink,
  type WorkstreamTaskStatus,
} from './workstream-types.js';

const TASK_ID_RE = /^TASK-([1-9]\d{0,8})$/;
const FIELD_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const TASK_STATUSES: ReadonlySet<WorkstreamTaskStatus> = new Set(['todo', 'in_progress', 'in_review', 'done', 'canceled']);
const EXECUTION_MODES: ReadonlySet<WorkstreamTask['executionMode']> = new Set(['standalone', 'swarm']);
const DELIVERY_TARGETS: ReadonlySet<WorkstreamTaskDeliveryTarget> = new Set(['local-main', 'pr-only', 'none']);
const TERMINAL_STATUSES: ReadonlySet<WorkstreamTaskStatus> = new Set(['done', 'canceled']);
const MAX_LINKS = 200;
const MAX_FIELDS = 64;
const MAX_NOTES = 200_000;
/** Default page size and compact summary limits for MCP `ListTasks` (§5.2.2). */
export const DEFAULT_LIST_TASKS_LIMIT = 50;
export const MAX_LIST_TASKS_LIMIT = 200;
export const TASK_NOTES_PREVIEW_CHARS = 240;
/** Max closed (`done`/`canceled`) tasks returned on page 1 when `statuses` is omitted (§5.2.2). */
export const DEFAULT_CLOSED_TASKS_LIMIT = 10;

type CachedTask = { task: WorkstreamTask; version: number };
export function isTaskId(id: unknown): id is string {
  return typeof id === 'string' && TASK_ID_RE.test(id);
}

export function taskNumber(id: string): number {
  const match = TASK_ID_RE.exec(id);
  return match ? Number(match[1]) : 0;
}

/** Identity used to dedupe links: one link per (kind, target). */
export function taskLinkKey(link: Pick<WorkstreamTaskLink, 'kind'> & Partial<Record<string, unknown>>): string {
  switch (link.kind) {
    case 'session': return `session:${String(link.sessionId)}`;
    case 'pr': return `pr:${String(link.prUrl)}`;
    case 'document': return `document:${String(link.path)}`;
    case 'url': return `url:${String(link.url)}`;
    case 'experiment': return `experiment:${String(link.path)}`;
    case 'swarm': return `swarm:${String(link.swarmSessionId)}`;
    default: return `unknown:${JSON.stringify(link)}`;
  }
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function requireText(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || !value.trim()) throw new WorkstreamError('invalid_argument', `${field} 不能为空。`);
  if (value.length > max) throw new WorkstreamError('invalid_argument', `${field} 过长（上限 ${max} 字符）。`);
  return value.trim();
}

function optionalText(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new WorkstreamError('invalid_argument', `${field} 必须是字符串。`);
  if (value.length > max) throw new WorkstreamError('invalid_argument', `${field} 过长（上限 ${max} 字符）。`);
  return value;
}

function validateLink(link: unknown): WorkstreamTaskLink {
  const l = link as Record<string, unknown> | null;
  if (!l || typeof l !== 'object') throw new WorkstreamError('invalid_argument', '链接必须是对象。');
  const need = (key: string) => requireText(l[key], `link.${key}`, 2_000);
  const label = l.label === undefined ? {} : { label: requireText(l.label, 'link.label', 200) };
  switch (l.kind) {
    case 'session': return { kind: 'session', sessionId: need('sessionId'), ...label };
    case 'document': return { kind: 'document', path: need('path'), ...label };
    case 'url': return { kind: 'url', url: need('url'), ...label };
    case 'experiment': return { kind: 'experiment', path: need('path'), ...label };
    case 'swarm': return { kind: 'swarm', swarmSessionId: need('swarmSessionId'), ...label };
    case 'pr': {
      if (l.state !== undefined && !['open', 'merged', 'closed'].includes(l.state as string)) {
        throw new WorkstreamError('invalid_argument', `无效的 PR 状态：${String(l.state)}`);
      }
      return {
        kind: 'pr',
        prUrl: need('prUrl'),
        ...(l.title === undefined ? {} : { title: requireText(l.title, 'link.title', 300) }),
        ...(l.state === undefined ? {} : { state: l.state as 'open' | 'merged' | 'closed' }),
      };
    }
    default:
      throw new WorkstreamError('invalid_argument', `无效的链接类型：${String(l.kind)}`);
  }
}

function validateFields(fields: unknown): Record<string, WorkstreamTaskFieldValue> {
  if (fields === undefined) return {};
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new WorkstreamError('invalid_argument', 'fields 必须是对象。');
  }
  const out: Record<string, WorkstreamTaskFieldValue> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!FIELD_KEY_RE.test(key)) throw new WorkstreamError('invalid_argument', `无效的字段名：${key}`);
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new WorkstreamError('invalid_argument', `字段 ${key} 只能是字符串、数字、布尔或 null。`);
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new WorkstreamError('invalid_argument', `字段 ${key} 必须是有限数字。`);
    }
    if (typeof value === 'string' && value.length > 2_000) {
      throw new WorkstreamError('invalid_argument', `字段 ${key} 过长。`);
    }
    out[key] = value as WorkstreamTaskFieldValue;
  }
  return out;
}

function mergeLinks(current: WorkstreamTaskLink[], add: WorkstreamTaskLink[], remove: string[]): WorkstreamTaskLink[] {
  const removeKeys = new Set(remove);
  const byKey = new Map<string, WorkstreamTaskLink>();
  for (const link of current) if (!removeKeys.has(taskLinkKey(link))) byKey.set(taskLinkKey(link), link);
  // Re-adding the same target replaces it in place (label / PR state updates), never duplicates.
  for (const link of add) byKey.set(taskLinkKey(link), link);
  return [...byKey.values()];
}

export interface CreateTaskInput {
  title: string;
  notes?: string;
  status?: WorkstreamTaskStatus;
  stage?: string;
  fields?: Record<string, WorkstreamTaskFieldValue>;
  executionMode?: WorkstreamTask['executionMode'];
  repoId?: string | null;
  assigneeAgentId?: string | null;
  swarmSessionId?: string | null;
  deliveryTarget?: WorkstreamTaskDeliveryTarget;
  links?: WorkstreamTaskLink[];
  createdBySessionId?: string | null;
}

export interface UpdateTaskPatch {
  title?: string;
  notes?: string;
  status?: WorkstreamTaskStatus;
  /** `null` clears the stage. */
  stage?: string | null;
  /** Shallow-merged into the existing fields. */
  fields?: Record<string, WorkstreamTaskFieldValue>;
  removeFields?: string[];
  executionMode?: WorkstreamTask['executionMode'];
  repoId?: string | null;
  assigneeAgentId?: string | null;
  swarmSessionId?: string | null;
  deliveryTarget?: WorkstreamTaskDeliveryTarget;
  addLinks?: WorkstreamTaskLink[];
  /** Links to drop, matched by kind + target (label ignored). */
  removeLinks?: Array<Partial<WorkstreamTaskLink> & Pick<WorkstreamTaskLink, 'kind'>>;
}

export interface ListTasksFilter {
  statuses?: WorkstreamTaskStatus[];
  repoId?: string | null;
  stage?: string;
  /** Case-insensitive match against id, title and notes. */
  query?: string;
  /** Every listed field must equal the task's value. */
  fields?: Record<string, WorkstreamTaskFieldValue>;
  includeDeleted?: boolean;
}

export type CompactWorkstreamTask = Omit<WorkstreamTask, 'notes'> & {
  notesPreview: string;
  notesTruncated: boolean;
  notesLength: number;
};

export interface ListTasksPageOptions extends ListTasksFilter {
  limit?: number;
  cursor?: string | null;
  includeNotes?: boolean;
  closedFoldLimit?: number;
}

export interface ListTasksPageResult {
  tasks: Array<CompactWorkstreamTask | WorkstreamTask>;
  unreadable: UnreadableWorkstreamTask[];
  total: number;
  counts: { active: number; done: number; canceled: number };
  hasMore: boolean;
  nextCursor: string | null;
  foldedClosedCount: number;
  note?: string;
}

/** Compact notes preview capped at `maxChars` Unicode code points (§5.2.2). */
export function summarizeTaskNotes(notes: string, maxChars = TASK_NOTES_PREVIEW_CHARS): { notesPreview: string; notesTruncated: boolean } {
  const trimmed = notes.trim();
  const chars = [...trimmed];
  if (chars.length <= maxChars) return { notesPreview: trimmed, notesTruncated: false };
  return {
    notesPreview: `${chars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()}…`,
    notesTruncated: true,
  };
}

function parseListTasksCursor(cursor: string | null | undefined): number {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  const match = /^(?:offset:)?(\d+)$/.exec(String(cursor).trim());
  if (!match) throw new WorkstreamError('invalid_argument', `无效的 ListTasks cursor：${String(cursor)}`);
  const offset = Number(match[1]);
  if (!Number.isSafeInteger(offset) || offset < 0) {
    throw new WorkstreamError('invalid_argument', `无效的 ListTasks cursor：${String(cursor)}`);
  }
  return offset;
}

export class WorkstreamTaskStore {
  private readonly cache = new Map<string, Map<string, CachedTask>>();
  constructor(private readonly store: WorkstreamStore, private readonly now: () => number = () => Date.now()) {}

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }
  private requireWorkstream(workstreamId: string): void {
    if (!this.store.getWorkstream(workstreamId)) {
      throw new WorkstreamError('not_found', `Workstream 不存在：${workstreamId}`);
    }
  }

  invalidate(id: string): void { this.cache.delete(id); }
  private tasksFor(id: string): Map<string, CachedTask> {
    this.requireWorkstream(id);
    const existing = this.cache.get(id);
    if (existing) return existing;
    const tasks = new Map<string, CachedTask>();
    for (const row of this.store.initialTasks.get(id) ?? []) {
      const { number: _number, version, ...data } = row;
      // SAFETY: task fields and links are validated on write, with SQLite timestamps and null optionals normalized here.
      const task = { ...data, fields: Object.keys(row.fields).length ? row.fields : undefined,
        createdAt: new Date(row.createdAt).toISOString(), updatedAt: new Date(row.updatedAt).toISOString(),
        completedAt: row.completedAt === null ? null : new Date(row.completedAt).toISOString(),
        deletedAt: row.deletedAt === null ? undefined : new Date(row.deletedAt).toISOString(), stage: row.stage ?? undefined } as unknown as WorkstreamTask;
      tasks.set(task.id, { task, version });
    }
    this.store.initialTasks.delete(id);
    this.cache.set(id, tasks);
    return tasks;
  }
  private validateRepo(workstreamId: string, repoId: string | null | undefined): void {
    if (repoId === undefined || repoId === null) return;
    if (!this.store.getWorkstream(workstreamId)?.repos.some((r) => r.repoId === repoId)) {
      throw new WorkstreamError('invalid_argument', `仓库未绑定：${repoId}`);
    }
  }

  private validateAssignee(workstreamId: string, agentId: string | null | undefined): void {
    if (agentId === undefined || agentId === null) return;
    if (!this.store.getAgent(workstreamId, agentId)) {
      throw new WorkstreamError('invalid_argument', `Agent 不存在：${agentId}`);
    }
  }

  private validateSwarm(workstreamId: string, swarmId: string | null | undefined): void {
    if (swarmId === undefined || swarmId === null) return;
    if (typeof swarmId !== 'string' || !this.store.hasSwarm(workstreamId, swarmId)) {
      throw new WorkstreamError('invalid_argument', `Swarm 不存在：${String(swarmId)}`);
    }
  }

  private static validateEnum<T extends string>(set: ReadonlySet<T>, value: T | undefined, field: string): void {
    if (value !== undefined && !set.has(value)) {
      throw new WorkstreamError('invalid_argument', `无效的 ${field}：${String(value)}`);
    }
  }

  createTask(workstreamId: string, input: CreateTaskInput): WorkstreamTask {
    this.store.assertWritable(workstreamId);
    const tasks = this.tasksFor(workstreamId);
    const title = requireText(input.title, 'title', 200);
    const notes = optionalText(input.notes, 'notes', MAX_NOTES);
    WorkstreamTaskStore.validateEnum(TASK_STATUSES, input.status, 'status');
    WorkstreamTaskStore.validateEnum(EXECUTION_MODES, input.executionMode, 'executionMode');
    WorkstreamTaskStore.validateEnum(DELIVERY_TARGETS, input.deliveryTarget, 'deliveryTarget');
    const fields = validateFields(input.fields);
    if (Object.keys(fields).length > MAX_FIELDS) throw new WorkstreamError('invalid_argument', `fields 最多 ${MAX_FIELDS} 个。`);
    const links = mergeLinks([], (input.links ?? []).map(validateLink), []);
    if (links.length > MAX_LINKS) throw new WorkstreamError('invalid_argument', `links 最多 ${MAX_LINKS} 个。`);
    const stage = input.stage === undefined ? undefined : requireText(input.stage, 'stage', 64);
    const repoId = input.repoId === undefined ? this.store.getWorkstream(workstreamId)!.primaryRepoId : input.repoId;
    this.validateRepo(workstreamId, repoId);
    this.validateAssignee(workstreamId, input.assigneeAgentId);
    this.validateSwarm(workstreamId, input.swarmSessionId);

    const number = this.store.allocateTaskNumber(workstreamId);
    const at = this.nowIso();
    const status = input.status ?? 'todo';
    const task: WorkstreamTask = {
      id: `TASK-${number}`,
      workstreamId,
      title,
      notes,
      status,
      ...(stage !== undefined ? { stage } : {}),
      ...(Object.keys(fields).length ? { fields } : {}),
      executionMode: input.executionMode ?? 'standalone',
      repoId: repoId ?? null,
      assigneeAgentId: input.assigneeAgentId ?? null,
      swarmSessionId: input.swarmSessionId ?? null,
      deliveryTarget: input.deliveryTarget ?? 'none',
      links,
      createdBySessionId: input.createdBySessionId ?? null,
      createdAt: at,
      updatedAt: at,
      completedAt: TERMINAL_STATUSES.has(status) ? at : null,
    };
    this.store.stage({ method: 'createTask', allocated: number, input: { ...task, at: Date.parse(at), links: task.links.map(link => ({ ...link })) } });
    tasks.set(task.id, { task, version: 1 });
    this.store.notifyChanged(workstreamId, 'task:created', task.id);
    this.store.appendBoardEvent(workstreamId, {
      kind: 'task-transition',
      from: 'host',
      taskId: task.id,
      summary: `${task.id} 已创建（${status}）：${title}`,
      refs: [{ type: 'task', value: task.id }],
    });
    return clone(task);
  }

  readTask(workstreamId: string, taskId: string, opts: { includeDeleted?: boolean } = {}): WorkstreamTask | null {
    if (!isTaskId(taskId)) return null;
    const cached = this.tasksFor(workstreamId).get(taskId);
    if (!cached?.task || (cached.task.deletedAt && !opts.includeDeleted)) return null;
    return clone(cached.task);
  }

  listUnreadable(_id: string): UnreadableWorkstreamTask[] { return []; }
  isTaskReadOnly(id: string, _task: string): boolean { return this.store.isWorkstreamReadOnly(id); }
  private requireWritableTask(workstreamId: string, taskId: string): CachedTask {
    this.store.assertWritable(workstreamId);
    const cached = isTaskId(taskId) ? this.tasksFor(workstreamId).get(taskId) : undefined;
    if (!cached || cached.task.deletedAt) throw new WorkstreamError('not_found', `任务不存在：${taskId}`);
    return cached;
  }

  updateTask(workstreamId: string, taskId: string, patch: UpdateTaskPatch): WorkstreamTask {
    const cached = this.requireWritableTask(workstreamId, taskId);
    const current = cached.task;
    WorkstreamTaskStore.validateEnum(TASK_STATUSES, patch.status, 'status');
    WorkstreamTaskStore.validateEnum(EXECUTION_MODES, patch.executionMode, 'executionMode');
    WorkstreamTaskStore.validateEnum(DELIVERY_TARGETS, patch.deliveryTarget, 'deliveryTarget');
    const repoChanged = patch.repoId !== undefined && patch.repoId !== current.repoId;
    if (repoChanged) this.validateRepo(workstreamId, patch.repoId);
    if (patch.assigneeAgentId !== undefined && patch.assigneeAgentId !== current.assigneeAgentId) {
      this.validateAssignee(workstreamId, patch.assigneeAgentId);
    }
    const swarmChanged = patch.swarmSessionId !== undefined && patch.swarmSessionId !== current.swarmSessionId;
    if (swarmChanged) this.validateSwarm(workstreamId, patch.swarmSessionId);

    const next: WorkstreamTask = clone(current);
    if (patch.title !== undefined) next.title = requireText(patch.title, 'title', 200);
    if (patch.notes !== undefined) next.notes = optionalText(patch.notes, 'notes', MAX_NOTES);
    if (patch.stage !== undefined) {
      if (patch.stage === null) delete next.stage;
      else next.stage = requireText(patch.stage, 'stage', 64);
    }
    if (patch.fields !== undefined || patch.removeFields !== undefined) {
      const fields = { ...(next.fields ?? {}), ...validateFields(patch.fields) };
      for (const key of patch.removeFields ?? []) delete fields[key];
      if (Object.keys(fields).length > MAX_FIELDS) throw new WorkstreamError('invalid_argument', `fields 最多 ${MAX_FIELDS} 个。`);
      if (Object.keys(fields).length) next.fields = fields;
      else delete next.fields;
    }
    if (patch.executionMode !== undefined) next.executionMode = patch.executionMode;
    if (patch.repoId !== undefined) next.repoId = patch.repoId;
    if (patch.assigneeAgentId !== undefined) next.assigneeAgentId = patch.assigneeAgentId;
    if (patch.swarmSessionId !== undefined) next.swarmSessionId = patch.swarmSessionId;
    if (patch.deliveryTarget !== undefined) next.deliveryTarget = patch.deliveryTarget;
    if (patch.addLinks !== undefined || patch.removeLinks !== undefined) {
      const add = (patch.addLinks ?? []).map(validateLink);
      const remove = (patch.removeLinks ?? []).map((l) => taskLinkKey(l));
      next.links = mergeLinks(next.links, add, remove);
      if (next.links.length > MAX_LINKS) throw new WorkstreamError('invalid_argument', `links 最多 ${MAX_LINKS} 个。`);
    }
    const at = this.nowIso();
    const statusChanged = patch.status !== undefined && patch.status !== current.status;
    if (statusChanged) {
      next.status = patch.status!;
      next.completedAt = TERMINAL_STATUSES.has(next.status) ? at : null;
    }
    next.updatedAt = at;

    this.store.stage({ method: 'updateTask', input: { workstreamId, taskId, expectedVersion: cached.version++, at: Date.parse(at),
      patch: { title: next.title, notes: next.notes, status: next.status, stage: next.stage ?? null, fields: next.fields ?? {},
        executionMode: next.executionMode,
        ...(repoChanged ? { repoId: next.repoId } : {}),
        ...(patch.assigneeAgentId !== undefined && next.assigneeAgentId !== current.assigneeAgentId ? { assigneeAgentId: next.assigneeAgentId } : {}),
        ...(swarmChanged ? { swarmSessionId: next.swarmSessionId } : {}),
        deliveryTarget: next.deliveryTarget, links: next.links.map(link => ({ ...link })) } } });
    cached.task = next;
    this.store.notifyChanged(workstreamId, 'task:updated', taskId);
    if (statusChanged) {
      this.store.appendBoardEvent(workstreamId, {
        kind: 'task-transition',
        from: 'host',
        taskId,
        summary: `${taskId}：${current.status} → ${next.status}`,
        refs: [{ type: 'task', value: taskId }],
      });
    }
    return clone(next);
  }

  /** Live (not deleted) tasks per status, without cloning them (sidebar counters). */
  statusCounts(workstreamId: string): Partial<Record<WorkstreamTask['status'], number>> {
    const counts: Partial<Record<WorkstreamTask['status'], number>> = {};
    for (const { task } of this.tasksFor(workstreamId).values()) {
      if (task && !task.deletedAt) counts[task.status] = (counts[task.status] ?? 0) + 1;
    }
    return counts;
  }

  listTasks(workstreamId: string, filter: ListTasksFilter = {}): WorkstreamTask[] {
    const statuses = filter.statuses ? new Set(filter.statuses) : null;
    const query = filter.query?.trim().toLowerCase();
    return [...this.tasksFor(workstreamId).values()]
      .map((c) => c.task)
      .filter((t): t is WorkstreamTask => t !== null)
      .filter((t) => filter.includeDeleted || !t.deletedAt)
      .filter((t) => !statuses || statuses.has(t.status))
      .filter((t) => filter.repoId === undefined || t.repoId === filter.repoId)
      .filter((t) => filter.stage === undefined || t.stage === filter.stage)
      .filter((t) => !query || `${t.id}\n${t.title}\n${t.notes}`.toLowerCase().includes(query))
      .filter((t) => !filter.fields || Object.entries(filter.fields).every(([k, v]) => (t.fields ?? {})[k] === v))
      .sort((a, b) => taskNumber(a.id) - taskNumber(b.id))
      .map(clone);
  }

  /**
   * Context-budgeted task listing for MCP callers (§5.2.2): paginates with `limit` (default 50) +
   * `cursor`, returns ≤ 240-char `notesPreview` unless `includeNotes: true`, and folds excess
   * `done`/`canceled` tasks on page 1 when `statuses` is not explicitly specified.
   */
  listTasksPage(workstreamId: string, opts: ListTasksPageOptions = {}): ListTasksPageResult {
    const rawLimit = opts.limit === undefined ? DEFAULT_LIST_TASKS_LIMIT : Number(opts.limit);
    if (!Number.isFinite(rawLimit) || !Number.isInteger(rawLimit) || rawLimit < 1) {
      throw new WorkstreamError('invalid_argument', `ListTasks limit 必须是正整数（收到 ${String(opts.limit)}）。`);
    }
    const limit = Math.min(rawLimit, MAX_LIST_TASKS_LIMIT);
    const offset = parseListTasksCursor(opts.cursor);
    const includeNotes = opts.includeNotes === true;
    const closedFoldLimit = Math.max(0, opts.closedFoldLimit ?? DEFAULT_CLOSED_TASKS_LIMIT);

    const matched = this.listTasks(workstreamId, opts);
    const active = matched.filter((t) => !TERMINAL_STATUSES.has(t.status));
    const closed = matched.filter((t) => TERMINAL_STATUSES.has(t.status));
    const counts = {
      active: active.length,
      done: closed.filter((t) => t.status === 'done').length,
      canceled: closed.filter((t) => t.status === 'canceled').length,
    };

    const explicitStatuses = Boolean(opts.statuses && opts.statuses.length > 0);
    // Without explicit statuses, show active tasks first and fold excess closed tasks on page 1.
    const ordered = explicitStatuses ? matched : [...active, ...closed];
    let pageEnd = Math.min(ordered.length, offset + limit);
    let foldedClosedCount = 0;
    if (!explicitStatuses && offset === 0 && closed.length > closedFoldLimit) {
      const cappedEnd = Math.min(pageEnd, active.length + closedFoldLimit);
      // Only report folding when closedFoldLimit actually truncated the page earlier than `limit` allowed.
      if (cappedEnd < pageEnd) {
        const includedClosed = Math.max(0, cappedEnd - active.length);
        pageEnd = cappedEnd;
        foldedClosedCount = closed.length - includedClosed;
      }
    }

    const slice = ordered.slice(offset, pageEnd);
    const hasMore = pageEnd < ordered.length;
    const nextCursor = hasMore ? `offset:${pageEnd}` : null;
    const tasks: Array<CompactWorkstreamTask | WorkstreamTask> = includeNotes
      ? slice
      : slice.map((task) => {
        const { notes, ...rest } = task;
        const { notesPreview, notesTruncated } = summarizeTaskNotes(notes);
        return { ...rest, notesPreview, notesTruncated, notesLength: notes.length };
      });

    const notes: string[] = [];
    if (foldedClosedCount > 0) {
      notes.push(`已默认折叠其余 ${foldedClosedCount} 条已完成/已取消任务（共 done=${counts.done}、canceled=${counts.canceled}）；传 cursor="${nextCursor}" 或显式指定 statuses=["done","canceled"] 查看全部。`);
    } else if (hasMore) {
      notes.push(`共 ${ordered.length} 条任务，当前返回 ${tasks.length} 条；传 cursor="${nextCursor}" 查看下一页。`);
    }
    if (!includeNotes && tasks.some((t) => 'notesTruncated' in t && t.notesTruncated)) {
      notes.push('默认仅返回 ≤240 字 notesPreview；查看完整正文请调用 ReadTask(taskId) 或传 includeNotes=true。');
    }

    return {
      tasks,
      unreadable: this.listUnreadable(workstreamId),
      total: ordered.length,
      counts,
      hasMore,
      nextCursor,
      foldedClosedCount,
      ...(notes.length ? { note: notes.join(' ') } : {}),
    };
  }

  deleteTask(workstreamId: string, taskId: string): boolean {
    this.store.assertWritable(workstreamId);
    const tasks = this.tasksFor(workstreamId);
    const cached = isTaskId(taskId) ? tasks.get(taskId) : undefined;
    if (!cached || cached.task.deletedAt) return false;
    const at = this.now();
    this.store.stage({ method: 'deleteTask', input: { workstreamId, taskId, at, expectedVersion: cached.version++ } });
    cached.task.deletedAt = cached.task.updatedAt = new Date(at).toISOString();
    this.store.appendBoardEvent(workstreamId, {
      kind: 'task-transition',
      from: 'host',
      taskId,
      summary: taskId + ' 已删除（可在已删除列表查看）',
      refs: [{ type: 'task', value: taskId }],
    });
    return true;
  }
}
