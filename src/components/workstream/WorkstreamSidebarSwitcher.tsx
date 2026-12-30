import { useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react';
import { Archive, ArchiveRestore, ChevronRight, ListFilter, MoreHorizontal, Pencil, Plus, Trash2 } from 'lucide-react';
import { useForgeLinks } from '../../hooks/useForgeLinks';
import { useSharedNow } from '../../hooks/useSharedNow';
import { agentSessionClient } from '../../lib/agent-session-client';
import { useOffscreenAnimationRef } from '../../hooks/useOffscreenAnimationRef';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { composerFocusRequests } from '../../lib/launch-actions';
import {
  archivedWorkstreamRows,
  sidebarWorkstreamRows,
  workstreamLifecycleActions,
  type SidebarWorkstreamRow,
  type WorkstreamLifecycleActions,
} from '../../lib/workstream-ui-model';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui';
import { PullRequestChip, PullRequestMenuItems } from '../forge/LinkedPullRequest';
import { requestWorkstreamLifecycle, restoreWorkstream } from './WorkstreamLifecycleDialogs';
import './workstream.css';

const AGE_TICK_MS = 60_000;
const ARCHIVED_OPEN_KEY = 'aha.sidebar.archivedWorkstreams.open';

/** Concentric target (◎): a Workstream is one standing conversation with its Orchestrator. */
export function WorkstreamGlyph({ live = false }: { live?: boolean }) {
  const liveRef = useOffscreenAnimationRef<HTMLSpanElement>(live);
  return (
    <span ref={liveRef} className={`ws-row-glyph${live ? ' is-live' : ''}`} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="8" cy="8" r="2.6" fill="currentColor" />
      </svg>
    </span>
  );
}

interface MenuKit {
  Item: ComponentType<{ onSelect?: (event: Event) => void; disabled?: boolean; variant?: 'default' | 'destructive'; children?: ReactNode }>;
  Separator: ComponentType<object>;
}
const DROPDOWN_KIT: MenuKit = { Item: DropdownMenuItem, Separator: DropdownMenuSeparator };
const CONTEXT_KIT: MenuKit = { Item: ContextMenuItem, Separator: ContextMenuSeparator };

/** 重命名 / 归档 / 删除 for a live Workstream; shared by the sidebar row and the pinned stage tab. */
export function WorkstreamMenuItems({ kit, workstreamId, actions }: { kit: 'dropdown' | 'context'; workstreamId: string; actions: WorkstreamLifecycleActions }) {
  const { Item, Separator } = kit === 'dropdown' ? DROPDOWN_KIT : CONTEXT_KIT;
  return (
    <>
      <Item disabled={!actions.canRename} onSelect={() => requestWorkstreamLifecycle('rename', workstreamId)}>
        <Pencil size={14} aria-hidden="true" />
        重命名
      </Item>
      <Item disabled={!actions.canArchive} onSelect={() => requestWorkstreamLifecycle('archive', workstreamId)}>
        <Archive size={14} aria-hidden="true" />
        归档
      </Item>
      <PullRequestMenuItems owner={`workstream:${workstreamId}`} Item={Item} Separator={Separator} />
      <Separator />
      <Item variant="destructive" disabled={!actions.canDelete} onSelect={() => requestWorkstreamLifecycle('delete', workstreamId)}>
        <Trash2 size={14} aria-hidden="true" />
        删除
      </Item>
    </>
  );
}

function ArchivedMenuItems({ kit, workstreamId, readOnly, onRestore }: { kit: 'dropdown' | 'context'; workstreamId: string; readOnly: boolean; onRestore: () => void }) {
  const { Item, Separator } = kit === 'dropdown' ? DROPDOWN_KIT : CONTEXT_KIT;
  return (
    <>
      <Item disabled={readOnly} onSelect={onRestore}>
        <ArchiveRestore size={14} aria-hidden="true" />
        恢复
      </Item>
      <Separator />
      <Item variant="destructive" disabled={readOnly} onSelect={() => requestWorkstreamLifecycle('delete', workstreamId)}>
        <Trash2 size={14} aria-hidden="true" />
        永久删除
      </Item>
    </>
  );
}

function readArchivedOpen(): boolean {
  try {
    return localStorage.getItem(ARCHIVED_OPEN_KEY) === '1';
  } catch {
    return false;
  }
}

/**
 * Top of the left column: a flat `Workstreams` list. Each row is that Workstream's Orchestrator
 * conversation; clicking it makes the Workstream active and opens (or starts) the conversation.
 * Archived Workstreams sit in a collapsible 「已归档」 section below.
 */
export function WorkstreamSidebarSwitcher({
  onOpenOrchestrator,
  onCreateWorkstream,
  onNotify,
  activeSessionId,
  query = '',
}: {
  onOpenOrchestrator: (sessionId: string, cwd: string, cliId?: string, workstreamId?: string) => void;
  /** Opens the Workstream template dialog. */
  onCreateWorkstream: () => void;
  onNotify?: (message: string) => void;
  /** Session shown by the active tab, to mark its Workstream row as current. */
  activeSessionId?: string | undefined;
  /** Sidebar search text; rows whose title does not match are hidden. */
  query?: string;
}) {
  const state = useSyncExternalStore(workstreamClient.subscribeIndex, workstreamClient.getSnapshot);
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getOverview);
  const { links } = useForgeLinks();
  const [busyId, setBusyId] = useState<string | null>(null);
  const now = useSharedNow(AGE_TICK_MS) || Date.now();
  const [filter, setFilter] = useState<'all' | 'attention' | 'live'>('all');
  const [archivedOpen, setArchivedOpen] = useState(readArchivedOpen);

  const snapshot = state.snapshot;
  if (!state.available || !snapshot) return null;
  const rows = sidebarWorkstreamRows(snapshot, sessions, { query, activeSessionId, now })
    .filter((row) => filter === 'all' || (filter === 'attention' ? row.attention > 0 : row.live));
  const archived = archivedWorkstreamRows(snapshot.workstreams, { query, now });
  const total = snapshot.workstreams.filter((ws) => ws.status !== 'archived').length;
  const notify = (message: string) => onNotify?.(message);

  const toggleArchived = () => {
    setArchivedOpen((value) => {
      try {
        localStorage.setItem(ARCHIVED_OPEN_KEY, value ? '0' : '1');
      } catch {
        // Storage can be unavailable (private mode); the section just forgets its state.
      }
      return !value;
    });
  };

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

  const restore = (workstreamId: string) => {
    if (busyId) return;
    setBusyId(workstreamId);
    void restoreWorkstream(workstreamId, notify).finally(() => setBusyId(null));
  };

  return (
    <section className="ws-ui ws-list" aria-label="Workstreams">
      <div className="ws-list-heading">
        <span>Workstreams</span>
        <span className="ws-list-tools">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="ws-list-add" data-on={filter !== 'all' || undefined} aria-label="筛选 Workstream" title="筛选 Workstream">
              <ListFilter size={14} aria-hidden="true" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuRadioGroup value={filter} onValueChange={(value) => setFilter(value as typeof filter)}>
              <DropdownMenuRadioItem value="all">全部</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="attention">等我处理</DropdownMenuRadioItem>
              <DropdownMenuRadioItem value="live">正在运行</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <button
          type="button"
          className="ws-list-add"
          aria-label="新建 Workstream"
          title="新建 Workstream"
          disabled={snapshot.readOnly}
          onClick={onCreateWorkstream}
        >
          <Plus size={15} aria-hidden="true" />
        </button>
        </span>
      </div>
      {rows.map((row) => {
        const ws = snapshot.workstreams.find((item) => item.id === row.id);
        const actions = ws ? workstreamLifecycleActions(ws, { readOnly: snapshot.readOnly }) : null;
        return (
          <ContextMenu key={row.id}>
            <ContextMenuTrigger asChild>
              <div className={`ws-row-wrap${row.current ? ' is-active' : ''}`}>
                <button
                  type="button"
                  className={`ws-row${row.current ? ' is-active' : row.active ? ' is-current-ws' : ''}`}
                  title={row.tooltip}
                  aria-current={row.current ? 'page' : undefined}
                  aria-busy={busyId === row.id || undefined}
                  disabled={snapshot.readOnly && !row.sessionId}
                  onClick={() => void open(row)}
                >
                  <WorkstreamGlyph live={row.live} />
                  <span className="ws-row-title">{row.title}</span>
                  {links[`workstream:${row.id}`] && <PullRequestChip link={links[`workstream:${row.id}`]} />}
                  {row.attention > 0 && (
                    <span className="ws-badge is-attention" aria-label={`${row.attention} 项待你拍板或处理`}>{row.attention}</span>
                  )}
                  {row.age && <span className="ws-row-age">{row.age}</span>}
                </button>
                {actions && (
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
        <button type="button" className="ws-row is-empty" onClick={() => setFilter('all')}>
          <span className="ws-row-title">没有符合的，显示全部</span>
        </button>
      )}
      {total === 0 && (
        <button type="button" className="ws-row is-empty" disabled={snapshot.readOnly} onClick={onCreateWorkstream}>
          <Plus size={14} aria-hidden="true" />
          <span className="ws-row-title">新建 Workstream</span>
        </button>
      )}
      {archived.length > 0 && (
        <div className="ws-archived" data-open={archivedOpen || undefined}>
          <button type="button" className="ws-archived-toggle" aria-expanded={archivedOpen} onClick={toggleArchived}>
            <ChevronRight size={12} aria-hidden="true" />
            <span>已归档 ({archived.length})</span>
          </button>
          {archivedOpen && archived.map((row) => (
            <ContextMenu key={row.id}>
              <ContextMenuTrigger asChild>
                <div className="ws-row-wrap is-archived" title={row.tooltip}>
                  <span className="ws-row is-archived" aria-busy={busyId === row.id || undefined}>
                    <Archive size={13} aria-hidden="true" className="ws-row-glyph" />
                    <span className="ws-row-title">{row.title}</span>
                    {row.age && <span className="ws-row-age">{row.age}</span>}
                  </span>
                  <button
                    type="button"
                    className="ws-row-more is-text"
                    disabled={snapshot.readOnly || busyId === row.id}
                    title={`恢复「${row.title}」`}
                    onClick={() => restore(row.id)}
                  >
                    恢复
                  </button>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button type="button" className="ws-row-more" aria-label={`${row.title} 的更多操作`} title="更多操作">
                        <MoreHorizontal size={14} aria-hidden="true" />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="terminal-project-menu">
                      <ArchivedMenuItems kit="dropdown" workstreamId={row.id} readOnly={snapshot.readOnly} onRestore={() => restore(row.id)} />
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="terminal-project-menu">
                <ArchivedMenuItems kit="context" workstreamId={row.id} readOnly={snapshot.readOnly} onRestore={() => restore(row.id)} />
              </ContextMenuContent>
            </ContextMenu>
          ))}
        </div>
      )}
    </section>
  );
}
