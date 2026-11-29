import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AgentStatusStore } from '../dist-electron/agent/agent-status-store.js';
import { OrchestrationService } from '../dist-electron/orchestration/orchestration-service.js';
import { OrchestrationStore } from '../dist-electron/orchestration/orchestration-store.js';
import { CleanupBranchRetained, CleanupLocked, CleanupOutbox } from '../dist-electron/orchestration/cleanup-outbox.js';
import { executeCleanup, guardCleanup } from '../dist-electron/orchestration/cleanup-git.js';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function plainRepo(dir) {
  const repo = join(dir, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'test'); git(repo, 'config', 'user.email', 'test@example.invalid');
  git(repo, 'commit', '--allow-empty', '-m', 'initial');
  return repo;
}
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-cleanup-'));
  const repo = plainRepo(dir);
  const resolveFile = () => join(dir, 'state.json');
  const store = new OrchestrationStore({ resolveFile });
  const runId = store.createRun({ id: 'cleanup', objective: 'cleanup', coordinatorHandle: 'coord' }).id;
  const worktreePath = join(dir, 'repo.aha-worktrees', '_run-cleanup');
  const branch = 'aha/run/cleanup';
  git(repo, 'worktree', 'add', '-b', branch, worktreePath);
  const intent = { kind: 'run_branch.cleanup', runId, repoRootPath: repo, worktreePath, worktreeBranch: branch, expectedBranchOid: git(repo, 'rev-parse', branch), deleteBranch: true, allowUnmerged: true };
  store.updateRunIntegrationState(runId, { integrationRepoRootPath: repo, integrationWorktreePath: worktreePath, integrationBranch: branch, integrationStatus: 'finalized' });
  const host = { store, now: Date.now, disposed: () => false, guard: e => guardCleanup(store, e, () => false), execute: executeCleanup, lock: (_, fn) => fn() };
  let service, restarted;
  t.after(async () => {
    service?.dispose(); await restarted?.flushDurable(); restarted?.close(); store.close(); rmSync(dir, { recursive: true, force: true });
  });
  const seed = async () => {
    store.saveCleanupEntry({ ...intent, id: 'entry', createdAt: 1, updatedAt: 1, attempts: 0, status: 'pending' });
    await store.flushDurable();
  };
  const restart = async (expected = 'done') => {
    store.close(); restarted = new OrchestrationStore({ resolveFile }); restarted.load();
    service = new OrchestrationService({ store: restarted, agentStatusStore: new AgentStatusStore() });
    for (let i = 0; i < 400 && restarted.listCleanupEntries()[0]?.status !== expected; i++) await sleep(50);
    const entry = restarted.listCleanupEntries()[0]; assert.equal(entry.status, expected, entry.lastError);
    await restarted.flushDurable(); return restarted;
  };
  return { intent, store, repo, branch, host, seed, restart };
}

