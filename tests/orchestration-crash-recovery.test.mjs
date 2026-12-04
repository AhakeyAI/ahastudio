import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executeCleanup, guardCleanup } from '../dist-electron/orchestration/cleanup-git.js';
import { CleanupOutbox } from '../dist-electron/orchestration/cleanup-outbox.js';
import { dispatchOrchestrationHttpAction } from '../dist-electron/orchestration/orchestration-http-router.js';
import { ACTIVE_DISPATCH_STATUSES } from '../dist-electron/orchestration/orchestration-lifecycle-graph.js';
import { resolveRunIntegrationWorktreePath } from '../dist-electron/orchestration/worker-git-integration.js';
import { formatRunIntegrationBranchName } from '../dist-electron/orchestration/worker-worktree-placement.js';
import { assertInvariants, assertLifecycleTransitions, captureLifecycle, crashHarness, git } from './helpers/crash-harness.mjs';

const options = { timeout: 90_000 };
const newRun = app => app.service.runCreate({ from: 'coord', paneId: 'coord', objective: 'Crash recovery' }).run;
const launch = (app, run, input = {}) => app.service.workerStart({
  from: 'coord', callerPaneId: 'coord', runId: run.id, agent: 'codex', spec: 'Implement task', ...input,
});
const report = (app, worker) => dispatchOrchestrationHttpAction(app.service, 'worker-done-self', {
  outcome: 'completed', summary: 'Work completed',
}, { callerPaneId: worker });
const only = records => { assert.equal(records.length, 1); return records[0]; };

function assertNoAutomaticWork(h, app) {
  assert.deepEqual(h.starts.filter(event => event.epoch === app.generation), [], 'restart launched a Worker');
  assert.deepEqual(h.deliveries.filter(event => event.epoch === app.generation), [], 'restart sent a PTY or provider prompt');
}

function assertDiskDispatch(h, id, status) {
  assert.equal(h.disk().dispatches.find(d => d.id === id)?.status, status, `disk status of dispatch ${id}`);
}

test('crash harness drops a queued write and refuses the synchronous quit write', options, async t => {
  const h = crashHarness(t);
  const { app } = h;
  const kept = newRun(app);
  await app.store.flushDurable();
  const hit = app.arm('persist', { occurrence: 2 });
  const create = id => app.store.createTask({ id, runId: kept.id, spec: id });
  create('queued-but-unpublished');
  assert.throws(() => create('crash-trigger'), app.caught);
  assert.equal((await hit).message, 'Simulated crash at persist #2');
  assert.deepEqual(h.disk().tasks, []);
  assert.deepEqual((await h.restart()).store.listTasks(), []);
});

for (const afterDispatch of [false, true]) {
  test(afterDispatch ? 'Worker launch: cut after dispatch is durable, before prompt delivery'
    : 'Queue launch: cut after the claim is durable, before workerStart', options, async t => {
    const h = crashHarness(t);
    const { app } = h;
    const run = newRun(app);
    await app.store.flushDurable();
    const hit = app.arm('flushDurable:after', {
      when: store => store.listTasks({ runId: run.id }).some(task => task.queuedLaunch?.state === 'claimed') &&
        Boolean(store.listDispatches({ runId: run.id }).length) === afterDispatch,
    });
    const task = app.store.createTask({ runId: run.id, spec: 'Queued task', queuedLaunch: {
      state: 'waiting', from: 'coord', callerPaneId: 'coord', coordinatorGeneration: run.consumerGeneration,
      role: 'builder', agent: 'codex', worktree: false, authorizeReviews: false,
    } });
    app.service.delegation.scheduleQueuedLaunches();
    await hit;
    assert.equal(h.disk().tasks.find(record => record.id === task.id).queuedLaunch.state, 'claimed');
    const dispatches = h.disk().dispatches.filter(d => d.taskId === task.id);
    assert.equal(dispatches.length, Number(afterDispatch));
    assert.equal(h.starts.length, Number(afterDispatch));
    assert.deepEqual(h.deliveries, []);

    const restarted = await h.restart();
    if (afterDispatch) {
      const dispatch = only(restarted.store.listDispatches({ taskId: task.id }));
      assert.equal(dispatch.id, dispatches[0].id);
      assert.equal(dispatch.stage, 'needs_reconciliation');
      assert.equal(dispatch.promptSentAt, null);
      assert.equal(restarted.store.getTask(task.id).queuedLaunch, undefined);
      const blindRetry = await restarted.service.workerStart({
        from: 'coord', callerPaneId: 'coord', runId: run.id, retryOfDispatchId: dispatch.id,
      }).catch(error => error);
      assert.equal(blindRetry.data?.code, 'reconciliation_evidence_required', 'crash-recovered needs_reconciliation also requires reconciliation');
    } else {
      assert.equal(restarted.store.getTask(task.id).queuedLaunch.state, 'needs_reconciliation');
      assert.deepEqual(restarted.store.listDispatches({ taskId: task.id }), []);
    }
    restarted.service.reconcileStaleDispatches();
    assertNoAutomaticWork(h, restarted);
  });
}

