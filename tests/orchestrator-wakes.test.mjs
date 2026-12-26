// What the Orchestrator is told, and when: one wake for a finished agent, no notices about things that
// are no longer true, a read-only request on a CLI that cannot enforce it, and why a new agent waits.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { AgentAdmission, describeAdmissionForecast } from '../dist-electron/agent-runtime/admission.js';
import { formatSystemWake, SystemWakeQueue } from '../dist-electron/agent-runtime/wake-queue.js';
import { WorkstreamAgentModels } from '../dist-electron/workstream/workstream-agent-models.js';
import { delay, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const WINDOW = 60;
const gate = () => {
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  return { done, release };
};
const flushMicrotasks = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

function modelsWithStorage(documents = new Map()) {
  const models = new WorkstreamAgentModels({
    storage: {
      readAgentModels: async () => [...documents].map(([workstreamId, settings]) => ({ workstreamId, settings })),
      saveAgentModels: async ({ workstreamId, settings }) => { if (settings) documents.set(workstreamId, structuredClone(settings)); else documents.delete(workstreamId); },
    },
    global: () => ({}),
    models: () => [],
  });
  return { models, documents };
}

async function runtime(t, options = {}) {
  const root = tmpDir(t, 'aha-ws-wakes-');
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), ...options, extra: { wakeWindowMs: WINDOW, ...options.extra } });
  const { service, ws, store } = rt;
  const user = service.personCaller(ws.id);
  const orch = service.authenticate(service.orchestratorCredentials(ws.id).token);
  const agent = (handle) => store.listAgents(ws.id, { includeArchived: true }).find((a) => a.handle === handle);
  const turns = (handle, count) => waitFor(() => agent(handle)?.turnCount === count, { label: `@${handle} turn ${count}` });
  return { ...rt, root, user, orch, agent, turns };
}

// The queue ---------------------------------------------------------------------------------------

function fakeQueue(t, opts = {}) {
  const delivered = [];
  const target = { busy: false };
  const queue = new SystemWakeQueue(opts);
  queue.addResolver(() => ({
    scope: 'Workstream', title: 'Core', isSuspended: () => false, isBusy: () => target.busy,
    deliver: async (prompt, events) => { delivered.push({ prompt, kinds: events.map((e) => e.kind) }); return { status: 'accepted' }; },
  }));
  t.after(() => queue.close());
  return { queue, delivered, target };
}

test('the wake asks for what is new to the person and allows silence', () => {
  const prompt = formatSystemWake('Core', [{ priority: 'P1', kind: 'notice', text: 'x' }]);
  assert.match(prompt, /tell the person only what is new to them: the result and what it means/);
  assert.match(prompt, /If nothing is new, end the turn without a message\.$/);
  assert.doesNotMatch(prompt, /one-line status/);
});

test('in_review held for a report that comes 17 seconds later: exactly one wake with both', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { queue, delivered } = fakeQueue(t);
  const tick = async (ms) => {
    for (let passed = 0; passed < ms; passed += 500) {
      t.mock.timers.tick(500);
      await flushMicrotasks();
    }
  };
  let working = true;
  queue.enqueue('ws', { priority: 'P1', kind: 'task-in-review', text: 'TASK-1 in_review', held: () => working });
  await tick(17_000);
  assert.deepEqual(delivered, []);
  assert.equal(queue.pending('ws').length, 1, 'still queued, so nothing is lost');
  working = false;
  queue.enqueue('ws', { priority: 'P1', kind: 'agent-message', text: '@dev: done' });
  await tick(2_000);
  assert.deepEqual(delivered.map((d) => d.kinds), [['task-in-review', 'agent-message']]);
  await tick(30_000);
  assert.equal(delivered.length, 1);
});

