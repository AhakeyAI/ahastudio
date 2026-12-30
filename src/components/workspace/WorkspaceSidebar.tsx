import { useMemo, useState, useSyncExternalStore, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import { Archive, ArchiveRestore, ChevronRight, ExternalLink, FolderOpen, FolderPlus, ListFilter, MoreHorizontal, Pencil, Plus, Search, Trash2, Unlink } from 'lucide-react';
import { useFolderBranches } from '../../hooks/useFolderBranches';
import { useForgeLinks } from '../../hooks/useForgeLinks';
import { agentStatusLabel, isAgentStatusVisible } from '../../lib/agent-status-view';
import { isSamePath } from '../../lib/git-panel-model';
import { groupByRecency, isProjectCollapsed, projectKey, readSidebarGrouping, writeSidebarGrouping, type SidebarGrouping } from '../../lib/sidebar-layout';
import { DRIVER_LABELS } from '../../lib/session-capabilities';
import type { StageWindow } from '../../lib/stage-window-store';
import { filterLineageForFolder, type SidebarWindowLineageItem } from '../../lib/terminal-lineage';
import { terminalSessionStore } from '../../lib/terminal-session-store';
import { toast } from '../../lib/toast';
import { workstreamClient } from '../../lib/workstream-client';
import { filterNonOrchestratorLineage, formatRelativeTime, orchestratorSessionIds } from '../../lib/workstream-ui-model';
import type { AgentPaneStatus, AgentSessionInfo, ForgeLinkedPullRequest, ForgeLinkOwner } from '../../types';
import { AgentStatusBadge } from '../AgentStatusBadge';
import { SidebarResizeHandle } from '../sidebar/SidebarResizeHandle';
import { ProjectContextItems, ProjectDropdownItems, type ProjectMenuModel } from '../sidebar/ProjectRowMenu';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import {
  Button,
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
  ShortcutChip,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  Collapse,
} from '../ui';
import { WorkstreamSidebarSwitcher } from '../workstream/WorkstreamSidebarSwitcher';
import { TipButton } from './TipButton';
import { ActivityEntry, type ActivityEntryProps } from '../activity/ActivityEntry';
import { CodeReviewEntry, type CodeReviewEntryProps } from '../forge/CodeReviewEntry';
import { openWebPage } from '../forge/ForgeMarkdown';
import { PullRequestChip, unlinkPullRequest } from '../forge/LinkedPullRequest';
import { StageFileIcon } from './StageFileIcon';

type WindowLineage = SidebarWindowLineageItem<StageWindow>[];

const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

const phaseLabels = {
  starting: '启动中',
  running: '运行中',
  exited: '已退出',
  error: '错误',
  closing: '关闭中',
};

/** Sidebar actions on a standalone conversation, terminal or preview tab. */
export interface SidebarWindowActions {
  rename: (id: string, title: string) => void;
  archive: (id: string) => void;
  restore: (id: string) => void;
  /** Ends a conversation's session / a terminal's PTY and removes the tab. */
  remove: (id: string) => void;
}

function windowKindLabel(win: StageWindow): string {
  if (win.type === 'agent-session') return '对话';
  if (win.type === 'file') return '预览';
  return '终端';
}

function WindowMenuItems({ kit, win, archived, linked, onRename, onArchive, onRestore, onDelete }: {
  kit: 'dropdown' | 'context';
  win: StageWindow;
  archived: boolean;
  linked?: { owner: ForgeLinkOwner; link: ForgeLinkedPullRequest };
  onRename: () => void;
  onArchive: () => void;
  onRestore: () => void;
  onDelete: () => void;
}) {
  const Item = kit === 'dropdown' ? DropdownMenuItem : ContextMenuItem;
  const Separator = kit === 'dropdown' ? DropdownMenuSeparator : ContextMenuSeparator;
  return (
    <>
      {!archived && (
        <Item onSelect={onRename}>
          <Pencil size={14} aria-hidden="true" />
          重命名
        </Item>
      )}
      {archived ? (
        <Item onSelect={onRestore}>
          <ArchiveRestore size={14} aria-hidden="true" />
          恢复
        </Item>
      ) : (
        <Item disabled={win.type === 'file'} onSelect={onArchive}>
          <Archive size={14} aria-hidden="true" />
          归档
        </Item>
      )}
      {!archived && linked && (
        <>
          <Separator />
          {linked.link.pullRequest && (
            <Item onSelect={() => openWebPage(linked.link.pullRequest?.url)}>
              <ExternalLink size={14} aria-hidden="true" />
              在 GitHub 打开 PR #{linked.link.number}
            </Item>
          )}
          <Item onSelect={() => void unlinkPullRequest(linked.owner, linked.link.number)}>
            <Unlink size={14} aria-hidden="true" />
            取消关联 PR #{linked.link.number}
          </Item>
        </>
      )}
      <Separator />
      <Item variant="destructive" onSelect={onDelete}>
        <Trash2 size={14} aria-hidden="true" />
        {archived ? '永久删除' : '删除'}
      </Item>
    </>
  );
}

function hasDraggedFiles(event: DragEvent<HTMLElement>) {
  return Array.from(event.dataTransfer?.types ?? []).includes('Files');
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
  resizeTarget: () => HTMLElement | null;
  onCommitWidth: (width: number) => void;
  switcher: {
    onOpenOrchestrator: (sessionId: string, orchestratorCwd: string, cliId?: string, workstreamId?: string) => void;
    onCreateWorkstream: () => void;
    onNotify: (message: string) => void;
    activeSessionId: string | undefined;
  };
  /** Bottom-left utility bar (settings and voice controls). */
  footer?: ReactNode;
  /** Archived standalone conversations / terminals, listed in the collapsible 「已归档」 section. */
  archivedWindows?: readonly StageWindow[];
  windowActions?: SidebarWindowActions;
  /** Global activity & to-do center entry; the badge counts work waiting on the person. */
  activity?: ActivityEntryProps;
  codeReview?: CodeReviewEntryProps;
  /** Opens the Mod+K palette (the sidebar search bar is its trigger). */
  onOpenQuickJump: () => void;
  onNewConversation: () => void;
  /** The project folder a tab belongs to (shown under its title when grouped by time). */
  folderOf: (win: StageWindow) => string | undefined;
}

/** Left column: search trigger, quick entries, the flat Workstreams list, then conversations (by time or by project) and project folders. */
export function WorkspaceSidebar(props: WorkspaceSidebarProps) {
  const {
    windowLineage, visibleFolders, selectedCwd, activeWindowId, collapsedProjects, agentSessions,
    getWindowLeafIds, getActiveLeafId, windowAgentStatus, isLeafUnread, projectMenuModel,
    onToggleProject, onSelectFolder, onSelectTab, onNewConversationIn, onAddFolder, onFolderAdded,
    sidebarWidth, resizeTarget, onCommitWidth, switcher, footer,
    archivedWindows = [], windowActions, activity, codeReview, onOpenQuickJump, onNewConversation, folderOf,
  } = props;
  const [grouping, setGrouping] = useState<SidebarGrouping>(() => readSidebarGrouping(localStorage));
  const changeGrouping = (next: string) => {
    const value: SidebarGrouping = next === 'project' ? 'project' : 'time';
    writeSidebarGrouping(localStorage, value);
    setGrouping(value);
  };
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [renaming, setRenaming] = useState<{ id: string; draft: string } | null>(null);
  const [deleting, setDeleting] = useState<StageWindow | null>(null);
  const { links } = useForgeLinks();
  const linkedOf = (win: StageWindow) => {
    const owner: ForgeLinkOwner | null = win.type === 'agent-session' && win.workerId ? `session:${win.workerId}` : null;
    const link = owner ? links[owner] : undefined;
    return owner && link ? { owner, link } : undefined;
  };
  const menuFor = (win: StageWindow, archived: boolean) => ({
    win,
    archived,
    linked: linkedOf(win),
    onRename: () => setRenaming({ id: win.id, draft: win.title }),
    onArchive: () => windowActions?.archive(win.id),
    onRestore: () => windowActions?.restore(win.id),
    onDelete: () => setDeleting(win),
  });
  const commitRename = () => {
    if (!renaming) return;
    const title = renaming.draft.trim();
    if (title) windowActions?.rename(renaming.id, title.slice(0, 120));
    setRenaming(null);
  };
  const shownArchived = archivedWindows;
  const [dropActive, setDropActive] = useState(false);
  const workstreams = useSyncExternalStore(workstreamClient.subscribeIndex, workstreamClient.getSnapshot);
  const workstreamsShown = workstreams.available && Boolean(workstreams.snapshot);
  // Orchestrator conversations are the rows of the Workstreams list; never list them again under a project.
  const projectLineage = useMemo(
    () => (workstreamsShown ? filterNonOrchestratorLineage(windowLineage, orchestratorSessionIds(agentSessions)) : windowLineage),
    [workstreamsShown, windowLineage, agentSessions],
  );

  // OS folder drag-and-drop onto the sidebar. Only directories count; main re-validates the path.
  const onDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasDraggedFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (!dropActive) setDropActive(true);
  };
  const onDragLeave = (event: DragEvent<HTMLElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setDropActive(false);
  };
  const onDrop = (event: DragEvent<HTMLElement>) => {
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
          onFolderAdded(res.path);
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

  const now = Date.now();
  const sessionOf = (win: StageWindow) => (win.workerId ? agentSessions.find((item) => item.id === win.workerId) : undefined);
  const recencyBuckets = grouping === 'time'
    ? groupByRecency(projectLineage, ({ win }) => (win.type === 'agent-session' ? sessionOf(win)?.createdAt : null), now)
    : [];
  const branches = useFolderBranches(
    grouping === 'time' ? projectLineage.flatMap(({ win }) => folderOf(win) ?? []) : [],
  );
  /** Second line of a time-grouped row: what kind of tab, then branch (or folder) it works in. */
  const rowDetail = (win: StageWindow, folder: string | undefined) => {
    const branch = folder ? branches.get(projectKey(folder)) : undefined;
    const place = [visibleFolders.length > 1 || !branch ? folder && folderName(folder) : '', branch].filter(Boolean).join(' · ');
    return win.type === 'agent-session' ? place : [windowKindLabel(win), place].filter(Boolean).join(' · ');
  };
  const listTools = (
    <span className="terminal-directory-heading-tools">
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label="会话分组方式">
                <ListFilter size={14} />
              </button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent side="bottom">分组方式</TooltipContent>
        </Tooltip>
        <DropdownMenuContent align="end">
          <DropdownMenuLabel>会话分组</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={grouping} onValueChange={changeGrouping}>
            <DropdownMenuRadioItem value="time">按时间</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="project">按项目</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
      <TipButton label="添加项目目录" onClick={onAddFolder}>
        <FolderPlus size={14} />
      </TipButton>
    </span>
  );
  const renderWindowRow = (win: StageWindow, depth: number, twoLine: boolean) => {
    const isSession = win.type === 'agent-session' || win.type === 'file';
    const isPreview = win.type === 'file';
    const winLeafId = getActiveLeafId(win);
    const winLeafCount = getWindowLeafIds(win.id).length;
    const state = terminalSessionStore.getState(winLeafId);
    const directSession = isSession ? sessionOf(win) : undefined;
    const folder = twoLine ? folderOf(win) : undefined;
    const age = twoLine && directSession ? formatRelativeTime(directSession.createdAt, now) : '';
    // The tab keeps its launch name until renamed; the conversation's own title says what it is about.
    const launchName = directSession ? `${DRIVER_LABELS[directSession.provider]} 会话` : null;
    const title = directSession && win.title === launchName ? directSession.title || '新对话' : win.title;
    const linked = linkedOf(win);
    const status = (() => {
      if (isSession) {
        if (directSession && (directSession.status === 'running' || directSession.status === 'starting')) return <small className="is-agent">运行中</small>;
        if (directSession?.status === 'failed') return <small>错误</small>;
        return age ? <small className="tnum">{age}</small> : null;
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
      // A healthy idle terminal needs no status word; only splits and problems are worth the space.
      if (twoLine && !state.error && state.phase === 'running') return winLeafCount > 1 ? <small>{winLeafCount}分屏</small> : null;
      return (
        <small>
          {winLeafCount > 1 ? `${winLeafCount}分屏 · ` : ''}
          {state.error ? '错误' : phaseLabels[state.phase]}
        </small>
      );
    })();
    const row = (
      <button
        type="button"
        data-lineage-depth={depth > 0 ? depth : undefined}
        className={`terminal-directory-session ${twoLine ? 'is-two-line' : ''} ${depth > 0 ? 'is-child-worker' : ''} ${activeWindowId === win.id ? 'is-active' : ''}`}
        style={depth > 0 ? ({ paddingLeft: `${12 + depth * 14}px` } as CSSProperties) : undefined}
        onClick={() => onSelectTab(win.id)}
        title={(isSession ? undefined : state.error) ?? [title, directSession && DRIVER_LABELS[directSession.provider], folder].filter(Boolean).join('\n')}
      >
        {depth > 0 && (
          <span className="terminal-lineage-connector" aria-hidden="true">
            └
          </span>
        )}
        {!twoLine && (isPreview ? <StageFileIcon win={win} /> : <TerminalProfileIcon id={win.localCliId === 'shell' ? win.shellId : win.localCliId} size={14} />)}
        {twoLine ? (
          <span className="sidebar-session-text">
            <span className="sidebar-session-title">{title}</span>
            <span className="sidebar-session-sub">
              {linked && <PullRequestChip link={linked.link} />}
              <span className="sidebar-session-place">{rowDetail(win, folder)}</span>
            </span>
          </span>
        ) : (
          <>
            <span>{title}</span>
            {linked && <PullRequestChip link={linked.link} />}
          </>
        )}
        {status}
      </button>
    );
    if (!windowActions) return <div key={win.id} className="terminal-session-wrap">{row}</div>;
    const menu = menuFor(win, false);
    return (
      <ContextMenu key={win.id}>
        <ContextMenuTrigger asChild>
          <div className="terminal-session-wrap">
            {row}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="terminal-session-more" aria-label={`${title} 的更多操作`}>
                  <MoreHorizontal size={14} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="terminal-project-menu">
                <WindowMenuItems kit="dropdown" {...menu} />
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="terminal-project-menu">
          <WindowMenuItems kit="context" {...menu} />
        </ContextMenuContent>
      </ContextMenu>
    );
  };

  return (
    <aside
      className="terminal-workspace-sidebar"
      aria-label="项目目录"
      data-drop-active={dropActive || undefined}
      onDragEnter={onDragOver}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <button type="button" className="sidebar-search-trigger" onClick={onOpenQuickJump}>
        <Search size={14} aria-hidden="true" />
        <span>搜索或跳转…</span>
        <ShortcutChip keys={['Mod', 'K']} />
      </button>
      <div className="sidebar-quick">
        <button type="button" className="sidebar-quick-item" onClick={onNewConversation}>
          <Plus size={15} aria-hidden="true" />
          <span>新建对话</span>
          <ShortcutChip keys={['Mod', 'N']} />
        </button>
        {activity && <ActivityEntry {...activity} />}
        {codeReview && <CodeReviewEntry {...codeReview} />}
      </div>
      <WorkstreamSidebarSwitcher
        onOpenOrchestrator={switcher.onOpenOrchestrator}
        onCreateWorkstream={switcher.onCreateWorkstream}
        onNotify={switcher.onNotify}
        activeSessionId={switcher.activeSessionId}
      />
      <div className="terminal-directory-list scrollbar-sidebar">
        {grouping === 'time' && recencyBuckets.map((bucket, index) => (
          <div className="sidebar-time-group" key={bucket.key}>
            <div className="terminal-directory-heading">
              <span>{bucket.label}</span>
              {index === 0 && listTools}
            </div>
            {bucket.items.map(({ win }) => renderWindowRow(win, 0, true))}
          </div>
        ))}
        {(grouping === 'project' || recencyBuckets.length === 0 || visibleFolders.length > 0) && (
          <div className="terminal-directory-heading">
            <span>项目</span>
            {(grouping === 'project' || recencyBuckets.length === 0) && listTools}
          </div>
        )}
        {visibleFolders.map((path) => {
          const lineageItems = grouping === 'project' ? filterLineageForFolder(projectLineage, path) : [];
          const tabs = filterLineageForFolder(projectLineage, path).map((item) => item.win);
          const collapsed = isProjectCollapsed(collapsedProjects, path);
          const name = folderName(path);
          const menu = projectMenuModel(path);
          const unread = tabs.reduce(
            (count, win) => count + getWindowLeafIds(win.id).filter(isLeafUnread).length,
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
                      disabled={!lineageItems.length}
                      onClick={() => onToggleProject(path)}
                    >
                      <ChevronRight size={13} aria-hidden="true" />
                    </button>
                    <button type="button" className="terminal-directory-open" title={path} onClick={() => onSelectFolder(path)}>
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
                        onClick={() => onNewConversationIn(path)}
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
              {lineageItems.length > 0 && (
                <Collapse open={!collapsed}>
                  {lineageItems.map(({ win, depth }) => renderWindowRow(win, depth, false))}
                </Collapse>
              )}
            </div>
          );
        })}
        {!visibleFolders.length && (
          <p className="terminal-directory-hint">添加项目目录，或把文件夹拖到这里。</p>
        )}
        {windowActions && shownArchived.length > 0 && (
          <div className="terminal-archived" data-open={archivedOpen || undefined}>
            <button type="button" className="terminal-archived-toggle" aria-expanded={archivedOpen} onClick={() => setArchivedOpen((v) => !v)}>
              <ChevronRight size={12} aria-hidden="true" />
              <span>已归档 ({shownArchived.length})</span>
            </button>
            <Collapse open={archivedOpen}>
            {shownArchived.map((win) => {
              const menu = menuFor(win, true);
              return (
                <ContextMenu key={win.id}>
                  <ContextMenuTrigger asChild>
                    <div className="terminal-session-wrap is-archived" title={`${win.title} · 已归档的${windowKindLabel(win)}`}>
                      <span className="terminal-directory-session is-archived">
                        <TerminalProfileIcon id={win.localCliId === 'shell' ? win.shellId : win.localCliId} size={14} />
                        <span>{win.title}</span>
                      </span>
                      <button type="button" className="terminal-session-more is-text" onClick={() => windowActions.restore(win.id)}>恢复</button>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button type="button" className="terminal-session-more" aria-label={`${win.title} 的更多操作`}>
                            <MoreHorizontal size={14} aria-hidden="true" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="terminal-project-menu">
                          <WindowMenuItems kit="dropdown" {...menu} />
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="terminal-project-menu">
                    <WindowMenuItems kit="context" {...menu} />
                  </ContextMenuContent>
                </ContextMenu>
              );
            })}
            </Collapse>
          </div>
        )}
      </div>
      {footer && (
        <div className="terminal-sidebar-footer">
          {footer}
        </div>
      )}
      {dropActive && (
        <div className="sidebar-drop-zone" aria-hidden="true">
          <FolderPlus size={18} />
          <span>松开以添加项目文件夹</span>
        </div>
      )}
      <SidebarResizeHandle width={sidebarWidth} target={resizeTarget} onCommit={onCommitWidth} />
      <Dialog open={Boolean(renaming)} onOpenChange={(open) => { if (!open) setRenaming(null); }}>
        {renaming && (
          <DialogContent size="sm">
            <DialogHeader>
              <DialogTitle>重命名</DialogTitle>
              <DialogDescription>只修改侧栏和标签上显示的名称。</DialogDescription>
            </DialogHeader>
            <Input
              autoFocus
              value={renaming.draft}
              maxLength={120}
              aria-label="新名称"
              onChange={(event) => setRenaming({ id: renaming.id, draft: event.target.value })}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) commitRename();
              }}
            />
            <DialogFooter>
              <Button variant="secondary" onClick={() => setRenaming(null)}>取消</Button>
              <Button disabled={!renaming.draft.trim()} onClick={commitRename}>保存</Button>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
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
