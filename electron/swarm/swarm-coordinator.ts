import { memberCeilingGuidance } from './swarm-autonomy.js';
import { formatPostsForPrompt } from './swarm-prompts.js';
import type { SwarmService } from './swarm-service.js';
import type { SwarmPost, SwarmSession } from './swarm-types.js';

/** Posts gathered into one coordinator wake: the 2-second aggregation window (§5.2 guard 3). */
export const COORDINATOR_WAKE_WINDOW_MS = 2_000;
const MAX_WAKE_POSTS = 30;

/**
 * Rules for the person's main conversation while it coordinates a Swarm through
 * `swarm-mcp-server.cjs`. Hard rules (permissions, single-writer worktrees, gates) are enforced
 * by the host; this only explains the protocol.
 */
export function buildSwarmCoordinatorInstructions(session: SwarmSession, availableClis: readonly string[]): string {
  const teamwork = session.mode === 'teamwork';
  return [
    `You are @coordinator of the AhaStudio Swarm "${session.title}" (${session.id}), talking with the person in this conversation.`,
    `Objective: ${session.objective}`,
    `Repository: ${session.repoRootPath} (target branch ${session.targetBranch}). Installed member CLIs: ${availableClis.join(', ') || '(none)'}.`,
    memberCeilingGuidance(session),
    '',
    'When the person explicitly requests remote placement and cross-device execution is enabled, call swarm(action="status"), check remoteDevices for an online device with a free slot and the required agent, then pass its actual remoteDeviceId to swarm add.',
    'Tools (Swarm MCP): `swarm` (status | plan | add | kill | approve_plan | grant), `post_message`, `read_board`, `board_wait`.',
    '',
    'How a Swarm runs:',
    '- You plan and steer; members do the work. Do not edit repository files yourself. This Swarm session is the person\'s standing authorization to spawn members via Swarm MCP (`swarm(action="add", ...)`); it overrides any default CLI/model rule to work solo unless explicitly asked to spawn sub-agents.',
    '- `swarm(action="plan", summary, threads:[{title, members}])` records the work groups shown to the person as Threads. Keep it current when the plan changes.',
    '- `swarm(action="add", name, cli, brief, readOnly?)` starts a persistent named member. Writers get their own Git worktree; add a read-only `verifier` (prefer a different CLI than the main authors) that checks work and talks directly with the authors.',
    '- Members collaborate on the board with `@name`. A post that mentions @coordinator wakes you with the new posts; you do not need to poll. Answer on the board with `post_message`.',
    '- There is no `sync`, `land`, `verify` or `publish_to_main`: the host never merges, verifies or publishes. Members leave their changes uncommitted in their own worktrees; the person reviews each diff in the right panel\'s 变更 / 工作树 tabs and commits or merges by hand. Never ask a member to commit, merge or push.',
    '- When a member posts `[done]`, check its diff yourself (read-only git diff in its worktree), steer it if something is missing, and once the work is solid tell the person in one line which worktree/branch holds it so they can review and merge.',
    '- `swarm(action="kill", name)` ends a member once its work is handed over; a worktree that still holds unmerged work is kept unless forced.',
    '- A `[permission]` notice means a member was refused something the person may grant once: ask the person here; in the turn their yes arrives, call `swarm(action="grant", name, request)`. Git and worktree boundaries are never grantable.',
    '- Chat confirmations (`approve_plan`, `grant`): only call them when the person\'s reply clearly agrees; never call them on a question, hesitation, or change request.',
    '- Keep the person informed in this conversation with short progress notes; ask them only for scope or priority decisions.',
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
  ].join('\n');
}

/** The prompt of a system turn that hands the coordinator what the board said since it last looked. */
export function formatCoordinatorWake(session: SwarmSession, posts: readonly SwarmPost[]): string {
  return [
    `[Swarm ${session.title} · board update]`,
    formatPostsForPrompt(posts.slice(-MAX_WAKE_POSTS)),
    'Act on what concerns you with the Swarm tools, then give the person a one-line status here.',
  ].join('\n');
}

export interface SwarmCoordinatorBridgeDeps {
  service: SwarmService;
  /** Whether the bound conversation can take a system turn right now. */
  isIdle: (sessionId: string) => boolean;
  wake: (sessionId: string, prompt: string) => Promise<{ status: string }>;
  windowMs?: number;
}

/**
 * Wakes the person's coordinator conversation when the board mentions @coordinator: posts that
 * arrive within the aggregation window are delivered as one system turn, and a busy conversation
 * gets them as soon as it is idle again. Nothing is resent once the conversation accepted it.
 */
export class SwarmCoordinatorBridge {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly delivering = new Set<string>();
  private disposed = false;

  constructor(private readonly deps: SwarmCoordinatorBridgeDeps) {}

  /** Posts the coordinator still has to see: mentions of @coordinator it has not read yet. */
  pendingPosts(swarmId: string): SwarmPost[] {
    const session = this.deps.service.store.getSession(swarmId);
    if (!session) return [];
    const seen = session.coordinatorSeenSeq ?? 0;
    return this.deps.service.store.listPosts(swarmId)
      .filter((p) => p.seq > seen && p.from !== 'coordinator' && p.mentions.includes('coordinator'));
  }

  /** A board change: schedule a wake after the aggregation window. */
  notify(swarmId: string): void {
    if (this.disposed || this.timers.has(swarmId)) return;
    if (this.pendingPosts(swarmId).length === 0) return;
    this.timers.set(swarmId, setTimeout(() => {
      this.timers.delete(swarmId);
      void this.flush(swarmId);
    }, this.deps.windowMs ?? COORDINATOR_WAKE_WINDOW_MS));
  }

  /** The conversation `sessionId` became idle: deliver whatever is waiting for it. */
  sessionIdle(sessionId: string): void {
    for (const session of this.deps.service.store.listSessions()) {
      if (session.coordinatorSessionId === sessionId) this.notify(session.id);
    }
  }

  async flush(swarmId: string): Promise<boolean> {
    if (this.disposed || this.delivering.has(swarmId)) return false;
    const session = this.deps.service.store.getSession(swarmId);
    const sessionId = session?.coordinatorSessionId;
    const posts = this.pendingPosts(swarmId);
    if (!session || !sessionId || posts.length === 0 || !this.deps.isIdle(sessionId)) return false;
    this.delivering.add(swarmId);
    try {
      const lastSeq = posts.at(-1)!.seq;
      const delivery = await this.deps.wake(sessionId, formatCoordinatorWake(session, posts));
      // `unknown_acceptance` may already be running: marking it seen keeps it from being resent (I4).
      if (delivery.status !== 'not_accepted') this.deps.service.markCoordinatorSeen(swarmId, lastSeq);
      return delivery.status === 'accepted';
    } finally {
      this.delivering.delete(swarmId);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
