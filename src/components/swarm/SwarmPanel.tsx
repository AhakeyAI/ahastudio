import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Check, ChevronDown, Layers, Network } from 'lucide-react';
import { swarmClient } from '../../lib/swarm-client';
import { teamMembers } from '../../lib/swarm-view-model';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import {
  consumeRequestedDoc,
  loadWorkstreamBoardEvents,
  matchRequestedDocForWorkstream,
  mergeUnifiedBoardEntries,
  type RequestedDocTarget,
} from '../../lib/workstream-panel-model';
import type {
  SwarmSummaryView,
  Workstream,
  WorkstreamAgentView,
  WorkstreamBoardEvent,
  WorkstreamSnapshot,
} from '../../types';
import { WorkstreamHistory } from '../workstream/WorkstreamHistory';
import { WorkstreamDocsTab } from '../workstream/WorkstreamDocsTab';
import { WorkstreamSettingsTab } from '../workstream/WorkstreamSettingsTab';
import { WorkstreamAttentionList } from '../workstream/WorkstreamAttentionList';
import { docRefTarget } from '../../lib/workstream-ui-model';
import { GitDeliveryChip, GitDeliverySettings } from '../GitDeliverySettings';
import { SwarmBoard } from './SwarmBoard';
import { SwarmGraph } from './SwarmGraph';
import type { GitViewTarget } from '../workstream/WorkstreamWorktreeLinks';
import { SwarmMembers } from './SwarmMembers';
import { SwarmOverview } from './SwarmOverview';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '../ui';
import './swarm-panel.css';

export type SwarmPanelTab = 'overview' | 'board' | 'members' | 'docs' | 'graph' | 'settings';

export interface WorkstreamPanelRequest {
  workstreamId?: string | null;
  tab?: SwarmPanelTab;
  docPath?: string;
  docHeading?: string | null;
  taskId?: string;
  nonce: number;
}

const normalizePath = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/**
 * Which Swarm the panel shows: an explicit request, else the one the active conversation
 * coordinates, else the newest one for the current folder, else the newest overall.
 */
export function pickSwarm(swarms: readonly SwarmSummaryView[], opts: { requested?: string | null; sessionId?: string; cwd?: string }): SwarmSummaryView | null {
  if (opts.requested) {
    const hit = swarms.find((s) => s.id === opts.requested);
    if (hit) return hit;
  }
  if (opts.sessionId) {
    const bound = swarms.find((s) => s.coordinatorSessionId === opts.sessionId);
    if (bound) return bound;
  }
  if (opts.cwd) {
    const cwd = normalizePath(opts.cwd);
    const local = swarms.find((s) => cwd === normalizePath(s.repoRootPath) || cwd.startsWith(`${normalizePath(s.repoRootPath)}/`));
    if (local) return local;
  }
  return swarms[0] ?? null;
}

interface SubbarTab<T extends string> {
  id: T;
  label: string;
  count?: number;
  warn?: boolean;
}

/**
 * The panel's only header row under the right panel's 36px tab bar: the sub-views on the left, a
 * compact status / Swarm switcher on the right. The Workstream's name already shows in the left
 * sidebar, so its title and goal live in the status pill's tooltip instead of a full-width heading.
 */
function PanelSubbar<T extends string>({ tabs, active, onSelect, label, children }: {
  tabs: ReadonlyArray<SubbarTab<T>>;
  active: T;
  onSelect: (id: T) => void;
  label: string;
  children?: ReactNode;
}) {
  return (
    <div className="swarm-subbar">
      <nav className="swarm-tabs" role="tablist" aria-label={label}>
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active === item.id}
            className={active === item.id ? 'is-active' : ''}
            onClick={() => onSelect(item.id)}
          >
            {item.label}
            {/* Zero counts add noise without information; badges never truncate. */}
            {item.count !== undefined && (item.count > 0 || item.warn) && (
              <span className={`swarm-tab-count${item.warn ? ' is-warn' : ''}`}>{item.count > 99 ? '99+' : item.count}</span>
            )}
          </button>
        ))}
      </nav>
      {children && <div className="swarm-subbar-side">{children}</div>}
    </div>
  );
}

