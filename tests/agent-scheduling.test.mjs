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
import { delay, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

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
