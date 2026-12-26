import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  GitDeliveryEngine, GitDeliveryRefusal, reconcileActorPending, reconcileGitIntegration, resumeGitIntegration,
  readGitIntegrationRecord, persistedGitDeliveryConfig, driverIsolationFor, GIT_DELIVERY_TOOL_NAMES,
  takeoverGitIntegration, resumeGitIntegrationByPerson, settleIntegrationPendingByPerson, settleActorPendingByPerson,
  settleActorPending,
} from '../dist-electron/agent-runtime/git-delivery-tools.js';
import { RemoteSwarmDispatch } from '../dist-electron/collaboration/remote-swarm-dispatch.js';
import { inspectProjectMount } from '../dist-electron/collaboration/local-project-access.js';
import { pushPinnedCommit, readRemoteIdentity, stripCredentials } from '../dist-electron/git/git-push.js';
import { readGitDeliveryConfig } from '../dist-electron/agent-runtime/git-delivery-policy.js';
import { captureWorktreeBaseline } from '../dist-electron/git/git-controlled-commit.js';
import { cleanupAgentWorktree } from '../dist-electron/agent-runtime/worktree.js';
import { cleanupWorkstreamAgent } from '../dist-electron/workstream/workstream-git-delivery.js';
import { assertSwarmToolAllowed, swarmToolsForRole } from '../dist-electron/swarm/swarm-permissions.js';
import { workstreamToolsForRole } from '../dist-electron/workstream/workstream-permissions.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { runtimeMesh } from './helpers/sqlite-runtime.mjs';
import { waitFor } from './helpers/workstream-harness.mjs';

/**
 * M2-2 runtime: the shared GitDeliveryEngine driven through host ports the way the Workstream and
 * Swarm planes drive it (identity from host records, write-ahead persistence before every side
 * effect, restart reconciliation, person takeover / resume, unified cleanup).
 */

const run = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const tryRun = (cwd, ...args) => { try { return run(cwd, ...args); } catch { return null; } };

const AUTO_NET = { policy: 'workspace-write', network: true, permission: { permissionMode: 'auto', readOnly: false } };
const AUTO_OFFLINE = { ...AUTO_NET, network: false };
const ISOLATED = { isolatedIndex: true, sharedRefsGuarded: true, siblingWorktreesGuarded: true };
const DELIVER = readGitDeliveryConfig({ ceiling: 'deliver-target', allowedRemotes: ['origin'], allowedTargetBranches: ['main'], protectedBranches: ['release'] });

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'aha m2 runtime '));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args) => run(repo, ...args);
  git('init', '-b', 'main');
  git('config', 'user.name', 'M2');
  git('config', 'user.email', 'm2@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'core.autocrlf', 'false');
  writeFileSync(join(repo, 'shared.txt'), 'line1\nline2\nline3\n');
  writeFileSync(join(repo, 'README.md'), '# repo\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  const remote = join(base, 'remote.git');
  git('init', '--bare', '-q', '-b', 'main', remote);
  git('remote', 'add', 'origin', remote);
  git('push', '-q', '-u', 'origin', 'main');
  git('remote', 'set-head', 'origin', 'main');
  const head = (cwd = repo, ref = 'HEAD') => run(cwd, 'rev-parse', ref);
  const worktree = (name, branch) => {
    const path = join(base, 'wt', name);
    git('worktree', 'add', '-q', '-b', branch, path, 'main');
    return path;
  };
  return { base, repo, remote, git, head, worktree };
}

async function agentFor(fx, name) {
  const branch = `aha/${name}`;
  const path = fx.worktree(name, branch);
  const captured = await captureWorktreeBaseline({ worktreePath: path });
  assert.ok(captured.ok, captured.error);
  return {
    role: 'task-agent', label: name, agentId: `agent-${name}`, worktreePath: path, branch, ownsBranch: true,
    baseCommit: fx.head(path), baseline: captured.baseline, isolation: ISOLATED, integrationId: null, pendingAction: null,
  };
}

const COORDINATOR = {
  role: 'orchestrator', label: 'orchestrator', agentId: null, worktreePath: null, branch: null, ownsBranch: false,
  baseCommit: null, baseline: null, isolation: null, integrationId: null, pendingAction: null,
};

/** Host ports over in-memory records; every save also captures the Git state at that moment (WAL proof). */
function host(fx, { config = DELIVER, goal = 'deliver-target', parent = AUTO_NET } = {}) {
  const state = {
    config, goal, parent, readOnly: false, persistFail: false, writersLive: false, busy: false,
    integration: null, actors: { orchestrator: COORDINATOR }, as: 'orchestrator', pending: {}, saves: [], actorSaves: [],
  };
  const gitState = (rec, pending) => ({
    integrationHead: rec?.worktreePath ? tryRun(rec.worktreePath, 'rev-parse', 'HEAD') : null,
    mergeHead: rec?.worktreePath ? tryRun(rec.worktreePath, 'rev-parse', '-q', '--verify', 'MERGE_HEAD') : null,
    main: tryRun(fx.repo, 'rev-parse', 'refs/heads/main'),
    remote: pending?.remote && pending?.destinationRef ? tryRun(fx.repo, 'ls-remote', pending.remote, pending.destinationRef) : null,
    branchTip: pending?.branch ? tryRun(fx.repo, 'rev-parse', '-q', '--verify', `refs/heads/${pending.branch}`) : null,
  });
  const ports = {
    scope: () => ({
      readOnly: state.readOnly, repoRootPath: fx.repo, config: state.config, goal: state.goal, parentCeiling: state.parent,
      deliveryTarget: 'main', integration: state.integration ? structuredClone(state.integration) : null,
    }),
    actor: () => ({ ...state.actors[state.as], pendingAction: state.pending[state.as] ?? null }),
    resolveSource: (ref) => {
      const actor = state.actors[String(ref).replace(/^@/, '')];
      return actor?.branch ? { agentId: actor.agentId, label: actor.label, branch: actor.branch, worktreePath: actor.worktreePath } : null;
    },
    saveIntegration: async (next) => {
      if (state.persistFail) throw new Error('disk full');
      state.saves.push({ record: next ? structuredClone(next) : null, git: gitState(next, next?.pendingAction) });
      state.integration = next ? structuredClone(next) : null;
    },
    saveActorPending: async (next) => {
      if (state.persistFail) throw new Error('disk full');
      state.actorSaves.push({ as: state.as, pending: next ? structuredClone(next) : null, git: gitState(null, next) });
      state.pending[state.as] = next ? structuredClone(next) : null;
    },
    assertWriter: () => true,
    scopeKey: () => `test:${fx.repo}`,
    integrationWritersLive: () => state.writersLive,
    isWorktreeBusy: async () => state.busy,
    cleanupAgent: async (ref) => {
      const actor = state.actors[String(ref).replace(/^@/, '')];
      const result = await cleanupAgentWorktree({
        repoPath: fx.repo, worktreePath: actor.worktreePath, branch: actor.branch, ownsWorktree: true, ownsBranch: true,
        baseCommit: actor.baseCommit, deliveryTarget: { ref: 'main' },
        activity: { users: false, terminals: false, setup: false, gitWrite: false, paused: false },
      });
      return result.ok ? { ok: true, worktreeRemoved: result.worktreeRemoved, branchDeleted: result.branchDeleted, kept: result.kept } : result;
    },
  };
  const engine = new GitDeliveryEngine(ports);
  const call = (as, tool, args = {}) => { state.as = as; return engine.run(tool, args); };
  const refused = async (as, tool, args, code, reason) => {
    await assert.rejects(call(as, tool, args), (error) => {
      assert.ok(error instanceof GitDeliveryRefusal, String(error));
      assert.equal(error.code, code, `${tool}: ${error.message}`);
      if (reason) assert.equal(error.data.reason, reason, `${tool}: ${error.message}`);
      return true;
    });
  };
  return { state, ports, engine, call, refused };
}

function edit(path, file, content) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(join(path, file), content);
}

