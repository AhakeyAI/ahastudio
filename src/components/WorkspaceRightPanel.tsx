import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type CSSProperties,
  type ReactElement,
} from 'react';
import {
  Bot, ClipboardList, FileText, FolderTree, GitBranch, GitFork, ListTodo, Maximize2, MessagesSquare, Minimize2, Network,
  PanelRightClose, Plus, RefreshCw, X,
} from 'lucide-react';
import { buildTreeDecorations } from '../lib/git-panel-model';
import { isGitStatusEqual } from '../lib/git-status-equality';
import { gitViewTargetLabel, resolveGitView, type GitViewTarget } from '../lib/git-view-target';
import { swarmClient, type SwarmDetail } from '../lib/swarm-client';
import { workstreamClient } from '../lib/workstream-client';
import { isAgentWaitingOnYou, overviewAttentionBadgeCount } from '../lib/workstream-panel-model';
import {
  RIGHT_PANEL_TOOL_META,
  closeTool,
  isPinnedTool,
  launcherItems,
  loadOpenTools,
  openTool,
  saveOpenTools,
  toolForView,
  viewForTool,
  type RightPanelToolId,
} from '../lib/right-panel-tabs-model';
import type { GitStatusResult, SwarmMemberView, WorkstreamAgentView, WorkstreamTask } from '../types';
import { openRemoteMember } from './RemoteTaskList';
import { GitChangesPanel } from './GitChangesPanel';
import { GitWorktreesPanel, type WorktreeHostActions } from './GitWorktreesPanel';
import { PanelPreview, previewKey, type AgentPromptDelivery, type AgentPromptTarget, type PanelPreviewTarget } from './PanelPreview';
import type { StagePreview } from '../lib/stage-preview';
import { previewRefreshSignal } from '../lib/preview-refresh-signal';
import { PREVIEW_SPLIT_DEFAULT, clampPreviewSplit, readPreviewSplit, splitFromDrag, writePreviewSplit } from '../lib/preview-split';
import { SwarmMemberSessionView } from './swarm/SwarmMemberSessionView';
import { SwarmPanel, type SwarmPanelTab, type WorkstreamPanelRequest } from './swarm/SwarmPanel';
import { WorkstreamTaskDetailTab } from './workstream/WorkstreamTaskDetailTab';
import { WorkspaceFilesPanel } from './WorkspaceFilesPanel';
import { RemoteTaskList } from './RemoteTaskList';
import { PrivateRepositoryAction } from './PrivateRepositoryAction';
import './workspace-right-panel.css';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, SpinnerFrame } from './ui';

const TOOL_ICONS: Record<RightPanelToolId, ReactElement> = {
  agents: <Bot size={14} />,
  tasks: <ClipboardList size={14} />,
  graph: <Network size={14} />,
  board: <MessagesSquare size={14} />,
  docs: <FileText size={14} />,
  changes: <GitBranch size={14} />,
  files: <FolderTree size={14} />,
  worktrees: <GitFork size={14} />,
};

const LAUNCHER_ICONS: Record<RightPanelToolId, ReactElement> = {
  agents: <Bot size={17} />,
  tasks: <ClipboardList size={17} />,
  graph: <Network size={17} />,
  board: <MessagesSquare size={17} />,
  docs: <FileText size={17} />,
  changes: <GitBranch size={17} />,
  files: <FolderTree size={17} />,
  worktrees: <GitFork size={17} />,
};

export type RightPanelTab = 'changes' | 'files' | 'worktrees' | 'swarm';

export interface WorkstreamRightNavRequest {
  kind: 'task' | 'doc' | 'agent';
  workstreamId: string | null;
  taskId?: string;
  path?: string;
  heading?: string | null;
  agentId?: string;
  nonce: number;
}

/** Closable right-panel detail tabs opened next to the Workstream / Swarm main tab. */
type RightDetailTab =
  | { kind: 'swarm-member'; key: string; swarmId: string; memberId: string }
  | { kind: 'workstream-agent'; key: string; workstreamId: string; agentId: string; fallbackHandle?: string }
  | { kind: 'task'; key: string; workstreamId: string; taskId: string };

type ResolvedDetailTab =
  | {
      kind: 'swarm-member';
      tab: Extract<RightDetailTab, { kind: 'swarm-member' }>;
      label: string;
      title: string;
      icon: 'agent';
      detail: SwarmDetail;
      member: SwarmMemberView;
    }
  | {
      kind: 'workstream-agent';
      tab: Extract<RightDetailTab, { kind: 'workstream-agent' }>;
      label: string;
      title: string;
      icon: 'agent';
      agent: WorkstreamAgentView | null;
      readOnly: boolean;
    }
  | {
      kind: 'task';
      tab: Extract<RightDetailTab, { kind: 'task' }>;
      label: string;
      title: string;
      icon: 'task';
      task: WorkstreamTask | null;
    };

export const RIGHT_PANEL_MIN_WIDTH = 260;
export const RIGHT_PANEL_MAX_WIDTH = 1100;
const STATUS_POLL_MS = 10_000;

export function clampRightPanelWidth(width: number): number {
  const viewportMax = typeof window === 'undefined' ? RIGHT_PANEL_MAX_WIDTH : window.innerWidth - 380;
  return Math.round(
    Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(width, RIGHT_PANEL_MAX_WIDTH, Math.max(RIGHT_PANEL_MIN_WIDTH, viewportMax))),
  );
}

