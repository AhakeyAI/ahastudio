import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Inbox,
  KeyRound,
  MessageCircleQuestion,
  MessagesSquare,
  PauseCircle,
  RefreshCw,
  Search,
  ShieldQuestion,
  ShieldX,
  Target,
  X,
} from 'lucide-react';
import { useSharedNow } from '../../hooks/useSharedNow';
import { getDocumentActivity, subscribeDocumentActivity } from '../../lib/document-activity';
import type { ActivityFeed } from '../../hooks/useActivityFeed';
import {
  ACTIVITY_FILTERS,
  ALL_PROJECTS,
  dismissKey,
  displayOrder,
  filterShows,
  formatClock,
  formatDuration,
  formatRelativeTime,
  groupActivity,
  isDecidable,
  isDismissible,
  isHighRiskApproval,
  isNewSince,
  matchesProject,
  matchesQuery,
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
import { gitDeliveryClient } from '../../lib/git-delivery-client';
import { GIT_APPROVAL_DECISION_LABELS, gitApprovalOutcomeText, gitApprovalTrust } from '../../lib/git-delivery-ui-model';
import type { GitApprovalDecision } from '../../types';
import { GitApprovalFacts } from '../GitDeliveryBars';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { workstreamClient } from '../../lib/workstream-client';
import { isRecommendedOption } from '../../lib/workstream-ui-model';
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
import { AttentionDetail } from './AttentionDetail';
// ApprovalFacts is styled by the conversation view's sheet; the detail column maps its --asv-* tokens.
import '../agent-session-view.css';
import './activity-center.css';

const FILTER_KEY = 'aha.activity.filter';
const PROJECT_KEY = 'aha.activity.project';
const COLLAPSED_KEY = 'aha.activity.collapsed';
const SEEN_KEY = 'aha.activity.seenAt';
/** A submitted answer waits this long for the agent's update before the buttons come back. */
const SETTLE_TIMEOUT_MS = 8_000;
/** A bulk deny needs a second press within this window. */
const ARM_MS = 4_000;
/** A remembered project filter survives this long while Workstream details are still loading. */
const PROJECT_GRACE_MS = 2_000;
const TAIL_POLL_MS = 3_000;

/** Where the person left off, kept while the app runs so reopening the center returns there. */
const memory: { selected: string | null; query: string } = { selected: null, query: '' };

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

/** When the center was last closed; the first visit marks nothing as new. */
function readSeenAt(): number {
  const value = Number(readStored(SEEN_KEY, null, ''));
  return Number.isFinite(value) && value > 0 ? value : Date.now();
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
    case 'attention':
      return item.detail.attention.kind === 'deliver' ? <GitMerge size={size} /> : <Target size={size} />;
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
    case 'git-delivery':
      return item.group === 'running' ? <LoadingSpinner size={size} />
        : item.detail.issue === 'auth_failed' ? <KeyRound size={size} /> : <GitMerge size={size} />;
    case 'git-approval':
      return <GitCommitHorizontal size={size} />;
    case 'pull-request':
      return <GitPullRequest size={size} />;
  }
}

const rowDomId = (index: number) => `activity-row-${index}`;

function openLabel(item: ActivityItem): string {
  switch (item.detail.kind) {
    case 'question': return '前往回答';
    case 'ask-user': return '前往拍板';
    case 'terminal': return '前往终端';
    case 'outcome-unknown': return '查看 Agent';
    case 'pull-request': return '查看并派修';
    case 'git-delivery':
    case 'git-approval': return '打开 Worktrees';
    default:
      return item.target.kind === 'pane' ? '前往终端' : item.target.kind === 'workstream-agent' ? '查看 Agent' : '打开会话';
  }
}

type ActResult = { ok: boolean; error?: string } | undefined;
type Act = (item: ActivityItem, run: () => Promise<ActResult>, success: string | (() => string)) => Promise<void>;

export interface ActivityCenterProps {
  feed: ActivityFeed;
  onClose: () => void;
  onOpen: (item: ActivityItem) => void;
  onNotify: (message: string) => void;
  /** Select this row (from a notification click); a new nonce repeats the request. */
  focusRequest?: { id: string; nonce: number } | null;
}

/**
 * The global activity center: rows from every project in the middle, the selected row's request,
 * facts and recent activity on the right. Arrow keys move, Y / N allow or deny, Enter opens the
 * conversation, / searches, Esc closes.
 */
