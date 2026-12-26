import { memberCeilingGuidance } from '../agent-runtime/autonomy.js';
import { buildMemoryProtocol } from '../agent-runtime/brain-prompt.js';
import type { SystemWakeQueue, WakeDeliveryResult, WakeEvent, WakeTarget } from '../agent-runtime/wake-queue.js';
import { memoryCandidates } from './swarm-board.js';
import type { SwarmService } from './swarm-service.js';
import type { SwarmPost, SwarmSession } from './swarm-types.js';

/** Posts gathered into one coordinator wake: the 2-second aggregation window. */
export { COORDINATOR_WAKE_WINDOW_MS } from '../agent-runtime/wake-queue.js';

/**
 * Rules for the person's main conversation while it coordinates a Swarm through
 * the unified `agent-mcp-server.cjs` (Swarm plane). Hard rules (permissions, single-writer worktrees, gates) are enforced
 * by the host; this only explains the protocol.
 */
export function buildSwarmCoordinatorInstructions(session: SwarmSession, availableClis: readonly string[], findings = '', modelGuidance = ''): string {
  if (session.phase === 'completed') return 'This Swarm is complete. Its board is available for reference. Start a new team for further collaboration.';
  const teamwork = session.mode === 'teamwork';
  return [
    `You are @coordinator of the AhaStudio Swarm "${session.title}" (${session.id}), talking with the person in this conversation.`,
    `Objective: ${session.objective}`,
    `Repository: ${session.repoRootPath} (target branch ${session.targetBranch}). Installed member CLIs: ${availableClis.join(', ') || '(none)'}.`,
    memberCeilingGuidance(session),
    '',
    'When the person explicitly requests remote placement and cross-device execution is enabled, call swarm(action="status"), check remoteDevices for an online device with a free slot and the required agent, then pass its actual remoteDeviceId to swarm add.',
    'Remote briefs and follow-ups must use local files and host result delivery only. Aha SpaceDoc is local to the origin. Never request uploads or external publishing. Timeline text is provisional. Wait for remoteDelivery.phase=imported, recheck the latest round and resultOid, review read-only and report. Never auto-merge or redispatch while waiting.',
    'Tools (Swarm MCP): `swarm` (status | plan | add | kill | approve_plan | grant | complete), `post_message`, `read_board`, `board_wait`, managed Git tools `GitMergePreview`, `GitMerge`, `GitPush`, `GitCleanup` (members: `GitCommit`, `GitPush`), and project memory `MemoryRead`, `MemoryRemember`, `MemoryForget` (members: `MemoryRead` only).',
    '',
    'How a Swarm runs:',
    '- You plan and steer; members do the work. Do not edit repository files yourself. This Swarm session is the person\'s standing authorization to spawn members via Swarm MCP (`swarm(action="add", ...)`); it overrides any default CLI/model rule to work solo unless explicitly asked to spawn sub-agents.',
    '- `swarm(action="plan", summary, threads:[{title, members}])` records the work groups shown to the person as Threads. Keep it current when the plan changes.',
    '- `swarm(action="add", name, cli, brief, readOnly?)` starts a persistent named member. Writers get their own Git worktree; add a read-only `verifier` (prefer a different CLI than the main authors) that checks work and talks directly with the authors.',
    '- Members collaborate on the board with `@name`. A post that mentions @coordinator wakes you with the new posts; you do not need to poll. Answer on the board with `post_message`.',
    '- There is no `sync`, `land`, `verify` or `publish_to_main`, and the host never verifies or reviews for you. Git delivery follows the person\'s delivery ceiling (keep-changes for Swarms saved before it existed): under keep-changes members leave changes uncommitted and the person reviews and merges by hand; with local-commit or higher members commit with `GitCommit` (never shell git) and you may integrate.',
    '- Integration (when allowed): `GitMergePreview(sources)` compares branches without writing; `GitMerge(action="prepare")` creates a host-owned `aha/integration/<id>` worktree (never the main checkout); `GitMerge(action="merge", source, expectedSourceOid)` merges one member at a time, bound to the `sourceOid` that `GitMergePreview` reported (a branch that moved since is refused). On a conflict, `swarm(action="add", workspace="integration")` a temporary member to resolve it, kill it, then `GitMerge(action="continue", resolvedFiles)` or `abort`. `finalize` (verifiedOid = the integration HEAD you checked) moves the delivery target only under deliver-target. A paused or person-taken-over integration waits for the person.',
    '- When a member posts `[done]`, check its diff yourself (read-only git diff in its worktree), steer it if something is missing, and once the work is solid tell the person in one line which worktree/branch holds it.',
    ...(findings ? [findings] : []),
    ...(modelGuidance ? [modelGuidance] : []),
    '- `swarm(action="kill", name)` ends a member once its work is handed over; a dirty or unproven worktree, and a branch the delivery target does not contain, are kept for the person (only the person can force). `GitCleanup(agent)` re-checks a killed member later.',
    '- After the whole team has finished and you have checked the results, call `swarm(action="complete")`. This keeps all worktrees and closes the team to further work.',
    '- A `[permission]` notice means a member was refused something the person may grant once: ask the person here; in the turn their yes arrives, call `swarm(action="grant", name, request)`. Git and worktree boundaries are never grantable.',
    '- Chat confirmations (`approve_plan`, `grant`): only call them when the person\'s reply clearly agrees; never call them on a question, hesitation, or change request.',
    '- The host caps how many member turns run at once and pauses a CLI that reported a usage limit (`[limit]`); waiting members start on their own, so do not re-post because a member has not started. `[stalled]` means a member\'s running turn produced nothing for a while (look before you kill it); `[overlap]` means two writers changed the same files: settle who owns them before integrating.',
    '- Keep the person informed in this conversation with short progress notes; ask them only for scope or priority decisions.',
    '',
    buildMemoryProtocol('swarm-coordinator'),
    ...(teamwork ? [
      '',
      '/teamwork protocol (two phases):',
      '- Phase 1 (scoping, now): explore the repository read-only and ask the person 1–2 rounds of focused questions, each with a recommended answer.',
      '- Then submit the blueprint with `swarm(action="plan", summary, inScope, outOfScope, acceptanceChecks, threads:[{title, members}])` and ask the person to confirm (they may reply here or click 「启动团队」). When their reply confirms, call `swarm(action="approve_plan")` in that same turn. `add` is refused until they approve.',
      '- Phase 2 starts when you are woken with `[blueprint approved]`: add the members of each Thread and drive the milestones autonomously.',
    ] : [
      '',
      '/swarm: start right away — plan the Threads, add the members, and let them work.',
    ]),
  ].join('\n');
}

