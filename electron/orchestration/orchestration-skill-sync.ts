import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { ORCHESTRATION_PLAYBOOK_NAMES, ORCHESTRATION_PLAYBOOKS } from './orchestration-playbooks.js';
import type { IntegratedWorkerCliId } from './worker-launch-catalog.js';

export const ORCHESTRATION_SKILL_NAME = 'orchestration';

export const ORCHESTRATION_SKILL_MARKDOWN = `---
name: orchestration
description: Coordinate autonomous multi-agent workers, isolated Git worktrees, mailboxes, permission approvals, and terminals via the aha CLI. Use when decomposing work across parallel coding agents (claude, codex, gemini, opencode, antigravity, grok), inspecting or steering workers, or reporting worker completion.
---

# Multi-Agent Orchestration Guide (\`aha orchestration\` & Native MCP Tools)

Use native AhaStation MCP tools when available, or fall back to \`aha orchestration\`, \`aha terminal\`, and \`aha worktree\` to coordinate parallel AI coding workers inside AhaStation. This file indexes the mechanisms; \`playbooks/\` holds the strategy.

## Native MCP Tools (Preferred When Mounted)

- Coordinator tools: \`list_coding_agents\`, \`delegate_task\`, \`team_status\`, \`team_wait\`, \`message_worker\`, \`manage_worker\`, \`reconcile_worker\`, \`inspect_worker_diff\`, \`verify_worker\`, \`integrate_worker\`, \`inspect_run_diff\`, \`finalize_run_integration\`.
- Worker tools: \`ask_coordinator\`, \`report_done\` (plus \`delegate_task\` / \`team_wait\` when sub-workers are permitted).
- Review, host verification, integration, Run branch and confirmation mechanics: \`references/review-and-integration.md\`.

## Hard Rules (Enforced by AhaStation)

- A Worker's task settles only through \`report_done\` (or \`worker-done\`); a finished turn is not completion.
- Reviews run on a frozen snapshot in a detached worktree, on a CLI that avoids every author CLI; author reports are firewalled from reviewers.
- Host verification runs only person-confirmed commands from AhaStation settings on an immutable snapshot; under \`required\` policy it gates review start, integration (including L0) and Run finalization.
- L1/L2 snapshots integrate only after a passing review (strict policy) or with \`skipReviewReason\`, \`expectedSnapshotOid\` and a passed host verification record (coordinator policy). The default \`auto\` policy is coordinator only for repositories with a required host verification command.
- Autonomous integration targets the isolated Run branch \`aha/run/<runId>\`; publishing to main needs human confirmation, unless the person enabled local auto-publish and every machine gate passed (never pushes).
- After the review limit, one salvage handoff earns one more rework and review round; then the person decides.
- One writer per worktree; a delivery with an unknown result is never re-sent, and continuing, restarting or abandoning it needs a verdict backed by \`reconcile_worker\` evidence.

## Strategy Playbooks

Read the matching playbook before acting; they are guidance, not rules.
- \`playbooks/triage-ladder.md\` — Step 0 before any delegation: S0 → S1 → multi-agent, three veto gates, topologies, agent/model/effort choice.
- \`playbooks/advisor.md\` — one heterogeneous read-only second opinion, with forwarded skills.
- \`playbooks/dual-blind.md\` — two blind heterogeneous read-only diagnoses for unknown root causes or risky designs.
- \`playbooks/review-verify.md\` — when to review, review requests, verification, the four-section brief before main.
- \`playbooks/handoff-briefing.md\` — delegation briefs, when and how to hand off, handoff notes.
- \`playbooks/rework-escalation.md\` — rework rounds, the salvage handoff, base drift and merge conflicts (\`sync_base\`), when to ask the person, permission auto-answers, unknown results.
- \`playbooks/swarm-teamwork.md\` — large multi-wave teamwork, Hybrid \`@owner\` handoffs, Swarm exploration (\`allowSubWorkers\`), \`@role\` doorbell discipline, and wave convergence.

## Core Coordinator Loop (CLI)

0. **Inspect available Coding Agents, specialties, and idle panes**:
   \`\`\`bash
   aha orchestration agents
   \`\`\`

1. **Launch autonomous workers** (creates a task, optional isolated Git worktree, background agent terminal, and injects the task preamble):
   \`\`\`bash
   aha orchestration worker-start --spec "<clear, self-contained task specification>" --agent claude
   # Optional model/effort & placement flags:
   aha orchestration worker-start --spec "<spec>" --agent codex --model gpt-5.4 --effort high
   aha orchestration worker-start --spec "<spec>" --agent gemini --no-worktree
   aha orchestration worker-start --spec "<spec>" --context "Decision already agreed" --constraint "Keep the API" --file src/main.ts --acceptance "Run npm test"
   aha orchestration worker-start --spec "<spec>" --context-file ./background.md --constraint "Keep the API" --constraint "Preserve Windows support"
   \`\`\`
   Use either --context or --context-file (64 KiB read limit). The value - reads from stdin. Repeat --constraint and --file for multiple items.

2. **Wait reactively for worker events** (never poll in a \`sleep\` loop):
   \`\`\`bash
   aha orchestration check --wait
   \`\`\`
   \`check --wait\` wakes immediately on:
   - Worker completion/failure reports (\`worker_done\` via \`task-done\` / \`task-fail\` / \`worker-done\`)
   - Worker questions (\`ask --wait\`)
   - Held permission approval requests (\`perm_...\`)
   - Automatic turn-stop escalations (when a worker stops its turn without reporting)

3. **Respond, steer, or reactivate**:
   - Answer a worker question:
     \`\`\`bash
     aha orchestration reply --id <msg_id> --body "<answer>"
     \`\`\`
   - Approve or deny a held tool permission request:
     \`\`\`bash
     aha orchestration approve --id <perm_id>
     aha orchestration deny --id <perm_id> --reason "<why and what to do instead>"
     \`\`\`
   - Inspect a worker's live or archived terminal output:
     \`\`\`bash
     aha orchestration worker-show --dispatch <ctx_id>
     aha orchestration worker-read --dispatch <ctx_id> --screen
     \`\`\`
   - Steer an active worker OR reactivate a settled worker in its existing worktree:
     \`\`\`bash
     aha orchestration send --to dispatch:<ctx_id> --subject "Follow-up" --body "<instructions>"
     \`\`\`

4. **Release or stop workers when finished**:
   \`\`\`bash
   # Clean up settled worker's pane and owned Git worktree (refuses if worktree is dirty unless --force):
   aha orchestration worker-release --dispatch <ctx_id>
   # Abort an active stuck worker immediately:
   aha orchestration worker-stop --dispatch <ctx_id> --reason "Superseded"
   \`\`\`

## Worker Responsibilities

When running inside a dispatched worker terminal:
- Ask blocking questions instead of guessing:
  \`aha orchestration ask --question "<question>" --wait --capability <cap>\`
- Report completion when finished:
  \`aha orchestration task-done --dispatch <ctx_id> --summary "<what changed and how verified>" --capability <cap>\`
- Report failure if blocked:
  \`aha orchestration task-fail --dispatch <ctx_id> --summary "<root cause>" --capability <cap>\`

## Reference Guides

- \`references/workers.md\` — \`worker-start\`, 6-CLI \`--model\`/\`--effort\` flags, \`worker-read\`, \`send\` follow-up reactivation, \`worker-release\`, and \`worker-stop\`.
- \`references/messaging.md\` — Mailboxes, \`check --wait\`, \`send\`, \`ask\`, \`reply\`, and turn-stop synthetic escalations.
- \`references/approvals.md\` — Hook-held permission interception and remote \`approve\` / \`deny\`.
- \`references/tasks-and-gates.md\` — Explicit \`run\` & \`task\` DAGs and human \`gate-create\` / \`gate-resolve\`.
- \`references/terminals-and-worktrees.md\` — Companion \`aha terminal\` and \`aha worktree\` commands.
- \`references/review-and-integration.md\` — Report metadata, \`reviewOf\` / \`reviewRun\`, \`integrate_worker\` targets, \`finalize_run_integration\`, and \`chat-and-guard\` confirmation.
`;

