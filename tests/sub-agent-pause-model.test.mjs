// The person pauses a task agent, changes its model or effort, and lets it go on: nothing queued is
// lost, the pause survives a restart, the conversation stays, and the Orchestrator can neither work
// around the pause nor override the person's model. Plus the composer's pure model.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

import { WorkstreamAgentModels } from '../dist-electron/workstream/workstream-agent-models.js';
import { driverCapabilities } from '../dist-electron/agent-drivers/driver-capabilities.js';
import { insertTestMember } from './helpers/sqlite-runtime.mjs';
import { delay, FakeTaskDriver, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const option = (model, efforts, isDefault = false) => ({
  id: model, model, displayName: model, description: '', isDefault, efforts: efforts.map((value) => ({ value, description: '' })), defaultEffort: null, images: false,
});
const CODEX = [option('gpt-5.5', ['low', 'medium', 'high'], true), option('gpt-5.5-mini', ['low'])];

function memoryStorage() {
  const rows = new Map();
  return {
    rows, fail: false,
    readAgentModels: async () => [...rows].map(([workstreamId, settings]) => ({ workstreamId, settings })),
    async saveAgentModels({ workstreamId, settings }) {
      if (this.fail) throw new Error('disk full');
      if (settings) rows.set(workstreamId, structuredClone(settings)); else rows.delete(workstreamId);
    },
  };
}

/** Records what each turn asked for, and stops a turn on request unless `stubborn`. */
class PausableDriver extends FakeTaskDriver {
  inputs = [];

  async startTurn(input) {
    this.inputs.push({ model: input.model, effort: input.effort });
    return super.startTurn(input);
  }

  async interrupt() {
    if (this.stubborn || !this.busy) return false;
    const turnKey = this.latestTurnKey;
    this.hung = true;
    this.busy = false;
    this.turnAbort.abort();
    setImmediate(() => {
      this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'interrupted', finalText: '', diff: null, usage: null, error: null });
      this.hung = false;
    });
    return true;
  }
}

/** A turn that runs until it is stopped. */
const untilStopped = ({ driver }) => new Promise((resolve) => { driver.turnAbort.signal.addEventListener('abort', () => resolve(''), { once: true }); });

async function runtime(t, { root = tmpDir(t), repo, storage = memoryStorage(), dev, stubborn = false, ...rest } = {}) {
  const models = new WorkstreamAgentModels({ storage, global: () => ({}), models: (cli) => (cli === 'codex' ? CODEX : []) });
  await models.load();
  const drivers = [];
  const rt = await makeRuntime(t, {
    root, repo: repo ?? makeRepo(root), ...rest,
    extra: {
      agentModels: models,
      launchDriver: (spec) => {
        const driver = new PausableDriver(spec, dev ?? (async ({ turn }) => `done ${turn}`), drivers);
        driver.stubborn = stubborn;
        return driver;
      },
    },
  });
  const orch = rt.service.authenticate(rt.service.orchestratorCredentials(rt.ws.id).token);
  const agent = (handle = 'dev') => rt.store.listAgents(rt.ws.id, { includeArchived: true }).find((entry) => entry.handle === handle);
  const idle = (turns) => waitFor(() => agent()?.status === 'idle' && agent().turnCount === turns && !rt.service.runner.isRunning(agent().id), { label: `idle after ${turns} turns` });
  const running = (turns = 1) => waitFor(() => rt.service.runner.isRunning(agent()?.id) && drivers.at(-1)?.turns === turns && drivers.at(-1).busy, { label: `turn ${turns} running` });
  const spawn = (args = {}) => rt.service.spawnAgent(orch, { handle: 'dev', cli: 'codex', model: 'gpt-5.5', effort: 'high', brief: 'go', readOnly: true, ...args });
  const pause = () => rt.service.personPauseAgent(rt.ws.id, agent().id);
  const resume = () => rt.service.personResumeAgent(rt.ws.id, agent().id);
  const change = (model, effort = null) => rt.service.personChangeAgentModel(rt.ws.id, agent().id, { model, effort });
  const send = (message, caller = orch) => rt.service.sendMessage(caller, { sessionId: 'dev', message });
  const view = () => rt.service.agentView(agent());
  const queued = () => rt.service.runner.queuedMessages(agent().id);
  return { ...rt, models, storage, drivers, orch, agent, idle, running, spawn, pause, resume, change, send, view, queued, root };
}

