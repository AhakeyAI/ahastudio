// Scheduling for sub-agents: turn admission (running caps, priority order, usage-limit cool-downs),
// stalled-turn warnings, changed-file overlap warnings and task dependencies.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { AgentAdmission } from '../dist-electron/agent-runtime/admission.js';
import { classifyTurnFailure, usageLimitCooldownMs } from '../dist-electron/agent-runtime/turn-failure.js';
import { FileOverlapTracker } from '../dist-electron/agent-runtime/file-overlap.js';
import { dependencyFieldPatch, openBlockers, taskPriorityRank } from '../dist-electron/workstream/workstream-task-deps.js';
import { delay, FakeTaskDriver, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const tick = () => new Promise((resolve) => setImmediate(resolve));
function gate() {
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  return { done, release };
}

test('admission caps running turns overall and per CLI, and starts waiters by priority then age', async () => {
  const running = new Set();
  const pumped = [];
  const request = (id, cliId, priority) => ({
    id, cliId, priority, eligible: () => true, running: () => running.has(id), pump: () => pumped.push(id),
  });
  const limits = { maxRunning: 2, maxRunningPerCli: 1 };
  const admission = new AgentAdmission({ limits: () => limits });
  const start = (id, cliId, priority) => {
    const ok = admission.admit(request(id, cliId, priority));
    if (ok) running.add(id);
    return ok;
  };
  assert.equal(start('a', 'codex'), true);
  assert.equal(start('b', 'codex'), false);
  assert.equal(admission.waitReason('b'), 'cli-capacity');
  assert.equal(start('c', 'claude'), true);
  assert.equal(start('d', 'grok'), false);
  assert.equal(admission.waitReason('d'), 'capacity');
  assert.deepEqual(admission.snapshot().runningByCli, { codex: 1, claude: 1 });

  running.delete('a');
  admission.poke();
  await tick();
  assert.deepEqual(pumped, ['b', 'd'], 'both could start now; the older one is pumped first');
  assert.equal(start('b', 'codex'), true);
  assert.equal(start('d', 'grok'), false);

  // An urgent waiter goes first, and a later arrival does not take the slot ahead of it.
  assert.equal(start('e', 'grok', 0), false);
  pumped.length = 0;
  running.delete('c');
  assert.equal(start('d', 'grok'), false);
  assert.equal(admission.waitReason('d'), 'queue');
  await tick();
  assert.deepEqual(pumped, ['e', 'd']);
  assert.equal(start('e', 'grok', 0), true);

  // 0 lifts a cap.
  limits.maxRunning = 0;
  assert.equal(start('d', 'grok'), false, 'the per-CLI cap still holds');
  limits.maxRunningPerCli = 0;
  assert.equal(start('d', 'grok'), true);
  admission.close();
});

test('a CLI that reported a usage limit takes no new turn until the cool-down ends or the person clears it', async () => {
  let now = 1_000;
  const pumped = [];
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 0, maxRunningPerCli: 0 }), now: () => now });
  const request = (id, cliId) => ({ id, cliId, eligible: () => true, running: () => false, pump: () => pumped.push(id) });
  admission.noteLimit('codex', now + 60_000, 'usage limit');
  assert.equal(admission.admit(request('a', 'codex')), false);
  assert.equal(admission.waitReason('a'), 'cooldown');
  assert.equal(admission.admit(request('b', 'claude')), true);
  assert.equal(admission.snapshot().cooldowns[0].cliId, 'codex');
  assert.equal(admission.clearCooldown('codex'), true);
  await tick();
  assert.deepEqual(pumped, ['a']);
  assert.equal(admission.admit(request('a', 'codex')), true);

  admission.noteLimit('codex', now + 60_000, 'again');
  assert.equal(admission.admit(request('c', 'codex')), false);
  now += 61_000;
  assert.equal(admission.cooldown('codex'), null);
  assert.equal(admission.admit(request('c', 'codex')), true);
  admission.close();
});

test('turn failures are classified from the driver error only, with the wait the CLI asked for', () => {
  assert.equal(classifyTurnFailure({ stopReason: 'completed', error: null }), null);
  assert.equal(classifyTurnFailure({ stopReason: 'interrupted', error: 'usage limit' }), null);
  assert.deepEqual(classifyTurnFailure({ stopReason: 'failed', error: 'model crashed' }), { kind: 'other', retryAfterMs: null });
  const limited = classifyTurnFailure({ stopReason: 'failed', error: "You've hit your usage limit. Try again in 2 hours 30 minutes." });
  assert.deepEqual(limited, { kind: 'usage-limit', retryAfterMs: 150 * 60_000 });
  assert.equal(usageLimitCooldownMs(limited), 150 * 60_000);
  const bare = classifyTurnFailure({ stopReason: 'failed', error: '429 Too Many Requests' });
  assert.equal(bare.kind, 'usage-limit');
  assert.equal(usageLimitCooldownMs(bare), 5 * 60_000);
  assert.equal(usageLimitCooldownMs(classifyTurnFailure({ stopReason: 'failed', error: 'rate_limit_error: retry after 5s' })), 30_000, 'never shorter than 30 s');
  assert.equal(usageLimitCooldownMs(classifyTurnFailure({ stopReason: 'failed', error: 'quota exceeded, resets in 3 days' })), 6 * 60 * 60_000, 'never longer than 6 h');
  assert.equal(classifyTurnFailure({ stopReason: 'failed', error: '已达到用量限额' }).kind, 'usage-limit');
  assert.deepEqual(
    classifyTurnFailure({ stopReason: 'failed', error: 'Individual quota reached. Resets in 2h30m0s.' }),
    { kind: 'usage-limit', retryAfterMs: 150 * 60_000 },
  );
  assert.equal(classifyTurnFailure({ stopReason: 'failed', error: 'You have exhausted your capacity on this model.' }).kind, 'usage-limit');
});

