import assert from 'node:assert/strict';
import test from 'node:test';

import { coordinatorInstructions } from '../dist-electron/orchestration/coordinator-prompt.js';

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
  assert.match(text, /Use the 协作 panel for human-confirmed promotion/);
});
