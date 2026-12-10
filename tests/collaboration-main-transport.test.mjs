import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';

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
  await until(async () => Promise.all((await readdir(reviews).catch(() => []))
    .map(name => readFile(join(reviews, name, 'remote.txt'), 'utf8').catch(() => ''))),
  contents => contents.includes('First turn\n') && contents.includes('First turn\nSecond turn\nSecond line\n'));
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
  const { aRepo, bRepo, origin, environment } = await createDispatchRepositories(dir);
  const oldMount = join(dir, 'old-authorized-clone');
  git(dir, 'clone', '-q', aRepo, oldMount);
  git(oldMount, 'remote', 'set-url', 'origin', origin);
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
  const owner = 'fixture';
  const repositoryIdentity = { provider: 'github', owner, repo: 'remote-origin',
    initialCommit: git(aRepo, 'rev-parse', 'HEAD'), objectFormat: 'sha1' };
  await a.call('createProject', { name: 'Fixture', repository: { provider: 'github', canonicalUrl: origin }, repositoryIdentity });
  const [created] = await until(() => a.call('projects'), rows => rows.length === 1);
  await a.call('authorize', created.id, oldMount);
  await a.call('pauseAfterResultFetch');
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
  await until(() => a.call('resultFetchPaused'));
  await a.call('disconnect');
  await a.call('resumeResultFetch');
  assert.equal(git(aRepo, 'for-each-ref', 'refs/heads/aha/remote-import'), '');
  await a.call('connect', hub.account, hub.token);
  const reviews = join(profileA, 'reviews');
  await until(async () => Promise.all((await readdir(reviews).catch(() => []))
    .map(name => readFile(join(reviews, name, 'remote.txt'), 'utf8').catch(() => ''))),
  rows => rows.includes('Origin snapshot\n'));
  const [row] = await a.call('outgoing');
  assert.equal(row.projectRoot, aRepo);
  assert.equal((await a.call('grant', project.id)).mount.path, oldMount);
  const refs = cwd => git(cwd, 'for-each-ref', 'refs/heads/aha/remote-import');
  assert.match(refs(aRepo), /remote-import/);
  assert.equal(refs(aRepo).split(/\r?\n/).length, 1);
  assert.equal(refs(oldMount), '');
  await a.close();
  a = await startDevice(t, profileA, environment);
  await a.call('connect', hub.account, hub.token);
  const restored = await until(() => a.call('outgoing'), rows => rows.some(item => item.taskId === taskId));
  assert.equal(restored.find(item => item.taskId === taskId).projectRoot, aRepo);
  assert.equal(await a.call('bundleWrites'), 0);
  assert.equal(await b.call('bundleWrites'), 0);
  await a.call('release', taskId, task.attemptId);
  await until(() => a.call('task', taskId), row => row?.status === 'released');
});

test('a new plain directory can dispatch and return its first snapshot over the Hub relay', {
  skip: !fixtureAvailable, timeout: 80_000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aha-workstream-cold-relay-'));
  const profileA = join(dir, 'A');
  const profileB = join(dir, 'B');
  const repo = join(dir, 'plain-project');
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
  await Promise.all([a.call('breakBridge'), b.call('breakBridge')]);
  await a.call('connect', hub.account, hub.token);
  await b.call('connect', hub.account, hub.token);
  await b.call('configureDevice', true);
  const { deviceId } = await until(() => b.call('getStatus'), status => status.connected);
  await until(() => a.call('supportsWorker', deviceId));
  const taskId = await a.call('dispatch', {
    memberId: 'cold-relay', deviceId, cwd: repo, cli: 'codex', name: 'cold-relay',
    brief: 'Cold relay', model: null, effort: null,
    permission: { permissionMode: 'accept-edits', readOnly: false },
  });
  const row = await until(() => a.call('outgoing'), rows =>
    rows.find(task => task.taskId === taskId)?.result?.status === 'imported').then(rows =>
    rows.find(task => task.taskId === taskId));
  assert.equal(row.projectRoot, repo);
  assert.equal(git(repo, 'show', row.result.branch + ':remote.txt'), 'Cold relay');
  assert.ok((await a.call('relayCounts')).burnedBundles > 0);
  assert.ok((await b.call('relayCounts')).burnedBundles > 0);
  const task = await a.call('task', taskId);
  await a.call('pausePeerDelivery');
  await a.call('supplement', taskId, 'Queued before revocation');
  const [original] = await a.call('taskOutbox', taskId);
  assert.equal(original.payload.command.payload.text, 'Queued before revocation');
  assert.equal((await a.call('mailboxControls')).some(row => row.id === original.id), false);
  await a.call('revoke', task.projectId);
  const [marker] = await a.call('taskOutbox', taskId);
  assert.equal(marker.seq, original.seq);
  assert.notEqual(marker.id, original.id);
  assert.deepEqual(marker.payload, {});
  await a.close();
  a = await startDevice(t, profileA);
  await a.call('breakBridge');
  await a.call('connect', hub.account, hub.token);
  await until(() => a.call('getStatus'), status => status.connected);
  assert.equal((await b.call('grant', task.projectId)).authorized, true);
  await assert.rejects(a.call('supplement', taskId, 'Do not deliver'), /授权已撤销/);
  await assert.rejects(a.call('releaseChecked', taskId, task.attemptId), /尚未确认/);
  await a.call('stop', taskId);
  await until(() => a.call('task', taskId), task => task?.status === 'stopped' && task.exitConfirmed);
  const [stopped] = await a.call('outgoing');
  assert.equal(stopped.revoked, true);
  assert.equal(stopped.canRelease, true);
  await a.call('releaseChecked', taskId, task.attemptId);
  await until(() => a.call('task', taskId), task => task?.status === 'released');
  const controls = (await a.call('mailboxControls')).filter(row => row.scope === original.scope);
  assert.ok(controls.some(row => row.id === marker.id));
  assert.ok(!controls.some(row => row.id === original.id || row.payload.command?.payload.operation === 'supplement'));
  assert.deepEqual((await b.call('task', taskId)).pendingFollowups, []);
});
