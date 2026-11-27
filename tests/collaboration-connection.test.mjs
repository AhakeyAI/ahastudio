import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { safeStorage } from 'electron';
import { assertHubSnapshot, assertHubEvent } from '../dist-electron/collaboration/protocol.js';
import { CollaborationService } from '../dist-electron/collaboration/service.js';
import { fixtureAvailable, hubRoot, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';

const hubSchema = join(hubRoot, 'contracts', 'collaboration', 'v2.schema.json');

test('account registration uses the issued token and preserves the recovery code when device connection fails', async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-account-register-'));
  const requests = [];
  let registrationStatus = 200;
  const service = new CollaborationService({
    userData: root,
    async fetch(url, init) {
      requests.push({ route: new URL(url).pathname, authorization: init.headers.Authorization });
      if (!url.endsWith('/v2/auth/register')) throw new Error('device connection failed');
      return Response.json({
        owner_id: 'test-owner', control_token: 'test-token', recovery_code: 'test-one-time-code',
      }, { status: registrationStatus });
    },
  });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const result = await service.registerAccount('https://hub.example', 'test-owner', 'test-password');
  assert.equal(result.recoveryCode, 'test-one-time-code');
  assert.match(result.connectionError, /本机设备连接失败/);
  assert.deepEqual(requests, [
    { route: '/v2/auth/register', authorization: undefined },
    { route: '/api/collaboration/v2/commands', authorization: 'Bearer test-token' },
  ]);
  const state = await readFile(join(root, 'collaboration', 'connection.json'), 'utf8');
  assert.doesNotMatch(state, /test-one-time-code|test-password|test-token/);
  registrationStatus = 409;
  await assert.rejects(service.registerAccount('https://hub.example', 'test-owner', 'test-password'), /账号名不可用/);
});
test('App and sibling Hub v2 contracts have identical SHA-256', {
  skip: !process.env.AHASTUDIO_HUB_WORKTREE && !existsSync(hubSchema),
}, async () => {
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(hash(await readFile(new URL('../electron/collaboration/v2.schema.json', import.meta.url))),
    hash(await readFile(hubSchema)));
});

