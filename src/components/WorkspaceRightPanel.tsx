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
  Bot, Brain, ClipboardList, FileText, FolderTree, GitBranch, GitFork, LayoutDashboard, ListTodo, ListTree, Maximize2, MessagesSquare, Minimize2, Network,
  PanelRightClose, Plus, RefreshCw, Settings2, X,
} from 'lucide-react';
import { buildTreeDecorations } from '../lib/git-panel-model';
import { isGitStatusEqual } from '../lib/git-status-equality';
import { gitViewTargetLabel, resolveGitView, type GitViewTarget } from '../lib/git-view-target';
import { swarmClient } from '../lib/swarm-client';
import { gitDeliveryClient, type GitScopeId } from '../lib/git-delivery-client';
import { subscribeDocumentReturn, useDocumentActivity } from '../lib/document-activity';
import { deliveryScopeFor } from '../lib/git-worktrees-outcome-model';
import { useWorkstreamWidgets } from '../lib/widget-client';
import { workstreamClient } from '../lib/workstream-client';
import { isAgentWaitingOnYou, overviewAttentionBadgeCount } from '../lib/workstream-panel-model';
import {
  RIGHT_PANEL_MAX_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  clampRightPanelWidth,
  closeTool,
  isPinnedTool,
  isToolAllowedInMode,
  launcherItems,
  loadOpenTools,
  normalizeOpenTools,
  openTool,
  saveOpenTools,
  toolForView,
  toolMetaForMode,
  viewForTool,
  type RightPanelMode,
  type RightPanelToolId,
} from '../lib/right-panel-tabs-model';
import type { StageAgentTarget } from '../lib/workstream-stage-tabs-model';
import type { GitStatusResult, SwarmMemberView, WorkstreamAgentView, WorkstreamTask } from '../types';
import { GitChangesPanel } from './GitChangesPanel';
import { GitWorktreesPanel, type WorktreeHostActions } from './GitWorktreesPanel';
import { PanelPreview, previewKey, type AgentPromptDelivery, type AgentPromptTarget, type PanelPreviewTarget } from './PanelPreview';
import type { StagePreview } from '../lib/stage-preview';
import type { FilePreviewDetail } from '../lib/session-file-preview';
import { previewRefreshSignal } from '../lib/preview-refresh-signal';
import {
  PREVIEW_BESIDE_LIST_WIDTH, PREVIEW_SPLIT_DEFAULT, clampPreviewSplit, readHiddenLists, readPreviewSplit, splitFromDrag, toggleHiddenList, writePreviewSplit,
} from '../lib/preview-split';
import { SwarmPanel, type SwarmPanelTab, type WorkstreamPanelRequest } from './swarm/SwarmPanel';
import { WorkstreamTaskDetailTab } from './workstream/WorkstreamTaskDetailTab';
import { WorkspaceFilesPanel } from './WorkspaceFilesPanel';
import { MemoryPanel } from './brain/MemoryPanel';
import { useMemoryOverview } from './brain/useMemoryOverview';
import './workspace-right-panel.css';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, SpinnerFrame } from './ui';

const TOOL_ICONS: Record<RightPanelToolId, ReactElement> = {
  agents: <Bot size={14} />,
  tasks: <ClipboardList size={14} />,
  graph: <Network size={14} />,
  board: <MessagesSquare size={14} />,
  docs: <FileText size={14} />,
  widgets: <LayoutDashboard size={14} />,
  memory: <Brain size={14} />,
  changes: <GitBranch size={14} />,
  files: <FolderTree size={14} />,
  worktrees: <GitFork size={14} />,
  settings: <Settings2 size={14} />,
};

const LAUNCHER_ICONS: Record<RightPanelToolId, ReactElement> = {
  agents: <Bot size={17} />,
  tasks: <ClipboardList size={17} />,
  graph: <Network size={17} />,
  board: <MessagesSquare size={17} />,
  docs: <FileText size={17} />,
  widgets: <LayoutDashboard size={17} />,
  memory: <Brain size={17} />,
  changes: <GitBranch size={17} />,
  files: <FolderTree size={17} />,
  worktrees: <GitFork size={17} />,
  settings: <Settings2 size={17} />,
};

export type RightPanelTab = 'changes' | 'files' | 'worktrees' | 'memory' | 'swarm';

/** Opens the memory tool, optionally on one entry or queue; `nonce` repeats a request. */
export interface BrainPanelRequest { tab?: 'facts' | 'history'; scope?: import('../types').MemoryScope; review?: true; salvage?: true; nonce: number }

/** Previews a file named in a conversation; `nonce` repeats a request. */
export interface FilePreviewRequest extends FilePreviewDetail { nonce: number }

export interface WorkstreamRightNavRequest {
  kind: 'task' | 'doc' | 'agent' | 'settings';
  workstreamId: string | null;
  taskId?: string;
  path?: string;
  heading?: string | null;
  agentId?: string;
  nonce: number;
}

/**
 * Closable right-panel detail tabs opened next to the Workstream / Swarm main tab. Only task details
 * live here; sub-agents (Workstream agents, Swarm members) open as center-stage tabs instead.
 */
