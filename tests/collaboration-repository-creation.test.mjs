import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cleanupTerminalFixture, fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';

test('A confirms repository creation and push separately, then dispatches and integrates with no action on B', {
  skip: !fixtureAvailable, timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-private-repo-'));
  const devices = [];
  t.after(() => cleanupTerminalFixture(root, join(root, 'B', 'terminal-daemon'), devices));
  const { aRepo, origin, remote, environment } = await createDispatchRepositories(root, { cloneForB: false });
  const original = git(remote, 'rev-parse', 'main');
  const hub = await startHub(t);
  const fixtureEnv = { ...environment, GIT_ALLOW_PROTOCOL: 'file',
    GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@local.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@local.invalid' };
  const a = await startDevice(t, join(root, 'A'), fixtureEnv);
  const b = await startDevice(t, join(root, 'B'), {
    ...fixtureEnv, AHA_TEST_AUTO_REPORT: '1', AHA_TEST_WORKER_RUNTIME: process.execPath,
  });
  devices.push(a, b);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, status] = await Promise.all([a, b].map(device => until(() => device.call('getStatus'), row => row.connected)));
  const setup = () => a.call('orchestration.getPrivateRepositorySetup');
  await a.call('startOrchestration', aRepo);
  assert.equal(await setup(), undefined);
  git(aRepo, 'remote', 'set-url', 'origin', remote);
  assert.ok((await setup()).suggestedName);
  await writeFile(join(aRepo, 'initial.md'), 'Initial shared work\n');
  git(aRepo, 'add', 'initial.md');
  git(aRepo, 'commit', '-qm', 'Prepare first shared branch');
  const published = git(aRepo, 'rev-parse', 'HEAD');

  const directory = join(root, 'managed');
  const checkout = join(directory, 'fixture', 'remote-origin');
  await b.call('startOrchestration', checkout);
  await b.call('enableRemoteWorkers', join(root, 'proof'));
  await b.call('configuration.configureDevice', true, 1);
  await b.call('setFixtureGitHub', { login: 'fixture', repositories: {
    'repos/fixture/remote-origin': { owner: { type: 'User', login: 'fixture' }, full_name: 'fixture/remote-origin',
      private: true, permissions: { push: true } },
  } });
  await b.call('configuration.configureAutoPrepare', {
    enabled: true, directory, allowRemotePush: true, allowOriginApproval: false,
  });
  await assert.rejects(access(checkout), { code: 'ENOENT' });

  const create = (name = 'remote-origin') => a.call('orchestration.createPrivateRepository', { name });
  await assert.rejects(create(), /gh auth login/);
  await a.call('setFixtureGitHub', { login: 'fixture', allowRepositoryChanges: true });
  await a.call('setConfirmRepository', false, true);
  assert.equal((await create()).status, 'cancelled');
  assert.equal((await a.call('fixtureGitHubCalls')).filter(args => args[0] === 'repo').length, 0);
  await a.call('setConfirmRepository', true, false);
  assert.deepEqual(await create('cancelled-before-push'), {
    status: 'created', url: 'https://github.com/fixture/cancelled-before-push',
  });
  assert.equal(git(remote, 'rev-parse', 'main'), original);
  assert.equal(git(aRepo, 'config', '--get', 'remote.origin.url'), remote);
  assert.equal(await a.call('posts', 'project.create'), 0);

  await a.call('setConfirmRepository', true, true);
  const created = await create();
  assert.equal(created.status, 'pushed');
  assert.ok(created.projectId);
  assert.equal(git(aRepo, 'config', '--get', 'remote.origin.url'), origin);
  assert.equal(git(aRepo, 'config', '--get', 'remote.origin-before-ahastation.url'), remote);
  assert.equal(git(remote, 'rev-parse', 'main'), published);
  assert.equal(await a.call('posts', 'project.create'), 1);
  assert.deepEqual((await a.call('fixtureGitHubCalls')).filter(args => args[0] === 'repo').slice(-2), [
    ['repo', 'create', 'fixture/remote-origin', '--private'],
    ['repo', 'edit', 'fixture/remote-origin', '--default-branch', 'main'],
  ]);
  const agent = 'remote-agent:' + status.deviceId + '/claude';
  await until(() => a.call('orchestration.listRemoteAgents'), rows =>
    rows.some(row => row.handle === agent && row.projectId === created.projectId && !row.reason));
  const { run } = await a.call('orchestration.runCreate', { objective: 'Repository one-click fixture' });
  const task = await a.call('orchestration.delegateTask', { runId: run.id, task: 'prepare-fixture-one-click', agent });
  assert.equal(task.status, 'awaiting_confirmation');
  assert.equal(await a.call('posts', 'dispatch.create'), 0);
  await a.call('orchestration.approveDispatchProposal', task.proposalId);
  const result = await until(() => a.call('store.getLatestDispatchForTask', task.taskId), row => row?.remoteState === 'delivered');
  const reviewer = await a.call('orchestration.workerStart', {
    runId: run.id, role: 'reviewer', cliId: 'codex', cwd: aRepo, reviewOf: result.id,
  });
  await a.call('orchestration.workerDoneByPane', reviewer.ptyId, { outcome: 'completed', summary: 'Passed', verdict: 'pass' });
  const integrated = await a.call('orchestration.workerIntegrate', { dispatchId: result.id, mode: 'squash', targetBranch: 'main' });
  assert.equal(integrated.snapshotOid, result.remoteSnapshotOid);
  assert.match(await readFile(join(aRepo, 'code.ts'), 'utf8'), /export const item0 = 1/);
  await a.call('orchestration.workerRelease', { dispatchId: result.id });
});
