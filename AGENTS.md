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
| `npm run test:fast` | `build:electron` + all `tests/*.test.mjs` except `tests/workstream-swarm-git-e2e.test.mjs` |
| `npm run test:e2e` | `build:electron` + `tests/workstream-swarm-git-e2e.test.mjs` (real-Git Workstream+Swarm E2E) |
| `npm test` | `build:electron` + every `tests/*.test.mjs` (includes the real-Git E2E) |

Run a subset after `npm run build:electron`:

```bash
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/<file>.test.mjs
```

- Use `--test-concurrency=2` for batches: more parallel files fight over ConPTY handles on Windows.
- `tests/workstream-swarm-git-e2e.test.mjs` is the real-Git E2E for Workstream + nested Swarm
  isolation, retired D7 tool/action absence, D7.1 managed delivery, I4 outcome recovery, and clean/dirty
  worktree lifecycle. Run it after touching worktree, permission, or runner code.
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

- `t3code/` is a local shallow clone of pingdotgg/t3code (MIT), excluded via `.git/info/exclude`.
  Its `AGENTS.md` describes T3 Code's own toolchain and does not apply to this repo.
- Code ported from Orca or T3 Code keeps an attribution header and is listed in
  `THIRD_PARTY_NOTICES.md`. Port logic and visuals; do not adopt Effect-TS, Tailwind, React 19,
  Base UI, or TipTap.

## Runtime invariants

- **ADR D7.1 (person-scoped managed Git delivery):** Neither Workstream nor Swarm runs host
  verification, blind review, or the retired v1 `sync` / `land` / `publish_to_main` pipeline. Legacy
  records stay `keep-changes`; new records default to `local-commit`. Within the person's ceiling,
  task goal, parent policy, network and verified isolation, five managed tools (`GitCommit`, `GitPush`,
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
- **Schema forward-safety & zero-touch legacy files:** AhaStudio completely ignores any leftover
  `<userData>/orchestration-state.json` from the retired v1 runtime (never reads, writes, migrates,
  or deletes it). Versioned snapshots (`VersionedSnapshotRepository` for Swarm and Workstreams) from
  newer schema versions open read-only with mutations and startup recovery side effects disabled.

## Code map

- `electron/orchestration/` — 17 kept shared kernel files (the v1 orchestration runtime and legacy
  viewer are retired):
  - Sessions & drivers: `agent-session-manager.ts`, `agent-session-driver.ts`,
    `codex-app-server-pilot.ts`, `codex-catalog.ts`, `codex-runtime-diagnostics.ts`,
    `codex-runtime-types.ts`, `codex-thread-history.ts`, `windows-codex-job.ts`,
    `headless-workers.ts`, `worker-launch-catalog.ts`, `worker-timeline.ts`,
    `companion-cli-router.ts`, `context-watermark.ts` (runtime-only context-window occupancy).
  - Security, placement & settings: `permission-policy.ts` (worktree-confined read-only command
    whitelist, `confinedWriteProblem` for allowlisted file edits, unattended guidance, secret-redacted
    audit summaries), `mcp-tool-permissions.ts`, `worker-worktree-placement.ts`,
    `orchestration-settings.ts` (`swarmAutoTeam`, `swarmAutoCleanup`, `workstreamsEnabled`,
    `autoMemoryEnabled`, `memoryTidyUp`; the retired `brain*` switches are read and dropped),
    `orchestration-types.ts`.
  - Companion headless kernels also live in `electron/agent-drivers/` (Claude, ACP, Pi drivers,
    capabilities, secret redaction), `electron/persistence/` (`AtomicSnapshotWriter`,
    `VersionedSnapshotRepository`), and `electron/git/`.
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
  one liveness rule and the resume-or-fresh start shared by the runner and Swarm members). Golden Kernel
  allowlist only; never imports `electron/swarm/` or `electron/workstream/` and never reads a store.
  Unification plan: `docs/workstream-swarm-unification.md`.
- Git Workflow 2.0 M2 managed delivery (D7.1): `electron/agent-runtime/git-delivery-policy.ts`
  (ceiling intersection, legacy `keep-changes` fallback, push destination guards) and `git-delivery-tools.ts`
  (five tool definitions, stateless engine, integration record, WAL and restart reconciliation). Git primitives live in
  `electron/git/git-{push,compare,merge,controlled-commit}.ts`; the unified cleanup proof is `git-merge-proof.ts`
  (re-exported from `agent-runtime/worktree.ts`). `workstream/workstream-git-delivery.ts` and
  `swarm/swarm-git-delivery.ts` bind host identity, durable stores, WriterFence and person-only takeover / resume;
  nested Swarms share the owning Workstream record. When only unverified isolation blocks a sub-agent's `GitCommit` / `GitPush`,
  `git-delivery-approvals.ts` holds an in-memory person ASK approval (allow once / trust session / deny). Tests:
  `tests/git-m2-{policy,engine,regressions,runtime,ask-approval}.test.mjs`.
