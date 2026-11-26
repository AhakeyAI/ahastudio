import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixtureAvailable, hubRoot, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';

const ready = device => until(() => device.call('getStatus'), result => result.connected);
const send = (device, action, payload, id) => id === undefined
  ? device.call('send', action, payload) : device.call('send', action, payload, id);
const currentTask = (device, id, status) => until(async () =>
  (await device.call('getSnapshot'))?.entities.task.find(task => task.id === id),
task => task?.status === status);
async function disk(devicePath) {
  const state = JSON.parse(await readFile(join(devicePath, 'collaboration', 'connection.json'), 'utf8'));
  return Object.values(state.devices)[0];
}

async function setup(t, { hubRevision } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aha-outbox-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const aPath = join(root, 'A');
  const bPath = join(root, 'B');
  await Promise.all([mkdir(aPath), mkdir(bPath)]);
  let sourceRoot;
  if (hubRevision) {
    const archive = join(root, 'old-hub.tar');
    sourceRoot = await mkdtemp(join(tmpdir(), 'aha-outbox-hub-source-'));
    try {
      execFileSync('git', ['-C', hubRoot, 'archive', '--output', archive, hubRevision, 'contracts', 'services/remote']);
      execFileSync('tar.exe', ['-xf', archive, '-C', sourceRoot]);
    } catch (error) {
      await rm(sourceRoot, { recursive: true, force: true });
      throw error;
    }
  }
  let hub;
  try {
    hub = await startHub(t, { sourceRoot });
  } finally {
    if (sourceRoot) t.after(() => rm(sourceRoot, { recursive: true, force: true }));
  }
  const a = await startDevice(t, aPath);
  const b = await startDevice(t, bPath);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [aStatus, bStatus] = await Promise.all([ready(a), ready(b)]);
  const row = (await b.call('getSnapshot')).entities.device.find(d => d.id === bStatus.deviceId);
  const agent = { agentId: 'fixture', backendId: 'fixture', available: true, executionModes: ['worker'] };
  await send(b, 'device.update', { expectedRevision: row.revision, config: {
    name: 'B', platform: 'windows', acceptingTasks: true, maxConcurrency: 1, agents: [agent],
  } });
  const { value: project } = await send(a, 'project.create', { config: {
    name: 'Fixture', repository: { provider: 'github', canonicalUrl: 'https://github.com/fixture/outbox' },
  } });
  await send(b, 'binding.report', {
    schemaVersion: 1, projectId: project.id, deviceId: bStatus.deviceId, state: 'ready', bindingRevision: 1,
  });
  const payload = { task: 'Run the fixture', taskTitle: 'Fixture', role: 'tester', model: null, effort: null,
    targetDeviceId: bStatus.deviceId, agentId: 'fixture', projectId: project.id, taskVersion: 1, baseCommit: 'a'.repeat(40) };
  return { a, b, aPath, bPath, aStatus, hub, payload };
}

test('unsupported dispatch input status is discarded without blocking the outbox against the old Hub', {
  skip: !fixtureAvailable, timeout: 75_000,
}, async t => {
  const { a, b, bPath, payload } = await setup(t, { hubRevision: '05c1010' });
  const { value: task } = await send(a, 'dispatch.create', payload);
  const base = { taskId: task.id, attemptId: task.attemptId };
  await send(b, 'task.receipt', { ...base, bindingRevision: 1 });
  const running = { ...base, status: 'running', remoteDispatchId: 'ctx_fixture' };
  await send(b, 'task.event', running);
  const unsupported = { ...running, dispatchInputPrompt: 'Worker needs approval' };
  const liveRequest = randomUUID();
  await assert.rejects(send(b, 'task.event', unsupported, liveRequest), { status: 400 });
  assert.ok(!(await disk(bPath)).outbox.some(entry => entry.command.requestId === liveRequest));
  await b.call('blockRequests', true);
  await until(() => b.call('getStatus'), state => !state.connected);
  const inputRequest = randomUUID();
  const snapshotRequest = randomUUID();
  assert.deepEqual(await send(b, 'task.event', unsupported, inputRequest), { status: 'queued' });
  assert.deepEqual(await send(b, 'task.event', {
    ...base, status: 'snapshot-ready', snapshotOid: 'c'.repeat(40),
    baseCommit: payload.baseCommit, branch: 'aha/remote/fixture/cccccccccccc',
  }, snapshotRequest), { status: 'queued' });
  assert.deepEqual((await disk(bPath)).outbox.map(entry => entry.command.requestId), [inputRequest, snapshotRequest]);
  const attempted = await b.call('posts', 'task.event');
  await b.call('blockRequests', false);
  await currentTask(a, task.id, 'snapshot-ready');
  await until(() => disk(bPath), state => state.outbox.length === 0);
  assert.equal(await b.call('posts', 'task.event'), attempted + 2);
});

