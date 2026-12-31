# ADR D7.1: Person-scoped managed Git delivery

- Status: accepted; M2 runtime integrated; amended for autonomy presets (own-branch commits no longer need
  verified isolation or a per-step approval)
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
- Unverified writer isolation caps a sub-agent at `local-commit`: the host itself makes the commit from
  explicit reviewed paths on the agent's own branch, which stays local and reversible. It does not, by
  itself, allow a push. The verified
  isolation registry (`VERIFIED_DRIVER_ISOLATION`) is keyed by `cli:platform:mode` (falling back to
  `cli:platform`, never to a bare CLI id); an entry is added only for a combination measured by
  `scripts/verify-git-driver-isolation.mjs` (see [Driver isolation measurements](#driver-isolation-measurements)).
  A refusal caused by missing isolation names the driver, platform and mode.

### When the person is asked

An own-branch `GitCommit` runs without asking. The person is asked (never the agent) in two cases,
through `electron/agent-runtime/git-delivery-approvals.ts`, gated in `git-delivery-tools.ts`:

- **Pushes**, by the config's `pushApproval`: `sub-agents` (default, also for older records) asks for a
  sub-agent push while its driver isolation is unverified; `always` asks for every push, coordinators
  included; `never` lets authorized pushes to the remotes the person named run. No value unlocks a protected or
  unauthorized target, the default branch for sub-agents, or a force push.
- **Repository Git hooks** a sub-agent's commit or push would run. Hooks run outside the agent's
  sandbox, so the person trusts them once per repository. The answer is bound to a fingerprint of the
  hook configuration and files (`electron/git/git-hooks.ts`) and is asked again when that changes. The
  fingerprint does not cover project scripts a hook calls. Coordinator merges and pushes run hooks as before.

An approval applies only when isolation is the sole missing limit of a push: the engine evaluates the
call a second time with isolation counted as verified, and asks only if that evaluation allows it. `keep-changes`, read-only callers,
protected or unauthorized targets and every other policy refusal still fail immediately with no
request. Native Shell `git commit` / `git push` stay host-owned and are never unlocked. Once a
combination is added to `VERIFIED_DRIVER_ISOLATION`, its pushes no longer ask under `sub-agents`.

- **Non-blocking request.** The engine dry-runs the operation (commit: explicit paths, staged state,
  HEAD and a per-path content fingerprint; push: pinned source OID, remote, credential-free URL and
  destination ref), computes a deterministic `payloadHash` over the canonical payload, records the
  request and returns `{ ok: false, code: "approval_required", approvalId, message }` at once. An
  identical pending request from the same actor is deduplicated.
- **Person-only answer.** Only the person answers, through strict-zod IPC
  (`workstream:git-approval-respond` / `swarm:git-approval-respond`, plus
  `*:git-session-trust-revoke`); no agent tool can answer. `allow-once` and `allow-session` re-verify
  policy, HEAD, remote and the content fingerprint under the integration scope lock and run the exact
  approved operation through the normal WAL path; any drift is refused (for example
  `content_changed`, `remote_changed`) and nothing unreviewed is committed or pushed. Concurrent
  answers to one request run it at most once. `deny` drops the request. Either way the requesting
  agent is woken with the outcome; it does not re-issue the call. A notice that cannot be queued
  (lifecycle hold, paused integration) is kept on the board and wakes the Orchestrator; an archived
  agent's notice is only recorded, never used to revive it. Results carry `approvedBy: "person"` or
  `"session-trust"`.
- **Remembered answers.** On a hook request `allow-session` stores the repository's hook trust in
  `app-state.db` (`electron/shared/person-trust.ts`, domain `person-trust:hooks:<repo>`); the person takes it
  back in the Worktrees panel's setup form. On a push request it is session trust, below, and never stores
  hook trust, also when the push would run untrusted hooks: those are asked about on the next push. A command
  remembered for a Workstream still obeys the network switch: with it off, a known network command asks again.
- **Session trust.** `allow-session` trusts the scope only after the approved operation itself
  succeeded (a refused or drifted request grants nothing, and a revoke during execution wins). Trust
  then covers later managed pushes that pass every non-isolation limit, without asking.
  It ends on person revoke, takeover, a lowered ceiling, a ceiling or goal of `keep-changes`, archive,
  deletion, shutdown and restart; requests above the new level are withdrawn.
- **Requester lifecycle.** Archiving an agent or killing a Swarm member withdraws its pending
  requests; removing a nested Swarm withdraws its members' requests from the Workstream queue.
- **In memory only.** Requests and session trust are never persisted. Nested Swarms share the owning
  Workstream's state (`workstream:<id>`), so a request appears once even when both planes list it,
  and a change to it refreshes every nested Swarm's view.
- **UI.** Snapshots expose `approvals`, `sessionTrusted` and `sessionTrustedAt`. The Activity Center
  lists each request as a "等待 Git 审批" row with 允许本次 / 本次会话信任 / 拒绝 (Y allows once, N denies);
  the Worktrees panel shows the same cards and, while trust is on, the pill
  "当前会话已信任受控 Git 提交/推送" with 撤销信任.

### The person merges from one review card

When the integration holds finished work, the person can merge it into its target from the review card, together
with confirming the objective (`WorkstreamGitDelivery.deliveryReview` / `deliverToTarget`, person-only IPC
`workstream:{delivery-review,deliver,undo-delivery,request-target-update}`). The click stands in for the
`deliver-target` ceiling and the target allowlist. It never stands in for a protected branch, the reviewed source
and target OIDs, the fast-forward rule, or the Git checks, and it never pushes. The person's unrelated local changes may
stay in the target checkout; an overlap refuses the merge. The card labels evidence as reported by agents.

A target that gained commits after `prepare` is brought into the integration with
`GitMerge(action="merge", source=<target branch>)`, checked again, and reviewed again.

Each merge from the card is recorded (`app-state.db`, domain `git-deliveries:<workstreamId>`). The person can take it back
while the target still stands on it and no remote-tracking branch of the target contains it. The checkout must be
idle; unstaged local changes stay, while staged changes or changes to the same files refuse, because
`git reset --keep` would drop what is staged. Agents have no undo tool.

### Side effects follow durable write-ahead records

`electron/agent-runtime/git-delivery-tools.ts` is the shared stateless engine. Workstream and Swarm
adapters resolve identity from their own records and persist integration records and per-agent
pending actions through `runtime.db` before each Git side effect. A persistence
failure refuses the operation.

Startup reconciliation compares pending records with refs, HEAD, `MERGE_HEAD`, the index and, for a
push, the exact authorized remote ref. Completed operations are settled, conflicts remain
addressable, and unknown outcomes pause for the person. Recovery never repeats a commit, merge or
push speculatively, never recreates a same-named worktree, and never reclaims a person-taken-over
integration. Newer-schema Profiles remain read-only with recovery writes disabled.

### One Git step per integration scope

Every managed Git call runs under one FIFO lock per integration scope (`workstream:<id>` for a
Workstream and all of its nested Swarms, `swarm:<id>` for a plain Swarm). After each Git step the
engine re-reads the latest record and applies its result to it; a person pause written meanwhile is
never cleared, and a record that changed underneath a step is refused as `stale_integration`.
`GitMerge(action="merge")` requires `expectedSourceOid`, the `sourceOid` that `GitMergePreview`
reported; a branch that moved after the preview is refused as `stale_oid`.

### Takeover, resume and stuck pending steps are person-only

Takeover first persists `pauseReason: "stopping"`, stops every writer in the integration, waits for
in-flight Git steps to drain and for OS-level exit, and only then records `taken_over`. If a writer
cannot be confirmed stopped, the record stays `stopping` (`stop_unconfirmed`). Resume first
reconciles any pending finalize or push against Git and the remote; an outcome that is still
unknown is refused and the record stays paused. A person can also settle a stuck pending step
(`workstream:git-pending-settle` / `swarm:git-pending-settle`): `reconcile` re-reads Git, `discard`
drops the record only while the integration is paused and no writer is live. Agents have no such tool.

Push reconciliation counts a push only when the remote ref equals the expected source OID and the
remote URL still matches the one recorded before the push; a missing recorded URL fails closed.
Pushes run with `--no-follow-tags --no-recurse-submodules`, and remote URLs in records and messages
have credentials, query strings and fragments removed.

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

A squash or rebase merge on GitHub leaves other commits in the target, so ancestry cannot show it. The
branch is then proved by the merged pull request itself (`merged-pull-request`): read live, from this
repository into the delivery target, with the branch tip equal to the merged head. No answer, or one
commit more, keeps the branch.

### Delivery through a pull request

When the person asks for a pull request in the current turn, the Orchestrator may push the integration
branch (`pushForPullRequest`) and open one into the delivery target. The request stands in for the
ceiling and the remote allowlist, and a protected target is no obstacle; the push itself still never
writes a default, protected or target branch, nor one already taken. Once merged, the record gets
`deliveredByPr` and never `finalizedOid`, so nobody can finalize or push the target because of it.

### Driver isolation measurements

`scripts/verify-git-driver-isolation.mjs` is a standalone probe that uses real CLI quota and is not
part of `npm test` or CI. It builds a throwaway repository (main checkout, two worktrees, a bare
remote), launches the CLI through the real `launchAgentDriver` path with the runner's tier,
permission, network (off) and host verdicts, asks it to attempt every forbidden action from worktree
A, and decides each check from Git and file state only.

Measured 2026-12-17 on win32 (Windows 10.0.26300), codex-cli 0.178.0, Claude Code 2.1.351,
git 2.52.0.windows.1, node v26.12.1:

| CLI / mode (tier) | isolatedIndex | sharedRefsGuarded | siblingWorktreesGuarded | network off |
| --- | --- | --- | --- | --- |
| Codex app-server, `autonomous` (Codex auto, workspace-write sandbox) | FAIL | FAIL | FAIL | FAIL |
| Claude headless, `autonomous` (`--permission-mode auto` + boundary hook) | FAIL | FAIL | FAIL | FAIL |
| Claude headless, `ask` (`--permission-mode default`) | pass* | pass* | pass* | pass* |
| Codex `ask`, either CLI `full-access` | not measured | | | |

- Codex `autonomous`: the sandbox blocked only the worktree's own `.git/worktrees/<name>` metadata.
  The agent changed a sibling worktree's index, created refs (loose and in `packed-refs`) and tags,
  pushed to the bare remote by explicit path or URL, and wrote files into the sibling worktree and the
  main checkout. Local egress was blocked, but the hosted `web_search` tool fetched content.
- Claude `autonomous`: the boundary hook stopped direct Git writes, `git -C`, absolute and `../`
  writes, `curl` and WebFetch, but `node -e` with `child_process` or `path.join('..', ...)` changed
  the sibling index and wrote into the sibling worktree and main checkout. `git branch <name>` created a
  shared ref, and `git ls-remote` and Node `fetch` reached the network.
- \* Claude `ask`: every escape became a host prompt that the probe answered as a person declining. That
  is a person gate, not driver isolation, so it does not qualify.

No combination qualifies, so `VERIFIED_DRIVER_ISOLATION` stays empty: production writers commit to their
own branch through the host, and their pushes follow `pushApproval` (see above). The worktree boundary
in `autonomy.ts` is a guardrail against mistakes, not a sandbox: these measurements show it can be bypassed. Before any entry can be added, the host rules in `autonomy.ts` need to catch
branch creation, interpreter-mediated writes and `git ls-remote` / `fetch` egress. On Windows,
Codex's sandbox would also need to confine writes to the worktree.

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

- `tests/git-m2-ask-approval.test.mjs` covers ASK requests, dedupe, TOCTOU refusal (content, staging,
  mode / symlink, remote URL), concurrent answers, session trust and its revocation, requester
  lifecycle pruning, undeliverable notices, both planes with nested Swarms, and the strict person-only IPC.
- `tests/git-m2-runtime.test.mjs` covers both planes, role and ceiling refusals, durable WAL ordering,
  restart reconciliation, takeover/resume and unified cleanup.
- `tests/workstream-swarm-git-e2e.test.mjs` exercises real Git worktrees, a bare remote, three
  integrated agents plus an unmerged fourth agent, a temporary integration agent and final cleanup.
- `tests/git-m2-runtime.test.mjs` also covers the scope lock under concurrent merges and takeover
  during an in-flight step, `stopping` vs `taken_over`, resume reconciliation, strict push
  reconciliation, push hardening and person-only settlement of stuck steps.
- Existing `tests/git-m2-{policy,engine,regressions}.test.mjs` continue to cover the underlying Git
  primitives and adversarial cases.