- `electron/swarm/` — Swarm 2.0 kernel (`swarm-service.ts`, `swarm-store.ts`, `swarm-board.ts`,
  `swarm-drivers.ts`, `swarm-coordinator.ts`, `swarm-http.ts`,
  `swarm-permissions.ts`, `swarm-prompts.ts`, `swarm-types.ts`,
  `swarm-view.ts`). With Workstreams on, every Swarm belongs to a Workstream and IS that Workstream's
  records (`workstream.json` v2): the session in `swarms[]`, each member a `swarm-member` agent with
  protocol fields in `agent.mesh`, each post a `swarm-post` board event (`WorkstreamMeshStore`, a
  `SwarmRepository` whose member objects are live views of the agent records). The legacy
  `<userData>/swarm-state.json` is imported read-only once (marker `workstreams/swarm-legacy-import.json`)
  and never written; with Workstreams off `SwarmStore` keeps it as the single state file. It may import only the Golden Kernel allowlist in
  `scripts/check-architecture.mjs` (and never `electron/workstream/`). Per D7.1 there is no host
  verification, blind review, or retired v1 publish pipeline; managed Git delivery follows the five-tool
  boundary above. Clean worktrees are removed on member kill/cleanup only when the unified proof passes;
  dirty or unmerged work survives unless the person forces removal.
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
- `electron/project-brain/` + `electron/project-brain-mcp.ts` — Auto memory, ported 1:1 from Orca's bot memory: no
  approval queue. Per repository (bound by Git `commonDir` in `projects.json`, shared by every worktree)
  `<userData>/project-brain/<projectId>/auto/MEMORY.md` (+ `memory/<topic>.md`, `memory/archive.md`, `memory/journal/YYYY-MM.md`), and the
  person's `<userData>/project-brain/USER_MEMORY.md`. `auto-memory.ts` is the facade; every write goes through `memory-record.ts`
  (one queue per memory, guarded CAS writes, `removedSince`) and lands as one row in `memory-history.ts` (`<projectId>/auto-history.json`,
  1000 rows / 90 days, outside the memory folder; a row that had to redact a secret is not undoable). Protected lines
  (`memory-line-kinds.ts`: undated, `Rule:/Prefers:/Decided:` or 规则/偏好/决策, standing words incl. Chinese) are never removed by
  `MemoryForget` or a tidy-up. MCP: `MemoryRemember` / `MemoryForget` / `MemoryRead` (descriptions < 1KB) on the Swarm, Workstream and
  `brain` planes; Swarm members only read. `memory-session-sync.ts` is the `BrainPromptLoader`: first 200 lines + USER_MEMORY.md at a
  thread's start, then only outside changes via `correction`; a turn's own writes become one `notice` item with `memory` (the
  `MemoryUpdatedRow` receipt). Tidy-up (`tidy-up*.ts`, runner ticked from `main.ts`, `memory-tidy-up-cli.ts` tool-less Codex / Claude run):
  draft format up to 120 lines, else model-free status move + `L<n>#<hash>` ops; memory/ files first, then MEMORY.md, one `tidy-up`
  History row; ops never retire or demote protected, kept or salvage-left lines (`exempt`); 10 failures in a row turn the schedule off; at most two run at once across projects, 立即整理 first (`tidy-up-slots.ts`); Codex, Claude Code or Pi (`shared/toolless-cli.ts`; Grok / OpenCode /
  Antigravity cannot drop every tool). `memory-journal.ts` (+ `electron/memory-journal-host.ts`) appends one line per closed Workstream
  task or task-less completed Swarm to `memory/journal/YYYY-MM.md`, catching up after restart (`journal-state.json`). `memory-watcher.ts`
  watches the memory files so outside edits land in History and the panel at once; a change made during a running conversation turn
  waits for that turn's end (`AutoMemory` `turnSince`). `memory-turn-end.ts` runs at a conversation's turn end only when its tool items
  reached the memory file (`AgentSessionManager` `onTurnEnded`; provably read-only commands and read tools do not count, and the next turn waits up to 2s for it before reading memory): puts back lost facts, keeps out re-added lines, records `chat` / `kept` rows,
  and merges its receipt (put back / kept out) into that turn's `memory:<turnKey>` notice (`noteMemoryUpdate`). Salvage (`memory-salvage*.ts`,
  `memory-owner-names.ts`, `<projectId>/salvage.json`): the status move leaves lines that read as the person deciding (English and Chinese
  patterns, git user.name) and lines the person kept; the lines it moved are recorded, and once a week up to 20 candidates are proposed in
  the panel's `SalvageSection` (14-day expiry, answered only in its reply box: all / none / numbers, `memory:salvage-answer`), restored word
  for word below the heading and intro as one undoable `person` History row; `SalvageLine` points to it above the composer. Legacy `brain.json` (v1–v3) is read once, read-only, into the first
  MEMORY.md (`memory-legacy-import.ts`, marker `legacy-brain-imported.json`) and never written. IPC `memory:*` in
  `electron/ipc/project-brain.ts` (strict zod, person only; `/memory` and `/brain` commands). Renderer: `src/components/brain/`
  (`MemoryPanel` 2 tabs, `TidyUpSection`, `TidyUpReviewDialog`, `SalvageSection`), `src/components/agent-session/{MemoryUpdatedRow,TidyUpLine,SalvageLine}.tsx`,
  `src/lib/memory-panel-model.ts`. Tests: `tests/auto-memory*.test.mjs`; acceptance: `node scripts/project-brain-acceptance.mjs`
  (offline by default; `--live codex|claude` uses CLI quota).
  Visual harness: `screenshot/brain-preview.html` (mocked bridge, `?view=facts|edit|history|user|review|receipt|empty&w=340&theme=dark`)
  with `ASV_URL` / `ASV_SHOTS` pointing `screenshot/capture.cjs` at it; its CSS imports must match `src/main.tsx`.
