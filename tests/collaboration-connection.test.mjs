import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { assertHubSnapshot, assertHubEvent } from '../dist-electron/collaboration/protocol.js';
import { fixtureAvailable, hubRoot, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';

const hubSchema = join(hubRoot, 'contracts', 'collaboration', 'v2.schema.json');
test('App and sibling Hub v2 contracts have identical SHA-256', {
  skip: !process.env.AHASTUDIO_HUB_WORKTREE && !existsSync(hubSchema),
}, async () => {
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash(await readFile(new URL('../electron/collaboration/v2.schema.json', import.meta.url))),
    hash(await readFile(hubSchema)));
});

test('Ajv strict snapshots and events recognize dispatch task and notice variants', () => {
  const task = {
    id: 'task', revision: 1, title: 'Title', objective: 'Task', targetDeviceId: 'b',
    sourceDeviceId: 'a', projectId: 'project', resource: 'repository', attemptId: 'attempt',
    agentId: 'worker', status: 'snapshot-ready', dependencies: [], inputs: [],
    stopRequested: false, continueAllowed: true, pendingFollowups: [], evidence: [],
    snapshots: [{ snapshotOid: 'a'.repeat(40), baseCommit: 'b'.repeat(40), branch: 'aha/remote/r/aaaaaaaaaaaa' }],
  };
  const notice = {
    id: 'notice', revision: 1, route: 'notice', text: 'Result', sourceDeviceId: 'b',
    targetDeviceId: 'a', projectId: 'project', taskId: 'task', attemptId: 'attempt', createdAt: 1,
  };
  const entities = { device: [], project: [], binding: [], meeting: [], message: [notice],
    task: [task], approval: [], native: [], history: [], nativecontrol: [] };
  assertHubSnapshot({ protocol: 2, cursor: 2, entities });
  assert.throws(() => assertHubSnapshot({ protocol: 2, cursor: 2, entities: {
    ...entities, task: [{ ...task, projectId: undefined }],
  } }));
  for (const [kind, value] of [['task', task], ['message', notice]]) {
    const event = { protocol: 2, seq: 1, eventId: 'event', kind, value, id: value.id, revision: 1, occurredAt: 1 };
    assertHubEvent(event);
    assert.throws(() => assertHubEvent({ ...event, value: { ...value, targetDeviceId: undefined } }));
  }
});

test('real Hub registration survives a lost response and both Electron profiles resume with their original credentials', {
  skip: !fixtureAvailable, timeout: 65_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-collab-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const aPath = join(root, 'A');
  const bPath = join(root, 'B');
  await Promise.all([mkdir(aPath), mkdir(bPath)]);
  const hub = await startHub(t);
  const a = await startDevice(t, aPath);
  const b = await startDevice(t, bPath);
  await a.call('dropResponse', 'device.register');
  await assert.rejects(a.call('connect', hub.account, hub.token), /lost a committed response/);
  const disk = async profile => Object.values(JSON.parse(await readFile(join(profile, 'collaboration', 'connection.json'))).devices)[0];
  const intent = await disk(aPath);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const ready = device => until(() => device.call('getStatus'), result => result.connected);
  const [aStatus, bStatus] = await Promise.all([ready(a), ready(b)]);
  assert.equal(aStatus.deviceId, intent.deviceId);
  assert.equal((await disk(aPath)).registrationRequestId, intent.registrationRequestId);
  assert.equal(await a.call('posts', 'device.register'), 2);
  assert.notEqual(aStatus.deviceId, bStatus.deviceId);
  const { credential, deviceId } = await disk(aPath);
  const binding = { ownerId: hub.account.ownerId, serviceUrl: hub.account.hubUrl, deviceId };
  assert.equal(await a.call('decrypt', credential.cipher, binding, credential.metadata), true);
  for (const field of ['ownerId', 'serviceUrl', 'deviceId']) {
    await assert.rejects(a.call('decrypt', credential.cipher, { ...binding, [field]: 'different' }, credential.metadata), /mismatch/);
  }
  await assert.rejects(b.call('decrypt', credential.cipher, binding, credential.metadata), /mismatch/);
  await Promise.all([a.close(), b.close()]);
  const aRestarted = await startDevice(t, aPath);
  const bRestarted = await startDevice(t, bPath);
  await Promise.all([aRestarted.call('connect', hub.account), bRestarted.call('connect', hub.account)]);
  const [aResumed, bResumed] = await Promise.all([ready(aRestarted), ready(bRestarted)]);
  assert.equal(aResumed.deviceId, aStatus.deviceId);
  assert.equal(bResumed.deviceId, bStatus.deviceId);
  assert.ok(aResumed.generation > aStatus.generation);
  assert.equal(await aRestarted.call('posts', 'device.register'), 0);
  const ids = (await aRestarted.call('getSnapshot')).entities.device.map(d => d.id);
  assert.equal(ids.filter(id => id === aStatus.deviceId).length, 1);
  assert.equal(ids.length, 4); // The Hub fixture provides two seed identities.
  await aRestarted.call('holdSnapshot');
  await aRestarted.call('connect', hub.account);
  await until(() => aRestarted.call('snapshotHeld'));
  await aRestarted.call('connect', hub.account);
  const renewed = await ready(aRestarted);
  const projected = await aRestarted.call('getSnapshot');
  await aRestarted.call('releaseSnapshot');
  assert.equal((await aRestarted.call('getStatus')).generation, renewed.generation);
  assert.ok((await aRestarted.call('getSnapshot')).cursor >= projected.cursor);
  await hub.restart();
  const reconnected = await until(() => aRestarted.call('getStatus'), state => state.connected && state.generation > renewed.generation);
  assert.equal(reconnected.deviceId, aStatus.deviceId);
});
