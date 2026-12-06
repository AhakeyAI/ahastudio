import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import type { ActiveTurnOrigin } from './workstream-swarm-bridge.js';
import type { WorkstreamService } from './workstream-service.js';

/** The fields of an AgentSessionManager session the sync reads (structural; no runtime import). */
export interface WorkstreamSessionLike {
  id: string;
  status: string;
  policy: AgentSessionPolicy;
  network: boolean;
  workstreamId?: string | null;
  sessionRole?: 'orchestrator' | 'member' | 'standalone' | null;
}

export function isOrchestratorSession(info: WorkstreamSessionLike): boolean {
  return Boolean(info.workstreamId) && info.sessionRole === 'orchestrator';
}

/**
 * Keeps the Workstream records in step with the real Orchestrator conversation:
 * - a running turn is persisted (and flushed) as `running` on the Orchestrator agent before the
 *   provider gets it, and set back to `idle` once the turn settled, so a crash mid-turn reopens with
 *   `lastOutcomeUnknown` (I4); a person turn submitted after the flag first clears it;
 * - the conversation's tier is every sub-agent's ceiling (I3), pushed into the Workstream and into
 *   each of its unfinished nested Swarms (lowering it applies before their next delivery).
 */
export class WorkstreamSessionSync {
  constructor(
    private readonly service: WorkstreamService,
    private readonly activeTurnOrigin: (sessionId: string) => ActiveTurnOrigin | null,
  ) {}

  onSessionsChanged(sessions: readonly WorkstreamSessionLike[]): void {
    for (const info of sessions) {
      if (!isOrchestratorSession(info)) continue;
      const workstreamId = info.workstreamId!;
      const ws = this.service.store.getWorkstream(workstreamId);
      if (!ws || this.service.store.isWorkstreamReadOnly(workstreamId)) continue;
      try {
        this.syncTurn(workstreamId, ws.orchestratorAgentId, info);
        this.syncCeiling(workstreamId, info);
      } catch (error) {
        console.warn('[workstream] session sync failed:', error);
      }
    }
  }

  private syncTurn(workstreamId: string, orchestratorId: string, info: WorkstreamSessionLike): void {
    const agent = this.service.store.getAgent(workstreamId, orchestratorId);
    if (!agent) return;
    const running = info.status === 'running';
    if (running && agent.status !== 'running') {
      const turn = this.activeTurnOrigin(info.id);
      if (agent.lastOutcomeUnknown && turn?.origin === 'person') {
        const submitted = typeof turn.startedAt === 'number' ? turn.startedAt : Date.parse(turn.startedAt);
        this.service.notePersonMessage(workstreamId, submitted);
      }
      // Still unknown (a system turn, or a message queued before the flag): nothing to persist as running.
      if (!this.service.store.getAgent(workstreamId, orchestratorId)?.lastOutcomeUnknown) {
        this.service.store.updateAgent(workstreamId, orchestratorId, { status: 'running' });
      }
    } else if (!running && agent.status === 'running') {
      this.service.store.updateAgent(workstreamId, orchestratorId, { status: 'idle' });
    }
  }

  private syncCeiling(workstreamId: string, info: WorkstreamSessionLike): void {
    const ws = this.service.store.getWorkstream(workstreamId)!;
    const ceiling = { policy: info.policy, network: info.network };
    if (ws.autonomy.memberCeiling.policy !== ceiling.policy || ws.autonomy.memberCeiling.network !== ceiling.network) {
      this.service.store.updateWorkstream(workstreamId, { autonomy: { memberCeiling: ceiling } });
    }
    const swarm = this.service.bridge.swarm;
    if (!swarm) return;
    for (const swarmId of ws.swarmSessionIds) {
      const session = swarm.store.getSession(swarmId);
      if (!session || session.phase === 'completed') continue;
      if (session.memberCeiling?.policy === ceiling.policy && session.memberCeiling?.network === ceiling.network) continue;
      swarm.setMemberCeiling(swarmId, ceiling);
    }
  }
}
