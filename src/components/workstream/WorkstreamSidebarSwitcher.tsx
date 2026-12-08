import { useState, useSyncExternalStore } from 'react';
import { ChevronsUpDown, Layers, Plus } from 'lucide-react';
import { agentSessionClient } from '../../lib/agent-session-client';
import { workstreamClient } from '../../lib/workstream-client';
import { getWorkstreamTransport } from '../../lib/workstream-transport';
import { composerFocusRequests } from '../../lib/launch-actions';
import type { Workstream, WorkstreamSummaryCounts } from '../../types';
import { TerminalProfileIcon } from '../TerminalProfileIcon';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../ui';
import './workstream.css';

function counts(summary: WorkstreamSummaryCounts | undefined) {
  const attention = (summary?.pendingAsks ?? 0) + (summary?.waitingOnYou ?? 0);
  return { inProgress: summary?.inProgress ?? 0, attention };
}

/**
 * Top of the left column: switches the active Workstream (name, tasks in progress, decisions waiting
 * on the person), starts the new-Workstream dialog, and keeps a fixed row that opens its Orchestrator.
 */
export function WorkstreamSidebarSwitcher({
  onOpenOrchestrator,
  onCreateWorkstream,
  onNotify,
  activeSessionId,
}: {
  onOpenOrchestrator: (sessionId: string, cwd: string, cliId?: string, workstreamId?: string) => void;
  /** Opens the new-conversation dialog on its Workstream tab. */
  onCreateWorkstream: () => void;
  onNotify?: (message: string) => void;
  /** Session shown by the active tab, to mark the Orchestrator row as current. */
  activeSessionId?: string | undefined;
}) {
  const state = useSyncExternalStore(workstreamClient.subscribe, workstreamClient.getSnapshot);
  const sessions = useSyncExternalStore(agentSessionClient.subscribe, agentSessionClient.getSnapshot);
  const [busy, setBusy] = useState(false);

  const snapshot = state.snapshot;
  if (!state.available || !snapshot) return null;
  const active: Workstream | undefined = snapshot.workstreams.find((ws) => ws.id === snapshot.activeWorkstreamId);
  const activeCounts = counts(active ? snapshot.summaries[active.id] : undefined);
  const orchestrator = active
    ? snapshot.agents.find((agent) => agent.id === active.orchestratorAgentId)
      ?? snapshot.agents.find((agent) => agent.role === 'orchestrator' && agent.workstreamId === active.id)
    : undefined;
  const orchestratorSession = snapshot.orchestratorSessionId
    ? sessions.find((item) => item.id === snapshot.orchestratorSessionId)
    : undefined;
  const live = orchestrator?.status === 'running'
    || orchestratorSession?.status === 'running'
    || orchestratorSession?.status === 'starting';
  const orchestratorCurrent = Boolean(activeSessionId && activeSessionId === snapshot.orchestratorSessionId);

  const choose = async (workstreamId: string) => {
    if (workstreamId === active?.id) return;
    const error = await workstreamClient.setActive(workstreamId);
    if (error) onNotify?.(error);
  };

  const openOrchestrator = async () => {
    if (!active || busy) return;
    setBusy(true);
    try {
      const res = await getWorkstreamTransport().ensureOrchestrator({ workstreamId: active.id });
      if (!res.ok) onNotify?.(res.error);
      else {
        composerFocusRequests.request(res.sessionId);
        onOpenOrchestrator(res.sessionId, active.orchestratorCwd, orchestrator?.cliId, active.id);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="ws-ui ws-switcher">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button type="button" className="ws-switcher-trigger" aria-label={`切换 Workstream，当前：${active?.title ?? '未选择'}`}>
            <Layers size={14} aria-hidden="true" />
            <span className="ws-switcher-title">{active?.title ?? '选择 Workstream'}</span>
            {activeCounts.inProgress > 0 && <span className="ws-badge" aria-label={`${activeCounts.inProgress} 个任务进行中`}>{activeCounts.inProgress}</span>}
            <ChevronsUpDown size={13} aria-hidden="true" className="ws-switcher-chevron" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="ws-switcher-menu">
          <DropdownMenuLabel>Workstream</DropdownMenuLabel>
          <DropdownMenuRadioGroup value={active?.id ?? ''} onValueChange={(id) => void choose(id)}>
            {snapshot.workstreams.filter((ws) => ws.status !== 'archived').map((ws) => {
              const c = counts(snapshot.summaries[ws.id]);
              return (
                <DropdownMenuRadioItem key={ws.id} value={ws.id} className="ws-switcher-item">
                  <span className="ws-switcher-title">{ws.title}</span>
                  <small>{ws.repos.length} 个仓库</small>
                  {c.inProgress > 0 && <span className="ws-badge" aria-label={`${c.inProgress} 个任务进行中`}>{c.inProgress}</span>}
                  {c.attention > 0 && <span className="ws-badge is-attention" aria-label={`${c.attention} 项待你处理`}>{c.attention}</span>}
                </DropdownMenuRadioItem>
              );
            })}
          </DropdownMenuRadioGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={snapshot.readOnly} onSelect={onCreateWorkstream}>
            <Plus size={14} aria-hidden="true" /> 新建 Workstream…
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {active && (
        <button
          type="button"
          className={`ws-orchestrator-row${orchestratorCurrent ? ' is-current' : ''}`}
          disabled={busy || snapshot.readOnly}
          aria-busy={busy || undefined}
          onClick={() => void openOrchestrator()}
        >
          <TerminalProfileIcon id={orchestrator?.cliId ?? orchestratorSession?.provider ?? 'codex'} size={14} />
          <span className="ws-orchestrator-name">主控编排对话</span>
          {live && <i className="ws-live-dot" role="img" aria-label="运行中" />}
          {activeCounts.attention > 0 && (
            <span className="ws-badge is-attention" aria-label={`${activeCounts.attention} 项待你拍板或处理`}>{activeCounts.attention}</span>
          )}
        </button>
      )}
    </div>
  );
}