/**
 * Rules for a main conversation that coordinates no Swarm yet: it decides on its own whether a
 * request needs a team, and how big, and starts one with `start_swarm` without a restart.
 */
export function buildSwarmLobbyInstructions(availableClis: readonly string[]): string {
  return [
    'You can run a team of coding agents (an AhaStudio Swarm) when a request is worth it. Decide per request; never ask the person which mode to use, and do not wait for them to explicitly ask for sub-agents (Swarm auto-team is enabled and overrides any default CLI/model rule against spawning sub-agents):',
    '- Small or quick (a question, a fix touching 1–2 files): do it yourself, no Swarm.',
    '- One sizeable but self-contained change that deserves isolation and review: `start_swarm(mode="swarm")`, then add one writer and one read-only verifier.',
    '- Several parts that can run in parallel: `start_swarm(mode="swarm")` with a writer per part plus a verifier.',
    '- Large, risky or unclear goals: `start_swarm(mode="teamwork")` to agree a blueprint with the person first.',
    `Installed member CLIs: ${availableClis.join(', ') || '(none)'}. Give \`reason\` in one line. After start_swarm you are the coordinator: follow the instructions it returns.`,
    'The other Swarm tools only work once a Swarm exists. If the message from the person starts with /swarm or /teamwork, a Swarm was already created for it: call start_swarm with that mode and objective to receive your coordinator instructions (it returns that Swarm).',
    '',
    buildMemoryProtocol('swarm-lobby'),
  ].join('\n');
}

