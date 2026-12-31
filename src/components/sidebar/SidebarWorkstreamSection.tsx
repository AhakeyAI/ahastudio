// Scrollable, collapsible Workstreams section inside the unified sidebar list.
// Archived Workstreams are consolidated into SidebarArchivedShelf at the bottom.

import { useState, useSyncExternalStore } from 'react';
import { ChevronDown, ListFilter, MoreHorizontal, Plus } from 'lucide-react';
import { useForgeLinks } from '../../hooks/useForgeLinks';
import { useSharedNow } from '../../hooks/useSharedNow';
import { agentSessionClient } from '../../lib/agent-session-client';
import { composerFocusRequests } from '../../lib/launch-actions';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import {
  sidebarWorkstreamRows,
  workstreamLifecycleActions,
  type SidebarWorkstreamRow,
} from '../../lib/workstream-ui-model';
import { PullRequestChip } from '../forge/LinkedPullRequest';
import {
  Collapse,
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '../ui';
import { WorkstreamGlyph, WorkstreamMenuItems } from '../workstream/WorkstreamSidebarSwitcher';

const AGE_TICK_MS = 60_000;

export type WorkstreamSidebarFilter = 'all' | 'attention' | 'live';

export interface SidebarWorkstreamSectionProps {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  filter: WorkstreamSidebarFilter;
  onFilterChange: (next: WorkstreamSidebarFilter) => void;
  onOpenOrchestrator: (sessionId: string, cwd: string, cliId?: string, workstreamId?: string) => void;
  onCreateWorkstream: () => void;
  onNotify?: (message: string) => void;
  activeSessionId?: string | undefined;
  query: string;
  jumpHints: ReadonlyMap<string, string>;
  onRowKeyDown?: (rowId: string, event: React.KeyboardEvent<HTMLElement>) => void;
}

export function SidebarWorkstreamSection({
  collapsed,
  onToggleCollapsed,
  filter,
  onFilterChange,
  onOpenOrchestrator,
  onCreateWorkstream,
  onNotify,
  activeSessionId,
  query,
  jumpHints,
  onRowKeyDown,
}: SidebarWorkstreamSectionProps) {
  const state = useSyncExternalStore(workstreamClient.subscribeIndex, workstreamClient.getSnapshot);
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview);
  const { links } = useForgeLinks();
  const [busyId, setBusyId] = useState<string | null>(null);
  const now = useSharedNow(AGE_TICK_MS) || Date.now();

  const snapshot = state.snapshot;
  if (!state.available || !snapshot) return null;

  const allLiveRows = sidebarWorkstreamRows(snapshot, sessions, { query, activeSessionId, now });
  const rows = allLiveRows.filter((row) =>
    filter === 'all' || (filter === 'attention' ? row.attention > 0 : row.live),
  );
  const total = snapshot.workstreams.filter((ws) => ws.status !== 'archived').length;
  const totalAttention = allLiveRows.reduce((sum, row) => sum + row.attention, 0);
  const effectiveCollapsed = collapsed && !query.trim();

  // Hide empty search matches cleanly when searching.
  if (query.trim() && rows.length === 0) return null;

  const notify = (message: string) => onNotify?.(message);

  const open = async (row: SidebarWorkstreamRow) => {
    if (busyId) return;
    const workstream = snapshot.workstreams.find((ws) => ws.id === row.id);
    if (!workstream) return;
    setBusyId(row.id);
    try {
      if (row.id !== snapshot.activeWorkstreamId) {
        const error = await workstreamClient.setActive(row.id);
        if (error) {
          notify(error);
          return;
        }
      }
      const res = await getWorkstreamTransport().ensureOrchestrator({ workstreamId: row.id });
      if (!res.ok) {
        notify(res.error);
        return;
      }
      composerFocusRequests.request(res.sessionId);
      onOpenOrchestrator(res.sessionId, workstream.orchestratorCwd, row.cliId ?? undefined, row.id);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="sb-section ws-ui" aria-label="Workstreams">
      <div className="sb-section-head">
        <button
          type="button"
          className="sb-section-toggle"
          data-sidebar-row="section:workstreams"
          aria-expanded={!effectiveCollapsed}
          onClick={onToggleCollapsed}
          onKeyDown={(event) => onRowKeyDown?.('section:workstreams', event)}
        >
          <ChevronDown size={12} className="sb-section-chevron" aria-hidden="true" />
          <span>Workstreams</span>
          {total > 0 && <span className="sb-section-count">{total}</span>}
          {effectiveCollapsed && totalAttention > 0 && (
            <span className="ws-badge is-attention" aria-label={`${totalAttention} 项待处理`}>{totalAttention}</span>
          )}
        </button>
        <span className="sb-section-tools">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="sb-section-tool-btn"
                data-on={filter !== 'all' ? 'true' : undefined}
                aria-label="筛选 Workstream"
                title="筛选 Workstream"
              >
                <ListFilter size={13} aria-hidden="true" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuRadioGroup value={filter} onValueChange={(value) => onFilterChange(value as WorkstreamSidebarFilter)}>
                <DropdownMenuRadioItem value="all">全部</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="attention">等我处理</DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="live">正在运行</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <button
            type="button"
            className="sb-section-tool-btn"
            aria-label="新建 Workstream"
            title="新建 Workstream"
            disabled={snapshot.readOnly}
            onClick={onCreateWorkstream}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        </span>
      </div>

      <Collapse open={!effectiveCollapsed}>
        <div className="sb-ws-list">
          {rows.map((row) => {
            const ws = snapshot.workstreams.find((item) => item.id === row.id);
            const actions = ws ? workstreamLifecycleActions(ws, { readOnly: snapshot.readOnly }) : null;
            const rowId = `ws:${row.id}`;
            const jumpLabel = jumpHints.get(rowId);
            return (
              <ContextMenu key={row.id}>
                <ContextMenuTrigger asChild>
                  <div className={`ws-row-wrap sb-row-item is-compact${row.current ? ' is-active' : ''}`}>
                    <button
                      type="button"
                      data-sidebar-row={rowId}
                      data-sidebar-parent="section:workstreams"
                      className={`ws-row${row.current ? ' is-active' : row.active ? ' is-current-ws' : ''}`}
                      title={row.tooltip}
                      aria-current={row.current ? 'page' : undefined}
                      aria-busy={busyId === row.id || undefined}
                      disabled={snapshot.readOnly && !row.sessionId}
                      onClick={() => void open(row)}
                      onKeyDown={(event) => onRowKeyDown?.(rowId, event)}
                    >
                      <WorkstreamGlyph live={row.live} />
                      <span className="ws-row-title">{row.title}</span>
                      {links[`workstream:${row.id}`] && <PullRequestChip link={links[`workstream:${row.id}`]} />}
                      {row.attention > 0 && (
                        <span className="ws-badge is-attention" aria-label={`${row.attention} 项待你拍板或处理`}>{row.attention}</span>
                      )}
                      {jumpLabel ? (
                        <span className="sb-jump-badge" style={{ position: 'static', transform: 'none' }} aria-hidden="true">
                          {jumpLabel}
                        </span>
                      ) : (
                        row.age && <span className="ws-row-age">{row.age}</span>
                      )}
                    </button>
                    {actions && !jumpLabel && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button type="button" className="ws-row-more" aria-label={`${row.title} 的更多操作`} title="更多操作">
                            <MoreHorizontal size={14} aria-hidden="true" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="terminal-project-menu" title={actions.reason ?? undefined}>
                          <WorkstreamMenuItems kit="dropdown" workstreamId={row.id} actions={actions} />
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                </ContextMenuTrigger>
                {actions && (
                  <ContextMenuContent className="terminal-project-menu" title={actions.reason ?? undefined}>
                    <WorkstreamMenuItems kit="context" workstreamId={row.id} actions={actions} />
                  </ContextMenuContent>
                )}
              </ContextMenu>
            );
          })}
          {total > 0 && rows.length === 0 && (
            <button type="button" className="ws-row is-empty sb-ws-empty" onClick={() => onFilterChange('all')}>
              <span className="ws-row-title">没有符合筛选的 Workstream，显示全部</span>
            </button>
          )}
          {total === 0 && (
            <button type="button" className="ws-row is-empty sb-ws-empty" disabled={snapshot.readOnly} onClick={onCreateWorkstream}>
              <Plus size={13} aria-hidden="true" />
              <span className="ws-row-title">新建 Workstream</span>
            </button>
          )}
        </div>
      </Collapse>
    </section>
  );
}
