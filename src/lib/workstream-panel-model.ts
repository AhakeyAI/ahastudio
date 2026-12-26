// Pure view models for the fused 5-Tab Workstream right panel (W2b):
// Overview task grouping & filters, unified Board feed, 4-tier Members, Shared File Space
// document tree / heading anchors / text diff, Star + Sub-Hive Graph,
// and Workstream + Orchestration persistence health banners.
import type {
  OrchestrationPersistenceHealth,
  SharedDocComment,
  SharedSpaceDocument,
  SwarmMemberView,
  SwarmPost,
  WorkstreamAgentView,
  WorkstreamBoardEvent,
  WorkstreamTask,
  WorkstreamTaskStatus,
} from '../types';
import type { DiffLine } from './git-panel-model';

// 1. Overview: Workstream Tasks grouping, dual icons, filters & persistence ----------------------

export type TaskGroupKey = 'waiting_on_you' | 'in_review' | 'in_progress' | 'todo' | 'done' | 'canceled';

export const TASK_GROUP_ORDER: readonly TaskGroupKey[] = [
  'waiting_on_you',
  'in_review',
  'in_progress',
  'todo',
  'done',
  'canceled',
];

export const TASK_GROUP_LABELS: Record<TaskGroupKey, string> = {
  waiting_on_you: '等你处理',
  in_review: '待审核',
  in_progress: '进行中',
  todo: '待办',
  done: '已完成',
  canceled: '已取消',
};

/** English status labels for the Factory-style task list, board columns, and filter menu. */
export const TASK_STATUS_EN_LABELS: Record<WorkstreamTaskStatus, string> = {
  todo: '待办',
  in_progress: '进行中',
  in_review: '待审核',
  done: '已完成',
  canceled: '已取消',
};

export const TASK_GROUP_DEFAULT_VISIBLE = 5;

export const BOARD_COLUMN_STATUSES: readonly WorkstreamTaskStatus[] = [
  'todo',
  'in_progress',
  'in_review',
  'done',
  'canceled',
];

export function taskNumberOf(taskId: string): number {
  const m = /^TASK-(\d+)$/.exec(taskId);
  return m ? Number(m[1]) : 0;
}

/** All agents associated with a task (direct assignee, taskId link, session link, or nested Swarm). */
export function taskAssociatedAgents(
  task: WorkstreamTask,
  agents: readonly WorkstreamAgentView[],
): WorkstreamAgentView[] {
  const sessionIds = new Set(
    task.links
      .filter((l): l is { kind: 'session'; sessionId: string; label?: string } => l.kind === 'session')
      .map((l) => l.sessionId),
  );
  return agents.filter((agent) => {
    if (agent.role === 'orchestrator') return false;
    if (agent.id === task.assigneeAgentId) return true;
    if (agent.taskId === task.id) return true;
    if (sessionIds.has(agent.id)) return true;
    if (task.swarmSessionId && agent.swarmSessionId === task.swarmSessionId) return true;
    return false;
  });
}

export interface TaskWorktreeRef {
  workstreamId: string;
  agentId: string;
  handle: string;
  branch: string | null;
  worktreePath: string;
  /** Root of the repository bound to the agent's repo id, when the Workstream still binds it. */
  repoRootPath: string | null;
  archived: boolean;
}

/**
 * Isolated worktrees (and their branches) of the agents working on a task, for the Changes / Worktrees
 * shortcuts. Worktrees deleted from disk are skipped; managed commits/merges follow ADR D7.1 ceilings.
 */
export function taskWorktreeRefs(
  task: WorkstreamTask,
  agents: readonly WorkstreamAgentView[],
  repos: readonly { repoId: string; rootPath: string }[] = [],
): TaskWorktreeRef[] {
  const seen = new Set<string>();
  const refs: TaskWorktreeRef[] = [];
  for (const agent of taskAssociatedAgents(task, agents)) {
    if (agent.archived === 'computer-deleted' || agent.workspaceMode !== 'worktree' || !agent.worktreePath) continue;
    if (seen.has(agent.worktreePath)) continue;
    seen.add(agent.worktreePath);
    const repoRootPath = repos.find((repo) => repo.repoId === (agent.repoId ?? task.repoId))?.rootPath ?? null;
    refs.push({
      workstreamId: agent.workstreamId, agentId: agent.id, handle: agent.handle, branch: agent.branch,
      worktreePath: agent.worktreePath, repoRootPath, archived: Boolean(agent.archived),
    });
  }
  return refs;
}

/** True when any associated non-archived agent is waiting on the person (permission / ask-user / unknown outcome). */
export function isAgentWaitingOnYou(agent: Pick<WorkstreamAgentView, 'archived' | 'waitingOn' | 'pendingPermissions' | 'lastOutcomeUnknown'>): boolean {
  if (agent.archived) return false;
  return agent.waitingOn !== null || (agent.pendingPermissions?.length ?? 0) > 0 || agent.lastOutcomeUnknown === true;
}

/** Cross-status "Waiting on you" predicate derived from associated agents (never a separate task status). */
export function isTaskWaitingOnYou(task: WorkstreamTask, agents: readonly WorkstreamAgentView[]): boolean {
  return taskAssociatedAgents(task, agents).some(isAgentWaitingOnYou);
}

/**
 * Deduplicated badge count for the Overview tab: tasks that are Waiting on you OR `in_review`.
 * A task satisfying both is counted once.
 */
export function overviewAttentionBadgeCount(
  tasks: readonly WorkstreamTask[],
  agents: readonly WorkstreamAgentView[],
): number {
  let count = 0;
  for (const task of tasks) {
    if (task.status === 'in_review' || isTaskWaitingOnYou(task, agents)) count += 1;
  }
  return count;
}

/**
 * Dual-state icon for `in_progress` tasks:
 * - `'running'` (pulsing dot): at least one associated non-archived agent is currently running;
 * - `'idle'` (half-filled ring): all associated agents are idle (or none assigned).
 */
export function inProgressIconState(
  task: WorkstreamTask,
  agents: readonly WorkstreamAgentView[],
): 'running' | 'idle' {
  const active = taskAssociatedAgents(task, agents).filter((a) => !a.archived);
  return active.some((a) => a.status === 'running') ? 'running' : 'idle';
}

export interface OverviewTaskPrefs {
  query: string;
  statuses: WorkstreamTaskStatus[];
  /** `''` = all, `'unassigned'` = unassigned, otherwise agent id. */
  agentFilter: string;
  sortBy: 'updatedAt' | 'createdAt';
  viewMode: 'list' | 'board';
}

export const DEFAULT_OVERVIEW_TASK_PREFS: OverviewTaskPrefs = {
  query: '',
  statuses: [],
  agentFilter: '',
  sortBy: 'updatedAt',
  viewMode: 'list',
};

export const OVERVIEW_PREFS_STORAGE_KEY = 'aha.workstream.overviewPrefs.v1';

