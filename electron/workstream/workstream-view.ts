import type { PersistenceHealth } from '../persistence/persistence-health.js';
import type { WorkstreamAttention } from './workstream-service.js';
import type { SwarmService } from '../swarm/swarm-service.js';
import { listSwarmSummaries, type SwarmSummaryView } from '../swarm/swarm-view.js';
import { resolveAgentTier, type PendingPermissionRequest } from './workstream-agent-runner.js';
import type { WorkstreamService } from './workstream-service.js';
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
  /** Decisions of the whole Workstream (objective, blueprint, delivery), counted apart from `waitingOnYou`. */
  attention: WorkstreamAttention[];
  readOnly: boolean;
}

/** What the renderer reads (docs/architecture.md). `ackToken`s never leave the host. */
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
  persistenceHealth: PersistenceHealth | null;
}

/** The store-owned part of a summary, valid while `WorkstreamStore.changeGeneration` stays put. */
interface StoreCounts { generation: number; inProgress: number; inReview: number; pendingAsks: number; outcomeUnknown: number }
interface DocsEntry { revision: number; docs: SharedSpaceDocument[]; docComments: SharedDocComment[] }
interface ViewCache { counts: Map<string, StoreCounts>; docs: Map<string, DocsEntry> }

const viewCaches = new WeakMap<WorkstreamService, ViewCache>();

function viewCache(service: WorkstreamService): ViewCache {
  let cache = viewCaches.get(service);
  if (!cache) viewCaches.set(service, cache = { counts: new Map(), docs: new Map() });
  return cache;
}

/** Store-owned counters, recomputed only for a Workstream whose change generation moved (no clones). */
function storeCounts(service: WorkstreamService, workstreamId: string): StoreCounts {
  const cache = viewCache(service).counts;
  const store = service.store;
  const generation = store.changeGeneration(workstreamId);
  const cached = cache.get(workstreamId);
  if (cached && cached.generation === generation) return cached;
  const tasks = service.tasks.statusCounts(workstreamId);
  const counts: StoreCounts = {
    generation,
    inProgress: tasks.in_progress ?? 0,
    inReview: tasks.in_review ?? 0,
    pendingAsks: store.pendingAskCount(workstreamId),
    outcomeUnknown: store.countAgents(workstreamId, (a) => !a.archived && a.lastOutcomeUnknown),
  };
  cache.set(workstreamId, counts);
  return counts;
}

/**
 * Sidebar counters. Tasks, AskUser cards and unknown outcomes are cached per Workstream and marked
 * dirty by the store's change generation; permission requests, nested-Swarm grants and the read-only
 * flag live outside the store and are read fresh every time.
 */
export function summarizeWorkstream(service: WorkstreamService, workstreamId: string): WorkstreamSummaryCounts {
  const counts = storeCounts(service, workstreamId);
  let swarmGrants = 0;
  const swarm = service.bridge.swarm;
  if (swarm) {
    for (const swarmId of service.store.nestedSwarmIds(workstreamId)) {
      for (const member of swarm.store.listMembers(swarmId)) {
        if (member.state !== 'killed') swarmGrants += (member.grantRequests ?? []).length;
      }
    }
  }
  return {
    inProgress: counts.inProgress,
    inReview: counts.inReview,
    pendingAsks: counts.pendingAsks,
    waitingOnYou: service.listPermissionRequests(workstreamId).length + counts.outcomeUnknown + swarmGrants,
    attention: service.attention(workstreamId),
    readOnly: service.store.isWorkstreamReadOnly(workstreamId),
  };
}

/**
 * Documents and comments of one Workstream, re-queried from SQLite only after the provider's change
 * revision moved (any doc / comment write, delete, observed edit or recovery invalidates at once).
 * A read that overlapped a change is returned but not cached.
 */
export async function docsAndComments(service: WorkstreamService, workstreamId: string): Promise<{ docs: SharedSpaceDocument[]; docComments: SharedDocComment[] }> {
  const space = service.space;
  const revisionOf = typeof space.changeRevision === 'function' ? (id: string) => space.changeRevision!(id) : null;
  const cache = viewCache(service).docs;
  const revision = revisionOf?.(workstreamId);
  const cached = cache.get(workstreamId);
  if (revisionOf && cached && cached.revision === revision) return { docs: [...cached.docs], docComments: [...cached.docComments] };
  let failed = false;
  const [docs, docComments] = await Promise.all([
    space.listDocs(workstreamId).catch(() => { failed = true; return []; }),
    space.listComments(workstreamId).catch(() => { failed = true; return []; }),
  ]);
  if (revisionOf && revision !== undefined && !failed && revisionOf(workstreamId) === revision) {
    cache.set(workstreamId, { revision, docs, docComments });
  }
  return { docs: [...docs], docComments: [...docComments] };
}

function pruneViewCache(service: WorkstreamService, ids: ReadonlySet<string>): void {
  const cache = viewCache(service);
  for (const map of [cache.counts, cache.docs]) {
    for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
  }
}

/** Builds the renderer snapshot of every Workstream (list + counters) and the details of the active one. */
export async function buildWorkstreamSnapshot(
  service: WorkstreamService,
  opts: { workstreamId?: string | null; swarm?: SwarmService | null; orchestratorSessionId?: (workstreamId: string) => string | null } = {},
): Promise<WorkstreamSnapshotView> {
  await (typeof service.store.settleForRead === 'function'
    ? service.store.settleForRead()
    : service.store.flushDurable().catch(() => undefined));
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
  pruneViewCache(service, new Set(workstreams.map((ws) => ws.id)));
  const persistenceHealth = typeof service.store.getPersistenceHealth === 'function'
    ? service.store.getPersistenceHealth()
    : null;
  const empty: WorkstreamSnapshotView = {
    workstreams, activeWorkstreamId: activeId, defaultWorkstreamId: service.store.getDefaultWorkstreamId(), summaries,
    tasks: [], unreadableTasks: [], agents: [], askUserQueue: [], docs: [], docComments: [], swarms: {},
    permissionRequests: [], orchestratorSessionId: null, availableClis: service.availableClis(), readOnly: service.store.isReadOnly(),
    persistenceHealth,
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
  // Every pending card is resident (settled ones leave memory), so the first page needs no SQLite read.
  const asks = { items: service.askUser.listPending(active.id).slice(0, 50) };
  const { docs, docComments } = await docsAndComments(service, active.id);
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
        return {
          ...service.agentView(agent, pending),
          ...(agent.role === 'orchestrator' ? {} : { tier: resolveAgentTier(active.autonomy, agent) }),
        };
      }),
    askUserQueue: asks.items,
    docs,
    docComments,
    swarms,
    permissionRequests: allRequests,
    orchestratorSessionId: opts.orchestratorSessionId?.(active.id) ?? null,
    readOnly: service.store.isWorkstreamReadOnly(active.id),
    persistenceHealth,
  };
}