const refused = (reason) => (error) => {
  assert.equal(error.data?.reason, reason, error.message);
  return true;
};

test('pause stops the turn and keeps messages; change model; resume runs everything in the same conversation', async (t) => {
  let first = true;
  const rt = await runtime(t, { dev: (input) => { if (!first) return Promise.resolve('ok'); first = false; return untilStopped(input); } });
  await rt.spawn();
  await rt.running();
  await rt.send('queued before the pause');
  const session = rt.agent().providerSessionId;
  assert.deepEqual([rt.view().effectiveModel, rt.view().pausedByPerson], [undefined, undefined]);

  await assert.rejects(rt.change('gpt-5.5-mini', 'low'), refused('agent_busy'));
  const paused = await rt.pause();
  assert.deepEqual([paused.paused, paused.interrupted, paused.via, paused.lastOutcomeUnknown], [true, true, 'turn', false]);
  assert.equal(rt.view().pausedByPerson, true);
  assert.equal(rt.queued(), 1);

  const late = await rt.send('queued while paused');
  assert.equal(late.pausedByPerson, true);
  assert.match(late.note, /人已暂停/);
  await delay(150);
  assert.deepEqual([rt.queued(), rt.drivers[0].turns], [2, 1], 'nothing starts while paused');

  assert.equal((await rt.change('gpt-5.5-mini', 'low')).changed, true);
  assert.equal(rt.queued(), 2, 'a model change keeps the queue');
  assert.equal(rt.drivers[0].turns, 1, 'and starts nothing');
  assert.equal((await rt.resume()).resumed, true);
  await rt.idle(2);
  assert.equal(rt.drivers.length, 1, 'the process is reused');
  assert.equal(rt.agent().providerSessionId, session);
  assert.deepEqual(rt.drivers[0].inputs, [{ model: undefined, effort: undefined }, { model: 'gpt-5.5-mini', effort: 'low' }]);
  const prompt = rt.drivers[0].prompts[1];
  for (const text of ['queued before the pause', 'queued while paused', '上一轮被人暂停']) assert.ok(prompt.includes(text), text);

  await rt.send('one more');
  await rt.idle(3);
  assert.deepEqual(rt.drivers[0].inputs[2], { model: undefined, effort: undefined }, 'the live process already runs on it');
  assert.equal(rt.view().modelPinned, true);

  await waitFor(() => rt.wakes.join('\n').includes('人让 @dev'), { label: 'orchestrator told' });
  assert.match(rt.wakes.join('\n'), /人暂停了 @dev[^]*不要为它的工作另派 Agent/);
  const timeline = rt.service.agentTimeline(rt.agent().id);
  const change = timeline.turns.find((turn) => turn.prompt === '人切换了模型');
  assert.match(JSON.stringify(change.items), /gpt-5\.5 · high → gpt-5\.5-mini · low/);
});

test('a new instruction from the person lifts the pause and comes with what was queued', async (t) => {
  const rt = await runtime(t);
  await rt.spawn();
  await rt.idle(1);
  assert.equal((await rt.pause()).interrupted, false);
  await rt.send('from the orchestrator');
  await rt.service.personSendToAgent(rt.ws.id, rt.agent().id, '改用新的方案');
  await rt.idle(2);
  assert.equal(rt.view().pausedByPerson, undefined);
  const prompt = rt.drivers[0].prompts[1];
  assert.ok(prompt.includes('from the orchestrator') && prompt.includes('改用新的方案'));
  // Paused while idle, with nothing queued: going on starts no empty turn.
  await rt.pause();
  assert.equal((await rt.resume()).resumed, true);
  await delay(100);
  assert.equal(rt.drivers[0].turns, 2);
  assert.equal((await rt.resume()).resumed, false, 'a second resume is a no-op');
});

test('a pause survives a restart with its queue; the changed model opens the resumed conversation', async (t) => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const storage = memoryStorage();
  const one = await runtime(t, { root, repo, storage, dev: untilStopped });
  await one.spawn();
  await one.running();
  await one.pause();
  await one.send('still here after the restart');
  await one.change('gpt-5.5-mini', 'low');
  const session = one.agent().providerSessionId;
  await one.close();

  const two = await runtime(t, { root, repo, storage, workstreamId: one.ws.id });
  await delay(200);
  assert.equal(two.view().pausedByPerson, true);
  assert.equal(two.drivers.length, 0, 'nothing starts on its own');
  assert.equal(two.queued(), 1);
  await two.resume();
  await two.idle(2);
  assert.deepEqual([two.drivers[0].openInput.resumeSessionId, two.drivers[0].openInput.model, two.drivers[0].openInput.effort], [session, 'gpt-5.5-mini', 'low']);
  assert.ok(two.drivers[0].prompts[0].includes('still here after the restart') && two.drivers[0].prompts[0].includes('上一轮被人暂停'));
});

