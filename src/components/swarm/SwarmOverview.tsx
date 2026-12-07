import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  CircleDashed,
  ExternalLink,
  FileText,
  GitPullRequest,
  LayoutGrid,
  List,
  Loader2,
  Search,
  X,
} from 'lucide-react';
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
  deriveReadOnlyTaskBoardColumns,
  filterAndSortTasks,
  groupOverviewTasks,
  inProgressIconState,
  isAgentWaitingOnYou,
  loadOverviewTaskPrefs,
  resolveEffectiveAgentFilter,
  saveOverviewTaskPrefs,
  taskAssociatedAgents,
  taskWorktreeRefs,
  type OverviewTaskPrefs,
} from '../../lib/workstream-panel-model';
import { TASK_STATUS_LABELS, TASK_STATUS_TONES } from '../../lib/workstream-ui-model';
import type {
  UnreadableWorkstreamTask,
  Workstream,
  WorkstreamAgentView,
  WorkstreamTask,
  WorkstreamTaskStatus,
} from '../../types';
import { WorkstreamWorktreeLinks, type GitViewTarget } from '../workstream/WorkstreamWorktreeLinks';
import { SwarmAllAvatar, SwarmAvatar } from './SwarmAvatar';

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
  if (row.member.state === 'working') return <span className="swarm-task-check is-working"><Loader2 size={11} className="swarm-spin" /></span>;
  return <span className="swarm-task-check"><CircleDashed size={11} /></span>;
}

