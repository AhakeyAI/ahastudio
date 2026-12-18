import { RemoteLocation } from '../RemoteTaskList';
import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  CircleDashed,
  ClipboardList,
  ExternalLink,
  FileText,
  GitBranch,
  GitPullRequest,
  ListFilter,
  Network,
  Search,
  X } from 'lucide-react';
import type { SwarmDetail } from '../../lib/swarm-client';
import {
  ACTIVITY_LABELS,
  COORDINATOR,
  deriveTasks,
  deriveThreads,
  latestPostBy,
  memberActivity,
  postHeadline,
  teamMembers,
  type SwarmTaskRow,
} from '../../lib/swarm-view-model';
import {
  DEFAULT_OVERVIEW_TASK_PREFS,
  TASK_STATUS_EN_LABELS,
  deriveReadOnlyTaskBoardColumns,
  filterAndSortTasks,
  formatShortMonthDay,
  groupOverviewTasks,
  inProgressIconState,
  isAgentWaitingOnYou,
  loadOverviewTaskPrefs,
  projectTaskLinkChips,
  resolveEffectiveAgentFilter,
  saveOverviewTaskPrefs,
  taskAssociatedAgents,
  type OverviewTaskPrefs,
} from '../../lib/workstream-panel-model';
import { gitViewTargetFromRef } from '../../lib/git-view-target';
import type {
  UnreadableWorkstreamTask,
  Workstream,
  WorkstreamAgentView,
  WorkstreamTask,
  WorkstreamTaskStatus,
} from '../../types';
import type { GitViewTarget } from '../workstream/WorkstreamWorktreeLinks';
import { SwarmAllAvatar, SwarmAvatar } from './SwarmAvatar';
import { LoadingSpinner, Popover, PopoverContent, PopoverTrigger } from '../ui';

export interface WorkstreamOverviewContext {
  workstream: Workstream;
  tasks: readonly WorkstreamTask[];
  unreadableTasks: readonly UnreadableWorkstreamTask[];
  agents: readonly WorkstreamAgentView[];
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  onOpenTask: (taskId: string) => void;
  onOpenWorkstreamAgent: (agent: WorkstreamAgentView) => void;
  onOpenDoc: (path: string) => void;
  /** Shows one worktree of a task in the right panel's Changes / Worktrees tab. */
  onOpenGitTarget?: (target: GitViewTarget) => void;
}

const ALL_TASK_STATUSES: readonly WorkstreamTaskStatus[] = ['todo', 'in_progress', 'in_review', 'done', 'canceled'];

function MemberBadge({ name, onOpen }: { name: string; onOpen?: () => void }) {
  return (
    <button type="button" className="swarm-badge" onClick={onOpen} title={`打开 @${name} 的会话`}>
      <SwarmAvatar name={name} size={18} />
      <span>{name}</span>
    </button>
  );
}

function TaskStatus({ row }: { row: SwarmTaskRow }) {
  if (row.done) return <span className="swarm-task-check is-done"><Check size={11} strokeWidth={3} /></span>;
  if (row.member.state === 'working') return <span className="swarm-task-check is-working"><LoadingSpinner size={11} /></span>;
  return <span className="swarm-task-check"><CircleDashed size={11} /></span>;
}

type TaskGlyphKind = WorkstreamTaskStatus | 'waiting_on_you';