for (const afterGit of [false, true]) {
  test(`direct Worker launch retains its Git plan ${afterGit ? 'after worktree creation' : 'before Git changes'}`, options, async t => {
    const h = crashHarness(t, {
      gitRepo: true,
      beforePtySpawn: store => { if (afterGit) store.flushSync(); },
    });
    const { app, repo } = h;
    const run = newRun(app);
    const task = app.store.createTask({ runId: run.id, spec: 'Direct launch with owned Git resources' });
    await app.store.flushDurable();
    const hit = app.arm(afterGit ? 'flushSync:before' : 'flushDurable:after', {
      when: store => store.getTask(task.id)?.workerLaunchIntent?.state === 'starting',
    });
    const start = app => launch(app, run, { taskId: task.id, name: 'direct', worktree: true });
    await assert.rejects(start(app), app.caught);
    await hit;
    const intent = h.disk().tasks.find(record => record.id === task.id).workerLaunchIntent;
    assert.equal(intent.state, 'starting');
    assert.equal(existsSync(intent.worktreePath), afterGit);
    assert.equal(Boolean(git(repo, 'branch', '--list', intent.branch)), afterGit);
    assert.deepEqual(h.disk().dispatches, []);
    assert.deepEqual(h.starts, []);

    const restarted = await h.restart();
    assert.deepEqual(restarted.store.getTask(task.id).workerLaunchIntent, { ...intent, state: 'needs_reconciliation' });
    await assert.rejects(start(restarted), { code: 'task_not_ready' });
    assertNoAutomaticWork(h, restarted);
    assert.equal(existsSync(intent.worktreePath), afterGit);
  });
}

for (const afterWrite of [false, true]) {
  test(`direct Worker launch keeps dispatch ownership ${afterWrite ? 'after the first PTY write' : 'before the first PTY write'}`, options, async t => {
    const crash = store => store.flushSync();
    const h = crashHarness(t, { gitRepo: true, [afterWrite ? 'afterPtyWrite' : 'beforePtyWrite']: crash });
    const { app, repo } = h;
    const run = newRun(app);
    const task = app.store.createTask({ runId: run.id, spec: 'Direct launch before delivery confirmation' });
    await app.store.flushDurable();
    const hit = app.arm('flushSync:before');
    await assert.rejects(launch(app, run, { taskId: task.id, name: 'direct', worktree: true }), app.caught);
    await hit;
    const dispatch = only(h.disk().dispatches);
    assert.equal(dispatch.taskId, task.id);
    assert.equal(dispatch.promptSentAt, null);
    assert.equal(dispatch.ownsWorktree, true);
    assert.equal(dispatch.ownsBranch, true);
    assert.equal(only(h.starts).target, dispatch.assigneePaneId);
    assert.equal(h.deliveries.length, Number(afterWrite));
    assert.ok(existsSync(dispatch.worktreePath));
    assert.equal(git(repo, 'rev-parse', `refs/heads/${dispatch.branch}`), dispatch.baseCommit);

    const restarted = await h.restart();
    restarted.agents.ingestHookEvent({ ptyId: dispatch.assigneePaneId, state: 'idle' });
    await restarted.store.flushDurable();
    assert.equal(only(restarted.store.listDispatches({ taskId: task.id })).stage, 'needs_reconciliation');
    assert.equal(restarted.store.getTask(task.id).workerLaunchIntent, undefined);
    assertNoAutomaticWork(h, restarted);
  });
}

test('a direct headless launch cannot replay a turn submitted before a durable receipt', options, async t => {
  const h = crashHarness(t, { pilotEnabled: true, afterProviderSubmit: store => store.flushSync() });
  const { app } = h;
  const run = newRun(app);
  await app.store.flushDurable();
  const hit = app.arm('flushSync:before');
  await assert.rejects(launch(app, run, { noWorktree: true, readOnly: true }), app.caught);
  await hit;
  const sent = only(h.deliveries);
  const dispatch = only(h.disk().dispatches);
  assert.equal(dispatch.id, sent.dispatchId);
  assert.equal(dispatch.promptSentAt, null);
  assert.equal(dispatch.codexDeliveryFailure, undefined);
  assert.equal(only(h.starts).kind, 'provider');
  const restarted = await h.restart();
  assert.equal(restarted.store.getDispatchContext(sent.dispatchId).stage, 'needs_reconciliation');
  restarted.service.reconcileStaleDispatches();
  assertNoAutomaticWork(h, restarted);
});

test('unknown_acceptance: a recorded provider submission never falls back or replays after restart', options, async t => {
  const h = crashHarness(t, { pilotEnabled: true, providerOutcome: 'unknown_acceptance' });
  const { app } = h;
  const run = newRun(app);
  await app.store.flushDurable();
  const hit = app.arm('flushDurable:after', {
    when: store => store.listDispatches().some(d => d.stage === 'needs_reconciliation'),
  });
  await assert.rejects(launch(app, run, { noWorktree: true, readOnly: true }), app.caught);
  await hit;
  const sent = only(h.deliveries);
  assert.equal(sent.kind, 'provider');
  assert.equal(only(h.starts).kind, 'provider');
  assert.equal(only(h.disk().dispatches).stage, 'needs_reconciliation');
  const restarted = await h.restart();
  assert.equal(restarted.store.getDispatchContext(sent.dispatchId).stage, 'needs_reconciliation');
  restarted.service.reconcileStaleDispatches();
  assertNoAutomaticWork(h, restarted);
});

