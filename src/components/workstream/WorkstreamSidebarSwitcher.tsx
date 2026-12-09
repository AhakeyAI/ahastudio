import { useEffect, useState, useSyncExternalStore } from 'react';
import { Plus } from 'lucide-react';
import { agentSessionClient } from '../../lib/agent-session-client';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { composerFocusRequests } from '../../lib/launch-actions';
import { sidebarWorkstreamRows, type SidebarWorkstreamRow } from '../../lib/workstream-ui-model';
import './workstream.css';

const AGE_TICK_MS = 60_000;

/** Concentric target (◎): a Workstream is one standing conversation with its Orchestrator. */
function WorkstreamGlyph({ live }: { live: boolean }) {
  return (
    <span className={`ws-row-glyph${live ? ' is-live' : ''}`} aria-hidden="true">
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
        <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="8" cy="8" r="2.6" fill="currentColor" />
      </svg>
    </span>
  );
}

/**
 * Top of the left column: a flat `Workstreams` list. Each row is that Workstream's Orchestrator
 * conversation; clicking it makes the Workstream active and opens (or starts) the conversation.
 */
export function WorkstreamSidebarSwitcher({
  onOpenOrchestrator,
  onCreateWorkstream,
  onNotify,
  activeSessionId,
  query = '',
}: {
  onOpenOrchestrator: (sessionId: string, cwd: string, cliId?: string, workstreamId?: string) => void;
  /** Opens the new-conversation dialog on its Workstream tab. */
  onCreateWorkstream: () => void;
  onNotify?: (message: string) => void;
  /** Session shown by the active tab, to mark its Workstream row as current. */
  activeSessionId?: string | undefined;
  /** Sidebar search text; rows whose title does not match are hidden. */
  query?: string;
}) {
  const state = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getSnapshot);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), AGE_TICK_MS);
    return () => clearInterval(timer);
  }, []);

  const snapshot = state.snapshot;
  if (!state.available || !snapshot) return null;
  const rows = sidebarWorkstreamRows(snapshot, sessions, { query, activeSessionId, now });
  const total = snapshot.workstreams.filter((ws) => ws.status !== 'archived').length;

  const open = async (row: SidebarWorkstreamRow) => {
    if (busyId) return;
    const workstream = snapshot.workstreams.find((ws) => ws.id === row.id);
    if (!workstream) return;
    setBusyId(row.id);
    try {
      if (row.id !== snapshot.activeWorkstreamId) {
        const error = await workstreamClient.setActive(row.id);
        if (error) {
          onNotify?.(error);
          return;
        }
      }
      const res = await getWorkstreamTransport().ensureOrchestrator({ workstreamId: row.id });
      if (!res.ok) {
        onNotify?.(res.error);
        return;
      }
      composerFocusRequests.request(res.sessionId);
      onOpenOrchestrator(res.sessionId, workstream.orchestratorCwd, row.cliId ?? undefined, row.id);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className="ws-ui ws-list" aria-label="Workstreams">
      <div className="ws-list-heading">
        <span>Workstreams</span>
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
      </div>
      {rows.map((row) => (
        <button
          key={row.id}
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
          {row.attention > 0 && (
            <span className="ws-badge is-attention" aria-label={`${row.attention} 项待你拍板或处理`}>{row.attention}</span>
          )}
          {row.age && <span className="ws-row-age">{row.age}</span>}
        </button>
      ))}
      {total === 0 && (
        <button type="button" className="ws-row is-empty" disabled={snapshot.readOnly} onClick={onCreateWorkstream}>
          <Plus size={14} aria-hidden="true" />
          <span className="ws-row-title">新建 Workstream</span>
        </button>
      )}
    </section>
  );
}
