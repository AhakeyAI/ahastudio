// Runtime paths that used to strand a Workstream silently: a sub-agent delivery the provider never took
// (launch / open / not_accepted failures, an unconfirmed exit, a lifecycle hold), an Orchestrator wake
// that was refused, and an Orchestrator cold resume that ran into the wake delivery timeout.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { SystemWakeQueue } from '../dist-electron/agent-runtime/wake-queue.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { delay, FakeTaskDriver, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

function gate() {
  let release;
  const done = new Promise((resolve) => { release = resolve; });
  return { done, release };
}

async function runtime(t, extra = {}) {
  const root = tmpDir(t);
  const rt = await makeRuntime(t, { root, repo: makeRepo(root), extra });
  rt.busy.value = true;
  const user = rt.service.personCaller(rt.ws.id);
  const notices = () => rt.service.wakeQueue.pending(rt.ws.id).filter((e) => e.kind === 'notice').map((e) => e.text);
  return { ...rt, user, notices };
}

/** A launcher whose first `failures` launches throw; later ones run `behavior`. */
function flakyLauncher(failures, behavior = async () => 'done') {
  const state = { launches: 0, drivers: [] };
  state.launch = (spec) => {
    state.launches += 1;
    if (state.launches <= failures) throw new Error(`spawn failed #${state.launches}`);
    return new FakeTaskDriver(spec, behavior, state.drivers);
  };
  return state;
}