test('needs_reconciliation after restart: never resent, a blind verdict is refused, an evidence-backed verdict is recorded once', options, async t => {
  const h = crashHarness(t, { pilotEnabled: true, providerOutcome: 'unknown_acceptance' });
  const { app } = h;
  const run = newRun(app);
  await app.store.flushDurable();
  const hit = app.arm('flushDurable:after', {
    when: store => store.listDispatches().some(d => d.stage === 'needs_reconciliation'),
  });
  await assert.rejects(launch(app, run, { noWorktree: true, readOnly: true }), app.caught);
  await hit;
  const sent = only(h.deliveries);
  const restarted = await h.restart();
  restarted.service.reconcileStaleDispatches();
  assertNoAutomaticWork(h, restarted);
  const call = (payload) => dispatchOrchestrationHttpAction(restarted.service, 'worker-reconcile', { role: sent.dispatchId, ...payload },
    { signal: new AbortController().signal, callerPaneId: 'coord' }).then(reply => reply.body);

  // The wake-up situation tells the Coordinator to inspect before deciding, and never to resend.
  const situation = restarted.service.buildCoordinatorSituation(
    [restarted.store.insertMessage({ runId: run.id, from: 'orchestrator', to: 'coord', type: 'status', subject: 'tick' })], 'coord');
  assert.match(situation ?? '', /never resend: inspect evidence with reconcile_worker/);

  const blind = await call({ action: 'decide', verdict: 'continue', reason: 'Looks fine to me, continuing' });
  assert.equal(blind.ok, false);
  assert.equal(blind.data.code, 'reconciliation_evidence_required');
  const forged = await call({ action: 'decide', verdict: 'continue', evidenceId: 'rinsp_000000000000', reason: 'Looks fine to me, continuing' });
  assert.equal(forged.data.code, 'reconciliation_evidence_required');
  const retried = await restarted.service.workerStart({ from: 'coord', callerPaneId: 'coord', runId: run.id, retryOfDispatchId: sent.dispatchId })
    .catch(error => error);
  assert.equal(retried.data?.code, 'reconciliation_evidence_required', 'a blind retry is refused too');
  const blindMsg = await dispatchOrchestrationHttpAction(restarted.service, 'role-message', {
    role: sent.dispatchId, message: 'Keep working without reconciling',
  }, { signal: new AbortController().signal, callerPaneId: 'coord' }).then(reply => reply.body);
  assert.equal(blindMsg.ok, false);
  assert.equal(blindMsg.data?.code, 'needs_reconciliation', 'message_worker cannot bypass reconciliation');
  assertNoAutomaticWork(h, restarted);

  const workerToken = 'f'.repeat(64);
  const apiKey = 'sk-live-' + '9'.repeat(32);
  restarted.store.archiveDispatchTimeline(sent.dispatchId, {
    turns: [{
      key: 't1', dispatchId: sent.dispatchId, turnId: null, generation: 0, prompt: '', startedAt: 0, completedAt: 1,
      status: 'failed', stopReason: null, usage: null, error: null,
      items: [{
        id: 'cmd1', kind: 'command', status: 'failed', command: `curl -H "Authorization: Bearer ${apiKey}"`,
        cwd: null, output: `AHA_WORKER_TOKEN=${workerToken} raw=${workerToken}`, outputTruncated: false, exitCode: 1, durationMs: 1, startedAt: 0, completedAt: 1,
      }],
    }],
  });
  restarted.store.recordReconciliationDiff(sent.dispatchId, `+const secret = "${apiKey}";\n+const tok = "${workerToken}";`);

  const inspected = await call({ action: 'inspect' });
  assert.equal(inspected.ok, true, inspected.error);
  assert.match(inspected.result.evidenceId, /^rinsp_[0-9a-f]{12}$/);
  assert.match(inspected.result.evidence, /Timeline: /);
  assert.match(inspected.result.evidence, /Diff captured/);
  assert.ok(!inspected.result.evidence.includes(workerToken), 'raw 64-hex Worker token must be redacted from inspect evidence');
  assert.ok(!inspected.result.evidence.includes(apiKey), 'API secrets must be redacted from inspect evidence');
  assert.equal(restarted.store.getDispatchContext(sent.dispatchId).reconciliation, undefined, 'inspection changes nothing');
  assertNoAutomaticWork(h, restarted);

  // Restart on a Worker without a verified worktree base fails up front without wedging reconciliation.
  const noBaseRestart = await call({
    action: 'decide', verdict: 'restart', evidenceId: inspected.result.evidenceId,
    reason: 'Trying to restart even though this read-only Worker had no worktree base.',
  });
  assert.equal(noBaseRestart.ok, false);
  assert.equal(noBaseRestart.data?.code, 'restart_base_unavailable');
  assert.equal(restarted.store.getDispatchContext(sent.dispatchId).reconciliation, undefined, 'failed restart precondition leaves reconciliation unset');
  assert.equal(restarted.store.listObservationFacts({ runId: run.id }).filter(f => f.kind === 'reconciliation_verdict').length, 0);

  const tooShort = await call({ action: 'decide', verdict: 'abandon', evidenceId: inspected.result.evidenceId, reason: 'no' });
  assert.equal(tooShort.ok, false);
  const reason = 'Timeline shows no turn started and the workspace has no changes; abandoning this attempt.';
  const decided = await call({ action: 'decide', verdict: 'abandon', evidenceId: inspected.result.evidenceId, reason });
  assert.equal(decided.ok, true, decided.error);
  const record = restarted.store.getDispatchContext(sent.dispatchId).reconciliation;
  assert.deepEqual([record.verdict, record.evidenceId, record.summary, record.actor, record.hostId],
    ['abandon', inspected.result.evidenceId, reason, 'coordinator', 'local']);
  const facts = restarted.store.listObservationFacts({ runId: run.id });
  assert.equal(facts.filter(f => f.kind === 'reconciliation_inspected').length, 1);
  const verdicts = facts.filter(f => f.kind === 'reconciliation_verdict');
  assert.equal(verdicts.length, 1);
  assert.deepEqual([verdicts[0].data.verdict, verdicts[0].data.evidenceId, verdicts[0].data.hostId], ['abandon', inspected.result.evidenceId, 'local']);
  const posts = restarted.store.listBoardPosts(run.id).filter(p => p.subject.startsWith('核对结论'));
  assert.equal(posts.length, 1);
  assert.match(posts[0].body, /原回合未重发/);

  // An abandoned Worker cannot be resurrected through message_worker or followUpSettledWorker, and situation says release.
  const msgAfterAbandon = await dispatchOrchestrationHttpAction(restarted.service, 'role-message', {
    role: sent.dispatchId, message: 'Try reviving abandoned worker',
  }, { signal: new AbortController().signal, callerPaneId: 'coord' }).then(reply => reply.body);
  assert.equal(msgAfterAbandon.ok, false);
  assert.equal(msgAfterAbandon.data?.code, 'needs_reconciliation');
  await assert.rejects(
    restarted.service.workers.followUpSettledWorker(restarted.store.getDispatchContext(sent.dispatchId), {
      from: 'coord', subject: 'Revive', body: 'Should fail',
    }),
    err => err.data?.code === 'needs_reconciliation',
  );
  const situationAfterAbandon = restarted.service.buildCoordinatorSituation(
    [restarted.store.insertMessage({ runId: run.id, from: 'orchestrator', to: 'coord', type: 'status', subject: 'tick2' })], 'coord');
  assert.match(situationAfterAbandon ?? '', /abandoned after reconciliation: manage_worker[\s\S]*action="release"/);

  const again = await call({ action: 'decide', verdict: 'continue', evidenceId: inspected.result.evidenceId, reason });
  assert.equal(again.ok, false);
  assert.equal(restarted.store.listObservationFacts({ runId: run.id }).filter(f => f.kind === 'reconciliation_verdict').length, 1, 'no double write');
  assertNoAutomaticWork(h, restarted);
});

