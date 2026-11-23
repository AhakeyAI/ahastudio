import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';

const ORIGIN = 'https://github.com/fixture/remote-origin';
const connected = device => until(() => device.call('getStatus'), status => status.connected);
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { windowsHide: true, encoding: 'utf8' }).trim();

export async function createDispatchRepositories(root) {
  const aRepo = join(root, 'repo-a');
  const bRepo = join(root, 'repo-b');
  const remote = join(root, 'test-origin.git');
  await mkdir(aRepo);
  git(aRepo, 'init', '-q', '-b', 'main');
  await writeFile(join(aRepo, 'test.txt'), 'fixture\n');
  git(aRepo, 'add', 'test.txt');
  git(aRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '-qm', 'Initial');
  git(root, 'clone', '--bare', '-q', aRepo, remote);
  git(root, 'clone', '-q', remote, bRepo);
  git(aRepo, 'remote', 'add', 'origin', ORIGIN);
  git(bRepo, 'remote', 'set-url', 'origin', ORIGIN);
  const gitConfig = join(root, 'git-config');
  await writeFile(gitConfig, '[url "' + pathToFileURL(remote).href + '"]\n\tinsteadOf = ' + ORIGIN + '\n');
  return { aRepo, bRepo, environment: { GIT_CONFIG_GLOBAL: gitConfig } };
}