- `src/components/diff/UnifiedDiffView.tsx` is the only diff renderer (right-panel `PanelPreview`,
  conversation `DiffBlock`, member `WorktreeDiff`); its model is `src/lib/unified-diff-model.ts`. Code
  review context goes to conversations / the Orchestrator / PTYs via `src/lib/agent-prompt-targets.ts`
  and `composerTargets.deliver`; main-stage file / diff tabs encode their target in `filePath`
  (`src/lib/stage-preview.ts`, no persisted-schema change). Tests: `tests/ui-phase4-right-panel-diff.test.mjs`.
  Visual harness: `screenshot/phase4-preview.html` (mocked bridge) + `screenshot/make-shots.py`.
- `src/components/AgentSessionView.tsx` + `src/components/agent-session/` — direct and sub-agent
  session UI (`ComposerPolicyPicker`, `SessionComposer`, etc.); pure logic lives in
  `src/lib/worker-timeline-model.ts`, `src/lib/session-capabilities.ts`,
  `src/lib/composer-slash-commands.ts`, and `src/lib/timeline-scroll-anchoring.ts`.
- `electron/workstream/` — Workstreams platform, headless (`workstream-store.ts`, `workstream-tasks.ts`,
  `local-shared-space.ts`, `shared-space-provider.ts`, `workstream-agent-runner.ts`,
  `workstream-service.ts`, `workstream-wake-queue.ts`, `workstream-mesh-store.ts`, `ask-user-queue.ts`,
  `workstream-swarm-bridge.ts`, `workstream-swarm-instructions.ts`, `workstream-session-sync.ts`,
  `workstream-view.ts`, `workstream-http.ts`,
  `workstream-permissions.ts`).
  - `main.ts` wraps `SwarmService` hooks with `workstreamService.swarmHooks(...)`; nested Swarms
    never reach `SwarmCoordinatorWakes` (they wake the Orchestrator under the Workstream's key). Sessions carry `workstreamId` (owner, D1) and `sessionRole`;
    only `sessionRole: 'orchestrator'` gets the Workstream MCP (no Swarm lobby; `onSessionIdle` /
    `wakeSession` / `onPersonTurn(submittedAt)`; legacy `onSwarmCoordinatorIdle` / `wakeSwarm` stay as
    aliases). `WorkstreamSessionSync` persists the Orchestrator's `running` state and pushes its tier
    into the Workstream and its nested Swarms.
  - With Workstreams on, sessions live in `<userData>/workstreams/agent-sessions.json`; the legacy
    `agent-sessions.json` is imported read-only once and never written. IPC:
    `electron/ipc/workstream.ts` (person identity only, strict zod); renderer:
    `src/lib/workstream-{transport,client,ui-model,panel-model}.ts` and `src/components/workstream/`.
    `orchestration.workstreamsEnabled: false` is the rollback switch.
  - Tests: `tests/workstream-{store-and-space,runtime-mcp,swarm-bridge,ipc-transport,ui-models,graph-and-board-model,git-view-target,w2a1-regressions,orchestrator-ergonomics}.test.mjs`,
    `tests/w3b-cross-cli-handoff.test.mjs` (HandoffAgent), `tests/w3a-orchestrator-rollover.test.mjs`
    (context watermark, idle auto-compact / stateless rollover in `workstream-rollover.ts`), and real-Git E2E `tests/workstream-swarm-git-e2e.test.mjs`.
- On Windows, Python `open(..., 'w')` writes CRLF; pass `newline='\n'` when scripting edits.
