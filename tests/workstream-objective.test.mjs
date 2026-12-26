// The objective of a Workstream: durable contract, the idle check that pushes an unfinished one on, every
// reason it must not, the limits, and that only the person can mark it achieved.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import electron from 'electron';
import ts from 'typescript';

import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';
import { WorkstreamObjectiveLoop, WorkstreamObjectives } from '../dist-electron/workstream/workstream-objective.js';
import { buildWorkstreamOrchestratorInstructions } from '../dist-electron/workstream/workstream-agent-runner.js';
import { dispatchWorkstreamTool } from '../dist-electron/workstream/workstream-http.js';
import { FakeTaskDriver, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const MINUTE = 60_000;
const LIMITS = { maxFollowUps: 10, maxHours: 8, maxAgentTurns: null };
const GOAL = { goal: '迁移设置页', criteria: ['旧组件不再被引用', '测试通过'], limits: LIMITS };
const AUTO = { ...GOAL, resumeOnRestart: true };

function memoryStorage() {
  const rows = new Map();
  return {
    rows,
    readObjectives: async () => [...rows].map(([workstreamId, objective]) => ({ workstreamId, objective: structuredClone(objective) })),
    saveObjective: async ({ workstreamId, objective }) => { if (objective) rows.set(workstreamId, structuredClone(objective)); else rows.delete(workstreamId); },
  };
}

/** A runtime whose clock the test moves; `idle()` runs the check often enough to pass the quiet period. */
async function runtime(t, options = {}) {
  const root = options.root ?? tmpDir(t);
  const storage = options.storage ?? memoryStorage();
  const clock = { offset: 0 };
  const session = { lastTurn: 'completed' };
  const objectives = new WorkstreamObjectives(storage);
  await objectives.load();
  const rt = await makeRuntime(t, {
    root, ...(options.workstreamId ? { workstreamId: options.workstreamId } : { repo: makeRepo(root) }), behaviors: options.behaviors ?? {},
    extra: {
      objectives, now: () => Date.now() + clock.offset,
      orchestratorMaintenance: () => ({
        sessionFor: () => 'agent-session-orch',
        state: () => ({ contextUsage: null, regularTurns: 0, supportsCompact: false, idle: true }),
        compact: async () => ({ status: 'accepted' }), rollover: async () => ({ status: 'accepted' }), armNextTurnPrefix: () => true,
        timeline: async () => ({ turns: session.lastTurn ? [{ status: session.lastTurn }] : [] }),
      }),
      ...options.extra,
    },
  });
  rt.service.restoreOrchestratorSession(rt.ws.id, 'agent-session-orch');
  const orch = rt.service.authenticate(rt.service.orchestratorCredentials(rt.ws.id).token);
  const id = rt.ws.id;
  const idle = async (minutes = 3) => {
    await rt.service.sweepObjectives();
    clock.offset += minutes * MINUTE;
    return (await rt.service.sweepObjectives()).length > 0;
  };
  return {
    ...rt, id, orch, storage, clock, session, idle, objectives,
    view: () => rt.service.objectiveView(id),
    state: () => { const o = rt.service.objectiveView(id).objective; return o && [o.status, o.pauseReason]; },
    /** Sets the objective and lets the wake it causes arrive. */
    start: async (input = GOAL) => {
      const before = rt.wakes.length;
      await rt.service.setObjective(id, input);
      await waitFor(() => rt.wakes.length > before, { label: 'start wake' });
    },
    pushes: () => rt.wakes.filter((text) => text.includes('所有子 Agent 都空闲')).length,
    /** One idle check that must push, including the arrival of its wake. */
    pushed: async () => {
      await waitFor(() => !rt.service.wakeQueue.isInFlight(id), { label: 'previous wake settled' });
      const before = rt.wakes.length;
      assert.equal(await idle(), true);
      await waitFor(() => rt.wakes.length > before, { label: 'follow-up wake' });
    },
    tool: (name, args = {}) => dispatchWorkstreamTool(rt.service, orch, name, args),
  };
}
const reason = (expected) => (error) => { assert.equal(error.data?.reason, expected, error.message); return true; };

test('storage: survives a restart in app-state.db, drops with the Workstream, ignores an unreadable record', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-objective-'));
  let profile = await openProfile(join(dir, 'profile'));
  t.after(async () => { await profile.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const record = {
    revision: 5, criteria: ['a'], limits: LIMITS, resumeOnRestart: true, status: 'active', pauseReason: null, draftGoal: null, note: null, createdAt: 1, startedAt: 1, stoppedAt: null, followUps: 3, baselineTurns: 2, noProgress: 1, signature: 's', evidence: null, updatedAt: 9,
  };
  const before = new WorkstreamObjectives(profile.appState);
  await before.load();
  await before.update('ws_a', () => record);
  await before.update('ws_gone', () => record);
  await before.forget('ws_gone');
  await profile.appState.saveObjective({ workstreamId: 'ws_bad', objective: { status: 'active', criteria: [] } });
  await profile.close();
  profile = await openProfile(join(dir, 'profile'));
  const after = new WorkstreamObjectives(profile.appState);
  await after.load();
  assert.deepEqual(after.ids(), ['ws_a']);
  assert.deepEqual(after.get('ws_a'), record);
});

test('storage: a failed write changes nothing', async () => {
  const storage = { readObjectives: async () => [], saveObjective: async () => { throw new Error('disk full'); } };
  const objectives = new WorkstreamObjectives(storage);
  await assert.rejects(objectives.update('ws', () => ({ status: 'active' })), /disk full/);
  assert.equal(objectives.get('ws'), null);
});

test('no objective: never pushed, dispatch free, nothing to report', async (t) => {
  const rt = await runtime(t);
  assert.equal(await rt.idle(), false);
  assert.deepEqual(rt.view(), { goal: 'Ship W1b', objective: null, usage: null, waiting: null, resumeByDefault: false });
  rt.systemTurn();
  await rt.service.spawnAgent(rt.orch, { handle: 'a', brief: 'go', readOnly: true });
  assert.equal(rt.store.listAgents(rt.id).some((agent) => agent.handle === 'a'), true);
  await assert.rejects(rt.tool('ReportObjective', { status: 'read' }), reason('no_objective'));
});

test('setting it stores the goal and wakes the Orchestrator at once with criteria and budget', async (t) => {
  const rt = await runtime(t);
  await rt.start();
  assert.equal(rt.store.getWorkstream(rt.id).goal, GOAL.goal);
  assert.match(rt.wakes[0], /\[P0\]\[notice\] \[objective\][\s\S]*目标：迁移设置页[\s\S]*1\. 旧组件不再被引用\n2\. 测试通过[\s\S]*自动推进 0\/10 次，0\.0\/8 小时/);
  assert.match(buildWorkstreamOrchestratorInstructions(rt.store.getWorkstream(rt.id), { availableClis: [], tasks: [], objective: rt.service.objectives.promptLines(rt.id) }),
    /Objective: active\. Acceptance criteria:\n1\. 旧组件不再被引用/);
});

test('idle check: pushes only after the quiet period, again and again, and counts before the wake', async (t) => {
  const rt = await runtime(t);
  await rt.start();
  assert.deepEqual(await rt.service.sweepObjectives(), [], 'just became quiet');
  rt.clock.offset += MINUTE;
  assert.deepEqual(await rt.service.sweepObjectives(), [], 'one minute is not enough');
  rt.clock.offset += 2 * MINUTE;
  assert.deepEqual(await rt.service.sweepObjectives(), [rt.id]);
  assert.equal(rt.storage.rows.get(rt.id).followUps, 1, 'durable before the turn');
  await waitFor(() => rt.pushes() === 1, { label: 'first push' });
  await rt.pushed();
  assert.equal(rt.pushes(), 2, 'the same objective can be pushed twice');
  assert.match(rt.wakes.at(-1), /自动推进 2\/10 次/);
});

test('idle check: a busy turn, a waiting person, a working agent, an archived Workstream and queued wakes all hold it', async (t) => {
  let release;
  const rt = await runtime(t, { behaviors: { slow: () => new Promise((resolve) => { release = resolve; }) } });
  await rt.start();

  rt.busy.value = true;
  assert.equal(await rt.idle(), false, 'busy');
  rt.busy.value = false;

  await rt.service.askUserQuestions(rt.orch, { questions: [{ header: '库', question: '用哪个库？', context: '两个都能用', options: [{ label: 'A', description: '快' }, { label: 'B', description: '小' }] }] });
  assert.equal(rt.view().waiting, 'person');
  assert.equal(await rt.idle(), false, 'the person has to decide');
  await rt.service.withdrawAskUser(rt.orch, { askIds: [rt.service.askUser.listPending(rt.id)[0].id] });
  assert.equal(rt.view().waiting, null);

  await rt.service.spawnAgent(rt.orch, { handle: 'slow', brief: 'go', readOnly: true });
  await waitFor(() => release, { label: 'agent running' });
  assert.equal(rt.view().waiting, 'agents');
  assert.equal(await rt.idle(), false, 'an agent works');
  const wakesBefore = rt.wakes.length;
  release('done');
  await waitFor(() => rt.view().waiting === null && rt.wakes.length > wakesBefore, { label: 'agent done and reported' });

  // A report still waiting for the Orchestrator goes first; the host adds nothing on top of it.
  rt.busy.value = true;
  rt.service.wakeQueue.enqueue(rt.id, { priority: 'P1', kind: 'notice', text: 'queued report' });
  assert.equal(await rt.idle(), false, 'a wake is queued');
  rt.busy.value = false;
  assert.equal(await rt.idle(), false, 'still queued');
  rt.service.notifySessionIdle(rt.id);
  await waitFor(() => rt.wakes.at(-1).includes('queued report'), { label: 'queued report delivered' });

  // The quiet period starts over after the interruption.
  assert.deepEqual(await rt.service.sweepObjectives(), []);
  await rt.pushed();

  await rt.service.archiveWorkstream(rt.id);
  assert.equal(await rt.idle(), false, 'archived');
  assert.deepEqual(rt.state(), ['active', null]);
});

test('no progress: three unchanged checks pause it; changed work starts the count over', async (t) => {
  const rt = await runtime(t);
  await rt.start();
  await rt.pushed();
  await rt.pushed();
  assert.match(rt.wakes.at(-1), /没有新进展（2\/3）/);
  rt.service.tasks.createTask(rt.id, { title: 'A real step' });
  await rt.pushed();
  assert.equal(rt.view().objective.noProgress, 0);
  await rt.pushed();
  await rt.pushed();
  assert.equal(await rt.idle(), false);
  assert.deepEqual(rt.state(), ['paused', 'no-progress']);
  assert.equal(rt.view().objective.followUps, 5);
  // The person can still be answered by dispatching: this pause only stops the pushing.
  rt.systemTurn();
  await rt.service.spawnAgent(rt.orch, { handle: 'a', brief: 'go', readOnly: true });
});

test('budget: follow-ups, hours and sub-agent turns each pause it and stop dispatch outside the person\'s turns', async (t) => {
  const rt = await runtime(t);
  await rt.start({ ...GOAL, limits: { ...LIMITS, maxFollowUps: 1 } });
  await rt.pushed();
  assert.equal(await rt.idle(), false);
  assert.deepEqual(rt.state(), ['paused', 'budget']);
  rt.systemTurn();
  const spawn = (handle) => rt.service.spawnAgent(rt.orch, { handle, brief: 'go', readOnly: true });
  await assert.rejects(spawn('a'), reason('objective_stopped'));
  await assert.rejects(rt.service.startTaskSwarm(rt.orch, { taskId: 'TASK-1' }), reason('objective_stopped'));
  await assert.rejects(rt.tool('post_message', { content: 'x' }), reason('objective_stopped'));
  rt.personTurn();
  await spawn('a');
  await waitFor(() => rt.store.listAgents(rt.id).find((agent) => agent.handle === 'a')?.turnCount === 1, { label: 'agent turn' });
  rt.systemTurn();
  await assert.rejects(rt.service.sendMessage(rt.orch, { sessionId: 'a', message: 'more' }), reason('objective_stopped'));
  await assert.rejects(rt.service.handoffAgent(rt.orch, { sessionId: 'a', targetCli: 'claude' }), reason('objective_stopped'));

  // A spent budget starts over when it goes on; time runs out even while the objective is only checked.
  await rt.service.actOnObjective(rt.id, 'resume');
  assert.deepEqual([rt.state(), rt.view().usage.followUps, rt.view().usage.agentTurns], [['active', null], 0, 0]);
  rt.clock.offset += 8 * 60 * MINUTE;
  rt.busy.value = true;
  await rt.service.sweepObjectives();
  assert.deepEqual(rt.state(), ['paused', 'budget']);
  assert.match(rt.view().objective.note, /8 小时/);
  rt.busy.value = false;

  // Sub-agent turns are enforced at dispatch, before the next check.
  await rt.service.setObjective(rt.id, { ...GOAL, limits: { ...LIMITS, maxAgentTurns: 1 } });
  assert.deepEqual(rt.state(), ['paused', 'budget'], 'editing does not resume it');
  await rt.service.actOnObjective(rt.id, 'resume');
  assert.ok(rt.view().usage.hours < 0.02);
  rt.systemTurn();
  await spawn('b');
  await waitFor(() => rt.view().usage.agentTurns === 1, { label: 'turn counted' });
  await assert.rejects(spawn('c'), reason('objective_stopped'));
  await waitFor(() => rt.state()[0] === 'paused', { label: 'paused at dispatch' });
});

test('an interrupted Orchestrator turn pauses instead of being restarted; the person pauses and resumes', async (t) => {
  const rt = await runtime(t);
  await rt.start();
  rt.session.lastTurn = 'interrupted';
  assert.equal(await rt.idle(), false);
  assert.deepEqual(rt.state(), ['paused', 'interrupted']);
  rt.session.lastTurn = 'completed';
  await rt.service.actOnObjective(rt.id, 'resume');
  await waitFor(() => rt.wakes.at(-1).includes('人让目标继续推进'), { label: 'resume wake' });
  await rt.service.actOnObjective(rt.id, 'pause');
  assert.equal(await rt.idle(), false);
  rt.systemTurn();
  await assert.rejects(rt.service.spawnAgent(rt.orch, { handle: 'a', brief: 'go', readOnly: true }), reason('objective_stopped'));
  await assert.rejects(rt.service.actOnObjective(rt.id, 'pause'), reason('objective_changed'));
  await assert.rejects(rt.service.actOnObjective(rt.id, 'confirm'), reason('objective_changed'));
});

test('used hours stand still once it is stopped and go on from there when it resumes with a note', async (t) => {
  const rt = await runtime(t);
  await rt.start();
  rt.clock.offset += 60 * MINUTE;
  await rt.service.actOnObjective(rt.id, 'pause');
  const { stoppedAt } = rt.view().objective;
  rt.clock.offset += 300 * MINUTE;
  assert.ok(Math.abs(rt.view().usage.hours - 1) < 0.02, String(rt.view().usage.hours));
  await rt.service.setObjective(rt.id, GOAL);
  assert.equal(rt.view().objective.stoppedAt, stoppedAt, 'editing does not move it');

  const before = rt.wakes.length;
  await rt.service.actOnObjective(rt.id, 'resume', '先做迁移');
  await waitFor(() => rt.wakes.length > before, { label: 'resume wake' });
  assert.match(rt.wakes.at(-1), /人的说明：先做迁移/);
  assert.equal(rt.view().objective.stoppedAt, null);
  assert.ok(Math.abs(rt.view().usage.hours - 1) < 0.02, 'the stopped time is not charged');

  // A completion claim made while paused keeps the time it stopped; a record without one uses its last change.
  rt.clock.offset += 60 * MINUTE;
  await rt.service.actOnObjective(rt.id, 'pause');
  const paused = rt.view().objective.stoppedAt;
  rt.clock.offset += 60 * MINUTE;
  await rt.tool('ReportObjective', { status: 'achieved', evidence: GOAL.criteria.map(() => 'log') });
  assert.equal(rt.view().objective.stoppedAt, paused);
  const { stoppedAt: _drop, ...old } = rt.storage.rows.get(rt.id);
  const loaded = new WorkstreamObjectives({ readObjectives: async () => [{ workstreamId: 'w', objective: old }], saveObjective: async () => {} });
  await loaded.load();
  assert.equal(loaded.get('w').stoppedAt, old.updatedAt);
});

test('completion: evidence for every criterion, then only the person confirms or sends it back', async (t) => {
  const rt = await runtime(t);
  await rt.start();
  const claim = (evidence) => rt.tool('ReportObjective', { status: 'achieved', evidence });
  await assert.rejects(claim(['只有一条']), /共 2 条/);
  await assert.rejects(claim(['a', '  ']), /evidence/);
  await assert.rejects(claim(undefined), /evidence/);
  assert.equal((await claim(['rg 没有结果', 'npm test 全绿'])).status, 'proposed');
  assert.equal(await rt.idle(), false, 'waits for the person');
  await assert.rejects(rt.service.actOnObjective(rt.id, 'reject', ' '), /还差什么/);
  await rt.service.actOnObjective(rt.id, 'reject', '深色模式没看');
  await waitFor(() => rt.wakes.at(-1).includes('深色模式没看'), { label: 'feedback wake' });
  assert.deepEqual([rt.state(), rt.view().objective.evidence], [['active', null], null]);
  await claim(['1', '2']);
  await rt.service.actOnObjective(rt.id, 'confirm');
  assert.deepEqual([rt.state(), rt.view().objective.evidence], [['achieved', null], ['1', '2']]);
  await assert.rejects(claim(['1', '2']), reason('objective_changed'));
  assert.equal(await rt.idle(), false);
});

/** The running turn is the person's own message, sent now by the runtime's clock. */
const says = (rt, prompt) => { rt.turn.value = { origin: 'person', startedAt: Date.now() + rt.clock.offset, prompt }; };

test('proposal: a draft changes and starts nothing; the person approves it on screen, changes it or drops it', async (t) => {
  const rt = await runtime(t);
  const propose = (over = {}) => rt.tool('ReportObjective', { status: 'propose', goal: GOAL.goal, criteria: GOAL.criteria, ...over });
  await assert.rejects(propose({ goal: ' ' }), /goal/);
  await assert.rejects(propose({ criteria: [] }), /验收标准/);
  await assert.rejects(propose({ limits: { maxHours: -1 } }), /最长时间/);
  assert.equal(rt.view().objective, null);
  rt.systemTurn();
  assert.deepEqual((await propose({ limits: { maxHours: 3 } })).limits, { ...LIMITS, maxHours: 3 });
  assert.deepEqual([rt.state(), rt.view().goal, rt.store.getWorkstream(rt.id).goal], [['draft', null], GOAL.goal, 'Ship W1b']);
  assert.equal(await rt.idle(), false);
  assert.equal(rt.wakes.length, 0);
  await assert.rejects(rt.tool('ReportObjective', { status: 'achieved', evidence: ['1', '2'] }), reason('objective_not_approved'));
  await assert.rejects(rt.service.actOnObjective(rt.id, 'resume'), reason('objective_changed'));
  assert.deepEqual((await propose({ goal: '新的说法' })).limits, { ...LIMITS, maxHours: 3 }, 'a new version keeps the limits already named');
  assert.equal(rt.view().goal, '新的说法');
  const restarted = new WorkstreamObjectives(rt.storage);
  await restarted.load();
  assert.deepEqual([restarted.get(rt.id).status, restarted.get(rt.id).draftGoal], ['draft', '新的说法']);

  await rt.service.actOnObjective(rt.id, 'clear');
  assert.deepEqual([rt.view().objective, rt.view().goal], [null, 'Ship W1b']);
  await propose();
  await rt.start();
  assert.match(rt.wakes.at(-1), /人同意了你提议的目标/);
  assert.deepEqual([rt.state(), rt.store.getWorkstream(rt.id).goal], [['active', null], GOAL.goal]);
  await assert.rejects(propose(), reason('objective_exists'));
});

test('chat: only a later message of the person starts a proposal or goes on, from where it stopped', async (t) => {
  const rt = await runtime(t);
  const start = (reasonText) => rt.tool('ReportObjective', { status: 'start', ...(reasonText ? { reason: reasonText } : {}) });
  const note = () => rt.service.objectives.personTurnNote(rt.id);
  await assert.rejects(start(), reason('no_objective'));
  assert.equal(note(), '');
  says(rt, '帮我定个目标');
  await rt.tool('ReportObjective', { status: 'propose', goal: GOAL.goal, criteria: GOAL.criteria });
  await assert.rejects(start(), reason('person_turn_required'), 'the turn that proposed it cannot approve it');
  assert.match(note(), /迁移设置页[\s\S]*status="start"/);
  rt.clock.offset += MINUTE;
  rt.systemTurn();
  rt.turn.value.startedAt += rt.clock.offset;
  await assert.rejects(start(), reason('person_turn_required'), 'nor a system turn');
  says(rt, '可以，开始');
  assert.equal((await start()).objective.status, 'active');
  assert.equal(rt.store.getWorkstream(rt.id).goal, GOAL.goal);
  assert.equal(rt.wakes.length, 0, 'the turn is already running');
  assert.equal(note(), '');
  assert.equal((await start()).status, 'active', 'again is harmless');

  await rt.pushed();
  rt.clock.offset += 57 * MINUTE;
  await rt.service.actOnObjective(rt.id, 'pause');
  await assert.rejects(start(), reason('person_turn_required'), 'the turn the person paused it in cannot undo that');
  assert.match(note(), /人暂停了目标[\s\S]*status="start"/);
  rt.clock.offset += 300 * MINUTE;
  says(rt, '继续，先做迁移');
  const resumed = await start('先做迁移');
  assert.deepEqual([resumed.objective.status, resumed.objective.note, resumed.usage.followUps], ['active', '先做迁移', 1]);
  assert.ok(Math.abs(resumed.usage.hours - 1) < 0.02, String(resumed.usage.hours));

  // A completion claim made in that same turn waits for the next message.
  rt.clock.offset += MINUTE;
  await rt.tool('ReportObjective', { status: 'achieved', evidence: ['1', '2'] });
  await assert.rejects(start(), reason('person_turn_required'));
  rt.clock.offset += MINUTE;
  says(rt, '深色模式还没看，继续');
  assert.equal((await start('深色模式还没看')).objective.evidence, null);
  await rt.tool('ReportObjective', { status: 'achieved', evidence: ['1', '2'] });
  await rt.service.actOnObjective(rt.id, 'confirm');
  await assert.rejects(start(), reason('objective_changed'));
});

test('tool: blocked needs a reason; the person\'s key and sub-agents cannot report', async (t) => {
  const rt = await runtime(t);
  await rt.start();
  await assert.rejects(rt.tool('ReportObjective', { status: 'blocked' }), /reason/);
  await rt.tool('ReportObjective', { status: 'blocked', reason: '没有仓库权限' });
  assert.deepEqual([rt.state(), rt.view().objective.note], [['paused', 'blocked'], '没有仓库权限']);
  const person = rt.service.authenticate(rt.service.userCredentials(rt.id).token);
  await assert.rejects(dispatchWorkstreamTool(rt.service, person, 'ReportObjective', { status: 'read' }), (error) => error.code === 'permission_denied');
});

test('wakes: one for an older decision is stale, long text stays under 4 KiB', async (t) => {
  const events = [];
  const host = {
    now: () => 1_000, workstream: () => ({ goal: '标'.repeat(4_000) }), available: () => true, setGoal: async () => {}, agentTurns: () => 0, waitingOn: () => null, stuckAgents: () => null,
    orchestratorReady: () => true, orchestratorInterrupted: async () => false, progressSignature: async () => 's', wake: (_id, event) => events.push(event), record: () => {}, changed: () => {},
  };
  const loop = new WorkstreamObjectiveLoop(new WorkstreamObjectives(memoryStorage()), host, 0);
  const input = { goal: 'g', criteria: Array.from({ length: 12 }, () => '验'.repeat(500)), limits: { maxFollowUps: 200, maxHours: 720, maxAgentTurns: 10_000 } };
  await loop.save('ws', input);
  await loop.act('ws', 'pause');
  assert.equal(events[0].stale(), true, 'paused since');
  await loop.act('ws', 'resume', '说'.repeat(1_000));
  assert.equal(events[0].stale(), true, 'an older decision');
  assert.equal(events[1].stale(), false);
  for (const event of events) assert.ok(Buffer.byteLength(event.text, 'utf8') < 4 * 1024, `${Buffer.byteLength(event.text, 'utf8')} bytes`);
  assert.match(events[1].text, /ReportObjective\(status="read"\)/);
  assert.equal(WorkstreamObjectiveLoop.isObjectiveWake(events[1]), true);
  assert.equal(WorkstreamObjectiveLoop.isObjectiveWake({}), false);
});

test('restart: an old wake is dropped, the used budget is kept and the next idle check pushes on', async (t) => {
  const storage = memoryStorage();
  const root = tmpDir(t);
  const first = await runtime(t, { storage, root });
  await first.start(AUTO);
  await first.pushed();
  await first.close();

  const again = await runtime(t, { storage, root, workstreamId: first.id });
  assert.equal(again.view().objective.followUps, 1);
  const stored = (id, text, dedupeKey) => ({ id, queueKey: first.id, priority: 'P0', kind: 'notice', text, dedupeKey });
  assert.equal(again.service.wakeQueue.restore([stored('w1', 'old objective', `objective:${first.id}:1`), stored('w2', 'other', null)]), 1);
  await waitFor(() => again.wakes.length === 1, { label: 'the other wake' });
  assert.match(again.wakes[0], /other/);
  assert.doesNotMatch(again.wakes[0], /old objective/);
  await again.pushed();
  assert.match(again.wakes.at(-1), /自动推进 2\/10 次/);
});

test('restart: by default an active objective waits for the person, durably, and spends nothing', async (t) => {
  const storage = memoryStorage();
  const root = tmpDir(t);
  const first = await runtime(t, { storage, root });
  await first.start();
  await first.close();
  assert.equal(storage.rows.get(first.id).status, 'active');

  const again = await runtime(t, { storage, root, workstreamId: first.id });
  assert.deepEqual(again.state(), ['paused', 'restart']);
  assert.equal(storage.rows.get(first.id).pauseReason, 'restart');
  assert.equal(await again.idle(), false);
  assert.equal(again.wakes.length, 0);
  again.systemTurn();
  await assert.rejects(again.service.spawnAgent(again.orch, { handle: 'a', brief: 'go', readOnly: true }), reason('objective_stopped'));
  await again.service.setObjective(first.id, AUTO);
  assert.deepEqual(again.state(), ['paused', 'restart'], 'editing does not resume it');
  await again.service.actOnObjective(first.id, 'resume');
  await waitFor(() => again.wakes.length === 1, { label: 'resume wake' });
  assert.equal(again.view().objective.resumeOnRestart, true);
  assert.equal(again.view().objective.stoppedAt, null);

  // A proposed one keeps waiting for the review; a failed write still keeps an active one from running.
  const rows = [['p', 'proposed'], ['a', 'active']].map(([workstreamId, status]) => ({ workstreamId, objective: { ...storage.rows.get(first.id), status, resumeOnRestart: false } }));
  const broken = new WorkstreamObjectives({ readObjectives: async () => rows, saveObjective: async () => { throw new Error('disk full'); } });
  await broken.load();
  assert.deepEqual([broken.get('p').status, broken.get('a').status], ['proposed', 'paused']);
});

for (const reminders of [10 * MINUTE, 0]) {
  test(`stuck: messages nothing delivers pause it and name the agent (reminders ${reminders ? 'on' : 'off'})`, async (t) => {
    const launches = { fail: true };
    const drivers = [];
    const rt = await runtime(t, { extra: {
      agentDeliveryRetryBackoffMs: [5], stallWarningMs: () => reminders,
      launchDriver: (spec) => { if (launches.fail) throw new Error('codex not found'); return new FakeTaskDriver(spec, async () => 'done', drivers); },
    } });
    await rt.start();
    const { agentId } = await rt.service.spawnAgent(rt.orch, { handle: 'dev', cli: 'codex', brief: 'go', readOnly: true });
    await waitFor(() => rt.wakes.some((text) => text.includes('停止重试')), { label: 'retries spent' });
    const settle = () => waitFor(() => !rt.service.wakeQueue.isInFlight(rt.id) && rt.service.wakeQueue.pending(rt.id).length === 0, { label: 'wakes settled' });
    const after = async (minutes) => {
      rt.clock.offset += minutes * MINUTE;
      rt.service.runner.sweepStalled();
      await settle();
      await rt.service.sweepObjectives();
      return rt.state();
    };
    await after(0);
    assert.deepEqual(await after(11), ['active', null], 'one reminder is not the end');
    assert.equal(rt.view().waiting, 'agents');
    rt.clock.offset += 10 * MINUTE;
    rt.service.runner.sweepStalled();
    rt.busy.value = true;
    await rt.service.sweepObjectives();
    assert.deepEqual(rt.state(), ['active', null], 'the Orchestrator is still dealing with it');
    rt.busy.value = false;
    rt.service.notifySessionIdle(rt.id);
    assert.deepEqual(await after(0), ['paused', 'stuck']);
    assert.match(rt.view().objective.note, /@dev 有 1 条消息已 21 分钟送不出去（.*codex not found/);

    // The Orchestrator may still repair it, and a resumed objective goes on once the queue is out.
    launches.fail = false;
    rt.systemTurn();
    await rt.service.sendMessage(rt.orch, { sessionId: agentId, message: 'again' });
    await waitFor(() => rt.store.getAgent(rt.id, agentId).turnCount === 1 && rt.view().waiting === null, { label: 'delivered' });
    await rt.service.actOnObjective(rt.id, 'resume');
    await settle();
    await rt.service.sweepObjectives();
    assert.deepEqual(rt.state(), ['active', null]);
  });
}

test('stuck: an agent that still works keeps the objective running', async (t) => {
  let release;
  const drivers = [];
  const rt = await runtime(t, { extra: {
    agentDeliveryRetryBackoffMs: [5], stallWarningMs: () => 0,
    launchDriver: (spec) => { if (spec.cliId === 'claude') throw new Error('no claude'); return new FakeTaskDriver(spec, () => new Promise((resolve) => { release = resolve; }), drivers); },
  } });
  await rt.start();
  await rt.service.spawnAgent(rt.orch, { handle: 'ok', cli: 'codex', brief: 'go', readOnly: true });
  await rt.service.spawnAgent(rt.orch, { handle: 'bad', cli: 'claude', brief: 'go', readOnly: true });
  await waitFor(() => release && rt.wakes.some((text) => text.includes('停止重试')), { label: 'one works, one is stuck' });
  rt.service.runner.sweepStalled();
  rt.clock.offset += 30 * MINUTE;
  rt.service.runner.sweepStalled();
  await rt.service.sweepObjectives();
  assert.deepEqual(rt.state(), ['active', null]);
  release('done');
});

test('deleting the Workstream removes its objective', async (t) => {
  const rt = await runtime(t);
  await rt.start();
  await rt.service.archiveWorkstream(rt.id);
  await assert.rejects(rt.service.setObjective(rt.id, GOAL), (error) => Boolean(error.code));
  await rt.service.deleteWorkstream(rt.id);
  assert.equal(rt.storage.rows.size, 0);
});

test('IPC: strict payloads, main window only, starts the conversation it needs', async (t) => {
  const rt = await runtime(t);
  const handlers = new Map();
  const { handle, removeHandler } = electron.ipcMain;
  electron.ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
  electron.ipcMain.removeHandler = (channel) => handlers.delete(channel);
  t.after(() => Object.assign(electron.ipcMain, { handle, removeHandler }));
  const win = { isDestroyed: () => false, webContents: { id: 7, isDestroyed: () => false, send: () => {} } };
  let ensured = 0;
  const registration = registerWorkstreamIpc({ liveWindow: () => win, getCurrentCwd: () => undefined }, {
    service: rt.service, orchestratorSessionId: () => 'agent-session-orch', ensureOrchestratorSession: async () => { ensured += 1; return 'agent-session-orch'; },
    sendToOrchestrator: async () => ({ accepted: true, queued: false }), onAgentTimeline: () => () => {}, resolveRepo: async () => null,
  });
  t.after(() => registration.dispose());
  const invoke = (channel, payload, id = 7) => handlers.get(`workstream:${channel}`)({ sender: { id } }, { workstreamId: rt.id, ...payload });
  assert.equal((await invoke('set-objective', GOAL, 9)).ok, false);
  assert.equal((await invoke('set-objective', { ...GOAL, criteria: [] })).ok, false);
  assert.equal((await invoke('set-objective', { ...GOAL, status: 'achieved' })).ok, false);
  assert.equal((await invoke('set-objective', { ...GOAL, resumeOnRestart: 'yes' })).ok, false);
  assert.equal((await invoke('objective-action', { action: 'achieve' })).ok, false);
  assert.equal(ensured, 0);
  const saved = await invoke('set-objective', AUTO);
  assert.equal(saved.objective?.objective.resumeOnRestart, true);
  assert.equal(saved.ok, true, saved.error);
  assert.deepEqual([saved.objective.goal, saved.objective.objective.status, ensured], [GOAL.goal, 'active', 1]);
  assert.equal('signature' in saved.objective.objective, false);
  assert.equal((await invoke('objective-action', { action: 'pause' })).objective.objective.status, 'paused');
  assert.equal(ensured, 1, 'pausing needs no conversation');
  assert.equal((await invoke('objective-action', { action: 'resume' })).objective.objective.status, 'active');
  assert.equal((await invoke('objective-action', { action: 'clear' })).objective.objective, null);
  assert.equal((await invoke('objective', {})).objective.goal, GOAL.goal, 'the goal text stays');
});

test('renderer model: wording and form parsing', async () => {
  const source = readFileSync(new URL('../src/lib/workstream-objective-model.ts', import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const m = await import(`data:text/javascript;base64,${Buffer.from(output).toString('base64')}`);
  const none = { goal: 'g', objective: null, usage: null, waiting: null };
  assert.equal(m.objectiveLineText(none), null);
  const draft = m.draftFromObjective(none);
  assert.deepEqual(m.parseObjectiveDraft({ ...draft, criteria: ' a \n\n b' }).value, { goal: 'g', criteria: ['a', 'b'], limits: LIMITS, resumeOnRestart: false });
  assert.equal(m.parseObjectiveDraft({ ...draft, criteria: 'a', maxHours: ' ' }).value.limits.maxHours, null);
  for (const bad of [{ criteria: '' }, { goal: ' ' }, { maxFollowUps: '' }, { maxFollowUps: '1.5' }, { maxHours: 'x' }, { maxHours: '0' }, { maxAgentTurns: '-1' }, { criteria: 'x\n'.repeat(13) }]) {
    assert.equal(m.parseObjectiveDraft({ ...draft, criteria: 'a', ...bad }).ok, false, JSON.stringify(bad));
  }
  const objective = { criteria: ['a'], limits: LIMITS, status: 'active', pauseReason: null, note: null, createdAt: 1_000, startedAt: 0, stoppedAt: null, followUps: 2, noProgress: 0, evidence: null, updatedAt: 0 };
  const view = { goal: 'g', objective, usage: { followUps: 2, hours: 1.02, agentTurns: 4 }, waiting: null };
  assert.deepEqual(m.usageItems(view).map((item) => item.label + item.used + item.limit), ['自动推进2 / 10 次', '用时1 / 8 小时', '子 Agent4 轮']);
  assert.deepEqual(m.usageItems({ ...view, usage: { followUps: 10, hours: 8, agentTurns: 4 } }).map((item) => item.spent), [true, true, false]);
  const paused = (pauseReason) => ({ ...view, objective: { ...objective, status: 'paused', pauseReason } });
  assert.equal(m.objectiveLineText(paused('person')), '目标已暂停');
  for (const calm of ['person', 'restart']) assert.deepEqual([m.objectiveStatus(paused(calm)).tone, m.pauseAdvice(paused(calm).objective)], ['neutral', null]);
  for (const alert of ['interrupted', 'budget', 'no-progress', 'blocked', 'stuck']) {
    assert.equal(m.objectiveStatus(paused(alert)).tone, 'warning');
    assert.ok(m.pauseAdvice(paused(alert).objective));
  }
  const draftView = { ...view, objective: { ...objective, status: 'draft' } };
  assert.deepEqual([m.objectiveStatus(draftView), m.objectiveLineText(draftView)], [{ label: '等你同意', tone: 'warning' }, '协调者提议了一个目标，等你同意']);
  assert.deepEqual(m.usageItems(draftView).map((item) => item.used + item.limit), ['10 次', '8 小时', '不限']);
  assert.match(m.resumeBudgetHint(paused('person')), /剩下的预算/);
  assert.match(m.resumeBudgetHint({ ...paused('budget'), usage: { followUps: 10, hours: 1, agentTurns: 0 } }), /重新计算/);
  const at = (ms) => new Date(ms).toISOString();
  const task = (id, status, completedAt = null) => ({ id, title: id, status, completedAt, updatedAt: at(0) });
  const progress = m.objectiveProgress(objective, [task('old', 'done', at(500)), task('done', 'done', at(1_000)), task('now', 'in_progress'), task('look', 'in_review'), task('later', 'todo'), task('off', 'canceled'), { ...task('gone', 'todo'), deletedAt: at(1) }]);
  assert.deepEqual([progress.done, progress.total, progress.now.map((x) => x.id), progress.next.map((x) => x.id)], [1, 4, ['now', 'look'], ['later']]);
  assert.equal(m.objectiveProgress(objective, [task('old', 'done', at(500))]), null);
  const noon = new Date(2026, 11, 23, 9, 5).getTime();
  assert.equal(m.stoppedAtText(noon, noon + 60_000), '09:05');
  assert.equal(m.stoppedAtText(noon, noon + 86_400_000), '12月23日 09:05');
  assert.match(m.objectiveLineText({ ...view, waiting: 'person' }), /等你/);
  assert.equal(m.objectiveLineText({ ...view, objective: { ...objective, status: 'paused', pauseReason: 'budget' } }), '目标已暂停：预算已用完');
  assert.match(m.objectiveLineText({ ...view, objective: { ...objective, status: 'paused', pauseReason: 'restart' } }), /应用重启后等你确认/);
  assert.equal(m.draftFromObjective({ ...view, objective: { ...objective, resumeOnRestart: true } }).resumeOnRestart, true);
  assert.equal(m.objectiveLineText({ ...view, objective: { ...objective, status: 'achieved' } }), null);
});