const VALID_TASK_STATUSES = new Set<string>(['todo', 'in_progress', 'in_review', 'done', 'canceled']);

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function loadOverviewTaskPrefs(
  storage: StorageLike | null | undefined,
  key = OVERVIEW_PREFS_STORAGE_KEY,
): OverviewTaskPrefs {
  if (!storage) return { ...DEFAULT_OVERVIEW_TASK_PREFS };
  try {
    const raw = storage.getItem(key);
    if (!raw) return { ...DEFAULT_OVERVIEW_TASK_PREFS };
    const parsed = JSON.parse(raw) as Partial<OverviewTaskPrefs> | null;
    if (!parsed || typeof parsed !== 'object') return { ...DEFAULT_OVERVIEW_TASK_PREFS };
    const statuses = Array.isArray(parsed.statuses)
      ? parsed.statuses.filter((s): s is WorkstreamTaskStatus => typeof s === 'string' && VALID_TASK_STATUSES.has(s))
      : [];
    return {
      query: typeof parsed.query === 'string' ? parsed.query : '',
      statuses: [...new Set(statuses)],
      agentFilter: typeof parsed.agentFilter === 'string' ? parsed.agentFilter : '',
      sortBy: parsed.sortBy === 'createdAt' ? 'createdAt' : 'updatedAt',
      viewMode: parsed.viewMode === 'board' ? 'board' : 'list',
    };
  } catch {
    return { ...DEFAULT_OVERVIEW_TASK_PREFS };
  }
}

export function saveOverviewTaskPrefs(
  storage: StorageLike | null | undefined,
  prefs: OverviewTaskPrefs,
  key = OVERVIEW_PREFS_STORAGE_KEY,
): void {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(prefs));
  } catch {
    // Ignore quota or storage errors in restricted contexts.
  }
}

export function resolveEffectiveAgentFilter(
  agentFilter: string,
  agents: readonly Pick<WorkstreamAgentView, 'id'>[],
): string {
  if (!agentFilter || agentFilter === 'unassigned') return agentFilter;
  return agents.some((a) => a.id === agentFilter) ? agentFilter : '';
}

export function filterAndSortTasks(
  tasks: readonly WorkstreamTask[],
  agents: readonly WorkstreamAgentView[],
  prefs: OverviewTaskPrefs,
): WorkstreamTask[] {
  const q = prefs.query.trim().toLowerCase();
  const statusSet = prefs.statuses.length > 0 ? new Set(prefs.statuses) : null;
  return tasks
    .filter((task) => {
      if (statusSet && !statusSet.has(task.status)) return false;
      if (q && !`${task.id}\n${task.title}\n${task.notes}`.toLowerCase().includes(q)) return false;
      if (prefs.agentFilter) {
        const assocAll = taskAssociatedAgents(task, agents);
        if (prefs.agentFilter === 'unassigned') {
          const assocActive = assocAll.filter((a) => !a.archived);
          if (task.assigneeAgentId || assocActive.length > 0) return false;
        } else if (task.assigneeAgentId !== prefs.agentFilter && !assocAll.some((a) => a.id === prefs.agentFilter)) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => {
      const ta = Date.parse(prefs.sortBy === 'createdAt' ? a.createdAt : a.updatedAt) || 0;
      const tb = Date.parse(prefs.sortBy === 'createdAt' ? b.createdAt : b.updatedAt) || 0;
      if (tb !== ta) return tb - ta;
      return taskNumberOf(b.id) - taskNumberOf(a.id);
    });
}

export interface OverviewTaskGroup {
  key: TaskGroupKey;
  label: string;
  tasks: WorkstreamTask[];
  defaultCollapsed: boolean;
  defaultVisibleLimit: number;
}

/**
 * Groups tasks in priority order:
 * `Waiting on you` (pinned cross-status) → `in_review` → `in_progress` → `todo` → `done` → `canceled`.
 * Empty groups are omitted; every group starts expanded and shows 5 rows before a `Show N more` row.
 */
export function groupOverviewTasks(
  tasks: readonly WorkstreamTask[],
  agents: readonly WorkstreamAgentView[],
): OverviewTaskGroup[] {
  const buckets = new Map<TaskGroupKey, WorkstreamTask[]>();
  for (const key of TASK_GROUP_ORDER) buckets.set(key, []);
  for (const task of tasks) {
    if (isTaskWaitingOnYou(task, agents)) {
      buckets.get('waiting_on_you')!.push(task);
    } else {
      buckets.get(task.status)!.push(task);
    }
  }
  const groups: OverviewTaskGroup[] = [];
  for (const key of TASK_GROUP_ORDER) {
    const items = buckets.get(key)!;
    if (items.length === 0) continue;
    groups.push({
      key,
      label: TASK_GROUP_LABELS[key],
      tasks: items,
      defaultCollapsed: false,
      defaultVisibleLimit: TASK_GROUP_DEFAULT_VISIBLE,
    });
  }
  return groups;
}

export interface BoardTaskColumn {
  status: WorkstreamTaskStatus;
  tasks: WorkstreamTask[];
}

export function deriveReadOnlyTaskBoardColumns(tasks: readonly WorkstreamTask[]): BoardTaskColumn[] {
  return BOARD_COLUMN_STATUSES.map((status) => ({
    status,
    tasks: tasks.filter((t) => t.status === status),
  }));
}

// 2. Unified Board: WorkstreamBoardEvent + SwarmPost ---------------------------------------------

export interface UnifiedBoardEntry {
  id: string;
  source: 'workstream' | 'swarm';
  seq: number;
  swarmSeq?: number;
  kind: WorkstreamBoardEvent['kind'];
  taskId: string | null;
  swarmSessionId: string | null;
  channel: string;
  from: string;
  to: string[];
  text: string;
  refs: Array<{ type: 'task' | 'doc' | 'seq' | 'pr'; value: string }>;
  isDone: boolean;
  createdAt: string;
  rawSwarmPost?: SwarmPost;
}

export interface UnifiedBoardFilter {
  query: string;
  channel: string | null;
  member: string | null;
  taskId: string | null;
}

export const EMPTY_UNIFIED_BOARD_FILTER: UnifiedBoardFilter = {
  query: '',
  channel: null,
  member: null,
  taskId: null,
};

/**
 * Merges `WorkstreamBoardEvent`s and live nested `SwarmPost`s into one chronological stream.
 * Projected `swarm-post` board events whose `(swarmSessionId, swarmSeq)` already exist in
 * `swarmPosts` are replaced by the richer live `SwarmPost` (preserving its `taskId` and `refs`).
 */
export function mergeUnifiedBoardEntries(opts: {
  events: readonly WorkstreamBoardEvent[];
  swarmPosts?: readonly SwarmPost[];
  swarmSessionId?: string | null;
  swarmTaskId?: string | null;
}): UnifiedBoardEntry[] {
  const swarmPosts = opts.swarmPosts ?? [];
  const liveSwarmSeqs = new Set(swarmPosts.map((p) => p.seq));
  const projectedBySeq = new Map<number, WorkstreamBoardEvent>();
  const merged: UnifiedBoardEntry[] = [];

  for (const event of opts.events) {
    if (
      event.kind === 'swarm-post' &&
      opts.swarmSessionId &&
      event.swarmSessionId === opts.swarmSessionId &&
      typeof event.swarmSeq === 'number' &&
      liveSwarmSeqs.has(event.swarmSeq)
    ) {
      projectedBySeq.set(event.swarmSeq, event);
      continue;
    }
    merged.push({
      id: `ws-${event.seq}`,
      source: 'workstream',
      seq: event.seq,
      ...(event.swarmSeq !== undefined ? { swarmSeq: event.swarmSeq } : {}),
      kind: event.kind,
      taskId: event.taskId,
      swarmSessionId: event.swarmSessionId,
      channel: event.channel || 'workstream',
      from: event.from,
      to: event.to ?? [],
      text: event.summary,
      refs: event.refs ?? [],
      isDone: false,
      createdAt: event.createdAt,
    });
  }

  for (const post of swarmPosts) {
    const projected = projectedBySeq.get(post.seq);
    merged.push({
      id: `sw-${opts.swarmSessionId ?? 's'}-${post.seq}`,
      source: 'swarm',
      seq: projected?.seq ?? post.seq,
      swarmSeq: post.seq,
      kind: 'swarm-post',
      taskId: projected?.taskId ?? opts.swarmTaskId ?? null,
      swarmSessionId: opts.swarmSessionId ?? null,
      channel: post.channel || 'main',
      from: post.from,
      to: post.mentions,
      text: post.text,
      refs: projected?.refs ?? (opts.swarmTaskId ? [{ type: 'task', value: opts.swarmTaskId }] : []),
      isDone: post.isDone,
      createdAt: post.createdAt,
      rawSwarmPost: post,
    });
  }

  return merged.sort((a, b) => {
    const cmp = a.createdAt.localeCompare(b.createdAt);
    if (cmp !== 0) return cmp;
    return a.seq - b.seq;
  });
}

export function filterUnifiedBoard(
  entries: readonly UnifiedBoardEntry[],
  filter: UnifiedBoardFilter,
): UnifiedBoardEntry[] {
  const q = filter.query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (filter.channel && entry.channel !== filter.channel) return false;
    if (filter.member && entry.from !== filter.member && !entry.to.includes(filter.member)) return false;
    if (filter.taskId && entry.taskId !== filter.taskId && !entry.refs.some((r) => r.type === 'task' && r.value === filter.taskId)) {
      return false;
    }
    if (q) {
      const seqHit = `#${entry.swarmSeq ?? entry.seq}` === q;
      const taskHit = entry.taskId?.toLowerCase().includes(q) ?? false;
      const textHit = entry.text.toLowerCase().includes(q) || entry.from.toLowerCase().includes(q);
      if (!seqHit && !taskHit && !textHit) return false;
    }
    return true;
  });
}