test('managed Git previews and merges only a confirmed current remote receipt in the dispatch repository', async t => {
  const fx = fixture(t);
  const h = host(fx);
  const baseCommit = fx.head();
  fx.git('remote', 'remove', 'origin');
  const source = fx.worktree('source', 'worker');
  edit(source, 'result.txt', 'delivered');
  run(source, 'add', 'result.txt');
  run(source, 'commit', '-qm', 'remote result');
  const snapshotOid = fx.head(source);
  const project = { id: 'project', repositoryIdentity: { provider: 'none', initialCommit: baseCommit, objectFormat: 'sha1' } };
  const mount = await inspectProjectMount(project, fx.repo);
  const member = { id: 'member', remoteOrigin: 'source', remoteDeviceId: 'B', remoteTaskId: 'task', remoteAttemptId: 'attempt' };
  const task = {
    id: 'task', requestId: 'member', projectId: 'project', sourceDeviceId: 'A', targetDeviceId: 'B',
    attemptId: 'attempt', status: 'snapshot-ready', snapshotReceiptId: 'first', snapshotRound: 0, baseCommit,
    snapshots: [{ attemptId: 'attempt', baseCommit, snapshotOid, branch: 'aha/remote/member/' + snapshotOid.slice(0, 12) }],
  };
  let grant = true;
  let consent = false;
  const confirm = t.mock.fn(async () => consent);
  const remote = new RemoteSwarmDispatch({
    getStatus: () => ({ connected: true, deviceId: 'A' }), dispatchOrigin: () => 'source',
    getTask: () => task, getSnapshot: () => ({ entities: { task: [task], project: [project] } }),
    configuration: { getProjectGrant: () => ({ mount, authorized: grant, revision: 1 }) },
    assertRemotePermission: () => {}, setBundleResultTarget: () => () => {}, subscribe: () => () => {},
  }, join(fx.base, 'reviews'), () => true, undefined, undefined, undefined, undefined, confirm);
  t.after(() => remote.close());
  remote.importResults();
  await waitFor(() => remote.importStatus('task')?.branch, { timeoutMs: 20_000 });
  h.ports.resolveSource = () => remote.gitSource(member, 'worker');
  const bound = h.ports.resolveSource();
  assert.equal(bound.worktreePath, null);
  await assert.rejects(bound.remote.validate(source), /交付仓库/);
  const [preview] = (await h.call('orchestrator', 'GitMergePreview', { sources: ['worker'] })).sources;
  assert.equal(preview.sourceOid, snapshotOid);
  assert.equal(preview.requiresConfirmation, true);
  assert.match(preview.branch, /^aha\/remote-import\//);
  await h.call('orchestrator', 'GitMerge', { action: 'prepare' });
  const merge = { action: 'merge', source: 'worker', expectedSourceOid: snapshotOid, expectedReceipt: preview.receipt };
  await h.refused('orchestrator', 'GitMerge', { ...merge, expectedReceipt: 'stale' }, 'operation_rejected', 'stale_receipt');
  assert.equal(confirm.mock.callCount(), 0);
  await h.refused('orchestrator', 'GitMerge', merge, 'operation_rejected');
  assert.equal(confirm.mock.callCount(), 1);
  assert.equal(fx.head(h.state.integration.worktreePath), baseCommit);
  grant = false;
  assert.equal(h.ports.resolveSource(), null);
  grant = true;
  task.snapshotReceiptId = 'second';
  assert.equal(h.ports.resolveSource(), null);
  task.snapshotReceiptId = 'first';
  task.snapshotRound = 1;
  assert.equal(h.ports.resolveSource(), null);
  task.snapshotRound = 0;
  task.attemptId = 'other';
  assert.equal(h.ports.resolveSource(), null);
  task.attemptId = 'attempt';
  consent = true;
  const merged = await h.call('orchestrator', 'GitMerge', merge);
  assert.equal(merged.status, 'fast-forward');
  assert.equal(fx.head(h.state.integration.worktreePath), snapshotOid);
  assert.equal(fx.head(), baseCommit);
  assert.equal(fx.head(fx.repo, preview.branch), snapshotOid);
});

test('three agents deliver through the integration worktree with WAL before every side effect', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  const startMain = fx.head();
  for (const name of ['a', 'b', 'c']) h.state.actors[name] = await agentFor(fx, name);
  const A = h.state.actors.a, B = h.state.actors.b, C = h.state.actors.c;

  edit(A.worktreePath, 'a.txt', 'from a\n');
  edit(A.worktreePath, 'scratch.txt', 'not committed\n');
  edit(B.worktreePath, 'shared.txt', 'line1\nfrom b\nline3\n');
  edit(C.worktreePath, 'shared.txt', 'line1\nfrom c\nline3\n');
  for (const [name, file] of [['a', 'a.txt'], ['b', 'shared.txt'], ['c', 'shared.txt']]) {
    const actor = h.state.actors[name];
    const result = await h.call(name, 'GitCommit', { paths: [file], message: `feat: ${name}`, expectedHeadOid: fx.head(actor.worktreePath) });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.effective, 'push-branch');
  }
  // Only the named path was committed; the scratch file stays uncommitted for the person.
  assert.match(run(A.worktreePath, 'status', '--porcelain'), /\?\? scratch\.txt/);
  // WAL: each commit's pending record was saved while the branch still pointed at the reviewed HEAD.
  const commitSaves = h.state.actorSaves.filter((s) => s.pending?.kind === 'commit');
  assert.equal(commitSaves.length, 3);
  for (const save of commitSaves) assert.equal(save.git.branchTip, save.pending.headOid);
  assert.deepEqual(Object.values(h.state.pending).filter(Boolean), []);

  // A sub-agent pushes only its own branch, never the target or the default branch.
  const aTip = fx.head(A.worktreePath);
  const pushed = await h.call('a', 'GitPush', { sourceOid: aTip, remote: 'origin', targetRef: 'aha/a' });
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.equal(run(fx.repo, '--git-dir', fx.remote, 'rev-parse', 'refs/heads/aha/a'), aTip);
  const pushSave = h.state.actorSaves.find((s) => s.pending?.kind === 'push');
  assert.equal(pushSave.git.remote, '', 'push pending saved before the remote moved');
  await h.refused('a', 'GitPush', { sourceOid: aTip, remote: 'origin', targetRef: 'main' }, 'operation_rejected', 'not_own_branch');
  await h.refused('a', 'GitPush', { sourceOid: aTip, remote: 'evil', targetRef: 'aha/a' }, 'operation_rejected', 'remote_not_allowed');
  await h.refused('a', 'GitPush', { sourceOid: aTip, remote: 'origin', targetRef: 'aha/a', force: true }, 'invalid_argument');

  const preview = await h.call('orchestrator', 'GitMergePreview', { sources: ['@a', 'b', 'c'] });
  assert.deepEqual(preview.sources.map((s) => s.preview.status), ['fast-forward', 'fast-forward', 'fast-forward']);
  assert.ok(preview.overlaps.some((o) => (o.path ?? o.file) === 'shared.txt'), JSON.stringify(preview.overlaps));
  assert.equal(fx.head(), startMain, 'preview never writes');

  const prepared = await h.call('orchestrator', 'GitMerge', { action: 'prepare' });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.match(prepared.branch, /^aha\/integration\//);
  assert.equal(h.state.saves[0].record.worktreePath, null, 'record saved before the worktree exists');
  assert.equal(h.state.saves[0].git.integrationHead, null);
  const iwt = prepared.worktreePath;
  assert.ok(existsSync(iwt));
  assert.notEqual(iwt.toLowerCase(), fx.repo.toLowerCase());

  await h.refused('orchestrator', 'GitMerge', { action: 'merge', source: 'a' }, 'invalid_argument', 'expected_source_oid_required');
  await h.refused('orchestrator', 'GitMerge', { action: 'merge', source: 'a', expectedSourceOid: fx.head(B.worktreePath) }, 'operation_rejected', 'stale_oid');
  const previewed = (label) => preview.sources.find((s) => s.agent === label).sourceOid;
  assert.equal(previewed('a'), aTip);
  assert.equal((await h.call('orchestrator', 'GitMerge', { action: 'merge', source: 'a', expectedSourceOid: previewed('a') })).status, 'fast-forward');
  assert.equal((await h.call('orchestrator', 'GitMerge', { action: 'merge', source: 'b', expectedSourceOid: previewed('b') })).status, 'merged');
  const conflict = await h.call('orchestrator', 'GitMerge', { action: 'merge', source: 'c', expectedSourceOid: previewed('c') });
  assert.equal(conflict.status, 'conflict');
  assert.deepEqual(conflict.conflictFiles, ['shared.txt']);
  assert.match(conflict.note, /临时整合 Agent/);
  assert.equal(h.state.integration.pendingAction.kind, 'merge');
  assert.equal(h.state.integration.pendingAction.mergeHeadOid, fx.head(C.worktreePath));
  // WAL: merge records were saved while the integration HEAD still matched the pre-merge HEAD.
  for (const save of h.state.saves.filter((s) => s.record?.pendingAction?.kind === 'merge' && !s.record.pendingAction.mergeHeadOid)) {
    assert.equal(save.git.integrationHead, save.record.pendingAction.headOid);
    assert.equal(save.git.mergeHead, null);
  }
  assert.equal(fx.head(), startMain, 'the main checkout never moves during integration');

  await h.refused('orchestrator', 'GitMerge', { action: 'merge', source: 'a' }, 'operation_rejected', 'merge_in_progress');
  await h.refused('orchestrator', 'GitMerge', { action: 'finalize', verifiedOid: fx.head(iwt) }, 'operation_rejected');
  h.state.writersLive = true;
  await h.refused('orchestrator', 'GitMerge', { action: 'continue', resolvedFiles: ['shared.txt'] }, 'operation_rejected', 'writer_still_running');
  h.state.writersLive = false;

  // The temporary integration agent resolves the conflict in the integration worktree, then stops.
  writeFileSync(join(iwt, 'shared.txt'), 'line1\nfrom b and c\nline3\n');
  const continued = await h.call('orchestrator', 'GitMerge', { action: 'continue', resolvedFiles: ['shared.txt'] });
  assert.equal(continued.status, 'merged', JSON.stringify(continued));
  assert.deepEqual(h.state.integration.sources.map((s) => [s.label, s.status]), [['a', 'in_integration'], ['b', 'in_integration'], ['c', 'in_integration']]);
  const continueSave = h.state.saves.find((s) => s.record?.pendingAction?.kind === 'continue');
  assert.equal(continueSave.git.integrationHead, continueSave.record.pendingAction.headOid);
  assert.ok(continueSave.git.mergeHead, 'continue saved while MERGE_HEAD still existed');

  const integrated = fx.head(iwt);
  await h.refused('orchestrator', 'GitMerge', { action: 'finalize', verifiedOid: aTip }, 'operation_rejected', 'not_verified_head');
  const finalized = await h.call('orchestrator', 'GitMerge', { action: 'finalize', verifiedOid: integrated });
  assert.equal(finalized.status, 'finalized', JSON.stringify(finalized));
  assert.equal(fx.head(), integrated);
  assert.equal(readFileSync(join(fx.repo, 'shared.txt'), 'utf8'), 'line1\nfrom b and c\nline3\n');
  const finalizeSave = h.state.saves.find((s) => s.record?.pendingAction?.kind === 'finalize');
  assert.equal(finalizeSave.git.main, startMain, 'finalize saved before main moved');
  assert.ok(h.state.integration.sources.every((s) => s.status === 'merged_target'));

  await h.refused('orchestrator', 'GitPush', { sourceOid: aTip, remote: 'origin', targetRef: 'main' }, 'operation_rejected');
  const delivered = await h.call('orchestrator', 'GitPush', { sourceOid: integrated, remote: 'origin', targetRef: 'main' });
  assert.equal(delivered.ok, true, JSON.stringify(delivered));
  assert.equal(run(fx.repo, '--git-dir', fx.remote, 'rev-parse', 'refs/heads/main'), integrated);
  assert.ok(h.state.integration.sources.every((s) => s.status === 'pushed'));
  const deliverySave = h.state.saves.find((s) => s.record?.pendingAction?.kind === 'push');
  assert.match(deliverySave.git.remote, new RegExp(startMain));

  // Cleanup: merged agents and the integration worktree go; GitCleanup never forces.
  await h.refused('orchestrator', 'GitCleanup', { agent: 'a', force: true }, 'invalid_argument');
  await h.refused('a', 'GitCleanup', { agent: 'b' }, 'permission_denied');
  rmSync(join(A.worktreePath, 'scratch.txt'));
  for (const name of ['a', 'b', 'c']) {
    const cleaned = await h.call('orchestrator', 'GitCleanup', { agent: name });
    assert.equal(cleaned.worktreeRemoved, true, JSON.stringify(cleaned));
    assert.equal(cleaned.branchDeleted, true, JSON.stringify(cleaned));
  }
  const cleanedIntegration = await h.call('orchestrator', 'GitCleanup', { target: 'integration' });
  assert.equal(cleanedIntegration.worktreeRemoved, true, JSON.stringify(cleanedIntegration));
  assert.equal(h.state.integration, null);
  assert.equal(existsSync(iwt), false);
  assert.equal(tryRun(fx.repo, 'rev-parse', '-q', '--verify', `refs/heads/${prepared.branch}`), null);
});

