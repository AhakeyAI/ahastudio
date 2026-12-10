import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';
import { createDispatchRepositories } from './fixtures/collaboration-git.mjs';

test('dual Electron delivers live folded device metrics directly and after a Hub failover', {
  skip: !fixtureAvailable, timeout: 90_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aha-workstream-collaboration-'));
  let a;
  let b;
  t.after(async () => {
    await Promise.allSettled([a?.close(), b?.close()]);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const hub = await startHub(t);
  await mkdir(join(dir, 'A'));
  await mkdir(join(dir, 'B'));
  a = await startDevice(t, join(dir, 'A'));
  b = await startDevice(t, join(dir, 'B'));
  await a.call('connect', hub.account, hub.token);
  await b.call('connect', hub.account, hub.token);
  const aStatus = await until(() => a.call('getStatus'), status => status.connected);
  const bStatus = await until(() => b.call('getStatus'), status => status.connected);
  await Promise.all([
    until(() => a.call('webrtcPath', bStatus.deviceId), path => /-direct$/.test(path)),
    until(() => b.call('webrtcPath', aStatus.deviceId), path => /-direct$/.test(path)),
  ]);
  await a.call('watch', { peer: bStatus.deviceId, detailActive: false });
  const direct = await until(() => a.call('latest', bStatus.deviceId));
  const nextDirect = await until(() => a.call('latest', bStatus.deviceId), sample => sample?.receivedAt > direct.receivedAt);
  assert.ok(nextDirect.receivedAt - direct.receivedAt >= 1700);
  assert.equal(await a.call('metricsRequests'), 0);
  assert.equal(await b.call('metricsRequests'), 0);
  await Promise.all([a.call('breakBridge'), b.call('breakBridge')]);
  await until(() => a.call('webrtcPath', bStatus.deviceId), path => path === 'hub-ws-relay');
  const relay = await until(() => a.call('latest', bStatus.deviceId), sample => sample?.receivedAt > nextDirect.receivedAt);
  const nextRelay = await until(() => a.call('latest', bStatus.deviceId), sample => sample?.receivedAt > relay.receivedAt);
  assert.ok(nextRelay.receivedAt - relay.receivedAt >= 4500);
  assert.equal(nextRelay.snapshot.task, undefined);
  assert.ok(await b.call('metricsRequests') >= 2);
});

test('dual Electron starts a Workstream-compatible worker on a new local repository and imports a review worktree', {
  skip: !fixtureAvailable, timeout: 100_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aha-workstream-remote-'));
  const profileA = join(dir, 'A');
  const profileB = join(dir, 'B');
  const repo = join(dir, 'project');
  let a;
  let b;
  t.after(async () => {
    await Promise.allSettled([a?.close(), b?.close()]);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const hub = await startHub(t);
  await Promise.all([mkdir(profileA), mkdir(profileB), mkdir(repo)]);
  a = await startDevice(t, profileA);
  b = await startDevice(t, profileB);
  await a.call('connect', hub.account, hub.token);
  await b.call('connect', hub.account, hub.token);
  await b.call('configureDevice', true);
  const { deviceId } = await until(() => b.call('getStatus'), status => status.connected);
  await until(() => a.call('supportsWorker', deviceId));
  await until(() => a.call('webrtcPath', deviceId), path => /-direct$/.test(path));
  const directBefore = await a.call('relayCounts');
  const taskId = await a.call('dispatch', {
    memberId: 'fixture-worker', deviceId, cwd: repo, cli: 'codex', name: 'fixture-worker',
    brief: 'First turn', model: null, effort: null,
    permission: { permissionMode: 'accept-edits', readOnly: false },
  });
  const first = await until(() => a.call('task', taskId), task => task?.status === 'snapshot-ready');
  assert.deepEqual(await a.call('relayCounts'), directBefore);
  await Promise.all([a.call('breakBridge'), b.call('breakBridge')]);
  await until(() => a.call('webrtcPath', deviceId), path => path === 'hub-ws-relay');
  await a.call('supplement', taskId, 'Second turn\nSecond line');
  const approval = await until(() => a.call('runtime', taskId), state => state?.approvals.length === 1);
  const approvalId = approval.approvals[0].approvalId;
  await until(() => a.call('timeline', taskId), timeline =>
    timeline?.turns.some(turn => turn.items.some(item => item.kind === 'approval' && item.approvalId === approvalId)));
  await a.call('reply', taskId, first.attemptId, { kind: 'approval', id: approvalId, allow: true });
  const question = await until(() => a.call('runtime', taskId), state => state?.questions.length === 1);
  await a.call('reply', taskId, first.attemptId, { kind: 'question', id: question.questions[0].requestId, answers: { confirm: ['yes'] } });
  const next = await until(() => a.call('task', taskId), task => task?.snapshots?.length === 2);
  assert.equal(next.status, 'snapshot-ready');
  const reviews = join(profileA, 'reviews');
  const files = await until(async () => Promise.all((await readdir(reviews).catch(() => []))
    .map(name => readFile(join(reviews, name, 'remote.txt'), 'utf8').catch(() => ''))),
  contents => contents.includes('First turn\nSecond turn\nSecond line\n'));
  assert.ok(files.includes('First turn\n'));
  const relay = await a.call('relayCounts');
  assert.ok(relay.mailboxWrites > 0);
  assert.equal(relay.burnedBundles, 1);
  await a.call('stop', taskId);
  await until(() => a.call('task', taskId), task => task?.status === 'stopped' && task.exitConfirmed);
  await b.close();
  b = await startDevice(t, profileB);
  await b.call('connect', hub.account, hub.token);
  await until(() => b.call('getStatus'), status => status.connected && status.deviceId === deviceId);
  await a.call('release', taskId, first.attemptId);
  await until(() => a.call('task', taskId), task => task?.status === 'released');
});

test('a disconnected direct link uses the authorized GitHub origin route without uploading Hub chunks', {
  skip: !fixtureAvailable, timeout: 80_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aha-workstream-origin-'));
  const profileA = join(dir, 'A');
  const profileB = join(dir, 'B');
  let a;
  let b;
  t.after(async () => {
    await Promise.allSettled([a?.close(), b?.close()]);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const { aRepo, bRepo, environment } = await createDispatchRepositories(dir);
  const hub = await startHub(t);
  await Promise.all([mkdir(profileA), mkdir(profileB)]);
  a = await startDevice(t, profileA, environment);
  b = await startDevice(t, profileB, environment);
  await Promise.all([a.call('breakBridge'), b.call('breakBridge')]);
  await a.call('connect', hub.account, hub.token);
  await b.call('connect', hub.account, hub.token);
  await b.call('configureDevice', true);
  const { deviceId } = await until(() => b.call('getStatus'), status => status.connected);
  await until(() => a.call('supportsWorker', deviceId));
  const dispatch = a.call('dispatch', {
    memberId: 'origin-worker', deviceId, cwd: aRepo, cli: 'codex', name: 'origin-worker',
    brief: 'Origin snapshot', model: null, effort: null,
    permission: { permissionMode: 'accept-edits', readOnly: false },
  });
  const [project] = await until(() => b.call('projects'), rows => rows.length === 1);
  await b.call('authorize', project.id, bRepo);
  const taskId = await dispatch;
  const task = await until(() => a.call('task', taskId), row => row?.status === 'snapshot-ready');
  assert.match(task.snapshots[0].branch, /^aha\/remote\//);
  const reviews = join(profileA, 'reviews');
  await until(async () => Promise.all((await readdir(reviews).catch(() => []))
    .map(name => readFile(join(reviews, name, 'remote.txt'), 'utf8').catch(() => ''))),
  rows => rows.includes('Origin snapshot\n'));
  assert.equal(await a.call('bundleWrites'), 0);
  assert.equal(await b.call('bundleWrites'), 0);
  await a.call('release', taskId, task.attemptId);
  await until(() => a.call('task', taskId), row => row?.status === 'released');
});
