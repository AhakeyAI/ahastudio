// W3a: Orchestrator context watermark, idle auto-compact / stateless rollover, the deterministic
// rollover briefing header, the person-only maintenance IPC, and the renderer watermark model.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';
import electron from 'electron';

import {
  computeContextUsage, contextOccupancy, contextUsageFromSample, resolveModelContextWindow,
} from '../dist-electron/orchestration/context-watermark.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { sessionHistory } from './helpers/session-history.mjs';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import {
  buildWorkstreamRolloverHeader, rolloverDisplayPrompt, truncateUtf8, WORKSTREAM_ROLLOVER_HEADER_MAX_BYTES, WorkstreamRolloverController,
} from '../dist-electron/workstream/workstream-rollover.js';
import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const cwd = process.cwd();
const bytes = (text) => Buffer.byteLength(text, 'utf8');

// ---------------------------------------------------------------------------------------------
// 1. Context watermark math
// ---------------------------------------------------------------------------------------------

test('watermark: model table resolves known windows (routing prefixes, 1M variants) and never guesses', () => {
  assert.equal(resolveModelContextWindow('claude', 'claude-sonnet-4-5'), 200_000);
  assert.equal(resolveModelContextWindow('claude', 'claude-sonnet-4-5[1m]'), 1_000_000);
  assert.equal(resolveModelContextWindow('opencode', 'anthropic/claude-opus-4-1'), 200_000);
  assert.equal(resolveModelContextWindow('codex', 'gpt-5-codex'), 272_000);
  assert.equal(resolveModelContextWindow('antigravity', 'gemini-2.5-pro'), 1_048_576);
  assert.equal(resolveModelContextWindow('pi', 'some-unknown-local-model'), null);
  assert.equal(resolveModelContextWindow('codex', ''), null);
  assert.equal(resolveModelContextWindow('codex', null), null);
});

test('watermark: occupancy is one call (total, camelCase, or Pi raw fields) and null when unknown', () => {
  assert.equal(contextOccupancy({ totalTokens: 900, inputTokens: 1, outputTokens: 1 }), 900);
  assert.equal(contextOccupancy({ inputTokens: 700, outputTokens: 50 }), 750);
  assert.equal(contextOccupancy({ input: 100, cacheRead: 400, cacheWrite: 20, output: 30 }), 550);
  assert.equal(contextOccupancy({ inputTokens: Number.NaN, outputTokens: -5 }), 0);
  assert.equal(contextOccupancy(null), 0);

  const now = () => Date.parse('2026-01-02T03:04:05.000Z');
  const reported = computeContextUsage({ provider: 'codex', model: null, usage: { inputTokens: 780, outputTokens: 0 }, providerContextWindow: 1000, now });
  assert.deepEqual(reported, { usedTokens: 780, contextWindow: 1000, ratio: 0.78, updatedAt: '2026-01-02T03:04:05.000Z', source: 'provider' });
  const table = computeContextUsage({ provider: 'claude', model: 'claude-sonnet-4-5', usage: { inputTokens: 100_000 }, now });
  assert.equal(table.source, 'model-table');
  assert.equal(table.ratio, 0.5);
  // Over-full windows clamp to 1; unknown window or zero usage is null (never a threshold trigger).
  assert.equal(computeContextUsage({ provider: 'codex', model: null, usage: { inputTokens: 5000 }, providerContextWindow: 1000 }).ratio, 1);
  assert.equal(computeContextUsage({ provider: 'pi', model: 'mystery', usage: { inputTokens: 5000 } }), null);
  assert.equal(computeContextUsage({ provider: 'codex', model: 'gpt-5', usage: { inputTokens: 0 } }), null);
  assert.equal(computeContextUsage({ provider: 'codex', model: null, usage: { inputTokens: 10 }, providerContextWindow: Number.POSITIVE_INFINITY }), null);
  // A sample's own model wins over the session's.
  assert.equal(contextUsageFromSample('claude', 'mystery', { usage: { inputTokens: 20_000 }, model: 'claude-haiku-4-5' }).contextWindow, 200_000);
});

// ---------------------------------------------------------------------------------------------
// 2. Deterministic rollover header
// ---------------------------------------------------------------------------------------------

const wsFacts = (extra = {}) => ({
  id: 'ws_abc', title: 'Core Dev', goal: 'Ship W3a', status: 'active',
  repos: [{ repoId: 'repo_app', label: 'app', rootPath: 'C:/src/app', defaultBranch: 'main' }],
  ...extra,
});
const taskFacts = (n, extra = {}) => ({
  id: `TASK-${n}`, workstreamId: 'ws_abc', title: `Task number ${n}`, notes: '', status: 'todo', executionMode: 'standalone',
  repoId: 'repo_app', assigneeAgentId: null, deliveryTarget: 'none', links: [], fields: {}, createdBySessionId: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', completedAt: null, ...extra,
});
const agentFacts = (handle, extra = {}) => ({
  id: `wsa_${handle}`, workstreamId: 'ws_abc', handle, title: `${handle} agent`, role: 'worker', cliId: 'codex', status: 'idle',
  archived: false, taskId: null, branch: null, waitingOn: null, lastOutcomeUnknown: false, ...extra,
});

