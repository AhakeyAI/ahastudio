import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';

import { coordinatorInstructions } from '../dist-electron/orchestration/coordinator-prompt.js';
import { ORCHESTRATION_PLAYBOOKS } from '../dist-electron/orchestration/orchestration-playbooks.js';
import { ORCHESTRATION_SKILL_MARKDOWN, ORCHESTRATION_SKILL_REFERENCES } from '../dist-electron/orchestration/orchestration-skill-sync.js';
import { buildDispatchPreamble } from '../dist-electron/orchestration/worker-dispatch-preamble.js';
import { mcpToolsForRole } from '../dist-electron/orchestration/mcp-tool-permissions.js';

const require = createRequire(import.meta.url);
const { buildToolsForContext } = require(resolve('electron/orchestration/aha-mcp-server.cjs'));

const ctx = (extra = {}) => ({
  confirmMode: 'auto',
  roster: [{ cliId: 'codex', specialty: 'general purpose', available: true, idlePanes: [] }],
  ...extra,
});

test('the terminal Coordinator triages, preserves board guardrails and checks integration seams', () => {
  const prompt = coordinatorInstructions(ctx());
  for (const clause of ['handle clear small tasks yourself', 'inspect_run_diff', 'four-section brief',
    'board_wait', 'message_worker', 'report_done', '#seq', '3 veto gates', 'human confirmation']) assert.ok(prompt.includes(clause), clause);
  assert.match(
    coordinatorInstructions(ctx({ confirmMode: 'chat-and-guard' })),
    /Confirmation rule \(2-step\): before spawning new workers/,
  );
});

test('a session Coordinator is told to use the MCP tools directly and delegate read-only work', () => {
  const text = coordinatorInstructions(ctx({ session: { policy: 'workspace-write' } }));
  assert.match(text, /Call the Aha MCP tools directly; do not run the `aha` CLI \(read playbooks as plain files\)/);
  assert.match(text, /handle clear small tasks yourself/);
  assert.match(text, /Codex, Claude Code, Antigravity, and Grok Workers run as headless sessions; for read-only work \(searching, counting, reading, reviewing\) pass `taskKind: "research"` \(or `"review"`\) so the Worker uses a read-only sandbox/);
  assert.match(text, /Autonomous integrate_worker targets the isolated Run branch/);
});

test('the integration note appears only for a full-auto session Coordinator', () => {
  const text = coordinatorInstructions(ctx({ session: { policy: 'full-auto' } }));
  assert.match(text, /confirm the exact snapshot and target/);
});

const promptVariants = () => [
  coordinatorInstructions(ctx()),
  coordinatorInstructions(ctx({ reviewPolicy: 'coordinator', confirmMode: 'chat-and-guard' })),
  coordinatorInstructions(ctx({ reviewPolicy: 'coordinator', session: { policy: 'full-auto' } })),
];

test('U1d keeps Step 0 first and points at every playbook without growing the prompt', () => {
  const prompt = coordinatorInstructions(ctx({ session: { policy: 'workspace-write' }, playbookDir: 'C:\\Users\\me\\.claude\\skills\\orchestration\\playbooks' }));
  assert.ok(prompt.includes('playbooks at C:/Users/me/.claude/skills/orchestration/playbooks;'));
  for (const name of Object.keys(ORCHESTRATION_PLAYBOOKS)) assert.ok(prompt.includes(name), `missing pointer to ${name}`);
  const step0Idx = prompt.indexOf('Step 0 — Triage before any delegation (triage-ladder.md)');
  assert.ok(step0Idx > 0 && step0Idx < prompt.indexOf('When delegating, prefer AhaStation MCP tools'));
  assert.ok(prompt.indexOf('default single-agent') > step0Idx);
  // Budget from U1c (terminal 3176 / full session 4241 chars); the policy text moved to playbooks.
  const [terminal, guarded, fullAuto] = promptVariants();
  assert.ok(terminal.length < 2000, `terminal prompt grew (${terminal.length})`);
  assert.ok(Math.max(guarded.length, fullAuto.length) < 3000, 'session prompt grew');
});

