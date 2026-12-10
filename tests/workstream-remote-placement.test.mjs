import assert from 'node:assert/strict';
import test from 'node:test';
import { git, makeRepo, makeRuntime, tmpDir } from './helpers/workstream-harness.mjs';

test('Workstream remote placement persists its identity and never starts a local driver or worktree', async t => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const actions = [];
  let devices = { devices: [], reason: 'disabled' };
  const remote = {
    async dispatch(input) { actions.push(input); return 'peer-task'; },
    timeline: () => null,
    listDevices: () => devices,
    status: () => ({ status: 'snapshot-ready', text: 'Remote summary' }),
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
});
