import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';

const connected = device => until(() => device.call('getStatus'), row => row.connected);
const resource = 'repos/fixture/remote-origin';
const repository = { owner: { type: 'User', login: 'fixture' }, full_name: 'fixture/remote-origin',
  private: true, permissions: { push: true } };
const knownGitHub = { login: 'fixture', repositories: { [resource]: repository } };

test('a new private repository becomes dispatchable only after B clones and authorizes it', {
  skip: !fixtureAvailable, timeout: 90_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-auto-repo-'));
  const devices = [];
  let releaseRepository;
  t.after(async () => {
    await releaseRepository?.().catch(() => {});
    await Promise.allSettled(devices.map(device => device.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const { aRepo, bRepo, origin, environment } = await createDispatchRepositories(root, { cloneForB: false });
  await assert.rejects(access(bRepo), { code: 'ENOENT' });
  const hub = await startHub(t);
  const gitEnvironment = { ...environment, GIT_ALLOW_PROTOCOL: 'file' };
  const a = await startDevice(t, join(root, 'A'), gitEnvironment);
  const b = await startDevice(t, join(root, 'B'), gitEnvironment);
  devices.push(a, b);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, status] = await Promise.all([connected(a), connected(b)]);
  await a.call('startOrchestration', aRepo);
  await b.call('configuration.configureDevice', true, 1);
  await b.call('setFixtureGitHub', { ...knownGitHub, holdRepository: resource });
  releaseRepository = () => b.call('releaseFixtureGitHub');
  const directory = join(root, 'managed');
  await b.call('configuration.configureAutoPrepare', {
    enabled: true, directory, allowRemotePush: true, allowOriginApproval: false,
  });
  const baseCommit = git(aRepo, 'rev-parse', 'HEAD');
  const project = (await a.call('send', 'project.create', { config: {
    name: 'Auto prepare fixture', repository: { provider: 'github', canonicalUrl: origin },
    repositoryIdentity: { provider: 'github', owner: 'fixture', repo: 'remote-origin', initialCommit: baseCommit, objectFormat: 'sha1' },
  } })).value;
  const binding = async () => (await a.call('getSnapshot')).entities.binding.find(row =>
    row.projectId === project.id && row.deviceId === status.deviceId);
  const preparing = await until(binding, row => row?.state === 'preparing');
  const candidate = () => a.call('orchestration.listRemoteAgents');
  const forB = rows => rows.find(row => row.deviceId === status.deviceId && row.agentId === 'fixture');
  await until(candidate, rows => forB(rows)?.reason === 'B 正在准备仓库');
  const command = {
    task: 'Worker uses the prepared checkout', taskTitle: 'Prepared checkout', role: 'tester',
    model: null, effort: null, baseCommit, taskVersion: 1, targetDeviceId: status.deviceId,
    projectId: project.id, agentId: 'fixture',
  };
  await assert.rejects(a.call('send', 'dispatch.create', command), { code: 'PROJECT_PREPARING' });
  const checkout = join(directory, 'fixture', 'remote-origin');
  await assert.rejects(access(checkout), { code: 'ENOENT' });
  await b.call('releaseFixtureGitHub');
  releaseRepository = undefined;
  const authorized = await until(binding, row => row?.state === 'ready');
  await until(candidate, rows => forB(rows)?.authorized && !forB(rows).reason);
  assert.ok(authorized.bindingRevision > preparing.bindingRevision);
  assert.equal(authorized.allowRemotePush, true);
  assert.equal(authorized.allowOriginApproval, false);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), baseCommit);
  assert.match(await readFile(join(checkout, '.git', 'ahastation-managed-repository.json'), 'utf8'), /remote-origin/);
  assert.equal((await a.call('send', 'dispatch.create', command)).value.status, 'offered');
});

async function startPreparation(t, { persistDeviceKey = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'aha-auto-repo-state-'));
  const devices = [];
  t.after(async () => {
    await Promise.allSettled(devices.map(device => device.close()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const { aRepo, environment } = await createDispatchRepositories(root, { cloneForB: false });
  const hub = await startHub(t);
  const launch = async name => {
    const device = await startDevice(t, join(root, name), { ...environment, GIT_ALLOW_PROTOCOL: 'file' });
    devices.push(device);
    return device;
  };
  const a = await launch('A');
  let b = await launch('B');
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, status] = await Promise.all([connected(a), connected(b)]);
  if (persistDeviceKey) {
    // Close the first registered profile so Chromium persists its safeStorage key before the crash test.
    await b.close();
    b = await launch('B');
    await b.call('connect', hub.account);
    await connected(b);
  }
  await a.call('startOrchestration', aRepo);
  await b.call('configuration.configureDevice', true, 1);
  await b.call('setFixtureGitHub', knownGitHub);
  const directory = join(root, 'managed');
  const settings = { enabled: true, directory, allowRemotePush: true, allowOriginApproval: false };
  await b.call('configuration.configureAutoPrepare', settings);
  const initialCommit = git(aRepo, 'rev-parse', 'HEAD');
  const project = async (owner = 'fixture', repo = 'remote-origin') => (await a.call('send', 'project.create', {
    config: { name: repo, repository: { provider: 'github', canonicalUrl: `https://github.com/${owner}/${repo}` },
      repositoryIdentity: { provider: 'github', owner, repo, initialCommit, objectFormat: 'sha1' } },
  })).value;
  const binding = async (id, predicate) => until(async () => (await a.call('getSnapshot')).entities.binding
    .find(row => row.projectId === id && row.deviceId === status.deviceId), predicate);
  const command = projectId => ({
    task: 'Use prepared repository', taskTitle: 'Fixture', role: 'tester', model: null, effort: null,
    baseCommit: initialCommit, taskVersion: 1, targetDeviceId: status.deviceId, projectId, agentId: 'fixture',
  });
  return { a, b, aRepo, launch, hub, binding, project, command, settings,
    checkout: join(directory, 'fixture', 'remote-origin') };
}

test('preparation rejects repositories outside the grant and preserves an existing user directory', {
  skip: !fixtureAvailable, timeout: 90_000,
}, async t => {
  const { a, b, aRepo, project, binding, command, checkout } = await startPreparation(t);
  await b.call('setFixtureGitHub', { ...knownGitHub, repositories: { ...knownGitHub.repositories,
    'repos/fixture/public-repo': { ...repository, full_name: 'fixture/public-repo', private: false } } });
  const check = async (owner, name, reason, candidateMessage) => {
    const shared = await project(owner, name);
    git(aRepo, 'remote', 'set-url', 'origin', `https://github.com/${owner}/${name}`);
    await binding(shared.id, row => row?.reasonCode === reason);
    await until(() => a.call('orchestration.listRemoteAgents'), rows =>
      rows.some(row => row.projectId === shared.id && row.reason === candidateMessage));
    await assert.rejects(a.call('send', 'dispatch.create', command(shared.id)), { code: reason });
  };
  await check('other', 'private-repo', 'REPOSITORY_NOT_OWNED', '仓库不属于 B 已登录的 GitHub 账号');
  await check('fixture', 'public-repo', 'REPOSITORY_NOT_PRIVATE', '仓库不是私有仓库');
  await b.call('setFixtureGitHub', {});
  await check('fixture', 'credential-repo', 'CREDENTIAL_MISSING', 'B 的 GitHub 凭据缺失或失效');
  await b.call('setFixtureGitHub', knownGitHub);
  await mkdir(checkout, { recursive: true });
  const userFile = join(checkout, 'my-notes.txt');
  await writeFile(userFile, 'user data');
  await check('fixture', 'remote-origin', 'TARGET_EXISTS', 'B 的目标目录已存在');
  assert.equal(await readFile(userFile, 'utf8'), 'user data');
  assert.equal((await b.call('repositoryClones')).length, 0);
  await assert.rejects(access(join(checkout, '.git')), { code: 'ENOENT' });
});

test('B recovers an interrupted preparation and completes just one checkout', {
  skip: !fixtureAvailable, timeout: 90_000,
}, async t => {
  const { a, b, hub, launch, project, binding, checkout, command } = await startPreparation(t, { persistDeviceKey: true });
  await b.call('holdRepositoryClone', true);
  const shared = await project();
  const [started] = await until(() => b.call('repositoryClones'), rows => rows.length);
  const stale = dirname(started.checkout);
  await access(stale);
  await b.kill();
  const recovered = await launch('B');
  await recovered.call('setFixtureGitHub', knownGitHub);
  const resumed = await recovered.call('connect', hub.account);
  assert.equal(resumed.loginRequired, undefined, JSON.stringify(resumed));
  await connected(recovered).catch(async error => {
    throw new Error('Recovery could not reconnect: ' + JSON.stringify(await recovered.call('getStatus')), { cause: error });
  });
  await binding(shared.id, row => row?.state === 'ready').catch(async error => {
    const projects = await recovered.call('configuration.listProjects');
    const attempts = await recovered.call('repositoryClones');
    throw new Error('Recovery did not reach ready: ' + JSON.stringify({ projects, attempts }), { cause: error });
  });
  await assert.rejects(access(stale), { code: 'ENOENT' });
  await access(join(checkout, '.git'));
  assert.equal((await recovered.call('repositoryClones')).length, 1);
  assert.equal((await a.call('send', 'dispatch.create', command(shared.id))).value.status, 'offered');
});

test('a GitHub subprocess timeout is reported and retried with backoff', {
  skip: !fixtureAvailable, timeout: 90_000,
}, async t => {
  const { b, project, binding, checkout } = await startPreparation(t);
  await b.call('setFixtureGitHub', { ...knownGitHub, timeoutRepository: resource });
  const shared = await project();
  const failed = await binding(shared.id, row => row?.reasonCode === 'PREPARE_FAILED');
  assert.equal((await b.call('repositoryClones')).length, 0);
  const ready = await binding(shared.id, row => row?.state === 'ready');
  assert.ok(ready.bindingRevision > failed.bindingRevision);
  assert.equal((await b.call('repositoryClones')).length, 1);
  await access(join(checkout, '.git'));
});

for (const action of ['revoke', 'disable']) {
  test(`B cancels preparation and cleans its temporary directory when users ${action}`, {
    skip: !fixtureAvailable, timeout: 90_000,
  }, async t => {
    const { a, b, project, binding, settings, checkout, command } = await startPreparation(t);
    await b.call('holdRepositoryClone', true);
    const shared = await project();
    const [started] = await until(() => b.call('repositoryClones'), rows => rows.length);
    if (action === 'revoke') await b.call('configuration.revokeProject', shared.id);
    else await b.call('configuration.configureAutoPrepare', { ...settings, enabled: false });
    const expected = action === 'revoke' ? 'REVOKED' : 'NOT_BOUND';
    await binding(shared.id, row => row?.state === 'unbound' && row.reasonCode === expected);
    await until(() => access(dirname(started.checkout)).then(() => false, error => error.code === 'ENOENT'));
    await assert.rejects(access(checkout), { code: 'ENOENT' });
    await assert.rejects(a.call('send', 'dispatch.create', command(shared.id)), { status: 409 });
    if (action === 'revoke') {
      await b.call('holdRepositoryClone', false);
      await b.call('configuration.configureAutoPrepare', { ...settings, enabled: false });
      await b.call('configuration.configureAutoPrepare', settings);
      assert.equal(await b.call('configuration.isProjectRevoked', shared.id), true);
      assert.equal((await b.call('repositoryClones')).length, 1);
      assert.equal(await b.call('configuration.getProjectGrant', shared.id), undefined);
    }
  });
}
