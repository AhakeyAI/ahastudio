import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Inbox,
  KeyRound,
  MessageCircleQuestion,
  MessagesSquare,
  PauseCircle,
  RefreshCw,
  ShieldQuestion,
  ShieldX,
  X,
} from 'lucide-react';
import { useSharedNow } from '../../hooks/useSharedNow';
import type { ActivityFeed } from '../../hooks/useActivityFeed';
import {
  ACTIVITY_FILTERS,
  ALL_PROJECTS,
  displayOrder,
  formatClock,
  formatDuration,
  formatRelativeTime,
  groupActivity,
  isDismissible,
  matchesProject,
  moveSelection,
  projectOptions,
  reconcileSelection,
  selectionAfterResolve,
  terminalEvents,
  timelineEvents,
  workstreamAgentEvents,
  type ActivityEvent,
  type ActivityFilter,
  type ActivityGroup,
  type ActivityItem,
} from '../../lib/activity-center-model';
import { agentStatusDetail } from '../../lib/agent-status-view';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { workstreamClient } from '../../lib/workstream-client';
import { ApprovalFacts } from '../agent-session/ApprovalFacts';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  LoadingSpinner,
} from '../ui';
import { TipButton } from '../workspace/TipButton';
// ApprovalFacts is styled by the conversation view's sheet; the detail column maps its --asv-* tokens.
import '../agent-session-view.css';
import './activity-center.css';

const FILTER_KEY = 'aha.activity.filter';
const PROJECT_KEY = 'aha.activity.project';
const COLLAPSED_KEY = 'aha.activity.collapsed';
/** A submitted answer waits this long for the agent's update before the buttons come back. */
const SETTLE_TIMEOUT_MS = 8_000;

function readStored<T extends string>(key: string, allowed: readonly T[] | null, fallback: T): T {
  try {
    const value = localStorage.getItem(key);
    if (value && (!allowed || (allowed as readonly string[]).includes(value))) return value as T;
  } catch {
    // Storage unavailable: defaults.
  }
  return fallback;
}

function readCollapsed(): Set<ActivityGroup> {
  try {
    const raw = localStorage.getItem(COLLAPSED_KEY);
    if (raw === null) return new Set(['done']);
    const value: unknown = JSON.parse(raw);
    return new Set(Array.isArray(value) ? value.filter((g): g is ActivityGroup => ['needs', 'error', 'running', 'done'].includes(g)) : []);
  } catch {
    return new Set(['done']);
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable: the choice lasts for this session only.
  }
}

function RowIcon({ item }: { item: ActivityItem }) {
  const size = 16;
  switch (item.detail.kind) {
    case 'approval':
    case 'agent-permission':
      return <ShieldQuestion size={size} />;
    case 'auto-review':
      return <ShieldX size={size} />;
    case 'question':
      return <MessageCircleQuestion size={size} />;
    case 'ask-user':
      return <MessagesSquare size={size} />;
    case 'queue-paused':
      return <PauseCircle size={size} />;
    case 'outcome-unknown':
      return <CircleHelp size={size} />;
    case 'terminal': {
      if (item.group === 'running') return <LoadingSpinner size={size} />;
      if (item.group === 'error') return <AlertCircle size={size} />;
      const wait = item.detail.status.waitKind;
      return wait === 'auth' ? <KeyRound size={size} /> : wait === 'question' ? <MessageCircleQuestion size={size} /> : <ShieldQuestion size={size} />;
    }
    case 'error':
      return <AlertCircle size={size} />;
    case 'running':
      return <LoadingSpinner size={size} />;
    case 'done':
      return <CheckCircle2 size={size} />;
  }
}

const rowDomId = (index: number) => `activity-row-${index}`;

function openLabel(item: ActivityItem): string {
  switch (item.detail.kind) {
    case 'question': return '前往回答';
    case 'ask-user': return '前往拍板';
    case 'terminal': return '前往终端';
    case 'outcome-unknown': return '查看 Agent';
    default:
      return item.target.kind === 'pane' ? '前往终端' : item.target.kind === 'workstream-agent' ? '查看 Agent' : '打开会话';
  }
}

export interface ActivityCenterProps {
  feed: ActivityFeed;
  onClose: () => void;
  onOpen: (item: ActivityItem) => void;
  onNotify: (message: string) => void;
}