test('a held event lets others through unannounced, and a missed signal cannot strand it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { queue, delivered } = fakeQueue(t);
  const tick = async (ms) => { t.mock.timers.tick(ms); await flushMicrotasks(); };
  let working = true;
  queue.enqueue('ws', { priority: 'P1', kind: 'task-in-review', text: 'TASK-1 in_review', held: () => working });
  queue.enqueue('ws', { priority: 'P0', kind: 'ask-user-answer', text: 'A' });
  await flushMicrotasks();
  assert.deepEqual(delivered.map((d) => d.kinds), [['ask-user-answer']]);
  assert.doesNotMatch(delivered[0].prompt, /在排队/);
  await tick(2_000);
  await tick(5_000);
  assert.equal(delivered.length, 1);
  working = false;
  await tick(5_000);
  assert.deepEqual(delivered.map((d) => d.kinds), [['ask-user-answer'], ['task-in-review']], 'the safety check delivers it');

  working = true;
  queue.enqueue('ws', { priority: 'P1', kind: 'task-in-review', text: 'again', held: () => working });
  await tick(2_000);
  queue.forget('ws', 'gone');
  working = false;
  await tick(60_000);
  assert.equal(delivered.length, 2, 'forgetting the target cancels the check');
});

// One wake for a finished agent ----------------------------------------------------------------------

test('a finished agent wakes the Orchestrator once, however late its report follows in_review', async (t) => {
  const report = gate();
  const finish = gate();
  const rt = await runtime(t, { behaviors: { dev: async ({ call }) => {
    await call('UpdateTask', { taskId: 'TASK-1', status: 'in_review' });
    await assert.rejects(call('SendMessage', { sessionId: '@orchestrator', message: 'see file', attachments: ['C:/not/here.txt'] }));
    await report.done;
    await call('SendMessage', { sessionId: '@orchestrator', message: 'Root cause: the token was stale.' });
    await finish.done;
    return 'done';
  } } });
  const { service, ws, wakes, user, turns } = rt;
  service.createTask(user, { title: 'investigate' });
  await service.spawnAgent(user, { handle: 'dev', cli: 'codex', readOnly: true, brief: 'look', taskId: 'TASK-1' });
  await waitFor(() => service.wakeQueue.pending(ws.id).length === 1, { label: 'in_review queued' });
  // Many windows pass, like the 17 real seconds against the real 2.
  await delay(WINDOW * 9);
  assert.deepEqual(wakes, [], 'a refused SendMessage is not the report either');
  report.release();
  await waitFor(() => wakes.length > 0, { label: 'wake' });
  assert.match(wakes[0], /\[task-in-review\] TASK-1[\s\S]*\[agent-message\] @dev（TASK-1）：Root cause/);
  finish.release();
  await turns('dev', 1);
  await delay(WINDOW * 4);
  assert.equal(wakes.length, 1);
});

test('in_review without a report wakes at the end of the turn; a failed turn joins the same wake', async (t) => {
  const quiet = gate();
  const rt = await runtime(t, { behaviors: {
    quiet: async ({ call }) => { await call('UpdateTask', { taskId: 'TASK-1', status: 'in_review' }); await quiet.done; return 'ok'; },
    broken: async ({ call }) => { await call('UpdateTask', { taskId: 'TASK-2', status: 'in_review' }); throw new Error('stream broke'); },
  } });
  const { service, wakes, user, turns } = rt;
  service.createTask(user, { title: 'one' });
  service.createTask(user, { title: 'two' });
  await service.spawnAgent(user, { handle: 'quiet', cli: 'codex', readOnly: true, brief: 'look', taskId: 'TASK-1' });
  await waitFor(() => service.tasks.readTask(rt.ws.id, 'TASK-1').status === 'in_review');
  await delay(WINDOW * 5);
  assert.deepEqual(wakes, []);
  quiet.release();
  await turns('quiet', 1);
  await waitFor(() => wakes.length === 1);
  assert.match(wakes[0], /\[task-in-review\] TASK-1/);
  assert.doesNotMatch(wakes[0], /\[silent\]/);

  await service.spawnAgent(user, { handle: 'broken', cli: 'codex', readOnly: true, brief: 'look', taskId: 'TASK-2' });
  await turns('broken', 1);
  await waitFor(() => wakes.length === 2);
  await delay(WINDOW * 4);
  assert.equal(wakes.length, 2);
  assert.match(wakes[1], /\[task-in-review\] TASK-2[\s\S]*\[failed\][^\n]*stream broke/);
});

