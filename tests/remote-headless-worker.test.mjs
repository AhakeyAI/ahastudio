import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { ipcMain } from 'electron';
import { registerRemoteTerminalIpc } from '../dist-electron/ipc/collaboration.js';

test('worker-view serves the cached timeline for released and offered tasks without syncing', async t => {
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers.set(channel, handler));
  const task = { id: 'task', status: 'released', transport: 'peer', attemptId: 'attempt',
    sourceDeviceId: 'local', targetDeviceId: 'peer' };
  const timeline = { turns: [{ items: [{ kind: 'message', text: 'Cached result' }] }] };
  const syncs = [];
  const controls = [];
  registerRemoteTerminalIpc({
    getTask: () => task,
    getPeerWorkerRuntime: () => ({ timeline, sequence: 9 }),
    getPeerPath: () => 'hub-ws-relay',
    getStatus: () => ({ deviceId: 'local', generation: 1 }),
    getWebRtcTransportDetail: () => undefined,
    send: async (...args) => { controls.push(args); },
    sendPeerWorkerRuntime: async (...args) => {
      syncs.push(args);
      if (task.status !== 'running') throw new Error('Task cannot sync');
    },
  }, () => 1, () => ({ hubTaskId: task.id, attemptId: task.attemptId, targetDeviceId: task.targetDeviceId }));
  const frame = {};
  const event = { sender: { id: 1, mainFrame: frame }, senderFrame: frame };
  const view = () => handlers.get('collaboration:worker-view')(event,
    { dispatchId: 'dispatch', synchronize: true });
  for (const status of ['released', 'offered']) {
    task.status = status;
    assert.deepEqual((await view()).timeline, timeline);
  }
  assert.deepEqual(syncs, []);
  task.status = 'running';
  assert.deepEqual((await view()).timeline, timeline);
  assert.deepEqual(syncs, [['task', 'attempt', 'worker.timeline.sync', { format: 'sync', afterSeq: 9 }]]);
  task.status = 'snapshot-ready';
  const supplement = handlers.get('collaboration:remote-worker-control');
  const input = { dispatchId: task.id, operation: 'supplement', text: 'first\nsecond' };
  await supplement(event, input);
  assert.deepEqual(controls, [['task.control', { taskId: task.id, attemptId: task.attemptId,
    operation: 'supplement', text: 'first\nsecond', controlEpoch: 0 }]]);
  assert.equal((await supplement({ ...event, senderFrame: {} }, input)).ok, false);
});

test('device metrics watch is bound to the live attempt and the current main renderer', async t => {
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers.set(channel, handler));
  const task = { id: 'task', status: 'running', attemptId: 'attempt', sourceDeviceId: 'local', targetDeviceId: 'peer' };
  const watched = [];
  let current = 1;
  let visible = true;
  let minimized = false;
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized,
  });
  registerRemoteTerminalIpc({
    getTask: () => task,
    getStatus: () => ({ deviceId: 'local' }),
    getDeviceMetricsName: () => 'Second Device',
    deviceMetrics: { watch: target => watched.push(target) },
  }, () => current, () => ({ hubTaskId: task.id, attemptId: 'attempt', targetDeviceId: 'peer' }), () => owner);
  const first = Object.assign(new EventEmitter(), { id: 1, mainFrame: {} });
  const second = Object.assign(new EventEmitter(), { id: 2, mainFrame: {} });
  const watch = (sender, frame = sender.mainFrame) => handlers.get('collaboration:device-metrics-watch')(
    { sender, senderFrame: frame }, { dispatchId: 'dispatch', detailActive: true });
  assert.equal((await watch(first, {})).ok, false);
  const lookup = handlers.get('collaboration:remote-device-name');
  task.status = 'released';
  assert.equal(await lookup({ sender: first, senderFrame: first.mainFrame }, { dispatchId: 'dispatch' }), 'Second Device');
  assert.equal(watched.length, 0);
  task.status = 'running';
  await watch(first);
  assert.deepEqual(watched.at(-1), { peer: 'peer', taskId: 'task', detailActive: true });
  visible = false;
  owner.emit('hide');
  assert.equal(watched.at(-1), undefined);
  visible = true;
  owner.emit('show');
  assert.equal(watched.at(-1).taskId, 'task');
  minimized = true;
  owner.emit('minimize');
  assert.equal(watched.at(-1), undefined);
  minimized = false;
  owner.emit('restore');
  assert.equal(watched.at(-1).taskId, 'task');
  task.status = 'snapshot-ready';
  await watch(first);
  assert.equal(watched.at(-1).taskId, 'task');
  current = 2;
  await watch(second);
  first.emit('destroyed');
  assert.equal(watched.at(-1).taskId, 'task');
  second.emit('render-process-gone');
  assert.equal(watched.at(-1), undefined);
  task.attemptId = 'different';
  await watch(second);
  assert.equal(watched.at(-1), undefined);
});