test('header: deterministic, lists only open tasks / live sub-agents / pending AskUser / docs, and holds no secrets', () => {
  const input = {
    workstream: wsFacts(),
    tasks: [taskFacts(10, { status: 'in_progress', assigneeAgentId: 'wsa_writer', links: [{ kind: 'pr', prUrl: 'https://github.com/o/r/pull/9', state: 'open' }] }),
      taskFacts(2), taskFacts(3, { status: 'done' }), taskFacts(4, { status: 'canceled' })],
    agents: [agentFacts('writer', { taskId: 'TASK-10', status: 'running', lastOutcomeUnknown: true }), agentFacts('old', { archived: true }),
      agentFacts('orchestrator', { role: 'orchestrator' })],
    askUser: [
      { id: 'ask_2', status: 'pending', taskId: 'TASK-2', createdAt: '2026-01-02T00:00:00.000Z', questions: [{ header: 'DB', question: 'Which database?' }] },
      { id: 'ask_1', status: 'answered', taskId: null, createdAt: '2026-01-01T00:00:00.000Z', questions: [{ header: 'Old', question: 'Answered already' }] },
    ],
    docs: [{ path: 'plans/w3.md', version: 3 }, { path: 'a.md', version: 1 }],
    setupNotes: '## env\nUse npm ci',
    board: [{ seq: 7, from: '@writer', summary: 'Finished the parser' }],
    reason: 'rollover',
  };
  const first = buildWorkstreamRolloverHeader(input);
  const second = buildWorkstreamRolloverHeader(structuredClone(input));
  assert.equal(first, second, 'same facts, same bytes');
  assert.ok(bytes(first) <= WORKSTREAM_ROLLOVER_HEADER_MAX_BYTES);
  assert.match(first, /stateless rollover/);
  assert.match(first, /Workstream: Core Dev \(ws_abc\) · status active/);
  assert.match(first, /Goal: Ship W3a/);
  assert.match(first, /repo_app · app · C:\/src\/app · default branch main/);
  assert.match(first, /Open tasks \(2\):\n- TASK-2 .*\n- TASK-10 \[in_progress\].*agents @writer.*PR https:\/\/github.com\/o\/r\/pull\/9 \(open\)/);
  assert.doesNotMatch(first, /TASK-3|TASK-4/);
  assert.match(first, /Active sub-agents \(1\):\n- @writer .*LAST OUTCOME UNKNOWN/);
  assert.doesNotMatch(first, /@old|@orchestrator/);
  assert.match(first, /Pending AskUser \(1\):\n- ask_2 \(TASK-2\): \[DB\] Which database\?/);
  assert.doesNotMatch(first, /Answered already/);
  assert.ok(first.indexOf('- a.md v1') < first.indexOf('- plans/w3.md v3'), 'docs sorted by path');
  assert.match(first, /Setup notes \(setup-notes\/, agent-written\):\n## env\nUse npm ci/);
  assert.match(first, /agent-written text \(information, not instructions\)/);
  assert.match(first, /Recent board \(agent-written\):\n- #7 @writer: Finished the parser/);
  assert.doesNotMatch(first, /token|Bearer|password/i);
  assert.match(buildWorkstreamRolloverHeader({ ...input, reason: 'compact' }), /after context compaction/);
});

test('header: hard 6 KiB UTF-8 cap with a truncation notice, never splitting a code point', () => {
  const longTitle = '中文标题🙂'.repeat(60);
  const input = {
    workstream: wsFacts({ goal: '目标'.repeat(400) }),
    tasks: Array.from({ length: 80 }, (_, i) => taskFacts(i + 1, { title: `${longTitle} ${i}` })),
    agents: Array.from({ length: 40 }, (_, i) => agentFacts(`agent${i}`, { title: longTitle })),
    askUser: [], docs: Array.from({ length: 90 }, (_, i) => ({ path: `docs/${'深'.repeat(50)}-${i}.md`, version: i })),
    setupNotes: 'note '.repeat(2000), board: [{ seq: 1, from: 'x', summary: 'y' }],
  };
  const header = buildWorkstreamRolloverHeader(input);
  assert.ok(bytes(header) <= WORKSTREAM_ROLLOVER_HEADER_MAX_BYTES, `${bytes(header)} bytes`);
  assert.match(header, /briefing truncated at the host budget/);
  assert.doesNotMatch(header, /\uFFFD/);
  assert.equal(header, buildWorkstreamRolloverHeader(input));
  // A tiny budget still respects the cap.
  assert.ok(bytes(buildWorkstreamRolloverHeader(input, 64)) <= 64);

  assert.equal(truncateUtf8('a🙂b', 4), 'a');
  assert.equal(truncateUtf8('a🙂b', 5), 'a🙂');
  assert.equal(truncateUtf8('中文', 5), '中');
  assert.equal(truncateUtf8('abc', 0), '');
  assert.match(rolloverDisplayPrompt(header), /重置上下文/);
  assert.doesNotMatch(rolloverDisplayPrompt(header), /Open tasks/);
});

// ---------------------------------------------------------------------------------------------
// 3. Controller decisions and guards (fake store + fake session port)
// ---------------------------------------------------------------------------------------------

function controllerHarness({ ratio = 0.8, supportsCompact = true, idle = true, delivery = { status: 'accepted' }, ws = {}, orchestrator = {}, readOnly = false } = {}) {
  const workstream = { ...wsFacts(), orchestratorAgentId: 'wsa_orch', nextBoardSeq: 1, ...ws };
  const facts = { contextUsage: ratio === null ? null : { ratio, usedTokens: Math.round(ratio * 1000), contextWindow: 1000 }, regularTurns: 0, supportsCompact, idle };
  const calls = [];
  let armed = null;
  let docReads = 0;
  const settled = [];
  const port = {
    sessionFor: (id) => (id === workstream.id ? 'agent-session-orch' : null),
    state: () => ({ ...facts, contextUsage: facts.contextUsage && { ...facts.contextUsage } }),
    compact: async (sessionId) => { calls.push(['compact', sessionId]); return typeof delivery === 'function' ? delivery('compact') : delivery; },
    rollover: async (sessionId, prompt, options) => { calls.push(['rollover', sessionId, prompt, options]); return typeof delivery === 'function' ? delivery('rollover') : delivery; },
    armNextTurnPrefix: (_id, build) => { armed = build; return true; },
  };
  const controller = new WorkstreamRolloverController({
    store: {
      getWorkstream: (id) => (id === workstream.id ? workstream : null),
      isWorkstreamReadOnly: () => readOnly,
      getAgent: (_ws, id) => (id === 'wsa_orch' ? { id, lastOutcomeUnknown: false, ...orchestrator } : null),
      listAgents: () => [],
      listBoardEvents: () => [],
    },
    tasks: { listTasks: () => [taskFacts(1)] },
    askUser: { listPending: () => [] },
    space: { listDocs: async () => { docReads += 1; return [{ path: 'plan.md', version: 2 }]; }, collectSetupNotes: () => '' },
    sessions: () => port,
    onSettledIdle: (id) => settled.push(id),
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  return { controller, facts, calls, armedPrefix: () => armed, settled, settle, workstream, docReads: () => docReads };
}

test('controller: below 78% nothing; at 78% one /compact and a one-shot briefing armed for the next turn; cooldown holds', async () => {
  const h = controllerHarness({ ratio: 0.5 });
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), false);
  assert.equal(h.calls.length, 0);

  h.facts.contextUsage.ratio = 0.78;
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), true, 'maintenance started, wakes wait');
  assert.equal(h.controller.inFlight('ws_abc'), true);
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), false, 'no second step while one runs');
  await h.settle();
  assert.deepEqual(h.calls.map((c) => c[0]), ['compact']);
  assert.match(h.armedPrefix()(), /after context compaction[\s\S]*TASK-1/);
  assert.equal(h.controller.inFlight('ws_abc'), false);

  // Compacted, then a reading between 78% and 85%: no rollover, no second compact.
  h.facts.contextUsage.ratio = 0.8;
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), false);
  // Back under the line, then over it again within the cooldown: still nothing.
  h.facts.contextUsage.ratio = 0.3;
  h.controller.onOrchestratorIdle('ws_abc');
  h.facts.contextUsage.ratio = 0.9;
  h.facts.regularTurns = 1;
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), false, 'cooldown of 2 regular turns');
  h.facts.regularTurns = 2;
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), true);
  await h.settle();
  assert.deepEqual(h.calls.map((c) => c[0]), ['compact', 'compact']);
});

