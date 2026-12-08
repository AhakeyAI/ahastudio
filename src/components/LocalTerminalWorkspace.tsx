import { agentSessionClient, isStandaloneSession } from '../lib/agent-session-client';
import { SESSION_DRIVER_IDS } from '../lib/session-capabilities';
import { SessionHistoryPanel } from './agent-session/SessionHistoryPanel';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react';
import {
  ArrowLeft,
  ChevronRight,
  Columns2,
  Equal,
  FolderOpen,
  FolderPlus,
  MessageSquarePlus,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Plus,
  Rows2,
  Search,
} from 'lucide-react';
import { useStageWindows } from '../hooks/useStageWindows';
import { toast } from '../lib/toast';
import { agentStatusClient } from '../lib/agent-status-client';
import {
  agentStatusLabel,
  isAgentStatusVisible,
  pickAttentionStatus,
  ptyIdForLeaf,
} from '../lib/agent-status-view';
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
import { SplitPaneContainer } from './SplitPaneContainer';
import { StageTabBar } from './StageTabBar';
import { TerminalProfileIcon } from './TerminalProfileIcon';
import { AgentStatusBadge, useAgentStatuses } from './AgentStatusBadge';
import { AgentSessionView } from './AgentSessionView';
import type { WorktreeHostActions } from './GitWorktreesPanel';
import type { AgentPromptTarget } from './PanelPreview';
import { clampRightPanelWidth, WorkspaceRightPanel, type RightPanelTab, type WorkstreamRightNavRequest } from './WorkspaceRightPanel';
import { OPEN_SWARM_EVENT } from '../lib/swarm-client';
import {
  OPEN_WORKSTREAM_AGENT_EVENT,
  OPEN_WORKSTREAM_DOC_EVENT,
  OPEN_WORKSTREAM_TASK_EVENT,
  workstreamClient,
} from '../lib/workstream-client';
import { getWorkstreamTransport } from '../lib/workstream-transport';
import {
  LEGACY_DIRECTORIES_KEY,
  LEGACY_IMPORT_MARKER_KEY,
  legacyImportBatches,
  planLegacyImport,
  readLegacyDirectories,
  shouldAutoAttemptLegacyImport,
  workstreamFolders,
} from '../lib/workstream-ui-model';
import { WorkstreamSidebarSwitcher } from './workstream/WorkstreamSidebarSwitcher';
import { NewConversationModal, lastNewConversationTab } from './launcher/NewConversationModal';
import { QuickJumpPalette } from './launcher/QuickJumpPalette';
import { WorkspaceLanding } from './launcher/WorkspaceLanding';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  formatShortcut,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from './ui';
import { canLaunchAgent, launcherAgents, launcherCatalog, launcherPrefs, resolveDefaultAgent, type LauncherAgent } from '../lib/launcher-catalog';
import { composerFocusRequests, launchDesktopSession, launchTerminalAgent } from '../lib/launch-actions';
import {
  isProjectCollapsed,
  projectBindAction,
  readCollapsedProjects,
  readSidebarCollapsed,
  readSidebarWidth,
  toggleCollapsedProject,
  writeCollapsedProjects,
  writeSidebarCollapsed,
  writeSidebarWidth,
} from '../lib/sidebar-layout';
import { SidebarResizeHandle } from './sidebar/SidebarResizeHandle';
import { ProjectContextItems, ProjectDropdownItems, type ProjectMenuModel } from './sidebar/ProjectRowMenu';
import { toggleWindowMaximize, windowChromeKind, WindowControls } from './shell/WindowControls';
import { uniqueFolders, type NewConversationRequest, type NewConversationTab } from '../lib/new-conversation-model';
import { internalOrchestratorCwds, isInternalFolder, rememberProjectDirectory } from '../lib/project-directories';
import { overlayShortcutAction, resolveWorkspaceShortcut, shortcutFocusContext, type WorkspaceShortcut } from '../lib/workspace-shortcuts';
import type { Workstream } from '../types';
import './local-terminal-workspace.css';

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

function readRightPanelTab(): RightPanelTab {
  const value = localStorage.getItem('aha.rightPanel.tab');
  // The v1 `board` tab was replaced in place by Swarm (Phase S2).
  if (value === 'board') return 'swarm';
  return value === 'files' || value === 'worktrees' || value === 'swarm' ? value : 'changes';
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

/** Icon-only button whose label shows as a Tooltip (and stays its accessible name). */
function TipButton({ label, side = 'bottom', ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; side?: 'top' | 'bottom' }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={label} {...props} />
      </TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  );
}

/** Double-clicking empty titlebar space maximizes, like a native caption bar. */
function onTitlebarDoubleClick(event: ReactMouseEvent<HTMLElement>) {
  if (event.target instanceof Element && event.target.closest('button, input, a, [role="tab"], [role="menu"], [role="separator"]')) return;
  toggleWindowMaximize();
}