test('overlap tracking reports each shared file once per pair of writers of the same repository', () => {
  const tracker = new FileOverlapTracker();
  assert.deepEqual(tracker.update({ id: 'a', scope: 'C:\\repo', label: '@a', files: ['src/x.ts', 'src/y.ts'] }), []);
  assert.deepEqual(tracker.update({ id: 'b', scope: 'c:/repo', label: '@b', files: ['src/y.ts', 'README.md'] }), [{ with: '@a', files: ['src/y.ts'] }]);
  assert.deepEqual(tracker.update({ id: 'b', scope: 'c:/repo', label: '@b', files: ['src/y.ts', 'src/x.ts'] }), [{ with: '@a', files: ['src/x.ts'] }]);
  assert.deepEqual(tracker.update({ id: 'c', scope: 'c:/other', label: '@c', files: ['src/y.ts'] }), [], 'another repository never overlaps');
  tracker.forget('a');
  assert.deepEqual(tracker.update({ id: 'b', scope: 'c:/repo', label: '@b', files: ['src/y.ts'] }), []);
});

test('task dependency fields are validated: unknown ids, self-reference and cycles are refused', () => {
  const tasks = new Map([
    ['TASK-1', { id: 'TASK-1', status: 'todo', fields: { blockedBy: 'TASK-2' } }],
    ['TASK-2', { id: 'TASK-2', status: 'done', fields: { priority: 'urgent' } }],
    ['TASK-3', { id: 'TASK-3', status: 'todo' }],
  ]);
  const read = (id) => tasks.get(id) ?? null;
  assert.deepEqual(dependencyFieldPatch('TASK-3', { blockedBy: ['task-1', 'TASK-2'], priority: 'high' }, read),
    { fields: { blockedBy: 'TASK-1,TASK-2', priority: 'high' }, removeFields: [] });
  assert.deepEqual(dependencyFieldPatch('TASK-3', { blockedBy: [], priority: 'normal' }, read), { fields: {}, removeFields: ['blockedBy', 'priority'] });
  assert.throws(() => dependencyFieldPatch('TASK-3', { blockedBy: ['TASK-9'] }, read), /不存在/);
  assert.throws(() => dependencyFieldPatch('TASK-3', { blockedBy: ['TASK-3'] }, read), /依赖自己/);
  assert.throws(() => dependencyFieldPatch('TASK-2', { blockedBy: ['TASK-1'] }, read), /循环依赖/);
  assert.throws(() => dependencyFieldPatch('TASK-3', { priority: 'asap' }, read), /priority/);
  assert.deepEqual(openBlockers(tasks.get('TASK-1'), read), []);
  assert.equal(taskPriorityRank(tasks.get('TASK-2')), 0);
  assert.equal(taskPriorityRank(tasks.get('TASK-3')), 2);
});

async function runtime(t, behaviors, extra = {}) {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), behaviors, extra });
  // The Orchestrator stays busy, so every wake stays readable in the queue.
  rt.busy.value = true;
  const user = rt.service.personCaller(rt.ws.id);
  const notices = () => rt.service.wakeQueue.pending(rt.ws.id).filter((e) => e.kind === 'notice').map((e) => e.text);
  return { ...rt, user, notices };
}

test('Workstream: agents over the running cap stay pending and start by task priority when a slot frees', async (t) => {
  const order = [];
  const first = gate();
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 1, maxRunningPerCli: 0 }) });
  const { service, store, ws, user } = await runtime(t, {
    a: async () => { order.push('a'); await first.done; return 'a done'; },
    b: async () => { order.push('b'); return 'b done'; },
    c: async () => { order.push('c'); return 'c done'; },
  }, { admission });
  await service.spawnAgent(user, { handle: 'a', cli: 'codex', readOnly: true, brief: 'first' });
  await waitFor(() => order.length === 1);
  const b = await service.spawnAgent(user, { handle: 'b', cli: 'claude', readOnly: true, brief: 'normal work' });
  const hot = service.createTask(user, { title: 'hotfix', priority: 'urgent' });
  assert.equal(hot.fields.priority, 'urgent');
  await service.spawnAgent(user, { handle: 'c', cli: 'claude', readOnly: true, brief: 'urgent work', taskId: hot.id });
  await waitFor(() => admission.snapshot().waiting.length === 2, { label: 'two agents waiting for a slot' });
  assert.equal(store.getAgent(ws.id, b.agentId).status, 'pending');
  const listed = service.listAgents(user);
  assert.match(listed.agents.find((agent) => agent.handle === 'b').queuedFor, /上限/);
  assert.equal(listed.capacity.running, 1);
  assert.equal(listed.capacity.waiting, 2);
  assert.deepEqual(order, ['a']);
  first.release();
  await waitFor(() => order.length === 3);
  assert.deepEqual(order, ['a', 'c', 'b'], 'the urgent task starts before the older normal one');
  await waitFor(() => admission.snapshot().running === 0 && admission.snapshot().waiting.length === 0);
});