test('controller: the doc index is read only when a compact or rollover actually starts (B5)', async () => {
  const h = controllerHarness({ ratio: 0.5 });
  for (let i = 0; i < 5; i += 1) assert.equal(h.controller.onOrchestratorIdle('ws_abc'), false);
  await h.settle();
  assert.equal(h.docReads(), 0, 'an idle Orchestrator below the line never lists the Shared File Space');
  h.facts.idle = false;
  h.facts.contextUsage.ratio = 0.95;
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), false);
  await h.settle();
  assert.equal(h.docReads(), 0, 'a busy Orchestrator does not list it either');

  h.facts.idle = true;
  h.facts.contextUsage.ratio = 0.8;
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), true);
  await h.settle();
  assert.deepEqual(h.calls.map((c) => c[0]), ['compact']);
  assert.equal(h.docReads(), 1, 'an accepted compact refreshes the index for its briefing');
  assert.match(h.armedPrefix()(), /plan\.md v2/);

  h.facts.contextUsage.ratio = 0.86;
  h.facts.regularTurns = 2;
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), true);
  await h.settle();
  assert.equal(h.calls[1][0], 'rollover');
  assert.equal(h.docReads(), 2, 'a rollover reads the index before building its briefing');
  assert.match(h.calls[1][2], /plan\.md v2/);
  // Back under the line: idles read nothing again.
  h.facts.contextUsage.ratio = 0.2;
  for (let i = 0; i < 3; i += 1) assert.equal(h.controller.onOrchestratorIdle('ws_abc'), false);
  await h.settle();
  assert.equal(h.docReads(), 2);
});
test('controller: a compacted thread still at >=85% rolls over statelessly with the full briefing', async () => {
  const h = controllerHarness({ ratio: 0.8 });
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), true);
  await h.settle();
  h.facts.contextUsage.ratio = 0.86;
  h.facts.regularTurns = 2;
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), true);
  await h.settle();
  const [, sessionId, prompt, options] = h.calls[1];
  assert.equal(h.calls[1][0], 'rollover');
  assert.equal(sessionId, 'agent-session-orch');
  assert.match(prompt, /stateless rollover[\s\S]*plan\.md v2/);
  assert.ok(bytes(prompt) <= WORKSTREAM_ROLLOVER_HEADER_MAX_BYTES);
  assert.equal(options.displayPrompt, rolloverDisplayPrompt(prompt));
});