test('nobody to wait for: the person\'s own in_review, and an agent whose process died, wake at once', async (t) => {
  const rt = await runtime(t, { behaviors: { dev: async ({ call, driver }) => {
    await call('UpdateTask', { taskId: 'TASK-1', status: 'in_review' });
    driver.hung = true;
    driver.spec.events.onExit('pipe broke', 1);
    driver.confirmExit();
  } } });
  const { service, wakes, user, agent } = rt;
  service.createTask(user, { title: 'one' });
  service.createTask(user, { title: 'two' });
  service.updateTask(user, { taskId: 'TASK-2', status: 'in_review' });
  await waitFor(() => wakes.length === 1);
  assert.match(wakes[0], /TASK-2.*@user/);
  await service.spawnAgent(user, { handle: 'dev', cli: 'codex', readOnly: true, brief: 'look', taskId: 'TASK-1' });
  await waitFor(() => wakes.length === 2, { label: 'wake after the crash' });
  assert.equal(agent('dev').lastOutcomeUnknown, true);
  assert.match(wakes[1], /\[task-in-review\] TASK-1[\s\S]*\[exited\] @dev/);
});

// Obsolete notices ------------------------------------------------------------------------------------

test('notices about a task are dropped once they are no longer true, also after a restart', async (t) => {
  const rt = await runtime(t);
  const { service, ws, wakes, busy, user } = rt;
  const pending = () => service.wakeQueue.pending(ws.id);
  const update = (taskId, patch) => service.updateTask(user, { taskId, ...patch });
  busy.value = true;
  for (const title of ['base', 'closed later', 'dispatched later', 'blocked again', 'gone', 'still true']) service.createTask(user, { title });
  for (const id of ['TASK-2', 'TASK-3', 'TASK-4', 'TASK-6']) update(id, { blockedBy: ['TASK-1'] });
  update('TASK-5', { status: 'in_review' });
  update('TASK-1', { status: 'done' });
  assert.equal(pending().length, 5);
  const stored = pending().map(({ id, priority, kind, text, dedupeKey }) => ({ id: `${id}-r`, queueKey: ws.id, priority, kind, text, dedupeKey }));

  service.createTask(user, { title: 'late blocker' });
  update('TASK-2', { status: 'canceled' });
  update('TASK-3', { status: 'in_progress' });
  update('TASK-4', { blockedBy: ['TASK-1', 'TASK-7'] });
  update('TASK-5', { status: 'done' });
  busy.value = false;
  await service.wakeQueue.flush(ws.id);
  assert.equal(wakes.length, 1);
  const events = wakes[0].split('\n').filter((line) => line.startsWith('- ['));
  assert.equal(events.length, 1, wakes[0]);
  assert.match(events[0], /\[unblocked\] TASK-6/);

  assert.equal(service.wakeQueue.restore(stored), 5);
  await service.wakeQueue.flush(ws.id);
  assert.equal(wakes.length, 2);
  assert.deepEqual(wakes[1].split('\n').filter((line) => line.startsWith('- [')), events);
});

test('[blocked] goes away when the dependency was fixed; a second in_review is not swallowed', async (t) => {
  const rt = await runtime(t);
  const { service, ws, wakes, busy, user } = rt;
  busy.value = true;
  for (const title of ['base', 'fixed', 'waiting']) service.createTask(user, { title });
  for (const id of ['TASK-2', 'TASK-3']) service.updateTask(user, { taskId: id, blockedBy: ['TASK-1'] });
  service.updateTask(user, { taskId: 'TASK-1', status: 'canceled' });
  service.updateTask(user, { taskId: 'TASK-2', blockedBy: [] });
  for (const status of ['in_review', 'in_progress']) {
    service.updateTask(user, { taskId: 'TASK-2', status });
    await delay(5);
  }
  service.updateTask(user, { taskId: 'TASK-2', status: 'in_review' });
  assert.equal(service.wakeQueue.pending(ws.id).filter((e) => e.kind === 'task-in-review').length, 2);
  busy.value = false;
  await service.wakeQueue.flush(ws.id);
  assert.match(wakes[0], /\[blocked\] TASK-3/);
  assert.doesNotMatch(wakes[0], /\[blocked\] TASK-2/);
});

// Read-only requests ------------------------------------------------------------------------------------