test('Workstream: a usage limit cools the CLI down, tells the Orchestrator, and a direct message from the person lifts it', async (t) => {
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 0, maxRunningPerCli: 0 }) });
  const { service, store, ws, user, notices } = await runtime(t, {
    lim: async ({ turn }) => {
      if (turn === 1) throw new Error("You've hit your usage limit. Try again in 2 minutes.");
      return 'ok';
    },
  }, { admission });
  const { agentId } = await service.spawnAgent(user, { handle: 'lim', cli: 'codex', readOnly: true, brief: 'go' });
  const agent = () => store.getAgent(ws.id, agentId);
  await waitFor(() => agent().turnCount === 1);
  assert.match(notices()[0], /\[failed\].*usage limit.*codex 报告了用量限额，约 2 分钟/s);
  assert.ok(admission.cooldown('codex'));
  await service.sendMessage(user, { sessionId: agentId, message: 'again' });
  await waitFor(() => admission.waitReason(agentId) === 'cooldown');
  await delay(100);
  assert.equal(agent().turnCount, 1, 'no new turn during the cool-down');
  assert.equal(agent().status, 'pending');
  assert.match(service.listAgents(user).capacity.cooldowns[0].cli, /codex/);
  await service.personSendToAgent(ws.id, agentId, 'try now');
  await waitFor(() => agent().turnCount === 2);
  assert.equal(admission.cooldown('codex'), null);
});

test('Workstream: a running turn with no output is reported once as stalled and never stopped', async (t) => {
  const hold = gate();
  let started = false;
  const limit = { value: 60_000 };
  const { service, store, ws, user, notices } = await runtime(t, {
    slow: async () => { started = true; await hold.done; return 'finally'; },
  }, { stallWarningMs: () => limit.value });
  const { agentId } = await service.spawnAgent(user, { handle: 'slow', cli: 'codex', readOnly: true, brief: 'think' });
  await waitFor(() => started);
  assert.deepEqual(service.runner.sweepStalled(), [], 'not silent for long enough yet');
  limit.value = 20;
  await delay(60);
  assert.deepEqual(service.runner.sweepStalled(), [agentId]);
  assert.deepEqual(service.runner.sweepStalled(), [], 'one notice per turn');
  assert.equal(notices().filter((text) => /\[stalled\] @slow/.test(text)).length, 1);
  assert.equal(store.getAgent(ws.id, agentId).status, 'running');
  hold.release();
  await waitFor(() => store.getAgent(ws.id, agentId).turnCount === 1);
});

test('Workstream: two writers changing the same file get one overlap notice', async (t) => {
  const edit = async ({ cwd, spec }) => {
    writeFileSync(join(cwd, 'README.md'), `# changed by ${spec.handle}\n`);
    writeFileSync(join(cwd, `${spec.handle}.txt`), 'own file\n');
    return 'edited';
  };
  const { service, store, ws, user, notices } = await runtime(t, { w1: edit, w2: edit }, { overlaps: new FileOverlapTracker() });
  const one = await service.spawnAgent(user, { handle: 'w1', cli: 'codex', brief: 'edit readme' });
  await waitFor(() => store.getAgent(ws.id, one.agentId).turnCount === 1);
  const two = await service.spawnAgent(user, { handle: 'w2', cli: 'codex', brief: 'edit readme too' });
  await waitFor(() => store.getAgent(ws.id, two.agentId).turnCount === 1);
  const overlap = await waitFor(() => notices().find((text) => text.startsWith('[overlap]')), { label: 'overlap notice' });
  assert.match(overlap, /@w2/);
  assert.match(overlap, /与 @w1：README\.md/);
  assert.doesNotMatch(overlap, /w1\.txt|w2\.txt/);
  assert.equal(notices().filter((text) => text.startsWith('[overlap]')).length, 1);
});