test('transient worktree remove failure persists one immutable intent and service startup completes it', async t => {
  const { host, intent, restart, repo, branch } = fixture(t);
  host.execute = async () => { throw Error('git worktree remove failed'); };
  const outbox = new CleanupOutbox(host);
  await assert.rejects(outbox.submit(intent), /remove failed/);
  await assert.rejects(outbox.submit(intent), /remove failed/);
  const [pending] = host.store.listCleanupEntries();
  assert.equal(host.store.listCleanupEntries().length, 1);
  assert.equal(pending.status, 'pending'); assert.equal(pending.attempts, 2); assert.ok(pending.nextAttemptAt > pending.updatedAt);
  await restart(); assert.ok(!existsSync(intent.worktreePath)); assert.equal(git(repo, 'branch', '--list', branch), '');
});
for (const scenario of ['crash after flush', 'resources already gone', 'dirty workspace', 'branch moved']) {
  test(`replay: ${scenario}`, async t => {
    const { seed, restart, intent, repo, branch } = fixture(t); await seed();
    if (scenario === 'dirty workspace') writeFileSync(join(intent.worktreePath, 'mine'), 'keep');
    if (scenario === 'branch moved') git(intent.worktreePath, 'commit', '--allow-empty', '-m', 'new');
    if (scenario === 'resources already gone') { git(repo, 'worktree', 'remove', intent.worktreePath); git(repo, 'branch', '-d', branch); }
    const refused = ['dirty workspace', 'branch moved'].includes(scenario);
    const store = await restart(refused ? 'needs_attention' : 'done');
    assert.equal(existsSync(intent.worktreePath), refused); assert.equal(Boolean(git(repo, 'branch', '--list', branch)), refused);
    if (refused) assert.equal(store.getSnapshot(intent.runId).cleanupAttention.length, 1);
    if (scenario === 'dirty workspace') assert.ok(existsSync(join(intent.worktreePath, 'mine')));
  });
}
test('resident ownership and stale claims fence cleanup without starting a process', async t => {
  const { host, intent, store } = fixture(t);
  const task = store.createTask({ runId: intent.runId, spec: 'worker' });
  const dispatch = store.createDispatchContext({ taskId: task.id, assigneeHandle: 'worker', ownsWorktree: true, worktreePath: intent.worktreePath, repoRootPath: intent.repoRootPath, branch: intent.worktreeBranch });
  store.completeDispatch(dispatch.id); store.setDispatchResident(dispatch.id, { targetBranch: 'main' });
  const worker = { ...intent, kind: 'worker.release', dispatchId: dispatch.id, deleteBranch: false };
  const outbox = new CleanupOutbox(host);
  await assert.rejects(outbox.submit(worker), /still be in use/); assert.equal(store.listCleanupEntries().length, 0);
  store.saveCleanupEntry({ ...worker, id: 'r', status: 'pending', updatedAt: 0, attempts: 0 });
  await outbox.recover(); assert.ok(existsSync(intent.worktreePath));
  store.setDispatchResident(dispatch.id, null);
  store.acquireResumeClaim({ workerId: 'worker', dispatchId: dispatch.id, cwd: intent.worktreePath, runId: intent.runId, driver: 'codex', providerSessionId: 'thread' });
  await outbox.recover(); assert.equal(store.listCleanupEntries()[0].attempts, 0); assert.ok(existsSync(intent.worktreePath));
});
test('recheck never forces dirty worktrees or adopts a changed branch OID', async t => {
  const { host, intent, repo, branch } = fixture(t);
  const outbox = new CleanupOutbox(host);
  const path = join(intent.worktreePath, 'mine'); writeFileSync(path, 'keep');
  await assert.rejects(outbox.submit(intent), /uncommitted/);
  const [{ id }] = host.store.listCleanupEntries();
  assert.equal((await outbox.resolve(id, 'recheck')).status, 'needs_attention');
  rmSync(path); git(intent.worktreePath, 'commit', '--allow-empty', '-m', 'moved');
  assert.match((await outbox.resolve(id, 'recheck')).lastError, /OID changed/);
  assert.equal(host.store.listCleanupEntries()[0].expectedBranchOid, intent.expectedBranchOid);
  assert.notEqual(git(repo, 'rev-parse', branch), intent.expectedBranchOid);
  git(intent.worktreePath, 'reset', '--hard', intent.expectedBranchOid);
  assert.equal((await outbox.resolve(id, 'recheck')).status, 'done');
  assert.ok(!existsSync(intent.worktreePath));
  await assert.rejects(outbox.resolve(id, 'dismiss'), { code: 'operation_rejected' });
});