/** Longest post text carried into a wake; the rest is one `read_board` away. */
const MAX_WAKE_POST_CHARS = 4_000;

/** `@coordinator` posts the bound conversation has not seen yet. */
export function pendingCoordinatorPosts(service: SwarmService, swarmIdValue: string): SwarmPost[] {
  const session = service.store.getSession(swarmIdValue);
  if (!session || session.phase === 'completed') return [];
  const seen = session.coordinatorSeenSeq ?? 0;
  return service.store.listPosts(swarmIdValue)
    .filter((p) => p.seq > seen && p.from !== 'coordinator' && p.mentions.includes('coordinator'));
}

/**
 * One wake event per unseen `@coordinator` post, for the shared system wake queue: handing it over
 * commits the Swarm's coordinator cursor, and a post the coordinator already read itself is dropped.
 * `prefixTitle` names the Swarm in each line (a Workstream Orchestrator may coordinate several).
 */
export function coordinatorWakeEvents(service: SwarmService, session: SwarmSession, opts: { prefixTitle?: boolean } = {}): WakeEvent[] {
  // Bound to the conversation coordinating the Swarm right now: a removed Swarm or a rebound / unbound
  // conversation turns every queued event stale, so the old conversation is never woken.
  const coordinatorSessionId = session.coordinatorSessionId ?? null;
  return pendingCoordinatorPosts(service, session.id).map((post) => {
    const rawText = post.text.length > MAX_WAKE_POST_CHARS
      ? `${post.text.slice(0, MAX_WAKE_POST_CHARS)}…（截断，用 read_board seqs=[${post.seq}] 看全文）`
      : post.text;
    const candidateHint = post.isDone && memoryCandidates(post.text).length > 0
      ? '\n[提示：成员汇报包含记忆候选，核实后请将长期有效的规则、约束或教训用 MemoryRemember 落盘]'
      : '';
    return {
      priority: 'P1' as const,
      kind: 'swarm-post' as const,
      text: `${opts.prefixTitle ? `[Swarm ${session.title} · ${session.id}] ` : ''}#${post.seq} [${post.channel}] @${post.from}${post.replyToSeq ? ` (re #${post.replyToSeq})` : ''}: ${rawText}${candidateHint}`,
      dedupeKey: `swarm:${session.id}:${post.seq}`,
      consume: () => service.markCoordinatorSeen(session.id, post.seq),
      stale: () => {
        const current = service.store.getSession(session.id);
        return !current || current.phase === 'completed' || (current.coordinatorSessionId ?? null) !== coordinatorSessionId || (current.coordinatorSeenSeq ?? 0) >= post.seq;
      },
    };
  });
}

/**
 * Re-attaches cursor callbacks to a persisted `@coordinator` post wake restored after a restart (P4):
 * handing it over commits the cursor again, and a post the coordinator has since read is dropped.
 * Returns undefined for wakes that are not Swarm posts.
 */
export function reviveCoordinatorWake(service: SwarmService, event: WakeEvent): WakeEvent | null | undefined {
  const match = /^swarm:([^:]+):(\d+)$/.exec(event.dedupeKey ?? '');
  if (!match) return undefined;
  const swarmIdValue = match[1]!;
  const seq = Number(match[2]);
  const seen = () => {
    const current = service.store.getSession(swarmIdValue);
    return !current || current.phase === 'completed' || (current.coordinatorSeenSeq ?? 0) >= seq;
  };
  if (seen()) return null;
  return { ...event, consume: () => service.markCoordinatorSeen(swarmIdValue, seq), stale: seen };
}

const COORDINATOR_KEY_PREFIX = 'swarm-coordinator:';

/** The wake-queue key of a plain conversation that coordinates a Swarm (one queue per conversation). */
export function swarmCoordinatorWakeKey(sessionId: string): string {
  return `${COORDINATOR_KEY_PREFIX}${sessionId}`;
}

export interface SwarmCoordinatorWakesDeps {
  service: SwarmService;
  /** The app-wide system wake queue (shared with Workstream Orchestrators). */
  queue: SystemWakeQueue;
  /** Whether the bound conversation can take a system turn right now. */
  isIdle: (sessionId: string) => boolean;
  wake: (sessionId: string, prompt: string) => Promise<WakeDeliveryResult>;
  /** Swarms whose coordinator is woken elsewhere (nested in a Workstream): skipped here. */
  isNested?: (swarmId: string) => boolean;
  /** The bound conversation's generation, recorded with each persisted delivery. */
  generation?: (sessionId: string) => string | null;
}

/**
 * Wakes the person's coordinator conversation when the board mentions @coordinator, through the
 * shared system wake queue (U3): posts gather for the 2-second window into one system turn, a busy
 * conversation gets them once it is idle, and nothing is resent once it was handed over (I4).
 */
export class SwarmCoordinatorWakes {
  private readonly release: () => void;
  private readonly keys = new Set<string>();
  /** The conversation each Swarm's queued wakes were addressed to. */
  private readonly bound = new Map<string, string>();

  constructor(private readonly deps: SwarmCoordinatorWakesDeps) {
    this.release = deps.queue.addResolver((key) => this.target(key));
  }

  private target(key: string): WakeTarget | null {
    if (!key.startsWith(COORDINATOR_KEY_PREFIX)) return null;
    const sessionId = key.slice(COORDINATOR_KEY_PREFIX.length);
    const bound = this.deps.service.store.listSessions().find((s) => s.coordinatorSessionId === sessionId);
    return {
      scope: 'Swarm',
      title: bound?.title ?? 'Swarm',
      isSuspended: () => false,
      isBusy: () => !this.deps.isIdle(sessionId),
      deliver: (prompt) => this.deps.wake(sessionId, prompt),
      generation: () => this.deps.generation?.(sessionId) ?? null,
      // No overflow storage: posts are clipped above, and a batch keeps the pre-U3 (unbounded) size.
      maxEventBytes: MAX_WAKE_POST_CHARS * 4,
      maxBatchBytes: 1024 * 1024,
    };
  }

  /**
   * A Swarm change: queue the new `@coordinator` posts for the bound conversation. When the Swarm was
   * removed, unbound or rebound, the old conversation's queue is dropped unless it still coordinates
   * another Swarm.
   */
  notify(swarmIdValue: string): void {
    const session = this.deps.service.store.getSession(swarmIdValue);
    const sessionId = session?.coordinatorSessionId ?? null;
    const previous = this.bound.get(swarmIdValue);
    if (previous && previous !== sessionId) {
      this.bound.delete(swarmIdValue);
      const stillCoordinating = this.deps.service.store.listSessions().some((s) => s.coordinatorSessionId === previous);
      if (!stillCoordinating) {
        const oldKey = swarmCoordinatorWakeKey(previous);
        this.deps.queue.forget(oldKey, 'coordinator_rebound');
        this.keys.delete(oldKey);
      }
    }
    if (!session || !sessionId || this.deps.isNested?.(session.id)) return;
    this.bound.set(swarmIdValue, sessionId);
    const key = swarmCoordinatorWakeKey(sessionId);
    this.keys.add(key);
    for (const event of coordinatorWakeEvents(this.deps.service, session)) this.deps.queue.enqueue(key, event);
  }

  /** The conversation `sessionId` became idle: deliver whatever is waiting for it. */
  sessionIdle(sessionId: string): void {
    for (const session of this.deps.service.store.listSessions()) {
      if (session.coordinatorSessionId === sessionId) this.notify(session.id);
    }
    this.deps.queue.notifySessionIdle(swarmCoordinatorWakeKey(sessionId));
  }

  dispose(): void {
    this.release();
    for (const key of this.keys) this.deps.queue.forget(key);
    this.keys.clear();
  }
}