test('Workstream: a blocked task cannot be dispatched, and closing its blocker wakes the Orchestrator', async (t) => {
  const { service, ws, user, notices, store } = await runtime(t, { dev: async () => 'done' });
  const base = service.createTask(user, { title: 'schema' });
  const next = service.createTask(user, { title: 'api', blockedBy: [base.id] });
  assert.equal(next.fields.blockedBy, base.id);
  assert.deepEqual(service.taskBlockInfo(next), { blockedBy: [base.id], openBlockers: [base.id] });
  assert.deepEqual(service.listTasks(user).tasks.find((task) => task.id === next.id).openBlockers, [base.id]);
  await assert.rejects(service.spawnAgent(user, { handle: 'dev', cli: 'codex', readOnly: true, brief: 'build api', taskId: next.id }), (error) => {
    assert.equal(error.data.reason, 'task_blocked');
    return true;
  });
  assert.equal(store.listAgents(ws.id).some((agent) => agent.handle === 'dev'), false);
  assert.throws(() => service.updateTaskReply(user, { taskId: base.id, blockedBy: [next.id] }), /循环依赖/);
  const taskAgent = { ...user, role: 'task-agent', handle: 'dev', agentId: 'wsa_x', taskId: next.id };
  assert.throws(() => service.updateTaskReply(taskAgent, { taskId: next.id, fields: { blockedBy: '' } }), (error) => error.code === 'permission_denied');

  service.updateTaskReply(user, { taskId: base.id, status: 'done' });
  assert.match(notices().at(-1), new RegExp(`\\[unblocked\\] ${next.id}`));
  assert.deepEqual(service.taskBlockInfo(service.readTask(user, { taskId: next.id })), { blockedBy: [base.id] });
  const spawned = await service.spawnAgent(user, { handle: 'dev', cli: 'codex', readOnly: true, brief: 'build api', taskId: next.id });
  await waitFor(() => store.getAgent(ws.id, spawned.agentId).turnCount === 1);

  const third = service.createTask(user, { title: 'ui', blockedBy: [next.id] });
  service.updateTaskReply(user, { taskId: next.id, status: 'canceled' });
  assert.match(notices().at(-1), new RegExp(`\\[blocked\\] ${third.id}.*${next.id} 已取消`));
  assert.deepEqual(service.updateTaskReply(user, { taskId: third.id, blockedBy: [] }).task.fields ?? {}, {});
});

test('Workstream: only coordinators set priority; task-agents and listeners cannot raise it through fields.priority', async (t) => {
  const { service, ws, user } = await runtime(t, {});
  const task = service.createTask(user, { title: 'work' });
  const taskAgent = { ...user, role: 'task-agent', handle: 'dev', agentId: 'wsa_dev', taskId: task.id };
  const listener = { ...user, role: 'listener', handle: 'watch', agentId: 'wsa_watch', taskId: null };
  const denied = (fn, label) => assert.throws(fn, (error) => {
    assert.equal(error.code, 'permission_denied', label);
    assert.match(error.message, /priority/, label);
    return true;
  });
  denied(() => service.updateTaskReply(taskAgent, { taskId: task.id, fields: { priority: 'urgent' } }), 'task-agent fields.priority');
  denied(() => service.updateTaskReply(taskAgent, { taskId: task.id, fields: { priority: null } }), 'task-agent clears fields.priority');
  denied(() => service.updateTaskReply(taskAgent, { taskId: task.id, priority: 'urgent' }), 'task-agent priority argument');
  denied(() => service.updateTaskReply(listener, { taskId: task.id, fields: { priority: 'high', severity: 'high' } }), 'listener fields.priority');
  denied(() => service.updateTaskReply(listener, { taskId: task.id, removeFields: ['priority'] }), 'listener removes priority');
  denied(() => service.createTask(listener, { title: 'alert', fields: { priority: 'urgent' } }), 'listener creates with fields.priority');
  assert.equal(taskPriorityRank(service.readTask(user, { taskId: task.id })), 2, 'nothing above changed the start order');

  // Other fields still go through, and a listener records its alert level as severity.
  assert.equal(service.updateTaskReply(taskAgent, { taskId: task.id, fields: { progress: 50 } }).task.fields.progress, 50);
  assert.equal(service.updateTaskReply(listener, { taskId: task.id, fields: { severity: 'high', repeats: 2 } }).task.fields.severity, 'high');
  const alert = service.createTask(listener, { title: 'alert', fields: { severity: 'critical' } });
  assert.deepEqual([alert.fields.severity, alert.fields.priority, taskPriorityRank(alert)], ['critical', undefined, 2]);

  // The Orchestrator and the person keep both forms.
  const orch = { ...user, role: 'orchestrator', handle: 'orchestrator', agentId: ws.orchestratorAgentId };
  assert.equal(service.updateTaskReply(orch, { taskId: task.id, priority: 'urgent' }).task.fields.priority, 'urgent');
  assert.equal(taskPriorityRank(service.readTask(user, { taskId: task.id })), 0);
  assert.equal(service.updateTaskReply(user, { taskId: task.id, fields: { priority: 'high' } }).task.fields.priority, 'high');
  assert.equal(taskPriorityRank(service.readTask(user, { taskId: task.id })), 1);
  assert.equal(service.createTask(orch, { title: 'hot', fields: { priority: 'urgent' } }).fields.priority, 'urgent');
});

