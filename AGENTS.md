# AhaStudio (ahastation-local-cli)

Electron 45 + React 18 + Vite 6 + TypeScript desktop workbench that runs local coding-agent CLIs
(Codex, Claude Code, Antigravity, Grok, ...) and orchestrates them as Workers. Plain CSS, no
Tailwind. UI text is Chinese; code comments are English.

## Commands

| Command | Purpose |
| --- | --- |
| `npm run dev:electron` | Electron + Vite dev app |
| `npm run typecheck` | Renderer (`tsconfig.json`) and main process (`tsconfig.electron.json`) |
| `npm run build:electron` | Compile main process to `dist-electron/` (tests import from here) |
| `npx vite build` | Renderer production build only |
| `npm run test:fast` | `build:electron` + all `tests/*.test.mjs` except the long adversarial-review E2E |
| `npm run test:e2e` | `build:electron` + `tests/workstream-swarm-git-e2e.test.mjs` (real-Git Workstream+Swarm E2E) |
| `npm test` | `build:electron` + every `tests/*.test.mjs` (includes the long E2E below) |

Run a subset after `npm run build:electron`:

```bash
node --import ./tests/register-electron-stub.mjs --test --test-concurrency=2 tests/<file>.test.mjs
```

- Use `--test-concurrency=2` for batches: more parallel files fight over ConPTY handles on Windows.
- `tests/workstream-swarm-git-e2e.test.mjs` is the real-Git E2E for Workstream/Swarm isolation,
  D7 tool absence, outcome recovery and the read-only v1 archive. Run it after touching worktree,
  permission, or runner code.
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
  3-OS fast tests; `e2e-adversarial-review.yml` for `main`/daily/manual real-Git E2E; `release.yml`
  for `v*` tag packaging across Windows NSIS, macOS arm64 DMG, and Linux AppImage). Run typecheck
  and relevant tests locally before pushing.

## Git workflow

- Do feature work in a worktree under `../ahastation-local-cli.aha-worktrees/`, branched from
  `main`. The main checkout may be in use by another task; do not switch its branch or touch its
  uncommitted changes without asking.
- Commit messages: `type(scope): summary` (e.g. `fix(orchestration): ...`, `feat(agent-session): ...`).
- `screenshot/` is gitignored and holds a local visual harness for `AgentSessionView`
  (`asv-preview.html` served by Vite, captured with `capture.cjs` in Electron).

## Reference code and attribution

- `t3code/` is a local shallow clone of pingdotgg/t3code (MIT), excluded via `.git/info/exclude`.
  Its `AGENTS.md` describes T3 Code's own toolchain and does not apply to this repo.
- Code ported from Orca or T3 Code keeps an attribution header and is listed in
  `THIRD_PARTY_NOTICES.md`. Port logic and visuals; do not adopt Effect-TS, Tailwind, React 19,
  Base UI, or TipTap.

## Orchestration invariants

- Headless Workers authenticate with their own `AHA_WORKER_ID` / `AHA_WORKER_TOKEN`; they have
  `assigneePaneId = null`, `ownsPane = false`, and `providerSessionId` = the provider thread id.
- Session-coordinated Codex Workers run headless: read-only tasks use `read-only` and writable
  tasks use `workspace-write`, with the sandbox rooted at the Worker's working directory (its
  worktree when isolated).
- A finished turn never settles a dispatch. Only `report_done` does; otherwise the turn ends as
  "pending confirmation" with the final text and a redacted diff.
- Delivery failures: only `not_accepted` (failed before the turn started) may fall back to PTY.
  `unknown_acceptance` (timeout or disconnect after sending) must never be re-sent to a PTY.
- In-page human takeover is single-writer: confirm the previous controller has stopped sending
  before unlocking input or resuming in place.
- Orchestration state schema policy: adding optional fields does not bump `ORCHESTRATION_STATE_VERSION`;
  bump it only when older code would misread the file or lose semantics, then add a
  `migrations[oldVersion]` step, read and write the new shape in `hydrateOrchestrationState` /
  `exportOrchestrationState` (unknown fields are dropped by serialization), and add a fixture test
  that round-trips through a write. The first bump must wait at least one release
  after the migration framework ships, because older builds still quarantine newer files. Snapshots
  from newer versions open read-only: history is visible, but orchestration mutations and startup
  recovery side effects stay disabled.

## Code map