/** Live / archived dot; the tooltip carries the title and goal that used to take a whole row. */
function StatusPill({ live, label, title, detail }: { live: boolean; label: string; title: string; detail?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className={`swarm-live${live ? ' is-live' : ''}`} tabIndex={0} aria-label={`${title}：${label}`}>
          <i /><span className="swarm-live-label">{label}</span>
        </span>
      </TooltipTrigger>
      <TooltipContent side="bottom" className="swarm-status-tip">
        <strong>{title}</strong>
        {detail && <span>{detail}</span>}
      </TooltipContent>
    </Tooltip>
  );
}

/** Compact Swarm switcher (replaces the native select); a single Swarm shows as a chip. */
function SwarmSwitcher({ items, currentId, onChoose, label }: {
  items: ReadonlyArray<{ id: string; title: string; hint?: string }>;
  currentId: string | null;
  onChoose: (id: string) => void;
  label: string;
}) {
  const current = items.find((item) => item.id === currentId) ?? items[0];
  if (!current) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button" className="swarm-switcher" aria-label={label} title={current.title}>
          <Network size={12} aria-hidden />
          <span className="swarm-switcher-label">{current.title}</span>
          <ChevronDown size={11} aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="swarm-switcher-menu">
        {items.map((item) => (
          <DropdownMenuItem key={item.id} onSelect={() => onChoose(item.id)}>
            <span className="swarm-switcher-check" aria-hidden>{item.id === current.id ? <Check size={13} /> : null}</span>
            <span className="swarm-switcher-item">{item.title}{item.hint ? <small>{item.hint}</small> : null}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function SwarmPanel({
  mode = 'workstream',
  readOnlyTasks,
  workstreamId,
  cwd,
  activeSessionId,
  requestedSwarmId,
  activeTab,
  onActiveTabChange,
  workstreamRequest,
  onConsumeWorkstreamRequest,
  selectedTaskId,
  onSelectTask,
  onOpenMember,
  onOpenTask,
  onOpenWorkstreamAgent,
  onOpenGitTarget,
  onNotify,
}: {
  mode?: 'workstream' | 'project';
  readOnlyTasks?: boolean;
  workstreamId?: string | null;
  cwd?: string;
  activeSessionId?: string;
  requestedSwarmId?: string | null;
  activeTab?: SwarmPanelTab;
  onActiveTabChange?: (tab: SwarmPanelTab) => void;
  workstreamRequest?: WorkstreamPanelRequest | null;
  onConsumeWorkstreamRequest?: (nonce: number) => void;
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  onOpenMember: (swarmId: string, memberId: string) => void;
  onOpenTask?: (workstreamId: string, taskId: string) => void;
  onOpenWorkstreamAgent?: (workstreamId: string, agent: WorkstreamAgentView) => void;
  onOpenGitTarget?: (target: GitViewTarget) => void;
  onNotify?: (message: string) => void;
}) {
  const wsState = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);

  const swarmState = useSyncExternalStore(swarmClient.subscribe, swarmClient.getSnapshot);
  const nested = new Set(wsState.snapshot?.workstreams.flatMap(ws => ws.swarmSessionIds));
  const selected = swarmState.swarms.find(sw => requestedSwarmId ? sw.id === requestedSwarmId : activeSessionId && sw.coordinatorSessionId === activeSessionId);
  if (!readOnlyTasks && selected && !nested.has(selected.id)) {
    return (
      <ConversationSwarmPanel
        cwd={cwd}
        activeSessionId={activeSessionId}
        requestedSwarmId={requestedSwarmId}
        onOpenMember={onOpenMember}
        onNotify={onNotify}
      />
    );
  }
  if (mode === 'project') {
    return <div className="swarm-panel"><div className="swarm-empty">当前会话没有活跃的 Swarm</div></div>;
  }
  if (!wsState.loaded || !wsState.available) {
    return <div className="swarm-panel"><div className="swarm-empty">{wsState.error ?? '正在加载工作流…'}</div></div>;
  }
  return (
    <WorkstreamFusedPanel
      readOnlyTasks={readOnlyTasks}
      workstreamId={workstreamId}
      snapshot={wsState.snapshot}
      spaces={wsState.spaces}
      error={wsState.error}
      requestedSwarmId={requestedSwarmId}
      activeTab={activeTab}
      onActiveTabChange={onActiveTabChange}
      workstreamRequest={workstreamRequest}
      onConsumeWorkstreamRequest={onConsumeWorkstreamRequest}
      selectedTaskId={selectedTaskId}
      onSelectTask={onSelectTask}
      onOpenMember={onOpenMember}
      onOpenTask={onOpenTask}
      onOpenWorkstreamAgent={onOpenWorkstreamAgent}
      onOpenGitTarget={onOpenGitTarget}
      onNotify={onNotify}
    />
  );
}

function WorkstreamFusedPanel({
  readOnlyTasks,
  workstreamId,
  snapshot,
  spaces,
  error,
  requestedSwarmId,
  activeTab,
  onActiveTabChange,
  workstreamRequest,
  onConsumeWorkstreamRequest,
  selectedTaskId,
  onSelectTask,
  onOpenMember,
  onOpenTask,
  onOpenWorkstreamAgent,
  onOpenGitTarget,
  onNotify,
}: {
  readOnlyTasks?: boolean;
  workstreamId?: string | null;
  snapshot: WorkstreamSnapshot | null;
  spaces: Readonly<Record<string, WorkstreamSnapshot>>;
  error: string | null;
  requestedSwarmId?: string | null;
  activeTab?: SwarmPanelTab;
  onActiveTabChange?: (tab: SwarmPanelTab) => void;
  workstreamRequest?: WorkstreamPanelRequest | null;
  onConsumeWorkstreamRequest?: (nonce: number) => void;
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  onOpenMember: (swarmId: string, memberId: string) => void;
  onOpenTask?: (workstreamId: string, taskId: string) => void;
  onOpenWorkstreamAgent?: (workstreamId: string, agent: WorkstreamAgentView) => void;
  onOpenGitTarget?: (target: GitViewTarget) => void;
  onNotify?: (message: string) => void;
}) {
  const swarmState = useSyncExternalStore(swarmClient.subscribe, swarmClient.getSnapshot);
  const [internalTab, setInternalTab] = useState<SwarmPanelTab>('overview');
  const tab = activeTab ?? internalTab;
  const setTab = (next: SwarmPanelTab) => {
    setInternalTab(next);
    onActiveTabChange?.(next);
  };
  const [chosenSwarmId, setChosenSwarmId] = useState<string | null>(null);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [requestedDoc, setRequestedDoc] = useState<RequestedDocTarget | null>(null);
  const [boardState, setBoardState] = useState<{ workstreamId: string | null; events: WorkstreamBoardEvent[] }>({
    workstreamId: null,
    events: [],
  });
  const boardReqSeqRef = useRef(0);
  const boardEventsRef = useRef<WorkstreamBoardEvent[]>([]);
  const boardLastSeqRef = useRef(0);
  const docNonceRef = useRef(0);
  const lastConsumedReqNonceRef = useRef<number | null>(null);
  const onConsumeWorkstreamRequestRef = useRef(onConsumeWorkstreamRequest);
  onConsumeWorkstreamRequestRef.current = onConsumeWorkstreamRequest;
  const lastSelectedDocByWsRef = useRef<Record<string, string>>({});

  const handleConsumeRequestedDoc = useCallback((nonce: number) => {
    setRequestedDoc((prev) => consumeRequestedDoc(prev, nonce));
  }, []);

  const activeWorkstreamId = workstreamId ?? snapshot?.activeWorkstreamId ?? null;
  // Scope rendered board/graph events strictly to the active Workstream (P1-06: zero cross-space leak).
  const boardEvents = activeWorkstreamId && boardState.workstreamId === activeWorkstreamId ? boardState.events : [];
  const activeSpace = activeWorkstreamId
    ? (spaces[activeWorkstreamId] ?? (snapshot?.activeWorkstreamId === activeWorkstreamId ? snapshot : null))
    : null;
  const activeWorkstream: Workstream | null = useMemo(
    () => (activeWorkstreamId && (activeSpace ?? snapshot)
      ? (activeSpace ?? snapshot)!.workstreams.find((w) => w.id === activeWorkstreamId) ?? null
      : null),
    [activeWorkstreamId, activeSpace, snapshot],
  );

  // Follow external tab / document navigation requests (e.g. clicking a `document://` chip).
  useEffect(() => {
    if (!workstreamRequest) return;
    if (lastConsumedReqNonceRef.current === workstreamRequest.nonce) return;
    lastConsumedReqNonceRef.current = workstreamRequest.nonce;
    if (workstreamRequest.tab) setTab(workstreamRequest.tab);
    if (workstreamRequest.docPath) {
      setTab('docs');
      docNonceRef.current += 1;
      setRequestedDoc({
        workstreamId: workstreamRequest.workstreamId ?? null,
        path: workstreamRequest.docPath,
        heading: workstreamRequest.docHeading ?? null,
        nonce: docNonceRef.current,
      });
    }
    onConsumeWorkstreamRequestRef.current?.(workstreamRequest.nonce);
  }, [workstreamRequest?.nonce]);

  // Reset nested Swarm manual selection when switching Workstreams or receiving explicit Swarm request.
  useEffect(() => {
    setChosenSwarmId(null);
  }, [activeWorkstreamId, requestedSwarmId]);

  // Fetch initial tail window and incrementally append Workstream board events as workstream:changed arrives.
  useEffect(() => {
    boardEventsRef.current = [];
    boardLastSeqRef.current = 0;
    setBoardState({ workstreamId: activeWorkstreamId, events: [] });
    if (!activeWorkstreamId) {
      return;
    }
    let cancelled = false;
    let inFlight = false;
    let pendingAgain = false;
    const transport = getWorkstreamTransport();
    const loadEvents = async () => {
      if (inFlight) {
        pendingAgain = true;
        return;
      }
      inFlight = true;
      const reqSeq = ++boardReqSeqRef.current;
      try {
        const res = await loadWorkstreamBoardEvents(
          (opts) => transport.boardSince(opts),
          activeWorkstreamId,
          boardEventsRef.current,
          boardLastSeqRef.current,
        );
        if (cancelled || boardReqSeqRef.current !== reqSeq) return;
        if (res.ok) {
          boardEventsRef.current = res.events;
          boardLastSeqRef.current = res.lastSeq;
          setBoardState({ workstreamId: activeWorkstreamId, events: res.events });
        }
      } finally {
        inFlight = false;
        if (pendingAgain && !cancelled) {
          pendingAgain = false;
          void loadEvents();
        }
      }
    };
    void loadEvents();
    const off = transport.onEvent((ev) => {
      if (ev.workstreamId === activeWorkstreamId) void loadEvents();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [activeWorkstreamId]);

  // Nested Swarms attached to the active Workstream (via snapshot.swarms + activeWorkstream.swarmSessionIds).
  const nestedSwarms = useMemo<SwarmSummaryView[]>(() => {
    if (!activeWorkstream || !activeSpace) return [];
    const byId = new Map<string, SwarmSummaryView>();
    for (const s of Object.values(activeSpace.swarms ?? {})) byId.set(s.id, s);
    for (const id of activeWorkstream.swarmSessionIds) {
      if (!byId.has(id)) {
        const hit = swarmState.swarms.find((s) => s.id === id);
        if (hit) byId.set(hit.id, hit);
      }
    }
    return [...byId.values()];
  }, [activeWorkstream, activeSpace, swarmState.swarms]);

  const currentNestedSwarm = useMemo<SwarmSummaryView | null>(() => {
    if (nestedSwarms.length === 0) return null;
    const targetId = chosenSwarmId ?? requestedSwarmId;
    if (targetId) {
      const hit = nestedSwarms.find((s) => s.id === targetId);
      if (hit) return hit;
    }
    // Prefer the Swarm belonging to the currently selected task, else the newest active Swarm.
    if (selectedTaskId && activeSpace) {
      const selectedTask = activeSpace.tasks.find((t) => t.id === selectedTaskId);
      if (selectedTask?.swarmSessionId) {
        const taskSwarm = nestedSwarms.find((s) => s.id === selectedTask.swarmSessionId);
        if (taskSwarm) return taskSwarm;
      }
    }
    return nestedSwarms.find((s) => s.phase !== 'completed') ?? nestedSwarms[0] ?? null;
  }, [nestedSwarms, chosenSwarmId, requestedSwarmId, selectedTaskId, activeSpace]);

  const nestedSwarmId = currentNestedSwarm?.id ?? null;
  useEffect(() => (nestedSwarmId ? swarmClient.watch(nestedSwarmId) : undefined), [nestedSwarmId]);
  const swarmDetail = nestedSwarmId ? swarmState.details[nestedSwarmId] ?? null : null;

  const tasks = activeSpace?.tasks ?? [];
  const unreadableTasks = activeSpace?.unreadableTasks ?? [];
  const agents = activeSpace?.agents ?? [];
  const docs = activeSpace?.docs ?? [];
  const docComments = activeSpace?.docComments ?? [];
  const readOnly = Boolean(readOnlyTasks || activeSpace?.readOnly);

  const swarmTaskId = useMemo(
    () => (nestedSwarmId ? tasks.find((t) => t.swarmSessionId === nestedSwarmId)?.id ?? null : null),
    [tasks, nestedSwarmId],
  );

  const unifiedBoardEntries = useMemo(
    () =>
      mergeUnifiedBoardEntries({
        events: boardEvents,
        swarmPosts: swarmDetail?.posts ?? [],
        swarmSessionId: swarmDetail?.session.id ?? null,
        swarmTaskId,
      }),
    [boardEvents, swarmDetail?.posts, swarmDetail?.session.id, swarmTaskId],
  );


  if (!activeSpace) {
    return (
      <div className="swarm-panel">
        <div className="swarm-empty">{error ?? '正在加载 Workstream…'}</div>
      </div>
    );
  }

  if (!activeWorkstream) {
    return (
      <div className="swarm-panel">
        <div className="swarm-intro">
          <Layers size={24} />
          <h3>没有活动的 Workstream</h3>
          <p>Workstream 管一摊长期的事：把任务分别派给子 Agent。在侧栏新建或选中一个，就能在这里看到：</p>
          <ul>
            <li>跨仓库的任务（<code>TASK-N</code>）和子 Agent 的实时状态；</li>
            <li>共享文件空间里的文档（<code>document://</code>）和评论；</li>
            <li>看板和关系图里的子 Agent，以及为单个任务组的 Swarm。</li>
          </ul>
        </div>
      </div>
    );
  }

  const openSwarmMember = (memberId: string) => {
    if (swarmDetail) onOpenMember(swarmDetail.session.id, memberId);
  };
  const openDoc = (path: string, heading?: string | null) => {
    setTab('docs');
    docNonceRef.current += 1;
    setRequestedDoc({ workstreamId: activeWorkstream.id, path, heading: heading ?? null, nonce: docNonceRef.current });
  };
  const openDocRef = (value: string) => {
    const target = docRefTarget(value);
    if (target) openDoc(target.path, target.heading);
  };
  const handleOpenTask = (taskId: string) => {
    onSelectTask?.(taskId);
    onOpenTask?.(activeWorkstream.id, taskId);
  };
  const handleOpenAgent = (agent: WorkstreamAgentView) => {
    if (agent.role === 'swarm-member' && agent.swarmSessionId && agent.swarmMemberId) {
      onOpenMember(agent.swarmSessionId, agent.swarmMemberId);
      return;
    }
    onOpenWorkstreamAgent?.(activeWorkstream.id, agent);
  };

  return (
    <div className="swarm-panel ws-fused-panel">
      {/* The right panel's single tab strip picks the view; only a nested-Swarm switcher remains here. */}
      {(tab === 'graph' || tab === 'board') && nestedSwarms.length > 1 && (
        <div className="ws-context-bar">
          <span className="ws-context-label">Swarm</span>
          <SwarmSwitcher
            items={nestedSwarms.map((sw) => ({ id: sw.id, title: sw.title, ...(sw.phase === 'completed' ? { hint: '已完成' } : {}) }))}
            currentId={currentNestedSwarm?.id ?? null}
            onChoose={setChosenSwarmId}
            label="切换嵌套 Swarm"
          />
        </div>
      )}

      {!readOnlyTasks && tab === 'overview' && activeWorkstream.repos.some(repo => repo.kind !== 'folder' && repo.gitState !== 'unborn') && (
        <div className="ws-context-bar ws-delivery-bar">
          <span className="ws-context-label">Git</span>
          <GitDeliveryChip scope={{ kind: 'workstream', id: activeWorkstream.id }} open={deliveryOpen} onToggle={() => setDeliveryOpen((v) => !v)} />
        </div>
      )}
      {!readOnlyTasks && tab === 'overview' && activeWorkstream.repos.some(repo => repo.kind !== 'folder' && repo.gitState !== 'unborn') && deliveryOpen && (
        <GitDeliverySettings key={activeWorkstream.id} scope={{ kind: 'workstream', id: activeWorkstream.id }} onClose={() => setDeliveryOpen(false)} onNotify={onNotify} />
      )}

      {readOnlyTasks && tab === 'overview' && <div className="swarm-banner is-quiet">开发工作台任务 · 只读</div>}
      {activeSpace.readOnly && (
        <div className="swarm-banner">这个 Workstream 的快照来自更新的版本或无法读取，现在只能查看，不能修改。</div>
      )}
      {!readOnly && activeWorkstream.status === 'archived' && (
        <div className="swarm-banner is-quiet">这个 Workstream 已归档，历史记录仍可查看。</div>
      )}
      {tab === 'board' && agents.filter(a => a.queuedFor === 'write-lock').map(a =>
        <div key={a.id} role="status" className="swarm-banner">@{a.handle} 排队等待写锁{a.writeLockHolder && ' · 当前写入者 ' + a.writeLockHolder}</div>)}
      {tab === 'board' && <WorkstreamHistory key={activeWorkstream.id} workstreamId={activeWorkstream.id} />}
      {tab === 'overview' && (
        <WorkstreamAttentionList events={boardEvents} onOpenDoc={openDoc} onOpenTask={handleOpenTask} />
      )}
      <div className={`swarm-body is-${tab}`}>
        {tab === 'overview' && (
          <SwarmOverview
            key={activeWorkstream.id}
            detail={swarmDetail}
            onOpenMember={openSwarmMember}
            workstreamContext={{
              workstream: activeWorkstream,
              tasks,
              unreadableTasks,
              agents,
              selectedTaskId,
              onSelectTask,
              onOpenTask: handleOpenTask,
              onOpenWorkstreamAgent: handleOpenAgent,
              onOpenDoc: openDocRef,
              onOpenGitTarget,
            }}
          />
        )}
        {tab === 'board' && (
          <SwarmBoard
            key={activeWorkstream.id}
            detail={swarmDetail}
            onNotify={onNotify}
            workstreamContext={{
              workstreamId: activeWorkstream.id,
              events: boardEvents,
              tasks,
              agents,
              readOnly,
              onOpenTask: handleOpenTask,
              onOpenDoc: openDocRef,
            }}
          />
        )}
        {tab === 'members' && (
          <SwarmMembers
            key={activeWorkstream.id}
            detail={swarmDetail}
            onOpenMember={openSwarmMember}
            onNotify={onNotify}
            workstreamContext={{
              workstreamId: activeWorkstream.id,
              agents,
              readOnly,
              availableClis: activeSpace?.availableClis ?? [],
              onOpenWorkstreamAgent: handleOpenAgent,
              onOpenTask: handleOpenTask,
            }}
          />
        )}
        {tab === 'docs' && (
          <WorkstreamDocsTab
            key={activeWorkstream.id}
            workstreamId={activeWorkstream.id}
            docs={docs}
            comments={docComments}
            tasks={tasks}
            agents={agents}
            readOnly={readOnly}
            requestedDoc={matchRequestedDocForWorkstream(requestedDoc, activeWorkstream.id)}
            onConsumeRequestedDoc={handleConsumeRequestedDoc}
            initialSelectedPath={lastSelectedDocByWsRef.current[activeWorkstream.id] ?? null}
            onSelectPath={(path) => {
              if (path) lastSelectedDocByWsRef.current[activeWorkstream.id] = path;
              else delete lastSelectedDocByWsRef.current[activeWorkstream.id];
            }}
            onOpenTask={handleOpenTask}
            onNotify={onNotify}
          />
        )}
        {tab === 'graph' && (
          <SwarmGraph
            key={activeWorkstream.id}
            detail={swarmDetail}
            onOpenMember={openSwarmMember}
            workstreamContext={{
              tasks,
              agents,
              entries: unifiedBoardEntries,
              onOpenWorkstreamAgent: handleOpenAgent,
            }}
          />
        )}
        {!readOnlyTasks && tab === 'settings' && (
          <WorkstreamSettingsTab
            key={activeWorkstream.id}
            workstreamId={activeWorkstream.id}
            locked={readOnly || activeWorkstream.status === 'archived'}
            onNotify={onNotify}
          />
        )}
      </div>
    </div>
  );
}

/** Plain conversation Swarms use the same runtime, but their coordinator owns their Git scope. */
function ConversationSwarmPanel({
  cwd, activeSessionId, requestedSwarmId, onOpenMember, onNotify,
}: {
  cwd?: string;
  activeSessionId?: string;
  requestedSwarmId?: string | null;
  onOpenMember: (swarmId: string, memberId: string) => void;
  onNotify?: (message: string) => void;
}) {
  const state = useSyncExternalStore(swarmClient.subscribe, swarmClient.getSnapshot);
  const [chosen, setChosen] = useState<string | null>(null);
  const [tab, setTab] = useState<Exclude<SwarmPanelTab, 'docs' | 'settings'>>('overview');
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  useEffect(() => setChosen(null), [requestedSwarmId, activeSessionId]);
  const current = pickSwarm(state.swarms, { requested: chosen ?? requestedSwarmId, ...(activeSessionId ? { sessionId: activeSessionId } : {}), ...(cwd ? { cwd } : {}) });
  const swarmId = current?.id ?? null;
  useEffect(() => (swarmId ? swarmClient.watch(swarmId) : undefined), [swarmId]);
  const detail = swarmId ? state.details[swarmId] : undefined;
  const live = Boolean(detail && detail.session.phase !== 'completed');

  if (!state.loaded) return <div className="swarm-panel"><div className="swarm-empty">正在加载 Swarm…</div></div>;
  if (!current) {
    return (
      <div className="swarm-panel">
        <div className="swarm-intro">
          <Network size={24} />
          <h3>还没有 Swarm</h3>
          <p>一件事需要几个 Agent 边做边互相讨论时，为它组一支 Swarm，做完就解散。在中间的主对话里输入：</p>
          <ul>
            <li><code>/swarm 目标</code> 直接组队开工；</li>
            <li><code>/teamwork 目标</code> 先和协调者讨论并确认蓝图，再启动团队。</li>
          </ul>
          <small>主对话会成为协调者；成员按项目能力使用工作树或共享目录，进展都汇总在这里。互不相关的多件事更适合用 Workstream 分别派给子 Agent。</small>
        </div>
      </div>
    );
  }
  if (!detail) {
    return <div className="swarm-panel"><div className="swarm-empty">{state.errors[current.id] ?? '正在加载 Swarm…'}</div></div>;
  }

  const team = teamMembers(detail.members);
  const activeCount = team.filter((m) => m.state !== 'killed').length;
  const openMember = (memberId: string) => onOpenMember(detail.session.id, memberId);
  const tabs: Array<{ id: Exclude<SwarmPanelTab, 'docs' | 'settings'>; label: string; count?: number }> = [
    { id: 'overview', label: '总览' },
    { id: 'board', label: '看板', count: detail.posts.length },
    { id: 'members', label: '成员', count: activeCount },
    { id: 'graph', label: '图谱' },
  ];

  return (
    <div className="swarm-panel">
      <PanelSubbar tabs={tabs} active={tab} onSelect={setTab} label="Swarm 视图">
        {state.swarms.length > 1 && (
          <SwarmSwitcher
            items={state.swarms.map((sw) => ({ id: sw.id, title: sw.title, ...(sw.phase === 'completed' ? { hint: '已完成' } : {}) }))}
            currentId={current.id}
            onChoose={setChosen}
            label="切换 Swarm"
          />
        )}
        <span className="swarm-mode-chip">{detail.session.mode === 'teamwork' ? '/teamwork' : '/swarm'}{detail.session.phase === 'scoping' ? ' · 蓝图' : ''}</span>
        <StatusPill live={live} label={live ? '实时' : '已完成'} title={detail.session.title} detail={detail.session.objective} />
      </PanelSubbar>
      {detail.session.workspaceKind !== 'folder' && <div className="ws-context-bar ws-delivery-bar">
        <span className="ws-context-label">Git</span>
        <GitDeliveryChip scope={{ kind: 'swarm', id: detail.session.id }} open={deliveryOpen} onToggle={() => setDeliveryOpen((v) => !v)} />
      </div>}
      {detail.session.workspaceKind !== 'folder' && deliveryOpen && (
        <GitDeliverySettings key={detail.session.id} scope={{ kind: 'swarm', id: detail.session.id }} onClose={() => setDeliveryOpen(false)} onNotify={onNotify} />
      )}
      {detail.readOnly && <div className="swarm-banner">Swarm 状态来自更新版本或无法读取，当前只读。</div>}
      <div className={`swarm-body is-${tab}`}>
        {tab === 'overview' && <SwarmOverview detail={detail} onOpenMember={openMember} />}
        {tab === 'board' && team.filter(m => m.queuedFor === 'write-lock').map(m =>
          <div key={m.id} role="status" className="swarm-banner">@{m.name} 排队等待写锁{m.writeLockHolder && ' · 当前写入者 ' + m.writeLockHolder}</div>)}
        {tab === 'board' && <SwarmBoard detail={detail} onNotify={onNotify} />}
        {tab === 'members' && <SwarmMembers detail={detail} onOpenMember={openMember} onNotify={onNotify} />}
        {tab === 'graph' && <SwarmGraph detail={detail} onOpenMember={openMember} />}
      </div>
    </div>
  );
}
