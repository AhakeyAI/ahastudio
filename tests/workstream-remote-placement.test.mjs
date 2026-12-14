import assert from 'node:assert/strict';
import test from 'node:test';
import { RemoteSwarmDispatch } from '../dist-electron/collaboration/remote-swarm-dispatch.js';
import { git, makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

test('pending and failed remote placements never resume locally, including after restart without the service', async t => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const gate = Promise.withResolvers();
  const remote = { dispatch: () => gate.promise, operate: t.mock.fn() };
  const rt = await makeRuntime(t, { root, repo, extra: { remote } });
  const caller = rt.service.personCaller(rt.ws.id);
  const args = { handle: 'away', cli: 'codex', brief: 'remote only', readOnly: true };
  for (const remoteDeviceId of [' ', 123, null]) {
    await assert.rejects(rt.service.spawnAgent(caller, { ...args, remoteDeviceId }), /设备 ID/);
  }
  const pending = rt.service.spawnAgent(caller, { ...args, remoteDeviceId: 'offline' });
  const find = store => store.listAgents(rt.ws.id).find(agent => agent.handle === 'away');
  await waitFor(() => find(rt.store));
  const sessionId = find(rt.store).id;
  async function check({ service, drivers, store }) {
    assert.equal(find(store).remoteDeviceId, 'offline');
    await assert.rejects(service.sendMessage(caller, { sessionId, message: 'hello' }), /远端任务/);
    await assert.rejects(service.handoffAgent(caller, { sessionId, targetCli: 'claude' }), /远端 Agent/);
    await assert.rejects(service.interruptAgent(caller, { sessionId }), /远端任务/);
    assert.throws(() => service.runner.enqueueMessage(rt.ws.id, sessionId, 'wake'), /远端 Agent/);
    service.runner.pump(sessionId);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(drivers.length, 0);
  }
  await check(rt);
  gate.reject(new Error('offline'));
  await assert.rejects(pending, /offline/);
  await check(rt);
  await rt.close();
  await check(await makeRuntime(t, { root, repo, workstreamId: rt.ws.id }));
  assert.equal(remote.operate.mock.callCount(), 0);
});

test('Workstream remote placement persists its identity and never starts a local driver or worktree', async t => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const actions = [];
  let devices = { devices: [], reason: 'disabled' };
  let status = { status: 'snapshot-ready', text: 'Remote summary' };
  const remote = {
    async dispatch(input) { actions.push(input); return 'peer-task'; },
    timeline: () => null,
    listDevices: () => devices,
    status: () => status,
    async operate(...args) { actions.push(args); },
  };
  const { store, ws, service, drivers } = await makeRuntime(t, {
    root, repo, availableClis: [],
    autonomy: { memberCeiling: { policy: 'workspace-write', permission: { permissionMode: 'accept-edits', readOnly: false } } },
    extra: { remote },
  });
  const caller = service.personCaller(ws.id);
  assert.deepEqual(service.listAgents(caller).remoteDevices, { devices: [], reason: 'disabled' });
  devices = { devices: [{ deviceId: 'device-b', name: 'B', maxSlots: 1, availableSlots: 1, agents: ['codex'], transportPath: 'lan-direct' }] };
  assert.deepEqual(service.listAgents(caller).remoteDevices, devices);
  const original = git(repo, 'worktree', 'list', '--porcelain');
  const dispatched = await service.spawnAgent(caller, {
    handle: 'remote', cli: 'codex', brief: 'Check the project', remoteDeviceId: 'device-b', readOnly: true,
  });
  assert.equal(store.getAgent(ws.id, dispatched.agentId).remoteTaskId, 'peer-task');
  assert.equal(actions[0].deviceId, 'device-b');
  assert.equal(actions[0].permission.readOnly, true);
  assert.equal(drivers.length, 0);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain'), original);
  const agent = service.listAgents(caller).agents.find(row => row.id === dispatched.agentId);
  assert.equal(agent.lastTurnText, 'Remote summary');
  await service.sendMessage(caller, { sessionId: dispatched.agentId, message: 'first\nsecond' });
  assert.deepEqual(actions.at(-1), ['peer-task', 'supplement', undefined, '@user：first\nsecond']);
  await service.interruptAgent(caller, { sessionId: dispatched.agentId });
  assert.deepEqual(actions.at(-1), ['peer-task', 'stop']);
  const task = { id: 'peer-task', status: 'snapshot-ready', attemptId: 'attempt', projectId: 'project',
    sourceDeviceId: 'A', targetDeviceId: 'B', receivedAt: 1 };
  const dispatch = new RemoteSwarmDispatch({
    setBundleResultTarget: () => () => {}, subscribe: () => () => {}, getSnapshot: () => undefined,
    getStatus: () => ({ connected: true, deviceId: 'A' }), getTask: () => task,
    configuration: { getProjectGrant: () => ({ authorized: false }) },
    send: (...args) => actions.push(args),
  }, '', () => true);
  t.after(() => dispatch.close());
  remote.operate = (...args) => dispatch.operate(...args);
  const beforeRejection = actions.length;
  await assert.rejects(service.sendMessage(caller, { sessionId: dispatched.agentId, message: 'after revoke' }), /授权已撤销/);
  assert.equal(actions.length, beforeRejection);
  status = { status: 'failed', text: null, error: 'Remote error' };
  service.refreshRemoteAgents();
  assert.equal(store.getAgent(ws.id, dispatched.agentId).lastError, 'Remote error');
});
