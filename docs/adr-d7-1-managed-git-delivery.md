# ADR D7.1: Person-scoped managed Git delivery

- Status: accepted; M2 runtime integrated
- Supersedes: ADR D7 for Workstream and Swarm managed delivery only
- Scope: Workstreams and Swarms. Direct conversations keep their existing Git permissions.

## Context

D7 kept every sub-agent edit uncommitted and prohibited host-side integration. That made multi-agent
results entirely manual to assemble. Git Workflow 2.0 allows managed commits, branch pushes and
integration without restoring the retired v1 delivery pipeline or weakening worktree and writer
boundaries.

The ceiling is not a sandbox claim for an unrestricted terminal. It limits the five managed tools.
Managed sub-agents keep their native Git write restrictions, including shared refs, host-owned Git
commands, sibling worktrees and the main checkout.

## Decision

### Delivery remains agent-led

AhaStudio does not run host verification, blind review or a fixed validation pipeline. It does not
restore `sync`, `land`, `verify` or `publish_to_main`. Agents choose, run and interpret tests. The
host checks caller identity, policy, repository and branch identity, expected OIDs and observable
Git state.

Exactly five managed MCP tools exist on the Workstream and Swarm planes:

| Tool | Callers | Boundary |
| --- | --- | --- |
| `GitCommit` | Writer task agents and Swarm members | Own worktree and branch, explicit paths and expected HEAD; hooks run; no amend or arbitrary Git arguments |
| `GitPush` | Authorized writers and coordinators | Pinned source OID, authorized remote and destination; no force, deletion or implicit extra targets |
| `GitMergePreview` | Orchestrator or plain-Swarm coordinator | Read-only comparison and merge prediction |
| `GitMerge` | Orchestrator or plain-Swarm coordinator | `prepare` / `merge` / `continue` / `abort` / `finalize` in a host-owned `aha/integration/<id>` worktree; only `finalize` moves an authorized delivery target |
| `GitCleanup` | Orchestrator or plain-Swarm coordinator | Unified safe cleanup only; no force argument |

The person changes delivery settings and takes over or resumes integrations through person-only IPC,
never through agent tools. Nested Swarms use their owning Workstream's integration record and policy.

### Effective permission is recomputed for every call

The effective level is the intersection of the person's `gitDeliveryCeiling`, the requested task
goal, parent-session permissions, caller role, network permission and verified driver isolation.
Only a person request can raise the task goal.

- Records saved before D7.1 have no delivery config and remain `keep-changes`.
- New Workstreams and Swarms default to `local-commit`; a high ceiling alone never requests a push
  or target delivery.
- `local-commit` permits own-branch commits and integration-worktree merges.
- `push-branch` additionally permits authorized development or integration branch pushes.
- `deliver-target` additionally permits a coordinator to finalize and push an authorized target.
- Read-only callers and inherited-workspace writers receive no independent managed write capability.
- Unverified writer isolation keeps `keep-changes` and all pre-existing task abilities. The verified
  isolation registry starts empty; tests and future measured launch modes inject capabilities
  explicitly. No production driver mode is assumed verified.

### Side effects follow durable write-ahead records

`electron/agent-runtime/git-delivery-tools.ts` is the shared stateless engine. Workstream and Swarm
adapters resolve identity from their own records and persist integration records and per-agent
pending actions through their existing versioned stores before each Git side effect. A persistence
failure refuses the operation.

Startup reconciliation compares pending records with refs, HEAD, `MERGE_HEAD`, the index and, for a
push, the exact authorized remote ref. Completed operations are settled, conflicts remain
addressable, and unknown outcomes pause for the person. Recovery never repeats a commit, merge or
push speculatively, never recreates a same-named worktree, and never reclaims a person-taken-over
integration. Newer-version snapshots remain read-only with recovery writes disabled.

### Conflict handoff preserves the single writer

A conflict may be resolved by a temporary integration agent in the integration worktree. It can edit
files and run tests but cannot commit or push through managed tools. The coordinator archives or
kills it and waits for OS-level exit confirmation before `continue`, `abort` or `finalize`.
`finalize` requires the agent-verified current integration OID, an unchanged and unoccupied target,
and a clean target checkout when applicable.

### Cleanup has one safety proof

`GitCleanup`, Swarm kill and automatic cleanup, Workstream archive and runner reclamation use
`cleanupAgentWorktree`. Directory and branch removal are proved separately. A clean worktree or a
branch pushed only to its own upstream is not proof that work reached the delivery target. Dirty,
busy, unknown or unmerged results are kept with reasons. Forceful deletion remains a person-only UI
operation and is not exposed to agents.

## Consequences

- Coordinators can assemble and deliver multi-agent work inside person-defined limits without
  per-step approval prompts.
- Legacy projects do not gain write capabilities during upgrade, and missing isolation measurements
  do not block existing agent work.
- Integration state is small and recoverable; it does not duplicate diffs, Git history or a second
  orchestration runtime.
- A target push is a separate explicit managed operation after local finalization. The host still
  makes no claim that agent-reported verification is its own review.

## Validation

- `tests/git-m2-runtime.test.mjs` covers both planes, role and ceiling refusals, durable WAL ordering,
  restart reconciliation, takeover/resume and unified cleanup.
- `tests/workstream-swarm-git-e2e.test.mjs` exercises real Git worktrees, a bare remote, three
  integrated agents plus an unmerged fourth agent, a temporary integration agent and final cleanup.
- Existing `tests/git-m2-{policy,engine,regressions}.test.mjs` continue to cover the underlying Git
  primitives and adversarial cases.