test('durable outbox resolves exact receipts, defers an offline origin and drops obsolete attempts', {
  skip: !fixtureAvailable, timeout: 75_000,
}, async t => {
  const { a, b, bPath, aStatus, hub, payload } = await setup(t);
  const { value: task } = await send(a, 'dispatch.create', payload);
  const base = { taskId: task.id, attemptId: task.attemptId };
  const receipt = { ...base, bindingRevision: 1 };
  const receiptId = `r:${task.id}:${task.attemptId}`;
  await b.call('dropResponse', 'task.receipt');
  assert.deepEqual(await send(b, 'task.receipt', receipt, receiptId), { status: 'queued' });
  await until(() => disk(bPath), state => state.outbox.length === 0);
  assert.equal(await b.call('posts', 'task.receipt'), 1);
  const proof = await b.call('lookupReceipt', { protocol: 2, action: 'task.receipt', requestId: receiptId, payload: receipt });
  assert.equal(proof.attemptId, task.attemptId);
  await send(a, 'task.control', { ...base, operation: 'stop' });
  await send(b, 'task.event', { ...base, status: 'stopped', exitConfirmed: true });
  const continued = (await send(a, 'task.control', { ...base, operation: 'continue' })).value;
  const oldId = randomUUID();
  await assert.rejects(send(b, 'task.event', { ...base, status: 'stopped', exitConfirmed: true }, oldId),
    { code: 'OBSOLETE_ATTEMPT' });
  assert.ok(!(await disk(bPath)).outbox.some(entry => entry.command.requestId === oldId));

  await a.call('disconnect');
  await until(async () => (await b.call('getSnapshot'))?.entities.device.find(row => row.id === aStatus.deviceId),
    device => device?.online === false);
  const next = { taskId: task.id, attemptId: continued.attemptId, bindingRevision: 1 };
  const nextId = `r:${task.id}:${continued.attemptId}`;
  assert.deepEqual(await send(b, 'task.receipt', next, nextId), { status: 'queued' });
  const outbox = (await disk(bPath)).outbox;
  assert.equal(outbox[0].command.requestId, nextId);
  await assert.rejects(send(b, 'task.receipt', { ...next, bindingRevision: 2 }, nextId),
    { code: 'REQUEST_ID_CONTENT_CONFLICT' });
  await a.call('connect', hub.account);
  await ready(a);
  await currentTask(b, task.id, 'received');
  await until(() => disk(bPath), state => state.outbox.length === 0);
  assert.equal((await b.call('lookupReceipt', { protocol: 2, action: 'task.receipt', requestId: nextId, payload: next })).attemptId,
    continued.attemptId);
});

