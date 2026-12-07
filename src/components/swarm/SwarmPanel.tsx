import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Clock, Layers, Network } from 'lucide-react';
import { swarmClient } from '../../lib/swarm-client';
import { teamMembers } from '../../lib/swarm-view-model';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import {
  consumeRequestedDoc,
  loadWorkstreamBoardEvents,
  matchRequestedDocForWorkstream,
  mergeUnifiedBoardEntries,
  overviewAttentionBadgeCount,
  type RequestedDocTarget,
} from '../../lib/workstream-panel-model';
import type {
  SwarmSummaryView,
  Workstream,
  WorkstreamAgentView,
  WorkstreamBoardEvent,
  WorkstreamSnapshot,
} from '../../types';
import { WorkstreamDocsTab } from '../workstream/WorkstreamDocsTab';
import { SwarmBoard } from './SwarmBoard';
import { SwarmGraph } from './SwarmGraph';
import { SwarmLandingGate } from './SwarmLandingGate';
import { SwarmMembers } from './SwarmMembers';
import { SwarmOverview } from './SwarmOverview';
import './swarm-panel.css';

export type SwarmPanelTab = 'overview' | 'board' | 'members' | 'docs' | 'graph';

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

export function SwarmPanel({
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
  onNotify,
}: {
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
  onNotify?: (message: string) => void;
}) {
  const wsState = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);

  // Preserve pure S2 4-tab view when Workstreams are disabled (`workstreamsEnabled === false`).
  if (!wsState.loaded) {
    return <div className="swarm-panel"><div className="swarm-empty">正在加载工作流…</div></div>;
  }
  if (!wsState.available) {
    return (
      <S2SwarmPanel
        cwd={cwd}
        activeSessionId={activeSessionId}
        requestedSwarmId={requestedSwarmId}
        onOpenMember={onOpenMember}
        onNotify={onNotify}
      />
    );
  }
  return (
    <WorkstreamFusedPanel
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
      onNotify={onNotify}
    />
  );
}