test('dismiss leaves resources and integration state alone, records a fact and permits fresh intent', async t => {
  const { host, store, intent, repo, branch } = fixture(t); const outbox = new CleanupOutbox(host);
  const originalProtection = store.protectedRunReason(intent.runId);
  const path = join(intent.worktreePath, 'mine'); writeFileSync(path, 'keep');
  await assert.rejects(outbox.submit(intent), /uncommitted/);
  const [{ id }] = store.listCleanupEntries();
  assert.equal(store.protectedRunReason(intent.runId), '资源清理尚未完成');
  assert.equal((await outbox.resolve(id, 'dismiss')).status, 'dismissed');
  assert.ok(existsSync(path)); assert.equal(git(repo, 'rev-parse', branch), intent.expectedBranchOid);
  assert.equal(store.getRun(intent.runId).integrationWorktreePath, intent.worktreePath);
  assert.equal(store.protectedRunReason(intent.runId), originalProtection);
  assert.deepEqual(store.listObservationFacts().find(f => f.kind === 'cleanup_dismissed').data,
    { entryId: id, cleanupKind: intent.kind, worktreePath: intent.worktreePath, branch });
  await assert.rejects(outbox.resolve(id, 'recheck'), { code: 'operation_rejected' });
  rmSync(path); assert.ok((await outbox.submit(intent)).removed);
});

test('transient failures stay pending with capped backoff and disappear from attention upon recovery', async t => {
  const { host, store, intent } = fixture(t); const outbox = new CleanupOutbox(host);
  let now = 100; host.now = () => now; host.execute = async () => { throw Error('file busy'); };
  await assert.rejects(outbox.submit(intent), /file busy/);
  const [{ id }] = store.listCleanupEntries();
  await assert.rejects(outbox.resolve(id, 'dismiss'), { code: 'operation_rejected' });
  for (let attempts = 1; attempts <= 14; attempts++) {
    const [e] = store.listCleanupEntries(); assert.equal(e.status, 'pending'); assert.equal(e.attempts, attempts);
    assert.equal(e.nextAttemptAt - now, Math.min(1000 * 2 ** (attempts - 1), 600_000));
    const list = store.getSnapshot(intent.runId).cleanupAttention;
    if (attempts < 6) assert.deepEqual(list, []);
    else assert.deepEqual(list, [{ id, runId: intent.runId, kind: intent.kind, dispatchId: undefined, attempts,
      lastError: e.lastError, worktreePath: intent.worktreePath, branch: intent.worktreeBranch, status: 'pending', updatedAt: now, nextAttemptAt: e.nextAttemptAt }]);
    now = e.nextAttemptAt;
    if (attempts === 14) host.execute = executeCleanup;
    await outbox.recover();
  }
  assert.equal(store.listCleanupEntries()[0].status, 'done'); assert.deepEqual(store.getSnapshot().cleanupAttention, []);
});

test('resolve rejects in-flight entries and revalidates eligibility after locking', async t => {
  const { store, intent, host } = fixture(t); const outbox = new CleanupOutbox(host);
  const entry = { ...intent, id: 'slow', status: 'pending', attempts: 6, createdAt: 1, updatedAt: 1 };
  store.saveCleanupEntry(entry);
  let unblock, started;
  const running = new Promise(resolve => { started = resolve; });
  const finish = new Promise(resolve => { unblock = resolve; });
  host.execute = async (_, force) => { assert.equal(force, false); started(); await finish; throw Error('file busy'); };
  const recovery = outbox.recover(); await running;
  try { await assert.rejects(outbox.resolve(entry.id, 'dismiss'), { code: 'operation_rejected' }); }
  finally { unblock(); await recovery; }
  assert.equal((await outbox.resolve(entry.id, 'recheck')).status, 'pending');
  assert.equal(store.listCleanupEntries()[0].attempts, 1);
  store.saveCleanupEntry(entry);
  host.lock = async (_, fn) => { store.saveCleanupEntry({ ...entry, status: 'done' }); return fn(); };
  await assert.rejects(outbox.resolve(entry.id, 'dismiss'), { code: 'operation_rejected' });
  assert.equal(store.listCleanupEntries()[0].status, 'done');
});