test('A uses one approved request per dispatch across manual, delegated and scheduled remote entry points', {
  skip: !fixtureAvailable, timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-remote-origin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { aRepo, bRepo, environment } = await createDispatchRepositories(root);
  const aPath = join(root, 'A');
  const bPath = join(root, 'B');
  await Promise.all([mkdir(aPath), mkdir(bPath)]);
  const hub = await startHub(t);
  let a = await startDevice(t, aPath, environment);
  const b = await startDevice(t, bPath, environment);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, bStatus] = await Promise.all([connected(a), connected(b)]);
  await a.call('startOrchestration', aRepo);
  await b.call('configuration.configureDevice', true, 1);
  const to = 'remote:' + bStatus.deviceId + '/claude';
  const run = (await a.call('orchestration.runCreate', { objective: 'Remote dispatch fixture' })).run;
  const makeTask = async spec => (await a.call('orchestration.taskCreate', {
    runId: run.id, spec, files: [join(aRepo, 'test.txt')],
  })).task;
  const manual = await makeTask('Do manual work');
  const input = { taskId: manual.id, to };
  await a.call('setConfirmProject', false);
  await assert.rejects(a.call('orchestration.dispatchTask', input), /用户未批准创建共享项目/);
  assert.equal(await a.call('posts', 'project.create'), 0);
  await a.call('setConfirmProject', true);
  await assert.rejects(a.call('orchestration.dispatchTask', input), /B 未授权该项目/);
  const projects = await until(() => b.call('configuration.listProjects'), rows => rows.length === 1);
  const projectId = projects[0].projectId;
  await b.call('configuration.authorizeProject', projectId, bRepo, true);
  await until(() => a.call('orchestration.listRemoteAgents'), rows => rows.some(agent => agent.handle === to && !agent.reason));
  const target = { kind: 'remote', deviceId: bStatus.deviceId, agentId: 'claude', projectId };
  await assert.rejects(a.call('orchestration.dispatchRemote', manual.id, target, 'invalid'), /需要当前任务/);
  await a.call('orchestration.setRunAutoReview', { runId: run.id, enabled: true });

  for (let index = 0; index < 8; index++) {
    const task = await makeTask('Local slot ' + index);
    await a.call('store.createDispatchContext', { taskId: task.id, assigneeHandle: 'local-' + index });
  }
  const pending = async () => (await a.call('orchestration.getSnapshot', run.id)).pendingProposals;
  const selected = () => until(pending, proposals => proposals.some(value => value.targetDeviceId === bStatus.deviceId));
  const approve = async () => {
    const [proposal] = await selected();
    const before = await a.call('posts', 'dispatch.create');
    const accepted = await a.call('orchestration.approveDispatchProposal', proposal.id);
    assert.equal((await a.call('orchestration.approveDispatchProposal', proposal.id)).proposal.id, accepted.proposal.id);
    const saved = JSON.parse(await readFile(join(aPath, 'orchestration-state.json'), 'utf8')).remoteDispatchApprovals
      .find(value => value.proposal.id === proposal.id);
    assert.equal(saved.proposal.status, 'approved');
    assert.ok(saved.requestId);
    return { proposal, saved, before };
  };
  const settle = async task => {
    await b.call('send', 'task.event', {
      taskId: task.hubTaskId, attemptId: task.attemptId, status: 'rejected',
      dispatchFailure: { code: 'BASE_COMMIT_UNAVAILABLE', message: 'Fixture rejection' },
    });
    return until(() => a.call('store.getDispatchContext', task.id), value => value?.status === 'failed');
  };
  await a.call('startOrchestrationCall', 'changed', 'dispatchTask', input);
  const [obsolete] = await selected();
  await assert.rejects(a.call('orchestration.approveDispatchProposal', obsolete.id, {
    targetDeviceId: 'different-device',
  }), /已变更/);
  assert.equal((await a.call('orchestrationResult', 'changed')).dispatch, null);
  assert.equal(await a.call('posts', 'dispatch.create'), 0);

  await a.call('startOrchestrationCall', 'manual', 'dispatchTask', input);
  const approved = await approve();
  const proxy = (await a.call('orchestrationResult', 'manual')).dispatch;
  assert.equal(proxy.status, 'pending');
  assert.equal(proxy.requestId, approved.saved.requestId);
  assert.equal(proxy.assigneePaneId, null);
  assert.equal(proxy.assigneeHandle, 'remote:' + bStatus.deviceId + '/' + proxy.requestId);
  assert.equal(await a.call('posts', 'dispatch.create'), approved.before + 1);
  assert.deepEqual((await a.call('dispatchPosts'))[0].payload.taskContext.files, ['test.txt']);
  assert.equal((await settle(proxy)).lastFailureReason, 'BASE_COMMIT_UNAVAILABLE');

  await a.close();
  a = await startDevice(t, aPath, environment);
  await a.call('connect', hub.account);
  await connected(a);
  await a.call('startOrchestration', aRepo);
  assert.equal((await a.call('orchestration.dispatchRemote', manual.id, target, approved.proposal.id)).requestId, proxy.requestId);
  assert.equal(await a.call('posts', 'dispatch.create'), 0);

  await a.call('startOrchestrationCall', 'delegate', 'delegateTask', {
    runId: run.id, agent: to, task: 'Delegate despite auto and review authorization', userInitiated: true,
  });
  assert.equal(await a.call('posts', 'dispatch.create'), 0);
  await approve();
  const delegated = await a.call('orchestrationResult', 'delegate');
  assert.equal(delegated.fallbackFrom, null);
  assert.equal(delegated.ptyId, null);
  await settle(delegated.dispatch);
  await assert.rejects(a.call('orchestration.delegateTask', { agent: to, task: 'Remote review', taskKind: 'review' }),
    /评审在本机执行/);

  const scheduled = await makeTask('Scheduled remote');
  await a.call('orchestration.coordinatorStart', {
    runId: run.id, spec: 'Schedule', workerCliId: to, cwd: aRepo, pollIntervalMs: 250,
  });
  await approve();
  await until(() => a.call('dispatchPosts'), posts => posts.some(post => post.payload.task === scheduled.spec));
  await a.call('orchestration.coordinatorStop');
  for (const command of await a.call('dispatchPosts')) {
    assert.equal(command.action, 'dispatch.create');
    assert.equal(command.payload.baseCommit, git(aRepo, 'rev-parse', 'HEAD'));
    assert.equal(command.payload.projectId, projectId);
    assert.equal(command.payload.targetDeviceId, bStatus.deviceId);
    assert.equal(command.payload.agentId, 'claude');
  }
  await settle((await a.call('store.listDispatches')).find(row => row.taskId === scheduled.id));
  git(aRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '--allow-empty', '-qm', 'Unpushed');
  const unpushed = await makeTask('Unpushed HEAD');
  await assert.rejects(a.call('orchestration.dispatchTask', { taskId: unpushed.id, to }), /尚未推送/);
});