function WorkstreamFusedPanel({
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
  onNotify,
}: {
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

  const activeWorkstreamId = snapshot?.activeWorkstreamId ?? null;
  // Scope rendered board/graph events strictly to the active Workstream (P1-06: zero cross-space leak).
  const boardEvents = activeWorkstreamId && boardState.workstreamId === activeWorkstreamId ? boardState.events : [];
  const activeSpace = snapshot ?? (activeWorkstreamId ? spaces[activeWorkstreamId] : null);
  const activeWorkstream: Workstream | null = useMemo(
    () => (activeWorkstreamId && activeSpace ? activeSpace.workstreams.find((w) => w.id === activeWorkstreamId) ?? null : null),
    [activeWorkstreamId, activeSpace],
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
  const verifications = activeSpace?.verifications ?? [];
  const readOnly = Boolean(activeSpace?.readOnly);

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

  const attentionCount = useMemo(() => overviewAttentionBadgeCount(tasks, agents), [tasks, agents]);
  const activeAgentCount = useMemo(() => agents.filter((a) => !a.archived).length, [agents]);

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
          <h3>还没有激活的工作流</h3>
          <p>在左侧栏新建或选择一个 Workstream，即可在这里统一管理：</p>
          <ul>
            <li>跨仓库任务（<code>TASK-N</code>）与实时 Agent 状态；</li>
            <li>共享文件空间文档（<code>document://</code>）与评论批注；</li>
            <li>星型独立 Agent 与嵌套 Swarm 协作看板、图谱与合入闸门。</li>
          </ul>
        </div>
      </div>
    );
  }

  const isLive = activeWorkstream.status === 'active' && !readOnly;
  const openSwarmMember = (memberId: string) => {
    if (swarmDetail) onOpenMember(swarmDetail.session.id, memberId);
  };
  const openDoc = (path: string, heading?: string | null) => {
    setTab('docs');
    docNonceRef.current += 1;
    setRequestedDoc({ workstreamId: activeWorkstream.id, path, heading: heading ?? null, nonce: docNonceRef.current });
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

  const tabs: Array<{ id: SwarmPanelTab; label: string; count?: number; warn?: boolean }> = [
    { id: 'overview', label: '总览', count: attentionCount > 0 ? attentionCount : undefined, warn: attentionCount > 0 },
    { id: 'board', label: '看板', count: unifiedBoardEntries.length },
    { id: 'members', label: '成员', count: activeAgentCount },
    { id: 'docs', label: '文档', count: docs.length },
    { id: 'graph', label: '图谱' },
  ];

  return (
    <div className="swarm-panel ws-fused-panel">
      <header className="swarm-head">
        <div className="swarm-head-title">
          <h2 title={activeWorkstream.goal || activeWorkstream.title}>{activeWorkstream.title}</h2>
          {nestedSwarms.length > 1 && (
            <select
              className="ws-nested-swarm-picker"
              value={currentNestedSwarm?.id ?? ''}
              aria-label="切换嵌套 Swarm"
              onChange={(e) => setChosenSwarmId(e.target.value)}
            >
              {nestedSwarms.map((s) => (
                <option key={s.id} value={s.id}>Swarm · {s.title}</option>
              ))}
            </select>
          )}
          {nestedSwarms.length === 1 && (
            <span className="swarm-mode-chip" title={nestedSwarms[0]!.objective}>Swarm</span>
          )}
        </div>
        <span className={`swarm-live${isLive ? ' is-live' : ''}`}>
          <i />{activeWorkstream.status === 'archived' ? '已归档' : 'Live'}
        </span>
        {/* Reserved W4 Automations entry (D4: top-right button, disabled placeholder in W2b). */}
        <button
          type="button"
          className="swarm-mini-btn ws-auto-btn"
          disabled
          title="自动化调度器将在 W4 上线"
          aria-label="自动化（W4 上线）"
        >
          <Clock size={11} /> 自动化
        </button>
      </header>

      <nav className="swarm-tabs ws-five-tabs" role="tablist" aria-label="工作流视图">
        {tabs.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            className={tab === item.id ? 'is-active' : ''}
            onClick={() => {
              if (item.id !== 'docs') setRequestedDoc(null);
              setTab(item.id);
            }}
          >
            {item.label}
            {item.count !== undefined && (
              <span className={`swarm-tab-count${item.warn ? ' is-warn' : ''}`}>{item.count}</span>
            )}
          </button>
        ))}
      </nav>

      {readOnly && (
        <div className="swarm-banner">Workstream 状态来自更新版本或损坏只读降级，当前只读，写操作已禁用。</div>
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
              onOpenDoc: (path) => openDoc(path, null),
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
              onOpenDoc: (path) => openDoc(path, null),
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
      </div>

      <SwarmLandingGate
        detail={swarmDetail}
        workstreamContext={{
          workstreamId: activeWorkstream.id,
          workstream: activeWorkstream,
          tasks,
          agents,
          verifications,
          selectedTaskId,
          readOnly,
        }}
        onNotify={onNotify}
      />
    </div>
  );
}

/** Pure S2 4-tab Swarm panel preserved verbatim for `workstreamsEnabled === false` rollback mode. */
function S2SwarmPanel({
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
  const [tab, setTab] = useState<Exclude<SwarmPanelTab, 'docs'>>('overview');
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
          <p>在中间的主对话里输入：</p>
          <ul>
            <li><code>/swarm 目标</code> 直接拉起一支团队并行开工；</li>
            <li><code>/teamwork 目标</code> 先和协调者讨论并确认蓝图，再启动团队。</li>
          </ul>
          <small>主对话会成为协调者；成员在各自的 worktree 里工作，进展都汇总在这里，最后经 Landing Gate 合入主线。</small>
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
  const tabs: Array<{ id: Exclude<SwarmPanelTab, 'docs'>; label: string; count?: number }> = [
    { id: 'overview', label: '总览' },
    { id: 'board', label: '看板', count: detail.posts.length },
    { id: 'members', label: '成员', count: activeCount },
    { id: 'graph', label: '图谱' },
  ];

  return (
    <div className="swarm-panel">
      <header className="swarm-head">
        <div className="swarm-head-title">
          {state.swarms.length > 1 ? (
            <select
              className="swarm-picker"
              value={current.id}
              aria-label="切换 Swarm"
              onChange={(e) => setChosen(e.target.value)}
              title={detail.session.objective}
            >
              {state.swarms.map((s) => <option key={s.id} value={s.id}>{s.title}{s.phase === 'completed' ? '（已完成）' : ''}</option>)}
            </select>
          ) : <h2 title={detail.session.objective}>{detail.session.title}</h2>}
          <span className="swarm-mode-chip">{detail.session.mode === 'teamwork' ? '/teamwork' : '/swarm'}{detail.session.phase === 'scoping' ? ' · 蓝图阶段' : ''}</span>
        </div>
        <span className={`swarm-live${live ? ' is-live' : ''}`}><i />{live ? 'Live' : '已完成'}</span>
      </header>
      <nav className="swarm-tabs" role="tablist">
        {tabs.map((item) => (
          <button key={item.id} type="button" role="tab" aria-selected={tab === item.id} className={tab === item.id ? 'is-active' : ''} onClick={() => setTab(item.id)}>
            {item.label}{item.count !== undefined && <span className="swarm-tab-count">{item.count}</span>}
          </button>
        ))}
      </nav>
      {detail.readOnly && <div className="swarm-banner">Swarm 状态来自更新版本或无法读取，当前只读。</div>}
      <div className={`swarm-body is-${tab}`}>
        {tab === 'overview' && <SwarmOverview detail={detail} onOpenMember={openMember} />}
        {tab === 'board' && <SwarmBoard detail={detail} onNotify={onNotify} />}
        {tab === 'members' && <SwarmMembers detail={detail} onOpenMember={openMember} onNotify={onNotify} />}
        {tab === 'graph' && <SwarmGraph detail={detail} onOpenMember={openMember} />}
      </div>
      <SwarmLandingGate detail={detail} onNotify={onNotify} />
    </div>
  );
}
