import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';
import { makeRuntime, startMcp } from './helpers/workstream-harness.mjs';

async function mountWorker(t, device) {
  const { createServer } = await import('vite');
  const server = await createServer({ server: { host: '127.0.0.1', port: 0 }, logLevel: 'error' });
  t.after(() => server.close());
  await server.listen();
  await device.call('mountWorker', server.httpServer.address().port);
}

async function remotePort(device, devices) {
  const origin = await device.call('origin');
  const attempts = new Map();
  return {
    origin: () => origin, listDevices: () => devices, status: () => ({ text: null }),
    attempt: (member, target, key, id) => {
      const task = attempts.get(id);
      if (key === origin && member === task?.requestId && target === task?.targetDeviceId) return task.attemptId;
    },
    async dispatch(input) {
      const id = await device.call('dispatch', input);
      attempts.set(id, await device.call('task', id));
      return id;
    },
  };
}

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
  const memories = [profileA, profileB].map(profile => join(profile, 'project-brain', 'USER_MEMORY.md'));
  const preference = '- Prefers: private-preference\n';
  for (const file of memories) {
    await mkdir(dirname(file));
    await writeFile(file, preference);
  }
  a = await startDevice(t, profileA);
  b = await startDevice(t, profileB);
  await a.call('connect', hub.account, hub.token);
  await b.call('connect', hub.account, hub.token);
  await b.call('configureDevice', true);
  await b.call('allowOriginApproval');
  const { deviceId } = await until(() => b.call('getStatus'), status => status.connected);
  await until(() => a.call('supportsWorker', deviceId));
  await until(() => a.call('webrtcPath', deviceId), path => /-direct$/.test(path));
  await mountWorker(t, a);
  for (const [status, label] of [[null, '连接中'], ['received', '启动中'], ['running', '工作中'],
    ['snapshot-ready', '待命'], ['failed', '失败']]) {
    const ui = await a.call('readWorker', [status]);
    assert.equal(ui.label, label);
    assert.ok(ui.empty.includes(label));
    assert.doesNotMatch(ui.text, /已结束/);
  }
  assert.equal((await a.call('readWorker', ['running', 'completed'])).label, '工作中');
  assert.equal((await a.call('readWorker', ['snapshot-ready', 'running'])).label, '待命');
  const colors = new Set();
  async function checkHeader(label, tone, file, content = '') {
    const ui = await until(() => a.call('readWorker'), row => row?.label === label && row.text.includes(content));
    assert.equal(ui.tone, 'asv-stage is-' + tone);
    assert.equal(ui.color, ui.dot);
    colors.add(ui.color);
    assert.ok(ui.size > 0);
    assert.doesNotMatch(ui.text, /已结束/);
    if (file) await a.call('captureWorker', file);
    t.diagnostic(`${label} ${ui.tone} ${ui.color}`);
  }
  async function reconnect(label, tone, file) {
    await a.call('disconnect');
    assert.equal((await a.call('getStatus')).connected, false);
    await checkHeader('等待重连', 'waiting_input', file);
    if (label === '已释放') assert.doesNotMatch((await a.call('readWorker')).text, /First turn|Second turn/);
    await a.call('connect', hub.account, hub.token);
    await until(() => a.call('getStatus'), status => status.connected);
    await checkHeader(label, tone, null, 'Second turn');
  }
  await b.call('pauseTurn');
  const directBefore = await a.call('relayCounts');
  const devices = await until(() => a.call('listDevices'), result =>
    result.devices.some(device => device.deviceId === deviceId && device.availableSlots > 0));
  const remote = await remotePort(a, devices);
  const brainPrompt = t.mock.fn(async () => 'private-index\n');
  const rt = await makeRuntime(t, { root: dir, repo, availableClis: [], extra: { remote, brainPrompt },
    autonomy: { memberCeiling: { policy: 'workspace-write', permission: { permissionMode: 'accept-edits', readOnly: false } } } });
  const orch = startMcp(rt.service.orchestratorCredentials(rt.ws.id));
  t.after(() => orch.close());
  await orch.tools();
  const tools = (await orch.rpc('tools/list')).result.tools;
  assert.equal(tools.find(tool => tool.name === 'SpawnAgent').inputSchema.properties.remoteDeviceId.type, 'string');
  const listed = await orch.call('ListAgents');
  const target = listed.remoteDevices.devices.find(device => device.deviceId === deviceId);
  assert.ok(target.agents.includes('codex'));
  const { remoteTaskId: taskId } = await orch.call('SpawnAgent', {
    handle: 'fixture-worker', cli: 'codex', remoteDeviceId: target.deviceId, brief: 'First turn',
  });
  assert.equal(rt.drivers.length, 0);
  const running = await until(() => a.call('task', taskId), task => task?.status === 'running');
  await a.call('openWorker', taskId);
  await checkHeader('工作中', 'working', '01-running', 'First turn');
  await b.call('resumeTurn');
  const first = await until(() => a.call('task', taskId), task => task?.status === 'snapshot-ready');
  assert.equal(first.attemptId, running.attemptId);
  const workers = join(profileB + ' 协作', 'workers');
  const [intent] = await readdir(workers);
  const managed = (await b.call('grant', first.projectId)).mount.path;
  assert.equal(dirname(managed), join(profileB + ' 协作', 'repos'));
  assert.equal(await readFile(join(workers, intent, 'repo'), 'utf8'), managed);
  const nextRoot = profileB + ' 新位置';
  await mkdir(nextRoot);
  await b.call('changeStorage', nextRoot);
  assert.equal((await b.call('storage')).active, profileB + ' 协作');
  await checkHeader('待命', 'done', '02-idle');
  assert.deepEqual(await a.call('relayCounts'), directBefore);
  await Promise.all([a.call('breakBridge'), b.call('breakBridge')]);
  await until(() => a.call('webrtcPath', deviceId), path => path === 'hub-ws-relay');
  await b.call('pauseTurn');
  await a.call('supplement', taskId, 'Second turn\nSecond line');
  const followup = await until(() => a.call('task', taskId), task => task?.status === 'running');
  assert.equal(followup.attemptId, first.attemptId);
  await checkHeader('工作中', 'working', '03-followup', 'Second turn');
  await reconnect('工作中', 'working');
  await b.call('resumeTurn');
  const approval = await until(() => a.call('runtime', taskId), state => state?.approvals.length === 1);
  const approvalId = approval.approvals[0].approvalId;
  await until(() => a.call('timeline', taskId), timeline =>
    timeline?.turns.some(turn => turn.items.some(item => item.kind === 'approval' && item.approvalId === approvalId)));
  await checkHeader('等待确认', 'waiting_permission');
  await a.call('reply', taskId, first.attemptId, { kind: 'approval', id: approvalId, allow: true });
  const question = await until(() => a.call('runtime', taskId), state => state?.questions.length === 1);
  await checkHeader('等待答复', 'waiting_input');
  await a.call('reply', taskId, first.attemptId, { kind: 'question', id: question.questions[0].requestId, answers: { confirm: ['yes'] } });
  const next = await until(() => a.call('task', taskId), task => task?.snapshots?.length === 2);
  assert.equal(next.status, 'snapshot-ready');
  assert.equal(next.attemptId, first.attemptId);
  await checkHeader('待命', 'done');
  const reviews = join(profileA + ' 协作', 'reviews');
  assert.match(first.task, /First turn/);
  const firstFile = first.task + '\n';
  await until(async () => Promise.all((await readdir(reviews).catch(() => []))
    .map(name => readFile(join(reviews, name, 'remote.txt'), 'utf8').catch(() => ''))),
  contents => contents.includes(firstFile) && contents.includes(firstFile + 'Second turn\nSecond line\n'));
  assert.equal(brainPrompt.mock.callCount(), 0);
  for (const file of memories) assert.equal(await readFile(file, 'utf8'), preference);
  const relay = await a.call('relayCounts');
  assert.ok(relay.mailboxWrites > 0);
  assert.equal(relay.burnedBundles, 1);
  await reconnect('待命', 'done', '04-reconnect');
  await a.call('stop', taskId);
  await until(() => a.call('task', taskId), task => task?.status === 'stopped' && task.exitConfirmed);
  await checkHeader('已停止', 'dormant', '05-stopped');
  await b.close();
  b = await startDevice(t, profileB);
  await b.call('connect', hub.account, hub.token);
  await until(() => b.call('getStatus'), status => status.connected && status.deviceId === deviceId);
  assert.equal((await b.call('storage')).active, nextRoot);
  assert.equal((await b.call('grant', first.projectId)).mount.path, managed);
  await a.call('release', taskId, first.attemptId);
  await until(() => a.call('task', taskId), task => task?.status === 'released');
  await until(() => readdir(workers), files => files.length === 0);
  assert.deepEqual(await readdir(nextRoot), []);
  await checkHeader('已释放', 'dormant', '06-released');
  assert.equal(colors.size, 4, 'working, idle, waiting and stopped have distinct colors');
  const history = await a.call('readWorker');
  assert.match(history.text, /First turn/);
  assert.match(history.text, /Second turn/);
  await reconnect('已释放', 'dormant');
  await a.call('revoke', first.projectId);
  const revoked = await until(() => a.call('readWorker'), ui => ui?.label === '授权已撤销', 6_000);
  assert.doesNotMatch(revoked.text, /First turn|Second turn/);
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
  const { aRepo, bRepo, origin, environment, remote } = await createDispatchRepositories(dir);
  const oldMount = join(dir, 'old-authorized-clone');
  git(dir, 'clone', '-q', aRepo, oldMount);
  git(oldMount, 'remote', 'set-url', 'origin', origin);
  const hub = await startHub(t);
  await Promise.all([mkdir(profileA), mkdir(profileB)]);
  a = await startDevice(t, profileA, environment);
  b = await startDevice(t, profileB, { FIXTURE_RESULT_ORIGIN: remote });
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
  const reviews = join(profileA + ' 协作', 'reviews');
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