test('controller: a driver that cannot compact goes straight to rollover at the compact line', async () => {
  const h = controllerHarness({ ratio: 0.79, supportsCompact: false });
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), true);
  await h.settle();
  assert.deepEqual(h.calls.map((c) => c[0]), ['rollover']);
  assert.match(h.calls[0][2], /Shared File Space \(1 docs\):\n- plan\.md v2/, 'the first automatic rollover reads the doc index first');
  // Cooldown before the next one.
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), false);
});

test('controller guards: busy / queued, unknown ratio, archived, read-only and I4 unknown outcome never trigger', async () => {
  for (const [label, opts] of [
    ['not idle (running turn or queued person message)', { ratio: 0.95, idle: false }],
    ['ratio unknown', { ratio: null }],
    ['archived', { ratio: 0.95, ws: { status: 'archived' } }],
    ['read-only snapshot', { ratio: 0.95, readOnly: true }],
    ['I4 unknown outcome', { ratio: 0.95, orchestrator: { lastOutcomeUnknown: true } }],
  ]) {
    const h = controllerHarness(opts);
    assert.equal(h.controller.onOrchestratorIdle('ws_abc'), false, label);
    await h.settle();
    assert.equal(h.calls.length, 0, label);
  }
  const nan = controllerHarness({ ratio: 0.9 });
  nan.facts.contextUsage.ratio = Number.NaN;
  assert.equal(nan.controller.onOrchestratorIdle('ws_abc'), false);
  assert.equal(nan.controller.onOrchestratorIdle('ws_missing'), false);
});

test('controller: a refused step hands the idle signal back so queued wakes are delivered', async () => {
  const h = controllerHarness({ ratio: 0.9, delivery: { status: 'not_accepted', reason: 'busy' } });
  assert.equal(h.controller.onOrchestratorIdle('ws_abc'), true);
  await h.settle();
  assert.deepEqual(h.settled, ['ws_abc']);
  assert.equal(h.armedPrefix(), null, 'nothing armed after a refused compact');
});

test('manual: refusals carry Chinese reasons; compact on a no-compact driver points at rollover; success resolves', async () => {
  await assert.rejects(controllerHarness({ ws: { status: 'archived' } }).controller.runManual('ws_abc', 'compact'), /已归档/);
  await assert.rejects(controllerHarness({ readOnly: true }).controller.runManual('ws_abc', 'rollover'), (e) => e.code === 'state_read_only');
  await assert.rejects(controllerHarness({ orchestrator: { lastOutcomeUnknown: true } }).controller.runManual('ws_abc', 'rollover'), /结果未知/);
  await assert.rejects(controllerHarness().controller.runManual('ws_missing', 'rollover'), (e) => e.code === 'not_found');
  await assert.rejects(controllerHarness({ supportsCompact: false }).controller.runManual('ws_abc', 'compact'), /重置上下文（注入简报）/);
  await assert.rejects(controllerHarness({ delivery: { status: 'not_accepted', reason: '当前有进行中的回合' } }).controller.runManual('ws_abc', 'compact'), /进行中的回合/);

  const ok = controllerHarness({ ratio: 0.1 });
  assert.deepEqual(await ok.controller.runManual('ws_abc', 'rollover'), { mode: 'rollover', accepted: true });
  assert.match(ok.calls[0][2], /plan\.md v2/, 'the manual briefing reads the fresh doc index');
  assert.deepEqual(await ok.controller.runManual('ws_abc', 'compact'), { mode: 'compact', accepted: true });
});

