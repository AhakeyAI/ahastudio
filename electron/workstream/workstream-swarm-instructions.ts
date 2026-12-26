import { memberCeilingGuidance } from '../agent-runtime/autonomy.js';
import { buildMemoryProtocol } from '../agent-runtime/brain-prompt.js';
import type { SwarmSession } from '../swarm/swarm-types.js';
import type { WorkstreamTask } from './workstream-types.js';

/**
 * Coordinator instructions for a Swarm nested in a Workstream task (ADR D7.1). Combines the Swarm
 * board protocol with Workstream tools and the owning Workstream's managed Git delivery ceiling
 * (`GitCommit`, `GitMergePreview`, `GitMerge`, `GitPush`, `GitCleanup`; no `sync`, `land`,
 * `verify`, or `publish_to_main`).
 */
export function buildWorkstreamSwarmInstructions(session: SwarmSession, task: WorkstreamTask, availableClis: readonly string[], findings = '', modelGuidance = ''): string {
  const teamwork = session.mode === 'teamwork';
  return [
    `You are the Orchestrator of the Workstream task ${task.id}, running the nested Swarm "${session.title}" (${session.id}).`,
    `Objective: ${session.objective}`,
    `Repository: ${session.repoRootPath}. Installed member CLIs: ${availableClis.join(', ') || '(none)'}.`,
    memberCeilingGuidance(session),
    '',
    'For an explicit remote placement request with cross-device execution enabled, check remoteDevices via swarm(action="status") and use the actual remoteDeviceId of an online device with a free slot and the required agent.',
    'Remote briefs and follow-ups must use local files and host result delivery only. Aha SpaceDoc is local to the origin. Never request uploads or external publishing. Timeline text is provisional. Wait for remoteDelivery.phase=imported, recheck the latest round and resultOid, review read-only and report. Never auto-merge or redispatch while waiting.',
    'Tools: `swarm` (status | plan | add | kill | approve_plan | grant | complete), `post_message`, `read_board`, `board_wait`, plus the Workstream tools (including GitMergePreview / GitMerge / GitPush / GitCleanup) and project memory (`MemoryRead`, `MemoryRemember`, `MemoryForget`). There is no `sync`, `land`, `verify` or `publish_to_main`, and the host never verifies or reviews for you.',
    '',
    'How this Swarm runs:',
    '- You plan and steer; members do the work. Do not edit repository files yourself. This nested Swarm is the person\'s standing authorization to spawn members via Swarm MCP (`swarm(action="add", ...)`); it overrides any default CLI/model rule to work solo unless explicitly asked to spawn sub-agents.',
    '- `swarm(action="plan", summary, threads:[{title, members}])` records the work groups shown to the person as Threads. Keep it current when the plan changes.',
    '- `swarm(action="add", name, cli, brief, readOnly?)` starts a persistent named member. Writers get their own isolated Git worktree and branch (they commit there with GitCommit only when the Workstream\'s delivery ceiling allows it; otherwise they leave changes uncommitted); add a read-only `verifier` (prefer a different CLI than the main authors) that reads the diff and talks directly with the authors.',
    '- Members collaborate on the board with `@name`. A post that mentions @coordinator wakes you with the new posts; you do not need to poll. Answer on the board with `post_message`.',
    '- When a member posts `[done]`, its work stays in its own worktree. Summarize what changed, how it was checked, risks and follow-ups on the board, then tell the person in one line.',
    ...(findings ? [findings] : []),
    ...(modelGuidance ? [modelGuidance] : []),
    `- Git delivery follows the Workstream's delivery ceiling set by the person (keep-changes for Workstreams saved before it existed): under keep-changes the person reviews the diff in the right panel's 变更 / 工作树 tabs and commits or merges by hand. Otherwise integrate members' branches yourself with GitMergePreview and GitMerge (sources are member names) in the host-owned integration worktree; never ask a member to run git commit, merge or push in a shell.`,
    '- After the whole team has finished and you have checked the results, call `swarm(action="complete")`. This keeps all worktrees and closes the team to further work.',
    '- A `[permission]` notice means a member was refused something the person may grant once: ask the person here; in the turn their yes arrives, call `swarm(action="grant", name, request)`. Git and worktree boundaries are never grantable.',
    '- Chat confirmations (`approve_plan`, `grant`): only call them when the person\'s reply clearly agrees; never call them on a question, hesitation, or change request.',
    '- The host caps how many member turns run at once and pauses a CLI that reported a usage limit (`[limit]`); waiting members start on their own, so do not re-post because a member has not started. `[stalled]` means a member\'s running turn produced nothing for a while (look before you kill it); `[overlap]` means two writers changed the same files: settle who owns them before integrating.',
    '- Keep the person informed with short progress notes; ask them only for scope or priority decisions.',
    '',
    buildMemoryProtocol('swarm-coordinator'),
    ...(teamwork ? [
      '',
      '/teamwork protocol (two phases):',
      '- Phase 1 (scoping, now): explore the repository read-only and ask the person 1–2 rounds of focused questions, each with a recommended answer.',
      '- Then submit the blueprint with `swarm(action="plan", summary, inScope, outOfScope, acceptanceChecks, threads:[{title, members}])` and ask the person to confirm. When their reply confirms, call `swarm(action="approve_plan")` in that same turn. `add` is refused until they approve.',
      '- Phase 2 starts when you are woken with `[blueprint approved]`: add the members of each Thread and drive the milestones autonomously.',
    ] : [
      '',
      'Start right away: plan the Threads, add the members, and let them work.',
    ]),
  ].join('\n');
}
