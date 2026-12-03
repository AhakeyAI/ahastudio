import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';

const connected = device => until(() => device.call('getStatus'), status => status.connected);
const { buildToolsForContext, formatAgentsText } = createRequire(import.meta.url)('../dist-electron/orchestration/aha-mcp-server.cjs');

test('MCP roster lists remote availability and the delegate schema accepts fresh remote handles', () => {
  const ready = {
    handle: 'remote-agent:device/claude', deviceName: 'Device B', agentId: 'claude',
    authorized: true, acceptingTasks: true, availableSlots: 2, online: true,
  };
  const full = { ...ready, handle: 'remote-agent:full/codex', availableSlots: 0, reason: '设备已满额' };
  const text = formatAgentsText([], [ready, full]);
  assert.match(text, /Device B · claude · remote-agent:device\/claude/);
  assert.match(text, /project authorized; accepting tasks; available slots=2/);
  assert.match(text, /available slots=0; 设备已满额/);
  const delegate = buildToolsForContext({ remoteAgents: [ready, full] }).find(tool => tool.name === 'delegate_task');
  const [local, remote] = delegate.inputSchema.properties.agent.anyOf;
  assert.deepEqual(local.enum, ['auto']);
  assert.match(ready.handle, new RegExp(remote.pattern));
  assert.doesNotMatch('remote:device/request', new RegExp(remote.pattern));
  assert.match(delegate.inputSchema.properties.agent.description, /latest list_coding_agents result/);
  assert.match(delegate.inputSchema.properties.agent.description, /follows the current confirmation mode/);
  assert.match(delegate.description, /local or remote workers/);
  assert.match(delegate.description, /confirmed plan dispatches directly/);
});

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
  await a.call('startOrchestration', aRepo, null, { confirmMode: 'always-ui' });
  await b.call('configuration.configureDevice', true, 1);
  const to = 'remote-agent:' + bStatus.deviceId + '/claude';
  const run = (await a.call('orchestration.runCreate', {
    objective: 'Remote dispatch fixture', from: 'fixture-coordinator', paneId: 'fixture-coordinator',
  })).run;
  const makeTask = async spec => (await a.call('orchestration.taskCreate', {
    runId: run.id, spec, files: [join(aRepo, 'test.txt')],
  })).task;
  const obsoleteTask = await makeTask('Do manual work');
  const input = { taskId: obsoleteTask.id, to };
  const proxyHandle = 'remote:' + bStatus.deviceId + '/example-request';
  await assert.rejects(a.call('orchestration.dispatchTask', { ...input, to: proxyHandle }), /代理句柄不能用于选人/);
  await assert.rejects(a.call('orchestration.delegateTask', { agent: proxyHandle, task: 'Invalid target' }),
    /代理句柄不能用于选人/);
  await a.call('setConfirmProject', false);
  await assert.rejects(a.call('orchestration.dispatchTask', input), /用户未批准创建共享项目/);
  assert.equal(await a.call('posts', 'project.create'), 0);
  await a.call('setConfirmProject', true);
  await assert.rejects(a.call('orchestration.dispatchTask', input), /B 未授权该项目/);
  const projects = await until(() => b.call('configuration.listProjects'), rows => rows.length === 1);
  const projectId = projects[0].projectId;
  await a.call('startMcpCall', 'cached-tools');
  const cachedTools = await a.call('orchestrationResult', 'cached-tools');
  const cachedAgent = cachedTools.tools.find(tool => tool.name === 'delegate_task').inputSchema.properties.agent;
  assert.ok(!cachedAgent.anyOf[0].enum.includes(to));
  assert.match(to, new RegExp(cachedAgent.anyOf[1].pattern));
  await b.call('configuration.authorizeProject', projectId, bRepo, true);
  await until(() => a.call('orchestration.listRemoteAgents'), rows => rows.some(agent => agent.handle === to && !agent.reason));
  const target = { kind: 'remote', deviceId: bStatus.deviceId, agentId: 'claude', projectId };
  await assert.rejects(a.call('orchestration.dispatchRemote', obsoleteTask.id, target, 'invalid'), /需要当前任务/);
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
  const dispatched = (taskId) => until(() => a.call('store.getLatestDispatchForTask', taskId), row => row?.hubTaskId);
  await a.call('startOrchestrationCall', 'changed', 'dispatchTask', input);
  const [obsolete] = await selected();
  await assert.rejects(a.call('orchestration.approveDispatchProposal', obsolete.id, {
    targetDeviceId: 'different-device',
  }), /已变更/);
  assert.equal((await a.call('orchestrationResult', 'changed')).status, 'awaiting_confirmation');
  assert.equal(await a.call('posts', 'dispatch.create'), 0);
  await assert.rejects(a.call('orchestration.dispatchTask', input), /新建后改派|新建任务后改派/);

  const manual = await makeTask('Do manual work');
  await a.call('startOrchestrationCall', 'manual', 'dispatchTask', { taskId: manual.id, to });
  const approved = await approve();
  const submitted = await a.call('orchestrationResult', 'manual');
  assert.equal(submitted.status, 'awaiting_confirmation');
  const proxy = await dispatched(submitted.taskId);
  assert.equal(proxy.status, 'pending');
  assert.equal(proxy.requestId, approved.saved.requestId);
  assert.equal(proxy.assigneePaneId, null);
  assert.equal(proxy.assigneeHandle, 'remote:' + bStatus.deviceId + '/' + proxy.requestId);
  assert.equal(await a.call('posts', 'dispatch.create'), approved.before + 1);
  assert.deepEqual((await a.call('dispatchPosts'))[0].payload.taskContext.files, ['test.txt']);
  assert.equal((await settle(proxy)).lastFailureReason, 'BASE_COMMIT_UNAVAILABLE');
  const overview = await a.call('orchestration.getRunOverview', run.id);
  const issue = overview.remoteDispatchIssues.find(item => item.dispatchId === proxy.id);
  assert.equal(issue.label, '远端执行失败');
  assert.equal(issue.agentId, 'claude');
  assert.equal(issue.targetDeviceId, bStatus.deviceId);
  assert.equal(issue.message, 'Fixture rejection');
  const [failurePost] = (await a.call('store.listBoardPosts', run.id))
    .filter(post => post.boardSeq === issue.boardSeq);
  assert.match(failurePost.subject, /远端执行失败/);
  assert.equal(failurePost.body, issue.message);

  await a.close();
  a = await startDevice(t, aPath, environment);
  await a.call('connect', hub.account);
  await connected(a);
  await a.call('startOrchestration', aRepo, null, { confirmMode: 'always-ui' });
  assert.equal((await a.call('orchestration.dispatchRemote', manual.id, target, approved.proposal.id)).requestId, proxy.requestId);
  assert.equal(await a.call('posts', 'dispatch.create'), 0);

  const delegated = await a.call('orchestration.delegateTask', {
    runId: run.id, agent: to, task: 'Delegate directly from a user action', userInitiated: true,
  });
  assert.equal(delegated.status, 'started');
  assert.equal(await a.call('posts', 'dispatch.create'), 1);
  assert.deepEqual(await pending(), []);
  await settle(delegated.dispatch);
  await a.call('startMcpCall', 'proxy-invalid', 'delegate_task', { agent: proxyHandle, task: 'Invalid MCP target' });
  const invalid = await a.call('orchestrationResult', 'proxy-invalid');
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /远端代理句柄不能用于选人/);

  await a.call('startMcpCall', 'mcp-delegate', 'delegate_task', {
    agent: to, task: 'Delegate through MCP', confirmed: false,
  });
  const mcpResult = await a.call('orchestrationResult', 'mcp-delegate');
  assert.match(mcpResult.content[0].text, /Remote dispatch awaiting_confirmation/);
  const mcpProposal = (await selected())[0];
  assert.equal(mcpProposal.targetDeviceId, bStatus.deviceId);
  assert.equal((await b.call('getSnapshot')).entities.task.some(task => task.objective === 'Delegate through MCP'), false);
  const mcpApproval = await approve();
  const mcpProxy = await until(async () => (await a.call('store.listDispatches'))
    .find(row => row.requestId === mcpApproval.saved.requestId && row.hubTaskId));
  assert.equal(await a.call('posts', 'dispatch.create'), mcpApproval.before + 1);
  await settle(mcpProxy);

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
  const outside = await makeTask('Read ' + aRepo + '-unshared/private.txt');
  await assert.rejects(a.call('orchestration.dispatchTask', { taskId: outside.id, to }), /共享仓库之外的绝对路径/);
  const preflightOverview = await a.call('orchestration.getRunOverview', run.id);
  const preflightIssue = preflightOverview.remoteDispatchIssues.find(item => item.taskId === outside.id);
  assert.equal(preflightIssue?.label, '远端派发失败');
  assert.equal(preflightIssue?.agentId, 'claude');
  assert.match(preflightIssue?.message ?? '', /共享仓库之外的绝对路径/);
  git(aRepo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@local.invalid', 'commit', '--allow-empty', '-qm', 'Unpushed');
  const unpushed = await makeTask('Unpushed HEAD');
  await assert.rejects(a.call('orchestration.dispatchTask', { taskId: unpushed.id, to }), /尚未推送/);
});