test('refusals: legacy keep-changes, unverified isolation, read-only, roles, persistence and pauses', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx, { config: null });
  h.state.actors.a = await agentFor(fx, 'a');
  const A = h.state.actors.a;
  edit(A.worktreePath, 'a.txt', 'from a\n');
  const commit = () => ({ paths: ['a.txt'], message: 'feat: a', expectedHeadOid: fx.head(A.worktreePath) });
  const tip = fx.head(A.worktreePath);

  // Legacy record (no config): keep-changes, the agent's edits stay uncommitted.
  await h.refused('a', 'GitCommit', commit(), 'permission_denied');
  assert.equal(fx.head(A.worktreePath), tip);
  assert.match(run(A.worktreePath, 'status', '--porcelain'), /a\.txt/);
  assert.equal(persistedGitDeliveryConfig(undefined), null);

  // Unverified driver isolation keeps the agent at keep-changes even under a high ceiling.
  h.state.config = DELIVER;
  h.state.actors.a = { ...A, isolation: null };
  await h.refused('a', 'GitCommit', commit(), 'permission_denied');
  assert.equal(driverIsolationFor('codex'), null, 'no driver mode is verified yet');
  h.state.actors.a = A;

  // Roles and arguments.
  await h.refused('orchestrator', 'GitCommit', commit(), 'permission_denied');
  await h.refused('a', 'GitMerge', { action: 'prepare' }, 'permission_denied');
  await h.refused('a', 'GitMergePreview', { sources: ['a'] }, 'permission_denied');
  await h.refused('a', 'GitCommit', { ...commit(), amend: true }, 'invalid_argument');
  await h.refused('a', 'GitCommit', { ...commit(), noVerify: true }, 'invalid_argument');
  h.state.actors.integrator = { ...A, agentId: 'agent-int', label: 'integrator', integrationId: 'abc' };
  await h.refused('integrator', 'GitCommit', commit(), 'permission_denied');
  await h.refused('integrator', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/a' }, 'permission_denied');
  await h.refused('orchestrator', 'GitMerge', { action: 'rebase' }, 'invalid_argument');

  // A missing baseline (record from before M2-2) refuses instead of guessing.
  h.state.actors.a = { ...A, baseline: null };
  await h.refused('a', 'GitCommit', commit(), 'operation_rejected', 'baseline_missing');
  h.state.actors.a = A;

  // Offline parent: commits only, no push.
  h.state.parent = AUTO_OFFLINE;
  assert.equal((await h.call('a', 'GitCommit', commit())).ok, true);
  const committed = fx.head(A.worktreePath);
  await h.refused('a', 'GitPush', { sourceOid: committed, remote: 'origin', targetRef: 'aha/a' }, 'permission_denied');
  assert.equal(tryRun(fx.repo, '--git-dir', fx.remote, 'rev-parse', '-q', '--verify', 'refs/heads/aha/a'), null);
  h.state.parent = AUTO_NET;

  // Read-only snapshot: zero side effects.
  h.state.readOnly = true;
  edit(A.worktreePath, 'b.txt', 'more\n');
  await h.refused('a', 'GitCommit', { paths: ['b.txt'], message: 'x', expectedHeadOid: committed }, 'state_read_only');
  await h.refused('orchestrator', 'GitMerge', { action: 'prepare' }, 'state_read_only');
  await h.refused('orchestrator', 'GitCleanup', { agent: 'a' }, 'state_read_only');
  await h.refused('a', 'GitPush', { sourceOid: committed, remote: 'origin', targetRef: 'aha/a' }, 'state_read_only');
  h.state.readOnly = false;

  // Persistence failure: the write-ahead record cannot be saved, so nothing happens in Git.
  h.state.persistFail = true;
  await h.refused('a', 'GitCommit', { paths: ['b.txt'], message: 'x', expectedHeadOid: committed }, 'operation_rejected', 'persist_failed');
  assert.equal(fx.head(A.worktreePath), committed);
  await h.refused('orchestrator', 'GitMerge', { action: 'prepare' }, 'operation_rejected', 'persist_failed');
  assert.equal(run(fx.repo, 'branch', '--list', 'aha/integration/*'), '');
  await h.refused('a', 'GitPush', { sourceOid: committed, remote: 'origin', targetRef: 'aha/a' }, 'operation_rejected', 'persist_failed');
  assert.equal(tryRun(fx.repo, '--git-dir', fx.remote, 'rev-parse', '-q', '--verify', 'refs/heads/aha/a'), null);
  h.state.persistFail = false;

  // An unknown earlier outcome blocks the next managed step until it is settled.
  h.state.pending.a = {
    operationId: 'op-x', kind: 'commit', expectedSourceOid: null, expectedTargetOid: null, headOid: 'f'.repeat(40),
    mergeHeadOid: null, startedAt: new Date().toISOString(), branch: 'aha/a', worktreePath: A.worktreePath,
  };
  await h.refused('a', 'GitCommit', { paths: ['b.txt'], message: 'x', expectedHeadOid: committed }, 'operation_rejected', 'unknown_outcome');
  h.state.pending.a = null;

  // A paused or taken-over integration refuses every coordinator step until the person resumes.
  const prepared = await h.call('orchestrator', 'GitMerge', { action: 'prepare' });
  assert.equal(prepared.ok, true);
  h.state.integration = { ...h.state.integration, takenOverByPerson: true, paused: true, pauseReason: 'person_takeover' };
  await h.refused('orchestrator', 'GitMerge', { action: 'merge', source: 'a' }, 'operation_rejected', 'integration_paused');
  await h.refused('orchestrator', 'GitMerge', { action: 'prepare' }, 'operation_rejected', 'integration_paused');
  await h.refused('orchestrator', 'GitCleanup', { target: 'integration' }, 'operation_rejected', 'integration_paused');
  // A keep-changes ceiling refuses integration even for the coordinator.
  h.state.integration = { ...h.state.integration, takenOverByPerson: false, paused: false, pauseReason: null };
  h.state.config = readGitDeliveryConfig({ ceiling: 'keep-changes' });
  await h.refused('orchestrator', 'GitMerge', { action: 'merge', source: 'a' }, 'permission_denied');
});