test('needs_reconciliation restart verdict retries the task once from a new dispatch, never replaying the old turn', options, async t => {
  const h = crashHarness(t, { pilotEnabled: true, providerOutcome: 'unknown_acceptance', gitRepo: true });
  const { app } = h;
  const run = newRun(app);
  await app.store.flushDurable();
  const hit = app.arm('flushDurable:after', {
    when: store => store.listDispatches().some(d => d.stage === 'needs_reconciliation'),
  });
  await assert.rejects(launch(app, run, { readOnly: true }), app.caught);
  await hit;
  const sent = only(h.deliveries);
  const restarted = await h.restart();
  const call = (payload) => dispatchOrchestrationHttpAction(restarted.service, 'worker-reconcile', { role: sent.dispatchId, ...payload },
    { signal: new AbortController().signal, callerPaneId: 'coord' }).then(reply => reply.body);
  const inspected = await call({ action: 'inspect' });
  const decided = await call({ action: 'decide', verdict: 'restart', evidenceId: inspected.result.evidenceId,
    reason: 'No turn reached the provider timeline; restarting from the same base.' });
  // The fake provider still answers unknown_acceptance, so the retry parks again; what matters is that it is a new dispatch.
  const fresh = h.deliveries.filter(event => event.epoch === restarted.generation);
  assert.equal(fresh.length, 1, decided.error);
  assert.notEqual(fresh[0].dispatchId, sent.dispatchId, 'the old turn is never resent');
  assert.equal(restarted.store.getDispatchContext(sent.dispatchId).reconciliation.verdict, 'restart');

  // One-shot adversarial reviewers cannot use verdict="restart"; they must be abandoned and re-delegated.
  const revTask = restarted.store.createTask({ runId: run.id, spec: 'Review', singleShot: true });
  const revDispatch = restarted.store.createDispatchContext({
    taskId: revTask.id, assigneeHandle: 'codex-worker-rev', reviewOfDispatchId: sent.dispatchId,
    repoRootPath: h.repo, baseCommit: git(h.repo, 'rev-parse', 'HEAD'), stage: 'needs_reconciliation',
  });
  restarted.store.updateDispatchStage(revDispatch.id, 'needs_reconciliation');
  const revInspect = await dispatchOrchestrationHttpAction(restarted.service, 'worker-reconcile',
    { role: revDispatch.id, action: 'inspect' }, { signal: new AbortController().signal, callerPaneId: 'coord' }).then(r => r.body);
  const revRestart = await dispatchOrchestrationHttpAction(restarted.service, 'worker-reconcile',
    { role: revDispatch.id, action: 'decide', verdict: 'restart', evidenceId: revInspect.result.evidenceId, reason: 'Try restarting reviewer' },
    { signal: new AbortController().signal, callerPaneId: 'coord' }).then(r => r.body);
  assert.equal(revRestart.ok, false);
  assert.equal(revRestart.data?.code, 'reviewer_not_restartable');
  assert.equal(restarted.store.getDispatchContext(revDispatch.id).reconciliation, undefined);
});
async function reportFixture(t) {
  const h = crashHarness(t);
  const { app } = h;
  h.registerPane('author');
  const run = newRun(app);
  const task = app.store.createTask({ runId: run.id, spec: 'Report once' });
  const dispatch = app.store.createDispatchContext({
    taskId: task.id, assigneeHandle: 'author', assigneePaneId: 'author', startObservation: 'observed',
  });
  await app.store.flushDurable();
  assertDiskDispatch(h, dispatch.id, 'dispatched');
  return { h, app, dispatch };
}