/** 15px Factory-style status glyphs; `in_progress` keeps the live pulse vs. idle half-ring dual state. */
export function TaskStatusGlyph({ kind, live = false, size = 15 }: { kind: TaskGlyphKind; live?: boolean; size?: number }) {
  const common = { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true as const };
  if (kind === 'waiting_on_you') {
    return (
      <span className="ws-glyph is-waiting" title="Waiting on you">
        <svg {...common}><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 4.6v4.1" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /><circle cx="8" cy="11.2" r="0.95" fill="currentColor" /></svg>
      </span>
    );
  }
  if (kind === 'in_progress') {
    return live ? (
      <span className="ws-glyph is-in_progress is-live" title="In progress · an agent is running">
        <svg {...common}><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" opacity="0.35" /><circle className="ws-glyph-pulse" cx="8" cy="8" r="3.2" fill="currentColor" /></svg>
      </span>
    ) : (
      <span className="ws-glyph is-in_progress" title="In progress · agents idle">
        <svg {...common}><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 4.2 A3.8 3.8 0 0 1 8 11.8 Z" fill="currentColor" /></svg>
      </span>
    );
  }
  if (kind === 'in_review') {
    return (
      <span className="ws-glyph is-in_review" title="In review">
        <svg {...common}><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M8 4.2 A3.8 3.8 0 1 1 4.2 8 L8 8 Z" fill="currentColor" /></svg>
      </span>
    );
  }
  if (kind === 'done') {
    return (
      <span className="ws-glyph is-done" title="Done">
        <svg {...common}><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M5.3 8.2l1.9 1.9 3.6-3.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </span>
    );
  }
  if (kind === 'canceled') {
    return (
      <span className="ws-glyph is-canceled" title="Canceled">
        <svg {...common}><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" /><path d="M5.6 10.4l4.8-4.8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
      </span>
    );
  }
  return (
    <span className="ws-glyph is-todo" title="To do">
      <svg {...common}><circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
    </span>
  );
}

function TaskRowGlyph({ task, agents }: { task: WorkstreamTask; agents: readonly WorkstreamAgentView[] }) {
  return <TaskStatusGlyph kind={task.status} live={task.status === 'in_progress' && inProgressIconState(task, agents) === 'running'} />;
}
function StartingHero({ names, scoping }: { names: string[]; scoping: boolean }) {
  const shown = names.slice(0, 3);
  while (shown.length < 3) shown.push(['frontend', 'backend', 'verifier'][shown.length]!);
  return (
    <div className="swarm-hero">
      <div className="swarm-hero-stage">
        <svg className="swarm-hero-art" viewBox="0 0 260 130" aria-hidden="true">
          {[22, 65, 108].map((y, i) => (
            <path key={y} d={`M64 65 C 120 65, 150 ${y}, 214 ${y}`} className={`swarm-hero-path is-${i}`} />
          ))}
        </svg>
        <span className="swarm-hero-coord"><SwarmAvatar name={COORDINATOR} size={52} /></span>
        {shown.map((name, i) => (
          <span key={name} className="swarm-hero-worker" style={{ top: 2 + i * 43 }}><SwarmAvatar name={name} size={40} /></span>
        ))}
      </div>
      <h3>{scoping ? '团队蓝图讨论中' : '你的 Swarm 正在启动'}</h3>
      <ul className="swarm-hero-points">
        <li><SwarmAvatar name={COORDINATOR} size={26} /><div><b>一个目标</b><span>协调者把它拆成任务。</span></div></li>
        <li><SwarmAvatar name={shown[0]!} size={26} /><div><b>多名成员</b><span>每人认领一块，并行推进。</span></div></li>
        <li><SwarmAvatar name={shown[1]!} size={26} /><div><b>一块看板</b><span>进展都落在这里，需要你时才会叫你。</span></div></li>
      </ul>
      <p className="swarm-hero-wait">{scoping ? '协调者正在与你确认蓝图，确认后团队开工' : '等待第一条进展'}</p>
    </div>
  );
}