test('U1d keeps the non-negotiable red lines in the prompt', () => {
  const [strict, coordinatorGuarded, coordinatorFullAuto] = promptVariants();
  for (const prompt of [strict, coordinatorGuarded, coordinatorFullAuto]) {
    for (const clause of ['Workers finish only via `report_done`', 'never pass author/handoff #seq to reviewers', 'human confirmation', 'isolated Run branch']) {
      assert.ok(prompt.includes(clause), clause);
    }
  }
  assert.match(strict, /passing independent review \(avoiding all author CLIs\) before integrating L1\/L2/);
  assert.match(coordinatorGuarded, /skipReviewReason, expectedSnapshotOid and a passed host verification/);
  assert.match(coordinatorGuarded, /verify_worker/);
  assert.match(coordinatorFullAuto, /confirm the exact snapshot and target/);
});

test('U1d playbooks are the only home of their strategy text', () => {
  const preamble = buildDispatchPreamble({ taskId: 't', dispatchId: 'd', taskSpec: 'x', coordinatorHandle: 'c', workerHandle: 'w', mcpEnabled: true, headless: true, hasParallelWritableSiblings: true });
  const elsewhere = [...promptVariants(), ORCHESTRATION_SKILL_MARKDOWN, ...Object.values(ORCHESTRATION_SKILL_REFERENCES), preamble].join('\n');
  const strategy = Object.values(ORCHESTRATION_PLAYBOOKS).join('\n');
  for (const clause of ['Communication rounds', 'interface alignment', 'Centralized', 'Hybrid', 'Swarm', 'Self-contained', 'Forward skills', 'Keep them blind', 'four short sections', 'Ruled out', 'Ask the Person Only When', 'Two-Phase Start', 'wakeup doorbell', 'Current host boundary']) {
    assert.ok(strategy.includes(clause), `playbooks lost: ${clause}`);
  }
  const swarmPlaybook = ORCHESTRATION_PLAYBOOKS['swarm-teamwork.md'];
  assert.ok(swarmPlaybook.includes('allowSubWorkers') && swarmPlaybook.includes('keepResident=true'));
  assert.equal(swarmPlaybook.includes('swarm_wait'), false, 'playbook must reference only real AhaStation tools');
  for (const body of Object.values(ORCHESTRATION_PLAYBOOKS)) {
    for (const line of body.split('\n').map((l) => l.replace(/^[-\d.|\s]+/, '').trim()).filter((l) => l.length >= 60)) {
      assert.ok(!elsewhere.includes(line.slice(0, 60)), `duplicated outside playbooks: ${line.slice(0, 60)}`);
    }
  }
});

test('U1c delegate_task schema emphasizes disjoint files, upstream codeDeps, and locally executable acceptance checks', () => {
  const tools = buildToolsForContext({
    role: 'coordinator',
    tools: mcpToolsForRole('coordinator'),
    confirmMode: 'auto',
    roster: [{ cliId: 'codex', specialty: 'coding', available: true, idlePanes: [] }],
  });
  const delegateTool = tools.find((tool) => tool.name === 'delegate_task');
  assert.ok(delegateTool);
  assert.match(delegateTool.description, /Default to single-agent execution/);
  assert.match(delegateTool.inputSchema.properties.files.description, /disjoint file sets/i);
  assert.match(delegateTool.inputSchema.properties.codeDeps.description, /contracts|types|schemas/i);
  assert.match(delegateTool.inputSchema.properties.acceptance.description, /locally executable/i);
  assert.match(delegateTool.inputSchema.properties.agent.description, /read-only sandbox.*limit status/i);
  assert.match(delegateTool.inputSchema.properties.taskKind.description, /read-only sandboxes.*heterogeneous/i);
});
