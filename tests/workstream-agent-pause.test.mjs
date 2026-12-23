// The person pauses one sub-agent (or all working ones together with the objective): the turn stops, the queue
// stays, the Orchestrator cannot move it, and it goes on in the same conversation once the person says so.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import electron from 'electron';

import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { WorkstreamAgentPauses } from '../dist-electron/workstream/workstream-agent-pauses.js';
import { WorkstreamObjectives } from '../dist-electron/workstream/workstream-objective.js';
import { dispatchWorkstreamTool } from '../dist-electron/workstream/workstream-http.js';
import { FakeTaskDriver, delay, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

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

function pauseStorage(rows = new Map()) {
  return {
    rows,
    readAgentPauses: async () => [...rows].map(([workstreamId, pauses]) => ({ workstreamId, pauses: structuredClone(pauses) })),
    saveAgentPauses: async ({ workstreamId, pauses }) => { if (pauses) rows.set(workstreamId, structuredClone(pauses)); else rows.delete(workstreamId); },
  };
}

function objectiveStorage() {
  const rows = new Map();
  return {
    readObjectives: async () => [...rows].map(([workstreamId, objective]) => ({ workstreamId, objective })),
    saveObjective: async ({ workstreamId, objective }) => { if (objective) rows.set(workstreamId, structuredClone(objective)); else rows.delete(workstreamId); },
  };
}

/** Turns whose prompt says `LONGWORK` run until stopped or released; every other turn ends at once. */
async function runtime(t, options = {}) {
  const root = options.root ?? tmpDir(t);
  const storage = options.storage ?? pauseStorage();
  const pauses = new WorkstreamAgentPauses(storage);
  await pauses.load();
  const objectives = new WorkstreamObjectives(objectiveStorage());
  await objectives.load();
  const drivers = [];
  const clock = { offset: 0 };
  const releases = new Map();
  const behavior = ({ prompt, spec }) => (/LONGWORK/.test(prompt) && !/\[resumed\]/.test(prompt)
    ? new Promise((resolve) => releases.set(spec.handle, resolve)) : 'ok');
  const rt = await makeRuntime(t, {
    root, ...(options.workstreamId ? { workstreamId: options.workstreamId } : { repo: makeRepo(root) }),
    extra: {
      agentPauses: pauses, objectives, now: () => Date.now() + clock.offset,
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
    ...rt, id, orch, storage, pauses, drivers, clock, releases, agent, prompts,
    tool: (name, args = {}) => dispatchWorkstreamTool(rt.service, orch, name, args),
    running: async (handle, brief = 'LONGWORK') => {
      await rt.service.spawnAgent(orch, { handle, brief, readOnly: true });
      await waitFor(() => releases.has(handle), { label: `${handle} running` });
      return agent(handle).id;
    },
    pausedBy: (handle) => pauses.get(id, agent(handle).id)?.by ?? null,
  };
}
const reason = (expected) => (error) => { assert.equal(error.data?.reason, expected, error.message); return true; };

test('pause stops the turn, keeps the queue, and resume continues the same conversation', async (t) => {
  const rt = await runtime(t);
  const a = await rt.running('a');
  const b = await rt.running('b');
  await rt.service.sendMessage(rt.orch, { sessionId: a, message: 'queued note' });
  assert.deepEqual(await rt.service.pauseAgent(rt.id, a), { paused: true, interrupted: true, lastOutcomeUnknown: false });
  assert.equal(rt.service.runner.isRunning(a), false);
  assert.equal(rt.service.runner.isRunning(b), true, 'the others keep working');
  assert.equal(rt.service.runner.queuedMessages(a), 1);
  await delay(150);
  assert.equal(rt.prompts('a').length, 1, 'nothing starts it again');
  await waitFor(() => rt.wakes.some((text) => /\[human-takeover\] 人暂停了 @a/.test(text)), { label: 'pause note' });
  assert.equal((await rt.service.pauseAgent(rt.id, a)).paused, false, 'idempotent');

  assert.deepEqual(await rt.service.resumeAgent(rt.id, a), { resumed: true, lastOutcomeUnknown: false });
  await waitFor(() => rt.prompts('a').join('\n').includes('queued note') && !rt.service.runner.isRunning(a), { label: 'queue handled' });
  const later = rt.prompts('a').slice(1).join('\n');
  assert.match(later, /\[resumed\]/);
  const opened = rt.drivers.filter((driver) => driver.spec.handle === 'a');
  assert.ok(opened.every((driver) => driver.sessionId === opened[0].sessionId), 'same conversation');
  assert.equal((await rt.service.resumeAgent(rt.id, a)).resumed, false);
  assert.equal(rt.storage.rows.size, 0);
});

test('an idle paused agent resumes without an extra turn', async (t) => {
  const rt = await runtime(t);
  await rt.service.spawnAgent(rt.orch, { handle: 'a', brief: 'quick', readOnly: true });
  await waitFor(() => rt.agent('a').turnCount === 1 && rt.agent('a').status === 'idle', { label: 'first turn' });
  const { id: a } = rt.agent('a');
  assert.equal((await rt.service.pauseAgent(rt.id, a)).interrupted, false);
  await rt.service.resumeAgent(rt.id, a);
  await delay(150);
  assert.equal(rt.prompts('a').length, 1);
});

test('the Orchestrator can neither message, hand off, interrupt nor archive a paused agent', async (t) => {
  const rt = await runtime(t);
  const a = await rt.running('a');
  await rt.service.pauseAgent(rt.id, a);
  for (const personTurn of [false, true]) {
    if (personTurn) rt.personTurn('让 a 继续');
    await assert.rejects(rt.tool('SendMessage', { sessionId: a, message: 'go on' }), reason('agent_paused'));
    await assert.rejects(rt.tool('HandoffAgent', { sessionId: a, targetCli: 'claude', reason: 'x' }), reason('agent_paused'));
    await assert.rejects(rt.tool('InterruptAgent', { sessionId: a }), reason('agent_paused'));
    await assert.rejects(rt.tool('ArchiveAgent', { sessionId: a }), reason('agent_paused'));
  }
  assert.match(JSON.stringify(await rt.tool('ListAgents')), /人已暂停它/);
  assert.equal(rt.service.runner.queuedMessages(a), 0);
  assert.equal(rt.pausedBy('a'), 'person');
});

test("the person's own message lets it go on", async (t) => {
  const rt = await runtime(t);
  const a = await rt.running('a');
  await rt.service.pauseAgent(rt.id, a);
  await rt.service.personSendToAgent(rt.id, a, '改用新方案');
  await waitFor(() => rt.prompts('a').at(-1).includes('改用新方案'), { label: 'direct message' });
  assert.equal(rt.pausedBy('a'), null);
  await waitFor(() => rt.wakes.some((text) => text.includes('它不再暂停')), { label: 'note' });
});

test('a pause survives an app restart with its queue', async (t) => {
  const rt = await runtime(t);
  const a = await rt.running('a');
  await rt.service.sendMessage(rt.orch, { sessionId: a, message: 'queued note' });
  await rt.service.pauseAgent(rt.id, a);
  await rt.close();
  const again = await runtime(t, { root: rt.ws.repos[0].rootPath.replace(/[\\/]repo$/, ''), workstreamId: rt.id, storage: rt.storage });
  assert.equal(again.pausedBy('a'), 'person');
  await delay(200);
  assert.equal(again.prompts('a').length, 0, 'stays stopped');
  await again.service.resumeAgent(rt.id, a);
  await waitFor(() => again.prompts('a').join('\n').includes('[resumed]'), { label: 'goes on' });
  await waitFor(() => again.prompts('a').join('\n').includes('queued note'), { label: 'kept queue' });
});

test('storage: pauses round-trip through app-state.db, an unreadable entry stays paused, forgetting removes it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-pauses-'));
  let profile = await openProfile(join(dir, 'profile'));
  t.after(async () => { await profile.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const before = new WorkstreamAgentPauses(profile.appState);
  await before.load();
  await Promise.all([before.set('ws', 'a', { at: 5, by: 'objective', interrupted: true }), before.set('ws', 'b', { at: 6, by: 'person', interrupted: false })]);
  await before.set('gone', 'c', { at: 7, by: 'person', interrupted: false });
  await before.forget('gone');
  await profile.appState.saveAgentPauses({ workstreamId: 'odd', pauses: { d: 'garbage' } });
  await profile.close();
  profile = await openProfile(join(dir, 'profile'));
  const after = new WorkstreamAgentPauses(profile.appState);
  await after.load();
  assert.deepEqual(after.get('ws', 'a'), { at: 5, by: 'objective', interrupted: true });
  assert.deepEqual(after.list('ws').map(([agentId]) => agentId).sort(), ['a', 'b']);
  assert.deepEqual(after.list('gone'), []);
  assert.equal(after.get('odd', 'd').by, 'person');
});

test('storage: a failed write leaves the agent running and unpaused', async (t) => {
  const storage = { ...pauseStorage(), saveAgentPauses: async () => { throw new Error('disk full'); } };
  const rt = await runtime(t, { storage });
  const a = await rt.running('a');
  await assert.rejects(rt.service.pauseAgent(rt.id, a), /disk full/);
  assert.equal(rt.service.runner.isRunning(a), true);
  assert.equal(rt.pausedBy('a'), null);
});

test('a CLI that cannot stop its turn: outcome unknown, reported and gated at resume', async (t) => {
  const rt = await runtime(t, { stubborn: true });
  const a = await rt.running('a');
  assert.deepEqual(await rt.service.pauseAgent(rt.id, a), { paused: true, interrupted: true, lastOutcomeUnknown: true });
  await waitFor(() => rt.wakes.some((text) => text.includes('人暂停了 @a')), { label: 'pause note' });
  assert.equal(rt.wakes.some((text) => text.includes('本轮结果未知')), false, 'nothing to do about it while paused');
  assert.equal((await rt.service.resumeAgent(rt.id, a)).lastOutcomeUnknown, true);
  await waitFor(() => rt.wakes.some((text) => text.includes('本轮结果未知')), { label: 'unknown outcome note' });
  await delay(150);
  assert.equal(rt.prompts('a').length, 1, 'not started over an unknown outcome');
  rt.service.acknowledgeUnknownOutcomeByPerson(rt.id, a);
  await rt.tool('SendMessage', { sessionId: a, message: 'checked, go on' });
  await waitFor(() => rt.prompts('a').at(-1).includes('checked, go on'), { label: 'usable again after the check' });
});

test('an unknown outcome confirmed while paused continues by itself at resume', async (t) => {
  const rt = await runtime(t, { stubborn: true });
  const a = await rt.running('a');
  await rt.service.pauseAgent(rt.id, a);
  rt.service.acknowledgeUnknownOutcomeByPerson(rt.id, a);
  await delay(150);
  assert.equal(rt.prompts('a').length, 1, 'the confirmation alone does not start it');
  await rt.service.resumeAgent(rt.id, a);
  await waitFor(() => rt.prompts('a').at(-1).includes('[resumed]'), { label: 'goes on' });
});

test('objective: pausing it alone leaves agents working; with stopAgents they stop and come back with it', async (t) => {
  const rt = await runtime(t);
  await rt.service.setObjective(rt.id, GOAL);
  const mine = await rt.running('mine');
  await rt.service.pauseAgent(rt.id, mine);
  const a = await rt.running('a');
  await rt.service.actOnObjective(rt.id, 'pause');
  assert.equal(rt.service.runner.isRunning(a), true);
  assert.equal(rt.pausedBy('a'), null);
  await rt.service.actOnObjective(rt.id, 'resume');

  await rt.service.actOnObjective(rt.id, 'pause', undefined, { stopAgents: true });
  assert.equal(rt.service.runner.isRunning(a), false);
  assert.deepEqual([rt.pausedBy('a'), rt.pausedBy('mine')], ['objective', 'person']);
  await rt.service.actOnObjective(rt.id, 'resume');
  assert.deepEqual([rt.pausedBy('a'), rt.pausedBy('mine')], [null, 'person']);
  await waitFor(() => rt.prompts('a').some((text) => text.includes('[resumed]')), { label: 'a goes on' });
  assert.equal(rt.prompts('mine').length, 1);
});

test('objective: removing it leaves its agents paused for the person; pausing one alone detaches it', async (t) => {
  const rt = await runtime(t);
  await rt.service.setObjective(rt.id, GOAL);
  const a = await rt.running('a');
  await rt.running('b');
  await rt.service.actOnObjective(rt.id, 'pause', undefined, { stopAgents: true });
  await rt.service.pauseAgent(rt.id, a);
  assert.deepEqual([rt.pausedBy('a'), rt.pausedBy('b')], ['person', 'objective']);
  await rt.service.actOnObjective(rt.id, 'clear');
  assert.deepEqual([rt.pausedBy('a'), rt.pausedBy('b')], ['person', 'person']);
});

test('objective: a paused agent does not count as working, and its unfinished turn waits for the person', async (t) => {
  const rt = await runtime(t);
  await rt.service.setObjective(rt.id, GOAL);
  const a = await rt.running('a');
  await rt.running('b');
  await rt.service.pauseAgent(rt.id, a);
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
  await rt.service.pauseAgent(rt.id, a);
  await waitFor(() => !rt.service.wakeQueue.isInFlight(rt.id), { label: 'wakes settled' });
  rt.service.runner.sweepStalled();
  rt.clock.offset += 5 * 60 * 60_000;
  t.mock.method(Date, 'now', ((real) => () => real() + rt.clock.offset)(Date.now));
  const stalled = rt.service.runner.sweepStalled();
  t.mock.restoreAll();
  assert.deepEqual(stalled, [b]);
});

test('archiving clears the pause; archived agents and the Orchestrator cannot be paused', async (t) => {
  const rt = await runtime(t);
  const a = await rt.running('a');
  await rt.service.pauseAgent(rt.id, a);
  await rt.service.archiveAgent(rt.service.personCaller(rt.id), { sessionId: a });
  assert.equal(rt.pauses.get(rt.id, a), null);
  await assert.rejects(rt.service.pauseAgent(rt.id, a), /已归档/);
  await assert.rejects(rt.service.pauseAgent(rt.id, rt.ws.orchestratorAgentId), /主对话/);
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
  assert.equal(JSON.stringify(listed).includes('"by":"person"'), true);
  const viewed = (await invoke('snapshot', {})).snapshot.agents;
  const shown = viewed.find((item) => item.id === a);
  assert.deepEqual([shown.tier, 'model' in shown, 'effort' in shown, shown.paused.by], ['read-only', true, true, 'person']);
  assert.equal('tier' in viewed.find((item) => item.role === 'orchestrator'), false);
  assert.equal((await invoke('resume-agent', { agentId: a })).ok, true);
  assert.equal(rt.pausedBy('a'), null);
});