test('commit post-verification failure keeps WAL until the branch state settles it', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  h.state.actors.a = await agentFor(fx, 'a');
  const A = h.state.actors.a;
  edit(A.worktreePath, 'a.txt', 'from a\n');
  const reviewedHead = fx.head(A.worktreePath);
  const hook = join(fx.repo, '.git', 'hooks', 'post-commit');
  // The commit itself succeeds, but the hook moves HEAD back before controlledGitCommit verifies it.
  writeFileSync(hook, '#!/bin/sh\ngit reset --soft HEAD^\n', { mode: 0o755 });
  const uncertain = await h.call('a', 'GitCommit', { paths: ['a.txt'], message: 'feat: a', expectedHeadOid: reviewedHead });
  rmSync(hook, { force: true });
  assert.equal(uncertain.ok, false);
  assert.equal(uncertain.code, 'verify_failed', JSON.stringify(uncertain));
  assert.equal(h.state.pending.a?.kind, 'commit', 'post-verification failure must not clear the WAL');
  assert.deepEqual(h.state.pending.a?.paths, ['a.txt']);
  assert.equal(fx.head(A.worktreePath), reviewedHead);
  assert.equal(await reconcileActorPending(h.state.pending.a, fx.repo), null, 'the branch stayed at the reviewed HEAD');

  // The next managed call settles that record first, then can safely commit the preserved staged edit.
  const committed = await h.call('a', 'GitCommit', { paths: ['a.txt'], message: 'feat: a', expectedHeadOid: reviewedHead });
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.equal(h.state.pending.a ?? null, null);
});
test('restart reconciliation, takeover and resume follow the Git state', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  for (const name of ['a', 'b', 'c']) h.state.actors[name] = await agentFor(fx, name);
  const commitIn = (actor, file, content) => {
    writeFileSync(join(actor.worktreePath, file), content);
    run(actor.worktreePath, 'add', '--', file);
    run(actor.worktreePath, 'commit', '-q', '-m', `edit ${file}`);
    return fx.head(actor.worktreePath);
  };
  const aTip = commitIn(h.state.actors.a, 'a.txt', 'a\n');
  const bTip = commitIn(h.state.actors.b, 'shared.txt', 'line1\nb\nline3\n');
  const cTip = commitIn(h.state.actors.c, 'shared.txt', 'line1\nc\nline3\n');
  const prepared = await h.call('orchestrator', 'GitMerge', { action: 'prepare' });
  const iwt = prepared.worktreePath;
  const base = h.state.integration;
  const at = '2030-01-01T00:00:00.000Z';
  const pending = (extra) => ({
    operationId: 'op-1', kind: 'merge', expectedSourceOid: null, expectedTargetOid: base.targetOid, headOid: fx.head(iwt),
    mergeHeadOid: null, startedAt: at, sourceAgentId: 'agent-a', branch: 'aha/a', ...extra,
  });
  const withPending = (p) => ({ ...structuredClone(h.state.integration), pendingAction: p, sources: [{ agentId: 'agent-a', label: 'a', branch: 'aha/a', expectedCommitOid: aTip, status: 'pending', updatedAt: at }] });

  // Crash before the merge ran: not started, nothing to undo.
  let out = await reconcileGitIntegration(withPending(pending({ expectedSourceOid: aTip })), at);
  assert.equal(out.outcome, 'not_started');
  assert.equal(out.record.pendingAction, null);
  assert.equal(out.record.paused, false);

  // Crash after a real merge commit landed: completed, the source is in the integration.
  const before = fx.head(iwt);
  const recordA = withPending(pending({ expectedSourceOid: aTip }));
  run(iwt, 'merge', '-q', '--no-ff', '-m', 'merge a', aTip);
  out = await reconcileGitIntegration(recordA, at);
  assert.equal(out.outcome, 'completed');
  assert.equal(out.record.headOid, fx.head(iwt));
  assert.equal(out.record.sources[0].status, 'in_integration');
  h.state.integration = { ...out.record, sources: [] };

  // Crash inside a conflicted merge: the conflict stays addressable for continue / abort.
  const afterA = fx.head(iwt);
  run(iwt, 'merge', '-q', '--no-ff', '-m', 'merge b', bTip);
  h.state.integration.headOid = fx.head(iwt);
  const headB = fx.head(iwt);
  assert.equal(tryRun(iwt, 'merge', '--no-ff', '-m', 'merge c', cTip), null);
  out = await reconcileGitIntegration(withPending(pending({ headOid: headB, expectedSourceOid: cTip, sourceAgentId: 'agent-c', branch: 'aha/c' })), at);
  assert.equal(out.outcome, 'conflicted');
  assert.equal(out.record.pendingAction.mergeHeadOid, cTip);
  assert.deepEqual(out.record.conflictFiles, ['shared.txt']);
  run(iwt, 'merge', '--abort');

  // HEAD moved somewhere unexplained: pause with unknown_outcome, never guess.
  out = await reconcileGitIntegration(withPending(pending({ headOid: before, expectedSourceOid: cTip })), at);
  assert.equal(out.outcome, 'unknown');
  assert.equal(out.record.paused, true);
  assert.equal(out.record.pauseReason, 'unknown_outcome');
  assert.ok(out.record.pendingAction, 'the pending record is kept for the person');

  // A record the person took over is never reclaimed.
  out = await reconcileGitIntegration({ ...withPending(pending({ headOid: before })), takenOverByPerson: true, paused: true }, at);
  assert.equal(out.outcome, 'taken_over');
  assert.equal(out.changed, false);

  // Finalize: done when the target sits at the recorded head, not started when still at the expected tip.
  const startMain = fx.head();
  const finalizePending = (headOid) => pending({ kind: 'finalize', headOid, expectedSourceOid: headOid, expectedTargetOid: startMain, branch: 'main' });
  out = await reconcileGitIntegration({ ...withPending(finalizePending(headB)), sources: [{ agentId: 'agent-a', label: 'a', branch: 'aha/a', expectedCommitOid: aTip, status: 'in_integration', updatedAt: at }] }, at);
  assert.equal(out.outcome, 'not_started');
  run(fx.repo, 'merge', '-q', '--ff-only', headB);
  out = await reconcileGitIntegration({ ...withPending(finalizePending(headB)), sources: [{ agentId: 'agent-a', label: 'a', branch: 'aha/a', expectedCommitOid: aTip, status: 'in_integration', updatedAt: at }] }, at);
  assert.equal(out.outcome, 'completed');
  assert.equal(out.record.finalizedOid, headB);
  assert.equal(out.record.sources[0].status, 'merged_target');

  // Push: confirmed once with ls-remote; anything else pauses as unknown.
  const originUrl = (await readRemoteIdentity(fx.repo, 'origin')).url;
  const pushPending = pending({ kind: 'push', remoteUrl: originUrl, expectedSourceOid: headB, headOid: headB, remote: 'origin', destinationRef: 'refs/heads/main', branch: 'main' });
  out = await reconcileGitIntegration(withPending(pushPending), at);
  assert.equal(out.outcome, 'unknown');
  run(fx.repo, 'push', '-q', 'origin', 'main');
  out = await reconcileGitIntegration({ ...withPending(pushPending), sources: [{ agentId: 'agent-a', label: 'a', branch: 'aha/a', expectedCommitOid: aTip, status: 'merged_target', updatedAt: at }] }, at);
  assert.equal(out.outcome, 'completed');
  assert.equal(out.record.sources[0].status, 'pushed');

  // Resume: the person fixed things by hand; the record adopts the worktree HEAD and unpauses.
  writeFileSync(join(iwt, 'fix.txt'), 'person fix\n');
  run(iwt, 'add', 'fix.txt');
  run(iwt, 'commit', '-q', '-m', 'person fix');
  const resumed = await resumeGitIntegration({ ...h.state.integration, paused: true, takenOverByPerson: true, pauseReason: 'person_takeover', verifiedIntegrationOid: afterA }, at);
  assert.equal(resumed.paused, false);
  assert.equal(resumed.takenOverByPerson, false);
  assert.equal(resumed.headOid, fx.head(iwt));
  assert.equal(resumed.verifiedIntegrationOid, null, 'a moved HEAD needs verification again');
  assert.equal(resumed.pendingAction, null);

  // Persisted records round-trip through the reader; garbage is dropped.
  assert.deepEqual(readGitIntegrationRecord(JSON.parse(JSON.stringify(resumed))), resumed);
  assert.equal(readGitIntegrationRecord({ id: '../x', repoRootPath: fx.repo, targetRef: 'main' }), null);

  // A sub-agent's pending commit settles only from the branch tip, parent and exact committed paths.
  const A = h.state.actors.a;
  const commitPending = { operationId: 'op-c', kind: 'commit', expectedSourceOid: null, expectedTargetOid: null, headOid: aTip, mergeHeadOid: null, startedAt: at, branch: 'aha/a', worktreePath: A.worktreePath, paths: ['a.txt'] };
  assert.equal(await reconcileActorPending(commitPending, fx.repo), null, 'not started: branch still at the reviewed HEAD');
  commitIn(A, 'a2.txt', 'a2\n');
  assert.ok(await reconcileActorPending(commitPending, fx.repo), 'a commit containing different files stays pending');
  const completedPending = { ...commitPending, operationId: 'op-d', headOid: fx.head(A.worktreePath) };
  commitIn(A, 'a.txt', 'a revised\n');
  assert.equal(await reconcileActorPending(completedPending, fx.repo), null, 'completed: parent and exact path set match');
  assert.ok(await reconcileActorPending({ ...commitPending, branch: null }, fx.repo), 'an incomplete commit record fails closed');
  assert.ok(await reconcileActorPending({ ...commitPending, kind: 'push', remote: null, destinationRef: null }, fx.repo), 'an incomplete push record fails closed');
  assert.ok(await reconcileActorPending({ ...commitPending, headOid: cTip }, fx.repo), 'moved elsewhere: kept for the person');
});

