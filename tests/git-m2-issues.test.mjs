import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  GitDeliveryBoard, GitDeliveryEngine, GIT_RECENT_ACTIVITY_LIMIT, isGitAuthFailure, isSetupTrustRefusal, readGitIntegrationRecord, takeoverGitIntegration,
} from '../dist-electron/agent-runtime/git-delivery-tools.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';
import { WorkstreamAgentRunner } from '../dist-electron/workstream/workstream-agent-runner.js';
import { readGitDeliveryConfig } from '../dist-electron/agent-runtime/git-delivery-policy.js';
import { captureWorktreeBaseline } from '../dist-electron/git/git-controlled-commit.js';
import { WorkstreamGitDelivery } from '../dist-electron/workstream/workstream-git-delivery.js';
import { SwarmGitDelivery } from '../dist-electron/swarm/swarm-git-delivery.js';

/**
 * M2-3 runtime issues: auth / setup-trust / recovery problems reach the person's snapshot once per
 * operation and clear when the cause is gone; finished managed steps are kept as quiet records.
 */

const run = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const OID = (c) => c.repeat(40);
const AUTO_NET = { policy: 'workspace-write', network: true, permission: { permissionMode: 'auto', readOnly: false } };
const ISOLATED = { isolatedIndex: true, sharedRefsGuarded: true, siblingWorktreesGuarded: true };

test('board: one issue per operation, one auth issue per actor, cleared by filter, activity ring capped', () => {
  const changes = [];
  const board = new GitDeliveryBoard((scope) => changes.push(scope));
  board.report('ws1', { kind: 'auth_failed', message: 'auth', operationId: 'op-1', actorId: 'a1' });
  board.report('ws1', { kind: 'auth_failed', message: 'auth', operationId: 'op-1', actorId: 'a1' });
  assert.equal(board.list('ws1').length, 1, 'the same operation failing again stays one issue');
  assert.equal(changes.length, 1, 'an unchanged repeat does not notify');
  board.report('ws1', { kind: 'auth_failed', message: 'auth again', operationId: 'op-2', actorId: 'a1' });
  assert.deepEqual(board.list('ws1').map((i) => i.operationId), ['op-2'], 'a retried push replaces the older auth issue of the actor');
  board.report('ws1', { kind: 'auth_failed', message: 'other', operationId: 'op-3', actorId: 'a2' });
  board.report('ws1', { kind: 'setup_trust', message: 'trust', operationId: null, actorId: null, integrationId: 'int-1' });
  assert.equal(board.list('ws1').length, 3);
  board.clear('ws1', { kind: 'auth_failed', actorId: 'a1' });
  assert.deepEqual(board.list('ws1').map((i) => `${i.kind}:${i.actorId}`), ['auth_failed:a2', 'setup_trust:null']);
  board.clear('ws1', { kind: 'setup_trust' });
  assert.deepEqual(board.list('ws1').map((i) => i.kind), ['auth_failed']);
  assert.deepEqual(board.list('other'), []);

  for (let i = 0; i < GIT_RECENT_ACTIVITY_LIMIT + 5; i += 1) {
    board.record('ws1', { kind: 'commit', actorId: 'a1', label: 'dev', branch: 'aha/dev', oid: String(i).padStart(40, '0'), at: new Date(i * 1000).toISOString() });
  }
  const recent = board.recent('ws1');
  assert.equal(recent.length, GIT_RECENT_ACTIVITY_LIMIT);
  assert.equal(recent[0].oid, String(GIT_RECENT_ACTIVITY_LIMIT + 4).padStart(40, '0'), 'newest first');

  assert.equal(isGitAuthFailure("fatal: Authentication failed for 'https://example.test/r.git/'"), true);
  assert.equal(isGitAuthFailure('remote: Permission to x denied. The requested URL returned error: 403'), true);
  assert.equal(isGitAuthFailure('fatal: could not read Username for https://example.test'), true);
  assert.equal(isGitAuthFailure('git@example.test: Permission denied (publickey).'), true);
  assert.equal(isGitAuthFailure('x', 'auth_failed'), true);
  assert.equal(isGitAuthFailure('! [rejected] main -> main (non-fast-forward)'), false);
  assert.equal(isSetupTrustRefusal('未授权初始化'), true);
  assert.equal(isSetupTrustRefusal('目标分支不存在'), false);
});

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'aha m2 issues '));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args) => run(repo, ...args);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'M2');
  git('config', 'user.email', 'm2@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const remote = join(base, 'remote.git');
  git('init', '--bare', '-q', '-b', 'main', remote);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', '-u', 'origin', 'main');
  git('remote', 'set-head', 'origin', 'main');
  return { base, repo, remote, git };
}