export const ORCHESTRATION_SKILL_REFERENCES: Record<string, string> = {
  'workers.md': `# Autonomous Workers (\`worker-start\` / \`worker-*\`)

## Launching Workers
\`\`\`bash
aha orchestration worker-start \\
  --spec "Implement feature X and run tests" \\
  --title "Feature X" \\
  --agent claude \\
  --model claude-sonnet-4-6 \\
  --effort high
\`\`\`

### Supported Agents & \`--model\` / \`--effort\` Catalog
- \`claude\`: \`--model <id>\`, \`--effort low|medium|high|xhigh|max\` (effort not supported on Haiku models)
- \`codex\`: \`--model <id>\`, \`--effort minimal|low|medium|high|xhigh|max|ultra\`
- \`gemini\`: \`--model <id>\` (\`--effort\` not supported)
- \`opencode\`: \`--model <provider/model>\` (\`--effort\` not supported)
- \`antigravity\`: \`--model <id>\`, \`--effort low|medium|high|xhigh|max\`
- \`grok\`: \`--model <id>\`, \`--effort low|medium|high|xhigh\`

### Worktree Placement
- By default in a Git repository, \`worker-start\` creates an isolated Git worktree and branch (\`aha/worker/<slug>\`).
- Pass \`--no-worktree\` (or \`--worktree current\`) to run in the current directory without creating a worktree.
- Pass \`--branch <name>\` and \`--base-branch <ref>\` to control branch creation.
- Pass \`--terminal <ptyId>\` to reuse an existing idle agent pane instead of spawning a new terminal.
- Pass \`--keep-open\` to retain the terminal tab after release.

## Inspection, Follow-Up, and Cleanup
- \`aha orchestration worker-list\` — List active and settled workers.
- \`aha orchestration worker-show --dispatch <ctx_id>\` — Inspect stage, lineage, model, worktree, and open approvals.
- \`aha orchestration worker-read --dispatch <ctx_id> [--screen | --cursor <n> --limit <chars>]\` — Read live screen or incremental/archived transcript.
- \`aha orchestration send --to dispatch:<ctx_id> --subject "Fix edge case" --body "..."\` — If \`ctx_id\` already settled, automatically creates a follow-up dispatch (\`processGeneration + 1\`) in the worker's existing pane (or respawns in its worktree) and transfers custody.
- \`aha orchestration worker-keep-open --dispatch <ctx_id>\` — Keep worker pane open.
- \`aha orchestration worker-release --dispatch <ctx_id> [--keep-pane] [--keep-worktree] [--force]\` — Release settled worker resources safely.
- \`aha orchestration worker-stop --dispatch <ctx_id> [--remove-worktree] [--force]\` — Terminate an active worker.
`,
  'messaging.md': `# Mailboxes, Questions, and Turn-Stop Escalations

## Reading Mail
\`\`\`bash
aha orchestration check --wait
aha orchestration check --peek
aha orchestration inbox --unread
\`\`\`

## Sending & Broadcasting
\`\`\`bash
aha orchestration send --to dispatch:<ctx_id> --subject "Update" --body "..."
aha orchestration send --to '@workers' --subject "Shared context" --body "..."
aha orchestration send --to '@all' --subject "Announcement" --body "..."
\`\`\`
*(In PowerShell, always quote \`'@workers'\` and \`'@all'\` to prevent splatting.)*

## Blocking Questions (\`ask\` / \`reply\`)
Workers ask their coordinator or parent worker:
\`\`\`bash
aha orchestration ask --question "Should we keep v1 compatibility?" --options "yes,no" --wait --capability <cap>
\`\`\`
Coordinator replies:
\`\`\`bash
aha orchestration reply --id <msg_id> --body "yes"
\`\`\`

## Turn-Stop Synthetic Escalations
If an active worker finishes its turn, errors, or waits for input without calling \`task-done\` / \`worker-done\` / \`ask\`, AhaStation automatically captures the last lines of its terminal screen and delivers a synthetic \`escalation\` message to wake the parent's \`check --wait\`, without prematurely failing the dispatch.
`,
  'approvals.md': `# Remote Permission Approvals (\`approve\` / \`deny\`)

When a worker triggers a permission hook (\`PermissionRequest\`, \`BeforeTool\`, or gated \`PreToolUse\`), AhaStation holds the hook request open and delivers an urgent \`escalation\` with an \`approvalId\` (\`perm_...\`) to the parent coordinator.

Approve or deny from the coordinator terminal, the active parent worker, or the desktop UI. An expired application approval is denied. Gemini CLI's standard \`BeforeTool\` event reports activity. Native confirmation remains in the Gemini terminal unless the event explicitly carries a confirmation request.

## Approving a Tool Call
\`\`\`bash
aha orchestration approve --id <perm_id>
\`\`\`

## Denying a Tool Call with Guidance
\`\`\`bash
aha orchestration deny --id <perm_id> --reason "Do not drop the table; add a migration instead."
\`\`\`
`,
  'tasks-and-gates.md': `# Runs, Task DAGs, and Decision Gates

## Explicit Runs & Tasks
\`\`\`bash
aha orchestration run-create --objective "Refactor auth subsystem"
aha orchestration task-create --id task_schema --spec "Add session schema"
aha orchestration task-create --id task_api --deps task_schema --spec "Update auth endpoints"
aha orchestration task-list
aha orchestration task-show --id task_api
\`\`\`

## Human Decision Gates
\`\`\`bash
aha orchestration gate-create --task task_api --question "Approve public API break?" --options "approve,reject"
aha orchestration gate-resolve --id <gate_id> --resolution "approve"
\`\`\`
`,
  'terminals-and-worktrees.md': `# Companion Terminal & Worktree Commands

## \`aha terminal\`
\`\`\`bash
aha terminal list
aha terminal show --id <ptyId>
aha terminal read --id <ptyId> --screen
aha terminal read --id <ptyId> --cursor 0 --limit 8000
aha terminal send --id <ptyId> --text "npm test" --submit
aha terminal wait --id <ptyId> --for tui-idle --timeout-ms 30000
\`\`\`

## \`aha worktree\`
\`\`\`bash
aha worktree list
aha worktree create --branch feat/auth-refactor --agent claude
aha worktree remove --path <worktreePath>
\`\`\`
`,
  'review-and-integration.md': `# Review, Integration, and Confirmation Mechanics

## Report Metadata
When a worker calls \`report_done\`, AhaStation attaches real diff metrics, \`snapshotOid\`, review tier (\`L0\` / \`L1\` / \`L2\`), and a \`recommendedNextStep\` hint. \`inspect_worker_diff\` returns the full unified diff.

## Snapshot Reviews (\`reviewOf\` / \`reviewRun\`)
- \`delegate_task(reviewOf="<@role or dispatchId>", reviewFocus="...")\` avoids every author CLI, freezes the Git snapshot into a fresh detached review worktree, firewalls the author's reports, and requires an explicit \`verdict\` (\`pass\` | \`reject\`). Any P0/P1 finding or workspace mutation forces \`reject\`.
- Several \`reviewOf\` reviewers may run in parallel on the same snapshot with distinct \`reviewFocus\` values.
- \`delegate_task(reviewRun=true, reviewFocus="...")\` reviews the combined Run diff, avoiding all integrated author CLIs.
- Reviews are limited to 2 rounds per Worker; after that the review is escalated.

## Host Verification (\`verify_worker\` / \`worker-verify\`)
- Verification commands live per repository in AhaStation settings (never read from repo files); Coordinators and Workers cannot add or modify commands. Each record binds a \`snapshotOid\` and \`configHash\`; changing either invalidates older records.
- Under \`required\` or \`advisory\` policy, \`report_done(completed)\` automatically queues verification in a detached \`_verify-*\` worktree. You can also queue manually with \`verify_worker(role="<@role>")\`, \`verify_worker(run=true)\`, or \`aha orchestration worker-verify\`.
- Each verification posts its result once to \`@coordinator\` and never wakes Workers. Under \`required\`, a passing record is required before per-Worker review start, \`integrate_worker\` (including L0), and \`finalize_run_integration\` (on the \`aha/run/<runId>\` head); under \`coordinator\` review policy, skipping an L1/L2 review always requires a passing record regardless of verification policy.

## Integration
- \`integrate_worker(role="<@role>", mode="squash", releaseAfter=true)\` squash-merges the server-approved snapshot as one commit and releases panes. It removes only clean author worktrees and safely deletable \`aha/worker/*\` branches.
- \`targetBranch\` defaults to \`"auto"\`: automatic dispatch mode stages to the Run branch \`aha/run/<runId>\`; other modes need human confirmation for direct integration into a clean main; a dirty main always routes to the Run branch without touching local edits.
- \`inspect_run_diff\` shows the combined Run diff. With an active \`aha/run/<runId>\` branch and a clean main workspace, \`finalize_run_integration(mode="squash")\` promotes the Run into main after human confirmation and cleans up the \`_run-*\` worktree and \`aha/run/*\` branch.

## \`chat-and-guard\` Confirmation
1. Register each worker plan with \`delegate_task(confirmed: false)\` (no spawn). Pass \`authorizeReviews: true\` to pre-authorize the Run's later \`reviewOf\` / \`reviewRun\` dispatches.
2. Confirm role, Coding Agent, task, and worktree isolation with the user in one short sentence (mention review pre-authorization if requested).
3. After the user replies, call \`delegate_task(confirmed: true)\` with the original proposal ID. Matching plans in that turn start in parallel and inherit omitted context fields.
`,
};

