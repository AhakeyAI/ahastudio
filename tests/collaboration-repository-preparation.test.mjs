import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';

const connected = device => until(() => device.call('getStatus'), row => row.connected);
const resource = 'repos/fixture/remote-origin';
const repository = { owner: { type: 'User', login: 'fixture' }, full_name: 'fixture/remote-origin',
  private: true, permissions: { push: true } };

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
  await b.call('setFixtureGitHub', {
    login: 'fixture', repositories: { [resource]: repository }, holdRepository: resource,
  });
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
  assert.ok(authorized.bindingRevision > preparing.bindingRevision);
  assert.equal(authorized.allowRemotePush, true);
  assert.equal(authorized.allowOriginApproval, false);
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), baseCommit);
  assert.match(await readFile(join(checkout, '.git', 'ahastation-managed-repository.json'), 'utf8'), /remote-origin/);
  assert.equal((await a.call('send', 'dispatch.create', command)).value.status, 'offered');
});
