// Single-writer resume claims and agent process-tree reaping.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  isProcessTreeAlive, killProcessTree, markProcessGroupLeader, SPAWN_AGENT_PROCESS_GROUP,
} from '../dist-electron/agent-drivers/process-tree.js';
import { OrchestrationStore } from '../dist-electron/orchestration/orchestration-store.js';

function claimInput(overrides = {}) {
  return {
    workerId: 'codex-worker-00000000-0000-0000-0000-000000000001', runId: 'run-1', dispatchId: 'd-1',
    cwd: process.cwd(), driver: 'codex', providerSessionId: 'thread-1', ...overrides,
  };
}

test('a resume claim fences its Worker and directory until released', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-claims-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new OrchestrationStore({ resolveFile: () => join(dir, 'state.json') });
  const claim = store.acquireResumeClaim(claimInput());
  assert.equal(claim.status, 'pending');
  assert.equal(claim.hostId, 'local');
  assert.throws(() => store.acquireResumeClaim(claimInput()), /already holds/);
  const otherWorker = claimInput({ workerId: 'claude-worker-00000000-0000-0000-0000-000000000002' });
  assert.throws(() => store.acquireResumeClaim(otherWorker), /already holds/);
  if (process.platform === 'win32') {
    assert.throws(() => store.acquireResumeClaim({ ...otherWorker, cwd: process.cwd().toUpperCase() }), /already holds/);
  }
  assert.equal(store.activateResumeClaim(claim.id, 4242).status, 'active');
  store.releaseResumeClaims(claim.workerId);
  assert.deepEqual(store.listResumeClaims(), []);
  assert.equal(store.acquireResumeClaim(otherWorker).workerId, otherWorker.workerId);
});

test('claims from an earlier app run stay stale until their process is gone', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-claims-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state.json');
  const store = new OrchestrationStore({ resolveFile: () => statePath });
  const claim = store.acquireResumeClaim(claimInput());
  store.activateResumeClaim(claim.id, 4242);
  await store.flushDurable();

  const restarted = new OrchestrationStore({ resolveFile: () => statePath });
  restarted.load();
  const [stale] = restarted.listResumeClaims();
  assert.equal(stale.status, 'stale');
  assert.equal(stale.pid, 4242);
  restarted.releaseResumeClaims(stale.workerId);
  assert.equal(restarted.listResumeClaims().length, 1, 'releasing live claims keeps unverified stale ones');
  assert.throws(() => restarted.acquireResumeClaim(claimInput(), () => true), /earlier AhaStation run/);
  const next = restarted.acquireResumeClaim(claimInput(), () => false);
  assert.equal(next.status, 'pending');
  assert.deepEqual(restarted.listResumeClaims().map((c) => c.id), [next.id]);
});

test('observation facts are append-only, redacted, bounded per run, and survive a reload', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-facts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state.json');
  const store = new OrchestrationStore({ resolveFile: () => statePath });
  const run = store.createRun({ objective: 'Facts', coordinatorHandle: 'coordinator-pane' });
  const first = store.appendObservationFact({ runId: run.id, dispatchId: 'd-1', workerId: 'w', kind: 'turn_started', data: { n: 0 } });
  first.data.n = 99;
  assert.equal(store.listObservationFacts({ runId: run.id })[0].data.n, 0, 'callers get copies; the log never changes');
  for (let i = 1; i < 450; i++) {
    store.appendObservationFact({ runId: run.id, dispatchId: 'd-1', workerId: 'w', kind: 'turn_completed', data: { n: i } });
  }
  const kept = store.listObservationFacts({ runId: run.id, limit: 1_000 });
  assert.equal(kept.length, 400);
  assert.equal(kept[0].data.n, 50, 'the oldest facts of the run go first');
  assert.ok(kept.every((fact, i) => i === 0 || fact.seq > kept[i - 1].seq));
  assert.deepEqual(store.listObservationFacts({ runId: run.id, afterSeq: kept.at(-2).seq }).map((f) => f.data.n), [449]);
  await store.flushDurable();

  const reloaded = new OrchestrationStore({ resolveFile: () => statePath });
  reloaded.load();
  assert.equal(reloaded.listObservationFacts({ runId: run.id, limit: 1_000 }).length, 400);
  const next = reloaded.appendObservationFact({ runId: run.id, dispatchId: null, workerId: null, kind: 'snapshot', data: {} });
  assert.ok(next.seq > kept.at(-1).seq, 'sequence numbers keep increasing across reloads');
});

test('killing an agent process tree stops the process and its liveness check follows', async () => {
  const child = markProcessGroupLeader(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore', detached: SPAWN_AGENT_PROCESS_GROUP, windowsHide: true,
  }));
  await new Promise((resolve) => child.once('spawn', resolve));
  assert.equal(isProcessTreeAlive(child.pid), true);
  const closed = new Promise((resolve) => child.once('exit', resolve));
  killProcessTree(child);
  await closed;
  for (let i = 0; i < 50 && isProcessTreeAlive(child.pid); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(isProcessTreeAlive(child.pid), false);
  assert.equal(isProcessTreeAlive(-1), false);
});

test('an agent exiting before its helper releases the whole POSIX group', {
  skip: !SPAWN_AGENT_PROCESS_GROUP, timeout: 5000,
}, async () => {
  const script = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'inherit' }).unref()";
  const leader = markProcessGroupLeader(spawn(process.execPath, ['-e', script], { detached: true, stdio: 'pipe' }));
  // The helper inherits stdout: close cannot fire until both processes release it.
  const [code] = await new Promise(resolve => leader.once('close', (...args) => resolve(args)));
  assert.equal(code, 0);
});

test('a child AhaStation did not make a group leader is never signalled as a group', () => {
  const signals = [];
  const realKill = process.kill;
  process.kill = (target, signal) => { signals.push([target, signal]); return true; };
  try {
    killProcessTree({ pid: 4343, exitCode: null, signalCode: null, kill: (signal) => { signals.push(['child', signal]); return true; } });
  } finally {
    process.kill = realKill;
  }
  assert.deepEqual(signals, [['child', 'SIGKILL']]);
});