export type StarModeTargetResult =
  | { ok: true; agent: WorkstreamAgentView; text: string }
  | { ok: false; error: string };

/**
 * Resolves a star-mode Board composer message (`@handle <message>`) to a Workstream agent,
 * enforcing the read-only snapshot, deleted-agent, and I4 unknown-outcome gates.
 */
export const WORKSTREAM_BOARD_PAGE_LIMIT = 500;
export const WORKSTREAM_BOARD_WINDOW_MAX = 1000;

/**
 * Merges a `boardSince` response into the local sliding tail window:
 * - resets cleanly if the host `headSeq` dropped below our previous cursor;
 * - deduplicates by `seq`, sorts ascending, and keeps the newest `maxWindow` events.
 */
export function mergeWorkstreamBoardPages(
  previous: readonly WorkstreamBoardEvent[],
  incoming: readonly WorkstreamBoardEvent[],
  headSeq: number,
  maxWindow = WORKSTREAM_BOARD_WINDOW_MAX,
): { events: WorkstreamBoardEvent[]; lastSeq: number } {
  const prevLast = previous.at(-1)?.seq ?? 0;
  const base = headSeq < prevLast ? [] : previous;
  const bySeq = new Map<number, WorkstreamBoardEvent>();
  for (const ev of base) bySeq.set(ev.seq, ev);
  for (const ev of incoming) bySeq.set(ev.seq, ev);
  const sorted = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  const bounded = sorted.length > maxWindow ? sorted.slice(sorted.length - maxWindow) : sorted;
  return { events: bounded, lastSeq: bounded.at(-1)?.seq ?? 0 };
}

/**
 * Loads the initial or incremental tail of `WorkstreamBoardEvent`s without freezing at event #200:
 * if `since === 0` and the host already has more than `pageLimit` events, jumps directly to the
 * newest tail window (`headSeq - pageLimit`), then appends incrementally on subsequent calls.
 */
export async function loadWorkstreamBoardEvents(
  fetchPage: (opts: { workstreamId: string; since: number; limit: number }) => Promise<{ ok: true; headSeq: number; events: WorkstreamBoardEvent[] } | { ok: false; error: string }>,
  workstreamId: string,
  previous: readonly WorkstreamBoardEvent[],
  lastSeq: number,
  opts: { pageLimit?: number; maxWindow?: number } = {},
): Promise<{ ok: true; events: WorkstreamBoardEvent[]; lastSeq: number; headSeq: number } | { ok: false; error: string }> {
  const pageLimit = Math.max(1, Math.min(WORKSTREAM_BOARD_PAGE_LIMIT, opts.pageLimit ?? WORKSTREAM_BOARD_PAGE_LIMIT));
  const maxWindow = Math.max(pageLimit, opts.maxWindow ?? WORKSTREAM_BOARD_WINDOW_MAX);
  const first = await fetchPage({ workstreamId, since: lastSeq, limit: pageLimit });
  if (!first.ok) return first;

  // Host counter reset (e.g. fresh Workstream snapshot): reload from start.
  if (lastSeq > 0 && first.headSeq < lastSeq) {
    return loadWorkstreamBoardEvents(fetchPage, workstreamId, [], 0, { pageLimit, maxWindow });
  }

  let merged = mergeWorkstreamBoardPages(previous, first.events, first.headSeq, maxWindow);
  let headSeq = first.headSeq;
  // If we are still behind `headSeq` (e.g. >500 historical events or large burst), jump to the newest tail window.
  let guard = 0;
  while (headSeq > merged.lastSeq && guard < 4) {
    guard += 1;
    const gap = headSeq - merged.lastSeq;
    const nextSince = gap > pageLimit ? Math.max(merged.lastSeq, headSeq - pageLimit) : merged.lastSeq;
    const page = await fetchPage({ workstreamId, since: nextSince, limit: pageLimit });
    if (!page.ok) break;
    headSeq = page.headSeq;
    const prevLast = merged.lastSeq;
    merged = mergeWorkstreamBoardPages(
      nextSince > prevLast ? [] : merged.events,
      page.events,
      page.headSeq,
      maxWindow,
    );
    if (merged.lastSeq <= prevLast || page.events.length === 0) break;
  }
  return { ok: true, events: merged.events, lastSeq: merged.lastSeq, headSeq };
}

/** Keeps the current Swarm composer channel if valid for the active Swarm; otherwise resets to `'main'` or the first channel. */
export function resolveComposerChannel(
  currentChannel: string,
  availableChannels: readonly string[],
): string {
  if (availableChannels.length === 0) return 'main';
  if (availableChannels.includes(currentChannel)) return currentChannel;
  return availableChannels.includes('main') ? 'main' : availableChannels[0]!;
}

