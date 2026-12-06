// W2a.1 P1-1: the real driver adapters separate "the OS process is gone" from "the transport broke"
// or "close() stopped waiting", and the Workstream runner frees a writer slot only on the former.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { AgentProcessHandle } from '../dist-electron/agent-drivers/agent-process.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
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
  await waitFor(() => store.listAgents(ws.id).find((a) => a.handle === 'lost')?.status === 'running', { label: 'running' });
  const agent = store.listAgents(ws.id).find((a) => a.handle === 'lost');
  drivers[0].spec.events.onExit('stdout closed', null);
  await waitFor(() => store.getAgent(ws.id, agent.id).lastOutcomeUnknown, { label: 'unknown' });
  assert.equal(service.runner.hasLiveWriter(agent.id), true);
  await assert.rejects(service.inspectAgentOutcome(user, { sessionId: 'lost' }), (error) => error.data?.reason === 'writer_still_running');
  drivers[0].confirmExit();
  await waitFor(() => !service.runner.hasLiveWriter(agent.id), { label: 'gone' });
  assert.ok((await service.inspectAgentOutcome(user, { sessionId: 'lost' })).ackToken);
});
