// W3b: cross-CLI same-worktree hot handoff (HandoffAgent). The agent keeps its id, handle, task,
// worktree, branch and timeline; the old process is stopped behind the OS exit fence before the
// switch, the I4 gate and lifecycle hold apply, and queued instructions are carried in the brief.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { buildHandoffBrief, capUtf8, HANDOFF_REASON_MAX_CHARS } from '../dist-electron/workstream/workstream-handoff.js';
import { workstreamToolsForRole } from '../dist-electron/workstream/workstream-permissions.js';
import { FakeTaskDriver, git, makeRepo, makeRuntime, rawCall, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const byHandle = (store, wsId, handle) => store.listAgents(wsId, { includeArchived: true }).find((a) => a.handle === handle);
const userCaller = (service, wsId) => service.authenticate(service.userCredentials(wsId).token);
const orchCaller = (service, wsId) => service.authenticate(service.orchestratorCredentials(wsId).token);
const reasonOf = (code, reason) => (error) => {
  assert.equal(error.code, code, error.message);
  if (reason) assert.equal(error.data?.reason, reason, error.message);
  return true;
};

/** Spawns a writable codex agent `dev` on TASK-1 and waits for its first turn. */
async function spawnDev(rt, { behavior } = {}) {
  rt.service.tasks.createTask(rt.ws.id, { title: 'Fix the parser', notes: 'Keep the public API; add a regression test.' });
  const spawned = await rt.service.spawnAgent(userCaller(rt.service, rt.ws.id), {
    handle: 'dev', cli: 'codex', model: 'gpt-5-codex', effort: 'high', taskId: 'TASK-1', brief: 'Fix the parser bug.',
  });
  await waitFor(() => byHandle(rt.store, rt.ws.id, 'dev')?.turnCount === 1 && byHandle(rt.store, rt.ws.id, 'dev').status === 'idle', { label: 'dev first turn' });
  return { spawned, agent: byHandle(rt.store, rt.ws.id, 'dev') };
}

test('tool catalog: HandoffAgent for the Orchestrator and the person only', () => {
  assert.ok(workstreamToolsForRole('orchestrator').includes('HandoffAgent'));
  assert.ok(workstreamToolsForRole('user').includes('HandoffAgent'));
  for (const role of ['task-agent', 'listener', 'swarm-member']) assert.equal(workstreamToolsForRole(role).includes('HandoffAgent'), false, role);
});

test('codex → claude on a dirty real Git worktree: same agent, fresh conversation, brief carries task, Git state and turns', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root, { 'README.md': '# app\n', 'parser.js': 'exports.parse = () => null;\n' });
  const rt = await makeRuntime(t, {
    root, repo,
    behaviors: {
      dev: async ({ cwd, spec }) => {
        if (spec.cliId === 'codex') {
          writeFileSync(join(cwd, 'parser.js'), 'exports.parse = (s) => s.trim();\n');
          writeFileSync(join(cwd, 'notes-未跟踪.txt'), 'draft\n');
          return 'parser half done';
        }
        return 'claude picked it up';
      },
    },
  });
  const { spawned, agent: before } = await spawnDev(rt);
  assert.ok(spawned.worktreePath && existsSync(spawned.worktreePath));
  assert.equal(before.cliId, 'codex');
  assert.ok(before.providerSessionId);

  const orch = startMcp(rt.service.orchestratorCredentials(rt.ws.id));
  t.after(() => orch.close());
  assert.ok((await orch.tools()).includes('HandoffAgent'));
  const result = await orch.call('HandoffAgent', { sessionId: 'dev', targetCli: 'claude', reason: 'codex quota is out' });
  assert.equal(result.fromCli, 'codex');
  assert.equal(result.toCli, 'claude');
  assert.equal(result.started, true);
  assert.equal(result.worktreePath, before.worktreePath);
  assert.equal(result.branch, before.branch);
  assert.equal(result.agent.agentId ?? result.agent.id, before.id);

  await waitFor(() => rt.drivers.length === 2 && rt.drivers[1].prompts.length === 1, { label: 'claude first turn' });
  await waitFor(() => byHandle(rt.store, rt.ws.id, 'dev').status === 'idle' && byHandle(rt.store, rt.ws.id, 'dev').turnCount === 2, { label: 'claude turn done' });
  assert.equal(rt.drivers[0].processExited, true, 'the codex process exited before claude started');
  assert.equal(rt.drivers[1].spec.cliId, 'claude');
  assert.equal(rt.drivers[1].openInput.resumeSessionId ?? null, null, 'claude starts a fresh conversation');

  const after = byHandle(rt.store, rt.ws.id, 'dev');
  assert.equal(after.id, before.id);
  assert.equal(after.handle, 'dev');
  assert.equal(after.taskId, 'TASK-1');
  assert.equal(after.worktreePath, before.worktreePath);
  assert.equal(after.branch, before.branch);
  assert.equal(after.cliId, 'claude');
  assert.equal(after.model, null, 'a codex model name means nothing to claude');
  assert.equal(after.effort, null);
  assert.notEqual(after.providerSessionId, before.providerSessionId);

  // The dirty tracked and untracked files survive the switch untouched.
  assert.equal(readFileSync(join(before.worktreePath, 'parser.js'), 'utf8'), 'exports.parse = (s) => s.trim();\n');
  assert.equal(readFileSync(join(before.worktreePath, 'notes-未跟踪.txt'), 'utf8'), 'draft\n');
  assert.match(git(before.worktreePath, 'status', '--short'), /parser\.js/);

  const prompt = rt.drivers[1].prompts[0];
  for (const needle of ['# CLI handoff for @dev', 'codex → claude', 'codex quota is out', 'TASK-1', 'Fix the parser', 'Keep the public API', 'parser.js', 'notes-未跟踪.txt', '1 file changed', 'parser half done', 'Fix the parser bug.']) {
    assert.ok(prompt.includes(needle), `brief contains ${needle}`);
  }

  // One timeline: the codex turn, the handoff marker, then the claude turn.
  const transcript = await orch.call('ReadAgentTranscript', { sessionId: 'dev' });
  assert.equal(transcript.totalTurns, 3);
  const dump = JSON.stringify(transcript.turns);
  assert.ok(dump.includes('[handoff] codex → claude'));
  assert.ok(transcript.turns[0].prompt.includes('Fix the parser bug.'), 'the codex turn is kept');
  assert.equal(transcript.turns[1].stopReason, 'handoff');
  assert.ok(transcript.turns[2].prompt.includes('# CLI handoff for @dev'), 'the claude turn follows on the same timeline');
  const events = rt.store.listBoardEvents(rt.ws.id).map((e) => e.summary);
  assert.ok(events.some((s) => s.includes('热接力：codex → claude')), 'board event recorded');
});