test('Workstream: deleting a blocker drops it from blockedBy and wakes [unblocked] only for tasks nothing else blocks', async (t) => {
  const { service, store, ws, user, notices } = await runtime(t, { dev: async () => 'done' });
  const a = service.createTask(user, { title: 'A' });
  const c = service.createTask(user, { title: 'C' });
  const b = service.createTask(user, { title: 'B', blockedBy: [a.id] });
  const d = service.createTask(user, { title: 'D', blockedBy: [a.id, c.id] });
  const before = notices().length;
  const res = service.deleteTask(user, { taskId: a.id });
  assert.equal(res.deleted, true);
  assert.deepEqual([...res.removedFromBlockedBy].sort(), [b.id, d.id].sort());
  assert.equal(service.readTask(user, { taskId: b.id }).fields?.blockedBy, undefined, 'no dangling blocker id stays on B');
  assert.equal(service.readTask(user, { taskId: d.id }).fields.blockedBy, c.id, 'D keeps only its live blocker');
  assert.deepEqual(service.taskBlockInfo(service.readTask(user, { taskId: d.id })), { blockedBy: [c.id], openBlockers: [c.id] });
  const fresh = notices().slice(before);
  assert.equal(fresh.length, 1, `exactly one wake: ${JSON.stringify(fresh)}`);
  assert.match(fresh[0], new RegExp(`^\\[unblocked\\] ${b.id}「B」的前置任务 ${a.id}「A」已被删除`));
  assert.ok(!fresh.some((text) => text.includes(`${d.id}「D」`)), 'D is still blocked by C: no [unblocked]');
  assert.ok(store.listBoardEvents(ws.id).some((e) => e.taskId === b.id && /已被删除/.test(e.summary)), 'the board shows why B was released');
  const spawned = await service.spawnAgent(user, { handle: 'dev', cli: 'codex', readOnly: true, brief: 'build B', taskId: b.id });
  await waitFor(() => store.getAgent(ws.id, spawned.agentId).turnCount === 1);

  // A deleted task is gone for DeleteTask too; nothing wakes again.
  const count = notices().length;
  assert.throws(() => service.deleteTask(user, { taskId: a.id }), (error) => error.code === 'not_found');
  assert.equal(notices().length, count);

  // A blocker that was already done unblocked its dependents when it closed: deleting it later only cleans up.
  const e = service.createTask(user, { title: 'E' });
  const f = service.createTask(user, { title: 'F', blockedBy: [e.id] });
  service.updateTaskReply(user, { taskId: e.id, status: 'done' });
  assert.match(notices().at(-1), new RegExp(`\\[unblocked\\] ${f.id}`));
  const afterDone = notices().length;
  service.deleteTask(user, { taskId: e.id });
  assert.equal(notices().length, afterDone, 'no second [unblocked] for a done blocker');
  assert.equal(service.readTask(user, { taskId: f.id }).fields?.blockedBy, undefined);

  // A canceled blocker left its dependent blocked for good; deleting it releases the dependent.
  const g = service.createTask(user, { title: 'G' });
  const h = service.createTask(user, { title: 'H', blockedBy: [g.id] });
  service.updateTaskReply(user, { taskId: g.id, status: 'canceled' });
  assert.match(notices().at(-1), new RegExp(`\\[blocked\\] ${h.id}`));
  service.deleteTask(user, { taskId: g.id });
  assert.match(notices().at(-1), new RegExp(`\\[unblocked\\] ${h.id}「H」的前置任务 ${g.id}「G」已被删除`));

  // D's remaining blocker closes normally.
  service.updateTaskReply(user, { taskId: c.id, status: 'done' });
  assert.match(notices().at(-1), new RegExp(`\\[unblocked\\] ${d.id}「D」的前置任务已全部完成`));
});

// Kernel batch 2: anti-stall and admission release ----------------------------------------------

test('admission aging: a long-waiting low-priority waiter overtakes newer urgent arrivals', async () => {
  let now = 0;
  const running = new Set();
  const pumped = [];
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 1, maxRunningPerCli: 0 }), now: () => now, agingMs: 1_000 });
  const request = (id, priority) => ({ id, cliId: 'codex', priority, eligible: () => true, running: () => running.has(id), pump: () => pumped.push(id) });
  const start = (id, priority) => {
    const ok = admission.admit(request(id, priority));
    if (ok) running.add(id);
    return ok;
  };
  assert.equal(start('busy', 2), true);
  assert.equal(start('low', 3), false);
  now += 1_500;
  assert.equal(start('hot', 0), false, 'a fresh urgent arrival is ahead while the low one has aged only one step');
  running.delete('busy');
  admission.poke();
  await tick();
  assert.equal(pumped[0], 'hot');
  assert.equal(start('hot', 0), true);
  assert.equal(start('low', 3), false, 'the pumped low waiter is back at the gate (its age is kept)');

  // The low waiter has now waited 3 steps (3 -> 0) and is older than any new urgent arrival.
  now += 1_500;
  running.delete('hot');
  assert.equal(start('hot2', 0), false, 'the aged waiter keeps the slot from a newer urgent arrival');
  assert.equal(admission.waitReason('hot2'), 'queue');
  pumped.length = 0;
  await tick();
  assert.equal(pumped[0], 'low', 'the aged low-priority waiter is pumped first');
  assert.equal(start('low', 3), true);
  admission.close();
});

test('admission: a waiter whose eligibility check throws never blocks the others', async () => {
  const running = new Set(['busy']);
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 1, maxRunningPerCli: 0 }) });
  const base = (id, priority) => ({ id, cliId: 'codex', priority, running: () => running.has(id), pump: () => {} });
  admission.admit({ ...base('busy', 2), eligible: () => true });
  assert.equal(admission.admit({ ...base('broken', 0), eligible: () => { throw new Error('boom'); } }), false);
  running.delete('busy');
  assert.equal(admission.admit({ ...base('good', 2), eligible: () => true }), true, 'the throwing waiter ahead is dropped, not fatal');
  assert.deepEqual(admission.snapshot().waiting, []);
  admission.close();
});

