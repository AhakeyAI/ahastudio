// W2a.1 P1-1: the real driver adapters separate "the OS process is gone" from "the transport broke"
// or "close() stopped waiting", and both runtimes (the Workstream runner and Swarm members) free a
// writer slot only on the former. The runner and Swarm cases below hold both engines to one contract.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { AgentProcessHandle } from '../dist-electron/agent-drivers/agent-process.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { delay, FakeTaskDriver, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

/** A child process that ignores kill and only "exits" when the test says so. */
function stubbornChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = 424242;
  child.exitCode = null;
  child.signalCode = null;
  child.kills = 0;
  child.kill = () => { child.kills += 1; return true; };
  child.exitNow = (code = 0) => {
    child.exitCode = code;
    child.emit('exit', code, null);
    child.emit('close', code, null);
  };
  return child;
}

const noEvents = (exits = []) => ({
  onTurnStarted: () => {}, onTurnCompleted: () => {}, onTimeline: () => {},
  onRequest: async () => ({ decision: 'decline' }), onExit: (reason) => exits.push(reason),
});

test('agent-process: a kill whose wait times out reports unconfirmed; only the OS exit confirms', async () => {
  const child = stubbornChild();
  const proc = new AgentProcessHandle(child);
  const started = Date.now();
  assert.equal(await proc.kill(), false, 'the bounded wait ended without an exit');
  assert.ok(Date.now() - started >= 2_500);
  assert.equal(child.kills, 1);
  assert.equal(proc.processExited, false, 'closed pipes are not an exit');
  child.exitNow();
  await proc.exitConfirmed;
  assert.equal(proc.processExited, true);
});

test('agent-process: a spawn error without a pid counts as gone; with a pid it does not', async () => {
  const neverStarted = stubbornChild();
  neverStarted.pid = undefined;
  const a = new AgentProcessHandle(neverStarted);
  neverStarted.emit('error', new Error('ENOENT'));
  await a.exitConfirmed;
  assert.equal(a.processExited, true);
  const running = stubbornChild();
  const b = new AgentProcessHandle(running);
  running.emit('error', new Error('kill EPERM'));
  await delay(20);
  assert.equal(b.processExited, false);
});

test('codex pilot: transport loss and a timed-out close fire onExit but never confirm the exit', async () => {
  const child = stubbornChild();
  const exits = [];
  const pilot = new CodexAppServerPilot(child, noEvents(exits), 1_000, [], null);
  child.stdout.end();
  await delay(150);
  await pilot.close(true);
  assert.equal(pilot.alive, false);
  assert.ok(exits.length >= 1, 'the driver reported the transport gone');
  assert.equal(pilot.processExited, false, 'but the app-server process was never seen exiting');
  let confirmed = false;
  void pilot.exitConfirmed.then(() => { confirmed = true; });
  await delay(20);
  assert.equal(confirmed, false);
  child.exitNow();
  await pilot.exitConfirmed;
  assert.equal(pilot.processExited, true);
});

test('runner: an unconfirmed exit keeps the writer slot; archive reports stop_unconfirmed until the OS exit arrives', async (t) => {
  const root = tmpDir(t);
  const drivers = [];
  const rt = await makeRuntime(t, {
    root, repo: makeRepo(root),
    extra: { launchDriver: (spec) => { const d = new FakeTaskDriver(spec, async () => 'ok', drivers); d.holdExit = true; return d; } },
  });
  const { service, store, ws } = rt;
  const user = service.personCaller(ws.id);
  await service.spawnAgent(user, { handle: 'sticky', cli: 'codex', readOnly: true, brief: 'x' });
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'sticky')?.turnCount === 1, { label: 'idle' });
  const id = store.listAgents(ws.id).find((a) => a.handle === 'sticky').id;
  await assert.rejects(service.archiveAgent(user, { sessionId: 'sticky' }), (error) => error.data?.reason === 'stop_unconfirmed');
  assert.equal(drivers[0].alive, false, 'the driver says it is not alive…');
  assert.equal(service.runner.hasLiveWriter(id), true, '…but the slot stays closed until the OS confirms');
  drivers[0].confirmExit();
  await waitFor(() => !service.runner.hasLiveWriter(id), { label: 'slot freed on OS exit' });
  for (const d of drivers) d.confirmExit();
});

test('runner: a transport loss mid-turn marks the outcome unknown and blocks inspection until the process is gone', async (t) => {
  const root = tmpDir(t);
  const drivers = [];
  const rt = await makeRuntime(t, {
    root, repo: makeRepo(root),
    extra: {
      launchDriver: (spec) => {
        const d = new FakeTaskDriver(spec, async ({ driver }) => { driver.hung = true; return new Promise(() => {}); }, drivers);
        d.holdExit = true;
        return d;
      },
    },
  });
  const { service, store, ws } = rt;
  const user = service.personCaller(ws.id);
  await service.spawnAgent(user, { handle: 'lost', cli: 'codex', readOnly: true, brief: 'x' });
  // The transport loss must hit a turn in flight, not the durable `running` marker before dispatch.
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'lost')?.status === 'running' && drivers[0]?.hung, { label: 'running' });
  const agent = store.listAgents(ws.id).find((a) => a.handle === 'lost');
  drivers[0].spec.events.onExit('stdout closed', null);
  await waitFor(() => store.getAgent(ws.id, agent.id).lastOutcomeUnknown, { label: 'unknown' });
  assert.equal(service.runner.hasLiveWriter(agent.id), true);
  await assert.rejects(service.inspectAgentOutcome(user, { sessionId: 'lost' }), (error) => error.data?.reason === 'writer_still_running');
  drivers[0].confirmExit();
  await waitFor(() => !service.runner.hasLiveWriter(agent.id), { label: 'gone' });
  assert.ok((await service.inspectAgentOutcome(user, { sessionId: 'lost' })).ackToken);
});