test('going back to the default effort restarts the process on the same conversation; the model cannot be cleared', async (t) => {
  const rt = await runtime(t);
  await rt.spawn();
  await rt.idle(1);
  const session = rt.agent().providerSessionId;
  await assert.rejects(rt.change(null, 'low'), /不能改回 CLI 默认模型/);
  await assert.rejects(rt.change('gpt-5.5-mini', 'high'), /不支持思考等级 high/);
  assert.equal((await rt.change('gpt-5.5', 'high')).changed, false);
  assert.equal(rt.view().modelPinned, undefined, 'a no-op pins nothing');
  await rt.change('gpt-5.5', null);
  await rt.send('go on');
  await rt.idle(2);
  assert.equal(rt.drivers.length, 2);
  assert.deepEqual([rt.drivers[1].openInput.resumeSessionId, rt.drivers[1].openInput.effort], [session, null]);
});

test('a forced stop leaves the outcome unknown: the person confirms it before changing the model or going on', async (t) => {
  let first = true;
  const rt = await runtime(t, { stubborn: true, dev: (input) => { if (!first) return Promise.resolve('ok'); first = false; return untilStopped(input); } });
  await rt.spawn();
  await rt.running();
  await rt.send('keep me');
  const paused = await rt.pause();
  assert.deepEqual([paused.via, paused.lastOutcomeUnknown, rt.queued()], ['process', true, 1]);
  await assert.rejects(rt.change('gpt-5.5-mini', 'low'), refused('outcome_unknown'));
  await assert.rejects(rt.resume(), refused('outcome_unknown'));
  rt.service.acknowledgeUnknownOutcomeByPerson(rt.ws.id, rt.agent().id);
  await delay(150);
  assert.equal(rt.drivers.length, 1, 'confirming does not lift the pause');
  await rt.change('gpt-5.5-mini', 'low');
  await rt.resume();
  await waitFor(() => rt.drivers[1]?.turns === 1 && rt.agent().status === 'idle', { label: 'resumed' });
  assert.equal(rt.drivers[1].openInput.model, 'gpt-5.5-mini');
  assert.ok(rt.drivers[1].prompts[0].includes('keep me'));
});

test('the Orchestrator can neither work around a pause nor override the person\'s model', async (t) => {
  const rt = await runtime(t);
  await rt.spawn();
  await rt.idle(1);
  await rt.pause();
  const handoff = (args) => rt.service.handoffAgent(rt.orch, { sessionId: 'dev', ...args });
  await assert.rejects(handoff({ targetCli: 'claude' }), refused('paused_by_person'));
  await assert.rejects(rt.service.archiveAgent(rt.orch, { sessionId: 'dev' }), refused('paused_by_person'));
  await assert.rejects(rt.service.interruptAgent(rt.orch, { sessionId: 'dev' }), refused('paused_by_person'));
  await rt.change('gpt-5.5-mini', 'low');
  await rt.resume();
  await assert.rejects(handoff({ targetCli: 'claude' }), refused('agent_model_pinned'));
  await assert.rejects(handoff({ targetCli: 'codex', model: 'gpt-5.5' }), refused('agent_model_pinned'));
  assert.deepEqual([rt.agent().cliId, rt.agent().model], ['codex', 'gpt-5.5-mini']);
  // Only this agent: another one still takes what the Orchestrator asks for.
  await rt.spawn({ handle: 'other', model: 'gpt-5.5', effort: 'low' });
  assert.equal(rt.agent('other').model, 'gpt-5.5');
  await waitFor(() => rt.agent('other').turnCount === 1 && rt.agent('other').status === 'idle', { label: 'other done' });
});