test('offline results survive App restart, Hub replay resumes from disk and failed creates are never queued', {
  skip: !fixtureAvailable, timeout: 85_000,
}, async t => {
  const { a, b, aPath, bPath, hub, payload } = await setup(t);
  const task = (await send(a, 'dispatch.create', payload)).value;
  const base = { taskId: task.id, attemptId: task.attemptId };
  await send(b, 'task.receipt', { ...base, bindingRevision: 1 });
  await currentTask(a, task.id, 'received');
  await a.call('blockRequests', true);
  await until(() => a.call('getStatus'), state => !state.connected);
  const recordedCursor = (await disk(aPath)).snapshot.cursor;
  const createPosts = await a.call('posts', 'dispatch.create');
  const timedOutRequest = randomUUID();
  assert.deepEqual(await send(a, 'dispatch.create', payload, timedOutRequest),
    { status: 'pending-check', requestId: timedOutRequest });
  const pending = (await disk(aPath)).outbox;
  assert.equal(pending.length, 1);
  assert.equal(pending[0].command.action, 'dispatch.cancel');
  assert.equal(pending[0].command.payload.requestId, timedOutRequest);
  assert.equal(await a.call('posts', 'dispatch.create'), createPosts);
  await a.close();
  await b.call('blockRequests', true);
  await until(() => b.call('getStatus'), state => !state.connected);
  const eventId = randomUUID();
  const report = { ...base, status: 'snapshot-ready', snapshotOid: 'c'.repeat(40),
    baseCommit: payload.baseCommit, branch: 'aha/remote/fixture/cccccccccccc' };
  assert.deepEqual(await send(b, 'task.event', report, eventId), { status: 'queued' });
  assert.equal((await disk(bPath)).outbox[0].command.requestId, eventId);
  await b.close();
  const bRestarted = await startDevice(t, bPath);
  await bRestarted.call('dropResponse', 'task.event');
  await bRestarted.call('connect', hub.account);
  await ready(bRestarted);
  await currentTask(bRestarted, task.id, 'snapshot-ready');
  await until(() => disk(bPath), state => state.outbox.length === 0);
  assert.equal(await bRestarted.call('posts', 'task.event'), 1);
  await hub.restart();
  const aRestarted = await startDevice(t, aPath);
  await aRestarted.call('connect', hub.account);
  await ready(aRestarted);
  const projected = await currentTask(aRestarted, task.id, 'snapshot-ready');
  assert.equal(projected.snapshots.length, 1);
  const snapshot = await aRestarted.call('getSnapshot');
  assert.equal(snapshot.entities.task.filter(row => row.id === task.id).length, 1);
  assert.equal(snapshot.entities.message.filter(row => row.taskId === task.id && row.text.includes('成果可获取')).length, 1);
  const reads = await aRestarted.call('eventCursors');
  assert.ok(reads.includes(recordedCursor));
  await until(() => aRestarted.call('getDispatchCancellation', timedOutRequest), item => item?.status === 'cancelled');
  assert.equal((await disk(aPath)).outbox.length, 0);
  assert.equal(await aRestarted.call('posts', 'dispatch.create'), 0);
  await assert.rejects(send(aRestarted, 'dispatch.create', payload, timedOutRequest), { code: 'REQUEST_CANCELLED' });
});

test('a committed offer with delayed response is cancelled before A reports failure', {
  skip: !fixtureAvailable, timeout: 65_000,
}, async t => {
  const { a, b, payload, aPath } = await setup(t);
  const requestId = randomUUID();
  await a.call('delayDispatch', true);
  const outcome = assert.rejects(send(a, 'dispatch.create', payload, requestId), { code: 'REQUEST_CANCELLED' });
  const offer = await until(async () =>
    (await b.call('getSnapshot'))?.entities.task.find(task => task.requestId === requestId), task => task?.status === 'offered');
  assert.equal(offer.stopRequested, false);
  await outcome;
  await assert.rejects(send(b, 'task.receipt', {
    taskId: offer.id, attemptId: offer.attemptId, bindingRevision: 1,
  }), { code: 'TASK_STOP_REQUESTED' });
  const disposition = (await disk(aPath)).dispatchCancellations[requestId];
  assert.equal(disposition.task.id, offer.id);
  assert.equal(disposition.task.stopRequested, true);
  assert.equal(await a.call('posts', 'dispatch.create'), 1);
});