test('engine: an auth-classified push failure reports one issue until the same actor pushes successfully', { timeout: 180_000 }, async (t) => {
  const fx = fixture(t);
  const path = join(fx.base, 'wt', 'dev');
  fx.git('worktree', 'add', '-q', '-b', 'aha/dev', path, 'main');
  const captured = await captureWorktreeBaseline({ worktreePath: path });
  assert.ok(captured.ok, captured.error);
  const actor = {
    role: 'task-agent', label: 'dev', agentId: 'agent-dev', worktreePath: path, branch: 'aha/dev', ownsBranch: true,
    baseCommit: run(path, 'rev-parse', 'HEAD'), baseline: captured.baseline, isolation: ISOLATED, integrationId: null, pendingAction: null,
  };
  const state = { pending: null };
  const changes = [];
  const board = new GitDeliveryBoard((scope) => changes.push(scope));
  const engine = new GitDeliveryEngine({
    scope: () => ({
      readOnly: false, repoRootPath: fx.repo,
      config: readGitDeliveryConfig({ ceiling: 'push-branch', allowedRemotes: ['origin'], allowedTargetBranches: ['main'], protectedBranches: ['main'] }),
      goal: 'push-branch', parentCeiling: AUTO_NET, deliveryTarget: 'main', integration: null,
    }),
    actor: () => ({ ...actor, pendingAction: state.pending }),
    resolveSource: () => null,
    saveIntegration: async () => undefined,
    saveActorPending: async (next) => { state.pending = next; },
    assertWriter: () => true,
    integrationWritersLive: () => false,
    isWorktreeBusy: async () => false,
    cleanupAgent: async () => ({ ok: true }),
    scopeKey: () => `issues:${fx.repo}`,
    ...board.sink('ws1'),
  });

  writeFileSync(join(path, 'a.txt'), 'from dev\n');
  const committed = await engine.run('GitCommit', { paths: ['a.txt'], message: 'feat: a', expectedHeadOid: run(path, 'rev-parse', 'HEAD') });
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.deepEqual(board.recent('ws1').map((a) => `${a.kind}:${a.actorId}:${a.oid}`), [`commit:agent-dev:${committed.commitOid}`]);
  assert.deepEqual(board.list('ws1'), [], 'a successful commit is never an issue');

  const hook = join(fx.remote, 'hooks', 'pre-receive');
  writeFileSync(hook, "#!/bin/sh\necho \"fatal: Authentication failed for 'https://example.test/repo.git/'\" >&2\nexit 1\n", { mode: 0o755 });
  const tip = run(path, 'rev-parse', 'HEAD');
  const first = await engine.run('GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/dev' });
  assert.equal(first.ok, false, JSON.stringify(first));
  let issues = board.list('ws1');
  assert.equal(issues.length, 1, JSON.stringify(issues));
  assert.equal(issues[0].kind, 'auth_failed');
  assert.equal(issues[0].actorId, 'agent-dev');
  assert.ok(issues[0].operationId, 'the failed push operation is named');
  assert.match(issues[0].message, /认证失败/);

  if (state.pending) state.pending = null; // a rejected push clears its WAL; keep the retry independent of it
  const second = await engine.run('GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/dev' });
  assert.equal(second.ok, false);
  issues = board.list('ws1');
  assert.equal(issues.length, 1, 'retrying with the same credentials stays one issue');

  unlinkSync(hook);
  const pushed = await engine.run('GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/dev' });
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.deepEqual(board.list('ws1'), [], 'the next successful push of the same actor clears it');
  assert.deepEqual(board.recent('ws1').map((a) => a.kind), ['push', 'commit']);
  assert.ok(changes.length >= 4, 'each report / clear / record notifies the scope');
});

/** In-memory stand-in for the Workstream store (only what the Git plane reads and writes). */
function fakeWorkstreamStore(integration) {
  const state = { ws: { id: 'ws1', repos: [], primaryRepoId: null, autonomy: { memberCeiling: null }, gitDeliveryConfig: null, gitDeliveryGoal: null, gitIntegration: integration }, failAgents: false, flushes: 0 };
  const store = {
    state,
    listWorkstreams: () => [state.ws],
    getWorkstream: (id) => (id === 'ws1' ? state.ws : undefined),
    isWorkstreamReadOnly: () => false,
    assertWritable: () => undefined,
    updateWorkstreamGit: (_id, patch) => {
      if ('gitIntegration' in patch) state.ws = { ...state.ws, gitIntegration: patch.gitIntegration ? structuredClone(patch.gitIntegration) : null };
      return state.ws;
    },
    flushWorkstreamDurable: async () => { state.flushes += 1; },
    listAgents: () => {
      if (state.failAgents) throw new Error('agent records unreadable');
      return [];
    },
    getAgent: () => undefined,
  };
  return store;
}