export function ActivityCenter({ feed, onClose, onOpen, onNotify, focusRequest }: ActivityCenterProps) {
  const [filter, setFilterState] = useState<ActivityFilter>(() => readStored(FILTER_KEY, ACTIVITY_FILTERS.map((f) => f.id), 'all'));
  const [project, setProjectState] = useState<string>(() => readStored(PROJECT_KEY, null, ALL_PROJECTS));
  const [collapsed, setCollapsed] = useState<Set<ActivityGroup>>(readCollapsed);
  const [query, setQueryState] = useState(memory.query);
  const [selected, setSelected] = useState<string | null>(() => focusRequest?.id ?? memory.selected);
  const [busy, setBusy] = useState<string | null>(null);
  const [settling, setSettling] = useState<{ id: string; signature: string; at: number } | null>(null);
  const [stalled, setStalled] = useState<{ id: string; signature: string } | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [spinning, setSpinning] = useState(false);
  const [seenAt] = useState(readSeenAt);
  const [viewed, setViewed] = useState<ReadonlySet<string>>(() => new Set());
  const [announcement, setAnnouncement] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => store(SEEN_KEY, String(Date.now())), []);

  const options = useMemo(() => projectOptions(feed.visible), [feed.visible]);
  const projectLabel = project === ALL_PROJECTS ? '全部项目' : options.find((o) => o.key === project)?.label ?? '已选项目';
  const scoped = useMemo(() => feed.visible.filter((item) => matchesProject(item, project)), [feed.visible, project]);
  const searched = useMemo(() => (query.trim() ? scoped.filter((item) => matchesQuery(item, query)) : scoped), [scoped, query]);
  // A remembered project with nothing left to show (it went quiet, or its Workstream is gone) must not
  // hide work elsewhere behind an empty list while the sidebar badge counts it. Workstream rows load a
  // moment after the center opens, so the filter waits for them before giving up.
  const projectGone = project !== ALL_PROJECTS && !options.some((option) => option.key === project);
  useEffect(() => {
    if (!projectGone || feed.unloadedNeeds > 0) return;
    const timer = setTimeout(() => {
      setProjectState(ALL_PROJECTS);
      store(PROJECT_KEY, ALL_PROJECTS);
    }, PROJECT_GRACE_MS);
    return () => clearTimeout(timer);
  }, [projectGone, feed.unloadedNeeds]);
  const scopedCounts = useMemo(() => {
    const counts = { all: 0, pending: 0, running: 0, done: 0 };
    for (const section of groupActivity(searched, { filter: 'all', project: ALL_PROJECTS })) {
      const n = section.items.length;
      counts.all += n;
      if (section.group === 'needs' || section.group === 'error') counts.pending += n;
      if (section.group === 'running') counts.running += n;
      if (section.group === 'done') counts.done += n;
    }
    return counts;
  }, [searched]);
  const sections = useMemo(() => groupActivity(searched, { filter, project: ALL_PROJECTS }), [searched, filter]);
  const order = useMemo(() => displayOrder(sections, collapsed), [sections, collapsed]);
  const orderKey = order.join('\n');
  const byId = useMemo(() => new Map(scoped.map((item) => [item.id, item])), [scoped]);
  const selectedItem = selected ? byId.get(selected) ?? null : null;
  const hasRunning = scoped.some((item) => item.group === 'running');
  const now = useSharedNow(hasRunning ? 1_000 : 30_000);
  const isNew = (item: ActivityItem) => isNewSince(item, seenAt) && !viewed.has(dismissKey(item));
  const newCount = searched.filter(isNew).length;

  // Keep the selection on its row as rows move; when it leaves, take the row that followed it.
  const prevOrder = useRef<string[]>([]);
  useLayoutEffect(() => {
    const next = reconcileSelection(prevOrder.current, order, selected);
    prevOrder.current = order;
    if (next !== selected) setSelected(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderKey]);

  useEffect(() => {
    memory.selected = selected;
    if (!selectedItem) return;
    const key = dismissKey(selectedItem);
    setViewed((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
  }, [selected, selectedItem]);

  // A notification click: show that row whatever the filters hide.
  useEffect(() => {
    if (!focusRequest) return;
    const item = feed.visible.find((row) => row.id === focusRequest.id);
    if (!item) {
      onNotify('这一项已经处理完了');
      return;
    }
    if (!matchesProject(item, project)) setProject(ALL_PROJECTS);
    if (!filterShows(filter, item.group)) setFilter('all');
    if (!matchesQuery(item, query)) setQuery('');
    if (collapsed.has(item.group)) toggleSection(item.group);
    setSelected(item.id);
    listRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest?.nonce]);

  // After the person answered: wait for the agent's update, then stay or move to the next request.
  useEffect(() => {
    if (!settling) return;
    const result = selectionAfterResolve(scoped, order, settling);
    if (result.settled) {
      setSettling(null);
      if (result.id) setSelected(result.id);
      return;
    }
    const timer = setTimeout(() => {
      setSettling(null);
      setStalled({ id: settling.id, signature: settling.signature });
    }, Math.max(0, settling.at + SETTLE_TIMEOUT_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [scoped, order, settling]);

  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmed(null), ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);

  // Screen readers hear about requests that arrive while the center is open.
  const knownNeeds = useRef<Set<string> | null>(null);
  useEffect(() => {
    const needs = feed.visible.filter((item) => item.group === 'needs');
    const keys = new Set(needs.map(dismissKey));
    const prev = knownNeeds.current;
    knownNeeds.current = keys;
    if (!prev) return;
    const fresh = needs.filter((item) => !prev.has(dismissKey(item)));
    if (fresh.length === 1) setAnnouncement(`新的待处理：${fresh[0].title}，${fresh[0].statusLabel}`);
    else if (fresh.length > 1) setAnnouncement(`${fresh.length} 项新的待处理`);
  }, [feed.visible]);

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
  const setQuery = (next: string) => {
    setQueryState(next);
    memory.query = next;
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

  const act = useCallback<Act>(async (item, run, success) => {
    if (busy) return;
    setBusy(item.id);
    setArmed(null);
    setStalled(null);
    try {
      const res = await run();
      if (!res?.ok) {
        onNotify(res?.error ?? '操作失败，请在会话中重试');
        return;
      }
      const message = typeof success === 'function' ? success() : success;
      onNotify(message);
      setAnnouncement(message);
      setSettling({ id: item.id, signature: item.signature, at: Date.now() });
    } catch (error) {
      onNotify(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  }, [busy, onNotify]);

  const isLocked = (item: ActivityItem) =>
    busy === item.id || (settling?.id === item.id && settling.signature === item.signature);

  /** A sub-agent's managed GitCommit / GitPush: the host re-verifies and runs it, then tells the agent. */
  const respondGit = useCallback((item: ActivityItem, decision: GitApprovalDecision) => {
    const detail = item.detail;
    if (detail.kind !== 'git-approval' || detail.readOnly) return Promise.resolve();
    let outcome = '';
    return act(item, async () => {
      const res = await gitDeliveryClient.respondApproval(detail.scope, detail.approval.id, decision);
      if (!res.ok) return { ok: false, error: res.error };
      outcome = gitApprovalOutcomeText(res.outcome);
      return { ok: true };
    }, () => `${GIT_APPROVAL_DECISION_LABELS[decision]}：${outcome}`);
  }, [act]);

  const decide = useCallback((item: ActivityItem, allow: boolean, reason = '', remember = false) => {
    const detail = item.detail;
    const why = !allow && reason.trim() ? { reason: reason.trim() } : {};
    const message = allow ? `已允许「${item.title}」的请求` : `已拒绝「${item.title}」的请求`;
    if (detail.kind === 'approval') {
      const sessions = window.vibeMeet?.agentSessions;
      return act(item, async () => sessions?.respond({ id: detail.sessionId, requestId: detail.approval.approvalId, allow, ...why }), message);
    }
    if (detail.kind === 'git-approval' && !detail.readOnly) {
      return respondGit(item, allow ? 'allow-once' : 'deny');
    }
    if (detail.kind === 'agent-permission' && !detail.readOnly) {
      return act(item, async () => {
        const res = await getWorkstreamTransport().respondAgentPermission({
          workstreamId: detail.workstreamId, agentId: detail.agentId, requestId: detail.request.id, allow, ...why, ...(remember ? { remember } : {}),
        });
        void workstreamClient.refreshSpace(detail.workstreamId);
        return res.ok ? { ok: true } : { ok: false, error: res.error };
      }, message);
    }
    return Promise.resolve();
  }, [act, respondGit]);

  const allow = useCallback((item: ActivityItem) => void decide(item, true), [decide]);

  const denyAll = useCallback((item: ActivityItem, reason = '') => {
    const detail = item.detail;
    const key = `${dismissKey(item)}:deny-all`;
    if (armed !== key) {
      setArmed(key);
      return;
    }
    const why = reason.trim() ? { reason: reason.trim() } : {};
    if (detail.kind === 'approval') {
      const sessions = window.vibeMeet?.agentSessions;
      void act(item, async () => {
        for (const request of detail.queue) {
          const res = await sessions?.respond({ id: detail.sessionId, requestId: request.approvalId, allow: false, ...why });
          if (!res?.ok) return res;
        }
        return { ok: true };
      }, `已拒绝 ${detail.queue.length} 个请求`);
    } else if (detail.kind === 'agent-permission') {
      void act(item, async () => {
        try {
          for (const request of detail.queue) {
            const res = await getWorkstreamTransport().respondAgentPermission({
              workstreamId: detail.workstreamId, agentId: detail.agentId, requestId: request.id, allow: false, ...why,
            });
            if (!res.ok) return { ok: false, error: res.error };
          }
          return { ok: true };
        } finally {
          void workstreamClient.refreshSpace(detail.workstreamId);
        }
      }, `已拒绝 ${detail.queue.length} 个请求`);
    }
  }, [act, armed]);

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
    } else if ((key === 'y' || key === 'Y' || key === 'n' || key === 'N') && selectedItem && isDecidable(selectedItem)) {
      event.preventDefault();
      if (isLocked(selectedItem)) return;
      if (key.toLowerCase() === 'y') allow(selectedItem);
      else void decide(selectedItem, false);
      return;
    } else if (key === '/') {
      event.preventDefault();
      searchRef.current?.focus();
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
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      event.stopPropagation();
      searchRef.current?.focus();
      searchRef.current?.select();
      return;
    }
    if (event.key !== 'Escape') return;
    const target = event.target as HTMLElement;
    if (target.closest('[role="menu"], [role="dialog"]')) return;
    event.preventDefault();
    // Esc in a text field returns to the list first (clearing a search on the way); Esc on the list closes.
    if (target === searchRef.current && query) setQuery('');
    else if (target.matches('input, textarea')) listRef.current?.focus();
    else onClose();
  };

  const refresh = () => {
    feed.refresh();
    setSpinning(true);
    setTimeout(() => setSpinning(false), 700);
  };

  const emptyText = query.trim()
    ? `没有匹配「${query.trim()}」的事项`
    : filter === 'pending'
      ? '没有需要你处理的事项'
      : filter === 'running' ? '没有正在运行的 Agent' : filter === 'done' ? '最近没有完成的任务' : '这里还很安静';
  let rowIndex = 0;

  return (
    <section className="activity-center" aria-label="活动中心" onKeyDown={onRootKey}>
      <div className="activity-sr-only" role="status" aria-live="polite">{announcement}</div>
      <div className="activity-main">
        <header className="activity-head">
          <Inbox size={17} aria-hidden="true" />
          <h2>活动中心</h2>
          {newCount > 0 && <span className="activity-head-new">{newCount} 条新动态</span>}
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

        <div className="activity-tabs">
          <div className="activity-tab-list" role="tablist" aria-label="按状态筛选">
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
          <label className={`activity-search${query ? ' has-value' : ''}`}>
            <Search size={13} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              placeholder="搜索标题、项目、Agent"
              aria-label="搜索活动"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if ((event.key === 'ArrowDown' || event.key === 'Enter') && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  listRef.current?.focus();
                  if (!selected || !order.includes(selected)) setSelected(order[0] ?? null);
                }
              }}
            />
            {query && (
              <button type="button" className="activity-search-clear" aria-label="清除搜索" onClick={() => { setQuery(''); searchRef.current?.focus(); }}>
                <X size={12} />
              </button>
            )}
          </label>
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
              {query.trim() ? (
                <button type="button" className="activity-link" onClick={() => setQuery('')}>清除搜索</button>
              ) : project !== ALL_PROJECTS && feed.visible.length > scoped.length ? (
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
                  const fresh = isNew(item);
                  const time = item.group === 'running' ? formatDuration(now - item.at) : formatRelativeTime(item.at, now);
                  return (
                    <div
                      key={item.id}
                      id={rowDomId(index)}
                      role="option"
                      aria-selected={isSelected}
                      aria-label={`${fresh ? '新，' : ''}${item.title}，${item.statusLabel}，${item.projectLabel} · ${item.agentLabel}`}
                      className={`activity-row is-${item.group}${isSelected ? ' is-selected' : ''}${fresh ? ' is-new' : ''}`}
                      title={`${item.title}\n${item.projectLabel} · ${item.agentLabel}\n双击${openLabel(item)}`}
                      onClick={() => select(item.id)}
                      onDoubleClick={() => onOpen(item)}
                    >
                      <span className="activity-row-icon" aria-hidden="true"><RowIcon item={item} /></span>
                      <span className="activity-row-main">
                        <span className="activity-row-title">
                          {fresh && <span className="activity-row-new" aria-hidden="true">新</span>}
                          {item.title}
                        </span>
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
          <kbd>↑</kbd><kbd>↓</kbd> 选择 <kbd>Y</kbd> 允许 <kbd>N</kbd> 拒绝 <kbd>Enter</kbd> 打开 <kbd>/</kbd> 搜索 <kbd>Esc</kbd> 关闭
        </footer>
      </div>

      <aside className="activity-detail scrollbar-sidebar" aria-label="详情">
        {selectedItem ? (
          <ActivityDetailPane
            key={selectedItem.id}
            item={selectedItem}
            feed={feed}
            now={now}
            locked={isLocked(selectedItem)}
            settling={settling?.id === selectedItem.id && settling.signature === selectedItem.signature}
            stalled={stalled?.id === selectedItem.id && stalled.signature === selectedItem.signature}
            armed={armed}
            onOpen={() => onOpen(selectedItem)}
            act={act}
            decide={decide}
            allow={allow}
            denyAll={denyAll}
            respondGit={respondGit}
            onNotify={onNotify}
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
  rows.push([item.detail.kind === 'pull-request' ? '来源' : 'Agent', item.agentLabel]);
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
  if (item.detail.kind === 'pull-request') return [{ at: item.at, text: item.statusLabel, tone: 'wait' }];
  return item.detail.kind === 'ask-user' ? [{ at: item.at, text: '提出问题，等待你拍板', tone: 'wait' }] : [];
}

interface FormQuestion {
  header: string;
  prompt: string;
  context?: string;
  options: Array<{ label: string; description: string }>;
  multiSelect: boolean;
  allowOther: boolean;
}
interface FormAnswer { selected: string[]; custom: string }

/** Options and free text for one or more questions; every question needs an answer before sending. */
function QuestionForm({ questions, disabled, onSubmit }: {
  questions: readonly FormQuestion[];
  disabled: boolean;
  onSubmit: (answers: FormAnswer[] | null) => void;
}) {
  const [draft, setDraft] = useState<FormAnswer[]>(() => questions.map(() => ({ selected: [], custom: '' })));
  const complete = draft.every((answer) => answer.selected.length > 0 || answer.custom.trim().length > 0);
  const update = (index: number, next: FormAnswer) => setDraft((prev) => prev.map((answer, i) => (i === index ? next : answer)));
  const answerable = questions.every((q) => q.options.length > 0 || q.allowOther);
  return (
    <div className="activity-form">
      {questions.map((question, index) => {
        const answer = draft[index];
        return (
          <div key={index} className="activity-form-q" role="group" aria-label={question.header || question.prompt}>
            <div className="activity-form-prompt">
              {question.header && <span className="activity-question-header">{question.header}</span>}
              <span>{question.prompt}</span>
              {question.multiSelect && <span className="activity-note-text">（可多选）</span>}
            </div>
            {question.context && <p className="activity-note-text">{question.context}</p>}
            {question.options.length > 0 && (
              <div className="activity-form-options">
                {question.options.map((option, optionIndex) => {
                  const isSelected = answer.selected.includes(option.label);
                  const recommended = isRecommendedOption(option);
                  return (
                    <button
                      key={`${optionIndex}:${option.label}`}
                      type="button"
                      title={option.description || undefined}
                      aria-pressed={isSelected}
                      disabled={disabled}
                      className={`activity-option${isSelected ? ' is-selected' : ''}${recommended ? ' is-recommended' : ''}`}
                      onClick={() => {
                        if (question.multiSelect) {
                          const selected = isSelected ? answer.selected.filter((l) => l !== option.label) : [...answer.selected, option.label];
                          update(index, { ...answer, selected });
                        } else {
                          update(index, { selected: [option.label], custom: '' });
                        }
                      }}
                    >
                      {option.label}
                      {recommended && !/推荐|recommended/i.test(option.label) && <small>（推荐）</small>}
                    </button>
                  );
                })}
              </div>
            )}
            {question.allowOther && (
              <input
                className="activity-reason"
                placeholder={question.options.length ? '或输入其他答复' : '输入答复'}
                aria-label={`${question.header || question.prompt} 的答复`}
                disabled={disabled}
                value={answer.custom}
                onChange={(event) => {
                  const custom = event.target.value;
                  update(index, { selected: !question.multiSelect && custom.trim() ? [] : answer.selected, custom });
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing && complete && !disabled) {
                    event.preventDefault();
                    onSubmit(draft);
                  }
                }}
              />
            )}
          </div>
        );
      })}
      <div className="activity-actions">
        <button type="button" className="activity-btn" disabled={disabled} onClick={() => onSubmit(null)}>跳过</button>
        <button type="button" className="activity-btn is-primary" disabled={disabled || !complete || !answerable} onClick={() => onSubmit(draft)}>
          答复
        </button>
      </div>
    </div>
  );
}

/** The last lines a terminal pane printed, refreshed while it is live. */
function TerminalTail({ ptyId, live }: { ptyId: string; live: boolean }) {
  const [tail, setTail] = useState<string | null>(null);
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const read = window.vibeMeet?.agent?.readTail;
    if (!read) return;
    let cancelled = false;
    const load = () => {
      read({ ptyId })
        .then((res) => {
          if (!cancelled) setTail(res.ok ? res.text : null);
        })
        .catch(() => undefined);
    };
    let timer: ReturnType<typeof setInterval> | null = null;
    const stopTimer = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const startTimer = () => {
      if (live && timer === null && getDocumentActivity().visible) {
        timer = setInterval(load, TAIL_POLL_MS);
      }
    };
    if (getDocumentActivity().visible) {
      load();
      startTimer();
    }
    let lastVisible = getDocumentActivity().visible;
    const offActivity = subscribeDocumentActivity(() => {
      const visible = getDocumentActivity().visible;
      if (visible === lastVisible) return;
      lastVisible = visible;
      if (visible) {
        load();
        startTimer();
      } else {
        stopTimer();
      }
    });
    return () => {
      cancelled = true;
      offActivity();
      stopTimer();
    };
  }, [ptyId, live]);
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [tail]);
  if (!tail?.trim()) return null;
  return (
    <section className="activity-tail" aria-label="终端最近输出">
      <h4>终端最近输出</h4>
      <pre ref={ref} className="activity-command activity-tail-text">{tail}</pre>
    </section>
  );
}

function ActivityDetailPane({ item, feed, now, locked, settling, stalled, armed, onOpen, onNotify, act, decide, allow, denyAll, respondGit }: {
  item: ActivityItem;
  feed: ActivityFeed;
  now: number;
  locked: boolean;
  settling: boolean;
  stalled: boolean;
  armed: string | null;
  onOpen: () => void;
  onNotify: (message: string) => void;
  act: Act;
  decide: (item: ActivityItem, allow: boolean, reason?: string, remember?: boolean) => Promise<void>;
  allow: (item: ActivityItem) => void;
  denyAll: (item: ActivityItem, reason?: string) => void;
  respondGit: (item: ActivityItem, decision: GitApprovalDecision) => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  // The next queued request of the same agent keeps the row; its deny reason starts empty.
  useEffect(() => setReason(''), [item.signature]);
  const detail = item.detail;
  const events = eventsFor(item, feed, now);
  const sessions = window.vibeMeet?.agentSessions;
  const key = dismissKey(item);
  const risky = isHighRiskApproval(item);
  const denyAllArmed = armed === `${key}:deny-all`;

  let description: ReactNode = null;
  let body: ReactNode = null;
  let actions: ReactNode = null;

  const decisionActions = (more: number) => (
    <>
      {risky && (
        <p className="activity-warn">
          <AlertTriangle size={14} aria-hidden="true" />
          这个请求会绕过沙箱或只能由你本人批准，请先核对内容。
        </p>
      )}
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
            void decide(item, false, reason);
          }
        }}
      />
      <div className={`activity-actions${detail.kind === 'agent-permission' && detail.request.rememberable ? ' has-standing' : ''}`}>
        <button type="button" className="activity-btn" disabled={locked} onClick={() => void decide(item, false, reason)}>拒绝</button>
        {detail.kind === 'agent-permission' && detail.request.rememberable && (
          <button type="button" className="activity-btn" disabled={locked} title="以后这个 Workstream 里的 Agent 运行完全相同的命令时不再询问，可以在 Workstream 设置里撤销" onClick={() => void decide(item, true, '', true)}>不再询问</button>
        )}
        <button
          type="button"
          className={`activity-btn is-primary${risky ? ' is-danger' : ''}`}
          disabled={locked}
          onClick={() => allow(item)}
        >
          允许一次
        </button>
      </div>
      {more > 0 && (
        <button
          type="button"
          className={`activity-link is-muted activity-deny-all${denyAllArmed ? ' is-armed' : ''}`}
          disabled={locked}
          onClick={() => denyAll(item, reason)}
        >
          {denyAllArmed ? `再次点击，拒绝全部 ${more + 1} 个请求` : `全部拒绝（${more + 1} 个）`}
        </button>
      )}
    </>
  );

  switch (detail.kind) {
    case 'approval': {
      const isCommand = detail.approval.presentation?.isCommand ?? detail.approval.method.includes('exec');
      description = `${item.agentLabel} 请求${isCommand ? '执行以下命令' : '进行以下操作'}${detail.more ? `（另有 ${detail.more} 个请求排队）` : ''}。`;
      body = <ApprovalFacts item={detail.approval} variant="log" />;
      actions = decisionActions(detail.more);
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
      actions = detail.readOnly
        ? <p className="activity-note-text">这个 Workstream 当前只读，无法在这里处理。</p>
        : decisionActions(detail.more);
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
    case 'question': {
      description = `${item.agentLabel} 在等你回答，回答后会继续工作${detail.more ? `（之后还有 ${detail.more} 组问题）` : ''}。`;
      const questions: FormQuestion[] = detail.questions.map((q) => ({
        header: q.header, prompt: q.prompt, options: q.options, multiSelect: q.multiSelect === true, allowOther: q.allowOther,
      }));
      actions = sessions?.answer ? (
        <QuestionForm
          key={item.signature}
          questions={questions}
          disabled={locked}
          onSubmit={(draft) => {
            const answers = draft
              ? Object.fromEntries(detail.questions.map((q, i) => {
                const custom = draft[i].custom.trim();
                const picked = draft[i].selected;
                return [q.id, custom && !picked.includes(custom) ? [...picked, custom] : picked];
              }))
              : null;
            void act(item, async () => sessions.answer({ id: detail.sessionId, requestId: detail.requestId, answers }), draft ? '已答复，Agent 会继续工作' : '已跳过这组问题');
          }}
        />
      ) : null;
      break;
    }
    case 'ask-user': {
      description = detail.askedByHandle
        ? `@${detail.askedByHandle} 不会停下等你，答复后会直接送达它。`
        : 'Orchestrator 不会停下等你，但答复后会立刻收到。';
      const questions: FormQuestion[] = detail.ask.questions.map((q) => ({
        header: q.header, prompt: q.question, context: q.context, options: q.options, multiSelect: q.multiSelect, allowOther: true,
      }));
      actions = detail.readOnly ? (
        <p className="activity-note-text">这个 Workstream 当前只读，无法在这里答复。</p>
      ) : (
        <QuestionForm
          key={item.signature}
          questions={questions}
          disabled={locked}
          onSubmit={(draft) => {
            const answers = draft
              ? Object.fromEntries(draft.map((answer, i) => {
                const customText = answer.custom.trim();
                return [i, { selectedLabels: answer.selected, ...(customText ? { customText } : {}) }];
              }))
              : null;
            const workstreamId = detail.ask.workstreamId;
            void act(item, async () => {
              const res = await getWorkstreamTransport().answerAskUser({ workstreamId, askId: detail.ask.id, answers });
              void workstreamClient.refreshSpace(workstreamId);
              return res.ok ? { ok: true } : { ok: false, error: res.error };
            }, draft ? '已答复，Orchestrator 会立即收到' : '已跳过，Orchestrator 会按自己的判断推进');
          }}
        />
      );
      break;
    }
    case 'attention': {
      const { attention } = detail;
      description = ({
        'objective-draft': '协调者提议了这个目标。同意后马上开始，会消耗额度。',
        'objective-review': '协调者报告目标已达成。验收和合入可以一次完成。',
        'objective-paused': '目标停了下来，继续后协调者接着工作。',
        plan: '协调者提议了一个团队的分工，批准后成员才开始工作。',
        deliver: '各 Agent 的成果已经整合好，可以合入你的分支。',
      } as const)[attention.kind];
      body = <p className="activity-summary">{attention.text}{attention.note && <><br />{attention.note}</>}</p>;
      actions = detail.readOnly
        ? <p className="activity-note-text">这个 Workstream 当前只读，无法在这里处理。</p>
        : <AttentionDetail key={attention.id} workstreamId={detail.workstreamId} attention={attention} locked={locked} onNotify={onNotify} run={(work, success) => void act(item, work, success)} />;
      break;
    }
    case 'terminal':
      description = item.group === 'running'
        ? '这个终端里的 Agent 正在工作。'
        : item.group === 'error'
          ? '这个终端里的 Agent 出错了，请到终端里查看。'
          : '这个终端里的 Agent 在等你操作，需要在终端里处理。';
      body = (
        <>
          {agentStatusDetail(detail.status) ? <pre className="activity-command">{agentStatusDetail(detail.status)}</pre> : null}
          {item.target.kind === 'pane' && <TerminalTail ptyId={item.target.ptyId} live={item.group !== 'done'} />}
        </>
      );
      break;
    case 'pull-request': {
      const { alert } = detail;
      description = `${detail.repo}#${detail.number} 有新情况。可以在代码审查里把它交给 Agent 修复。`;
      body = (
        <ul className="activity-git-files">
          {alert.checks.slice(0, 12).map((name) => <li key={name}>检查失败：{name}</li>)}
          {alert.checks.length > 12 && <li>…还有 {alert.checks.length - 12} 项失败</li>}
          {alert.changesRequested && <li>评审者要求修改</li>}
          {alert.threads > 0 && <li>{alert.threads} 条新的未解决评审意见</li>}
        </ul>
      );
      break;
    }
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
    case 'git-approval': {
      const view = detail.approval;
      description = `${item.agentLabel.split(' · ')[0]} 请求${view.tool === 'GitCommit' ? '受控提交' : '受控推送'}，其余限制均已通过。`;
      body = <GitApprovalFacts view={view} variant="activity" />;
      actions = detail.readOnly ? (
        <p className="activity-note-text">这个 Workstream / Swarm 当前只读，无法在这里处理。</p>
      ) : (
        <div className="activity-actions activity-git-approval-actions">
          <button type="button" className="activity-btn" disabled={locked} onClick={() => void respondGit(item, 'deny')}>
            {GIT_APPROVAL_DECISION_LABELS.deny} <kbd>N</kbd>
          </button>
          <button type="button" className="activity-btn" disabled={locked} title={gitApprovalTrust(view).hint} onClick={() => void respondGit(item, 'allow-session')}>
            {gitApprovalTrust(view).label}
          </button>
          <button type="button" className="activity-btn is-primary" disabled={locked} onClick={() => void respondGit(item, 'allow-once')}>
            {GIT_APPROVAL_DECISION_LABELS['allow-once']} <kbd>Y</kbd>
          </button>
        </div>
      );
      break;
    }
    case 'git-delivery':
      description = detail.message;
      body = detail.conflictFiles.length ? (
        <ul className="activity-git-files">
          {detail.conflictFiles.slice(0, 12).map((file) => <li key={file}><code>{file}</code></li>)}
          {detail.conflictFiles.length > 12 && <li>…还有 {detail.conflictFiles.length - 12} 个</li>}
        </ul>
      ) : detail.operationId ? <p className="activity-summary">操作 {detail.operationId}</p> : null;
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
      ) : (
        <>
          {stalled && (
            <p className="activity-warn" role="status">
              <AlertTriangle size={14} aria-hidden="true" />
              <span>
                Agent 还没有响应。它可能已经退出或卡住了，
                <button type="button" className="activity-link" onClick={onOpen}>{openLabel(item)}</button>
                查看，或再试一次。
              </span>
            </p>
          )}
          {actions}
        </>
      )}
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