/** Replaces a leading `@handle` or prepends `@handle ` in the star-mode board composer. */
export function applyStarModeMentionChip(draft: string, handle: string): string {
  const rest = draft.replace(/^\s*@[a-z][a-z0-9-]*[\s,，:：]*/i, '');
  return `@${handle} ${rest}`;
}

export function formatSpaceActorLabel(
  actorId: string,
  agents: readonly Pick<WorkstreamAgentView, 'id' | 'handle'>[] = [],
): string {
  if (actorId === 'user') return '你';
  if (actorId === 'host') return '宿主';
  if (actorId === 'host-recovery') return '宿主恢复';
  const hit = agents.find((a) => a.id === actorId);
  if (hit) return `@${hit.handle}`;
  return actorId;
}

export function resolveStarModeBoardMessage(
  rawText: string,
  agents: readonly WorkstreamAgentView[],
  opts: { readOnly?: boolean } = {},
): StarModeTargetResult {
  if (opts.readOnly) {
    return { ok: false, error: '当前 Workstream 快照为只读，不能发送消息。' };
  }
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: false, error: '请输入要发送的消息内容。' };
  const match = /^@([a-z][a-z0-9-]{0,31})(?:[\s,，:：]+([\s\S]+))?$/i.exec(trimmed);
  if (!match) {
    return { ok: false, error: '星型模式下请以 @handle 开头指定要发消息的 Agent（例如 @dev 检查日志）。' };
  }
  const handle = match[1]!.toLowerCase();
  const body = (match[2] ?? '').trim();
  if (!body) return { ok: false, error: `请在 @${handle} 后输入消息内容。` };
  const agent = agents
    .filter((a) => a.handle.toLowerCase() === handle)
    .sort((a, b) => Number(a.archived === 'computer-deleted') - Number(b.archived === 'computer-deleted'))[0];
  if (!agent) return { ok: false, error: `未找到成员 @${handle}。` };
  if (agent.role === 'swarm-member') {
    return { ok: false, error: `@${agent.handle} 属于嵌套 Swarm，请在活跃 Swarm 频道发帖。` };
  }
  if (agent.archived === 'computer-deleted') {
    return { ok: false, error: `@${agent.handle} 已归档且工作区已删除，不能再唤醒。` };
  }
  if (agent.lastOutcomeUnknown) {
    return { ok: false, error: `@${agent.handle} 上一轮结果未知（I4 门禁），请先在成员卡核对并点击「确认并继续」。` };
  }
  return { ok: true, agent, text: body };
}

// 3. Unified Members: 4-tier grouping ------------------------------------------------------------

export type MemberTier = 'waiting_on_you' | 'working' | 'paused' | 'idle' | 'archived';

export const MEMBER_TIER_ORDER: readonly MemberTier[] = [
  'waiting_on_you',
  'working',
  'paused',
  'idle',
  'archived',
];

export const MEMBER_TIER_LABELS: Record<MemberTier, string> = {
  waiting_on_you: '等你处理',
  working: '运行中',
  paused: '已暂停',
  idle: '空闲',
  archived: '已归档',
};

export interface UnifiedMemberEntry {
  agent: WorkstreamAgentView;
  swarmMember: SwarmMemberView | null;
  tier: MemberTier;
  canInterrupt: boolean;
  canPause: boolean;
  canResume: boolean;
  canRename: boolean;
  canRevive: boolean;
  /** 「切换 CLI 接力」: a live standalone sub-agent (HandoffAgent refuses the rest). */
  canHandoff: boolean;
  canSyncLandKill: boolean;
}

/**
 * CLIs a sub-agent can be handed over to: installed ones other than its current CLI, and why the
 * action is disabled right now (null when it may run).
 */
export function handoffChoices(
  agent: Pick<WorkstreamAgentView, 'cliId' | 'status' | 'waitingOn' | 'lastOutcomeUnknown' | 'archived' | 'role'>,
  availableClis: readonly string[],
  readOnly: boolean,
): { targets: string[]; disabledReason: string | null } {
  const targets = availableClis.filter((cli) => cli !== agent.cliId);
  const disabledReason = readOnly ? '这个 Workstream 只读，不能切换 CLI'
    : agent.archived ? '已归档的 Agent 不能切换 CLI'
      : agent.role !== 'task-agent' && agent.role !== 'listener' ? '只有独立子 Agent 可以切换 CLI'
        : agent.lastOutcomeUnknown ? '上一轮结果未知：先核对并确认，再切换 CLI'
          : agent.status === 'running' || agent.waitingOn ? '正在执行回合：先中断，再切换 CLI'
            : targets.length === 0 ? '本机没有其他可用的 CLI'
              : null;
  return { targets, disabledReason };
}

/** What pausing the objective meets: sub-agents it can stop too, Swarm members it cannot, and those already paused. */
export function objectivePauseScope(agents: readonly WorkstreamAgentView[]): {
  running: WorkstreamAgentView[]; swarmRunning: number; withObjective: WorkstreamAgentView[]; byPerson: WorkstreamAgentView[];
} {
  const live = agents.filter((agent) => !agent.archived && agent.role !== 'orchestrator');
  const working = live.filter((agent) => !agent.pausedByPerson && (agent.status === 'running' || (agent.status === 'pending' && !agent.lastOutcomeUnknown)));
  const paused = live.filter((agent) => agent.pausedByPerson);
  return {
    running: working.filter((agent) => agent.role !== 'swarm-member'), swarmRunning: working.filter((agent) => agent.role === 'swarm-member').length,
    withObjective: paused.filter((agent) => agent.pausedWithObjective), byPerson: paused.filter((agent) => !agent.pausedWithObjective),
  };
}

/** What the person is told after pausing a sub-agent. */
export function agentPauseNotice(handle: string, result: { interrupted: boolean; lastOutcomeUnknown?: boolean }): string {
  if (result.lastOutcomeUnknown) return `已暂停 @${handle}，但这一轮是强制停止的：先核对改动并「确认并继续」`;
  return `已暂停 @${handle}${result.interrupted ? '，当前回合已停下' : ''}；可以切换模型后再继续`;
}

export function classifyMemberTier(agent: Pick<WorkstreamAgentView, 'archived' | 'waitingOn' | 'pendingPermissions' | 'lastOutcomeUnknown' | 'status' | 'pausedByPerson'>): MemberTier {
  if (agent.archived) return 'archived';
  if (isAgentWaitingOnYou(agent)) return 'waiting_on_you';
  if (agent.pausedByPerson) return 'paused';
  if (agent.status === 'running' || agent.status === 'pending') return 'working';
  return 'idle';
}

export interface MemberTierGroup {
  tier: MemberTier;
  label: string;
  entries: UnifiedMemberEntry[];
  defaultCollapsed: boolean;
}

/**
 * Fuses `@orchestrator`, standalone `task-agent`, nested `swarm-member`, and
 * `listener` into the 4-tier layout:
 * `Waiting` → `Running` → `Idle` → `Archived` (all collapsible, newest activity first).
 */