const integrationRecord = (extra = {}) => ({
  id: 'int-1', repoIdentity: 'repo', repoRootPath: 'C:\\repo', integrationBranch: 'aha/integration/int-1', worktreePath: null,
  targetRef: 'main', targetOid: OID('a'), remoteIdentity: null, sources: [], ceilingSnapshot: 'deliver-target', headOid: OID('b'),
  conflictFiles: [], verifiedIntegrationOid: null, finalizedOid: null, paused: false, takenOverByPerson: false, pauseReason: null,
  pendingAction: null, createdAt: '2026-05-01T00:00:00.000Z', updatedAt: '2026-05-01T00:00:00.000Z', ...extra,
});

test('workstream recovery: a throw becomes recovery_failed (kept across restart); settle and resume clear it', async () => {
  const pendingPush = { operationId: 'op-r', kind: 'push', expectedSourceOid: OID('c'), expectedTargetOid: null, headOid: OID('c'), mergeHeadOid: null, startedAt: '2026-05-01T00:00:00.000Z' };
  const store = fakeWorkstreamStore(integrationRecord({ pendingAction: pendingPush }));
  const changed = [];
  const host = (s) => ({
    store: s, resolveAgent: () => { throw new Error('none'); }, hasLiveWriter: () => false, isAgentActive: () => false, isCurrentWriter: () => false,
    changed: (id, reason) => changed.push(`${id}:${reason}`), now: () => '2026-05-02T00:00:00.000Z',
  });
  const delivery = new WorkstreamGitDelivery(host(store));
  store.state.failAgents = true;
  const report = await delivery.recover();
  assert.deepEqual(report.map((r) => r.outcome), ['unknown', 'failed']);
  store.state.failAgents = false;
  let snap = delivery.snapshot('ws1');
  assert.equal(snap.issues.length, 1, JSON.stringify(snap.issues));
  assert.equal(snap.issues[0].kind, 'recovery_failed');
  assert.equal(snap.issues[0].operationId, 'op-r', 'names the pending operation');
  assert.match(snap.issues[0].message, /agent records unreadable/);
  assert.ok(changed.includes('ws1:workstream:git-delivery'), 'the issue notifies the Workstream');
  assert.equal(store.state.ws.gitIntegration.recoveryError.operationId, 'op-r', 'persisted on the integration record');
  assert.equal(readGitIntegrationRecord(store.state.ws.gitIntegration).recoveryError.operationId, 'op-r', 'the record reader keeps it');

  // Restart: a fresh plane has no runtime issue but still shows the persisted one.
  const restarted = new WorkstreamGitDelivery(host(store));
  snap = restarted.snapshot('ws1');
  assert.deepEqual(snap.issues.map((i) => `${i.kind}:${i.operationId}`), ['recovery_failed:op-r']);

  const settled = await restarted.settlePending('ws1', { mode: 'discard' });
  assert.equal(settled.outcome, 'discarded');
  assert.equal(store.state.ws.gitIntegration.recoveryError, undefined, 'settle drops the persisted failure');
  assert.deepEqual(restarted.snapshot('ws1').issues, []);

  // Second failure without a pending step; resume clears it.
  store.state.failAgents = true;
  await restarted.recover();
  store.state.failAgents = false;
  assert.deepEqual(restarted.snapshot('ws1').issues.map((i) => `${i.kind}:${i.operationId}`), ['recovery_failed:null']);
  await restarted.resume('ws1');
  assert.deepEqual(restarted.snapshot('ws1').issues, []);
  assert.equal(store.state.ws.gitIntegration.recoveryError, undefined);

  // A completed recovery also settles a persisted failure.
  store.state.failAgents = true;
  await restarted.recover();
  store.state.failAgents = false;
  assert.equal(restarted.snapshot('ws1').issues.length, 1);
  await restarted.recover();
  assert.deepEqual(restarted.snapshot('ws1').issues, []);
  assert.equal(store.state.ws.gitIntegration.recoveryError, undefined);
});