test('remote MCP proposals return immediately, deduplicate outstanding tasks and report decisions', {
  skip: !fixtureAvailable, timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-remote-proposals-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { aRepo, bRepo, environment } = await createDispatchRepositories(root);
  const hub = await startHub(t);
  const profile = join(root, 'A');
  let a = await startDevice(t, profile, environment);
  const b = await startDevice(t, join(root, 'B'), environment);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, bStatus] = await Promise.all([connected(a), connected(b)]);
  await a.call('startOrchestration', aRepo, 8_000, { confirmMode: 'always-ui' });
  await b.call('configuration.configureDevice', true, 8);
  const agent = 'remote-agent:' + bStatus.deviceId + '/claude';
  const run = (await a.call('orchestration.runCreate', {
    objective: 'Remote proposals', from: 'fixture-coordinator', paneId: 'fixture-coordinator',
  })).run;
  await assert.rejects(a.call('orchestration.delegateTask', { runId: run.id, agent, task: 'Register project' }),
    /B 未授权该项目/);
  const [project] = await until(() => b.call('configuration.listProjects'), rows => rows.length);
  await b.call('configuration.authorizeProject', project.projectId, bRepo, true);
  await until(() => a.call('orchestration.listRemoteAgents'), rows => rows.some(row => row.handle === agent && !row.reason));

  const queue = (key, task) => a.call('startMcpCall', key, 'delegate_task', { agent, task, context: 'Fixture task' });
  for (const key of ['one', 'two', 'three', 'duplicate']) {
    await queue(key, key === 'duplicate' ? 'one' : key);
  }
  const result = async key => (await a.call('orchestrationResult', key)).content[0].text;
  const originals = [];
  for (const key of ['one', 'two', 'three']) originals.push(await result(key));
  assert.ok(originals.every(value => value.includes('awaiting_confirmation')));
  assert.equal(await result('duplicate'), originals[0]);
  const pending = (await a.call('orchestration.getSnapshot', run.id)).pendingProposals;
  assert.equal(pending.length, 3);
  await a.call('orchestration.coordinatorStart', {
    runId: run.id, spec: 'Schedule local', workerCliId: 'claude', cwd: aRepo, pollIntervalMs: 250,
  });
  assert.equal((await a.call('store.listTasks', { runId: run.id })).length, 3);
  assert.equal(await a.call('posts', 'dispatch.create'), 0);
  for (const proposal of pending) await a.call('orchestration.approveDispatchProposal', proposal.id);
  await until(() => a.call('dispatchPosts'), posts => posts.length === 3);
  assert.equal(new Set((await a.call('dispatchPosts')).map(post => post.requestId)).size, 3);

  await queue('reject', 'reject me');
  const rejected = await result('reject');
  await a.call('orchestration.rejectDispatchProposal', rejected.match(/proposalId=([^,]+)/)[1], 'Fixture rejection');
  await queue('expire', 'expire me');
  assert.match(await result('expire'), /awaiting_confirmation/);
  const messages = await until(() => a.call('store.listBoardPosts', run.id, { limit: 50 }),
    rows => rows.some(row => row.subject === '远端提案已过期'));
  assert.equal(messages.filter(row => row.subject === '远端提案已批准').length, 3);
  assert.equal(messages.filter(row => row.subject === '远端提案已拒绝').length, 1);
  assert.match(messages.find(row => row.subject === '远端提案已拒绝').body, /reject me.*claude\nFixture rejection/);
  assert.equal(messages.filter(row => row.subject === '远端提案已过期').length, 1);
  assert.equal(await a.call('posts', 'dispatch.create'), 3);
  assert.equal((await a.call('store.listDispatches', { runId: run.id })).filter(row => row.executionLocation === 'local').length, 0);
  const rejectedTaskId = rejected.match(/taskId=([^)]*)/)[1];
  const rejectedTask = await a.call('store.getTask', rejectedTaskId);
  assert.equal(rejectedTask.remoteProposal.status, 'rejected');
  assert.equal(rejectedTask.remoteProposal.reason, 'Fixture rejection');
  await a.call('orchestration.coordinatorStop');
  await a.close();
  a = await startDevice(t, profile, environment);
  await a.call('connect', hub.account);
  await connected(a);
  await a.call('startOrchestration', aRepo);
  assert.deepEqual((await a.call('store.getTask', rejectedTaskId)).remoteProposal, rejectedTask.remoteProposal);
  assert.equal(await a.call('posts', 'dispatch.create'), 0);
  const { task: cancelled } = await a.call('orchestration.taskUpdate', { id: rejectedTaskId, status: 'failed' });
  assert.equal(cancelled.status, 'failed');
  assert.equal(cancelled.remoteProposal.status, 'cancelled');
});