- `electron/orchestration/` — orchestration core (`orchestration-service.ts`, store, coordinator,
  MCP server `aha-mcp-server.cjs`, Codex app-server pilot, worker timeline).
  `orchestration-state-migrations.ts` owns the snapshot schema version and migration steps.
- `electron/orchestration/orchestration-store.ts` is a Facade over `orchestration-lifecycle-store.ts`,
  `orchestration-mailbox-store.ts` and `orchestration-security-store.ts`, which share one state and
  writer via `orchestration-state-repository.ts`. Group multi-entity writes in `store.runMutation(fn)`
  (synchronous, validate before mutating, no rollback) and `await store.flushDurable()` before
  crash-sensitive side effects (queue claims, integration intent, reconciliation evidence).
- `orchestration-service.ts` keeps auth, runs/tasks, messaging and the coordinator loop, and delegates to
  `board-service.ts`, `review-service.ts`, `integration-service.ts`, `delegation-service.ts` and
  `worker-lifecycle-service.ts` (receipt text: `orchestration-text-views.ts`). Each sub-service reaches
  the service only through its explicit `*Host` interface and imports it as a type only.
- Coordinator strategy has one source: `orchestration-playbooks.ts` (synced as the skill's `playbooks/*.md`).
  `coordinator-prompt.ts` and the Worker preamble keep only red lines and playbook pointers; hard rules stay
  enforced in services. `orchestration-skill-sync.ts` never overwrites a file whose sha256 differs from the one
  it last wrote (`.aha-skill-digests.json`); it reports `updatesAvailable` instead.
- Host verification (red lines 12/13/15): `verification-config.ts` (app-side per-repo settings,
  `configHash`), `verification-runner.ts` (shell command, process-tree kill, output redaction,
  `copyIgnored` with link checks) and `verification-service.ts` (serial queue, detached `_verify-*`
  worktree cleaned via `verify_worktree.cleanup`, records in `state.verifications`, gates used by
  `integration-service.ts` and review start). Commands come only from the settings UI, never from the repo.
- `worker-base-sync.ts` holds the Git steps of `manage_worker action="sync_base"` (PR 7C): an in-memory
  `merge-tree` pre-check, apply only while the worktree still holds that snapshot, restore on mismatch;
  a conflict never touches the worktree. `syncWorkerBase` in `worker-lifecycle-service.ts` owns the gates.
- `src/lib/orchestration-merge-guidance.ts` derives the Board's merge button state from the effective review
  policy and explains merge / Run-finish refusals in Chinese (PR U2); keep it in sync with the host gates.
- `cleanup-outbox.ts` in `electron/orchestration/` persists and retries only Git cleanup intents; `cleanup-git.ts` verifies ownership, worktree identity, liveness fences and branch CAS.
- `run-overview.ts` derives the Board overview (member lifecycle, delivery threads, visuals, alerts) and
  `board-assets.ts` resolves `Screenshot:` board lines by asset id inside the run's workspaces;
  renderer reads go through `src/lib/orchestration-transport.ts` (IPC today, remote-ready contract).
- `electron/swarm/` — Swarm 2.0 kernel, wired into `main.ts` since Phase S2: `swarm-service.ts` (members in
  4 states, board doorbells, ring breaker, turn delivery), `swarm-landing.ts` (sync / land / verify / exit blind
  review / `publish_to_main`), `swarm-http.ts` (loopback `/swarm/<tool>` + role checks), `swarm-mcp-server.cjs`
  (stdio MCP, separate from `aha-mcp-server.cjs`), state in its own `swarm-state.json`. It may import only the
  Golden Kernel allowlist in `scripts/check-architecture.mjs`. Tests: `tests/swarm-kernel.test.mjs` (scripted
  agents over the real MCP server); real-CLI acceptance: `node scripts/swarm-acceptance.mjs` (uses CLI quota).
- Swarm S2 wiring: `swarm-coordinator.ts` (coordinator prompt + `SwarmCoordinatorBridge`, which wakes the bound main
  conversation on `@coordinator` posts through `AgentSessionManager.wakeSwarm`), `swarm-view.ts` (renderer snapshots),
  `electron/ipc/swarm.ts` (`swarm:*` IPC + `swarm:member-timeline-patch`). A conversation becomes coordinator via
  `AgentSessionManager.setSwarm` (`/swarm`, `/teamwork`); its driver then mounts `swarm-mcp-server.cjs` instead of
  the v1 Aha MCP. `/teamwork` starts in `scoping`: `swarm(action="plan")` proposes the blueprint and `add` is refused
  until the person approves it. Renderer: `src/lib/swarm-transport.ts` / `swarm-client.ts` / `swarm-view-model.ts`
  and `src/components/swarm/` (the right panel's `Swarm` tab replaced the v1 `协作` board tab). Local visual harness:
  `screenshot/swarm-preview.html` (gitignored; capture with `screenshot/capture.cjs` and `ASV_URL`/`ASV_SHOTS`).
- Swarm member tiers: `swarm-autonomy.ts`. Members inherit the coordinator conversation's policy as a ceiling
  (`SwarmSession.memberCeiling`, kept in sync from `main.ts`); `swarm(add, policy)` may only lower it. Under
  `full-auto` the host auto-allows everything inside the member's own worktree and refuses only writes outside it,
  the main checkout / sibling worktrees, and host-owned Git steps (commit/reset/rebase/checkout/merge/push/stash).
  Codex members run at Codex `full-auto` (OS sandbox stays on); sandbox-less CLIs stay at `workspace-write` and the
  host answers their prompts. A tier change relaunches the member on the same conversation before its next turn.
- Swarm chat-first flow (S2.5): with `swarmAutoTeam` (default on) every plain main conversation mounts the Swarm MCP
  in lobby mode (`SwarmService.sessionCredentials`, one token per conversation) and starts a team itself via
  `start_swarm`; binding a Swarm then only rebinds the token (no process restart). Chat confirmations — blueprint
  (`swarm(action="approve_plan")`), merge (`publish_to_main(confirmHead)`), one-time grants (`swarm(action="grant")`) —
  count only inside a turn the person's own message started after the request (`requirePersonConfirmation`, fed by
  `AgentSessionManager.activeTurnOrigin`). Worktree/Git boundaries are never grantable. `swarmAutoCleanup` (default
  on) ends members and removes clean worktrees after publish (`SwarmLanding.cleanupAfterPublish`).
- `src/components/AgentSessionView.tsx` + `src/components/agent-session/` — headless Worker
  session UI; pure logic lives in `src/lib/worker-timeline-model.ts` and
  `src/lib/timeline-scroll-anchoring.ts`.
- Workstreams W2a wiring: `electron/workstream/` runs headless (store, tasks, space, runner, service, bridge,
  `workstream-view.ts` for renderer snapshots). D7: the Workstream host never verifies, merges or publishes; its MCP
  has no `verify` / `publish_to_main`, and the right panel only links task branches/worktrees to the `Changes` /
  `Worktrees` tabs for the person to review and merge by hand.
  The runner owns a per-agent single-writer stop fence (`stopInstance`, lifecycle holds for archive/interrupt);
  a runtime is released only on the driver's OS-level exit confirmation (`processExited` / `exitConfirmed`;
  a lost transport or a timed-out `close()` never counts), and outcome checks are refused while
  `hasLiveWriter`. A force-killed `InterruptAgent` marks the outcome unknown. `main.ts` wraps `SwarmService` hooks with `workstreamService.swarmHooks(...)`; nested Swarms
  never reach `SwarmCoordinatorBridge`. Sessions carry `workstreamId` (owner, D1) and `sessionRole`; only
  `sessionRole: 'orchestrator'` gets the Workstream MCP (no Swarm lobby; `onSessionIdle` / `wakeSession` /
  `onPersonTurn(submittedAt)`; legacy `onSwarmCoordinatorIdle` / `wakeSwarm` stay as aliases). Person
  confirmations count from the message's original `queuedAt`; host-composed text is a system turn.
  `WorkstreamSessionSync` persists the Orchestrator's `running` state and pushes its tier into the
  Workstream and its nested Swarms. With Workstreams on, sessions live in `<userData>/workstreams/agent-sessions.json`;
  the old `agent-sessions.json` is imported read-only once and never written. IPC: `electron/ipc/workstream.ts` (person identity
  only, strict zod); renderer: `src/lib/workstream-transport.ts` / `workstream-client.ts` / `workstream-ui-model.ts`
  and `src/components/workstream/`. `orchestration.workstreamsEnabled: false` is the rollback switch.
  Tests: `tests/workstream-{runtime-mcp,swarm-bridge,ipc-transport,ui-models}.test.mjs`.
- On Windows, Python `open(..., 'w')` writes CRLF; pass `newline='\n'` when scripting edits.