export function groupUnifiedMembers(
  agents: readonly WorkstreamAgentView[],
  swarmMembers: readonly SwarmMemberView[] = [],
  query = '',
): MemberTierGroup[] {
  const q = query.trim().toLowerCase();
  const swarmById = new Map(swarmMembers.map((m) => [m.id, m]));
  const buckets = new Map<MemberTier, UnifiedMemberEntry[]>();
  for (const tier of MEMBER_TIER_ORDER) buckets.set(tier, []);

  for (const agent of agents) {
    if (
      q &&
      !agent.handle.toLowerCase().includes(q) &&
      !agent.title.toLowerCase().includes(q) &&
      !agent.cliId.toLowerCase().includes(q) &&
      !(agent.taskId?.toLowerCase().includes(q) ?? false)
    ) {
      continue;
    }
    const swarmMember = agent.swarmMemberId ? swarmById.get(agent.swarmMemberId) ?? null : null;
    const tier = classifyMemberTier(agent);
    const isStandalone = agent.role === 'task-agent' || agent.role === 'listener';
    buckets.get(tier)!.push({
      agent,
      swarmMember,
      tier,
      canPause: isStandalone && !agent.archived && !agent.pausedByPerson,
      canResume: isStandalone && !agent.archived && Boolean(agent.pausedByPerson) && !agent.lastOutcomeUnknown,
      canInterrupt: isStandalone && !agent.archived && !agent.pausedByPerson && (agent.status === 'running' || agent.status === 'pending'),
      canRename: (isStandalone || agent.role === 'orchestrator') && agent.archived !== 'computer-deleted',
      canRevive: isStandalone && agent.archived === 'computer-kept',
      canHandoff: isStandalone && !agent.archived,
      canSyncLandKill: Boolean(swarmMember && swarmMember.roleKind === 'member' && swarmMember.state !== 'killed'),
    });
  }

  // Keep @orchestrator first within its tier, then newest activity first, then by handle.
  for (const list of buckets.values()) {
    list.sort((a, b) => {
      if (a.agent.role === 'orchestrator' && b.agent.role !== 'orchestrator') return -1;
      if (b.agent.role === 'orchestrator' && a.agent.role !== 'orchestrator') return 1;
      const ta = Date.parse(a.agent.updatedAt) || 0;
      const tb = Date.parse(b.agent.updatedAt) || 0;
      if (tb !== ta) return tb - ta;
      return a.agent.handle.localeCompare(b.agent.handle);
    });
  }

  return MEMBER_TIER_ORDER
    .map((tier) => ({
      tier,
      label: MEMBER_TIER_LABELS[tier],
      entries: buckets.get(tier)!,
      defaultCollapsed: false,
    }))
    .filter((group) => group.entries.length > 0);
}

// 4. Shared File Space Docs: directory tree, navigation state, heading slugs, line diff ---------

export interface RequestedDocTarget {
  workstreamId: string | null;
  path: string;
  heading: string | null;
  nonce: number;
}

/** Returns `requested` only when it targets `activeWorkstreamId` (or has no explicit Workstream scope). */
export function matchRequestedDocForWorkstream(
  requested: RequestedDocTarget | null | undefined,
  activeWorkstreamId: string | null | undefined,
): RequestedDocTarget | null {
  if (!requested || !activeWorkstreamId) return null;
  if (requested.workstreamId && requested.workstreamId !== activeWorkstreamId) return null;
  return requested;
}

/** Clears `current` once `WorkstreamDocsTab` has consumed `consumedNonce`, without discarding a newer request. */
export function consumeRequestedDoc(
  current: RequestedDocTarget | null,
  consumedNonce: number,
): RequestedDocTarget | null {
  if (!current || current.nonce !== consumedNonce) return current;
  return null;
}

/** Folders the host fills on its own (overflowed messages, message attachments). */
const SYSTEM_DOC_FOLDERS = ['system/overflow/', 'system/attachments/'] as const;

export function isSystemDocPath(path: string): boolean {
  const lower = path.toLowerCase();
  return SYSTEM_DOC_FOLDERS.some((folder) => lower.startsWith(folder));
}

/** Newest first; ties keep a stable path order. */
export function sortDocsByRecent<T extends Pick<SharedSpaceDocument, 'path' | 'updatedAt'>>(docs: readonly T[]): T[] {
  return [...docs].sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) || a.path.localeCompare(b.path));
}

/** What a wide panel opens when nothing was chosen yet: the latest document somebody wrote on purpose. */
export function defaultDocPath(docs: readonly Pick<SharedSpaceDocument, 'path' | 'updatedAt'>[]): string | null {
  const recent = sortDocsByRecent(docs);
  return (recent.find((doc) => !isSystemDocPath(doc.path)) ?? recent[0])?.path ?? null;
}

export interface DocTreeItem {
  doc: SharedSpaceDocument;
  name: string;
  /** Folder below the group's own one ('' at its top level), which tells same-named files apart. */
  dir: string;
  openComments: number;
  totalComments: number;
}

export interface DocTreeGroup {
  key: string;
  label: string;
  kind: 'setup-notes' | 'task' | 'overflow' | 'attachments' | 'root';
  taskId?: string;
  taskTitle?: string;
  taskStatus?: WorkstreamTaskStatus;
  defaultCollapsed: boolean;
  items: DocTreeItem[];
}

