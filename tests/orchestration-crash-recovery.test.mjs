import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { executeCleanup, guardCleanup } from '../dist-electron/orchestration/cleanup-git.js';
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
      occurrence: afterDispatch ? 2 : 1,
      when: store => store.listTasks({ runId: run.id }).some(task => task.queuedLaunch?.state === 'claimed'),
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
    } else {
      assert.equal(restarted.store.getTask(task.id).queuedLaunch.state, 'needs_reconciliation');
      assert.deepEqual(restarted.store.listDispatches({ taskId: task.id }), []);
    }
    restarted.service.reconcileStaleDispatches();
    assertNoAutomaticWork(h, restarted);
  });
}

async function cutDirectWorkerLaunch(t) {
  let atDelivery;
  const h = crashHarness(t, { gitRepo: true, beforePtyWrite: (store, paneId) => {
    atDelivery = store.getActiveDispatchForIdentity(paneId, paneId);
    store.flushSync();
  } });
  const { app, repo } = h;
  const run = newRun(app);
  const task = app.store.createTask({ runId: run.id, spec: 'Direct launch with owned Git resources' });
  await app.store.flushDurable();
  const hit = app.arm('flushSync:before');
  await assert.rejects(launch(app, run, { taskId: task.id, name: 'direct', worktree: true }), app.caught);
  await hit;
  assert.equal(atDelivery.taskId, task.id);
  assert.equal(atDelivery.ownsWorktree, true);
  assert.equal(atDelivery.ownsBranch, true);
  assert.equal(only(h.starts).target, atDelivery.assigneePaneId);
  assert.deepEqual(h.deliveries, []);
  assert.ok(existsSync(atDelivery.worktreePath));
  assert.equal(git(repo, 'rev-parse', `refs/heads/${atDelivery.branch}`), atDelivery.baseCommit);
  return { h, dispatch: atDelivery };
}

test('direct Worker launch evidence: owned Git resources exist before the dispatch is durable', options, async t => {
  const { h, dispatch } = await cutDirectWorkerLaunch(t);
  assert.deepEqual(h.disk().dispatches, []);
  await assert.rejects(h.restart(), /orphan Git worktree: .*direct/);
  assert.equal(h.app.store.getDispatchContext(dispatch.id), undefined);
  assertNoAutomaticWork(h, h.app);
});

test('direct Worker launch must retain ownership and reconciliation evidence at the prompt boundary', {
  ...options, skip: 'direct launch does not flush dispatch ownership before crossing the PTY boundary',
}, async t => {
  const { h, dispatch } = await cutDirectWorkerLaunch(t);
  const restarted = await h.restart();
  assert.equal(restarted.store.getDispatchContext(dispatch.id).stage, 'needs_reconciliation');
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
  await store.flushDurable();
  assertDiskDispatch(h, dispatch.id, 'completed');
  assertNoAutomaticWork(h, restarted);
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

for (const finalize of [false, true]) {
  for (const published of [false, true]) {
    const operation = finalize ? 'Run finalization' : 'Worker integration';
    test(`${operation}: crash ${published ? 'after' : 'before'} Git publication`, options, async t => {
      const h = crashHarness(t, { gitRepo: true });
      const { app, repo } = h;
      const run = newRun(app);
      const worker = ownedWorker(app, repo, run);
      writeFileSync(join(worker.worktreePath, 'artifact.txt'), 'unique contribution\n');
      git(worker.worktreePath, 'add', 'artifact.txt');
      git(worker.worktreePath, 'commit', '-m', 'worker change');
      const integrate = targetBranch => app.service.workerIntegrate({
        dispatchId: worker.id, mode: 'squash', targetBranch, releaseAfter: false, force: true,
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
        ? app.service.runFinalizeIntegration({ runId: run.id, mode: 'squash', keepWorktree: true, force: true })
        : integrate('main');
      await assert.rejects(invoke, app.caught);
      await hit;
      const diskRun = h.disk().runs.find(record => record.id === run.id);
      const intent = diskRun.integrationIntent;
      assert.ok(intent, 'the intent must be durable at the cut');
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

async function interruptedCleanupMutation(t) {
  const h = crashHarness(t, { gitRepo: true });
  const { app, repo } = h;
  const run = newRun(app);
  const d = ownedWorker(app, repo, run);
  const entry = { id: 'cleanup-worker', kind: 'worker.release', runId: run.id, dispatchId: d.id,
    repoRootPath: repo, worktreePath: d.worktreePath, worktreeBranch: d.branch, deleteBranch: true,
    expectedBranchOid: git(repo, 'rev-parse', d.branch), status: 'pending', attempts: 0, createdAt: 1, updatedAt: 1 };
  app.store.saveCleanupEntry(entry);
  await app.store.flushDurable();
  const guard = () => guardCleanup(app.store, entry, () => false);
  assert.deepEqual(await executeCleanup(entry, false, guard), { removed: true, removedBranch: true });
  // Reproduce the Outbox success mutation, with a callback failure between the two state changes.
  const injected = new Error('before saving the cleanup receipt');
  assert.throws(() => app.store.runMutation(tx => {
    tx.markDispatchReleased(d.id, { keepPane: true, keepWorktree: false, keepBranch: false });
    throw injected;
  }), error => error === injected);
  const invalid = new RegExp(`cleanup ${entry.id}: pending deletion lost branch ownership on ${d.id}`);
  await app.store.flushDurable();
  app.arm('flushSync:before');
  assert.throws(() => app.store.flushSync(), app.caught);
  return { h, d, entry, invalid };
}

test('B3 evidence: a throwing Outbox-shaped mutation publishes half-updated ownership', options, async t => {
  const { h, d, entry, invalid } = await interruptedCleanupMutation(t);
  assert.throws(() => assertInvariants(h.app.store, { repo: h.repo }), invalid);
  assert.equal(h.disk().dispatches.find(record => record.id === d.id).ownsBranch, false);
  assert.equal(only(h.disk().cleanupOutbox).status, 'pending');
  const restarted = await h.restart({ settle: app => app.at('flushDurable:after',
    () => app.store.listCleanupEntries()[0]?.status === 'needs_attention') });
  const recovered = only(restarted.store.listCleanupEntries());
  assert.equal(recovered.id, entry.id);
  assert.equal(recovered.status, 'needs_attention');
  assert.match(recovered.lastError, /Worker branch ownership mismatch/);
  assertNoAutomaticWork(h, restarted);
});

test('throwing a cleanup mutation must preserve replayable ownership until the whole mutation succeeds', {
  ...options, skip: 'B3: runMutation schedules partial ownership changes on throw; replay refuses its own pending branch deletion',
}, async t => {
  const { h } = await interruptedCleanupMutation(t);
  const restarted = await h.restart({ settle: app => {
    const settled = () => app.store.listCleanupEntries()[0]?.status !== 'pending';
    if (!settled()) return app.at('flushDurable:after', settled);
  } });
  const entry = only(restarted.store.listCleanupEntries());
  assert.equal(entry.status, 'done', entry.lastError);
});