test('the switch waits for the OS exit; meanwhile the agent is under the lifecycle hold', async (t) => {
  const root = tmpDir(t);
  const drivers = [];
  const rt = await makeRuntime(t, {
    root, repo: makeRepo(root),
    extra: { launchDriver: (spec) => { const d = new FakeTaskDriver(spec, async () => 'ok', drivers); if (spec.cliId === 'codex') d.holdExit = true; return d; } },
  });
  rt.drivers = drivers;
  const { agent } = await spawnDev(rt);
  const user = userCaller(rt.service, rt.ws.id);
  const handing = rt.service.handoffAgent(orchCaller(rt.service, rt.ws.id), { sessionId: 'dev', targetCli: 'claude' });
  await waitFor(() => drivers[0].alive === false, { label: 'close called' });
  assert.equal(rt.service.runner.hasLiveWriter(agent.id), true);
  await assert.rejects(rt.service.sendMessage(user, { sessionId: 'dev', message: 'hurry' }), reasonOf('operation_rejected', 'lifecycle_busy'));
  await assert.rejects(rt.service.handoffAgent(user, { sessionId: 'dev', targetCli: 'grok' }), reasonOf('operation_rejected', 'lifecycle_busy'));
  assert.equal(drivers.length, 1, 'no second process while the old one may still write');
  assert.equal(byHandle(rt.store, rt.ws.id, 'dev').cliId, 'codex');
  drivers[0].confirmExit();
  const result = await handing;
  assert.equal(result.toCli, 'claude');
  await waitFor(() => drivers.length === 2 && drivers[1].prompts.length === 1, { label: 'claude started after exit' });
});

test('an unconfirmed exit aborts the handoff with stop_unconfirmed and changes nothing', async (t) => {
  const root = tmpDir(t);
  const drivers = [];
  const rt = await makeRuntime(t, {
    root, repo: makeRepo(root),
    extra: { launchDriver: (spec) => { const d = new FakeTaskDriver(spec, async () => 'ok', drivers); d.holdExit = true; return d; } },
  });
  rt.drivers = drivers;
  const { agent } = await spawnDev(rt);
  const timelineBefore = rt.service.agentTimeline(agent.id).turns.length;
  await assert.rejects(rt.service.handoffAgent(orchCaller(rt.service, rt.ws.id), { sessionId: 'dev', targetCli: 'claude' }), reasonOf('operation_rejected', 'stop_unconfirmed'));
  const after = byHandle(rt.store, rt.ws.id, 'dev');
  assert.equal(after.cliId, 'codex');
  assert.equal(after.model, 'gpt-5-codex');
  assert.equal(after.providerSessionId, agent.providerSessionId);
  assert.equal(drivers.length, 1, 'the new CLI was never launched');
  assert.equal(rt.service.agentTimeline(agent.id).turns.length, timelineBefore, 'no handoff marker');
  assert.equal(rt.service.runner.hasLiveWriter(agent.id), true);
  for (const d of drivers) d.confirmExit();
  await waitFor(() => !rt.service.runner.hasLiveWriter(agent.id), { label: 'slot freed' });
});