function WorkstreamTaskIcon({ task, agents }: { task: WorkstreamTask; agents: readonly WorkstreamAgentView[] }) {
  if (task.status === 'done') {
    return <span className="swarm-task-check is-done" title="已完成"><Check size={11} strokeWidth={3} /></span>;
  }
  if (task.status === 'canceled') {
    return <span className="swarm-task-check is-canceled" title="已取消"><X size={10} strokeWidth={2.5} /></span>;
  }
  if (task.status === 'in_review') {
    return <span className="swarm-task-check is-review" title="待审阅"><i className="ws-review-dot" /></span>;
  }
  if (task.status === 'in_progress') {
    const mode = inProgressIconState(task, agents);
    return mode === 'running' ? (
      <span className="swarm-task-check is-working is-pulsing" title="进行中 · 有 Agent 正在执行">
        <i className="ws-pulse-dot" />
      </span>
    ) : (
      <span className="swarm-task-check is-half-ring" title="进行中 · 关联 Agent 当前空闲">
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="1.6" opacity="0.35" />
          <path d="M8 2 A6 6 0 0 1 8 14 Z" fill="currentColor" />
        </svg>
      </span>
    );
  }
  return <span className="swarm-task-check" title="待办"><CircleDashed size={11} /></span>;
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
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({ done: true, canceled: true });
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [expandedTasks, setExpandedTasks] = useState<ReadonlySet<string>>(new Set());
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

  const selectableAgents = useMemo(() => agents.filter((a) => a.role !== 'orchestrator' && a.role !== 'blind-reviewer'), [agents]);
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
  const hasFilters = Boolean(effectivePrefs.query.trim() || effectivePrefs.statuses.length > 0 || effectivePrefs.agentFilter);

  const swarmTasks = useMemo(() => (detail ? deriveTasks(detail.members, detail.posts) : []), [detail]);
  const swarmThreads = useMemo(() => (detail ? deriveThreads(detail.session, swarmTasks) : []), [detail, swarmTasks]);

  const toggleStatusFilter = (status: WorkstreamTaskStatus) => {
    setPrefs((prev) => ({
      ...prev,
      statuses: prev.statuses.includes(status) ? prev.statuses.filter((s) => s !== status) : [...prev.statuses, status],
    }));
  };

  const toggleTaskExpand = (taskId: string) => {
    setExpandedTasks((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const openExternal = (url: string) => {
    void window.vibeMeet?.shellPty?.openLink?.({ target: url });
  };

  const orchestrator = agents.find((a) => a.role === 'orchestrator') ?? null;
  const teamAgents = agents.filter((a) => a.role !== 'orchestrator' && a.role !== 'blind-reviewer');
  const liveTeam = teamAgents.filter((a) => !a.archived);

  return (
    <div className="swarm-overview">
      {/* Unreadable tasks recovery banner */}
      {unreadableTasks.length > 0 && (
        <div className="ws-ov-unreadable" role="alert">
          <button
            type="button"
            className="ws-ov-unreadable-head"
            aria-expanded={unreadableOpen}
            onClick={() => setUnreadableOpen((v) => !v)}
          >
            <AlertTriangle size={13} />
            <span>发现 {unreadableTasks.length} 个损坏或无法解析的任务文件（未阻塞其余列表）</span>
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

      {/* GOAL card */}
      <section className="swarm-card swarm-goal">
        <span className="swarm-eyebrow">目标 · GOAL</span>
        <h3>{workstream.title}</h3>
        <p>{workstream.goal || '在中间主对话告诉 Orchestrator 本工作流的长期目标，它会拆解任务并协调执行。'}</p>
        {workstream.repos.length > 0 && (
          <div className="ws-ov-repos">
            {workstream.repos.map((repo) => (
              <span key={repo.repoId} className="swarm-chip" title={repo.rootPath}>
                {repo.label} · {repo.defaultBranch}
              </span>
            ))}
          </div>
        )}
      </section>

      {/* Workstream Tasks core view */}
      <section className="swarm-section ws-ov-tasks">
        <div className="ws-ov-tasks-head">
          <h4 className="swarm-section-title">任务 · Tasks ({filteredTasks.length}/{tasks.length})</h4>
          <span className="swarm-spacer" />
          <div className="swarm-segmented" role="tablist" aria-label="任务视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={prefs.viewMode === 'list'}
              className={prefs.viewMode === 'list' ? 'is-active' : ''}
              title="列表视图 (Ctrl+B)"
              onClick={() => setPrefs((p) => ({ ...p, viewMode: 'list' }))}
            >
              <List size={12} /> 列表
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={prefs.viewMode === 'board'}
              className={prefs.viewMode === 'board' ? 'is-active' : ''}
              title="只读看板视图 (Ctrl+B)"
              onClick={() => setPrefs((p) => ({ ...p, viewMode: 'board' }))}
            >
              <LayoutGrid size={12} /> 看板
            </button>
          </div>
        </div>

        {/* Search + filters + sort */}
        <div className="ws-ov-controls">
          <label className="swarm-search">
            <Search size={13} />
            <input
              aria-label="搜索任务"
              value={prefs.query}
              placeholder="搜索 TASK-N / 标题 / 备注"
              onChange={(e) => setPrefs((p) => ({ ...p, query: e.target.value }))}
            />
            {prefs.query && (
              <button type="button" aria-label="清除搜索" onClick={() => setPrefs((p) => ({ ...p, query: '' }))}>
                <X size={12} />
              </button>
            )}
          </label>
          <select
            aria-label="按 Agent 筛选"
            value={effectivePrefs.agentFilter}
            onChange={(e) => setPrefs((p) => ({ ...p, agentFilter: e.target.value }))}
          >
            <option value="">全部 Agent</option>
            <option value="unassigned">未分配</option>
            {selectableAgents.map((a) => (
              <option key={a.id} value={a.id}>@{a.handle}</option>
            ))}
          </select>
          <select
            aria-label="排序方式"
            value={prefs.sortBy}
            onChange={(e) => setPrefs((p) => ({ ...p, sortBy: e.target.value as OverviewTaskPrefs['sortBy'] }))}
          >
            <option value="updatedAt">按更新时间</option>
            <option value="createdAt">按创建时间</option>
          </select>
        </div>

        {/* Status multi-select chips */}
        <div className="ws-ov-status-pills" role="group" aria-label="按状态筛选">
          {ALL_TASK_STATUSES.map((status) => {
            const active = prefs.statuses.includes(status);
            return (
              <button
                key={status}
                type="button"
                className={`ws-ov-filter-pill${active ? ' is-active' : ''}`}
                aria-pressed={active}
                onClick={() => toggleStatusFilter(status)}
              >
                <span className={`ws-dot ws-tone-${TASK_STATUS_TONES[status]}`} aria-hidden="true" />
                {TASK_STATUS_LABELS[status]}
              </button>
            );
          })}
        </div>

        {/* Active filter chips bar */}
        {hasFilters && (
          <div className="ws-ov-active-chips">
            {prefs.query.trim() && (
              <span className="swarm-chip">
                关键词: {prefs.query.trim()}
                <button type="button" aria-label="清除关键词" onClick={() => setPrefs((p) => ({ ...p, query: '' }))}><X size={10} /></button>
              </span>
            )}
            {prefs.statuses.map((st) => (
              <span key={st} className="swarm-chip">
                状态: {TASK_STATUS_LABELS[st]}
                <button type="button" aria-label={`移除 ${TASK_STATUS_LABELS[st]}`} onClick={() => toggleStatusFilter(st)}><X size={10} /></button>
              </span>
            ))}
            {effectivePrefs.agentFilter && (
              <span className="swarm-chip">
                Agent: {effectivePrefs.agentFilter === 'unassigned' ? '未分配' : `@${selectableAgents.find((a) => a.id === effectivePrefs.agentFilter)?.handle ?? effectivePrefs.agentFilter}`}
                <button type="button" aria-label="清除 Agent 筛选" onClick={() => setPrefs((p) => ({ ...p, agentFilter: '' }))}><X size={10} /></button>
              </span>
            )}
            <button
              type="button"
              className="swarm-link"
              onClick={() => setPrefs((p) => ({ ...DEFAULT_OVERVIEW_TASK_PREFS, viewMode: p.viewMode, sortBy: p.sortBy }))}
            >
              全部清除
            </button>
          </div>
        )}

        {/* Task List vs Read-only Board */}
        {filteredTasks.length === 0 ? (
          <div className="swarm-empty">
            {tasks.length === 0
              ? '还没有任务。在中间主对话描述需求，Orchestrator 会自动创建 TASK-N 并分配子 Agent。'
              : '没有符合当前筛选条件的任务。'}
          </div>
        ) : prefs.viewMode === 'board' ? (
          <div className="ws-ov-board-wrap">
            <div className="ws-ov-board-hint">看板列为只读展示，任务状态由 Agent 推进或点击卡片进入详情页调整（Ctrl+B 切回列表）。</div>
            <div className="ws-ov-board">
              {boardColumns.map((col) => (
                <div key={col.status} className="ws-ov-board-col">
                  <header className="ws-ov-board-col-head">
                    <span className={`ws-dot ws-tone-${TASK_STATUS_TONES[col.status]}`} aria-hidden="true" />
                    <b>{TASK_STATUS_LABELS[col.status]}</b>
                    <span className="swarm-muted swarm-tnum">{col.tasks.length}</span>
                  </header>
                  <div className="ws-ov-board-col-body">
                    {col.tasks.map((task) => {
                      const assoc = taskAssociatedAgents(task, agents).filter((a) => !a.archived);
                      const waiting = assoc.some(isAgentWaitingOnYou);
                      return (
                        <button
                          key={task.id}
                          type="button"
                          className={`ws-ov-board-card${selectedTaskId === task.id ? ' is-selected' : ''}${waiting ? ' is-waiting' : ''}`}
                          onClick={() => {
                            onSelectTask?.(task.id);
                            onOpenTask(task.id);
                          }}
                        >
                          <div className="ws-ov-board-card-top">
                            <WorkstreamTaskIcon task={task} agents={agents} />
                            <span className="swarm-tnum">{task.id}</span>
                            {waiting && <span className="swarm-chip is-warn">待你处理</span>}
                          </div>
                          <b>{task.title}</b>
                          {assoc.length > 0 && (
                            <div className="ws-ov-board-card-agents">
                              {assoc.slice(0, 3).map((a) => (
                                <span key={a.id} className="swarm-chip">@{a.handle}</span>
                              ))}
                            </div>
                          )}
                        </button>
                      );
                    })}
                    {col.tasks.length === 0 && <div className="ws-ov-board-empty">—</div>}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="ws-ov-groups">
            {taskGroups.map((group) => {
              const collapsed = collapsedGroups[group.key] ?? group.defaultCollapsed;
              const showAll = expandedGroups[group.key] === true;
              const visible = showAll ? group.tasks : group.tasks.slice(0, group.defaultVisibleLimit);
              const hiddenCount = group.tasks.length - visible.length;
              return (
                <div key={group.key} className={`swarm-card ws-ov-group is-${group.key}`}>
                  <button
                    type="button"
                    className="swarm-card-head"
                    aria-expanded={!collapsed}
                    onClick={() => setCollapsedGroups((prev) => ({ ...prev, [group.key]: !collapsed }))}
                  >
                    <span className={`ws-ov-group-dot is-${group.key}`} aria-hidden="true" />
                    <b>{group.label}</b>
                    <span className="swarm-muted swarm-tnum">{group.tasks.length}</span>
                    <span className="swarm-spacer" />
                    {collapsed ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
                  </button>
                  {!collapsed && (
                    <ul className="swarm-task-list ws-ov-task-list">
                      {visible.map((task) => {
                        const isExpanded = expandedTasks.has(task.id);
                        const assoc = taskAssociatedAgents(task, agents);
                        const prs = task.links.filter((l) => l.kind === 'pr');
                        const docLinks = task.links.filter((l) => l.kind === 'document' || l.kind === 'experiment');
                        const urlLinks = task.links.filter((l) => l.kind === 'url');
                        const worktreeRefs = taskWorktreeRefs(task, agents, workstream.repos);
                        const hasDetails = assoc.length > 0 || worktreeRefs.length > 0 || prs.length > 0 || docLinks.length > 0 || urlLinks.length > 0;
                        const primaryAgent = assoc.find((a) => a.id === task.assigneeAgentId) ?? assoc[0] ?? null;
                        return (
                          <li key={task.id} className={`ws-ov-task-item${selectedTaskId === task.id ? ' is-selected' : ''}`}>
                            <div className="ws-ov-task-row">
                              <button
                                type="button"
                                className="ws-ov-expand-btn"
                                aria-expanded={isExpanded}
                                aria-label={isExpanded ? `收起 ${task.id} 关联项` : `展开 ${task.id} 关联项`}
                                disabled={!hasDetails}
                                onClick={() => toggleTaskExpand(task.id)}
                              >
                                {hasDetails ? (isExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />) : <span className="ws-ov-expand-gap" />}
                              </button>
                              <WorkstreamTaskIcon task={task} agents={agents} />
                              <button
                                type="button"
                                className="swarm-task-body"
                                onClick={() => {
                                  onSelectTask?.(task.id);
                                  onOpenTask(task.id);
                                }}
                              >
                                <b title={task.title}>
                                  <span className="ws-ov-task-id swarm-tnum">{task.id}</span> {task.title}
                                </b>
                                <span>
                                  {TASK_STATUS_LABELS[task.status]}
                                  {task.stage ? ` · ${task.stage}` : ''}
                                  {task.executionMode === 'swarm' ? ' · Swarm' : ''}
                                  {task.deliveryTarget === 'local-main' ? ' · local-main' : ''}
                                  {prs.length > 0 ? ` · ${prs.length} PR` : ''}
                                  {docLinks.length > 0 ? ` · ${docLinks.length} 文档` : ''}
                                </span>
                              </button>
                              {primaryAgent && (
                                <MemberBadge
                                  name={primaryAgent.handle}
                                  onOpen={() => onOpenWorkstreamAgent(primaryAgent)}
                                />
                              )}
                            </div>
                            {isExpanded && hasDetails && (
                              <div className="ws-ov-inline-detail">
                                {assoc.length > 0 && (
                                  <div className="ws-ov-inline-row">
                                    <span className="ws-ov-inline-label">Agents</span>
                                    <div className="ws-ov-inline-items">
                                      {assoc.map((a) => {
                                        const waiting = isAgentWaitingOnYou(a);
                                        return (
                                          <button
                                            key={a.id}
                                            type="button"
                                            className={`swarm-chip${waiting ? ' is-warn' : a.status === 'running' ? ' is-auto' : ''}`}
                                            onClick={() => onOpenWorkstreamAgent(a)}
                                          >
                                            @{a.handle} · {waiting ? '待处理' : a.archived ? '已归档' : a.status === 'running' ? '运行中' : '空闲'}
                                          </button>
                                        );
                                      })}
                                    </div>
                                  </div>
                                )}
                                {worktreeRefs.length > 0 && (
                                  <div className="ws-ov-inline-row">
                                    <span className="ws-ov-inline-label">分支</span>
                                    <WorkstreamWorktreeLinks refs={worktreeRefs} taskId={task.id} onOpenGitTarget={onOpenGitTarget} />
                                  </div>
                                )}
                                {prs.length > 0 && (
                                  <div className="ws-ov-inline-row">
                                    <span className="ws-ov-inline-label">PR</span>
                                    <div className="ws-ov-inline-items">
                                      {prs.map((pr, idx) => (
                                        <button
                                          key={`${pr.prUrl}-${idx}`}
                                          type="button"
                                          className="swarm-link"
                                          onClick={() => openExternal(pr.prUrl)}
                                        >
                                          <GitPullRequest size={11} /> {pr.title || pr.prUrl}{pr.state ? ` (${pr.state})` : ''}
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                )}
                                {docLinks.length > 0 && (
                                  <div className="ws-ov-inline-row">
                                    <span className="ws-ov-inline-label">文档</span>
                                    <div className="ws-ov-inline-items">
                                      {docLinks.map((d, idx) => (
                                        <button
                                          key={`${d.path}-${idx}`}
                                          type="button"
                                          className="swarm-link"
                                          onClick={() => onOpenDoc(d.path)}
                                        >
                                          <FileText size={11} /> {d.label || d.path}
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                )}
                                {urlLinks.length > 0 && (
                                  <div className="ws-ov-inline-row">
                                    <span className="ws-ov-inline-label">外链</span>
                                    <div className="ws-ov-inline-items">
                                      {urlLinks.map((u, idx) => (
                                        <button
                                          key={`${u.url}-${idx}`}
                                          type="button"
                                          className="swarm-link"
                                          onClick={() => openExternal(u.url)}
                                        >
                                          <ExternalLink size={11} /> {u.label || u.url}
                                        </button>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </div>
                            )}
                          </li>
                        );
                      })}
                      {hiddenCount > 0 && (
                        <li className="ws-ov-more-row">
                          <button
                            type="button"
                            className="swarm-link"
                            onClick={() => setExpandedGroups((prev) => ({ ...prev, [group.key]: true }))}
                          >
                            展开剩余 {hiddenCount} 条
                          </button>
                        </li>
                      )}
                      {showAll && group.tasks.length > group.defaultVisibleLimit && (
                        <li className="ws-ov-more-row">
                          <button
                            type="button"
                            className="swarm-link is-quiet"
                            onClick={() => setExpandedGroups((prev) => ({ ...prev, [group.key]: false }))}
                          >
                            收起至前 {group.defaultVisibleLimit} 条
                          </button>
                        </li>
                      )}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Nested Swarm Threads (when a nested Swarm is active) */}
      {detail && swarmThreads.length > 0 && (
        <section className="swarm-section">
          <h4 className="swarm-section-title">嵌套 Swarm 工作组 · Threads</h4>
          {swarmThreads.map((group) => {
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

      {/* Quick team avatar strip */}
      <section className="swarm-section">
        <h4 className="swarm-section-title">团队 · The team</h4>
        <div className="swarm-card swarm-coord-card">
          <SwarmAvatar name={COORDINATOR} size={48} />
          <div>
            <b>{orchestrator?.title || '协调者 Orchestrator'}</b>
            <span>
              {orchestrator?.lastOutcomeUnknown
                ? '上一轮结果未知，等待你在主对话确认'
                : orchestrator?.status === 'running'
                  ? '正在主对话中推进工作流'
                  : '常驻总控 · 在主对话与你协作'}
            </span>
          </div>
        </div>
        {teamAgents.length > 0 && (
          <div className="swarm-team-bar">
            {liveTeam.length > 0 && (
              <div className="swarm-team-chip is-all" title="活跃成员">
                <SwarmAllAvatar names={liveTeam.map((a) => a.handle)} size={40} />
                <span>全部 ({liveTeam.length})</span>
              </div>
            )}
            {teamAgents.map((agent) => {
              const waiting = isAgentWaitingOnYou(agent);
              const activity = agent.archived
                ? 'retired'
                : waiting
                  ? 'attention'
                  : agent.status === 'running' || agent.status === 'pending'
                    ? 'working'
                    : 'waiting';
              return (
                <button
                  key={agent.id}
                  type="button"
                  className={`swarm-team-chip is-${activity}`}
                  title={`@${agent.handle} · ${agent.title} · ${ACTIVITY_LABELS[activity]}`}
                  onClick={() => onOpenWorkstreamAgent(agent)}
                >
                  <SwarmAvatar name={agent.handle} size={40} activity={activity} retired={activity === 'retired'} />
                  <span>@{agent.handle}</span>
                </button>
              );
            })}
          </div>
        )}
      </section>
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
              </button>
            );
          })}
        </div>
      </section>
    </div>
  );
}
