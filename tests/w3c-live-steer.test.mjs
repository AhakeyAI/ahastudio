// W3c live steer: Workstream SendMessage(steer=true) and Swarm post_message(steer=true) inject a
// correction into a running provider turn through driver.steer(expectedTurnId, text), and fall back
// to normal queuing (never lost, never delivered twice) whenever a live steer cannot happen.
import assert from 'node:assert/strict';
import test from 'node:test';

import { DriverSteerError, isSteerDeliveryUnknown } from '../dist-electron/orchestration/agent-session-driver.js';
import { dispatchSwarmTool, SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { delay, makeRepo, makeRuntime, McpToolError, rawCall, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

/**
 * A provider process whose turns stay open until the test calls `finish()`. Each turn reports a
 * provider turn id through `turn_started`. `steerMode`: 'ok' accepts steers for the running turn,
 * 'reject' throws an untyped error, 'not_sent' / 'unknown' throw a typed DriverSteerError, 'none'
 * has no `steer` method at all. `steerGate` / `interruptGate` hold those calls until released.
 */
class SteerableDriver {
  constructor(spec, steerMode, registry) {
    this.spec = spec;
    this.provider = spec.cliId;
    this.capabilities = { resume: true, steer: steerMode !== 'none', policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.alive = true;
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.prompts = [];
    this.steers = [];
    this.current = null;
    this.turns = 0;
    this.processExited = false;
    this.exitConfirmed = new Promise((resolve) => { this.confirmExit = () => { this.processExited = true; resolve(); }; });
    if (steerMode !== 'none') {
      this.steer = async (expectedTurnId, text) => {
        this.steerCalls = (this.steerCalls ?? 0) + 1;
        await delay(5);
        if (this.steerGate) await this.steerGate;
        if (steerMode === 'reject') throw new Error('turn cannot be steered');
        if (steerMode === 'not_sent') throw new DriverSteerError('当前轮次已变化或无法接收引导，指令未发送', 'not_sent');
        if (steerMode === 'unknown') throw new DriverSteerError('无法确认引导是否送达，未自动重发，请先核对会话', 'unknown');
        if (!this.current || this.current.turnId !== expectedTurnId) throw new Error('stale turn');
        this.steers.push({ expectedTurnId, text });
        return { turnId: expectedTurnId };
      };
    }
    registry.push(this);
  }

  async open(input) {
    this.sessionId = input.resumeSessionId ?? `fake-${Math.random().toString(36).slice(2, 8)}`;
    return this.sessionId;
  }

  async startTurn({ turnKey, prompt }) {
    this.turns += 1;
    this.busy = true;
    this.prompts.push(prompt);
    const turnId = `prov-${this.turns}`;
    this.current = { turnKey, turnId, abort: new AbortController() };
    this.spec.events.onTimeline(turnKey, { type: 'turn_started', turnId });
    return { status: 'accepted' };
  }

  request(facts) {
    const { turnKey, abort } = this.current;
    return this.spec.events.onRequest(turnKey, {
      kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: facts.command ?? '', ...facts, signal: abort.signal,
    });
  }

  finish(finalText = 'done') {
    const turn = this.current;
    if (!turn) throw new Error('no running turn');
    this.current = null;
    this.busy = false;
    turn.abort.abort();
    this.spec.events.onTurnCompleted(turn.turnKey, { turnId: turn.turnId, stopReason: 'completed', finalText, diff: null, usage: null, error: null });
  }

  async interrupt() {
    if (this.interruptGate) await this.interruptGate;
    return false;
  }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() {
    this.alive = false;
    this.current?.abort.abort();
    this.confirmExit();
  }
}

const agentByHandle = (store, wsId, handle) => store.listAgents(wsId, { includeArchived: true }).find((a) => a.handle === handle);

async function rejects(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof McpToolError, `expected a tool error, got ${error}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

/** A Workstream whose sub-agents run on SteerableDrivers; `modes[handle]` picks the steer mode. */
async function makeSteerWorkstream(t, modes = {}) {
  const root = tmpDir(t, 'aha-w3c-');
  const repo = makeRepo(root);
  const drivers = [];
  const rt = await makeRuntime(t, {
    root, repo,
    extra: { launchDriver: (spec) => new SteerableDriver(spec, modes[spec.handle] ?? 'ok', drivers) },
  });
  const orch = startMcp(rt.service.orchestratorCredentials(rt.ws.id));
  t.after(() => orch.close());
  await orch.tools();
  const driverOf = (handle) => drivers.filter((d) => d.spec.handle === handle).at(-1);
  const spawnRunning = async (handle, { readOnly = true, taskTitle = handle } = {}) => {
    const task = await orch.call('CreateTask', { title: taskTitle, repoId: rt.ws.primaryRepoId });
    await orch.call('SpawnAgent', { handle, cli: 'codex', taskId: task.id, readOnly, brief: `brief for ${handle}` });
    await waitFor(() => driverOf(handle)?.current && agentByHandle(rt.store, rt.ws.id, handle)?.status === 'running', { label: `${handle} running` });
    return driverOf(handle);
  };
  const waitIdle = (handle) => waitFor(() => agentByHandle(rt.store, rt.ws.id, handle)?.status === 'idle' && !driverOf(handle)?.current, { label: `${handle} idle` });
  return { ...rt, orch, drivers, driverOf, spawnRunning, waitIdle };
}

// Workstream SendMessage(steer=true) -----------------------------------------------------------

test('SendMessage(steer=true) injects into the running turn with its provider turn id and never queues a second turn', async (t) => {
  const rt = await makeSteerWorkstream(t);
  const driver = await rt.spawnRunning('fixer');
  const res = await rt.orch.call('SendMessage', { sessionId: 'fixer', message: 'use plan B', steer: true });
  assert.equal(res.delivered, 'steered');
  assert.equal(res.turnId, 'prov-1');
  assert.equal(res.to, 'fixer');
  assert.equal(res.steerFallbackReason, undefined);
  assert.equal(driver.steers.length, 1);
  assert.equal(driver.steers[0].expectedTurnId, 'prov-1');
  assert.match(driver.steers[0].text, /^\[from @orchestrator\] use plan B$/);
  const agent = agentByHandle(rt.store, rt.ws.id, 'fixer');
  assert.equal(rt.service.runner.queuedMessages(agent.id), 0, 'a steered message is not queued too');
  assert.ok(rt.store.listBoardEvents(rt.ws.id).some((e) => e.kind === 'agent-message' && e.to.includes('fixer') && e.summary.includes('use plan B')));

  driver.finish();
  await rt.waitIdle('fixer');
  await delay(150);
  assert.equal(driver.prompts.length, 1, 'no duplicate turn after the steered turn ends');

  // The person may steer too; idle agents start normally.
  const idle = await rawCall(rt.service.userCredentials(rt.ws.id), 'SendMessage', { sessionId: 'fixer', message: 'next step', steer: true });
  assert.equal(idle.status, 200);
  assert.equal(idle.body.result.delivered, 'started');
  assert.equal(idle.body.result.steerFallbackReason, undefined);
  await waitFor(() => driver.prompts.length === 2, { label: 'idle steer starts a turn' });
  assert.match(driver.prompts[1], /\[from @user\] next step/);
  assert.equal(driver.steers.length, 1);
  driver.finish();
  await rt.waitIdle('fixer');

  // steer omitted: unchanged behavior.
  const plain = await rt.orch.call('SendMessage', { sessionId: 'fixer', message: 'plain' });
  assert.equal(plain.delivered, 'queued');
  assert.equal(plain.steerFallbackReason, undefined);
});

test('SendMessage(steer=true) falls back to the queue when the driver has no steer', async (t) => {
  const rt = await makeSteerWorkstream(t, { plain: 'none' });
  const driver = await rt.spawnRunning('plain');
  const res = await rt.orch.call('SendMessage', { sessionId: 'plain', message: 'redirect please', steer: true });
  assert.equal(res.delivered, 'queued');
  assert.equal(res.steerFallbackReason, 'driver_no_steer');
  assert.equal(driver.prompts.length, 1);
  driver.finish();
  await waitFor(() => driver.prompts.length === 2, { label: 'queued message delivered after the turn' });
  assert.match(driver.prompts[1], /\[from @orchestrator\] redirect please/);
  assert.equal(driver.prompts.filter((p) => p.includes('redirect please')).length, 1);
});

test('SendMessage(steer=true) falls back to the queue when driver.steer rejects mid-flight', async (t) => {
  const rt = await makeSteerWorkstream(t, { flaky: 'reject' });
  const driver = await rt.spawnRunning('flaky');
  const res = await rt.orch.call('SendMessage', { sessionId: 'flaky', message: 'try again', steer: true });
  assert.equal(res.delivered, 'queued');
  assert.equal(res.steerFallbackReason, 'steer_rejected');
  driver.finish();
  await waitFor(() => driver.prompts.length === 2, { label: 'message not lost' });
  assert.match(driver.prompts[1], /try again/);
});

test('SendMessage(steer=true) never steers a turn paused on a permission request', async (t) => {
  const rt = await makeSteerWorkstream(t);
  rt.store.updateWorkstream(rt.ws.id, { autonomy: { memberCeiling: { policy: 'workspace-write', network: false, permission: { permissionMode: 'accept-edits', readOnly: false } } } });
  const driver = await rt.spawnRunning('builder', { readOnly: false });
  const pending = driver.request({ command: 'npm install left-pad', cwd: driver.spec.cwd });
  await waitFor(() => agentByHandle(rt.store, rt.ws.id, 'builder')?.waitingOn === 'permission', { label: 'builder waiting on permission' });
  const res = await rt.orch.call('SendMessage', { sessionId: 'builder', message: 'wait for approval', steer: true });
  assert.equal(res.delivered, 'queued');
  assert.equal(res.steerFallbackReason, 'permission_paused');
  assert.equal(driver.steers.length, 0, 'driver.steer is not called while paused');
  driver.finish();
  await pending.catch(() => undefined);
  await waitFor(() => driver.prompts.length === 2, { label: 'queued message delivered' });
  assert.match(driver.prompts[1], /wait for approval/);
});

test('SendMessage(steer=true) keeps I4 and the sub-agent role limits', async (t) => {
  const rt = await makeSteerWorkstream(t);
  const driver = await rt.spawnRunning('crashy');
  driver.finish();
  await rt.waitIdle('crashy');
  const agent = agentByHandle(rt.store, rt.ws.id, 'crashy');

  // A task-agent may not steer (not even the Orchestrator).
  const denied = await rawCall(driver.spec.credentials, 'SendMessage', { sessionId: 'orchestrator', message: 'hey', steer: true });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'permission_denied');
  const allowed = await rawCall(driver.spec.credentials, 'SendMessage', { sessionId: 'orchestrator', message: 'report' });
  assert.equal(allowed.status, 200);

  rt.store.markAgentOutcomeUnknown(rt.ws.id, agent.id, 'process exited mid-turn');
  await rejects(rt.orch.call('SendMessage', { sessionId: 'crashy', message: 'continue', steer: true }), 'outcome_unknown_requires_ack');
  assert.equal(driver.steers.length, 0);
  assert.equal(driver.prompts.length, 1);
});

test('the Orchestrator instructions and SendMessage schema teach steer', async (t) => {
  const rt = await makeSteerWorkstream(t);
  const tools = (await rt.orch.rpc('tools/list')).result.tools;
  const send = tools.find((tool) => tool.name === 'SendMessage');
  assert.equal(send.inputSchema.properties.steer.type, 'boolean');
  const { WORKSTREAM_TOOL_DEFS } = await import('../dist-electron/workstream/workstream-tool-defs.js');
  assert.match(WORKSTREAM_TOOL_DEFS.InterruptAgent.description, /correct it with SendMessage\(steer=true\)/);
  assert.match(WORKSTREAM_TOOL_DEFS.SendMessage.inputSchema.properties.steer.description, /when a running agent heads the wrong way/);
});

test('isSteerDeliveryUnknown: typed certainty first, wording fallback for untyped errors', () => {
  assert.equal(isSteerDeliveryUnknown(new DriverSteerError('x', 'unknown')), true);
  assert.equal(isSteerDeliveryUnknown(new DriverSteerError('无法确认引导是否送达，未自动重发', 'not_sent')), false);
  assert.equal(isSteerDeliveryUnknown(new Error('无法确认 Claude 是否收到引导，未自动重发')), true);
  assert.equal(isSteerDeliveryUnknown(new Error('无法确认 Pi 已在本轮读取引导，未自动重发')), true);
  assert.equal(isSteerDeliveryUnknown(new Error('Claude 当前无法接收新的引导，指令未发送')), false);
  assert.equal(isSteerDeliveryUnknown(new Error('turn cannot be steered')), false);
  assert.equal(isSteerDeliveryUnknown(null), false);
});

test('SendMessage(steer=true) with an unknown steer outcome never re-queues the message', async (t) => {
  const rt = await makeSteerWorkstream(t, { maybe: 'unknown' });
  const driver = await rt.spawnRunning('maybe');
  const res = await rt.orch.call('SendMessage', { sessionId: 'maybe', message: 'only once please', steer: true });
  assert.equal(res.delivered, 'steer_unknown');
  assert.equal(res.to, 'maybe');
  assert.match(res.note, /未自动重发/);
  assert.match(res.error, /无法确认/);
  const agent = agentByHandle(rt.store, rt.ws.id, 'maybe');
  assert.equal(rt.service.runner.queuedMessages(agent.id), 0);
  assert.ok(rt.store.listBoardEvents(rt.ws.id).some((e) => e.kind === 'agent-message' && e.summary.includes('only once please')));
  driver.finish();
  await rt.waitIdle('maybe');
  await delay(150);
  assert.equal(driver.prompts.length, 1, 'no second turn re-sends a possibly delivered steer');
});

test('SendMessage(steer=true) with a typed not_sent refusal still falls back to the queue', async (t) => {
  const rt = await makeSteerWorkstream(t, { refused: 'not_sent' });
  const driver = await rt.spawnRunning('refused');
  const res = await rt.orch.call('SendMessage', { sessionId: 'refused', message: 'deliver me later', steer: true });
  assert.equal(res.delivered, 'queued');
  assert.equal(res.steerFallbackReason, 'steer_rejected');
  driver.finish();
  await waitFor(() => driver.prompts.length === 2, { label: 'not_sent message delivered' });
  assert.match(driver.prompts[1], /deliver me later/);
});

test('SendMessage(steer=true) never overtakes queued messages and skips agents waiting on the person', async (t) => {
  const rt = await makeSteerWorkstream(t);
  const driver = await rt.spawnRunning('fifo');
  assert.equal((await rt.orch.call('SendMessage', { sessionId: 'fifo', message: 'first' })).delivered, 'queued');
  const res = await rt.orch.call('SendMessage', { sessionId: 'fifo', message: 'second', steer: true });
  assert.equal(res.delivered, 'queued');
  assert.equal(res.steerFallbackReason, 'queue_non_empty');
  assert.equal(driver.steerCalls ?? 0, 0);
  driver.finish();
  await waitFor(() => driver.prompts.length === 2, { label: 'queued turn' });
  assert.ok(driver.prompts[1].indexOf('first') < driver.prompts[1].indexOf('second'), 'FIFO order kept');

  const agent = agentByHandle(rt.store, rt.ws.id, 'fifo');
  rt.store.updateAgent(rt.ws.id, agent.id, { waitingOn: 'ask-user' });
  const waiting = await rt.orch.call('SendMessage', { sessionId: 'fifo', message: 'third', steer: true });
  assert.equal(waiting.delivered, 'queued');
  assert.equal(waiting.steerFallbackReason, 'waiting_on_user');
  assert.equal(driver.steerCalls ?? 0, 0);
});

test('SendMessage(steer=true) leaves no board event when the fallback queue refuses the message', async (t) => {
  const rt = await makeSteerWorkstream(t, { busy: 'not_sent' });
  const driver = await rt.spawnRunning('busy');
  let releaseSteer;
  let releaseInterrupt;
  driver.steerGate = new Promise((resolve) => { releaseSteer = resolve; });
  driver.interruptGate = new Promise((resolve) => { releaseInterrupt = resolve; });
  const agent = agentByHandle(rt.store, rt.ws.id, 'busy');
  const sending = rt.orch.call('SendMessage', { sessionId: 'busy', message: 'ghost message', steer: true }).then(() => null, (error) => error);
  await waitFor(() => driver.steerCalls === 1, { label: 'steer in flight' });
  const interrupting = rt.orch.call('InterruptAgent', { sessionId: 'busy' }).catch(() => undefined);
  await waitFor(() => rt.service.runner.lifecycleHold(agent.id), { label: 'interrupt holds the agent' });
  releaseSteer();
  const error = await sending;
  assert.ok(error instanceof McpToolError, 'the refused fallback is reported to the caller');
  assert.equal(error.data?.reason, 'lifecycle_busy');
  assert.ok(!rt.store.listBoardEvents(rt.ws.id).some((e) => e.summary?.includes('ghost message')), 'no phantom board event');
  releaseInterrupt();
  await interrupting;
});

// Swarm post_message(steer=true) ----------------------------------------------------------------

async function makeSteerSwarm(t, { modes = {}, onMemberRequest } = {}) {
  const root = tmpDir(t, 'aha-w3c-swarm-');
  const repo = makeRepo(root);
  const drivers = [];
  const store = new SwarmStore();
  store.load();
  let http;
  const service = new SwarmService({
    store,
    launchDriver: (spec) => new SteerableDriver(spec, modes[spec.memberName] ?? 'ok', drivers),
    endpointUrl: () => http.url,
    availableClis: () => ['codex', 'claude', 'grok'],
    ...(onMemberRequest ? { onMemberRequest } : {}),
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => {
    await service.dispose();
    await http.close();
    store.close();
  });
  const swarm = await service.createSwarm({ title: 'steer', objective: 'steer', repoPath: repo });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const driverOf = (name) => drivers.filter((d) => d.spec.memberName === name).at(-1);
  const member = (name) => service.store.findMember(swarm.id, name);
  const addRunning = async (name) => {
    await service.addMember(coordinator, { name, cli: 'codex', readOnly: true, brief: `brief for ${name}` });
    await waitFor(() => driverOf(name)?.current && member(name)?.state === 'working', { label: `${name} working` });
    return driverOf(name);
  };
  const waitWaiting = (name) => waitFor(() => member(name)?.state === 'waiting' && !driverOf(name)?.current, { label: `${name} waiting` });
  return { service, swarm, coordinator, drivers, driverOf, member, addRunning, waitWaiting };
}

test('post_message(steer=true) steers a running member with the unread posts up to the steered seq, without skipping or repeating', async (t) => {
  const sw = await makeSteerSwarm(t);
  const driver = await sw.addRunning('worker');
  // An older unread post that arrived mid-turn, then the steer.
  const older = sw.service.postMessage(sw.coordinator, { text: '@worker older note: keep the API stable' });
  assert.deepEqual(sw.member('worker').pendingWakeSeqs, [older.seq]);
  const res = await dispatchSwarmTool(sw.service, sw.coordinator, 'post_message', { text: '@worker switch to plan B', steer: true });
  assert.deepEqual(res.steered, ['worker']);
  assert.deepEqual(res.queued, []);
  assert.deepEqual(res.steerFallback, []);
  assert.deepEqual(res.steerUnknown, []);
  assert.ok(Number.isSafeInteger(res.seq) && Array.isArray(res.woke), 'existing post_message fields stay');
  assert.equal(driver.steers.length, 1);
  assert.equal(driver.steers[0].expectedTurnId, 'prov-1');
  assert.match(driver.steers[0].text, new RegExp(`#${older.seq} \\[main\\] @coordinator: @worker older note`));
  assert.match(driver.steers[0].text, new RegExp(`#${res.seq} \\[main\\] @coordinator: @worker switch to plan B`));
  assert.deepEqual(sw.member('worker').pendingWakeSeqs, [], 'steered seqs leave the wake queue');

  driver.finish();
  await sw.waitWaiting('worker');
  await delay(150);
  assert.equal(driver.prompts.length, 1, 'the steered post does not come back as a new turn');

  const next = sw.service.postMessage(sw.coordinator, { text: '@worker next thing' });
  await waitFor(() => driver.prompts.length === 2, { label: 'next turn' });
  assert.match(driver.prompts[1], new RegExp(`#${next.seq} `));
  assert.doesNotMatch(driver.prompts[1], /switch to plan B|older note/, 'nothing steered is shown again');
});

test('post_message(steer=true) falls back to the normal wake for idle, non-steer, rejecting and permission-paused members', async (t) => {
  let holdRequest;
  const sw = await makeSteerSwarm(t, {
    modes: { plain: 'none', flaky: 'reject' },
    onMemberRequest: () => new Promise((resolve) => { holdRequest = resolve; }),
  });
  const [plain, flaky, paused] = [await sw.addRunning('plain'), await sw.addRunning('flaky'), await sw.addRunning('paused')];
  const idle = await sw.addRunning('idle');
  idle.finish();
  await sw.waitWaiting('idle');
  const asked = paused.request({ personOnly: true, command: 'open the browser' });
  await waitFor(() => holdRequest, { label: 'request held by the person hook' });

  const res = await dispatchSwarmTool(sw.service, sw.coordinator, 'post_message', { text: '@plain @flaky @paused @idle change course', steer: true });
  assert.deepEqual(res.steered, []);
  assert.deepEqual([...res.queued].sort(), ['flaky', 'idle', 'paused', 'plain']);
  const reasons = Object.fromEntries(res.steerFallback.map((f) => [f.name, f.reason]));
  assert.deepEqual(reasons, { plain: 'driver_no_steer', flaky: 'steer_rejected', paused: 'permission_paused', idle: 'not_running' });
  assert.equal(paused.steers.length, 0);
  for (const name of ['plain', 'flaky', 'paused']) assert.ok(sw.member(name).pendingWakeSeqs.includes(res.seq), `${name} keeps the wake`);

  await waitFor(() => idle.prompts.length === 2, { label: 'idle member woken normally' });
  assert.match(idle.prompts[1], /change course/);
  holdRequest({ decision: 'decline', reason: 'no' });
  await asked;
  for (const driver of [plain, flaky, paused]) {
    driver.finish();
    await waitFor(() => driver.prompts.length === 2, { label: `${driver.spec.memberName} gets the post after its turn` });
    assert.equal(driver.prompts[1].split('change course').length - 1, 1, 'delivered exactly once');
  }
});

test('post_message(steer=true) with an unknown steer outcome never re-delivers the post, while not_sent falls back', async (t) => {
  const sw = await makeSteerSwarm(t, { modes: { maybe: 'unknown', refused: 'not_sent' } });
  const maybe = await sw.addRunning('maybe');
  const refused = await sw.addRunning('refused');
  const res = await dispatchSwarmTool(sw.service, sw.coordinator, 'post_message', { text: '@maybe @refused pivot now', steer: true });
  assert.deepEqual(res.steered, []);
  assert.deepEqual(res.steerUnknown.map((u) => u.name), ['maybe']);
  assert.match(res.steerUnknown[0].error, /无法确认/);
  assert.deepEqual(res.queued, ['refused'], 'an unknown outcome is not reported as queued');
  assert.deepEqual(res.steerFallback, [{ name: 'refused', reason: 'steer_rejected' }]);
  assert.ok(!sw.member('maybe').pendingWakeSeqs.includes(res.seq), 'the possibly delivered seq is not restored');
  assert.ok(sw.member('maybe').lastSeenSeq >= res.seq);
  assert.ok(sw.member('refused').pendingWakeSeqs.includes(res.seq));

  maybe.finish();
  refused.finish();
  await waitFor(() => refused.prompts.length === 2, { label: 'refused member gets the post normally' });
  assert.match(refused.prompts[1], /pivot now/);
  await sw.waitWaiting('maybe');
  await delay(150);
  assert.equal(maybe.prompts.length, 1, 'no new turn re-sends the post');
  sw.service.postMessage(sw.coordinator, { text: '@maybe later work' });
  await waitFor(() => maybe.prompts.length === 2, { label: 'later turn' });
  assert.doesNotMatch(maybe.prompts[1], /pivot now/);
});

test('post_message(steer=true) from a member degrades to a normal wake', async (t) => {
  const sw = await makeSteerSwarm(t);
  const target = await sw.addRunning('target');
  const author = await sw.addRunning('author');
  author.finish();
  await sw.waitWaiting('author');
  const caller = { swarmId: sw.swarm.id, role: 'member', name: 'author', memberId: sw.member('author').id };
  const res = await dispatchSwarmTool(sw.service, caller, 'post_message', { text: '@target please redo', steer: true });
  assert.deepEqual(res.steered, []);
  assert.deepEqual(res.queued, ['target']);
  assert.match(res.note, /只有协调者或人/);
  assert.equal(target.steers.length, 0);
  target.finish();
  await waitFor(() => target.prompts.length === 2, { label: 'target woken after its turn' });
  assert.match(target.prompts[1], /please redo/);
});

test('nested Workstream Swarm: the Orchestrator steers a running member through post_message(steer=true)', async (t) => {
  const root = tmpDir(t, 'aha-w3c-nested-');
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const drivers = [];
  const { RuntimeSwarms } = await import('../dist-electron/workstream/runtime-swarms.js');
  const swarmStore = new RuntimeSwarms({ store: rt.store, ownerFor: () => rt.ws.id });
  await swarmStore.hydrate();
  let swarmHttp;
  const swarm = new SwarmService({
    store: swarmStore,
    launchDriver: (spec) => new SteerableDriver(spec, 'ok', drivers),
    endpointUrl: () => swarmHttp.url,
    availableClis: () => ['codex', 'claude', 'grok'],
    ...rt.service.swarmHooks(),
  });
  swarmHttp = new SwarmHttpServer(swarm);
  await swarmHttp.listen();
  rt.service.attachSwarm(swarm);
  t.after(async () => {
    await swarm.dispose();
    await swarmHttp.close();
    swarmStore.close();
  });
  const orch = startMcp(rt.service.orchestratorCredentials(rt.ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await orch.call('CreateTask', { title: 'Team task' });
  rt.personTurn('/swarm');
  const { swarmId } = await orch.call('StartTaskSwarm', { taskId: 'TASK-1', mode: 'swarm', objective: 'Steer test' });
  await orch.call('swarm', { action: 'add', name: 'dev', cli: 'codex', readOnly: true, brief: 'investigate' });
  const driver = await waitFor(() => drivers.find((d) => d.spec.memberName === 'dev' && d.current), { label: 'dev working' });
  await waitFor(() => swarm.store.findMember(swarmId, 'dev')?.state === 'working', { label: 'dev state working' });

  const res = await orch.call('post_message', { text: '@dev focus on the parser', steer: true });
  assert.deepEqual(res.steered, ['dev']);
  assert.equal(driver.steers.length, 1);
  assert.equal(driver.steers[0].expectedTurnId, 'prov-1');
  assert.match(driver.steers[0].text, /@dev focus on the parser/);
  driver.finish();
  await waitFor(() => swarm.store.findMember(swarmId, 'dev')?.state === 'waiting', { label: 'dev waiting' });
  await delay(150);
  assert.equal(driver.prompts.length, 1, 'no duplicate turn for the steered post');

  // Without steer the post still waits for the turn end (unchanged).
  const plain = await orch.call('post_message', { text: '@dev and then the lexer' });
  assert.equal(plain.steered, undefined);
  await waitFor(() => driver.prompts.length === 2, { label: 'plain wake' });
  assert.doesNotMatch(driver.prompts[1], /focus on the parser/);
});
