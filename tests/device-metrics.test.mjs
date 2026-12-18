import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { DeviceMetricsTransport } from '../dist-electron/collaboration/device-metrics-transport.js';

const snapshot = { cpuPct: 5, cpuThreads: 8, memPct: 30, memUsedBytes: 30, memTotalBytes: 100 };
const subscribe = { kind: 'device.metrics.subscribe', leaseId: 'lease', detailActive: false };

function setup(t) {
  let time = 0;
  let online = true;
  let route = 'direct';
  const frames = [];
  let failDirect = false;
  const sample = t.mock.fn(async () => ({ ...snapshot, timestamp: time, appProcesses: [] }));
  const taskMetrics = t.mock.fn(async () => ({ cpuPct: 1, memoryBytes: 2 }));
  const transport = new DeviceMetricsTransport({
    online: () => online, route: () => route,
    async send(peer, route, frame) {
      if (failDirect && route === 'direct' && frame.kind === 'device.metrics.snapshot') throw new Error('link lost');
      frames.push({ peer, route, frame });
    },
    taskMetrics,
  }, { sample, resetCpu() {} }, () => time);
  t.after(() => transport.reset());
  return { transport, frames, sample, taskMetrics,
    async at(at) { time = at; transport.tick(); await flush(); },
    setRoute(value) { route = value; },
    setOnline(value) { online = value; },
    failDirect() { failDirect = true; },
  };
}

test('one watch per device, same lease for another tab, and collapsing keeps relay', async t => {
  const f = setup(t);
  f.transport.watch({ peer: 'B', detailActive: false, taskId: 'task-1' });
  const first = f.frames.at(-1);
  assert.equal(first.route, 'direct');
  assert.equal(first.frame.taskId, undefined);
  f.transport.watch({ peer: 'B', detailActive: true, taskId: 'task-2' });
  assert.equal(f.frames.at(-1).frame.leaseId, first.frame.leaseId);
  assert.equal(f.frames.at(-1).frame.taskId, 'task-2');
  await f.at(9_999);
  assert.equal(f.frames.length, 2);
  await f.at(10_000);
  assert.equal(f.frames.at(-1).frame.leaseId, first.frame.leaseId);
  f.setRoute('relay');
  await f.at(10_001);
  const fallback = f.frames.at(-1);
  assert.equal(fallback.route, 'relay');
  assert.notEqual(fallback.frame.leaseId, first.frame.leaseId);
  f.transport.receive('B', 'direct', { kind: 'device.metrics.snapshot', leaseId: first.frame.leaseId, snapshot });
  assert.equal(f.transport.latest('B'), undefined);
  f.transport.receive('B', 'relay', { kind: 'device.metrics.snapshot', leaseId: fallback.frame.leaseId, snapshot });
  assert.deepEqual(f.transport.latest('B').snapshot, snapshot);
  f.transport.watch({ peer: 'B', detailActive: false, taskId: 'task-2' });
  assert.equal(f.frames.at(-1).frame.kind, 'device.metrics.subscribe');
  assert.equal(f.frames.at(-1).frame.leaseId, fallback.frame.leaseId);
  assert.equal(f.frames.at(-1).frame.detailActive, false);
  await f.at(20_001);
  assert.equal(f.frames.at(-1).frame.kind, 'device.metrics.subscribe');
  f.setRoute('direct');
  await f.at(20_001);
  assert.equal(f.frames.at(-1).route, 'direct');
  f.transport.watch();
  assert.equal(f.frames.at(-1).frame.kind, 'device.metrics.unsubscribe');
});

test('publisher uses 2s direct and 5s relay cadence and stops when a lease expires', async t => {
  const f = setup(t);
  f.transport.receive('A', 'direct', subscribe);
  await f.at(1_999);
  assert.equal(f.frames.length, 1);
  await f.at(2_000);
  assert.equal(f.frames.length, 2);
  assert.equal(f.taskMetrics.mock.callCount(), 0);
  f.transport.receive('A', 'relay', { ...subscribe, leaseId: 'relay' });
  await f.at(2_001);
  assert.equal(f.frames.at(-1).route, 'relay');
  assert.equal(f.frames.at(-1).frame.snapshot.task, undefined);
  assert.equal(f.taskMetrics.mock.callCount(), 0);
  await f.at(6_999);
  assert.equal(f.frames.length, 3);
  await f.at(7_000);
  assert.equal(f.frames.length, 4);
  await f.at(17_000);
  assert.equal(f.frames.length, 4);
  f.setOnline(false);
  f.transport.receive('A', 'relay', subscribe);
  assert.equal(f.sample.mock.callCount(), 4);
});

test('late process snapshots cannot follow the tab and a renewed lease resamples immediately', async t => {
  const f = setup(t);
  f.transport.watch({ peer: 'B', detailActive: true, taskId: 'old' });
  const { leaseId } = f.frames[0].frame;
  f.transport.watch({ peer: 'B', detailActive: true, taskId: 'new' });
  const feed = taskId => f.transport.receive('B', 'direct', {
    kind: 'device.metrics.snapshot', leaseId, snapshot: { ...snapshot, task: { taskId, cpuPct: 1, memoryBytes: 2 } },
  });
  feed('old');
  assert.deepEqual(f.transport.latest('B').snapshot, snapshot);
  feed('new');
  assert.equal(f.transport.latest('B').snapshot.task.taskId, 'new');
  f.transport.watch({ peer: 'B', detailActive: false, taskId: 'new' });
  feed('new');
  assert.deepEqual(f.transport.latest('B').snapshot, snapshot);

  f.transport.receive('A', 'relay', subscribe);
  await f.at(1);
  f.transport.receive('A', 'relay', { ...subscribe, detailActive: true, taskId: 'old' });
  await f.at(2);
  assert.equal(f.frames.at(-1).frame.snapshot.task.taskId, 'old');
  f.transport.receive('A', 'relay', { ...subscribe, detailActive: true, taskId: 'new' });
  await f.at(3);
  assert.equal(f.frames.at(-1).frame.snapshot.task.taskId, 'new');
});

test('a failed direct send drops its lease and a fresh relay watch works immediately', async t => {
  const f = setup(t);
  f.failDirect();
  f.transport.receive('A', 'direct', subscribe);
  await f.at(1);
  await f.at(2_000);
  assert.equal(f.sample.mock.callCount(), 1);
  f.transport.receive('A', 'relay', { ...subscribe, leaseId: 'relay' });
  await f.at(2_001);
  assert.equal(f.frames.at(-1).frame.leaseId, 'relay');
  assert.equal(f.frames.at(-1).route, 'relay');
});
