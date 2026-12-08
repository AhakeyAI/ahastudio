import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ChevronDown, Layers, MessageSquare, Plus } from 'lucide-react';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { composerFocusRequests } from '../../lib/launch-actions';
import type { Workstream, WorkstreamSummaryCounts } from '../../types';
import './workstream.css';

function counts(summary: WorkstreamSummaryCounts | undefined) {
  const attention = (summary?.pendingAsks ?? 0) + (summary?.waitingOnYou ?? 0);
  return { inProgress: summary?.inProgress ?? 0, attention };
}

/**
 * Top of the left column: switches the active Workstream (name, tasks in progress, decisions waiting
 * on the person), starts the new-Workstream dialog, and opens its Orchestrator.
 */
export function WorkstreamSidebarSwitcher({
  onOpenOrchestrator,
  onCreateWorkstream,
  onNotify,
}: {
  onOpenOrchestrator: (sessionId: string, cwd: string, cliId?: string, workstreamId?: string) => void;
  /** Opens the new-conversation dialog on its Workstream tab. */
  onCreateWorkstream: () => void;
  onNotify?: (message: string) => void;
}) {
  const state = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  const snapshot = state.snapshot;
  if (!state.available || !snapshot) return null;
  const active: Workstream | undefined = snapshot.workstreams.find((ws) => ws.id === snapshot.activeWorkstreamId);
  const activeCounts = counts(active ? snapshot.summaries[active.id] : undefined);

  const choose = async (workstreamId: string) => {
    setOpen(false);
    const error = await workstreamClient.setActive(workstreamId);
    if (error) onNotify?.(error);
  };

  const openOrchestrator = async () => {
    if (!active) return;
    setBusy(true);
    try {
      const res = await getWorkstreamTransport().ensureOrchestrator({ workstreamId: active.id });
      if (!res.ok) onNotify?.(res.error);
      else {
        composerFocusRequests.request(res.sessionId);
        onOpenOrchestrator(res.sessionId, active.orchestratorCwd, undefined, active.id);
      }
    } finally {
      setBusy(false);
      setOpen(false);
    }
  };

  return (
    <div className="ws-ui ws-switcher" ref={rootRef}>
      <button
        type="button"
        className="ws-switcher-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        title={active?.goal || active?.title}
        onClick={() => setOpen((value) => !value)}
      >
        <Layers size={14} aria-hidden="true" />
        <span className="ws-switcher-title">{active?.title ?? '选择 Workstream'}</span>
        {activeCounts.inProgress > 0 && <span className="ws-badge" title="进行中的任务">{activeCounts.inProgress}</span>}
        {activeCounts.attention > 0 && <span className="ws-badge is-attention" title="待你拍板或处理">{activeCounts.attention}</span>}
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="ws-switcher-menu" role="menu">
          {snapshot.workstreams.map((ws) => {
            const c = counts(snapshot.summaries[ws.id]);
            return (
              <button
                key={ws.id}
                type="button"
                role="menuitemradio"
                aria-checked={ws.id === active?.id}
                className={`ws-switcher-item${ws.id === active?.id ? ' is-active' : ''}`}
                onClick={() => void choose(ws.id)}
              >
                <span className="ws-switcher-title">{ws.title}</span>
                <small>{ws.repos.length} 个仓库</small>
                {c.inProgress > 0 && <span className="ws-badge" title="进行中的任务">{c.inProgress}</span>}
                {c.attention > 0 && <span className="ws-badge is-attention" title="待你拍板或处理">{c.attention}</span>}
              </button>
            );
          })}
          <div className="ws-switcher-sep" />
          <div className="ws-switcher-actions">
            <button type="button" className="ws-btn" disabled={snapshot.readOnly} onClick={() => { setOpen(false); onCreateWorkstream(); }}><Plus size={13} /> 新建 Workstream</button>
            {active && (
              <button type="button" className="ws-btn" disabled={busy || snapshot.readOnly} onClick={() => void openOrchestrator()}>
                <MessageSquare size={13} /> Orchestrator 对话
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