test('admission readmit: a parked agent takes its slot back ahead of urgent waiters; cancel ends it without a slot', async () => {
  const running = new Set();
  const pumped = [];
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 1, maxRunningPerCli: 0 }) });
  const request = (id, priority) => ({ id, cliId: 'codex', priority, eligible: () => true, running: () => running.has(id), pump: () => pumped.push(id) });
  assert.equal(admission.admit(request('other', 2)), true);
  running.add('other');
  assert.equal(admission.admit(request('urgent', 0)), false);
  const outcomes = [];
  admission.readmit({ id: 'parked', cliId: 'codex', eligible: () => true, running: () => running.has('parked') }, (ok) => {
    outcomes.push(ok);
    if (ok) running.add('parked');
  });
  assert.deepEqual(outcomes, [], 'no slot yet');
  assert.equal(admission.waitReason('parked'), 'capacity');
  running.delete('other');
  admission.poke();
  await tick();
  assert.deepEqual(outcomes, [true], 'the parked agent resumes first');
  assert.deepEqual(pumped, [], 'the urgent waiter stays queued behind it');
  assert.equal(admission.snapshot().running, 1);

  const cancelled = [];
  admission.readmit({ id: 'gone', cliId: 'codex', eligible: () => true, running: () => false }, (ok) => cancelled.push(ok));
  admission.cancelReadmit('gone');
  assert.deepEqual(cancelled, [false]);
  assert.equal(admission.waitReason('gone'), null);
  running.delete('parked');
  admission.poke();
  await tick();
  assert.deepEqual(pumped, ['urgent']);
  admission.close();
});

/** A scripted driver whose first `hangOpens` opens never answer (a hung CLI). */
function hangingOpenLauncher(drivers, { hangOpens = 1, holdExit = false } = {}) {
  let left = hangOpens;
  return (spec) => {
    const driver = new (class extends FakeTaskDriver {
      async open(input) {
        if (left > 0) {
          left -= 1;
          this.hungOpen = true;
          this.openInput = input;
          return new Promise(() => {});
        }
        this.openInput = input;
        this.sessionId = input.resumeSessionId ?? `fake-${this.spec.handle}-${Math.random().toString(36).slice(2, 8)}`;
        return this.sessionId;
      }
    })(spec, async () => 'done', drivers);
    driver.holdExit = holdExit && driver.spec.handle === 'hang';
    return driver;
  };
}

test('Workstream A1: an open that never answers times out, the process exit is confirmed before the slot frees, and the message stays queued', async (t) => {
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 1, maxRunningPerCli: 0 }) });
  const drivers = [];
  const { service, store, ws, user, notices } = await runtime(t, {}, {
    admission, agentOpenTimeoutMs: 150, launchDriver: hangingOpenLauncher(drivers),
  });
  const { agentId } = await service.spawnAgent(user, { handle: 'hang', cli: 'codex', readOnly: true, brief: 'go' });
  const agent = () => store.getAgent(ws.id, agentId);
  await waitFor(() => /open 超时/.test(agent().lastError ?? ''), { label: 'open timeout' });
  assert.equal(drivers[0].hungOpen, true);
  assert.equal(drivers[0].processExited, true, 'the hung process was stopped and its OS exit confirmed');
  assert.equal(service.runner.hasLiveWriter(agentId), false);
  assert.equal(service.runner.isRunning(agentId), false, 'no delivering lock is left behind');
  assert.equal(service.runner.queuedMessages(agentId), 1, 'nothing reached the provider: the brief stays queued for a retry');
  assert.equal(agent().lastOutcomeUnknown, false);
  await waitFor(() => admission.snapshot().running === 0, { label: 'slot freed' });
  assert.ok(store.listBoardEvents(ws.id).some((e) => /^\[stalled\] @hang 的 codex open 超过/.test(e.summary) && /确认退出/.test(e.summary)));
  assert.ok(notices().some((text) => /@hang 的消息没有送达.*open 超时/.test(text)));

  await service.sendMessage(user, { sessionId: agentId, message: 'again' });
  await waitFor(() => agent().turnCount === 1, { label: 'retried turn' });
  assert.equal(drivers.length, 2, 'the retry runs in a fresh process');
  await waitFor(() => admission.snapshot().running === 0 && admission.snapshot().waiting.length === 0);
});

test('Workstream A1: a timed-out open whose exit stays unconfirmed keeps the writer fence and the running slot until the OS exit', async (t) => {
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 1, maxRunningPerCli: 0 }) });
  const drivers = [];
  const { service, store, ws, user } = await runtime(t, { other: async () => 'other done' }, {
    admission, agentOpenTimeoutMs: 100, launchDriver: hangingOpenLauncher(drivers, { holdExit: true }),
  });
  const { agentId } = await service.spawnAgent(user, { handle: 'hang', cli: 'codex', readOnly: true, brief: 'go' });
  // The bounded exit wait (EXIT_CONFIRM_MS) runs out before the error surfaces.
  await waitFor(() => /open 超时/.test(store.getAgent(ws.id, agentId).lastError ?? ''), { label: 'open timeout' });
  assert.equal(drivers[0].processExited, false);
  assert.equal(service.runner.hasLiveWriter(agentId), true, 'the fence stays closed while the process may still write');
  assert.equal(service.runner.isRunning(agentId), false);
  assert.equal(admission.snapshot().running, 1, 'the running slot stays held while the process may run');
  assert.ok(store.listBoardEvents(ws.id).some((e) => /^\[stalled\] @hang .*退出尚未确认/.test(e.summary)));

  const other = await service.spawnAgent(user, { handle: 'other', cli: 'claude', readOnly: true, brief: 'next' });
  await waitFor(() => admission.waitReason(other.agentId) === 'capacity', { label: 'other waits for the held slot' });
  drivers[0].confirmExit();
  await waitFor(() => !service.runner.hasLiveWriter(agentId), { label: 'fence released on the OS exit' });
  await waitFor(() => store.getAgent(ws.id, other.agentId).turnCount === 1, { label: 'the freed slot goes to the next agent' });
  await waitFor(() => admission.snapshot().running === 0 && admission.snapshot().waiting.length === 0);
});