export interface SkillProviderTarget {
  provider: IntegratedWorkerCliId | 'shared';
  skillDir: string;
}

export interface SyncOrchestrationSkillsOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

interface SkillSyncReport {
  updatedFiles: string[];
  /** Files left as found on disk: edited by the user or owned by another tool. */
  skippedFiles: string[];
  /** Kept user edits whose bundled version changed since AhaStation last wrote them. */
  updatesAvailable: string[];
  /** Retired managed files deleted because they were still unmodified. */
  removedFiles: string[];
}

export interface SyncOrchestrationSkillsResult extends SkillSyncReport {
  skillName: string;
  targets: SkillProviderTarget[];
  /** Per target, the directory that actually holds AhaStation's skill (the fallback when another owner holds `orchestration`). */
  installedSkillDirs: SkillProviderTarget[];
  failedTargets: Array<SkillProviderTarget & { error: string }>;
}

/**
 * Records the sha256 of the content AhaStation last wrote per managed file. A file that no longer
 * matches it was edited by the user (or belongs to another owner) and is never overwritten.
 */
const SKILL_MANIFEST_FILE = '.aha-skill-digests.json';
const MANAGED_SKILL_FILE = /^(?:SKILL\.md|(?:references|playbooks)\/[A-Za-z0-9._-]+\.md)$/;

