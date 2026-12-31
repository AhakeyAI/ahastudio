import { forgetBrowserTabs, useBrowserPanel } from './browser/BrowserPane';
import { webImageDrafts } from '../lib/web-image-drafts';
import { agentSessionClient, isStandaloneSession } from '../lib/agent-session-client';
import { SESSION_DRIVER_IDS } from '../lib/session-capabilities';
import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import { ArrowLeft, ChevronLeft, ChevronRight, PanelLeft } from 'lucide-react';
import { EMPTY_NAV_HISTORY, navStep, navTarget, navVisit } from '../lib/nav-history';
import { useForgeLinkSync } from '../hooks/useForgeLinks';
import { useStageWindows } from '../hooks/useStageWindows';
import { useShallowStableRecords, useStableCallback } from '../hooks/useStableValue';
import { toast } from '../lib/toast';
import { agentStatusClient } from '../lib/agent-status-client';
import { agentDisplayName, agentStatusLabel, pickAttentionStatus, ptyIdForLeaf } from '../lib/agent-status-view';
import { isPathInside, isSamePath } from '../lib/git-panel-model';
import {
  buildSidebarWindowLineage,
  filterLineageForFolder,
  isAutoManagedWorktreeFolder,
  leafIdForSpawnedPty,
} from '../lib/terminal-lineage';
import { stageWindowStore } from '../lib/stage-window-store';
import {
  getTerminalSearchShortcutLabel,
  isMacSearchPlatform,
  isTerminalSearchShortcut,
  shouldConfirmPaneClose,
} from '../lib/terminal-search-options';
import { terminalSessionStore } from '../lib/terminal-session-store';
import { usePickCwd } from './DirPickerModal';
import { AgentStatusBadge, useAgentStatuses } from './AgentStatusBadge';
import type { WorktreeHostActions } from './GitWorktreesPanel';
import type { AgentPromptDelivery, AgentPromptTarget } from './PanelPreview';
import { collectSessionTargets, type PtyPromptTarget } from '../lib/agent-prompt-targets';
import { previewRefreshSignal } from '../lib/preview-refresh-signal';
import { isPtyStageWindow, isStagePreviewWindow, type StagePreview } from '../lib/stage-preview';
import { resolvePreviewOwner } from '../lib/stage-preview-owner';
import type { BrainPanelRequest, FilePreviewRequest, RightPanelTab, WorkstreamRightNavRequest } from './WorkspaceRightPanel';
import {
  clampRightPanelWidth,
  readRightPanelTabForMode,
  sanitizeViewForMode,
  writeRightPanelTabForMode,
  type RightPanelMode,
} from '../lib/right-panel-tabs-model';
import { onOpenBrain } from '../lib/brain-panel-events';
import { onOpenFilePreview } from '../lib/session-file-preview';
import { OPEN_SWARM_EVENT, swarmClient } from '../lib/swarm-client';
import { memberActivity } from '../lib/swarm-view-model';
import {
  EMPTY_STAGE_TABS,
  activateStageTab,
  closeStageTab as closeStageTabInModel,
  contextTabs,
  forgetPreviewWindow,
  forgetStageContext,
  openAgentTab,
  openPreviewTab,
  parseStageContext,
  pruneStageTabs,
  resolveStageContext,
  resolveStageFocus,
  upgradeAgentTab,
  watchedStageTargets,
  windowContextKey,
  workstreamContextKey,
  type StageAgentTarget,
  type StageTabsState,
} from '../lib/workstream-stage-tabs-model';
import {
  OPEN_WORKSTREAM_AGENT_EVENT,
  OPEN_WORKSTREAM_DOC_EVENT,
  OPEN_WORKSTREAM_ORCHESTRATOR_EVENT,
  OPEN_WORKSTREAM_SETTINGS_EVENT,
  OPEN_WORKSTREAM_TASK_EVENT,
  workstreamClient,
} from '../lib/workstream-client';
import { gitDeliveryClient } from '../lib/git-delivery-client';
import { subscribeDocumentReturn } from '../lib/document-activity';
import { getWorkstreamTransport } from '../lib/workstream-transport';
import { ORCHESTRATOR_MAINTENANCE_STARTED, orchestratorCompactBlock, orchestratorMaintenanceBlock } from '../lib/context-watermark-model';
import { workstreamLifecycleActions } from '../lib/workstream-ui-model';
import { WorkspaceLanding } from './launcher/WorkspaceLanding';
import type { QuickStartSettingsFocus } from './onboarding/QuickStartView';
import { formatShortcut } from './ui';
import { canLaunchAgent, isCliEnabled, launcherAgents, launcherCatalog, launcherPrefs, resolveDefaultAgent, resolveSessionSurface, type LauncherAgent } from '../lib/launcher-catalog';
import { composerDrafts } from '../lib/composer-drafts';
import { ConversationFolders, TerminalStart } from './launcher/EmptySessionAgentSwitcher';
import { reviewMemory } from '../lib/code-review-memory';
import { composerFocusRequests, launchReadyTerminal, launchDesktopSession, launchTerminalAgent } from '../lib/launch-actions';
import {
  clampSidebarWidthForViewport,
  projectBindAction,
  readCollapsedProjects,
  readSidebarCollapsed,
  readSidebarWidth,
  toggleCollapsedProject,
  writeCollapsedProjects,
  writeSidebarCollapsed,
  writeSidebarWidth,
} from '../lib/sidebar-layout';
import { sidebarUndoStore } from '../lib/sidebar-undo';
import { sidebarVisitsStore } from '../lib/sidebar-visits';
import type { ProjectMenuModel } from './sidebar/ProjectRowMenu';
import { toggleWindowMaximize, windowChromeKind } from './shell/WindowControls';
import { abandonedEmptyTabs, isUnsentTab, reusableEmptyTab, uniqueFolders, type NewWorkstreamRequest } from '../lib/new-conversation-model';
import { internalOrchestratorCwds, isInternalFolder, rememberProjectDirectory } from '../lib/project-directories';
import { overlayShortcutAction, resolveWorkspaceShortcut, shortcutFocusContext, type WorkspaceShortcut } from '../lib/workspace-shortcuts';
import type { AgentDriverId, ForgeLinkOwner, SettingsSection, Workstream } from '../types';
import { timelineSnapshotStore } from '../lib/timeline-snapshot-store';
import { TipButton } from './workspace/TipButton';
import { WorkspaceRightPanelHost } from './workspace/WorkspaceRightPanelHost';
import { WorkspaceSidebar } from './workspace/WorkspaceSidebar';
import { WorkspaceStage, type StageSplitActions, type StageSplitView, type TerminalStageActions } from './workspace/WorkspaceStage';
import {
  closeStageSplit,
  focusStageSplit,
  openInStageSplit,
  pruneStageSplit,
  resolveStageSplit,
  selectStageSplitTab,
  setStageSplitRatio,
  stageSplitAfterClose,
  swapStageSplit,
  toggleStageSplit,
  toggleStageSplitDirection,
  type StageSplitResult,
  type StageSplitState,
} from '../lib/stage-split-model';
import { readStageSplit, writeStageSplit } from '../lib/stage-split-store';
import { WorkspaceTabHeader } from './workspace/WorkspaceTabHeader';
import { StageBackBar, WorkstreamStageStrip, type StageStripStatus, type StageStripTab } from './workspace/WorkstreamStageStrip';
import type { SidebarWindowActions } from './workspace/WorkspaceSidebar';
import { WorkstreamLifecycleDialogs, type WorkstreamLeftEvent } from './workstream/WorkstreamLifecycleDialogs';
import { RecoverableErrorBoundary } from './RecoverableErrorBoundary';
import { ACTIVITY_SHORTCUT, ActivityToolbarButton, ReturnPill } from './activity/ActivityEntry';
import { CODE_REVIEW_SHORTCUT, CodeReviewToolbarButton } from './forge/CodeReviewEntry';
import { useActivityAttention } from '../hooks/useActivityAttention';
import { useActivityFeed } from '../hooks/useActivityFeed';
import type { ActivityTarget, ActivityTerminalInput } from '../lib/activity-center-model';
import './local-terminal-workspace.css';

const LazyActivityCenter = lazy(() =>
  import('./activity/ActivityCenter').then((m) => ({ default: m.ActivityCenter })),
);
const LazyCodeReviewCenter = lazy(() =>
  import('./forge/CodeReviewCenter').then((m) => ({ default: m.CodeReviewCenter })),
);
const LazyNewWorkstreamModal = lazy(() =>
  import('./launcher/NewWorkstreamModal').then((m) => ({ default: m.NewWorkstreamModal })),
);
const LazyQuickJumpPalette = lazy(() =>
  import('./launcher/QuickJumpPalette').then((m) => ({ default: m.QuickJumpPalette })),
);
const LazyQuickStartView = lazy(() =>
  import('./onboarding/QuickStartView').then((m) => ({ default: m.QuickStartView })),
);
const LazySessionHistoryPanel = lazy(() =>
  import('./agent-session/SessionHistoryPanel').then((m) => ({ default: m.SessionHistoryPanel })),
);
const LazyStageAgentView = lazy(() =>
  import('./workspace/StageAgentView').then((m) => ({ default: m.StageAgentView })),
);

function readDirectories(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem('aha.terminal.directories') ?? '[]');
    return Array.isArray(value)
      ? value.filter((item): item is string => typeof item === 'string').slice(0, 20)
      : [];
  } catch {
    return [];
  }
}

function paneCwd(win: { cwd?: string; panes?: Record<string, { cwd?: string }> }, leafId: string) {
  return terminalSessionStore.getState(leafId).cwd ?? win.panes?.[leafId]?.cwd ?? win.cwd;
}

function terminalPanesInside(path: string): Array<{ windowId: string; leafId: string; all: boolean }> {
  const hits: Array<{ windowId: string; leafId: string; all: boolean }> = [];
  for (const win of stageWindowStore.getSnapshot().windows) {
    if (!win.localCliId) continue;
    const leafIds = stageWindowStore.getWindowLeafIds(win.id);
    const inside = leafIds.filter((leafId) => {
      const cwd = paneCwd(win, leafId);
      return Boolean(cwd && isPathInside(path, cwd));
    });
    for (const leafId of inside) hits.push({ windowId: win.id, leafId, all: inside.length === leafIds.length });
  }
  return hits;
}

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

/** Double-clicking empty titlebar space maximizes, like a native caption bar. */
function onTitlebarDoubleClick(event: ReactMouseEvent<HTMLElement>) {
  if (event.target instanceof Element && event.target.closest('button, input, a, [role="tab"], [role="menu"], [role="separator"]')) return;
  toggleWindowMaximize();
}

export interface QuickStartControl {
  open: boolean;
  /** The first-run guide is still pending (offers 跳过引导). */
  firstRun: boolean;
  /** Setup never finished: the landing offers to continue it. */
  pending: boolean;
  onOpen: () => void;
  onClose: (reason: 'skip' | 'dismiss') => void;
  /** Work started from the guide succeeded. */
  onFinished: (outcome: 'chat' | 'workstream' | 'terminal') => void;
  onOpenSettings: (focus: QuickStartSettingsFocus) => void;
}