test('I4: an unknown outcome needs a fresh ackToken before the old CLI is stopped', async (t) => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, {
    root, repo: makeRepo(root),
    behaviors: {
      dev: async ({ turn, driver, cwd, spec }) => {
        if (spec.cliId !== 'codex' || turn === 1) return 'ok';
        writeFileSync(join(cwd, 'half.txt'), 'half\n');
        await new Promise((resolve) => driver.turnAbort.signal.addEventListener('abort', resolve));
        driver.hung = true;
        return '';
      },
    },
  });
  const { agent } = await spawnDev(rt);
  const orch = orchCaller(rt.service, rt.ws.id);
  await rt.service.sendMessage(orch, { sessionId: 'dev', message: 'continue' });
  await waitFor(() => byHandle(rt.store, rt.ws.id, 'dev').status === 'running', { label: 'running' });
  await assert.rejects(rt.service.handoffAgent(orch, { sessionId: 'dev', targetCli: 'claude' }), reasonOf('operation_rejected', 'agent_busy'));
  await rt.service.interruptAgent(orch, { sessionId: 'dev', force: true });
  await waitFor(() => byHandle(rt.store, rt.ws.id, 'dev').lastOutcomeUnknown === true, { label: 'unknown' });

  await assert.rejects(rt.service.handoffAgent(orch, { sessionId: 'dev', targetCli: 'claude' }), reasonOf('outcome_unknown_requires_ack', 'outcome_unknown_requires_ack'));
  assert.equal(byHandle(rt.store, rt.ws.id, 'dev').cliId, 'codex');
  const inspected = await rt.service.inspectAgentOutcome(orch, { sessionId: 'dev' });
  assert.ok(inspected.ackToken);
  // The workspace changes after inspection: the stale token is refused.
  writeFileSync(join(agent.worktreePath, 'later.txt'), 'later\n');
  await assert.rejects(rt.service.handoffAgent(orch, { sessionId: 'dev', targetCli: 'claude', acknowledgeUnknownOutcome: inspected.ackToken }), (error) => error.code === 'outcome_unknown_requires_ack');
  assert.equal(byHandle(rt.store, rt.ws.id, 'dev').cliId, 'codex');
  const fresh = await rt.service.inspectAgentOutcome(orch, { sessionId: 'dev' });
  const result = await rt.service.handoffAgent(orch, { sessionId: 'dev', targetCli: 'claude', acknowledgeUnknownOutcome: fresh.ackToken });
  assert.equal(result.toCli, 'claude');
  const after = byHandle(rt.store, rt.ws.id, 'dev');
  assert.equal(after.lastOutcomeUnknown, false);
  assert.ok(existsSync(join(agent.worktreePath, 'half.txt')));
});

test('autoStart=false keeps the brief for the next message; a second handoff carries it (zero loss)', async (t) => {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), behaviors: { dev: async ({ spec }) => `done by ${spec.cliId}` } });
  await spawnDev(rt);
  const user = userCaller(rt.service, rt.ws.id);
  const first = await rt.service.handoffAgent(user, { sessionId: 'dev', targetCli: 'claude', autoStart: false, model: 'opus' });
  assert.equal(first.started, false);
  assert.equal(byHandle(rt.store, rt.ws.id, 'dev').status, 'idle');
  assert.equal(byHandle(rt.store, rt.ws.id, 'dev').model, 'opus');
  assert.equal(rt.drivers.length, 1, 'nothing launched yet');
  const second = await rt.service.handoffAgent(user, { sessionId: 'dev', targetCli: 'grok', reason: 'claude is slow today' });
  assert.equal(second.fromCli, 'claude');
  assert.equal(second.carriedMessages, 1, 'the earlier undelivered brief is carried');
  await waitFor(() => rt.drivers.length === 2 && rt.drivers[1].prompts.length === 1, { label: 'grok first turn' });
  const prompt = rt.drivers[1].prompts[0];
  assert.ok(prompt.includes('claude → grok'));
  assert.ok(prompt.includes('Queued instructions not yet delivered'));
  assert.ok(prompt.includes('codex → claude'), 'the first brief survives inside the second');
  await waitFor(() => byHandle(rt.store, rt.ws.id, 'dev').status === 'idle' && byHandle(rt.store, rt.ws.id, 'dev').turnCount === 2, { label: 'grok done' });

  // autoStart=false then SendMessage: the brief arrives together with the message.
  await rt.service.handoffAgent(user, { sessionId: 'dev', targetCli: 'claude', autoStart: false });
  await rt.service.sendMessage(user, { sessionId: 'dev', message: 'please also update the changelog' });
  await waitFor(() => rt.drivers.length === 3 && rt.drivers[2].prompts.length === 1, { label: 'claude turn' });
  assert.ok(rt.drivers[2].prompts[0].includes('# CLI handoff for @dev'));
  assert.ok(rt.drivers[2].prompts[0].includes('please also update the changelog'));
  // A person-initiated handoff tells the Orchestrator.
  await waitFor(() => rt.wakes.some((w) => w.includes('[human-takeover]')), { label: 'orchestrator notified' });
});