/** Space-separated terms must all appear in the path or the title of the task the document belongs to. */
function matchesDocQuery(doc: SharedSpaceDocument, taskTitle: string | undefined, terms: readonly string[]): boolean {
  const haystack = `${doc.path}\n${taskTitle ?? ''}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

export function buildDocTreeGroups(
  docs: readonly SharedSpaceDocument[],
  comments: readonly SharedDocComment[],
  tasks: readonly WorkstreamTask[],
  query = '',
): DocTreeGroup[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const openCount = new Map<string, number>();
  const totalCount = new Map<string, number>();
  for (const c of comments) {
    const key = c.docPath.toLowerCase();
    totalCount.set(key, (totalCount.get(key) ?? 0) + 1);
    if (c.status === 'open') openCount.set(key, (openCount.get(key) ?? 0) + 1);
  }
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const setup: DocTreeItem[] = [];
  const byTask = new Map<string, DocTreeItem[]>();
  const overflow: DocTreeItem[] = [];
  const attachments: DocTreeItem[] = [];
  const root: DocTreeItem[] = [];

  for (const doc of [...docs].sort((a, b) => a.path.localeCompare(b.path))) {
    const key = doc.path.toLowerCase();
    const taskMatch = /^tasks\/(TASK-[1-9]\d{0,8})\//i.exec(doc.path);
    const taskId = taskMatch?.[1]!.toUpperCase();
    if (terms.length > 0 && !matchesDocQuery(doc, taskId ? taskMap.get(taskId)?.title : undefined, terms)) continue;
    const base = taskMatch?.[0]
      ?? ['setup-notes/', ...SYSTEM_DOC_FOLDERS].find((folder) => key.startsWith(folder))
      ?? '';
    const rest = doc.path.slice(base.length);
    const slash = rest.lastIndexOf('/');
    const item: DocTreeItem = {
      doc,
      name: rest.slice(slash + 1),
      dir: slash < 0 ? '' : rest.slice(0, slash),
      openComments: openCount.get(key) ?? 0,
      totalComments: totalCount.get(key) ?? 0,
    };
    if (taskId) byTask.set(taskId, [...(byTask.get(taskId) ?? []), item]);
    else if (base === 'setup-notes/') setup.push(item);
    else if (base === 'system/overflow/') overflow.push(item);
    else if (base === 'system/attachments/') attachments.push(item);
    else root.push(item);
  }

  // Files directly in the group come first, then each subfolder as one run.
  const ordered = (items: DocTreeItem[]) => items.sort((a, b) =>
    (a.dir === '' ? 0 : 1) - (b.dir === '' ? 0 : 1) || a.dir.localeCompare(b.dir) || a.name.localeCompare(b.name));

  const groups: DocTreeGroup[] = [];
  if (root.length > 0) groups.push({ key: 'root', label: '根文档', kind: 'root', defaultCollapsed: false, items: ordered(root) });
  if (setup.length > 0) groups.push({ key: 'setup-notes', label: 'setup-notes', kind: 'setup-notes', defaultCollapsed: false, items: ordered(setup) });
  for (const taskId of [...byTask.keys()].sort((a, b) => taskNumberOf(a) - taskNumberOf(b))) {
    const task = taskMap.get(taskId);
    groups.push({
      key: `task:${taskId}`,
      label: taskId,
      kind: 'task',
      taskId,
      ...(task ? { taskTitle: task.title, taskStatus: task.status } : {}),
      defaultCollapsed: false,
      items: ordered(byTask.get(taskId)!),
    });
  }
  if (attachments.length > 0) {
    groups.push({ key: 'system/attachments', label: '消息附件', kind: 'attachments', defaultCollapsed: true, items: ordered(attachments) });
  }
  if (overflow.length > 0) {
    groups.push({ key: 'system/overflow', label: '系统转存', kind: 'overflow', defaultCollapsed: true, items: ordered(overflow) });
  }
  return groups;
}

/** GitHub-compatible heading slugifier that preserves CJK letters so `#heading` routes work for Chinese & English. */
export function slugifyHeading(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * First occurrence keeps its slug; repeats get `-2`, `-3`, … skipping slugs already taken. Must stay
 * identical to electron/workstream/workstream-headings.ts, which hands these slugs to agents.
 */
export function dedupeHeadingSlugs(slugs: readonly string[]): string[] {
  const counts = new Map<string, number>();
  const used = new Set<string>();
  return slugs.map((slug) => {
    if (!slug) return '';
    let n = counts.get(slug) ?? 0;
    let out = n === 0 ? slug : `${slug}-${n + 1}`;
    while (used.has(out)) {
      n += 1;
      out = `${slug}-${n + 1}`;
    }
    counts.set(slug, n + 1);
    used.add(out);
    return out;
  });
}

/** Index of the heading an anchor names: exact deduplicated slug, then the heading's own slug, then a partial match. */
export function matchHeadingAnchor(headings: readonly string[], rawAnchor: string | null | undefined): number {
  if (!rawAnchor) return -1;
  const slugs = headings.map(slugifyHeading);
  const raw = rawAnchor.trim().toLowerCase();
  const deduped = dedupeHeadingSlugs(slugs);
  const exactDeduped = raw ? deduped.findIndex((s) => s !== '' && s === raw) : -1;
  if (exactDeduped >= 0) return exactDeduped;
  const target = slugifyHeading(rawAnchor);
  if (!target) return -1;
  const exact = slugs.findIndex((s) => s === target);
  if (exact >= 0) return exact;
  return slugs.findIndex((s) => s.includes(target));
}

export interface TextDiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
}

/** Cells of the largest LCS table one gap may build; bigger gaps are split on lines both sides have once. */
const MAX_LCS_CELLS = 360_000;

/** Line diff for Shared File Space text versions. Long documents are split on common unique lines first. */
export function computeSimpleLineDiff(oldText: string, newText: string): TextDiffLine[] {
  const a = oldText === '' ? [] : oldText.split(/\r?\n/);
  const b = newText === '' ? [] : newText.split(/\r?\n/);
  const out: TextDiffLine[] = [];
  diffLineRange(a, 0, a.length, b, 0, b.length, out);
  return out;
}

function diffLineRange(a: readonly string[], aFrom: number, aTo: number, b: readonly string[], bFrom: number, bTo: number, out: TextDiffLine[]): void {
  const same = (i: number, j: number) => out.push({ kind: 'same', text: a[i]!, oldLine: i + 1, newLine: j + 1 });
  const del = (i: number) => out.push({ kind: 'del', text: a[i]!, oldLine: i + 1 });
  const add = (j: number) => out.push({ kind: 'add', text: b[j]!, newLine: j + 1 });

  while (aFrom < aTo && bFrom < bTo && a[aFrom] === b[bFrom]) same(aFrom++, bFrom++);
  let suffix = 0;
  while (aTo - suffix > aFrom && bTo - suffix > bFrom && a[aTo - 1 - suffix] === b[bTo - 1 - suffix]) suffix += 1;
  const aEnd = aTo - suffix;
  const bEnd = bTo - suffix;
  const m = aEnd - aFrom;
  const n = bEnd - bFrom;

  if (m > 0 && n > 0 && m * n > MAX_LCS_CELLS) {
    const anchors = uniqueCommonLines(a, aFrom, aEnd, b, bFrom, bEnd);
    if (anchors.length > 0) {
      let i = aFrom;
      let j = bFrom;
      for (const [ai, bj] of anchors) {
        diffLineRange(a, i, ai, b, j, bj, out);
        same(ai, bj);
        i = ai + 1;
        j = bj + 1;
      }
      diffLineRange(a, i, aEnd, b, j, bEnd, out);
    } else {
      for (let i = aFrom; i < aEnd; i += 1) del(i);
      for (let j = bFrom; j < bEnd; j += 1) add(j);
    }
  } else {
    const width = n + 1;
    const lcs = new Uint32Array((m + 1) * width);
    for (let i = m - 1; i >= 0; i -= 1) {
      for (let j = n - 1; j >= 0; j -= 1) {
        lcs[i * width + j] = a[aFrom + i] === b[bFrom + j]
          ? lcs[(i + 1) * width + j + 1]! + 1
          : Math.max(lcs[(i + 1) * width + j]!, lcs[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[aFrom + i] === b[bFrom + j]) same(aFrom + i++, bFrom + j++);
      else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) del(aFrom + i++);
      else add(bFrom + j++);
    }
    while (i < m) del(aFrom + i++);
    while (j < n) add(bFrom + j++);
  }

  for (let k = 0; k < suffix; k += 1) same(aEnd + k, bEnd + k);
}

/** Lines that occur exactly once on both sides, as the longest run of pairs whose order agrees (patience diff). */
function uniqueCommonLines(a: readonly string[], aFrom: number, aTo: number, b: readonly string[], bFrom: number, bTo: number): Array<[number, number]> {
  const onlyIndex = (lines: readonly string[], from: number, to: number) => {
    const seen = new Map<string, number>();
    for (let i = from; i < to; i += 1) seen.set(lines[i]!, seen.has(lines[i]!) ? -1 : i);
    return seen;
  };
  const inB = onlyIndex(b, bFrom, bTo);
  const pairs: Array<[number, number]> = [];
  for (const [line, i] of onlyIndex(a, aFrom, aTo)) {
    const j = inB.get(line);
    if (i >= 0 && j !== undefined && j >= 0) pairs.push([i, j]);
  }
  pairs.sort((x, y) => x[0] - y[0]);

  const tails: number[] = [];
  const previous = new Array<number>(pairs.length).fill(-1);
  for (let p = 0; p < pairs.length; p += 1) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]![1] < pairs[p]![1]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) previous[p] = tails[lo - 1]!;
    tails[lo] = p;
  }
  const run: Array<[number, number]> = [];
  for (let p = tails.at(-1) ?? -1; p >= 0; p = previous[p]!) run.push(pairs[p]!);
  return run.reverse();
}