test('a Run uses local and remote slots independently and supports dispatch in either direction', {
  skip: !fixtureAvailable, timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-cross-device-scheduling-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { aRepo, bRepo, environment } = await createDispatchRepositories(root);
  const hub = await startHub(t);
  const a = await startDevice(t, join(root, 'A'), environment);
  const b = await startDevice(t, join(root, 'B'), environment);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [aStatus, bStatus] = await Promise.all([connected(a), connected(b)]);
  await a.call('startOrchestration', aRepo, null, {
    localAgent: 'claude', confirmMode: 'chat-and-guard', maxActiveWorkers: 1,
  });
  await b.call('startOrchestration', bRepo, null, { localAgent: 'claude' });
  await Promise.all([a.call('configuration.configureDevice', true, 1), b.call('configuration.configureDevice', true, 1)]);
  const aAgent = 'remote-agent:' + aStatus.deviceId + '/claude';
  const bAgent = 'remote-agent:' + bStatus.deviceId + '/claude';
  const run = (await a.call('orchestration.runCreate', { objective: 'Mixed dispatch' })).run;
  await a.call('orchestration.setRunCrossDevice', { runId: run.id, enabled: true });
  await assert.rejects(a.call('orchestration.delegateTask', { runId: run.id, agent: bAgent, task: 'Register project', userInitiated: true }),
    /B 未授权该项目/);
  const [project] = await until(() => b.call('configuration.listProjects'), rows => rows.length);
  await until(() => a.call('configuration.listProjects'), rows => rows.some(row => row.projectId === project.projectId));
  await Promise.all([
    a.call('configuration.authorizeProject', project.projectId, aRepo, true),
    b.call('configuration.authorizeProject', project.projectId, bRepo, true),
  ]);
  await Promise.all([
    until(() => a.call('orchestration.listRemoteAgents'), rows => rows.some(row => row.handle === bAgent && !row.reason)),
    until(() => b.call('orchestration.listRemoteAgents'), rows => rows.some(row => row.handle === aAgent && !row.reason)),
  ]);
  const planInput = { runId: run.id, task: 'Plan the staff', taskKind: 'tests' };
  const firstPlan = await a.call('orchestration.delegateTask', planInput);
  assert.match(firstPlan.proposal.executionLabel, /本机 · claude/);
  const local = (await a.call('orchestration.taskCreate', { runId: run.id, spec: 'First locally' })).task;
  const remote = (await a.call('orchestration.taskCreate', { runId: run.id, spec: 'Then remotely' })).task;
  await a.call('orchestration.coordinatorStart', {
    runId: run.id, spec: 'Mix agents', cwd: aRepo, maxConcurrent: 1, autoSpawnWorkers: true,
  });
  await until(() => a.call('store.getLatestDispatchForTask', local.id), row => row?.executionLocation === 'local');
  const pending = await until(() => a.call('store.getTask', remote.id), row => row.remoteProposal?.status === 'pending');
  const [proposal] = (await a.call('orchestration.getSnapshot', run.id)).pendingProposals;
  assert.equal(pending.remoteProposal.proposalId, proposal.id);
  assert.equal(proposal.targetDeviceId, bStatus.deviceId);
  assert.ok(proposal.executionLabel.endsWith(' · claude'));
  assert.equal(await a.call('posts', 'dispatch.create'), 0);
  assert.ok(!(await b.call('getSnapshot')).entities.task.some(row => row.objective === remote.spec));
  assert.equal((await b.call('store.listDispatches')).length, 0);
  await a.call('orchestration.recordUserPromptTurn', 'coordinator', 'pty');
  const changed = await a.call('orchestration.delegateTask', {
    ...planInput, confirmed: true, proposalId: firstPlan.proposal.id,
  });
  assert.match(changed.message, /方案不一致/);
  assert.equal(changed.proposal.targetDeviceId, bStatus.deviceId);
  await a.call('orchestration.recordUserPromptTurn', 'coordinator', 'pty');
  const secondConfirmation = await a.call('orchestration.delegateTask', {
    ...planInput, confirmed: true, proposalId: changed.proposal.id,
  });
  assert.equal(secondConfirmation.status, 'started');
  assert.equal(await a.call('posts', 'dispatch.create'), 1);
  assert.deepEqual((await a.call('orchestration.getSnapshot', run.id)).pendingProposals.map(row => row.id), [proposal.id]);
  const rejectForCapacity = async (dispatch) => {
    await b.call('send', 'task.event', {
      taskId: dispatch.hubTaskId, attemptId: dispatch.attemptId, status: 'rejected',
      dispatchFailure: { code: 'FIXTURE_REFUSAL', message: 'Fixture freed its remote slot' },
    });
    await until(() => a.call('orchestration.listRemoteAgents'), rows => rows.some(row => row.handle === bAgent && !row.reason));
  };
  await rejectForCapacity(secondConfirmation.dispatch);

  const explicit = { runId: run.id, task: 'Explicit remote after chat', agent: bAgent };
  const unconfirmed = await a.call('orchestration.delegateTask', { ...explicit, confirmed: true });
  assert.equal(unconfirmed.status, 'confirmation_required');
  assert.equal(await a.call('posts', 'dispatch.create'), 1);
  await a.call('orchestration.recordUserPromptTurn', 'coordinator', 'pty');
  const confirmed = await a.call('orchestration.delegateTask', {
    ...explicit, confirmed: true, proposalId: unconfirmed.proposal.id,
  });
  assert.equal(confirmed.status, 'started');
  assert.equal(await a.call('posts', 'dispatch.create'), 2);
  assert.deepEqual((await a.call('orchestration.getSnapshot', run.id)).pendingProposals.map(row => row.id), [proposal.id]);
  await rejectForCapacity(confirmed.dispatch);
  await a.call('orchestration.approveDispatchProposal', proposal.id);
  await until(() => a.call('store.getLatestDispatchForTask', remote.id), row => row?.hubTaskId);
  await a.call('orchestration.coordinatorStop');

  const bRun = (await b.call('orchestration.runCreate', { objective: 'Reverse dispatch' })).run;
  const reverse = await b.call('orchestration.delegateTask', { runId: bRun.id, agent: aAgent, task: 'From B to A' });
  assert.equal(reverse.status, 'started');
  assert.deepEqual((await b.call('orchestration.getSnapshot', bRun.id)).pendingProposals, []);
  const proxy = reverse.dispatch;
  const receiver = await until(async () => (await a.call('getSnapshot')).entities.task.find(row => row.id === proxy.hubTaskId));
  assert.equal(receiver.targetDeviceId, aStatus.deviceId);
  assert.equal(receiver.sourceDeviceId, bStatus.deviceId);
  assert.equal(await b.call('posts', 'dispatch.create'), 1);
});