test('a sub-agent delivery that failed before the provider took it is retried with backoff', async (t) => {
  const cli = flakyLauncher(1);
  const { service, store, ws, user, notices } = await runtime(t, { launchDriver: cli.launch, agentDeliveryRetryBackoffMs: [20, 20] });
  const { agentId } = await service.spawnAgent(user, { handle: 'a', cli: 'codex', readOnly: true, brief: 'go' });
  await waitFor(() => store.getAgent(ws.id, agentId).turnCount === 1, { label: 'retried turn ran' });
  assert.equal(cli.launches, 2);
  assert.equal(service.runner.queuedMessages(agentId), 0);
  const failed = notices().filter((text) => text.includes('没有送达'));
  assert.equal(failed.length, 1, 'only the first failure wakes the Orchestrator');
  assert.match(failed[0], /spawn failed #1.*秒后自动重试（不用重发）/);
});

test('a spent retry backoff says so, is reported as a stranded queue, and a new message starts over', async (t) => {
  const cli = flakyLauncher(3);
  const limit = { value: 0 };
  const { service, store, ws, user, notices } = await runtime(t, {
    launchDriver: cli.launch, agentDeliveryRetryBackoffMs: [10], stallWarningMs: () => limit.value,
  });
  const { agentId } = await service.spawnAgent(user, { handle: 'b', cli: 'codex', readOnly: true, brief: 'go' });
  await waitFor(() => notices().some((text) => text.includes('停止重试')), { label: 'spent backoff notice' });
  await delay(50);
  assert.equal(cli.launches, 2, 'one initial attempt and one retry');
  assert.equal(service.runner.queuedMessages(agentId), 1);
  assert.equal(store.getAgent(ws.id, agentId).turnCount, 0);

  limit.value = 1;
  service.runner.sweepStalled();
  await delay(10);
  assert.deepEqual(service.runner.sweepStalled(), [agentId]);
  assert.deepEqual(service.runner.stallState(agentId)?.phase, 'queued');
  assert.ok(notices().some((text) => /\[stalled\] @b.* 有 1 条消息已排队.*自动重试已用完/.test(text)));

  await service.sendMessage(user, { sessionId: agentId, message: 'try again' });
  await waitFor(() => store.getAgent(ws.id, agentId).turnCount === 1, { label: 'fresh budget delivered' });
  assert.equal(cli.launches, 4, 'the new message retried at once, then once more after the backoff');
  assert.equal(service.runner.queuedMessages(agentId), 0);
  assert.deepEqual(service.runner.sweepStalled(), []);
});

test('messages refused while the old process could still write go out once the OS confirms its exit', async (t) => {
  const { service, store, ws, user, drivers } = await runtime(t, { agentDeliveryRetryBackoffMs: [60_000] });
  const { agentId } = await service.spawnAgent(user, { handle: 'c', cli: 'codex', readOnly: true, brief: 'first' });
  const agent = () => store.getAgent(ws.id, agentId);
  await waitFor(() => agent().turnCount === 1);
  const old = drivers[0];
  old.holdExit = true;
  await assert.rejects(service.runner.stopRuntime(agentId), /无法确认 Agent 进程已退出/);
  assert.equal(service.runner.hasLiveWriter(agentId), true);
  await service.sendMessage(user, { sessionId: agentId, message: 'second' });
  await waitFor(() => /无法确认|尚未确认/.test(agent().lastError ?? ''), { label: 'delivery refused behind the fence', timeoutMs: 20_000 });
  assert.equal(service.runner.queuedMessages(agentId), 1);
  old.confirmExit();
  await waitFor(() => agent().turnCount === 2, { label: 'delivered after the exit' });
  assert.equal(drivers.length, 2);
  assert.match(drivers[1].prompts.at(-1), /second/);
});

test('a turn that ends during a lifecycle hold starts the queued messages once the hold ends', async (t) => {
  const first = gate();
  let started = false;
  const { service, store, ws, user } = await runtime(t, {
    launchDriver: (spec) => new FakeTaskDriver(spec, async ({ turn }) => {
      if (turn === 1) {
        started = true;
        await first.done;
      }
      return `turn ${turn}`;
    }, []),
  });
  const { agentId } = await service.spawnAgent(user, { handle: 'd', cli: 'codex', readOnly: true, brief: 'first' });
  const agent = () => store.getAgent(ws.id, agentId);
  await waitFor(() => started, { label: 'turn 1 started' });
  await service.sendMessage(user, { sessionId: agentId, message: 'second' });
  assert.equal(service.runner.queuedMessages(agentId), 1);
  await service.runner.withLifecycleHold(agentId, '测试', async () => {
    first.release();
    await waitFor(() => agent().turnCount === 1);
    await delay(30);
    assert.equal(service.runner.queuedMessages(agentId), 1, 'no turn starts during the hold');
  });
  await waitFor(() => agent().turnCount === 2, { label: 'queued turn after the hold' });
});

test('an Orchestrator wake the target refused is retried with backoff, and a spent backoff is recorded', async (t) => {
  const { service, store, ws, busy, wakes, wakeResult } = await runtime(t, { wakeWindowMs: 10, wakeDeliveryBackoffMs: [20] });
  busy.value = false;
  let refuse = 1;
  wakeResult.value = () => (refuse-- > 0 ? { status: 'not_accepted', reason: 'Session is not idle for a system turn' } : { status: 'accepted' });
  service.wakeQueue.enqueue(ws.id, { priority: 'P1', kind: 'notice', text: '@a [done] final report' });
  await waitFor(() => wakes.length === 2 && !service.wakeQueue.isInFlight(ws.id), { label: 'retried wake' });
  assert.equal(service.wakeQueue.pending(ws.id).length, 0);

  wakeResult.value = { status: 'not_accepted', reason: 'Orchestrator resume failed' };
  service.wakeQueue.enqueue(ws.id, { priority: 'P1', kind: 'notice', text: '@b [done] report' });
  await waitFor(() => wakes.length === 4, { label: 'one retry, then spent' });
  await waitFor(() => store.listBoardEvents(ws.id).some((e) => e.summary.includes('已停止自动重试')), { label: 'board record' });
  await delay(60);
  assert.equal(wakes.length, 4, 'no retry after the backoff is spent');
  assert.equal(service.wakeQueue.pending(ws.id).length, 1, 'the wake stays queued');
  assert.equal(store.isWakeSuspended(ws.id), false, 'a refusal never marks the Orchestrator outcome unknown');
});

function wakeTarget(overrides = {}) {
  const calls = { deliver: 0, unknown: [] };
  const target = {
    scope: 'Workstream', title: 't', isSuspended: () => false, isBusy: () => false,
    deliver: async () => { calls.deliver += 1; return { status: 'accepted' }; },
    onUnknownOutcome: (reason) => calls.unknown.push(reason),
    ...overrides,
  };
  return { target, calls };
}

test('wake preparation runs outside the delivery timeout; a preparation timeout is retried, never unknown', async () => {
  const slow = wakeTarget({ prepare: async () => { await delay(150); return { ready: true }; } });
  const queue = new SystemWakeQueue({ windowMs: 5, deliverTimeoutMs: 50 });
  queue.addResolver((key) => (key === 'slow' ? slow.target : null));
  queue.enqueue('slow', { priority: 'P1', kind: 'notice', text: 'report' });
  const result = await queue.flush('slow');
  assert.equal(result.status, 'accepted', 'a slow resume does not count against the 50ms delivery bound');
  assert.equal(slow.calls.deliver, 1);
  assert.deepEqual(slow.calls.unknown, []);
  queue.close();

  let aborted = false;
  const hung = wakeTarget({
    prepare: (signal) => new Promise((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve({ ready: true }); })),
  });
  const bounded = new SystemWakeQueue({ windowMs: 5, prepareTimeoutMs: 30, deliveryBackoffMs: [] });
  bounded.addResolver((key) => (key === 'hung' ? hung.target : null));
  bounded.enqueue('hung', { priority: 'P1', kind: 'notice', text: 'report' });
  const timedOut = await bounded.flush('hung');
  assert.equal(timedOut.status, 'not_accepted');
  assert.match(timedOut.reason, /wake_prepare_timeout/);
  assert.deepEqual(timedOut.deliveryRetry, { attempt: 1, retryInMs: null });
  assert.equal(aborted, true, 'the target learns the queue stopped waiting');
  assert.equal(hung.calls.deliver, 0, 'nothing was sent');
  assert.deepEqual(hung.calls.unknown, []);
  assert.equal(bounded.pending('hung').length, 1);
  bounded.close();
});

