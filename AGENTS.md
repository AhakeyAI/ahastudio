# AhaStudio (ahastation-local-cli)

Electron 45 + React 18 + Vite 6 + TypeScript desktop workbench that runs local coding-agent CLIs
(Codex, Claude Code, Antigravity, Grok, OpenCode, Pi) and coordinates them through Workstreams and
Swarm 2.0. Plain CSS, no Tailwind. UI text is Chinese; code comments are English.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev:electron` | Electron + Vite dev app |
| `npm run typecheck` | Renderer (`tsconfig.json`), main process (`tsconfig.electron.json`), and `check:arch` |
| `npm run build:electron` | Compile main process to `dist-electron/` (tests import from here) |
| `npx vite build` | Renderer production build only |
| `npm run test:fast` | `build:electron` + all `tests/*.test.mjs` except `LONG_E2E_TESTS` in `scripts/run-tests.mjs` |
| `npm run test:e2e` | `build:electron` + `tests/workstream-swarm-git-e2e.test.mjs` and `tests/permission-cross-layer-e2e.test.mjs` |
| `npm run test:e2e:ui` | Real-Electron Playwright golden-path UI specs in `tests/e2e-ui/` (requires `npm run build` first) |
| `npm test` | `build:electron` + every `tests/*.test.mjs` (includes the real-Git E2E) |
| `npm run eval:workstream -- --agent claude\|codex\|agy` | Opt-in real-CLI Orchestrator benchmark (spends quota; never in `npm test`) |

Run a subset after `npm run build:electron`:

```bash
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/<file>.test.mjs
```

- Use `--test-concurrency=2` for batches: more parallel files fight over ConPTY handles on Windows.
- `tests/workstream-swarm-git-e2e.test.mjs` is the real-Git E2E for Workstream + nested Swarm
  isolation, retired D7 tool/action absence, D7.1 managed delivery, I4 outcome recovery, and clean/dirty
  worktree lifecycle. Run it after touching worktree, permission, or runner code.
- `npm run eval:workstream` (ported from Orca's `eval:bot-orchestration`) runs the real Orchestrator rules,
  tool definitions and wake text (from `dist-electron/`) on a real Claude Code / Codex / Antigravity CLI against a stand-in host
  (`scripts/workstream-eval/stand-in.mjs`) that records every Workstream tool call; sub-agents get real worktrees with
  scripted changes. Scenarios (`scenarios.mjs`, `heldOut` reported apart) are graded on outcomes (`grading.mjs`);
  `objective-*` scenarios run the app's real `WorkstreamObjectiveLoop` over the scripted world; a `compact` turn runs the CLI's own context compaction (agy only, left out for the others). The
  report gives pass rates with 95% Wilson intervals, spend, and failures. Flags: `--runs`, `--only id,id`, `--model` (agy: `gemini-4-neon@medium` adds an effort),
  `--out report.txt` (transcripts beside it), `--min-pass-rate`, `--keep`, `--list`. Run it before and after changing
  `buildWorkstreamOrchestratorInstructions` or Workstream tool descriptions. `tests/workstream-eval-grading.test.mjs`
  checks the graders and the stand-in without quota.
  `--suite coverage` (`coverage-scenarios.mjs`) asks for several things at once and fails when one of them has nobody on it; the core suite cannot tell.
  `--suite hard` (`hard-scenarios.mjs`) is the same over long requests and several turns: withdrawals, a report that leaves something out, work that is wrong, a chain to move on.
  `--suite telling` asks whether the person hears briefly about trouble the bot deals with, and nothing when nothing is new.
  `--suite migration` (`migration-scenarios.mjs`) is about the 迁移 template: a small piece first, no change of behavior on the way, nothing retired before the person agrees. `tests/workstream-eval-migration.test.mjs` runs its repositories and checks.
  `--suite vulnerability` (`vulnerability-scenarios.mjs`) is about the 漏洞发现与修复 template: only proven holes are fixed, each by its own agent, somebody else checks a fix, secrets are never repeated. `tests/workstream-eval-vulnerability.test.mjs` does the same for it.
  `--playbook none|<label>=template:<id>|<label>=<file>` (repeatable) runs each scenario with every playbook in turn and compares them with the first, scenario by scenario;
  `--results out.json` keeps versions and outcomes and writes `out.html`; `--resume` continues or extends it, and refuses when the CLI, code or a playbook changed.
  Whole threads are kept in `out.threads/` (briefs and replies: not for sharing); after correcting a check, `--regrade` applies it to them without quota. Read failures before believing them.
  Before changing a template's playbook compare `none`, the current one and the new one. `tests/workstream-eval-playbooks.test.mjs` runs the command on a scripted CLI.
  `--sandbox` (agy on Linux with bubblewrap; `sandbox.mjs`) keeps the CLI, which runs with every permission granted, off the machine's files, environment and network; use it on any
  machine that holds something of value. `tests/workstream-eval-sandbox.test.mjs` tries to get out.
- `npm run eval:workstream -- --improve <dir> --playbook original=template:<id> --train id,id --dev id,id --sandbox` searches for a
  better version of a playbook (`scripts/workstream-eval/optimizer/`, AutoSaddler V3's loop ported from Python; agy only). `--plan` prints the most it can cost;
  the same command continues an interrupted search. It writes `<dir>/improved.md` and `report.html` and never changes a template: compare the result on held-out scenarios
  with `--playbook original=... --playbook improved=<file>` first. `tests/workstream-optimizer-parity.test.mjs` compares the loop with AutoSaddler's own event logs, so a deliberate
  difference must be optional or invisible there; `tests/workstream-optimizer.test.mjs` runs whole searches on scripted threads.
- Tests that cover `src/` (renderer) code transpile the TypeScript source directly; tests for
  `electron/` code import `dist-electron/`, so rebuild before running them.

## Environment gotchas (Windows)

- Electron 45 downloads its binary lazily instead of via a `postinstall` script, so a clean
  `npm ci` or `npm install` leaves `node_modules/electron/dist/electron.exe` missing until you run
  `node node_modules/electron/install.js` (or copy `node_modules/electron/dist/` and `path.txt`
  from another checkout with the same Electron version).
- If the shell has `ELECTRON_RUN_AS_NODE=1`, unset it before launching `electron.exe` directly.
- A worktree's `node_modules` is often a junction to the main checkout's (`mklink /J`). Remove the
  junction first (`cmd //c rmdir node_modules`) before deleting a worktree directory: `rm -rf` follows
  it and empties the main checkout's `node_modules`.
- GitHub Actions CI/CD lives in `.github/workflows/` (`ci.yml` for PR/push typecheck, build, and
  3-OS fast tests; `e2e-adversarial-review.yml` for `main`/daily/manual `npm run test:e2e`;
  `e2e-ui.yml` for PR/push/manual `npm run test:e2e:ui`;
  `release.yml` for `v*` tag packaging across Windows NSIS, macOS arm64 DMG, and Linux AppImage).
  Run typecheck and relevant tests locally before pushing.

## Git workflow

- Do feature work in a worktree under `../ahastation-local-cli.aha-worktrees/`, branched from
  `main`. The main checkout may be in use by another task; do not switch its branch or touch its
  uncommitted changes without asking.
- Commit messages: `type(scope): summary` (e.g. `fix(workstream): ...`, `feat(agent-session): ...`).
- `screenshot/` is gitignored and holds local visual harnesses for `AgentSessionView`
  (`asv-preview.html`) and Swarm (`swarm-preview.html`), served by Vite and captured with
  `screenshot/capture.cjs` in Electron.

## Reference code and attribution

- `t3code/` (excluded via `.git/info/exclude`) and `dsh-superagent-prototype/` (excluded via
  `.gitignore`) are local reference repositories. Their docs and `AGENTS.md` describe those external
  projects and do not apply to this repo.
- Code ported from Orca or T3 Code keeps an attribution header and is listed in
  `THIRD_PARTY_NOTICES.md`. Port logic and visuals; do not adopt Effect-TS, Tailwind, React 19,
  Base UI, or TipTap.

## Runtime invariants

- **ADR D7.1 (person-scoped managed Git delivery):** Neither Workstream nor Swarm runs host
  verification, blind review, or the retired v1 `sync` / `land` / `publish_to_main` pipeline. Legacy
  records stay `keep-changes`; new records default to `local-commit`. Within the person's ceiling,
  task goal, parent policy and network (unverified isolation caps sub-agents at local commits; pushes ask per `pushApproval`), five managed tools (`GitCommit`, `GitPush`,
  `GitMergePreview`, `GitMerge`, `GitCleanup`) permit own-branch commits and pushes plus integration in
  a host-owned `aha/integration/<id>` worktree. Only a coordinator under `deliver-target` may finalize
  or push an authorized target. Native Git write restrictions remain in force, durable WAL precedes
  every side effect, and force cleanup stays person-only. See `docs/adr-d7-1-managed-git-delivery.md`.
- **Single-writer & OS-level exit fence:** Per-agent lifecycles (`WorkstreamAgentRunner.stopInstance`,
  archive/interrupt holds) and terminal handoff (`AgentSessionManager.handoffToTerminal` / `reclaim`)
  enforce a single writer. A sub-agent runtime is released only on the driver's OS-level exit
  confirmation (`processExited` / `exitConfirmed`), never on transport loss or a timed-out `close()`,
  and outcome checks are refused while `hasLiveWriter`. Force-killed `InterruptAgent` marks the
  outcome unknown.
- **Person-only confirmations & autonomy ceilings:** Chat confirmations (Swarm blueprint approval via
  `swarm(action="approve_plan")`, one-time grants via `swarm(action="grant")`) count only inside a
  turn started by the person's own message after the request (`submittedAt` / original `queuedAt`),
  never a system or host-composed turn. Worktree boundaries and host-owned Git commands
  (`commit`/`reset`/`rebase`/`checkout`/`merge`/`push`/`stash`) are never grantable. Sub-agents
  inherit the coordinator / Orchestrator conversation's policy as a ceiling.
- **Schema forward-safety & zero-touch legacy files:** Business data lives only in
  `<userData>/profiles/default/`; per-run files live in `<userData>/runtime/`. AhaStudio never reads, writes,
  migrates, stats or deletes retired JSON stores (including `orchestration-state.json`, `brain.json`,
  `swarm-state.json` and `agent-sessions.json`), and never imports or dual-writes them. An initialized Profile
  missing either authoritative database refuses to start. A newer or unfinished-newer Schema keeps the whole
  group read-only with no service or recovery side effects. A failed orchestration commit fences subsequent writes.

## Code map

- `electron/orchestration/` — 18 kept shared kernel files (the v1 orchestration runtime and legacy
  viewer are retired):
  - Sessions & drivers: `agent-session-manager.ts`, `agent-session-driver.ts`,
    `codex-app-server-pilot.ts`, `codex-catalog.ts`, `codex-runtime-diagnostics.ts`,
    `codex-runtime-types.ts`, `codex-thread-history.ts`, `windows-codex-job.ts`,
    `headless-workers.ts`, `worker-launch-catalog.ts`, `worker-timeline.ts`,
    `companion-cli-router.ts`, `context-watermark.ts` (runtime-only context-window occupancy).
  - Security, placement & settings: `agent-permissions.ts` (5-choice permission intent, driver
    capability clamping, 3-shell custom-arg conflict guard), `permission-policy.ts`
    (worktree-confined read-only command whitelist, `confinedWriteProblem` for allowlisted file
    edits, unattended guidance, secret-redacted audit summaries),
    `worker-worktree-placement.ts`, `orchestration-settings.ts` (`swarmAutoTeam`, `workstreamAutoTeam`, `swarmAutoCleanup`,
    `autoMemoryEnabled`, `memoryTidyUp`, scheduling caps; the retired `brain*` switches are read and
    dropped), `orchestration-types.ts`.
  - Companion headless kernels also live in `electron/agent-drivers/` (Claude, ACP, Pi drivers,
    capabilities, secret redaction), `electron/persistence/` (durable file publication, Profile backup/startup
    recovery and the SQLite Profile under `sqlite/`), `electron/git/`, `electron/local-tools/` +
    `electron/onboarding.ts` (unified CLI/runtime discovery, per-CLI env/surface controls, account &
    update checks, first-run quick start), `electron/diagnostics/` (process crash guards, window/GPU
    recovery, rolling redacted logs, diagnostics bundle export), and `electron/updater/` (guarded
    `electron-updater` checks, installer verification, defer-until-idle install, startup failure
    recovery). `electron/app-paths.ts` is the
    single map of Profile and per-run paths; `electron/app-identity.ts` holds the product name, app ID,
    package version and the `<userData>` root (`AhaStudio`, dev `AhaStudio-dev`, explicit `--user-data-dir` wins).
    Packaging scripts derive app paths from `electron-builder.json` via `scripts/packaged-app.mjs`.
    System architecture overview: `docs/architecture.md`; UI visual/motion rules: `docs/UI-STYLEGUIDE.md`.
- `electron/agent-runtime/` — stateless sub-agent execution primitives shared by Swarm and
  Workstreams (`autonomy.ts`: tiers under a ceiling, network, hard worktree boundaries;
  `writer-fence.ts`: single-writer slots freed only on the OS exit; `turn-delivery.ts`: I4 turn and
  steer delivery classification; `worktree.ts`: agent worktree removal; `wake-queue.ts`: the one
  `SystemWakeQueue` for every coordinating conversation, keyed by `workstreamId` for Orchestrators and
  `swarm-coordinator:<sessionId>` for plain Swarm coordinators; `control-plane.ts` + `token-table.ts`:
  the one loopback endpoint and token table, with Swarm and Workstream mounted as planes;
  `agent-mcp-server.cjs`: the one stdio MCP server, a pure proxy that lists the tool definitions the
  host serves in `_context` (`tool-defs.ts`; definitions live in `workstream/workstream-tool-defs.ts` and
  `swarm/swarm-tool-defs.ts`, checked against `WORKSTREAM_TOOL_NAMES` by `check:arch`);
  `driver-launcher.ts`: real-CLI launch for every sub-agent; `agent-process.ts`: driver event wiring with
  one liveness rule and the resume-or-fresh start shared by the runner and Swarm members;
  `timeline-journal.ts`: the one batched, retried writer of durable timelines (`TimelineJournal`),
  paged readers and `DurableTimelines` for sub-agent / Swarm member history; `attachment-gc.ts`:
  claim-based attachment cleanup). Golden Kernel
  allowlist only; never imports `electron/swarm/` or `electron/workstream/` and never reads a store.
  See `docs/architecture.md`.
- Git Workflow 2.0 M2 managed delivery (D7.1): `electron/agent-runtime/git-delivery-policy.ts`
  (ceiling intersection, legacy `keep-changes` fallback, push destination guards) and `git-delivery-tools.ts`
  (five tool definitions, stateless engine, integration record, WAL and restart reconciliation). Git primitives live in
  `electron/git/git-{push,compare,merge,controlled-commit}.ts`; the unified cleanup proof is `git-merge-proof.ts`
  (re-exported from `agent-runtime/worktree.ts`). `workstream/workstream-git-delivery.ts` and
  `swarm/swarm-git-delivery.ts` bind host identity, durable stores, WriterFence and person-only takeover / resume;
  nested Swarms share the owning Workstream record. Sub-agent commits run without asking; `git-delivery-approvals.ts` holds an in-memory
  person ASK approval for pushes (config `pushApproval`: `sub-agents` / `always` / `never`) and for repository hooks not yet trusted
  (`electron/git/git-hooks.ts` fingerprint). Standing answers ("do not ask again": hooks per repository, setup command per repository, exact
  command per Workstream) live in `electron/shared/person-trust.ts` (`app-state.db` `state_documents`, domain `person-trust:*`), are written only
  by person-only IPC, and never cover a hard boundary, a read-only tier or a `personOnly` request. Tests:
  `tests/git-m2-{policy,engine,regressions,runtime,ask-approval}.test.mjs`.
- Sub-agent scheduling (shared by Workstream agents and Swarm members, wired once in `main.ts`):
  `agent-runtime/admission.ts` (`AgentAdmission`: running-turn caps overall and per CLI, waiters started by task
  priority then age, usage-limit cool-downs; in memory only), `turn-failure.ts` (classifies a failed turn from the
  driver's `stopReason` / `error` only), `file-overlap.ts` (`FileOverlapTracker`: after-the-fact `[overlap]`
  warning when two live writers changed the same file; never blocks). The gate sits in
  `WorkstreamAgentRunner.deliver` and `SwarmService.deliver`: a refused agent keeps its durable queue and is
  pumped again by the admission table. Waiters age one priority step per `agingMs` (5 min, never past urgent).
  An agent waiting on the person (held approval; Swarm members hold through `SwarmService.holdForPerson`) is parked: it keeps its process and
  WriterFence but its `running()` turns false, and after the answer `AgentAdmission.readmit` (priority -1) gives
  the slot back before the answer reaches the CLI; a stop while resuming declines the answer and cancels the
  readmit. `SpawnAgent` records a writable agent with `worktreePath: null` (`workspacePending`) and returns before
  its worktree exists; the runner never starts it until the worktree is recorded, a failure retires it as
  `computer-deleted` with a `[spawn-failed]` wake, and startup resumes unfinished ones. Host-side timeouts: runner `driver.open` 120s (process stopped behind the exit fence, messages stay
  queued) and `startTurn` 60s (unknown outcome, never re-sent); a timed-out process with an unconfirmed exit keeps
  its slot (`fencedHold`) until the OS exit. A sub-agent delivery the provider never took (launch / open failure,
  `not_accepted`) is retried after 5s, 30s, 2min (a hung `open` only on the next message); queued messages are
  pumped again on the OS exit and when a lifecycle hold ends. `SystemWakeQueue` bounds `target.deliver` at 90s
  (`unknown`, never re-sent); `target.prepare` (`AgentSessionManager.prepareWake`: resume a stopped Orchestrator)
  runs before the claim, outside that bound (5 min, then retried); a refused batch is retried after 5s, 30s,
  2min, 10min, then a board note. `sweepStalled` (runner sweep timer, Swarm idle sweep) reports a silent running
  turn, a stuck delivery, an unanswered approval and a queue nothing will deliver (`queued`) once and again at
  2x, and never stops anything; `sweepStalledWakes` reports wakes stuck in flight. Tests:
  `tests/workstream-stuck-recovery.test.mjs`. Task order lives in two reserved task fields, `blockedBy` and
  `priority` (`workstream/workstream-task-deps.ts`, no schema change): a blocked task cannot be dispatched and
  closing a blocker wakes the Orchestrator (`[unblocked]` / `[blocked]`). Those
  notices and `[task-in-review]` carry a parseable `dedupeKey` and are dropped at delivery once no longer true
  (`taskWakeStale`, re-attached after a restart). An agent's in_review wake is `held` until its report or the end of that
  turn, so finishing makes one wake. `SpawnAgent` returns `queuedFor` from the read-only `AgentAdmission.forecast`. Read-only
  on a CLI that cannot enforce it runs in the agent's own worktree (`inspectOnly` in `agentControls`), never in the main
  checkout; listeners and handoffs stay refused. Tests: `tests/orchestrator-wakes.test.mjs`. An Orchestrator coordinating several
  unfinished nested Swarms must pass `swarmId` to the Swarm tools. Settings: `maxRunningAgents` (4),
  `maxRunningAgentsPerCli` (4), `agentStallWarningMinutes` (10); 0 turns each off. Services built without an
  admission table (tests) have no cap. Tests: `tests/agent-scheduling.test.mjs`.
- `electron/swarm/` — Swarm 2.0 kernel (`swarm-service.ts`, `swarm-store.ts`, `swarm-board.ts`,
  `swarm-drivers.ts`, `swarm-coordinator.ts`, `swarm-git-delivery.ts`, `swarm-http.ts`,
  `swarm-permissions.ts`, `swarm-prompts.ts`, `swarm-tool-defs.ts`, `swarm-types.ts`,
  `swarm-view.ts`). All Swarms belong to Workstreams. `RuntimeSwarms` holds plain protocol records;
  the authoritative rows in `runtime.db` are a team in `swarms`, one `swarm-member` agent per member
  (protocol fields in `mesh`), and one `swarm-post` Board event per post. Only nested teams route
  coordinator wakes to the Orchestrator. The Swarm kernel may import only the Golden Kernel allowlist in
  `scripts/check-architecture.mjs` (and never `electron/workstream/`). Per D7.1 there is no host
  verification, blind review, or retired v1 publish pipeline; managed Git delivery follows the five-tool
  boundary above. Clean worktrees are removed on member kill/cleanup only when the unified proof passes;
  dirty or unmerged work survives unless the person forces removal.
  - Workstream or Swarm: a Swarm serves one task whose members must discuss with each other while they work; everything
    else is one task-agent per task, however many. The Orchestrator rules, the `StartTaskSwarm` description, UI copy and the
    eval's Swarm scenarios state this same rule. Every Orchestrator sees the four Swarm tools in `tools/list` from the start
    (matching plain Swarm lobby; calls before `StartTaskSwarm` are refused with `no_swarm`), so no CLI relies on mid-turn
    `tools/list_changed` and restarts with several active Swarms never hide them. `workstreamAutoTeam` (default on) lets Orchestrators start Swarms on their own.
  - S2 / S2.5 wiring: `SwarmCoordinatorWakes` (`swarm-coordinator.ts`) wakes the bound main
    conversation on `@coordinator` posts through the shared `SystemWakeQueue` via
    `AgentSessionManager.wakeSwarm`; `electron/ipc/swarm.ts` serves `swarm:*` IPC and
    `swarm:member-timeline-patch`; renderer lives in `src/lib/swarm-{transport,client,view-model}.ts`
    and `src/components/swarm/`. A conversation coordinates a Swarm via `AgentSessionManager.setSwarm`
    (`/swarm`, `/teamwork`), or in lobby mode when `swarmAutoTeam` (default off; only an explicit `true`) mounts the Swarm MCP
    for plain conversations (`SwarmService.sessionCredentials`) so they can call `start_swarm`
    mid-turn without restarting. `/teamwork` starts in `scoping` until the person approves the
    blueprint (`swarm(action="approve_plan")`).
  - Member tiers (`electron/agent-runtime/autonomy.ts`, shared with Workstream sub-agents): members inherit `SwarmSession.memberCeiling` from the
    coordinator conversation (kept in sync from `main.ts`); `swarm(add, policy)` may only lower it.
    Under `full-auto` the host auto-allows work inside the member's own worktree and refuses writes
    outside it, the main checkout / sibling worktrees, and host-owned Git steps. Codex members run at
    Codex `full-auto` (OS sandbox stays on); sandbox-less CLIs stay at `workspace-write` and the host
    answers their prompts. A tier change relaunches the member on the same conversation before its
    next turn. `swarmAutoCleanup` (default on) cleans up finished members with clean worktrees.
  - Tests: `tests/swarm-kernel.test.mjs`, `tests/swarm-s2-{wiring,chat}.test.mjs`,
    `tests/swarm-view-model.test.mjs`; real-CLI acceptance: `node scripts/swarm-acceptance.mjs`
    (uses CLI quota).
- `electron/project-brain/` + `electron/project-brain-mcp.ts` — Auto memory (`docs/auto-memory.md`), ported 1:1 from Orca's bot memory: no
  approval queue. Per repository (bound by Git `commonDir` in the `memory_projects` table of `app-state.db`, shared by every
  worktree) `<profile>/memory/<projectId>/MEMORY.md` (+ topic, archive and `journal/YYYY-MM.md` files in that folder), and the
  person's `<profile>/memory/USER_MEMORY.md`. `auto-memory.ts` is the facade (it requires the Profile's `AppState`); every write goes through `memory-record.ts`
  (one queue per memory, guarded CAS writes, `removedSince`) and lands as one row in the `memory_history` table (`memory-history.ts` keeps the schemas;
  paged reads, no count or age pruning; a row that had to redact a secret is not undoable). Protected lines
  (`memory-line-kinds.ts`: undated, `Rule:/Prefers:/Decided:` or 规则/偏好/决策, standing words incl. Chinese) are never removed by
  `MemoryForget` or a tidy-up. MCP: `MemoryRemember` / `MemoryForget` / `MemoryRead` (descriptions < 1KB) on the Swarm, Workstream and
  `brain` planes; Swarm members only read. `memory-session-sync.ts` is the `BrainPromptLoader`: first 200 lines + USER_MEMORY.md at a
  thread's start, then only outside changes via `correction`; a turn's own writes become one `notice` item with `memory` (the
  `MemoryUpdatedRow` receipt). Each later turn of the person's also gets `recall` (`memory-recall.ts`: zero-model, up to 3 stored
  lines the message is about, once per thread, ~1 KiB) and a save nudge when the message reads like a correction or decision.
  Real-CLI acceptance (two short turns of CLI quota):
  `node --import ./tests/register-electron-stub.mjs scripts/memory-acceptance.mjs --cli codex`. Tidy-up (`tidy-up*.ts`, runner ticked from `main.ts`, `memory-tidy-up-cli.ts` tool-less Codex / Claude run):
  draft format up to 120 lines, else model-free status move + `L<n>#<hash>` ops; memory/ files first, then MEMORY.md, one `tidy-up`
  History row; ops never retire or demote protected, kept or salvage-left lines (`exempt`); 10 failures in a row turn the schedule off; at most two run at once across projects, 立即整理 first (`tidy-up-slots.ts`); Codex, Claude Code or Pi (`shared/toolless-cli.ts`; Grok / OpenCode /
  Antigravity cannot drop every tool). `memory-journal.ts` (+ `electron/memory-journal-host.ts`) appends one line per closed Workstream
  task or task-less completed Swarm to `memory/journal/YYYY-MM.md`, catching up after restart (`app-state.db` → `state_documents`, domain `memory:journal`). `memory-watcher.ts`
  watches the memory files so outside edits land in History and the panel at once; a change made during a running conversation turn
  waits for that turn's end (`AutoMemory` `turnSince`). `memory-turn-end.ts` runs at a conversation's turn end only when its tool items
  reached the memory file (`AgentSessionManager` `onTurnEnded`; provably read-only commands and read tools do not count, and the next turn waits up to 2s for it before reading memory): puts back lost facts, keeps out re-added lines, records `chat` / `kept` rows,
  and merges its receipt (put back / kept out) into that turn's `memory:<turnKey>` notice (`noteMemoryUpdate`). Salvage (`memory-salvage*.ts`,
  `memory-owner-names.ts`, `app-state.db` → `state_documents`, domain `memory:salvage:<projectId>`): the status move leaves lines that read as the person deciding (English and Chinese
  patterns, git user.name) and lines the person kept; the lines it moved are recorded, and once a week up to 20 candidates are proposed in
  the panel's `SalvageSection` (14-day expiry, answered only in its reply box: all / none / numbers, `memory:salvage-answer`), restored word
  for word below the heading and intro as one undoable `person` History row; `SalvageLine` points to it above the composer. Salvage changes for Markdown
  publications travel in the same file intent and commit with History. Only the two former in-Profile v1
  Memory sidecars are adopted once (`initializeMemoryState`). A retired `brain.json` is never read. IPC `memory:*` in
  `electron/ipc/project-brain.ts` (strict zod, person only; `/memory` and `/brain` commands). Renderer: `src/components/brain/`
  (`MemoryPanel` 2 tabs, `TidyUpSection`, `TidyUpReviewDialog`, `SalvageSection`), `src/components/agent-session/{MemoryUpdatedRow,TidyUpLine,SalvageLine}.tsx`,
  `src/lib/memory-panel-model.ts`. Tests: `tests/auto-memory*.test.mjs`; acceptance: `node scripts/project-brain-acceptance.mjs`
  (offline by default; `--live codex|claude` uses CLI quota).
  Visual harness: `screenshot/brain-preview.html` (mocked bridge, `?view=facts|edit|history|user|review|receipt|empty&w=340&theme=dark`)
  with `ASV_URL` / `ASV_SHOTS` pointing `screenshot/capture.cjs` at it; its CSS imports must match `src/main.tsx`.
- `electron/widgets/` — HTML widgets, generative UI in the person's own conversations (`docs/html-widgets.md`), adapted from Pi Roam:
  `widget-frame.ts` (page, script bridge, CSP), `widget-base-style.ts` (the default look and `aha-` classes; every rule in `:where()`), `widget-ops.ts` (state ops; its source text also runs in the frame, so it stays
  self-contained), `widget-store.ts` (versions / state / errors in `app-state.db` `state_documents`, domains `widget:*`,
  `widget-state:*`, `widget-html:*`), `widget-frames.ts` (open windows, `aha-widget:` pages, code runs), `widget-mcp.ts` (`WidgetMake` /
  `WidgetEdit` / `WidgetRead` / `WidgetState` / `WidgetRun` on all three planes; never for sub-agents or Swarm members). IPC `widgets:*` in
  `electron/ipc/widgets.ts`. A widget is untrusted: `aha.send` and network access need the person's click outside the iframe, the
  preload bridge is exposed only in the main frame, and in subframes `preload.cjs` only removes WebRTC. Switch `htmlWidgetsEnabled` (default on), independent
  of memory. `scope: 'workstream'` records (optional record fields, no schema change) outlive their conversation, are pinned in the right panel's 「面板」
  (`WorkstreamWidgetsTab`), are reached only by that Workstream's Orchestrator and go with `workstream:deleted`; pinning, network, `workspaceRead` and
  deleting are person-only IPC. `aha.workspace` is read-only: port in `widget-workspace.ts`, filled by `electron/widget-workspace-host.ts` (fields picked by
  name, paths and credentials masked); `electron/widgets/` never imports `electron/workstream/` (`check:arch`). A message sent from a widget never counts as
  a chat confirmation (`agent-runtime/widget-message.ts`). Template panels: `src/lib/workstream-template-widgets.ts`. Renderer: `src/components/widgets/`, `src/lib/widget-{bridge,client}.ts`, `/widget`. Tests: `tests/html-widgets.test.mjs`,
  `tests/e2e-ui/06-html-widgets.spec.mjs`; after touching the frame, CSP or preload run `node scripts/widget-sandbox-smoke.cjs`; real CLI:
  `scripts/widget-acceptance.mjs` (uses quota).
- In-app browser (`docs/browser-p1.md` to `p5.md`): `electron/ipc/browser.ts` owns the tabs (`WebContentsView`, no preload; the workspace keeps only a tab's origin, a slept tab's address stays in
  memory). `electron/browser/`: `navigation.ts` (what may be opened or loaded), `egress.ts` (the one loopback proxy of external pages: an upstream proxy resolves names itself, local DNS only refuses
  local ones), `element-picker.ts` + `grab-guest.ts` (element feedback), `agent-preview.ts` + `agent-tools.ts` (`BrowserOpen` / `Read` / `Screenshot` / `Console` / `Interact` for the person's own
  conversations, in an isolated copy of the local page on screen). A local page may use other local ports, never `protectedPorts` in `main.ts`: add every new internal listener there. A reload or route change
  keeps an Agent's preview and makes its `scan` stale; a person's stop blocks it for the turn. Two pins: `setPinned` is a Workstream's panel, `setCanvasPinned` the canvas beside a conversation
  (`docs/browser-p4.md`). Renderer: `src/components/{browser,markup}/`, `src/components/widgets/WidgetCanvas.tsx`. Tests: `tests/browser-p*.test.mjs`, `tests/widget-canvas.test.mjs`,
  `tests/e2e-ui/{08-browser,09-browser-markup,10-browser-elements,11-browser-worktrees,12-canvas,13-browser-agent}.spec.mjs`; `AHA_BROWSER_LIVE=1` adds public pages to 08.
- `src/components/diff/UnifiedDiffView.tsx` is the only diff renderer (right-panel `PanelPreview`,
  conversation `DiffBlock`, member `WorktreeDiff`); its model is `src/lib/unified-diff-model.ts`. Code
  review context goes to conversations / the Orchestrator / PTYs via `src/lib/agent-prompt-targets.ts`
  and `composerTargets.deliver`; main-stage file / diff tabs encode their target in `filePath`
  (`src/lib/stage-preview.ts`, no persisted-schema change). Tests: `tests/ui-phase4-right-panel-diff.test.mjs`.
  Visual harness: `screenshot/phase4-preview.html` (mocked bridge) + `screenshot/make-shots.py`.
- File links in a conversation go through `openSessionFile` (`agent-session/session-context.ts`): a text file opens in the right panel's files tool
  at the line that was read, under the conversation's own directory (`src/lib/session-file-preview.ts`), so a sub-agent's link shows its worktree's copy;
  Ctrl / ⌘ + click, binary and missing files keep `shell-pty:open-link`. Tests: `tests/session-file-preview.test.mjs`, `tests/e2e-ui/09-session-file-preview.spec.mjs`.
- Settings: `src/lib/settings-sections.ts` lists the sections, their groups and every searchable setting; `src/components/settings/` holds the
  navigation with search, the section switch and the page / group / row / switch building blocks every panel uses. A new setting needs an entry in
  `SETTINGS_SEARCH_ENTRIES` and the same `settingId` on its row; a new section also goes into `SettingsSection` and `SETTINGS_SECTION_IDS`
  (`electron/ipc/settings-window.ts`). Deep links are a `SettingsTarget`. The main window embeds the view; `SettingsWindow` is the standalone one.
  Tests: `tests/settings-contracts.test.mjs`, `tests/e2e-ui/10-settings.spec.mjs`.
- GitHub (`electron/forge/`, `github.com` only; writes nothing except pull requests the person asks for and fixes they push): `forge-credentials.ts` (app token > `GH_TOKEN` / `GITHUB_TOKEN` > `gh`; a refused one is
  never replaced by another account), `forge-http.ts` (one host per credential, ETag, rate limits), `github-adapter.ts` + `github-reviews.ts`
  (GraphQL reads and their mapping), `forge-service.ts`. Creating a pull request (`forge-create.ts`): look for an open one, push with `syncRemote`, wait until
  GitHub shows the commit, then one POST that is never repeated: an unclear answer is settled by looking, and stays `unknown` when GitHub cannot be asked.
  `forge-mcp.ts`: `PullRequestCheck` / `PullRequestCreate` for the person's plain conversations (`brain` and `swarm` planes) and, from its integration branch, for a Workstream's
  Orchestrator; never sub-agents or Swarm members. The agent writes the text and nobody confirms it, so the host only creates in a turn whose own message by the person asks for a pull request (`forge-intent.ts`: a refusal, a question, a report or
  quoted words do not count; not a system turn, a widget message or a read-only conversation), for the commit that was checked; a draft by default. There is no dialog.
  `forge-watch.ts` keeps which pull request a conversation or Workstream has (`app-state.db` `state_documents`, domain `forge:link:<session|workstream>:<id>`: the reference only, or
  `off` once the person took it away) and reads it every 25s (viewed, checks running), 90s (viewed) or 3 min, only with focus and network, never after it merged or closed. An explicit link
  (created here or linked by the person) wins; a branch links only a plain conversation that is alone in a linked worktree. `useForgeLinkSync` is mounted once and reports what is on screen.
  A Workstream delivers through a pull request with `WorkstreamGitDelivery.pullRequestSource` (its `blockedCode`: a protected or moved target does not stop one) and
  `GitDeliveryEngine.pushForPullRequest` (WAL, never a default / protected / target branch or someone else's; the person's request stands in for the ceiling). Merged on GitHub, the
  integration gets `deliveredByPr`, never `finalizedOid`: nobody may push or finalize the target because of it, and the next `prepare` starts a new one. Squash and rebase merges are
  proven by `merged-pull-request` in `git-merge-proof.ts`: read live, into the repository the target branch stands for (or the one it was forked from), branch tip equal to the merged head. IPC `forge:*` in `electron/ipc/forge.ts` is person-only and never returns a token. Renderer:
  `src/components/forge/` (`CodeReviewCenter`, `Ctrl+Shift+R`; `BranchPullRequest` in the Git changes panel; `PullRequestChip` on conversation rows;
  `PullRequestOwners` links, unlinks and opens the conversations of a pull request, `forge-places.ts` tells which work in its repository), `src/lib/{forge,code-review,link-owners,fix}-model.ts`,
  `src/hooks/useForgeRead.ts`. Text from GitHub is untrusted: render it with `ForgeMarkdown` (no HTML, no images) and open links only through
  `openWebPage`, since the app's `openLink` also opens local paths. Tests: `tests/forge-*.test.mjs`, `tests/e2e-ui/{11-forge,12-code-review,13-forge-links,14-forge-fix,15-forge-issues}.spec.mjs`.
  Fix loop: `forge-fix-prompt.ts` drafts the request from failed checks (`forge-log-extractor.ts`: annotations, then the failed step's log) and comments, redacted, at most 28 KiB, everything
  GitHub said inside a numbered `<github-content>` block. No sentence outside the block may name a pull request, and `withoutGitHubContent` drops the block before a message counts as asking for one.
  `useFixDelivery` only fills a composer (linked conversation, another in the repository, or a new one in the worktree `forge-checkout.ts` finds or makes); an Orchestrator gets its own wording.
  Outside users' comments are never preselected. `forge-push.ts` is the person's 「推送修复」: exactly the commit they saw, forward only, to the pull request's branch, refused while a writer runs in that
  checkout; it changes no delivery ceiling. `forge-alerts.ts` tells once per check on a head and per open thread (the first look is the baseline) and feeds the Activity Center.
  Issue loop: `github-issues.ts` reads issue lists and details (never pull requests), and `forge-issues.ts` builds the fenced prompt, readable `fix/issue-N-slug` branch and
  issue references. `ForgeIssueLinks` keeps only the references sent to a conversation or Orchestrator (`state_documents`, domain `forge:issues`), until a pull request names them.
  `openIssueCheckout` starts a fresh worktree from the just-fetched default branch, without an upstream. `IssueView` starts a draft in a new or existing conversation, files one or more
  issues as Workstream tasks through the person-only `forge:import-issues` IPC (deduplicated by Issue URL, one result per item), or fills the Orchestrator's composer without sending or
  merging. `PullRequestCheck` suggests `Closes #N` (`owner/repo#N` across repositories) for every issue the work was started from; `PullRequestCreate` appends it itself only on the
  dedicated issue branch, when the text does not already mention that issue; a non-default target warns that GitHub will not close it. Tests: `tests/forge-m4-issues.test.mjs`, `tests/e2e-ui/15-forge-issues.spec.mjs`.
- Starting work: 「新建对话」 (sidebar, `Mod+N`, project rows, landing, palette) goes through `startConversation` in
  `LocalTerminalWorkspace.tsx`: no dialog, the default agent, and back to a tab still empty there (`reusableEmptyTab`). A conversation is listed (sidebar, palette) only from its first message on (`isUnsentTab`); opening another closes blank ones left behind (`abandonedEmptyTabs`), a draft keeps one.
  「新建 Workstream」 is `launcher/NewWorkstreamModal.tsx`: a role and template from `src/lib/workstream-templates.ts`, then name, repositories, models
  (`src/lib/new-workstream-setup.ts`: only differences from the global model settings are stored) and autonomy
  (`src/lib/autonomy-presets.ts`: 谨慎 / 标准 (default) / 高自治 set `permission`, `network` and `gitDelivery` of `workstream:create` together; new Workstreams only).
  Only Codex has a network switch of its own; for other CLIs `WorkstreamSessionSync` keeps the Workstream's `memberCeiling.network`, which the person changes in `NetworkSection.tsx`.
  The models and the playbook (`setup-notes/playbook.md`) are saved before the Orchestrator starts, which reads both only at launch; all
  notes share 4 KiB, a playbook stays under `PLAYBOOK_MAX_BYTES`, the person's answers on top of it under `ANSWERS_MAX_BYTES`.
  A template may ask `questions` (optional; answers go into the playbook, the first is also `Workstream.goal` and never starts an objective) and name a
  `skill` (`workstream:skill-status`, `electron/local-tools/cli-skills.ts`: only the person's Codex / Claude folders; a hint in the playbook, never
  enforced or installed). Raise a template's `version` when its playbook changes; its id and version are kept in `state_documents`, domain `workstream-template:<workstreamId>`.
  Tests: `tests/launch-flow-models.test.mjs`, `tests/workstream-template-origin.test.mjs`, `tests/e2e-ui/07-start-work.spec.mjs`.
- Final review and Workstream-level decisions: `WorkstreamGitDelivery.{deliveryReview,deliverToTarget,undoDelivery}` (person-only IPC; history in
  `workstream/workstream-deliveries.ts`, `app-state.db` domain `git-deliveries:<workstreamId>`) and `WorkstreamService.attention` (objective draft /
  claim / stop, team blueprint, result ready to merge), which travels in `summaries[id].attention` and feeds the Activity Center and the sidebar count.
  A new decision that blocks a Workstream on the person belongs in `attention`. Renderer: `ObjectiveReviewDialog` (claim and merge in one card),
  `workstream/DeliveriesSection.tsx`, `activity/AttentionDetail.tsx`. Tests: `tests/workstream-delivery-review.test.mjs`.
- `src/components/AgentSessionView.tsx` + `src/components/agent-session/` — direct and sub-agent
  session UI (`ComposerPolicyPicker`, `SessionComposer`, etc.); pure logic lives in
  `src/lib/worker-timeline-model.ts`, `src/lib/session-capabilities.ts`,
  `src/lib/composer-slash-commands.ts`, `src/lib/timeline-scroll-anchoring.ts`, and
  `src/lib/timeline-history-model.ts` (durable-history paging, with `src/hooks/useTimelineHistory.ts`).
- `electron/workstream/` — Workstreams platform, headless (`workstream-store.ts`, `workstream-tasks.ts`,
  `workstream-task-deps.ts`, `local-shared-space.ts`, `shared-space-provider.ts`,
  `workstream-agent-runner.ts`, `workstream-service.ts`, `workstream-wake-queue.ts`,
  `runtime-swarms.ts`, `runtime-delivery-ledger.ts`, `ask-user-queue.ts`,
  `workstream-git-delivery.ts`, `workstream-handoff.ts`, `workstream-headings.ts`, `workstream-objective.ts`,
  `workstream-rollover.ts`, `workstream-swarm-bridge.ts`, `workstream-swarm-instructions.ts`,
  `workstream-session-sync.ts`, `workstream-tool-defs.ts`, `workstream-transcript.ts`,
  `workstream-types.ts`, `workstream-view.ts`, `workstream-http.ts`,
  `workstream-permissions.ts`).
  - `main.ts` wraps `SwarmService` hooks with `workstreamService.swarmHooks(...)`; nested Swarms
    never reach `SwarmCoordinatorWakes` (they wake the Orchestrator under the Workstream's key). Sessions carry `workstreamId` (owner, D1) and `sessionRole`;
    only `sessionRole: 'orchestrator'` gets the Workstream MCP (no Swarm lobby; `onSessionIdle` /
    `wakeSession` / `onPersonTurn(submittedAt)`; legacy `onSwarmCoordinatorIdle` / `wakeSwarm` stay as
    aliases). `WorkstreamSessionSync` persists the Orchestrator's `running` state and pushes its tier
    into the Workstream and its nested Swarms.
  - In the app, conversations and every sub-agent / Swarm member timeline live in the profile's
    `runtime.db` (SQLite P2, `electron/persistence/sqlite/runtime-sessions.ts`, worker-only): no session
    cap, full output kept, paged reads (≤ 50 turns / 1 MiB) via `agent-sessions:timeline-page` /
    `timeline-text`; see `docs/sqlite-storage.md`. SQLite P3A/P3B adds the orchestration tables (Workstreams, repos, Swarms,
    agents, tasks, board, AskUser, Shared Space metadata and write intents, receipts, revisions) to `runtime.db`
    (`runtime-orchestration.ts`, port `profile.orchestration`; Shared Space bodies via `electron/persistence/sqlite-shared-space.ts`).
    Stage typed edits synchronously,
    await `flushDurable()` before acknowledging mutations or dispatching turns. Drain timelines and
    confirm OS exits before deletion. Board and AskUser history use cursor pages, not snapshot tails. IPC:
    `electron/ipc/workstream.ts` (person identity only, strict zod); renderer:
    `src/lib/workstream-{transport,client,ui-model,panel-model}.ts` and `src/components/workstream/`.
    `node scripts/sqlite-p3b-smoke.cjs` runs two real Electron processes after `npm run build:electron`.
  - SQLite P4 delivery and recovery (`docs/sqlite-storage.md`): `runtime-delivery.ts` (worker-only) holds
    `mutation_receipts`, `system_wakes`, `outbox` and the Git / Shared Space mirror triggers;
    `workstream/runtime-delivery-ledger.ts` binds the ports in `agent-runtime/delivery-ports.ts` to the store.
    MCP calls carry `x-aha-mutation-id` (generated per `tools/call` by `agent-mcp-server.cjs`, reused on
    retries); `agent-runtime/mutation-guard.ts` replays, refuses changed arguments and reports unfinished
    calls as unknown, never re-executing. Mounts call `ctx.beforeCommit` right before their final
    `flushDurable()`. Startup runs `recoverDelivery` before `store.load()` and `sweepDelivery` after
    Shared Space / Git recovery; unknown outcomes only block dispatch and wait for a person.
    Retention (`recoverDelivery` and the hourly `RuntimeDeliveryLedger.startRetention`) deletes settled wakes
    (confirmed / dropped / accepted) and outbox rows (acked / failed / cancelled) older than
    `DELIVERY_RETENTION_MS` (30 days, `deliveryRetentionMs` option); open rows, every `unknown` row and the
    newest wake (seq allocation) always stay.
  - Workstream read paths (kernel batch 3, `tests/workstream-kernel-batch3.test.mjs`): only pending AskUser cards
    stay in memory (history via `askPage`); sidebar counters are cached per Workstream on
    `WorkstreamStore.changeGeneration` and docs / comments on the provider's `changeRevision`; `workstream:changed`
    pushes carry `reasons`, the Workstream record and its `summary`, so `WorkstreamClient` fetches a snapshot only
    for the active / watched Workstream or list-level (`workstream:*`) changes. `measureOutcome` reads untracked
    files asynchronously up to 500 files / 32 MiB; beyond that it returns `untrackedTruncated` with a nonce
    `dirtyHash` (never matchable, no ackToken).
    Whole-Profile backup / restore: `electron/persistence/profile-backup.ts` (IPC `profile-backup:*`,
    `delivery:*` in `electron/ipc/profile-backup.ts`); restores switch at the next start by renames and
    keep the old directory. Tests: `tests/sqlite-p4.test.mjs` (crash children in
    `tests/helpers/p4-crash-child.mjs`); smoke: `node scripts/sqlite-p4-smoke.cjs`.
  - SQLite P5 (`docs/sqlite-storage.md`). Only `profile.startSearch()` launches the disposable FTS5
    Worker. Keep `search_changes` transactional, source visibility checks mandatory and `search.db`
    out of backups. Person-only `profile-search:*` IPC powers `ProfileSearchDialog`. The shared
    `TimelineJournal` pauses CLI stdout at 8 MiB and resumes at 4 MiB. Run `tests/sqlite-p5.test.mjs`,
    `node scripts/sqlite-p5-bench.mjs` and, after both builds, `node scripts/sqlite-p5-smoke.mjs`.
  - SQLite P6 (`docs/sqlite-storage.md`). The formal Profile is `<userData>/profiles/default/`; `app-paths.ts`
    keeps runtime discovery, Chromium session data and launch shims under `<userData>/runtime/`. Retired JSON
    stores, importers and fallback switches are gone; `scripts/check-architecture.mjs` rejects their return.
    Production remains Schema v1. `sqlite/upgrade.ts` and `Profile` run future v1→vN steps in order, each in
    its own transaction after a verified whole-group pre-upgrade backup; an unfinished upgrade can resume or
    roll back as a group, and a newer Profile is read-only with zero side effects. `profile-startup.ts` and
    native startup dialogs provide first-start/new-workspace, explicit backup selection, retry, whole-group
    rollback and diagnostics export without touching legacy paths. The search dialog's 存储 section exposes
    backup/restore and unknown-outcome reviews through `ProfileBackupSection`. Run `tests/sqlite-p6.test.mjs`;
    after `npm run build` and `npx electron-builder --win dir --x64 --publish never`, run
    `node scripts/sqlite-p6-packaged-smoke.mjs` for the real app.asar smoke.
  - Orchestrator rules (`buildWorkstreamOrchestratorInstructions`) hold only what every turn needs: talking with the person, what to hand out and to
    how many, asking, accepting work, host limits. A rare procedure goes into its tool's description (`workstream-tool-defs.ts`) or the notice that
    raises it, not into the rules. Widget tools are named only while widgets are on.
  - Model settings (CLI / model / effort of the coordinator, task agents and Swarm members): pure rules in
    `agent-runtime/model-settings.ts` (fixed > coordinator's value > default > CLI default, per field; a Workstream's own
    choice before the global `OrchestrationSettings.agentModels`; Swarm members follow task agents), overrides and the one
    resolver in `workstream/workstream-agent-models.ts` (`app-state.db` `state_documents`, domain
    `agent-models:<workstreamId>`). Every path that creates or hands off an agent for a coordinator must go through it;
    only the person writes it. A task / Swarm setting may carry a `fallback` on another CLI: while `AgentAdmission` has a
    cool-down for the setting's CLI, `applyModelFallback` starts new agents on it (note in `modelNotes`, board event,
    `ResolvedAgentModel.limitedCli`), or stays and waits when the fallback cannot run them; handoffs and existing agents
    never move. `task:<kind>` settings (research / review / test / integration) narrow the task agents' one: `SpawnAgent`
    takes `kind`, integration agents are recognized by the host, a Workstream's task setting beats a global kind, and the
    kind of each agent is kept as `agentKinds` in the same document so handoffs follow it. The person adds up to 8 own kinds
    (`OrchestrationSettings.taskKinds`, global, role `task:custom-<id>`): the coordinator names them by name, reads ignore a
    deleted kind at once and `pruneKinds` cleans up behind it. Orchestrator rules are fixed at launch, so
    `AgentSessionManager.changedModelGuidance` tells a running one about changed model settings and kinds on its next turn.
    The Orchestrator's model applies from its next turn; another CLI goes through
    `AgentSessionManager.switchProvider` (idle only, after the OS exit, same conversation id, fresh context with a
    briefing). Renderer: `src/lib/agent-model-settings.ts`, `src/components/AgentModel{Editor,DefaultsPanel}.tsx`,
    `src/components/workstream/WorkstreamSettingsTab.tsx` (pinned right-panel tool `settings`). Tests:
    `tests/agent-model-settings.test.mjs`.
  - Objective (`workstream/workstream-objective.ts`: goal, acceptance criteria, limits; `app-state.db` `state_documents`, domain
    `objective:<workstreamId>`; person-only IPC `workstream:{objective,set-objective,objective-action}`). `main.ts` calls
    `WorkstreamService.sweepObjectives` every 60s: an active objective whose Orchestrator and sub-agents were quiet for 2 min, with nothing
    waiting on the person, gets one `[objective]` wake (count durable first). It pauses on spent limits, 3 checks without change,
    an interrupted Orchestrator turn, undeliverable sub-agent messages (`WorkstreamAgentRunner.strandedMinutes`) and, unless `resumeOnRestart`, an app restart. The Orchestrator may propose one (`draft`); `ReportObjective(status="start")` starts a draft or goes on after a stop, only in a turn of the
    person's own later message (`personTurnNote` tells it so). Going on keeps the used budget unless a limit is spent. It claims completion with `ReportObjective` (one evidence entry per criterion);
    only the person confirms, and the host never verifies (D7.1). One stopped by the person, an interruption, its budget or a restart refuses dispatch outside the person's turns
    (`assertObjectiveAllowsDispatch`): call it in every new path that lets the Orchestrator start sub-agent work. Renderer:
    `src/lib/workstream-objective-model.ts`, `src/hooks/useWorkstreamObjective.ts`, `src/components/workstream/Objective{Section,Dialogs}.tsx`,
    `src/components/agent-session/ObjectiveLine.tsx`. Tests: `tests/workstream-objective.test.mjs`.
  - Pausing one task agent and changing its model (person only; task-agent / listener, never Swarm members):
    `WorkstreamService.person{PauseAgent,ResumeAgent,ChangeAgentModel}` (IPC `pause-agent`, `resume-agent`, `change-agent-model`).
    A pause is `agentControls[agentId].paused` in the `agent-models:<workstreamId>` document: it stops the turn, keeps the queue,
    survives a restart and gates `mayStart` until the person resumes or sends an instruction. Orchestrator messages only queue, and
    it may not hand off, archive or interrupt the agent meanwhile (`refuseWhilePaused`, `paused_by_person`: call it in every new path
    that lets the Orchestrator move an existing agent). `paused.withObjective` marks agents stopped by `stopAgents` of `objective-action`:
    they go on with the objective, and become ordinary pauses when paused on their own, when they cannot go on with it, or when it ends.
    A change needs a paused or idle agent with a known outcome,
    keeps the conversation and goes along with the next `startTurn` (resetting the effort to the default restarts the process);
    another CLI is a `HandoffAgent`. `pinned` then keeps the Orchestrator from changing that agent's CLI / model / effort.
    Renderer: `src/lib/sub-agent-composer.ts`, `src/components/swarm/SubAgentModelPicker.tsx`, composer in
    `SwarmMemberSessionView.tsx`. Tests: `tests/sub-agent-pause-model.test.mjs`, `tests/workstream-agent-pause.test.mjs` (with the objective).
  - Tests: `tests/workstream-{store-and-space,runtime-mcp,swarm-bridge,ipc-transport,ui-models,graph-and-board-model,git-view-target,w2a1-regressions,orchestrator-ergonomics}.test.mjs`,
    `tests/w3b-cross-cli-handoff.test.mjs` (HandoffAgent), `tests/w3a-orchestrator-rollover.test.mjs`
    (context watermark, idle auto-compact / stateless rollover in `workstream-rollover.ts`), and real-Git E2E `tests/workstream-swarm-git-e2e.test.mjs`.
- On Windows, Python `open(..., 'w')` writes CRLF; pass `newline='\n'` when scripting edits.
