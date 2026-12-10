import type { SnapshotPersistenceHealth } from '../persistence/versioned-snapshot-repository.js';
import type { SwarmService } from '../swarm/swarm-service.js';
import { listSwarmSummaries, type SwarmSummaryView } from '../swarm/swarm-view.js';
import type { PendingPermissionRequest } from './workstream-agent-runner.js';
import { workstreamAgentView, type WorkstreamService } from './workstream-service.js';
import type {
  AskUserQueueItem,
  SharedDocComment,
  SharedSpaceDocument,
  UnreadableWorkstreamTask,
  Workstream,
  WorkstreamTask,
} from './workstream-types.js';

/** Sidebar counters for one Workstream (switcher badges). */
export interface WorkstreamSummaryCounts {
  inProgress: number;
  inReview: number;
  pendingAsks: number;
  /** Paused permission requests plus unknown outcomes: things only the person can unblock. */
  waitingOnYou: number;
  readOnly: boolean;
}

/** What the renderer reads (docs/workstreams-plan-a-architecture.md §6.3). `ackToken`s never leave the host. */
export interface WorkstreamSnapshotView {
  workstreams: Workstream[];
  activeWorkstreamId: string | null;
  defaultWorkstreamId: string | null;
  summaries: Record<string, WorkstreamSummaryCounts>;
  tasks: WorkstreamTask[];
  unreadableTasks: UnreadableWorkstreamTask[];
  agents: Array<Record<string, unknown>>;
  askUserQueue: AskUserQueueItem[];
  docs: SharedSpaceDocument[];
  docComments: SharedDocComment[];
  swarms: Record<string, SwarmSummaryView>;
  permissionRequests: PendingPermissionRequest[];
  /** The resident Orchestrator conversation (AgentSessionManager id), when one exists. */
  orchestratorSessionId: string | null;
  /** Installed headless sub-agent CLIs (targets of a cross-CLI handoff). */
  availableClis: string[];
  readOnly: boolean;
  persistenceHealth: SnapshotPersistenceHealth | null;
}

export function summarizeWorkstream(service: WorkstreamService, workstreamId: string): WorkstreamSummaryCounts {
  const tasks = service.tasks.listTasks(workstreamId);
  const agents = service.store.listAgents(workstreamId);
  let swarmGrants = 0;
  const swarm = service.bridge.swarm;
  const ws = service.store.getWorkstream(workstreamId);
  if (swarm && ws) {
    for (const swarmId of ws.swarmSessionIds) {
      for (const member of swarm.store.listMembers(swarmId)) {
        if (member.state !== 'killed') swarmGrants += (member.grantRequests ?? []).length;
      }
    }
  }
  return {
    inProgress: tasks.filter((t) => t.status === 'in_progress').length,
    inReview: tasks.filter((t) => t.status === 'in_review').length,
    pendingAsks: service.store.listAskUserItems(workstreamId).filter((item) => item.status === 'pending').length,
    waitingOnYou: service.listPermissionRequests(workstreamId).length + agents.filter((a) => a.lastOutcomeUnknown).length + swarmGrants,
    readOnly: service.store.isWorkstreamReadOnly(workstreamId),
  };
}

function pickPersistenceHealth(
  index: SnapshotPersistenceHealth | undefined,
  workstream: SnapshotPersistenceHealth | undefined,
): SnapshotPersistenceHealth | null {
  const rank = (h: SnapshotPersistenceHealth | undefined): number => {
    if (!h) return 0;
    switch (h.status) {
      case 'read_only': return 5;
      case 'state_unreadable': return 4;
      case 'write_failed': return 3;
      case 'recovered_from_backup': return 2;
      default: return 1;
    }
  };
  return rank(workstream) >= rank(index) ? (workstream ?? index ?? null) : (index ?? workstream ?? null);
}

/** Builds the renderer snapshot of every Workstream (list + counters) and the details of the active one. */
export async function buildWorkstreamSnapshot(
  service: WorkstreamService,
  opts: { workstreamId?: string | null; swarm?: SwarmService | null; orchestratorSessionId?: (workstreamId: string) => string | null } = {},
): Promise<WorkstreamSnapshotView> {
  const workstreams = service.store.listWorkstreams();
  const requested = opts.workstreamId && workstreams.some((w) => w.id === opts.workstreamId) ? opts.workstreamId : null;
  const stored = service.store.getActiveWorkstreamId();
  const activeId = requested
    ?? (stored && workstreams.some((w) => w.id === stored) ? stored : null)
    ?? service.store.getDefaultWorkstreamId()
    ?? workstreams[0]?.id
    ?? null;
  const summaries: Record<string, WorkstreamSummaryCounts> = {};
  for (const ws of workstreams) summaries[ws.id] = summarizeWorkstream(service, ws.id);
  const allHealth = service.store.getPersistenceHealth();
  const empty: WorkstreamSnapshotView = {
    workstreams, activeWorkstreamId: activeId, defaultWorkstreamId: service.store.getDefaultWorkstreamId(), summaries,
    tasks: [], unreadableTasks: [], agents: [], askUserQueue: [], docs: [], docComments: [], swarms: {},
    permissionRequests: [], orchestratorSessionId: null, availableClis: service.availableClis(), readOnly: service.store.isReadOnly(),
    persistenceHealth: pickPersistenceHealth(allHealth.index, undefined),
  };
  const active = activeId ? workstreams.find((w) => w.id === activeId) : undefined;
  if (!active) return empty;
  const requests = service.listPermissionRequests(active.id);
  const allRequests: PendingPermissionRequest[] = [...requests];
  const swarms: Record<string, SwarmSummaryView> = {};
  if (opts.swarm) {
    for (const summary of listSwarmSummaries(opts.swarm)) {
      if (active.swarmSessionIds.includes(summary.id)) swarms[summary.id] = summary;
    }
  }
  const [docs, docComments] = await Promise.all([
    service.space.listDocs(active.id).catch(() => []),
    service.space.listComments(active.id).catch(() => []),
  ]);
  return {
    ...empty,
    tasks: service.tasks.listTasks(active.id),
    unreadableTasks: service.tasks.listUnreadable(active.id),
    agents: service.store.listAgents(active.id, { includeArchived: true })
      .map((agent) => {
        const pending = requests.filter((r) => r.agentId === agent.id);
        // A mirrored nested-Swarm member's grant requests surface on its agent, answerable like any pending one.
        if (agent.swarmMemberId && !agent.archived && opts.swarm) {
          const member = opts.swarm.store.getMember(agent.swarmMemberId);
          if (member && member.state !== 'killed') {
            for (const grant of member.grantRequests ?? []) {
              const mirrored: PendingPermissionRequest = {
                ...grant, workstreamId: active.id, agentId: agent.id, handle: agent.handle, toolName: '', key: null,
              };
              pending.push(mirrored);
              allRequests.push(mirrored);
            }
          }
        }
        return workstreamAgentView(agent, pending);
      }),
    askUserQueue: service.store.listAskUserItems(active.id),
    docs,
    docComments,
    swarms,
    permissionRequests: allRequests,
    orchestratorSessionId: opts.orchestratorSessionId?.(active.id) ?? null,
    readOnly: service.store.isWorkstreamReadOnly(active.id),
    persistenceHealth: pickPersistenceHealth(allHealth.index, allHealth.workstreams[active.id]),
  };
}
