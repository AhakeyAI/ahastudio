import type { AgentRuntimeRequest, AgentRuntimeResponse, AgentSessionEvents, AgentTurnResult } from '../orchestration/agent-session-driver.js';
import type { PermissionRequestFacts } from '../orchestration/permission-policy.js';
import type { WorkerTimelineEvent } from '../orchestration/worker-timeline.js';
import type { FencedRuntime, WriterFence } from './writer-fence.js';

/**
 * Process lifecycle shared by every sub-agent (Swarm members and Workstream sub-agents alike, P3):
 * driver event wiring with one liveness rule, and the resume-or-fresh start. Owners keep their own
 * queues, prompts and bookkeeping in the hooks.
 */

/** What the shared event wiring needs from a runtime. */
export interface ProcessRuntime extends FencedRuntime {
  turnKey: string | null;
  /** Provider turn id of the running turn (from its `turn_started` event); the fence for a live steer. */
  activeTurnId: string | null;
}

export interface AgentEventHooks<R extends ProcessRuntime> {
  /** Hard I1 boundaries and network, checked against the agent's latest state. */
  boundary: (facts: PermissionRequestFacts) => string | null;
  /** A timeline event of the runtime's current turn (only while it is live and the turn matches). */
  onTimeline?: (rt: R, turnKey: string, event: WorkerTimelineEvent) => void;
  /** A turn completed; the owner checks that `rt` is still current and its turn matches. */
  onTurnCompleted: (rt: R, turnKey: string, result: AgentTurnResult) => void;
  /** An approval or question from a live runtime (a stopped one is declined without asking). */
  onRequest: (rt: R, request: AgentRuntimeRequest) => Promise<AgentRuntimeResponse>;
  /** The provider compacted the agent's context window (so memory can be re-injected on the next turn). */
  onContextCompacted?: (rt: R) => void;
  /** The transport ended without a host stop: the fence already holds the slot until the OS exit. */
  onLost: (rt: R, reason: string) => void;
}

/**
 * Driver events for agent `id`. `current()` returns the runtime once it is registered (the driver is
 * built before the runtime exists). A runtime that is stopping or superseded never changes the agent.
 */
export function wireAgentEvents<R extends ProcessRuntime>(
  fence: WriterFence<R>, id: string, current: () => R | null, hooks: AgentEventHooks<R>,
): AgentSessionEvents {
  const live = (): R | null => {
    const rt = current();
    return rt && !rt.stopping && fence.isCurrent(id, rt) ? rt : null;
  };
  return {
    hardBoundaryChecker: (facts) => hooks.boundary(facts),
    onTurnStarted: () => {},
    onTimeline: (turnKey, event) => {
      const rt = live();
      if (!rt || rt.turnKey !== turnKey) return;
      if (event.type === 'turn_started' && event.turnId) rt.activeTurnId = event.turnId;
      hooks.onTimeline?.(rt, turnKey, event);
    },
    onTurnCompleted: (turnKey, result) => {
      const rt = current();
      if (rt) hooks.onTurnCompleted(rt, turnKey, result);
    },
    onRequest: (_turnKey, request) => {
      const rt = live();
      return rt ? hooks.onRequest(rt, request) : Promise.resolve({ decision: 'decline' as const, reason: 'agent stopped' });
    },
    onContextCompacted: () => {
      const rt = live();
      if (rt) hooks.onContextCompacted?.(rt);
    },
    onExit: (reason) => {
      const rt = current();
      // The process stays registered as a possible writer until the OS confirms the exit (I1/I4).
      if (rt && fence.lost(id, rt)) hooks.onLost(rt, reason);
    },
  };
}

export interface AgentStartPlan<R extends ProcessRuntime> {
  /** The stored provider conversation to rejoin, if any. */
  resumeId: string | null;
  /**
   * Slow, asynchronous launch preparation (bounded Git probes) run before the synchronous launch.
   * Its failure is reported by the preparer; the launch then decides on its own.
   */
  prepare?: () => Promise<void>;
  /** Launches and registers one process (`resumeId` reaches CLIs that resume at launch, e.g. Claude). */
  launch: (resumeId: string | null) => R;
  /** Opens the conversation on that process and returns the provider session id. */
  open: (rt: R, resumeId: string | null) => Promise<string>;
  /** Stops a process this start launched (behind the exit fence). */
  stop: (rt: R) => Promise<void>;
  /** Whether a fresh conversation may still be opened after a failed resume (not shut down, not held). */
  mayRetry: () => boolean;
  /** The stored conversation could not be rejoined; called before the fresh start (which may fail too). */
  onResumeFailed?: (reason: string) => void;
}

export interface AgentStartResult<R> {
  rt: R;
  sessionId: string;
  /** The stored conversation was rejoined (no preamble needed). */
  resumed: boolean;
  /** Why the stored conversation could not be rejoined (a fresh one was opened instead). */
  resumeError: string | null;
}

/**
 * Starts an agent's process: a stored conversation is rejoined; if that fails, the process launched
 * to resume is stopped and a fresh process opens a new conversation. A process whose open fails is
 * stopped before the error surfaces.
 */
export async function startAgentProcess<R extends ProcessRuntime>(plan: AgentStartPlan<R>): Promise<AgentStartResult<R>> {
  let resumeError: string | null = null;
  if (plan.prepare) await plan.prepare().catch(() => undefined);
  if (plan.resumeId) {
    const resuming = plan.launch(plan.resumeId);
    try {
      const sessionId = await plan.open(resuming, plan.resumeId);
      return { rt: resuming, sessionId, resumed: true, resumeError: null };
    } catch (error) {
      await plan.stop(resuming).catch(() => undefined);
      if (!plan.mayRetry()) throw error;
      resumeError = error instanceof Error ? error.message : String(error);
      plan.onResumeFailed?.(resumeError);
    }
  }
  const rt = plan.launch(null);
  try {
    return { rt, sessionId: await plan.open(rt, null), resumed: false, resumeError };
  } catch (error) {
    await plan.stop(rt).catch(() => undefined);
    throw error;
  }
}