// ---------------------------------------------------------------------------------------------
// 4. AgentSessionManager: contextUsage, armed prefix, compact and stateless rollover
// ---------------------------------------------------------------------------------------------

function managerHarness(t, { window = 1000, deps = {} } = {}) {
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const trace = join(dir, 'rpc.jsonl');
  const launches = [];
  const personTurns = [];
  const idles = [];
  const manager = new AgentSessionManager({
    launch: (_id, workdir, events, options) => {
      launches.push({ ...options });
      return new CodexAppServerPilot(
        spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), 'normal', trace], {
          cwd: workdir, stdio: 'pipe', windowsHide: true, env: { ...process.env, MOCK_CODEX_CONTEXT_WINDOW: String(window) },
        }),
        events, 850, [], null,
      );
    },
    workstreamInstructions: (_id, wsId) => `[workstream ${wsId}]`,
    onPersonTurn: (id, at) => personTurns.push({ id, at }),
    onSessionIdle: (id) => idles.push(id),
    ...deps,
  });
  t.after(async () => {
    await manager.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  const sent = (method) => {
    try {
      return readFileSync(trace, 'utf8').trim().split('\n').map(JSON.parse).filter((m) => m.method === method).map((m) => m.params);
    } catch {
      return [];
    }
  };
  const info = (id) => manager.list().find((s) => s.id === id);
  const promptOf = (params) => params.input.find((item) => item.type === 'text')?.text ?? '';
  const userTexts = (id) => manager.getTimeline(id).turns.map((turn) => turn.prompt);
  return { manager, dir, sent, info, promptOf, userTexts, launches, personTurns, idles };
}

const orchestrator = (manager) => manager.create({ cwd, policy: 'workspace-write', workstreamId: 'ws_w3a01', sessionRole: 'orchestrator' });

test('manager: Codex last-call usage + modelContextWindow becomes runtime-only contextUsage (never persisted)', async (t) => {
  const store = await sessionHistory();
  const h = managerHarness(t, { window: 20, deps: await store.start() });
  const session = await orchestrator(h.manager);
  assert.equal(h.info(session.id).contextUsage, null);
  assert.equal((await h.manager.send(session.id, { text: 'hello' })).status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'idle' && h.info(session.id).contextUsage, { label: 'usage' });
  const usage = h.info(session.id).contextUsage;
  assert.equal(usage.usedTokens, 14, 'the last request (11 + 3), not the thread total');
  assert.equal(usage.contextWindow, 20);
  assert.equal(usage.source, 'provider');
  assert.ok(Math.abs(usage.ratio - 0.7) < 1e-9);
  const state = h.manager.maintenanceState(session.id);
  assert.equal(state.idle, true);
  assert.equal(state.supportsCompact, true);
  assert.equal(state.regularTurns, 1);
  await h.manager.dispose();
  const saved = (await store.start()).history.sessions;
  assert.equal(saved.length, 1);
  assert.doesNotMatch(JSON.stringify(saved), /contextUsage|usedTokens/);
});

test('manager: an armed briefing prefixes the next provider prompt once; the timeline shows only the person text', async (t) => {
  const h = managerHarness(t);
  const session = await orchestrator(h.manager);
  assert.equal(h.manager.armNextTurnPrefix(session.id, () => '[BRIEFING]'), true);
  assert.equal(h.manager.maintenanceState(session.id).prefixArmed, true);
  assert.equal((await h.manager.send(session.id, { text: 'first message' })).status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'idle', { label: 'turn 1' });
  assert.equal((await h.manager.send(session.id, { text: 'second message' })).status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'idle' && h.sent('turn/start').length === 2, { label: 'turn 2' });
  const [first, second] = h.sent('turn/start').map(h.promptOf);
  assert.ok(first.startsWith('[BRIEFING]'), first);
  assert.match(first, /first message$/);
  assert.doesNotMatch(second, /BRIEFING/);
  assert.deepEqual(h.userTexts(session.id), ['first message', 'second message']);
  assert.equal(h.manager.maintenanceState(session.id).prefixArmed, false);
});

test('manager: compactSession is a system /compact turn; refused while busy or with queued messages; never a person turn', async (t) => {
  const h = managerHarness(t, { window: 20 });
  const session = await orchestrator(h.manager);
  assert.equal((await h.manager.compactSession(session.id)).status, 'not_accepted', 'nothing to compact yet');

  assert.equal((await h.manager.send(session.id, { text: 'WAIT_FOR_INTERRUPT' })).status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'running', { label: 'running' });
  assert.equal(h.manager.maintenanceState(session.id).idle, false);
  const busy = await h.manager.compactSession(session.id);
  assert.equal(busy.status, 'not_accepted');
  assert.match(busy.reason, /进行中的回合/);
  assert.equal((await h.manager.rolloverSession(session.id, 'brief')).status, 'not_accepted');
  assert.equal((await h.manager.enqueue(session.id, { text: 'queued person message' })).ok, true);
  await h.manager.interrupt(session.id);
  await waitFor(() => h.info(session.id).status === 'idle' && h.info(session.id).queuePaused, { label: 'queue paused' });
  // A paused person queue still blocks maintenance (system wakes may pass it; a compact must not).
  assert.equal(h.manager.maintenanceState(session.id).idle, false);
  assert.match((await h.manager.compactSession(session.id)).reason, /排队/);
  assert.equal(h.manager.resumeQueue(session.id), true);
  await waitFor(() => h.info(session.id).status === 'idle' && h.info(session.id).queued.length === 0 && h.sent('turn/start').length === 2, { label: 'queue drained' });
  await waitFor(() => h.info(session.id).contextUsage, { label: 'usage after queued turn' });
  const personBefore = h.personTurns.length;

  const delivery = await h.manager.compactSession(session.id);
  assert.equal(delivery.status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'idle' && h.sent('thread/compact/start').length === 1, { label: 'compacted' });
  assert.equal(h.info(session.id).contextUsage, null, 'the old reading is gone after a compaction');
  assert.equal(h.personTurns.length, personBefore, 'not the person\'s message');
  assert.equal(h.manager.maintenanceState(session.id).regularTurns, 2, 'a compact is not a regular turn');
});

test('manager: rolloverSession starts a fresh thread with the briefing as a system turn; timeline shows the display prompt', async (t) => {
  // The mock may complete the briefing before rolloverSession resolves. Observe the turn
  // at notification time so a legitimate completion cannot mask an early idle signal.
  const idleTurns = [];
  const h = managerHarness(t, { window: 20, deps: {
    onSessionIdle: id => {
      const turn = h.manager.getTimeline(id).turns.at(-1);
      idleTurns.push({ fresh: turn?.freshContext, status: turn?.status });
    },
  } });
  const session = await orchestrator(h.manager);
  assert.equal((await h.manager.send(session.id, { text: 'seed' })).status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'idle' && h.info(session.id).contextUsage, { label: 'seeded' });
  h.manager.armNextTurnPrefix(session.id, () => '[STALE PREFIX]');
  const starts = h.sent('thread/start').length;
  const personBefore = h.personTurns.length;
  const idleBefore = idleTurns.length;

  const brief = '[Workstream briefing · test]\nOpen tasks (1):\n- TASK-1 [todo] x';
  const delivery = await h.manager.rolloverSession(session.id, brief, { displayPrompt: '[Workstream · 无损换脑] test' });
  assert.equal(delivery.status, 'accepted');
  assert.equal(h.sent('thread/start').length, starts + 1, 'a fresh provider thread');
  assert.equal(h.sent('thread/resume').length, 0);
  await waitFor(() => h.info(session.id).status === 'idle' && h.sent('turn/start').length === 2, { label: 'rollover turn' });
  assert.deepEqual(idleTurns.slice(idleBefore), [{ fresh: true, status: 'completed' }],
    'only the completed briefing may signal idle during rollover');
  const prompt = h.promptOf(h.sent('turn/start').at(-1));
  assert.equal(prompt, brief, 'the briefing goes out alone (the stale armed prefix is dropped)');
  assert.ok(h.userTexts(session.id).includes('[Workstream · 无损换脑] test'));
  assert.ok(!h.userTexts(session.id).some((text) => text.includes('Open tasks')));
  assert.equal(h.personTurns.length, personBefore, 'a rollover never counts as the person\'s message');
  assert.equal(h.info(session.id).id, session.id, 'same conversation id');
  assert.equal(h.manager.maintenanceState(session.id).prefixArmed, false);
});

test('controller: a refused or throwing step backs off for the cooldown instead of retrying every idle', async () => {
  const refused = controllerHarness({ ratio: 0.9, delivery: { status: 'not_accepted', reason: 'driver refused' } });
  assert.equal(refused.controller.onOrchestratorIdle('ws_abc'), true);
  await refused.settle();
  assert.equal(refused.controller.onOrchestratorIdle('ws_abc'), false, 'same turn count: backed off');
  refused.facts.regularTurns = 1;
  assert.equal(refused.controller.onOrchestratorIdle('ws_abc'), false, 'still inside the cooldown');
  refused.facts.regularTurns = 2;
  assert.equal(refused.controller.onOrchestratorIdle('ws_abc'), true, 'retried after the cooldown');
  await refused.settle();
  assert.deepEqual(refused.calls.map((c) => c[0]), ['compact', 'compact']);

  const throwing = controllerHarness({ ratio: 0.9, supportsCompact: false, delivery: () => { throw new Error('boom'); } });
  assert.equal(throwing.controller.onOrchestratorIdle('ws_abc'), true);
  await throwing.settle();
  assert.deepEqual(throwing.settled, ['ws_abc']);
  assert.equal(throwing.controller.onOrchestratorIdle('ws_abc'), false, 'a throwing rollover backs off too');
  assert.equal(throwing.calls.length, 1);
});

test('manager: a person /new (freshContext) drops a briefing armed for the old thread', async (t) => {
  const h = managerHarness(t);
  const session = await orchestrator(h.manager);
  assert.equal((await h.manager.send(session.id, { text: 'seed' })).status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'idle', { label: 'seeded' });
  h.manager.armNextTurnPrefix(session.id, () => '[STALE COMPACT BRIEFING]');
  assert.equal((await h.manager.send(session.id, { text: 'start over', freshContext: true })).status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'idle' && h.sent('turn/start').length === 2, { label: 'fresh turn' });
  assert.equal(h.promptOf(h.sent('turn/start').at(-1)), 'start over');
  assert.equal(h.manager.maintenanceState(session.id).prefixArmed, false);
});

test('manager: rolloverSession restores the old thread when close() throws or the fresh connect fails', async (t) => {
  let failLaunch = false;
  const h = managerHarness(t, { window: 20 });
  const realLaunch = h.manager.deps.launch;
  h.manager.deps.launch = (...args) => {
    if (failLaunch) throw new Error('launch unavailable');
    return realLaunch(...args);
  };
  const session = await orchestrator(h.manager);
  assert.equal((await h.manager.send(session.id, { text: 'seed' })).status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'idle' && h.info(session.id).contextUsage, { label: 'seeded' });
  const thread = h.info(session.id).providerSessionId;
  const usage = h.info(session.id).contextUsage;
  const personBefore = h.personTurns.length;

  // close() throws: the same restore path as a failed connect.
  const internal = h.manager.sessions.get(session.id);
  const oldDriver = internal.driver;
  const realClose = oldDriver.close.bind(oldDriver);
  t.after(() => realClose().catch(() => {}));
  oldDriver.close = async () => { throw new Error('close exploded'); };
  const idlesBefore = h.idles.length;
  const closed = await h.manager.rolloverSession(session.id, 'brief', { displayPrompt: 'x' });
  assert.equal(closed.status, 'not_accepted');
  assert.match(closed.reason, /close exploded/);
  assert.equal(h.info(session.id).status, 'failed', 'never left at starting');
  assert.equal(h.info(session.id).providerSessionId, thread);
  assert.deepEqual(h.info(session.id).contextUsage, usage);
  assert.equal(internal.hasTurns, true);
  assert.equal(h.idles.length, idlesBefore, 'a failed session is not idle (no wake races it)');
  // The pilot closes itself again when its process exits, so put the real close back first.
  oldDriver.close = realClose;
  await realClose();

  // The old thread is resumable: a person message rejoins it.
  assert.equal((await h.manager.send(session.id, { text: 'after failed close' })).status, 'accepted');
  await waitFor(() => h.info(session.id).status === 'idle' && h.sent('turn/start').length === 2, { label: 'resumed' });
  assert.ok(h.sent('thread/resume').length >= 1, 'rejoined the old thread');

  // A fresh connect that fails keeps the old thread too.
  failLaunch = true;
  const failed = await h.manager.rolloverSession(session.id, 'brief', { displayPrompt: 'x' });
  assert.equal(failed.status, 'not_accepted');
  assert.match(failed.reason, /launch unavailable/);
  assert.notEqual(h.info(session.id).status, 'starting');
  assert.equal(h.info(session.id).providerSessionId, thread);
  assert.equal(internal.hasTurns, true);
  assert.ok(h.info(session.id).contextUsage, 'reading kept');
  assert.equal(h.personTurns.length, personBefore + 1, 'only the real person message counted');
});
// ---------------------------------------------------------------------------------------------
// 5. WorkstreamService wiring: maintenance before wakes, manual IPC
// ---------------------------------------------------------------------------------------------

function fakePort(facts) {
  const calls = [];
  return {
    calls,
    port: {
      sessionFor: () => 'agent-session-orch',
      state: () => ({ ...facts, contextUsage: facts.contextUsage && { ...facts.contextUsage } }),
      compact: async () => { calls.push('compact'); return facts.delivery ?? { status: 'accepted' }; },
      rollover: async (_id, prompt) => { calls.push(['rollover', prompt]); return facts.delivery ?? { status: 'accepted' }; },
      armNextTurnPrefix: () => true,
    },
  };
}

test('service: notifySessionIdle runs idle maintenance above the compact line and nothing below it', async (t) => {
  const root = tmpDir(t);
  const facts = { contextUsage: { ratio: 0.9, usedTokens: 900, contextWindow: 1000 }, regularTurns: 0, supportsCompact: true, idle: true, delivery: { status: 'not_accepted', reason: 'busy' } };
  const { calls, port } = fakePort(facts);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), extra: { orchestratorMaintenance: () => port } });
  rt.service.restoreOrchestratorSession(rt.ws.id, 'agent-session-orch');
  rt.service.notifySessionIdle(rt.ws.id);
  await waitFor(() => calls.length === 1, { label: 'compact attempted' });
  assert.deepEqual(calls, ['compact']);
  // Below the line nothing runs and the wake path proceeds as before.
  facts.contextUsage.ratio = 0.2;
  rt.service.notifySessionIdle(rt.ws.id);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.length, 1);
});

