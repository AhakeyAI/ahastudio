import { runtimeMesh, runtimeProfile } from './helpers/sqlite-runtime.mjs';
import { uptime } from 'node:os';
import assert from 'node:assert/strict';
import { mkdir, readFile, unlink, stat, realpath, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDispatchRepositories } from './fixtures/collaboration-git.mjs';
import test from 'node:test';
import { publishResult } from '../dist-electron/collaboration/remote-result-git.js';
import { CollaborationStorage } from '../dist-electron/collaboration/storage.js';
import { CollaborationService } from '../dist-electron/collaboration/service.js';
import { controlOutgoingTask } from '../dist-electron/collaboration/remote-task-view.js';
import { RemoteSwarmDispatch } from '../dist-electron/collaboration/remote-swarm-dispatch.js';
import { RemoteWorkerHost, remoteWorkerClis } from '../dist-electron/collaboration/remote-worker-host.js';
import { receivedTaskState, canReleaseOutgoingTask, listOutgoingTasks } from '../dist-electron/collaboration/remote-task-view.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { applyPeerDispatch, discardProjectSupplements, pendingDelivery, queuePeerDispatch } from '../dist-electron/collaboration/peer-dispatch-state.js';
import { peerTaskScope } from '../dist-electron/collaboration/peer-control-transport.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { inspectProjectMount } from '../dist-electron/collaboration/local-project-access.js';
import { BundleLimitError, bundleDigest, createGitBundle, receiveGitBundle } from '../dist-electron/collaboration/git-bundle-sync.js';
import { initializeLocalCollaborationRepository } from '../dist-electron/collaboration/repository-creation.js';
import { git, makeRepo, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

test('device discovery checks the switch, the connection and each peer capability', async t => {
  let enabled = false;
  let connected = false;
  const rows = ['self', 'offline', 'revoked', 'legacy', 'paused', 'ready'].map(id => ({
    id, online: id !== 'offline', revoked: id === 'revoked',
    agents: [{ agentId: 'codex', available: true }, { agentId: 'pi', available: false }],
  }));
  const dispatch = new RemoteSwarmDispatch({
    setBundleResultTarget: () => () => {},
    subscribe: () => () => {},
    getStatus: () => ({ deviceId: 'self', connected }),
    getSnapshot: () => ({ entities: { device: rows, task: [] } }),
    supportsWorkstreamWorker: id => id !== 'legacy',
    getPeerCapacity: ({ id }) => ({ acceptingTasks: id !== 'paused', availableSlots: 2, maxSlots: 3 }),
    getDeviceMetricsName: () => 'Second device',
    getPeerPath: () => 'lan-direct',
  }, '', () => enabled);
  t.after(() => dispatch.close());
  assert.deepEqual(dispatch.listDevices().devices, []);
  assert.match(dispatch.listDevices().reason, /未开启/);
  enabled = true;
  assert.match(dispatch.listDevices().reason, /未连接/);
  connected = true;
  assert.deepEqual(dispatch.listDevices().devices, [{ deviceId: 'ready', name: 'Second device',
    availableSlots: 2, maxSlots: 3, agents: ['codex'], transportPath: 'lan-direct' }]);
  assert.deepEqual(remoteWorkerClis(['opencode', 'pi', 'codex', 'claude', 'antigravity', 'grok']), ['codex']);
});

test('Swarm broadcasts remote changes once and counts an offered member as working', () => {
  const events = [];
  const member = { id: 'member', name: 'worker', remoteTaskId: 'task', remoteOrigin: 'source', remoteDeviceId: 'B', remoteAttemptId: 'attempt', state: 'waiting' };
  let status = { status: 'offered', text: null };
  const devices = { devices: [] };
  const session = { id: 'swarm', nextSeq: 1, budget: {} };
  const swarm = new SwarmService({
    store: { getSession: () => session, listSessions: () => [session],
      listMembers: () => [{ ...member, lastError: null, pendingWakeSeqs: [] }], isReadOnly: () => false },
    remote: { origin: () => 'source', attempt: () => 'attempt', status: () => status, listDevices: () => devices },
    onChanged: (...args) => events.push(args),
  });
  assert.equal(swarm.liveState(member), 'working');
  assert.deepEqual(swarm.status('swarm').remoteDevices, devices);
  swarm.refreshRemoteMembers();
  swarm.refreshRemoteMembers();
  assert.equal(events.length, 1);
  status = { status: 'snapshot-ready', text: 'first' };
  swarm.refreshRemoteMembers();
  status = { ...status, text: 'second' };
  swarm.refreshRemoteMembers();
  assert.deepEqual(events, Array.from({ length: 3 }, () => ['swarm', 'member:remote-status']));
});

function hostFixture(t, launch) {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const grant = { projectId: 'project', authorized: true, revision: 1,
    mount: { path: repo, repositoryIdentity: { provider: 'none' } } };
  const task = { id: 'task', requestId: 'request', attemptId: 'attempt', sourceDeviceId: 'A', targetDeviceId: 'B',
    transport: 'peer', status: 'offered', agentId: 'codex', projectId: 'project', baseCommit: git(repo, 'rev-parse', 'HEAD'),
    task: 'run', taskContext: { constraints: ['aha-workstream-v1:ask:write'] } };
  const events = [];
  const service = {
    subscribe: () => () => {}, getStatus: () => ({ deviceId: 'B', connected: false }), getTask: () => task,
    getPeerWorkerRuntime: () => undefined, sendPeerWorkerRuntime: async () => {},
    configuration: {
      getDeviceConfig: () => ({ acceptingTasks: true, maxConcurrency: 1 }),
      getProjectGrant: () => grant, resolveProject: async () => grant,
    },
    async send(action, payload) {
      events.push({ action, ...payload });
      if (action === 'task.receipt') Object.assign(task, { status: 'received', receivedAt: 1 });
      else {
        Object.assign(task, payload);
        if (payload.status === 'snapshot-ready') {
          delete task.deliveryError;
          const { attemptId, snapshotOid, baseCommit, branch } = payload;
          task.snapshots = [{ attemptId, snapshotOid, baseCommit, branch }];
        }
      }
      return { status: 'sent' };
    },
  };
  const host = new RemoteWorkerHost(service, join(root, 'intents'), () => true, launch);
  t.after(() => host.close());
  return { host, task, service, events, directory: host.intentDirectory(task) };
}

for (const mode of ['stop', 'exit', 'shutdown', 'snapshot failure', 'delivered', 'accepted']) {
  test('completion fence preserves the only result across ' + mode + ' and restart', async t => {
    let events;
    const driver = { processExited: false, provider: 'codex', redactText: text => text,
      open: async () => 'fixture', startTurn: async () => ({ status: 'accepted' }),
      async close() { this.processExited = true; } };
    const { host, task, directory, service } = hostFixture(t, (_cli, _cwd, _perm, callbacks) => {
      events = callbacks;
      return driver;
    });
    await host.reconcile(task);
    const cwd = join(directory, 'worktree');
    await writeFile(join(cwd, 'done.txt'), mode);
    service.transferGitBundle = async () => true;
    events.onTurnCompleted('turn', { turnId: 'turn', stopReason: 'completed' });
    if (mode === 'stop') Object.assign(task, { stopRequested: true, releaseRequested: true });
    if (mode === 'exit') driver.processExited = true;
    if (mode === 'snapshot failure') await mkdir(join(directory, 'pending.tmp'));
    const delivered = mode === 'delivered' || mode === 'accepted';
    if (mode === 'shutdown') await host.close();
    else {
      if (delivered) service.getStatus = () => ({ deviceId: 'B', connected: true });
      service.getSnapshot = () => ({ entities: { task: [] } });
      await host.reconcile(task);
      if (delivered) {
        assert.equal(task.status, 'snapshot-ready');
        task.stopRequested = true;
        await host.reconcile(task);
      }
      await host.close();
    }
    assert.equal(driver.processExited, true);
    assert.notEqual(task.status, 'released');
    service.getStatus = () => ({ deviceId: 'B', connected: false });
    const restart = new RemoteWorkerHost(service, join(directory, '..'), () => true, () => assert.fail('replayed'));
    t.after(() => restart.close());
    Object.assign(task, { stopRequested: true, releaseRequested: true });
    if (mode === 'accepted') task.snapshotAccepted = true;
    if (mode === 'snapshot failure') {
      assert.equal(task.dispatchFailure.code, 'SNAPSHOT_FAILED');
      assert.equal(canReleaseOutgoingTask({ ...task, releaseRequested: false }), false);
      await assert.rejects(restart.reconcile(task), /尚未保存/);
      assert.equal(await readFile(join(cwd, 'done.txt'), 'utf8'), mode);
      return;
    }
    await restart.reconcile(task);
    if (!delivered) {
      await restart.reconcile(task);
      assert.notEqual(task.status, 'released');
      assert.equal(git(cwd, 'show', 'refs/worktree/aha-result:done.txt'), mode);
      await restart.retainResult(task.id, task.attemptId);
      await restart.reconcile(task);
    }
    assert.equal(task.status, 'released');
    if (mode === 'accepted') {
      assert.equal(git(service.configuration.getProjectGrant().mount.path, 'for-each-ref', 'refs/heads/aha/recovered'), '');
    }
    if (mode === 'delivered') {
      const repo = service.configuration.getProjectGrant().mount.path;
      assert.equal(git(repo, 'show', restart.recoveryBranch(task) + ':done.txt'), mode);
    }
    assert.equal(task.releaseRequested, true);
    assert.equal(task.exitConfirmed, true);
    assert.deepEqual(receivedTaskState(task), { occupied: false, releaseRequested: false, protectedResult: false });
  });
}

test('the same permission gate blocks desktop, queued and late runtime replies after downgrade', async () => {
  const task = { id: 'task', requestId: 'member', sourceDeviceId: 'A', targetDeviceId: 'B',
    status: 'running', projectId: 'project', attemptId: 'try', receivedAt: 1 };
  let revoked = false;
  const service = Object.assign(Object.create(CollaborationService.prototype), {
    options: { remotePermissionRevoked: id => revoked && id === 'member' },
    key: 'key', connection: {}, account: { hubUrl: 'local', ownerId: 'owner' }, status: { deviceId: 'A' },
    getTask: () => task, getStatus: () => ({ deviceId: 'A' }),
    configuration: { getProjectGrant: () => ({ authorized: true }) }, send: () => assert.fail('sent'),
  });
  task.transport = 'peer';
  task.agentId = 'codex';
  let isolated = true;
  service.supportsWorkstreamWorker = () => isolated;
  const canSend = service.peerContext().canSend;
  const payload = { taskId: task.id, attemptId: task.attemptId };
  const queued = { fromDeviceId: 'A', toDeviceId: 'B', scope: peerTaskScope('task', 'try'),
    kind: 'dispatch.control', payload: { ...payload,
      command: { action: 'task.control', payload: { ...payload, operation: 'supplement' } } } };
  assert.equal(canSend(queued), true);
  isolated = false;
  assert.equal(canSend(queued), false);
  assert.equal(canSend({ ...queued, kind: 'dispatch.offer', payload }), false);
  await assert.rejects(controlOutgoingTask(service, 'task', 'supplement', undefined, 'more'), /隔离/);
  isolated = true;
  revoked = true;
  await assert.rejects(controlOutgoingTask(service, 'task', 'supplement', undefined, 'more'), /权限已降低/);
  assert.equal(canSend(queued), false);
  assert.equal(canSend({ ...queued, kind: 'worker.runtime.reply', payload: {} }), true);
  assert.equal(service.peerContext().canSend({ ...queued, kind: 'worker.runtime.reply', payload }), false);
  assert.equal(service.peerContext().canSend({ ...queued, kind: 'dispatch.offer', payload }), false);
});

test('recovery controls require the current peer, receipt and attempt and never enqueue agent text', async () => {
  const task = { id: 't', transport: 'peer', projectId: 'project', attemptId: 'attempt',
    status: 'running', sourceDeviceId: 'A', targetDeviceId: 'B', remoteDispatchId: 't',
    pendingFollowups: [], deliveryError: { code: 'RESULT_DELIVERY_FAILED', attempts: 1, lastAttemptAt: 123 } };
  const draft = { tasks: { t: task } };
  const payload = { taskId: 't', attemptId: 'attempt', resultRetry: pendingDelivery(task) };
  const control = { kind: 'dispatch.control', scope: peerTaskScope('t', 'attempt'), fromDeviceId: 'A', toDeviceId: 'B', payload };
  assert.equal(applyPeerDispatch(draft, { ...control, fromDeviceId: 'C' }), false);
  assert.equal(applyPeerDispatch(draft, { ...control, toDeviceId: 'C' }), false);
  assert.equal(applyPeerDispatch(draft, { ...control, payload: { ...payload, attemptId: 'old' } }), false);
  assert.equal(applyPeerDispatch(draft, control), true);
  assert.equal(applyPeerDispatch(draft, control), false);
  delete task.retryRequested;
  task.deliveryReceiptId = 'later';
  assert.equal(applyPeerDispatch(draft, control), false);
  assert.deepEqual(task.pendingFollowups, []);

  const service = {
    getStatus: () => ({ connected: true, deviceId: 'A' }),
    getSnapshot: () => ({ entities: { task: [task] } }),
    getTask: () => task, getDeviceMetricsName: () => 'B',
    configuration: { getProjectGrant: () => ({ authorized: true, mount: { path: 'repo' } }) },
  };
  assert.equal(listOutgoingTasks(service)[0].recovery, undefined);
  service.supportsResultRetry = () => true;
  assert.equal(listOutgoingTasks(service)[0].recovery.label, '请求重传');
  service.configuration.getProjectGrant = () => ({ authorized: false, mount: { path: 'repo' } });
  assert.equal(listOutgoingTasks(service)[0].recovery, undefined);
  task.stopRequested = true;
  assert.equal(pendingDelivery(task), undefined);
  assert.equal(applyPeerDispatch(draft, control), false);
});

test('result publication pins the approved target and revalidates retries and verification', async t => {
  const repo = makeRepo(tmpDir(t));
  const snapshotOid = git(repo, 'rev-parse', 'HEAD');
  const result = { snapshotOid, branch: 'aha/remote/fixture/' + snapshotOid.slice(0, 12) };
  const url = 'https://github.com/fixture/approved';
  git(repo, 'remote', 'add', 'origin', url);
  let allowed = true;
  const guard = () => { if (!allowed) throw new Error('revoked'); };
  const calls = [];
  const network = async (args, options) => {
    calls.push(args[0]);
    assert.equal(args[2], url);
    assert.ok(options.env.GIT_DIR);
    assert.equal(options.env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(options.env.GIT_CONFIG_VALUE_1, 'false');
    await options.beforeRetry();
    return { exitCode: 0, stdout: snapshotOid + '\trefs/heads/' + result.branch };
  };
  await publishResult(repo, result, url, guard, network);
  assert.deepEqual(calls, ['push', 'ls-remote']);
  await assert.rejects(publishResult(repo, result, url, guard, async (_, options) => {
    allowed = false;
    await options.beforeRetry();
  }), /revoked/);
  allowed = true;
  await assert.rejects(publishResult(repo, result, url, guard, async (_, options) => {
    git(repo, 'remote', 'set-url', '--push', 'origin', 'https://github.com/fixture/other');
    await options.beforeRetry();
  }), /origin/);
  await assert.rejects(publishResult(repo, result, url, guard, network), /origin/);
  assert.equal(calls.length, 2);
});

async function timelineFixture(t) {
  let driver;
  const { host, task, service } = hostFixture(t, (_cli, _cwd, _permission, events) => {
    driver = events;
    return {
      provider: 'codex', processExited: false, redactText: value => value,
      open: async () => 'fixture', startTurn: async () => ({ status: 'accepted' }),
      async close() { this.processExited = true; },
    };
  });
  const snapshots = [];
  const runtime = {};
  let seq = 0;
  service.getPeerWorkerRuntime = () => runtime;
  service.sendPeerWorkerRuntime = async (id, attempt, kind, payload) => {
    snapshots.push(payload);
    return 40 + snapshots.length;
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await host.reconcile(task);
  const tick = async ms => {
    t.mock.timers.tick(ms);
    await new Promise(resolve => setImmediate(resolve));
  };
  const sync = async (afterSeq, delay = 1000) => {
    runtime.syncRequest = { seq: ++seq, afterSeq };
    await host.reconcile(task);
    await tick(delay);
  };
  const output = text => driver.onTimeline('turn', { type: 'item',
    item: { id: 'answer', kind: 'message', role: 'assistant', status: 'running', text } });
  return { snapshots, sync, output, tick, host, service, task, driver };
}

test('timeline sync skips only a matching received envelope for the current content', async t => {
  const { snapshots, sync, output, service } = await timelineFixture(t);
  await sync(0);
  assert.equal(snapshots.length, 1);
  await sync(41);
  await sync(0, 100);
  await sync(41);
  assert.equal(snapshots.length, 1);
  await sync(0);
  await sync(41);
  await sync(999);
  assert.equal(snapshots.length, 4);
  output('changed');
  const send = service.sendPeerWorkerRuntime;
  service.sendPeerWorkerRuntime = async () => { throw new Error('queue full'); };
  await sync(44);
  service.sendPeerWorkerRuntime = send;
  await sync(44);
  assert.equal(snapshots.length, 5);
  assert.equal(snapshots.at(-1).turns[0].items[0].text, 'changed');
  service.sendPeerWorkerRuntime = async (...args) => { await send(...args); };
  await sync(0);
  await sync(45);
  assert.equal(snapshots.length, 7, 'an unknown enqueue sequence cannot confirm receipt');
});

test('final timeline waits for in-flight output and retries a failed enqueue before settlement', async t => {
  const { snapshots, output, tick, driver, host, service, task, sync } = await timelineFixture(t);
  const gate = Promise.withResolvers();
  const send = service.sendPeerWorkerRuntime;
  let calls = 0;
  service.sendPeerWorkerRuntime = async (...args) => {
    calls++;
    if (calls === 1) await gate.promise;
    else if (calls === 2) throw new Error('enqueue failed');
    return send(...args);
  };
  let settled;
  host.deliver = async () => { settled = snapshots.at(-1); };
  output('early');
  await tick(1000);
  output('late');
  await tick(1000);
  driver.onTurnCompleted('turn', { stopReason: 'completed' });
  const finishing = host.reconcile(task);
  await tick(0);
  const pendingCalls = calls;
  gate.resolve();
  await finishing;
  assert.equal(pendingCalls, 1);
  assert.equal(calls, 3);
  assert.equal(snapshots[0].turns[0].items[0].text, 'early');
  assert.equal(settled.turns[0].items[0].text, 'late');
  assert.equal(settled.turns[0].status, 'completed');
  await sync(42);
  assert.equal(snapshots.length, 2);
});

test('timeline streaming coalesces continuous output and flushes the failed final turn', async t => {
  const { snapshots, output, tick, driver, host, task } = await timelineFixture(t);
  for (let i = 0; i < 40; i++) {
    output('message ' + i);
    await tick(100);
    if (i % 10 === 9) assert.ok(snapshots.length >= (i + 1) / 10);
  }
  t.diagnostic('snapshots over 4000 ms: ' + snapshots.length);
  assert.ok(snapshots.length <= 8);
  output('last message');
  driver.onTurnCompleted('turn', { error: 'fixture failure', stopReason: 'error' });
  await host.reconcile(task);
  const final = snapshots.at(-1);
  assert.equal(final.header.alive, false);
  assert.equal(final.turns[0].status, 'failed');
  assert.equal(final.turns[0].error, 'fixture failure');
  assert.equal(final.turns[0].items[0].text, 'last message');
  await tick(1000);
  assert.equal(snapshots.at(-1), final);
});

test('startup failure is visible and releasable even if the intent has no repo record', async t => {
  const { host, task, service, directory } = hostFixture(t, () => { throw new Error('启动失败'); });
  await host.reconcile(task);
  assert.equal(task.status, 'failed');
  assert.equal(task.dispatchFailure.code, 'WORKER_START_FAILED');
  assert.equal(task.remoteDispatchId, task.id);
  const origin = { ...service, getStatus: () => ({ deviceId: 'A' }), getSnapshot: () => ({ entities: { task: [task] } }),
    getDeviceMetricsName: () => 'B' };
  assert.equal(listOutgoingTasks(origin)[0].canRelease, true);
  task.releaseRequested = true;
  await host.reconcile(task);
  assert.equal(task.status, 'released');
  await assert.rejects(readFile(join(directory, 'repo')), { code: 'ENOENT' });
  // An accepted intent may have failed before it created a worktree or persisted a repo record.
  await mkdir(directory);
  task.status = 'failed';
  await host.reconcile(task);
  assert.equal(task.status, 'released');
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('an unsupported offer is rejected before a receipt or worktree is created', async t => {
  const { host, task, events, directory } = hostFixture(t, () => { assert.fail('unsupported driver started'); });
  task.agentId = 'opencode';
  await host.reconcile(task);
  assert.equal(task.status, 'rejected');
  assert.equal(task.dispatchFailure.code, 'UNSUPPORTED_REMOTE_DRIVER');
  assert.equal(events.some(event => event.action === 'task.receipt'), false);
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('a failed turn waits for OS exit confirmation before becoming a releasable failure', async t => {
  let exited = false;
  const { host, task, events } = hostFixture(t, () => ({
    open: async () => 'fixture', provider: 'codex', redactText: value => value, get processExited() { return exited; },
    async close() {},
    async startTurn() { throw new Error('turn rejected'); },
  }));
  await host.reconcile(task);
  await host.reconcile(task);
  assert.equal(task.status, 'stop-unconfirmed');
  assert.equal(events.some(event => event.status === 'failed'), false);
  exited = true;
  await host.reconcile(task);
  assert.equal(task.status, 'failed');
  assert.equal(task.exitConfirmed, true);
  task.releaseRequested = true;
  await host.reconcile(task);
  assert.equal(task.status, 'released');
});

for (const mode of ['turn throws', 'transfer throws', 'too large', 'no fallback']) {
  test('remote worker distinguishes ' + mode + ' and protects undelivered snapshots', async t => {
    let exited = false;
    const { host, task, service, events, directory } = hostFixture(t, (_cli, _cwd, _permission, callbacks) => ({
      provider: 'codex', get processExited() { return exited; }, redactText: value => value,
      open: async () => 'fixture',
      async close() { exited = true; },
      async startTurn({ turnKey }) {
        if (mode === 'turn throws') throw new Error('turn rejected');
        if (mode === 'no fallback') await writeFile(join(_cwd, 'retained.txt'), 'local result');
        callbacks.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed' });
        return { status: 'accepted' };
      },
    }));
    let transfers = 0;
    let want;
    service.transferGitBundle = async (_peer, _cwd, spec) => {
      want = spec.want;
      transfers++;
      if (mode === 'too large') throw new BundleLimitError(undefined, true);
      if (mode === 'transfer throws') throw new Error('transfer rejected');
      return false;
    };
    await host.reconcile(task);
    service.getStatus = () => ({ deviceId: 'B', connected: true });
    service.getSnapshot = () => ({ entities: { task: [] } });
    await host.reconcile(task);
    await host.reconcile(task);
    if (mode !== 'turn throws') {
      assert.equal(task.status, 'running');
      if (mode === 'too large') {
        assert.equal(task.deliveryError.code, 'RESULT_TOO_LARGE');
        assert.match(task.deliveryError.message, /32 MiB/);
        await host.close();
        const restarted = new RemoteWorkerHost(service, join(directory, '..'), () => true, () => assert.fail('relaunched'));
        t.after(() => restarted.close());
        await assert.rejects(restarted.retryDelivery(task.id, task.attemptId));
        await restarted.reconcile(task);
        assert.ok(await stat(join(directory, 'pending')));
        assert.equal(transfers, 1);
        return;
      }
      assert.equal(task.deliveryError.code, 'RESULT_DELIVERY_FAILED');
      assert.equal(task.dispatchFailure, undefined);
      assert.equal(transfers, 1);
      if (mode === 'no fallback') {
        task.stopRequested = true;
        await host.reconcile(task);
        assert.equal(task.status, 'stopped');
        assert.equal(task.exitConfirmed, true);
        assert.equal(canReleaseOutgoingTask(task), true);
        task.releaseRequested = true;
        service.configuration.getProjectGrant().authorized = false;
        await host.reconcile(task);
        assert.ok(await stat(join(directory, 'pending')));
        assert.equal(git(join(directory, 'worktree'), 'rev-parse', 'refs/worktree/aha-result'), want);
        const repo = service.configuration.getProjectGrant().mount.path;
        const branch = host.recoveryBranch(task);
        const ref = 'refs/heads/' + branch;
        git(repo, 'branch', branch, task.baseCommit);
        await assert.rejects(host.retainResult(task.id, 'obsolete'));
        await assert.rejects(host.retainResult(task.id, task.attemptId), /同名分支/);
        assert.equal(git(repo, 'rev-parse', ref), task.baseCommit);
        git(repo, 'update-ref', '-d', ref);
        await host.retainResult(task.id, task.attemptId);
        await host.retainResult(task.id, task.attemptId);
        assert.equal(git(repo, 'rev-parse', ref), want);
        git(repo, 'update-ref', ref, task.baseCommit);
        await host.close();
        const restarted = new RemoteWorkerHost(service, join(directory, '..'), () => true, () => assert.fail('relaunched'));
        t.after(() => restarted.close());
        await restarted.reconcile(task);
        assert.equal(task.status, 'stopped');
        assert.ok(await stat(join(directory, 'pending')));
        git(repo, 'update-ref', 'refs/heads/alias-target', want);
        git(repo, 'symbolic-ref', ref, 'refs/heads/alias-target');
        await restarted.reconcile(task);
        assert.equal(task.status, 'stopped');
        git(repo, 'symbolic-ref', '--delete', ref);
        git(repo, 'update-ref', ref, want);
        await restarted.reconcile(task);
        assert.equal(task.status, 'released');
        assert.equal(git(repo, 'show', ref + ':retained.txt'), 'local result');
        assert.equal(transfers, 1);
        return;
      }
      await host.close();
      service.getStatus = () => ({ deviceId: 'B', connected: false });
      service.getSnapshot = () => ({ entities: { task: [task] } });
      const restart = new RemoteWorkerHost(service, join(directory, '..'), () => true, () => assert.fail('relaunched'));
      t.after(() => restart.close());
      service.getStatus = () => ({ deviceId: 'B', connected: true });
      const grant = service.configuration.getProjectGrant();
      grant.revision++;
      await assert.rejects(restart.retryDelivery(task.id, task.attemptId));
      grant.revision--;
      await assert.rejects(restart.retryDelivery(task.id, 'obsolete'));
      assert.equal(transfers, 1);
      service.transferGitBundle = async (_peer, _cwd, spec) => {
        assert.equal(spec.want, want);
        transfers++;
        return true;
      };
      await restart.retryDelivery(task.id, task.attemptId);
      assert.equal(task.snapshotOid, want);
      assert.equal(task.status, 'stopped');
      assert.equal(task.exitConfirmed, true);
      assert.equal(transfers, 2);
      assert.equal(task.deliveryError, undefined);
      return;
    }
    assert.equal(task.status, 'failed');
    assert.equal(task.exitConfirmed, true);
    assert.equal(task.dispatchFailure.code, 'TURN_FAILED');
    assert.equal(events.filter(event => event.status === 'failed').length, 1);
    assert.equal(transfers, mode === 'turn throws' ? 0 : 1);
    task.releaseRequested = true;
    await host.reconcile(task);
    assert.equal(task.status, 'released');
  });
}

test('failed result imports report a redacted reason and retry only on the bounded schedule', async t => {
  const task = { id: 'task', attemptId: 'attempt', status: 'received', projectId: 'project', sourceDeviceId: 'A', targetDeviceId: 'B',
    baseCommit: 'a'.repeat(40), snapshots: [{ baseCommit: 'a'.repeat(40), snapshotOid: 'b'.repeat(40) }] };
  let notify;
  const grant = { authorized: true, revision: 1, mount: { path: 'repo' } };
  const dispatch = new RemoteSwarmDispatch({
    setBundleResultTarget: () => () => {}, subscribe: listener => { notify = listener; return () => {}; },
    getSnapshot: () => ({ entities: { task: [task], project: [] } }),
    getStatus: () => ({ deviceId: 'A' }), getTask: () => task, configuration: { getProjectGrant: () => grant },
  }, 'review', () => true);
  t.after(() => dispatch.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  dispatch.importResult = async () => {
    if (++attempts === 4) return 'aha/remote-import/fixture';
    throw new Error('https://someone:private-secret@example.com denied');
  };
  task.status = 'snapshot-ready';
  notify();
  await Promise.resolve();
  await Promise.resolve();
  const view = dispatch.importStatus(task.id);
  assert.equal(view.status, 'failed');
  assert.doesNotMatch(view.error, /private-secret/);
  for (let i = 0; i < 8; i++) notify();
  assert.equal(attempts, 1);
  task.status = 'stopped';
  notify();
  for (const delay of [5_000, 15_000, 30_000]) {
    t.mock.timers.tick(delay);
    await Promise.resolve();
    await Promise.resolve();
  }
  t.mock.timers.tick(60_000);
  notify();
  assert.equal(attempts, 4);
  assert.deepEqual(dispatch.importStatus(task.id), { status: 'imported', branch: 'aha/remote-import/fixture' });
});

test('each settlement of the same snapshot wakes only the coordinator once across reconnect and restart', async t => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const oid = git(repo, 'rev-parse', 'HEAD');
  const draft = { tasks: { task: {
    id: 'task', projectId: 'project', requestId: 'origin-request', attemptId: 'attempt', sourceDeviceId: 'A',
    targetDeviceId: 'B', revision: 1, status: 'running', receivedAt: 1, snapshots: [], output: [], pendingFollowups: [],
    baseCommit: oid,
  } }, commands: {}, approvals: {} };
  let connected = true;
  let authorized = true;
  let timeline;
  let placement;
  const grant = { projectId: 'project', authorized: true, revision: 1, mount: { path: repo } };
  const project = { id: 'project', repositoryIdentity: { provider: 'none', initialCommit: oid, objectFormat: 'sha1' } };
  grant.mount = await inspectProjectMount(project, repo);
  const control = join(root, 'control');
  const firstRoot = join(root, '第一次 审查');
  const secondRoot = join(root, '第二次 审查');
  await mkdir(firstRoot);
  await mkdir(secondRoot);
  const db = await runtimeProfile(join(control, 'profile'));
  const initial = await CollaborationStorage.openRegistry(control, db.appState);
  initial.select(firstRoot);
  await initial.flush();
  const storage = await CollaborationStorage.openRegistry(control, db.appState);
  const sent = [];
  const dispatch = new RemoteSwarmDispatch({
    getStatus: () => ({ connected, deviceId: 'A' }),
    getTask: id => draft.tasks[id], getPeerWorkerRuntime: () => ({ timeline }),
    getSnapshot: () => ({ entities: { task: Object.values(draft.tasks), project: [project] } }),
    configuration: { storage, getProjectGrant: () => ({ ...grant, authorized }) },
    setBundleResultTarget: () => () => {}, subscribe: () => () => {},
    send: (...args) => { sent.push(args); },
  }, join(root, 'review'), () => true);
  t.after(() => dispatch.close());
  const settle = (requestId, status, text, extra) => {
    timeline = { turns: [{ items: [{ kind: 'message', role: 'assistant', text }] }] };
    const command = { protocol: 2, action: 'task.event', requestId, payload: {
      taskId: 'task', attemptId: 'attempt', status, ...extra,
    } };
    assert.equal(applyPeerDispatch(draft, { kind: 'dispatch.state', fromDeviceId: 'B', toDeviceId: 'A',
      scope: peerTaskScope('task', 'attempt'), payload: { command, taskId: 'task', attemptId: 'attempt', at: Date.now() } }), true);
  };
  const snapshot = { baseCommit: oid, snapshotOid: oid, branch: 'aha/remote/origin-request/' + oid.slice(0, 12) };
  const remote = { origin: () => 'source', attempt: () => 'attempt',
    dispatch: async input => { placement = input; return 'task'; },
    status: id => dispatch.status(id),
    assertCanSupplement: id => dispatch.assertCanSupplement(id),
    operate: (...args) => dispatch.operate(...args),
  };
  const { mesh: store } = await runtimeMesh(t, root);
  const swarm = new SwarmService({ store, remote });
  const session = await swarm.createSwarm({ repoPath: repo, title: 'Fixture', objective: 'Confirm remote receipt' });
  const caller = { role: 'coordinator', swarmId: session.id, name: 'coordinator', memberId: null };
  const member = await swarm.addMember(caller, { name: 'remote', cli: 'codex', brief: 'Do the checks', remoteDeviceId: 'B' });
  assert.match(placement.brief, /isolated worktree.*plain-text summary.*aha\.cmd/);
  assert.equal(member.brief, 'Do the checks');

  const waiting = swarm.boardWait(caller, { since: 0, timeoutMs: 20000 });
  settle('settle-one', 'snapshot-ready', 'Done @other @#private #12', snapshot);
  dispatch.importResults();
  swarm.refreshRemoteMembers();
  assert.equal(store.listPosts(session.id).length, 0);
  await waitFor(() => dispatch.importStatus('task')?.branch);
  swarm.refreshRemoteMembers();
  const [receipt] = await waiting;
  assert.equal(receipt.channel, 'main');
  assert.match(receipt.text, /@coordinator.*远端回执\n审查分支.*禁止自动合入.*\nDone @other @#private #12/);
  assert.deepEqual(receipt.mentions, ['coordinator']);
  assert.deepEqual(receipt.channelMentions, []);
  assert.deepEqual(receipt.refs, []);
  swarm.refreshRemoteMembers();
  assert.equal(store.listPosts(session.id).length, 1);
  await store.flushDurable();
  await swarm.dispose();
  store.close();

  const { mesh: reopened } = await runtimeMesh(t, root);
  const restarted = new SwarmService({ store: reopened, remote });
  t.after(async () => { await restarted.dispose(); reopened.close(); });
  restarted.refreshRemoteMembers();
  assert.equal(reopened.listPosts(session.id).length, 1);
  connected = false;
  restarted.refreshRemoteMembers();
  connected = true;
  restarted.refreshRemoteMembers();
  assert.equal(reopened.listPosts(session.id).length, 1);
  const branch = await waitFor(() => dispatch.importStatus('task')?.branch);
  const second = restarted.boardWait(caller, { since: receipt.seq, timeoutMs: 20000 });
  draft.tasks.task.status = 'running';
  settle('settle-two', 'snapshot-ready', 'Second', snapshot);
  dispatch.importResults();
  restarted.refreshRemoteMembers();
  assert.equal(reopened.listPosts(session.id).length, 1);
  await waitFor(() => dispatch.importStatus('task')?.branch);
  restarted.refreshRemoteMembers();
  assert.match((await second)[0].text, /审查分支.*禁止自动合入.*\nSecond/);
  assert.equal(await waitFor(() => dispatch.importStatus('task')?.branch), branch);
  restarted.refreshRemoteMembers();
  assert.equal(draft.tasks.task.snapshots.length, 1);
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/aha/remote-import'), branch);
  await writeFile(join(repo, 'changed.txt'), 'new');
  git(repo, 'add', 'changed.txt');
  git(repo, 'commit', '-qm', 'changed');
  const changed = git(repo, 'rev-parse', 'HEAD');
  storage.select(secondRoot);
  await storage.flush();
  dispatch.service.configuration.storage = await CollaborationStorage.openRegistry(control, db.appState);
  const middle = { ...snapshot, snapshotOid: changed, branch: 'aha/remote/origin-request/' + changed.slice(0, 12) };
  draft.tasks.task.status = 'running';
  settle('settle-middle', 'snapshot-ready', 'Changed', middle);
  dispatch.importResults();
  restarted.refreshRemoteMembers();
  const secondBranch = await waitFor(() => dispatch.importStatus('task')?.branch);
  assert.notEqual(secondBranch, branch);
  restarted.refreshRemoteMembers();
  draft.tasks.task.status = 'running';
  settle('settle-last', 'snapshot-ready', 'Restored', snapshot);
  dispatch.importResults();
  restarted.refreshRemoteMembers();
  assert.equal(await waitFor(() => dispatch.importStatus('task')?.branch), branch);
  settle('settle-middle', 'snapshot-ready', 'Changed', middle);
  settle('settle-last', 'snapshot-ready', 'Restored', snapshot);
  restarted.refreshRemoteMembers();
  assert.equal(draft.tasks.task.snapshotReceiptId, 'settle-last');
  assert.equal(draft.tasks.task.snapshots.at(-1).snapshotOid, oid);
  assert.equal(git(repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/aha/remote-import').split(/\r?\n/).length, 2);
  assert.equal(dispatch.status('task').resultOid, oid);
  draft.tasks.task.pendingFollowups.push({ id: 'next', delivered: false });
  assert.equal(dispatch.status('task').phase, 'queued');
  assert.equal(dispatch.status('task').receiptKey, undefined);
  assert.equal(dispatch.importStatus('task'), undefined);
  await assert.rejects(dispatch.resolveReview('task', 'attempt', oid));
  draft.tasks.task.pendingFollowups[0].delivered = true;
  delete draft.tasks.task.snapshotRound;
  draft.tasks.task.status = 'stopped';
  assert.equal(dispatch.status('task').resultOid, undefined);
  draft.tasks.task.status = 'snapshot-ready';
  draft.tasks.task.pendingFollowups = [];
  draft.tasks.task.snapshotRound = 0;
  const older = join(secondRoot, 'reviews', secondBranch.split('/').at(-1));
  const clean = () => dispatch.cleanReviews('task', 'attempt', oid);
  await assert.rejects(dispatch.cleanReviews('task', 'stale', oid));
  dispatch.reviewInUse = path => path === older;
  assert.deepEqual(await clean(), { removed: 0, kept: 1 });
  dispatch.reviewInUse = () => false;
  await writeFile(join(older, 'extra.bin'), 'keep');
  await writeFile(join(repo, '.git', 'info', 'exclude'), 'extra.bin\n');
  assert.deepEqual(await clean(), { removed: 0, kept: 1 });
  assert.equal(await readFile(join(older, 'extra.bin'), 'utf8'), 'keep');
  await unlink(join(older, 'extra.bin'));
  await writeFile(join(older, 'changed.txt'), 'edited');
  assert.deepEqual(await clean(), { removed: 0, kept: 1 });
  await writeFile(join(older, 'changed.txt'), 'new');
  assert.deepEqual(await clean(), { removed: 1, kept: 0 });
  assert.equal(git(repo, 'rev-parse', secondBranch), changed);
  await assert.rejects(stat(older), { code: 'ENOENT' });
  const review = join(firstRoot, 'reviews', branch.split('/').at(-1));
  const reimport = () => dispatch.importResult(repo, 'task', 'origin-request', snapshot, async () => {}, grant.mount.commonDirectory);
  const original = join(root, 'original');
  await rename(review, original);
  git(repo, 'clone', '--quiet', '--local', repo, review);
  await assert.rejects(reimport(), /不匹配/);
  await rename(review, join(root, 'other-clone'));
  await rename(original, review);
  await writeFile(join(review, 'local.txt'), 'user');
  draft.tasks.task.status = 'running';
  settle('settle-dirty', 'snapshot-ready', 'Same tree', snapshot);
  dispatch.importResults();
  assert.equal(dispatch.importStatus('task').branch, undefined);
  assert.match(await waitFor(() => dispatch.importStatus('task')?.error), /本机改动/);
  assert.equal(await readFile(join(review, 'local.txt'), 'utf8'), 'user');
  git(repo, 'worktree', 'move', review, join(root, 'moved'));
  await assert.rejects(reimport(), /不匹配/);
  authorized = false;
  assert.equal(dispatch.timeline('task'), null);
  const rejected = restarted.postMessage(caller, { text: '@remote this must not be sent' });
  assert.deepEqual(rejected.woke, []);
  assert.match(rejected.skipped[0].reason, /授权已撤销/);
  assert.deepEqual(sent, []);
  Object.assign(draft.tasks.task, { status: 'stop-unconfirmed', dispatchFailure: { message: 'exit pending' } });
  restarted.refreshRemoteMembers();
  assert.equal(restarted.status(session.id).members[0].state, 'working');
  assert.equal(restarted.status(session.id).members[0].lastError, 'exit pending');
  settle('settle-stop', 'stopped', 'Final', { exitConfirmed: true });
  restarted.refreshRemoteMembers();
  restarted.refreshRemoteMembers();
  assert.equal(reopened.listPosts(session.id).filter(post => post.from === 'host').length, 4);
  authorized = true;
  restarted.refreshRemoteMembers();
  assert.equal(reopened.listPosts(session.id).filter(post => post.from === 'host').length, 5);
});

test('Swarm prepares only safe local folders when cross-device execution is enabled', async t => {
  const root = tmpDir(t);
  const plain = join(root, 'plain');
  const empty = join(root, 'empty');
  await Promise.all([mkdir(plain), mkdir(empty)]);
  await writeFile(join(plain, 'untracked.txt'), 'untouched');
  git(empty, 'init', '-b', 'main');
  await writeFile(join(empty, 'staged.txt'), 'untouched');
  git(empty, 'add', 'staged.txt');
  const store = new SwarmStore();
  store.load();
  let enabled = false;
  const swarm = new SwarmService({ store, prepareRepository: async cwd => {
    if (!enabled) return false;
    await initializeLocalCollaborationRepository(cwd);
    return true;
  } });
  t.after(async () => { await swarm.dispose(); store.close(); });
  const create = repoPath => swarm.createSwarm({ repoPath, title: 'Fixture', objective: 'Initialize' });
  await assert.rejects(create(plain), /不是带提交/);
  await assert.rejects(stat(join(plain, '.git')), { code: 'ENOENT' });
  enabled = true;
  await create(plain);
  assert.equal(git(plain, 'status', '--short'), '?? untracked.txt');
  await create(empty);
  assert.equal(git(empty, 'diff', '--cached', '--name-only'), 'staged.txt');
  assert.equal(git(empty, 'ls-tree', '--name-only', 'HEAD'), '');
  const parent = makeRepo(root);
  const inner = join(parent, 'inner');
  await mkdir(inner);
  git(inner, 'init', '-b', 'main');
  await assert.rejects(create(inner), /父级/);
  await assert.rejects(create(root), /纯本地|不能自动/);
});

test('bundle and review import belong to the dispatch clone, with legacy and revoke checks', async t => {
  const root = tmpDir(t);
  const mountDir = await realpath(makeRepo(root));
  const sourceDir = join(root, 'source');
  const workerDir = join(root, 'worker');
  for (const directory of [sourceDir, workerDir]) {
    git(root, 'clone', '-q', mountDir, directory);
    git(directory, 'remote', 'remove', 'origin');
  }
  const base = git(mountDir, 'rev-parse', 'HEAD');
  const project = { id: 'project', repositoryIdentity: { provider: 'none', objectFormat: 'sha1', initialCommit: base } };
  const mount = await inspectProjectMount(project, mountDir);
  const sourceMount = await inspectProjectMount(project, sourceDir);
  const grant = { projectId: project.id, authorized: true, revision: 1, mount };
  let source = { projectId: project.id, mount: sourceMount };
  const task = { id: 'task', requestId: 'request', attemptId: 'attempt', projectId: project.id, baseCommit: base,
    sourceDeviceId: 'A', targetDeviceId: 'B', remoteDispatchId: 'session', status: 'running' };
  let resolveTarget, notify;
  const service = {
    getStatus: () => ({ connected: true, deviceId: 'A' }),
    getSnapshot: () => ({ entities: { project: [project], task: [task] } }),
    getTask: () => task, getDispatchSource: () => source, getDeviceMetricsName: () => 'B',
    configuration: { getProjectGrant: () => grant },
    setBundleResultTarget(fn) { resolveTarget = fn; return () => {}; },
    subscribe(fn) { notify = fn; return () => {}; },
  };
  const dispatch = new RemoteSwarmDispatch(service, join(root, 'review'), () => true);
  t.after(() => dispatch.close());

  const spec = { taskId: task.id, attemptId: task.attemptId, projectId: project.id, base };
  assert.equal(listOutgoingTasks(service)[0].projectRoot, sourceMount.path);
  const target = await resolveTarget('B', spec);
  assert.equal(target.path, sourceMount.path);
  source = undefined;
  assert.equal((await resolveTarget('B', spec)).path, mount.path);
  assert.equal(listOutgoingTasks(service)[0].projectRoot, mount.path);
  source = { projectId: project.id, mount: sourceMount };

  await writeFile(join(workerDir, 'remote.txt'), 'review me');
  git(workerDir, 'add', 'remote.txt');
  git(workerDir, '-c', 'user.email=worker@test.local', '-c', 'user.name=Worker', 'commit', '-qm', 'snapshot');
  const want = git(workerDir, 'rev-parse', 'HEAD');
  const id = '0'.repeat(32);
  const bundle = await createGitBundle(workerDir, id, want, [base], 1024 * 1024);
  await receiveGitBundle(bundle, { ...spec, id, want, purpose: 'result', route: 'relay',
    byteLength: bundle.length, sha256: bundleDigest(bundle) }, project.repositoryIdentity, target.path, true, target.current, target.validate);
  assert.equal(git(sourceDir, 'cat-file', '-t', want), 'commit');
  assert.throws(() => git(mountDir, 'cat-file', '-t', want));

  task.status = 'snapshot-ready';
  task.snapshots = [{ snapshotOid: want, baseCommit: base, attemptId: task.attemptId }];
  notify();
  const result = await waitFor(() => dispatch.importStatus(task.id)?.branch);
  assert.match(result, /^aha\/remote-import\//);
  assert.equal(git(sourceDir, 'rev-parse', result), want);
  const file = await dispatch.resolveReview(task.id, task.attemptId, want, 'remote.txt');
  assert.equal(await readFile(join(file.rootPath, file.relativePath), 'utf8'), 'review me');
  for (const bad of ['../remote.txt', '.git', join(mountDir, 'remote.txt'), 'missing.txt', 'file:///remote.txt']) {
    await assert.rejects(dispatch.resolveReview(task.id, task.attemptId, want, bad));
  }
  await assert.rejects(dispatch.resolveReview(task.id, 'old', want, 'remote.txt'));
  await assert.rejects(dispatch.resolveReview(task.id, task.attemptId, base, 'remote.txt'));
  grant.authorized = false;
  await assert.rejects(dispatch.resolveReview(task.id, task.attemptId, want, 'remote.txt'));
  grant.authorized = true;
  assert.equal(git(mountDir, 'for-each-ref', 'refs/heads/aha/remote-import'), '');

  task.status = 'running';
  git(sourceDir, 'remote', 'add', 'origin', 'https://github.com/fixture/other');
  await assert.rejects(resolveTarget('B', spec), /发起目录.*仓库身份/);
  assert.equal(listOutgoingTasks(service)[0].projectRoot, sourceMount.path);
  git(sourceDir, 'remote', 'remove', 'origin');
  grant.authorized = false;
  task.attemptId = 'new-attempt';
  task.status = 'stopped';
  task.snapshots[0].attemptId = task.attemptId;
  notify();
  await waitFor(() => dispatch.importStatus(task.id)?.error);
  assert.equal(listOutgoingTasks(service)[0].revoked, true);
  assert.equal(git(mountDir, 'for-each-ref', 'refs/heads/aha/remote-import'), '');
});


for (const change of ['none', 'revoked', 'identity', 'account']) {
  test('an import paused after a real fetch resumes only within the authorized scope: ' + change, async t => {
    const root = tmpDir(t);
    const { aRepo, bRepo, origin, remote } = await createDispatchRepositories(root);
    const base = git(aRepo, 'rev-parse', 'HEAD');
    const identity = { provider: 'github', owner: 'fixture', repo: 'remote-origin', initialCommit: base, objectFormat: 'sha1' };
    const project = { id: 'project', repositoryIdentity: identity, repository: { provider: 'github', canonicalUrl: origin } };
    const mount = await inspectProjectMount(project, aRepo);
    await writeFile(join(bRepo, 'remote.txt'), 'finished on B');
    git(bRepo, 'add', 'remote.txt');
    git(bRepo, '-c', 'user.name=Worker', '-c', 'user.email=worker@test.local', 'commit', '-qm', 'Remote result');
    const oid = git(bRepo, 'rev-parse', 'HEAD');
    const branch = 'aha/remote/request/' + oid.slice(0, 12);
    git(bRepo, 'push', remote, oid + ':refs/heads/' + branch);
    const { runNetworkGitCommand } = await import('../dist-electron/git/git-exec.js');
    const originalProtocol = process.env.GIT_ALLOW_PROTOCOL;
    process.env.GIT_ALLOW_PROTOCOL = 'file';
    t.after(() => {
      if (originalProtocol === undefined) delete process.env.GIT_ALLOW_PROTOCOL;
      else process.env.GIT_ALLOW_PROTOCOL = originalProtocol;
    });

    const task = { id: 'task', requestId: 'request', attemptId: 'attempt', projectId: project.id, baseCommit: base,
      sourceDeviceId: 'A', targetDeviceId: 'B', status: 'running',
      snapshots: [{ baseCommit: base, snapshotOid: oid, branch, attemptId: 'attempt' }] };
    const grant = { projectId: project.id, authorized: true, revision: 1, mount };
    const original = { hubUrl: 'https://hub.example.test', ownerId: 'owner' };
    let status = { connected: true, deviceId: 'A', account: original };
    let notify;
    let finished = Promise.withResolvers();
    const dispatch = new RemoteSwarmDispatch({
      getStatus: () => status, getTask: () => task,
      getSnapshot: () => status.connected ? { entities: { project: [project], task: [task] } } : undefined,
      getDispatchSource: () => ({ projectId: project.id, mount }),
      configuration: { getProjectGrant: () => status.connected ? grant : undefined },
      setBundleResultTarget: () => () => {}, subscribe: fn => { notify = fn; return () => {}; },
    }, join(root, 'reviews'), () => true, () => finished.resolve(), undefined, undefined,
    (args, options) => {
      assert.ok(args.includes('origin'));
      return runNetworkGitCommand(args.map(arg => arg === 'origin' ? remote : arg), options);
    });
    t.after(() => dispatch.close());
    const checkpoint = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const importResult = dispatch.importResult.bind(dispatch);
    let invocations = 0;
    dispatch.importResult = (...args) => {
      const validate = args[4];
      let validations = 0;
      const first = ++invocations === 1;
      args[4] = async () => {
        if (first && ++validations === 3) {
          checkpoint.resolve();
          await resume.promise;
        }
        await validate();
      };
      return importResult(...args);
    };
    task.status = 'snapshot-ready';
    notify();
    await Promise.race([checkpoint.promise, finished.promise.then(() => { throw new Error('Import did not reach the post-fetch checkpoint'); })]);
    assert.equal(git(aRepo, 'cat-file', '-t', oid), 'commit');
    status = { connected: false };
    notify();
    resume.resolve();
    await finished.promise;
    for (let i = 0; i < 5; i++) notify();
    assert.equal(invocations, 1);
    assert.equal(git(aRepo, 'for-each-ref', 'refs/heads/aha/remote-import'), '');
    if (change === 'revoked') Object.assign(grant, { authorized: false, revision: 2 });
    if (change === 'identity') git(aRepo, 'remote', 'set-url', 'origin', 'https://github.com/fixture/other');
    finished = Promise.withResolvers();
    if (change === 'none') task.status = 'running'; // A newer turn has begun while the prior snapshot is waiting.
    status = { connected: true, deviceId: 'A', account: change === 'account' ? { ...original, ownerId: 'other' } : original };
    notify();
    notify();
    await finished.promise;
    assert.equal(invocations, 2);
    const result = dispatch.importStatus(task.id);
    if (change === 'none') {
      assert.equal(result, undefined);
      assert.equal(dispatch.status(task.id).resultBranch, undefined);
      assert.equal(git(aRepo, 'for-each-ref', '--format=%(objectname)', 'refs/heads/aha/remote-import'), oid);
    } else {
      assert.equal(result.status, 'failed');
      assert.equal(git(aRepo, 'for-each-ref', 'refs/heads/aha/remote-import'), '');
    }
    notify();
    assert.equal(invocations, 2);
  });
}

test('lost worker stays occupied until reboot and exact delivered tree verification, including untracked payload', async t => {
  let events;
  const driver = { processExited: false, provider: 'codex', redactText: text => text,
    open: async () => 'fixture', startTurn: async () => ({ status: 'accepted' }), close: async () => {} };
  const { host, task, directory, service } = hostFixture(t, (_cli, _cwd, _permission, callbacks) => {
    events = callbacks;
    return driver;
  });
  await host.reconcile(task);
  const cwd = join(directory, 'worktree');
  const payload = Buffer.alloc(5 * 1024 * 1024, 42);
  await writeFile(join(cwd, 'payload.bin'), payload);
  service.transferGitBundle = async () => true;
  events.onTurnCompleted('turn', { turnId: 'turn', stopReason: 'completed' });
  service.getSnapshot = () => ({ entities: { task: [] } });
  service.getStatus = () => ({ deviceId: 'B', connected: true });
  await host.reconcile(task);
  assert.equal(task.status, 'snapshot-ready');
  await host.close();
  assert.equal(task.snapshots.at(-1).snapshotOid, task.snapshotOid);
  Object.assign(task, { bindingRevision: 1, stopRequested: true, receivedAt: Date.now() });
  service.getSnapshot = () => ({ entities: { task: [task] } });
  const restart = new RemoteWorkerHost(service, join(directory, '..'), () => true, () => assert.fail('replayed'));
  t.after(() => restart.close());
  await restart.job;
  assert.equal(task.status, 'stop-unconfirmed');
  assert.equal(receivedTaskState(task).occupied, true);
  const verify = () => restart.manage(task.id, task.attemptId, 'verify');
  await assert.rejects(verify(), /退出证据不足/);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + (uptime() + 120) * 1000);
  await writeFile(join(cwd, 'payload.bin'), 'modified');
  await assert.rejects(verify(), /未交付/);
  await writeFile(join(cwd, 'payload.bin'), payload);
  await writeFile(join(directory, 'unsaved'), 'busy');
  await assert.rejects(verify(), /待保存/);
  await unlink(join(directory, 'unsaved'));
  assert.equal(task.exitConfirmed, undefined);
  await verify();
  assert.equal(task.status, 'stopped');
  assert.equal(task.exitConfirmed, true);
  assert.equal(receivedTaskState(task).occupied, false);
  await assert.rejects(restart.manage(task.id, task.attemptId, 'release'), /发起端/);
  task.releaseRequested = true;
  await writeFile(join(cwd, 'late.txt'), 'do not remove');
  await assert.rejects(restart.manage(task.id, task.attemptId, 'release'), /未释放/);
  assert.equal(await readFile(join(cwd, 'late.txt'), 'utf8'), 'do not remove');
  await unlink(join(cwd, 'late.txt'));
  await restart.manage(task.id, task.attemptId, 'release');
  assert.equal(task.status, 'released');
  assert.equal(receivedTaskState(task).releaseRequested, false);
});

test('executor stops only its own standby worker, preserves capacity until exit and cannot request release', async t => {
  let callbacks;
  let exited = false;
  const { host, service, task, events, directory } = hostFixture(t, (_cli, _cwd, _perm, handlers) => {
    callbacks = handlers;
    return { provider: 'codex', redactText: text => text,
      open: async () => 'fixture', startTurn: async () => ({ status: 'accepted' }),
      get processExited() { return exited; }, async close() {} };
  });
  service.getSnapshot = () => ({ entities: { task: [task] } });
  await host.reconcile(task);
  service.transferGitBundle = async () => true;
  callbacks.onTurnCompleted('turn', { turnId: 'turn', stopReason: 'completed' });
  service.getStatus = () => ({ deviceId: 'B', connected: true });
  host.schedule();
  await host.job;
  assert.equal(task.status, 'snapshot-ready');
  assert.equal(host.hasCapacity(task), false);
  await assert.rejects(host.manage(task.id, 'older', 'stop'));
  service.getStatus = () => ({ deviceId: 'A', connected: true });
  await assert.rejects(host.manage(task.id, task.attemptId, 'stop'));
  service.getStatus = () => ({ deviceId: 'B', connected: true });
  await host.manage(task.id, task.attemptId, 'stop');
  assert.equal(task.status, 'stop-unconfirmed');
  assert.equal(host.hasCapacity(task), false);
  exited = true;
  callbacks.onExit();
  await host.job;
  assert.equal(task.status, 'stopped');
  assert.equal(host.hasCapacity(task), true);
  assert.ok(await stat(join(directory, 'worktree')));
  await assert.rejects(host.manage(task.id, task.attemptId, 'release'));
  assert.equal(events.some(e => e.action === 'task.control'), false);
});

for (const mode of ['crash', 'shutdown']) {
  test('unfinished turn survives ' + mode + ' and restart without a completion receipt', async t => {
    const driver = { processExited: false, provider: 'codex', redactText: text => text,
      open: async () => 'fixture', startTurn: async () => ({ status: 'accepted' }),
      async close() { this.processExited = true; } };
    const { host, task, directory, service, events } = hostFixture(t, () => driver);
    await host.reconcile(task);
    const cwd = join(directory, 'worktree');
    await writeFile(join(cwd, 'partial.txt'), mode);
    if (mode === 'crash') {
      driver.processExited = true;
      await host.reconcile(task);
    }
    await host.close();
    service.transferGitBundle = async () => assert.fail('unexpected publication');
    service.getSnapshot = () => ({ entities: { task: [task] } });
    service.getStatus = () => ({ deviceId: 'B', connected: true });
    const restart = new RemoteWorkerHost(service, join(directory, '..'), () => true, () => assert.fail('replayed'));
    t.after(() => restart.close());
    await restart.job;
    assert.equal(task.deliveryError.code, 'RESULT_RETAINED');
    assert.equal(events.some(row => row.status === 'snapshot-ready'), false);
    assert.equal(git(cwd, 'show', 'refs/worktree/aha-result:partial.txt'), mode);
    await restart.retainResult(task.id, task.attemptId);
    assert.equal(await restart.hasRecoveryBranch(task), true);
  });
}

for (const mode of ['normal', 'crossed', 'legacy', 'same-oid']) {
  test('release application evidence: ' + mode, () => {
    const id = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const baseCommit = 'a'.repeat(40);
    const snapshotOid = 'b'.repeat(40);
    const initial = { id, attemptId, baseCommit, receivedAt: 1, revision: 1, transport: 'peer',
      sourceDeviceId: 'A', targetDeviceId: 'B', status: 'running', snapshots: [], pendingFollowups: [] };
    const a = { tasks: { [id]: structuredClone(initial) }, commands: {} };
    const b = structuredClone(a);
    const send = (from, action, fields) => {
      let envelope;
      queuePeerDispatch({ transaction: fn => fn(from === 'A' ? a : b, { deviceId: from },
        (toDeviceId, scope, kind, payload) => { envelope = { fromDeviceId: from, toDeviceId, scope, kind, payload }; }) },
      { protocol: 2, requestId: crypto.randomUUID(), action, payload: { taskId: id, attemptId, ...fields } });
      return structuredClone(envelope);
    };
    const snapshot = () => send('B', 'task.event', { status: 'snapshot-ready', baseCommit, snapshotOid,
      branch: 'aha/remote/test/' + snapshotOid.slice(0, 12) });
    const first = snapshot();
    if (mode !== 'crossed') assert.equal(applyPeerDispatch(a, first), true);
    if (mode === 'same-oid') {
      const next = send('A', 'task.control', { operation: 'supplement', text: 'again', controlEpoch: 0 });
      assert.equal(applyPeerDispatch(b, next), true);
      const running = send('B', 'task.event', { status: 'running', deliveredFollowupIds: [next.payload.command.requestId] });
      assert.equal(applyPeerDispatch(a, running), true);
      snapshot();
    }
    const stop = send('A', 'task.control', { operation: 'stop' });
    if (mode === 'crossed') assert.equal(applyPeerDispatch(a, first), false);
    assert.equal(applyPeerDispatch(b, stop), true);
    assert.equal(a.tasks[id].snapshots.length, mode === 'crossed' ? 0 : 1);
    assert.equal(b.tasks[id].snapshots.length, 1);
    assert.equal(applyPeerDispatch(a, send('B', 'task.event', { status: 'stopped', exitConfirmed: true })), true);
    const release = send('A', 'task.control', { operation: 'release' });
    if (mode === 'legacy') delete release.payload.acceptedSnapshot;
    const restart = structuredClone(b);
    assert.equal(applyPeerDispatch(restart, release), true);
    assert.equal(restart.tasks[id].snapshotAccepted, mode === 'normal');
  });
}

test('GitHub publication preserves approved SSH target and safe broker and proxy only', async t => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const { discoverProject } = await import('../dist-electron/collaboration/project-identity.js');
  const original = process.env.GIT_CONFIG_GLOBAL;
  t.after(() => {
    if (original === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = original;
  });
  const config = join(root, 'isolated.gitconfig');
  await writeFile(config, '[credential]\n helper = manager\n[http]\n proxy = http://localhost:1\n[core]\n hooksPath = unwanted\n');
  process.env.GIT_CONFIG_GLOBAL = config;
  const url = 'https://github.com/fixture/repo';
  const ssh = 'git@github.com:fixture/repo.git';
  git(repo, 'remote', 'add', 'origin', url);
  git(repo, 'remote', 'set-url', '--push', 'origin', ssh);
  const snapshotOid = git(repo, 'rev-parse', 'HEAD');
  const branch = 'aha/remote/test/' + snapshotOid.slice(0, 12);
  const seen = [];
  await publishResult(repo, { branch, snapshotOid }, url, () => {}, async (args, { env }) => {
    seen.push(args[2]);
    assert.equal(env.GIT_CONFIG_VALUE_0, 'manager');
    assert.ok(Object.values(env).includes('http://localhost:1'));
    assert.ok(!Object.values(env).includes('unwanted'));
    return { exitCode: 0, stdout: snapshotOid + '\trefs/heads/' + branch };
  });
  assert.deepEqual(seen, [ssh, ssh]);
  assert.equal((await discoverProject(repo)).status, 'resolved');
  git(repo, 'config', 'url.https://github.com/other/repo.insteadOf', url);
  assert.equal((await discoverProject(repo)).status, 'identity-unresolved');
  git(repo, 'config', '--unset-all', 'url.https://github.com/other/repo.insteadOf');
  git(repo, 'config', '--add', 'remote.origin.url', url);
  assert.equal((await discoverProject(repo)).status, 'identity-unresolved');
});

test('bundle generation ignores inherited hooks and index redirection', async t => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const hooks = join(root, 'hooks');
  await mkdir(hooks);
  await writeFile(join(hooks, 'reference-transaction'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  git(repo, 'config', 'core.hooksPath', hooks);
  const head = git(repo, 'rev-parse', 'HEAD');
  assert.throws(() => git(repo, 'update-ref', 'refs/aha/check', head));
  const bytes = await createGitBundle(repo, 'f'.repeat(32), head, [], 1000000);
  assert.ok(bytes.byteLength > 0);
  assert.equal(git(repo, 'for-each-ref', 'refs/aha'), '');
});

test('reboot salvages a later interrupted turn, even with a temporary journal and renewed grant', async t => {
  const driver = { processExited: false, provider: 'codex', redactText: text => text,
    open: async () => 'fixture', startTurn: async () => ({ status: 'accepted' }), close: async () => {} };
  const { host, service, task, directory } = hostFixture(t, () => driver);
  await host.reconcile(task);
  const cwd = join(directory, 'worktree');
  git(cwd, 'update-ref', 'refs/worktree/aha-result', task.baseCommit);
  await writeFile(join(cwd, 'later.txt'), 'partial');
  await writeFile(join(directory, 'pending.tmp'), 'interrupted');
  Object.assign(task, { bindingRevision: 1, status: 'stop-unconfirmed', snapshotRound: 0,
    snapshots: [{ attemptId: task.attemptId, snapshotOid: task.baseCommit, baseCommit: task.baseCommit }] });
  service.configuration.getProjectGrant().revision++;
  await host.close();
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + (uptime() + 120) * 1000);
  service.getSnapshot = () => ({ entities: { task: [task] } });
  service.getStatus = () => ({ deviceId: 'B', connected: true });
  const restart = new RemoteWorkerHost(service, join(directory, '..'), () => true, () => assert.fail('replayed'));
  t.after(() => restart.close());
  await restart.job;
  await restart.manage(task.id, task.attemptId, 'verify');
  assert.equal(task.status, 'stopped');
  assert.equal(task.deliveryError.code, 'RESULT_RETAINED');
  await restart.retainResult(task.id, task.attemptId);
  assert.equal(git(cwd, 'show', restart.recoveryBranch(task) + ':later.txt'), 'partial');
  assert.equal(git(cwd, 'rev-parse', 'refs/aha/interrupted/' + task.baseCommit), task.baseCommit);
});

test('remote auto is capped by both device policy and approval grant, effort reaches the driver', async t => {
  for (const [allow, local, expected] of [[false, 'auto', 'ask'], [true, 'ask', 'ask'], [true, 'auto', 'auto']]) {
    let opened;
    const { host, service, task } = hostFixture(t, () => ({
      processExited: false, provider: 'codex', redactText: text => text,
      open: async options => { opened = options; return 'fixture'; },
      startTurn: async () => ({ status: 'accepted' }), async close() { this.processExited = true; },
    }));
    host.ceiling = () => ({ permissionMode: local, readOnly: false });
    task.taskContext.constraints = ['aha-workstream-v1:auto:write'];
    task.effort = 'high';
    service.configuration.getProjectGrant().allowOriginApproval = allow;
    await host.reconcile(task);
    assert.equal(opened.permission.permissionMode, expected);
    assert.equal(opened.effort, 'high');
  }
});

test('receipt failure never launches or retries a claimed attempt', async t => {
  const { host, service, task } = hostFixture(t, () => assert.fail('unexpected launch'));
  const send = service.send;
  service.send = (kind, payload) => kind === 'task.receipt' ? Promise.reject(new Error('interrupted')) : send(kind, payload);
  await host.reconcile(task);
  assert.equal(task.status, 'rejected');
  await host.reconcile(task);
  assert.equal(receivedTaskState(task).occupied, false);
});

test('first use declined before initializing a plain folder or sending an offer', async t => {
  const root = tmpDir(t);
  const service = { setBundleResultTarget: () => () => {}, subscribe: () => () => {}, getSnapshot: () => undefined,
    getStatus: () => ({ connected: true, deviceId: 'A' }), supportsWorkstreamWorker: () => true,
    send: () => assert.fail('unexpected send') };
  const dispatch = new RemoteSwarmDispatch(service, root, () => true, undefined, undefined, async () => false);
  t.after(() => dispatch.close());
  await assert.rejects(dispatch.dispatch({ cwd: root, cli: 'codex', deviceId: 'B' }), /未授权/);
  await assert.rejects(stat(join(root, '.git')), { code: 'ENOENT' });
});

test('reboot after receipt before worktree creation retires the empty claim without replay', async t => {
  const { service, task, directory, host } = hostFixture(t, () => assert.fail('replayed'));
  await host.close();
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'repo'), service.configuration.getProjectGrant().mount.path);
  Object.assign(task, { status: 'received', receivedAt: 1 });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + (uptime() + 120) * 1000);
  service.getSnapshot = () => ({ entities: { task: [task] } });
  service.getStatus = () => ({ deviceId: 'B', connected: true });
  const restart = new RemoteWorkerHost(service, join(directory, '..'), () => true, () => assert.fail('replayed'));
  t.after(() => restart.close());
  await restart.job;
  assert.equal(task.status, 'stop-unconfirmed');
  await restart.manage(task.id, task.attemptId, 'verify');
  assert.equal(task.status, 'stopped');
  task.releaseRequested = true;
  await restart.manage(task.id, task.attemptId, 'release');
  assert.equal(task.status, 'released');
});

test('revoking a queued offer retires its prompt and approval even after offline reauthorization', () => {
  const task = { id: 'task', projectId: 'project', attemptId: 'attempt', status: 'offered', targetDeviceId: 'B' };
  const peerOutbox = ['dispatch.offer', 'worker.runtime.reply'].map((kind, i) => ({
    kind, id: String(i), fromDeviceId: 'A', toDeviceId: 'B', seq: i + 1,
    payload: { taskId: task.id, attemptId: task.attemptId, privateText: 'retired' },
  }));
  const device = { deviceId: 'A', peerControl: { tasks: { task }, peerOutbox } };
  discardProjectSupplements(device, task.projectId);
  const saved = JSON.parse(JSON.stringify(device.peerControl));
  assert.deepEqual(saved.peerOutbox.map(row => row.payload), [{}, {}]);
  assert.equal(receivedTaskState(saved.tasks.task).occupied, false);
});

test('offline dispatch recovery uses only the persisted originating account, device and member', async t => {
  const { CollaborationState } = await import('../dist-electron/collaboration/state.js');
  const { CollaborationService } = await import('../dist-electron/collaboration/service.js');
  const db = await runtimeProfile(join(tmpDir(t), 'profile'));
  const initial = new CollaborationState(db.appState);
  const task = { id: 'task', requestId: 'member', sourceDeviceId: 'A', targetDeviceId: 'B' };
  await initial.updateDevice('owner', () => ({ deviceId: 'A', registrationRequestId: 'req', config: { acceptingTasks: false }, peerControl: { tasks: { task } } }));
  await initial.flush();
  const state = new CollaborationState(db.appState);
  await state.load();
  const lookup = (key, connection, device = 'B') =>
    CollaborationService.prototype.findLocalDispatch.call({ state, key, connection }, 'member', device);
  assert.equal(lookup('owner', {}), task.id);
  assert.equal(lookup('other', {}), null);
  assert.equal(lookup('owner', undefined), null);
  assert.equal(lookup('owner', {}, 'other'), null);
});

test('same repository identity in another clone requires confirmation before any transfer', async t => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const cwd = join(root, 'different');
  git(root, 'clone', '-q', repo, cwd);
  git(cwd, 'remote', 'remove', 'origin');
  const project = { id: 'project', repositoryIdentity: { provider: 'none', objectFormat: 'sha1',
    initialCommit: git(repo, 'rev-parse', 'HEAD') } };
  const grant = { authorized: true, mount: await inspectProjectMount(project, repo), revision: 1 };
  const service = { setBundleResultTarget: () => () => {}, subscribe: () => () => {},
    getSnapshot: () => ({ entities: { project: [project], task: [] } }),
    configuration: { getProjectGrant: () => grant, resolveProject: async () => grant },
    getStatus: () => ({ connected: true, deviceId: 'A' }), supportsWorkstreamWorker: () => true,
    async send(action) {
      assert.equal(action, 'project.resolve');
      return { status: 'sent', value: project };
    } };
  let asked;
  const dispatch = new RemoteSwarmDispatch(service, root, () => true, undefined, undefined,
    async path => { asked = path; return false; });
  t.after(() => dispatch.close());
  await assert.rejects(dispatch.dispatch({ cwd, cli: 'codex', deviceId: 'B' }), /未授权/);
  assert.equal(asked, await realpath(cwd));
});
