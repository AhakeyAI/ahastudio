import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';

import { coordinatorInstructions } from '../dist-electron/orchestration/coordinator-prompt.js';

const require = createRequire(import.meta.url);
const { buildToolsForContext } = require(resolve('electron/orchestration/aha-mcp-server.cjs'));

const ctx = (extra = {}) => ({
  confirmMode: 'auto',
  roster: [{ cliId: 'codex', specialty: 'general purpose', available: true, idlePanes: [] }],
  ...extra,
});

test('the terminal Coordinator triages, preserves board guardrails and checks integration seams', () => {
  const prompt = coordinatorInstructions(ctx());
  for (const clause of ['Handle clear small tasks', 'independently', 'inspect_run_diff', 'skipped reviews',
    'board_wait', 'message_worker', 'report_done', '#seq', 'split file ownership', 'human confirmation']) assert.ok(prompt.includes(clause), clause);
  assert.match(
    coordinatorInstructions(ctx({ confirmMode: 'chat-and-guard' })),
    /Confirmation rule \(2-step\): before spawning new workers/,
  );
});

test('a session Coordinator is told to use the MCP tools directly and delegate read-only work', () => {
  const text = coordinatorInstructions(ctx({ session: { policy: 'workspace-write' } }));
  assert.match(text, /Call the Aha MCP tools directly; do not run the `aha` CLI or read the aha-orchestration skill/);
  assert.match(text, /Handle clear small tasks directly/);
  assert.match(text, /Codex, Claude Code, Antigravity, and Grok Workers run as headless sessions; for read-only work \(searching, counting, reading, reviewing\) pass `taskKind: "research"` \(or `"review"`\) so the Worker uses a read-only sandbox/);
  assert.match(text, /Autonomous integrate_worker targets the isolated Run branch/);
});

test('the integration note appears only for a full-auto session Coordinator', () => {
  const text = coordinatorInstructions(ctx({ session: { policy: 'full-auto' } }));
  assert.match(text, /confirm the exact snapshot and target/);
});

test('U1c puts Step 0 triage ladder, three veto gates, parallel topologies, and transparent triage note before delegation tools', () => {
  const prompt = coordinatorInstructions(ctx({ session: { policy: 'workspace-write' } }));
  const step0Idx = prompt.indexOf('Step 0 — Triage & Topology');
  const level0Idx = prompt.indexOf('Level 0 (deterministic tool / direct S0)');
  const level1Idx = prompt.indexOf('Level 1 (single Worker S1 + vertical upgrade)');
  const level2Idx = prompt.indexOf('Level 2+ (Multi-Agent — 3 veto gates)');
  const topologiesIdx = prompt.indexOf('Parallel topologies:');
  const triageNoteIdx = prompt.indexOf('Triage note:');
  const delegateToolsIdx = prompt.indexOf('When delegating, prefer AhaStation MCP tools');
  const agentsIdx = prompt.indexOf('Available Coding Agents:');

  assert.ok(step0Idx > 0, 'Step 0 must be present');
  assert.ok(step0Idx < level0Idx && level0Idx < level1Idx && level1Idx < level2Idx, 'ladder must escalate Level 0 -> Level 1 -> Level 2+');
  assert.ok(level2Idx < topologiesIdx && topologiesIdx < triageNoteIdx, 'topologies and triage note must follow Level 2+');
  assert.ok(triageNoteIdx < delegateToolsIdx && delegateToolsIdx < agentsIdx, 'Step 0 triage must lead before delegation tool instructions');

  for (const clause of [
    'default single-agent',
    'task kind, certainty, coupling/decomposability, and risk tier',
    'scale vertically',
    'interface alignment <= 1 round',
    'codeDeps',
    'self-contained',
    'verified locally/independently',
    'Centralized',
    'Hybrid',
    'Swarm',
    'no extra approval gate',
  ]) {
    assert.ok(prompt.includes(clause), `missing U1c triage clause: ${clause}`);
  }
  assert.ok(prompt.length < 4800, `coordinator prompt grew too large (${prompt.length} chars)`);
});

test('U1c delegate_task schema emphasizes disjoint files, upstream codeDeps, and locally executable acceptance checks', () => {
  const tools = buildToolsForContext({
    role: 'coordinator',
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
