import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { TerminalClient } from '../dist-electron/terminal-daemon/client.js';
import { createDispatchRepositories, git } from './fixtures/collaboration-git.mjs';
import { fixtureAvailable, startDevice, startHub, until } from './fixtures/collaboration-harness.mjs';

const decode = frame => Buffer.from(frame.data, 'base64').toString('utf8');
const connected = device => until(() => device.call('getStatus'), status => status.connected);
const taskFor = (device, id, predicate) => until(() => device.call('getTask', id), row => row && predicate(row));
const outputMarker = number => 'Output ' + number + ' <redacted>';
const initialCredential = 'aha_dispatch_aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const laterCredential = 'aha_dispatch_11111111-2222-4333-8444-555555555555';

async function cleanup(root, daemonDir, devices) {
  await Promise.allSettled(devices.map(device => device?.close()));
  const client = await TerminalClient.connect(daemonDir).catch(() => undefined);
  if (client) {
    try {
      for (const row of await client.inventory()) {
        if (row.exited) continue;
        await client.attach(row.terminalId);
        await client.terminate(row.terminalId);
      }
    } finally { client.disconnect(); }
    for (let retry = 0; retry < 50; retry++) {
      try { process.kill(client.descriptor.pid, 0); } catch { break; }
      await delay(100);
    }
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

test('real dispatch terminal replay, resume, takeover, rework and 10 independent project revocations', {
  skip: !fixtureAvailable, timeout: 360_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'aha-dispatch-terminal-'));
  const aPath = join(root, 'A');
  const bPath = join(root, 'B');
  const proof = join(root, 'proof');
  const daemonDir = join(bPath, 'terminal-daemon');
  let a;
  let b;
  t.after(() => cleanup(root, daemonDir, [a, b]));
  const { aRepo, bRepo, origin, environment } = await createDispatchRepositories(root);
  environment.AHA_TEST_WORKER_RUNTIME = process.execPath;
  environment.AHA_TEST_TERMINAL_VIEW = '1';
  await Promise.all([mkdir(aPath), mkdir(bPath), mkdir(proof)]);
  const hub = await startHub(t);
  const aGitConfig = join(root, 'git-config-a');
  const originalGitConfig = await readFile(environment.GIT_CONFIG_GLOBAL, 'utf8');
  await writeFile(aGitConfig, originalGitConfig);
  a = await startDevice(t, aPath, { ...environment, GIT_CONFIG_GLOBAL: aGitConfig });
  b = await startDevice(t, bPath, environment);
  await Promise.all([a.call('connect', hub.account, hub.token), b.call('connect', hub.account, hub.token)]);
  const [, bStatus] = await Promise.all([connected(a), connected(b)]);
  await a.call('startOrchestration', aRepo);
  await b.call('startOrchestration', bRepo);
  await b.call('enableRemoteWorkers', proof);
  await b.call('configuration.configureDevice', true, 8);
  const project = (await a.call('send', 'project.create', { config: {
    name: 'Terminal fixture', repository: { provider: 'github', canonicalUrl: origin },
    repositoryIdentity: { provider: 'github', owner: 'fixture', repo: 'remote-origin',
      objectFormat: 'sha1', initialCommit: git(aRepo, 'rev-parse', 'HEAD') },
  } })).value;
  await until(() => b.call('configuration.listProjects'), projects => projects.some(row => row.projectId === project.id));
  const target = 'remote-agent:' + bStatus.deviceId + '/claude';
  const run = (await a.call('orchestration.runCreate', { objective: 'Remote terminal' })).run;
  const authorize = async () => {
    await b.call('configuration.authorizeProject', project.id, bRepo, true, true);
    await until(() => a.call('orchestration.listRemoteAgents'), rows => rows.some(agent => agent.handle === target && !agent.reason));
  };
  await authorize();

  async function launch(title) {
    const task = (await a.call('orchestration.taskCreate', { runId: run.id, spec: title })).task;
    await a.call('startOrchestrationCall', title, 'dispatchTask', { taskId: task.id, to: target });
    const proposal = await until(async () => (await a.call('orchestration.getSnapshot', run.id)).pendingProposals[0]);
    await a.call('orchestration.approveDispatchProposal', proposal.id);
    const { dispatch: proxy } = await a.call('orchestrationResult', title);
    const binding = await taskFor(a, proxy.hubTaskId, row => row.status === 'running' && row.dispatchTerminalId);
    await taskFor(b, proxy.hubTaskId, row => row.dispatchTerminalId === binding.dispatchTerminalId);
    const execution = await b.call('store.getDispatchContext', binding.remoteDispatchId);
    return { proxy, pane: execution.assigneePaneId, binding,
      identity: { taskId: binding.id, attemptId: binding.attemptId } };
  }

  const open = proxy => a.call('openTerminalViewer', proxy.id);
  const read = viewer => a.call('readTerminalViewer', viewer);
  const close = viewer => a.call('closeTerminalViewer', viewer);
  const page = (viewer, predicate) => until(() => read(viewer), value =>
    value.state === 'closed' || predicate(value));
  const snapshot = async viewer => {
    const result = await page(viewer, value => value.frames?.some(frame => frame.kind === 'snapshot'));
    assert.notEqual(result.state, 'closed', JSON.stringify(result));
    return result.frames.find(frame => frame.kind === 'snapshot');
  };
  const nextOutput = async (viewer, marker) => {
    const result = await page(viewer, value => value.frames?.some(frame => decode(frame).includes(marker)));
    assert.notEqual(result.state, 'closed', JSON.stringify(result));
    return { page: result, frame: result.frames.find(frame => decode(frame).includes(marker)) };
  };
  const audit = pane => b.call('terminalOperations', pane);
  const input = async (pane, number) => {
    assert.equal((await b.call('manualInput', pane, 'fixture-stream-output:' + number + '\r')).ok, true);
  };

  const first = await launch('Stream lifecycle');
  const { pane } = first;
  await assert.rejects(b.call('dispatchStream', {
    operation: 'subscribe', ...first.identity, terminalId: first.binding.dispatchTerminalId,
    subscriptionId: randomUUID().replaceAll('-', ''), afterSequence: null,
  }), { code: 'STREAM_FORBIDDEN' });
  const initialViewer = await open(first.proxy);
  const initial = await snapshot(initialViewer);
  assert.match(decode(initial), /Initial <redacted>/);
  assert.ok(!decode(initial).includes(initialCredential));
  await b.call('setTakeover', pane, true);
  await page(initialViewer, value => value.takenOver);
  await input(pane, 1);
  const during = await nextOutput(initialViewer, outputMarker(1));
  assert.equal(during.page.takenOver, true);
  assert.equal(during.frame.kind, 'output');
  assert.equal(during.frame.afterSequence, initial.sequence);
  assert.ok(!decode(during.frame).includes(laterCredential));
  await b.call('workerHookState', pane, 'waiting');
  const needsInput = await until(() => a.call('store.getDispatchContext', first.proxy.id), row => !!row.remoteInputPrompt);
  assert.match(needsInput.remoteInputPrompt, /Output 1 <redacted>/);
  assert.ok(!needsInput.remoteInputPrompt.includes(laterCredential));
  assert.ok(Array.from(needsInput.remoteInputPrompt).length <= 500);
  await b.call('workerHookState', pane, 'working');
  await until(() => a.call('store.getDispatchContext', first.proxy.id), row => !row.remoteInputPrompt);
  await b.call('setTakeover', pane, false);
  assert.equal((await page(initialViewer, value => value.takenOver === false)).state, 'streaming');

  const fakeToken = 'ghp_FixtureCredentialShouldNeverReachA';
  const brokenGitConfig = '[url "' + pathToFileURL(join(root, fakeToken)).href + '"]\n\tinsteadOf = ' + origin + '\n';
  const waitForPullFailure = () => until(() => a.call('store.getDispatchContext', first.proxy.id), row => row.remotePullFailure);
  await writeFile(aGitConfig, brokenGitConfig);
  assert.equal((await b.call('reportFromWorker', pane, 1)).ok, true);
  await taskFor(a, first.binding.id, row => row.status === 'snapshot-ready');
  const autoFailure = await waitForPullFailure();
  assert.equal(autoFailure.remotePullFailure.retryable, true);
  assert.match(autoFailure.remoteResultError, /<redacted>/);
  assert.ok(!autoFailure.remoteResultError.includes(fakeToken));
  await writeFile(aGitConfig, originalGitConfig);
  await delay(Math.max(0, autoFailure.remotePullFailure.nextAt - Date.now()));
  await until(() => a.call('store.getDispatchContext', first.proxy.id), row => {
    if (row.remotePullFailure?.failures > 1) assert.fail(row.remoteResultError);
    return row.remoteState === 'delivered';
  });
  await a.call('orchestration.messageWorkerByRole', 'coordinator', {
    role: first.proxy.id, message: 'Fixture rework on the retained terminal',
  });
  const reworked = await taskFor(a, first.binding.id, row =>
    row.status === 'running' && row.remoteDispatchId !== first.binding.remoteDispatchId);
  assert.equal(reworked.dispatchTerminalId, first.binding.dispatchTerminalId);
  await taskFor(b, first.binding.id, row => row.remoteDispatchId === reworked.remoteDispatchId);
  assert.equal((await b.call('store.getDispatchContext', reworked.remoteDispatchId)).assigneePaneId, pane);
  await b.call('setTakeover', pane, true);
  await input(pane, 2);
  const continued = await nextOutput(initialViewer, outputMarker(2));
  assert.equal(continued.page.dispatchId, reworked.remoteDispatchId);
  assert.equal(continued.frame.kind, 'output');
  await close(initialViewer);

  for (let cycle = 0; cycle < 10; cycle++) {
    const before = await audit(pane);
    const viewer = await open(first.proxy);
    const checkpoint = await snapshot(viewer);
    await a.call('blockRequests', true);
    await until(() => a.call('getStatus'), status => !status.connected);
    assert.equal((await read(viewer)).state, 'reconnecting');
    const offlineNumber = 100 + cycle;
    await input(pane, offlineNumber);
    await a.call('blockRequests', false);
    await connected(a);
    const resumed = await nextOutput(viewer, outputMarker(offlineNumber));
    assert.equal(resumed.frame.kind, 'output');
    assert.equal(resumed.frame.afterSequence, checkpoint.sequence);
    await close(viewer);
    await input(pane, 200 + cycle);
    await until(() => readFile(join(proof, pane.slice('local-'.length) + '.input'), 'utf8'),
      contents => contents.includes('fixture-stream-output:' + (200 + cycle) + '\r'));
    assert.deepEqual(await audit(pane), { ...before, input: before.input + 2 });
  }
  const transportFrames = (await b.call('publishedTerminalFrames')).map(decode).join('');
  assert.ok(transportFrames.includes('Initial <redacted>'));
  assert.ok(transportFrames.includes(outputMarker(1)));
  assert.ok(!transportFrames.includes(initialCredential) && !transportFrames.includes(laterCredential));

  const createCount = await a.call('posts', 'dispatch.create');
  await writeFile(aGitConfig, brokenGitConfig);
  assert.equal((await b.call('reportFromWorker', pane, 2)).ok, true);
  const manualFailure = await waitForPullFailure();
  assert.equal(manualFailure.remotePullFailure.retryable, true);
  await writeFile(aGitConfig, originalGitConfig);
  await a.call('orchestration.retryRemoteResult', first.proxy.id);
  await until(() => a.call('store.getDispatchContext', first.proxy.id), row => row.remoteState === 'delivered');
  assert.equal(await a.call('posts', 'dispatch.create'), createCount);
  const launchLog = await readFile(join(proof, pane.slice('local-'.length) + '.launch'), 'utf8');
  assert.equal(launchLog.trim(), 'started');

  await b.call('send', 'task.event', {
    ...first.identity, status: 'snapshot-ready', baseCommit: reworked.baseCommit,
    snapshotOid: 'a'.repeat(40), branch: 'aha/remote/' + reworked.requestId + '/bbbbbbbbbbbb',
  });
  const rejection = await waitForPullFailure();
  assert.equal(rejection.remotePullFailure.retryable, false);
  assert.equal(rejection.remotePullFailure.nextAt, undefined);
  assert.match(rejection.remoteResultError, /成果分支与派发和 snapshotOid 不符/);
  await assert.rejects(a.call('orchestration.retryRemoteResult', first.proxy.id), /无法重试拉取/);
  const control = await b.call('setTakeover', pane, false);
  await taskFor(a, first.binding.id, row => row.controlEpoch === control.epoch);
  const rejectedAfterRevision = await a.call('store.getDispatchContext', first.proxy.id);
  assert.equal(rejectedAfterRevision.remotePullFailure.failures, 1);

  const expectClosed = async (proxy, viewer, code) => {
    const expected = { state: 'closed', code };
    assert.deepEqual(await page(viewer, () => false), expected);
    await close(viewer);
    const newViewer = await open(proxy);
    assert.deepEqual(await page(newViewer, () => false), expected);
    await close(newViewer);
  };
  const releasedViewer = await open(first.proxy);
  await snapshot(releasedViewer);
  await a.call('send', 'task.control', { ...first.identity, operation: 'release' });
  await expectClosed(first.proxy, releasedViewer, 'STREAM_CLOSED');
  assert.equal((await taskFor(a, first.binding.id, row => row.status === 'released')).exitConfirmed, true);

  const stopping = await launch('Confirmed stop');
  const stoppedViewer = await open(stopping.proxy);
  await snapshot(stoppedViewer);
  await a.call('send', 'task.control', { ...stopping.identity, operation: 'stop' });
  assert.equal((await taskFor(a, stopping.binding.id, row => row.status === 'stopped')).exitConfirmed, true);
  await expectClosed(stopping.proxy, stoppedViewer, 'STREAM_CLOSED');

  for (let cycle = 0; cycle < 10; cycle++) {
    if (cycle) await authorize();
    const execution = await launch('Revocation ' + cycle);
    await b.call('setTakeover', execution.pane, true);
    const viewer = await open(execution.proxy);
    await snapshot(viewer);
    const before = await audit(execution.pane);
    await b.call('configuration.revokeProject', project.id);
    await expectClosed(execution.proxy, viewer, 'STREAM_REVOKED');
    const stopped = await taskFor(a, execution.binding.id, row => row.status === 'stopped');
    assert.equal(stopped.exitConfirmed, true);
    assert.equal(stopped.stopReason, 'authorization-revoked');
    const after = await audit(execution.pane);
    assert.equal(after.input, before.input);
    assert.equal(after.resize, before.resize);
    assert.equal(after.detach, before.detach);
    assert.equal(after.terminate, (before.terminate ?? 0) + 1, 'only the Worker stop path terminates');
  }
});