test('nested Swarm recovery failures land on the owning Workstream, not on the Swarm snapshot', async () => {
  const session = { id: 'sw1', repoRootPath: 'C:\\repo', memberCeiling: null, gitIntegration: null, targetBranch: 'main', updatedAt: '' };
  const state = { failMembers: true };
  const store = {
    listSessions: () => [session], getSession: (id) => (id === 'sw1' ? session : undefined), isSessionReadOnly: () => false,
    listMembers: () => { if (state.failMembers) throw new Error('member records unreadable'); return []; },
    getMember: () => undefined, runMutation: (fn) => fn(), flushDurable: async () => undefined,
  };
  const owner = new GitDeliveryBoard();
  const swarm = new SwarmGitDelivery({
    store, hasLiveWriter: () => false, isMemberBusy: () => false, isCurrentWriter: () => false, now: () => '2026-05-02T00:00:00.000Z',
    ownerSettings: () => ({ config: null, goal: null, deliveryTarget: 'main', scopeKey: 'workstream:ws1', issues: owner.sink('ws1') }),
  });
  await swarm.recover();
  assert.deepEqual(owner.list('ws1').map((i) => i.kind), ['recovery_failed']);
  state.failMembers = false;
  assert.deepEqual(swarm.snapshot('sw1').issues, [], 'a nested Swarm shows its issues on the Workstream');
  await swarm.recover();
  assert.deepEqual(owner.list('ws1'), [], 'a completed recovery clears it on the owner');
});

test('plain Swarm recovery failure is on its own snapshot and clears on resume', async () => {
  const session = {
    id: 'sw2', repoRootPath: 'C:\\repo', memberCeiling: null, targetBranch: 'main', updatedAt: '',
    gitIntegration: integrationRecord({ id: 'int-2', integrationBranch: 'aha/integration/int-2' }),
  };
  const state = { failMembers: true };
  const changed = [];
  const store = {
    listSessions: () => [session], getSession: (id) => (id === 'sw2' ? session : undefined), isSessionReadOnly: () => false,
    listMembers: () => { if (state.failMembers) throw new Error('member records unreadable'); return []; },
    getMember: () => undefined, runMutation: (fn) => fn(), flushDurable: async () => undefined,
  };
  const swarm = new SwarmGitDelivery({
    store, hasLiveWriter: () => false, isMemberBusy: () => false, isCurrentWriter: () => false, now: () => '2026-05-02T00:00:00.000Z',
    changed: (id, reason) => changed.push(`${id}:${reason}`),
  });
  await swarm.recover();
  state.failMembers = false;
  assert.deepEqual(swarm.snapshot('sw2').issues.map((i) => i.kind), ['recovery_failed']);
  assert.ok(session.gitIntegration.recoveryError, 'persisted on the Swarm integration record');
  assert.ok(changed.includes('sw2:swarm:git-delivery'));
  await swarm.resume('sw2');
  assert.deepEqual(swarm.snapshot('sw2').issues, []);
  assert.equal(session.gitIntegration.recoveryError, undefined);
});

// ---- Paused / taken-over integrations: no turns for their writers; takeover liveness ----