test('read-only on a CLI that cannot enforce it: its own worktree, told not to edit, and it says so', async (t) => {
  const { models, documents } = modelsWithStorage();
  const rt = await runtime(t, { availableClis: ['codex', 'grok', 'antigravity'], extra: { agentModels: models } });
  const { service, store, ws, orch, agent, turns, drivers } = rt;
  const asks = [['grok', { readOnly: true }], ['antigravity', { readOnly: true }], ['grok', { policyCap: 'read-only' }]];
  for (const [index, [cli, ask]] of asks.entries()) {
    const handle = `look-${index}`;
    const spawned = await service.spawnAgent(orch, { handle, cli, brief: 'Find the leak', ...ask });
    assert.deepEqual([spawned.readOnly, spawned.inspectOnly, spawned.workspaceMode], [false, true, 'worktree']);
    assert.notEqual(spawned.policy, 'read-only');
    assert.match(spawned.note, /不能强制只读.*独立 worktree.*不改文件.*看不到主检出里未提交的改动/);
    await turns(handle, 1);
    const record = agent(handle);
    assert.ok(record.worktreePath && record.worktreePath !== join(rt.root, 'repo'));
    const driver = drivers.find((d) => d.spec.handle === handle);
    assert.equal(driver.spec.cwd, record.cwd);
    assert.notEqual(driver.spec.cwd, store.getWorkstream(ws.id).repos[0].rootPath);
    assert.match(driver.openInput.developerInstructions, /inspect and report, do not edit files/);
    assert.match(driver.prompts[0], /do not edit files[\s\S]*Find the leak/);
    const listed = service.listAgents(orch).agents.find((a) => a.handle === handle);
    assert.equal(listed.inspectOnly, true);
  }
  const board = store.listBoardEvents(ws.id).map((e) => e.summary);
  assert.equal(board.filter((s) => /派发 @look-.*\[要求只读\]/.test(s)).length, 3);
  assert.ok(board.some((s) => /\[风险提示\] @look-1 使用 Antigravity/.test(s)));

  // The request outlives a restart and a pause, and goes with the workspace.
  const reloaded = modelsWithStorage(documents).models;
  await reloaded.load();
  const id = agent('look-0').id;
  assert.equal(reloaded.control(ws.id, id).inspectOnly, true);
  await reloaded.setControl(ws.id, id, { paused: { interrupted: false } });
  await reloaded.setControl(ws.id, id, { paused: null });
  assert.equal(reloaded.control(ws.id, id).inspectOnly, true);
  await service.archiveAgent(orch, { sessionId: 'look-0', keepWorkspace: false });
  assert.equal(models.control(ws.id, id).inspectOnly, undefined);

  // A CLI that enforces it stays truly read-only in the repository.
  const strict = await service.spawnAgent(orch, { handle: 'strict', cli: 'codex', readOnly: true, brief: 'look' });
  assert.deepEqual([strict.policy, strict.readOnly, strict.inspectOnly, strict.workspaceMode], ['read-only', true, undefined, 'inherit']);
  await turns('strict', 1);
});

test('read-only on such a CLI is still refused where only the main checkout is left, with the reason', async (t) => {
  const rt = await runtime(t, { availableClis: ['codex', 'grok'] });
  const { service, store, ws, orch, agent } = rt;
  const refused = (why) => assert.rejects(service.spawnAgent(orch, { handle: 'ro', cli: 'grok', readOnly: true, brief: 'look' }), (error) => {
    assert.equal(error.code, 'invalid_argument');
    assert.match(error.message, /不能强制只读/);
    assert.match(error.message, why);
    assert.match(error.message, /codex、claude 或 pi.*告诉人/);
    return true;
  });
  const { autonomy } = store.getWorkstream(ws.id);
  store.updateWorkstream(ws.id, { autonomy: { ...autonomy, isolateWritableTasks: false } });
  await refused(/关闭了独立 worktree 隔离/);
  store.updateWorkstream(ws.id, { autonomy: { ...autonomy, memberCeiling: { ...autonomy.memberCeiling, policy: 'read-only', permission: { permissionMode: 'ask', readOnly: true } } } });
  await refused(/权限天花板是只读/);
  store.updateWorkstream(ws.id, { autonomy });
  await assert.rejects(service.spawnAgent(orch, { handle: 'ro', cli: 'grok', readOnly: true, repoId: null, brief: 'look' }), /没有绑定仓库/);
  await assert.rejects(service.spawnAgent(orch, { handle: 'ro', cli: 'grok', role: 'listener', brief: 'watch' }), /不能强制只读/);
  assert.equal(agent('ro'), undefined);
});

