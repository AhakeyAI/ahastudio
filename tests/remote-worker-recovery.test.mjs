import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { remoteErrorMessage } from '../dist-electron/format-error.js';
import { TerminalClient } from '../dist-electron/terminal-daemon/client.js';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';
import { cleanupTerminalFixture, fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';

const connected = device => until(() => device.call('getStatus'), status => status.connected);
const taskFor = async (device, id, status) => until(async () =>
  (await device.call('getSnapshot'))?.entities.task.find(task => task.id === id), task => task?.status === status);
const text = path => readFile(path, 'utf8').catch(error => {
  if (error.code === 'ENOENT') return '';
  throw error;
});

test('remote diagnostics preserve the useful error, redact credentials and bound the message', () => {
  const error = new Error('ConPTY launch failed: https://fixture:private@github.com/repo token=private ' +
    'ghp_fixturetoken aha_dispatch_fixture ' + '🙂'.repeat(1100));
  const result = remoteErrorMessage(error, 'fallback', text => text.replaceAll('aha_dispatch_fixture', '<redacted>'));
  assert.match(result, /^ConPTY launch failed: https:\/\/<redacted>@github\.com\/repo token=<redacted>/);
  assert.doesNotMatch(result, /private|ghp_fixturetoken|aha_dispatch_fixture|Error:/);
  assert.equal(Array.from(result).length, 1000);
});

test('an unobserved turn reconciles, resumes and settles once on its original Worker', {
  skip: !fixtureAvailable, timeout: 100_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-worker-reconcile-'));
  const proofDir = join(root, 'proof');
  const bProfile = join(root, 'B');
  const devices = [];
  t.after(() => cleanupTerminalFixture(root, join(bProfile, 'terminal-daemon'), devices));
  const { aRepo, bRepo, origin, environment } = await createDispatchRepositories(root);
  environment.AHA_TEST_WORKER_RUNTIME = process.execPath;
  const hub = await startHub(t);
  const a = await startDevice(t, join(root, 'A'), environment);
  let b = await startDevice(t, bProfile, environment);
  devices.push(a, b);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, bStatus] = await Promise.all([connected(a), connected(b)]);
  await a.call('startOrchestration', aRepo, null, { confirmMode: 'always-ui' });
  await b.call('startOrchestration', bRepo, null, { suppressTurnStart: true });
  await b.call('enableRemoteWorkers', proofDir);
  await b.call('configuration.configureDevice', true, 1);
  const baseCommit = git(aRepo, 'rev-parse', 'HEAD');
  const project = (await a.call('send', 'project.create', { config: {
    name: 'Fixture', repository: { provider: 'github', canonicalUrl: origin },
    repositoryIdentity: {
      provider: 'github', owner: 'fixture', repo: 'remote-origin', objectFormat: 'sha1', initialCommit: baseCommit,
    },
  } })).value;
  await until(() => b.call('configuration.listProjects'), rows => rows.some(row => row.projectId === project.id));
  await b.call('configuration.authorizeProject', project.id, bRepo, true);
  const target = 'remote-agent:' + bStatus.deviceId + '/claude';
  await until(() => a.call('orchestration.listRemoteAgents'), rows => rows.some(agent => agent.handle === target && !agent.reason));
  const run = (await a.call('orchestration.runCreate', { objective: 'Reconcile one Worker' })).run;
  const cue = 'reconcile-single-prompt';
  const seed = (await a.call('orchestration.taskCreate', { runId: run.id, spec: cue })).task;
  const { proposalId } = await a.call('orchestration.dispatchTask', { taskId: seed.id, to: target });
  await a.call('orchestration.approveDispatchProposal', proposalId);
  const proxy = await until(() => a.call('store.getLatestDispatchForTask', seed.id), row => row?.hubTaskId);
  const uncertain = await taskFor(a, proxy.hubTaskId, 'reconcile');
  await until(() => a.call('store.getDispatchContext', proxy.id), row => row.remoteState === 'needs_reconciliation');
  const original = await b.call('store.getDispatchContext', uncertain.remoteDispatchId);
  assert.ok(original.promptSentAt);
  assert.equal((await b.call('getTask', uncertain.id)).attemptId, uncertain.attemptId);
  await b.close();
  b = await startDevice(t, bProfile, environment);
  devices.push(b);
  await b.call('connect', hub.account);
  await connected(b);
  await b.call('startOrchestration', bRepo, null, { suppressTurnStart: true });
  await b.call('enableRemoteWorkers', proofDir);
  await until(() => b.call('store.getDispatchContext', original.id), row => row?.assigneePaneId === original.assigneePaneId);
  await delay(3_000);
  assert.equal((await a.call('getTask', uncertain.id)).status, 'reconcile');
  await b.call('workerHookState', original.assigneePaneId, 'working');
  const running = await taskFor(a, uncertain.id, 'running');
  assert.equal(running.remoteDispatchId, original.id);
  assert.equal(running.attemptId, uncertain.attemptId);
  await b.call('advanceClock', 301_000);
  await b.call('sweepStaleDispatches');
  const stalled = await taskFor(a, uncertain.id, 'reconcile');
  assert.match(stalled.output.at(-1), /heartbeat_timeout/);
  assert.equal(stalled.exitConfirmed, undefined);
  await until(() => a.call('store.getDispatchContext', proxy.id), row => row.remoteState === 'needs_reconciliation');
  assert.ok((await b.call('reportFromWorker', original.assigneePaneId, 1)).ok);
  const done = await taskFor(a, uncertain.id, 'snapshot-ready');
  assert.equal(done.attemptId, uncertain.attemptId);
  assert.equal(done.snapshots.length, 1);
  await until(() => a.call('store.getDispatchContext', proxy.id), row => row.remoteState === 'delivered');
  const journal = JSON.parse(await readFile(join(bProfile, 'collaboration', 'incoming.json'), 'utf8'));
  const terminalId = journal.intents.find(item => item.taskId === uncertain.id).launch.terminalId;
  assert.equal((await text(join(proofDir, terminalId + '.input'))).split(cue).length - 1, 1);
  await a.call('send', 'task.control', { taskId: uncertain.id, attemptId: uncertain.attemptId, operation: 'stop' });
  await taskFor(a, uncertain.id, 'stopped');
  await assert.rejects(b.call('orchestration.workerDoneByPane', original.assigneePaneId, {
    outcome: 'completed', summary: 'Late fixture report',
  }), /迟到成果，未发布/);
  assert.equal((await taskFor(a, uncertain.id, 'stopped')).snapshots.length, 1);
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
  const { aRepo, bRepo, origin, remote, environment } = await createDispatchRepositories(root);
  environment.AHA_TEST_WORKER_RUNTIME = process.execPath;
  await Promise.all([mkdir(aPath), mkdir(bPath), mkdir(proofDir)]);
  const hub = await startHub(t);
  a = await startDevice(t, aPath, environment);
  b = await startDevice(t, bPath, environment);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, bStatus] = await Promise.all([connected(a), connected(b)]);
  await a.call('startOrchestration', aRepo, null, { confirmMode: 'always-ui' });
  await b.call('configuration.configureDevice', true, 8);
  const baseCommit = git(aRepo, 'rev-parse', 'HEAD');
  const project = (await a.call('send', 'project.create', { config: {
    name: 'Fixture', repository: { provider: 'github', canonicalUrl: origin },
    repositoryIdentity: { provider: 'github', owner: 'fixture', repo: 'remote-origin', objectFormat: 'sha1', initialCommit: baseCommit },
  } })).value;
  await until(() => b.call('configuration.listProjects'), rows => rows.some(row => row.projectId === project.id));
  await b.call('configuration.authorizeProject', project.id, bRepo, true, true);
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
      const { proposalId } = await a.call('orchestration.dispatchTask', { taskId: task.id, to });
      await a.call('orchestration.approveDispatchProposal', proposalId);
      finalProxy = await until(() => a.call('store.getLatestDispatchForTask', task.id), row => row?.hubTaskId);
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
    assert.equal(restored.phase, phase === 'possible' ? 'possible' : uncertain ? 'reconcile' : 'confirmed');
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
  // A can replay the committed running task before B persists its own Hub projection.
  // The execution-side approval forwarder reads that projection before forwarding a hook.
  await until(() => b.call('getTask', running.hubTaskId), task =>
    task?.status === 'running' && task.attemptId === running.attemptId &&
    task.remoteDispatchId === running.remoteDispatchId);
  const bWorker = await b.call('store.getDispatchContext', running.remoteDispatchId);
  await until(() => b.call('store.getActiveDispatchesForPane', bWorker.assigneePaneId),
    dispatches => dispatches.at(-1)?.id === bWorker.id);

  async function holdForwardedApproval(key, previousApprovalId) {
    await b.call('holdWorkerApproval', key, bWorker.assigneePaneId);
    const local = await until(() => b.call('orchestration.getLocalWorkerApproval', bWorker.id),
      approval => approval?.status === 'pending' && approval.approvalId !== previousApprovalId);
    return until(async () => (await a.call('orchestration.getSnapshot', run.id)).openApprovals
      .find(approval => approval.approvalId === local.approvalId && approval.dispatchId === running.id));
  }

  const remoteApproval = await holdForwardedApproval('tool-approval');
  await a.call('orchestration.decideWorkerApproval', 'allow', { id: remoteApproval.approvalId, dispatchId: running.id });
  const firstDecision = await b.call('orchestrationResult', 'tool-approval');
  assert.equal(firstDecision.held, true);
  assert.match(firstDecision.hookStdout, /"behavior":"allow"/);
  const localApproval = await holdForwardedApproval('local-approval', remoteApproval.approvalId);
  await b.call('orchestration.deny', { id: localApproval.approvalId, dispatchId: bWorker.id, reason: 'Local decision' });
  const localDecision = await b.call('orchestrationResult', 'local-approval');
  assert.match(localDecision.hookStdout, /"behavior":"deny"/);
  await until(async () => (await a.call('getSnapshot')).entities.approval.find(item => item.id === localApproval.approvalId),
    item => item?.effectiveDecision === 'deny');
  await assert.rejects(a.call('send', 'approval.decide', { approvalId: localApproval.approvalId, decision: 'allow' }),
    { status: 409 });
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
  const paneId = bWorker.assigneePaneId;
  const denied = { ok: false, error: '需要先接管' };
  assert.deepEqual(await b.call('manualInput', paneId, 'key-before'), denied);
  assert.deepEqual(await b.call('manualInput', paneId, 'retained-transcript'), denied);
  assert.equal((await b.call('manualInput', 'fixture-local-input', 'local-key')).written, 'local-key');
  assert.equal((await b.call('manualInput', 'fixture-local-input', 'local-voice')).written, 'local-voice');
  await b.call('captureAutomaticInput', paneId);
  const taken = await b.call('setTakeover', paneId, true);
  assert.ok(taken.takenOver);
  await until(() => a.call('store.getDispatchContext', running.id), row => row.remoteTakenOver);
  await assert.rejects(a.call('orchestration.replyFromCoordinator', {
    id: question[0].messageId, body: 'Do not deliver during takeover',
  }), /B 已接管/);
  await assert.rejects(a.call('orchestration.messageWorkerByRole', 'coordinator', {
    role: running.id, message: 'Do not steer during takeover',
  }), /B 已接管/);
  assert.equal((await b.call('useCapturedInput', paneId, 'old-automation')).ok, false);
  assert.equal((await b.call('manualInput', paneId, 'retained-transcript')).ok, true);
  await b.call('beginTranscript', paneId, 'in-flight');
  await assert.rejects(b.call('setTakeover', paneId, false), /语音转写/);
  await b.call('finishTranscript', 'in-flight');
  const returned = await b.call('setTakeover', paneId, false);
  assert.equal(returned.epoch, taken.epoch + 1);
  await until(() => a.call('store.getDispatchContext', running.id), row => !row.remoteTakenOver && row.remoteControlEpoch === returned.epoch);
  assert.deepEqual(await b.call('manualInput', paneId, 'late-transcript'), denied);
  assert.equal((await b.call('useCapturedInput', paneId, 'old-automation')).ok, false);
  const inputPath = proof((await journal(running.hubTaskId)).launch, '.input');
  const recorded = await until(() => text(inputPath), data => data.includes('retained-transcript'));
  assert.equal(recorded.split('retained-transcript').length - 1, 1);
  for (const dropped of ['key-before', 'late-transcript', 'old-automation', 'Do not steer']) {
    assert.ok(!recorded.includes(dropped));
  }
  await a.call('orchestration.replyFromCoordinator', { id: question[0].messageId, body: 'Use the fixture input.' });
  assert.equal((await b.call('orchestrationResult', 'question')).answer, 'Use the fixture input.');

  const identity = { taskId: running.hubTaskId, attemptId: running.attemptId };
  await assert.rejects(a.call('orchestration.workerDiff', { dispatchId: running.id }), /远端成果尚未拉取/);
  await assert.rejects(a.call('orchestration.workerIntegrate', { dispatchId: running.id }), /远端成果尚未拉取/);
  await assert.rejects(a.call('orchestration.delegateTask', { reviewOf: running.id, runId: running.runId }), /远端成果尚未拉取/);
  let mapped = bWorker;
  const mirrored = [];
  let rejectedReview;
  const hook = join(remote, 'hooks', 'pre-receive');
  await writeFile(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  for (const index of [0, 1]) {
    const summary = 'Fixture report ' + index;
    assert.equal((await b.call('reportFromWorker', mapped.assigneePaneId, index)).ok, true);
    await until(async () => (await a.call('getSnapshot')).entities.task.find(row => row.id === identity.taskId),
      row => row?.dispatchMessages?.some(message => message.text === summary)).catch(async error => {
        const local = await b.call('store.getDispatchContext', mapped.id);
        const hubTask = await a.call('getTask', identity.taskId);
        const report = await text(join(proofDir, mapped.assigneePaneId.slice('local-'.length) + '.report-error'));
        throw new Error('Fixture report missing: local=' + local?.status + ', Hub=' + hubTask?.status +
          ', report=' + report + ', reason=' + (hubTask?.output?.at(-1) ?? ''), { cause: error });
      });
    const settled = await b.call('store.getDispatchContext', mapped.id);
    assert.equal(settled.status, 'completed');
    assert.equal(settled.retained, true);
    await b.call('advanceClock', 10 * 60_000);
    await b.call('orchestration.reconcileStaleDispatches');
    assert.equal((await b.call('store.getDispatchContext', mapped.id)).status, 'completed');
    assert.ok(!(await b.call('orchestration.inspectRunsForStallWatchdog')).some(row => row.runId === mapped.runId));
    await b.call('workerHookState', mapped.assigneePaneId, 'working');
    const turnStop = await b.call('workerHookState', mapped.assigneePaneId, 'done');
    assert.equal(turnStop.state, 'done');
    await delay(450);
    const retained = await b.call('store.getDispatchContext', mapped.id);
    assert.equal(retained.turnStopReportedGeneration, settled.turnStopReportedGeneration);
    assert.equal(retained.status, 'completed');
    if (index === 0) {
      const failed = await until(() => a.call('store.getDispatchContext', running.id), row => row.remoteDeliveryError);
      assert.equal(failed.attemptId, identity.attemptId);
      assert.equal(failed.remoteState, 'running');
      await rm(hook);
      await b.call('retryPublication', identity.taskId, identity.attemptId);
    }
    const ready = await taskFor(a, identity.taskId, 'snapshot-ready');
    const snapshot = ready.snapshots.at(-1);
    const mirror = await until(() => a.call('store.getDispatchContext', running.id),
      row => row.remoteState === 'delivered' && row.remoteSnapshotOid === snapshot.snapshotOid);
    assert.equal(mirror.status, 'completed');
    assert.equal(mirror.remoteDeliveryError, undefined);
    assert.equal(git(mirror.worktreePath, 'rev-parse', 'HEAD'), snapshot.snapshotOid);
    assert.equal(git(remote, 'rev-parse', 'refs/heads/' + snapshot.branch), snapshot.snapshotOid);
    const diff = await a.call('orchestration.workerDiff', { dispatchId: running.id });
    assert.equal(diff.snapshotOid, snapshot.snapshotOid);
    assert.equal(diff.changedFiles.length, 1);
    assert.equal(diff.recommendedReviewTier, 'L1');
    mirrored.push(mirror);
    if (index === 0) {
      rejectedReview = await a.call('orchestration.workerStart', {
        runId: run.id, role: 'reviewer', cliId: 'codex', cwd: aRepo, reviewOf: running.id,
      });
      assert.equal(rejectedReview.dispatch.reviewSnapshotOid, snapshot.snapshotOid);
      await a.call('orchestration.workerDoneByPane', rejectedReview.ptyId, {
        outcome: 'completed', summary: 'Blocking finding', verdict: 'reject',
        findings: [{ severity: 'P1', location: 'code.ts:1', title: 'Fix the fixture', evidence: 'First snapshot' }],
      });
      assert.equal((await a.call('store.getDispatchContext', running.id)).reviewStatus, 'rejected');
    } else {
      const previousReview = await a.call('store.getDispatchContext', rejectedReview.dispatch.id);
      assert.equal(previousReview.reviewStatus, 'rejected');
      assert.equal(previousReview.reviewSnapshotOid, mirrored[0].remoteSnapshotOid);
    }
    const prior = mapped.id;
    await a.call('orchestration.messageWorkerByRole', 'coordinator', { role: running.id, message: 'Revise the fixture ' + index });
    const updated = await until(() => a.call('store.getDispatchContext', running.id),
      row => row.remoteState === 'running' && row.remoteDispatchId !== prior);
    mapped = await b.call('store.getDispatchContext', updated.remoteDispatchId);
    assert.equal(mapped.assigneePaneId, bWorker.assigneePaneId);
    assert.equal(mapped.followUpOfDispatchId, prior);
  }
  assert.notEqual(mirrored[0].remoteSnapshotOid, mirrored[1].remoteSnapshotOid);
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

  await assert.rejects(b.call('send', 'task.control', { ...identity, operation: 'stop' }), { status: 403 });
  await a.call('orchestration.manageWorkerByRole', 'coordinator', { role: running.id, action: 'stop' });
  assert.equal((await taskFor(a, identity.taskId, 'stopped')).exitConfirmed, true);
  const next = (await a.call('send', 'task.control', { ...identity, operation: 'continue' })).value;
  assert.notEqual(next.attemptId, identity.attemptId);
  const later = await taskFor(a, identity.taskId, 'running');
  assert.equal(later.attemptId, next.attemptId);
  await assert.rejects(a.call('send', 'task.control', { ...identity, operation: 'release' }), { code: 'OBSOLETE_ATTEMPT' });
  await assert.rejects(a.call('send', 'task.control', { ...identity, operation: 'stop' }), { code: 'OBSOLETE_ATTEMPT' });
  assert.deepEqual(await b.call('workerStopExact', identity.attemptId), { status: 'ended', message: '原执行已结束' });
  assert.equal((await b.call('store.getDispatchContext', later.remoteDispatchId)).status, 'dispatched');

  const integrationRun = (await a.call('orchestration.runCreate', { objective: 'Integrate remote result' })).run;
  const task = (await a.call('orchestration.taskCreate', { runId: integrationRun.id, spec: 'Produce source changes' })).task;
  const { proposalId } = await a.call('orchestration.dispatchTask', { taskId: task.id, to });
  await a.call('orchestration.approveDispatchProposal', proposalId);
  const proxy = await until(() => a.call('store.getLatestDispatchForTask', task.id), row => row?.hubTaskId);
  const executing = await taskFor(a, proxy.hubTaskId, 'running');
  const executor = await b.call('store.getDispatchContext', executing.remoteDispatchId);
  const unrelated = git(aRepo, 'commit-tree', git(aRepo, 'rev-parse', 'HEAD^{tree}'), '-m', 'Unrelated fixture history');
  const forged = [
    { claimed: '4'.repeat(40), actual: baseCommit, explanation: /完整 snapshotOid 不符/ },
    { claimed: unrelated, actual: unrelated, explanation: /不是成果提交的祖先/ },
  ];
  for (const { claimed, actual, explanation } of forged) {
    const branch = 'aha/remote/' + executing.requestId + '/' + claimed.slice(0, 12);
    git(aRepo, 'push', '--quiet', remote, actual + ':refs/heads/' + branch);
    await b.call('send', 'task.event', {
      taskId: executing.id, attemptId: executing.attemptId, status: 'snapshot-ready', snapshotOid: claimed, baseCommit, branch,
    });
    await until(() => a.call('store.getDispatchContext', proxy.id), row => explanation.test(row.remoteResultError ?? ''));
    await assert.rejects(a.call('orchestration.workerIntegrate', { dispatchId: proxy.id }), /远端成果尚未拉取/);
    await a.call('orchestration.messageWorkerByRole', 'coordinator', { role: proxy.id, message: 'Send corrected snapshot' });
    await taskFor(a, executing.id, 'running');
  }
  assert.equal((await b.call('reportFromWorker', executor.assigneePaneId, 2)).ok, true);
  const resultTask = await taskFor(a, proxy.hubTaskId, 'snapshot-ready');
  const final = await until(() => a.call('store.getDispatchContext', proxy.id), row => row.remoteState === 'delivered');
  const reviewer = await a.call('orchestration.workerStart', {
    runId: integrationRun.id, role: 'reviewer', cliId: 'codex', cwd: aRepo, reviewOf: proxy.id,
  });
  assert.equal(reviewer.dispatch.reviewSnapshotOid, final.remoteSnapshotOid);
  await a.call('orchestration.workerDoneByPane', reviewer.ptyId, { outcome: 'completed', summary: 'Passed', verdict: 'pass' });
  assert.equal((await a.call('store.getDispatchContext', proxy.id)).reviewStatus, 'passed');
  const integration = await a.call('orchestration.workerIntegrate', { dispatchId: proxy.id, mode: 'squash', targetBranch: 'integration' });
  assert.equal(integration.snapshotOid, final.remoteSnapshotOid);
  assert.equal(integration.usedRunIntegrationBranch, true);
  const runReviewer = await a.call('orchestration.workerStart', {
    runId: integrationRun.id, role: 'run-reviewer', cliId: 'codex', cwd: aRepo, reviewRun: integrationRun.id,
  });
  await a.call('orchestration.workerDoneByPane', runReviewer.ptyId, { outcome: 'completed', summary: 'Run passed', verdict: 'pass' });
  const finalized = await a.call('orchestration.runFinalizeIntegration', { runId: integrationRun.id, mode: 'squash' });
  assert.equal(finalized.integrated, true);
  const released = await taskFor(a, proxy.hubTaskId, 'released');
  assert.deepEqual(released.residualBranches, []);
  assert.ok(released.exitConfirmed);
  assert.equal((await until(() => a.call('store.getDispatchContext', proxy.id), row => row.remoteState === 'released')).status, 'completed');
  await assert.rejects(stat(final.worktreePath), { code: 'ENOENT' });
  await assert.rejects(stat(executor.worktreePath), { code: 'ENOENT' });
  assert.match(git(aRepo, 'show', 'main:code.ts'), /export const item23 = 2/);
  assert.equal(git(aRepo, 'branch', '--list', final.branch), '');
  assert.equal(git(remote, 'for-each-ref', 'refs/heads/aha/remote/' + resultTask.requestId + '/'), '');
  const stopInTakeover = (await a.call('send', 'dispatch.create', { ...config, task: 'Stop while B owns input' })).value;
  const stopRunning = await taskFor(a, stopInTakeover.id, 'running');
  await taskFor(b, stopInTakeover.id, 'running');
  const stopDispatch = await b.call('store.getDispatchContext', stopRunning.remoteDispatchId);
  await b.call('setTakeover', stopDispatch.assigneePaneId, true);
  await until(async () => (await a.call('getSnapshot')).entities.task.find(row => row.id === stopRunning.id), row => row.takenOver);
  await a.call('send', 'task.control', { taskId: stopRunning.id, attemptId: stopRunning.attemptId, operation: 'stop' });
  assert.equal((await taskFor(a, stopRunning.id, 'stopped')).exitConfirmed, true);
  const laterWorker = await b.call('store.getDispatchContext', later.remoteDispatchId);
  assert.equal((await b.call('reportFromWorker', laterWorker.assigneePaneId, 3)).ok, true);
  await b.call('configuration.revokeProject', project.id);
  const revoked = await taskFor(a, later.id, 'stopped');
  assert.equal(revoked.stopReason, 'authorization-revoked');
  assert.equal(revoked.exitConfirmed, true);
  await assert.rejects(a.call('send', 'task.control', {
    taskId: later.id, attemptId: later.attemptId, operation: 'supplement', text: 'Expired permission',
  }), { code: 'DISPATCH_STOPPING' });
});

