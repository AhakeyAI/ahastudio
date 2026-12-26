// Paused sub-agents together with the objective: working ones stop and go on with it, ones the person paused
// alone do not, and a paused agent neither counts as working nor as stalled. One agent alone: sub-agent-pause-model.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import electron from 'electron';

import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { WorkstreamAgentModels } from '../dist-electron/workstream/workstream-agent-models.js';
import { WorkstreamObjectives } from '../dist-electron/workstream/workstream-objective.js';
import { FakeTaskDriver, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const GOAL = { goal: '迁移设置页', criteria: ['测试通过'], limits: { maxFollowUps: 10, maxHours: 8, maxAgentTurns: null } };

/** A CLI that ends its turn as interrupted when asked, unless `stubborn`. */
class StoppableDriver extends FakeTaskDriver {
  async interrupt() {
    if (this.stubborn || !this.busy) return false;
    this.hung = true;
    this.busy = false;
    this.turnAbort.abort();
    const turnKey = this.latestTurnKey;
    setImmediate(() => this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'interrupted', finalText: '', diff: null, usage: null, error: null }));
    return true;
  }

  async startTurn(input) {
    this.hung = false;
    return super.startTurn(input);
  }
}

const modelStorage = () => ({ readAgentModels: async () => [], saveAgentModels: async () => {} });

function objectiveStorage() {
  const rows = new Map();
  return {
    readObjectives: async () => [...rows].map(([workstreamId, objective]) => ({ workstreamId, objective })),
    saveObjective: async ({ workstreamId, objective }) => { if (objective) rows.set(workstreamId, structuredClone(objective)); else rows.delete(workstreamId); },
  };
}

/** Turns whose prompt says `LONGWORK` run until stopped or released; every other turn ends at once. */
async function runtime(t, options = {}) {
  const root = tmpDir(t);
  const agentModels = new WorkstreamAgentModels({ storage: modelStorage(), global: () => ({}), models: () => [] });
  const objectives = new WorkstreamObjectives(objectiveStorage());
  await objectives.load();
  const drivers = [];
  const clock = { offset: 0 };
  const releases = new Map();
  const behavior = ({ prompt, spec }) => (/LONGWORK/.test(prompt) && !/上一轮被人暂停/.test(prompt)
    ? new Promise((resolve) => releases.set(spec.handle, resolve)) : 'ok');
  const rt = await makeRuntime(t, {
    root, repo: makeRepo(root),
    extra: {
      agentModels, objectives, now: () => Date.now() + clock.offset,
      launchDriver: (spec) => {
        const driver = new StoppableDriver(spec, behavior, drivers);
        driver.stubborn = options.stubborn === true;
        return driver;
      },
      ...options.extra,
    },
  });
  rt.service.restoreOrchestratorSession(rt.ws.id, 'agent-session-orch');
  const orch = rt.service.authenticate(rt.service.orchestratorCredentials(rt.ws.id).token);
  const id = rt.ws.id;
  const agent = (handle) => rt.store.listAgents(id, { includeArchived: true }).find((item) => item.handle === handle);
  const prompts = (handle) => drivers.filter((driver) => driver.spec.handle === handle).flatMap((driver) => driver.prompts);
  return {
    ...rt, id, orch, clock, releases, agent, prompts,
    running: async (handle, brief = 'LONGWORK') => {
      await rt.service.spawnAgent(orch, { handle, brief, readOnly: true });
      await waitFor(() => releases.has(handle), { label: `${handle} running` });
      return agent(handle).id;
    },
    pausedBy: (handle) => {
      const { paused } = agentModels.control(id, agent(handle).id);
      return paused ? (paused.withObjective ? 'objective' : 'person') : null;
    },
  };
}