/** A Swarm member driver whose OS exit only the test confirms (or never, without `exitConfirmed`). */
class StickySwarmDriver {
  constructor(spec, { withExitSignal = true, hangTurns = false } = {}) {
    this.spec = spec;
    this.provider = spec.cliId;
    this.alive = true;
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.turns = 0;
    this.closeCalls = 0;
    this.hangTurns = hangTurns;
    if (withExitSignal) this.exitConfirmed = new Promise((resolve) => { this.confirmExit = resolve; });
    else this.confirmExit = () => {};
  }

  async open(input) {
    this.sessionId = input.resumeSessionId ?? `fake-${this.spec.memberName}`;
    return this.sessionId;
  }

  async startTurn({ turnKey }) {
    this.busy = true;
    this.latestTurnKey = turnKey;
    this.turns += 1;
    if (!this.hangTurns) {
      setImmediate(() => {
        this.busy = false;
        this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null });
      });
    }
    return { status: 'accepted' };
  }

  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() { this.closeCalls += 1; this.alive = false; }
}

async function makeSwarmRuntime(t, driverOptions = {}) {
  const root = tmpDir(t, 'aha-swarm-exit-');
  const repo = makeRepo(root);
  const store = new SwarmStore();
  store.load();
  const drivers = [];
  const service = new SwarmService({
    store,
    launchDriver: (spec) => {
      const driver = new StickySwarmDriver(spec, driverOptions);
      drivers.push(driver);
      return driver;
    },
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    availableClis: () => ['codex'],
    exitConfirmMs: 200,
  });
  t.after(async () => {
    for (const d of drivers) d.confirmExit();
    await service.dispose();
    store.close();
  });
  const swarm = await service.createSwarm({ title: 'exit fence', objective: 'test', repoPath: repo, memberCeiling: { policy: 'workspace-write', network: false } });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  return { service, store, swarm, coordinator, drivers };
}

test('swarm: kill with an unconfirmed exit reports stop_unconfirmed, keeps the writer slot and the worktree', async (t) => {
  const { service, store, swarm, coordinator, drivers } = await makeSwarmRuntime(t);
  const member = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'x' });
  await waitFor(() => store.getMember(member.id).turnCount === 1, { label: 'first turn' });
  const worktree = store.getMember(member.id).worktreePath;
  assert.ok(worktree && existsSync(worktree));

  await assert.rejects(service.killMember(swarm.id, 'writer'), (error) => error.data?.reason === 'stop_unconfirmed');
  assert.equal(drivers[0].alive, false, 'the driver says it is not alive…');
  assert.equal(service.runtime.has(member.id), true, '…but the slot stays closed until the OS confirms');
  assert.notEqual(store.getMember(member.id).state, 'killed');
  assert.ok(existsSync(worktree), 'no worktree removal while a process may still write');

  // A wake meanwhile never opens a second process next to the unconfirmed one.
  service.postMessage(coordinator, { text: '@writer still there?' });
  await delay(300);
  assert.equal(drivers.length, 1);

  // The OS exit frees the slot and the held wake goes to a fresh process.
  drivers[0].confirmExit();
  await waitFor(() => drivers.length === 2 && store.getMember(member.id).turnCount === 2, { label: 'held wake delivered after the exit' });
  drivers[1].confirmExit();
  await service.killMember(swarm.id, 'writer');
  assert.equal(store.getMember(member.id).state, 'killed');
  assert.equal(service.runtime.has(member.id), false);
});

test('swarm: a driver without an exit signal is never taken as exited', async (t) => {
  const { service, store, swarm, coordinator } = await makeSwarmRuntime(t, { withExitSignal: false });
  const member = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'x' });
  await waitFor(() => store.getMember(member.id).turnCount === 1, { label: 'first turn' });
  await assert.rejects(service.killMember(swarm.id, 'writer'), (error) => error.data?.reason === 'stop_unconfirmed');
  assert.equal(service.runtime.has(member.id), true);
});

test('swarm: a transport loss mid-turn marks the outcome unknown and holds the slot until the OS exit', async (t) => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));
  const { service, store, coordinator, drivers } = await makeSwarmRuntime(t, { hangTurns: true });
  const member = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'x' });
  await waitFor(() => drivers[0]?.turns === 1, { label: 'turn accepted' });
  drivers[0].spec.events.onExit('stdout closed', null);
  await waitFor(() => store.getMember(member.id).lastOutcomeUnknown, { label: 'unknown outcome' });
  await delay(400);
  assert.equal(service.runtime.has(member.id), true, 'a lost transport is not an exit');
  assert.deepEqual(unhandled, []);
  drivers[0].confirmExit();
  await waitFor(() => !service.runtime.has(member.id), { label: 'slot freed on OS exit' });
  await delay(100);
  assert.equal(drivers.length, 1, 'an unknown-outcome turn is never re-sent (I4)');
  assert.equal(store.getMember(member.id).lastOutcomeUnknown, true);
});
