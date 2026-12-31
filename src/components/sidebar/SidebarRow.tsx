// Memoized sidebar conversation / terminal / preview row (card & folder variants),
// with leaf-level relative time subscription, inline rename, hover action slot, and jump hint.
// Row anatomy, visual recession, and non-reflowing hover slot adapted from T3 Code
// (apps/web/src/components/sidebar/SidebarThreadRow.tsx, MIT, Copyright (c) 2026 T3 Tools Inc.).

import { memo, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { Archive, FolderGit2, GitBranch, MoreHorizontal, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { useSharedNow } from '../../hooks/useSharedNow';
import { presentSidebarStatus, shouldRecedeSidebarRow, type SidebarRowStatus } from '../../lib/sidebar-status';
import type { StageWindow } from '../../lib/stage-window-store';
import { formatRelativeTime } from '../../lib/workstream-ui-model';
import type { ForgeLinkedPullRequest, ForgeLinkOwner } from '../../types';
import { PullRequestChip, PullRequestMenuItems } from '../forge/LinkedPullRequest';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '../ui';
import { StageFileIcon } from '../workspace/StageFileIcon';

const AGE_TICK_MS = 60_000;

/** Subscribes to the minute clock at the leaf so ticking never re-renders the whole sidebar. */
function RelativeTimeLeaf({ timestamp }: { timestamp: number | null }) {
  const now = useSharedNow(AGE_TICK_MS) || Date.now();
  if (!timestamp) return null;
  const label = formatRelativeTime(timestamp, now);
  return label ? <>{label}</> : null;
}

function windowKindLabel(win: StageWindow): string {
  if (win.type === 'agent-session') return '对话';
  if (win.type === 'file') return '预览';
  return '终端';
}

const linkOwnerOf = (win: StageWindow): ForgeLinkOwner | null =>
  win.type === 'agent-session' && win.workerId ? `session:${win.workerId}` : null;

function RowMenuItems({
  kit,
  win,
  pinned,
  onTogglePin,
  onStartRename,
  onArchive,
  onDelete,
}: {
  kit: 'dropdown' | 'context';
  win: StageWindow;
  pinned: boolean;
  onTogglePin: () => void;
  onStartRename: () => void;
  onArchive: () => void;
  onDelete: () => void;
}) {
  const Item = kit === 'dropdown' ? DropdownMenuItem : ContextMenuItem;
  const Separator = kit === 'dropdown' ? DropdownMenuSeparator : ContextMenuSeparator;
  const owner = linkOwnerOf(win);
  return (
    <>
      <Item onSelect={onTogglePin}>
        {pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
        {pinned ? '取消置顶' : '置顶'}
      </Item>
      <Item onSelect={onStartRename}>
        <Pencil size={14} aria-hidden="true" />
        重命名
      </Item>
      <Item disabled={win.type === 'file'} onSelect={onArchive}>
        <Archive size={14} aria-hidden="true" />
        归档
      </Item>
      {owner && <PullRequestMenuItems owner={owner} Item={Item} Separator={Separator} />}
      <Separator />
      <Item variant="destructive" onSelect={onDelete}>
        <Trash2 size={14} aria-hidden="true" />
        删除
      </Item>
    </>
  );
}

export interface SidebarRowProps {
  win: StageWindow;
  rowId: string;
  parentId?: string;
  variant: 'card' | 'folder';
  title: string;
  providerLabel?: string | null;
  folderName?: string;
  showFolderName: boolean;
  branch?: string | null;
  isWorktree: boolean;
  splitCount: number;
  status: SidebarRowStatus;
  createdAt: number | null;
  active: boolean;
  pinned: boolean;
  prLink?: ForgeLinkedPullRequest;
  jumpLabel?: string;
  errorTooltip?: string;
  canMutate: boolean;
  onSelect: (id: string) => void;
  onTogglePin: (id: string) => void;
  onRename: (id: string, title: string) => void;
  onArchive: (id: string) => void;
  onDelete: (win: StageWindow) => void;
  onRowKeyDown?: (rowId: string, event: KeyboardEvent<HTMLElement>) => void;
}

export const SidebarRow = memo(function SidebarRow({
  win,
  rowId,
  parentId,
  variant,
  title,
  providerLabel,
  folderName,
  showFolderName,
  branch,
  isWorktree,
  splitCount,
  status,
  createdAt,
  active,
  pinned,
  prLink,
  jumpLabel,
  errorTooltip,
  canMutate,
  onSelect,
  onTogglePin,
  onRename,
  onArchive,
  onDelete,
  onRowKeyDown,
}: SidebarRowProps) {
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(title);
  const [menuOpen, setMenuOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!renaming) return;
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [renaming]);

  const startRename = () => {
    if (!canMutate) return;
    setDraft(title);
    setRenaming(true);
  };

  const commitRename = () => {
    const next = draft.trim().slice(0, 120);
    setRenaming(false);
    if (next && next !== title) onRename(win.id, next);
  };

  const cancelRename = () => {
    setRenaming(false);
    setDraft(title);
  };

  const presentation = presentSidebarStatus(status);
  const receded = shouldRecedeSidebarRow({ status, active });
  const isCard = variant === 'card';
  const iconNode = win.type === 'file'
    ? <StageFileIcon win={win} />
    : <TerminalProfileIcon id={win.localCliId === 'shell' ? win.shellId : win.localCliId} size={14} />;

  const kindPrefix = win.type === 'agent-session' ? '' : windowKindLabel(win);
  const placeParts = [kindPrefix, showFolderName ? folderName : ''].filter(Boolean).join(' · ');
  const splitSuffix = splitCount > 1 ? `${splitCount}分屏` : '';
  const hasSubLine = isCard && Boolean(prLink || placeParts || branch || splitSuffix);

  const tooltip = errorTooltip ?? [title, providerLabel, folderName, branch].filter(Boolean).join('\n');

  const handleSurfaceClick = () => {
    if (renaming) return;
    onSelect(win.id);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (renaming) return;
    if (event.key === 'Enter' || event.key === ' ') {
      if (event.target === event.currentTarget) {
        event.preventDefault();
        onSelect(win.id);
      }
      return;
    }
    if (event.key === 'F2' && canMutate) {
      event.preventDefault();
      startRename();
      return;
    }
    onRowKeyDown?.(rowId, event);
  };

  const stopBubble = (event: MouseEvent) => {
    event.stopPropagation();
  };

  const statusContent = (
    <span className={`sb-row-status is-${presentation.tone}`}>
      {presentation.dotTone && <span className={`sb-dot is-${presentation.dotTone}`} aria-hidden="true" />}
      {presentation.label ? (
        <span>{presentation.label}</span>
      ) : (
        <RelativeTimeLeaf timestamp={createdAt} />
      )}
    </span>
  );

  const surface = (
    <div
      role="button"
      tabIndex={0}
      data-sidebar-row={rowId}
      data-sidebar-parent={parentId}
      data-menu-open={menuOpen ? 'true' : undefined}
      aria-current={active ? 'page' : undefined}
      className={`sb-row-surface terminal-directory-session ${isCard ? 'is-card is-two-line' : 'is-folder'}${active ? ' is-active' : ''}${receded ? ' is-receded' : ''}`}
      title={renaming ? undefined : tooltip}
      onClick={handleSurfaceClick}
      onDoubleClick={(event) => {
        if (!canMutate) return;
        if ((event.target as HTMLElement).closest('button, input')) return;
        event.preventDefault();
        startRename();
      }}
      onKeyDown={handleKeyDown}
    >
      <div className="sb-row-top">
        <span className="sb-row-icon" aria-hidden="true">{iconNode}</span>
        {renaming ? (
          <input
            ref={inputRef}
            type="text"
            className="sb-rename-input"
            value={draft}
            maxLength={120}
            aria-label="重命名"
            onClick={stopBubble}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={commitRename}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                commitRename();
              } else if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                cancelRename();
              }
            }}
          />
        ) : (
          <span className="sb-row-title">{title}</span>
        )}
        {!renaming && pinned && (
          <Pin size={11} className="sb-row-pin" aria-label="已置顶" />
        )}
        {!renaming && !isCard && prLink && <PullRequestChip link={prLink} />}
        {!renaming && (
          <span className="sb-row-slot" data-jump={jumpLabel ? 'true' : undefined}>
            {statusContent}
            {canMutate && (
              <span className="sb-row-actions" onClick={stopBubble}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      className={`sb-row-action-btn${pinned ? ' is-pinned' : ''}`}
                      aria-label={pinned ? '取消置顶' : '置顶'}
                      onClick={() => onTogglePin(win.id)}
                    >
                      {pinned ? <PinOff size={12} aria-hidden="true" /> : <Pin size={12} aria-hidden="true" />}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">{pinned ? '取消置顶' : '置顶'}</TooltipContent>
                </Tooltip>
                {win.type !== 'file' && (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        className="sb-row-action-btn"
                        aria-label="归档"
                        onClick={() => onArchive(win.id)}
                      >
                        <Archive size={12} aria-hidden="true" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top">归档</TooltipContent>
                  </Tooltip>
                )}
                <DropdownMenu onOpenChange={setMenuOpen}>
                  <DropdownMenuTrigger asChild>
                    <button
                      type="button"
                      className="sb-row-action-btn"
                      aria-label={`${title} 的更多操作`}
                    >
                      <MoreHorizontal size={13} aria-hidden="true" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="start" className="terminal-project-menu">
                    <RowMenuItems
                      kit="dropdown"
                      win={win}
                      pinned={pinned}
                      onTogglePin={() => onTogglePin(win.id)}
                      onStartRename={startRename}
                      onArchive={() => onArchive(win.id)}
                      onDelete={() => onDelete(win)}
                    />
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            )}
            {jumpLabel && (
              <span className="sb-jump-badge" aria-hidden="true">{jumpLabel}</span>
            )}
          </span>
        )}
      </div>

      {hasSubLine && (
        <div className="sb-row-sub">
          {prLink && <PullRequestChip link={prLink} />}
          {placeParts && <span className="sb-row-meta">{placeParts}</span>}
          {branch && (
            <span className="sb-row-meta-branch" title={branch}>
              {isWorktree ? <FolderGit2 size={11} aria-hidden="true" /> : <GitBranch size={11} aria-hidden="true" />}
              <span>{branch}</span>
            </span>
          )}
          {splitSuffix && <span className="sb-row-meta">{splitSuffix}</span>}
        </div>
      )}
    </div>
  );

  if (!canMutate) {
    return <li className={`sb-row-item${isCard ? '' : ' is-compact'}`}>{surface}</li>;
  }

  return (
    <li className={`sb-row-item${isCard ? '' : ' is-compact'}`}>
      <ContextMenu>
        <ContextMenuTrigger asChild>{surface}</ContextMenuTrigger>
        <ContextMenuContent className="terminal-project-menu">
          <RowMenuItems
            kit="context"
            win={win}
            pinned={pinned}
            onTogglePin={() => onTogglePin(win.id)}
            onStartRename={startRename}
            onArchive={() => onArchive(win.id)}
            onDelete={() => onDelete(win)}
          />
        </ContextMenuContent>
      </ContextMenu>
    </li>
  );
});