test('unified cleanup keeps pushed-but-unmerged branches; force is person-only; Git tools by role', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const path = fx.worktree('agent', 'aha/agent-1');
  const baseCommit = fx.head(path);
  writeFileSync(join(path, 'work.txt'), 'work\n');
  run(path, 'add', 'work.txt');
  run(path, 'commit', '-q', '-m', 'work');
  run(path, 'push', '-q', '-u', 'origin', 'aha/agent-1');
  const ws = { repos: [{ repoId: 'r1', rootPath: fx.repo, defaultBranch: 'main' }], primaryRepoId: 'r1', gitIntegration: null, gitDeliveryConfig: null };
  const agent = { repoId: 'r1', worktreePath: path, branch: 'aha/agent-1', ownsBranch: true, baseCommit, gitBaseline: null, gitPendingAction: null };
  const busy = await cleanupWorkstreamAgent({ ws, agent, repoRootPath: fx.repo, activity: { users: true, terminals: false } });
  assert.equal(busy.ok, true);
  assert.equal(busy.worktreeRemoved, false, 'a live user keeps the worktree');
  assert.ok(existsSync(path));
  const result = await cleanupWorkstreamAgent({ ws, agent, repoRootPath: fx.repo, activity: { users: false, terminals: false } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.worktreeRemoved, true);
  assert.equal(result.branchDeleted, false, 'pushed to its own upstream but not in main: the branch stays');
  assert.ok(result.kept.some((k) => k.object === 'branch'));
  assert.ok(tryRun(fx.repo, 'rev-parse', '-q', '--verify', 'refs/heads/aha/agent-1'));

  // A pending managed Git write keeps everything.
  const path2 = fx.worktree('agent2', 'aha/agent-2');
  const pendingAgent = { ...agent, worktreePath: path2, branch: 'aha/agent-2', baseCommit: fx.head(path2), gitPendingAction: { operationId: 'x', kind: 'commit' } };
  const held = await cleanupWorkstreamAgent({ ws, agent: pendingAgent, repoRootPath: fx.repo, activity: { users: false, terminals: false } });
  assert.equal(held.worktreeRemoved, false);

  // Force-kill (discarding uncommitted work) is the person's alone.
  const coordinator = { role: 'coordinator', name: 'coordinator' };
  assert.throws(() => assertSwarmToolAllowed(coordinator, 'swarm', { action: 'kill', member: 'x', force: true }), /只能由人/);
  assert.doesNotThrow(() => assertSwarmToolAllowed(coordinator, 'swarm', { action: 'kill', member: 'x' }));
  assert.doesNotThrow(() => assertSwarmToolAllowed({ role: 'user', name: 'you' }, 'swarm', { action: 'kill', member: 'x', force: true }));

  // Role matrices: the person uses IPC, members only commit / push their own branch.
  const git = new Set(GIT_DELIVERY_TOOL_NAMES);
  assert.deepEqual(swarmToolsForRole('coordinator').filter((n) => git.has(n)), [...GIT_DELIVERY_TOOL_NAMES]);
  assert.deepEqual(swarmToolsForRole('member').filter((n) => git.has(n)), ['GitCommit', 'GitPush']);
  assert.deepEqual(swarmToolsForRole('user').filter((n) => git.has(n)), []);
  assert.throws(() => assertSwarmToolAllowed({ role: 'member', name: 'm' }, 'GitMerge', { action: 'prepare' }));
  assert.deepEqual(workstreamToolsForRole('orchestrator').filter((n) => git.has(n)), [...GIT_DELIVERY_TOOL_NAMES]);
  assert.deepEqual(workstreamToolsForRole('task-agent').filter((n) => git.has(n)), ['GitCommit', 'GitPush']);
  assert.deepEqual(workstreamToolsForRole('user').filter((n) => git.has(n)), []);
});

// ---------------------------------------------------------------- plain Swarm plane

const SWARM_MCP = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