function TaskLinkChips({
  task,
  agents,
  repos,
  onOpenTask,
  onOpenWorkstreamAgent,
  onOpenDoc,
  onOpenGitTarget,
}: {
  task: WorkstreamTask;
  agents: readonly WorkstreamAgentView[];
  repos: readonly { repoId: string; rootPath: string }[];
  onOpenTask: (taskId: string) => void;
  onOpenWorkstreamAgent: (agent: WorkstreamAgentView) => void;
  onOpenDoc: (path: string) => void;
  onOpenGitTarget?: (target: GitViewTarget) => void;
}) {
  const { chips, overflow } = projectTaskLinkChips(task, agents, repos);
  if (chips.length === 0) return null;
  const openExternal = (url: string) => {
    void window.vibeMeet?.shellPty?.openLink?.({ target: url });
  };
  return (
    <span className="ws-chip-row">
      {chips.map((chip) => {
        if (chip.kind === 'agent') {
          const waiting = isAgentWaitingOnYou(chip.agent);
          const running = !chip.agent.archived && chip.agent.status === 'running';
          const state = waiting ? 'waiting on you' : chip.agent.archived ? 'archived' : running ? 'running' : 'idle';
          return (
            <button
              key={chip.key}
              type="button"
              className={`ws-link-chip${waiting ? ' is-waiting' : running ? ' is-live' : ''}`}
              title={`@${chip.agent.handle} · ${state}`}
              aria-label={`Open @${chip.agent.handle} (${state})`}
              onClick={(event) => {
                event.stopPropagation();
                onOpenWorkstreamAgent(chip.agent);
              }}
            >
              <Bot size={12} />
              {chip.agent.remoteTaskId && <span className="sr-only"><RemoteLocation id={chip.agent.remoteTaskId} /></span>}
            </button>
          );
        }
        if (chip.kind === 'doc') {
          return (
            <button key={chip.key} type="button" className="ws-link-chip" title={chip.label === chip.path ? chip.path : `${chip.label}\n${chip.path}`} aria-label={`Open ${chip.path}`}
              onClick={(event) => { event.stopPropagation(); onOpenDoc(chip.path); }}>
              <FileText size={12} />
            </button>
          );
        }
        if (chip.kind === 'worktree') {
          const ref = chip.ref;
          return (
            <button key={chip.key} type="button" className="ws-link-chip" title={`${ref.branch ?? '(detached)'} · @${ref.handle}\n${ref.worktreePath}`} aria-label={`Review ${ref.branch ?? ref.worktreePath} changes`}
              disabled={!onOpenGitTarget}
              onClick={(event) => { event.stopPropagation(); onOpenGitTarget?.(gitViewTargetFromRef(ref, 'changes', task.id)); }}>
              <GitBranch size={12} />
            </button>
          );
        }
        return (
          <button key={chip.key} type="button" className="ws-link-chip" title={chip.label === chip.url ? chip.url : `${chip.label}\n${chip.url}`} aria-label={`Open ${chip.url}`}
            onClick={(event) => { event.stopPropagation(); openExternal(chip.url); }}>
            {chip.kind === 'pr' ? <GitPullRequest size={12} /> : <ExternalLink size={12} />}
          </button>
        );
      })}
      {overflow > 0 && (
        <button type="button" className="ws-link-chip is-more" title={`${overflow} more linked items`} aria-label={`${overflow} more linked items on ${task.id}`}
          onClick={(event) => { event.stopPropagation(); onOpenTask(task.id); }}>
          +{overflow}
        </button>
      )}
    </span>
  );
}

