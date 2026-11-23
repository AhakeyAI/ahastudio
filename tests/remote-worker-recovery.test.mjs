import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { TerminalClient } from '../dist-electron/terminal-daemon/client.js';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';

const connected = device => until(() => device.call('getStatus'), status => status.connected);
const taskFor = async (device, id, status) => until(async () =>
  (await device.call('getSnapshot'))?.entities.task.find(task => task.id === id), task => task?.status === status);
const text = path => readFile(path, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return '';
  throw error;
});

test('B launch recovery uses the original Worker and never resends uncertain delivery', {
  skip: !fixtureAvailable, timeout: 230_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-b-recovery-'));
  const aPath = join(root, 'A');
  const bPath = join(root, 'B');
  const proofDir = join(root, 'proof');
  const daemonDir = join(bPath, 'terminal-daemon');
  let a;
  let b;
  t.after(async () => {
    await Promise.allSettled([a?.close(), b?.close()]);
    const client = await TerminalClient.connect(daemonDir).catch(() => undefined);
    if (client) {
      try {
        for (const row of await client.inventory()) {
          if (!row.exited) {
            await client.attach(row.terminalId);
            await client.terminate(row.terminalId);
          }
        }
      } finally { client.disconnect(); }
      for (let retry = 0; retry < 50; retry++) {
        try { process.kill(client.descriptor.pid, 0); } catch { break; }
        await delay(100);
      }
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const { aRepo, bRepo, origin, environment } = await createDispatchRepositories(root);
  environment.AHA_TEST_WORKER_RUNTIME = process.execPath;
  await Promise.all([mkdir(aPath), mkdir(bPath), mkdir(proofDir)]);
  const hub = await startHub(t);
  a = await startDevice(t, aPath, environment);
  b = await startDevice(t, bPath, environment);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, bStatus] = await Promise.all([connected(a), connected(b)]);
  await a.call('startOrchestration', aRepo);
  await b.call('configuration.configureDevice', true, 8);
  const baseCommit = git(aRepo, 'rev-parse', 'HEAD');
  const project = (await a.call('send', 'project.create', { config: {
    name: 'Fixture', repository: { provider: 'github', canonicalUrl: origin },
    repositoryIdentity: { provider: 'github', owner: 'fixture', repo: 'remote-origin', objectFormat: 'sha1', initialCommit: baseCommit },
  } })).value;
  await until(() => b.call('configuration.listProjects'), rows => rows.some(row => row.projectId === project.id));
  await b.call('configuration.authorizeProject', project.id, bRepo, true);
  const to = 'remote-agent:' + bStatus.deviceId + '/claude';
  await until(() => a.call('orchestration.listRemoteAgents'), rows => rows.some(agent => agent.handle === to && !agent.reason));
  const config = { taskTitle: 'B fixture', role: 'executor', model: null, effort: null,
    targetDeviceId: bStatus.deviceId, agentId: 'claude', projectId: project.id, taskVersion: 1, baseCommit };
  const journal = async taskId => JSON.parse(await readFile(join(bPath, 'collaboration', 'incoming.json'), 'utf8'))
    .intents.find(row => row.taskId === taskId);
  const proof = (launch, suffix) => join(proofDir, launch.terminalId + suffix);
  const prepareDevice = async phase => {
    await b.call('startOrchestration', bRepo);
    await b.call('enableRemoteWorkers', proofDir, phase);
  };
  const restart = async phase => {
    b = await startDevice(t, bPath, environment);
    await b.call('connect', hub.account);
    await connected(b);
    await prepareDevice(phase);
  };

  // Establish a registered profile before fault injection so Chromium saves its safeStorage key.
  await b.close();
  await restart('received');
  const bad = (await a.call('send', 'dispatch.create', {
    ...config, task: 'No fake Worker must start', baseCommit: '9'.repeat(40),
  })).value;
  const refusal = await taskFor(a, bad.id, 'rejected');
  assert.equal(refusal.dispatchFailure.code, 'BASE_COMMIT_UNAVAILABLE');
  assert.equal(refusal.receivedAt, undefined);
  assert.equal((await journal(bad.id)).localDispatchId, undefined);

  const run = (await a.call('orchestration.runCreate', { objective: 'Remote B recovery' })).run;
  let finalProxy;
  for (const [index, phase] of ['received', 'launching', 'launching-partial', 'bound', 'possible', 'confirmed'].entries()) {
    if (index > 0) {
      await b.close();
      await restart(phase);
    }
    await rm(join(proofDir, 'paused'), { force: true });
    const cue = 'b-worker-cue-' + phase;
    let hubTaskId;
    if (phase === 'confirmed') {
      const task = (await a.call('orchestration.taskCreate', { runId: run.id, spec: cue })).task;
      await a.call('startOrchestrationCall', 'confirmed', 'dispatchTask', { taskId: task.id, to });
      const proposals = await until(async () => (await a.call('orchestration.getSnapshot', run.id)).pendingProposals,
        pending => pending.length > 0);
      await a.call('orchestration.approveDispatchProposal', proposals[0].id);
      finalProxy = (await a.call('orchestrationResult', 'confirmed')).dispatch;
      hubTaskId = finalProxy.hubTaskId;
    } else {
      hubTaskId = (await a.call('send', 'dispatch.create', { ...config, task: cue })).value.id;
    }
    await until(() => text(join(proofDir, 'paused')), marker => marker.includes(phase + '\n'));
    const before = await journal(hubTaskId);
    assert.equal(before.phase, phase === 'launching-partial' ? 'launching' : phase);
    if (phase === 'possible') await until(() => text(proof(before.launch, '.input')), output => output.includes(cue));
    await b.kill();
    await restart();
    const uncertain = phase === 'launching-partial' || phase === 'possible';
    const latest = await taskFor(a, hubTaskId, uncertain ? 'reconcile' : 'running').catch(async error => {
      const row = (await a.call('getSnapshot')).entities.task.find(value => value.id === hubTaskId);
      const local = await journal(hubTaskId);
      throw new Error(phase + ' recovery observed Hub=' + row?.status + ', local=' + local?.phase +
        ', reason=' + (row?.dispatchFailure?.code ?? row?.output?.[0] ?? ''), { cause: error });
    });
    const restored = await journal(hubTaskId);
    assert.equal(restored.attemptId, before.attemptId);
    assert.equal(restored.phase, uncertain ? 'reconcile' : 'confirmed');
    if (before.launch) assert.deepEqual(restored.launch, before.launch);
    assert.equal(git(restored.launch.worktreePath, 'rev-parse', 'HEAD'), baseCommit);
    assert.match(restored.launch.branch, /^aha\/worker\/remote-/);
    assert.equal((await text(proof(restored.launch, '.launch'))).split('\n').filter(Boolean).length, 1);
    const captured = phase === 'launching-partial' ? await text(proof(restored.launch, '.input')) :
      await until(() => text(proof(restored.launch, '.input')), output => output.includes(cue)).catch(async error => {
        const observed = await text(proof(restored.launch, '.input'));
        throw new Error(phase + ': fake CLI did not see the cue (received ' + observed.length + ' bytes)', { cause: error });
      });
    assert.equal(captured.split(cue).length - 1, phase === 'launching-partial' ? 0 : 1);
    if (!uncertain) assert.equal(latest.remoteDispatchId, restored.localDispatchId);
  }

  const running = await until(() => a.call('store.getDispatchContext', finalProxy.id), row =>
    row?.remoteDispatchId && row.remoteState === 'running' && !row.remoteSyncStale);
  const bWorker = await b.call('store.getDispatchContext', running.remoteDispatchId);
  await assert.rejects(b.call('orchestration.delegateTask', {
    from: bWorker.assigneePaneId, runId: bWorker.runId, task: 'Unexpected nested work',
  }), /不允许嵌套派发/);
  await b.call('disconnect');
  await until(() => a.call('store.getDispatchContext', running.id), row => row?.remoteSyncStale);
  await a.call('advanceClock', 10 * 60_000);
  await a.call('orchestration.reconcileStaleDispatches');
  const offline = await a.call('store.getDispatchContext', running.id);
  assert.equal(offline.status, 'dispatched');
  assert.equal(offline.remoteState, 'running');
  await b.call('connect', hub.account);
  await connected(b);
  const resumed = await until(() => a.call('store.getDispatchContext', running.id), row => !row.remoteSyncStale);
  assert.equal(resumed.hubTaskId, running.hubTaskId);
  assert.equal(resumed.attemptId, running.attemptId);
  await b.call('startOrchestrationCall', 'question', 'askCoordinatorByPane', bWorker.assigneePaneId, {
    question: 'Which input should I use?', wait: true, timeoutMs: 30_000,
  });
  const question = await until(() => a.call('store.listQuestions', { dispatchId: running.id, status: 'pending' }),
    rows => rows.length === 1);
  await a.call('orchestration.replyFromCoordinator', { id: question[0].messageId, body: 'Use the fixture input.' });
  assert.equal((await b.call('orchestrationResult', 'question')).answer, 'Use the fixture input.');

  const identity = { taskId: running.hubTaskId, attemptId: running.attemptId };
  let mapped = bWorker;
  for (const [index, char] of ['c', 'd'].entries()) {
    const summary = 'Completed locally ' + index;
    await b.call('orchestration.workerDoneByPane', mapped.assigneePaneId, { outcome: 'completed', summary });
    await until(async () => (await a.call('getSnapshot')).entities.task.find(row => row.id === identity.taskId),
      row => row?.dispatchMessages?.some(message => message.text === summary));
    const settled = await b.call('store.getDispatchContext', mapped.id);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.retained, true);
    await b.call('advanceClock', 10 * 60_000);
    await b.call('orchestration.reconcileStaleDispatches');
    assert.equal((await b.call('store.getDispatchContext', mapped.id)).status, 'completed');
    assert.ok(!(await b.call('orchestration.inspectRunsForStallWatchdog')).some(row => row.runId === mapped.runId));
    await b.call('send', 'task.event', {
      ...identity, status: 'snapshot-ready', snapshotOid: char.repeat(40), baseCommit,
      branch: 'aha/remote/fixture/' + char.repeat(12),
    });
    await taskFor(a, identity.taskId, 'snapshot-ready');
    const prior = mapped.id;
    await a.call('orchestration.messageWorkerByRole', 'coordinator', { role: running.id, message: 'Revise the fixture ' + index });
    const updated = await until(() => a.call('store.getDispatchContext', running.id),
      row => row.remoteState === 'running' && row.remoteDispatchId !== prior);
    mapped = await b.call('store.getDispatchContext', updated.remoteDispatchId);
    assert.equal(mapped.assigneePaneId, bWorker.assigneePaneId);
    assert.equal(mapped.followUpOfDispatchId, prior);
  }
  assert.equal((await b.call('store.listDispatches', { runId: bWorker.runId })).length, 3);
  const uncertainCue = 'Uncertain supplement never resent';
  await b.call('orchestration.workerDoneByPane', mapped.assigneePaneId, { outcome: 'completed', summary: 'Last report' });
  await b.call('rejectInputContaining', uncertainCue);
  await a.call('orchestration.messageWorkerByRole', 'coordinator', { role: running.id, message: uncertainCue });
  const unsettled = await taskFor(a, identity.taskId, 'reconcile');
  assert.equal(unsettled.remoteDispatchId, mapped.id);
  assert.equal(unsettled.pendingFollowups.at(-1).delivered, false);
  const uncertainHead = (await b.call('store.listDispatches', { runId: bWorker.runId })).at(-1);
  assert.equal(uncertainHead.followUpOfDispatchId, mapped.id);

  assert.equal((await b.call('workerStopExact', identity.attemptId)).status, 'stopped');
  await b.call('send', 'task.event', { ...identity, status: 'stopped', exitConfirmed: true });
  const next = (await a.call('send', 'task.control', { ...identity, operation: 'continue' })).value;
  assert.notEqual(next.attemptId, identity.attemptId);
  const later = await taskFor(a, identity.taskId, 'running');
  assert.equal(later.attemptId, next.attemptId);
  await assert.rejects(a.call('send', 'task.control', { ...identity, operation: 'release' }), { code: 'OBSOLETE_ATTEMPT' });
  assert.deepEqual(await b.call('workerStopExact', identity.attemptId), { status: 'ended', message: '原执行已结束' });
  assert.equal((await b.call('store.getDispatchContext', later.remoteDispatchId)).status, 'dispatched');
});
