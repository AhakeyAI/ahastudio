import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sameCeiling, snapshotRunningPermission, type AgentPermissionState, type EffectivePermissionState } from '../orchestration/agent-permissions.js';
import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import type { ActiveTurnOrigin } from './workstream-swarm-bridge.js';
import type { WorkstreamService } from './workstream-service.js';

/** The fields of an AgentSessionManager session the sync reads (structural; no runtime import). */
export interface WorkstreamSessionLike {
  id: string;
  status: string;
  lastTurnStatus?: 'completed' | 'interrupted' | 'failed' | null;
  error?: string | null;
  policy: AgentSessionPolicy;
  network: boolean;
  /** The 5-choice state the conversation asked for, and what its driver really runs. */
  permission?: AgentPermissionState;
  effectivePermission?: EffectivePermissionState | null;
  workstreamId?: string | null;
  sessionRole?: 'orchestrator' | 'member' | 'standalone' | null;
}

export function isOrchestratorSession(info: WorkstreamSessionLike): boolean {
  return Boolean(info.workstreamId) && info.sessionRole === 'orchestrator';
}

/**
 * Picks which `agent-sessions.json` file main loads and writes (D1 / I10). Once sessions moved
 * into `<userData>/workstreams/agent-sessions.json` they stay there across on → off → on toggles,
 * so turning Workstreams off never drops sessions and the legacy file is never rewritten.
 */
export function resolveAgentSessionStorageFiles(input: {
  userDataDir: string;
  workstreamsEnabled: boolean;
  exists?: (path: string) => boolean;
}): { storageFile: string; legacyStorageFile?: string; ensureWorkstreamsDir: boolean } {
  const legacyFile = join(input.userDataDir, 'agent-sessions.json');
  const workstreamFile = join(input.userDataDir, 'workstreams', 'agent-sessions.json');
  const fileExists = input.exists ?? existsSync;
  const useWorkstreamFile = input.workstreamsEnabled || fileExists(workstreamFile);
  return {
    storageFile: useWorkstreamFile ? workstreamFile : legacyFile,
    ...(input.workstreamsEnabled ? { legacyStorageFile: legacyFile } : {}),
    ensureWorkstreamsDir: useWorkstreamFile,
  };
}

/**
 * App-exit shutdown for the Workstream stack: stops runtime/sub-agents first, and in `finally`
 * always closes the loopback HTTP server, flushes durable state and closes the store even if
 * `service.close()` throws (e.g. `stop_unconfirmed`).
 */
export async function shutdownWorkstreamRuntime(parts: {
  service?: { close: () => Promise<void> } | null;
  http?: { close: () => Promise<void> } | null;
  store?: { flushDurable: () => Promise<void>; close: () => void } | null;
  warn?: (message: string, error: unknown) => void;
}): Promise<void> {
  const warn = parts.warn ?? ((message, error) => console.warn(message, error));
  try {
    await parts.service?.close();
  } catch (error) {
    warn('[workstream] runtime shutdown did not complete:', error);
  } finally {
    try {
      await parts.http?.close();
    } catch (error) {
      warn('[workstream] HTTP shutdown did not complete:', error);
    }
    try {
      await parts.store?.flushDurable();
    } catch (error) {
      warn('[workstream] store durable flush did not complete:', error);
    }
    try {
      parts.store?.close();
    } catch (error) {
      warn('[workstream] store close did not complete:', error);
    }
  }
}

/**
 * App-exit shutdown of the whole agent platform, strictly in order: Swarm members stop first (their
 * exit bookkeeping — `stopped`, `lastError`, `lastOutcomeUnknown` — still writes into the shared
 * Workstream records) and the Swarm state is flushed; only then does the Workstream runtime stop and
 * its store close (a closed store drops later writes silently); the shared endpoint closes last.
 * Each step runs even if an earlier one failed.
 */
export async function shutdownAgentPlatform(parts: {
  swarm?: { dispose: () => Promise<void> } | null;
  swarmStore?: { flushDurable: () => Promise<void> } | null;
  workstream?: Parameters<typeof shutdownWorkstreamRuntime>[0] | null;
  endpoint?: { close: () => Promise<void> } | null;
  warn?: (message: string, error: unknown) => void;
}): Promise<void> {
  const warn = parts.warn ?? ((message, error) => console.warn(message, error));
  try {
    await parts.swarm?.dispose();
    await parts.swarmStore?.flushDurable();
  } catch (error) {
    warn('[swarm] shutdown did not complete:', error);
  }
  if (parts.workstream) await shutdownWorkstreamRuntime({ warn, ...parts.workstream });
  try {
    await parts.endpoint?.close();
  } catch (error) {
    warn('[agent-runtime] control-plane shutdown did not complete:', error);
  }
}

/**
 * Keeps the Workstream records in step with the real Orchestrator conversation:
 * - a running turn is persisted (and flushed) as `running` on the Orchestrator agent before the
 *   provider gets it, set back to `idle` only on confirmed normal completion (`idle`), and marked
 *   `lastOutcomeUnknown` if the turn ended abnormally (`failed` / `suspended` / `closed`), so a
 *   crash or process drop never silently clears back to `idle` and resumes wakes (I4);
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
      if (info.status === 'idle' && info.lastTurnStatus !== 'failed') {
        this.service.store.updateAgent(workstreamId, orchestratorId, { status: 'idle' });
      } else {
        const detail = info.error?.trim() ? `：${info.error.trim()}` : '';
        const reason = info.status === 'failed' || info.lastTurnStatus === 'failed'
          ? `Orchestrator 回合异常结束（failed${detail}），本轮结果未知`
          : info.status === 'suspended'
            ? 'Orchestrator 回合在执行中挂起（suspended），本轮结果未知'
            : info.status === 'closed'
              ? 'Orchestrator 会话在回合执行中关闭（closed），本轮结果未知'
              : `Orchestrator 回合未正常返回空闲态（${info.status}${detail}），本轮结果未知`;
        this.service.store.markAgentOutcomeUnknown(workstreamId, orchestratorId, reason);
      }
    }
  }

  private syncCeiling(workstreamId: string, info: WorkstreamSessionLike): void {
    const ws = this.service.store.getWorkstream(workstreamId)!;
    // Sub-agents follow what the Orchestrator really runs; a pick that has not landed counts as ask.
    const ceiling = snapshotRunningPermission(info);
    const current = ws.autonomy.memberCeiling;
    if (!sameCeiling(current, ceiling) || current.permission === undefined) {
      this.service.store.updateWorkstream(workstreamId, { autonomy: { memberCeiling: ceiling } });
      this.service.runner.enforceCeiling(workstreamId);
      this.service.refreshRemoteAgents();
    }
    const swarm = this.service.bridge.swarm;
    if (!swarm) return;
    for (const swarmId of ws.swarmSessionIds) {
      const session = swarm.store.getSession(swarmId);
      if (!session || session.phase === 'completed') continue;
      if (sameCeiling(session.memberCeiling, ceiling) && session.memberCeiling?.permission !== undefined) continue;
      swarm.setMemberCeiling(swarmId, ceiling);
    }
  }
}