test('another CLI while paused: still paused, the queue travels in the brief, and it starts on resume', async (t) => {
  const rt = await runtime(t);
  await rt.spawn();
  await rt.idle(1);
  await rt.pause();
  await rt.send('carried along');
  const moved = await rt.service.handoffAgent(rt.service.personCaller(rt.ws.id), { sessionId: 'dev', targetCli: 'claude', model: 'opus', effort: 'high' });
  assert.deepEqual([moved.toCli, moved.started, moved.agent.pausedByPerson], ['claude', false, true]);
  await delay(150);
  assert.equal(rt.drivers.length, 1);
  await rt.resume();
  await waitFor(() => rt.drivers[1]?.turns === 1 && rt.agent().status === 'idle', { label: 'claude ran' });
  assert.deepEqual([rt.drivers[1].spec.cliId, rt.drivers[1].openInput.model, rt.drivers[1].openInput.effort], ['claude', 'opus', 'high']);
  assert.ok(rt.drivers[1].prompts.join('\n').includes('carried along'));
});

test('a pause while a delivery is opening holds the message back; a failed write leaves the agent as it was', async (t) => {
  const rt = await runtime(t);
  const spawned = rt.spawn();
  await spawned;
  await rt.pause();
  await delay(300);
  const turns = rt.drivers.reduce((sum, driver) => sum + driver.turns, 0);
  assert.equal(rt.service.runner.isRunning(rt.agent().id), false);
  assert.equal(turns + rt.queued() >= 1, true, 'the brief was either delivered once or is still queued');
  await rt.resume();
  await waitFor(() => rt.agent().status === 'idle' && rt.queued() === 0 && rt.drivers.at(-1)?.busy === false, { label: 'brief handled' });
  assert.ok(rt.drivers.flatMap((driver) => driver.prompts).join('\n').includes('go'));

  rt.storage.fail = true;
  await assert.rejects(rt.pause(), /disk full/);
  assert.equal(rt.view().pausedByPerson, undefined);
  rt.storage.fail = false;
  const before = rt.agent().turnCount;
  await rt.send('works again');
  await waitFor(() => rt.agent().turnCount === before + 1 && rt.agent().status === 'idle', { label: 'not stuck' });
});

test('a pause while an approval is waiting declines it and frees the turn', async (t) => {
  let answer = null;
  const rt = await runtime(t, {
    dev: async (input) => {
      if (input.turn > 1) return 'ok';
      answer = await input.request({ command: 'npm install left-pad' });
      return untilStopped(input);
    },
  });
  await rt.spawn();
  await waitFor(() => rt.service.runner.listPermissionRequests(rt.ws.id).length === 1 || answer, { label: 'approval raised' });
  await rt.pause();
  await waitFor(() => answer !== null, { label: 'answered' });
  assert.equal(answer.allow ?? answer.approved ?? answer.decision === 'accept', false, JSON.stringify(answer));
  assert.equal(rt.service.runner.listPermissionRequests(rt.ws.id).length, 0);
  assert.equal(rt.agent().waitingOn, null);
});

test('Swarm members, archived agents and archived Workstreams have no pause or model control', async (t) => {
  const rt = await runtime(t);
  await rt.spawn();
  await rt.idle(1);
  await rt.pause();
  await rt.service.archiveAgent(rt.service.personCaller(rt.ws.id), { sessionId: 'dev' });
  assert.equal(rt.view().pausedByPerson, undefined, 'archiving ends the pause');
  await assert.rejects(rt.pause(), refused('agent_archived'));
  await assert.rejects(rt.change('gpt-5.5-mini'), refused('agent_archived'));
  const member = insertTestMember(rt.store, rt.ws, 'mate');
  await assert.rejects(rt.service.personPauseAgent(rt.ws.id, member.id), /Swarm 成员/);
  await assert.rejects(rt.service.personChangeAgentModel(rt.ws.id, member.id, { model: 'gpt-5.5', effort: null }), /Swarm 成员/);
});

// Composer model ----------------------------------------------------------------------------------