test('retire requires an idle resident and preserves post-integration edits', async t => {
  const { store, intent } = fixture(t);
  const task = store.createTask({ runId: intent.runId, spec: 'worker' });
  const d = store.createDispatchContext({ taskId: task.id, assigneeHandle: 'worker', ownsWorktree: true,
    worktreePath: intent.worktreePath, repoRootPath: intent.repoRootPath, branch: intent.worktreeBranch });
  store.completeDispatch(d.id);
  const service = new OrchestrationService({ store, agentStatusStore: new AgentStatusStore() });
  try {
    const retire = () => service.workerRetire({ dispatchId: d.id });
    await assert.rejects(retire(), { code: 'operation_rejected' });
    store.setDispatchResident(d.id, { targetBranch: 'main', integratedBranchOid: intent.expectedBranchOid, integratedSnapshotOid: intent.expectedBranchOid });
    const path = join(intent.worktreePath, 'mine'); writeFileSync(path, 'keep');
    await assert.rejects(retire(), /uncommitted|dirty/i);
    assert.equal(readFileSync(path, 'utf8'), 'keep'); assert.ok(store.getDispatchContext(d.id).residentAfterIntegration);
    rmSync(path); assert.ok((await retire()).removedWorktree);
    assert.ok(store.getDispatchContext(d.id).releasedAt); assert.ok(!store.getDispatchContext(d.id).residentAfterIntegration);
    assert.ok(!existsSync(intent.worktreePath));
  } finally { service.dispose(); await store.flushDurable(); }
});

test('human cleanup decisions are not HTTP actions', () => {
  const router = readFileSync(new URL('../dist-electron/orchestration/orchestration-http-router.js', import.meta.url), 'utf8');
  assert.match(router, /worker-release/); assert.doesNotMatch(router, /cleanup-resolve|worker-retire/);
});

test('unknown kinds rejected at ingress AND on replay before any executor call', async t => {
  const { host, intent } = fixture(t); let calls = 0; host.execute = async () => { calls++; };
  const outbox = new CleanupOutbox(host);
  for (const kind of ['codex.start_turn', 'pty.deliver_prompt', 'anything']) {
    await assert.rejects(outbox.submit({ ...intent, kind }), /Unknown cleanup kind/);
    await assert.rejects(executeCleanup({ ...intent, kind }, true, () => {}), /Unknown cleanup kind/);
  }
  host.store.saveCleanupEntry({ ...intent, kind: 'unknown', id: 'bad', attempts: 0, updatedAt: 0, status: 'pending' });
  await outbox.recover(); assert.equal(calls, 0); assert.equal(host.store.listCleanupEntries()[0].status, 'needs_attention');
});

test('manual force unlocks non-locked needs_attention entries and unwraps CleanupBranchRetained(CleanupLocked)', async t => {
  const { host, intent, repo, branch } = fixture(t);
  const outbox = new CleanupOutbox(host);

  // 1. CleanupBranchRetained wrapping CleanupLocked records locked: true.
  host.execute = async () => {
    throw new CleanupBranchRetained(new CleanupLocked('packed-refs.lock exists'));
  };
  const partial = await outbox.submit(intent);
  assert.deepEqual(partial, { removed: true, removedBranch: false });
  const [lockedEntry] = host.store.listCleanupEntries();
  assert.equal(lockedEntry.status, 'needs_attention');
  assert.equal(lockedEntry.locked, true);

  // 2. Non-locked needs_attention (dirty workspace + moved branch) refuses automatic retry,
  //    then succeeds when manualForce=true && force=true updates CAS and forces removal.
  host.execute = executeCleanup;
  writeFileSync(join(intent.worktreePath, 'dirty.txt'), 'uncommitted');
  await assert.rejects(outbox.submit(intent, false, false), /Another cleanup intent|packed-refs|uncommitted/);
  // Force it into non-locked needs_attention via dirty workspace on fresh intent state.
  host.store.saveCleanupEntry({ ...intent, id: lockedEntry.id, status: 'needs_attention', locked: false, attempts: 1, createdAt: 1, updatedAt: 2, lastError: 'Worktree has uncommitted changes; refusing removal' });
  await assert.rejects(outbox.submit(intent, true, false), /uncommitted changes/);
  git(intent.worktreePath, 'commit', '--allow-empty', '-m', 'advance');
  const updatedBranchOid = git(repo, 'rev-parse', branch);
  const forced = await outbox.submit({ ...intent, expectedBranchOid: updatedBranchOid }, true, true);
  assert.deepEqual(forced, { removed: true, removedBranch: true });
  assert.equal(existsSync(intent.worktreePath), false);
  assert.equal(git(repo, 'branch', '--list', branch), '');
  assert.equal(host.store.listCleanupEntries()[0].status, 'done');
});