function swarmMcp(credentials) {
  const child = spawn(process.execPath, [SWARM_MCP], {
    env: { ...process.env, AHA_SWARM_URL: credentials.url, AHA_SWARM_TOKEN: credentials.token }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let nextId = 0;
  const pending = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  const rpc = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  return {
    async tools() {
      await rpc('initialize', { protocolVersion: '2024-11-05' });
      return (await rpc('tools/list')).result.tools.map((tool) => tool.name);
    },
    async call(name, args = {}) {
      const msg = await rpc('tools/call', { name, arguments: args });
      const text = msg.result.content[0].text;
      if (msg.result.isError) throw Object.assign(new Error(text), { payload: JSON.parse(text) });
      return JSON.parse(text);
    },
    close() { child.stdin.end(); child.kill(); },
  };
}

class ScriptedMember {
  constructor(spec, behavior) {
    this.spec = spec;
    this.behavior = behavior;
    this.provider = spec.cliId;
    this.capabilities = { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.alive = true;
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.turns = 0;
    this.exitConfirmed = new Promise((resolve) => { this.markExited = resolve; });
  }

  async open(input) {
    this.mcp = swarmMcp(this.spec.credentials);
    this.tools = await this.mcp.tools();
    this.sessionId = input.resumeSessionId ?? `fake-${this.spec.memberName}`;
    return this.sessionId;
  }

  async startTurn({ turnKey, prompt }) {
    this.busy = true;
    this.latestTurnKey = turnKey;
    this.turns += 1;
    const turn = this.turns;
    setImmediate(async () => {
      let finalText = '';
      let error = null;
      try {
        finalText = (await this.behavior({ prompt, turn, cwd: this.spec.cwd, call: (n, a) => this.mcp.call(n, a), tools: this.tools })) ?? '';
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      this.busy = false;
      this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'end_turn', finalText, diff: null, usage: null, error });
    });
    return { status: 'accepted' };
  }

  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() {
    this.alive = false;
    this.mcp?.close();
    this.markExited();
  }
}

test('plain Swarm plane: members commit through MCP, the coordinator integrates with an integration member, state persists', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const { mesh: store, store: owner } = await runtimeMesh(t, fx.base);
  const results = {};
  const memberTurn = (file, content) => async ({ cwd, call, tools, turn }) => {
    if (turn > 1) return 'idle';
    writeFileSync(join(cwd, file), content);
    const out = { tools };
    out.commit = await call('GitCommit', { paths: [file], message: `edit ${file}`, expectedHeadOid: run(cwd, 'rev-parse', 'HEAD') }).catch((e) => e.payload ?? { error: String(e) });
    out.merge = await call('GitMerge', { action: 'prepare' }).catch((e) => e.payload ?? { error: String(e) });
    results[cwd] = out;
    await call('post_message', { text: '@coordinator [done] committed' });
    return 'done';
  };
  let http;
  const service = new SwarmService({
    store,
    launchDriver: (spec) => new ScriptedMember(spec, spec.memberName === 'fixer'
      ? async ({ cwd, call, turn }) => {
        if (turn > 1) return 'idle';
        writeFileSync(join(cwd, 'shared.txt'), 'line1\nfrom b and c\nline3\n');
        results.fixer = { commit: await call('GitCommit', { paths: ['shared.txt'], message: 'x', expectedHeadOid: run(cwd, 'rev-parse', 'HEAD') }).catch((e) => e.payload ?? { error: String(e) }) };
        return 'resolved';
      }
      : memberTurn('shared.txt', `line1\nfrom ${spec.memberName}\nline3\n`)),
    endpointUrl: () => http.url,
    availableClis: () => ['codex', 'claude'],
    gitIsolation: () => ISOLATED,
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => {
    await service.dispose();
    await http.close();
    store.close();
  });

  const swarm = await service.createSwarm({ title: 'm2', objective: 'integrate', repoPath: fx.repo, memberCeiling: AUTO_NET });
  assert.equal(swarm.gitDeliveryConfig.ceiling, 'local-commit', 'new Swarms start at local-commit');
  await service.updateGitDelivery(swarm.id, { config: { ceiling: 'deliver-target', allowedRemotes: ['origin'], allowedTargetBranches: ['main'] }, goal: 'deliver-target' });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const b = await service.addMember(coordinator, { name: 'b', cli: 'codex', brief: 'edit' });
  const c = await service.addMember(coordinator, { name: 'c', cli: 'claude', brief: 'edit' });
  await waitFor(() => results[b.worktreePath] && results[c.worktreePath]
    && !service.isMemberBusy(store.getMember(b.id)) && !service.isMemberBusy(store.getMember(c.id)), { label: 'members committed' });
  for (const m of [b, c]) {
    const out = results[m.worktreePath];
    assert.equal(out.commit.ok, true, JSON.stringify(out.commit));
    assert.ok(out.tools.includes('GitCommit') && out.tools.includes('GitPush'));
    assert.ok(!out.tools.includes('GitMerge') && !out.tools.includes('GitCleanup'));
    assert.ok(out.merge.error || out.merge.code, 'members never integrate');
  }

  // The coordinator goes through the real HTTP plane too.
  const creds = service.coordinatorCredentials(swarm.id);
  const res = await fetch(`${creds.url}/GitMergePreview`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${creds.token}` }, body: JSON.stringify({ sources: ['b', 'c'] }),
  });
  const preview = await res.json();
  assert.equal(res.status, 200, JSON.stringify(preview));
  assert.ok(JSON.stringify(preview).includes('shared.txt'));

  const git = (tool, args) => service.gitTool(coordinator, tool, args);
  const prepared = await git('GitMerge', { action: 'prepare' });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const direct = await git('GitMergePreview', { sources: ['b', 'c'] });
  const previewed = (name) => direct.sources.find((s) => s.agent === name).sourceOid;
  assert.equal((await git('GitMerge', { action: 'merge', source: 'b', expectedSourceOid: previewed('b') })).status, 'fast-forward');
  const conflict = await git('GitMerge', { action: 'merge', source: 'c', expectedSourceOid: previewed('c') });
  assert.equal(conflict.status, 'conflict');

  // Durable before return: check the database, not the live projection.
  assert.equal((await owner.db.getSwarm({ swarmId: swarm.id })).gitIntegration.pendingAction.kind, 'merge');

  const fixer = await service.addMember(coordinator, { name: 'fixer', cli: 'codex', workspace: 'integration', brief: 'resolve shared.txt' });
  assert.equal(fixer.worktreePath ?? fixer.cwd, prepared.worktreePath);
  await waitFor(() => results.fixer && !service.isMemberBusy(store.getMember(fixer.id)), { label: 'fixer done' });
  assert.ok(results.fixer.commit.error || results.fixer.commit.code, 'the integration member never commits');
  await assert.rejects(git('GitMerge', { action: 'continue', resolvedFiles: ['shared.txt'] }), /仍在运行|writer_still_running/);
  await service.killMember(swarm.id, 'fixer');
  assert.ok(existsSync(prepared.worktreePath), 'killing the integration member keeps the integration worktree');
  const continued = await git('GitMerge', { action: 'continue', resolvedFiles: ['shared.txt'] });
  assert.equal(continued.status, 'merged', JSON.stringify(continued));
  const head = run(prepared.worktreePath, 'rev-parse', 'HEAD');
  assert.equal((await git('GitMerge', { action: 'finalize', verifiedOid: head })).status, 'finalized');
  assert.equal(fx.head(), head);
  const snapshot = service.gitDeliverySnapshot(swarm.id);
  assert.deepEqual(snapshot.integration.sources.map((s) => s.status), ['merged_target', 'merged_target']);
});

// ---------------------------------------------------------------- M2-2 review regressions

/** The person's side of the same integration scope the engine serializes on. */
function personPorts(h, extra = {}) {
  return {
    scopeKey: h.ports.scopeKey(),
    read: () => (h.state.integration ? structuredClone(h.state.integration) : null),
    save: async (next) => {
      h.state.personSaves = [...(h.state.personSaves ?? []), next ? structuredClone(next) : null];
      h.state.integration = next ? structuredClone(next) : null;
    },
    writersLive: () => h.state.writersLive,
    now: () => new Date().toISOString(),
    ...extra,
  };
}

function commitOn(actor, file, content) {
  writeFileSync(join(actor.worktreePath, file), content);
  run(actor.worktreePath, 'add', '--', file);
  run(actor.worktreePath, 'commit', '-q', '-m', `edit ${file}`);
  return run(actor.worktreePath, 'rev-parse', 'HEAD');
}

test('takeover while GitMerge(merge) is in flight: stopping first, merge result kept, then taken_over', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  h.state.actors.a = await agentFor(fx, 'a');
  h.state.actors.b = await agentFor(fx, 'b');
  const aTip = commitOn(h.state.actors.a, 'a.txt', 'a\n');
  const bTip = commitOn(h.state.actors.b, 'b.txt', 'b\n');
  const prepared = await h.call('orchestrator', 'GitMerge', { action: 'prepare' });
  const iwt = prepared.worktreePath;
  const order = [];
  let takeover = null;
  let queued = null;
  const save = h.ports.saveIntegration;
  h.ports.saveIntegration = async (next) => {
    await save(next);
    if (next?.pendingAction?.kind === 'merge' && !next.pendingAction.mergeHeadOid && !takeover) {
      // The WAL is durable and the merge is about to run: the person takes over now.
      takeover = takeoverGitIntegration(personPorts(h, {
        stopWriters: async () => { order.push('stop'); },
      }));
      assert.equal(h.state.integration.pauseReason, 'stopping', 'stopping is durable before any waiting');
      assert.equal(h.state.integration.takenOverByPerson, false);
      // A coordinator step queued after the pause must not start.
      queued = h.engine.run('GitMerge', { action: 'merge', source: 'b', expectedSourceOid: bTip });
    } else if (next?.pendingAction === null) {
      order.push('merge-settled');
    }
  };
  const merged = await h.call('orchestrator', 'GitMerge', { action: 'merge', source: 'a', expectedSourceOid: aTip });
  assert.equal(merged.status, 'fast-forward', JSON.stringify(merged));
  const record = await takeover;
  await assert.rejects(queued, (e) => e instanceof GitDeliveryRefusal && e.data.reason === 'integration_paused');
  const final = h.state.integration;
  for (const r of [record, final]) {
    assert.equal(r.paused, true);
    assert.equal(r.takenOverByPerson, true);
    assert.equal(r.pauseReason, 'taken_over');
  }
  assert.equal(final.headOid, fx.head(iwt), 'the in-flight merge result was not lost');
  assert.equal(final.headOid, aTip);
  assert.equal(final.pendingAction, null);
  assert.deepEqual(final.sources.map((s) => [s.label, s.status]), [['a', 'in_integration']]);
  assert.ok(order.indexOf('merge-settled') >= 0);
  const takenOverSave = h.state.personSaves.findIndex((r) => r?.pauseReason === 'taken_over');
  assert.equal(takenOverSave, h.state.personSaves.length - 1, 'taken_over is written last');
});

test('two concurrent GitMerge(merge) calls serialize on the scope and keep headOid equal to the integration HEAD', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  h.state.actors.a = await agentFor(fx, 'a');
  h.state.actors.b = await agentFor(fx, 'b');
  const aTip = commitOn(h.state.actors.a, 'a.txt', 'a\n');
  const bTip = commitOn(h.state.actors.b, 'b.txt', 'b\n');
  const prepared = await h.call('orchestrator', 'GitMerge', { action: 'prepare' });
  h.state.as = 'orchestrator';
  const [first, second] = await Promise.all([
    h.engine.run('GitMerge', { action: 'merge', source: 'a', expectedSourceOid: aTip }),
    h.engine.run('GitMerge', { action: 'merge', source: 'b', expectedSourceOid: bTip }),
  ]);
  assert.equal(first.status, 'fast-forward', JSON.stringify(first));
  assert.equal(second.status, 'merged', JSON.stringify(second));
  const head = fx.head(prepared.worktreePath);
  assert.equal(h.state.integration.headOid, head);
  assert.deepEqual(run(prepared.worktreePath, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ').slice(1), [aTip, bTip]);
  assert.equal(h.state.integration.pendingAction, null);
  assert.deepEqual(h.state.integration.sources.map((s) => s.status), ['in_integration', 'in_integration']);
  // Each WAL was written against the HEAD the previous step produced.
  const wal = h.state.saves.filter((s) => s.record?.pendingAction?.kind === 'merge' && !s.record.pendingAction.mergeHeadOid);
  assert.deepEqual(wal.map((s) => s.record.pendingAction.headOid), [wal[0].git.integrationHead, aTip]);
});

test('takeover whose writer stop is unconfirmed stays stopping and never reports taken_over', { timeout: 120_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  await h.call('orchestrator', 'GitMerge', { action: 'prepare' });
  const stopUnconfirmed = Object.assign(new Error('无法确认进程已退出'), { data: { reason: 'stop_unconfirmed' } });
  await assert.rejects(takeoverGitIntegration(personPorts(h, { stopWriters: async () => { throw stopUnconfirmed; } })), (e) => e === stopUnconfirmed);
  assert.equal(h.state.integration.paused, true);
  assert.equal(h.state.integration.pauseReason, 'stopping');
  assert.equal(h.state.integration.takenOverByPerson, false);
  // Resume cannot race a takeover that is still stopping, even with no writer reported live.
  await assert.rejects(resumeGitIntegrationByPerson(personPorts(h)), (e) => e instanceof GitDeliveryRefusal && e.data.reason === 'takeover_stopping');
  assert.equal(h.state.integration.pauseReason, 'stopping', 'a refused resume leaves the record unchanged');
  assert.equal(h.state.integration.paused, true);
  // The stop returned but a writer still holds its process: still stopping.
  h.state.writersLive = true;
  await assert.rejects(takeoverGitIntegration(personPorts(h, { stopWriters: async () => {} })), (e) => e instanceof GitDeliveryRefusal && e.data.reason === 'stop_unconfirmed');
  assert.equal(h.state.integration.pauseReason, 'stopping');
  assert.equal(h.state.integration.takenOverByPerson, false);
  await h.refused('orchestrator', 'GitMerge', { action: 'prepare' }, 'operation_rejected', 'integration_paused');
  // Once the exit is confirmed, the retry completes the takeover.
  h.state.writersLive = false;
  const taken = await takeoverGitIntegration(personPorts(h, { stopWriters: async () => {} }));
  assert.equal(taken.pauseReason, 'taken_over');
  assert.equal(taken.takenOverByPerson, true);
});

test('resume reconciles first: a finalize and a push that finished before the takeover advance the record', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  h.state.actors.a = await agentFor(fx, 'a');
  const aTip = commitOn(h.state.actors.a, 'a.txt', 'a\n');
  await h.call('orchestrator', 'GitMerge', { action: 'prepare' });
  await h.call('orchestrator', 'GitMerge', { action: 'merge', source: 'a', expectedSourceOid: aTip, strategy: 'no-ff' });
  const head = h.state.integration.headOid;
  const startMain = fx.head();
  const at = new Date().toISOString();
  // finalize moved main, then the person took over before the record was updated.
  run(fx.repo, 'merge', '-q', '--ff-only', head);
  h.state.integration = {
    ...h.state.integration, paused: true, takenOverByPerson: true, pauseReason: 'taken_over',
    pendingAction: { operationId: 'op-f', kind: 'finalize', expectedSourceOid: head, expectedTargetOid: startMain, headOid: head, mergeHeadOid: null, startedAt: at, branch: 'main' },
  };
  let resumed = await resumeGitIntegrationByPerson(personPorts(h));
  assert.equal(resumed.paused, false);
  assert.equal(resumed.takenOverByPerson, false);
  assert.equal(resumed.pendingAction, null);
  assert.equal(resumed.finalizedOid, head);
  assert.deepEqual(resumed.sources.map((s) => s.status), ['merged_target']);

  // A delivery push that landed before the takeover.
  const identity = await readRemoteIdentity(fx.repo, 'origin');
  const pushPending = { operationId: 'op-p', kind: 'push', expectedSourceOid: head, expectedTargetOid: null, headOid: head, mergeHeadOid: null, startedAt: at, remote: 'origin', destinationRef: 'refs/heads/main', branch: 'main', remoteUrl: identity.url };
  h.state.integration = { ...h.state.integration, remoteIdentity: identity, paused: true, takenOverByPerson: true, pauseReason: 'taken_over', pendingAction: pushPending };
  // Not on the remote yet: resume refuses and the unknown push stays visible.
  await assert.rejects(resumeGitIntegrationByPerson(personPorts(h)), (e) => e instanceof GitDeliveryRefusal && e.data.reason === 'unknown_outcome');
  assert.equal(h.state.integration.takenOverByPerson, true);
  assert.equal(h.state.integration.pendingAction.kind, 'push');
  run(fx.repo, 'push', '-q', 'origin', 'main');
  resumed = await resumeGitIntegrationByPerson(personPorts(h));
  assert.equal(resumed.pendingAction, null);
  assert.deepEqual(resumed.sources.map((s) => s.status), ['pushed']);
  assert.equal(resumed.paused, false);

  // A push whose outcome cannot be proven is settled by the person: discard only while paused.
  h.state.integration = { ...resumed, pendingAction: { ...pushPending, operationId: 'op-q', expectedSourceOid: aTip } };
  await assert.rejects(settleIntegrationPendingByPerson(personPorts(h), 'discard'), (e) => e.data?.reason === 'integration_not_paused');
  h.state.integration.paused = true;
  h.state.integration.pauseReason = 'unknown_outcome';
  const kept = await settleIntegrationPendingByPerson(personPorts(h), 'reconcile');
  assert.equal(kept.outcome, 'unknown');
  assert.ok(kept.integration.pendingAction);
  const dropped = await settleIntegrationPendingByPerson(personPorts(h), 'discard');
  assert.equal(dropped.outcome, 'discarded');
  assert.equal(h.state.integration.pendingAction, null);
  assert.equal((await resumeGitIntegrationByPerson(personPorts(h))).paused, false);
});

test('actor push WAL clears only at the exact expected OID on the pinned remote URL', { timeout: 120_000 }, async (t) => {
  const fx = fixture(t);
  const A = await agentFor(fx, 'a');
  const first = commitOn(A, 'a.txt', 'a\n');
  const second = commitOn(A, 'a.txt', 'a2\n');
  const identity = await readRemoteIdentity(fx.repo, 'origin');
  const wal = { operationId: 'op', kind: 'push', expectedSourceOid: second, expectedTargetOid: null, headOid: second, mergeHeadOid: null, startedAt: '', remote: 'origin', destinationRef: 'refs/heads/aha/a', branch: 'aha/a', remoteUrl: identity.url };
  // Absent on the remote: kept.
  let out = await settleActorPending(wal, fx.repo);
  assert.equal(out.outcome, 'unknown');
  assert.equal(out.pending, wal);
  // Remote at an unexpected OID: kept as diverged (never silently cleared).
  run(fx.repo, 'push', '-q', 'origin', `${first}:refs/heads/aha/a`);
  out = await settleActorPending(wal, fx.repo);
  assert.equal(out.outcome, 'diverged');
  assert.equal(out.pending, wal);
  assert.ok(await reconcileActorPending(wal, fx.repo));
  // Exactly the expected OID: cleared.
  run(fx.repo, 'push', '-q', 'origin', `${second}:refs/heads/aha/a`);
  out = await settleActorPending(wal, fx.repo);
  assert.equal(out.outcome, 'completed');
  assert.equal(out.pending, null);
  // The remote was redirected since the WAL was written: ls-remote is not trusted.
  const other = join(fx.base, 'other.git');
  run(fx.repo, 'init', '--bare', '-q', '-b', 'main', other);
  run(fx.repo, 'push', '-q', other, `${second}:refs/heads/aha/a`);
  run(fx.repo, 'remote', 'set-url', 'origin', other);
  out = await settleActorPending(wal, fx.repo);
  assert.equal(out.outcome, 'unknown');
  assert.ok(out.pending);
  // A WAL without a pinned URL fails closed.
  run(fx.repo, 'remote', 'set-url', 'origin', fx.remote);
  assert.equal((await settleActorPending({ ...wal, remoteUrl: undefined }, fx.repo)).outcome, 'unknown');
});

test('push hardening: pinned push never follows tags; remote URLs lose credentials and query tokens', { timeout: 120_000 }, async (t) => {
  const fx = fixture(t);
  run(fx.repo, 'config', 'push.followTags', 'true');
  run(fx.repo, 'config', 'push.recurseSubmodules', 'on-demand');
  writeFileSync(join(fx.repo, 'x.txt'), 'x\n');
  run(fx.repo, 'add', 'x.txt');
  run(fx.repo, 'commit', '-q', '-m', 'x');
  run(fx.repo, 'tag', '-a', 'v-secret', '-m', 'annotated');
  const head = fx.head();
  const pushed = await pushPinnedCommit({ cwd: fx.repo, remote: 'origin', sourceOid: head, destinationRef: 'refs/heads/main' });
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.equal(run(fx.repo, '--git-dir', fx.remote, 'rev-parse', 'refs/heads/main'), head);
  assert.equal(tryRun(fx.repo, '--git-dir', fx.remote, 'rev-parse', '-q', '--verify', 'refs/tags/v-secret'), null, 'push.followTags is ignored');
  assert.equal(stripCredentials('https://user:pw@example.com/r.git?token=abc123'), 'https://example.com/r.git?[隐藏]');
  assert.equal(stripCredentials('https://example.com/r.git'), 'https://example.com/r.git');
  assert.ok(!stripCredentials('https://example.com/r.git?access_token=s3cr3t#frag').includes('s3cr3t'));
});

test('person settles a stuck actor WAL (reconcile keeps, discard clears) and GitCommit is unblocked; agents cannot reach it', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  h.state.actors.a = await agentFor(fx, 'a');
  const A = h.state.actors.a;
  const reviewed = fx.head(A.worktreePath);
  // A commit WAL whose branch moved somewhere unexplained (verify_failed / diverged).
  commitOn(A, 'moved.txt', 'moved\n');
  const moved = fx.head(A.worktreePath);
  h.state.pending.a = { operationId: 'op-x', kind: 'commit', expectedSourceOid: null, expectedTargetOid: null, headOid: reviewed, mergeHeadOid: null, startedAt: '', branch: 'aha/a', worktreePath: A.worktreePath, paths: ['other.txt'] };
  edit(A.worktreePath, 'next.txt', 'next\n');
  await h.refused('a', 'GitCommit', { paths: ['next.txt'], message: 'next', expectedHeadOid: moved }, 'operation_rejected', 'unknown_outcome');
  const actorPorts = {
    read: () => h.state.pending.a ?? null,
    repoRootPath: A.worktreePath,
    save: async (next) => { h.state.pending.a = next; },
  };
  const kept = await settleActorPendingByPerson(h.ports.scopeKey(), actorPorts, 'reconcile');
  assert.equal(kept.outcome, 'diverged');
  assert.ok(h.state.pending.a, 'reconcile never drops a diverged WAL');
  const held = await cleanupWorkstreamAgent({
    ws: { repos: [{ repoId: 'r1', rootPath: fx.repo, defaultBranch: 'main' }], primaryRepoId: 'r1', gitIntegration: null, gitDeliveryConfig: null },
    agent: { repoId: 'r1', worktreePath: A.worktreePath, branch: A.branch, ownsBranch: true, baseCommit: A.baseCommit, gitBaseline: null, gitPendingAction: h.state.pending.a },
    repoRootPath: fx.repo, activity: { users: false, terminals: false },
  });
  assert.equal(held.worktreeRemoved, false, 'a stuck WAL keeps the worktree');
  const discarded = await settleActorPendingByPerson(h.ports.scopeKey(), actorPorts, 'discard');
  assert.equal(discarded.outcome, 'discarded');
  assert.equal(h.state.pending.a, null);
  const committed = await h.call('a', 'GitCommit', { paths: ['next.txt'], message: 'next', expectedHeadOid: moved });
  assert.equal(committed.ok, true, JSON.stringify(committed));
  // Person-only: no plane offers a settle tool, and the engine refuses unknown tools.
  for (const names of [swarmToolsForRole('coordinator'), swarmToolsForRole('member'), workstreamToolsForRole('orchestrator'), workstreamToolsForRole('task-agent')]) {
    assert.ok(!names.some((n) => /settle|discard/i.test(n)), names.join(','));
  }
  await h.refused('orchestrator', 'SettlePendingGitAction', { agent: 'a', mode: 'discard' }, 'not_found');
});

test('isolation refusal names the driver and platform; verified isolation is keyed per platform and launch mode', { timeout: 120_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  const A = await agentFor(fx, 'a');
  h.state.actors.a = { ...A, isolation: null, driver: { cliId: 'grok', platform: 'win32', mode: 'autonomous' } };
  edit(A.worktreePath, 'a.txt', 'a\n');
  await assert.rejects(h.call('a', 'GitCommit', { paths: ['a.txt'], message: 'a', expectedHeadOid: fx.head(A.worktreePath) }), (e) => {
    assert.ok(e instanceof GitDeliveryRefusal);
    assert.equal(e.code, 'permission_denied');
    assert.match(e.message, /当前驱动 \(grok\/win32\/autonomous\) 尚未通过受管 Git 写隔离验证，仅保留 keep-changes/);
    return true;
  });
  assert.equal(driverIsolationFor('grok', 'win32', 'autonomous'), null);
  assert.equal(driverIsolationFor('codex', 'linux'), null, 'no platform-independent fallback');
});
