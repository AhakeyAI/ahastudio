// Unified bottom-anchored Archived shelf consolidating archived Workstreams and archived
// standalone conversations / terminals, with restore, permanent delete, and pagination.
// Bottom-anchored shelf pattern adapted from T3 Code (SidebarSectionHeader / Settled shelf,
// MIT, Copyright (c) 2026 T3 Tools Inc.).

import { useState, useSyncExternalStore } from 'react';
import { Archive, ArchiveRestore, ChevronDown, MoreHorizontal, Trash2 } from 'lucide-react';
import { useSharedNow } from '../../hooks/useSharedNow';
import { ARCHIVED_SHELF_INITIAL_LIMIT } from '../../lib/sidebar-list-model';
import type { StageWindow } from '../../lib/stage-window-store';
import { workstreamClient } from '../../lib/workstream-client';
import { archivedWorkstreamRows, formatRelativeTime } from '../../lib/workstream-ui-model';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import {
  Collapse,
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
} from '../ui';
import { requestWorkstreamLifecycle, restoreWorkstream } from '../workstream/WorkstreamLifecycleDialogs';

const ARCHIVED_OPEN_KEY = 'aha.sidebar.archivedShelf.open';

function readArchivedOpen(): boolean {
  try {
    return localStorage.getItem(ARCHIVED_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

type ArchivedItem =
  | { kind: 'workstream'; id: string; title: string; tooltip: string; age: string; sortAt: number }
  | { kind: 'window'; id: string; win: StageWindow; title: string; age: string; sortAt: number };

export interface SidebarArchivedShelfProps {
  archivedWindows: readonly StageWindow[];
  query: string;
  onRestoreWindow?: (id: string) => void;
  onRequestDeleteWindow?: (win: StageWindow) => void;
  onNotify?: (message: string) => void;
}

export function SidebarArchivedShelf({
  archivedWindows,
  query,
  onRestoreWindow,
  onRequestDeleteWindow,
  onNotify,
}: SidebarArchivedShelfProps) {
  const wsState = useSyncExternalStore(workstreamClient.subscribeIndex, workstreamClient.getSnapshot);
  const [open, setOpen] = useState(readArchivedOpen);
  const [showAll, setShowAll] = useState(false);
  const [busyWsId, setBusyWsId] = useState<string | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const now = useSharedNow(60_000) || Date.now();
  const normalizedQuery = query.trim().toLowerCase();

  const snapshot = wsState.available ? wsState.snapshot : null;
  const archivedWs = snapshot
    ? archivedWorkstreamRows(snapshot.workstreams, { query: normalizedQuery, now }).map((row): ArchivedItem => {
        const raw = snapshot.workstreams.find((ws) => ws.id === row.id);
        return {
          kind: 'workstream',
          id: row.id,
          title: row.title,
          tooltip: row.tooltip,
          age: row.age,
          sortAt: Date.parse(raw?.archivedAt ?? raw?.updatedAt ?? '') || 0,
        };
      })
    : [];

  const archivedWinItems: ArchivedItem[] = archivedWindows
    .filter((win) => !normalizedQuery || win.title.toLowerCase().includes(normalizedQuery))
    .map((win) => ({
      kind: 'window',
      id: win.id,
      win,
      title: win.title,
      age: formatRelativeTime(win.archivedAt, now),
      sortAt: Date.parse(win.archivedAt ?? '') || 0,
    }));

  const combined = [...archivedWs, ...archivedWinItems].sort((a, b) => b.sortAt - a.sortAt);
  if (combined.length === 0) return null;

  const effectiveOpen = open || Boolean(normalizedQuery);
  const visible = showAll || combined.length <= ARCHIVED_SHELF_INITIAL_LIMIT
    ? combined
    : combined.slice(0, ARCHIVED_SHELF_INITIAL_LIMIT);
  const hiddenCount = combined.length - visible.length;

  const toggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(ARCHIVED_OPEN_KEY, next ? '1' : '0');
      } catch {
        // Ignore private-mode storage errors.
      }
      return next;
    });
  };

  const handleRestoreWs = (workstreamId: string) => {
    if (busyWsId) return;
    setBusyWsId(workstreamId);
    void restoreWorkstream(workstreamId, (msg) => onNotify?.(msg)).finally(() => setBusyWsId(null));
  };

  return (
    <section className="sb-archived-shelf" aria-label="已归档">
      <div className="sb-section-head">
        <button
          type="button"
          className="sb-section-toggle"
          aria-expanded={effectiveOpen}
          onClick={toggleOpen}
        >
          <ChevronDown size={12} className="sb-section-chevron" aria-hidden="true" />
          <span>已归档</span>
          <span className="sb-section-count">{combined.length}</span>
        </button>
      </div>
      <Collapse open={effectiveOpen}>
        <div className="sb-archived-list">
          {visible.map((item) => {
            if (item.kind === 'workstream') {
              const readOnly = Boolean(snapshot?.readOnly);
              const restore = () => handleRestoreWs(item.id);
              const del = () => requestWorkstreamLifecycle('delete', item.id);
              const itemKey = `ws:${item.id}`;
              return (
                <ContextMenu key={itemKey}>
                  <ContextMenuTrigger asChild>
                    <div
                      className="sb-archived-row"
                      data-menu-open={openMenuId === itemKey ? 'true' : undefined}
                      title={item.tooltip}
                    >
                      <Archive size={13} aria-hidden="true" style={{ flex: 'none' }} />
                      <span className="sb-archived-title">{item.title}</span>
                      {item.age && <span className="sb-archived-age">{item.age}</span>}
                      <span className="sb-archived-actions">
                        <button
                          type="button"
                          className="sb-archived-restore"
                          disabled={readOnly || busyWsId === item.id}
                          onClick={restore}
                        >
                          恢复
                        </button>
                        <DropdownMenu onOpenChange={(isOpen) => setOpenMenuId(isOpen ? itemKey : null)}>
                          <DropdownMenuTrigger asChild>
                            <button type="button" className="sb-row-action-btn" aria-label={`${item.title} 的更多操作`}>
                              <MoreHorizontal size={13} aria-hidden="true" />
                            </button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start" className="terminal-project-menu">
                            <DropdownMenuItem disabled={readOnly} onSelect={restore}>
                              <ArchiveRestore size={14} aria-hidden="true" />
                              恢复
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem variant="destructive" disabled={readOnly} onSelect={del}>
                              <Trash2 size={14} aria-hidden="true" />
                              永久删除
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </span>
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="terminal-project-menu">
                    <ContextMenuItem disabled={readOnly} onSelect={restore}>
                      <ArchiveRestore size={14} aria-hidden="true" />
                      恢复
                    </ContextMenuItem>
                    <ContextMenuSeparator />
                    <ContextMenuItem variant="destructive" disabled={readOnly} onSelect={del}>
                      <Trash2 size={14} aria-hidden="true" />
                      永久删除
                    </ContextMenuItem>
                  </ContextMenuContent>
                </ContextMenu>
              );
            }

            const restore = () => onRestoreWindow?.(item.id);
            const del = () => onRequestDeleteWindow?.(item.win);
            const itemKey = `win:${item.id}`;
            return (
              <ContextMenu key={itemKey}>
                <ContextMenuTrigger asChild>
                  <div
                    className="sb-archived-row"
                    data-menu-open={openMenuId === itemKey ? 'true' : undefined}
                    title={`${item.title} · 已归档`}
                  >
                    <TerminalProfileIcon id={item.win.localCliId === 'shell' ? item.win.shellId : item.win.localCliId} size={13} />
                    <span className="sb-archived-title">{item.title}</span>
                    {item.age && <span className="sb-archived-age">{item.age}</span>}
                    <span className="sb-archived-actions">
                      <button type="button" className="sb-archived-restore" onClick={restore}>
                        恢复
                      </button>
                      <DropdownMenu onOpenChange={(isOpen) => setOpenMenuId(isOpen ? itemKey : null)}>
                        <DropdownMenuTrigger asChild>
                          <button type="button" className="sb-row-action-btn" aria-label={`${item.title} 的更多操作`}>
                            <MoreHorizontal size={13} aria-hidden="true" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="terminal-project-menu">
                          <DropdownMenuItem onSelect={restore}>
                            <ArchiveRestore size={14} aria-hidden="true" />
                            恢复
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem variant="destructive" onSelect={del}>
                            <Trash2 size={14} aria-hidden="true" />
                            永久删除
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </span>
                  </div>
                </ContextMenuTrigger>
                <ContextMenuContent className="terminal-project-menu">
                  <ContextMenuItem onSelect={restore}>
                    <ArchiveRestore size={14} aria-hidden="true" />
                    恢复
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem variant="destructive" onSelect={del}>
                    <Trash2 size={14} aria-hidden="true" />
                    永久删除
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
            );
          })}
          {hiddenCount > 0 && (
            <button type="button" className="sb-show-more-btn" onClick={() => setShowAll(true)}>
              显示其余 {hiddenCount} 条
            </button>
          )}
          {showAll && combined.length > ARCHIVED_SHELF_INITIAL_LIMIT && (
            <button type="button" className="sb-show-more-btn" onClick={() => setShowAll(false)}>
              收起
            </button>
          )}
        </div>
      </Collapse>
    </section>
  );
}
