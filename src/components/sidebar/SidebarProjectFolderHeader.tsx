// Project folder shelf header for the 「按项目」 sidebar view.
// Shelf anatomy, collapsed hidden count + urgent status dot, hover + action, and within-section
// drag reorder adapted from T3 Code (apps/web/src/components/sidebar/SidebarProjectFolderHeader.tsx,
// MIT, Copyright (c) 2026 T3 Tools Inc.).

import { memo, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { ChevronDown, MoreHorizontal, Pin, Plus } from 'lucide-react';
import { presentSidebarStatus, projectMonogram, type SidebarRowStatus } from '../../lib/sidebar-status';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '../ui';
import { ProjectContextItems, ProjectDropdownItems, type ProjectMenuModel } from './ProjectRowMenu';

const PROJECT_DRAG_MIME = 'application/x-aha-project-folder';

export interface SidebarProjectFolderHeaderProps {
  path: string;
  rowId: string;
  name: string;
  selected: boolean;
  pinned: boolean;
  collapsed: boolean;
  /** False in stream mode where folders act as quick project switches without nested rows. */
  collapsible?: boolean;
  hiddenCount: number;
  statusDot: Exclude<SidebarRowStatus, 'idle'> | null;
  menu: ProjectMenuModel;
  draggedPath: string | null;
  draggedPinned: boolean | null;
  onDragStartProject: (path: string, pinned: boolean) => void;
  onDragEndProject: () => void;
  onDropOnProject: (targetPath: string) => void;
  onToggle: (path: string) => void;
  onSelectFolder: (path: string) => void;
  onNewConversationIn: (path: string) => void;
  onRowKeyDown?: (rowId: string, event: KeyboardEvent<HTMLElement>) => void;
}

export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader({
  path,
  rowId,
  name,
  selected,
  pinned,
  collapsed,
  collapsible = true,
  hiddenCount,
  statusDot,
  menu,
  draggedPath,
  draggedPinned,
  onDragStartProject,
  onDragEndProject,
  onDropOnProject,
  onToggle,
  onSelectFolder,
  onNewConversationIn,
  onRowKeyDown,
}: SidebarProjectFolderHeaderProps) {
  const [dragOver, setDragOver] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const canDrop = Boolean(
    draggedPath &&
    draggedPath !== path &&
    draggedPinned === pinned,
  );
  const showDragOver = dragOver && canDrop;

  const dotTone = statusDot ? presentSidebarStatus(statusDot).dotTone : null;
  const dotLabel = statusDot ? presentSidebarStatus(statusDot).label : null;

  const stopBubble = (event: MouseEvent) => {
    event.stopPropagation();
  };

  const handleDragStart = (event: DragEvent<HTMLDivElement>) => {
    event.dataTransfer.setData(PROJECT_DRAG_MIME, path);
    event.dataTransfer.effectAllowed = 'move';
    onDragStartProject(path, pinned);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canDrop || !Array.from(event.dataTransfer.types).includes(PROJECT_DRAG_MIME)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (!dragOver) setDragOver(true);
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
    setDragOver(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!canDrop || !Array.from(event.dataTransfer.types).includes(PROJECT_DRAG_MIME)) return;
    event.preventDefault();
    setDragOver(false);
    onDropOnProject(path);
  };

  const handleClick = () => {
    onSelectFolder(path);
    if (collapsible) onToggle(path);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Enter' || event.key === ' ') {
      if (event.target === event.currentTarget) {
        event.preventDefault();
        handleClick();
      }
      return;
    }
    onRowKeyDown?.(rowId, event);
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          role="button"
          tabIndex={0}
          draggable
          data-sidebar-row={rowId}
          data-drag-over={showDragOver ? 'true' : undefined}
          data-menu-open={menuOpen ? 'true' : undefined}
          aria-expanded={collapsible ? !collapsed : undefined}
          title={path}
          className={`sb-folder-head terminal-directory-row${selected ? ' is-selected' : ''}`}
          onClick={handleClick}
          onKeyDown={handleKeyDown}
          onDragStart={handleDragStart}
          onDragEnd={() => {
            setDragOver(false);
            onDragEndProject();
          }}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <span className="sb-monogram" aria-hidden="true">{projectMonogram(name)}</span>
          <span className="sb-folder-name terminal-directory-open">{name}</span>
          {pinned && <Pin size={11} className="sb-row-pin sb-folder-pin" aria-label="已置顶项目" />}
          {dotTone && (
            <span
              className={`sb-dot sb-folder-dot is-${dotTone}`}
              role="status"
              aria-label={dotLabel ? `${name}：${dotLabel}` : undefined}
              title={dotLabel ?? undefined}
            />
          )}
          <span className="sb-folder-trail">
            {collapsible && collapsed && hiddenCount > 0 && (
              <span className="sb-folder-count">{hiddenCount}</span>
            )}
            <span className={`sb-folder-actions${collapsible ? '' : ' is-flush'}`} onClick={stopBubble}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    className="sb-row-action-btn"
                    aria-label={`在 ${name} 新建对话`}
                    onClick={() => onNewConversationIn(path)}
                  >
                    <Plus size={13} aria-hidden="true" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">在 {name} 新建对话</TooltipContent>
              </Tooltip>
              <DropdownMenu onOpenChange={setMenuOpen}>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="sb-row-action-btn"
                    aria-label={`${name} 的更多操作`}
                  >
                    <MoreHorizontal size={13} aria-hidden="true" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="terminal-project-menu">
                  <ProjectDropdownItems model={menu} />
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
            {collapsible && <ChevronDown size={12} className="sb-folder-chevron" aria-hidden="true" />}
          </span>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="terminal-project-menu">
        <ProjectContextItems model={menu} />
      </ContextMenuContent>
    </ContextMenu>
  );
});