test('objective: pausing it alone leaves agents working; with stopAgents they stop and come back with it', async (t) => {
  const rt = await runtime(t);
  await rt.service.setObjective(rt.id, GOAL);
  const mine = await rt.running('mine');
  await rt.service.personPauseAgent(rt.id, mine);
  const a = await rt.running('a');
  await rt.service.actOnObjective(rt.id, 'pause');
  assert.equal(rt.service.runner.isRunning(a), true);
  assert.equal(rt.pausedBy('a'), null);
  await rt.service.actOnObjective(rt.id, 'resume');

  await rt.service.actOnObjective(rt.id, 'pause', undefined, { stopAgents: true });
  assert.equal(rt.service.agentView(rt.agent('a')).pausedWithObjective, true);
  assert.equal(rt.service.runner.isRunning(a), false);
  assert.deepEqual([rt.pausedBy('a'), rt.pausedBy('mine')], ['objective', 'person']);
  await rt.service.actOnObjective(rt.id, 'resume');
  assert.deepEqual([rt.pausedBy('a'), rt.pausedBy('mine')], [null, 'person']);
  await waitFor(() => rt.prompts('a').some((text) => text.includes('上一轮被人暂停')), { label: 'a goes on' });
  assert.equal(rt.prompts('mine').length, 1);
});

test('objective: local pause reports a remote writer still running and never restarts it here', async (t) => {
  const remote = {
    origin: () => 'source', attempt: () => 'attempt', dispatch: async () => 'peer-task',
    status: () => ({ status: 'running', text: null }),
  };
  const rt = await runtime(t, { extra: { remote } });
  await rt.service.setObjective(rt.id, GOAL);
  await rt.running('local');
  const { agentId } = await rt.service.spawnAgent(rt.orch, { handle: 'away', cli: 'codex', brief: 'inspect', remoteDeviceId: 'B' });
  await assert.rejects(rt.service.personPauseAgent(rt.id, agentId), /远端/);
  await assert.rejects(rt.service.actOnObjective(rt.id, 'pause', undefined, { stopAgents: true }), /@away.*远端/);
  assert.equal(rt.service.objectiveView(rt.id).objective.status, 'paused');
  assert.deepEqual([rt.pausedBy('local'), rt.pausedBy('away')], ['objective', null]);
  await rt.service.actOnObjective(rt.id, 'resume');
  await waitFor(() => rt.prompts('local').length === 2, { label: 'local resumes' });
  assert.equal(rt.agent('away').status, 'running');
  assert.deepEqual(rt.prompts('away'), []);
});

test('objective: removing it leaves its agents paused for the person; pausing one alone detaches it', async (t) => {
  const rt = await runtime(t);
  await rt.service.setObjective(rt.id, GOAL);
  const a = await rt.running('a');
  await rt.running('b');
  await rt.service.actOnObjective(rt.id, 'pause', undefined, { stopAgents: true });
  await rt.service.personPauseAgent(rt.id, a);
  assert.deepEqual([rt.pausedBy('a'), rt.pausedBy('b')], ['person', 'objective']);
  await rt.service.actOnObjective(rt.id, 'clear');
  assert.deepEqual([rt.pausedBy('a'), rt.pausedBy('b')], ['person', 'person']);
});

test('objective: an agent that had to be killed waits for the person instead of going on with it', async (t) => {
  const rt = await runtime(t, { stubborn: true });
  await rt.service.setObjective(rt.id, GOAL);
  const a = await rt.running('a');
  await rt.service.actOnObjective(rt.id, 'pause', undefined, { stopAgents: true });
  assert.deepEqual([rt.pausedBy('a'), rt.agent('a').lastOutcomeUnknown], ['objective', true]);
  await rt.service.actOnObjective(rt.id, 'resume');
  assert.deepEqual([rt.pausedBy('a'), rt.prompts('a').length], ['person', 1], 'not started over an unknown outcome');
  assert.equal(rt.service.objectiveView(rt.id).waiting, 'person');
  rt.service.acknowledgeUnknownOutcomeByPerson(rt.id, a);
  await rt.service.personResumeAgent(rt.id, a);
  await waitFor(() => rt.prompts('a').at(-1).includes('上一轮被人暂停'), { label: 'goes on' });
});

test('storage: what stopped with the objective is still known after a restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-pauses-'));
  let profile = await openProfile(join(dir, 'profile'));
  t.after(async () => { await profile.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const open = async () => { const models = new WorkstreamAgentModels({ storage: profile.appState, global: () => ({}), models: () => [] }); await models.load(); return models; };
  const before = await open();
  await Promise.all([before.setControl('ws', 'a', { paused: { interrupted: true, withObjective: true } }), before.setControl('ws', 'b', { paused: { interrupted: false }, pinned: true })]);
  await profile.close();
  profile = await openProfile(join(dir, 'profile'));
  const after = await open();
  assert.deepEqual(after.pausedWithObjective('ws'), ['a']);
  assert.deepEqual([after.control('ws', 'a'), after.control('ws', 'b')], [{ paused: { interrupted: true, withObjective: true } }, { paused: { interrupted: false }, pinned: true }]);
});