/** Rows for UnifiedDiffView: the changed lines with `context` lines around them, one `@@` row per hunk. */
export function docDiffRows(oldText: string, newText: string, context = 3): DiffLine[] {
  const lines = computeSimpleLineDiff(oldText, newText);
  const rows: DiffLine[] = [];
  let at = 0;
  while (at < lines.length) {
    let first = at;
    while (first < lines.length && lines[first]!.kind === 'same') first += 1;
    if (first === lines.length) break;
    let last = first;
    for (let i = first + 1; i < lines.length && i - last <= context * 2 + 1; i += 1) if (lines[i]!.kind !== 'same') last = i;
    const from = Math.max(at, first - context);
    const to = Math.min(lines.length, last + 1 + context);
    const hunk = lines.slice(from, to);
    const span = (key: 'oldLine' | 'newLine') => {
      const numbered = hunk.filter((line) => line[key] !== undefined);
      return `${numbered[0]?.[key] ?? 0},${numbered.length}`;
    };
    rows.push({ kind: 'hunk', text: `@@ -${span('oldLine')} +${span('newLine')} @@`, oldLine: null, newLine: null });
    for (const line of hunk) {
      rows.push({ kind: line.kind === 'same' ? 'context' : line.kind, text: line.text, oldLine: line.oldLine ?? null, newLine: line.newLine ?? null });
    }
    at = to;
  }
  return rows;
}

// 5. Unified Graph: Star (Orchestrator + task-agents) + Nested Swarm Sub-Hive --------------------

export interface WorkstreamGraphGroup {
  key: string;
  title: string;
  taskId: string | null;
  isSubHive: boolean;
  names: string[];
}

export interface WorkstreamGraphEvent {
  seq: number;
  from: string;
  to: string[];
  taskId: string | null;
  createdAt: string;
  isDone: boolean;
}

export interface WorkstreamGraphProjection {
  centerName: string;
  allNames: string[];
  groups: WorkstreamGraphGroup[];
  events: WorkstreamGraphEvent[];
  archived: Set<string>;
  done: Set<string>;
  working: Set<string>;
}

/**
 * Projects a Workstream (standalone star topology + optional nested Swarm sub-hives) into the
 * Hive + Mentions structures consumed by `SwarmGraph.tsx`, supporting `taskFilter` and `hideArchived`.
 */
export function buildWorkstreamGraphProjection(opts: {
  tasks: readonly WorkstreamTask[];
  agents: readonly WorkstreamAgentView[];
  entries: readonly UnifiedBoardEntry[];
  taskFilter?: string | null;
  hideArchived?: boolean;
}): WorkstreamGraphProjection {
  const centerName = 'orchestrator';
  const taskFilter = opts.taskFilter || null;
  const hideArchived = opts.hideArchived === true;

  const filteredAgents = opts.agents.filter((a) => {
    if (a.role === 'orchestrator') return false;
    if (hideArchived && a.archived) return false;
    if (taskFilter) {
      const task = opts.tasks.find((t) => t.id === taskFilter);
      const belongs = a.taskId === taskFilter ||
        (task?.assigneeAgentId === a.id) ||
        (Boolean(task?.swarmSessionId) && a.swarmSessionId === task!.swarmSessionId);
      if (!belongs) return false;
    }
    return true;
  });

  const filteredTasks = opts.tasks.filter((t) => !taskFilter || t.id === taskFilter);
  const claimedHandles = new Set<string>();
  const groups: WorkstreamGraphGroup[] = [];

  for (const task of filteredTasks) {
    const assoc = filteredAgents.filter(
      (a) =>
        a.taskId === task.id ||
        a.id === task.assigneeAgentId ||
        (Boolean(task.swarmSessionId) && a.swarmSessionId === task.swarmSessionId),
    );
    if (assoc.length === 0) continue;
    const isSubHive = task.executionMode === 'swarm' || assoc.some((a) => a.role === 'swarm-member');
    const names: string[] = [];
    for (const a of assoc) {
      if (!claimedHandles.has(a.handle)) {
        claimedHandles.add(a.handle);
        names.push(a.handle);
      }
    }
    if (names.length > 0) {
      groups.push({
        key: task.id,
        title: `${task.id} · ${task.title}${isSubHive ? ' (Swarm)' : ''}`,
        taskId: task.id,
        isSubHive,
        names,
      });
    }
  }

  const unassigned = filteredAgents
    .filter((a) => !claimedHandles.has(a.handle))
    .map((a) => a.handle);
  if (unassigned.length > 0) {
    groups.push({
      key: 'unassigned',
      title: 'Other agents',
      taskId: null,
      isSubHive: false,
      names: unassigned,
    });
  }

  const events: WorkstreamGraphEvent[] = opts.entries
    .filter((e) => !taskFilter || e.taskId === taskFilter || e.refs.some((r) => r.type === 'task' && r.value === taskFilter))
    .map((e) => ({
      seq: e.swarmSeq ?? e.seq,
      from: e.from === 'coordinator' ? centerName : e.from,
      to: e.to.map((t) => (t === 'coordinator' ? centerName : t)),
      taskId: e.taskId,
      createdAt: e.createdAt,
      isDone: e.isDone,
    }));

  const hasUser = events.some((e) => e.from === 'user');
  const allNames = [
    centerName,
    ...filteredAgents.map((a) => a.handle),
    ...(hasUser ? ['user'] : []),
  ];
  const uniqueNames = [...new Set(allNames)];
  const archived = new Set(filteredAgents.filter((a) => Boolean(a.archived)).map((a) => a.handle));
  const doneTaskIds = new Set(opts.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const done = new Set(
    filteredAgents
      .filter((a) => (a.taskId && doneTaskIds.has(a.taskId)) || events.some((e) => e.from === a.handle && e.isDone))
      .map((a) => a.handle),
  );
  const working = new Set(filteredAgents.filter((a) => !a.archived && a.status === 'running').map((a) => a.handle));

  return { centerName, allNames: uniqueNames, groups, events, archived, done, working };
}

// 6. Persistence Health Banner (Orchestration + Workstream) --------------------------------------

export interface PersistenceBannerEntry {
  source: 'orchestration' | 'workstream' | 'storage';
  status: OrchestrationPersistenceHealth['status'] | 'storage_failed';
  message: string;
  detail: string | null;
  dismissible: boolean;
}

export function formatPersistenceHealthMessage(
  source: 'orchestration' | 'workstream',
  health: OrchestrationPersistenceHealth,
): string {
  const subject = source === 'workstream' ? 'Workstream 快照' : '编排状态';
  if (health.status === 'read_only' && health.readOnlyReason === 'newer_snapshot') {
    if (health.historyAvailable === false) {
      return `${subject}来自更新版本的 AhaStudio（v${health.snapshotVersion ?? '?'}，当前支持 v${health.supportedVersion}），已降级为只读模式；该文件与当前版本不兼容，无法显示历史。请升级到最新版本。`;
    }
    return `${subject}来自更新版本的 AhaStudio（v${health.snapshotVersion ?? '?'}，当前支持 v${health.supportedVersion}），已降级为只读模式：可以查看历史，不能派发或修改。请升级到最新版本。`;
  }
  if (health.status === 'read_only' && health.readOnlyReason === 'migration_failed') {
    return `${subject}升级失败，已进入只读模式，原文件未改动。`;
  }
  if (health.status === 'write_failed') {
    return `${subject}写入磁盘失败，最近的改动可能在重启后丢失。请检查磁盘空间或权限。`;
  }
  if (health.status === 'recovered_from_backup') {
    return `${subject}主文件损坏，已从代际备份恢复。`;
  }
  if (health.readOnlyReason === 'state_unreadable' || health.status === 'state_unreadable') {
    return `${subject}与备份均无法读取。已停止写入并保留原文件，请检查文件或从备份恢复后重启。`;
  }
  if (health.status === 'read_only') {
    return `${subject}当前处于只读模式：可浏览历史记录，写操作已禁用。`;
  }
  return '';
}

/** The Profile's storage worker died: every later write fails until restart. */
export interface StorageFatalHealth {
  code: string;
  message: string;
}

export function resolvePersistenceBanners(input: {
  orchestration?: OrchestrationPersistenceHealth | null;
  workstream?: OrchestrationPersistenceHealth | null;
  storage?: StorageFatalHealth | null;
}): PersistenceBannerEntry[] {
  const out: PersistenceBannerEntry[] = [];
  if (input.storage) {
    out.push({
      source: 'storage',
      status: 'storage_failed',
      message: `工作区存储已停止（${input.storage.code}），之后的改动无法保存。请导出诊断包后重启 AhaStudio。`,
      detail: input.storage.message || null,
      dismissible: false,
    });
  }
  for (const [source, health] of [
    ['workstream', input.workstream] as const,
    ['orchestration', input.orchestration] as const,
  ]) {
    if (!health || health.status === 'ok') continue;
    const message = formatPersistenceHealthMessage(source, health);
    if (!message) continue;
    out.push({
      source,
      status: health.status,
      message,
      detail: health.detail ?? null,
      dismissible: health.status === 'recovered_from_backup' || health.status === 'state_unreadable',
    });
  }
  return out;
}

// 7. Factory-style list atoms: short dates, compact relative time, Idle range, task link chips ----

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** `Dec 9` in local time; adds the year only when it differs from `now`'s year. Empty for bad input. */
export function formatShortMonthDay(iso: string | null | undefined, now: number = Date.now()): string {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(ms)) return '';
  const date = new Date(ms);
  const label = `${SHORT_MONTHS[date.getMonth()]} ${date.getDate()}`;
  return date.getFullYear() === new Date(now).getFullYear() ? label : `${label}, ${date.getFullYear()}`;
}