async function assertReportRetry(h, dispatch) {
  const restarted = await h.restart();
  const { store } = restarted;
  assert.ok(ACTIVE_DISPATCH_STATUSES.has(store.getDispatchContext(dispatch.id).status), dispatch.id);
  assert.equal(store.findLatestWorkerDoneMessage(dispatch.id), undefined);
  assertNoAutomaticWork(h, restarted);
  const before = captureLifecycle(store);
  const receipt = await report(restarted, dispatch.assigneeHandle);
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.equal(receipt.body.result.lifecycle.action, 'settled');
  assert.equal(store.getTask(dispatch.taskId).status, 'completed');
  assert.equal(store.getDispatchContext(dispatch.id).status, 'completed');
  assertLifecycleTransitions(before, captureLifecycle(store));
  const repeat = await report(restarted, dispatch.assigneeHandle);
  assert.equal(repeat.status, 404, 'a settled dispatch is no longer eligible for worker-done-self');
  assert.equal(repeat.body.code, 'dispatch_not_found');
  const stored = store.listMessages({ runId: dispatch.runId, type: 'worker_done' });
  assert.equal(only(stored).id, receipt.body.result.message.id);
  // The explicit retry can notify the coordinator of the new report. Drain it without waiting for debounce.
  const coordinator = store.requireRun(dispatch.runId).coordinatorPaneId;
  await restarted.service.pointerDelivery.flushPane(coordinator);
  await store.flushDurable();
  assertDiskDispatch(h, dispatch.id, 'completed');
  assert.deepEqual(h.starts.filter(event => event.epoch === restarted.generation), []);
  const deliveries = h.deliveries.filter(event => event.epoch === restarted.generation);
  assert.ok(deliveries.length > 0, 'the report should notify the coordinator');
  assert.deepEqual([...new Set(deliveries.map(event => `${event.kind}:${event.target}`))], [`pty:${coordinator}`],
    'settlement must not deliver a Worker prompt');
}

for (const point of ['persist', 'flushDurable:before']) {
  test(`report_done: cut at ${point} before publication leaves an active dispatch; retry settles once`, options, async t => {
    const { h, app, dispatch } = await reportFixture(t);
    const hit = app.arm(point, { when: store => store.getTask(dispatch.taskId).status === 'completed' });
    const receipt = await report(app, dispatch.assigneeHandle);
    assert.equal(receipt.status, 500);
    assert.equal(receipt.body.error, (await hit).message);
    assert.equal(app.store.getDispatchContext(dispatch.id).status, 'completed');
    assertDiskDispatch(h, dispatch.id, 'dispatched');
    await assertReportRetry(h, dispatch);
  });
}

test('report_done: the successful MCP receipt already has a durable task, dispatch and report', options, async t => {
  const { h, app, dispatch } = await reportFixture(t);
  const hit = app.arm('flushSync:before');
  const receipt = await report(app, dispatch.assigneeHandle);
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
  assert.equal(receipt.body.result.lifecycle.action, 'settled');
  // A quit write would otherwise hide any gap between the receipt and publication.
  assert.throws(() => app.store.flushSync(), app.caught);
  await hit;
  assertDiskDispatch(h, dispatch.id, 'completed');
  const { store } = await h.restart();
  assert.equal(store.getDispatchContext(dispatch.id).status, 'completed');
  assert.equal(store.getTask(dispatch.taskId).status, 'completed');
  assert.equal(store.findLatestWorkerDoneMessage(dispatch.id)?.id, receipt.body.result.message.id);
  assert.equal((await report(h.app, dispatch.assigneeHandle)).body.code, 'dispatch_not_found');
  assert.equal(only(store.listMessages({ runId: dispatch.runId, type: 'worker_done' })).id, receipt.body.result.message.id);
  assertNoAutomaticWork(h, h.app);
});

