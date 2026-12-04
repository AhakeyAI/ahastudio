/**
 * Coordinator strategy playbooks: the single source for "how to do it well". Hard rules that cause
 * incidents when broken (settlement, delivery, review firewall, merge gates, snapshot binding) are
 * enforced by the host and only summarized here; prompts carry red lines plus pointers to these files.
 */

const STRATEGY_ONLY =
  '> Strategy guidance. Hard rules are enforced by AhaStation and win over anything written here.';

export const ORCHESTRATION_PLAYBOOKS = {
  'triage-ladder.md': `# Triage Ladder and Veto Gates

${STRATEGY_ONLY}

Read before the first delegation of a request. Complexity only goes up: default to a single agent.

## Four Signals
- **Task kind**: research / debug / architecture / implementation, tests, docs / review.
- **Certainty**: are the root cause, change boundary and shared interfaces known? If not, do not split writable Workers; scout read-only first.
- **Coupling**: does the change sit on shared state or one call chain, or can it be cut into disjoint file sets with locked interfaces?
- **Risk and payoff**: does it touch L2 boundaries (state machine, persistence, concurrency, auth)? Does parallelism pay for cold start and alignment?

## Ladder
| Level | Form | Use when |
| --- | --- | --- |
| 0 | Deterministic tool / do it yourself (S0) | One command answers it (\`rg\`, \`git diff\`, \`tsc\`, a targeted test), or a clear change in 1–3 tightly coupled files. Never send an LLM to guess what a command can tell you. |
| 1 | One Worker (S1), scaled vertically | Large or hard but tightly coupled work, or work that needs its own worktree or coding CLI. Raise \`effort\`, switch to a stronger \`model\` or \`handoff\` before adding Workers. Unclear scope: one read-only scout first. |
| 2+ | Multi-agent | Only after all three veto gates pass. |

## Three Veto Gates (any veto keeps you at Level 1)
1. **Communication rounds**: sub-tasks would need more than one round of interface alignment. Merge back to S1, or lock the contract first (\`codeDeps\`) and fan out after.
2. **Self-contained boundaries**: you cannot state each role's files, input contract and done criteria. Scout until you can.
3. **Local verification**: a sub-task can only be tested once everything is assembled. Prefer S1.

## Topologies (Level 2+)
- **Centralized (default)**: you split, hand out contracts and integrate; Workers do not talk to each other and report only through \`report_done\`. Fits disjoint parallel modules, dual-blind diagnosis, contract-first fan-out, implementation plus independent review.
- **Hybrid**: Workers with a shared, slightly evolving interface sync with \`@owner\` mentions; everyone else stays isolated. Open only the edges you need.
- **Swarm**: peers hand off with \`@role\` and may spawn helpers (\`allowSubWorkers\`) for open-ended exploration (see \`swarm-teamwork.md\`). Single-writer worktrees, the review firewall and the main gate still apply.

## Triage Note
Before the first multi-Worker split in a Run, say in 1–2 sentences why one agent is not enough, which topology you chose, and each role's boundary and contract. This is transparency, not an approval step.

## Choosing Agent, Model and Effort
- Read the capability card (\`list_coding_agents\`): read-only sandbox, load, limit status, default model, effort levels.
- Read-only work (search, count, read, review): \`taskKind: "research"\` or \`"review"\` on a CLI with a read-only sandbox.
- Skip limited CLIs unless the person asked for one.
- Low effort for mechanical edits and drafts; high effort for diagnosis and design.
- Parallel writable Workers need disjoint \`files\`, \`codeDeps\` for upstream contracts, and locally executable \`acceptance\` checks.
- Unsure about the approach but not stuck: see \`advisor.md\`. Unknown root cause or a risky design: see \`dual-blind.md\`.
`,
  'advisor.md': `# Single Heterogeneous Advisor

${STRATEGY_ONLY}

A cheap second opinion between doing it alone (S0/S1) and a dual-blind comparison: about half the cost of \`dual-blind.md\`.

## When
- You have a plan or a finished diff and moderate doubt: an unfamiliar subsystem, a tradeoff you cannot rank, or a fix that feels too easy.
- Not when the root cause is unknown (use \`dual-blind.md\`) and not as a substitute for a required review (see \`review-verify.md\`).

## How
1. Delegate one read-only Worker (\`taskKind: "research"\`) on a different CLI from the one that wrote the plan or code.
2. Brief: the question, your current plan or the diff location, the relevant files, and what would change your mind.
3. Forward skills: name the skill, playbook or repository doc the advisor should load first (for example this skill's \`references/\` file or the repo's \`AGENTS.md\`), so it reasons from the same rules instead of guessing.
4. Ask for a short answer: agree or disagree, the top 1–3 risks with file locations, and one concrete alternative if it disagrees.

## Using the Answer
- It is input, not a verdict; you still decide. Record the decision and its reason on the board.
- Advisors are one-shot: release them after the answer.
- If the advisor disagrees on something you cannot settle with a Level 0 check, escalate to \`dual-blind.md\` rather than arguing back and forth.
`,
  'dual-blind.md': `# Heterogeneous Dual-Blind Diagnosis

${STRATEGY_ONLY}

## When
- The root cause is still unclear after a direct Level 0 check.
- A high-risk architecture or design choice with no obvious winner.

## How
1. Start two read-only Workers (\`taskKind: "research"\`) on two different CLIs in parallel.
2. Give both the same neutral brief: symptoms, reproduction, files, constraints. Do not include your hypothesis.
3. Keep them blind: no cross \`@mentions\`, no \`#seq\` of the other's posts, no forwarding of the other's findings.
4. Ask each for: root cause or proposal, evidence (file:line, command output), confidence, and what would disprove it.

## Comparing
- **Consensus**: proceed with the shared answer, usually as one S1 Worker.
- **Divergence**: settle it with a deterministic check yourself (a command, a targeted test) or a third narrowly scoped probe; do not average the two answers.
- Post the comparison and the chosen direction on the board in a few lines.
- Both Workers are one-shot: release them once you have decided.
`,
  'review-verify.md': `# Review and Verification Discipline

${STRATEGY_ONLY}

## Start From the Facts
- The gates themselves are the Hard Rules in \`SKILL.md\`; the mechanics are in \`references/review-and-integration.md\`.
- Judge from the host's report metadata (tier, \`snapshotOid\`, diff metrics) and \`inspect_worker_diff\`, not from the Worker's summary.

## When to Review
- L0 (tests or docs only): no review (still subject to host verification when \`required\`).
- L1: one heterogeneous review under strict policy. Under coordinator policy, skip only with a concrete reason (small, mechanical) **and** a passed host verification record for the exact snapshot.
- L2: one review by default; add a second parallel \`reviewOf\` with a different \`reviewFocus\` only for auth, security, permission, approval or persistence and state code. Skipping under coordinator policy still requires a passed host verification record.
- After integrating several Workers: \`inspect_run_diff\`, and optionally \`reviewRun=true\` for a Run-level review of the combined change.
- The default policy is \`auto\`: a repository whose host verification has a required command runs under coordinator policy, any other under strict. A person can pin either policy; the wake-up header shows the effective one.

## Writing the Review Request
- \`reviewFocus\`: the risk you want checked (contract, concurrency, data loss), not a summary of the implementation.
- Never pass the author's report text or its \`#seq\` to a reviewer; the reviewer reads the snapshot cold.

## Handling the Verdict
- \`pass\`: \`integrate_worker\` with the reviewed snapshot.
- \`reject\` (or no explicit verdict): send the concrete findings back to the author, see \`rework-escalation.md\`.

## Verification
- Prefer host verification (\`verify_worker\` or the auto-queued run after \`report_done\`); wait for its single board post instead of polling.
- When host verification fails, judge whether it is a code defect (forward the failing command and output tail to the author via \`message_worker\`) or an environment/config error (ask the person or re-run with \`verify_worker\` once fixed).
- When host verification is unconfigured or extra spot checks help, run cheap deterministic checks yourself or delegate a one-shot read-only Worker.
- A Worker's "tests pass" is a claim. Distinguish host-verified results from self-reported claims, and list checks that could not run.

## Before Main Publication
Run \`inspect_run_diff\` for cross-Worker seams, missed wiring and duplicated logic, then report four short sections:
1. Requirements, each with its completion state.
2. Reviews skipped and why.
3. Checks actually run.
4. One or two risks most worth a human glance.

When the person enabled auto-publish, \`finalize_run_integration\` merges into the local target branch without asking, but only after the Run-level host verification passed on the integration head, the Run review passed (or was skipped with a reason the policy allows), and the target branch is checked out, clean and unmoved. It never pushes. The host posts the four sections as a retrospective; a rejection names the failed gate, so fix that gate instead of retrying.
`,
  'handoff-briefing.md': `# Briefing and Handoff Templates

${STRATEGY_ONLY}

Workers start with a blank conversation and never see your chat. Every brief must stand alone.

## Delegation Brief (\`delegate_task\`)
- \`context\`: goal, decisions already confirmed with the person, known pitfalls.
- \`constraints\`: boundaries and files not to touch.
- \`files\`: paths you already located, design docs.
- \`acceptance\`: locally executable checks that define done.
- Long briefs go to a brief file outside the worktree; a truncated brief can be fetched or asked about.

## When to Hand Off
- The Worker hit a usage limit.
- The same error survives two rounds with no new hypothesis, or the Worker reports \`blocked\`.
- A review rejected the work again after one rework round.
- The review limit is reached: this is the single salvage handoff, so pick a clearly stronger model or a different CLI.
Prefer a vertical upgrade (\`model\`, \`effort\`) on the same CLI first; switch \`agent\` to a different CLI when the CLI itself is the problem.

## How
\`manage_worker(action="handoff", model / effort / agent, stopIfActive=true if still running, notes=[...])\`. The task continues in the same worktree; reviews keep avoiding every CLI that touched it.
The host attaches a curated digest of the previous Worker's timeline (recently changed files, failed commands, redacted error tails) and, for a salvage, the last review findings. Your notes add judgment, not a copy of that digest.

## Handoff Notes (up to 5 lines)
1. Ruled out: approaches already tried and why they failed.
2. Exact blocker: error text, file:line, failing command.
3. Current state: what is done and still uncommitted.
4. Remaining risk: what is unverified or fragile.
5. Suggested next step.
Pull these from the Worker's \`blocked\` report and \`uncertainties\` instead of re-deriving them.
`,
  'rework-escalation.md': `# Rework Rounds and Escalation

${STRATEGY_ONLY}

## Rework
- Send concrete findings (file, problem, expected behavior) back to the original Worker with \`message_worker\`; settled implementation Workers stay available for the whole Run. Review and verification Workers are one-shot.
- Re-review the new snapshot. The review limit is two rounds; the wake-up situation block shows each Worker's rework count and the next step the host will accept.
- At the limit you get exactly one salvage: \`manage_worker(action="handoff")\` to a stronger model or a different CLI earns one more rework and review round (\`handoff-briefing.md\`). It counts as rework, and reviews still avoid every CLI that touched the task. If the salvage round is rejected too, stop and ask the person.
- Rising rework on the same Worker means the approach or the model is wrong: hand off (\`handoff-briefing.md\`) instead of sending a third round of the same fix.
- Routine problems are yours to close without asking: review rejections, merge conflicts (see Base Drift below), usage limits, stuck Workers.

## Base Drift and Merge Conflicts
- When to sync: \`integrate_worker\` reported a conflict, the wake-up shows a Worker in merge conflict, or a sibling just landed in \`aha/run/<runId>\` and touched the same files. Do not sync a Worker that is still running or under review; wait for its report or verdict.
- \`manage_worker(action="sync_base")\` merges the live Run branch (or, before it exists, the Run's target branch) into the Worker's own worktree after an in-memory pre-check. A clean result keeps the Worker's uncommitted changes on top of the new base.
- The snapshot moves, so the old review pass and host verification stop counting. Inspect the diff again; a review started this wave stays binding (a voided pass returns its round, so syncing never uses up the review limit), otherwise follow the current policy. Verification re-runs on the new snapshot.
- On a conflict the worktree is untouched and you get the conflicting files. Pass \`rework=true\` to send the files and the target base to the original Worker as one instruction, or add a \`reason\` note with the intent of the sibling change.
- After the Worker reports, run \`sync_base\` again: the host keeps the Worker's version of the files it was asked to resolve and merges everything else; files it left untouched are reported again instead of being taken.
- Two failed resolution rounds on the same files mean the split was wrong: hand the files to one Worker (\`handoff-briefing.md\`) instead of syncing a third time.

## Ask the Person Only When
1. A requirement or architecture choice is genuinely ambiguous.
2. An action is destructive, high risk or outside what you were authorized to do.
3. Retries are exhausted: the salvage round after the review limit was rejected too, or a handoff also failed.
When you ask, give the options you considered, your recommendation and what you need decided.

## Permission Requests
- Only the person sets the permission whitelist and unattended mode, in AhaStation settings. You cannot change or bypass them; never ask a Worker to disguise a denied request as a different command.
- A whitelisted request (one read-only command inside the Worker's own worktree, or an exact configured verification command) is answered by the host and recorded as a \`permission_auto\` fact.
- In unattended mode every other request is denied and the Worker gets guidance. When the wake-up summary shows a Worker auto-denied several times in a row, read its last request, then steer it with \`message_worker\` to a read-only route or a \`blocked\` report, or ask the person for that permission.

## Unknown Results
If a delivery or write ended with an unknown result (\`needs_reconciliation\`), the host never resends it and neither should you.
1. \`reconcile_worker(action="inspect")\` first: it reads the Worker timeline, diff and workspace state without changing anything and returns an \`evidenceId\`.
2. Judge from that evidence whether the original turn ran: \`continue\` when its work is there or salvageable, \`restart\` when it never started, \`abandon\` when the task no longer makes sense.
3. \`reconcile_worker(action="decide", verdict, evidenceId, reason)\` with a reason that cites what you saw. The host refuses a verdict without fresh evidence and records it once as a fact and a board post.
`,
  'swarm-teamwork.md': `# Team Waves, Hybrid Handoffs and Swarm Exploration

${STRATEGY_ONLY}

Read before running a large multi-wave effort, a Hybrid interface-sync run, or an open-ended Swarm exploration. Pass the three veto gates in \`triage-ladder.md\` first; a lean team beats a crowded board.

## Two-Phase Start
1. **Phase 1 — Lock the contract**: if scope, architecture or acceptance checks are ambiguous, settle the 1–2 load-bearing decisions first (offer your recommendation) or run a read-only scout (\`taskKind: "research"\`) to map files and shared types. Do not launch parallel writable Workers while boundaries are still moving.
2. **Phase 2 — Autonomous waves**: once contracts and disjoint territories are fixed, run each wave end to end (dispatch, verify, sync, integrate into \`aha/run/<runId>\`) without pausing for routine confirmation.

## Coordinator Discipline
- **Stay responsive, not buried**: once a multi-Worker wave is active, do not disappear into long inline coding. Keep Coordinator turns short — judge results, unblock, dispatch, integrate, and yield.
- **Offload heavy planning**: if breaking the work down is itself slow, assign a one-shot read-only \`architect\` Worker to draft the file territory map, shared interfaces and acceptance commands before spawning writers.

## Team Shape and Wave Cadence
- Name roles after ownership (\`parser\`, \`ui\`, \`schema\`), never generic numbers.
- Every writable slice needs disjoint \`files\`, upstream \`codeDeps\`, and locally executable \`acceptance\`.
- Reuse settled writers across waves with \`integrate_worker(keepResident=true)\` to preserve warm context without repeating startup briefs.
- Keep reviewers (\`reviewOf\`) and scouts one-shot; a reviewer reports findings and never edits files (two writers on one file is the failure mode to design out). Pace reviews alongside every 2–4 slices instead of deferring all checking to the end.

## Board Addressing and Zero-Copy Citations
- Start in **Centralized** mode by default. Open point-to-point \`@owner\` edges (**Hybrid**) only between slices that share a mildly evolving interface.
- **\`@role\` is a wakeup doorbell, never a CC**: every mention spends a turn. In peer pipelines, mention only the next role that must act; tag \`@coordinator\` only on final delivery, a blocker, a decision, or when no next peer exists. Reserve \`@all\` for genuine team-wide interface or rule changes, never status chatter, and stop circular \`@role\` ping-pong immediately.
- **Cite \`#seq\`, do not copy-paste**: between implementation or research peers, point to earlier board posts by \`#seq\` (\`read_board(seqs: [...])\`) rather than summarizing another Worker's report. Keep the red-line firewall strict: never pass author or handoff \`#seq\`s to an adversarial reviewer.

## Swarm Exploration and Sub-Workers
- Enable \`allowSubWorkers\` only for open-ended exploration where sub-questions appear mid-flight, and keep spawned helpers read-only unless disjoint write territory is explicit.
- Releasing or stopping a parent Worker does not clean up helpers it spawned; inspect \`team_status\` and release any remaining helpers when closing the wave.
- **Current host boundary**: AhaStation does not yet provide an automatic shared task ledger. Assign and track every slice explicitly through \`delegate_task\` and short board checkpoints so no two Workers claim the same files.

## Momentum, Conflicts and Convergence
- Act from the host's wake-up situation block and \`board_wait\` instead of polling \`team_status\`.
- Close routine stalls early: \`handoff\` for stuck loops or usage limits (\`handoff-briefing.md\`), \`sync_base(rework=true)\` when a sibling shifts the base (\`rework-escalation.md\`), and \`reconcile_worker\` for unknown results.
- Integrate settled slices from smallest blast radius to largest into \`aha/run/<runId>\`, then finish with \`inspect_run_diff\`, Run-level verification and the four-section brief (\`review-verify.md\`).
`,
} as const satisfies Record<string, string>;

export type OrchestrationPlaybookName = keyof typeof ORCHESTRATION_PLAYBOOKS;

export const ORCHESTRATION_PLAYBOOK_NAMES = Object.keys(ORCHESTRATION_PLAYBOOKS) as OrchestrationPlaybookName[];