/** Compact age such as `now`, `1m`, `27m`, `2h`, `3d`, `5mo`, `2y`; future timestamps read as `now`. */
export function formatCompactRelativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  const ms = iso ? Date.parse(iso) : Number.NaN;
  if (!Number.isFinite(ms)) return '';
  const seconds = Math.max(0, Math.floor((now - ms) / 1000));
  if (seconds < 60) return 'now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d`;
  if (days < 365) return `${Math.min(11, Math.floor(days / 30))}mo`;
  return `${Math.floor(days / 365)}y`;
}

export type AgentTimeRange = 'all' | '24h' | '7d' | '30d';

export const AGENT_TIME_RANGES: readonly AgentTimeRange[] = ['all', '24h', '7d', '30d'];

export const AGENT_TIME_RANGE_LABELS: Record<AgentTimeRange, string> = {
  all: 'All',
  '24h': '24h',
  '7d': '7d',
  '30d': '30d',
};

const TIME_RANGE_MS: Record<Exclude<AgentTimeRange, 'all'>, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

/** Keeps entries whose agent was updated within `range` of `now` (`all` keeps everything). */
export function filterEntriesByTimeRange<T extends { agent: Pick<WorkstreamAgentView, 'updatedAt'> }>(
  entries: readonly T[],
  range: AgentTimeRange,
  now: number = Date.now(),
): T[] {
  if (range === 'all') return [...entries];
  const cutoff = now - TIME_RANGE_MS[range];
  return entries.filter((entry) => (Date.parse(entry.agent.updatedAt) || 0) >= cutoff);
}

export type TaskLinkChip =
  | { kind: 'agent'; key: string; agent: WorkstreamAgentView }
  | { kind: 'doc'; key: string; path: string; label: string }
  | { kind: 'pr'; key: string; url: string; label: string }
  | { kind: 'worktree'; key: string; ref: TaskWorktreeRef }
  | { kind: 'url'; key: string; url: string; label: string };

export const TASK_LINK_CHIP_LIMIT = 3;

/**
 * Square icon chips on a task row: associated agents, then docs, PRs, worktrees, and URLs. At most
 * `limit` chips are shown; the rest are counted in `overflow` for a `+N` badge.
 */
export function projectTaskLinkChips(
  task: WorkstreamTask,
  agents: readonly WorkstreamAgentView[],
  repos: readonly { repoId: string; rootPath: string }[] = [],
  limit: number = TASK_LINK_CHIP_LIMIT,
): { chips: TaskLinkChip[]; overflow: number; total: number } {
  const all: TaskLinkChip[] = [];
  for (const agent of taskAssociatedAgents(task, agents)) all.push({ kind: 'agent', key: `agent:${agent.id}`, agent });
  const seen = new Set<string>();
  for (const link of task.links) {
    if (link.kind === 'document' || link.kind === 'experiment') {
      const key = `doc:${link.path.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      all.push({ kind: 'doc', key, path: link.path, label: link.label || link.path });
    }
  }
  for (const link of task.links) {
    if (link.kind === 'pr' && !seen.has(`pr:${link.prUrl}`)) {
      seen.add(`pr:${link.prUrl}`);
      all.push({ kind: 'pr', key: `pr:${link.prUrl}`, url: link.prUrl, label: link.title || link.prUrl });
    }
  }
  for (const ref of taskWorktreeRefs(task, agents, repos)) all.push({ kind: 'worktree', key: `wt:${ref.worktreePath}`, ref });
  for (const link of task.links) {
    if (link.kind === 'url' && !seen.has(`url:${link.url}`)) {
      seen.add(`url:${link.url}`);
      all.push({ kind: 'url', key: `url:${link.url}`, url: link.url, label: link.label || link.url });
    }
  }
  const shown = all.slice(0, Math.max(0, limit));
  return { chips: shown, overflow: all.length - shown.length, total: all.length };
}