test('Swarm MCP delivers the retained result after restarting the target Electron', {
  skip: !fixtureAvailable, timeout: 100_000,
}, async t => {
  const { SwarmService } = await import('../dist-electron/swarm/swarm-service.js');
  const { runtimeMesh } = await import('./helpers/sqlite-runtime.mjs');
  const { SwarmHttpServer } = await import('../dist-electron/swarm/swarm-http.js');
  const dir = await mkdtemp(join(tmpdir(), 'aha-swarm-retry-'));
  const profile = join(dir, 'B');
  const aRepo = join(dir, 'project');
  await mkdir(aRepo);
  git(aRepo, 'init', '-q');
  git(aRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '--allow-empty', '-qm', 'base');
  const hub = await startHub(t);
  await Promise.all([mkdir(join(dir, 'A')), mkdir(profile)]);
  const a = await startDevice(t, join(dir, 'A'));
  let b = await startDevice(t, profile);
  t.after(async () => {
    await Promise.allSettled([a.close(), b.close()]);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await a.call('breakBridge');
  await b.call('breakBridge');
  await a.call('connect', hub.account, hub.token);
  await b.call('connect', hub.account, hub.token);
  await b.call('configureDevice', true);
  await b.call('failResult');
  const { deviceId } = await until(() => b.call('getStatus'), status => status.connected);
  const devices = await until(() => a.call('listDevices'), result =>
    result.devices.some(device => device.deviceId === deviceId && device.availableSlots > 0));
  const { mesh: store } = await runtimeMesh(t, dir);
  let taskId;
  const remote = await remotePort(a, devices);
  const service = new SwarmService({
    store, endpointUrl: () => http.url, availableClis: () => [], launchDriver: () => assert.fail('local launch'),
    remote: { ...remote, dispatch: async input => { taskId = await remote.dispatch(input); return taskId; } },
  });
  const http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => { await service.dispose(); await http.close(); store.close(); });
  const swarm = await service.createSwarm({ title: 'remote', objective: 'retry', repoPath: aRepo });
  const coord = startMcp(service.coordinatorCredentials(swarm.id), 'swarm');
  t.after(() => coord.close());
  assert.ok((await coord.tools()).includes('swarm'));
  const { remoteDevices } = await coord.call('swarm', { action: 'status' });
  await coord.call('swarm', { action: 'add', cli: 'codex', name: 'scout', brief: 'Retained output',
    remoteDeviceId: remoteDevices.devices.find(device => device.deviceId === deviceId).deviceId });
  const failed = await until(() => a.call('task', taskId), task => task?.deliveryError);
  assert.equal(failed.status, 'running');
  assert.equal(failed.deliveryError.attempts, 1);
  const before = await b.call('counters');
  assert.equal(before.launches, 1);
  await b.close();
  b = await startDevice(t, profile);
  await b.call('breakBridge');
  await b.call('connect', hub.account, hub.token);
  const rows = await until(() => a.call('outgoing'), list =>
    list.some(row => row.taskId === taskId && row.result?.status === 'imported'), 35000);
  const delivered = await a.call('task', taskId);
  assert.equal(delivered.snapshots.at(-1).snapshotOid, before.failedOid);
  assert.equal(delivered.deliveryError, undefined);
  const branch = rows.find(row => row.taskId === taskId).result.branch;
  assert.match(git(aRepo, 'show', branch + ':remote.txt'), /Retained output/);
  const after = await b.call('counters');
  assert.equal(after.launches, 0);
  assert.ok(after.bundles.relayBytes > 0);
  t.diagnostic(JSON.stringify(after));
});

for (const mode of ['request', 'large-recovery', 'live-direct']) {
  test('host result recovery after restart: ' + mode, { skip: !fixtureAvailable, timeout: 145_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'aha-recovery-'));
    const repo = join(dir, 'repo');
    const profiles = [join(dir, 'A'), join(dir, 'B')];
    await Promise.all([repo, ...profiles].map(path => mkdir(path)));
    const hub = await startHub(t);
    let a, b;
    t.after(async () => {
      await Promise.allSettled([a?.close(), b?.close()]);
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const connect = async (index, relay) => {
      const device = await startDevice(t, profiles[index]);
      if (relay) await device.call('breakBridge');
      await device.call('connect', hub.account, hub.token);
      return device;
    };
    a = await connect(0, true);
    b = await connect(1, true);
    await b.call('configureDevice', true);
    const { deviceId } = await until(() => b.call('getStatus'), status => status.connected);
    await until(() => a.call('supportsWorker', deviceId));
    if (mode === 'request') await b.call('failResult');
    const id = await a.call('dispatch', { memberId: mode, deviceId, cwd: repo, cli: 'codex', name: mode,
      brief: mode === 'live-direct' ? 'large-recovery' : mode, model: null, effort: null, permission: { permissionMode: 'accept-edits', readOnly: false } });
    const failed = await until(() => a.call('task', id), task => task?.deliveryError, 40000);
    const original = await b.call('counters');
    assert.equal(original.launches, 1);
    assert.equal(original.transfers, 1);
    const rows = () => a.call('outgoing');
    const find = list => list.find(row => row.taskId === id);
    if (mode === 'request') {
      await a.close();
      a = await connect(0, true);
      await b.call('failResult', false);
      await a.call('failImport');
      const row = find(await until(rows, list => find(list)?.recovery));
      const retry = () => a.call('recover', id, failed.attemptId, row.recovery.token);
      await Promise.allSettled([retry(), retry()]);
      const local = find(await until(rows, list => find(list)?.result?.status === 'failed', 35000));
      assert.equal(local.recovery.label, '重试本机导入');
      await assert.rejects(retry());
      await a.call('recover', id, failed.attemptId, local.recovery.token);
    } else {
      assert.equal(failed.deliveryError.code, 'RESULT_NEEDS_DIRECT');
      if (mode === 'live-direct') {
        assert.equal(find(await rows()).recovery, undefined);
        await Promise.all([a.call('restoreBridge'), b.call('restoreBridge')]);
      } else {
        const nextRoot = profiles[1] + ' 重启新盘';
        await mkdir(nextRoot);
        await b.call('changeStorage', nextRoot);
        await Promise.all([a.close(), b.close()]);
        a = await connect(0, false);
        b = await connect(1, false);
      }
      await until(() => a.call('webrtcPath', deviceId), path => path !== 'hub-ws-relay', 40000);
    }
    const row = find(await until(rows, list => find(list)?.result?.status === 'imported', 60000));
    const after = await b.call('counters');
    const task = await a.call('task', id);
    assert.equal(task.pendingFollowups.length, 0);
    assert.equal(task.attemptId, failed.attemptId);
    assert.equal(task.snapshots.at(-1).snapshotOid, original.failedOid);
    assert.equal(after.launches, mode === 'large-recovery' ? 0 : 1);
    assert.equal(after.transfers, mode === 'large-recovery' ? 1 : 2);
    if (mode !== 'request') {
      assert.equal(after.bundles.directSuccess, 1);
      assert.equal(after.bundles.relayBytes, 0);
    }
    const reviews = await readdir(join(profiles[0] + ' 协作', 'reviews'));
    assert.equal(reviews.length, 1);
    const data = await readFile(join(profiles[0] + ' 协作', 'reviews', reviews[0], mode === 'request' ? 'remote.txt' : 'large.bin'));
    const hash = createHash('sha256').update(data).digest('hex');
    assert.equal(hash, original.originalHash);
    assert.equal(git(repo, 'rev-parse', row.result.branch), original.failedOid);
    t.diagnostic(JSON.stringify({ mode, original, after, hash, attempt: task.attemptId, reviews: reviews.length }));
  });
}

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
  await mountWorker(t, a);
  await a.call('openWorker', taskId);
  await until(() => a.call('readWorker'), ui => ui?.label === '待命' && ui.text.includes('Cold relay'));
  await until(() => a.call('taskOutbox', taskId), rows => !rows.length);
  await a.call('pausePeerDelivery');
  await a.call('supplement', taskId, 'Queued before revocation');
  const [original] = await a.call('taskOutbox', taskId);
  assert.equal(original.payload.command.payload.text, 'Queued before revocation');
  assert.equal((await a.call('mailboxControls')).some(row => row.id === original.id), false);
  await a.call('revoke', task.projectId);
  const revoked = await until(() => a.call('readWorker'), ui => ui?.label === '授权已撤销');
  assert.doesNotMatch(revoked.text, /Cold relay|已结束/);
  assert.match(revoked.empty, /授权已撤销/);
  await a.call('captureWorker', '07-revoked');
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