test('refusals: role 403, uninstalled CLI, orchestrator, swarm member, archived, bad reason, read-only state', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const first = await makeRuntime(t, { root, repo, availableClis: ['codex', 'claude'] });
  const { agent } = await spawnDev(first);
  const { service, store, ws } = first;
  const orch = service.orchestratorCredentials(ws.id);
  const devCreds = service.issueAgentCredentials(ws.id, agent.id);
  const listener = store.insertAgent(ws.id, { role: 'listener', title: 'watch', handle: 'watcher', cliId: 'codex', cwd: repo, readOnly: true });
  const member = store.insertAgent(ws.id, { role: 'swarm-member', title: 'be', handle: 'backend', cliId: 'codex', cwd: repo, swarmSessionId: 'sw_x', swarmMemberId: 'swm_x' });
  assert.equal((await rawCall(devCreds, 'HandoffAgent', { sessionId: 'dev', targetCli: 'claude' })).status, 403);
  assert.equal((await rawCall(service.issueAgentCredentials(ws.id, listener.id), 'HandoffAgent', { sessionId: 'dev', targetCli: 'claude' })).status, 403);
  assert.equal((await rawCall(service.issueAgentCredentials(ws.id, member.id), 'HandoffAgent', { sessionId: 'dev', targetCli: 'claude' })).status, 403);

  const call = async (args) => (await rawCall(orch, 'HandoffAgent', args)).body;
  assert.equal((await call({ sessionId: 'dev', targetCli: 'grok' })).code, 'invalid_argument', 'grok is not installed here');
  assert.equal((await call({ sessionId: 'dev' })).code, 'invalid_argument');
  assert.equal((await call({ sessionId: 'dev', targetCli: 'claude', reason: 'x'.repeat(HANDOFF_REASON_MAX_CHARS + 1) })).code, 'invalid_argument');
  assert.equal((await call({ sessionId: 'orchestrator', targetCli: 'claude' })).data?.reason, 'not_handoffable');
  assert.equal((await call({ sessionId: 'backend', targetCli: 'claude' })).data?.reason, 'not_handoffable');
  assert.equal(byHandle(store, ws.id, 'dev').cliId, 'codex', 'nothing changed');

  await service.archiveAgent(userCaller(service, ws.id), { sessionId: 'watcher' });
  assert.equal((await call({ sessionId: 'watcher', targetCli: 'claude' })).data?.reason, 'agent_archived');

  await first.close();
  const file = join(root, 'workstreams', ws.id, 'workstream.json');
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  parsed.version = 99;
  writeFileSync(file, JSON.stringify(parsed));
  const second = await makeRuntime(t, { root, workstreamId: ws.id });
  const res = await rawCall(second.service.orchestratorCredentials(ws.id), 'HandoffAgent', { sessionId: 'dev', targetCli: 'claude' });
  assert.equal(res.body.code, 'state_read_only');
});

test('brief helpers: UTF-8 cap never splits a character; queued messages are never shortened', () => {
  const capped = capUtf8('交接包', 4);
  assert.equal(capped.text, '交');
  assert.equal(capped.truncated, true);
  const long = 'm'.repeat(10_000);
  const brief = buildHandoffBrief({
    agent: { handle: 'dev', workspaceMode: 'worktree', cwd: '/w', worktreePath: '/w', branch: 'b', readOnly: false, taskId: null },
    fromCli: 'codex', toCli: 'claude', git: { available: false, status: '', diffStat: '', note: 'n/a' }, timeline: null, carried: [long],
  });
  assert.ok(brief.includes(long));
  assert.ok(brief.includes('Branch: b'));
  assert.ok(!brief.includes('## Task'));
});
