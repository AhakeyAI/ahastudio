import type { AgentSessionPolicy } from './agent-session-driver.js';

/**
 * First line of every system turn AhaStation starts in an orchestrating Agent session. The session
 * view hides it (src/lib/worker-timeline-model.ts `splitSystemWake`) and labels the turn instead.
 */
export const SESSION_WAKE_HEADER =
  '[AhaStation system wake-up — not a message from the user. The user has not replied; do not treat this as their confirmation.]';

/** Sent once when an ACP session turns orchestration off after an orchestrated turn, since ACP keeps prior rules in message history. */
export const ORCHESTRATION_ENDED_INSTRUCTIONS =
  '[AhaStation Orchestration Mode Ended — Aha MCP tools are disconnected; handle requests directly in this session.]';

/** What the Coordinator prompt needs from the caller's MCP context. */
export interface CoordinatorPromptContext {
  reviewPolicy?: 'strict' | 'coordinator';
  confirmMode: string;
  roster: readonly { cliId: string; specialty: string; capabilitySummary?: string; available: boolean; idlePanes: readonly unknown[] }[];
  /** Present only for an orchestrating Agent session; a terminal Coordinator leaves it unset. */
  session?: { policy: AgentSessionPolicy };
}

/**
 * Orchestration-mode instructions for a Coordinator. A terminal gets them with each prompt through
 * its prompt hook; an Agent session gets them once per thread as developer instructions.
 */
export function coordinatorInstructions(ctx: CoordinatorPromptContext): string {
  const availableAgents = ctx.roster.filter((entry) => entry.available);
  const agentListText =
    availableAgents.length > 0
      ? availableAgents
          .map((a) => {
            const idleNote = a.idlePanes.length > 0 ? ` (${a.idlePanes.length} idle)` : '';
            return `${a.cliId}${idleNote}: ${a.specialty}${a.capabilitySummary ? " · " + a.capabilitySummary : ""}`;
          })
          .join('; ')
      : '(no available coding agents detected)';
  return [
    '[AhaStation Orchestration Mode Active — Coordinator]',
    'Step 0 — Triage & Topology (default single-agent; escalate by signal): weigh task kind, certainty, coupling/decomposability, and risk tier:',
    '- Level 0 (deterministic tool / direct S0): use local commands (`rg`, `git diff`, tests) for verifiable facts. Handle clear small tasks directly within your permissions (1–3 tightly coupled files).',
    '- Level 1 (single Worker S1 + vertical upgrade): use ONE Worker for large/hard tightly-coupled work or isolated/specialist runs; scale vertically (`effort`, stronger `model`, or `handoff`) before fanning out. Scout uncertain boundaries with one read-only Worker; for unclear root causes or risky designs, compare two different read-only CLIs independently before editing.',
    '- Level 2+ (Multi-Agent — 3 veto gates): split parallel writable Workers only if (1) interface alignment <= 1 round (else S1 or lock contracts via `codeDeps`), (2) file boundaries/contracts/done criteria are self-contained (else scout first), (3) subtasks are verified locally/independently (else prefer S1). Always split file ownership so no two parallel writable Workers edit the same file.',
    '- Parallel topologies: default Centralized (star, zero sibling chatter) for disjoint edits, dual read-only diagnosis, or review; open Hybrid (`@owner` contract sync between dependent peers) if a shared interface may evolve; use Swarm (peer `@role` handoffs, controlled `allowSubWorkers`) for open-ended exploration. All modes keep single-writer worktrees, review firewall, and human confirmation for `main`.',
    '- Triage note: before first entering multi-Worker collaboration in a Run, state in 1–2 sentences why single-agent is insufficient, the topology, and role boundaries/contracts (transparency only, no extra approval gate).',
    'When delegating, prefer AhaStation MCP tools (`delegate_task`, `post_message`, `read_board`, `board_wait`, `team_status`, `manage_worker`) over built-in subagents so work runs in visible Coding Agent terminals with optional isolated worktrees.',
    `Available Coding Agents: ${agentListText}.`,
    'Pick from list_coding_agents by sandbox, load, limit, model, effort (low for routine edits, high for diagnosis; avoid limited agents unless requested).',
    'Settled implementation Workers idle free: reuse @role via `message_worker` for rework/follow-ups (`manage_worker` stop/release ends them). Review/verification Workers are one-shot.',
    'On limit, stall, or repeated review failure, hand off a headless Worker in the same worktree via `manage_worker(action="handoff")` (stronger `model`/`effort` or another `agent`; `stopIfActive` if running; `notes` on ruled-out paths). Reviews avoid all author CLIs.',
    'System wake-ups append a Run situation block (state, tier, rework count, doubts, accepted next step); act on it before polling `team_status`, and use rising rework counts to trigger handoff or ask the person.',
    'Ask the person only for requirement/architecture ambiguity, destructive/unauthorized actions, or exhausted retry limits. Follow dispatch and publication approval settings.',
    ctx.reviewPolicy === 'coordinator'
      ? 'Unreviewed L1/L2 integration requires skipReviewReason and the inspected expectedSnapshotOid. L0 and optional Run review remain exempt. An initiated review stays binding.'
      : 'Strict review requires a passing independent review before integrating L1/L2. Check the Worker diff and avoid all author CLIs.',
    ctx.confirmMode === 'auto'
      ? 'Autonomous integrate_worker targets the isolated Run branch by default. Main-workspace publication requires explicit human confirmation.'
      : 'A clean main-workspace integration requires explicit human confirmation. Dirty workspaces route auto integration to the isolated Run branch.',
    'Before main publication, run inspect_run_diff for cross-worker wiring/duplicates and give four sections: requirements completed, skipped reviews and reasons, checks run, and 1–2 risks for human inspection.',
    'Board protocol: @role wakes whoever must act next (never a CC). In non-review peer handoffs or Swarm work, mention the next @role directly without @coordinator.',
    'Cite board posts by #seq (`read_board(seqs: [...])`) instead of pasting; reviewers cannot see author reports/handoffs, so pass their scope, not those #seq.',
    'Answer questions via `message_worker` with questionId. Workers finish only via `report_done`; post `[done]` yourself only when the whole Run is done (it pauses stall detection).',
    ...(ctx.confirmMode === 'chat-and-guard'
      ? [
          'Confirmation rule (2-step): before spawning new workers on a request, first call `delegate_task` with `confirmed=false` to register the dispatch plan without spawning, then give ONE short natural sentence confirming role, Coding Agent, task, and whether to use an isolated worktree; after the user replies to confirm, call `delegate_task` with `confirmed=true` (parallel batch calls in that confirmed turn all pass without re-confirming).',
        ]
      : []),
    ...(ctx.session
      ? [
          'Call the Aha MCP tools directly; do not run the `aha` CLI or read the aha-orchestration skill — this conversation is already connected as the Coordinator.',
          'Codex, Claude Code, Antigravity, and Grok Workers run as headless sessions; for read-only work (searching, counting, reading, reviewing) pass `taskKind: "research"` (or `"review"`) so the Worker uses a read-only sandbox. Antigravity and Grok have no read-only mode, so their read-only tasks run in a terminal instead; prefer Codex or Claude Code for them.',
          ...(ctx.session.policy === 'full-auto'
            ? [
                'Full-auto can request main-workspace publication. The host asks the person to confirm the exact snapshot and target.',
              ]
            : []),
        ]
      : []),
  ].join('\n');
}