test('workstream runner: a paused or taken-over integration refuses messages and turns for its integration agent', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-halt-'));
  const store = new WorkstreamStore({ rootDir: () => join(root, 'workstreams') });
  store.load();
  const runner = new WorkstreamAgentRunner({ store, issueCredentials: () => ({ url: '', token: '' }), revokeCredentials: () => {} });
  t.after(() => { runner.close(); store.close(); rmSync(root, { recursive: true, force: true }); });
  const ws = store.createWorkstream({ title: 'Halt', orchestratorCwd: root });
  const integ = store.insertAgent(ws.id, { role: 'task-agent', title: 'integ', handle: 'integ', cliId: 'codex', cwd: root });
  store.updateAgent(ws.id, integ.id, { integrationId: 'int-1' });
  const dev = store.insertAgent(ws.id, { role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', cwd: root });
  const setRecord = (extra) => store.updateWorkstreamGit(ws.id, { gitIntegration: integrationRecord(extra) });

  setRecord({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over' });
  assert.equal(runner.integrationHalt(ws.id, integ.id), '整合已由人接管');
  assert.throws(() => runner.enqueueMessage(ws.id, integ.id, 'keep merging'), (e) => e.data?.reason === 'integration_paused' && /整合已由人接管/.test(e.message));
  assert.equal(runner.queuedMessages(integ.id), 0);
  assert.equal(runner.integrationHalt(ws.id, dev.id), null, 'ordinary agents are not affected');

  setRecord({ paused: true, pauseReason: 'unknown_outcome' });
  assert.equal(runner.integrationHalt(ws.id, integ.id), '整合已暂停');
  assert.throws(() => runner.enqueueMessage(ws.id, integ.id, 'retry'), (e) => e.data?.reason === 'integration_paused');

  // A record of another integration does not halt this agent.
  setRecord({ id: 'int-2', paused: true, takenOverByPerson: true, pauseReason: 'taken_over' });
  assert.equal(runner.integrationHalt(ws.id, integ.id), null);

  // Queued while running, paused before the turn starts: no turn, and the queue is dropped so it
  // never counts as a live writer that blocks the person's resume.
  setRecord({});
  runner.enqueueMessage(ws.id, integ.id, 'merge alpha');
  assert.equal(runner.queuedMessages(integ.id), 1);
  setRecord({ paused: true, takenOverByPerson: false, pauseReason: 'stopping' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(runner.queuedMessages(integ.id), 0);
  assert.equal(runner.isRunning(integ.id), false);
  assert.equal(runner.hasRuntime(integ.id), false, 'no process was started');
  const after = store.getAgent(ws.id, integ.id);
  assert.equal(after.status, 'idle');
  assert.equal(after.pendingMessageCount, 0);

  setRecord({});
  assert.equal(runner.integrationHalt(ws.id, integ.id), null, 'resumed: the agent may be messaged again');
});

test('takeover re-checks writers inside the scope lock and never reports taken_over over a live writer', async () => {
  let record = integrationRecord();
  let checks = 0;
  const ports = {
    scopeKey: 'workstream:halt-lock',
    read: () => record,
    save: async (next) => { record = next; },
    // Exit confirmed after the stop, but a writer is back by the time the lock is held.
    writersLive: () => { checks += 1; return checks >= 2; },
    stopWriters: async () => undefined,
    now: () => '2026-05-02T00:00:00.000Z',
  };
  await assert.rejects(takeoverGitIntegration(ports), (e) => e.data?.reason === 'stop_unconfirmed');
  assert.equal(checks, 2);
  assert.equal(record.pauseReason, 'stopping');
  assert.equal(record.takenOverByPerson, false);
});

test('workstream takeover uses the snapshot liveness: an active (not only fenced) integration agent blocks taken_over', async () => {
  const store = fakeWorkstreamStore(integrationRecord());
  const agent = { id: 'wsa_i', handle: 'integ', integrationId: 'int-1', role: 'task-agent' };
  store.listAgents = () => [agent];
  let active = true;
  const stopped = [];
  const delivery = new WorkstreamGitDelivery({
    store, resolveAgent: () => agent, hasLiveWriter: () => false, isAgentActive: () => active, isCurrentWriter: () => false,
    now: () => '2026-05-02T00:00:00.000Z',
  });
  assert.equal(delivery.snapshot('ws1').integrationWritersLive, true);
  await assert.rejects(delivery.takeover('ws1', async (a) => { stopped.push(a.id); }), (e) => e.data?.reason === 'stop_unconfirmed');
  assert.deepEqual(stopped, ['wsa_i']);
  assert.equal(store.state.ws.gitIntegration.pauseReason, 'stopping');
  active = false;
  const taken = await delivery.takeover('ws1', async () => undefined);
  assert.equal(taken.pauseReason, 'taken_over');
  assert.equal(delivery.snapshot('ws1').integrationWritersLive, false);
});

test('swarm: an integration member of a paused or taken-over integration is halted', () => {
  const session = { id: 'sw3', repoRootPath: 'C:\\repo', memberCeiling: null, targetBranch: 'main', updatedAt: '', gitIntegration: integrationRecord() };
  const store = {
    listSessions: () => [session], getSession: () => session, isSessionReadOnly: () => false,
    listMembers: () => [], getMember: () => undefined, runMutation: (fn) => fn(), flushDurable: async () => undefined,
  };
  const swarm = new SwarmGitDelivery({ store, hasLiveWriter: () => false, isMemberBusy: () => false, isCurrentWriter: () => false, now: () => '2026-05-02T00:00:00.000Z' });
  const member = { integrationId: 'int-1' };
  assert.equal(swarm.integrationHalt(session, member), null);
  session.gitIntegration = integrationRecord({ paused: true, takenOverByPerson: true, pauseReason: 'taken_over' });
  assert.equal(swarm.integrationHalt(session, member), '整合已由人接管');
  session.gitIntegration = integrationRecord({ paused: true, pauseReason: 'unknown_outcome' });
  assert.equal(swarm.integrationHalt(session, member), '整合已暂停');
  assert.equal(swarm.integrationHalt(session, { integrationId: null }), null, 'ordinary members are not affected');
  assert.equal(swarm.integrationHalt(session, { integrationId: 'int-9' }), null);
});