export function LocalTerminalWorkspace({
  onBack,
  sidebarFooter,
  toolbarExtra,
  onOpenSettings,
  overlay,
  onCloseOverlay,
  quickStart,
}: {
  onBack?: () => void;
  /** Bottom-left sidebar utility bar (settings and voice controls). */
  sidebarFooter?: ReactNode;
  /** Compact fallback shown in the top-right titlebar when the sidebar is collapsed. */
  toolbarExtra?: ReactNode;
  /** Opens the embedded settings view (gear button, Ctrl/Cmd+,). */
  onOpenSettings?: (section?: SettingsSection) => void;
  /** Full-width view laid over the workspace body (embedded settings); the tabs stay mounted. */
  overlay?: ReactNode;
  onCloseOverlay?: () => void;
  /** The quick start guide, laid over the stage below any settings overlay. */
  quickStart?: QuickStartControl;
}) {
  const stage = useStageWindows();
  const { pickCwd, pickerModal } = usePickCwd();
  const [directories, setDirectories] = useState(readDirectories);
  const [cwd, setCwd] = useState<string | undefined>(
    () => localStorage.getItem('aha.terminal.cwd') ?? undefined,
  );
  const [sidebar, setSidebar] = useState(() => !readSidebarCollapsed(localStorage));
  const [sidebarWidth, setSidebarWidth] = useState(() => readSidebarWidth(localStorage));
  const [viewportWidth, setViewportWidth] = useState(() => (typeof window === 'undefined' ? 1280 : window.innerWidth));
  const [collapsedProjects, setCollapsedProjects] = useState(() => readCollapsedProjects(localStorage));
  const rootRef = useRef<HTMLDivElement>(null);
  const chromeKind = windowChromeKind();
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const [defaultCwd, setDefaultCwd] = useState<string>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingClosePane, setPendingClosePane] = useState<{ windowId: string; leafId: string } | null>(null);
  const browserClose = useRef<()=>void>(()=>{});
  const [rightPanel, setRightPanel] = useState(() => localStorage.getItem('aha.rightPanel.open') === '1');
  const [workstreamNavRequest, setWorkstreamNavRequest] = useState<WorkstreamRightNavRequest | null>(null);
  const [brainRequest, setBrainRequest] = useState<BrainPanelRequest | null>(null);
  const [filePreviewRequest, setFilePreviewRequest] = useState<FilePreviewRequest | null>(null);
  const [swarmRequest, setSwarmRequest] = useState<{ swarmId?: string; memberId?: string; nonce: number }>();
  const [workstreamRightTab, setWorkstreamRightTab] = useState<RightPanelTab>(() => readRightPanelTabForMode(localStorage, 'workstream'));
  const [projectRightTab, setProjectRightTab] = useState<RightPanelTab>(() => readRightPanelTabForMode(localStorage, 'project'));
  const [newWorkstream, setNewWorkstream] = useState<NewWorkstreamRequest | null>(null);
  const [quickJumpOpen, setQuickJumpOpen] = useState(false);
  const [landingBusy, setLandingBusy] = useState(false);
  // Center-stage tabs per context (a Workstream, or a standalone conversation / terminal).
  const [stageTabs, setStageTabsState] = useState<StageTabsState>(EMPTY_STAGE_TABS);
  const stageTabsRef = useRef(stageTabs);
  const setStageTabs = useCallback((update: StageTabsState | ((prev: StageTabsState) => StageTabsState)) => {
    const next = typeof update === 'function' ? update(stageTabsRef.current) : update;
    stageTabsRef.current = next;
    setStageTabsState(next);
  }, []);
  const [rightWidth, setRightWidth] = useState(() =>
    clampRightPanelWidth(Number(localStorage.getItem('aha.rightPanel.width')) || 360),
  );

  // Keep the Swarms / Workstreams behind open sub-agent tabs live while their panels are hidden.
  const watchedTargets = watchedStageTargets(stageTabs);
  const browserModel = useSyncExternalStore(stageWindowStore.subscribe, stageWindowStore.browserLayout);
  const bindings = browserModel?.tabs.filter(t => !t.archived).map(t => t.binding) ?? [];
  const watchedSwarmKey = [...new Set([...watchedTargets.swarmIds, ...bindings.map(b => b?.swarmId).filter(Boolean)])].join(',');
  const watchedWsKey = [...new Set([...watchedTargets.workstreamIds, ...bindings.map(b => b?.workstreamId).filter(Boolean)])].join(',');

  // Overview subscription covers terminal cwd/phase/exit/error without waking on background OSC titles.
  useSyncExternalStore(terminalSessionStore.subscribeOverview, terminalSessionStore.getOverviewSnapshot);
  const agents = useAgentStatuses();
  const agentSessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview);
  const previousSessions = useRef<string[]>([]);
  useEffect(() => {
    const live = new Set(agentSessions.filter(s => s.status !== 'closed').map(s => s.id));
    for (const id of previousSessions.current) if (!live.has(id)) webImageDrafts.drop(id);
    previousSessions.current = [...live];
  }, [agentSessions]);
  const subscribeWorkspaceWorkstreams = useCallback((listener: () => void) => {
    const offIndex = workstreamClient.subscribeIndex(listener);
    const offSpaces = watchedWsKey ? workstreamClient.subscribeSpaces(watchedWsKey.split(','), listener) : () => {};
    return () => { offIndex(); offSpaces(); };
  }, [watchedWsKey]);
  const workstreamState = useSyncExternalStore(subscribeWorkspaceWorkstreams, workstreamClient.getSnapshot);
  const workstreamSnapshot = workstreamState.snapshot;
  const subscribeWorkspaceSwarms = useCallback((listener: () => void) => {
    const offList = swarmClient.subscribeList(listener);
    const offDetails = watchedSwarmKey ? swarmClient.subscribeSwarms(watchedSwarmKey.split(','), listener) : () => {};
    return () => { offList(); offDetails(); };
  }, [watchedSwarmKey]);
  const swarmState = useSyncExternalStore(subscribeWorkspaceSwarms, swarmClient.getSnapshot);
  const activeWorkstream = workstreamSnapshot?.workstreams.find((ws) => ws.id === workstreamSnapshot.activeWorkstreamId) ?? null;
  // CLI tabs (terminals, conversations) and main-stage file / diff previews; legacy file tabs stay hidden.
  const windows = stage.windows.filter((win) => !win.archived && (win.localCliId || isStagePreviewWindow(win)));
  const archivedWindows = stage.windows.filter((win) => win.archived && (win.localCliId || isStagePreviewWindow(win)));
  const windowLineage = buildSidebarWindowLineage(windows, defaultCwd);
  const effectiveFolderByWinId = new Map(
    windowLineage.map((item) => [item.win.id, item.effectiveFolder]),
  );
  const windowFolder = (win: { id: string; cwd?: string }) =>
    effectiveFolderByWinId.get(win.id) ?? win.cwd ?? defaultCwd;
  const activeGlobalWin = windows.find((win) => win.id === stage.activeWindowId);
  const selectedCwd =
    cwd ?? (activeGlobalWin ? windowFolder(activeGlobalWin) : undefined) ?? defaultCwd;
  // Each project folder owns the CLIs opened in it plus child workers spawned beneath them.
  const folderLineage = filterLineageForFolder(windowLineage, selectedCwd);
  const folderWindows = folderLineage.map((item) => item.win);
  const lastActiveByFolder = useRef(new Map<string, string>());
  const navNonceRef = useRef(0);
  const rememberedId = selectedCwd ? lastActiveByFolder.current.get(selectedCwd.toLowerCase()) : undefined;
  const active =
    folderWindows.find((win) => win.id === stage.activeWindowId) ??
    folderWindows.find((win) => win.id === rememberedId) ??
    folderWindows.at(-1);
  const activeIsSession = active?.type === 'agent-session';
  const activeIsPreview = active?.type === 'file';
  // Only terminal tabs have PTY leaves; leaving these unset keeps PTY-only controls (search, split,
  // close confirmation) away from conversations and file / diff previews.
  const activeLeafId = active && isPtyStageWindow(active) ? stage.getActiveLeafId(active) : undefined;
  const activeLeafIds = active && isPtyStageWindow(active) ? stage.getWindowLeafIds(active.id) : [];
  const pendingCloseLeafId = pendingClosePane?.leafId;
  const subscribeActiveTerminalLeaves = useCallback(
    (listener: () => void) => terminalSessionStore.subscribeTerminals([activeLeafId, pendingCloseLeafId], listener),
    [activeLeafId, pendingCloseLeafId],
  );
  useSyncExternalStore(subscribeActiveTerminalLeaves, terminalSessionStore.getSnapshot);
  // The tab the main stage shows (the split's primary pane); null shows the landing.
  const stagePrimaryId = active && (activeIsSession || activeIsPreview || activeLeafId) ? active.id : null;
  // Visited tabs, for the titlebar ‹ › buttons.
  const navHistoryRef = useRef(EMPTY_NAV_HISTORY);
  const [, setNavVersion] = useState(0);
  const visitedId = active?.id;
  useEffect(() => {
    if (!visitedId) return;
    const next = navVisit(navHistoryRef.current, visitedId);
    if (next === navHistoryRef.current) return;
    navHistoryRef.current = next;
    setNavVersion((version) => version + 1);
  }, [visitedId]);
  // Main-stage split: stored as the person left it, shown only when it resolves against this stage.
  const [splitState, setSplitState] = useState<StageSplitState>(() => readStageSplit(localStorage));
  useEffect(() => writeStageSplit(localStorage, splitState), [splitState]);
  // Drop a secondary tab that closed elsewhere (sidebar, archive, worktree release). Wait for the
  // saved workspace: before it loads the tab list is the initial one and would drop every pair.
  const splitLiveKey = windows.map((win) => win.id).join('\n');
  useEffect(() => {
    if (!stageWindowStore.isHydrated()) return;
    const liveIds = splitLiveKey ? splitLiveKey.split('\n') : [];
    setSplitState((prev) => pruneStageSplit(prev, liveIds));
  }, [splitLiveKey]);
  const splitStateRef = useRef(splitState);
  splitStateRef.current = splitState;
  const recentPrimaryRef = useRef<{ current: string | null; previous: string | null }>({ current: null, previous: null });
  if (recentPrimaryRef.current.current !== stagePrimaryId) {
    recentPrimaryRef.current = { previous: recentPrimaryRef.current.current, current: stagePrimaryId };
  }
  const workstreamsOn = workstreamState.available && Boolean(workstreamSnapshot);
  const orchestratorWorkstreamOf = (windowId: string): string | null => {
    const win = windows.find((item) => item.id === windowId);
    if (!win || win.type !== 'agent-session' || !win.workerId) return null;
    const session = agentSessions.find((item) => item.id === win.workerId);
    if (session?.sessionRole === 'orchestrator' && session.workstreamId) return session.workstreamId;
    if (workstreamSnapshot?.orchestratorSessionId === win.workerId) return workstreamSnapshot.activeWorkstreamId ?? null;
    return null;
  };
  // Last known Orchestrator tab of each Workstream; a deleted Workstream's sessions vanish before its tab closes.
  const orchestratorWindowsRef = useRef(new Map<string, string>());
  for (const win of windows) {
    const owner = orchestratorWorkstreamOf(win.id);
    if (owner) orchestratorWindowsRef.current.set(win.id, owner);
  }
  const orchestratorWindowOf = (workstreamId: string) => windows.find((win) => orchestratorWorkstreamOf(win.id) === workstreamId);
  const stageContext = resolveStageContext({ activeWindowId: active?.id ?? null, orchestratorWorkstreamOf, state: stageTabs });
  const stageEntry = contextTabs(stageTabs, stageContext?.key);
  const stageFocus = resolveStageFocus(stageEntry, active?.id ?? null);
  const stageWorkstreamId = stageContext?.kind === 'workstream' ? stageContext.workstreamId : null;
  useForgeLinkSync(stageWorkstreamId ? `workstream:${stageWorkstreamId}` : active?.type === 'agent-session' && active.workerId ? `session:${active.workerId}` : null);
  const rightPanelMode: RightPanelMode = stageWorkstreamId ? 'workstream' : 'project';
  const nestedSwarmIds = useMemo(
    () => new Set(workstreamSnapshot?.workstreams.flatMap((ws) => ws.swarmSessionIds) ?? []),
    [workstreamSnapshot],
  );
  const activeStandaloneSwarmId = !stageWorkstreamId && activeIsSession && active?.workerId
    ? swarmState.swarms.find((sw) => sw.coordinatorSessionId === active.workerId && !nestedSwarmIds.has(sw.id))?.id ?? null
    : null;
  const hasStandaloneSwarm = Boolean(
    activeStandaloneSwarmId || (swarmRequest?.swarmId && !nestedSwarmIds.has(swarmRequest.swarmId)),
  );
  const rightTab: RightPanelTab = sanitizeViewForMode(
    rightPanelMode === 'workstream' ? workstreamRightTab : projectRightTab,
    rightPanelMode,
    { hasSwarm: hasStandaloneSwarm },
  );
  const rightPanelModeRef = useRef<RightPanelMode>(rightPanelMode);
  rightPanelModeRef.current = rightPanelMode;
  useEffect(() => {
    if (!stageWorkstreamId || !workstreamSnapshot) return;
    if (workstreamSnapshot.activeWorkstreamId === stageWorkstreamId) return;
    if (!workstreamSnapshot.workstreams.some((ws) => ws.id === stageWorkstreamId)) return;
    void workstreamClient.setActive(stageWorkstreamId);
  }, [stageWorkstreamId, workstreamSnapshot?.activeWorkstreamId, workstreamSnapshot?.workstreams]);
  // Event listeners and the right panel call this before the implementation below is (re)assigned.
  const openAgentInStageImpl = useRef<(target: StageAgentTarget) => void>(() => {});
  const openAgentInStage = useStableCallback((target: StageAgentTarget) => openAgentInStageImpl.current(target));
  // The conversation / terminal tab the person last worked in here; a preview tab never replaces it,
  // so code picked in a stage preview still defaults to the conversation it came from.
  const lastWorkTabByFolder = useRef(new Map<string, string>());
  const folderKey = selectedCwd?.toLowerCase() ?? '';
  if (active && !activeIsPreview) lastWorkTabByFolder.current.set(folderKey, active.id);
  const rememberedWork = lastWorkTabByFolder.current.get(folderKey);
  const workTabId = active && !activeIsPreview
    ? active.id
    : (folderWindows.some((win) => win.id === rememberedWork) ? rememberedWork! : null);
  const activeLeafState = activeLeafId ? terminalSessionStore.getState(activeLeafId) : undefined;
  const pendingLeafState = pendingClosePane
    ? terminalSessionStore.getState(pendingClosePane.leafId)
    : undefined;
  const searchShortcut = getTerminalSearchShortcutLabel();
  const activePaneCwd =
    activeLeafState?.cwd ??
    (activeLeafId ? active?.panes?.[activeLeafId]?.cwd : undefined) ??
    active?.cwd;
  // Orchestrators of Workstreams without a repo there (the default one runs in the home folder) live
  // in an internal folder; it is a project only if the person added it or opened something else there.
  const internalCwds = internalOrchestratorCwds(workstreamSnapshot?.workstreams ?? []);
  const isOrchestratorWindow = (win: { type: string; workerId?: string }) =>
    win.type === 'agent-session' && agentSessions.some((item) => item.id === win.workerId && item.sessionRole === 'orchestrator');
  const isInternalOnly = (path: string) =>
    isInternalFolder(path, internalCwds, directories)
    && windowLineage.every((item) => !item.effectiveFolder || !isSamePath(item.effectiveFolder, path) || isOrchestratorWindow(item.win));
  const folders = [
    ...directories,
    ...windowLineage.flatMap((item) => {
      const folder = item.effectiveFolder;
      if (!folder || (item.depth > 0 && isAutoManagedWorktreeFolder(folder))) return [];
      if (isAutoManagedWorktreeFolder(folder) && !directories.some((d) => isSamePath(d, folder))) {
        return [];
      }
      return [folder];
    }),
    ...(selectedCwd && !isAutoManagedWorktreeFolder(selectedCwd) ? [selectedCwd] : []),
  ].reduce<string[]>(
    (list, path) => (list.some((item) => isSamePath(item, path)) || isInternalOnly(path) ? list : [...list, path]),
    [],
  );

  // Sidebar and launchers show every known project; project scope filter lets the user narrow on demand.
  const projectFolders = uniqueFolders(
    folders,
    (workstreamSnapshot?.workstreams ?? []).filter((ws) => ws.status !== 'archived').flatMap((ws) => ws.repos.map((repo) => repo.rootPath)),
  );

  const windowAgentStatus = (win: { id: string }) =>
    pickAttentionStatus(stage.getWindowLeafIds(win.id).map((leafId) => agents.get(ptyIdForLeaf(leafId))));
  /** The page covering the stage, opened from the sidebar; at most one. */
  const [center, setCenter] = useState<'activity' | 'review' | null>(null);
  const activityOpen = center === 'activity';
  const activityTerminals: ActivityTerminalInput[] = windows.filter((win) => isPtyStageWindow(win)).flatMap((win) =>
    stage.getWindowLeafIds(win.id).flatMap((leafId) => {
      const ptyId = ptyIdForLeaf(leafId);
      const status = agents.get(ptyId);
      if (!status) return [];
      const leafCwd = terminalSessionStore.getState(leafId)?.cwd ?? win.panes?.[leafId]?.cwd ?? win.cwd ?? null;
      return [{ ptyId, title: win.title, cliId: win.localCliId ?? null, cwd: leafCwd, status }];
    }),
  );
  const activityFeed = useActivityFeed({ expanded: activityOpen, terminals: activityTerminals, projects: projectFolders });
  const [activityFocus, setActivityFocus] = useState<{ id: string; nonce: number } | null>(null);
  /** The page the person jumped to a conversation from, until they go back or dismiss it. */
  const [returnTo, setReturnTo] = useState<typeof center>(null);
  const activePtyId = activeLeafId ? ptyIdForLeaf(activeLeafId) : undefined;
  const activeAgent = activePtyId ? agents.get(activePtyId) : null;
  const ptyTargets: PtyPromptTarget[] = folderWindows.filter((win) => isPtyStageWindow(win)).flatMap((win) => {
    const leafIds = stage.getWindowLeafIds(win.id);
    return leafIds.map((leafId, index): PtyPromptTarget => {
      const pane = win.panes?.[leafId];
      const cliId = pane?.localCliId ?? win.localCliId;
      const status = agents.get(ptyIdForLeaf(leafId)) ?? null;
      const isAgent = Boolean(cliId && cliId !== 'shell');
      return {
        kind: 'pty',
        key: `pty:${ptyIdForLeaf(leafId)}`,
        ptyId: ptyIdForLeaf(leafId),
        windowId: win.id,
        leafId,
        label: `${pane?.title ?? win.title}${leafIds.length > 1 ? ` · 窗格 ${index + 1}` : ''}`,
        agentName: isAgent ? agentDisplayName(cliId) : '',
        cwd: terminalSessionStore.getState(leafId).cwd ?? pane?.cwd ?? win.cwd,
        cliId: isAgent ? cliId : undefined,
        isAgent,
        isActive: win.id === workTabId && leafId === stage.getActiveLeafId(win),
        status,
      };
    });
  });
  // Desktop conversations of this project and the active Workstream's Orchestrator (writable only).
  const sessionTargets = collectSessionTargets({
    sessions: agentSessions,
    windows: stage.windows,
    folderWindowIds: new Set(folderWindows.map((win) => win.id)),
    workTabId,
    folder: selectedCwd,
    workstream: activeWorkstream,
    workstreamReadOnly: Boolean(workstreamSnapshot?.readOnly),
    orchestratorSessionId: workstreamSnapshot?.orchestratorSessionId ?? null,
  });
  const agentTargetsLatest: AgentPromptTarget[] = [...sessionTargets, ...ptyTargets];

  // Rebuilt every render; kept stable while nothing changed so the memoized right panel can skip.
  const agentTargets = useShallowStableRecords(agentTargetsLatest) as AgentPromptTarget[];
  const panelCwd = activePaneCwd ?? selectedCwd;
  const commandSignal = [
    activeLeafId ?? '',
    activeLeafState?.commandRunning ? 'run' : 'idle',
    activeLeafState?.lastExitCode ?? '',
    activeLeafState?.lastDurationMs ?? '',
  ].join('|');

  const firstPreviewSignal = useRef(true);
  useEffect(() => {
    if (firstPreviewSignal.current) {
      firstPreviewSignal.current = false;
      return;
    }
    if (!rightPanel) previewRefreshSignal.bump();
  }, [commandSignal]);

  const toggleRightPanel = useCallback((next?: boolean) => {
    browserClose.current();
    setRightPanel((value) => {
      const open = next ?? !value;
      localStorage.setItem('aha.rightPanel.open', open ? '1' : '0');
      return open;
    });
  }, []);

  const changeRightTab = useCallback((tab: RightPanelTab, targetMode?: RightPanelMode) => {
    const mode = targetMode ?? rightPanelModeRef.current;
    writeRightPanelTabForMode(localStorage, mode, tab);
    if (mode === 'workstream') setWorkstreamRightTab(tab);
    else setProjectRightTab(tab);
  }, []);

  const changeRightWidth = useCallback((width: number, persist: boolean) => {
    const next = clampRightPanelWidth(width);
    setRightWidth(next);
    if (persist) localStorage.setItem('aha.rightPanel.width', String(next));
  }, []);

  useEffect(() => {
    if (!rightPanel) return;
    const onResize = () => setRightWidth((width) => clampRightPanelWidth(width));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [rightPanel]);

  useEffect(() => {
    setSearchOpen(false);
  }, [active?.id]);

  // Keep the store's active window (used by voice input) in step with the folder view.
  const globalActiveIsCli = windows.some((win) => win.id === stage.activeWindowId);
  useEffect(() => {
    if (active) {
      if (selectedCwd) lastActiveByFolder.current.set(selectedCwd.toLowerCase(), active.id);
      if (stage.activeWindowId !== active.id) stage.setActiveWindow(active.id);
    } else if (globalActiveIsCli) {
      stage.setActiveWindow('activity-default');
    }
  }, [active?.id, selectedCwd, stage.activeWindowId, globalActiveIsCli]);

  useEffect(() => {
    if (!pendingClosePane) return;
    if (
      !active ||
      pendingClosePane.windowId !== active.id ||
      !activeLeafIds.includes(pendingClosePane.leafId) ||
      !shouldConfirmPaneClose(pendingLeafState)
    ) {
      setPendingClosePane(null);
    }
  }, [active, activeLeafIds, pendingClosePane, pendingLeafState]);

  // Looking at a pane counts as reading it; acknowledge once the app window has focus.
  useEffect(() => {
    if (!activePtyId || !activeAgent?.unread) return;
    const ack = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) agentStatusClient.acknowledge(activePtyId);
    };
    ack();
    return subscribeDocumentReturn(ack);
  }, [activePtyId, activeAgent?.unread, activeAgent?.updatedAt]);

  const agentEventsRef = useRef<{
    focus: (ptyId: string) => void;
    attention: (ptyId: string, message: string) => void;
  }>();
  agentEventsRef.current = {
    focus: (ptyId) => {
      const hit = findLeafByPtyId(ptyId);
      if (!hit) return;
      setCenter(null);
      const folder = windowFolder(hit.win);
      if (folder) selectFolder(folder);
      stage.setActiveWindow(hit.win.id);
      stage.focusPane(hit.win.id, hit.leafId);
    },
    attention: (ptyId, message) => {
      if (ptyId === activePtyId && document.hasFocus()) return;
      const hit = findLeafByPtyId(ptyId);
      if (!hit) return;
      const folder = windowFolder(hit.win);
      toast.info(`${folder ? `${folderName(folder)} · ` : ''}${hit.win.title}：${message}`);
    },
  };

  useEffect(() => {
    const offFocus = agentStatusClient.onFocusRequest((ptyId) => agentEventsRef.current?.focus(ptyId));
    const offAttention = agentStatusClient.onAttention((status) =>
      agentEventsRef.current?.attention(status.ptyId, agentStatusLabel(status)),
    );
    return () => {
      offFocus();
      offAttention();
    };
  }, []);

  useEffect(() => {
    const onOpenSwarm = (event: Event) => {
      const detail = (event as CustomEvent<{ swarmId?: string; memberId?: string }>).detail ?? {};
      // A member's session opens as a center-stage tab next to its coordinator, not in the panel.
      if (detail.swarmId && detail.memberId) {
        const mirror = workstreamClient.getSnapshot().snapshot?.agents.find((a) => a.swarmSessionId === detail.swarmId && a.swarmMemberId === detail.memberId);
        openAgentInStage({ kind: 'swarm-member', swarmId: detail.swarmId, memberId: detail.memberId, workstreamId: mirror?.workstreamId ?? null });
        return;
      }
      navNonceRef.current += 1;
      setSwarmRequest({ ...detail, nonce: navNonceRef.current });
      changeRightTab('swarm');
      toggleRightPanel(true);
    };
    // Task / document / agent chips and tool cards route directly to the right-panel Workstream tabs.
    const onOpenWorkstream = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId?: string; path?: string; heading?: string | null; agentId?: string; settings?: boolean; workstreamId?: string | null }>).detail ?? {};
      const workstreamId = detail.workstreamId ?? null;
      navNonceRef.current += 1;
      const nonce = navNonceRef.current;
      if (detail.taskId) {
        setWorkstreamNavRequest({ kind: 'task', workstreamId, taskId: detail.taskId, nonce });
      } else if (detail.path) {
        setWorkstreamNavRequest({ kind: 'doc', workstreamId, path: detail.path, heading: detail.heading ?? null, nonce });
      } else if (detail.agentId) {
        const ownerId = workstreamId ?? workstreamClient.getSnapshot().snapshot?.activeWorkstreamId ?? null;
        if (ownerId) openAgentInStage({ kind: 'workstream-agent', workstreamId: ownerId, agentId: detail.agentId });
        return;
      } else if (detail.settings) {
        setWorkstreamNavRequest({ kind: 'settings', workstreamId, nonce });
      } else {
        return;
      }
      changeRightTab('swarm', 'workstream');
      toggleRightPanel(true);
    };
    window.addEventListener(OPEN_SWARM_EVENT, onOpenSwarm);
    window.addEventListener(OPEN_WORKSTREAM_TASK_EVENT, onOpenWorkstream);
    window.addEventListener(OPEN_WORKSTREAM_DOC_EVENT, onOpenWorkstream);
    window.addEventListener(OPEN_WORKSTREAM_AGENT_EVENT, onOpenWorkstream);
    window.addEventListener(OPEN_WORKSTREAM_SETTINGS_EVENT, onOpenWorkstream);
    return () => {
      window.removeEventListener(OPEN_SWARM_EVENT, onOpenSwarm);
      window.removeEventListener(OPEN_WORKSTREAM_TASK_EVENT, onOpenWorkstream);
      window.removeEventListener(OPEN_WORKSTREAM_DOC_EVENT, onOpenWorkstream);
      window.removeEventListener(OPEN_WORKSTREAM_AGENT_EVENT, onOpenWorkstream);
      window.removeEventListener(OPEN_WORKSTREAM_SETTINGS_EVENT, onOpenWorkstream);
    };
  }, [changeRightTab, toggleRightPanel, openAgentInStage]);

  useEffect(() => onOpenBrain((detail) => {
    navNonceRef.current += 1;
    setBrainRequest({ ...detail, nonce: navNonceRef.current });
    changeRightTab('memory');
    toggleRightPanel(true);
  }), [changeRightTab, toggleRightPanel]);

  useEffect(() => onOpenFilePreview((detail) => {
    navNonceRef.current += 1;
    setFilePreviewRequest({ ...detail, nonce: navNonceRef.current });
    changeRightTab('files');
    toggleRightPanel(true);
  }), [changeRightTab, toggleRightPanel]);

  useEffect(() => {
    const offs = watchedSwarmKey ? watchedSwarmKey.split(',').map((id) => swarmClient.watch(id)) : [];
    return () => offs.forEach((off) => off());
  }, [watchedSwarmKey]);
  useEffect(() => {
    const offs = watchedWsKey ? watchedWsKey.split(',').map((id) => workstreamClient.watchSpace(id)) : [];
    return () => offs.forEach((off) => off());
  }, [watchedWsKey]);

  // Tabs of closed preview windows, closed conversations and gone or archived Workstreams disappear.
  const liveWindowKey = windows.map((win) => win.id).join('|');
  const liveWorkstreamKey = (workstreamSnapshot?.workstreams ?? []).filter((ws) => ws.status !== 'archived').map((ws) => ws.id).join('|');
  useEffect(() => {
    const ids = new Set(liveWindowKey ? liveWindowKey.split('|') : []);
    const liveWs = new Set(liveWorkstreamKey ? liveWorkstreamKey.split('|') : []);
    const snapshotLoaded = Boolean(workstreamClient.getSnapshot().snapshot);
    if (snapshotLoaded) {
      const existing = new Set(workstreamClient.getSnapshot().snapshot?.workstreams.map(ws=>'ws:'+ws.id));
      forgetBrowserTabs(t=>t.scope.startsWith('ws:') && !existing.has(t.scope));
    }
    setStageTabs((prev) => {
      let next = pruneStageTabs(prev, (tab) => tab.kind !== 'preview' || ids.has(tab.windowId));
      for (const key of Object.keys(next)) {
        const ctx = parseStageContext(key);
        if (ctx?.kind === 'window' && !ids.has(ctx.windowId)) next = forgetStageContext(next, key);
        if (ctx?.kind === 'workstream' && snapshotLoaded && !liveWs.has(ctx.workstreamId)) next = forgetStageContext(next, key);
      }
      return next;
    });
  }, [liveWindowKey, liveWorkstreamKey, setStageTabs]);

  // Companion CLI terminal control can spawn worktree terminals host-side; surface them as windows.
  useEffect(() => {
    const api = window.vibeMeet.shellPty?.onCompanionPaneSpawned;
    if (!api) return;
    return api((event) => {
      const leafId = leafIdForSpawnedPty(event.ptyId);
      if (!leafId) return;
      void stageWindowStore.createWindow('terminal', {
        windowId: leafId,
        cwd: event.cwd,
        title: event.branch ? `工作树 · ${event.branch}` : '工作树终端',
        ...(event.cliId ? { localCliId: event.cliId } : {}),
        activate: false,
      });
    });
  }, []);

  // One app-wide scan feeds the + menu, the launch dialog and the home folder used here.
  useEffect(() => {
    let cancelled = false;
    void launcherCatalog.ready().then((state) => {
      if (!cancelled && state.defaultCwd) setDefaultCwd(state.defaultCwd);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /**
   * Shows a folder. A folder already listed keeps its place; an internal Orchestrator folder is only
   * remembered when the person picked it explicitly.
   */
  const selectFolder = (path: string, explicit = false) => {
    setCwd(path);
    localStorage.setItem('aha.terminal.cwd', path);
    if (!explicit && isInternalFolder(path, internalCwds, directories)) return;
    setDirectories((previous) => {
      const next = rememberProjectDirectory(previous, path);
      if (next.length !== previous.length) localStorage.setItem('aha.terminal.directories', JSON.stringify(next));
      return next;
    });
  };

  const addFolder = async () => {
    const selected = await pickCwd(selectedCwd);
    if (selected) selectFolder(selected, true);
  };

  /** The selected folder when it is a project of the person's (not an internal Orchestrator folder). */
  const landingFolder = selectedCwd && !isInternalFolder(selectedCwd, internalCwds, directories) ? selectedCwd : undefined;
  // The home folder is only where the workspace falls back to; the quick start never offers it as a project.
  const isHomeFolder = (path: string) => Boolean(defaultCwd) && path.replace(/[\\/]+$/, '').toLowerCase() === defaultCwd!.replace(/[\\/]+$/, '').toLowerCase();
  const quickStartFolder = landingFolder && !isHomeFolder(landingFolder) ? landingFolder : undefined;

  const overlayOpen = Boolean(overlay);
  const quickStartOpen = Boolean(quickStart?.open);
  // Settings, the quick start, the activity center and code review cover the stage; keys and tool buttons must not reach the tab underneath.
  const stageCovered = overlayOpen || center !== null || quickStartOpen;
  useEffect(() => {
    if (center) setReturnTo((page) => (page === center ? null : page));
  }, [center]);
  const showReturn = returnTo !== null && center === null && !overlayOpen;
  const toggleCenter = (page: 'activity' | 'review') => {
    if (overlayOpen) onCloseOverlay?.();
    setCenter((open) => (open === page && !overlayOpen ? null : page));
  };
  const toggleActivity = () => toggleCenter('activity');
  const toggleCodeReview = () => toggleCenter('review');
  const dismissOverlay = (keepQuickStart = false) => {
    setCenter(null);
    if (overlayOpen) onCloseOverlay?.();
    if (quickStartOpen && !keepQuickStart) quickStart?.onClose('dismiss');
  };

  const openNewWorkstream = (
    prefill: { cwd?: string | undefined; orchestratorCli?: string | null; fromQuickStart?: boolean } = {},
  ) => {
    // The form opened from the quick start sits on top of it, so cancelling returns there.
    dismissOverlay(prefill.fromQuickStart === true);
    navNonceRef.current += 1;
    const path = prefill.cwd && !isInternalFolder(prefill.cwd, internalCwds, directories) && !isHomeFolder(prefill.cwd) ? prefill.cwd : undefined;
    setQuickJumpOpen(false);
    setNewWorkstream({
      nonce: navNonceRef.current,
      ...(path ? { repo: path } : {}),
      ...(prefill.orchestratorCli ? { orchestratorCli: prefill.orchestratorCli } : {}),
      ...(prefill.fromQuickStart ? { source: 'quick-start' as const } : {}),
    });
  };

  function findLeafByPtyId(ptyId: string) {
    for (const win of windows) {
      const leafId = stage.getWindowLeafIds(win.id).find((id) => ptyIdForLeaf(id) === ptyId);
      if (leafId) return { win, leafId };
    }
    return null;
  }

  // After code context went to a target: show that tab so the person sees it land.
  const focusAgentTarget = useStableCallback((target: AgentPromptTarget, delivery: AgentPromptDelivery) => {
    if (target.kind === 'pty') {
      stage.setActiveWindow(target.windowId);
      stage.focusPane(target.windowId, target.leafId);
      return;
    }
    if (delivery === 'paste') composerFocusRequests.request(target.sessionId);
    if (target.windowId) {
      selectTab(target.windowId);
      return;
    }
    const ws = workstreamSnapshot?.workstreams.find((item) => item.id === target.workstreamId);
    if (target.role === 'orchestrator' && ws) openOrchestratorSession(target.sessionId, ws.orchestratorCwd, target.cliId, ws.id);
  });

  // The tab belongs to the project holding the file (never an internal Orchestrator folder); the
  // workspace shows that project, otherwise the folder-sync effect would bounce the activation back.
  const openPreviewInStage = useStableCallback((preview: StagePreview) => {
    dismissOverlay();
    // The preview becomes a tab of the Workstream (or conversation) it was opened from.
    const ownerCtx = stageContext && !(stageContext.kind === 'window' && active?.type === 'file' && active.id === stageContext.windowId)
      ? stageContext.key
      : null;
    const owner = resolvePreviewOwner({
      rootPath: preview.rootPath,
      selectedCwd,
      projectFolders: folders,
      internalCwds,
      existingCwd: stageWindowStore.findPreview(preview)?.cwd,
    });
    const showFolder = () => {
      const folder = buildSidebarWindowLineage([{ id: 'preview', cwd: owner }], defaultCwd)[0]?.effectiveFolder ?? owner;
      if (!selectedCwd || !isSamePath(folder, selectedCwd)) selectFolder(folder);
    };
    showFolder();
    void stageWindowStore.openPreview(preview, owner).then((id) => {
      if (!id) {
        toast.error('路径过长，无法在主舞台打开这个预览');
        return;
      }
      if (ownerCtx) setStageTabs((prev) => openPreviewTab(prev, ownerCtx, id));
      // Re-assert both once the tab exists, in case a render in between restored the old folder's tab.
      showFolder();
      stage.setActiveWindow(id);
    });
  });

  // Opens a preview in the secondary split pane; the active conversation / terminal stays primary.
  const openPreviewInSplit = useStableCallback((preview: StagePreview) => {
    dismissOverlay();
    const primaryAtOpen = stagePrimaryId;
    if (!primaryAtOpen) {
      openPreviewInStage(preview);
      return;
    }
    const ownerCtx = stageContext && !(stageContext.kind === 'window' && active?.type === 'file' && active.id === stageContext.windowId)
      ? stageContext.key
      : null;
    const owner = resolvePreviewOwner({
      rootPath: preview.rootPath,
      selectedCwd,
      projectFolders: folders,
      internalCwds,
      existingCwd: stageWindowStore.findPreview(preview)?.cwd,
    });
    const candidates = splitCandidateIds;
    const preferred = [recentPrimaryRef.current.previous, workTabId];
    void stageWindowStore.openPreview(preview, owner, { activate: false }).then((id) => {
      if (!id) {
        toast.error('路径过长，无法在主舞台打开这个预览');
        return;
      }
      // Recorded without focusing it, so the Workstream strip lists it and the split can show it.
      if (ownerCtx) setStageTabs((prev) => openPreviewTab(prev, ownerCtx, id, false));
      const ids = candidates.includes(id) ? candidates : [...candidates, id];
      applySplitResult(openInStageSplit(splitStateRef.current, primaryAtOpen, id, ids, preferred));
    });
  });

  const closeStageTab = useStableCallback((id: string) => closeTab(id));
  const previewActions = useMemo(() => ({
    agentTargets,
    onAgentPromptSent: focusAgentTarget,
    onClose: closeStageTab,
  }), [agentTargets, focusAgentTarget, closeStageTab]);

  const forgetFolder = (path: string) => {
    forgetBrowserTabs(t => t.scope === 'project:'+path || Boolean(t.cwd && isPathInside(path,t.cwd)));
    setDirectories((previous) => {
      const next = previous.filter((item) => !isPathInside(path, item));
      localStorage.setItem('aha.terminal.directories', JSON.stringify(next));
      return next;
    });
    if (cwd && isPathInside(path, cwd)) {
      setCwd(undefined);
      localStorage.removeItem('aha.terminal.cwd');
    }
    sidebarUndoStore.push({
      label: '已移除项目',
      detail: `已从列表移除「${folderName(path)}」`,
      undo: () => selectFolder(path, true),
    });
  };

  const openTerminalAt = (path: string) => {
    setCenter(null);
    selectFolder(path);
    stage.createWindow('terminal', {
      localCliId: 'shell',
      shellId: 'default',
      cwd: path,
      title: '终端',
    });
  };

  const openTerminalHere = () => {
    dismissOverlay();
    const path = landingFolder ?? projectFolders[0] ?? defaultCwd;
    if (path) openTerminalAt(path);
  };

  const toggleSidebar = useCallback(() => {
    setSidebar((open) => {
      writeSidebarCollapsed(localStorage, open);
      return !open;
    });
  }, []);

  const commitSidebarWidth = useCallback((width: number) => {
    setSidebarWidth(writeSidebarWidth(localStorage, width));
  }, []);

  const toggleProject = (path: string) => {
    setCollapsedProjects((previous) => {
      const next = toggleCollapsedProject(previous, path);
      writeCollapsedProjects(localStorage, next);
      return next;
    });
  };

  const sessionAgents = launcherAgents(catalog, 'session').filter((agent) => canLaunchAgent(agent, 'session') && isCliEnabled(agent.id, prefs));
  const defaultSessionAgentId = resolveDefaultAgent(prefs.defaultSessionCli, sessionAgents, 'session');
  const defaultSessionAgent = sessionAgents.find((agent) => agent.id === defaultSessionAgentId) ?? null;

  const [terminalStart, setTerminalStart] = useState<{ agent: LauncherAgent; path: string } | null>(null);
  const startingConversation = useRef(false);
  const hasDraft = (sessionId: string) => {
    const draft = composerDrafts.get(sessionId);
    return Boolean(draft.text.trim() || draft.attachments.length || webImageDrafts.get(sessionId).length);
  };
  const openConversation = async (provider: AgentDriverId, cwd: string): Promise<string | null> => {
    const res = await launchDesktopSession({ provider, cwd });
    if (!res.ok) {
      toast.error(res.error);
      return null;
    }
    const { windows: open, activeWindowId } = stageWindowStore.getSnapshot();
    const shown = [activeWindowId, splitStateRef.current.secondaryId];
    for (const win of abandonedEmptyTabs(open, agentSessionClient.getOverview(), { shown, hasDraft })) {
      void window.vibeMeet?.agentSessions?.close({ id: win.workerId! });
      timelineSnapshotStore.forget(win.workerId!);
      void stageWindowStore.closeWindow(win.id);
    }
    return res.sessionId ?? null;
  };
  /** The person's default agent; says so when there is none. `desktopOnly`: a terminal cannot take a draft. */
  const defaultAgent = async (desktopOnly = false): Promise<LauncherAgent | null> => {
    const ready = await launcherCatalog.ready();
    const agents = launcherAgents(ready, 'session').filter((agent) =>
      canLaunchAgent(agent, 'session') && isCliEnabled(agent.id, prefs) && (!desktopOnly || (agent.desktop && agent.driverId)));
    const agent = agents.find((item) => item.id === resolveDefaultAgent(prefs.defaultSessionCli, agents, 'session'));
    if (agent) return agent;
    toast.error('没有找到可用的 Agent，请先安装并登录 Codex、Claude Code 等 CLI。');
    quickStart?.onOpen();
    return null;
  };
  /** 「新建对话」: opens the default agent in this folder right away, or returns to a conversation still empty there. */
  const startConversation = async (cwd: string | undefined) => {
    if (startingConversation.current) return;
    startingConversation.current = true;
    try {
      dismissOverlay();
      setQuickJumpOpen(false);
      const agent = await defaultAgent();
      if (!agent) return;
      // An Orchestrator's internal folder is no project: fall back to the first known one, or ask.
      const path = (cwd && !isInternalFolder(cwd, internalCwds, directories) ? cwd : projectFolders[0]) ?? await pickCwd(defaultCwd);
      if (!path) return;
      selectFolder(path, true);
      if (resolveSessionSurface(agent, prefs, agentSessionClient.available()) === 'terminal' || !agent.driverId) {
        setTerminalStart({ agent, path });
        return;
      }
      const empty = reusableEmptyTab(windows, agentSessions, {
        cwd: path, provider: agent.driverId, hasDraft,
      });
      if (empty?.workerId) {
        composerFocusRequests.request(empty.workerId);
        stage.setActiveWindow(empty.id);
        return;
      }
      await openConversation(agent.driverId, path);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    } finally {
      startingConversation.current = false;
    }
  };

  const quickChat = (agent: LauncherAgent, path: string) => {
    setCenter(null);
    selectFolder(path, true);
    const surface = resolveSessionSurface(agent, prefs);
    if (surface === 'desktop' && agent.driverId) {
      void openConversation(agent.driverId, path);
    } else {
      void launchTerminalAgent(agent, path);
    }
  };

  const bindProject = async (path: string, workstreamId: string, title: string) => {
    const res = await getWorkstreamTransport().bindRepo({ workstreamId, repoPath: path });
    if (!res.ok) return toast.error(res.error || '绑定失败');
    toast.success(`已将 ${folderName(path)} 绑定到「${title}」`);
    void workstreamClient.refresh();
  };

  const unbindProject = async (path: string, workstreamId: string, repoId: string, title: string) => {
    const res = await getWorkstreamTransport().unbindRepo({ workstreamId, repoId });
    if (!res.ok) return toast.error(res.error || '解绑失败');
    toast.success(`已将 ${folderName(path)} 从「${title}」解绑`);
    void workstreamClient.refresh();
  };

  const copyPath = async (path: string) => {
    try {
      if (window.vibeMeet?.writeClipboardText) await window.vibeMeet.writeClipboardText(path);
      else await navigator.clipboard.writeText(path);
      toast.success('已复制路径');
    } catch {
      toast.error('复制路径失败');
    }
  };

  const projectMenuModel = (path: string): ProjectMenuModel => {
    const bind = projectBindAction(path, activeWorkstream, Boolean(workstreamSnapshot?.readOnly));
    return {
      defaultAgent: defaultSessionAgent,
      agents: sessionAgents,
      bind,
      onQuickChat: (agent) => quickChat(agent, path),
      onOpenTerminal: () => openTerminalAt(path),
      onBind: () => { if (bind?.kind === 'bind') void bindProject(path, bind.workstreamId, bind.title); },
      onUnbind: () => { if (bind?.kind === 'unbind') void unbindProject(path, bind.workstreamId, bind.repoId, bind.title); },
      onCopyPath: () => void copyPath(path),
      onForget: () => forgetFolder(path),
    };
  };

  const worktreeActionsLatest: WorktreeHostActions = {
    openTerminal: openTerminalAt,
    selectProject: selectFolder,
    countTerminalsIn: (path) => terminalPanesInside(path).length,
    releaseTerminalsIn: async (path) => {
      const hits = terminalPanesInside(path);
      const closedWindows = new Set<string>();
      for (const hit of hits) {
        if (hit.all) {
          if (closedWindows.has(hit.windowId)) continue;
          closedWindows.add(hit.windowId);
          await stageWindowStore.closeWindow(hit.windowId);
        } else {
          await stageWindowStore.closePane(hit.windowId, hit.leafId);
        }
      }
      return hits.length;
    },
    forgetProject: forgetFolder,
    pickDirectory: pickCwd,
  };
  const worktreeActionsRef = useRef(worktreeActionsLatest);
  useLayoutEffect(() => {
    worktreeActionsRef.current = worktreeActionsLatest;
  });
  // One object for the panel's lifetime; each call runs the latest closure.
  const worktreeActions = useMemo<WorktreeHostActions>(() => ({
    openTerminal: (path) => worktreeActionsRef.current.openTerminal(path),
    selectProject: (path) => worktreeActionsRef.current.selectProject(path),
    countTerminalsIn: (path) => worktreeActionsRef.current.countTerminalsIn(path),
    releaseTerminalsIn: (path) => worktreeActionsRef.current.releaseTerminalsIn(path),
    forgetProject: (path) => worktreeActionsRef.current.forgetProject(path),
    pickDirectory: (initial) => worktreeActionsRef.current.pickDirectory(initial),
  }), []);
  const consumeSwarmRequest = useCallback((nonce: number) => setSwarmRequest((curr) => (curr?.nonce === nonce ? undefined : curr)), []);
  const consumeWorkstreamNavRequest = useCallback((nonce: number) => setWorkstreamNavRequest((curr) => (curr?.nonce === nonce ? null : curr)), []);
  const consumeFilePreviewRequest = useCallback((nonce: number) => setFilePreviewRequest((curr) => (curr?.nonce === nonce ? null : curr)), []);
  const consumeBrainRequest = useCallback((nonce: number) => setBrainRequest((curr) => (curr?.nonce === nonce ? null : curr)), []);
  const closeRightPanel = useCallback(() => toggleRightPanel(false), [toggleRightPanel]);

  const openOrchestratorSession = (sessionId: string, orchestratorCwd: string, cliId?: string, workstreamId?: string) => {
    const existing = windows.find((win) => win.type === 'agent-session' && win.workerId === sessionId);
    // The tab icon is the Orchestrator's real driver, not a Codex default. Callers often just
    // switched the active Workstream, so read the client's current snapshot, not this render's.
    const latest = workstreamClient.getSnapshot().snapshot;
    const ownerId = workstreamId ?? latest?.activeWorkstreamId;
    const localCliId = cliId
      ?? agentSessionClient.getSnapshot().find((item) => item.id === sessionId)?.provider
      ?? latest?.agents.find((agent) => agent.role === 'orchestrator' && agent.workstreamId === ownerId)?.cliId
      ?? 'codex';
    dismissOverlay();
    // Showing the folder must not add an internal Orchestrator folder to the project list.
    setCwd(orchestratorCwd);
    if (existing) {
      if (existing.localCliId !== localCliId) stageWindowStore.retargetAgentSession(existing.id, { workerId: sessionId, localCliId });
      stage.setActiveWindow(existing.id);
    } else {
      void stageWindowStore.createWindow('agent-session', { cwd: orchestratorCwd, workerId: sessionId, localCliId, title: 'Orchestrator' });
    }
  };

  const enterOrchestrator = async (workstream: Workstream) => {
    if (landingBusy) return;
    setLandingBusy(true);
    try {
      if (workstream.id !== workstreamSnapshot?.activeWorkstreamId) {
        const error = await workstreamClient.setActive(workstream.id);
        if (error) return handleNotify(error);
      }
      const res = await getWorkstreamTransport().ensureOrchestrator({ workstreamId: workstream.id });
      if (!res.ok) return handleNotify(res.error);
      composerFocusRequests.request(res.sessionId);
      openOrchestratorSession(res.sessionId, workstream.orchestratorCwd, undefined, workstream.id);
    } finally {
      setLandingBusy(false);
    }
  };

  // Orchestrator pills on message cards open that Workstream's Orchestrator conversation.
  const openOrchestratorOf = useStableCallback((workstreamId: string) => {
    const workstream = workstreamClient.getSnapshot().snapshot?.workstreams.find((item) => item.id === workstreamId);
    if (workstream) void enterOrchestrator(workstream);
  });
  useEffect(() => {
    const onOpen = (event: Event) => {
      const workstreamId = (event as CustomEvent<{ workstreamId?: string }>).detail?.workstreamId;
      if (workstreamId) openOrchestratorOf(workstreamId);
    };
    window.addEventListener(OPEN_WORKSTREAM_ORCHESTRATOR_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_WORKSTREAM_ORCHESTRATOR_EVENT, onOpen);
  }, [openOrchestratorOf]);

  /** Shows a tab as the stage's primary (active) tab, switching to its folder. */
  const showStageWindow = (id: string) => {
    onCloseOverlay?.();
    setCenter(null);
    const win = windows.find((item) => item.id === id);
    const path = win ? windowFolder(win) : undefined;
    if (path) selectFolder(path);
    stage.setActiveWindow(id);
  };

  /** A tab already in the secondary split pane takes focus there instead of opening twice. */
  const selectTab = (id: string) => {
    const result = selectStageSplitTab(splitState, stagePrimaryId, id, splitCandidateIds);
    if (result.state !== splitState) setSplitState(result.state);
    if (result.primaryId === stagePrimaryId && id !== stagePrimaryId) {
      onCloseOverlay?.();
      setCenter(null);
      return;
    }
    showStageWindow(id);
  };

  const applySplitResult = (result: StageSplitResult) => {
    setSplitState(result.state);
    if (result.primaryId && result.primaryId !== stagePrimaryId) showStageWindow(result.primaryId);
  };

  /** Jumps from a page to where the work lives: its conversation, pane, or sub-agent tab. */
  const openActivityTarget = (target: ActivityTarget, from: 'activity' | 'review') => {
    if (target.kind === 'pane' && !findLeafByPtyId(target.ptyId)) return handleNotify('这个终端已经关闭');
    if (target.kind === 'pull-request') {
      Object.assign(reviewMemory, { kind: 'pulls', selected: { repo: target.repo, number: target.number } });
      setCenter('review');
      return;
    }
    setCenter(null);
    setReturnTo(from);
    if (target.kind === 'pane') {
      agentEventsRef.current?.focus(target.ptyId);
      return;
    }
    if (target.kind === 'workstream-agent') {
      openAgentInStage({ kind: 'workstream-agent', workstreamId: target.workstreamId, agentId: target.agentId });
      return;
    }
    if (target.kind === 'orchestrator') {
      openOrchestratorOf(target.workstreamId);
      return;
    }
    if (target.kind === 'git-delivery') {
      if (target.workstreamId) {
        const latest = workstreamClient.getSnapshot().snapshot;
        if (!latest?.workstreams.some((entry) => entry.id === target.workstreamId)) return handleNotify('这个 Workstream 已不存在');
        if (latest.activeWorkstreamId !== target.workstreamId) void workstreamClient.setActive(target.workstreamId);
      }
      const scope = target.workstreamId
        ? { kind: 'workstream' as const, id: target.workstreamId }
        : target.swarmId ? { kind: 'swarm' as const, id: target.swarmId } : null;
      if (scope) gitDeliveryClient.requestFocus(scope, target.repoRootPath);
      changeRightTab('worktrees');
      toggleRightPanel(true);
      return;
    }
    if (target.orchestrator && target.workstreamId) {
      const latest = workstreamClient.getSnapshot().snapshot;
      const ws = latest?.workstreams.find((entry) => entry.id === target.workstreamId);
      if (!ws) return handleNotify('这个 Workstream 已不存在');
      if (latest?.activeWorkstreamId !== ws.id) void workstreamClient.setActive(ws.id);
      openOrchestratorSession(target.sessionId, ws.orchestratorCwd, target.provider, ws.id);
      return;
    }
    const open = windows.find((win) => win.type === 'agent-session' && win.workerId === target.sessionId);
    if (open) return selectTab(open.id);
    const archived = archivedWindows.find((win) => win.type === 'agent-session' && win.workerId === target.sessionId);
    if (archived) return windowActionsRef.current.restore(archived.id);
    dismissOverlay();
    if (target.cwd) selectFolder(target.cwd);
    void stageWindowStore.createWindow('agent-session', { cwd: target.cwd, workerId: target.sessionId, localCliId: target.provider, title: target.title });
  };

  const handleNotify = useCallback((message: string) => {
    toast.info(message);
  }, []);

  /** From the code review page to the conversation or Workstream a pull request belongs to. */
  const openLinkOwner = (owner: ForgeLinkOwner) => {
    const id = owner.slice(owner.indexOf(':') + 1);
    if (owner.startsWith('workstream:')) return openActivityTarget({ kind: 'orchestrator', workstreamId: id }, 'review');
    const session = agentSessions.find((item) => item.id === id);
    if (!session) return handleNotify('这个对话已经不存在');
    openActivityTarget({
      kind: 'session', sessionId: id, cwd: session.cwd, provider: session.provider, title: session.title,
      workstreamId: session.workstreamId ?? null, orchestrator: session.sessionRole === 'orchestrator',
    }, 'review');
  };

  /** A conversation for the code review page, in a checkout that may be new to the app. */
  const converseFromReview = async (cwd: string): Promise<string | null> => {
    const agent = await defaultAgent(true);
    if (!agent?.driverId) return null;
    selectFolder(cwd, true);
    const id = await openConversation(agent.driverId, cwd);
    if (id) {
      setCenter(null);
      setReturnTo('review');
    }
    return id;
  };

  useActivityAttention({
    visible: activityFeed.visible,
    badge: activityFeed.badge,
    onOpenItem: (id) => {
      dismissOverlay();
      setActivityFocus({ id, nonce: Date.now() });
      setCenter('activity');
    },
  });

  const requestClosePane = useCallback(
    (windowId: string, leafId: string) => {
      if (shouldConfirmPaneClose(terminalSessionStore.getState(leafId))) {
        stage.focusPane(windowId, leafId);
        setPendingClosePane({ windowId, leafId });
        return;
      }
      setPendingClosePane(null);
      void stage.closePane(windowId, leafId);
    },
    [stage],
  );

  const closeTab = async (id: string) => {
    const closing = windows.find((win) => win.id === id);
    // Closing the tab of a direct session ends it; Worker sessions keep running without a tab.
    if (closing?.type === 'agent-session' && isStandaloneSession(closing.workerId)) {
      const result = await window.vibeMeet?.agentSessions?.close({ id: closing.workerId }).catch(() => null);
      if (!result?.ok) { handleNotify(result?.error ?? '关闭会话失败'); return; }
    }
    if (closing?.type === 'agent-session' && closing.workerId) timelineSnapshotStore.forget(closing.workerId);
    // Closing the secondary ends the split; closing the primary promotes the secondary.
    const splitAfter = stageSplitAfterClose(resolvedSplit, stagePrimaryId, id);
    if (splitAfter.state !== resolvedSplit || splitState.secondaryId === id) setSplitState((prev) => closeStageSplit(prev));
    const promoted = resolvedSplit.open && id === stagePrimaryId ? splitAfter.primaryId : null;
    if (promoted) {
      void stageWindowStore.closeWindow(id).then(() => showStageWindow(promoted));
      return;
    }
    stage.closeWindow(id);
  };

  /** Shows a context's primary view: its Orchestrator (switching Workstream if needed) or its conversation. */
  const showContextPrimary = (ctxKey: string) => {
    const ctx = parseStageContext(ctxKey);
    if (!ctx) return;
    if (ctx.kind === 'window') {
      selectTab(ctx.windowId);
      return;
    }
    const latest = workstreamClient.getSnapshot().snapshot;
    const ws = latest?.workstreams.find((item) => item.id === ctx.workstreamId);
    if (!ws) return;
    const win = orchestratorWindowOf(ws.id);
    if (win?.workerId) {
      if (latest?.activeWorkstreamId !== ws.id) void workstreamClient.setActive(ws.id);
      openOrchestratorSession(win.workerId, ws.orchestratorCwd, win.localCliId, ws.id);
    } else {
      void enterOrchestrator(ws);
    }
  };

  /** Focuses a tab of the context's strip (`null` is the pinned Orchestrator / the conversation itself). */
  const showStageTab = (ctxKey: string, key: string | null) => {
    const tab = key ? contextTabs(stageTabsRef.current, ctxKey).tabs.find((item) => item.key === key) : undefined;
    setStageTabs((prev) => activateStageTab(prev, ctxKey, key));
    if (tab?.kind === 'preview') selectTab(tab.windowId);
    else showContextPrimary(ctxKey);
  };

  /** Closes a sub-agent or preview tab; the agent keeps running, a preview window closes. */
  const closeStageSecondary = (ctxKey: string, key: string) => {
    const before = contextTabs(stageTabsRef.current, ctxKey);
    const tab = before.tabs.find((item) => item.key === key);
    if (!tab) return;
    const focused = resolveStageFocus(before, stageWindowStore.getSnapshot().activeWindowId);
    const wasFocused = focused.kind !== 'primary' && focused.tab.key === key;
    const result = closeStageTabInModel(stageTabsRef.current, ctxKey, key);
    setStageTabs(result.state);
    if (tab.kind === 'preview') closeTab(tab.windowId);
    if (!wasFocused) return;
    const next = result.activeKey ? contextTabs(result.state, ctxKey).tabs.find((item) => item.key === result.activeKey) : undefined;
    if (next?.kind === 'preview') selectTab(next.windowId);
    else showContextPrimary(ctxKey);
  };

  openAgentInStageImpl.current = (target: StageAgentTarget) => {
    dismissOverlay();
    let ctxKey: string | null = null;
    if (target.kind === 'workstream-agent') {
      ctxKey = workstreamContextKey(target.workstreamId);
    } else if (target.workstreamId) {
      ctxKey = workstreamContextKey(target.workstreamId);
    } else {
      // A standalone conversation's Swarm: the member opens behind that coordinator conversation.
      const swarms = swarmClient.getSnapshot();
      const coordinator = swarms.details[target.swarmId]?.session.coordinatorSessionId
        ?? swarms.swarms.find((item) => item.id === target.swarmId)?.coordinatorSessionId
        ?? null;
      const coordWin = coordinator ? windows.find((win) => win.type === 'agent-session' && win.workerId === coordinator) : undefined;
      if (coordWin) {
        const owner = orchestratorWorkstreamOf(coordWin.id);
        ctxKey = owner ? workstreamContextKey(owner) : windowContextKey(coordWin.id);
      } else {
        ctxKey = stageContext?.key ?? null;
      }
    }
    if (!ctxKey) {
      handleNotify('请先打开这个 Swarm 的协调对话，再查看成员会话');
      return;
    }
    setStageTabs((prev) => openAgentTab(prev, ctxKey!, target));
    showContextPrimary(ctxKey);
  };

  /** A sidebar Workstream click switches the whole stage to it and restores its last tab. */
  const openWorkstreamFromSidebar = (sessionId: string, orchestratorCwd: string, cliId?: string, workstreamId?: string) => {
    const hadWindow = windows.some((win) => win.type === 'agent-session' && win.workerId === sessionId);
    openOrchestratorSession(sessionId, orchestratorCwd, cliId, workstreamId);
    if (!workstreamId || !hadWindow) return;
    const entry = contextTabs(stageTabsRef.current, workstreamContextKey(workstreamId));
    const remembered = entry.tabs.find((tab) => tab.key === entry.activeKey);
    if (remembered?.kind === 'preview' && windows.some((win) => win.id === remembered.windowId)) selectTab(remembered.windowId);
  };

  const handleWorkstreamLeft = useStableCallback(({ workstreamId, activeWorkstreamId }: WorkstreamLeftEvent) => {
    const ctxKey = workstreamContextKey(workstreamId);
    const wasCurrent = stageContext?.key === ctxKey;
    setStageTabs((prev) => forgetStageContext(prev, ctxKey));
    for (const [windowId, owner] of orchestratorWindowsRef.current) {
      if (owner !== workstreamId) continue;
      orchestratorWindowsRef.current.delete(windowId);
      const win = stage.windows.find((item) => item.id === windowId);
      if (!win) continue;
      if (win.workerId) timelineSnapshotStore.forget(win.workerId);
      void stageWindowStore.closeWindow(windowId);
    }
    if (!wasCurrent) return;
    const nextWs = activeWorkstreamId ? workstreamClient.getSnapshot().snapshot?.workstreams.find((ws) => ws.id === activeWorkstreamId) : undefined;
    const nextWin = nextWs ? orchestratorWindowOf(nextWs.id) : undefined;
    if (nextWs && nextWin?.workerId) openOrchestratorSession(nextWin.workerId, nextWs.orchestratorCwd, nextWin.localCliId, nextWs.id);
    else stage.setActiveWindow('activity-default');
  });

  const windowActionsLatest: SidebarWindowActions = {
    rename: (id, title) => stageWindowStore.renameWindow(id, title),
    archive: (id) => {
      const owner = stage.windows.find(win=>win.id===id)?.workerId;
      if (owner) webImageDrafts.drop(owner);
      setStageTabs((prev) => forgetStageContext(prev, windowContextKey(id)));
      stageWindowStore.setWindowArchived(id, true);
    },
    restore: (id) => {
      const win = stage.windows.find((item) => item.id === id);
      setCenter(null);
      stageWindowStore.setWindowArchived(id, false);
      if (win?.cwd) selectFolder(win.cwd);
      stage.setActiveWindow(id);
    },
    remove: async (id) => {
      const win = stage.windows.find((item) => item.id === id);
      if (!win) return;
      if (win.type === 'agent-session' && win.workerId) {
        const title = win.title;
        const reportCloseFailure = (detail: string) => handleNotify(`「${title}」的会话没有正常关闭：${detail}`);
        const result = await window.vibeMeet?.agentSessions?.close({ id: win.workerId }).catch(() => null);
        if (!result?.ok) { reportCloseFailure(result?.error ?? '未知错误'); return; }
        timelineSnapshotStore.forget(win.workerId);
      }
      setStageTabs((prev) => forgetPreviewWindow(forgetStageContext(prev, windowContextKey(id)), id));
      stageWindowStore.closeWindow(id).catch((error: unknown) => {
        handleNotify(`删除「${win.title}」失败：${error instanceof Error ? error.message : String(error)}`);
      });
    },
  };
  const windowActionsRef = useRef(windowActionsLatest);
  windowActionsRef.current = windowActionsLatest;
  const sidebarWindowActions = useMemo<SidebarWindowActions>(() => ({
    rename: (id, title) => windowActionsRef.current.rename(id, title),
    archive: (id) => windowActionsRef.current.archive(id),
    restore: (id) => windowActionsRef.current.restore(id),
    remove: (id) => windowActionsRef.current.remove(id),
  }), []);

  const toggleChangesPanel = () => {
    if (stageCovered) {
      // The panel may already be open under the overlay; revealing it must not close it.
      dismissOverlay();
      changeRightTab('changes');
      toggleRightPanel(true);
      return;
    }
    if (rightPanel && rightTab === 'changes') {
      toggleRightPanel(false);
    } else {
      changeRightTab('changes');
      toggleRightPanel(true);
    }
  };

  const navAlive = (id: string) => windows.some((win) => win.id === id && !win.archived);
  const navigateHistory = (delta: -1 | 1) => {
    const step = navStep(navHistoryRef.current, delta, navAlive);
    if (!step) return;
    navHistoryRef.current = step.history;
    setNavVersion((version) => version + 1);
    selectTab(step.id);
  };
  const canNavBack = navTarget(navHistoryRef.current, -1, navAlive) >= 0;
  const canNavForward = navTarget(navHistoryRef.current, 1, navAlive) >= 0;

  const runShortcut = (shortcut: WorkspaceShortcut) => {
    switch (shortcut) {
      case 'open-settings':
        if (overlayOpen) onCloseOverlay?.();
        else onOpenSettings?.();
        return;
      case 'toggle-sidebar':
        toggleSidebar();
        return;
      case 'quick-jump':
        dismissOverlay();
        setQuickJumpOpen((open) => !open);
        return;
      case 'new-conversation':
        void startConversation(selectedCwd);
        return;
      case 'toggle-activity':
        toggleActivity();
        return;
      case 'toggle-code-review':
        toggleCodeReview();
        return;
      case 'toggle-right-panel':
        toggleChangesPanel();
        return;
      case 'toggle-stage-split':
        toggleSplit();
        return;
      case 'nav-back':
        navigateHistory(-1);
        return;
      case 'nav-forward':
        navigateHistory(1);
        return;
      case 'prev-tab':
      case 'next-tab': {
        if (!active || !folderWindows.length) return;
        const index = folderWindows.indexOf(active);
        const step = shortcut === 'prev-tab' ? -1 : 1;
        selectTab(folderWindows[(index + step + folderWindows.length) % folderWindows.length].id);
        return;
      }
      case 'close-tab':
        if (stageContext && stageFocus.kind !== 'primary') {
          closeStageSecondary(stageContext.key, stageFocus.tab.key);
          return;
        }
        // The pinned Orchestrator tab is never closed from the keyboard.
        if (stageContext?.kind === 'workstream' && workstreamsOn) return;
        if (active && activeLeafId) requestClosePane(active.id, activeLeafId);
        else if (active) closeTab(active.id);
        return;
      case 'split-horizontal':
      case 'split-vertical':
        if (active && activeLeafId) stage.splitPane(active.id, activeLeafId, shortcut === 'split-horizontal' ? 'horizontal' : 'vertical');
        return;
      case 'prev-pane':
      case 'next-pane':
        if (active) stage.focusNeighborPane(active.id, shortcut === 'prev-pane' ? 'prev' : 'next');
    }
  };

  const handleKey = (event: globalThis.KeyboardEvent) => {
    if (event.target instanceof Element && event.target.closest('.ab-pane, .markup-editor, .web-ref-preview, .grab-review')) return;
    if (event.isComposing || event.keyCode === 229 || event.defaultPrevented) return;

    if (pendingClosePane && active && activeLeafId) {
      const inConfirmControl =
        event.target instanceof Element &&
        Boolean(event.target.closest('[data-pane-close-confirm]'));
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        setPendingClosePane(null);
        return;
      }
      const confirmChord =
        event.ctrlKey &&
        event.shiftKey &&
        !event.altKey &&
        !event.metaKey &&
        event.key.toLowerCase() === 'w';
      const confirmEnter =
        !inConfirmControl &&
        event.key === 'Enter' &&
        !event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        !event.metaKey;
      if (confirmChord || confirmEnter) {
        event.preventDefault();
        event.stopPropagation();
        const target = pendingClosePane;
        setPendingClosePane(null);
        void stage.closePane(target.windowId, target.leafId);
        return;
      }
    }

    const focus = shortcutFocusContext(event.target);
    if (!stageCovered && active && activeLeafId && isTerminalSearchShortcut(event)) {
      const inSearch = event.target instanceof Element && Boolean(event.target.closest('[role="search"]'));
      if ((focus.inTextField || focus.inDialog) && !inSearch) return;
      event.preventDefault();
      event.stopPropagation();
      setSearchOpen(true);
      return;
    }

    const shortcut = resolveWorkspaceShortcut(event, {
      mac: isMacSearchPlatform(),
      ...focus,
      activeKind: active ? (activeLeafId ? 'terminal' : 'session') : 'none',
    });
    if (!shortcut) return;
    // The sidebar stays visible beside the activity center, so it may still be toggled there.
    if (stageCovered && overlayShortcutAction(shortcut) === 'blocked' && (overlayOpen || shortcut !== 'toggle-sidebar')) return;
    event.preventDefault();
    event.stopPropagation();
    runShortcut(shortcut);
  };

  // Window-level so the shortcuts also work while nothing inside the workspace has focus (landing,
  // after a dialog closed); capture phase so they run before xterm consumes the key.
  const handleKeyRef = useRef(handleKey);
  handleKeyRef.current = handleKey;
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => handleKeyRef.current(event);
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
  // One object for the workspace's lifetime, so retained terminal tabs (memoized) never re-render
  // just because the workspace did; each call reads the latest state through the ref.
  const requestClosePaneRef = useRef(requestClosePane);
  requestClosePaneRef.current = requestClosePane;
  const terminalActions = useMemo<TerminalStageActions>(() => ({
    focusPane: (windowId, leafId) => stageWindowStore.focusPane(windowId, leafId),
    splitPane: (windowId, leafId, direction) => { void stageWindowStore.splitPane(windowId, leafId, direction); },
    closePane: (windowId, leafId) => requestClosePaneRef.current(windowId, leafId),
    resizeRatio: (windowId, path, ratio, persist) => stageWindowStore.updateSplitRatio(windowId, path, ratio, persist),
    cwdChange: (windowId, leafId, nextCwd) => stageWindowStore.updatePaneMeta(windowId, leafId, { cwd: nextCwd }),
    openSearch: () => setSearchOpen(true),
    closeSearch: () => setSearchOpen(false),
    notify: (message) => toast.info(message),
  }), []);
  const getLeafCount = useCallback((windowId: string) => stageWindowStore.getWindowLeafIds(windowId).length, []);
  // Every conversation / terminal tab across folders; switching folders keeps the others retained.
  const stageWindows = windows.filter((win) => win.type === 'agent-session' || win.type === 'terminal' || win.type === 'file');
  const sidebarToggleLabel = `${sidebar ? '收起侧栏' : '展开侧栏'} (${formatShortcut(['Mod', 'B'])})`;
  const activeSessionId = activeIsSession ? active?.workerId : undefined;

  const agentTabStatus = (target: StageAgentTarget): { label: string; title: string; status: StageStripStatus } => {
    if (target.kind === 'swarm-member') {
      const member = swarmState.details[target.swarmId]?.members.find((m) => m.id === target.memberId);
      if (!member) return { label: '@成员', title: 'Swarm 成员', status: 'idle' };
      const activity = memberActivity(member);
      const status: StageStripStatus = activity === 'working' ? 'running' : activity === 'attention' ? (member.lastError ? 'error' : 'waiting') : 'idle';
      return { label: `@${member.name}`, title: `Swarm 成员 @${member.name}`, status };
    }
    const agent = workstreamClient.spaceSnapshot(target.workstreamId)?.agents.find((a) => a.id === target.agentId);
    const handle = agent?.handle ?? target.handle ?? target.agentId.slice(0, 8);
    if (!agent) return { label: `@${handle}`, title: `Agent @${handle}`, status: 'idle' };
    const status: StageStripStatus = agent.waitingOn || agent.pendingPermissions.length > 0 || agent.lastOutcomeUnknown
      ? 'waiting'
      : agent.status === 'running' || (agent.status === 'pending' && !agent.pausedByPerson) ? 'running' : agent.lastError ? 'error' : 'idle';
    return { label: agent.title || `@${handle}`, title: `${agent.title} (@${agent.handle})`, status };
  };

  const stageWorkstream = stageContext?.kind === 'workstream'
    ? workstreamSnapshot?.workstreams.find((ws) => ws.id === stageContext.workstreamId) ?? null
    : null;
  const stagePrimaryWindow = stageContext?.kind === 'window'
    ? windows.find((win) => win.id === stageContext.windowId)
    : stageWorkstream ? orchestratorWindowOf(stageWorkstream.id) : undefined;
  const stageFocusKey = stageFocus.kind === 'primary' ? null : stageFocus.tab.key;
  let customStrip: { node: ReactNode } | undefined;
  if (workstreamsOn) {
    let node: ReactNode = null;
    if (stageContext?.kind === 'workstream' && stageWorkstream) {
      const ctxKey = stageContext.key;
      const primarySession = stagePrimaryWindow?.workerId ? agentSessions.find((item) => item.id === stagePrimaryWindow.workerId) : undefined;
      const tabs: StageStripTab[] = stageEntry.tabs.flatMap((tab): StageStripTab[] => {
        if (tab.kind === 'agent') return [{ key: tab.key, kind: 'agent', ...agentTabStatus(tab.target) }];
        const win = windows.find((item) => item.id === tab.windowId);
        return win ? [{ key: tab.key, kind: 'preview', label: win.title, title: win.title, previewWin: win }] : [];
      });
      node = (
        <WorkstreamStageStrip
          workstream={{ id: stageWorkstream.id, title: stageWorkstream.title }}
          actions={workstreamLifecycleActions(stageWorkstream, { readOnly: Boolean(workstreamSnapshot?.readOnly) })}
          pinnedActive={stageFocus.kind === 'primary'}
          live={primarySession?.status === 'running' || primarySession?.status === 'starting'}
          tabs={tabs}
          activeKey={stageFocusKey}
          onSelectPinned={() => showStageTab(ctxKey, null)}
          onSelect={(key) => showStageTab(ctxKey, key)}
          onClose={(key) => closeStageSecondary(ctxKey, key)}
          maintenance={{
            disabledReason: orchestratorMaintenanceBlock({
              running: primarySession?.status === 'running' || primarySession?.status === 'starting',
              readOnly: Boolean(workstreamSnapshot?.readOnly),
              archived: stageWorkstream.status === 'archived',
              missing: !primarySession,
              closed: primarySession?.status === 'closed',
            }),
            compactDisabledReason: orchestratorCompactBlock(primarySession?.capabilities),
            onRun: (mode) => {
              const workstreamId = stageWorkstream.id;
              void workstreamClient.rolloverOrchestrator(workstreamId, mode)
                .then((error) => handleNotify(error ?? ORCHESTRATOR_MAINTENANCE_STARTED[mode]));
            },
          }}
        />
      );
    } else if (stageContext?.kind === 'window') {
      const ctxKey = stageContext.key;
      if (stageFocus.kind !== 'primary') {
        const secondaryTitle = stageFocus.kind === 'agent'
          ? agentTabStatus(stageFocus.tab.target).title
          : windows.find((win) => win.id === stageFocus.tab.windowId)?.title ?? '预览';
        const focusedKey = stageFocus.tab.key;
        node = (
          <StageBackBar
            backLabel={stagePrimaryWindow?.title ?? null}
            title={secondaryTitle}
            onBack={stagePrimaryWindow ? () => showStageTab(ctxKey, null) : null}
            onClose={() => closeStageSecondary(ctxKey, focusedKey)}
          />
        );
      } else if (stagePrimaryWindow?.type === 'file') {
        const previewId = stagePrimaryWindow.id;
        node = <StageBackBar backLabel={null} title={stagePrimaryWindow.title} onBack={null} onClose={() => closeTab(previewId)} />;
      }
    }
    customStrip = { node };
  }

  // Tabs the split may pair: this folder's tabs plus the stage context's own (the Orchestrator and
  // the previews opened from it live in other folders). Never a tab of another folder or Workstream.
  const stageWindowIds = new Set(stageWindows.map((win) => win.id));
  const splitCandidateIds = [
    ...new Set([
      ...folderWindows.map((win) => win.id),
      ...(stagePrimaryWindow ? [stagePrimaryWindow.id] : []),
      ...stageEntry.tabs.flatMap((tab) => (tab.kind === 'preview' ? [tab.windowId] : [])),
    ]),
  ].filter((id) => stageWindowIds.has(id));
  const resolvedSplit = resolveStageSplit(splitState, stagePrimaryId, splitCandidateIds);
  const splitSecondaryWin = resolvedSplit.open ? stageWindows.find((win) => win.id === resolvedSplit.secondaryId) : undefined;

  const openTerminalInSplit = () => {
    // File it under the folder the stage shows, or it would land outside the split's candidates.
    const at = selectedCwd ?? activePaneCwd;
    const before = new Set(stageWindowStore.getSnapshot().windows.map((win) => win.id));
    void stageWindowStore.createWindow('terminal', {
      localCliId: 'shell',
      shellId: 'default',
      ...(at ? { cwd: at } : {}),
      title: '终端',
      activate: false,
    }).then(() => {
      const created = stageWindowStore.getSnapshot().windows.find((win) => win.type === 'terminal' && !before.has(win.id));
      if (created) setSplitState((prev) => ({ ...prev, open: true, secondaryId: created.id, focused: 'secondary' }));
    });
  };

  const toggleSplit = () => {
    dismissOverlay();
    if (!stagePrimaryId) {
      handleNotify('先打开一个对话、终端或文件，再分屏对照');
      return;
    }
    if (resolvedSplit.open) {
      setSplitState((prev) => closeStageSplit(prev));
      return;
    }
    const next = toggleStageSplit(splitState, stagePrimaryId, splitCandidateIds, [
      splitState.secondaryId,
      recentPrimaryRef.current.previous,
      workTabId,
    ]);
    // Only one tab here: put a fresh terminal beside it.
    if (!next.open) openTerminalInSplit();
    else setSplitState(next);
  };

  const splitActionsLatest: StageSplitActions = {
    focus: (slot) => setSplitState((prev) => focusStageSplit(prev, slot)),
    setRatio: (ratio) => setSplitState((prev) => setStageSplitRatio(prev, ratio)),
    pick: (id) => applySplitResult(openInStageSplit(splitState, stagePrimaryId, id, splitCandidateIds)),
    newTerminal: openTerminalInSplit,
    swap: () => applySplitResult(swapStageSplit(splitState, stagePrimaryId, splitCandidateIds)),
    toggleDirection: () => setSplitState((prev) => toggleStageSplitDirection(prev)),
    close: () => setSplitState((prev) => closeStageSplit(prev)),
  };
  const splitActionsRef = useRef(splitActionsLatest);
  splitActionsRef.current = splitActionsLatest;
  // One object for the workspace's lifetime; each call runs the latest closure.
  const splitActions = useMemo<StageSplitActions>(() => ({
    focus: (slot) => splitActionsRef.current.focus(slot),
    setRatio: (ratio) => splitActionsRef.current.setRatio(ratio),
    pick: (id) => splitActionsRef.current.pick(id),
    newTerminal: () => splitActionsRef.current.newTerminal(),
    swap: () => splitActionsRef.current.swap(),
    toggleDirection: () => splitActionsRef.current.toggleDirection(),
    close: () => splitActionsRef.current.close(),
  }), []);
  const splitView: StageSplitView = {
    secondaryId: splitSecondaryWin ? splitSecondaryWin.id : null,
    direction: resolvedSplit.direction,
    ratio: resolvedSplit.ratio,
    focused: resolvedSplit.focused,
    candidates: splitCandidateIds.flatMap((id) => {
      const win = stageWindows.find((item) => item.id === id);
      return win ? [win] : [];
    }),
    actions: splitActions,
  };
  const agentView = stageContext && stageFocus.kind === 'agent' ? (
    <Suspense fallback={null}>
      <LazyStageAgentView
        key={stageFocus.tab.key}
        target={stageFocus.tab.target}
        backLabel={stageContext.kind === 'workstream'
          ? { label: 'Orchestrator', title: '切回 Orchestrator 对话' }
          : { label: stagePrimaryWindow?.title ?? '协调对话', title: '切回协调对话' }}
        onBack={() => showStageTab(stageContext.key, null)}
        onNotify={handleNotify}
        onUpgrade={(target) => {
          const fromKey = stageFocus.tab.key;
          setStageTabs((prev) => upgradeAgentTab(prev, fromKey, target));
        }}
      />
    </Suspense>
  ) : undefined;
  // The Workstream row stays marked while one of its sub-agent or preview tabs is on screen.
  const browser = useBrowserPanel({
    scope: stageWorkstreamId ? 'ws:' + stageWorkstreamId : 'project:' + (selectedCwd ?? ''),
    cwd: panelCwd ?? '',
    targetKey: agentTargets.find(t => t.isActive && t.isAgent)?.key,
    agent: stageFocus.kind === 'agent' ? stageFocus.tab.target : undefined,
    space: id => workstreamClient.spaceSnapshot(id),
    swarm: id => swarmClient.getSnapshot().details[id],
  }, stageCovered, dismissOverlay, agentTargets, target => focusAgentTarget(target, 'paste'));
  browserClose.current = browser.closePanel;
  const browserSide = browser.show && !browser.expanded;
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const effectiveSidebarWidth = clampSidebarWidthForViewport(sidebarWidth, viewportWidth);
  const sidebarWindowLineage = useMemo(
    () => windowLineage.filter(({ win }) => !isUnsentTab(win, agentSessions)),
    [windowLineage, agentSessions],
  );

  // Track session running -> idle completions and active visits for sidebar unread indicators.
  useEffect(() => {
    sidebarVisitsStore.syncSessions(agentSessions, activeSessionId);
  }, [agentSessions, activeSessionId]);
  useEffect(() => {
    if (activeSessionId) sidebarVisitsStore.markVisited(activeSessionId);
  }, [activeSessionId]);

  const switcherSessionId = stageContext?.kind === 'workstream' && stagePrimaryWindow?.workerId ? stagePrimaryWindow.workerId : activeSessionId;
  return (
    <div
      ref={rootRef}
      className="local-terminal-workspace"
      data-sidebar={sidebar}
      data-right-panel={browserSide || (!browser.show && rightPanel)}
      data-chrome={chromeKind}
      data-overlay={stageCovered ? 'true' : undefined}
      style={{
        '--right-panel-width': browserSide ? browser.width+'px' : !browser.show && rightPanel ? `${rightWidth}px` : '0px',
        ...(sidebar ? { '--sidebar-width': `${effectiveSidebarWidth}px` } : {}),
      } as CSSProperties}
    >
      <header className="terminal-workspace-toolbar" onDoubleClick={onTitlebarDoubleClick}>
        {onBack && (
          <TipButton label="返回首页" onClick={onBack}>
            <ArrowLeft size={16} />
          </TipButton>
        )}
        <TipButton className="terminal-nav-btn" label={`后退 (${formatShortcut(['Mod', '['])})`} disabled={!canNavBack || overlayOpen} onClick={() => navigateHistory(-1)}>
          <ChevronLeft size={16} />
        </TipButton>
        <TipButton className="terminal-nav-btn" label={`前进 (${formatShortcut(['Mod', ']'])})`} disabled={!canNavForward || overlayOpen} onClick={() => navigateHistory(1)}>
          <ChevronRight size={16} />
        </TipButton>
        <span className="terminal-workspace-toolbar-spacer" aria-hidden="true" />
        <TipButton
          className="terminal-sidebar-toggle"
          label={sidebarToggleLabel}
          aria-expanded={sidebar}
          disabled={overlayOpen}
          onClick={toggleSidebar}
        >
          <PanelLeft size={16} />
        </TipButton>
      </header>

      {sidebar && (
        <RecoverableErrorBoundary boundaryId="workspace-sidebar" title="侧边栏出现了问题" className="is-workspace-sidebar">
        <WorkspaceSidebar
          windowLineage={sidebarWindowLineage}
          visibleFolders={projectFolders}
          selectedCwd={selectedCwd}
          activeWindowId={active?.id ?? null}
          collapsedProjects={collapsedProjects}
          agentSessions={agentSessions}
          getWindowLeafIds={stage.getWindowLeafIds}
          getActiveLeafId={stage.getActiveLeafId}
          windowAgentStatus={windowAgentStatus}
          isLeafUnread={(leafId) => Boolean(agents.get(ptyIdForLeaf(leafId))?.unread)}
          projectMenuModel={projectMenuModel}
          onToggleProject={toggleProject}
          onSelectFolder={(path) => {
            setCenter(null);
            selectFolder(path, true);
          }}
          onSelectTab={selectTab}
          onNewConversationIn={(path) => void startConversation(path)}
          onAddFolder={() => void addFolder()}
          onFolderAdded={(path) => selectFolder(path, true)}
          sidebarWidth={effectiveSidebarWidth}
          viewportWidth={viewportWidth}
          resizeTarget={() => rootRef.current}
          onCommitWidth={commitSidebarWidth}
          onCollapseSidebar={toggleSidebar}
          shortcutsBlocked={overlayOpen}
          switcher={{
            onOpenOrchestrator: openWorkstreamFromSidebar,
            onCreateWorkstream: () => openNewWorkstream({ cwd: selectedCwd }),
            onNotify: handleNotify,
            activeSessionId: switcherSessionId,
          }}
          archivedWindows={archivedWindows}
          windowActions={sidebarWindowActions}
          footer={sidebarFooter}
          activity={{ open: activityOpen, badge: activityFeed.badge, onToggle: toggleActivity }}
          codeReview={{ open: center === 'review', onToggle: toggleCodeReview }}
          onOpenQuickJump={() => { dismissOverlay(); setQuickJumpOpen(true); }}
          onNewConversation={() => void startConversation(selectedCwd)}
          folderOf={windowFolder}
        />
        </RecoverableErrorBoundary>
      )}

      <WorkspaceTabHeader
        windows={folderWindows}
        activeWindowId={active?.id ?? null}
        splitWindowId={splitView.secondaryId}
        onSelect={selectTab}
        onClose={closeTab}
        renderTabBadge={(win) => (isPtyStageWindow(win) ? <AgentStatusBadge status={windowAgentStatus(win)} /> : null)}
        {...(selectedCwd && window.vibeMeet?.agentSessions?.history ? { onOpenHistory: () => { dismissOverlay(); setHistoryOpen(true); } } : {})}
        onNewConversation={() => void startConversation(selectedCwd)}
        onNewWorkstream={() => openNewWorkstream({ cwd: selectedCwd })}
        onCreate={(type, opts) => {
          dismissOverlay();
          const cwd = selectedCwd ?? opts?.cwd;
          if (type !== 'agent-session') return stage.createWindow(type, { ...opts, cwd });
          const provider = SESSION_DRIVER_IDS.find((id) => id === opts?.localCliId) ?? 'codex';
          // The starting tier comes from the driver's capabilities (Pi has no workspace-write).
          void launchDesktopSession({ provider, ...(cwd ? { cwd } : {}), ...(opts?.title ? { title: opts.title } : {}) }).then((res) => {
            if (!res.ok) handleNotify(res.error);
          });
        }}
        terminal={active && activeLeafId && !stageCovered ? {
          searchOpen,
          searchShortcut,
          canEqualize: activeLeafIds.length > 1,
          onToggleSearch: () => setSearchOpen((prev) => !prev),
          onSplit: (direction) => stage.splitPane(active.id, activeLeafId, direction),
          onEqualize: () => stage.equalizePanes(active.id),
        } : null}
        stageSplit={stagePrimaryId ? {
          open: Boolean(splitView.secondaryId),
          shortcut: formatShortcut(['Mod', '\\']),
          onToggle: toggleSplit,
        } : null}
        browserOpen={browser.show}
        onBrowser={window.vibeMeet?.browser ? browser.toggle : undefined}
        rightPanelOpen={rightPanel && !browser.show}
        onToggleRightPanel={() => {
          if(browser.show){browser.closePanel();toggleRightPanel(true);return;}
          if (stageCovered) {
            dismissOverlay();
            toggleRightPanel(true);
          } else {
            toggleRightPanel();
          }
        }}
        toolbarExtra={sidebar && !showReturn ? undefined : (
          <>
            {showReturn && (returnTo === 'activity'
              ? <ReturnPill page="活动中心" shortcut={ACTIVITY_SHORTCUT} count={activityFeed.badge.count} onReturn={toggleActivity} onDismiss={() => setReturnTo(null)} />
              : <ReturnPill page="代码审查" shortcut={CODE_REVIEW_SHORTCUT} onReturn={toggleCodeReview} onDismiss={() => setReturnTo(null)} />)}
            {!sidebar && <ActivityToolbarButton open={activityOpen} badge={activityFeed.badge} onToggle={toggleActivity} />}
            {!sidebar && <CodeReviewToolbarButton open={center === 'review'} onToggle={toggleCodeReview} />}
            {!sidebar && toolbarExtra}
          </>
        )}
        onDoubleClick={onTitlebarDoubleClick}
        {...(customStrip ? { customStrip } : {})}
      />
      {browser.panel}
      <RecoverableErrorBoundary boundaryId="workspace-right-panel" resetKey={rightTab} title="右侧面板出现了问题" className="is-workspace-right-panel">
      <WorkspaceRightPanelHost
        open={rightPanel && !browser.show}
        mode={rightPanelMode}
        workstreamId={stageWorkstreamId}
        swarmRequest={swarmRequest}
        onConsumeSwarmRequest={consumeSwarmRequest}
        workstreamNavRequest={workstreamNavRequest}
        onConsumeWorkstreamNavRequest={consumeWorkstreamNavRequest}
        brainRequest={brainRequest}
        onConsumeBrainRequest={consumeBrainRequest}
        filePreviewRequest={filePreviewRequest}
        onConsumeFilePreviewRequest={consumeFilePreviewRequest}
        activeSessionId={activeIsSession ? active?.workerId : undefined}
        cwd={panelCwd}
        tab={rightTab}
        onTabChange={changeRightTab}
        width={rightWidth}
        onWidthChange={changeRightWidth}
        commandSignal={commandSignal}
        onNotify={handleNotify}
        onClose={closeRightPanel}
        worktreeActions={worktreeActions}
        agentTargets={agentTargets}
        onAgentPromptSent={focusAgentTarget}
        onOpenPreviewInStage={openPreviewInStage}
        onOpenPreviewInSplit={openPreviewInSplit}
        onOpenAgentInStage={openAgentInStage}
      />
      </RecoverableErrorBoundary>

      {quickStart?.open && (
        <div className="workspace-overlay is-quick-start">
          <Suspense fallback={null}>
            <LazyQuickStartView
              firstRun={quickStart.firstRun}
              hidden={overlayOpen}
              selectedCwd={quickStartFolder}
              projectFolders={projectFolders.filter((path) => !isHomeFolder(path))}
              pickFolder={pickCwd}
              onClose={quickStart.onClose}
              onStarted={(outcome, path) => {
                if (path) selectFolder(path);
                else if (defaultCwd) setCwd(defaultCwd);
                quickStart.onFinished(outcome);
              }}
              onOpenWorkstream={({ cwd: path, orchestratorCli }) =>
                openNewWorkstream({ cwd: path, orchestratorCli, fromQuickStart: true })}
              onOpenSettings={quickStart.onOpenSettings}
            />
          </Suspense>
        </div>
      )}

      {overlay && <div className="workspace-overlay">{overlay}</div>}

      {activityOpen && (
        <div className="workspace-activity">
          <RecoverableErrorBoundary boundaryId="activity-center" title="活动中心出现了问题" className="is-fill">
          <Suspense fallback={null}>
            <LazyActivityCenter
              feed={activityFeed}
              onClose={() => setCenter(null)}
              onOpen={(item) => openActivityTarget(item.target, 'activity')}
              onNotify={handleNotify}
              focusRequest={activityFocus}
            />
          </Suspense>
          </RecoverableErrorBoundary>
        </div>
      )}

      {center === 'review' && (
        <div className="workspace-code-review">
          <RecoverableErrorBoundary boundaryId="code-review" title="代码审查出现了问题" className="is-fill">
            <Suspense fallback={null}>
              <LazyCodeReviewCenter onClose={() => setCenter(null)} onOpenSettings={() => onOpenSettings?.('forge')} actions={{ open: openLinkOwner, converse: converseFromReview, folders: projectFolders }} />
            </Suspense>
          </RecoverableErrorBoundary>
        </div>
      )}

      <RecoverableErrorBoundary boundaryId="workspace-main-stage" resetKey={active?.id ?? null} title="主工作区出现了问题" className="is-workspace-stage">
      <ConversationFolders.Provider value={{ folders: projectFolders, pick: pickCwd, select: (path) => selectFolder(path, true) }}>
      <WorkspaceStage
        windows={stageWindows}
        activeId={stagePrimaryId}
        overlayOpen={stageCovered || (browser.show && browser.expanded)}
        searchOpen={searchOpen}
        getActiveLeafId={stage.getActiveLeafId}
        getLeafCount={getLeafCount}
        terminalActions={terminalActions}
        previewActions={previewActions}
        onNotify={handleNotify}
        agentView={agentView}
        split={splitView}
        landing={(
          <WorkspaceLanding
            folder={landingFolder ? folderName(landingFolder) : null}
            workstream={activeWorkstream && !workstreamSnapshot?.readOnly ? { title: activeWorkstream.title } : null}
            busy={landingBusy}
            onEnterOrchestrator={() => { if (activeWorkstream) void enterOrchestrator(activeWorkstream); }}
            onNewWorkstream={() => openNewWorkstream({ cwd: selectedCwd })}
            onNewSession={() => void startConversation(selectedCwd)}
            onOpenTerminal={openTerminalHere}
            onAddFolder={() => void addFolder()}
            {...(quickStart ? { onQuickStart: quickStart.onOpen, setupPending: quickStart.pending } : {})}
          />
        )}
      >
        {historyOpen && selectedCwd && (
          <Suspense fallback={null}>
            <LazySessionHistoryPanel
              className="is-floating"
              cwd={selectedCwd}
              onClose={() => setHistoryOpen(false)}
              onOpened={() => setHistoryOpen(false)}
              onNotify={handleNotify}
            />
          </Suspense>
        )}
        {pendingClosePane && (
          <div
            className="terminal-pane-close-confirm"
            role="alertdialog"
            aria-label="确认关闭运行中的终端"
            data-pane-close-confirm
          >
            <span>当前窗格仍有命令在运行，关闭会直接终止进程。</span>
            <div className="terminal-pane-close-confirm-actions">
              <button type="button" onClick={() => setPendingClosePane(null)}>
                取消 (Esc)
              </button>
              <button
                type="button"
                className="is-danger"
                onClick={() => {
                  const target = pendingClosePane;
                  setPendingClosePane(null);
                  void stage.closePane(target.windowId, target.leafId);
                }}
              >
                关闭并终止 (Ctrl+Shift+W)
              </button>
            </div>
          </div>
        )}
      </WorkspaceStage>
      {terminalStart && (
        <TerminalStart agent={terminalStart.agent} initialPath={terminalStart.path} onClose={() => setTerminalStart(null)}
          onLaunch={async (path) => {
            try {
              await launchReadyTerminal(terminalStart.agent, path);
              selectFolder(path, true);
              setTerminalStart(null);
            } catch (error) {
              toast.error(error instanceof Error ? error.message : String(error));
            }
          }}
        />
      )}
      </ConversationFolders.Provider>
      </RecoverableErrorBoundary>
      {newWorkstream && (
        <Suspense fallback={null}>
          <LazyNewWorkstreamModal
            request={newWorkstream}
            onClose={() => setNewWorkstream(null)}
            knownFolders={projectFolders.filter((path) => !isHomeFolder(path))}
            pickFolder={pickCwd}
            onOpenOrchestrator={openOrchestratorSession}
            onCreated={(request) => {
              if (request.source === 'quick-start' && quickStartOpen) quickStart?.onFinished('workstream');
            }}
            onNotify={handleNotify}
          />
        </Suspense>
      )}
      <WorkstreamLifecycleDialogs onNotify={handleNotify} onLeft={handleWorkstreamLeft} />
      {quickJumpOpen && (
        <Suspense fallback={null}>
          <LazyQuickJumpPalette
            open={quickJumpOpen}
            onOpenChange={setQuickJumpOpen}
            workstreams={workstreamSnapshot?.workstreams ?? []}
            activeWorkstreamId={workstreamSnapshot?.activeWorkstreamId ?? null}
            folders={projectFolders}
            tabs={windows.filter((win) => !isUnsentTab(win, agentSessions))}
            activeTabId={active?.id ?? null}
            tabFolder={windowFolder}
            onOpenWorkstream={(ws) => { if (!workstreamSnapshot?.readOnly) void enterOrchestrator(ws); else void workstreamClient.setActive(ws.id); }}
            onSelectFolder={(path) => {
              dismissOverlay();
              selectFolder(path, true);
            }}
            onSelectTab={selectTab}
            onNewWorkstream={() => openNewWorkstream({ cwd: selectedCwd })}
            onNewSession={() => void startConversation(selectedCwd)}
            onOpenTerminal={openTerminalHere}
            onAddFolder={() => void addFolder()}
            onToggleRightPanel={() => toggleRightPanel()}
            sessions={agentSessions}
            {...(selectedCwd ? { historyCwd: selectedCwd } : {})}
            onToggleSidebar={toggleSidebar}
            onToggleActivity={toggleActivity}
            onToggleCodeReview={toggleCodeReview}
            {...(onOpenSettings ? { onOpenSettings } : {})}
            onNotify={handleNotify}
            {...(quickStart ? { onQuickStart: () => { dismissOverlay(); quickStart.onOpen(); } } : {})}
          />
        </Suspense>
      )}
      {pickerModal}
    </div>
  );
}
