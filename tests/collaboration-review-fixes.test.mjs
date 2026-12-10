import assert from 'node:assert/strict';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { RemoteSwarmDispatch } from '../dist-electron/collaboration/remote-swarm-dispatch.js';
import { RemoteWorkerHost, remoteWorkerClis } from '../dist-electron/collaboration/remote-worker-host.js';
import { listOutgoingTasks } from '../dist-electron/collaboration/remote-task-view.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { git, makeRepo, tmpDir } from './helpers/workstream-harness.mjs';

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
  assert.deepEqual(remoteWorkerClis(['opencode', 'pi', 'codex', 'claude', 'antigravity', 'grok']), ['codex', 'claude', 'antigravity', 'grok']);
});

test('Swarm broadcasts remote changes once and counts an offered member as working', () => {
  const events = [];
  const member = { id: 'member', name: 'worker', remoteTaskId: 'task', state: 'waiting' };
  let status = { status: 'offered', text: null };
  const devices = { devices: [] };
  const session = { id: 'swarm', nextSeq: 1, budget: {} };
  const swarm = new SwarmService({
    store: { getSession: () => session, listSessions: () => [session],
      listMembers: () => [{ ...member, pendingWakeSeqs: [] }] },
    remote: { status: () => status, listDevices: () => devices },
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
      else Object.assign(task, payload);
      return { status: 'sent' };
    },
  };
  const host = new RemoteWorkerHost(service, join(root, 'intents'), () => true, launch);
  t.after(() => host.close());
  return { host, task, service, events, directory: host.intentDirectory(task) };
}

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

for (const mode of ['turn throws', 'transfer throws', 'no fallback']) {
  test('remote worker reports ' + mode + ' once, then permits release', async t => {
    let exited = false;
    const { host, task, service, events } = hostFixture(t, (_cli, _cwd, _permission, callbacks) => ({
      provider: 'codex', get processExited() { return exited; }, redactText: value => value,
      open: async () => 'fixture',
      async close() { exited = true; },
      async startTurn({ turnKey }) {
        if (mode === 'turn throws') throw new Error('turn rejected');
        callbacks.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed' });
        return { status: 'accepted' };
      },
    }));
    let transfers = 0;
    service.transferGitBundle = async () => {
      transfers++;
      if (mode === 'transfer throws') throw new Error('transfer rejected');
      return false;
    };
    await host.reconcile(task);
    await host.reconcile(task);
    await host.reconcile(task);
    assert.equal(task.status, 'failed');
    assert.equal(task.exitConfirmed, true);
    assert.equal(task.dispatchFailure.code, mode === 'turn throws' ? 'TURN_FAILED' : 'RESULT_DELIVERY_FAILED');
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
    getSnapshot: () => ({ entities: { task: [task] } }),
    getStatus: () => ({ deviceId: 'A' }), getTask: () => task, configuration: { getProjectGrant: () => grant },
  }, 'review', () => true);
  t.after(() => dispatch.close());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let attempts = 0;
  dispatch.importResult = async () => { attempts++; throw new Error('https://someone:private-secret@example.com denied'); };
  task.status = 'snapshot-ready';
  notify();
  await Promise.resolve();
  await Promise.resolve();
  const view = dispatch.importStatus(task.id);
  assert.equal(view.status, 'failed');
  assert.doesNotMatch(view.error, /private-secret/);
  for (let i = 0; i < 8; i++) notify();
  assert.equal(attempts, 1);
  for (const delay of [5_000, 15_000, 30_000]) {
    t.mock.timers.tick(delay);
    await Promise.resolve();
    await Promise.resolve();
  }
  t.mock.timers.tick(60_000);
  notify();
  assert.equal(attempts, 4);
});
