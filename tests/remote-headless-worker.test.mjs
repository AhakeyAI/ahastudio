import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { ipcMain, dialog } from 'electron';
import { registerRemoteTerminalIpc } from '../dist-electron/ipc/collaboration.js';

test('worker-view serves the cached timeline for released and offered tasks without syncing', async t => {
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers.set(channel, handler));
  const task = { id: 'task', status: 'released', agentId: 'codex', transport: 'peer', attemptId: 'attempt',
    sourceDeviceId: 'local', targetDeviceId: 'peer', projectId: 'fixture-project' };
  const timeline = { turns: [{ items: [{ kind: 'message', text: 'Cached result' }] }] };
  const runtime = { timeline, sequence: 9 };
  const syncs = [];
  const controls = [];
  let connected = true;
  let authorized = true;
  let isolated = false;
  registerRemoteTerminalIpc({
    supportsWorkstreamWorker: () => isolated,
    getTask: id => id === task.id ? task : undefined,
    getPeerWorkerRuntime: () => runtime,
    getPeerPath: () => 'hub-ws-relay',
    getStatus: () => ({ deviceId: 'local', generation: 1, connected }),
    configuration: { getProjectGrant: () => ({ authorized }) },
    getWebRtcTransportDetail: () => undefined,
    send: async (...args) => { controls.push(args); },
    sendPeerWorkerRuntime: async (...args) => {
      syncs.push(args);
      if (!['running', 'snapshot-ready'].includes(task.status)) throw new Error('Task cannot sync');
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
  runtime.timeline = undefined;
  await view();
  assert.equal(syncs.at(-1)[3].afterSeq, 0);
  runtime.timeline = timeline;
  runtime.sequence = -1;
  await view();
  assert.equal(syncs.at(-1)[3].afterSeq, 0);
  task.status = 'snapshot-ready';
  const supplement = handlers.get('collaboration:remote-worker-control');
  const input = { dispatchId: task.id, attemptId: task.attemptId, operation: 'supplement', text: 'first\nsecond' };
  assert.equal((await supplement(event, input)).ok, false);
  assert.deepEqual(controls, []);
  isolated = true;
  await supplement(event, input);
  assert.deepEqual(controls, [['task.control', { taskId: task.id, attemptId: task.attemptId,
    operation: 'supplement', text: 'first\nsecond', controlEpoch: 0 }, undefined]]);
  assert.equal((await supplement({ ...event, senderFrame: {} }, input)).ok, false);
  connected = false;
  assert.equal((await view()).ok, false);
  connected = true;
  assert.deepEqual((await view()).timeline, timeline);
  authorized = false;
  assert.equal((await view()).ok, false);
  assert.equal((await supplement(event, input)).ok, false);
  isolated = false;
  task.receivedAt = 1;
  for (const bad of [{ dispatchId: 'other' }, { attemptId: 'stale' }, { operation: 'release' }]) {
    assert.equal((await supplement(event, { dispatchId: task.id, attemptId: task.attemptId, operation: 'stop', ...bad })).ok, false);
  }
  task.sourceDeviceId = 'other-device';
  assert.equal((await supplement(event, { dispatchId: task.id, attemptId: task.attemptId, operation: 'stop' })).ok, false);
  task.sourceDeviceId = 'local';
  assert.equal((await supplement(event, { dispatchId: task.id, attemptId: task.attemptId, operation: 'stop' })).ok, true);
  task.status = 'stop-unconfirmed';
  assert.equal((await supplement(event, { dispatchId: task.id, attemptId: task.attemptId, operation: 'release' })).ok, false);
  task.status = 'stopped';
  task.exitConfirmed = true;
  assert.equal((await supplement(event, { dispatchId: task.id, attemptId: task.attemptId, operation: 'release' })).ok, true);
  assert.deepEqual(controls.map(([, payload]) => payload.operation), ['supplement', 'stop', 'release']);
});

test('review cleanup is confirmed once across the main and settings windows, and rechecks the sender', async t => {
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers.set(channel, handler));
  const consent = Promise.withResolvers();
  const prompted = Promise.withResolvers();
  t.mock.method(dialog, 'showMessageBox', async () => { prompted.resolve(); return consent.promise; });
  const cleanReviews = t.mock.fn(async () => ({ removed: 1, kept: 2 }));
  let settings = 2;
  registerRemoteTerminalIpc({}, () => 1, () => {}, undefined, undefined, undefined, { cleanReviews }, () => settings);
  const invoke = handlers.get('collaboration:clean-reviews');
  const input = { dispatchId: 'task', attemptId: 'attempt', oid: 'a'.repeat(40) };
  const frame = {};
  const event = id => ({ sender: { id, mainFrame: frame }, senderFrame: frame });
  assert.equal((await invoke(event(3), input)).ok, false);
  assert.equal((await invoke({ ...event(2), senderFrame: {} }, input)).ok, false);
  const pending = invoke(event(2), input);
  await prompted.promise;
  assert.equal((await invoke(event(1), input)).ok, false);
  settings = 4;
  consent.resolve({ response: 1 });
  await pending;
  assert.equal(cleanReviews.mock.callCount(), 0);
  for (const id of [1, settings]) {
    assert.deepEqual(await invoke(event(id), input), { removed: 1, kept: 2 });
    assert.deepEqual(cleanReviews.mock.calls.at(-1).arguments, [input.dispatchId, input.attemptId, input.oid]);
  }
});

test('device metrics watch is bound to the live attempt and the current main renderer', async t => {
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, handler) => handlers.set(channel, handler));
  const task = { id: 'task', status: 'running', attemptId: 'attempt', sourceDeviceId: 'local', targetDeviceId: 'peer' };
  const watched = [];
  let current = 1;
  let visible = true;
  let minimized = false;
  let connected = true;
  let authorized = true;
  const listeners = new Set();
  const notify = () => { for (const listener of listeners) listener(); };
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, isVisible: () => visible, isMinimized: () => minimized,
  });
  registerRemoteTerminalIpc({
    getTask: () => task,
    getStatus: () => ({ deviceId: 'local', connected }),
    configuration: { getProjectGrant: () => ({ authorized }) },
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
    getDeviceMetricsName: () => 'Second Device',
    deviceMetrics: { watch: target => watched.push(target), latest: () => ({ receivedAt: 1 }) },
  }, () => current, () => ({ hubTaskId: task.id, attemptId: 'attempt', targetDeviceId: 'peer' }), () => owner);
  const first = Object.assign(new EventEmitter(), { id: 1, mainFrame: {} });
  const second = Object.assign(new EventEmitter(), { id: 2, mainFrame: {} });
  const watch = (sender, frame = sender.mainFrame) => handlers.get('collaboration:device-metrics-watch')(
    { sender, senderFrame: frame }, { dispatchId: 'dispatch', attemptId: 'attempt', detailActive: true });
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
  const latest = sender => handlers.get('collaboration:device-metrics-latest')(
    { sender, senderFrame: sender.mainFrame }, { deviceId: 'peer' });
  assert.deepEqual(await latest(first), { receivedAt: 1 });
  connected = false;
  notify();
  assert.equal(watched.at(-1), undefined);
  assert.equal(listeners.size, 0);
  assert.equal(await latest(first), undefined);
  connected = true;
  await watch(first);
  assert.equal(watched.at(-1).taskId, 'task');
  authorized = false;
  notify();
  assert.equal(watched.at(-1), undefined);
  assert.equal(listeners.size, 0);
  assert.equal(await latest(first), undefined);
  authorized = true;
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