/**
 * The global activity center: rows from every project in the middle, the selected row's request,
 * facts and recent activity on the right. Arrow keys move, Enter opens the conversation, Esc closes.
 */
export function ActivityCenter({ feed, onClose, onOpen, onNotify }: ActivityCenterProps) {
  const [filter, setFilterState] = useState<ActivityFilter>(() => readStored(FILTER_KEY, ACTIVITY_FILTERS.map((f) => f.id), 'all'));
  const [project, setProjectState] = useState<string>(() => readStored(PROJECT_KEY, null, ALL_PROJECTS));
  const [collapsed, setCollapsed] = useState<Set<ActivityGroup>>(readCollapsed);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [settling, setSettling] = useState<{ id: string; signature: string } | null>(null);
  const [spinning, setSpinning] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const options = useMemo(() => projectOptions(feed.visible), [feed.visible]);
  const projectLabel = project === ALL_PROJECTS ? '全部项目' : options.find((o) => o.key === project)?.label ?? '已选项目';
  const scoped = useMemo(() => feed.visible.filter((item) => matchesProject(item, project)), [feed.visible, project]);
  // A remembered project with nothing left to show (it went quiet, or its Workstream is gone) must not
  // hide work elsewhere behind an empty list while the sidebar badge counts it.
  const projectGone = project !== ALL_PROJECTS && !options.some((option) => option.key === project);
  useEffect(() => {
    if (!projectGone) return;
    setProjectState(ALL_PROJECTS);
    store(PROJECT_KEY, ALL_PROJECTS);
  }, [projectGone]);
  const scopedCounts = useMemo(() => {
    const counts = { all: 0, pending: 0, running: 0, done: 0 };
    for (const section of groupActivity(scoped, { filter: 'all', project: ALL_PROJECTS })) {
      const n = section.items.length;
      counts.all += n;
      if (section.group === 'needs' || section.group === 'error') counts.pending += n;
      if (section.group === 'running') counts.running += n;
      if (section.group === 'done') counts.done += n;
    }
    return counts;
  }, [scoped]);
  const sections = useMemo(() => groupActivity(scoped, { filter, project: ALL_PROJECTS }), [scoped, filter]);
  const order = useMemo(() => displayOrder(sections, collapsed), [sections, collapsed]);
  const orderKey = order.join('\n');
  const byId = useMemo(() => new Map(scoped.map((item) => [item.id, item])), [scoped]);
  const selectedItem = selected ? byId.get(selected) ?? null : null;
  const hasRunning = scoped.some((item) => item.group === 'running');
  const now = useSharedNow(hasRunning ? 1_000 : 30_000);

  // Keep the selection on its row as rows move; when it leaves, take the row that followed it.
  const prevOrder = useRef<string[]>([]);
  useLayoutEffect(() => {
    const next = reconcileSelection(prevOrder.current, order, selected);
    prevOrder.current = order;
    if (next !== selected) setSelected(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderKey]);

  // After the person answered: wait for the agent's update, then stay or move to the next request.
  useEffect(() => {
    if (!settling) return;
    const result = selectionAfterResolve(scoped, order, settling);
    if (result.settled) {
      setSettling(null);
      if (result.id) setSelected(result.id);
      return;
    }
    const timer = setTimeout(() => setSettling(null), SETTLE_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [scoped, order, settling]);

  useEffect(() => {
    listRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!selected) return;
    const index = order.indexOf(selected);
    if (index >= 0) document.getElementById(rowDomId(index))?.scrollIntoView({ block: 'nearest' });
  }, [selected, order]);

  const setFilter = (next: ActivityFilter) => {
    setFilterState(next);
    store(FILTER_KEY, next);
  };
  const setProject = (next: string) => {
    setProjectState(next);
    store(PROJECT_KEY, next);
  };
  const toggleSection = (group: ActivityGroup) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      store(COLLAPSED_KEY, JSON.stringify([...next]));
      return next;
    });
  };

  const select = (id: string) => {
    setSelected(id);
    listRef.current?.focus({ preventScroll: true });
  };

  const act = useCallback(async (
    item: ActivityItem,
    run: () => Promise<{ ok: boolean; error?: string } | undefined>,
    success: string,
  ) => {
    if (busy) return;
    setBusy(item.id);
    try {
      const res = await run();
      if (!res?.ok) {
        onNotify(res?.error ?? '操作失败，请在会话中重试');
        return;
      }
      onNotify(success);
      setSettling({ id: item.id, signature: item.signature });
    } catch (error) {
      onNotify(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }, [busy, onNotify]);

  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;
    const key = event.key;
    let next: string | null | undefined;
    if (key === 'ArrowDown' || key === 'j') next = moveSelection(order, selected, 1);
    else if (key === 'ArrowUp' || key === 'k') next = moveSelection(order, selected, -1);
    else if (key === 'Home') next = order[0] ?? null;
    else if (key === 'End') next = order.at(-1) ?? null;
    else if ((key === 'Enter' || key === 'o') && selectedItem) {
      event.preventDefault();
      onOpen(selectedItem);
      return;
    } else if ((key === 'Delete' || key === 'Backspace') && selectedItem && isDismissible(selectedItem)) {
      event.preventDefault();
      feed.dismiss([selectedItem]);
      return;
    }
    if (next !== undefined) {
      event.preventDefault();
      setSelected(next);
    }
  };

  const onRootKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    if (target.closest('[role="menu"], [role="dialog"]')) return;
    event.preventDefault();
    // Esc in a text field returns to the list first; Esc on the list closes the center.
    if (target.matches('input, textarea')) listRef.current?.focus();
    else onClose();
  };

  const refresh = () => {
    feed.refresh();
    setSpinning(true);
    setTimeout(() => setSpinning(false), 700);
  };

  const emptyText = filter === 'pending'
    ? '没有需要你处理的事项'
    : filter === 'running' ? '没有正在运行的 Agent' : filter === 'done' ? '最近没有完成的任务' : '这里还很安静';
  let rowIndex = 0;

  return (
    <section className="activity-center" aria-label="活动中心" onKeyDown={onRootKey}>
      <div className="activity-main">
        <header className="activity-head">
          <Inbox size={17} aria-hidden="true" />
          <h2>活动中心</h2>
          <span className="activity-head-spacer" />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="activity-project-trigger" aria-label={`项目筛选：${projectLabel}`}>
                <span>{projectLabel}</span>
                <ChevronDown size={13} aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="terminal-project-menu activity-project-menu">
              <DropdownMenuRadioGroup value={project} onValueChange={setProject}>
                <DropdownMenuRadioItem value={ALL_PROJECTS}>
                  <span className="activity-project-name">全部项目</span>
                  <small>{feed.visible.length}</small>
                </DropdownMenuRadioItem>
                {options.length > 0 && <DropdownMenuSeparator />}
                {options.map((option) => (
                  <DropdownMenuRadioItem key={option.key} value={option.key}>
                    <span className="activity-project-name">{option.label}</span>
                    <small>{option.count}</small>
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <TipButton className={`activity-icon-btn${spinning ? ' is-spinning' : ''}`} label="刷新" onClick={refresh}>
            <RefreshCw size={14} />
          </TipButton>
          <TipButton className="activity-icon-btn" label="关闭活动中心 (Esc)" onClick={onClose}>
            <X size={15} />
          </TipButton>
        </header>

        <div className="activity-tabs" role="tablist" aria-label="按状态筛选">
          {ACTIVITY_FILTERS.map((option) => (
            <button
              key={option.id}
              type="button"
              role="tab"
              aria-selected={filter === option.id}
              className={`activity-tab${filter === option.id ? ' is-active' : ''}`}
              onClick={() => setFilter(option.id)}
            >
              {option.label}
              <span className="activity-tab-count">{scopedCounts[option.id]}</span>
            </button>
          ))}
        </div>

        <div
          ref={listRef}
          className="activity-list scrollbar-sidebar"
          role="listbox"
          aria-label="Agent 活动"
          tabIndex={0}
          aria-activedescendant={selected && order.includes(selected) ? rowDomId(order.indexOf(selected)) : undefined}
          onKeyDown={onListKey}
        >
          {sections.every((section) => section.items.length === 0) ? (
            <div className="activity-empty">
              <CheckCircle2 size={22} aria-hidden="true" />
              <strong>{emptyText}</strong>
              {project !== ALL_PROJECTS && feed.visible.length > scoped.length ? (
                <button type="button" className="activity-link" onClick={() => setProject(ALL_PROJECTS)}>
                  其他项目还有 {feed.visible.length - scoped.length} 项，查看全部项目
                </button>
              ) : (
                <span>Agent 请求授权、出错或完成时，会实时出现在这里。</span>
              )}
            </div>
          ) : sections.map((section) => {
            if (!section.items.length) return null;
            const isCollapsed = collapsed.has(section.group);
            return (
              <div key={section.group} className={`activity-section is-${section.group}`} role="group" aria-label={section.label}>
                <div className="activity-section-head">
                  <button
                    type="button"
                    className="activity-section-toggle"
                    aria-expanded={!isCollapsed}
                    onClick={() => toggleSection(section.group)}
                  >
                    {isCollapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                    <span>{section.label}</span>
                    <span className="activity-section-count">{section.items.length}</span>
                  </button>
                  {(section.group === 'done' || section.group === 'error') && (
                    <button
                      type="button"
                      className="activity-section-clear"
                      onClick={() => {
                        feed.dismiss(section.items);
                        onNotify(`已清除 ${section.items.length} 条${section.group === 'done' ? '已完成' : '异常'}记录`);
                      }}
                    >
                      全部清除
                    </button>
                  )}
                </div>
                {!isCollapsed && section.items.map((item) => {
                  const index = rowIndex++;
                  const isSelected = item.id === selected;
                  const time = item.group === 'running' ? formatDuration(now - item.at) : formatRelativeTime(item.at, now);
                  return (
                    <div
                      key={item.id}
                      id={rowDomId(index)}
                      role="option"
                      aria-selected={isSelected}
                      className={`activity-row is-${item.group}${isSelected ? ' is-selected' : ''}`}
                      title={`${item.title}\n${item.projectLabel} · ${item.agentLabel}\n双击${openLabel(item)}`}
                      onClick={() => select(item.id)}
                      onDoubleClick={() => onOpen(item)}
                    >
                      <span className="activity-row-icon" aria-hidden="true"><RowIcon item={item} /></span>
                      <span className="activity-row-main">
                        <span className="activity-row-title">{item.title}</span>
                        <span className="activity-row-sub">{item.projectLabel} · {item.agentLabel}</span>
                      </span>
                      <span className="activity-row-status">{item.statusLabel}</span>
                      <span className="activity-row-time">{time}</span>
                    </div>
                  );
                })}
              </div>
            );
          })}
          {feed.unloadedNeeds > 0 && (
            <div className="activity-note" role="status">
              <LoadingSpinner size={12} />
              正在读取其他 Workstream 的 {feed.unloadedNeeds} 项待处理…
            </div>
          )}
        </div>
        <footer className="activity-foot" aria-hidden="true">
          <kbd>↑</kbd><kbd>↓</kbd> 选择 <kbd>Enter</kbd> 打开 <kbd>Del</kbd> 清除已结束 <kbd>Esc</kbd> 关闭
        </footer>
      </div>

      <aside className="activity-detail scrollbar-sidebar" aria-label="详情">
        {selectedItem ? (
          <ActivityDetailPane
            key={selectedItem.id}
            item={selectedItem}
            feed={feed}
            now={now}
            busy={busy === selectedItem.id}
            settling={settling?.id === selectedItem.id && settling.signature === selectedItem.signature}
            onOpen={() => onOpen(selectedItem)}
            act={act}
          />
        ) : (
          <div className="activity-detail-empty">
            <Inbox size={22} aria-hidden="true" />
            <span>选择一项查看详情</span>
          </div>
        )}
      </aside>
    </section>
  );
}

function Facts({ item, now }: { item: ActivityItem; now: number }) {
  const rows: Array<[string, ReactNode]> = [['项目', item.projectLabel]];
  if (item.workstreamTitle && item.workstreamTitle !== item.projectLabel) rows.push(['Workstream', item.workstreamTitle]);
  rows.push(['Agent', item.agentLabel]);
  if (item.branch) rows.push(['分支', <code key="b">{item.branch}</code>]);
  if (item.cwd) rows.push(['目录', <span key="c" className="activity-fact-path" title={item.cwd}>{item.cwd}</span>]);
  rows.push([item.group === 'running' ? '开始时间' : item.group === 'done' ? '完成时间' : '发起时间', formatClock(item.at, now)]);
  return (
    <dl className="activity-facts">
      {rows.map(([label, value]) => (
        <div key={label} className="activity-fact">
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function eventsFor(item: ActivityItem, feed: ActivityFeed, now: number): ActivityEvent[] {
  const target = item.target;
  if (target.kind === 'session') return timelineEvents(feed.timeline(target.sessionId));
  if (target.kind === 'pane') return terminalEvents(feed.terminalHistory(target.ptyId));
  if (target.kind === 'workstream-agent') {
    const agent = feed.workstreamAgent(target.workstreamId, target.agentId);
    return agent ? workstreamAgentEvents(agent, now) : [];
  }
  return item.detail.kind === 'ask-user' ? [{ at: item.at, text: '提出问题，等待你拍板', tone: 'wait' }] : [];
}

function ActivityDetailPane({ item, feed, now, busy, settling, onOpen, act }: {
  item: ActivityItem;
  feed: ActivityFeed;
  now: number;
  busy: boolean;
  settling: boolean;
  onOpen: () => void;
  act: (item: ActivityItem, run: () => Promise<{ ok: boolean; error?: string } | undefined>, success: string) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  // The next queued request of the same agent keeps the row; its deny reason starts empty.
  useEffect(() => setReason(''), [item.signature]);
  const detail = item.detail;
  const events = eventsFor(item, feed, now);
  const locked = busy || settling;
  const sessions = window.vibeMeet?.agentSessions;

  let description: ReactNode = null;
  let body: ReactNode = null;
  let actions: ReactNode = null;

  switch (detail.kind) {
    case 'approval': {
      const isCommand = detail.approval.presentation?.isCommand ?? detail.approval.method.includes('exec');
      description = `${item.agentLabel} 请求${isCommand ? '执行以下命令' : '进行以下操作'}${detail.more ? `（另有 ${detail.more} 个请求排队）` : ''}。`;
      body = <ApprovalFacts item={detail.approval} variant="log" />;
      const respond = (allow: boolean) => act(
        item,
        async () => sessions?.respond({ id: detail.sessionId, requestId: detail.approval.approvalId, allow, ...(!allow && reason.trim() ? { reason: reason.trim() } : {}) }),
        allow ? `已允许「${item.title}」的请求` : `已拒绝「${item.title}」的请求`,
      );
      actions = (
        <>
          <input
            className="activity-reason"
            placeholder="拒绝原因（可选，会告诉 Agent）"
            aria-label="拒绝原因"
            value={reason}
            disabled={locked}
            onChange={(event) => setReason(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void respond(false);
              }
            }}
          />
          <div className="activity-actions">
            <button type="button" className="activity-btn" disabled={locked} onClick={() => void respond(false)}>拒绝</button>
            <button type="button" className="activity-btn is-primary" disabled={locked} onClick={() => void respond(true)}>允许一次</button>
          </div>
        </>
      );
      break;
    }
    case 'agent-permission': {
      description = `${item.agentLabel} 请求授权${detail.more ? `（另有 ${detail.more} 个请求排队）` : ''}。`;
      body = (
        <>
          <pre className="activity-command">{detail.request.summary}</pre>
          {detail.request.reason && <p className="activity-note-text">{detail.request.reason}</p>}
        </>
      );
      const respond = (allow: boolean) => act(
        item,
        async () => {
          const res = await getWorkstreamTransport().respondAgentPermission({
            workstreamId: detail.workstreamId, agentId: detail.agentId, requestId: detail.request.id, allow,
            ...(!allow && reason.trim() ? { reason: reason.trim() } : {}),
          });
          void workstreamClient.refreshSpace(detail.workstreamId);
          return res.ok ? { ok: true } : { ok: false, error: res.error };
        },
        allow ? `已允许「${item.title}」的请求` : `已拒绝「${item.title}」的请求`,
      );
      actions = detail.readOnly ? (
        <p className="activity-note-text">这个 Workstream 当前只读，无法在这里处理。</p>
      ) : (
        <>
          <input
            className="activity-reason"
            placeholder="拒绝原因（可选，会告诉 Agent）"
            aria-label="拒绝原因"
            value={reason}
            disabled={locked}
            onChange={(event) => setReason(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void respond(false);
              }
            }}
          />
          <div className="activity-actions">
            <button type="button" className="activity-btn" disabled={locked} onClick={() => void respond(false)}>拒绝</button>
            <button type="button" className="activity-btn is-primary" disabled={locked} onClick={() => void respond(true)}>允许一次</button>
          </div>
        </>
      );
      break;
    }
    case 'auto-review': {
      description = 'Codex 智能代审拒绝了一个操作。你可以检查后仍然放行这一次。';
      body = (
        <>
          <pre className="activity-command">{detail.denial.summary}</pre>
          {detail.denial.rationale && <p className="activity-note-text">{detail.denial.rationale}</p>}
        </>
      );
      const approve = sessions?.approveAutoReviewDenial;
      actions = approve ? (
        <div className="activity-actions">
          <button
            type="button"
            className="activity-btn is-primary"
            disabled={locked}
            onClick={() => void act(item, async () => approve({ id: detail.sessionId, denialId: detail.denial.id }), `已放行「${item.title}」的操作`)}
          >
            仍允许此操作
          </button>
        </div>
      ) : null;
      break;
    }
    case 'question':
    case 'ask-user': {
      const questions = detail.kind === 'question'
        ? detail.questions.map((q) => ({ header: q.header, text: q.prompt, options: q.options.map((o) => o.label) }))
        : detail.ask.questions.map((q) => ({ header: q.header, text: q.question, options: q.options.map((o) => o.label) }));
      description = detail.kind === 'question'
        ? `${item.agentLabel} 在等你回答，回答后会继续工作。`
        : 'Orchestrator 不会停下等你，但答复后会立刻收到。';
      body = (
        <ol className="activity-questions">
          {questions.map((q, index) => (
            <li key={index}>
              {q.header && <span className="activity-question-header">{q.header}</span>}
              <span>{q.text}</span>
              {q.options.length > 0 && (
                <span className="activity-question-options">
                  {q.options.map((option) => <span key={option} className="activity-chip">{option}</span>)}
                </span>
              )}
            </li>
          ))}
        </ol>
      );
      break;
    }
    case 'terminal':
      description = item.group === 'running'
        ? '这个终端里的 Agent 正在工作。'
        : item.group === 'error'
          ? '这个终端里的 Agent 出错了，请到终端里查看。'
          : '这个终端里的 Agent 在等你操作，需要在终端里处理。';
      body = agentStatusDetail(detail.status) ? <pre className="activity-command">{agentStatusDetail(detail.status)}</pre> : null;
      break;
    case 'outcome-unknown':
      description = '这个 Agent 的上一轮被强制中断，结果未知。请检查它的工作树后确认。';
      break;
    case 'queue-paused':
      description = `上一轮没有完成，${detail.queued} 条排队消息在等你继续。`;
      break;
    case 'error':
      description = '运行中出现错误。';
      body = detail.message ? <pre className="activity-command is-error">{detail.message}</pre> : null;
      break;
    case 'running':
      description = `已运行 ${formatDuration(now - item.at)}。`;
      body = detail.current ? <p className="activity-current"><LoadingSpinner size={12} />{detail.current}</p> : null;
      break;
    case 'done':
      description = detail.interrupted ? '这一轮被中断了。' : '这一轮已完成。';
      body = detail.summary ? <p className="activity-summary">{detail.summary}</p> : null;
      break;
  }

  return (
    <div className={`activity-detail-body is-${item.group}`}>
      <span className={`activity-status-chip is-${item.group}`}>
        <RowIcon item={item} />
        {item.statusLabel}
      </span>
      <h3 className="activity-detail-title">{item.title}</h3>
      {description && <p className="activity-detail-desc">{description}</p>}
      {body}
      {settling ? (
        <p className="activity-settling" role="status"><LoadingSpinner size={12} />已提交，等待 Agent 继续…</p>
      ) : actions}
      <div className="activity-open-row">
        <button type="button" className={`activity-link${actions ? '' : ' is-prominent'}`} onClick={onOpen}>
          {openLabel(item)}
          <ArrowUpRight size={13} aria-hidden="true" />
        </button>
        {isDismissible(item) && (
          <button type="button" className="activity-link is-muted" onClick={() => feed.dismiss([item])}>清除</button>
        )}
      </div>
      <Facts item={item} now={now} />
      <section className="activity-log" aria-label="活动记录">
        <h4>活动记录</h4>
        {events.length ? (
          <ol>
            {events.map((event, index) => (
              <li key={`${event.at}-${index}`} className={`is-${event.tone}`}>
                <time>{formatClock(event.at, now)}</time>
                <span>{event.text}</span>
              </li>
            ))}
          </ol>
        ) : (
          <p className="activity-note-text">暂无记录</p>
        )}
      </section>
    </div>
  );
}