test('Workstream A1: a startTurn that never answers is an unknown outcome: never re-sent, process stopped, slot freed', async (t) => {
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 1, maxRunningPerCli: 0 }) });
  const drivers = [];
  const { service, store, ws, user } = await runtime(t, {}, {
    admission, agentStartTurnTimeoutMs: 150,
    launchDriver: (spec) => new (class extends FakeTaskDriver {
      async startTurn({ turnKey, prompt }) {
        this.turns += 1;
        this.prompts.push(prompt);
        this.latestTurnKey = turnKey;
        return new Promise(() => {});
      }
    })(spec, async () => 'never', drivers),
  });
  const { agentId } = await service.spawnAgent(user, { handle: 'stuck', cli: 'codex', readOnly: true, brief: 'go' });
  const agent = () => store.getAgent(ws.id, agentId);
  await waitFor(() => agent().lastOutcomeUnknown, { label: 'unknown outcome' });
  assert.match(agent().lastError, /startTurn 超时/);
  await waitFor(() => !service.runner.hasLiveWriter(agentId), { label: 'old writer stopped' });
  assert.equal(drivers[0].processExited, true);
  assert.equal(service.runner.queuedMessages(agentId), 0, 'the prompt may be with the provider: consumed, not re-queued');
  await delay(250);
  assert.equal(drivers.length, 1);
  assert.equal(drivers[0].turns, 1, 'never re-sent');
  assert.equal(service.runner.isRunning(agentId), false);
  await waitFor(() => admission.snapshot().running === 0, { label: 'slot freed' });
  assert.ok(store.listBoardEvents(ws.id).some((e) => /^\[stalled\] @stuck 的 codex startTurn 超过.*结果未知/.test(e.summary)));
});

test('Workstream A2: four agents waiting on approvals release their slots; answered ones resume ahead of the queue, interrupt while resuming leaks nothing', async (t) => {
  const admission = new AgentAdmission({ limits: () => ({ maxRunning: 4, maxRunningPerCli: 0 }) });
  const answers = {};
  const gates = { b1: gate(), b2: gate(), b3: gate(), b4: gate() };
  const p1After = gate();
  const order = [];
  const parker = (handle) => async ({ request, cwd }) => {
    answers[handle] = await request({ command: 'npm install left-pad', cwd });
    // p1 keeps its slot after resuming, so the next resume has to wait for another one.
    if (handle === 'p1') await p1After.done;
    order.push(handle);
    return 'ok';
  };
  const blocker = (handle) => async () => { await gates[handle].done; return 'ok'; };
  const { service, store, ws, user } = await runtime(t, {
    p1: parker('p1'), p2: parker('p2'), p3: parker('p3'), p4: parker('p4'),
    free: async () => { order.push('free'); return 'ok'; },
    b1: blocker('b1'), b2: blocker('b2'), b3: blocker('b3'), b4: blocker('b4'),
    w: async () => { order.push('w'); return 'ok'; },
  }, { admission });
  const ids = {};
  const spawn = async (handle) => { ids[handle] = (await service.spawnAgent(user, { handle, cli: 'codex', readOnly: true, brief: 'go' })).agentId; };
  const requestOf = (handle) => service.listPermissionRequests(ws.id).find((r) => r.handle === handle);
  for (const handle of ['p1', 'p2', 'p3', 'p4']) await spawn(handle);
  await waitFor(() => service.listPermissionRequests(ws.id).length === 4, { label: 'four held approvals' });
  await waitFor(() => admission.snapshot().running === 0, { label: 'every parked agent released its slot' });
  const listed = service.listAgents(user);
  for (const handle of ['p1', 'p2', 'p3', 'p4']) {
    const view = listed.agents.find((a) => a.handle === handle);
    assert.equal(view.parked, true, `${handle} is shown as parked`);
    assert.equal(view.status, 'running');
    assert.equal(view.waitingOn, 'permission');
  }
  assert.equal(listed.capacity.running, 0);
  assert.equal(service.runner.hasRuntime(ids.p1), true, 'the parked process stays alive');

  await spawn('free');
  await waitFor(() => store.getAgent(ws.id, ids.free).turnCount === 1, { label: 'a fifth agent still starts' });
  for (const handle of ['b1', 'b2', 'b3', 'b4']) await spawn(handle);
  await waitFor(() => admission.snapshot().running === 4, { label: 'blockers hold every slot' });
  await spawn('w');
  await waitFor(() => admission.waitReason(ids.w) === 'capacity', { label: 'w queued' });

  // Answered while full: the answer waits until the agent has a slot again.
  assert.equal(service.runner.settle(requestOf('p1').id, 'accept', 'person'), true);
  assert.equal(service.runner.settle(requestOf('p2').id, 'accept', 'person'), true);
  await delay(80);
  assert.equal(answers.p1, undefined, 'not resumed without a slot');
  assert.equal(admission.waitReason(ids.p1), 'capacity');
  assert.equal(service.listAgents(user).agents.find((a) => a.handle === 'p1').parked, true);

  gates.b1.release();
  await waitFor(() => answers.p1, { label: 'p1 resumes first' });
  assert.deepEqual(answers.p1, { decision: 'accept' });
  assert.equal(answers.p2, undefined, 'one freed slot, one resume');
  assert.equal(store.getAgent(ws.id, ids.w).turnCount, 0, 'w stays behind the parked agents');

  // Interrupting p2 while it waits for its slot declines the answer and takes no slot.
  await service.runner.interrupt(ws.id, ids.p2);
  await waitFor(() => answers.p2, { label: 'p2 answered on stop' });
  assert.equal(answers.p2.decision, 'decline');
  assert.equal(service.runner.isParked(ids.p2), false);

  assert.equal(service.runner.settle(requestOf('p3').id, 'accept', 'person'), true);
  assert.equal(service.runner.settle(requestOf('p4').id, 'decline', 'person', 'no'), true);
  for (const handle of ['b2', 'b3', 'b4']) gates[handle].release();
  p1After.release();
  await waitFor(() => ['p1', 'p3', 'p4', 'w'].every((h) => store.getAgent(ws.id, ids[h]).turnCount === 1), { label: 'everyone finished' });
  assert.equal(answers.p4.decision, 'decline');
  assert.ok(order.indexOf('p3') < order.indexOf('w') && order.indexOf('p4') < order.indexOf('w'), `resumes go first: ${order.join(',')}`);
  await waitFor(() => admission.snapshot().running === 0 && admission.snapshot().waiting.length === 0, { label: 'no slot leaked' });
  assert.ok(['p1', 'p2', 'p3', 'p4'].every((h) => !service.runner.isParked(ids[h])));
});