const dir = mkdtempSync(join(tmpdir(), 'aha-sub-agent-composer-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
for (const name of ['composer-tokens', 'sub-agent-composer']) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  writeFileSync(join(dir, `${name}.mjs`), outputText.replace("'./composer-tokens'", "'./composer-tokens.mjs'"));
}
const ui = await import(pathToFileURL(join(dir, 'sub-agent-composer.mjs')).href);

test('composer: running locks the model, paused and idle open it, and every lock says why', () => {
  const agent = { role: 'task-agent', status: 'idle', waitingOn: null, archived: null, lastOutcomeUnknown: false, pendingMessageCount: 0, workspaceMode: 'worktree', worktreePath: 'C:/wt', integrationId: null };
  const pick = (extra, readOnly = false) => { const c = ui.subAgentControls({ ...agent, ...extra }, readOnly); return [c.canPause, c.canResume, c.modelLock]; };
  assert.deepEqual(pick({}), [false, false, null]);
  assert.deepEqual(pick({ status: 'running' }), [true, false, '先暂停再切换']);
  assert.deepEqual(pick({ status: 'pending', pausedByPerson: true }), [false, true, null]);
  assert.equal(ui.subAgentControls({ ...agent, pausedByPerson: true, pendingMessageCount: 2 }, false).hint, '已暂停 · 2 条排队');
  assert.deepEqual(pick({ pausedByPerson: true, lastOutcomeUnknown: true }), [false, false, '先确认上一轮结果，再切换模型']);
  for (const [extra, readOnly] of [[{ remoteDeviceId: 'B', status: 'pending' }], [{ remoteTaskId: 'peer', status: 'running' }],
    [{ role: 'swarm-member', status: 'running' }], [{ archived: 'archived' }], [{ worktreePath: null, status: 'pending' }], [{ status: 'running' }, true]]) {
    const [canPause, canResume, lock] = pick(extra, readOnly);
    assert.deepEqual([canPause, canResume, Boolean(lock)], [false, false, true], JSON.stringify(extra));
  }
});

test('composer: 暂停 and 继续 sit where 发送 is, by the same rule as the coordinator', () => {
  const agent = { role: 'task-agent', status: 'running', waitingOn: null, archived: null, lastOutcomeUnknown: false, pendingMessageCount: 0, workspaceMode: 'none', worktreePath: null, integrationId: null };
  const buttons = (extra, hasText) => Object.entries(ui.composerButtons(ui.subAgentControls({ ...agent, ...extra }, false), hasText)).filter(([, shown]) => shown).map(([name]) => name).join();
  assert.deepEqual([buttons({}, false), buttons({}, true), buttons({ status: 'idle' }, false)], ['pause', 'pause,send', 'send']);
  const paused = { pausedByPerson: true, status: 'pending' };
  assert.deepEqual([buttons(paused, false), buttons(paused, true), buttons({ ...paused, lastOutcomeUnknown: true }, true)], ['resume', 'send', 'resume']);
  for (const extra of [{ role: 'swarm-member' }, { role: 'orchestrator' }, { archived: 'computer-kept' }]) assert.equal(buttons(extra, false), 'send');
  assert.deepEqual(ui.composerButtons(null, false), { pause: false, resume: false, send: true }, 'a Swarm member has no controls');
});

test('composer: names the model and effort, drops an unsupported effort, and refuses a bad model id', () => {
  assert.deepEqual(ui.runsOnLabel({ cliId: 'codex', model: 'gpt-5.5', effort: 'high' }), { model: 'gpt-5.5', effort: '高' });
  assert.deepEqual(ui.runsOnLabel({ cliId: 'codex', model: null }), { model: '默认模型', effort: '默认' });
  assert.deepEqual(ui.runsOnLabel({ cliId: 'codex', model: null, effectiveModel: 'gpt-5.5', effectiveEffort: 'high' }), { model: 'gpt-5.5（默认）', effort: '高（默认）' });
  for (const cli of ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'pi']) {
    assert.equal(ui.runsOnLabel({ cliId: cli, model: null }).effort !== null, driverCapabilities(cli).efforts, `${cli} matches its driver`);
  }
  const provider = { models: CODEX, efforts: ['low', 'medium', 'high'], suggestions: [] };
  const draft = ui.modelDraft({ cliId: 'codex', model: 'gpt-5.5', effort: 'high' });
  assert.equal(ui.withModel(draft, 'gpt-5.5-mini', provider).effort, null);
  assert.equal(ui.withModel(draft, 'my-own-model', provider).effort, 'high');
  const agent = { cliId: 'codex', model: 'gpt-5.5', effort: 'high' };
  assert.equal(ui.modelDraftChanged(draft, agent), false);
  assert.equal(ui.modelDraftChanged({ ...draft, effort: null }, agent), true);
  for (const model of ['--x', 'a b', '']) assert.ok(ui.draftModelProblem({ ...draft, model }, agent), model);
  assert.equal(ui.draftModelProblem({ cliId: 'claude', model: '', effort: null }, agent), null, 'another CLI may use its default');
});
