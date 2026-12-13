// P3: one process lifecycle for every sub-agent — event wiring and resume-or-fresh start.
import assert from 'node:assert/strict';
import test from 'node:test';

import { startAgentProcess, wireAgentEvents } from '../dist-electron/agent-runtime/agent-process.js';
import { WriterFence } from '../dist-electron/agent-runtime/writer-fence.js';

const fence = () => new WriterFence({ exitConfirmMs: 50, unconfirmedError: () => new Error('unconfirmed') });
const runtime = () => {
  const driver = { closes: 0, processExited: false };
  driver.exitConfirmed = new Promise((resolve) => { driver.exit = () => { driver.processExited = true; resolve(); }; });
  driver.close = async () => { driver.closes += 1; driver.exit(); };
  return { driver, turnKey: null, activeTurnId: null, stopping: false };
};

test('startAgentProcess rejoins a stored conversation, else stops that process and opens a fresh one', async () => {
  const launched = [];
  const stopped = [];
  const plan = (failResume) => ({
    resumeId: 'thread-1',
    launch: (resume) => { const rt = { ...runtime(), resume }; launched.push(rt); return rt; },
    open: async (rt, resume) => { if (resume && failResume) throw new Error('gone'); return resume ?? 'thread-2'; },
    stop: async (rt) => { stopped.push(rt.resume); },
    mayRetry: () => true,
  });
  const ok = await startAgentProcess(plan(false));
  assert.deepEqual([ok.resumed, ok.sessionId, ok.resumeError], [true, 'thread-1', null]);
  const fallback = await startAgentProcess(plan(true));
  assert.deepEqual([fallback.resumed, fallback.sessionId, fallback.resumeError], [false, 'thread-2', 'gone']);
  assert.deepEqual(stopped, ['thread-1'], 'the resuming process is stopped before a fresh one starts');
  assert.equal(launched.at(-1).resume, null);
  await assert.rejects(startAgentProcess({ ...plan(true), mayRetry: () => false }), /gone/, 'no fresh start once retrying is refused');
  const failedOpen = [];
  await assert.rejects(startAgentProcess({ ...plan(false), resumeId: null, open: async () => { throw new Error('boom'); }, stop: async (rt) => { failedOpen.push(rt); } }), /boom/);
  assert.equal(failedOpen.length, 1, 'a process whose open fails is stopped');
});

test('wireAgentEvents only lets the live, current runtime change the agent', async () => {
  const f = fence();
  let rt = null;
  const seen = [];
  const events = wireAgentEvents(f, 'a', () => rt, {
    boundary: () => 'refused',
    onTimeline: (_rt, turnKey, event) => seen.push(['timeline', turnKey, event.type]),
    onTurnCompleted: (_rt, turnKey) => seen.push(['completed', turnKey]),
    onRequest: async () => ({ decision: 'accept' }),
    onLost: (_rt, reason) => seen.push(['lost', reason]),
  });
  rt = runtime();
  f.register('a', rt);
  rt.turnKey = 'k1';
  assert.equal(events.hardBoundaryChecker({ toolName: 'x' }), 'refused');
  events.onTimeline('other', { type: 'notice', level: 'info', text: 'x' });
  events.onTimeline('k1', { type: 'turn_started', turnId: 't1' });
  assert.equal(rt.activeTurnId, 't1');
  assert.deepEqual((await events.onRequest('k1', { kind: 'approval' })).decision, 'accept');
  events.onExit('stdout closed');
  events.onExit('again');
  assert.equal(f.has('a'), true, 'a lost transport keeps the writer slot');
  assert.deepEqual((await events.onRequest('k1', { kind: 'approval' })).decision, 'decline', 'a stopping runtime asks nobody');
  events.onTimeline('k1', { type: 'notice', level: 'info', text: 'late' });
  events.onTurnCompleted('k1', { turnId: 't1', stopReason: 'completed' });
  assert.deepEqual(seen, [['timeline', 'k1', 'turn_started'], ['lost', 'stdout closed'], ['completed', 'k1']]);
});

test('onResumeFailed records the resume failure before the fresh start, even when that start fails too', async () => {
  const order = [];
  await assert.rejects(startAgentProcess({
    resumeId: 'thread-1',
    launch: (resume) => { order.push(`launch:${resume ?? 'fresh'}`); return runtime(); },
    open: async (_rt, resume) => { throw new Error(resume ? 'resume gone' : 'fresh failed'); },
    stop: async () => { order.push('stop'); },
    mayRetry: () => true,
    onResumeFailed: (reason) => order.push(`resume-failed:${reason}`),
  }), /fresh failed/);
  assert.deepEqual(order, ['launch:thread-1', 'stop', 'resume-failed:resume gone', 'launch:fresh', 'stop']);
});
