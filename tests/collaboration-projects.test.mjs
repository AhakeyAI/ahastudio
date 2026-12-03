import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';

const ready = device => until(() => device.call('getStatus'), result => result.connected);

test('auto-prepare defaults allow origin approval and explicit legacy configuration validates GitHub login', {
  skip: !fixtureAvailable, timeout: 45_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-project-preferences-'));
  const devices = [];
  t.after(async () => {
    await Promise.allSettled(devices.map(device => device.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const hub = await startHub(t);
  const profile = join(root, 'B');
  let b = await startDevice(t, profile);
  devices.push(b);
  await b.call('connect', hub.account, hub.token);
  await ready(b);
  const defaults = await b.call('configuration.getAutoPrepare');
  assert.equal(defaults.enabled, false);
  assert.ok(defaults.directory.endsWith(join('AhaStation', 'repos')));
  assert.equal(defaults.allowRemotePush, true);
  assert.equal(defaults.allowOriginApproval, true);
  const settings = { enabled: true, directory: join(root, 'managed'), allowRemotePush: true, allowOriginApproval: false };
  await assert.rejects(b.call('configuration.configureAutoPrepare', settings), /gh auth login/);
  assert.equal((await b.call('configuration.getAutoPrepare')).enabled, false);
  await b.call('setFixtureGitHub', { login: 'fixture' });
  const enabled = await b.call('configuration.configureAutoPrepare', settings);
  assert.deepEqual(enabled, { ...settings, revision: 1 });
  assert.deepEqual(await b.call('fixtureGitHubCalls'), [
    ['auth', 'status', '--hostname', 'github.com', '--active'],
    ['auth', 'status', '--hostname', 'github.com', '--active'],
  ]);
  await b.close();
  b = await startDevice(t, profile);
  devices.push(b);
  await b.call('connect', hub.account);
  await ready(b);
  assert.deepEqual(await b.call('configuration.getAutoPrepare'), enabled);
});

test('device slots and repository permissions are published, preserved and revoked on the real Hub', {
  skip: !fixtureAvailable, timeout: 70_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-project-'));
  const devices = [];
  t.after(async () => {
    await Promise.allSettled(devices.map(device => device.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const launch = async profile => {
    const device = await startDevice(t, profile);
    devices.push(device);
    return device;
  };
  const [aPath, bPath, repo, plain] = ['A', 'B', 'repo', 'plain'].map(name => join(root, name));
  await Promise.all([aPath, bPath, repo, plain].map(path => mkdir(path)));
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore', windowsHide: true });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '--allow-empty', '-qm', 'Initial');
  git('remote', 'add', 'origin', 'git@github.com:Fixture/Repo.git');

  const hub = await startHub(t);
  const a = await launch(aPath);
  let b = await launch(bPath);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, bStatus] = await Promise.all([ready(a), ready(b)]);
  await b.call('configuration.configureDevice', true, 1);
  const readBinding = async () => (await a.call('getSnapshot'))?.entities.binding.find(binding =>
    binding.projectId === project.id && binding.deviceId === bStatus.deviceId);
  const addProject = (name, repository) => a.call('send', 'project.create', {
    config: { name, repository: { provider: 'github', canonicalUrl: repository } },
  });
  const { value: project } = await addProject('Repo', 'https://github.com/fixture/repo');
  const { value: foreign } = await addProject('Foreign', 'https://github.com/fixture/foreign');
  await until(() => b.call('configuration.listProjects'), rows => rows.some(row => row.projectId === foreign.id));
  await assert.rejects(b.call('configuration.authorizeProject', foreign.id, repo), /仓库地址与共享项目不符/);
  await assert.rejects(b.call('configuration.authorizeProject', project.id, plain), /缺少可核对的 GitHub 仓库身份/);

  const granted = await b.call('configuration.authorizeProject', project.id, repo);
  assert.equal(granted.allowRemotePush, false);
  const initial = await until(readBinding, row => row?.state === 'ready');
  assert.equal(initial.allowRemotePush, false);
  const pushed = await b.call('configuration.authorizeProject', project.id, repo, true);
  const published = await until(readBinding, row => row?.allowRemotePush === true);
  assert.equal(published.bindingRevision, pushed.revision);
  await b.close();
  b = await launch(bPath);
  await b.call('connect', hub.account);
  await ready(b);
  assert.equal((await b.call('configuration.resolveProject', project.id)).allowRemotePush, true);

  const payload = { task: 'Run fixture', taskTitle: 'Fixture', role: 'tester', model: null, effort: null,
    targetDeviceId: bStatus.deviceId, agentId: 'fixture', projectId: project.id, taskVersion: 1, baseCommit: 'a'.repeat(40) };
  const task = (await a.call('send', 'dispatch.create', payload)).value;
  await assert.rejects(a.call('send', 'dispatch.create', payload), { code: 'TARGET_AT_CAPACITY' });
  const revoked = await b.call('configuration.revokeProject', project.id);
  const unbound = await until(readBinding, row => row?.state === 'unbound');
  assert.equal(unbound.bindingRevision, pushed.revision + 1);
  assert.equal(unbound.bindingRevision, revoked.revision);
  assert.equal(unbound.allowRemotePush, false);
  await assert.rejects(b.call('configuration.resolveProject', project.id), /没有当前本机授权/);
  await assert.rejects(b.call('send', 'task.receipt', {
    taskId: task.id, attemptId: task.attemptId, bindingRevision: pushed.revision,
  }), { code: 'TASK_STOP_REQUESTED' });
  const renewed = await b.call('configuration.authorizeProject', project.id, repo);
  assert.equal(renewed.revision, revoked.revision + 1);
  const next = (await a.call('send', 'dispatch.create', payload)).value;
  const base = { taskId: next.id, attemptId: next.attemptId };
  await assert.rejects(b.call('send', 'task.receipt', { ...base, bindingRevision: pushed.revision }),
    { code: 'BINDING_REVISION_CONFLICT' });
  assert.equal((await b.call('send', 'task.receipt', { ...base, bindingRevision: renewed.revision })).value.status, 'received');
});