function parseSkillManifest(text: string | undefined): Record<string, string> {
  if (!text) return {};
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    // A corrupt marker cannot establish ownership of existing content.
    return {};
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return {};
  return Object.fromEntries(
    Object.entries(decoded).filter(
      (entry): entry is [string, string] => MANAGED_SKILL_FILE.test(entry[0]) && /^[0-9a-f]{64}$/.test(String(entry[1]))
    )
  );
}

function bundledSkillFiles(entryMarkdown: string): [string, string][] {
  return [
    ['SKILL.md', entryMarkdown],
    ...Object.entries(ORCHESTRATION_SKILL_REFERENCES).map(([name, content]): [string, string] => [`references/${name}`, content]),
    ...Object.entries(ORCHESTRATION_PLAYBOOKS).map(([name, content]): [string, string] => [`playbooks/${name}`, content]),
  ];
}

function readOptional(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function digest(content: string): string {
  return createHash('sha256').update(content).digest('hex');
}

function writeManagedFile(filePath: string, content: string, create: boolean): void {
  mkdirSync(dirname(filePath), { recursive: true });
  if (create) {
    writeFileSync(filePath, content, { encoding: 'utf8', flag: 'wx' });
    return;
  }
  const temp = `${filePath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(temp, filePath);
  } finally {
    rmSync(temp, { force: true });
  }
}

export function resolveSkillInstallTargets(
  options: SyncOrchestrationSkillsOptions = {}
): SkillProviderTarget[] {
  const home = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const targets: SkillProviderTarget[] = [];
  const seenDirs = new Set<string>();

  const addTarget = (provider: SkillProviderTarget['provider'], skillDir: string) => {
    const normalized = skillDir.replace(/\\/g, '/').toLowerCase();
    if (seenDirs.has(normalized)) return;
    seenDirs.add(normalized);
    targets.push({ provider, skillDir });
  };

  // Canonical shared Agents skill root (read natively by Codex & OpenCode).
  addTarget('shared', join(home, '.agents', 'skills', ORCHESTRATION_SKILL_NAME));

  // Codex explicit CODEX_HOME override if configured.
  if (env.CODEX_HOME?.trim()) {
    addTarget('codex', join(env.CODEX_HOME.trim(), 'skills', ORCHESTRATION_SKILL_NAME));
  }

  // OpenCode ~/.config/opencode/skills when OpenCode config dir is used or requested.
  const opencodeConfigDir = join(home, '.config', 'opencode');
  if (existsSync(opencodeConfigDir)) {
    addTarget('opencode', join(opencodeConfigDir, 'skills', ORCHESTRATION_SKILL_NAME));
  }

  // Claude Code
  const claudeRoot = env.CLAUDE_CONFIG_DIR?.trim() || join(home, '.claude');
  addTarget('claude', join(claudeRoot, 'skills', ORCHESTRATION_SKILL_NAME));

  // Gemini CLI
  const geminiRoot = env.GEMINI_CLI_HOME?.trim() || join(home, '.gemini');
  addTarget('gemini', join(geminiRoot, 'skills', ORCHESTRATION_SKILL_NAME));

  // Antigravity (agy)
  addTarget('antigravity', join(home, '.gemini', 'config', 'skills', ORCHESTRATION_SKILL_NAME));

  // Grok CLI
  const grokRoot = env.GROK_HOME?.trim() || join(home, '.grok');
  addTarget('grok', join(grokRoot, 'skills', ORCHESTRATION_SKILL_NAME));

  return targets;
}

function syncSkillDirectory(
  skillDir: string,
  entryMarkdown: string,
  report: SkillSyncReport
): { entrySkipped: boolean } {
  const files = bundledSkillFiles(entryMarkdown);
  const markerPath = join(skillDir, SKILL_MANIFEST_FILE);
  const marker = readOptional(markerPath);
  const known = parseSkillManifest(marker);
  // Keeps a user's edit and flags it only when the bundled content moved past what AhaStation last wrote.
  const keepUserFile = (filePath: string, name: string, content: string) => {
    report.skippedFiles.push(filePath);
    if (known[name] !== undefined && known[name] !== digest(content)) report.updatesAvailable.push(filePath);
  };
  const entryPath = join(skillDir, 'SKILL.md');
  const entry = readOptional(entryPath);
  // A changed SKILL.md stays ours (a user edit, kept by the loop below) only if AhaStation wrote it
  // before and it still describes AhaStation; otherwise another tool such as Orca owns the directory.
  const foreignEntry = entry !== undefined && entry !== entryMarkdown && digest(entry) !== known['SKILL.md'] &&
    (known['SKILL.md'] === undefined || !entry.includes('AhaStation'));
  if (foreignEntry) {
    report.skippedFiles.push(entryPath);
    return { entrySkipped: true };
  }
  const next: Record<string, string> = {};
  for (const [name, content] of files) {
    const filePath = join(skillDir, name);
    const existing = readOptional(filePath);
    if (existing === content) {
      next[name] = digest(content);
      continue;
    }
    if (existing !== undefined && digest(existing) !== known[name]) {
      keepUserFile(filePath, name, content);
      if (known[name] !== undefined) next[name] = known[name];
      continue;
    }
    try {
      writeManagedFile(filePath, content, existing === undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      report.skippedFiles.push(filePath);
      continue;
    }
    report.updatedFiles.push(filePath);
    next[name] = digest(content);
  }
  const bundledNames = new Set(files.map(([name]) => name));
  for (const [name, hash] of Object.entries(known)) {
    if (bundledNames.has(name)) continue;
    const filePath = join(skillDir, name);
    const existing = readOptional(filePath);
    // A retired file is removed only while it still holds exactly what AhaStation wrote.
    if (existing !== undefined && digest(existing) === hash) {
      rmSync(filePath, { force: true });
      report.removedFiles.push(filePath);
    }
  }
  const nextMarker = JSON.stringify(next);
  if (marker !== nextMarker) writeManagedFile(markerPath, nextMarker, false);
  return { entrySkipped: false };
}

export const AHA_ORCHESTRATION_FALLBACK_SKILL_NAME = 'aha-orchestration';

function buildFallbackSkillMarkdown(): string {
  return ORCHESTRATION_SKILL_MARKDOWN.replace(
    /^---\r?\nname:\s*orchestration\r?\n/,
    `---\nname: ${AHA_ORCHESTRATION_FALLBACK_SKILL_NAME}\n`
  );
}

export function syncBundledOrchestrationSkills(
  options: SyncOrchestrationSkillsOptions = {}
): SyncOrchestrationSkillsResult {
  const targets = resolveSkillInstallTargets(options);
  const report: SkillSyncReport = { updatedFiles: [], skippedFiles: [], updatesAvailable: [], removedFiles: [] };
  const installedSkillDirs: SkillProviderTarget[] = [];
  const failedTargets: SyncOrchestrationSkillsResult['failedTargets'] = [];
  const fallbackMarkdown = buildFallbackSkillMarkdown();

  for (const target of targets) {
    try {
      const { entrySkipped } = syncSkillDirectory(target.skillDir, ORCHESTRATION_SKILL_MARKDOWN, report);
      if (!entrySkipped) {
        installedSkillDirs.push(target);
        continue;
      }
      // When another tool (e.g. Orca) or the user owns `orchestration/SKILL.md`, keep it untouched
      // and publish `aha-orchestration` alongside it so AhaStation coordinators still discover `aha`.
      const fallbackDir = join(dirname(target.skillDir), AHA_ORCHESTRATION_FALLBACK_SKILL_NAME);
      if (!syncSkillDirectory(fallbackDir, fallbackMarkdown, report).entrySkipped) {
        installedSkillDirs.push({ provider: target.provider, skillDir: fallbackDir });
      }
    } catch (error) {
      failedTargets.push({ ...target, error: error instanceof Error ? error.message : String(error) });
    }
  }

  return { skillName: ORCHESTRATION_SKILL_NAME, targets, installedSkillDirs, failedTargets, ...report };
}

export function listBundledSkills(options: SyncOrchestrationSkillsOptions = {}) {
  return {
    skills: [
      {
        name: ORCHESTRATION_SKILL_NAME,
        description:
          'Coordinate autonomous multi-agent workers, Git worktrees, mailboxes, approvals, and terminals.',
        references: Object.keys(ORCHESTRATION_SKILL_REFERENCES),
        playbooks: [...ORCHESTRATION_PLAYBOOK_NAMES],
        targets: resolveSkillInstallTargets(options),
      },
    ],
  };
}

function lookupBundledDocument(reference: string): { reference: string; content: string } | null {
  const match = /^(?:(references|playbooks)\/)?([^/]+)$/.exec(reference.trim().replace(/\\/g, '/'));
  if (!match) return null;
  const [, folder, file] = match;
  const playbooks: Record<string, string> = ORCHESTRATION_PLAYBOOKS;
  if (folder !== 'playbooks' && Object.hasOwn(ORCHESTRATION_SKILL_REFERENCES, file)) {
    return { reference: file, content: ORCHESTRATION_SKILL_REFERENCES[file] };
  }
  if (folder !== 'references' && Object.hasOwn(playbooks, file)) {
    return { reference: `playbooks/${file}`, content: playbooks[file] };
  }
  return null;
}

export function getBundledSkillContent(
  input: { name?: string; reference?: string; full?: boolean } = {}
): {
  name: string;
  reference: string | null;
  content: string;
} {
  const name = input.name?.trim() || ORCHESTRATION_SKILL_NAME;
  if (name !== ORCHESTRATION_SKILL_NAME && name !== AHA_ORCHESTRATION_FALLBACK_SKILL_NAME) {
    throw new Error(`Unknown bundled skill: ${name}`);
  }
  const baseMarkdown =
    name === AHA_ORCHESTRATION_FALLBACK_SKILL_NAME
      ? buildFallbackSkillMarkdown()
      : ORCHESTRATION_SKILL_MARKDOWN;
  if (input.reference?.trim()) {
    const found = lookupBundledDocument(input.reference);
    if (!found) {
      const available = [
        ...Object.keys(ORCHESTRATION_SKILL_REFERENCES),
        ...ORCHESTRATION_PLAYBOOK_NAMES.map((file) => `playbooks/${file}`),
      ];
      throw new Error(`Unknown reference "${input.reference}" for skill ${name}. Available: ${available.join(', ')}`);
    }
    return { name, ...found };
  }
  if (input.full) {
    const appended = bundledSkillFiles(baseMarkdown)
      .slice(1)
      .map(([path, body]) => `---\n<!-- ${path.startsWith('playbooks/') ? 'playbook' : 'reference'}: ${path.replace(/^references\//, '')} -->\n\n${body}`)
      .join('\n\n');
    return {
      name,
      reference: null,
      content: `${baseMarkdown}\n\n${appended}`,
    };
  }
  return { name, reference: null, content: baseMarkdown };
}
