// Refactored workspace sidebar: single-row inline search + project scope header,
// compact Activity / Code Review strip, scrollable Workstreams section, pinned & active stream
// cards or project folder shelves, bottom-anchored unified Archived shelf, keyboard tree nav,
// Mod+1..9 jump hints, and footer with in-place undo notice.
// Architecture and interaction patterns adapted from T3 Code
// (apps/web/src/components/Sidebar.tsx & sidebar/*, MIT, Copyright (c) 2026 T3 Tools Inc.).

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { ChevronDown, FolderPlus } from 'lucide-react';
import { useFolderBranches } from '../../hooks/useFolderBranches';
import { useForgeLinks } from '../../hooks/useForgeLinks';
import { isSamePath } from '../../lib/git-panel-model';
import { DRIVER_LABELS } from '../../lib/session-capabilities';
import {
  groupByRecency,
  isProjectPinned,
  projectKey,
  readPinnedProjects,
  readPinnedWindows,
  readProjectOrder,
  readProjectScope,
  readSidebarGrouping,
  readWorkstreamsCollapsed,
  reorderProjectFolders,
  togglePinnedProject,
  togglePinnedWindow,
  toggleProjectScopeKey,
  writePinnedProjects,
  writePinnedWindows,
  writeProjectOrder,
  writeProjectScope,
  writeSidebarGrouping,
  writeWorkstreamsCollapsed,
  type SidebarGrouping,
} from '../../lib/sidebar-layout';
import {
  buildJumpHintMap,
  buildProjectFolderGroups,
  filterAndRankSidebarItems,
  partitionSidebarItems,
  resolveSidebarSortAt,
  resolveSidebarTreeKey,
  type SidebarFilterableItem,
  type SidebarTreeNode,
} from '../../lib/sidebar-list-model';
import { resolveSessionRowStatus, resolveTerminalRowStatus, type SidebarRowStatus } from '../../lib/sidebar-status';
import { sidebarUndoStore } from '../../lib/sidebar-undo';
import { sidebarVisitsStore } from '../../lib/sidebar-visits';
import type { StageWindow } from '../../lib/stage-window-store';
import { isAutoManagedWorktreeFolder, type SidebarWindowLineageItem } from '../../lib/terminal-lineage';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { workstreamClient } from '../../lib/workstream-client';
import { filterNonOrchestratorLineage, orchestratorSessionIds, sidebarWorkstreamRows } from '../../lib/workstream-ui-model';
import type { AgentPaneStatus, AgentSessionInfo, ForgeLinkOwner } from '../../types';
import type { ActivityEntryProps } from '../activity/ActivityEntry';
import type { CodeReviewEntryProps } from '../forge/CodeReviewEntry';
import type { ProjectMenuModel } from '../sidebar/ProjectRowMenu';
import { SidebarArchivedShelf } from '../sidebar/SidebarArchivedShelf';
import { SidebarFolderDrop } from '../sidebar/SidebarFolderDrop';
import { SidebarFooterBar } from '../sidebar/SidebarFooterBar';
import { SidebarHeader } from '../sidebar/SidebarHeader';
import { SidebarProjectFolderHeader } from '../sidebar/SidebarProjectFolderHeader';
import { SidebarResizeHandle } from '../sidebar/SidebarResizeHandle';
import { SidebarRow } from '../sidebar/SidebarRow';
import { SidebarWorkstreamSection, type WorkstreamSidebarFilter } from '../sidebar/SidebarWorkstreamSection';
import {
  Button,
  Collapse,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../ui';
import '../sidebar/sidebar.css';

type WindowLineage = SidebarWindowLineageItem<StageWindow>[];

const JUMP_HINT_DELAY_MS = 200;

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

const linkOwnerOf = (win: StageWindow): ForgeLinkOwner | null =>
  win.type === 'agent-session' && win.workerId ? `session:${win.workerId}` : null;

function isEditableOrTerminal(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(target.closest('.xterm, [role="dialog"], [role="alertdialog"]'));
}

function hasOpenModalDialog(): boolean {
  return typeof document !== 'undefined' && Boolean(document.querySelector('[role="dialog"], [role="alertdialog"]'));
}

/** Sidebar actions on a standalone conversation, terminal or preview tab. */
export interface SidebarWindowActions {
  rename: (id: string, title: string) => void;
  archive: (id: string) => void;
  restore: (id: string) => void;
  /** Ends a conversation's session / a terminal's PTY and removes the tab. */
  remove: (id: string) => void;
}

export interface WorkspaceSidebarProps {
  windowLineage: WindowLineage;
  visibleFolders: string[];
  selectedCwd: string | undefined;
  activeWindowId: string | null;
  collapsedProjects: ReadonlySet<string>;
  agentSessions: readonly AgentSessionInfo[];
  getWindowLeafIds: (windowId: string) => string[];
  getActiveLeafId: (win: StageWindow) => string;
  windowAgentStatus: (win: StageWindow) => AgentPaneStatus | null | undefined;
  isLeafUnread: (leafId: string) => boolean;
  projectMenuModel: (path: string) => ProjectMenuModel;
  onToggleProject: (path: string) => void;
  onSelectFolder: (path: string) => void;
  onSelectTab: (id: string) => void;
  onNewConversationIn: (path: string) => void;
  onAddFolder: () => void;
  /** A dropped folder was accepted by the host. */
  onFolderAdded: (path: string) => void;
  sidebarWidth: number;
  viewportWidth?: number;
  resizeTarget: () => HTMLElement | null;
  onCommitWidth: (width: number) => void;
  onCollapseSidebar?: () => void;
  /** True while a full-window overlay (e.g. embedded settings) covers the workspace. */
  shortcutsBlocked?: boolean;
  switcher: {
    onOpenOrchestrator: (sessionId: string, orchestratorCwd: string, cliId?: string, workstreamId?: string) => void;
    onCreateWorkstream: () => void;
    onNotify: (message: string) => void;
    activeSessionId: string | undefined;
  };
  /** Bottom-left utility bar (settings and voice controls). */
  footer?: ReactNode;
  /** Archived standalone conversations / terminals, listed in the bottom-anchored 「已归档」 shelf. */
  archivedWindows?: readonly StageWindow[];
  windowActions?: SidebarWindowActions;
  /** Global activity & to-do center entry; the badge counts work waiting on the person. */
  activity?: ActivityEntryProps;
  codeReview?: CodeReviewEntryProps;
  /** Opens the Mod+K palette. */
  onOpenQuickJump: () => void;
  onNewConversation: () => void;
  /** The project folder a tab belongs to. */
  folderOf: (win: StageWindow) => string | undefined;
}

interface EnrichedWindowItem extends SidebarFilterableItem {
  win: StageWindow;
  effectiveFolder: string | undefined;
  isWorktree: boolean;
  splitCount: number;
  createdAt: number | null;
  errorTooltip: string | undefined;
}

export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const {
    windowLineage,
    visibleFolders,
    selectedCwd,
    activeWindowId,
    collapsedProjects,
    agentSessions,
    getWindowLeafIds,
    getActiveLeafId,
    windowAgentStatus,
    isLeafUnread,
    projectMenuModel,
    onToggleProject,
    onSelectFolder,
    onSelectTab,
    onNewConversationIn,
    onAddFolder,
    onFolderAdded,
    sidebarWidth,
    viewportWidth,
    resizeTarget,
    onCommitWidth,
    onCollapseSidebar,
    shortcutsBlocked = false,
    switcher,
    footer,
    archivedWindows = [],
    windowActions,
    activity,
    codeReview,
    onOpenQuickJump,
    onNewConversation,
    folderOf,
  } = props;

  const sidebarRef = useRef<HTMLElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [grouping, setGrouping] = useState<SidebarGrouping>(() => readSidebarGrouping(localStorage));
  const [query, setQuery] = useState('');
  const [workstreamFilter, setWorkstreamFilter] = useState<WorkstreamSidebarFilter>('all');
  const [pinnedWindows, setPinnedWindows] = useState<string[]>(() => readPinnedWindows(localStorage));
  const [pinnedProjects, setPinnedProjects] = useState<Set<string>>(() => readPinnedProjects(localStorage));
  const [projectOrder, setProjectOrder] = useState<string[]>(() => readProjectOrder(localStorage));
  const [projectScopeKeys, setProjectScopeKeys] = useState<string[]>(() => readProjectScope(localStorage));
  const [workstreamsCollapsed, setWorkstreamsCollapsed] = useState<boolean>(() => readWorkstreamsCollapsed(localStorage));
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() => new Set());
  const [deleting, setDeleting] = useState<StageWindow | null>(null);
  const [draggedProject, setDraggedProject] = useState<{ path: string; pinned: boolean } | null>(null);
  const [showJumpHints, setShowJumpHints] = useState(false);

  // Refs keep memoized row/folder callbacks stable without running side effects inside setState updaters.
  const windowLineageRef = useRef(windowLineage);
  windowLineageRef.current = windowLineage;
  const pinnedWindowsRef = useRef(pinnedWindows);
  pinnedWindowsRef.current = pinnedWindows;
  const pinnedProjectsRef = useRef(pinnedProjects);
  pinnedProjectsRef.current = pinnedProjects;
  const projectScopeRef = useRef(projectScopeKeys);
  projectScopeRef.current = projectScopeKeys;
  const workstreamsCollapsedRef = useRef(workstreamsCollapsed);
  workstreamsCollapsedRef.current = workstreamsCollapsed;
  const draggedProjectRef = useRef(draggedProject);
  draggedProjectRef.current = draggedProject;
  const visibleFoldersRef = useRef(visibleFolders);
  visibleFoldersRef.current = visibleFolders;
  const projectOrderRef = useRef(projectOrder);
  projectOrderRef.current = projectOrder;

  const { links } = useForgeLinks();
  const visitsMap = useSyncExternalStore(sidebarVisitsStore.subscribe, sidebarVisitsStore.getSnapshot);
  const workstreamsState = useSyncExternalStore(workstreamClient.subscribeIndex, workstreamClient.getSnapshot);
  const workstreamsShown = workstreamsState.available && Boolean(workstreamsState.snapshot);

  const changeGrouping = useCallback((next: SidebarGrouping) => {
    writeSidebarGrouping(localStorage, next);
    setGrouping(next);
  }, []);

  const updateProjectScope = useCallback((next: string[]) => {
    writeProjectScope(localStorage, next);
    setProjectScopeKeys(next);
  }, []);

  const handleToggleScopeKey = useCallback((path: string) => {
    const next = toggleProjectScopeKey(projectScopeRef.current, path);
    writeProjectScope(localStorage, next);
    setProjectScopeKeys(next);
  }, []);

  const handleTogglePinProject = useCallback((path: string) => {
    const next = togglePinnedProject(pinnedProjectsRef.current, path);
    writePinnedProjects(localStorage, next);
    setPinnedProjects(next);
  }, []);

  const handleToggleWorkstreamsCollapsed = useCallback(() => {
    const next = !workstreamsCollapsedRef.current;
    writeWorkstreamsCollapsed(localStorage, next);
    setWorkstreamsCollapsed(next);
  }, []);

  const handleTogglePinWindow = useCallback((id: string) => {
    const prev = pinnedWindowsRef.current;
    const wasPinned = prev.includes(id);
    const next = togglePinnedWindow(prev, id);
    writePinnedWindows(localStorage, next);
    setPinnedWindows(next);
    if (wasPinned) {
      const winTitle = windowLineageRef.current.find((item) => item.win.id === id)?.win.title ?? '会话';
      sidebarUndoStore.push({
        label: '已取消置顶',
        detail: `已取消置顶「${winTitle}」`,
        undo: () => {
          const curr = pinnedWindowsRef.current;
          if (curr.includes(id)) return;
          const restored = [id, ...curr];
          writePinnedWindows(localStorage, restored);
          setPinnedWindows(restored);
        },
      });
    }
  }, []);

  const handleArchiveWindow = useCallback((id: string) => {
    if (!windowActions) return;
    const winTitle = windowLineageRef.current.find((item) => item.win.id === id)?.win.title ?? '会话';
    windowActions.archive(id);
    sidebarUndoStore.push({
      label: '已归档',
      detail: `已归档「${winTitle}」`,
      undo: () => windowActions.restore(id),
    });
  }, [windowActions]);

  const handleRenameWindow = useCallback((id: string, title: string) => {
    windowActions?.rename(id, title);
  }, [windowActions]);

  const handleDragStartProject = useCallback((path: string, pinned: boolean) => {
    setDraggedProject({ path, pinned });
  }, []);

  const handleDragEndProject = useCallback(() => {
    setDraggedProject(null);
  }, []);

  const handleDropProject = useCallback((targetPath: string) => {
    const dragged = draggedProjectRef.current;
    if (!dragged) return;
    const reordered = reorderProjectFolders(
      visibleFoldersRef.current,
      dragged.path,
      targetPath,
      pinnedProjectsRef.current,
      projectOrderRef.current,
    );
    setDraggedProject(null);
    if (reordered) {
      writeProjectOrder(localStorage, reordered);
      setProjectOrder(reordered);
    }
  }, []);

  // Orchestrator conversations live in the Workstreams section; never duplicate them below.
  const projectLineage = useMemo(
    () => (workstreamsShown ? filterNonOrchestratorLineage(windowLineage, orchestratorSessionIds(agentSessions)) : windowLineage),
    [workstreamsShown, windowLineage, agentSessions],
  );

  const sessionById = useMemo(
    () => new Map(agentSessions.map((session) => [session.id, session] as const)),
    [agentSessions],
  );

  const branchFolders = useMemo(
    () => projectLineage.flatMap(({ win }) => {
      const path = folderOf(win);
      return path ? [path] : [];
    }),
    [projectLineage, folderOf],
  );
  const branches = useFolderBranches(branchFolders);

  // Drop stale project scope keys that no longer exist in visibleFolders.
  const activeScopeKeys = useMemo(() => {
    if (projectScopeKeys.length === 0) return projectScopeKeys;
    const known = new Set(visibleFolders.map(projectKey));
    return projectScopeKeys.filter((key) => known.has(key));
  }, [projectScopeKeys, visibleFolders]);

  const enrichedItems = useMemo<EnrichedWindowItem[]>(() => {
    return projectLineage.map(({ win, effectiveFolder }) => {
      const folder = folderOf(win) ?? effectiveFolder;
      const isSession = win.type === 'agent-session';
      const session = isSession && win.workerId ? sessionById.get(win.workerId) : undefined;
      const launchName = session ? `${DRIVER_LABELS[session.provider]} 会话` : null;
      const title = session && win.title === launchName ? (session.title || '新对话') : win.title;
      const leafId = getActiveLeafId(win);
      const leafIds = getWindowLeafIds(win.id);
      const termState = isSession || win.type === 'file' ? null : terminalSessionStore.getState(leafId);
      const agentStatus = isSession || win.type === 'file' ? null : windowAgentStatus(win);
      const unreadTerminal = leafIds.some(isLeafUnread);
      const visit = session ? visitsMap[session.id] : undefined;

      const status: SidebarRowStatus = isSession
        ? resolveSessionRowStatus(session, {
            lastVisitedAt: visit?.visitedAt,
            lastCompletedAt: visit?.completedAt,
          })
        : win.type === 'file'
          ? 'idle'
          : resolveTerminalRowStatus({
              phase: termState?.phase,
              error: termState?.error,
              agentStatus,
              unread: unreadTerminal,
            });

      const createdAt = session?.createdAt ?? null;
      const sortAt = resolveSidebarSortAt({
        windowId: win.id,
        sessionCreatedAt: createdAt,
        completedAt: visit?.completedAt,
        terminalUpdatedAt: agentStatus?.updatedAt,
      });
      const branch = folder ? branches.get(projectKey(folder)) ?? null : null;

      return {
        id: win.id,
        win,
        effectiveFolder: folder,
        folderPath: folder,
        folderName: folder ? folderName(folder) : undefined,
        title,
        branch,
        providerLabel: session ? DRIVER_LABELS[session.provider] : null,
        status,
        sortAt,
        isWorktree: Boolean(win.cwd && isAutoManagedWorktreeFolder(win.cwd)),
        splitCount: leafIds.length,
        createdAt,
        errorTooltip: termState?.error ?? undefined,
      };
    });
  }, [projectLineage, folderOf, sessionById, getActiveLeafId, getWindowLeafIds, isLeafUnread, visitsMap, windowAgentStatus, branches]);

  const filteredItems = useMemo(
    () => filterAndRankSidebarItems(enrichedItems, { query, projectScopeKeys: activeScopeKeys }),
    [enrichedItems, query, activeScopeKeys],
  );

  const { pinned: pinnedItems, active: activeItems } = useMemo(
    () => partitionSidebarItems(filteredItems, pinnedWindows),
    [filteredItems, pinnedWindows],
  );

  const isSearching = query.trim().length > 0;
  const nowDayStamp = new Date().setHours(0, 0, 0, 0);
  const recencyBuckets = useMemo(
    () => (grouping === 'time' && !isSearching
      ? groupByRecency(activeItems, (item) => item.createdAt ?? (item.sortAt > 0 ? item.sortAt : null), nowDayStamp)
      : []),
    [grouping, isSearching, activeItems, nowDayStamp],
  );

  const projectGroups = useMemo(() => {
    const groups = buildProjectFolderGroups({
      folders: visibleFolders,
      items: activeItems,
      pinnedProjects,
      customOrder: projectOrder,
      collapsedProjects,
      expandedFolders,
      projectScopeKeys: activeScopeKeys,
      activeItemId: activeWindowId,
      forceExpand: isSearching,
    });
    if (!isSearching) return groups;
    const norm = query.trim().toLowerCase();
    return groups.filter((group) => group.allItems.length > 0 || folderName(group.path).toLowerCase().includes(norm));
  }, [visibleFolders, activeItems, pinnedProjects, projectOrder, collapsedProjects, expandedFolders, activeScopeKeys, activeWindowId, isSearching, query]);

  // Filtered Workstreams (independent of collapse state) so tree nav, expand-on-ArrowRight,
  // and Mod+1..9 jump numbering stay strictly in sync with SidebarWorkstreamSection.
  const filteredWorkstreams = useMemo(() => {
    if (!workstreamsShown || !workstreamsState.snapshot) return [];
    return sidebarWorkstreamRows(workstreamsState.snapshot, agentSessions, {
      query,
      activeSessionId: switcher.activeSessionId,
    }).filter((row) =>
      workstreamFilter === 'all' || (workstreamFilter === 'attention' ? row.attention > 0 : row.live),
    );
  }, [workstreamsShown, workstreamsState.snapshot, agentSessions, query, switcher.activeSessionId, workstreamFilter]);

  const workstreamsSectionRendered = workstreamsShown && (!isSearching || filteredWorkstreams.length > 0);
  const workstreamsEffectiveCollapsed = workstreamsCollapsed && !isSearching;

  const { treeNodes, jumpRowIds } = useMemo(() => {
    const nodes: SidebarTreeNode[] = [];
    const jumps: string[] = [];

    if (workstreamsSectionRendered) {
      nodes.push({
        id: 'section:workstreams',
        kind: 'section',
        expanded: !workstreamsEffectiveCollapsed,
        hasChildren: filteredWorkstreams.length > 0,
      });
      if (!workstreamsEffectiveCollapsed) {
        for (const ws of filteredWorkstreams) {
          const id = `ws:${ws.id}`;
          nodes.push({ id, kind: 'item', parentId: 'section:workstreams' });
          jumps.push(id);
        }
      }
    }

    for (const item of pinnedItems) {
      const id = `win:${item.id}`;
      nodes.push({ id, kind: 'item' });
      jumps.push(id);
    }

    if (grouping === 'time') {
      const list = isSearching ? activeItems : recencyBuckets.flatMap((bucket) => bucket.items);
      for (const item of list) {
        const id = `win:${item.id}`;
        nodes.push({ id, kind: 'item' });
        jumps.push(id);
      }
      for (const group of projectGroups) {
        nodes.push({
          id: `folder:${group.key}`,
          kind: 'folder',
          expanded: false,
          hasChildren: false,
        });
      }
    } else {
      for (const group of projectGroups) {
        const folderId = `folder:${group.key}`;
        nodes.push({
          id: folderId,
          kind: 'folder',
          expanded: !group.collapsed,
          hasChildren: group.allItems.length > 0,
        });
        for (const item of group.visibleItems) {
          const id = `win:${item.id}`;
          nodes.push({ id, kind: 'item', parentId: folderId });
          jumps.push(id);
        }
      }
    }

    return { treeNodes: nodes, jumpRowIds: jumps };
  }, [workstreamsSectionRendered, workstreamsEffectiveCollapsed, filteredWorkstreams, pinnedItems, grouping, isSearching, activeItems, recencyBuckets, projectGroups]);

  const jumpHints = useMemo(
    () => (showJumpHints ? buildJumpHintMap(jumpRowIds) : new Map<string, string>()),
    [showJumpHints, jumpRowIds],
  );

  const activateJumpTarget = useCallback((rowId: string) => {
    if (rowId.startsWith('win:')) {
      onSelectTab(rowId.slice(4));
      return;
    }
    if (rowId.startsWith('ws:')) {
      const btn = sidebarRef.current?.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(rowId)}"]`);
      btn?.click();
    }
  }, [onSelectTab]);

  // Hold Mod for 200ms to reveal 1..9 jump hints; press Mod+1..9 to jump directly.
  // Any non-jump shortcut, modal dialog, or full-window overlay immediately dismisses hints.
  useEffect(() => {
    if (shortcutsBlocked) {
      setShowJumpHints(false);
      return;
    }
    const isMac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform);
    let revealTimer: ReturnType<typeof setTimeout> | null = null;
    const hideHints = () => {
      if (revealTimer !== null) {
        clearTimeout(revealTimer);
        revealTimer = null;
      }
      setShowJumpHints(false);
    };

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || isEditableOrTerminal(event.target) || hasOpenModalDialog()) {
        hideHints();
        return;
      }
      const modKey = isMac ? event.key === 'Meta' : event.key === 'Control';
      const modHeld = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;

      if (modKey && !event.altKey && !event.shiftKey && !event.repeat) {
        if (revealTimer === null) {
          revealTimer = setTimeout(() => {
            revealTimer = null;
            if (!hasOpenModalDialog()) setShowJumpHints(true);
          }, JUMP_HINT_DELAY_MS);
        }
        return;
      }

      if (modHeld && !event.altKey && !event.shiftKey && /^[1-9]$/.test(event.key)) {
        const target = jumpRowIds[Number(event.key) - 1];
        if (target) {
          event.preventDefault();
          event.stopPropagation();
          hideHints();
          activateJumpTarget(target);
        }
        return;
      }

      // Any other key (Ctrl+K, Ctrl+B, Ctrl+C, Shift, Alt, etc.) cancels the pending or visible hints.
      hideHints();
    };

    const onKeyUp = (event: globalThis.KeyboardEvent) => {
      if ((isMac && event.key === 'Meta') || (!isMac && event.key === 'Control')) {
        hideHints();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', hideHints);
    return () => {
      hideHints();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', hideHints);
    };
  }, [shortcutsBlocked, jumpRowIds, activateJumpTarget]);

  const focusSidebarRow = useCallback((rowId: string) => {
    const el = sidebarRef.current?.querySelector<HTMLElement>(`[data-sidebar-row="${CSS.escape(rowId)}"]`);
    el?.focus();
    el?.scrollIntoView({ block: 'nearest' });
  }, []);

  const handleRowKeyDown = useCallback((rowId: string, event: KeyboardEvent<HTMLElement>) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
    const outcome = resolveSidebarTreeKey(treeNodes, rowId, event.key);
    if (!outcome) return;
    event.preventDefault();
    if (outcome.type === 'focus') {
      focusSidebarRow(outcome.id);
      return;
    }
    if (outcome.id === 'section:workstreams') {
      handleToggleWorkstreamsCollapsed();
      return;
    }
    if (outcome.id.startsWith('folder:')) {
      const targetKey = outcome.id.slice('folder:'.length);
      const match = visibleFoldersRef.current.find((path) => projectKey(path) === targetKey);
      if (match) onToggleProject(match);
    }
  }, [treeNodes, focusSidebarRow, handleToggleWorkstreamsCollapsed, onToggleProject]);

  const handleSearchKeyDown = useCallback((event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape') {
      if (query) {
        event.preventDefault();
        setQuery('');
      } else {
        event.currentTarget.blur();
      }
      return;
    }
    if (event.key === 'ArrowDown') {
      const first = treeNodes[0];
      if (first) {
        event.preventDefault();
        focusSidebarRow(first.id);
      }
      return;
    }
    if (event.key === 'Enter') {
      const firstJump = jumpRowIds[0];
      if (firstJump) {
        event.preventDefault();
        activateJumpTarget(firstJump);
      }
    }
  }, [query, treeNodes, jumpRowIds, focusSidebarRow, activateJumpTarget]);

  const toggleFolderShowAll = useCallback((key: string) => {
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const pinnedSet = useMemo(() => new Set(pinnedWindows), [pinnedWindows]);

  // Cache per-folder menu models across unrelated renders so memo(SidebarProjectFolderHeader) holds.
  const folderMenuByPath = useMemo(() => {
    const map = new Map<string, ProjectMenuModel>();
    for (const group of projectGroups) {
      const base = projectMenuModel(group.path);
      map.set(group.path, {
        ...base,
        pinned: isProjectPinned(pinnedProjects, group.path),
        onTogglePin: () => handleTogglePinProject(group.path),
      });
    }
    return map;
  }, [projectGroups, projectMenuModel, pinnedProjects, handleTogglePinProject]);

  const renderRow = (item: EnrichedWindowItem, variant: 'card' | 'folder', parentId?: string) => {
    const rowId = `win:${item.id}`;
    const owner = linkOwnerOf(item.win);
    return (
      <SidebarRow
        key={item.id}
        win={item.win}
        rowId={rowId}
        parentId={parentId}
        variant={variant}
        title={item.title}
        providerLabel={item.providerLabel}
        folderName={item.folderName}
        showFolderName={variant === 'card' && (visibleFolders.length > 1 || !item.branch)}
        branch={item.branch}
        isWorktree={item.isWorktree}
        splitCount={item.splitCount}
        status={item.status}
        createdAt={item.createdAt}
        active={activeWindowId === item.id}
        pinned={pinnedSet.has(item.id)}
        prLink={owner ? links[owner] : undefined}
        jumpLabel={jumpHints.get(rowId)}
        errorTooltip={item.errorTooltip}
        canMutate={Boolean(windowActions)}
        onSelect={onSelectTab}
        onTogglePin={handleTogglePinWindow}
        onRename={handleRenameWindow}
        onArchive={handleArchiveWindow}
        onDelete={setDeleting}
        onRowKeyDown={handleRowKeyDown}
      />
    );
  };

  const hasAnyListContent = pinnedItems.length > 0 || activeItems.length > 0 || projectGroups.length > 0;

  return (
    <aside ref={sidebarRef} className="terminal-workspace-sidebar sb-shell" aria-label="侧边栏">
      <SidebarFolderDrop onFolderAdded={onFolderAdded}>
        <SidebarHeader
          searchInputRef={searchInputRef}
          query={query}
          onQueryChange={setQuery}
          onSearchKeyDown={handleSearchKeyDown}
          onOpenQuickJump={onOpenQuickJump}
          onNewConversation={onNewConversation}
          grouping={grouping}
          onChangeGrouping={changeGrouping}
          folders={visibleFolders}
          pinnedProjects={pinnedProjects}
          projectOrder={projectOrder}
          projectScopeKeys={activeScopeKeys}
          onSetScopeKeys={updateProjectScope}
          onToggleScopeKey={handleToggleScopeKey}
          onTogglePinProject={handleTogglePinProject}
          onAddFolder={onAddFolder}
          activity={activity}
          codeReview={codeReview}
        />

        <div className="sb-scroll scrollbar-sidebar">
          <SidebarWorkstreamSection
            collapsed={workstreamsCollapsed}
            onToggleCollapsed={handleToggleWorkstreamsCollapsed}
            filter={workstreamFilter}
            onFilterChange={setWorkstreamFilter}
            onOpenOrchestrator={switcher.onOpenOrchestrator}
            onCreateWorkstream={switcher.onCreateWorkstream}
            onNotify={switcher.onNotify}
            activeSessionId={switcher.activeSessionId}
            query={query}
            jumpHints={jumpHints}
            onRowKeyDown={handleRowKeyDown}
          />

          {pinnedItems.length > 0 && (
            <section className="sb-section" aria-label="已置顶">
              <div className="sb-section-head">
                <span style={{ paddingLeft: 4 }}>已置顶</span>
                <span className="sb-section-count">{pinnedItems.length}</span>
              </div>
              <ul role="presentation" style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                {pinnedItems.map((item) => renderRow(item, 'card'))}
              </ul>
            </section>
          )}

          {grouping === 'time' ? (
            <>
              {isSearching ? (
                activeItems.length > 0 && (
                  <section className="sb-section" aria-label="筛选结果">
                    <div className="sb-bucket-label">
                      <span>会话 ({activeItems.length})</span>
                    </div>
                    <ul role="presentation" style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                      {activeItems.map((item) => renderRow(item, 'card'))}
                    </ul>
                  </section>
                )
              ) : (
                recencyBuckets.map((bucket) => (
                  <section className="sb-section" key={bucket.key} aria-label={bucket.label}>
                    <div className="sb-bucket-label">
                      <span>{bucket.label}</span>
                    </div>
                    <ul role="presentation" style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                      {bucket.items.map((item) => renderRow(item, 'card'))}
                    </ul>
                  </section>
                ))
              )}
              {projectGroups.length > 0 && (
                <section className="sb-section" aria-label="项目目录">
                  <div className="sb-section-head">
                    <span style={{ paddingLeft: 4 }}>项目</span>
                    <span className="sb-section-tools">
                      <button
                        type="button"
                        className="sb-section-tool-btn"
                        aria-label="添加项目目录"
                        title="添加项目目录"
                        onClick={onAddFolder}
                      >
                        <FolderPlus size={13} aria-hidden="true" />
                      </button>
                    </span>
                  </div>
                  {projectGroups.map((group) => {
                    const name = folderName(group.path);
                    const folderId = `folder:${group.key}`;
                    const menu = folderMenuByPath.get(group.path)!;
                    return (
                      <SidebarProjectFolderHeader
                        key={group.path}
                        path={group.path}
                        rowId={folderId}
                        name={name}
                        selected={Boolean(selectedCwd && isSamePath(selectedCwd, group.path))}
                        pinned={group.pinned}
                        collapsed={false}
                        collapsible={false}
                        hiddenCount={0}
                        statusDot={group.allStatusDot}
                        menu={menu}
                        draggedPath={draggedProject?.path ?? null}
                        draggedPinned={draggedProject?.pinned ?? null}
                        onDragStartProject={handleDragStartProject}
                        onDragEndProject={handleDragEndProject}
                        onDropOnProject={handleDropProject}
                        onToggle={onToggleProject}
                        onSelectFolder={onSelectFolder}
                        onNewConversationIn={onNewConversationIn}
                        onRowKeyDown={handleRowKeyDown}
                      />
                    );
                  })}
                </section>
              )}
            </>
          ) : (
            visibleFolders.length > 0 && (
              <section className="sb-section" aria-label="项目列表">
                <div className="sb-section-head">
                  <span style={{ paddingLeft: 4 }}>项目</span>
                  <span className="sb-section-tools">
                    <button
                      type="button"
                      className="sb-section-tool-btn"
                      aria-label="添加项目目录"
                      title="添加项目目录"
                      onClick={onAddFolder}
                    >
                      <FolderPlus size={13} aria-hidden="true" />
                    </button>
                  </span>
                </div>
                {projectGroups.map((group) => {
                  const name = folderName(group.path);
                  const folderId = `folder:${group.key}`;
                  const menu = folderMenuByPath.get(group.path)!;
                  return (
                    <div className="sb-folder-group" key={group.path}>
                      <SidebarProjectFolderHeader
                        path={group.path}
                        rowId={folderId}
                        name={name}
                        selected={Boolean(selectedCwd && isSamePath(selectedCwd, group.path))}
                        pinned={group.pinned}
                        collapsed={group.collapsed}
                        hiddenCount={group.hiddenCount}
                        statusDot={group.statusDot}
                        menu={menu}
                        draggedPath={draggedProject?.path ?? null}
                        draggedPinned={draggedProject?.pinned ?? null}
                        onDragStartProject={handleDragStartProject}
                        onDragEndProject={handleDragEndProject}
                        onDropOnProject={handleDropProject}
                        onToggle={onToggleProject}
                        onSelectFolder={onSelectFolder}
                        onNewConversationIn={onNewConversationIn}
                        onRowKeyDown={handleRowKeyDown}
                      />
                      {group.allItems.length > 0 && (
                        <Collapse open={!group.collapsed}>
                          <ul role="presentation" style={{ margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 1 }}>
                            {group.visibleItems.map((item) => renderRow(item, 'folder', folderId))}
                          </ul>
                          {group.hiddenCount > 0 && (
                            <button
                              type="button"
                              className="sb-show-more-btn"
                              onClick={() => toggleFolderShowAll(group.key)}
                            >
                              <ChevronDown size={12} aria-hidden="true" />
                              <span>显示其余 {group.hiddenCount} 条</span>
                            </button>
                          )}
                          {group.canShowLess && (
                            <button
                              type="button"
                              className="sb-show-more-btn"
                              onClick={() => toggleFolderShowAll(group.key)}
                            >
                              <ChevronDown size={12} style={{ transform: 'rotate(180deg)' }} aria-hidden="true" />
                              <span>收起</span>
                            </button>
                          )}
                        </Collapse>
                      )}
                    </div>
                  );
                })}
              </section>
            )
          )}

          {!hasAnyListContent && (
            <div className="sb-empty">
              {visibleFolders.length === 0 ? (
                <>
                  <span>还没有项目目录，可添加或直接拖入文件夹</span>
                  <button type="button" className="sb-empty-btn" onClick={onAddFolder}>
                    <FolderPlus size={13} aria-hidden="true" />
                    <span>添加项目目录</span>
                  </button>
                </>
              ) : isSearching ? (
                <>
                  <span>没有匹配「{query.trim()}」的会话</span>
                  <button type="button" className="sb-empty-btn" onClick={() => setQuery('')}>
                    清空筛选
                  </button>
                </>
              ) : activeScopeKeys.length > 0 ? (
                <>
                  <span>所选项目下暂无活跃会话</span>
                  <button type="button" className="sb-empty-btn" onClick={() => updateProjectScope([])}>
                    显示全部项目
                  </button>
                </>
              ) : (
                <span>点击右上角新建对话，或切到按项目视图浏览目录</span>
              )}
            </div>
          )}

          <SidebarArchivedShelf
            archivedWindows={archivedWindows}
            query={query}
            onRestoreWindow={windowActions?.restore}
            onRequestDeleteWindow={setDeleting}
            onNotify={switcher.onNotify}
          />
        </div>

        <SidebarFooterBar footer={footer} shortcutsBlocked={shortcutsBlocked} />
      </SidebarFolderDrop>

      <SidebarResizeHandle
        width={sidebarWidth}
        viewportWidth={viewportWidth}
        target={resizeTarget}
        onCommit={onCommitWidth}
        onCollapse={onCollapseSidebar}
      />

      <Dialog open={Boolean(deleting)} onOpenChange={(open) => { if (!open) setDeleting(null); }}>
        {deleting && (
          <DialogContent size="sm">
            <DialogHeader>
              <DialogTitle>删除「{deleting.title}」？</DialogTitle>
              <DialogDescription>
                {deleting.type === 'agent-session'
                  ? '会结束这个对话的会话并移除它的标签。'
                  : deleting.type === 'file'
                    ? '会关闭这个预览标签。'
                    : '会关闭这个终端并终止其中正在运行的进程。'}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="secondary" onClick={() => setDeleting(null)}>取消</Button>
              <Button
                variant="destructive"
                onClick={() => {
                  windowActions?.remove(deleting.id);
                  setDeleting(null);
                }}
              >
                删除
              </Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </aside>
  );
}