test('Workstream C1: the stall sweep covers delivering and unanswered approvals, escalates at 2x, and never stops anything', async (t) => {
  const clock = { offset: 0 };
  const drivers = [];
  const hold = gate();
  const { service, store, ws, user, notices } = await runtime(t, {}, {
    now: () => Date.now() + clock.offset,
    stallWarningMs: () => 60_000,
    agentOpenTimeoutMs: 0,
    launchDriver: (spec) => {
      if (spec.handle === 'hang') return hangingOpenLauncher(drivers, { hangOpens: 1 })(spec);
      const behaviors = {
        ask: async ({ request, cwd }) => { await request({ command: 'npm install left-pad', cwd }); return 'ok'; },
        slow: async () => { await hold.done; return 'ok'; },
      };
      return new FakeTaskDriver(spec, behaviors[spec.handle], drivers);
    },
  });
  const hang = await service.spawnAgent(user, { handle: 'hang', cli: 'codex', readOnly: true, brief: 'go' });
  const ask = await service.spawnAgent(user, { handle: 'ask', cli: 'claude', readOnly: true, brief: 'go' });
  const slow = await service.spawnAgent(user, { handle: 'slow', cli: 'codex', readOnly: true, brief: 'go' });
  await waitFor(() => drivers.some((d) => d.hungOpen) && service.listPermissionRequests(ws.id).length === 1 && drivers.some((d) => d.spec.handle === 'slow' && d.turns === 1));
  assert.deepEqual(service.runner.sweepStalled(), [], 'nothing is old enough yet');

  clock.offset = 61_000;
  assert.deepEqual(service.runner.sweepStalled().sort(), [hang.agentId, ask.agentId, slow.agentId].sort());
  assert.deepEqual(service.runner.sweepStalled(), [], 'one notice per level');
  const first = notices();
  assert.ok(first.some((text) => /^\[stalled\] @hang 的消息投递/.test(text)));
  assert.ok(first.some((text) => /^\[waiting-approval\] @ask 已等待人审批/.test(text)));
  assert.ok(first.some((text) => /^\[stalled\] @slow 的回合/.test(text)));
  assert.deepEqual(service.listAgents(user).agents.find((a) => a.handle === 'ask').stall, { phase: 'approval', minutes: 1, escalated: false });

  clock.offset = 125_000;
  assert.deepEqual(service.runner.sweepStalled().sort(), [hang.agentId, ask.agentId, slow.agentId].sort(), 'escalated once at 2x');
  assert.deepEqual(service.runner.sweepStalled(), []);
  const escalated = notices().filter((text) => text.includes('升级'));
  assert.equal(escalated.length, 3);
  assert.equal(service.listAgents(user).agents.find((a) => a.handle === 'hang').stall.escalated, true);

  // Alerts only: nothing was stopped or answered.
  assert.equal(service.runner.isRunning(hang.agentId), true, 'the delivery is still in progress');
  assert.equal(drivers.find((d) => d.hungOpen).alive, true);
  assert.equal(service.listPermissionRequests(ws.id).length, 1, 'the approval still waits for the person');
  assert.equal(store.getAgent(ws.id, slow.agentId).status, 'running');
  hold.release();
  await waitFor(() => store.getAgent(ws.id, slow.agentId).turnCount === 1);
});
