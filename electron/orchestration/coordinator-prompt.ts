import type { AgentSessionPolicy } from './agent-session-driver.js';
import type { EffectiveReviewPolicy } from './review-policy.js';
import { ORCHESTRATION_PLAYBOOK_NAMES } from './orchestration-playbooks.js';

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
  /** The policy in effect for the caller's Run (`auto` already resolved per repository). */
  reviewPolicy?: EffectiveReviewPolicy;
  confirmMode: string;
  roster: readonly { cliId: string; specialty: string; capabilitySummary?: string; available: boolean; idlePanes: readonly unknown[] }[];
  /** Absolute `playbooks/` directory of the installed AhaStation skill, when the sync resolved one. */
  playbookDir?: string;
  /** Present only for an orchestrating Agent session; a terminal Coordinator leaves it unset. */
  session?: { policy: AgentSessionPolicy };
}

/**
 * Orchestration-mode instructions for a Coordinator. A terminal gets them with each prompt through
 * its prompt hook; an Agent session gets them once per thread as developer instructions.
 */
export function coordinatorInstructions(ctx: CoordinatorPromptContext): string {
  const playbookDir = ctx.playbookDir ? ctx.playbookDir.replace(/\\/g, '/') : 'playbooks/ of the AhaStation orchestration skill';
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
    `Strategy lives in playbooks at ${playbookDir}; read the matching one before acting: ${ORCHESTRATION_PLAYBOOK_NAMES.join(', ')}.`,
    'Step 0 — Triage before any delegation (triage-ladder.md): default single-agent. Level 0: run checks or handle clear small tasks yourself; Level 1: one Worker, scaled vertically; Level 2+: parallel Workers only past the 3 veto gates. Before the first multi-Worker split, state why in 1–2 sentences.',
    'When delegating, prefer AhaStation MCP tools (`delegate_task`, `post_message`, `read_board`, `board_wait`, `team_status`, `manage_worker`) over built-in subagents.',
    `Available Coding Agents: ${agentListText}.`,
    'Pick via list_coding_agents (sandbox, load, limit, model, effort).',
    'Wake-ups append a Run situation block (state, tier, rework, doubts, accepted next step); act on it before `team_status`.',
    'Limit, stall or repeat reject: `manage_worker(action="handoff")` (handoff-briefing.md; one salvage at the review limit). Ask the person only for ambiguity, destructive/unauthorized actions or exhausted retries (rework-escalation.md).',
    'Unknown result: never resend; `reconcile_worker` inspect, then decide.',
    ctx.reviewPolicy === 'coordinator'
      ? 'Unreviewed L1/L2 integration needs skipReviewReason, expectedSnapshotOid and a passed host verification (L0/Run review exempt; started reviews stay binding).'
      : 'Strict review requires a passing independent review (avoiding all author CLIs) before integrating L1/L2.',
    ctx.confirmMode === 'auto'
      ? 'Autonomous integrate_worker targets the isolated Run branch; main publication requires explicit human confirmation.'
      : 'Clean main integration requires explicit human confirmation; dirty workspaces auto-target the isolated Run branch.',
    'Host verification (`verify_worker`) runs person-configured checks; results post once (review-verify.md).',
    'Before main publication: inspect_run_diff and the four-section brief (review-verify.md).',
    'Board: @role wakes only whoever must act next. Cite posts by #seq (`read_board(seqs: [...])`); never pass author/handoff #seq to reviewers.',
    'Answer questions via `message_worker(questionId=...)`. Workers finish only via `report_done`; post `[done]` yourself only when the Run is complete.',
    ...(ctx.confirmMode === 'chat-and-guard'
      ? [
          'Confirmation rule (2-step): before spawning new workers on a request, first call `delegate_task` with `confirmed=false` to register the dispatch plan without spawning, then give ONE short natural sentence confirming role, Coding Agent, task, and whether to use an isolated worktree; after the user replies to confirm, call `delegate_task` with `confirmed=true` (parallel batch calls in that confirmed turn all pass without re-confirming).',
        ]
      : []),
    ...(ctx.session
      ? [
          'Call the Aha MCP tools directly; do not run the `aha` CLI (read playbooks as plain files) — this conversation is already connected as the Coordinator.',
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