test('generation-advanced possible and persisted reconcile Workers recover and deliver without bypassing refusals', {
  skip: !fixtureAvailable, timeout: 120_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-gen-recovery-'));
  const proofDir = join(root, 'proof');
  const bProfile = join(root, 'B');
  const devices = [];
  t.after(() => cleanupTerminalFixture(root, join(bProfile, 'terminal-daemon'), devices));
  const { aRepo, bRepo, origin, environment } = await createDispatchRepositories(root);
  environment.AHA_TEST_WORKER_RUNTIME = process.execPath;
  const hub = await startHub(t);
  const a = await startDevice(t, join(root, 'A'), environment);
  let b = await startDevice(t, bProfile, environment);
  devices.push(a, b);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, bStatus] = await Promise.all([connected(a), connected(b)]);
  await a.call('startOrchestration', aRepo, null, { confirmMode: 'always-ui' });
  await b.call('startOrchestration', bRepo, null, { suppressTurnStart: true });
  await b.call('enableRemoteWorkers', proofDir);
  await b.call('configuration.configureDevice', true, 4);
  const baseCommit = git(aRepo, 'rev-parse', 'HEAD');
  const project = (await a.call('send', 'project.create', { config: {
    name: 'Fixture', repository: { provider: 'github', canonicalUrl: origin },
    repositoryIdentity: {
      provider: 'github', owner: 'fixture', repo: 'remote-origin', objectFormat: 'sha1', initialCommit: baseCommit,
    },
  } })).value;
  await until(() => b.call('configuration.listProjects'), rows => rows.some(row => row.projectId === project.id));
  await b.call('configuration.authorizeProject', project.id, bRepo, true);
  const target = 'remote-agent:' + bStatus.deviceId + '/claude';
  await until(() => a.call('orchestration.listRemoteAgents'), rows => rows.some(agent => agent.handle === target && !agent.reason));

  const incomingPath = join(bProfile, 'collaboration', 'incoming.json');
  const readIncoming = async () => JSON.parse(await readFile(incomingPath, 'utf8'));

  // Case 1: Live `possible` Worker advances processGeneration (1 -> 2) and completes via report_done.
  const run = (await a.call('orchestration.runCreate', { objective: 'Generation recovery' })).run;
  const seed1 = (await a.call('orchestration.taskCreate', { runId: run.id, spec: 'gen-recovery-live' })).task;
  const prop1 = await a.call('orchestration.dispatchTask', { taskId: seed1.id, to: target });
  await a.call('orchestration.approveDispatchProposal', prop1.proposalId);
  const proxy1 = await until(() => a.call('store.getLatestDispatchForTask', seed1.id), row => row?.hubTaskId);
  const uncertain1 = await taskFor(a, proxy1.hubTaskId, 'reconcile');
  const original1 = await b.call('store.getDispatchContext', uncertain1.remoteDispatchId);
  assert.equal(original1.processGeneration, 1);
  // Advance generation on the original Worker dispatch (simulating turn-stop + resume before report_done).
  await b.call('store.markTurnStopReported', original1.id, 1);
  await b.call('store.bumpDispatchGenerationForSteering', original1.id);
  const bumped1 = await b.call('store.getDispatchContext', original1.id);
  assert.equal(bumped1.processGeneration, 2);
  assert.ok((await b.call('reportFromWorker', original1.assigneePaneId, 1)).ok);
  const ready1 = await taskFor(a, uncertain1.id, 'snapshot-ready');
  assert.equal(ready1.snapshots.length, 1);
  assert.ok(ready1.dispatchMessages?.some(m => m.kind === 'report'));
  await until(() => a.call('store.getDispatchContext', proxy1.id), row => row?.remoteState === 'delivered');
  const saved1 = (await readIncoming()).intents.find(item => item.taskId === uncertain1.id);
  assert.equal(saved1.phase, 'confirmed');
  assert.equal(saved1.processGeneration, 2);

  // Case 2: Persisted `reconcile` record (simulating real-device upgrade from .8 where Worker already
  // completed at processGeneration=2 while incoming.json was stuck at phase=reconcile, processGeneration=1).
  const seed2 = (await a.call('orchestration.taskCreate', { runId: run.id, spec: 'gen-recovery-persisted' })).task;
  const prop2 = await a.call('orchestration.dispatchTask', { taskId: seed2.id, to: target });
  await a.call('orchestration.approveDispatchProposal', prop2.proposalId);
  const proxy2 = await until(() => a.call('store.getLatestDispatchForTask', seed2.id), row => row?.hubTaskId);
  const uncertain2 = await taskFor(a, proxy2.hubTaskId, 'reconcile');
  const original2 = await b.call('store.getDispatchContext', uncertain2.remoteDispatchId);
  await b.call('store.markTurnStopReported', original2.id, 1);
  await b.call('store.bumpDispatchGenerationForSteering', original2.id);
  // Close B, complete work locally via store + worker_done before restart, and persist reconcile/gen=1 in incoming.json.
  assert.ok((await b.call('reportFromWorker', original2.assigneePaneId, 2)).ok);
  // Wait for local dispatch to be completed with accepted worker_done, then simulate pre-fix reconcile state on disk.
  await until(() => b.call('store.getDispatchContext', original2.id), row => row?.status === 'completed');
  // Also create Case 3 (revoked/stopped refusal) before closing B.
  const seed3 = (await a.call('orchestration.taskCreate', { runId: run.id, spec: 'gen-recovery-stopped' })).task;
  const prop3 = await a.call('orchestration.dispatchTask', { taskId: seed3.id, to: target });
  await a.call('orchestration.approveDispatchProposal', prop3.proposalId);
  const proxy3 = await until(() => a.call('store.getLatestDispatchForTask', seed3.id), row => row?.hubTaskId);
  const uncertain3 = await taskFor(a, proxy3.hubTaskId, 'reconcile');
  const original3 = await b.call('store.getDispatchContext', uncertain3.remoteDispatchId);
  await b.call('store.markTurnStopReported', original3.id, 1);
  await b.call('store.bumpDispatchGenerationForSteering', original3.id);
  await a.call('send', 'task.control', { taskId: uncertain3.id, attemptId: uncertain3.attemptId, operation: 'stop' });
  await taskFor(a, uncertain3.id, 'stopped');

  // Verify Case 2 delivered even after generation bump + persisted reconcile on restart.
  await until(() => a.call('store.getDispatchContext', proxy2.id), row => row?.remoteState === 'delivered');

  // Case 2b: Explicitly downgrade a completed Worker's incoming.json entry to phase='reconcile', processGeneration=1
  // while Hub is in 'reconcile', then restart B and verify automatic recovery.
  const seed4 = (await a.call('orchestration.taskCreate', { runId: run.id, spec: 'gen-recovery-upgrade' })).task;
  const prop4 = await a.call('orchestration.dispatchTask', { taskId: seed4.id, to: target });
  await a.call('orchestration.approveDispatchProposal', prop4.proposalId);
  const proxy4 = await until(() => a.call('store.getLatestDispatchForTask', seed4.id), row => row?.hubTaskId);
  const uncertain4 = await taskFor(a, proxy4.hubTaskId, 'reconcile');
  const original4 = await b.call('store.getDispatchContext', uncertain4.remoteDispatchId);
  await b.call('disconnect');
  await until(() => b.call('getStatus'), row => !row.connected);
  await b.call('store.markTurnStopReported', original4.id, 1);
  await b.call('store.bumpDispatchGenerationForSteering', original4.id);
  assert.ok((await b.call('reportFromWorker', original4.assigneePaneId, 3)).ok);
  await until(() => b.call('store.getDispatchContext', original4.id), row => row?.status === 'completed');
  await b.close();

  const journalBefore = await readIncoming();
  const entry4 = journalBefore.intents.find(item => item.taskId === uncertain4.id);
  entry4.phase = 'reconcile';
  entry4.processGeneration = 1;
  entry4.failure = { code: 'UNKNOWN_ACCEPTANCE', message: '无法复核原 Worker 的执行身份。' };
  await writeFile(incomingPath, JSON.stringify(journalBefore));

  b = await startDevice(t, bProfile, environment);
  devices.push(b);
  await b.call('connect', hub.account);
  await connected(b);
  await b.call('startOrchestration', bRepo, null, { suppressTurnStart: true });
  await b.call('enableRemoteWorkers', proofDir);

  const recovered4 = await taskFor(a, uncertain4.id, 'snapshot-ready');
  assert.equal(recovered4.attemptId, uncertain4.attemptId);
  assert.equal(recovered4.snapshots.length, 1);
  assert.ok(recovered4.dispatchMessages?.some(m => m.kind === 'report'));
  await until(() => a.call('store.getDispatchContext', proxy4.id), row => row?.remoteState === 'delivered');
  const saved4 = (await readIncoming()).intents.find(item => item.taskId === uncertain4.id);
  assert.equal(saved4.phase, 'confirmed');
  assert.equal(saved4.processGeneration, 2);
  // Stopped task must never recover or publish.
  assert.equal((await a.call('getTask', uncertain3.id)).status, 'stopped');
  assert.equal((await a.call('getTask', uncertain3.id)).snapshots?.length ?? 0, 0);
});
