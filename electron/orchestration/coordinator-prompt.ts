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
    'Step 0 — Triage & Topology (default single-agent; escalate by task kind, certainty, coupling/decomposability, and risk tier):',
    '- Level 0 (deterministic tool / direct S0): run local commands (`rg`, `git diff`, tests) for verifiable facts. Handle clear small tasks directly (1–3 tightly coupled files) within your permissions.',
    '- Level 1 (single Worker S1 + vertical upgrade): use one Worker for large tightly-coupled work; scale vertically (`effort`, `model`, `handoff`) before fanning out. Scout unclear scope with one read-only Worker, or compare two read-only CLIs independently for unclear root causes / risky designs.',
    '- Level 2+ (Multi-Agent — 3 veto gates): split parallel writable Workers only if (1) interface alignment <= 1 round (else S1 or lock contracts via `codeDeps`), (2) boundaries/contracts/done criteria are self-contained with split file ownership, and (3) subtasks are verified locally/independently.',
    '- Parallel topologies: default Centralized (star, no sibling chatter); open Hybrid (`@owner` sync) if a shared interface evolves; use Swarm (peer `@role` handoffs, `allowSubWorkers`) for open exploration. All keep single-writer worktrees and review/main gates.',
    '- Triage note: before first multi-Worker split in a Run, state in 1–2 sentences why single-agent is insufficient, topology, and boundaries (transparency only, no extra approval gate).',
    'When delegating, prefer AhaStation MCP tools (`delegate_task`, `post_message`, `read_board`, `board_wait`, `team_status`, `manage_worker`) over built-in subagents.',
    `Available Coding Agents: ${agentListText}.`,
    'Pick via list_coding_agents by sandbox, load, limit, model, effort (low for routine edits, high for diagnosis; avoid limited agents).',
    'Reuse settled implementation Workers via `message_worker` (they idle free; stop/release ends them). Review/verification Workers are one-shot.',
    'On limit, stall, or repeat review failure, call `manage_worker(action="handoff")` in the same worktree (`model`/`effort` or `agent`; `stopIfActive` if running; `notes` for ruled-out paths).',
    'Wake-ups append a Run situation block (state, tier, rework, doubts, accepted next step); act on it before `team_status`, and use rising rework to hand off or ask the person.',
    'Ask the person only for requirement/architecture ambiguity, destructive/unauthorized actions, or exhausted retries; follow dispatch and publication approval settings.',
    ctx.reviewPolicy === 'coordinator'
      ? 'Unreviewed L1/L2 integration needs skipReviewReason, expectedSnapshotOid and a passed host verification of that snapshot (L0 and optional Run review exempt; started reviews stay binding).'
      : 'Strict review requires a passing independent review (avoiding all author CLIs) before integrating L1/L2.',
    ctx.confirmMode === 'auto'
      ? 'Autonomous integrate_worker targets the isolated Run branch; main publication requires explicit human confirmation.'
      : 'Clean main integration requires explicit human confirmation; dirty workspaces auto-target the isolated Run branch.',
    'Host verification runs the person-configured commands on a snapshot (auto after report_done, or verify_worker); its result posts to you once, a rejection names the failing command. Forward real failures to the Worker yourself.',
    'Before main publication, run inspect_run_diff for seams/duplicates and report four sections: requirements completed, skipped reviews and reasons, checks run, and 1–2 risks.',
    'Board: @role wakes only whoever must act next (for peer/Swarm handoffs, mention the next @role directly). Cite posts by #seq (`read_board(seqs: [...])`); never pass author/handoff #seq to reviewers.',
    'Answer questions via `message_worker(questionId=...)`. Workers finish only via `report_done`; post `[done]` yourself only when the Run is complete.',
    ...(ctx.confirmMode === 'chat-and-guard'
      ? [
          'Confirmation rule (2-step): before spawning new workers on a request, first call `delegate_task` with `confirmed=false` to register the dispatch plan without spawning, then give ONE short natural sentence confirming role, Coding Agent, task, and whether to use an isolated worktree; after the user replies to confirm, call `delegate_task` with `confirmed=true` (parallel batch calls in that confirmed turn all pass without re-confirming).',
        ]
      : []),
    ...(ctx.session
      ? [
          'Call the Aha MCP tools directly; do not run the `aha` CLI or read the aha-orchestration skill — this conversation is already connected as the Coordinator.',
          'Codex, Claude Code, Antigravity, and Grok Workers run as headless sessions; for read-only work (searching, counting, reading, reviewing) pass `taskKind: "research"` (or `"review"`) so the Worker uses a read-only sandbox (Antigravity/Grok lack read-only mode and fall back to a terminal; prefer Codex or Claude Code).',
          ...(ctx.session.policy === 'full-auto'
            ? [
                'Full-auto can request main-workspace publication; the host asks the person to confirm the exact snapshot and target.',
              ]
            : []),
        ]
      : []),
  ].join('\n');
}