const passingVerification = {
  policy: 'off', copyIgnored: [],
  commands: [{ name: 'unit', command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`, timeoutMs: 30_000, required: true }],
};

function ownedWorker(app, repo, run, { headless = false } = {}) {
  const branch = 'aha/worker/author';
  const tree = join(repo, '..', 'repo.aha-worktrees', 'author');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-b', branch, tree);
  const task = app.store.createTask({ runId: run.id, spec: 'Build artifact' });
  const d = app.store.createDispatchContext({
    taskId: task.id, assigneeHandle: headless ? `codex-worker-${randomUUID()}` : 'offline', cliId: 'codex',
    worktreePath: tree, branch, repoRootPath: repo, baseCommit: base, ownsWorktree: true, ownsBranch: true,
    ...(headless ? { providerCwd: tree, providerSessionId: randomUUID() } : {}),
  });
  app.store.completeDispatch(d.id);
  return app.store.getDispatchContext(d.id);
}

for (const reviewPolicy of ['strict', 'coordinator']) for (const finalize of [false, true]) {
  for (const published of [false, true]) {
    const operation = finalize ? 'Run finalization' : 'Worker integration';
    test(`${operation} (${reviewPolicy}): crash ${published ? 'after' : 'before'} Git publication`, options, async t => {
      // Red line 15: a Coordinator skipping review needs a passed host verification of the snapshot.
      const h = crashHarness(t, { gitRepo: true, reviewPolicy, verificationConfig: reviewPolicy === 'coordinator' ? passingVerification : null });
      const { app, repo } = h;
      const run = newRun(app);
      const worker = ownedWorker(app, repo, run);
      writeFileSync(join(worker.worktreePath, 'artifact.txt'), 'unique contribution\n');
      git(worker.worktreePath, 'add', 'artifact.txt');
      git(worker.worktreePath, 'commit', '-m', 'worker change');
      if (reviewPolicy === 'coordinator') {
        const { verification } = await app.service.verificationStart({ dispatchId: worker.id });
        assert.equal((await app.service.verification.waitFor(verification.id)).status, 'passed');
      }
      const integrate = targetBranch => app.service.workerIntegrate({
        dispatchId: worker.id, mode: 'squash', targetBranch, releaseAfter: false, force: reviewPolicy === 'strict',
        ...(reviewPolicy === 'coordinator' ? { skipReviewReason: 'Checked generated artifact', expectedSnapshotOid: git(worker.worktreePath, 'rev-parse', 'HEAD') } : {}),
      });
      const staged = finalize ? await integrate('integration') : null;
      if (finalize) assert.equal(staged.integrated, true);
      await app.store.flushDurable();
      const before = git(repo, 'rev-parse', 'main');
      const hit = app.arm(published ? 'persist' : 'flushDurable:after', { when: store => {
        const current = store.getRun(run.id);
        if (!published) return Boolean(current.integrationIntent);
        return finalize ? current.integrationStatus === 'finalized'
          : store.getDispatchContext(worker.id).integrationStatus === 'merged';
      } });
      const invoke = finalize
        ? app.service.runFinalizeIntegration({ runId: run.id, mode: 'squash', keepWorktree: true, force: true, ...(reviewPolicy === 'coordinator' ? { skipReviewReason: 'Checked final delta' } : {}) })
        : integrate('main');
      await assert.rejects(invoke, app.caught);
      await hit;
      const diskRun = h.disk().runs.find(record => record.id === run.id);
      const intent = diskRun.integrationIntent;
      assert.ok(intent, 'the intent must be durable at the cut');
      if (reviewPolicy === 'coordinator') assert.equal(intent.reviewDecision.reason, finalize ? 'Checked final delta' : 'Checked generated artifact');
      assert.equal(intent.before, before);
      assert.notEqual(intent.commit, before);
      const expectedHead = published ? intent.commit : before;
      assert.equal(git(repo, 'rev-parse', 'main'), expectedHead);
      assert.equal(diskRun.finalizedBatches?.length ?? 0, 0, 'no Run batch was durable before recovery');
      if (!finalize) assert.notEqual(h.disk().dispatches.find(d => d.id === worker.id).integrationStatus, 'merged');

      const settle = app => app.service.integration.withRunIntegrationLock(run.id, async () => {});
      let restarted = await h.restart({ settle });
      if (!published) {
        assert.equal(restarted.store.getRun(run.id).integrationIntent?.commit, intent.commit,
          'absence of the commit must leave the intent for a human, not re-execute it');
        assert.equal(restarted.store.getRun(run.id).finalizedBatches?.length ?? 0, 0);
        assert.equal(restarted.store.getDispatchContext(worker.id).integrationStatus === 'merged', finalize);
        await restarted.service.reconcilePublication({ runId: run.id, expectedCommit: intent.commit, acceptUnpublished: true });
      }
      function assertResult() {
        const restoredRun = restarted.store.getRun(run.id);
        assert.ok(!restoredRun.integrationIntent);
        if (reviewPolicy === 'coordinator') {
          const reason = finalize ? 'Checked final delta' : 'Checked generated artifact';
          const decision = finalize ? restoredRun.reviewDecision : restarted.store.getDispatchContext(worker.id).reviewDecision;
          if (published) assert.equal(decision.actor, 'person');
          assert.equal(decision?.reason, published ? reason : undefined);
          assert.equal(restarted.store.listBoardPosts(run.id).filter(post => post.body === reason).length, Number(published));
          assert.equal(restarted.store.listObservationFacts({ runId: run.id }).filter(fact => fact.data.reason === reason).length, Number(published));
        }
        assert.equal(git(repo, 'rev-parse', 'main'), expectedHead, 'no second Git publication');
        assert.equal(git(repo, 'rev-list', '--count', `${before}..main`), published ? '1' : '0');
        if (published) assert.equal(git(repo, 'show', 'main:artifact.txt'), 'unique contribution');
        if (finalize && published) {
          assert.equal(restoredRun.integrationStatus, 'finalized');
          assert.equal(restoredRun.finalizedCommit, intent.commit);
          assert.deepEqual(only(restoredRun.finalizedBatches), {
            branch: 'main', sourceHead: intent.sourceHead, targetCommit: intent.commit,
            members: { [worker.id]: staged.integratedCommit },
          });
        } else {
          assert.equal(restoredRun.finalizedBatches?.length ?? 0, 0);
          if (published) assert.equal(restarted.store.getDispatchContext(worker.id).integratedCommit, intent.commit);
        }
        assertNoAutomaticWork(h, restarted);
      }
      assertResult();
      await restarted.store.flushDurable();
      restarted.arm('flushSync:before');
      assert.throws(() => restarted.store.flushSync(), restarted.caught);
      restarted = await h.restart({ settle });
      assertResult();
    });
  }
}

for (const spawned of [false, true]) {
  test(`cross-CLI handoff: pending record needs attention ${spawned ? 'with' : 'without'} a started replacement`, options, async t => {
    const h = crashHarness(t, { gitRepo: true });
    const { app, repo } = h;
    const run = app.store.createRun({ objective: 'Handoff', coordinatorHandle: 'coord', coordinatorPaneId: `agent-session-${randomUUID()}` });
    const worker = ownedWorker(app, repo, run, { headless: true });
    writeFileSync(join(worker.worktreePath, 'keep.txt'), 'uncommitted work');
    await app.store.flushDurable();
    const hit = spawned
      ? app.arm('persist', { when: store => store.listWorkerHandoffs({ status: 'active' }).length === 1 })
      : app.arm('flushDurable:after');
    await assert.rejects(app.service.handoffWorker(worker, { from: 'coord', toCli: 'claude' }), app.caught);
    await hit;
    const handoff = only(h.disk().workerHandoffs);
    assert.equal(handoff.status, 'pending');
    assert.equal(handoff.targetDispatchId, null);
    assert.equal(only(h.disk().resumeClaims).workerId, handoff.targetWorkerId);
    assert.deepEqual(h.starts.map(event => event.target), spawned ? [handoff.targetWorkerId] : []);
    assert.deepEqual(h.deliveries, []);
    const restarted = await h.restart();
    const recovered = only(restarted.store.listWorkerHandoffs({ runId: run.id }));
    assert.equal(recovered.id, handoff.id);
    assert.equal(recovered.status, 'needs_attention');
    assert.equal(recovered.targetDispatchId, null);
    assert.equal(only(restarted.store.listDispatches()).id, worker.id);
    assert.equal(readFileSync(join(worker.worktreePath, 'keep.txt'), 'utf8'), 'uncommitted work');
    assertNoAutomaticWork(h, restarted);
  });
}

test('dormant resume: durable pre-spawn claim becomes stale; a new request releases only the pid-less fence', options, async t => {
  const h = crashHarness(t);
  const { app } = h;
  const run = newRun(app);
  const task = app.store.createTask({ runId: run.id, spec: 'Dormant Worker' });
  const source = app.store.createDispatchContext({
    taskId: task.id, assigneeHandle: `codex-worker-${randomUUID()}`, cliId: 'codex',
    providerSessionId: randomUUID(), providerCwd: h.cwd,
  });
  app.store.completeDispatch(source.id);
  assert.equal(app.service.workers.isDormant(app.store.getDispatchContext(source.id)), true);
  await app.store.flushDurable();
  const wake = app => app.service.send({ from: 'coord', to: `dispatch:${source.id}`, type: 'status', subject: 'Wake' });
  const hit = app.arm('flushDurable:after', { when: store => store.listResumeClaims().length === 1 });
  await assert.rejects(wake(app), app.caught);
  await hit;
  const pending = only(h.disk().resumeClaims);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.pid, null);
  assert.deepEqual(h.starts, []);
  const restarted = await h.restart();
  const stale = only(restarted.store.listResumeClaims());
  assert.equal(stale.id, pending.id);
  assert.equal(stale.status, 'stale');
  assertNoAutomaticWork(h, restarted);
  const resumed = await wake(restarted);
  assert.equal(resumed.followUp.dispatch.providerSessionId, source.providerSessionId);
  assert.equal(resumed.followUp.dispatch.assigneeHandle, source.assigneeHandle);
  assert.equal(only(h.starts).target, source.assigneeHandle);
  assert.equal(only(h.deliveries).dispatchId, resumed.followUp.dispatch.id);
  const activeClaim = only(restarted.store.listResumeClaims());
  assert.notEqual(activeClaim.id, pending.id);
  assert.equal(activeClaim.status, 'active');
  assertInvariants(restarted.store);
});

test('dormant resume: a stale claim with a recorded PID fences the directory until liveness is disproved', options, async t => {
  const h = crashHarness(t);
  const { app } = h;
  const run = newRun(app);
  const task = app.store.createTask({ runId: run.id, spec: 'Previously started Worker' });
  const source = app.store.createDispatchContext({ taskId: task.id, assigneeHandle: 'previous-worker' });
  app.store.completeDispatch(source.id);
  const claimInput = { workerId: source.assigneeHandle, dispatchId: source.id, runId: run.id,
    cwd: h.cwd, driver: 'codex', providerSessionId: randomUUID() };
  const claim = app.store.acquireResumeClaim(claimInput);
  const pid = 321;
  app.store.activateResumeClaim(claim.id, pid);
  const hit = app.arm('flushDurable:after');
  await assert.rejects(app.store.flushDurable(), app.caught);
  await hit;
  const { store } = await h.restart();
  assert.equal(only(store.listResumeClaims()).status, 'stale');
  const competing = { ...claimInput, workerId: 'other-worker', cwd: join(h.cwd, 'child', '..') };
  const liveness = [];
  const isAlive = live => recordedPid => { liveness.push(recordedPid); return live; };
  assert.throws(() => store.acquireResumeClaim(competing, isAlive(true)), { code: 'operation_rejected' });
  assert.equal(only(store.listResumeClaims()).id, claim.id);
  const replacement = store.acquireResumeClaim(competing, isAlive(false));
  assert.deepEqual(liveness, [pid, pid]);
  assert.equal(only(store.listResumeClaims()).id, replacement.id);
  assertInvariants(store);
});

for (const scenario of ['before removal', 'after removal', 'dirty workspace', 'branch moved']) {
  test(`cleanup outbox: durable replay ${scenario}`, options, async t => {
    const h = crashHarness(t, { gitRepo: true });
    const { app, repo } = h;
    const run = newRun(app);
    const tree = resolveRunIntegrationWorktreePath(repo, run.id);
    const branch = formatRunIntegrationBranchName(run.id);
    git(repo, 'worktree', 'add', '-b', branch, tree);
    const expectedBranchOid = git(repo, 'rev-parse', branch);
    app.store.updateRunIntegrationState(run.id, { integrationRepoRootPath: repo, integrationWorktreePath: tree,
      integrationBranch: branch, integrationStatus: 'finalized' });
    await app.store.flushDurable();
    const hit = app.arm(scenario === 'after removal' ? 'persist' : 'flushDurable:after', {
      when: store => store.listCleanupEntries()[0]?.status === (scenario === 'after removal' ? 'done' : 'pending'),
    });
    await assert.rejects(app.service.cleanup.submit({ kind: 'run_branch.cleanup', runId: run.id,
      repoRootPath: repo, worktreePath: tree, worktreeBranch: branch, expectedBranchOid, deleteBranch: true,
    }), app.caught);
    await hit;
    const pending = only(h.disk().cleanupOutbox);
    assert.equal(pending.status, 'pending');
    assert.equal(pending.attempts, 0);
    assert.equal(existsSync(tree), scenario !== 'after removal');
    assert.equal(Boolean(git(repo, 'branch', '--list', branch)), scenario !== 'after removal');
    if (scenario === 'dirty workspace') writeFileSync(join(tree, 'local.txt'), 'keep');
    if (scenario === 'branch moved') git(tree, 'commit', '--allow-empty', '-m', 'changed concurrently');
    const refused = scenario === 'dirty workspace' || scenario === 'branch moved';
    const restarted = await h.restart({ settle: app => app.service.integration.withRunIntegrationLock(run.id, async () => {}) });
    const entry = only(restarted.store.listCleanupEntries());
    assert.equal(entry.id, pending.id);
    assert.equal(entry.expectedBranchOid, expectedBranchOid);
    assert.equal(entry.status, refused ? 'needs_attention' : 'done', entry.lastError);
    assert.equal(entry.attempts, 1);
    assert.equal(existsSync(tree), refused);
    assert.equal(Boolean(git(repo, 'branch', '--list', branch)), refused);
    if (scenario === 'dirty workspace') assert.equal(readFileSync(join(tree, 'local.txt'), 'utf8'), 'keep');
    if (scenario === 'branch moved') assert.notEqual(git(repo, 'rev-parse', branch), expectedBranchOid);
    assertNoAutomaticWork(h, restarted);
  });
}

test('a throwing cleanup completion preserves ownership until replay can record the whole result', options, async t => {
  const h = crashHarness(t, { gitRepo: true });
  const { app, repo } = h;
  const run = newRun(app);
  const d = ownedWorker(app, repo, run);
  const intent = { kind: 'worker.release', runId: run.id, dispatchId: d.id,
    repoRootPath: repo, worktreePath: d.worktreePath, worktreeBranch: d.branch, deleteBranch: true,
    expectedBranchOid: git(repo, 'rev-parse', d.branch) };
  const injected = new Error('before saving the cleanup receipt');
  let removed = false;
  const outbox = new CleanupOutbox({
    store: app.store,
    now: () => { if (removed) throw injected; return Date.now(); },
    disposed: () => false,
    guard: entry => guardCleanup(app.store, entry, () => false),
    lock: (_entry, fn) => fn(),
    execute: async (...args) => {
      const result = await executeCleanup(...args);
      removed = result.removed && result.removedBranch;
      return result;
    },
  });
  await assert.rejects(outbox.submit(intent), error => error === injected);
  assert.equal(removed, true);
  assert.equal(existsSync(d.worktreePath), false);
  assert.equal(git(repo, 'branch', '--list', d.branch), '');
  assertInvariants(app.store, { repo });
  await app.store.flushDurable();
  const owner = h.disk().dispatches.find(record => record.id === d.id);
  assert.equal(owner.ownsBranch, true);
  assert.equal(owner.ownsWorktree, true);
  const pending = only(h.disk().cleanupOutbox);
  assert.equal(pending.status, 'pending');

  app.arm('flushSync:before');
  assert.throws(() => app.store.flushSync(), app.caught);
  const restarted = await h.restart({ settle: app => {
    const settled = () => app.store.listCleanupEntries()[0]?.status !== 'pending';
    if (!settled()) return app.at('flushDurable:after', settled);
  } });
  const entry = only(restarted.store.listCleanupEntries());
  assert.equal(entry.id, pending.id);
  assert.equal(entry.status, 'done', entry.lastError);
  assert.equal(entry.attempts, 1);
  const reclaimed = restarted.store.getDispatchContext(d.id);
  assert.equal(reclaimed.ownsWorktree, false);
  assert.equal(reclaimed.ownsBranch, false);
  assertNoAutomaticWork(h, restarted);
});

test('verification: crash while a command runs leaves an interrupted record, a cleaned worktree and one notice', options, async t => {
  const quick = `${JSON.stringify(process.execPath)} -e "process.exit(0)"`;
  const slow = `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 3000)"`;
  const h = crashHarness(t, { gitRepo: true, verificationConfig: {
    policy: 'required', copyIgnored: [],
    commands: [{ name: 'quick', command: quick, timeoutMs: 30_000, required: true }, { name: 'slow', command: slow, timeoutMs: 30_000, required: true }],
  } });
  const { app, repo } = h;
  const run = newRun(app);
  const worker = ownedWorker(app, repo, run);
  writeFileSync(join(worker.worktreePath, 'artifact.txt'), 'change');
  await app.store.flushDurable();
  // Cut on the write that records the first command's result, while the worktree exists.
  const hit = app.arm('persist', { when: store => store.listVerifications().some(r => r.status === 'running' && r.results.length === 1) });
  const { verification } = await app.service.verificationStart({ dispatchId: worker.id });
  await hit;
  const onDisk = h.disk().verifications.find(r => r.id === verification.id);
  assert.equal(onDisk.status, 'running');
  const worktree = join(repo, '..', 'repo.aha-worktrees', onDisk.worktreeName);
  assert.ok(existsSync(worktree), 'verification worktree existed at the cut');
  const settle = async app => {
    for (let n = 0; n < 200 && (existsSync(worktree) || !app.store.getVerification(verification.id)?.announcedAt); n++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const restarted = await h.restart({ settle });
  const record = restarted.store.getVerification(verification.id);
  assert.equal(record.status, 'interrupted');
  assert.equal(existsSync(worktree), false, 'interrupted verification worktree went through the cleanup outbox');
  assert.ok(record.announcedAt);
  assert.equal(restarted.store.listBoardPosts(run.id).filter(p => p.subject.includes('被中断')).length, 1);
  // Only the Coordinator is told (red line 10); no Worker is started or prompted.
  assert.deepEqual(h.starts.filter(event => event.epoch === restarted.generation), []);
  assert.deepEqual(h.deliveries.filter(event => event.epoch === restarted.generation && event.target !== 'coord'), []);
  // Nothing re-ran by itself; a merge still needs a passed record, and a re-run is allowed.
  assert.equal(restarted.store.listVerifications().length, 1);
  await assert.rejects(restarted.service.workerIntegrate({ dispatchId: worker.id, releaseAfter: false, force: false }), /宿主验证/);
  const rerun = restarted.store.listVerifications().find(r => r.id !== verification.id);
  assert.ok(rerun, 'the gate queued a fresh verification for the interrupted snapshot');
  assert.equal((await restarted.service.verification.waitFor(rerun.id)).status, 'passed');
});