function WorkstreamTasksOverview({
  ws,
  detail,
  onOpenMember,
}: {
  ws: WorkstreamOverviewContext;
  detail?: SwarmDetail | null;
  onOpenMember?: (memberId: string) => void;
}) {
  const { workstream, tasks, unreadableTasks, agents, selectedTaskId, onSelectTask, onOpenTask, onOpenWorkstreamAgent, onOpenDoc, onOpenGitTarget } = ws;
  const [prefs, setPrefs] = useState<OverviewTaskPrefs>(() => loadOverviewTaskPrefs(typeof localStorage !== 'undefined' ? localStorage : null));
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [unreadableOpen, setUnreadableOpen] = useState(false);
  const [closedThreads, setClosedThreads] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    saveOverviewTaskPrefs(typeof localStorage !== 'undefined' ? localStorage : null, prefs);
  }, [prefs]);

  // Ctrl+B shortcut to toggle List / Board mode (ignored when typing in inputs/textareas).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'b') return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable)) return;
      event.preventDefault();
      setPrefs((prev) => ({ ...prev, viewMode: prev.viewMode === 'list' ? 'board' : 'list' }));
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const selectableAgents = useMemo(() => agents.filter((a) => a.role !== 'orchestrator'), [agents]);
  const effectiveAgentFilter = useMemo(
    () => resolveEffectiveAgentFilter(prefs.agentFilter, selectableAgents),
    [prefs.agentFilter, selectableAgents],
  );
  const effectivePrefs = useMemo<OverviewTaskPrefs>(
    () => (effectiveAgentFilter === prefs.agentFilter ? prefs : { ...prefs, agentFilter: effectiveAgentFilter }),
    [prefs, effectiveAgentFilter],
  );
  const filteredTasks = useMemo(() => filterAndSortTasks(tasks, agents, effectivePrefs), [tasks, agents, effectivePrefs]);
  const taskGroups = useMemo(() => groupOverviewTasks(filteredTasks, agents), [filteredTasks, agents]);
  const boardColumns = useMemo(() => deriveReadOnlyTaskBoardColumns(filteredTasks), [filteredTasks]);
  const activeFilterCount = effectivePrefs.statuses.length + (effectivePrefs.agentFilter ? 1 : 0);
  const hasFilters = Boolean(effectivePrefs.query.trim()) || activeFilterCount > 0;
  const now = Date.now();

  const swarmTasks = useMemo(() => (detail ? deriveTasks(detail.members, detail.posts) : []), [detail]);
  const swarmThreads = useMemo(() => (detail ? deriveThreads(detail.session, swarmTasks) : []), [detail, swarmTasks]);

  const toggleStatusFilter = (status: WorkstreamTaskStatus) => {
    setPrefs((prev) => ({
      ...prev,
      statuses: prev.statuses.includes(status) ? prev.statuses.filter((s) => s !== status) : [...prev.statuses, status],
    }));
  };
  const clearFilters = () => setPrefs((p) => ({ ...DEFAULT_OVERVIEW_TASK_PREFS, viewMode: p.viewMode, sortBy: p.sortBy }));
  const openTask = (taskId: string) => {
    onSelectTask?.(taskId);
    onOpenTask(taskId);
  };
  const chipProps = { agents, repos: workstream.repos, onOpenTask: openTask, onOpenWorkstreamAgent, onOpenDoc, ...(onOpenGitTarget ? { onOpenGitTarget } : {}) };

  return (
    <div className="ws-tasks">
      <div className="ws-toolbar" role="toolbar" aria-label="Tasks toolbar">
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" className={`ws-filter-btn${activeFilterCount > 0 ? ' is-active' : ''}`} aria-label="Filter tasks">
              <ListFilter size={14} />
              <span>Filter</span>
              {activeFilterCount > 0 && <span className="ws-filter-count">{activeFilterCount}</span>}
            </button>
          </PopoverTrigger>
          <PopoverContent align="start" sideOffset={6} className="ws-filter-pop">
            <div className="ws-filter-section">
              <span className="ws-filter-heading">Status</span>
              {ALL_TASK_STATUSES.map((status) => (
                <label key={status} className="ws-filter-check">
                  <input type="checkbox" checked={prefs.statuses.includes(status)} onChange={() => toggleStatusFilter(status)} />
                  <TaskStatusGlyph kind={status} size={14} />
                  <span>{TASK_STATUS_EN_LABELS[status]}</span>
                </label>
              ))}
            </div>
            <div className="ws-filter-section">
              <span className="ws-filter-heading">Agent</span>
              <select
                aria-label="Filter by agent"
                value={effectivePrefs.agentFilter}
                onChange={(e) => setPrefs((p) => ({ ...p, agentFilter: e.target.value }))}
              >
                <option value="">All agents</option>
                <option value="unassigned">Unassigned</option>
                {selectableAgents.map((a) => (
                  <option key={a.id} value={a.id}>@{a.handle}</option>
                ))}
              </select>
            </div>
            <div className="ws-filter-section">
              <span className="ws-filter-heading">Sort by</span>
              <div className="ws-seg is-small" role="radiogroup" aria-label="Sort tasks">
                {(['updatedAt', 'createdAt'] as const).map((key) => (
                  <button key={key} type="button" role="radio" aria-checked={prefs.sortBy === key} className={prefs.sortBy === key ? 'is-active' : ''}
                    onClick={() => setPrefs((p) => ({ ...p, sortBy: key }))}>
                    {key === 'updatedAt' ? 'Updated' : 'Created'}
                  </button>
                ))}
              </div>
            </div>
            <div className="ws-filter-foot">
              <button type="button" className="ws-text-btn" disabled={!hasFilters} onClick={clearFilters}>Clear</button>
            </div>
          </PopoverContent>
        </Popover>
        <label className="ws-search">
          <Search size={14} />
          <input
            aria-label="Search tasks"
            value={prefs.query}
            placeholder="Search tasks"
            onChange={(e) => setPrefs((p) => ({ ...p, query: e.target.value }))}
          />
          {prefs.query && (
            <button type="button" aria-label="Clear search" onClick={() => setPrefs((p) => ({ ...p, query: '' }))}>
              <X size={12} />
            </button>
          )}
        </label>
        <div className="ws-seg" role="tablist" aria-label="Task view">
          <button type="button" role="tab" aria-selected={prefs.viewMode === 'list'} className={prefs.viewMode === 'list' ? 'is-active' : ''}
            title="List (Ctrl+B)" onClick={() => setPrefs((p) => ({ ...p, viewMode: 'list' }))}>
            List
          </button>
          <button type="button" role="tab" aria-selected={prefs.viewMode === 'board'} className={prefs.viewMode === 'board' ? 'is-active' : ''}
            title="Board (Ctrl+B)" onClick={() => setPrefs((p) => ({ ...p, viewMode: 'board' }))}>
            Board
          </button>
        </div>
      </div>

      {unreadableTasks.length > 0 && (
        <div className="ws-ov-unreadable" role="alert">
          <button type="button" className="ws-ov-unreadable-head" aria-expanded={unreadableOpen} onClick={() => setUnreadableOpen((v) => !v)}>
            <AlertTriangle size={13} />
            <span>{unreadableTasks.length} task file{unreadableTasks.length === 1 ? '' : 's'} could not be read (the rest of the list is unaffected)</span>
            <span className="swarm-spacer" />
            {unreadableOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </button>
          {unreadableOpen && (
            <ul className="ws-ov-unreadable-list">
              {unreadableTasks.map((u) => (
                <li key={u.taskId}>
                  <b>{u.taskId}</b>
                  <span>{u.reason}</span>
                  <code>{u.path}</code>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {filteredTasks.length === 0 ? (
        <div className="ws-empty">
          {tasks.length === 0 ? (
            <>
              <ClipboardList size={20} />
              <p>No tasks yet</p>
              <small>Describe the work to the orchestrator in the main conversation. It creates TASK-N items and delegates agents.</small>
            </>
          ) : (
            <>
              <p>No tasks match the current filters</p>
              <button type="button" className="ws-text-btn" onClick={clearFilters}>Clear filters</button>
            </>
          )}
        </div>
      ) : prefs.viewMode === 'board' ? (
        <div className="ws-board" role="list" aria-label="Task board">
          {boardColumns.map((col) => (
            <section key={col.status} className={`ws-board-col is-${col.status}`} role="listitem">
              <header className="ws-group-head is-static">
                <TaskStatusGlyph kind={col.status} />
                <span className="ws-group-label">{TASK_STATUS_EN_LABELS[col.status]}</span>
                <span className="ws-group-count">{col.tasks.length}</span>
              </header>
              <div className="ws-board-col-body">
                {col.tasks.map((task) => {
                  const waiting = taskAssociatedAgents(task, agents).some(isAgentWaitingOnYou);
                  return (
                    <div
                      key={task.id}
                      className={`ws-board-card${selectedTaskId === task.id ? ' is-selected' : ''}${waiting ? ' is-waiting' : ''}`}
                      onClick={() => openTask(task.id)}
                    >
                      <div className="ws-board-card-top">
                        <TaskRowGlyph task={task} agents={agents} />
                        <span className="ws-task-id">{task.id}</span>
                        {waiting && <span className="ws-waiting-pill">Waiting on you</span>}
                        <span className="swarm-spacer" />
                        <span className="ws-task-date">{formatShortMonthDay(task.updatedAt, now)}</span>
                      </div>
                      <button type="button" className="ws-board-card-title" title={`${task.id} · ${task.title}`} onClick={(e) => { e.stopPropagation(); openTask(task.id); }}>
                        {task.title}
                      </button>
                      <TaskLinkChips task={task} {...chipProps} />
                    </div>
                  );
                })}
                {col.tasks.length === 0 && <div className="ws-board-empty">No tasks</div>}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="ws-groups">
          {taskGroups.map((group) => {
            const collapsed = collapsedGroups[group.key] ?? group.defaultCollapsed;
            const showAll = expandedGroups[group.key] === true;
            const visible = showAll ? group.tasks : group.tasks.slice(0, group.defaultVisibleLimit);
            const hiddenCount = group.tasks.length - visible.length;
            return (
              <section key={group.key} className={`ws-group is-${group.key}`}>
                <button
                  type="button"
                  className="ws-group-head"
                  aria-expanded={!collapsed}
                  onClick={() => setCollapsedGroups((prev) => ({ ...prev, [group.key]: !collapsed }))}
                >
                  <TaskStatusGlyph kind={group.key === 'waiting_on_you' ? 'waiting_on_you' : group.key} live={group.key === 'in_progress' && group.tasks.some((t) => inProgressIconState(t, agents) === 'running')} />
                  <span className="ws-group-label">{group.label}</span>
                  <span className="ws-group-count">{group.tasks.length}</span>
                </button>
                {!collapsed && (
                  <ul className="ws-task-list">
                    {visible.map((task) => (
                      <li
                        key={task.id}
                        className={`ws-task-row${selectedTaskId === task.id ? ' is-selected' : ''}`}
                        onClick={() => openTask(task.id)}
                      >
                        <button type="button" className="ws-task-main" title={`${task.id} · ${task.title}`} onClick={(e) => { e.stopPropagation(); openTask(task.id); }}>
                          <TaskRowGlyph task={task} agents={agents} />
                          <span className="ws-task-id">{task.id}</span>
                          <span className="ws-task-title">{task.title}</span>
                        </button>
                        <TaskLinkChips task={task} {...chipProps} />
                        <span className="ws-task-date" title={new Date(task.updatedAt).toLocaleString()}>{formatShortMonthDay(task.updatedAt, now)}</span>
                      </li>
                    ))}
                    {hiddenCount > 0 && (
                      <li className="ws-more-row">
                        <button type="button" onClick={() => setExpandedGroups((prev) => ({ ...prev, [group.key]: true }))}>
                          <ChevronDown size={14} /> Show {hiddenCount} more
                        </button>
                      </li>
                    )}
                    {showAll && group.tasks.length > group.defaultVisibleLimit && (
                      <li className="ws-more-row">
                        <button type="button" onClick={() => setExpandedGroups((prev) => ({ ...prev, [group.key]: false }))}>
                          <ChevronUp size={14} /> Show less
                        </button>
                      </li>
                    )}
                  </ul>
                )}
              </section>
            );
          })}

          {/* Nested Swarm work threads keep their live member status next to the task list. */}
          {detail && swarmThreads.map((group) => {
            const open = !closedThreads.has(group.key);
            const all = group.rows.length > 0 && group.done === group.rows.length;
            return (
              <section key={`thread:${group.key}`} className="ws-group is-thread">
                <button
                  type="button"
                  className="ws-group-head"
                  aria-expanded={open}
                  onClick={() => setClosedThreads((prev) => {
                    const next = new Set(prev);
                    if (next.has(group.key)) next.delete(group.key); else next.add(group.key);
                    return next;
                  })}
                >
                  <Network size={14} className="ws-group-icon" />
                  <span className="ws-group-label">Swarm · {group.title}</span>
                  <span className="ws-group-count">{group.done}/{group.rows.length}</span>
                  <span className="swarm-spacer" />
                  <span className="swarm-muted">{all ? 'Done' : group.rows.length === 0 ? 'Unassigned' : 'In progress'}</span>
                </button>
                {open && group.rows.length > 0 && (
                  <ul className="ws-task-list">
                    {group.rows.map((row) => (
                      <li key={row.member.id} className="ws-task-row">
                        <button type="button" className="ws-task-main" title={`@${row.member.name} · ${row.title}`} onClick={() => onOpenMember?.(row.member.id)}>
                          <TaskStatusGlyph kind={row.done ? 'done' : 'in_progress'} live={!row.done && row.member.state === 'working'} />
                          <span className="ws-task-id">@{row.member.name}</span>
                          <RemoteLocation id={row.member.remoteTaskId} />
                          <span className="ws-task-title">{row.title}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
export function SwarmOverview({
  detail,
  onOpenMember,
  workstreamContext,
}: {
  detail?: SwarmDetail | null;
  onOpenMember?: (memberId: string) => void;
  workstreamContext?: WorkstreamOverviewContext | null;
}) {
  if (workstreamContext) {
    return <WorkstreamTasksOverview ws={workstreamContext} detail={detail} onOpenMember={onOpenMember} />;
  }
  if (!detail) return <div className="swarm-empty">正在加载总览…</div>;
  return <S2SwarmOverview detail={detail} onOpenMember={onOpenMember} />;
}

function S2SwarmOverview({
  detail,
  onOpenMember,
}: {
  detail: SwarmDetail;
  onOpenMember?: (memberId: string) => void;
}) {
  const { session, members, posts } = detail;
  const [tasksOpen, setTasksOpen] = useState(true);
  const [closedThreads, setClosedThreads] = useState<ReadonlySet<string>>(new Set());
  const tasks = useMemo(() => deriveTasks(members, posts), [members, posts]);
  const threads = useMemo(() => deriveThreads(session, tasks), [session, tasks]);
  const team = teamMembers(members);
  const live = team.filter((m) => m.state !== 'killed');
  const coordinatorPost = latestPostBy(posts, COORDINATOR);
  const started = posts.some((p) => team.some((m) => m.name === p.from));
  const openByName = (name: string) => {
    const member = team.find((m) => m.name === name);
    if (member) onOpenMember?.(member.id);
  };
  const doneCount = tasks.filter((t) => t.done).length;

  return (
    <div className="swarm-overview">
      {!started ? <StartingHero names={live.map((m) => m.name)} scoping={session.phase === 'scoping'} /> : (
        <>
          <section className="swarm-card swarm-goal">
            <span className="swarm-eyebrow">目标 · GOAL</span>
            <h3>{session.title}</h3>
            <p>{postHeadline(session.objective, 280)}</p>
          </section>

          {tasks.length > 0 && (
            <section className="swarm-card swarm-tasks">
              <button type="button" className="swarm-card-head" aria-expanded={tasksOpen} onClick={() => setTasksOpen((v) => !v)}>
                <span className={`swarm-task-check ${doneCount === tasks.length ? 'is-done' : ''}`}><Check size={11} strokeWidth={3} /></span>
                <span><b>已完成 {doneCount} / {tasks.length}</b> 项任务</span>
                <span className="swarm-spacer" />
                {tasksOpen ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
              </button>
              {tasksOpen && (
                <ul className="swarm-task-list">
                  {tasks.map((row) => (
                    <li key={row.member.id} className={row.member.state === 'killed' ? 'is-retired' : ''}>
                      <TaskStatus row={row} />
                      <button type="button" className="swarm-task-body" onClick={() => onOpenMember?.(row.member.id)}>
                        <b>{row.title}</b>
                        <span>{row.summary}</span>
                      </button>
                      <MemberBadge name={row.member.name} onOpen={() => onOpenMember?.(row.member.id)} />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {threads.length > 0 && (
            <section className="swarm-section">
              <h4 className="swarm-section-title">工作组 · Threads</h4>
              {threads.map((group) => {
                const open = !closedThreads.has(group.key);
                const all = group.rows.length > 0 && group.done === group.rows.length;
                return (
                  <div key={group.key} className="swarm-card swarm-thread">
                    <button
                      type="button"
                      className="swarm-card-head"
                      aria-expanded={open}
                      onClick={() => setClosedThreads((prev) => {
                        const next = new Set(prev);
                        if (next.has(group.key)) next.delete(group.key); else next.add(group.key);
                        return next;
                      })}
                    >
                      <i className={`swarm-dot ${all ? 'is-done' : group.rows.some((r) => r.member.state === 'working') ? 'is-working' : ''}`} />
                      <b>{group.title}</b>
                      <span className="swarm-muted">{all ? '已完成' : group.rows.length === 0 ? '待分派' : '进行中'}</span>
                      <span className="swarm-spacer" />
                      <span className="swarm-progress"><i style={{ width: `${group.rows.length ? (100 * group.done) / group.rows.length : 0}%` }} /></span>
                      <span className="swarm-muted swarm-tnum">{group.done}/{group.rows.length}</span>
                      {open ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                    </button>
                    {open && group.rows.length > 0 && (
                      <ul className="swarm-thread-list">
                        {group.rows.map((row) => (
                          <li key={row.member.id}>
                            <TaskStatus row={row} />
                            <span className="swarm-thread-title">{row.title}</span>
                            <MemberBadge name={row.member.name} onOpen={() => onOpenMember?.(row.member.id)} />
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </section>
          )}
        </>
      )}

      <section className="swarm-section">
        <h4 className="swarm-section-title">团队 · The team</h4>
        <div className="swarm-card swarm-coord-card">
          <SwarmAvatar name={COORDINATOR} size={56} />
          <div>
            <b>协调者 Coordinator</b>
            <span>{coordinatorPost ? postHeadline(coordinatorPost.text) : session.coordinatorSessionId ? '在主对话中与你协作' : '未绑定主对话'}</span>
          </div>
        </div>
        <div className="swarm-team-bar">
          {live.length > 0 && (
            <div className="swarm-team-chip is-all" title="全部成员">
              <SwarmAllAvatar names={live.map((m) => m.name)} size={40} />
              <span>全部</span>
            </div>
          )}
          {team.map((member) => {
            const activity = memberActivity(member);
            return (
              <button
                key={member.id}
                type="button"
                className={`swarm-team-chip is-${activity}`}
                title={`@${member.name} · ${ACTIVITY_LABELS[activity]}`}
                onClick={() => openByName(member.name)}
              >
                <SwarmAvatar name={member.name} size={40} activity={activity} retired={activity === 'retired'} />
                <span>@{member.name}</span>
                <RemoteLocation id={member.remoteTaskId} />
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