test('AgentSessionManager.prepareWake resumes a stopped Orchestrator so a slow cold start is not an unknown wake', async (t) => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(cwd, '.agent-session-test-'));
  const trace = join(dir, 'rpc.jsonl');
  const children = [];
  const slow = { value: 0 };
  const idle = [];
  const manager = new AgentSessionManager({
    launch: (_id, workdir, events) => {
      const child = spawn(process.execPath, [join(cwd, 'tests/fixtures/mock-codex-app-server.mjs'), 'normal', trace], { cwd: workdir, stdio: 'pipe', windowsHide: true });
      children.push(child);
      const pilot = new CodexAppServerPilot(child, events, 850, [], null);
      const open = pilot.open.bind(pilot);
      pilot.open = async (input) => {
        if (slow.value) await delay(slow.value);
        return open(input);
      };
      return pilot;
    },
    workstreamInstructions: (_id, workstreamId) => `[workstream ${workstreamId}]`,
    onSessionIdle: (id) => idle.push(id),
  });
  t.after(async () => {
    await manager.dispose();
    rmSync(dir, { force: true, recursive: true });
  });
  const session = await manager.create({ cwd, policy: 'workspace-write', workstreamId: 'ws_abc123', sessionRole: 'orchestrator' });
  assert.deepEqual(await manager.prepareWake(session.id), { ready: true }, 'an idle Orchestrator is ready as is');
  children[0].kill();
  await waitFor(() => manager.list()[0].status === 'failed', { label: 'Orchestrator process gone' });

  slow.value = 600;
  const unknown = [];
  const queue = new SystemWakeQueue({ windowMs: 5, deliverTimeoutMs: 400 });
  queue.addResolver((key) => (key === 'ws_abc123' ? {
    scope: 'Workstream', title: 'Core', isSuspended: () => false, isBusy: () => manager.sessionBusy(session.id),
    prepare: (signal) => manager.prepareWake(session.id, signal),
    deliver: (prompt) => manager.wakeSession(session.id, prompt),
    onUnknownOutcome: (reason) => unknown.push(reason),
  } : null));
  t.after(() => queue.close());
  queue.enqueue('ws_abc123', { priority: 'P1', kind: 'notice', text: '@a [done] report' });
  const result = await queue.flush('ws_abc123');
  assert.equal(result.status, 'accepted');
  assert.deepEqual(unknown, []);
  assert.equal(children.length, 2, 'resumed in a fresh process');
  assert.equal(manager.activeTurnOrigin(session.id)?.origin ?? 'system', 'system');
  await waitFor(() => manager.list()[0].status === 'idle', { label: 'system turn finished' });
});