type RightDetailTab = { kind: 'task'; key: string; workstreamId: string; taskId: string };

interface ResolvedDetailTab {
  kind: 'task';
  tab: RightDetailTab;
  label: string;
  title: string;
  task: WorkstreamTask | null;
}

export { RIGHT_PANEL_MIN_WIDTH, RIGHT_PANEL_MAX_WIDTH, clampRightPanelWidth };
const STATUS_POLL_MS = 10_000;

const samePath = (a: string, b: string | null) => {
  const fold = (value: string) => value.replace(/[\\/]+/g, '/').replace(/\/$/, '');
  const [x, y] = [fold(a), fold(b ?? '')];
  return /^[a-z]:/i.test(x) ? x.toLowerCase() === y.toLowerCase() : x === y;
};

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
  mode = 'workstream',
  workstreamId,
  swarmRequest,
  onConsumeSwarmRequest,
  workstreamNavRequest,
  onConsumeWorkstreamNavRequest,
  brainRequest,
  onConsumeBrainRequest,
  filePreviewRequest,
  onConsumeFilePreviewRequest,
  activeSessionId,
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
  onOpenPreviewInSplit,
  onOpenAgentInStage,
}: {
  /** Follows the active center-stage context: Workstream tools vs standalone project conversation / terminal tools. */
  mode?: RightPanelMode;
  /** The Workstream shown in the center stage when `mode === 'workstream'`. */
  workstreamId?: string | null;
  /** Opens the Swarm tab on a Swarm (and optionally one member's session); `nonce` repeats a request. */
  swarmRequest?: { swarmId?: string; memberId?: string; nonce: number };
  onConsumeSwarmRequest?: (nonce: number) => void;
  /** Opens a Workstream task detail tab, document anchor, or agent session tab directly in the right panel. */
  workstreamNavRequest?: WorkstreamRightNavRequest | null;
  onConsumeWorkstreamNavRequest?: (nonce: number) => void;
  brainRequest?: BrainPanelRequest | null;
  onConsumeBrainRequest?: (nonce: number) => void;
  filePreviewRequest?: FilePreviewRequest | null;
  onConsumeFilePreviewRequest?: (nonce: number) => void;
  /** The conversation in the middle column, so Swarm shows the Swarm it coordinates and Memory its project. */
  activeSessionId?: string;
  cwd: string | undefined;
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
  /** Opens the current preview in the main stage's secondary split pane, beside the active tab. */
  onOpenPreviewInSplit?: (preview: StagePreview) => void;
  /** Opens a sub-agent (Workstream agent or Swarm member) as a full-width center-stage tab. */
  onOpenAgentInStage?: (target: StageAgentTarget) => void;
}) {
  const { status, loading, token, refresh } = useGitStatus(cwd);
  // An explicit worktree picked by a Workstream shortcut; it replaces the terminal cwd in the Git tabs only.
  const [gitTarget, setGitTarget] = useState<GitViewTarget | null>(null);
  const {
    status: targetStatus, loading: targetLoading, token: targetToken, refresh: refreshTarget,
  } = useGitStatus(gitTarget?.worktreePath || undefined);
  const swarms = useSyncExternalStore(swarmClient.subscribeList, swarmClient.getSwarms);
  const subscribeWs = useCallback((listener: () => void) => {
    const offIndex = workstreamClient.subscribeIndex(listener);
    const offSpace = mode === 'workstream' && workstreamId ? workstreamClient.subscribeSpace(workstreamId, listener) : () => {};
    return () => { offIndex(); offSpace(); };
  }, [mode, workstreamId]);
  const wsState = useSyncExternalStore(subscribeWs, workstreamClient.getSnapshot);
  const [detailTabs, setDetailTabs] = useState<RightDetailTab[]>([]);
  const [activeDetailKey, setActiveDetailKey] = useState<string | null>(null);
  const [requestedSwarm, setRequestedSwarm] = useState<string | null>(null);
  const [panelRequest, setPanelRequest] = useState<WorkstreamPanelRequest | null>(null);
  const [swarmSubTab, setSwarmSubTab] = useState<SwarmPanelTab>('members');
  const [wsOpenTools, setWsOpenTools] = useState<RightPanelToolId[]>(() => loadOpenTools(typeof localStorage === 'undefined' ? null : localStorage, 'workstream'));
  const [projectOpenTools, setProjectOpenTools] = useState<RightPanelToolId[]>(() => loadOpenTools(typeof localStorage === 'undefined' ? null : localStorage, 'project', { hasSwarm: true }));
  const [selectedTask, setSelectedTask] = useState<{ workstreamId: string; taskId: string } | null>(null);
  const panelNonceRef = useRef(0);
  const lastConsumedSwarmNonceRef = useRef<number | null>(null);
  const lastConsumedNavNonceRef = useRef<number | null>(null);
  const onConsumeSwarmRequestRef = useRef(onConsumeSwarmRequest);
  onConsumeSwarmRequestRef.current = onConsumeSwarmRequest;
  const onConsumeNavRequestRef = useRef(onConsumeWorkstreamNavRequest);
  onConsumeNavRequestRef.current = onConsumeWorkstreamNavRequest;
  const onOpenAgentInStageRef = useRef(onOpenAgentInStage);
  onOpenAgentInStageRef.current = onOpenAgentInStage;
  const wideRestore = useRef<number | null>(null);
  const [fsSignal, setFsSignal] = useState(0);
  const [listPreview, setListPreview] = useState<PanelPreviewTarget | null>(null);
  // Kept apart from the list's own preview: its root is the conversation's directory, so the panel's Git
  // root resolving late or changing must not drop it.
  const [linkedFile, setLinkedFile] = useState<FilePreviewRequest | null>(null);
  const preview = useMemo<PanelPreviewTarget | null>(
    () => (linkedFile ? { kind: 'file', rootPath: linkedFile.rootPath, relativePath: linkedFile.relativePath } : listPreview),
    [linkedFile, listPreview],
  );
  const setPreview = useCallback((target: PanelPreviewTarget | null) => {
    setLinkedFile(null);
    setListPreview(target);
  }, []);
  const [hiddenLists, setHiddenLists] = useState(() => readHiddenLists(typeof localStorage === 'undefined' ? null : localStorage));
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
  const brainTarget = useMemo(() => (activeSessionId ? { kind: 'session' as const, id: activeSessionId } : null), [activeSessionId]);
  const brainState = useMemoryOverview(brainTarget);
  const [brainFocus, setBrainFocus] = useState<BrainPanelRequest | null>(null);
  const onConsumeBrainRequestRef = useRef(onConsumeBrainRequest);
  onConsumeBrainRequestRef.current = onConsumeBrainRequest;
  const refreshBrain = brainState.refresh;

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

  // Read through a ref so a status poll does not tear down and re-add the IPC listener.
  const gitChangedScope = useRef({ scheduleRefresh, gitTarget, tab, targetStatus, status });
  gitChangedScope.current = { scheduleRefresh, gitTarget, tab, targetStatus, status };
  useEffect(() => window.vibeMeet.git?.onChanged?.(({ commonDir }) => {
    const { scheduleRefresh, gitTarget, tab, targetStatus, status } = gitChangedScope.current;
    if (document.visibilityState !== 'visible' || (tab !== 'changes' && tab !== 'worktrees')) return;
    const visible = gitTarget && tab === 'changes' ? targetStatus : status;
    if (!gitTarget && commonDir && visible?.ok && visible.commonDir && commonDir !== visible.commonDir) return;
    scheduleRefresh(true, true);
  }), []);

  const firstCommandSignal = useRef(true);
  useEffect(() => {
    if (firstCommandSignal.current) {
      firstCommandSignal.current = false;
      return;
    }
    scheduleRefresh(true);
  }, [commandSignal, scheduleRefresh]);

  const docActivity = useDocumentActivity();
  const pollsGitStatus = docActivity.visible && docActivity.focused && (tab === 'changes' || tab === 'files' || tab === 'worktrees');

  useEffect(() => subscribeDocumentReturn(() => {
    scheduleRefresh(true, true);
    if (tab === 'swarm') {
      void swarmClient.refreshList();
      void workstreamClient.refresh();
    }
    if (tab === 'memory') refreshBrain();
  }), [scheduleRefresh, tab, refreshBrain]);

  useEffect(() => {
    if (!pollsGitStatus) return;
    const timer = setInterval(() => {
      void refresh({ silent: true });
      void refreshTarget({ silent: true });
    }, STATUS_POLL_MS);
    return () => clearInterval(timer);
  }, [pollsGitStatus, refresh, refreshTarget]);

  useEffect(() => {
    setListPreview(null);
  }, [filesRoot, gitTarget?.worktreePath]);

  // A temporary target ends when the person switches the terminal directory or leaves the Git tabs.
  useEffect(() => {
    setGitTarget(null);
    setLinkedFile(null);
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

  const targetWorkstreamId = mode === 'workstream' ? (workstreamId ?? wsState.snapshot?.activeWorkstreamId ?? null) : null;
  const wsSpace = targetWorkstreamId
    ? (wsState.spaces[targetWorkstreamId] ?? (wsState.snapshot?.activeWorkstreamId === targetWorkstreamId ? wsState.snapshot : null))
    : null;

  const wsAttention = useMemo(() => {
    if (!wsSpace || !targetWorkstreamId) return 0;
    const taskAttention = overviewAttentionBadgeCount(wsSpace.tasks, wsSpace.agents);
    const openAsks = wsSpace.summaries[targetWorkstreamId]?.pendingAsks ?? 0;
    return taskAttention + openAsks;
  }, [wsSpace, targetWorkstreamId]);

  const openSwarmMember = useCallback((swarmId: string, memberId: string) => {
    // A nested Swarm member belongs to the Workstream whose agent list mirrors it.
    const snap = workstreamClient.getSnapshot().snapshot;
    const mirror = snap?.agents.find((a) => a.swarmSessionId === swarmId && a.swarmMemberId === memberId);
    onOpenAgentInStageRef.current?.({ kind: 'swarm-member', swarmId, memberId, workstreamId: mirror?.workstreamId ?? null });
  }, []);

  const openWorkstreamAgentTab = useCallback((workstreamId: string, agent: WorkstreamAgentView) => {
    if (agent.role === 'swarm-member' && agent.swarmSessionId && agent.swarmMemberId) {
      onOpenAgentInStageRef.current?.({ kind: 'swarm-member', swarmId: agent.swarmSessionId, memberId: agent.swarmMemberId, workstreamId });
      return;
    }
    onOpenAgentInStageRef.current?.({ kind: 'workstream-agent', workstreamId, agentId: agent.id, handle: agent.handle });
  }, []);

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

  // Managed Git delivery shown in the Worktrees tab: an Activity Center jump, else the active scope.
  const deliveryFocus = useSyncExternalStore(gitDeliveryClient.subscribeFocus, gitDeliveryClient.getFocus);
  const [focusedDelivery, setFocusedDelivery] = useState<GitScopeId | null>(null);
  const lastDeliveryFocusRef = useRef<number | null>(null);
  useEffect(() => {
    if (!deliveryFocus || lastDeliveryFocusRef.current === deliveryFocus.nonce) return;
    lastDeliveryFocusRef.current = deliveryFocus.nonce;
    gitDeliveryClient.consumeFocus(deliveryFocus.nonce);
    setFocusedDelivery(deliveryFocus.scope);
    if (deliveryFocus.repoRootPath) {
      const name = deliveryFocus.repoRootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? deliveryFocus.repoRootPath;
      openGitTarget({
        tab: 'worktrees',
        workstreamId: deliveryFocus.scope.kind === 'workstream' ? deliveryFocus.scope.id : null,
        taskId: null,
        agentId: '',
        handle: '',
        branch: null,
        worktreePath: deliveryFocus.repoRootPath,
        repoRootPath: deliveryFocus.repoRootPath,
        label: `Git 交付 · ${name}`,
      });
    } else {
      setActiveDetailKey(null);
      onTabChange('worktrees');
    }
  }, [deliveryFocus, openGitTarget, onTabChange]);
  useEffect(() => {
    if (!gitTarget) setFocusedDelivery(null);
  }, [gitTarget]);
  const nestedSwarmIds = useMemo(
    () => new Set(wsState.snapshot?.workstreams.flatMap((ws) => ws.swarmSessionIds) ?? []),
    [wsState.snapshot],
  );
  const standaloneSwarmId = activeSessionId
    ? swarms.find((s) => s.coordinatorSessionId === activeSessionId && !nestedSwarmIds.has(s.id))?.id ?? null
    : null;
  const coordinatedSwarmId = activeSessionId && wsState.snapshot
    ? swarms.find((s) => s.coordinatorSessionId === activeSessionId && s.phase !== 'completed' && !nestedSwarmIds.has(s.id))?.id ?? null
    : null;
  const hasStandaloneSwarm = mode === 'project' && Boolean(standaloneSwarmId || (requestedSwarm && !nestedSwarmIds.has(requestedSwarm)));
  const watchedDeliverySwarm = focusedDelivery?.kind === 'swarm' ? focusedDelivery.id : coordinatedSwarmId;
  useEffect(() => (watchedDeliverySwarm && tab === 'worktrees' ? swarmClient.watch(watchedDeliverySwarm) : undefined), [watchedDeliverySwarm, tab]);
  const subscribeDeliverySwarm = useCallback(
    (listener: () => void) => (watchedDeliverySwarm ? swarmClient.subscribeSwarm(watchedDeliverySwarm, listener) : () => {}),
    [watchedDeliverySwarm],
  );
  const watchedSwarmDetail = useSyncExternalStore(subscribeDeliverySwarm, () => swarmClient.getDetail(watchedDeliverySwarm));
  const swarmMembers = useMemo(() => {
    const out: Record<string, SwarmMemberView[]> = {};
    if (watchedDeliverySwarm && watchedSwarmDetail) {
      out[watchedDeliverySwarm] = watchedSwarmDetail.members;
    }
    return out;
  }, [watchedDeliverySwarm, watchedSwarmDetail]);
  const deliveryScope = useMemo(() => deliveryScopeFor({
    coordinatedSwarmId,
    workstreams: wsState.snapshot?.workstreams ?? [],
    activeWorkstreamId: mode === 'workstream' ? targetWorkstreamId : null,
    agents: wsSpace?.agents ?? wsState.snapshot?.agents ?? [],
    swarms,
    swarmMembers,
    focus: focusedDelivery,
  }), [coordinatedSwarmId, mode, targetWorkstreamId, wsSpace, wsState.snapshot, swarms, swarmMembers, focusedDelivery]);

  // Drop stale per-context overrides (requested Swarm, task detail tab) when the person switches
  // to another conversation or Workstream in the left sidebar.
  const panelContextKey = `${mode}:${targetWorkstreamId ?? ''}:${activeSessionId ?? ''}`;
  const prevPanelContextKeyRef = useRef(panelContextKey);
  useEffect(() => {
    if (prevPanelContextKeyRef.current === panelContextKey) return;
    prevPanelContextKeyRef.current = panelContextKey;
    setRequestedSwarm(null);
    setGitTarget((current) => (current?.workstreamId && current.workstreamId !== targetWorkstreamId ? null : current));
    setActiveDetailKey((current) => {
      if (!current || mode !== 'workstream' || !targetWorkstreamId) return null;
      return current.startsWith(`task:${targetWorkstreamId}:`) ? current : null;
    });
  }, [panelContextKey, mode, targetWorkstreamId]);

  const handleConsumePanelRequest = useCallback((nonce: number) => {
    setPanelRequest((current) => (current?.nonce === nonce ? null : current));
  }, []);

  const closeDetailTab = (key: string) => {
    setDetailTabs((tabs) => tabs.filter((t) => t.key !== key));
    setActiveDetailKey((current) => (current === key ? null : current));
  };

  // Keep open task tabs live on their exact source Workstream.
  const watchedWsKey = [...new Set(detailTabs.map((t) => t.workstreamId))].sort().join(',');
  useEffect(() => {
    const offs = watchedWsKey ? watchedWsKey.split(',').map((id) => workstreamClient.watchSpace(id)) : [];
    return () => { for (const off of offs) off(); };
  }, [watchedWsKey]);

  useEffect(() => {
    if (!swarmRequest) return;
    if (lastConsumedSwarmNonceRef.current === swarmRequest.nonce) return;
    lastConsumedSwarmNonceRef.current = swarmRequest.nonce;
    if (swarmRequest.swarmId) setRequestedSwarm(swarmRequest.swarmId);
    if (swarmRequest.swarmId && swarmRequest.memberId) openSwarmMember(swarmRequest.swarmId, swarmRequest.memberId);
    else setActiveDetailKey(null);
    onConsumeSwarmRequestRef.current?.(swarmRequest.nonce);
  }, [swarmRequest?.nonce, openSwarmMember]);

  useEffect(() => {
    if (!workstreamNavRequest) return;
    if (lastConsumedNavNonceRef.current === workstreamNavRequest.nonce) return;
    lastConsumedNavNonceRef.current = workstreamNavRequest.nonce;
    onConsumeNavRequestRef.current?.(workstreamNavRequest.nonce);
    const snap = workstreamClient.getSnapshot().snapshot;
    const targetWorkstreamId = workstreamNavRequest.workstreamId ?? snap?.activeWorkstreamId ?? null;
    if (workstreamNavRequest.workstreamId && snap?.activeWorkstreamId !== workstreamNavRequest.workstreamId) {
      void workstreamClient.setActive(workstreamNavRequest.workstreamId);
    }
    if (workstreamNavRequest.kind === 'settings') {
      setActiveDetailKey(null);
      setSwarmSubTab('settings');
      return;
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
        onOpenAgentInStageRef.current?.({ kind: 'workstream-agent', workstreamId: targetWorkstreamId, agentId: workstreamNavRequest.agentId });
      }
    }
  }, [workstreamNavRequest?.nonce, openTaskTab, openWorkstreamAgentTab]);

  useEffect(() => {
    if (!brainRequest) return;
    onConsumeBrainRequestRef.current?.(brainRequest.nonce);
    setActiveDetailKey(null);
    setBrainFocus(brainRequest);
    if (tab !== 'memory') onTabChange('memory');
  }, [brainRequest?.nonce]);

  const onConsumeFilePreviewRequestRef = useRef(onConsumeFilePreviewRequest);
  onConsumeFilePreviewRequestRef.current = onConsumeFilePreviewRequest;
  useEffect(() => {
    if (!filePreviewRequest) return;
    onConsumeFilePreviewRequestRef.current?.(filePreviewRequest.nonce);
    setActiveDetailKey(null);
    setLinkedFile(filePreviewRequest);
    if (tab !== 'files') onTabChange('files');
  }, [filePreviewRequest?.nonce]);

  // Resolve renderable metadata for open task detail tabs belonging to the active Workstream.
  const visibleDetailTabs = mode === 'workstream' && targetWorkstreamId
    ? detailTabs.filter((t) => t.workstreamId === targetWorkstreamId)
    : [];
  const resolvedDetailTabs: ResolvedDetailTab[] = visibleDetailTabs.map((t): ResolvedDetailTab => {
    const space = workstreamClient.spaceSnapshot(t.workstreamId);
    const task = space?.tasks.find((item) => item.id === t.taskId) ?? null;
    return {
      kind: 'task',
      tab: t,
      label: t.taskId,
      title: task ? `${t.taskId} · ${task.title}` : t.taskId,
      task,
    };
  });

  const shownDetail = mode === 'workstream' && tab === 'swarm' && activeDetailKey
    ? resolvedDetailTabs.find((entry) => entry.tab.key === activeDetailKey) ?? null
    : null;

  // Single-row tool strip scoped to the active context mode (Workstream vs standalone project).
  const openTools = mode === 'workstream'
    ? wsOpenTools
    : normalizeOpenTools(projectOpenTools, 'project', { hasSwarm: hasStandaloneSwarm });
  const activeTool: RightPanelToolId | null = !shownDetail ? toolForView(tab, swarmSubTab, mode) : null;
  useEffect(() => {
    const shown = toolForView(tab, swarmSubTab, mode);
    if (!isToolAllowedInMode(shown, mode, { hasSwarm: hasStandaloneSwarm })) return;
    if (mode === 'workstream') {
      setWsOpenTools((prev) => (prev.includes(shown) ? prev : openTool(prev, shown, 'workstream')));
    } else {
      setProjectOpenTools((prev) => (prev.includes(shown) ? prev : openTool(prev, shown, 'project', { hasSwarm: hasStandaloneSwarm })));
    }
  }, [tab, swarmSubTab, mode, hasStandaloneSwarm]);
  // A Workstream with pinned widgets always shows the way to them, also in a strip saved before they existed.
  const pinnedWidgets = useWorkstreamWidgets(targetWorkstreamId)?.filter((one) => one.pinned).length ?? 0;
  useEffect(() => {
    if (targetWorkstreamId && pinnedWidgets) setWsOpenTools((prev) => (prev.includes('widgets') ? prev : openTool(prev, 'widgets', 'workstream')));
  }, [targetWorkstreamId, pinnedWidgets]);
  useEffect(() => {
    saveOpenTools(typeof localStorage === 'undefined' ? null : localStorage, wsOpenTools, 'workstream');
  }, [wsOpenTools]);
  useEffect(() => {
    saveOpenTools(typeof localStorage === 'undefined' ? null : localStorage, projectOpenTools, 'project');
  }, [projectOpenTools]);

  const selectTool = (id: RightPanelToolId) => {
    if (mode === 'workstream') {
      setWsOpenTools((prev) => openTool(prev, id, 'workstream'));
    } else {
      setProjectOpenTools((prev) => openTool(prev, id, 'project', { hasSwarm: hasStandaloneSwarm }));
    }
    setActiveDetailKey(null);
    const { view, sub } = viewForTool(id);
    if (mode === 'workstream' && sub) setSwarmSubTab(sub);
    onTabChange(view);
  };
  const closeToolTab = (id: RightPanelToolId) => {
    // While a detail tab is shown, the tool underneath it still decides where closing falls back to.
    const next = closeTool(openTools, id, toolForView(tab, swarmSubTab, mode), mode, { hasSwarm: hasStandaloneSwarm });
    if (mode === 'workstream') setWsOpenTools(next.open);
    else setProjectOpenTools(next.open);
    if (!next.active) return;
    if (!shownDetail) {
      selectTool(next.active);
      return;
    }
    const { view, sub } = viewForTool(next.active);
    if (mode === 'workstream' && sub) setSwarmSubTab(sub);
    if (view !== tab) onTabChange(view);
  };

  const wsAgentCounts = useMemo(() => {
    const agents = wsSpace?.agents ?? [];
    const live = agents.filter((a) => !a.archived && a.role !== 'orchestrator');
    return { waiting: live.filter(isAgentWaitingOnYou).length, running: live.filter((a) => a.status === 'running').length };
  }, [wsSpace]);
  const openTaskCount = (wsSpace?.tasks ?? []).filter((t) => t.status !== 'done' && t.status !== 'canceled').length;
  const toolBadges: Partial<Record<RightPanelToolId, { count: number; warn?: boolean; live?: boolean }>> = {
    ...(mode === 'workstream' ? {
      agents: wsAgentCounts.waiting > 0
        ? { count: wsAgentCounts.waiting, warn: true }
        : { count: wsAgentCounts.running, live: true },
      tasks: { count: openTaskCount, warn: wsAttention > 0 },
    } : {}),
    changes: { count: changeCount },
  };
  const activeWorkstream = targetWorkstreamId
    ? (wsSpace ?? wsState.snapshot)?.workstreams.find((w) => w.id === targetWorkstreamId) ?? null
    : null;
  const toolTitles: Partial<Record<RightPanelToolId, string>> = {
    ...(mode === 'workstream' ? {
      agents: wsAgentCounts.waiting > 0 ? `Agents · ${wsAgentCounts.waiting} waiting on you` : `Agents · ${wsAgentCounts.running} running`,
      tasks: activeWorkstream
        ? `Tasks · ${activeWorkstream.title}${activeWorkstream.goal ? `\n${activeWorkstream.goal}` : ''}${wsAttention > 0 ? `\n${wsAttention} need your attention` : ''}`
        : '任务',
    } : {}),
    memory: brainState.overview?.project ? `记忆 · ${brainState.overview.project.facts.length} 条` : '记忆',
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

  const startResize = (event: ReactPointerEvent<HTMLHRElement>) => {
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
  const splitWidth = () => {
    const body = bodyRef.current;
    const handle = body?.querySelector<HTMLElement>('.wrp-split-handle');
    return body ? body.clientWidth - (handle?.offsetWidth ?? 0) : 0;
  };
  const startSplitDrag = (event: ReactPointerEvent<HTMLHRElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const handle = event.currentTarget;
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic or already-released pointers cannot be captured; the drag still follows moves on the handle.
    }
    const startX = event.clientX;
    const startRatio = splitRef.current;
    const total = splitWidth();
    let frame = 0;
    let latest = startRatio;
    handle.dataset.dragging = 'true';
    const onMove = (move: PointerEvent) => {
      latest = splitFromDrag(startRatio, startX, move.clientX, total);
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
  const onSplitKey = (event: ReactKeyboardEvent<HTMLHRElement>) => {
    const step = ({ ArrowLeft: 0.04, ArrowRight: -0.04 }[event.key] ?? 0);
    if (event.key === 'Home' || event.key === 'End' || step) {
      event.preventDefault();
      const total = splitWidth();
      const next = step ? splitRef.current + step : Number(event.key === 'End');
      commitSplit(clampPreviewSplit(next, total));
    }
  };

  const openFilePreview = (relativePath: string) => {
    if (previewFilesRoot) setPreview({ kind: 'file', rootPath: previewFilesRoot, relativePath });
  };

  const linkedElsewhere = Boolean(linkedFile && !samePath(linkedFile.rootPath, filesRoot));
  const selectedKey = linkedElsewhere ? '' : previewKey(preview);
  const showPreview = tab !== 'swarm' && tab !== 'memory' && Boolean(preview && (linkedFile || previewFilesRoot));
  const listHidden = showPreview && hiddenLists.includes(tab);
  const besideList = showPreview && !listHidden;
  const hasPreview = preview !== null;
  // Two columns do not fit the default width. The wider panel is not saved, and it goes back once the
  // preview is closed unless the person set a width of their own meanwhile.
  const widened = useRef<{ from: number; to: number } | null>(null);
  const widthRef = useRef({ width, onWidthChange });
  widthRef.current = { width, onWidthChange };
  const restoreWidth = useCallback(() => {
    const grown = widened.current;
    widened.current = null;
    if (grown && widthRef.current.width === grown.to) widthRef.current.onWidthChange(grown.from, false);
  }, []);
  useEffect(() => {
    if (!hasPreview) restoreWidth();
    const current = widthRef.current;
    const to = clampRightPanelWidth(PREVIEW_BESIDE_LIST_WIDTH);
    if (!besideList || current.width >= to) return;
    widened.current = { from: widened.current?.from ?? current.width, to };
    current.onWidthChange(to, false);
  }, [besideList, hasPreview, restoreWidth]);
  useEffect(() => restoreWidth, [restoreWidth]);
  const previewRoot = preview?.kind === 'file' ? preview.rootPath : (previewGitRoot ?? previewFilesRoot ?? '');

  const showRefresh = tab !== 'swarm' || !wsState.available;
  const refreshingGit = targetMode ? targetLoading : loading;
  let body: ReactElement;
  if (tab === 'swarm') {
    if (shownDetail) {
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
      const activeWsId = targetWorkstreamId;
      const scopedSelectedTaskId = selectedTask && activeWsId && selectedTask.workstreamId === activeWsId ? selectedTask.taskId : null;
      body = (
        <SwarmPanel
          mode={mode}
          workstreamId={activeWsId}
          cwd={cwd}
          activeSessionId={activeSessionId}
          requestedSwarmId={requestedSwarm}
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
  } else if (tab === 'memory') {
    body = (
      <MemoryPanel
        target={brainTarget}
        state={brainState}
        focus={brainFocus}
        onConsumeFocus={(nonce: number) => setBrainFocus((current) => (current?.nonce === nonce ? null : current))}
      />
    );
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
          agentTargets={agentTargets}
          onAgentPromptSent={onAgentPromptSent}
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
          delivery={deliveryScope}
          selectedKey={selectedKey}
          onPreview={setPreview}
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
        agentTargets={agentTargets}
        onAgentPromptSent={onAgentPromptSent}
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
        delivery={deliveryScope}
        selectedKey={selectedKey}
        onPreview={setPreview}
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
      <hr
        className="wrp-resize-handle"
        aria-orientation="vertical"
        aria-label="调整面板宽度"
        onPointerDown={startResize}
        onDoubleClick={() => onWidthChange(360, true)}
      />
      <header className="wrp-header">
        <div className="wrp-tabs" role="tablist" aria-label="右侧面板标签">
          {openTools.map((id) => {
                const meta = toolMetaForMode(id, mode);
                const selected = activeTool === id;
                const disabled = (id === 'changes' || id === 'worktrees') && !isRepo && !gitTarget;
                const badge = toolBadges[id];
                const closable = !isPinnedTool(id, mode);
                return (
                  <span key={id} className={`wrp-tab${selected ? ' is-active' : ''}${closable ? ' is-closable' : ''}`}>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      disabled={disabled}
                      title={disabled ? '不是 Git 仓库' : toolTitles[id] ?? meta.label}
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
                    setSelectedTask({ workstreamId: entry.tab.workstreamId, taskId: entry.tab.taskId });
                    setActiveDetailKey(entry.tab.key);
                    onTabChange('swarm');
                  }}
                >
                  <ListTodo size={14} />
                  <span className="wrp-tab-label">{entry.label}</span>
                </button>
                <button type="button" className="wrp-tab-close" aria-label={`Close ${entry.label}`} title={`Close ${entry.label}`} onClick={() => closeDetailTab(entry.tab.key)}>
                  <X size={11} />
                </button>
              </span>
            );
          })}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="wrp-add-tab" aria-label="打开面板" title="打开面板">
                  <Plus size={15} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={6} className="wrp-launcher">
                {launcherItems(openTools, { gitAvailable: isRepo || Boolean(gitTarget), mode, hasSwarm: hasStandaloneSwarm }).map((item) => (
                  <DropdownMenuItem
                    key={item.id}
                    className="wrp-launcher-item"
                    disabled={item.disabled}
                    onSelect={() => selectTool(item.id)}
                  >
                    <span className="wrp-launcher-icon" aria-hidden="true">{LAUNCHER_ICONS[item.id]}</span>
                    <span className="wrp-launcher-text">
                      <strong>{item.label}</strong>
                      <small>{item.disabled ? '打开一个 Git 仓库后可用' : item.description}</small>
                    </span>
                    {item.open && <span className="wrp-launcher-open">已打开</span>}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
        </div>
        {showRefresh && (
          <button
            type="button"
            className="wrp-header-btn"
            title="刷新"
            aria-label="刷新"
            onClick={() => {
              if (tab === 'swarm') {
                void swarmClient.refreshList();
                void workstreamClient.refresh();
              } else if (tab === 'memory') {
                refreshBrain();
              } else {
                scheduleRefresh(true);
              }
            }}
          >
            <SpinnerFrame spinning={tab === 'memory' ? brainState.loading : refreshingGit}><RefreshCw size={13} /></SpinnerFrame>
          </button>
        )}
        <button
          type="button"
          className="wrp-header-btn"
          title={wide ? '恢复面板宽度' : '最大化面板'}
          aria-label={wide ? '恢复面板宽度' : '最大化面板'}
          aria-pressed={wide}
          onClick={toggleWide}
        >
          {wide ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
        </button>
        <button type="button" className="wrp-header-btn" title="关闭面板 (Ctrl+Shift+G)" aria-label="关闭面板" onClick={onClose}>
          <PanelRightClose size={15} />
        </button>
      </header>
      <div
        ref={bodyRef}
        className={`wrp-body ${showPreview ? 'has-preview' : ''} ${listHidden ? 'is-list-hidden' : ''}`}
        style={{ '--wrp-split': String(splitRef.current) } as CSSProperties}
      >
        <div className="wrp-main">{body}</div>
        {besideList && (
          <hr
            className="wrp-split-handle"
            aria-orientation="vertical"
            aria-label="调整列表与预览宽度（双击恢复默认）"
            aria-valuemin={10}
            aria-valuemax={90}
            aria-valuenow={Math.round(splitNow * 100)}
            tabIndex={0}
            title="拖拽调整宽度，双击恢复默认"
            onPointerDown={startSplitDrag}
            onKeyDown={onSplitKey}
            onDoubleClick={() => commitSplit(PREVIEW_SPLIT_DEFAULT)}
          />
        )}
        {showPreview && preview && (
          <div className="wrp-preview-host">
            <PanelPreview
              key={linkedFile ? `linked:${linkedFile.rootPath}:${linkedFile.relativePath}` : previewKey(preview)}
              {...(linkedFile ? { focus: linkedFile } : {})}
              {...(linkedFile && linkedElsewhere ? { originLabel: linkedFile.rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? linkedFile.rootPath } : {})}
              target={preview}
              rootPath={previewRoot}
              refreshToken={previewToken}
              agentTargets={agentTargets}
              onAgentPromptSent={onAgentPromptSent}
              {...(onOpenPreviewInStage ? { onOpenInStage: () => onOpenPreviewInStage({ target: preview, rootPath: previewRoot }) } : {})}
              {...(onOpenPreviewInSplit ? { onOpenInSplit: () => onOpenPreviewInSplit({ target: preview, rootPath: previewRoot }) } : {})}
              headerExtra={
                <button
                  type="button"
                  className={listHidden ? '' : 'is-active'}
                  title={listHidden ? '显示文件列表' : '隐藏文件列表'}
                  aria-label={listHidden ? '显示文件列表' : '隐藏文件列表'}
                  aria-expanded={!listHidden}
                  onClick={() => setHiddenLists((hidden) => toggleHiddenList(typeof localStorage === 'undefined' ? null : localStorage, hidden, tab))}
                >
                  <ListTree size={13} />
                </button>
              }
              onClose={() => setPreview(null)}
            />
          </div>
        )}
      </div>
    </aside>
  );
}
