// Pure view models for the fused 5-Tab Workstream right panel (W2b):
// Overview task grouping & filters, unified Board feed, 4-tier Members, Shared File Space
// document tree / heading anchors / text diff, Star + Sub-Hive Graph, conditional Landing Gate,
// and Workstream + Orchestration persistence health banners.
import type {
  OrchestrationPersistenceHealth,
  OrchestrationReviewFinding,
  OrchestrationVerificationRecord,
  SharedDocComment,
  SharedSpaceDocument,
  SwarmLandingGate,
  SwarmMemberView,
  SwarmPost,
  SwarmSessionView,
  Workstream,
  WorkstreamAgentView,
  WorkstreamBoardEvent,
  WorkstreamTask,
  WorkstreamTaskStatus,
} from '../types';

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
  waiting_on_you: '待你处理',
  in_review: '待审阅',
  in_progress: '进行中',
  todo: '待办',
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
 * Dual-state icon for `in_progress` tasks (§7.4):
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
 * Groups tasks in the priority order specified in §7.4:
 * `Waiting on you` (pinned cross-status) → `in_review` → `in_progress` → `todo` → `done` → `canceled`.
 * Empty groups are omitted; `done` and `canceled` default to collapsed; each group shows 5 initially.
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
      defaultCollapsed: key === 'done' || key === 'canceled',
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
  blindScopeMemberId: string | null;
  isDone: boolean;
  createdAt: string;
  rawSwarmPost?: SwarmPost;
}

export interface UnifiedBoardFilter {
  query: string;
  channel: string | null;
  member: string | null;
  taskId: string | null;
  blind: 'all' | 'only' | 'exclude';
}