function hasDraggedFiles(event: DragEvent<HTMLElement>) {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
}
const phaseLabels = {
  starting: '启动中',
  running: '运行中',
  exited: '已退出',
  error: '错误',
  closing: '关闭中',
};

export function LocalTerminalWorkspace({
  onBack,
  toolbarExtra,
  onOpenSettings,
  overlay,
  onCloseOverlay,
}: {
  onBack?: () => void;
  toolbarExtra?: ReactNode;
  /** Opens the embedded settings view (gear button, Ctrl/Cmd+,). */
  onOpenSettings?: () => void;
  /** Full-width view laid over the workspace body (embedded settings); the tabs stay mounted. */
  overlay?: ReactNode;
  onCloseOverlay?: () => void;
}) {
  const stage = useStageWindows();
  const { pickCwd, pickerModal } = usePickCwd();
  const [directories, setDirectories] = useState(readDirectories);
  const [cwd, setCwd] = useState<string | undefined>(
    () => localStorage.getItem('aha.terminal.cwd') ?? undefined,
  );
  const [sidebar, setSidebar] = useState(() => !readSidebarCollapsed(localStorage));
  const [sidebarWidth, setSidebarWidth] = useState(() => readSidebarWidth(localStorage));
  const [collapsedProjects, setCollapsedProjects] = useState(() => readCollapsedProjects(localStorage));
  const [dropActive, setDropActive] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const chromeKind = windowChromeKind();
  const catalog = useSyncExternalStore(launcherCatalog.subscribe, launcherCatalog.getSnapshot);
  const prefs = useSyncExternalStore(launcherPrefs.subscribe, launcherPrefs.getSnapshot);
  const [query, setQuery] = useState('');
  const [defaultCwd, setDefaultCwd] = useState<string>();
  const [searchOpen, setSearchOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingClosePane, setPendingClosePane] = useState<{ windowId: string; leafId: string } | null>(null);
  const [rightPanel, setRightPanel] = useState(() => localStorage.getItem('aha.rightPanel.open') === '1');
  const [workstreamNavRequest, setWorkstreamNavRequest] = useState<WorkstreamRightNavRequest | null>(null);
  const [swarmRequest, setSwarmRequest] = useState<{ swarmId?: string; memberId?: string; nonce: number }>();
  const [rightTab, setRightTab] = useState<RightPanelTab>(readRightPanelTab);
  const [newConversation, setNewConversation] = useState<NewConversationRequest | null>(null);
  const [quickJumpOpen, setQuickJumpOpen] = useState(false);
  const [landingBusy, setLandingBusy] = useState(false);
  const [rightWidth, setRightWidth] = useState(() =>
    clampRightPanelWidth(Number(localStorage.getItem('aha.rightPanel.width')) || 360),
  );

  useSyncExternalStore(terminalSessionStore.subscribe, terminalSessionStore.getSnapshot);
  const agents = useAgentStatuses();
  const agentSessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getSnapshot);
  const workstreamState = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const workstreamSnapshot = workstreamState.snapshot;
  const activeWorkstream = workstreamSnapshot?.workstreams.find((ws) => ws.id === workstreamSnapshot.activeWorkstreamId) ?? null;
  const windows = stage.windows.filter((win) => win.localCliId);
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
  // Agent sessions have no terminal leaves; leaving these unset keeps PTY-only controls away from them.
  const activeLeafId = active && !activeIsSession ? stage.getActiveLeafId(active) : undefined;
  const activeLeafIds = active && !activeIsSession ? stage.getWindowLeafIds(active.id) : [];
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

  // D1: the sidebar groups folders by the active Workstream's repos; the built-in default keeps the rest.
  const visibleFolders = workstreamFolders(folders, activeWorkstream, workstreamSnapshot?.workstreams ?? []);
  // Launchers offer every known project, whichever Workstream the sidebar is showing.
  const projectFolders = uniqueFolders(
    folders,
    (workstreamSnapshot?.workstreams ?? []).filter((ws) => ws.status !== 'archived').flatMap((ws) => ws.repos.map((repo) => repo.rootPath)),
  );

  const windowAgentStatus = (win: { id: string }) =>
    pickAttentionStatus(stage.getWindowLeafIds(win.id).map((leafId) => agents.get(ptyIdForLeaf(leafId))));
  const activePtyId = activeLeafId ? ptyIdForLeaf(activeLeafId) : undefined;
  const activeAgent = activePtyId ? agents.get(activePtyId) : null;
  // Headless sessions have no PTY, so they can never receive pasted prompts.
  const agentTargets: AgentPromptTarget[] = folderWindows.filter((win) => win.type !== 'agent-session').flatMap((win) => {
    const leafIds = stage.getWindowLeafIds(win.id);
    return leafIds.map((leafId, index) => {
      const pane = win.panes?.[leafId];
      const cliId = pane?.localCliId ?? win.localCliId;
      const status = agents.get(ptyIdForLeaf(leafId));
      return {
        ptyId: ptyIdForLeaf(leafId),
        windowId: win.id,
        leafId,
        label: `${pane?.title ?? win.title}${leafIds.length > 1 ? ` · 窗格 ${index + 1}` : ''}`,
        cwd: terminalSessionStore.getState(leafId).cwd ?? pane?.cwd ?? win.cwd,
        cliId: cliId && cliId !== 'shell' ? cliId : undefined,
        isAgent: Boolean(cliId && cliId !== 'shell'),
        isActive: leafId === activeLeafId && win.id === active?.id,
        status,
      };
    });
  });

  const panelCwd = activePaneCwd ?? selectedCwd;
  const commandSignal = [
    activeLeafId ?? '',
    activeLeafState?.commandRunning ? 'run' : 'idle',
    activeLeafState?.lastExitCode ?? '',
    activeLeafState?.lastDurationMs ?? '',
  ].join('|');

  const toggleRightPanel = useCallback((next?: boolean) => {
    setRightPanel((value) => {
      const open = next ?? !value;
      localStorage.setItem('aha.rightPanel.open', open ? '1' : '0');
      return open;
    });
  }, []);

  const changeRightTab = useCallback((tab: RightPanelTab) => {
    localStorage.setItem('aha.rightPanel.tab', tab);
    setRightTab(tab);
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
    window.addEventListener('focus', ack);
    return () => window.removeEventListener('focus', ack);
  }, [activePtyId, activeAgent?.unread, activeAgent?.updatedAt]);

  const agentEventsRef = useRef<{
    focus: (ptyId: string) => void;
    attention: (ptyId: string, message: string) => void;
  }>();
  agentEventsRef.current = {
    focus: (ptyId) => {
      const hit = findLeafByPtyId(ptyId);
      if (!hit) return;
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
      navNonceRef.current += 1;
      setSwarmRequest({ ...detail, nonce: navNonceRef.current });
      changeRightTab('swarm');
      toggleRightPanel(true);
    };
    // Task / document / agent chips and tool cards route directly to the right-panel Workstream tabs.
    const onOpenWorkstream = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId?: string; path?: string; heading?: string | null; agentId?: string; workstreamId?: string | null }>).detail ?? {};
      const workstreamId = detail.workstreamId ?? null;
      navNonceRef.current += 1;
      const nonce = navNonceRef.current;
      if (detail.taskId) {
        setWorkstreamNavRequest({ kind: 'task', workstreamId, taskId: detail.taskId, nonce });
      } else if (detail.path) {
        setWorkstreamNavRequest({ kind: 'doc', workstreamId, path: detail.path, heading: detail.heading ?? null, nonce });
      } else if (detail.agentId) {
        setWorkstreamNavRequest({ kind: 'agent', workstreamId, agentId: detail.agentId, nonce });
      } else {
        return;
      }
      changeRightTab('swarm');
      toggleRightPanel(true);
    };
    window.addEventListener(OPEN_SWARM_EVENT, onOpenSwarm);
    window.addEventListener(OPEN_WORKSTREAM_TASK_EVENT, onOpenWorkstream);
    window.addEventListener(OPEN_WORKSTREAM_DOC_EVENT, onOpenWorkstream);
    window.addEventListener(OPEN_WORKSTREAM_AGENT_EVENT, onOpenWorkstream);
    return () => {
      window.removeEventListener(OPEN_SWARM_EVENT, onOpenSwarm);
      window.removeEventListener(OPEN_WORKSTREAM_TASK_EVENT, onOpenWorkstream);
      window.removeEventListener(OPEN_WORKSTREAM_DOC_EVENT, onOpenWorkstream);
      window.removeEventListener(OPEN_WORKSTREAM_AGENT_EVENT, onOpenWorkstream);
    };
  }, [changeRightTab, toggleRightPanel]);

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

  const overlayOpen = Boolean(overlay);
  const dismissOverlay = () => {
    if (overlayOpen) onCloseOverlay?.();
  };

  const openNewConversation = (tab: NewConversationTab, prefill: { cwd?: string | undefined } = {}) => {
    dismissOverlay();
    navNonceRef.current += 1;
    const path = prefill.cwd && !isInternalFolder(prefill.cwd, internalCwds, directories) ? prefill.cwd : undefined;
    setQuickJumpOpen(false);
    setNewConversation({ tab, nonce: navNonceRef.current, ...(path ? { cwd: path, repos: [path] } : {}) });
  };

  function findLeafByPtyId(ptyId: string) {
    for (const win of windows) {
      const leafId = stage.getWindowLeafIds(win.id).find((id) => ptyIdForLeaf(id) === ptyId);
      if (leafId) return { win, leafId };
    }
    return null;
  }

  const focusAgentTarget = (target: AgentPromptTarget) => {
    stage.setActiveWindow(target.windowId);
    stage.focusPane(target.windowId, target.leafId);
  };

  const forgetFolder = (path: string) => {
    setDirectories((previous) => {
      const next = previous.filter((item) => !isPathInside(path, item));
      localStorage.setItem('aha.terminal.directories', JSON.stringify(next));
      return next;
    });
    if (cwd && isPathInside(path, cwd)) {
      setCwd(undefined);
      localStorage.removeItem('aha.terminal.cwd');
    }
  };

  const openTerminalAt = (path: string) => {
    selectFolder(path);
    stage.createWindow('terminal', {
      localCliId: 'shell',
      shellId: 'default',
      cwd: path,
      title: '终端',
    });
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

  const sessionAgents = launcherAgents(catalog, 'session').filter((agent) => canLaunchAgent(agent, 'session'));
  const defaultSessionAgentId = resolveDefaultAgent(prefs.defaultSessionCli, sessionAgents, 'session');
  const defaultSessionAgent = sessionAgents.find((agent) => agent.id === defaultSessionAgentId) ?? null;

  const quickChat = (agent: LauncherAgent, path: string) => {
    selectFolder(path, true);
    const desktop = agent.desktop && agent.driverId && !(prefs.defaultSessionSurface === 'terminal' && agent.terminal);
    if (desktop && agent.driverId) {
      void launchDesktopSession({ provider: agent.driverId, cwd: path }).then((res) => {
        if (!res.ok) toast.error(res.error);
      });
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

  // OS folder drag-and-drop onto the sidebar. Only directories count; main re-validates the path.
  const onSidebarDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!dropActive) setDropActive(true);
  };
  const onSidebarDragLeave = (event: DragEvent<HTMLElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setDropActive(false);
  };
  const onSidebarDrop = (event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    setDropActive(false);
    const api = window.vibeMeet;
    const entries = Array.from(event.dataTransfer.items ?? []).map((item, index) => ({
      directory: item.webkitGetAsEntry?.()?.isDirectory ?? null,
      file: item.getAsFile() ?? event.dataTransfer.files[index] ?? null,
    }));
    const folders = entries.filter((entry) => entry.directory !== false && entry.file);
    if (!folders.length) {
      toast.info('请拖入文件夹');
      return;
    }
    if (!api?.getPathForFile || !api.addDroppedFolder) {
      toast.error('当前环境不支持拖入文件夹');
      return;
    }
    void (async () => {
      let added = 0;
      for (const entry of folders) {
        const path = entry.file ? api.getPathForFile!(entry.file) : null;
        if (!path) continue;
        const res = await api.addDroppedFolder!(path);
        if (res.ok) {
          selectFolder(res.path, true);
          added++;
        } else if (res.reason === 'not-directory') {
          toast.info('请拖入文件夹');
        } else if (res.reason !== 'cancelled') {
          toast.error(`无法添加 ${folderName(path)}`);
        }
      }
      if (added > 1) toast.success(`已添加 ${added} 个项目文件夹`);
    })();
  };
  const worktreeActions: WorktreeHostActions = {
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

  // One-time, read-only import of the legacy sidebar folders into the built-in 「未分类 Workstream」
  // (D1 / I10): automatic import tries at most once per launch to avoid high-frequency IPC retry loops;
  // on failure a manual retry entry is shown in the sidebar.
  const defaultWorkstream = workstreamSnapshot?.workstreams.find((ws) => ws.id === workstreamSnapshot.defaultWorkstreamId) ?? null;
  const legacyImporting = useRef(false);
  const legacyImportAttempted = useRef(false);
  const [legacyImportError, setLegacyImportError] = useState<string | null>(null);
  const [legacyImportBusy, setLegacyImportBusy] = useState(false);

  const runLegacyImport = useCallback(async (target: NonNullable<typeof defaultWorkstream>) => {
    if (legacyImporting.current || workstreamSnapshot?.readOnly) return;
    const pending = planLegacyImport(readLegacyDirectories(localStorage.getItem(LEGACY_DIRECTORIES_KEY)), target);
    if (!pending.length) {
      localStorage.setItem(LEGACY_IMPORT_MARKER_KEY, new Date().toISOString());
      setLegacyImportError(null);
      return;
    }
    legacyImporting.current = true;
    setLegacyImportBusy(true);
    setLegacyImportError(null);
    let anySucceeded = false;
    let firstError: string | null = null;
    try {
      for (const batch of legacyImportBatches(pending)) {
        const res = await getWorkstreamTransport().importLegacy({ directories: batch });
        if (res.ok) {
          anySucceeded = true;
        } else {
          firstError = res.error || '导入旧项目目录失败';
          break;
        }
      }
      if (!firstError) {
        localStorage.setItem(LEGACY_IMPORT_MARKER_KEY, new Date().toISOString());
        setLegacyImportError(null);
      } else {
        setLegacyImportError(firstError);
      }
      if (anySucceeded) void workstreamClient.refresh();
    } catch (error) {
      setLegacyImportError(error instanceof Error ? error.message : String(error));
    } finally {
      legacyImporting.current = false;
      setLegacyImportBusy(false);
    }
  }, [workstreamSnapshot?.readOnly]);

  useEffect(() => {
    if (!shouldAutoAttemptLegacyImport({
      hasDefaultWorkstream: Boolean(defaultWorkstream),
      readOnly: Boolean(workstreamSnapshot?.readOnly),
      inFlight: legacyImporting.current,
      attemptedThisLaunch: legacyImportAttempted.current,
      markerPresent: Boolean(localStorage.getItem(LEGACY_IMPORT_MARKER_KEY)),
    })) return;
    legacyImportAttempted.current = true;
    void runLegacyImport(defaultWorkstream!);
  }, [defaultWorkstream, workstreamSnapshot?.readOnly, runLegacyImport]);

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

  const selectTab = (id: string) => {
    onCloseOverlay?.();
    const win = windows.find((item) => item.id === id);
    const path = win ? windowFolder(win) : undefined;
    if (path) selectFolder(path);
    stage.setActiveWindow(id);
  };

  const handleOpenSearch = useCallback(() => {
    if (active) setSearchOpen(true);
  }, [active]);

  const handleCloseSearch = useCallback(() => {
    setSearchOpen(false);
  }, []);

  const handleCwdChange = useCallback(
    (leafId: string, nextCwd: string) => {
      if (!active) return;
      stage.updatePaneMeta(active.id, leafId, { cwd: nextCwd });
    },
    [active, stage],
  );

  const handleNotify = useCallback((message: string) => {
    toast.info(message);
  }, []);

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

  const closeTab = (id: string) => {
    const closing = windows.find((win) => win.id === id);
    // Closing the tab of a direct session ends it; Worker sessions keep running without a tab.
    if (closing?.type === 'agent-session' && isStandaloneSession(closing.workerId)) {
      void window.vibeMeet?.agentSessions?.close({ id: closing.workerId });
    }
    stage.closeWindow(id);
  };

  const toggleChangesPanel = () => {
    if (overlayOpen) {
      // The panel may already be open under the overlay; revealing it must not close it.
      onCloseOverlay?.();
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
        openNewConversation(lastNewConversationTab(), { cwd: selectedCwd });
        return;
      case 'toggle-right-panel':
        toggleChangesPanel();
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
    if (!overlayOpen && active && activeLeafId && isTerminalSearchShortcut(event)) {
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
    if (overlayOpen && overlayShortcutAction(shortcut) === 'blocked') return;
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
  const sidebarToggleLabel = `${sidebar ? '收起侧栏' : '展开侧栏'} (${formatShortcut(['Mod', 'B'])})`;
  const activeSessionId = activeIsSession ? active?.workerId : undefined;

  return (
    <div
      ref={rootRef}
      className="local-terminal-workspace"
      data-sidebar={sidebar}
      data-right-panel={rightPanel}
      data-chrome={chromeKind}
      data-overlay={overlay ? 'true' : undefined}
      style={{
        '--right-panel-width': rightPanel ? `${rightWidth}px` : '0px',
        ...(sidebar ? { '--sidebar-width': `${sidebarWidth}px` } : {}),
      } as CSSProperties}
    >
      <header className="terminal-workspace-toolbar" onDoubleClick={onTitlebarDoubleClick}>
        {onBack && (
          <TipButton label="返回首页" onClick={onBack}>
            <ArrowLeft size={16} />
          </TipButton>
        )}
        <span className="terminal-workspace-brand">AhaStudio</span>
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
        <aside
          className="terminal-workspace-sidebar"
          aria-label="项目目录"
          data-drop-active={dropActive || undefined}
          onDragEnter={onSidebarDragOver}
          onDragOver={onSidebarDragOver}
          onDragLeave={onSidebarDragLeave}
          onDrop={onSidebarDrop}
        >
          <WorkstreamSidebarSwitcher
            onOpenOrchestrator={openOrchestratorSession}
            onCreateWorkstream={() => openNewConversation('workstream', { cwd: selectedCwd })}
            onNotify={handleNotify}
            activeSessionId={activeSessionId}
          />
          {legacyImportError && defaultWorkstream && !workstreamSnapshot?.readOnly && (
            <div className="ws-ui ws-legacy-retry" role="status">
              <span title={legacyImportError}>旧目录导入失败：{legacyImportError}</span>
              <div className="ws-legacy-retry-actions">
                <button type="button" className="ws-btn" disabled={legacyImportBusy} onClick={() => void runLegacyImport(defaultWorkstream)}>
                  {legacyImportBusy ? '重试中…' : '重试导入'}
                </button>
                <button type="button" className="ws-btn is-ghost" aria-label="忽略提示" onClick={() => setLegacyImportError(null)}>忽略</button>
              </div>
            </div>
          )}
          <label className="terminal-directory-search">
            <Search size={14} />
            <input
              aria-label="搜索目录和终端"
              placeholder="搜索目录和终端"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <div className="terminal-directory-heading">
            <span>项目</span>
            <TipButton label="添加项目目录" onClick={() => void addFolder()}>
              <FolderPlus size={15} />
            </TipButton>
          </div>
          <div className="terminal-directory-list scrollbar-sidebar">
            {visibleFolders.map((path) => {
              const lineageItems = filterLineageForFolder(windowLineage, path);
              const tabs = lineageItems.map((item) => item.win);
              const matchingLineage = lineageItems.filter((item) =>
                item.win.title.toLowerCase().includes(query.toLowerCase()),
              );
              if (
                query &&
                !path.toLowerCase().includes(query.toLowerCase()) &&
                !matchingLineage.length
              ) {
                return null;
              }
              // A search match always shows its sessions, even inside a collapsed project.
              const collapsed = !query && isProjectCollapsed(collapsedProjects, path);
              const name = folderName(path);
              const menu = projectMenuModel(path);
              const unread = tabs.reduce(
                (count, win) =>
                  count +
                  stage
                    .getWindowLeafIds(win.id)
                    .filter((leafId) => agents.get(ptyIdForLeaf(leafId))?.unread).length,
                0,
              );
              return (
                <div className="terminal-directory-group" key={path} data-collapsed={collapsed || undefined}>
                  <ContextMenu>
                    <ContextMenuTrigger asChild>
                      <div
                        className={`terminal-directory-row ${selectedCwd && isSamePath(selectedCwd, path) ? 'is-selected' : ''}`}
                      >
                        <button
                          type="button"
                          className="terminal-directory-chevron"
                          aria-label={collapsed ? `展开 ${name}` : `折叠 ${name}`}
                          aria-expanded={!collapsed}
                          disabled={!tabs.length}
                          onClick={() => toggleProject(path)}
                        >
                          <ChevronRight size={13} aria-hidden="true" />
                        </button>
                        <button type="button" className="terminal-directory-open" title={path} onClick={() => selectFolder(path, true)}>
                          <FolderOpen size={14} />
                          <span>{name}</span>
                        </button>
                        {unread > 0 && (
                          <span className="terminal-directory-attention" role="status" aria-label={`${unread} 个 Agent 需要关注`}>
                            {unread}
                          </span>
                        )}
                        <span className="terminal-directory-row-actions">
                          <TipButton
                            className="terminal-directory-row-action"
                            label={`在 ${name} 新建对话`}
                            onClick={() => {
                              selectFolder(path, true);
                              openNewConversation(lastNewConversationTab(), { cwd: path });
                            }}
                          >
                            <Plus size={14} />
                          </TipButton>
                          <DropdownMenu>
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <DropdownMenuTrigger asChild>
                                  <button type="button" className="terminal-directory-row-action" aria-label={`${name} 的更多操作`}>
                                    <MoreHorizontal size={14} />
                                  </button>
                                </DropdownMenuTrigger>
                              </TooltipTrigger>
                              <TooltipContent side="bottom">更多操作</TooltipContent>
                            </Tooltip>
                            <DropdownMenuContent align="start" className="terminal-project-menu">
                              <ProjectDropdownItems model={menu} />
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </span>
                      </div>
                    </ContextMenuTrigger>
                    <ContextMenuContent className="terminal-project-menu">
                      <ProjectContextItems model={menu} />
                    </ContextMenuContent>
                  </ContextMenu>
                  {!collapsed && (query && !path.toLowerCase().includes(query.toLowerCase())
                    ? matchingLineage
                    : lineageItems
                  ).map(({ win, depth }) => {
                    const isSession = win.type === 'agent-session';
                    const winLeafId = stage.getActiveLeafId(win);
                    const winLeafCount = stage.getWindowLeafIds(win.id).length;
                    const state = terminalSessionStore.getState(winLeafId);
                    return (
                      <button
                        type="button"
                        key={win.id}
                        data-lineage-depth={depth > 0 ? depth : undefined}
                        className={`terminal-directory-session ${depth > 0 ? 'is-child-worker' : ''} ${active?.id === win.id ? 'is-active' : ''}`}
                        style={
                          depth > 0
                            ? ({ paddingLeft: `${12 + depth * 14}px` } as CSSProperties)
                            : undefined
                        }
                        onClick={() => selectTab(win.id)}
                        title={(isSession ? undefined : state.error) ?? win.title}
                      >
                        {depth > 0 && (
                          <span className="terminal-lineage-connector" aria-hidden="true">
                            └
                          </span>
                        )}
                        <TerminalProfileIcon
                          id={win.localCliId === 'shell' ? win.shellId : win.localCliId}
                          size={14}
                        />
                        <span>{win.title}</span>
                        {(() => {
                          if (isSession) {
                            const directSession = win.workerId
                              ? agentSessions.find((item) => item.id === win.workerId)
                              : undefined;
                            const live = directSession
                              ? directSession.status === 'running' || directSession.status === 'starting'
                              : false;
                            if (live) return <small className="is-agent">运行中</small>;
                            if (directSession?.status === 'failed') return <small>错误</small>;
                            return null;
                          }
                          const agentStatus = windowAgentStatus(win);
                          if (isAgentStatusVisible(agentStatus) && state.phase === 'running' && !state.error) {
                            return (
                              <small className="is-agent">
                                {winLeafCount > 1 ? `${winLeafCount}分屏 · ` : ''}
                                <AgentStatusBadge status={agentStatus} size={11} />
                                {agentStatusLabel(agentStatus)}
                              </small>
                            );
                          }
                          return (
                            <small>
                              {winLeafCount > 1 ? `${winLeafCount}分屏 · ` : ''}
                              {state.error ? '错误' : phaseLabels[state.phase]}
                            </small>
                          );
                        })()}
                      </button>
                    );
                  })}
                </div>
              );
            })}
            {!visibleFolders.length && (
              <p className="terminal-directory-hint">添加项目目录，或把文件夹拖到这里。</p>
            )}
          </div>
          <button
            type="button"
            className="terminal-add-folder"
            onClick={() => void addFolder()}
          >
            <Plus size={14} />
            添加目录
          </button>
          {dropActive && (
            <div className="sidebar-drop-zone" aria-hidden="true">
              <FolderPlus size={18} />
              <span>松开以添加项目文件夹</span>
            </div>
          )}
          <SidebarResizeHandle width={sidebarWidth} target={() => rootRef.current} onCommit={commitSidebarWidth} />
        </aside>
      )}

      <div className="terminal-workspace-tabs" onDoubleClick={onTitlebarDoubleClick}>
        <StageTabBar
          windows={folderWindows}
          activeWindowId={active?.id ?? null}
          onSelect={selectTab}
          onClose={closeTab}
          localOnly
          renderTabBadge={(win) => (win.type === 'agent-session' ? null : <AgentStatusBadge status={windowAgentStatus(win)} />)}
          {...(selectedCwd && window.vibeMeet?.agentSessions?.history ? { onOpenHistory: () => { dismissOverlay(); setHistoryOpen(true); } } : {})}
          onNewConversation={() => openNewConversation(lastNewConversationTab(), { cwd: selectedCwd })}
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
        />
        <div className="terminal-tab-actions">
          {active && activeLeafId && !overlayOpen && (
            <>
              <TipButton
                className={searchOpen ? 'is-active' : ''}
                label={`搜索终端内容 (${searchShortcut})`}
                onClick={() => setSearchOpen((prev) => !prev)}
              >
                <Search size={14} />
              </TipButton>
              <TipButton label="左右分屏 (Ctrl+Shift+D)" onClick={() => stage.splitPane(active.id, activeLeafId, 'horizontal')}>
                <Columns2 size={14} />
              </TipButton>
              <TipButton label="上下分屏 (Ctrl+Shift+E)" onClick={() => stage.splitPane(active.id, activeLeafId, 'vertical')}>
                <Rows2 size={14} />
              </TipButton>
              {activeLeafIds.length > 1 && (
                <TipButton label="均分所有窗格" onClick={() => stage.equalizePanes(active.id)}>
                  <Equal size={14} />
                </TipButton>
              )}
              <span className="terminal-tab-actions-sep" aria-hidden />
            </>
          )}
          <TipButton
            className={rightPanel ? 'is-active' : ''}
            label="Git、文件与工作树面板 (Ctrl+Shift+G)"
            aria-expanded={rightPanel}
            onClick={() => {
              if (overlayOpen) {
                onCloseOverlay?.();
                toggleRightPanel(true);
              } else {
                toggleRightPanel();
              }
            }}
          >
            <PanelRight size={14} />
          </TipButton>
        </div>
        {toolbarExtra && (
          <div className="terminal-workspace-toolbar-extra">
            {toolbarExtra}
          </div>
        )}
        <WindowControls />
      </div>
      {rightPanel && (
        <WorkspaceRightPanel
          swarmRequest={swarmRequest}
          onConsumeSwarmRequest={(nonce) => setSwarmRequest((curr) => (curr?.nonce === nonce ? undefined : curr))}
          workstreamNavRequest={workstreamNavRequest}
          onConsumeWorkstreamNavRequest={(nonce) => setWorkstreamNavRequest((curr) => (curr?.nonce === nonce ? null : curr))}
          activeSessionId={activeIsSession ? active?.workerId : undefined}
          cwd={panelCwd}
          tab={rightTab}
          onTabChange={changeRightTab}
          width={rightWidth}
          onWidthChange={changeRightWidth}
          commandSignal={commandSignal}
          onNotify={handleNotify}
          onClose={() => toggleRightPanel(false)}
          worktreeActions={worktreeActions}
          agentTargets={agentTargets}
          onAgentPromptSent={focusAgentTarget}
        />
      )}

      {overlay && <div className="workspace-overlay">{overlay}</div>}

      <main className="local-terminal-body">
        {active && activeIsSession ? (
          <AgentSessionView key={active.id} win={active} onNotify={handleNotify} />
        ) : active && activeLeafId ? (
          <SplitPaneContainer
            node={active.splitTree ?? { type: 'leaf', id: active.id }}
            activeLeafId={activeLeafId}
            panes={active.panes ?? {}}
            fallbackCwd={active.cwd}
            fallbackCliId={active.localCliId}
            fallbackShellId={active.shellId}
            fallbackTitle={active.title}
            leafCount={activeLeafIds.length}
            searchOpen={searchOpen}
            onOpenSearch={handleOpenSearch}
            onCloseSearch={handleCloseSearch}
            onFocusPane={(leafId) => stage.focusPane(active.id, leafId)}
            onSplitPane={(leafId, direction) =>
              stage.splitPane(active.id, leafId, direction)
            }
            onClosePane={(leafId) => requestClosePane(active.id, leafId)}
            onResizeRatio={(path, ratio, persist) =>
              stage.updateSplitRatio(active.id, path, ratio, persist)
            }
            onCwdChange={handleCwdChange}
            onNotify={handleNotify}
          />
        ) : (
          <WorkspaceLanding
            folder={selectedCwd && !isInternalFolder(selectedCwd, internalCwds, directories) ? folderName(selectedCwd) : null}
            workstream={activeWorkstream && !workstreamSnapshot?.readOnly ? { title: activeWorkstream.title } : null}
            busy={landingBusy}
            onEnterOrchestrator={() => { if (activeWorkstream) void enterOrchestrator(activeWorkstream); }}
            onNewWorkstream={() => openNewConversation('workstream', { cwd: selectedCwd })}
            onNewSession={() => openNewConversation('session', { cwd: selectedCwd })}
            onAddFolder={() => void addFolder()}
          />
        )}
        {historyOpen && selectedCwd && (
          <SessionHistoryPanel
            className="is-floating"
            cwd={selectedCwd}
            onClose={() => setHistoryOpen(false)}
            onOpened={() => setHistoryOpen(false)}
            onNotify={handleNotify}
          />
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
      </main>
      <NewConversationModal
        request={newConversation}
        onClose={() => setNewConversation(null)}
        knownFolders={projectFolders}
        {...(selectedCwd && !isInternalFolder(selectedCwd, internalCwds, directories) ? { defaultCwd: selectedCwd } : {})}
        pickFolder={pickCwd}
        onOpenOrchestrator={openOrchestratorSession}
        onLaunched={(path) => { if (path) selectFolder(path); }}
        onNotify={handleNotify}
      />
      <QuickJumpPalette
        open={quickJumpOpen}
        onOpenChange={setQuickJumpOpen}
        workstreams={workstreamSnapshot?.workstreams ?? []}
        activeWorkstreamId={workstreamSnapshot?.activeWorkstreamId ?? null}
        folders={projectFolders}
        tabs={windows}
        activeTabId={active?.id ?? null}
        tabFolder={windowFolder}
        onOpenWorkstream={(ws) => { if (!workstreamSnapshot?.readOnly) void enterOrchestrator(ws); else void workstreamClient.setActive(ws.id); }}
        onSelectFolder={(path) => {
          dismissOverlay();
          selectFolder(path, true);
        }}
        onSelectTab={selectTab}
        onNewWorkstream={() => openNewConversation('workstream', { cwd: selectedCwd })}
        onNewSession={() => openNewConversation('session', { cwd: selectedCwd })}
        onAddFolder={() => void addFolder()}
        onToggleRightPanel={() => toggleRightPanel()}
      />
      {pickerModal}
    </div>
  );
}