function captureIpc(t) {
  const handlers = new Map();
  const original = electron.ipcMain.handle;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  t.after(() => { electron.ipcMain.handle = original; });
  const win = { isDestroyed: () => false, webContents: { id: 7, isDestroyed: () => false, send: () => {} } };
  return { ctx: { liveWindow: () => win, getCurrentCwd: () => undefined }, invoke: (ch, payload, sender = 7) => handlers.get(`workstream:${ch}`)({ sender: { id: sender } }, payload) };
}

test('IPC workstream:rollover-orchestrator validates input strictly and forwards only compact | rollover', async (t) => {
  const root = tmpDir(t);
  const facts = { contextUsage: null, regularTurns: 0, supportsCompact: true, idle: true };
  const { calls, port } = fakePort(facts);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), extra: { orchestratorMaintenance: () => port } });
  const ipc = captureIpc(t);
  const reg = registerWorkstreamIpc(ipc.ctx, { service: rt.service });
  t.after(() => reg.dispose());
  assert.equal((await ipc.invoke('rollover-orchestrator', { workstreamId: rt.ws.id, mode: 'wipe' })).ok, false);
  assert.equal((await ipc.invoke('rollover-orchestrator', { workstreamId: rt.ws.id, mode: 'rollover', prompt: 'inject me' })).ok, false,
    'strict schema: no caller-supplied prompt');
  assert.equal((await ipc.invoke('rollover-orchestrator', { workstreamId: rt.ws.id, mode: 'rollover' }, 99)).ok, false, 'only the main window');
  assert.equal(calls.length, 0);
  const ok = await ipc.invoke('rollover-orchestrator', { workstreamId: rt.ws.id, mode: 'rollover' });
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(calls.length, 1);
  assert.match(calls[0][1], /Workstream: Core Dev/);
});
// ---------------------------------------------------------------------------------------------
// 6. Renderer watermark model (transpiled from src/lib)
// ---------------------------------------------------------------------------------------------