test('state hydration sanitizes malformed cleanupOutbox payloads without crashing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-cleanup-hydrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = join(dir, 'state.json');
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    cleanupOutbox: 'corrupt-not-an-array',
  }));
  const store1 = new OrchestrationStore({ resolveFile: () => statePath });
  store1.load();
  assert.deepEqual(store1.listCleanupEntries(), []);
  store1.close();

  writeFileSync(statePath, JSON.stringify({
    version: 1,
    cleanupOutbox: [
      null,
      { id: 123 },
      { id: 'bad-status', kind: 'worker.release', runId: 'r1', repoRootPath: dir, worktreePath: dir, status: 'bogus', attempts: 1 },
      { id: 'ok-1', kind: 'worker.release', runId: 'r1', repoRootPath: dir, worktreePath: dir, worktreeBranch: 42, status: 'needs_attention', attempts: 2.9 },
    ],
  }));
  const store2 = new OrchestrationStore({ resolveFile: () => statePath });
  store2.load();
  const entries = store2.listCleanupEntries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 'ok-1');
  assert.equal(entries[0].worktreeBranch, null);
  assert.equal(entries[0].attempts, 2);
  store2.close();
});

test('workerStop(removeWorktree=true) clears ownsWorktree via CleanupOutbox and allows subsequent branch release', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-stop-wt-'));
  const repo = plainRepo(dir);
  const agentStatusStore = new AgentStatusStore();
  agentStatusStore.registerPane('coord', { agentId: 'claude' });
  const alivePanes = new Set(['coord']);
  let seq = 0;
  const store = new OrchestrationStore({ resolveFile: () => join(dir, 'state.json') });
  const service = new OrchestrationService({
    store,
    agentStatusStore,
    getDefaultCwd: () => repo,
    isPtyAlive: id => alivePanes.has(id),
    spawnWorkerPty: async opts => {
      const ptyId = `pane-${++seq}`;
      alivePanes.add(ptyId);
      agentStatusStore.registerPane(ptyId, { agentId: opts.cliId ?? 'claude' });
      return { ptyId };
    },
    closeWorkerPty: async id => {
      alivePanes.delete(id);
      return { ok: true };
    },
    writePty: async id => {
      agentStatusStore.ingestHookEvent({ ptyId: id, agentId: 'claude', state: 'working' });
      return { ok: true };
    },
  });
  t.after(async () => {
    service.dispose();
    await service.waitForPendingWrites();
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(`${repo}.aha-worktrees`, { recursive: true, force: true });
  });

  const started = await service.workerStart({ from: 'coord', spec: 'Work in isolated tree', agent: 'claude', worktree: true });
  assert.equal(started.ownsWorktree, true);
  assert.equal(store.protectedRunReason(started.run.id), '工作树尚未释放');

  const stopped = await service.workerStop({ dispatchId: started.dispatch.id, removeWorktree: true, force: true });
  assert.equal(stopped.removedWorktree, true);
  assert.equal(existsSync(started.worktreePath), false);
  assert.equal(stopped.dispatch.ownsWorktree, false);
  assert.notEqual(store.protectedRunReason(started.run.id), '工作树尚未释放');
  assert.equal(store.listCleanupEntries().some(e => e.kind === 'worker.stop_worktree' && e.status === 'done'), true);

  const released = await service.workerRelease({ dispatchId: started.dispatch.id, force: true });
  assert.equal(released.removedBranch, true);
  assert.equal(released.dispatch.ownsBranch, false);
  assert.equal(git(repo, 'branch', '--list', started.branch), '');
  assert.equal(store.protectedRunReason(started.run.id), null);
});