export function useGitStatus(cwd: string | undefined) {
  const [state, setState] = useState<{ cwd: string | undefined; status: GitStatusResult | null }>({ cwd, status: null });
  // A status read for another directory is never shown under the current one (not even for one render).
  const status = state.cwd === cwd ? state.status : null;
  const statusRef = useRef<{ cwd: string | undefined; status: GitStatusResult | null }>(state);
  statusRef.current = state;
  const setStatus = useCallback((next: GitStatusResult | null) => setState({ cwd, status: next }), [cwd]);
  const [loading, setLoading] = useState(false);
  const [token, setToken] = useState(0);
  const seq = useRef(0);

  /**
   * `silent` (background poll / window focus) shows no loading state, and an unchanged result keeps
   * the previous status object and refresh token so open diffs and selections are not reloaded.
   */
  const refresh = useCallback(async (options?: { silent?: boolean }) => {
    const silent = options?.silent === true;
    const api = window.vibeMeet.git;
    const id = ++seq.current;
    if (!cwd) {
      setStatus(null);
      return;
    }
    if (!api) {
      setStatus({ ok: false, error: 'Git 接口不可用' });
      return;
    }
    if (!silent) setLoading(true);
    let next: GitStatusResult;
    try {
      next = await api.status({ cwd });
    } catch (error) {
      next = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (id !== seq.current) return;
    const previous = statusRef.current.cwd === cwd ? statusRef.current.status : null;
    setLoading(false);
    if (silent && isGitStatusEqual(previous, next)) return;
    setStatus(next);
    setToken((value) => value + 1);
  }, [cwd, setStatus]);

  useEffect(() => {
    setStatus(null);
    void refresh();
  }, [refresh, setStatus]);

  return { status, loading, token, refresh };
}
export function WorkspaceRightPanel({
  resources,
  swarmRequest,
  onConsumeSwarmRequest,
  workstreamNavRequest,
  onConsumeWorkstreamNavRequest,
  activeSessionId,
  projectRoot,
  cwd,
  tab,
  onTabChange,
  width,
  onWidthChange,
  commandSignal,
  onNotify,
  onClose,
  worktreeActions,
  agentTargets,
  onAgentPromptSent,
  onOpenPreviewInStage,
}: {
  resources?: import("react").ReactNode;
  /** Opens the Swarm tab on a Swarm (and optionally one member's session); `nonce` repeats a request. */
  swarmRequest?: { swarmId?: string; memberId?: string; nonce: number };
  onConsumeSwarmRequest?: (nonce: number) => void;
  /** Opens a Workstream task detail tab, document anchor, or agent session tab directly in the right panel. */
  workstreamNavRequest?: WorkstreamRightNavRequest | null;
  onConsumeWorkstreamNavRequest?: (nonce: number) => void;
  /** The conversation in the middle column, so Swarm shows the Swarm it coordinates. */
  activeSessionId?: string;
  cwd: string | undefined;
  projectRoot?: string;
  tab: RightPanelTab;
  onTabChange: (tab: RightPanelTab) => void;
  width: number;
  onWidthChange: (width: number, persist: boolean) => void;
  /** Changes whenever a shell command finishes in the active pane. */
  commandSignal: string;
  onNotify: (message: string) => void;
  onClose: () => void;
  worktreeActions: WorktreeHostActions;
  /** Terminal panes in the current project that can receive file/diff context. */
  agentTargets: readonly AgentPromptTarget[];
  onAgentPromptSent: (target: AgentPromptTarget, delivery: AgentPromptDelivery) => void;
  /** Opens the current preview as a main-stage tab owned by the current project. */
  onOpenPreviewInStage?: (preview: StagePreview) => void;
}) {
  const { status, loading, token, refresh } = useGitStatus(cwd);
  // An explicit worktree picked by a Workstream shortcut; it replaces the terminal cwd in the Git tabs only.
  const [gitTarget, setGitTarget] = useState<GitViewTarget | null>(null);
  const {
    status: targetStatus, loading: targetLoading, token: targetToken, refresh: refreshTarget,
  } = useGitStatus(gitTarget?.worktreePath || undefined);
  const swarmState = useSyncExternalStore(swarmClient.subscribe, swarmClient.getSnapshot);
  const wsState = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const [detailTabs, setDetailTabs] = useState<RightDetailTab[]>([]);
  const [activeDetailKey, setActiveDetailKey] = useState<string | null>(null);
  const [requestedSwarm, setRequestedSwarm] = useState<string | null>(null);
  const [panelRequest, setPanelRequest] = useState<WorkstreamPanelRequest | null>(null);
  const [swarmSubTab, setSwarmSubTab] = useState<SwarmPanelTab>('overview');
  const [openTools, setOpenTools] = useState<RightPanelToolId[]>(() => loadOpenTools(typeof localStorage === 'undefined' ? null : localStorage));
  const [selectedTask, setSelectedTask] = useState<{ workstreamId: string; taskId: string } | null>(null);
  const panelNonceRef = useRef(0);
  const lastConsumedSwarmNonceRef = useRef<number | null>(null);
  const lastConsumedNavNonceRef = useRef<number | null>(null);
  const onConsumeSwarmRequestRef = useRef(onConsumeSwarmRequest);
  onConsumeSwarmRequestRef.current = onConsumeSwarmRequest;
  const onConsumeNavRequestRef = useRef(onConsumeWorkstreamNavRequest);
  onConsumeNavRequestRef.current = onConsumeWorkstreamNavRequest;
  const wideRestore = useRef<number | null>(null);
  const [fsSignal, setFsSignal] = useState(0);
  const [preview, setPreview] = useState<PanelPreviewTarget | null>(null);
  const [previewMax, setPreviewMax] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const splitRef = useRef(readPreviewSplit(typeof localStorage === 'undefined' ? null : localStorage));
  const [splitNow, setSplitNow] = useState(splitRef.current);
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);

  const gitRoot = status?.ok && status.isGitRepo ? status.rootPath : null;
  const isRepo = Boolean(gitRoot);
  const filesRoot = gitRoot ?? cwd ?? null;
  const targetMode = gitTarget !== null && (tab === 'changes' || tab === 'worktrees');
  const targetGitRoot = targetStatus?.ok && targetStatus.isGitRepo ? targetStatus.rootPath : null;
  const gitView = resolveGitView({
    tab: tab === 'worktrees' ? 'worktrees' : 'changes',
    target: targetMode ? gitTarget : null,
    terminalCwd: cwd,
    targetStatus,
  });
  // Preview roots follow the Git view: a target worktree never previews files of the terminal's repository.
  const previewFilesRoot = targetMode ? targetGitRoot : filesRoot;
  const previewGitRoot = targetMode ? targetGitRoot : (gitRoot ?? filesRoot);
  const previewToken = targetMode ? targetToken : token;
  const workstreamsEnabled = wsState.available;

  const scheduleRefresh = useCallback(
    (includeFs: boolean, silent = false) => {
      if (debounce.current) clearTimeout(debounce.current);
      debounce.current = setTimeout(() => {
        debounce.current = null;
        void refresh({ silent });
        void refreshTarget({ silent });
        if (includeFs) setFsSignal((value) => value + 1);
      }, 250);
    },
    [refresh, refreshTarget],
  );

  useEffect(
    () => () => {
      if (debounce.current) clearTimeout(debounce.current);
    },
    [],
  );

  // Stage preview tabs refresh with the panel through the status tokens: a deliberate refresh
  // (button, finished command, worktree change) always moves them, while a silent focus / poll read
  // only does when the status changed, so Alt-Tab never refetches an unchanged diff. `fsSignal` is
  // left out on purpose: focus bumps it unconditionally.
  const firstTokens = useRef(true);
  useEffect(() => {
    if (firstTokens.current) {
      firstTokens.current = false;
      return;
    }
    previewRefreshSignal.bump();
  }, [token, targetToken]);

  const firstCommandSignal = useRef(true);
  useEffect(() => {
    if (firstCommandSignal.current) {
      firstCommandSignal.current = false;
      return;
    }
    scheduleRefresh(true);
  }, [commandSignal, scheduleRefresh]);

  useEffect(() => {
    const onFocus = () => {
      scheduleRefresh(true, true);
      if (tab === 'swarm') {
        void swarmClient.refreshList();
        if (workstreamsEnabled) void workstreamClient.refresh();
      }
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') onFocus();
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible' && document.hasFocus() && tab !== 'swarm') {
        void refresh({ silent: true });
        void refreshTarget({ silent: true });
      }
    }, STATUS_POLL_MS);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [refresh, refreshTarget, scheduleRefresh, tab, workstreamsEnabled]);

  useEffect(() => {
    setPreview(null);
    setPreviewMax(false);
  }, [filesRoot, gitTarget?.worktreePath]);

  // A temporary target ends when the person switches the terminal directory or leaves the Git tabs.
  useEffect(() => {
    setGitTarget(null);
  }, [cwd]);
  const previousTab = useRef(tab);
  useEffect(() => {
    const before = previousTab.current;
    previousTab.current = tab;
    if (before !== tab && tab !== 'changes' && tab !== 'worktrees') setGitTarget(null);
  }, [tab]);

  useEffect(() => {
    if (!isRepo && !gitTarget && (tab === 'changes' || tab === 'worktrees') && status?.ok) onTabChange('files');
  }, [isRepo, status?.ok, gitTarget]);

  const decorations = useMemo(
    () => (status?.ok && status.isGitRepo ? buildTreeDecorations(status.entries) : null),
    [status],
  );

  const changeCount = status?.ok ? status.entries.length : 0;

  // Badge on the Workstream / Swarm top tab: a scoping Swarm waits for the person's blueprint approval.
  const swarmAttention = swarmState.swarms.filter((s) => s.phase === 'scoping').length;
  const swarmRunning = swarmState.swarms.filter((s) => s.phase !== 'completed' && s.activeCount > 0).length;
  const wsAttention = useMemo(() => {
    if (!workstreamsEnabled || !wsState.snapshot) return 0;
    const taskAttention = overviewAttentionBadgeCount(wsState.snapshot.tasks, wsState.snapshot.agents);
    const openAsks = wsState.snapshot.askUserQueue.filter((q) => q.status === 'pending').length;
    return taskAttention + openAsks;
  }, [workstreamsEnabled, wsState.snapshot]);
  const wsRunning = useMemo(() => {
    if (!workstreamsEnabled || !wsState.snapshot) return 0;
    return wsState.snapshot.agents.filter((a) => !a.archived && a.role !== 'orchestrator' && a.status === 'running').length;
  }, [workstreamsEnabled, wsState.snapshot]);
  const workflowBadgeWarn = workstreamsEnabled ? wsAttention > 0 : swarmAttention > 0;
  const workflowBadge = workstreamsEnabled
    ? (wsAttention > 0 ? wsAttention : wsRunning)
    : (swarmAttention > 0 ? swarmAttention : swarmRunning);

  const openSwarmMember = useCallback((swarmId: string, memberId: string) => {
    const taskId = swarmClient.getSnapshot().details[swarmId]?.members.find(member => member.id === memberId)?.remoteTaskId;
    if (taskId) {
      void openRemoteMember(taskId, onNotify);
      return;
    }
    const key = `swm:${memberId}`;
    setDetailTabs((tabs) => (tabs.some((t) => t.key === key) ? tabs : [...tabs, { kind: 'swarm-member', key, swarmId, memberId }]));
    setActiveDetailKey(key);
  }, [onNotify]);

  const openWorkstreamAgentTab = useCallback((workstreamId: string, agent: WorkstreamAgentView) => {
    if (agent.remoteTaskId) {
      void openRemoteMember(agent.remoteTaskId, onNotify);
      return;
    }
    if (agent.role === 'swarm-member' && agent.swarmSessionId && agent.swarmMemberId) {
      openSwarmMember(agent.swarmSessionId, agent.swarmMemberId);
      return;
    }
    const key = `wsa:${workstreamId}:${agent.id}`;
    setDetailTabs((tabs) =>
      tabs.some((t) => t.key === key)
        ? tabs
        : [...tabs, { kind: 'workstream-agent', key, workstreamId, agentId: agent.id, fallbackHandle: agent.handle }],
    );
    setActiveDetailKey(key);
  }, [onNotify, openSwarmMember]);

  const openTaskTab = useCallback((workstreamId: string, taskId: string) => {
    const key = `task:${workstreamId}:${taskId}`;
    setSelectedTask({ workstreamId, taskId });
    setDetailTabs((tabs) =>
      tabs.some((t) => t.key === key)
        ? tabs
        : [...tabs, { kind: 'task', key, workstreamId, taskId }],
    );
    setActiveDetailKey(key);
  }, []);

  const openDocInPanel = useCallback((workstreamId: string | null, path: string, heading: string | null) => {
    if (workstreamId && workstreamClient.getSnapshot().snapshot?.activeWorkstreamId !== workstreamId) {
      void workstreamClient.setActive(workstreamId);
    }
    setActiveDetailKey(null);
    setSwarmSubTab('docs');
    panelNonceRef.current += 1;
    setPanelRequest({ workstreamId, tab: 'docs', docPath: path, docHeading: heading, nonce: panelNonceRef.current });
    onTabChange('swarm');
  }, [onTabChange]);

  const openGitTarget = useCallback((target: GitViewTarget) => {
    setGitTarget(target);
    setActiveDetailKey(null);
    onTabChange(target.tab);
  }, [onTabChange]);

  const handleConsumePanelRequest = useCallback((nonce: number) => {
    setPanelRequest((current) => (current?.nonce === nonce ? null : current));
  }, []);

  const closeDetailTab = (key: string) => {
    setDetailTabs((tabs) => tabs.filter((t) => t.key !== key));
    setActiveDetailKey((current) => (current === key ? null : current));
  };

  // Keep open Swarm member tabs live even when the Swarm panel itself is hidden.
  const watchedSwarmKey = [
    ...new Set(detailTabs.filter((t): t is Extract<RightDetailTab, { kind: 'swarm-member' }> => t.kind === 'swarm-member').map((t) => t.swarmId)),
  ].sort().join(',');
  useEffect(() => {
    const offs = watchedSwarmKey ? watchedSwarmKey.split(',').map((id) => swarmClient.watch(id)) : [];
    return () => offs.forEach((off) => off());
  }, [watchedSwarmKey]);

  // Keep open Workstream task / agent tabs live on their exact source Workstream.
  const watchedWsKey = [
    ...new Set(
      detailTabs
        .filter((t): t is Extract<RightDetailTab, { kind: 'workstream-agent' | 'task' }> => t.kind !== 'swarm-member')
        .map((t) => t.workstreamId),
    ),
  ].sort().join(',');
  useEffect(() => {
    const offs = watchedWsKey ? watchedWsKey.split(',').map((id) => workstreamClient.watchSpace(id)) : [];
    return () => offs.forEach((off) => off());
  }, [watchedWsKey]);

  useEffect(() => {
    if (!swarmRequest) return;
    if (lastConsumedSwarmNonceRef.current === swarmRequest.nonce) return;
    lastConsumedSwarmNonceRef.current = swarmRequest.nonce;
    setRequestedSwarm(swarmRequest.swarmId ?? null);
    const snapshot = workstreamClient.getSnapshot().snapshot;
    const workstream = snapshot?.workstreams.find(ws =>
      swarmRequest.swarmId && ws.swarmSessionIds.includes(swarmRequest.swarmId));
    if (workstream && !swarmRequest.memberId) {
      if (workstream.id !== snapshot?.activeWorkstreamId) {
        void workstreamClient.setActive(workstream.id);
      }
      setSwarmSubTab('board');
    }
    if (swarmRequest.swarmId && swarmRequest.memberId) openSwarmMember(swarmRequest.swarmId, swarmRequest.memberId);
    else setActiveDetailKey(null);
    onConsumeSwarmRequestRef.current?.(swarmRequest.nonce);
  }, [swarmRequest?.nonce, openSwarmMember]);

  useEffect(() => {
    if (!workstreamNavRequest) return;
    if (lastConsumedNavNonceRef.current === workstreamNavRequest.nonce) return;
    setRequestedSwarm(null);
    lastConsumedNavNonceRef.current = workstreamNavRequest.nonce;
    onConsumeNavRequestRef.current?.(workstreamNavRequest.nonce);
    const snap = workstreamClient.getSnapshot().snapshot;
    const targetWorkstreamId = workstreamNavRequest.workstreamId ?? snap?.activeWorkstreamId ?? null;
    if (workstreamNavRequest.workstreamId && snap?.activeWorkstreamId !== workstreamNavRequest.workstreamId) {
      void workstreamClient.setActive(workstreamNavRequest.workstreamId);
    }
    if (workstreamNavRequest.kind === 'task' && workstreamNavRequest.taskId && targetWorkstreamId) {
      openTaskTab(targetWorkstreamId, workstreamNavRequest.taskId);
      return;
    }
    if (workstreamNavRequest.kind === 'doc' && workstreamNavRequest.path) {
      setActiveDetailKey(null);
      setSwarmSubTab('docs');
      panelNonceRef.current += 1;
      setPanelRequest({
        workstreamId: targetWorkstreamId,
        tab: 'docs',
        docPath: workstreamNavRequest.path,
        docHeading: workstreamNavRequest.heading ?? null,
        nonce: panelNonceRef.current,
      });
      return;
    }
    if (workstreamNavRequest.kind === 'agent' && workstreamNavRequest.agentId && targetWorkstreamId) {
      const space = workstreamClient.spaceSnapshot(targetWorkstreamId);
      const found = space?.agents.find((a) => a.id === workstreamNavRequest.agentId);
      if (found) {
        openWorkstreamAgentTab(targetWorkstreamId, found);
      } else {
        const key = `wsa:${targetWorkstreamId}:${workstreamNavRequest.agentId}`;
        setDetailTabs((tabs) =>
          tabs.some((t) => t.key === key)
            ? tabs
            : [...tabs, { kind: 'workstream-agent', key, workstreamId: targetWorkstreamId, agentId: workstreamNavRequest.agentId! }],
        );
        setActiveDetailKey(key);
      }
    }
  }, [workstreamNavRequest?.nonce, openTaskTab, openWorkstreamAgentTab]);

  // If an agent tab opened before its Workstream snapshot loaded turns out to be a nested Swarm member,
  // upgrade it to a Swarm member tab so live timeline patches and board replies route through Swarm.
  useEffect(() => {
    const replacements = new Map<string, Extract<RightDetailTab, { kind: 'swarm-member' }>>();
    for (const t of detailTabs) {
      if (t.kind !== 'workstream-agent') continue;
      const agent = workstreamClient.spaceSnapshot(t.workstreamId)?.agents.find((a) => a.id === t.agentId);
      if (agent?.role === 'swarm-member' && agent.swarmSessionId && agent.swarmMemberId) {
        replacements.set(t.key, {
          kind: 'swarm-member',
          key: `swm:${agent.swarmMemberId}`,
          swarmId: agent.swarmSessionId,
          memberId: agent.swarmMemberId,
        });
      }
    }
    if (replacements.size === 0) return;
    setDetailTabs((tabs) => {
      const seen = new Set<string>();
      const next: RightDetailTab[] = [];
      for (const t of tabs) {
        const mapped = replacements.get(t.key) ?? t;
        if (seen.has(mapped.key)) continue;
        seen.add(mapped.key);
        next.push(mapped);
      }
      return next;
    });
    setActiveDetailKey((current) => (current && replacements.has(current) ? replacements.get(current)!.key : current));
  }, [detailTabs, wsState]);

  // Resolve renderable metadata for every open detail tab.
  const resolvedDetailTabs: ResolvedDetailTab[] = detailTabs.flatMap((t): ResolvedDetailTab[] => {
    if (t.kind === 'swarm-member') {
      const detail = swarmState.details[t.swarmId];
      const member = detail?.members.find((m) => m.id === t.memberId);
      if (!detail || !member) return [];
      return [{ kind: 'swarm-member', tab: t, label: `@${member.name}`, title: `Swarm Worker (@${member.name})`, icon: 'agent', detail, member }];
    }
    if (t.kind === 'workstream-agent') {
      const space = workstreamClient.spaceSnapshot(t.workstreamId);
      const agent = space?.agents.find((a) => a.id === t.agentId) ?? null;
      const handle = agent?.handle ?? t.fallbackHandle ?? t.agentId.slice(0, 8);
      return [{
        kind: 'workstream-agent',
        tab: t,
        label: `@${handle}`,
        title: agent ? `${agent.title} (@${agent.handle})` : `Agent (@${handle})`,
        icon: 'agent',
        agent,
        readOnly: Boolean(space?.readOnly),
      }];
    }
    const space = workstreamClient.spaceSnapshot(t.workstreamId);
    const task = space?.tasks.find((item) => item.id === t.taskId) ?? null;
    return [{
      kind: 'task',
      tab: t,
      label: t.taskId,
      title: task ? `${t.taskId} · ${task.title}` : t.taskId,
      icon: 'task',
      task,
    }];
  });

  const shownDetail = tab === 'swarm' && activeDetailKey
    ? resolvedDetailTabs.find((entry) => entry.tab.key === activeDetailKey) ?? null
    : null;

  // Workstream mode: one strip of tool tabs (pinned Agents / Tasks / Graph plus tools opened from [+]).
  const activeTool: RightPanelToolId | null = workstreamsEnabled && !shownDetail ? toolForView(tab, swarmSubTab) : null;
  // Workstreams open on Agents (Factory default) unless something already navigated to another view.
  const workstreamDefaultApplied = useRef(false);
  useEffect(() => {
    if (!workstreamsEnabled || workstreamDefaultApplied.current) return;
    workstreamDefaultApplied.current = true;
    setSwarmSubTab((sub) => (sub === 'overview' ? 'members' : sub));
  }, [workstreamsEnabled]);
  useEffect(() => {
    if (!workstreamsEnabled) return;
    const shown = toolForView(tab, swarmSubTab);
    setOpenTools((prev) => (prev.includes(shown) ? prev : openTool(prev, shown)));
  }, [workstreamsEnabled, tab, swarmSubTab]);
  useEffect(() => {
    saveOpenTools(typeof localStorage === 'undefined' ? null : localStorage, openTools);
  }, [openTools]);

  const selectTool = (id: RightPanelToolId) => {
    if (requestedSwarm && !wsState.snapshot?.workstreams.some(ws => ws.swarmSessionIds.includes(requestedSwarm))) {
      setRequestedSwarm(null);
    }
    setOpenTools((prev) => openTool(prev, id));
    setActiveDetailKey(null);
    const { view, sub } = viewForTool(id);
    if (sub) setSwarmSubTab(sub);
    onTabChange(view);
  };
  const closeToolTab = (id: RightPanelToolId) => {
    // While a detail tab is shown, the tool underneath it still decides where closing falls back to.
    const next = closeTool(openTools, id, toolForView(tab, swarmSubTab));
    setOpenTools(next.open);
    if (!next.active) return;
    if (!shownDetail) {
      selectTool(next.active);
      return;
    }
    const { view, sub } = viewForTool(next.active);
    if (sub) setSwarmSubTab(sub);
    if (view !== tab) onTabChange(view);
  };

  const wsAgentCounts = useMemo(() => {
    const agents = workstreamsEnabled ? wsState.snapshot?.agents ?? [] : [];
    const live = agents.filter((a) => !a.archived && a.role !== 'orchestrator');
    return { waiting: live.filter(isAgentWaitingOnYou).length, running: live.filter((a) => a.status === 'running').length };
  }, [workstreamsEnabled, wsState.snapshot]);
  const openTaskCount = workstreamsEnabled
    ? (wsState.snapshot?.tasks ?? []).filter((t) => t.status !== 'done' && t.status !== 'canceled').length
    : 0;
  const toolBadges: Partial<Record<RightPanelToolId, { count: number; warn?: boolean; live?: boolean }>> = {
    agents: wsAgentCounts.waiting > 0
      ? { count: wsAgentCounts.waiting, warn: true }
      : { count: wsAgentCounts.running, live: true },
    tasks: { count: openTaskCount, warn: wsAttention > 0 },
    changes: { count: changeCount },
  };
  const activeWorkstream = workstreamsEnabled
    ? wsState.snapshot?.workstreams.find((w) => w.id === wsState.snapshot?.activeWorkstreamId) ?? null
    : null;
  const toolTitles: Partial<Record<RightPanelToolId, string>> = {
    agents: wsAgentCounts.waiting > 0 ? `Agents · ${wsAgentCounts.waiting} waiting on you` : `Agents · ${wsAgentCounts.running} running`,
    tasks: activeWorkstream
      ? `Tasks · ${activeWorkstream.title}${activeWorkstream.goal ? `\n${activeWorkstream.goal}` : ''}${wsAttention > 0 ? `\n${wsAttention} need your attention` : ''}`
      : 'Tasks',
  };
  const wide = width >= Math.min(RIGHT_PANEL_MAX_WIDTH, clampRightPanelWidth(RIGHT_PANEL_MAX_WIDTH)) - 4;
  const toggleWide = () => {
    if (wide) {
      onWidthChange(clampRightPanelWidth(wideRestore.current ?? 360), true);
      wideRestore.current = null;
    } else {
      wideRestore.current = width;
      onWidthChange(clampRightPanelWidth(RIGHT_PANEL_MAX_WIDTH), true);
    }
  };

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    let latest = startWidth;
    const onMove = (move: PointerEvent) => {
      latest = clampRightPanelWidth(startWidth + (startX - move.clientX));
      onWidthChange(latest, false);
    };
    const onUp = () => {
      target.removeEventListener('pointermove', onMove);
      target.removeEventListener('pointerup', onUp);
      target.removeEventListener('pointercancel', onUp);
      onWidthChange(latest, true);
    };
    target.addEventListener('pointermove', onMove);
    target.addEventListener('pointerup', onUp);
    target.addEventListener('pointercancel', onUp);
  };

  // List / preview split: dragging writes a CSS variable once per frame (no React re-render while
  // dragging); the share is persisted on release and double-click restores the default.
  const applySplit = (ratio: number) => {
    splitRef.current = ratio;
    bodyRef.current?.style.setProperty('--wrp-split', String(ratio));
  };
  const commitSplit = (ratio: number) => {
    const next = writePreviewSplit(typeof localStorage === 'undefined' ? null : localStorage, ratio);
    applySplit(next);
    setSplitNow(next);
  };
  const splitHeight = () => {
    const body = bodyRef.current;
    const handle = body?.querySelector<HTMLElement>('.wrp-split-handle');
    return body ? body.clientHeight - (handle?.offsetHeight ?? 0) : 0;
  };
  const startSplitDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or already-released pointers cannot be captured; the drag still follows moves on the handle.
    }
    const startY = event.clientY;
    const startRatio = splitRef.current;
    const total = splitHeight();
    let frame = 0;
    let latest = startRatio;
    handle.dataset.dragging = 'true';
    const onMove = (move: PointerEvent) => {
      latest = splitFromDrag(startRatio, startY, move.clientY, total);
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        applySplit(latest);
      });
    };
    const onUp = () => {
      if (frame) cancelAnimationFrame(frame);
      delete handle.dataset.dragging;
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      commitSplit(latest);
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  };
  const onSplitKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.key === 'ArrowUp' ? -0.04 : event.key === 'ArrowDown' ? 0.04 : 0;
    if (event.key === 'Home' || event.key === 'End' || step) {
      event.preventDefault();
      const total = splitHeight();
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? 1 : splitRef.current + step;
      commitSplit(clampPreviewSplit(next, total));
    }
  };

  const openFilePreview = (relativePath: string) => {
    if (previewFilesRoot) setPreview({ kind: 'file', rootPath: previewFilesRoot, relativePath });
  };

  const selectedKey = previewKey(preview);
  const showPreview = tab !== 'swarm' && Boolean(preview && previewFilesRoot);
  const previewRoot = preview?.kind === 'file' ? preview.rootPath : (previewGitRoot ?? previewFilesRoot ?? '');

  const legacyTabs: Array<{
    id: RightPanelTab;
    label: string;
    icon: ReactElement;
    badge?: number;
    badgeWarn?: boolean;
    disabled?: boolean;
  }> = [
    { id: 'changes', label: 'Changes', icon: <GitBranch size={14} />, badge: changeCount || undefined, disabled: !isRepo && !gitTarget },
    { id: 'files', label: 'Files', icon: <FolderTree size={14} /> },
    { id: 'worktrees', label: 'Worktrees', icon: <GitFork size={14} />, disabled: !isRepo && !gitTarget },
    {
      id: 'swarm',
      label: 'Swarm',
      icon: <Network size={14} />,
      badge: workflowBadge || undefined,
      badgeWarn: workflowBadgeWarn,
    },
  ];
  const showRefresh = tab !== 'swarm' || !workstreamsEnabled;
  let body: ReactElement;
  if (tab === 'swarm') {
    if (shownDetail?.kind === 'swarm-member') {
      body = (
        <SwarmMemberSessionView
          key={shownDetail.tab.key}
          detail={shownDetail.detail}
          member={shownDetail.member}
          onNotify={onNotify}
          onBackToSwarm={() => setActiveDetailKey(null)}
        />
      );
    } else if (shownDetail?.kind === 'workstream-agent') {
      const wsTab = shownDetail.tab;
      body = shownDetail.agent ? (
        <SwarmMemberSessionView
          key={wsTab.key}
          workstreamAgent={{
            workstreamId: wsTab.workstreamId,
            agent: shownDetail.agent,
            readOnly: shownDetail.readOnly,
          }}
          onNotify={onNotify}
          onBackToSwarm={() => setActiveDetailKey(null)}
          onOpenTask={(taskId) => openTaskTab(wsTab.workstreamId, taskId)}
        />
      ) : (
        <div className="swarm-panel">
          <div className="swarm-empty">正在加载 Agent 会话…</div>
        </div>
      );
    } else if (shownDetail?.kind === 'task') {
      const taskTab = shownDetail.tab;
      body = (
        <WorkstreamTaskDetailTab
          key={taskTab.key}
          workstreamId={taskTab.workstreamId}
          taskId={taskTab.taskId}
          onOpenAgent={openWorkstreamAgentTab}
          onOpenDoc={(wsId, path, heading) => openDocInPanel(wsId, path, heading)}
          onOpenSwarm={(swarmId) => {
            if (workstreamClient.getSnapshot().snapshot?.activeWorkstreamId !== taskTab.workstreamId) {
              void workstreamClient.setActive(taskTab.workstreamId);
            }
            setRequestedSwarm(swarmId);
            setActiveDetailKey(null);
            onTabChange('swarm');
          }}
          onOpenGitTarget={openGitTarget}
          onBackToWorkstream={() => setActiveDetailKey(null)}
          onClose={() => closeDetailTab(taskTab.key)}
          onNotify={onNotify}
        />
      );
    } else {
      const activeWsId = wsState.snapshot?.activeWorkstreamId ?? null;
      const scopedSelectedTaskId = selectedTask && activeWsId && selectedTask.workstreamId === activeWsId ? selectedTask.taskId : null;
      body = (
        <SwarmPanel
          cwd={cwd}
          activeSessionId={activeSessionId}
          requestedSwarmId={requestedSwarm}
          onBackToWorkstreams={() => setRequestedSwarm(null)}
          activeTab={swarmSubTab}
          onActiveTabChange={setSwarmSubTab}
          workstreamRequest={panelRequest}
          onConsumeWorkstreamRequest={handleConsumePanelRequest}
          selectedTaskId={scopedSelectedTaskId}
          onSelectTask={(taskId) => {
            if (activeWsId) setSelectedTask({ workstreamId: activeWsId, taskId });
          }}
          onOpenMember={openSwarmMember}
          onOpenTask={openTaskTab}
          onOpenWorkstreamAgent={openWorkstreamAgentTab}
          onOpenGitTarget={openGitTarget}
          onNotify={onNotify}
        />
      );
    }
  } else if (targetMode && gitTarget && gitView.source === 'target') {
    let inner: ReactElement;
    if (gitView.state === 'unavailable') {
      inner = (
        <div className="wrp-empty" role="alert">
          <GitFork size={22} />
          <p>无法显示该工作树</p>
          <small>{gitView.reason}</small>
          <small className="wrp-git-target-path">{gitTarget.worktreePath || '（无路径）'}</small>
        </div>
      );
    } else if (gitView.state === 'loading') {
      inner = <div className="wrp-hint">正在读取 {gitTarget.worktreePath} 的 Git 状态…</div>;
    } else if (tab === 'changes') {
      inner = (
        <GitChangesPanel
          cwd={gitView.cwd}
          status={targetStatus}
          refresh={async () => {
            await refreshTarget();
            setFsSignal((value) => value + 1);
          }}
          onNotify={onNotify}
          selectedKey={selectedKey}
          onPreview={setPreview}
          onOpenFile={openFilePreview}
        />
      );
    } else {
      inner = (
        <GitWorktreesPanel
          cwd={gitView.cwd}
          rootPath={gitView.cwd}
          currentPath={gitTarget.worktreePath}
          refreshSignal={fsSignal}
          onNotify={onNotify}
          onChanged={() => scheduleRefresh(true)}
          actions={worktreeActions}
        />
      );
    }
    body = (
      <div className="wrp-git-target-view">
        <div className="wrp-git-target" role="status">
          <span className="wrp-git-target-label" title={gitTarget.worktreePath}>
            正在查看 {gitViewTargetLabel(gitTarget)}
            {gitTarget.taskId ? ` · ${gitTarget.taskId}` : ''}
          </span>
          <button type="button" className="wrp-git-target-back" onClick={() => setGitTarget(null)}>返回当前目录</button>
        </div>
        {inner}
      </div>
    );
  } else if (!cwd || !filesRoot) {
    body = (
      <div className="wrp-empty">
        <FolderTree size={22} />
        <p>尚未选择项目目录</p>
        <small>在左侧添加或选择一个项目目录。</small>
      </div>
    );
  } else if (tab === 'changes') {
    body = (
      <GitChangesPanel
        cwd={cwd}
        status={status}
        refresh={async () => {
          await refresh();
          setFsSignal((value) => value + 1);
        }}
        onNotify={onNotify}
        selectedKey={selectedKey}
        onPreview={setPreview}
        onOpenFile={openFilePreview}
      />
    );
  } else if (tab === 'files') {
    body = (
      <WorkspaceFilesPanel
        rootPath={filesRoot}
        decorations={decorations}
        selectedKey={selectedKey}
        refreshSignal={fsSignal}
        onPreview={setPreview}
      />
    );
  } else if (gitRoot) {
    body = (
      <GitWorktreesPanel
        cwd={cwd}
        rootPath={gitRoot}
        currentPath={cwd}
        refreshSignal={fsSignal}
        onNotify={onNotify}
        onChanged={() => scheduleRefresh(true)}
        actions={worktreeActions}
      />
    );
  } else {
    body = (
      <div className="wrp-empty">
        <GitFork size={22} />
        <p>当前目录不是 Git 仓库</p>
      </div>
    );
  }

  return (
    <aside className="workspace-right-panel" aria-label="Git、文件与工作流面板">
      <div
        className="wrp-resize-handle"
        role="separator"
        aria-orientation="vertical"
        aria-label="调整面板宽度"
        onPointerDown={startResize}
        onDoubleClick={() => onWidthChange(360, true)}
      />
      <header className="wrp-header">
        <div className="wrp-tabs" role="tablist" aria-label="Right panel tabs">
          {workstreamsEnabled
            ? openTools.map((id) => {
                const meta = RIGHT_PANEL_TOOL_META[id];
                const selected = activeTool === id;
                const disabled = (id === 'changes' || id === 'worktrees') && !isRepo && !gitTarget;
                const badge = toolBadges[id];
                const closable = !isPinnedTool(id);
                return (
                  <span key={id} className={`wrp-tab${selected ? ' is-active' : ''}${closable ? ' is-closable' : ''}`}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      disabled={disabled}
                      title={disabled ? 'Not a Git repository' : toolTitles[id] ?? meta.label}
                      onClick={() => selectTool(id)}
                    >
                      {TOOL_ICONS[id]}
                      <span className="wrp-tab-label">{meta.label}</span>
                      {badge && badge.count > 0 && (
                        <span className={`wrp-tab-count${badge.warn ? ' is-warn' : ''}${badge.live ? ' is-live' : ''}`}>
                          {badge.live && <i aria-hidden="true" />}
                          {badge.count > 999 ? '999+' : badge.count}
                        </span>
                      )}
                    </button>
                    {closable && (
                      <button type="button" className="wrp-tab-close" aria-label={`Close ${meta.label}`} title={`Close ${meta.label}`} onClick={() => closeToolTab(id)}>
                        <X size={11} />
                      </button>
                    )}
                  </span>
                );
              })
            : legacyTabs.map((item) => {
                const selected = tab === item.id && !(item.id === 'swarm' && shownDetail);
                return (
                  <span key={item.id} className={`wrp-tab${selected ? ' is-active' : ''}`}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      disabled={item.disabled}
                      title={item.disabled ? 'Not a Git repository' : item.label}
                      onClick={() => {
                        if (item.id === 'swarm') setActiveDetailKey(null);
                        onTabChange(item.id);
                      }}
                    >
                      {item.icon}
                      <span className="wrp-tab-label">{item.label}</span>
                      {item.badge !== undefined && (
                        <span className={`wrp-tab-count${item.badgeWarn ? ' is-warn' : ''}`}>
                          {item.badge > 999 ? '999+' : item.badge}
                        </span>
                      )}
                    </button>
                  </span>
                );
              })}
          {resolvedDetailTabs.map((entry) => {
            const selected = shownDetail?.tab.key === entry.tab.key;
            return (
              <span key={entry.tab.key} className={`wrp-tab is-detail is-closable${selected ? ' is-active' : ''}`}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  title={entry.title}
                  onClick={() => {
                    if (entry.tab.kind === 'task') setSelectedTask({ workstreamId: entry.tab.workstreamId, taskId: entry.tab.taskId });
                    setActiveDetailKey(entry.tab.key);
                    onTabChange('swarm');
                  }}
                >
                  {entry.icon === 'task' ? <ListTodo size={14} /> : <Bot size={14} />}
                  <span className="wrp-tab-label">{entry.label}</span>
                </button>
                <button type="button" className="wrp-tab-close" aria-label={`Close ${entry.label}`} title={`Close ${entry.label}`} onClick={() => closeDetailTab(entry.tab.key)}>
                  <X size={11} />
                </button>
              </span>
            );
          })}
          {workstreamsEnabled && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="wrp-add-tab" aria-label="Open a panel tab" title="Open a panel tab">
                  <Plus size={15} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={6} className="wrp-launcher">
                {launcherItems(openTools, { gitAvailable: isRepo || Boolean(gitTarget) }).map((item) => (
                  <DropdownMenuItem
                    key={item.id}
                    className="wrp-launcher-item"
                    disabled={item.disabled}
                    onSelect={() => selectTool(item.id)}
                  >
                    <span className="wrp-launcher-icon" aria-hidden="true">{LAUNCHER_ICONS[item.id]}</span>
                    <span className="wrp-launcher-text">
                      <strong>{item.label}</strong>
                      <small>{item.disabled ? 'Open a Git repository to use this' : item.description}</small>
                    </span>
                    {item.open && <span className="wrp-launcher-open">OPEN</span>}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
        {showRefresh && (
          <button
            type="button"
            className="wrp-header-btn"
            title="Refresh"
            aria-label="Refresh"
            onClick={() => {
              if (tab === 'swarm') {
                void swarmClient.refreshList();
                if (workstreamsEnabled) void workstreamClient.refresh();
              } else {
                scheduleRefresh(true);
              }
            }}
          >
            <SpinnerFrame spinning={targetMode ? targetLoading : loading}><RefreshCw size={13} /></SpinnerFrame>
          </button>
        )}
        <button
          type="button"
          className="wrp-header-btn"
          title={wide ? 'Restore panel width' : 'Maximize panel'}
          aria-label={wide ? 'Restore panel width' : 'Maximize panel'}
          aria-pressed={wide}
          onClick={toggleWide}
        >
          {wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button type="button" className="wrp-header-btn" title="Close panel (Ctrl+Shift+G)" aria-label="Close panel" onClick={onClose}>
          <PanelRightClose size={15} />
        </button>
      </header>
      <div
        ref={bodyRef}
        className={`wrp-body ${showPreview ? 'has-preview' : ''} ${showPreview && previewMax ? 'is-preview-max' : ''}`}
        style={{ '--wrp-split': String(splitRef.current) } as CSSProperties}
      >
        <div className="wrp-main">{body}</div>
        {showPreview && !previewMax && (
          <div
            className="wrp-split-handle"
            role="separator"
            aria-orientation="horizontal"
            aria-label="调整列表与预览高度（双击恢复默认）"
            aria-valuemin={10}
            aria-valuemax={90}
            aria-valuenow={Math.round(splitNow * 100)}
            tabIndex={0}
            title="拖拽调整高度，双击恢复默认"
            onPointerDown={startSplitDrag}
            onKeyDown={onSplitKey}
            onDoubleClick={() => commitSplit(PREVIEW_SPLIT_DEFAULT)}
          />
        )}
        {showPreview && preview && previewFilesRoot && (
          <div className="wrp-preview-host">
            <PanelPreview
              key={previewKey(preview)}
              target={preview}
              rootPath={previewRoot}
              refreshToken={previewToken}
              agentTargets={agentTargets}
              onAgentPromptSent={onAgentPromptSent}
              {...(onOpenPreviewInStage ? { onOpenInStage: () => onOpenPreviewInStage({ target: preview, rootPath: previewRoot }) } : {})}
              headerExtra={
                <button
                  type="button"
                  title={previewMax ? '还原预览' : '最大化预览'}
                  aria-label={previewMax ? '还原预览' : '最大化预览'}
                  onClick={() => setPreviewMax((value) => !value)}
                >
                  {previewMax ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
                </button>
              }
              onClose={() => {
                setPreview(null);
                setPreviewMax(false);
              }}
            />
          </div>
        )}
      </div>
      {(tab === 'changes' || tab === 'files') && !targetMode && projectRoot && (
        <PrivateRepositoryAction key={projectRoot} cwd={projectRoot} token={token} onNotify={onNotify} onPushed={refresh} />
      )}
      <RemoteTaskList cwd={projectRoot ?? cwd} onNotify={onNotify} />
      {resources}
    </aside>
  );
}