export const EMPTY_UNIFIED_BOARD_FILTER: UnifiedBoardFilter = {
  query: '',
  channel: null,
  member: null,
  taskId: null,
  blind: 'all',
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
      blindScopeMemberId: event.kind === 'blind-review' ? event.from : null,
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
      blindScopeMemberId: post.blindScopeMemberId ?? null,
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
    if (filter.blind === 'only' && !entry.blindScopeMemberId) return false;
    if (filter.blind === 'exclude' && entry.blindScopeMemberId) return false;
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
  if (agent.role === 'swarm-member' || agent.role === 'blind-reviewer') {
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

export type MemberTier = 'waiting_on_you' | 'working' | 'idle' | 'archived';

export const MEMBER_TIER_ORDER: readonly MemberTier[] = [
  'waiting_on_you',
  'working',
  'idle',
  'archived',
];

export const MEMBER_TIER_LABELS: Record<MemberTier, string> = {
  waiting_on_you: '待你处理',
  working: '运行中',
  idle: '空闲',
  archived: '已归档',
};

export interface UnifiedMemberEntry {
  agent: WorkstreamAgentView;
  swarmMember: SwarmMemberView | null;
  tier: MemberTier;
  canInterrupt: boolean;
  canRename: boolean;
  canRevive: boolean;
  canSyncLandKill: boolean;
}

export function classifyMemberTier(agent: Pick<WorkstreamAgentView, 'archived' | 'waitingOn' | 'pendingPermissions' | 'lastOutcomeUnknown' | 'status'>): MemberTier {
  if (agent.archived) return 'archived';
  if (isAgentWaitingOnYou(agent)) return 'waiting_on_you';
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
 * Fuses `@orchestrator`, standalone `task-agent`, nested `swarm-member`, `blind-reviewer`, and
 * `listener` into the exact 4-tier layout (§7.4):
 * `Waiting on you` → `Working` → `Idle` → (collapsible) `Archived`.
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
      canInterrupt: isStandalone && !agent.archived && (agent.status === 'running' || agent.status === 'pending'),
      canRename: (isStandalone || agent.role === 'orchestrator') && agent.archived !== 'computer-deleted',
      canRevive: isStandalone && agent.archived === 'computer-kept',
      canSyncLandKill: Boolean(swarmMember && swarmMember.roleKind === 'member' && swarmMember.state !== 'killed'),
    });
  }

  // Keep @orchestrator first within its tier, then sort by handle.
  for (const list of buckets.values()) {
    list.sort((a, b) => {
      if (a.agent.role === 'orchestrator' && b.agent.role !== 'orchestrator') return -1;
      if (b.agent.role === 'orchestrator' && a.agent.role !== 'orchestrator') return 1;
      return a.agent.handle.localeCompare(b.agent.handle);
    });
  }

  return MEMBER_TIER_ORDER
    .map((tier) => ({
      tier,
      label: MEMBER_TIER_LABELS[tier],
      entries: buckets.get(tier)!,
      defaultCollapsed: tier === 'archived',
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

/** Resolves the initial Docs tab selection on mount: explicit request > remembered doc (if present) > first doc. */
export function resolveInitialDocPath(opts: {
  requestedPath?: string | null;
  rememberedPath?: string | null;
  docs: readonly Pick<SharedSpaceDocument, 'path'>[];
}): string | null {
  if (opts.requestedPath) return opts.requestedPath;
  if (opts.rememberedPath) {
    const match = opts.docs.find((d) => d.path.toLowerCase() === opts.rememberedPath!.toLowerCase());
    if (match) return match.path;
  }
  return opts.docs[0]?.path ?? null;
}

export interface DocTreeItem {
  doc: SharedSpaceDocument;
  name: string;
  openComments: number;
  totalComments: number;
}

export interface DocTreeGroup {
  key: string;
  label: string;
  kind: 'setup-notes' | 'task' | 'overflow' | 'root';
  taskId?: string;
  taskTitle?: string;
  taskStatus?: WorkstreamTaskStatus;
  items: DocTreeItem[];
}

export function buildDocTreeGroups(
  docs: readonly SharedSpaceDocument[],
  comments: readonly SharedDocComment[],
  tasks: readonly WorkstreamTask[],
): DocTreeGroup[] {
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
  const root: DocTreeItem[] = [];

  for (const doc of [...docs].sort((a, b) => a.path.localeCompare(b.path))) {
    const key = doc.path.toLowerCase();
    const item: DocTreeItem = {
      doc,
      name: doc.path.split('/').pop() ?? doc.path,
      openComments: openCount.get(key) ?? 0,
      totalComments: totalCount.get(key) ?? 0,
    };
    const taskMatch = /^tasks\/(TASK-[1-9]\d{0,8})\//i.exec(doc.path);
    if (doc.path.toLowerCase().startsWith('setup-notes/')) {
      setup.push(item);
    } else if (taskMatch) {
      const taskId = taskMatch[1]!.toUpperCase();
      byTask.set(taskId, [...(byTask.get(taskId) ?? []), item]);
    } else if (doc.path.toLowerCase().startsWith('system/overflow/')) {
      overflow.push(item);
    } else {
      root.push(item);
    }
  }

  const groups: DocTreeGroup[] = [];
  if (root.length > 0) groups.push({ key: 'root', label: '根文档', kind: 'root', items: root });
  if (setup.length > 0) groups.push({ key: 'setup-notes', label: 'setup-notes/', kind: 'setup-notes', items: setup });
  for (const taskId of [...byTask.keys()].sort((a, b) => taskNumberOf(a) - taskNumberOf(b))) {
    const task = taskMap.get(taskId);
    groups.push({
      key: `task:${taskId}`,
      label: `tasks/${taskId}/`,
      kind: 'task',
      taskId,
      ...(task ? { taskTitle: task.title, taskStatus: task.status } : {}),
      items: byTask.get(taskId)!,
    });
  }
  if (overflow.length > 0) {
    groups.push({ key: 'system/overflow', label: 'system/overflow/（宿主溢出附件）', kind: 'overflow', items: overflow });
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

export function matchHeadingAnchor(headings: readonly string[], rawAnchor: string | null | undefined): number {
  if (!rawAnchor) return -1;
  const target = slugifyHeading(rawAnchor);
  if (!target) return -1;
  const exact = headings.findIndex((h) => slugifyHeading(h) === target);
  if (exact >= 0) return exact;
  return headings.findIndex((h) => slugifyHeading(h).includes(target));
}

export interface TextDiffLine {
  kind: 'same' | 'add' | 'del';
  text: string;
  oldLine?: number;
  newLine?: number;
}

/** Simple LCS line diff for Shared File Space text version comparison (capped for very large files). */
export function computeSimpleLineDiff(oldText: string, newText: string): TextDiffLine[] {
  const a = oldText === '' ? [] : oldText.split(/\r?\n/);
  const b = newText === '' ? [] : newText.split(/\r?\n/);
  const MAX_MATRIX = 600;
  if (a.length > MAX_MATRIX || b.length > MAX_MATRIX) {
    // Fallback for huge files: prefix/suffix trim + linear replacement block.
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
    let suffix = 0;
    while (
      suffix < a.length - prefix &&
      suffix < b.length - prefix &&
      a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const out: TextDiffLine[] = [];
    for (let i = 0; i < prefix; i += 1) out.push({ kind: 'same', text: a[i]!, oldLine: i + 1, newLine: i + 1 });
    for (let i = prefix; i < a.length - suffix; i += 1) out.push({ kind: 'del', text: a[i]!, oldLine: i + 1 });
    for (let j = prefix; j < b.length - suffix; j += 1) out.push({ kind: 'add', text: b[j]!, newLine: j + 1 });
    for (let k = 0; k < suffix; k += 1) {
      const ai = a.length - suffix + k;
      const bi = b.length - suffix + k;
      out.push({ kind: 'same', text: a[ai]!, oldLine: ai + 1, newLine: bi + 1 });
    }
    return out;
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const out: TextDiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      out.push({ kind: 'same', text: a[i]!, oldLine: i + 1, newLine: j + 1 });
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      out.push({ kind: 'del', text: a[i]!, oldLine: i + 1 });
      i += 1;
    } else {
      out.push({ kind: 'add', text: b[j]!, newLine: j + 1 });
      j += 1;
    }
  }
  while (i < m) {
    out.push({ kind: 'del', text: a[i]!, oldLine: i + 1 });
    i += 1;
  }
  while (j < n) {
    out.push({ kind: 'add', text: b[j]!, newLine: j + 1 });
    j += 1;
  }
  return out;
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
    if (a.role === 'blind-reviewer') return false;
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
      title: '其他成员',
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

// 6. Conditional Landing Gate (§7.5) -------------------------------------------------------------

export interface ResolvedLandingGateTarget {
  targetType: 'task' | 'swarm';
  targetId: string;
  label: string;
  targetBranch: string;
  integrationBranch: string | null;
  /** True when host verification can be triggered (Swarm integration branch or standalone writable worktree, even on detached HEAD). */
  canVerify: boolean;
  /** Standalone writable agent owning the worktree when `targetType === 'task'`. */
  agentId?: string | null;
  gate: SwarmLandingGate;
  verifications: readonly OrchestrationVerificationRecord[];
  posts: readonly SwarmPost[];
  readOnly: boolean;
  /** Non-null when backed by a live nested SwarmDetail. */
  swarmSession?: SwarmSessionView;
}

export interface ConditionalLandingGateInput {
  workstreamMode: boolean;
  readOnly: boolean;
  workstream: Workstream | null;
  tasks: readonly WorkstreamTask[];
  /** Agents in the Workstream, used to resolve standalone branch / worktree availability. */
  agents?: readonly WorkstreamAgentView[];
  /** Standalone task-agent host verification records from the Workstream snapshot. */
  verifications?: readonly OrchestrationVerificationRecord[];
  /** Currently focused task (e.g. open TaskDetailTab or selected task). */
  selectedTaskId?: string | null;
  /** Active nested Swarm detail, if loaded. */
  swarmDetail?: {
    session: SwarmSessionView;
    verifications: readonly OrchestrationVerificationRecord[];
    posts: readonly SwarmPost[];
    readOnly: boolean;
  } | null;
}

function swarmHasIntegrationChanges(
  session: SwarmSessionView,
  posts: readonly SwarmPost[],
): boolean {
  if (!session.integrationBranch) return false;
  if (session.landingGate.headCommit) return true;
  if (session.landingGate.status !== 'idle') return true;
  return posts.some((p) => p.from === 'host' && /^\s*\[landed\]/.test(p.text));
}

function standaloneTaskHasChanges(task: WorkstreamTask): boolean {
  const gate = task.landingGate;
  if (!gate) return false;
  return Boolean(gate.headCommit) || gate.status !== 'idle';
}

function standaloneTaskAgent(
  task: WorkstreamTask,
  agents: readonly WorkstreamAgentView[] | undefined,
): WorkstreamAgentView | null {
  if (!agents) return null;
  const direct = task.assigneeAgentId ? agents.find((a) => a.id === task.assigneeAgentId) : undefined;
  if (direct && !direct.readOnly && Boolean(direct.worktreePath || direct.branch)) return direct;
  return agents.find((a) => a.taskId === task.id && !a.readOnly && Boolean(a.worktreePath || a.branch))
    ?? direct
    ?? null;
}

function canVerifyStandaloneAgent(agent: WorkstreamAgentView | null): boolean {
  return Boolean(
    agent &&
    !agent.readOnly &&
    agent.archived !== 'computer-deleted' &&
    agent.workspaceMode === 'worktree' &&
    agent.worktreePath,
  );
}

function standaloneTaskVerifications(
  task: WorkstreamTask,
  agent: WorkstreamAgentView | null,
  verifications: readonly OrchestrationVerificationRecord[] | undefined,
): OrchestrationVerificationRecord[] {
  if (!verifications || verifications.length === 0) return [];
  const gateVerId = task.landingGate?.verificationId ?? null;
  return verifications.filter(
    (v) =>
      (gateVerId !== null && v.id === gateVerId) ||
      (agent !== null && v.dispatchId === agent.id),
  );
}

function repoDefaultBranch(workstream: Workstream | null, repoId: string | null): string {
  if (!workstream) return 'main';
  return workstream.repos.find((r) => r.repoId === repoId)?.defaultBranch ?? workstream.repos[0]?.defaultBranch ?? 'main';
}

/**
 * Implements §7.5 conditional Landing Gate visibility:
 * - In S2 rollback (`workstreamMode === false`): always shows the Swarm gate when a Swarm is loaded.
 * - In Workstream mode (`workstreamMode === true`):
 *   - Visible ONLY when the selected active task (or active nested Swarm) has `deliveryTarget === 'local-main'`
 *     AND integration branch changes exist;
 *   - Completely hidden for `deliveryTarget === 'none'` or `'pr-only'`, or when no integration changes exist yet.
 *   - Supports both standalone writable tasks (`targetType: 'task'`) and nested Swarms (`targetType: 'swarm'`).
 */
export function resolveVisibleLandingGate(input: ConditionalLandingGateInput): ResolvedLandingGateTarget | null {
  if (!input.workstreamMode) {
    if (!input.swarmDetail) return null;
    const { session, verifications, posts, readOnly } = input.swarmDetail;
    return {
      targetType: 'swarm',
      targetId: session.id,
      label: session.title,
      targetBranch: session.targetBranch,
      integrationBranch: session.integrationBranch,
      canVerify: Boolean(session.integrationBranch),
      gate: session.landingGate,
      verifications,
      posts,
      readOnly,
      swarmSession: session,
    };
  }

  const swarmDetail = input.swarmDetail ?? null;
  const selected = input.selectedTaskId
    ? input.tasks.find((t) => t.id === input.selectedTaskId) ?? null
    : null;

  // If the user explicitly selected a task, strictly honor that task's deliveryTarget!
  if (selected) {
    if (selected.deliveryTarget !== 'local-main') return null;
    if (selected.swarmSessionId && swarmDetail && swarmDetail.session.id === selected.swarmSessionId) {
      if (!swarmHasIntegrationChanges(swarmDetail.session, swarmDetail.posts)) return null;
      return {
        targetType: 'swarm',
        targetId: swarmDetail.session.id,
        label: `${selected.id} · ${selected.title}`,
        targetBranch: swarmDetail.session.targetBranch,
        integrationBranch: swarmDetail.session.integrationBranch,
        canVerify: Boolean(swarmDetail.session.integrationBranch),
        gate: swarmDetail.session.landingGate,
        verifications: swarmDetail.verifications,
        posts: swarmDetail.posts,
        readOnly: input.readOnly || swarmDetail.readOnly,
        swarmSession: swarmDetail.session,
      };
    }
    if (!standaloneTaskHasChanges(selected)) return null;
    const agent = standaloneTaskAgent(selected, input.agents);
    return {
      targetType: 'task',
      targetId: selected.id,
      label: `${selected.id} · ${selected.title}`,
      targetBranch: repoDefaultBranch(input.workstream, selected.repoId),
      integrationBranch: agent?.branch ?? null,
      canVerify: canVerifyStandaloneAgent(agent),
      agentId: agent?.id ?? null,
      gate: selected.landingGate!,
      verifications: standaloneTaskVerifications(selected, agent, input.verifications),
      posts: [],
      readOnly: input.readOnly,
    };
  }

  // No explicit task selected: check active nested Swarm (if its owning task allows local-main) first,
  // then any active standalone task with deliveryTarget === 'local-main' and integration changes.
  if (swarmDetail) {
    const ownerTask = input.tasks.find((t) => t.swarmSessionId === swarmDetail.session.id) ?? null;
    const allowsLocalMain = ownerTask ? ownerTask.deliveryTarget === 'local-main' : true;
    if (allowsLocalMain && swarmHasIntegrationChanges(swarmDetail.session, swarmDetail.posts)) {
      return {
        targetType: 'swarm',
        targetId: swarmDetail.session.id,
        label: ownerTask ? `${ownerTask.id} · ${ownerTask.title}` : swarmDetail.session.title,
        targetBranch: swarmDetail.session.targetBranch,
        integrationBranch: swarmDetail.session.integrationBranch,
        canVerify: Boolean(swarmDetail.session.integrationBranch),
        gate: swarmDetail.session.landingGate,
        verifications: swarmDetail.verifications,
        posts: swarmDetail.posts,
        readOnly: input.readOnly || swarmDetail.readOnly,
        swarmSession: swarmDetail.session,
      };
    }
  }

  const standaloneCandidate = input.tasks.find(
    (t) =>
      t.deliveryTarget === 'local-main' &&
      t.status !== 'canceled' &&
      !t.swarmSessionId &&
      standaloneTaskHasChanges(t),
  );
  if (!standaloneCandidate) return null;
  const agent = standaloneTaskAgent(standaloneCandidate, input.agents);
  return {
    targetType: 'task',
    targetId: standaloneCandidate.id,
    label: `${standaloneCandidate.id} · ${standaloneCandidate.title}`,
    targetBranch: repoDefaultBranch(input.workstream, standaloneCandidate.repoId),
    integrationBranch: agent?.branch ?? null,
    canVerify: canVerifyStandaloneAgent(agent),
    agentId: agent?.id ?? null,
    gate: standaloneCandidate.landingGate!,
    verifications: standaloneTaskVerifications(standaloneCandidate, agent, input.verifications),
    posts: [],
    readOnly: input.readOnly,
  };
}

export interface NormalizedGateSummary {
  integration: { branch: string | null; head: string | null; landed: number };
  verification: { status: 'none' | OrchestrationVerificationRecord['status']; record: OrchestrationVerificationRecord | null };
  blind: {
    status: SwarmLandingGate['blindReviewStatus'];
    cli: string | null;
    blocking: OrchestrationReviewFinding[];
    advisory: OrchestrationReviewFinding[];
  };
  canConfirm: boolean;
  stage: string;
}

const GATE_STAGE_LABELS: Record<SwarmLandingGate['status'], string> = {
  idle: '待发布请求',
  verifying: '宿主验证中',
  blind_reviewing: '出口盲审中',
  ready: '就绪',
  awaiting_confirmation: '等待确认合入',
  published: '已合入主线',
};

export function summarizeLandingGate(target: ResolvedLandingGateTarget): NormalizedGateSummary {
  const gate = target.gate;
  const head = gate.headCommit;
  const byId = gate.verificationId
    ? target.verifications.find((v) => v.id === gate.verificationId) ?? null
    : null;
  const latestMatching = [...target.verifications]
    .reverse()
    .find((v) => {
      if (target.targetType === 'task') {
        const matchesScope = v.scope === 'worker' || v.scope === 'run';
        const matchesAgent = !target.agentId || v.dispatchId === target.agentId;
        return matchesScope && matchesAgent && (!head || v.snapshotOid === head);
      }
      return v.scope === 'run' && (!head || v.snapshotOid === head);
    }) ?? null;
  // For standalone tasks, a newer in-progress or rerun verification on the same head supersedes an older `gate.verificationId`.
  const record = target.targetType === 'task'
    ? (latestMatching && (!byId || latestMatching.createdAt >= byId.createdAt) ? latestMatching : byId)
    : (byId ?? latestMatching);
  const inferredPassed =
    !record &&
    Boolean(gate.verificationId) &&
    (gate.status === 'blind_reviewing' ||
      gate.status === 'ready' ||
      gate.status === 'awaiting_confirmation' ||
      gate.status === 'published');
  const verificationStatus: NormalizedGateSummary['verification']['status'] =
    record?.status ?? (gate.status === 'verifying' ? 'running' : inferredPassed ? 'passed' : 'none');
  const findings = gate.blindReviewFindings ?? [];
  const landed = target.posts.length > 0
    ? target.posts.filter((p) => p.from === 'host' && /^\s*\[landed\]/.test(p.text)).length
    : head ? 1 : 0;
  const verificationBlocking =
    verificationStatus === 'failed' ||
    verificationStatus === 'error' ||
    verificationStatus === 'interrupted' ||
    verificationStatus === 'running' ||
    verificationStatus === 'queued';
  const blindBlocking =
    gate.blindReviewStatus === 'rejected' ||
    gate.blindReviewStatus === 'running';
  return {
    integration: { branch: target.integrationBranch, head, landed },
    verification: { status: verificationStatus, record },
    blind: {
      status: gate.blindReviewStatus,
      cli: gate.blindReviewCliId,
      blocking: findings.filter((f) => f.severity === 'P0' || f.severity === 'P1'),
      advisory: findings.filter((f) => f.severity !== 'P0' && f.severity !== 'P1'),
    },
    canConfirm: gate.status === 'awaiting_confirmation' && Boolean(head) && !verificationBlocking && !blindBlocking,
    stage: GATE_STAGE_LABELS[gate.status],
  };
}

// 7. Persistence Health Banner (Orchestration + Workstream) --------------------------------------

export interface PersistenceBannerEntry {
  source: 'orchestration' | 'workstream';
  status: OrchestrationPersistenceHealth['status'];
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
      return `${subject}来自更新版本的 AhaStation（v${health.snapshotVersion ?? '?'}，当前支持 v${health.supportedVersion}），已降级为只读模式；该文件与当前版本不兼容，无法显示历史。请升级到最新版本。`;
    }
    return `${subject}来自更新版本的 AhaStation（v${health.snapshotVersion ?? '?'}，当前支持 v${health.supportedVersion}），已降级为只读模式：可以查看历史，不能派发或修改。请升级到最新版本。`;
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

export function resolvePersistenceBanners(input: {
  orchestration?: OrchestrationPersistenceHealth | null;
  workstream?: OrchestrationPersistenceHealth | null;
}): PersistenceBannerEntry[] {
  const out: PersistenceBannerEntry[] = [];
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