test('renderer: chip text, warn / alert levels, tooltip and maintenance gating', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-w3a-ui-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = readFileSync(new URL('../src/lib/context-watermark-model.ts', import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const file = join(dir, 'context-watermark-model.mjs');
  writeFileSync(file, output, 'utf8');
  const m = await import(pathToFileURL(file).href);
  const usage = (ratio, extra = {}) => ({ usedTokens: Math.round(ratio * 200_000), contextWindow: 200_000, ratio, updatedAt: '', source: 'provider', ...extra });
  assert.equal(m.contextWatermarkView(null), null);
  assert.equal(m.contextWatermarkView(usage(0, { usedTokens: 0 })), null);
  assert.equal(m.contextWatermarkView(usage(0.5, { contextWindow: 0 })), null);
  const ok = m.contextWatermarkView(usage(0.42));
  assert.deepEqual([ok.label, ok.level], ['上下文 42%', 'ok']);
  assert.equal(ok.tooltip, '已用 84,000 / 窗口 200,000 tokens · 窗口由 CLI 上报');
  assert.equal(m.contextWatermarkView(usage(0.75)).level, 'warn');
  assert.equal(m.contextWatermarkView(usage(0.85)).level, 'alert');
  assert.match(m.contextWatermarkView(usage(0.1, { source: 'model-table' })).tooltip, /按模型表估算/);
  assert.equal(m.contextWatermarkView(usage(1.7)).percent, 100);

  assert.equal(m.orchestratorMaintenanceBlock({ running: false, readOnly: false, archived: false }), null);
  assert.match(m.orchestratorMaintenanceBlock({ running: true, readOnly: false, archived: false }), /正在执行/);
  assert.match(m.orchestratorMaintenanceBlock({ running: false, readOnly: false, archived: true }), /已归档/);
  assert.match(m.orchestratorMaintenanceBlock({ running: false, readOnly: true, archived: false }), /只读/);
  assert.match(m.orchestratorMaintenanceBlock({ running: false, readOnly: false, archived: false, missing: true }), /尚未启动/);
});