test('an empty real Hub accepts registration and a second device with the same account without persisting account secrets', {
  skip: !fixtureAvailable, timeout: 90_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-empty-hub-registration-'));
  const devices = [];
  t.after(async () => {
    await Promise.allSettled(devices.map(device => device.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const hub = await startHub(t, { empty: true });
  const url = hub.account.hubUrl;
  const a = await startDevice(t, join(root, 'A'));
  devices.push(a);
  const b = await startDevice(t, join(root, 'B'));
  devices.push(b);
  const password = 'fixture-only-registration-password';
  await assert.rejects(a.call('registerAccount', url, 'a', password), /账号须为/);
  await assert.rejects(a.call('registerAccount', url, 'paired-device', 'short'), /密码须为/);
  assert.equal(await a.call('posts', 'auth.register'), 0);

  const signup = await a.call('registerAccount', url, 'paired-device', password);
  assert.ok(signup.recoveryCode);
  assert.equal(signup.connectionError, undefined);
  const aStatus = await until(() => a.call('getStatus'), status => status.connected);
  await assert.rejects(b.call('registerAccount', url, 'Paired-Device', password), /账号名不可用/);
  assert.equal(await b.call('posts', 'auth.register'), 1);
  await b.call('signIn', url, 'paired-device', password);
  const bStatus = await until(() => b.call('getStatus'), status => status.connected);
  assert.equal(aStatus.account.ownerId, bStatus.account.ownerId);
  assert.ok(aStatus.deviceId && bStatus.deviceId);
  assert.notEqual(aStatus.deviceId, bStatus.deviceId);
  await Promise.all(devices.map(device => device.close()));

  const secrets = [signup.recoveryCode, password].flatMap(secret =>
    [Buffer.from(secret, 'utf8'), Buffer.from(secret, 'utf16le')]);
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const contents = await readFile(join(entry.parentPath, entry.name));
    assert.equal(secrets.some(secret => contents.includes(secret)), false, entry.name + ' persisted an account secret');
  }
});

test('registration recovery preserves the identity and replays the original command', {
  skip: !fixtureAvailable, timeout: 90_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-registration-recovery-'));
  const devices = [];
  t.after(async () => {
    await Promise.allSettled(devices.map(device => device.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const hub = await startHub(t);
  const ready = device => until(() => device.call('getStatus'), status => status.connected);
  const launch = async profile => {
    const device = await startDevice(t, profile);
    devices.push(device);
    return device;
  };
  for (const scenario of ['crash', 'updated', 'legacy']) {
    const profile = join(root, scenario);
    await mkdir(profile);
    const path = join(profile, 'collaboration', 'connection.json');
    const read = async () => JSON.parse(await readFile(path, 'utf8'));
    const local = async () => Object.values((await read()).devices)[0];
    let device = await launch(profile);
    if (scenario === 'crash') {
      await device.call('holdIdentity');
      await device.call('startConnect', hub.account, hub.token);
      await until(() => local().catch(() => undefined), entry => Boolean(entry?.credential));
      await device.kill();
    } else {
      await device.call('connect', hub.account, hub.token);
      await ready(device);
      if (scenario === 'updated') await device.call('configuration.configureDevice', true, 3);
      await device.close();
      const saved = await read();
      const entry = Object.values(saved.devices)[0];
      if (scenario === 'legacy') delete entry.registrationCommand;
      else entry.credential.cipher = Buffer.from('invalid encrypted credential').toString('base64');
      await writeFile(path, JSON.stringify(saved));
    }
    const saved = await local();
    device = await launch(profile);
    const offline = await device.call('connect', hub.account);
    assert.equal(offline.connected, false);
    assert.equal(offline.loginRequired, scenario === 'legacy' ? 'register' : 'sign-in');
    if (scenario !== 'legacy') assert.deepEqual((await local()).credential, saved.credential);
    await device.call('signIn', hub.account.hubUrl, 'station-test', 'test-password-123');
    const status = await ready(device);
    if (scenario === 'legacy') {
      assert.notEqual(status.deviceId, saved.deviceId);
      assert.notEqual((await local()).registrationRequestId, saved.registrationRequestId);
    } else {
      assert.equal(status.deviceId, saved.deviceId);
      assert.deepEqual((await local()).registrationCommand, saved.registrationCommand);
      await until(() => device.call('posts', 'device.update'));
    }
    const rows = (await device.call('getSnapshot')).entities.device;
    assert.equal(rows.filter(row => row.id === saved.deviceId).length, 1);
    assert.equal(rows.length, { crash: 3, updated: 4, legacy: 6 }[scenario]);
    if (scenario === 'updated') {
      const row = rows.find(row => row.id === saved.deviceId);
      assert.equal(row.acceptingTasks, true);
      assert.equal(row.maxConcurrency, 3);
      assert.equal(saved.registrationCommand.payload.config.acceptingTasks, false);
    }
    await device.close();
  }
});

for (const scenario of ['retry', 'unauthorized', 'disconnect']) {
  test('saved device restoration handles ' + scenario, async t => {
    const storage = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptStringAsync: async value => Buffer.from(value),
      decryptStringAsync: async bytes => ({ result: bytes.toString() }),
    };
    const descriptors = Object.getOwnPropertyDescriptors(safeStorage);
    Object.assign(safeStorage, storage);
    t.after(() => {
      for (const name of Object.keys(storage)) {
        if (descriptors[name]) Object.defineProperty(safeStorage, name, descriptors[name]);
        else delete safeStorage[name];
      }
    });
    const root = await mkdtemp(join(tmpdir(), 'aha-restore-'));
    const account = { hubUrl: 'http://127.0.0.1:1', ownerId: 'fixture-owner' };
    const states = [];
    let deviceId;
    let identityCalls = 0;
    let restoring = false;
    const service = new CollaborationService({
      userData: root, allowLoopback: true, onStatus: status => states.push(status),
      async fetch(url, init) {
        if (url.endsWith('/commands')) {
          deviceId = JSON.parse(init.body).payload.deviceId;
          return Response.json({ value: { device: { id: deviceId }, deviceToken: 'fixture-device' } });
        }
        assert.ok(url.endsWith('/identity'));
        if (restoring) {
          identityCalls++;
          if (scenario === 'unauthorized') return new Response(null, { status: 401 });
          if (identityCalls === 1) throw new TypeError('fixture network unavailable');
        }
        return Response.json({ ownerId: account.ownerId, deviceId });
      },
    });
    t.after(async () => {
      await service.close();
      await rm(root, { recursive: true, force: true });
    });
    await service.connect(account, 'fixture-control');
    service.disconnect();
    const path = join(root, 'collaboration', 'connection.json');
    const before = await readFile(path, 'utf8');
    states.length = 0;
    restoring = true;
    const status = await service.connect(account);
    assert.equal(status.deviceId, deviceId);
    if (scenario === 'unauthorized') {
      assert.equal(status.loginRequired, 'sign-in');
      assert.equal(status.loginReason, 'identity-rejected');
      assert.equal(await readFile(path, 'utf8'), before);
    } else {
      assert.equal(status.hubUnreachable, true);
      assert.equal(status.loginRequired, undefined);
      if (scenario === 'disconnect') {
        service.disconnect();
        await new Promise(resolve => setTimeout(resolve, 650));
        assert.equal(identityCalls, 1);
      } else {
        await until(() => identityCalls, calls => calls === 2);
      }
      assert.ok(states.every(state => !state.loginRequired));
    }
  });
}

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