test('objective: a paused agent does not count as working, and its unfinished turn waits for the person', async (t) => {
  const rt = await runtime(t);
  await rt.service.setObjective(rt.id, GOAL);
  const a = await rt.running('a');
  await rt.running('b');
  await rt.service.personPauseAgent(rt.id, a);
  assert.equal(rt.service.objectiveView(rt.id).waiting, 'agents', 'b still works');
  rt.releases.get('b')('done');
  await waitFor(() => rt.service.objectiveView(rt.id).waiting === 'person', { label: 'waits for the person' });
  await waitFor(() => !rt.service.wakeQueue.isInFlight(rt.id), { label: 'wakes settled' });
  rt.clock.offset += 60 * 60_000;
  await rt.service.sweepObjectives();
  rt.clock.offset += 60 * 60_000;
  assert.deepEqual(await rt.service.sweepObjectives(), [], 'not pushed');
  assert.equal(rt.service.objectiveView(rt.id).objective.status, 'active', 'and not paused as stuck');
});

test('a paused agent is never reported as stalled, unlike a silent one', async (t) => {
  const rt = await runtime(t, { extra: { stallWarningMs: () => 60_000 } });
  const b = await rt.running('b');
  const a = await rt.running('a');
  await rt.service.sendMessage(rt.orch, { sessionId: a, message: 'queued note' });
  await rt.service.personPauseAgent(rt.id, a);
  await waitFor(() => !rt.service.wakeQueue.isInFlight(rt.id), { label: 'wakes settled' });
  rt.service.runner.sweepStalled();
  rt.clock.offset += 5 * 60 * 60_000;
  t.mock.method(Date, 'now', ((real) => () => real() + rt.clock.offset)(Date.now));
  const stalled = rt.service.runner.sweepStalled();
  t.mock.restoreAll();
  assert.deepEqual(stalled, [b]);
});

test('IPC: only the window of the person, only known fields, the view carries the pause', async (t) => {
  const rt = await runtime(t);
  const a = await rt.running('a');
  const handlers = new Map();
  const { handle, removeHandler } = electron.ipcMain;
  Object.assign(electron.ipcMain, { handle: (channel, fn) => handlers.set(channel, fn), removeHandler: (channel) => handlers.delete(channel) });
  t.after(() => Object.assign(electron.ipcMain, { handle, removeHandler }));
  const win = { isDestroyed: () => false, webContents: { id: 7, isDestroyed: () => false, send: () => {} } };
  const registration = registerWorkstreamIpc({ liveWindow: () => win, getCurrentCwd: () => undefined }, {
    service: rt.service, orchestratorSessionId: () => 'agent-session-orch', ensureOrchestratorSession: async () => 'agent-session-orch',
    sendToOrchestrator: async () => ({ accepted: true, queued: false }), onAgentTimeline: () => () => {}, resolveRepo: async () => null,
  });
  t.after(() => registration.dispose());
  const invoke = (channel, payload, id = 7) => handlers.get(`workstream:${channel}`)({ sender: { id } }, { workstreamId: rt.id, ...payload });
  assert.equal((await invoke('pause-agent', { agentId: a }, 9)).ok, false);
  assert.equal((await invoke('pause-agent', { agentId: a, by: 'objective' })).ok, false);
  assert.equal((await invoke('objective-action', { action: 'pause', stopAgents: 'yes' })).ok, false);
  const paused = await invoke('pause-agent', { agentId: a });
  assert.equal(paused.ok, true, paused.error);
  assert.equal(paused.interrupted, true);
  const listed = await rt.service.listAgents(rt.orch, {});
  assert.match(JSON.stringify(listed), /人已暂停它/);
  const viewed = (await invoke('snapshot', {})).snapshot.agents;
  const shown = viewed.find((item) => item.id === a);
  assert.deepEqual([shown.tier, 'model' in shown, 'effort' in shown, shown.pausedByPerson, shown.pausedWithObjective], ['read-only', true, true, true, undefined]);
  assert.equal('tier' in viewed.find((item) => item.role === 'orchestrator'), false);
  assert.equal((await invoke('resume-agent', { agentId: a })).ok, true);
  assert.equal(rt.pausedBy('a'), null);
});