// Queueing ----------------------------------------------------------------------------------------------

test('SpawnAgent says why the new agent waits, before its worktree even exists', async (t) => {
  const limits = { maxRunning: 0, maxRunningPerCli: 2 };
  const admission = new AgentAdmission({ limits: () => limits });
  t.after(() => admission.close());
  const hold = gate();
  const work = async () => { await hold.done; return ''; };
  const rt = await runtime(t, { extra: { admission }, behaviors: { a: work, b: work } });
  const { service, orch, turns } = rt;
  const spawn = (handle, cli = 'codex', args = {}) => service.spawnAgent(orch, { handle, cli, brief: 'go', ...args });
  const first = await spawn('a');
  assert.equal(first.queuedFor, undefined);
  assert.equal((await spawn('b')).queuedFor, undefined);
  const third = await spawn('c');
  assert.equal(third.workspace, 'preparing');
  assert.match(third.queuedFor, /^codex 同时运行的子 Agent 已达上限（.*上限 2）$/);
  assert.match(third.note, /不要重发或改派，告诉人它在排队/);
  assert.equal((await spawn('other', 'claude')).queuedFor, undefined);
  limits.maxRunning = 2;
  assert.match((await spawn('d', 'claude', { readOnly: true })).queuedFor, /^同时运行的子 Agent 已达上限（/);
  limits.maxRunning = 0;
  hold.release();
  for (const handle of ['a', 'b', 'c', 'other', 'd']) await turns(handle, 1);
  admission.noteLimit('grok', Date.now() + 10 * 60_000, 'usage limit');
  assert.match((await spawn('e', 'grok')).queuedFor, /^grok 刚报告用量限额，正在冷却（约 10 分钟后继续）$/);
  admission.clearCooldown('grok');
  await turns('e', 1);
});

test('the queue forecast follows priority and changes nothing', () => {
  let now = 1_000;
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 3, maxRunningPerCli: 2 }), now: () => now });
  const live = (id, cliId, priority) => admission.admit({ id, cliId, priority, eligible: () => true, running: () => true, pump: () => {} });
  assert.equal(live('a', 'codex'), true);
  const others = [{ id: 'low', cliId: 'codex', priority: 3 }, { id: 'b', cliId: 'codex' }];
  const before = JSON.stringify(admission.snapshot());
  assert.equal(admission.forecast({ id: 'new', cliId: 'codex', priority: 1 }, others), null, 'ahead of both');
  assert.deepEqual(admission.forecast({ id: 'new', cliId: 'codex' }, others), { block: 'cli-capacity', running: 1, runningOnCli: 1, ahead: 1, limit: 2, until: null });
  assert.equal(admission.forecast({ id: 'new', cliId: 'claude' }, others), null);
  const crowd = [...others, { id: 'c', cliId: 'claude' }];
  assert.deepEqual(admission.forecast({ id: 'new', cliId: 'grok' }, crowd), { block: 'capacity', running: 1, runningOnCli: 0, ahead: 2, limit: 3, until: null });
  assert.equal(JSON.stringify(admission.snapshot()), before);
  admission.noteLimit('claude', now + 90_000, 'limit');
  assert.equal(admission.forecast({ id: 'new', cliId: 'grok' }, crowd), null, 'an agent whose CLI is cooling down takes no slot');
  assert.match(describeAdmissionForecast(admission.forecast({ id: 'new', cliId: 'claude' }), 'claude', now), /约 2 分钟/);
  assert.equal(admission.forecast({ id: 'a', cliId: 'codex' }), null, 'already running');
  now += 100_000;
  assert.equal(admission.forecast({ id: 'new', cliId: 'claude' }), null);
  admission.close();
});
