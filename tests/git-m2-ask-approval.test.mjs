// Git Workflow 2.0 M2 ASK approvals (ADR D7.1): a sub-agent's push from an unverified CLI, and any
// commit or push that would run repository hooks the person has not trusted, waits for the person. Real Git throughout:
// the engine with an in-memory approval queue, the plain Swarm plane, a Workstream with a nested
// Swarm sharing its queue, and the person-only strict IPC channels.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ipcMain } from 'electron';
import { GitDeliveryEngine, GitDeliveryRefusal } from '../dist-electron/agent-runtime/git-delivery-tools.js';
import { GitDeliveryApprovals, GIT_APPROVAL_ID, canonicalHash, sanitizeRemoteUrl } from '../dist-electron/agent-runtime/git-delivery-approvals.js';
import { hookTrustScope, personTrust } from '../dist-electron/shared/person-trust.js';
import { repoIdentityOf } from '../dist-electron/git/git-compare.js';
import { readGitDeliveryConfig } from '../dist-electron/agent-runtime/git-delivery-policy.js';
import { readTurnGitSnapshot, turnGitChanges } from '../dist-electron/git/worker-git.js';
import { captureWorktreeBaseline } from '../dist-electron/git/git-controlled-commit.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { RuntimeSwarms } from '../dist-electron/workstream/runtime-swarms.js';
import { makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const handlers = new Map();
ipcMain.handle = (channel, fn) => handlers.set(channel, fn);
const { registerWorkstreamIpc } = await import('../dist-electron/ipc/workstream.js');
const { registerSwarmIpc } = await import('../dist-electron/ipc/swarm.js');

const run = (cwd, ...args) => execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
const tryRun = (cwd, ...args) => { try { return run(cwd, ...args); } catch { return null; } };

const AUTO_NET = { policy: 'workspace-write', network: true, permission: { permissionMode: 'auto', readOnly: false } };
const ISOLATED = { isolatedIndex: true, sharedRefsGuarded: true, siblingWorktreesGuarded: true };
const HOOK = '#!/bin/sh\nexit 0\n';
const installHook = (repo, text = HOOK, name = 'pre-commit') => writeFileSync(join(repo, '.git', 'hooks', name), text, { mode: 0o755 });
const hookTrusts = async (repo) => personTrust.list(hookTrustScope(await repoIdentityOf(join(repo, '.git'))));
/** A commit made outside the managed tools, so a test has something to push. */
const plainCommit = (cwd, file) => { run(cwd, 'add', file); run(cwd, 'commit', '-q', '--no-verify', '-m', `plain ${file}`); };
const DRIVER = { cliId: 'codex', platform: 'win32', mode: 'autonomous' };
const DELIVER = readGitDeliveryConfig({ ceiling: 'deliver-target', allowedRemotes: ['origin'], allowedTargetBranches: ['main'], protectedBranches: ['release'] });
const SCOPE = 'workstream:ws_test';

function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'aha m2 ask '));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args) => run(repo, ...args);
  git('init', '-b', 'main');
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
  const head = (cwd = repo, ref = 'HEAD') => run(cwd, 'rev-parse', ref);
  const remoteTip = (ref) => tryRun(repo, '--git-dir', remote, 'rev-parse', '-q', '--verify', ref);
  return { base, repo, remote, git, head, remoteTip };
}

async function agentFor(fx, name, extra = {}) {
  const branch = `aha/${name}`;
  const path = join(fx.base, 'wt', name);
  fx.git('worktree', 'add', '-q', '-b', branch, path, 'main');
  const captured = await captureWorktreeBaseline({ worktreePath: path });
  assert.ok(captured.ok, captured.error);
  return {
    role: 'task-agent', label: name, agentId: `agent-${name}`, worktreePath: path, branch, ownsBranch: true,
    baseCommit: fx.head(path), baseline: captured.baseline, isolation: null, driver: DRIVER, integrationId: null, pendingAction: null,
    ...extra,
  };
}

/** Engine over in-memory host records plus a real approval queue; `notices` is what the agent is told. */
function host(fx, { config = DELIVER, goal = 'deliver-target', parent = AUTO_NET } = {}) {
  const state = { config, goal, parent, readOnly: false, actors: {}, as: 'a', pending: {} };
  const center = new GitDeliveryApprovals();
  const notices = [];
  const ports = {
    scope: () => ({
      readOnly: state.readOnly, repoRootPath: fx.repo, config: state.config, goal: state.goal, parentCeiling: state.parent,
      deliveryTarget: 'main', integration: state.integration ?? null,
    }),
    actor: () => ({ ...state.actors[state.as], pendingAction: state.pending[state.as] ?? null }),
    resolveSource: () => null,
    saveIntegration: async (next) => { state.integration = structuredClone(next); },
    saveActorPending: async (next) => { state.pending[state.as] = next ? structuredClone(next) : null; },
    assertWriter: () => true,
    scopeKey: () => `test:${fx.repo}`,
    integrationWritersLive: () => false,
    isWorktreeBusy: async () => false,
    approvals: {
      trusted: () => center.isTrusted(SCOPE),
      request: (input) => center.request(SCOPE, {
        view: { ...input.view, plane: 'workstream', swarmId: null }, execute: input.execute, remember: input.remember, notify: (text) => notices.push(text),
      }),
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
  return { state, center, notices, engine, call, refused };
}

const write = (dir, file, content) => writeFileSync(join(dir, file), content);
const commitArgs = (fx, actor, file, message = `feat: ${file}`) => ({ paths: [file], message, expectedHeadOid: fx.head(actor.worktreePath) });

// ---------------------------------------------------------------- engine

test('non-isolation denials refuse immediately and never create an approval', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  const A = await agentFor(fx, 'a');
  h.state.actors.a = A;
  write(A.worktreePath, 'a.txt', 'a\n');
  const none = (label) => assert.equal(h.center.list(SCOPE).length, 0, `${label}: no approval was created`);

  // Legacy keep-changes (no persisted config).
  h.state.config = null;
  await h.refused('a', 'GitCommit', commitArgs(fx, A, 'a.txt'), 'permission_denied');
  none('legacy');
  // keep-changes ceiling, and a person goal of keep-changes.
  h.state.config = readGitDeliveryConfig({ ceiling: 'keep-changes' });
  await h.refused('a', 'GitCommit', commitArgs(fx, A, 'a.txt'), 'permission_denied');
  none('keep-changes ceiling');
  h.state.config = DELIVER;
  h.state.goal = 'keep-changes';
  await h.refused('a', 'GitCommit', commitArgs(fx, A, 'a.txt'), 'permission_denied');
  none('keep-changes goal');
  h.state.goal = 'deliver-target';
  // Repository outside the allowed list.
  h.state.config = readGitDeliveryConfig({ ceiling: 'deliver-target', allowedRepos: ['some/other-repo'], allowedRemotes: ['origin'] });
  await h.refused('a', 'GitCommit', commitArgs(fx, A, 'a.txt'), 'permission_denied');
  none('repository');
  h.state.config = DELIVER;
  // Read-only parent session and read-only snapshot.
  h.state.parent = { ...AUTO_NET, permission: { permissionMode: 'auto', readOnly: true } };
  await h.refused('a', 'GitCommit', commitArgs(fx, A, 'a.txt'), 'permission_denied');
  none('read-only parent');
  h.state.parent = AUTO_NET;
  h.state.readOnly = true;
  await h.refused('a', 'GitCommit', commitArgs(fx, A, 'a.txt'), 'state_read_only');
  none('read-only snapshot');
  h.state.readOnly = false;
  // Temporary integration agents (role) never commit or push.
  h.state.actors.int = { ...A, agentId: 'agent-int', label: 'int', integrationId: 'int-1' };
  await h.refused('int', 'GitCommit', commitArgs(fx, A, 'a.txt'), 'permission_denied');
  none('integration agent');

  // A commit on the agent's own branch needs no verified isolation and, without hooks, no prompt.
  const committed = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  assert.equal(committed.ok, true, JSON.stringify(committed));
  assert.equal(committed.approvedBy, undefined, 'zero prompts');
  const tip = fx.head(A.worktreePath);
  // Default branch, protected branch and a non-allowed remote are destination guards, not isolation.
  await h.refused('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'main' }, 'operation_rejected');
  await h.refused('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'release' }, 'operation_rejected');
  await h.refused('a', 'GitPush', { sourceOid: tip, remote: 'upstream', targetRef: 'aha/a' }, 'operation_rejected');
  none('push guards');
  // Offline parent: no push at all; local-commit ceiling: no push.
  h.state.parent = { ...AUTO_NET, network: false };
  await h.refused('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/a' }, 'permission_denied');
  h.state.parent = AUTO_NET;
  h.state.config = readGitDeliveryConfig({ ceiling: 'local-commit' });
  await h.refused('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/a' }, 'permission_denied');
  none('network / ceiling');
  assert.equal(fx.remoteTip('refs/heads/aha/a'), null);
});

test('approval_required is immediate and exact; duplicates dedupe; allow-once commits and wakes the agent', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  installHook(fx.repo);
  const h = host(fx);
  const A = await agentFor(fx, 'a');
  h.state.actors.a = A;
  write(A.worktreePath, 'a.txt', 'a\n');
  write(A.worktreePath, 'scratch.txt', 'never committed\n');
  const before = fx.head(A.worktreePath);

  const asked = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt', 'feat: add a'));
  assert.equal(asked.ok, false);
  assert.equal(asked.code, 'approval_required');
  assert.match(asked.approvalId, GIT_APPROVAL_ID);
  assert.equal(asked.deduped, false);
  assert.match(asked.message, /需要人批准/);
  assert.equal(fx.head(A.worktreePath), before, 'nothing ran while waiting');
  assert.equal(h.state.pending.a ?? null, null, 'no write-ahead record before approval');

  const snap = h.center.snapshot(SCOPE);
  assert.equal(snap.sessionTrusted, false);
  assert.equal(snap.approvals.length, 1);
  const view = snap.approvals[0];
  assert.equal(view.id, asked.approvalId);
  assert.equal(view.tool, 'GitCommit');
  assert.equal(view.actorId, 'agent-a');
  assert.equal(view.branch, 'aha/a');
  assert.equal(view.headOid, before);
  assert.deepEqual(view.paths, ['a.txt']);
  assert.equal(view.message, 'feat: add a');
  assert.equal(view.requiredLevel, 'local-commit');
  assert.equal(view.cause, 'hooks');
  assert.deepEqual(view.hooks, ['pre-commit']);
  assert.deepEqual(view.driver, DRIVER);
  assert.match(view.payloadHash, /^[a-f0-9]{64}$/);

  // The same call again is the same request; a different payload is a new one.
  const again = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt', 'feat: add a'));
  assert.equal(again.approvalId, asked.approvalId);
  assert.equal(again.deduped, true);
  assert.equal(h.center.list(SCOPE).length, 1);
  const other = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt', 'feat: other message'));
  assert.notEqual(other.approvalId, asked.approvalId);
  assert.equal(h.center.list(SCOPE).length, 2);

  // An invalid request fails now (dry run), without waiting for the person.
  const bad = await h.call('a', 'GitCommit', commitArgs(fx, A, 'missing.txt'));
  assert.notEqual(bad.code, 'approval_required');
  assert.equal(h.center.list(SCOPE).length, 2);

  const outcome = await h.center.respond(SCOPE, asked.approvalId, 'allow-once');
  assert.equal(outcome.decision, 'allow-once');
  assert.equal(outcome.result.ok, true, JSON.stringify(outcome.result));
  assert.equal(outcome.result.approvedBy, 'person');
  const oid = fx.head(A.worktreePath);
  assert.equal(outcome.result.commitOid, oid);
  assert.equal(run(A.worktreePath, 'log', '-1', '--format=%s'), 'feat: add a');
  assert.deepEqual(run(A.worktreePath, 'show', '--name-only', '--format=', 'HEAD').split('\n'), ['a.txt']);
  assert.match(run(A.worktreePath, 'status', '--porcelain'), /scratch\.txt/, 'only the approved path was committed');
  assert.equal(h.notices.length, 1);
  assert.match(h.notices[0], /\[git approval\] 人批准了你的 GitCommit/);
  assert.ok(h.notices[0].includes(oid), 'the agent is told the commit OID');
  assert.equal(h.center.isTrusted(SCOPE), false, 'allow-once never trusts the session');
  assert.deepEqual(await hookTrusts(fx.repo), [], 'nor the hooks');
  // A second click finds nothing.
  assert.equal(await h.center.respond(SCOPE, asked.approvalId, 'allow-once'), null);
  // The other request was bound to the old HEAD: approving it now refuses safely.
  const stale = await h.center.respond(SCOPE, other.approvalId, 'allow-once');
  assert.equal(stale.result.ok, false);
  assert.equal(stale.result.code, 'head_mismatch');
  assert.equal(fx.head(A.worktreePath), oid);
  assert.match(h.notices[1], /执行时被安全拒绝（head_mismatch）/);
});

test('TOCTOU: an edited file or an advanced HEAD refuses the approved commit; a moved tip refuses the push', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  installHook(fx.repo);
  const h = host(fx);
  const A = await agentFor(fx, 'a');
  h.state.actors.a = A;

  write(A.worktreePath, 'a.txt', 'reviewed\n');
  const asked = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  write(A.worktreePath, 'a.txt', 'swapped after review\n');
  const edited = await h.center.respond(SCOPE, asked.approvalId, 'allow-once');
  assert.equal(edited.result.ok, false);
  assert.equal(edited.result.code, 'content_changed');
  assert.deepEqual(edited.result.paths, ['a.txt']);
  assert.equal(fx.head(A.worktreePath), A.baseCommit, 'nothing committed');

  const second = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  run(A.worktreePath, 'commit', '-q', '--allow-empty', '-m', 'someone else moved HEAD');
  const advanced = await h.center.respond(SCOPE, second.approvalId, 'allow-once');
  assert.equal(advanced.result.ok, false);
  assert.equal(advanced.result.code, 'head_mismatch');
  assert.equal(run(A.worktreePath, 'log', '-1', '--format=%s'), 'someone else moved HEAD');

  // A hook swapped after the person looked never runs.
  const third = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  installHook(fx.repo, '#!/bin/sh\ntouch hook-ran\n');
  const swappedHook = await h.center.respond(SCOPE, third.approvalId, 'allow-session');
  assert.equal(swappedHook.result.ok, false, JSON.stringify(swappedHook.result));
  assert.equal(tryRun(A.worktreePath, 'ls-files', '--others', 'hook-ran'), '', 'the new hook did not run');
  assert.equal((await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'))).code, 'approval_required', 'the trusted hook was the old one');
  h.center.clear(SCOPE);

  // Push: approved for one tip, executed only for that tip.
  plainCommit(A.worktreePath, 'a.txt');
  const tip = fx.head(A.worktreePath);
  const push = await h.call('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/a' });
  assert.equal(push.code, 'approval_required');
  const view = h.center.list(SCOPE)[0];
  assert.equal(view.tool, 'GitPush');
  assert.equal(view.sourceOid, tip);
  assert.equal(view.remote, 'origin');
  assert.equal(view.targetRef, 'refs/heads/aha/a');
  assert.equal(view.requiredLevel, 'push-branch');
  assert.ok(view.remoteUrl && !/@/.test(view.remoteUrl), 'the pinned URL carries no credentials');
  assert.equal(view.cause, 'push');
  write(A.worktreePath, 'b.txt', 'b\n');
  plainCommit(A.worktreePath, 'b.txt');
  const moved = await h.center.respond(SCOPE, push.approvalId, 'allow-once');
  assert.equal(moved.result.ok, false);
  assert.equal(moved.result.code, 'stale_oid');
  assert.equal(fx.remoteTip('refs/heads/aha/a'), null, 'nothing pushed');

  // A fresh request for the current tip pushes exactly that commit.
  const now = fx.head(A.worktreePath);
  const fresh = await h.call('a', 'GitPush', { sourceOid: now, remote: 'origin', targetRef: 'aha/a' });
  const pushed = await h.center.respond(SCOPE, fresh.approvalId, 'allow-once');
  assert.equal(pushed.result.ok, true, JSON.stringify(pushed.result));
  assert.equal(pushed.result.approvedBy, 'person');
  assert.equal(fx.remoteTip('refs/heads/aha/a'), now);
  assert.match(h.notices.at(-1), /已推送/);
});

test('session trust given on a push never stores the trust of its hooks; those get their own question', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  const A = await agentFor(fx, 'a');
  h.state.actors.a = A;
  installHook(fx.repo, HOOK, 'pre-push');
  write(A.worktreePath, 'a.txt', 'a\n');
  plainCommit(A.worktreePath, 'a.txt');
  const push = () => h.call('a', 'GitPush', { sourceOid: fx.head(A.worktreePath), remote: 'origin', targetRef: 'aha/a' });
  const asked = await push();
  const view = h.center.list(SCOPE)[0];
  assert.deepEqual([view.cause, view.hooks], ['push', ['pre-push']]);
  assert.equal((await h.center.respond(SCOPE, asked.approvalId, 'allow-session')).result.ok, true);
  assert.equal(h.center.isTrusted(SCOPE), true);
  assert.deepEqual(await hookTrusts(fx.repo), [], 'the button only promised this session');

  write(A.worktreePath, 'b.txt', 'b\n');
  plainCommit(A.worktreePath, 'b.txt');
  const hooks = await push();
  assert.equal(h.center.list(SCOPE)[0].cause, 'hooks');
  assert.equal((await h.center.respond(SCOPE, hooks.approvalId, 'allow-session')).result.ok, true);
  assert.equal((await hookTrusts(fx.repo)).length, 1);
  write(A.worktreePath, 'c.txt', 'c\n');
  plainCommit(A.worktreePath, 'c.txt');
  assert.equal((await push()).ok, true, 'both answered: no further question');
});

test('allow-session skips push prompts but keeps every guard; revoke and deny; ceiling prune', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  const A = await agentFor(fx, 'a');
  h.state.actors.a = A;
  const pushArgs = () => ({ sourceOid: fx.head(A.worktreePath), remote: 'origin', targetRef: 'aha/a' });

  write(A.worktreePath, 'a.txt', 'a\n');
  assert.equal((await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'))).ok, true);
  const asked = await h.call('a', 'GitPush', pushArgs());
  const trusted = await h.center.respond(SCOPE, asked.approvalId, 'allow-session');
  assert.equal(trusted.result.ok, true);
  assert.equal(h.center.isTrusted(SCOPE), true);
  assert.equal(typeof h.center.snapshot(SCOPE).sessionTrustedAt, 'number');
  assert.match(h.notices[0], /信任本次会话/);

  // Trusted: pushes run at once, tagged as session trust.
  write(A.worktreePath, 'b.txt', 'b\n');
  assert.equal((await h.call('a', 'GitCommit', commitArgs(fx, A, 'b.txt'))).ok, true);
  const tip = fx.head(A.worktreePath);
  const pushed = await h.call('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/a' });
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.equal(pushed.approvedBy, 'session-trust');
  assert.equal(fx.remoteTip('refs/heads/aha/a'), tip);
  // ...but trust never opens a guard.
  await h.refused('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'main' }, 'operation_rejected');
  await h.refused('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'release' }, 'operation_rejected');
  h.state.config = readGitDeliveryConfig({ ceiling: 'local-commit' });
  await h.refused('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/a' }, 'permission_denied');
  h.state.config = DELIVER;
  h.state.readOnly = true;
  write(A.worktreePath, 'c.txt', 'c\n');
  await h.refused('a', 'GitCommit', commitArgs(fx, A, 'c.txt'), 'state_read_only');
  h.state.readOnly = false;
  assert.equal(h.center.list(SCOPE).length, 0);

  // Revoked: back to asking.
  assert.equal(h.center.revokeTrust(SCOPE), true);
  assert.equal(h.center.revokeTrust(SCOPE), false);
  installHook(fx.repo);
  const askedAgain = await h.call('a', 'GitCommit', commitArgs(fx, A, 'c.txt'));
  assert.equal(askedAgain.code, 'approval_required');

  // Deny: the request is gone, nothing committed, the agent is told.
  const head = fx.head(A.worktreePath);
  const denied = await h.center.respond(SCOPE, askedAgain.approvalId, 'deny');
  assert.equal(denied.result, null);
  assert.equal(fx.head(A.worktreePath), head);
  assert.match(h.notices.at(-1), /人拒绝了你的 GitCommit/);
  assert.equal(h.center.list(SCOPE).length, 0);

  // Lowering the ceiling to local-commit withdraws pending pushes only.
  const commitReq = await h.call('a', 'GitCommit', commitArgs(fx, A, 'c.txt'));
  const pushReq = await h.call('a', 'GitPush', { sourceOid: head, remote: 'origin', targetRef: 'aha/a' });
  assert.equal(pushReq.code, 'approval_required');
  assert.equal(h.center.pruneAbove(SCOPE, 'local-commit', '人降低了交付级别'), 1);
  assert.deepEqual(h.center.list(SCOPE).map((v) => v.id), [commitReq.approvalId]);
  assert.match(h.notices.at(-1), /已撤回：人降低了交付级别/);
  h.center.clear(SCOPE);
  assert.deepEqual(h.center.snapshot(SCOPE), { approvals: [], sessionTrusted: false, sessionTrustedAt: null });

  // Verified isolation, or the person's standing permission, pushes without a prompt; the guards stay.
  for (const [actor, config] of [[{ ...A, isolation: ISOLATED }, DELIVER], [A, { ...DELIVER, pushApproval: 'never' }]]) {
    h.state.actors.a = actor;
    h.state.config = config;
    write(A.worktreePath, 'd.txt', `${config.pushApproval}\n`);
    plainCommit(A.worktreePath, 'd.txt');
    const open = await h.call('a', 'GitPush', pushArgs());
    assert.equal(open.ok, true, JSON.stringify(open));
    assert.equal(open.approvedBy, undefined);
    await h.refused('a', 'GitPush', { ...pushArgs(), targetRef: 'main' }, 'operation_rejected');
    await h.refused('a', 'GitPush', { ...pushArgs(), remote: 'upstream' }, 'operation_rejected');
  }
  // A pre-push hook is asked about even then.
  installHook(fx.repo, HOOK, 'pre-push');
  write(A.worktreePath, 'd.txt', 'hooked\n');
  plainCommit(A.worktreePath, 'd.txt');
  const hooked = await h.call('a', 'GitPush', pushArgs());
  assert.equal(hooked.code, 'approval_required');
  assert.equal(h.center.list(SCOPE)[0].cause, 'hooks');
});

test('pushApproval: always asks for a coordinator push too, never pushes unasked but unlocks no other target; host commits are not audit alarms', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const config = (pushApproval) => readGitDeliveryConfig({ ceiling: 'push-branch', allowedRemotes: ['origin'], pushApproval });
  const h = host(fx, { config: config('always'), goal: 'push-branch' });
  const A = await agentFor(fx, 'a');
  h.state.actors.a = A;
  const turnStart = await readTurnGitSnapshot(A.worktreePath);
  write(A.worktreePath, 'a.txt', 'a\n');
  const committed = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  assert.equal(committed.ok, true, 'a commit on the own branch never asks');
  assert.deepEqual(await turnGitChanges(A.worktreePath, turnStart), []);
  const push = () => ({ sourceOid: fx.head(A.worktreePath), remote: 'origin', targetRef: 'aha/a' });
  h.state.actors.o = { ...A, role: 'orchestrator', label: 'orchestrator', agentId: 'orchestrator', worktreePath: null, branch: null };
  const prepared = await h.call('o', 'GitMerge', { action: 'prepare' });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const integration = h.state.integration;
  const integrationPush = { sourceOid: integration.headOid, remote: 'origin', targetRef: integration.integrationBranch };
  const asked = await h.call('o', 'GitPush', integrationPush);
  assert.equal(asked.code, 'approval_required', JSON.stringify(asked));
  assert.equal(h.center.list(SCOPE)[0].cause, 'push');
  await h.center.respond(SCOPE, asked.approvalId, 'deny');
  assert.equal(fx.remoteTip(`refs/heads/${integration.integrationBranch}`), null);

  h.state.config = config('never');
  assert.equal((await h.call('o', 'GitPush', integrationPush)).ok, true);
  const pushed = await h.call('a', 'GitPush', push());
  assert.equal(pushed.ok, true, JSON.stringify(pushed));
  assert.equal(fx.remoteTip('refs/heads/aha/a'), fx.head(A.worktreePath));
  await assert.rejects(h.call('a', 'GitPush', { ...push(), targetRef: 'main' }), GitDeliveryRefusal);
  await assert.rejects(h.call('a', 'GitPush', { ...push(), remote: 'elsewhere' }), GitDeliveryRefusal);
  assert.equal(h.center.list(SCOPE).length, 0);

  const later = await readTurnGitSnapshot(A.worktreePath);
  write(A.worktreePath, 'b.txt', 'b\n');
  plainCommit(A.worktreePath, 'b.txt');
  assert.equal((await turnGitChanges(A.worktreePath, later)).length, 1, 'a commit made behind the host is still reported');
});

test('trusted hooks are remembered per repository until any hook file changes, also when the hook refuses the commit', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const h = host(fx);
  const A = await agentFor(fx, 'a');
  h.state.actors.a = A;
  installHook(fx.repo, '#!/bin/sh\ntest ! -f refuse\n');
  write(A.worktreePath, 'refuse', '');
  write(A.worktreePath, 'a.txt', 'a\n');
  const asked = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  const answer = await h.center.respond(SCOPE, asked.approvalId, 'allow-session');
  assert.equal(answer.result.code, 'hook_failed', JSON.stringify(answer.result));
  assert.equal(h.center.isTrusted(SCOPE), false, 'trusting hooks never trusts pushes');
  assert.equal((await hookTrusts(fx.repo)).length, 1);

  rmSync(join(A.worktreePath, 'refuse'));
  run(A.worktreePath, 'reset', '-q');
  assert.equal((await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'))).ok, true, 'no second question');

  // Husky layout: Git runs stubs in `.husky/_`, the real hook sits one level up.
  mkdirSync(join(A.worktreePath, '.husky', '_'), { recursive: true });
  writeFileSync(join(A.worktreePath, '.husky', '_', 'pre-commit'), '#!/bin/sh\nsh .husky/pre-commit\n', { mode: 0o755 });
  write(A.worktreePath, '.husky/pre-commit', 'exit 0\n');
  run(A.worktreePath, 'config', 'core.hooksPath', '.husky/_');
  write(A.worktreePath, 'b.txt', 'b\n');
  const husky = await h.call('a', 'GitCommit', commitArgs(fx, A, 'b.txt'));
  assert.equal(husky.code, 'approval_required');
  assert.equal((await h.center.respond(SCOPE, husky.approvalId, 'allow-session')).result.ok, true);
  write(A.worktreePath, '.husky/pre-commit', 'touch ran-changed-hook\n');
  write(A.worktreePath, 'c.txt', 'c\n');
  assert.equal((await h.call('a', 'GitCommit', commitArgs(fx, A, 'c.txt'))).code, 'approval_required', 'an edited hook is asked about again');
});

test('hard cases: drifted allow-session never trusts; staging, remote swap, mode / symlink changes refuse; concurrent answers run once', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  installHook(fx.repo);
  const h = host(fx);
  const A = await agentFor(fx, 'a');
  h.state.actors.a = A;
  const refusedNow = async (approvalId, label) => {
    const before = fx.head(A.worktreePath);
    const outcome = await h.center.respond(SCOPE, approvalId, 'allow-once');
    assert.equal(outcome.result.ok, false, `${label}: ${JSON.stringify(outcome.result)}`);
    assert.equal(fx.head(A.worktreePath), before, `${label}: nothing committed`);
    return outcome.result;
  };

  // (a) allow-session on a drifted request fails and leaves the session untrusted.
  write(A.worktreePath, 'a.txt', 'reviewed\n');
  const drifted = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  write(A.worktreePath, 'a.txt', 'swapped\n');
  const session = await h.center.respond(SCOPE, drifted.approvalId, 'allow-session');
  await personTrust.clear(hookTrustScope(await repoIdentityOf(join(fx.repo, '.git'))));
  assert.equal(session.result.ok, false);
  assert.equal(session.result.code, 'content_changed');
  assert.equal(h.center.isTrusted(SCOPE), false, 'a refused allow-session grants no trust');
  assert.equal(h.center.snapshot(SCOPE).sessionTrustedAt, null);
  // ...and trust is not granted when it is revoked while the approved operation runs.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = h.center.request(SCOPE, {
    view: { tool: 'GitCommit', actorId: 'x', actorLabel: 'x', role: 'task-agent', plane: 'workstream', swarmId: null, worktreePath: null, branch: null, headOid: null, paths: [], message: null, sourceOid: null, remote: null, remoteUrl: null, targetRef: null, payloadHash: 'slow', requiredLevel: 'local-commit', driver: null, cause: 'push', hooks: [], reason: '' },
    execute: async () => { await gate; return { ok: true }; }, notify: () => {},
  });
  const running = h.center.respond(SCOPE, slow.approvalId, 'allow-session');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.center.isTrusted(SCOPE), false, 'no trust while the operation is still running');
  h.center.revokeTrust(SCOPE);
  release();
  assert.equal((await running).result.ok, true);
  assert.equal(h.center.isTrusted(SCOPE), false, 'a revoke during execution wins');

  // (b) staging the approved path, or an unrelated path, after the request refuses.
  write(A.worktreePath, 'a.txt', 'reviewed\n');
  const staged = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  run(A.worktreePath, 'add', 'a.txt');
  await refusedNow(staged.approvalId, 'pre-staged approved path');
  run(A.worktreePath, 'reset', '-q');
  const unrelated = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  write(A.worktreePath, 'z.txt', 'not reviewed\n');
  run(A.worktreePath, 'add', 'z.txt');
  await refusedNow(unrelated.approvalId, 'unrelated staged path');
  run(A.worktreePath, 'reset', '-q');
  rmSync(join(A.worktreePath, 'z.txt'));

  // (d) two concurrent answers: one runs, the other finds nothing.
  const base = fx.head(A.worktreePath);
  const twice = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  const answers = await Promise.all([h.center.respond(SCOPE, twice.approvalId, 'allow-once'), h.center.respond(SCOPE, twice.approvalId, 'allow-once')]);
  assert.equal(answers.filter(Boolean).length, 1, 'exactly one answer is accepted');
  assert.equal(answers.find(Boolean).result.ok, true, JSON.stringify(answers.find(Boolean).result));
  assert.equal(run(A.worktreePath, 'rev-list', '--count', `${base}..HEAD`), '1', 'committed exactly once');

  // (e) a mode change of an approved path refuses.
  write(A.worktreePath, 'a.txt', 'edited again\n');
  const mode = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  run(A.worktreePath, 'update-index', '--chmod=+x', 'a.txt');
  await refusedNow(mode.approvalId, 'mode change');
  run(A.worktreePath, 'update-index', '--chmod=-x', 'a.txt');
  // ...and so does replacing it with a symlink (where the OS lets us create one).
  write(A.worktreePath, 'target.txt', 'edited again\n');
  const link = await h.call('a', 'GitCommit', commitArgs(fx, A, 'a.txt'));
  rmSync(join(A.worktreePath, 'a.txt'));
  let linked = true;
  try {
    symlinkSync('target.txt', join(A.worktreePath, 'a.txt'));
  } catch (error) {
    linked = false;
    t.diagnostic(`symlink not permitted here (${error.code}); using a staged symlink entry instead`);
  }
  if (!linked) {
    // Without symlink rights, stage a symlink entry for the path instead: the same kind change, seen in the index.
    write(A.worktreePath, 'a.txt', 'edited again\n');
    const blob = run(A.worktreePath, 'hash-object', '-w', '--stdin', '--path', 'target.txt');
    run(A.worktreePath, 'update-index', '--cacheinfo', `120000,${blob},a.txt`);
  }
  await refusedNow(link.approvalId, linked ? 'symlink swap' : 'staged symlink entry');
  if (!linked) run(A.worktreePath, 'reset', '-q', '--', 'a.txt');

  // (c) swapping the remote URL between request and approval refuses the push.
  rmSync(join(A.worktreePath, 'a.txt'), { force: true });
  write(A.worktreePath, 'a.txt', 'edited again\n');
  h.center.clear(SCOPE);
  plainCommit(A.worktreePath, 'a.txt');
  const tip = fx.head(A.worktreePath);
  const push = await h.call('a', 'GitPush', { sourceOid: tip, remote: 'origin', targetRef: 'aha/a' });
  assert.equal(push.code, 'approval_required');
  const other = join(fx.base, 'other.git');
  run(fx.base, 'init', '--bare', '-q', '-b', 'main', other);
  fx.git('remote', 'set-url', 'origin', other);
  const swapped = await h.center.respond(SCOPE, push.approvalId, 'allow-once');
  assert.equal(swapped.result.ok, false, JSON.stringify(swapped.result));
  assert.equal(swapped.result.code, 'remote_changed');
  assert.equal(fx.remoteTip('refs/heads/aha/a'), null, 'nothing pushed to the approved remote');
  assert.equal(tryRun(fx.base, '--git-dir', other, 'rev-parse', '-q', '--verify', 'refs/heads/aha/a'), null, 'nothing pushed to the swapped remote');
});
test('approval helpers: canonical hashing and URL sanitizing', () => {
  assert.equal(canonicalHash({ b: 1, a: [1, { d: 2, c: 3 }] }), canonicalHash({ a: [1, { c: 3, d: 2 }], b: 1 }));
  assert.notEqual(canonicalHash({ a: 1 }), canonicalHash({ a: 2 }));
  assert.equal(sanitizeRemoteUrl('https://user:secret@example.com/r.git'), 'https://example.com/r.git');
  assert.equal(sanitizeRemoteUrl(null), null);
});

// ---------------------------------------------------------------- plain Swarm plane

const MCP = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

function swarmMcp(credentials) {
  const child = spawn(process.execPath, [MCP], {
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

/** A scripted Swarm member: each turn runs `behavior` with its own Swarm MCP token. */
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
        finalText = (await this.behavior({ prompt, turn, cwd: this.spec.cwd, call: (n, a) => this.mcp.call(n, a).catch((e) => e.payload ?? { error: String(e) }) })) ?? '';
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

test('plain Swarm plane: a member asks, the person allows for the session, trust ends on revoke, demotion and takeover', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  installHook(fx.repo);
  const store = new SwarmStore();
  store.load();
  const log = { prompts: [], results: [] };
  let http;
  const service = new SwarmService({
    store,
    launchDriver: (spec) => new ScriptedMember(spec, async ({ cwd, call, turn, prompt }) => {
      log.prompts.push(prompt);
      if (turn === 1) {
        writeFileSync(join(cwd, 'm.txt'), 'from member\n');
        log.results.push(await call('GitCommit', { paths: ['m.txt'], message: 'feat: member', expectedHeadOid: run(cwd, 'rev-parse', 'HEAD') }));
        return 'asked';
      }
      if (turn === 2) {
        const branch = run(cwd, 'symbolic-ref', '--short', 'HEAD');
        log.results.push(await call('GitPush', { sourceOid: run(cwd, 'rev-parse', 'HEAD'), remote: 'origin', targetRef: branch }));
        return 'pushed';
      }
      return 'idle';
    }),
    endpointUrl: () => http.url,
    availableClis: () => ['codex', 'claude'],
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => {
    await service.dispose();
    await http.close();
    store.close();
  });

  const swarm = await service.createSwarm({ title: 'ask', objective: 'ask', repoPath: fx.repo, memberCeiling: AUTO_NET });
  await service.updateGitDelivery(swarm.id, { config: { ceiling: 'push-branch', allowedRemotes: ['origin'] }, goal: 'push-branch' });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const m = await service.addMember(coordinator, { name: 'm', cli: 'codex', brief: 'edit' });
  await waitFor(() => log.results.length === 1 && !service.isMemberBusy(store.getMember(m.id)), { label: 'member asked' });
  assert.equal(log.results[0].code, 'approval_required', JSON.stringify(log.results[0]));
  const snap = service.gitDeliverySnapshot(swarm.id);
  assert.equal(snap.approvals.length, 1);
  assert.equal(snap.approvals[0].plane, 'swarm');
  assert.equal(snap.approvals[0].swarmId, swarm.id);
  assert.equal(snap.approvals[0].actorId, m.id);
  assert.equal(snap.sessionTrusted, false);
  const base = fx.head(m.worktreePath);

  // Trusted hooks: the commit runs now and the member is woken with the result. Its push asks on its own.
  const outcome = await service.respondGitApproval(swarm.id, snap.approvals[0].id, 'allow-session');
  assert.equal(outcome.result.ok, true, JSON.stringify(outcome.result));
  const oid = fx.head(m.worktreePath);
  assert.notEqual(oid, base);
  assert.ok(store.listPosts(swarm.id).some((p) => p.from === 'host' && p.text.startsWith('@m [git approval]') && p.text.includes(oid)));
  await waitFor(() => log.results.length === 2 && !service.isMemberBusy(store.getMember(m.id)), { label: 'member pushed' });
  assert.ok(log.prompts[1].includes('[git approval]'), 'the wake carries the notice');
  assert.equal(log.results[1].code, 'approval_required', JSON.stringify(log.results[1]));
  assert.equal(service.gitDeliverySnapshot(swarm.id).sessionTrusted, false);
  const push = await service.respondGitApproval(swarm.id, service.gitDeliverySnapshot(swarm.id).approvals[0].id, 'allow-session');
  assert.equal(push.result.ok, true, JSON.stringify(push.result));
  assert.equal(fx.remoteTip(`refs/heads/${m.branch}`), oid);
  assert.equal(service.gitDeliverySnapshot(swarm.id).sessionTrusted, true);

  // Manual revoke.
  assert.deepEqual(service.revokeGitSessionTrust(swarm.id), { revoked: true });
  assert.equal(service.gitDeliverySnapshot(swarm.id).sessionTrusted, false);

  // Demotion ends trust; takeover ends trust even when there is no integration to take over.
  const approvals = service.git.approvalsFor(swarm.id);
  const scope = service.git.scopeKey(swarm.id);
  approvals.request(scope, { view: { tool: 'GitCommit', actorId: m.id, actorLabel: 'm', role: 'swarm-member', plane: 'swarm', swarmId: swarm.id, worktreePath: null, branch: null, headOid: null, paths: [], message: null, sourceOid: null, remote: null, remoteUrl: null, targetRef: null, payloadHash: 'x', requiredLevel: 'local-commit', driver: null, cause: 'push', hooks: [], reason: '' }, execute: async () => ({ ok: true }), notify: () => {} });
  await service.respondGitApproval(swarm.id, approvals.list(scope)[0].id, 'allow-session');
  assert.equal(service.gitDeliverySnapshot(swarm.id).sessionTrusted, true);
  await service.updateGitDelivery(swarm.id, { config: { ceiling: 'local-commit' } });
  assert.equal(service.gitDeliverySnapshot(swarm.id).sessionTrusted, false, 'a lowered ceiling ends trust');
  approvals.request(scope, { view: { tool: 'GitCommit', actorId: m.id, actorLabel: 'm', role: 'swarm-member', plane: 'swarm', swarmId: swarm.id, worktreePath: null, branch: null, headOid: null, paths: [], message: null, sourceOid: null, remote: null, remoteUrl: null, targetRef: null, payloadHash: 'y', requiredLevel: 'local-commit', driver: null, cause: 'push', hooks: [], reason: '' }, execute: async () => ({ ok: true }), notify: () => {} });
  await service.respondGitApproval(swarm.id, approvals.list(scope)[0].id, 'allow-session');
  await assert.rejects(service.takeoverIntegration(swarm.id), /没有进行中的整合/);
  assert.equal(service.gitDeliverySnapshot(swarm.id).sessionTrusted, false, 'takeover ends trust');
  await assert.rejects(service.respondGitApproval(swarm.id, 'gap_0000000000000000', 'deny'), /没有编号为/);
});

// ---------------------------------------------------------------- Workstream + nested Swarm

test('Workstream: a task-agent and a nested Swarm member ask the same person queue; demotion prunes pushes; archive clears', { timeout: 300_000 }, async (t) => {
  const root = tmpDir(t, 'aha-m2-ask-ws-');
  const repo = makeRepo(root, { 'README.md': '# app\n' });
  const remote = join(root, 'remote.git');
  run(root, 'init', '--bare', '-q', '-b', 'main', remote);
  run(repo, 'remote', 'add', 'origin', remote);
  run(repo, 'push', '-q', '-u', 'origin', 'main');
  run(repo, 'remote', 'set-head', 'origin', 'main');
  installHook(repo);

  const results = { dev: [], sm: [] };
  const rt = await makeRuntime(t, {
    root,
    repo,
    autonomy: { memberCeiling: AUTO_NET },
    behaviors: {
      dev: async ({ cwd, call, driver }) => {
        const turn = driver.turns;
        if (turn === 1) {
          writeFileSync(join(cwd, 'a.txt'), 'a\n');
          results.dev.push(await call('GitCommit', { paths: ['a.txt'], message: 'feat: a', expectedHeadOid: run(cwd, 'rev-parse', 'HEAD') }).catch((e) => e.payload ?? { error: String(e) }));
        } else if (turn === 2) {
          const branch = run(cwd, 'symbolic-ref', '--short', 'HEAD');
          results.dev.push(await call('GitPush', { sourceOid: run(cwd, 'rev-parse', 'HEAD'), remote: 'origin', targetRef: branch }).catch((e) => e.payload ?? { error: String(e) }));
          writeFileSync(join(cwd, 'b.txt'), 'b\n');
          results.dev.push(await call('GitCommit', { paths: ['b.txt'], message: 'feat: b', expectedHeadOid: run(cwd, 'rev-parse', 'HEAD') }).catch((e) => e.payload ?? { error: String(e) }));
        }
        return `turn ${turn}`;
      },
    },
  });
  const { service, store, ws, drivers } = rt;
  await service.updateGitDelivery(ws.id, { config: { ceiling: 'push-branch', allowedRemotes: ['origin'] }, goal: 'push-branch' });

  const swarmStore = new RuntimeSwarms({
    store,
    ownerFor: (session) => store.listWorkstreams().find((item) => item.swarmSessionIds.includes(session.id))?.id ?? ws.id,
    taskForSwarm: (wsId, swarmId) => service.tasks.listTasks(wsId).find((task) => task.swarmSessionId === swarmId) ?? null,
  });
  await swarmStore.hydrate();
  let swarmHttp;
  const swarm = new SwarmService({
    store: swarmStore,
    launchDriver: (spec) => new ScriptedMember(spec, async ({ cwd, call, turn }) => {
      if (turn === 1) {
        writeFileSync(join(cwd, 's.txt'), 's\n');
        results.sm.push(await call('GitCommit', { paths: ['s.txt'], message: 'feat: s', expectedHeadOid: run(cwd, 'rev-parse', 'HEAD') }));
      } else if (turn === 2) {
        writeFileSync(join(cwd, 't.txt'), 't\n');
        results.sm.push(await call('GitCommit', { paths: ['t.txt'], message: 'feat: t', expectedHeadOid: run(cwd, 'rev-parse', 'HEAD') }));
      }
      return 'ok';
    }),
    endpointUrl: () => swarmHttp.url,
    availableClis: () => ['codex', 'claude', 'grok'],
    ...service.swarmHooks(),
  });
  swarmHttp = new SwarmHttpServer(swarm);
  await swarmHttp.listen();
  service.attachSwarm(swarm);
  t.after(async () => {
    await swarm.dispose();
    await swarmHttp.close();
    swarmStore.close();
  });

  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.call('CreateTask', { title: 'ask', repoId: ws.primaryRepoId });
  await orch.call('SpawnAgent', { handle: 'dev', cli: 'codex', taskId: 'TASK-1', brief: 'edit' });
  const dev = () => store.listAgents(ws.id).find((a) => a.handle === 'dev');
  const devDriver = () => drivers.find((d) => d.spec.handle === 'dev');
  await waitFor(() => results.dev.length === 1 && dev()?.status === 'idle', { label: 'dev asked' });
  assert.equal(results.dev[0].code, 'approval_required', JSON.stringify(results.dev[0]));
  let snap = service.gitDeliverySnapshot(ws.id);
  assert.equal(snap.approvals.length, 1);
  assert.equal(snap.approvals[0].plane, 'workstream');
  assert.equal(snap.approvals[0].actorId, dev().id);
  assert.deepEqual(snap.approvals[0].paths, ['a.txt']);

  // allow-once: committed, and the agent's next turn starts with the notice and the OID.
  const once = await service.respondGitApproval(ws.id, snap.approvals[0].id, 'allow-once');
  assert.equal(once.result.ok, true, JSON.stringify(once.result));
  const c1 = run(dev().worktreePath, 'rev-parse', 'HEAD');
  assert.equal(once.result.commitOid, c1);
  await waitFor(() => results.dev.length === 3 && dev()?.status === 'idle', { label: 'dev turn 2' });
  assert.ok(devDriver().prompts.some((p) => p.includes('[git approval]') && p.includes(c1)), 'the agent was woken with the commit OID');
  assert.equal(results.dev[1].code, 'approval_required', 'push asks');
  assert.equal(results.dev[2].code, 'approval_required', 'second commit asks');
  snap = service.gitDeliverySnapshot(ws.id);
  assert.deepEqual(snap.approvals.map((v) => v.tool).sort(), ['GitCommit', 'GitPush']);

  // Demotion push-branch → local-commit prunes the push and tells the agent.
  await service.updateGitDelivery(ws.id, { config: { ceiling: 'local-commit' } });
  snap = service.gitDeliverySnapshot(ws.id);
  assert.deepEqual(snap.approvals.map((v) => v.tool), ['GitCommit']);
  await waitFor(() => devDriver().prompts.some((p) => p.includes('已撤回')), { label: 'withdrawn notice' });
  assert.equal(run(repo, '--git-dir', remote, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/main', 'nothing pushed');

  // Trusting the hooks is not session trust; a changed hook makes the next commit ask again.
  await waitFor(() => dev()?.status === 'idle', { label: 'dev idle' });
  const session = await service.respondGitApproval(ws.id, snap.approvals[0].id, 'allow-session');
  assert.equal(session.result.ok, true, JSON.stringify(session.result));
  assert.equal(service.gitDeliverySnapshot(ws.id).sessionTrusted, false);
  assert.equal((await hookTrusts(repo)).length, 1);
  installHook(repo, '#!/bin/sh\n# changed\nexit 0\n');

  // Nested Swarm: the member asks the Workstream's queue; the person may answer from either side.
  await orch.call('CreateTask', { title: 'nested', repoId: ws.primaryRepoId });
  const started = await orch.call('StartTaskSwarm', { taskId: 'TASK-2', objective: 'nested ask', mode: 'swarm' });
  const added = await orch.call('swarm', { action: 'add', name: 'sm', cli: 'codex', brief: 'edit s' });
  await waitFor(() => results.sm.length === 1 && !swarm.isMemberBusy(swarmStore.findMember(started.swarmId, 'sm')), { label: 'nested member asked' });
  assert.equal(results.sm[0].code, 'approval_required', JSON.stringify(results.sm[0]));
  const wsSnap = service.gitDeliverySnapshot(ws.id);
  const swSnap = swarm.gitDeliverySnapshot(started.swarmId);
  const nested = wsSnap.approvals.find((v) => v.plane === 'swarm');
  assert.ok(nested, 'listed on the Workstream');
  assert.equal(nested.swarmId, started.swarmId);
  assert.deepEqual(swSnap.approvals.map((v) => v.id), wsSnap.approvals.map((v) => v.id), 'one shared queue');
  const nestedOutcome = await swarm.respondGitApproval(started.swarmId, nested.id, 'allow-once');
  assert.equal(nestedOutcome.result.ok, true, JSON.stringify(nestedOutcome.result));
  assert.equal(run(added.worktreePath, 'log', '-1', '--format=%s'), 'feat: s');
  assert.equal(service.gitDeliverySnapshot(ws.id).approvals.length, 0);

  // The member's next commit asks again; archiving the Workstream drops it without running.
  await waitFor(() => results.sm.length === 2, { label: 'nested member asked again' });
  assert.equal(results.sm[1].code, 'approval_required');
  assert.equal(service.gitDeliverySnapshot(ws.id).approvals.length, 1);
  await service.archiveWorkstream(ws.id);
  assert.equal(service.gitDeliverySnapshot(ws.id).approvals.length, 0);
  assert.equal(run(added.worktreePath, 'log', '-1', '--format=%s'), 'feat: s', 'nothing ran');
});

test('requester lifecycle: archive, member kill, nested Swarm removal and a keep-changes goal prune / revoke; undeliverable notices reach the board; nested views refresh', { timeout: 300_000 }, async (t) => {
  const root = tmpDir(t, 'aha-m2-ask-life-');
  const repo = makeRepo(root, { 'README.md': '# app\n' });
  const rt = await makeRuntime(t, { root, repo, autonomy: { memberCeiling: AUTO_NET }, behaviors: { dev: async () => 'idle', other: async () => 'idle' } });
  const { service, store, ws } = rt;
  await service.updateGitDelivery(ws.id, { config: { ceiling: 'push-branch', allowedRemotes: ['origin'] }, goal: 'push-branch' });

  const swarmStore = new RuntimeSwarms({
    store,
    ownerFor: (session) => store.listWorkstreams().find((item) => item.swarmSessionIds.includes(session.id))?.id ?? ws.id,
    taskForSwarm: (wsId, swarmId) => service.tasks.listTasks(wsId).find((task) => task.swarmSessionId === swarmId) ?? null,
  });
  await swarmStore.hydrate();
  let swarmHttp;
  const swarm = new SwarmService({
    store: swarmStore,
    launchDriver: (spec) => new ScriptedMember(spec, async () => 'ok'),
    endpointUrl: () => swarmHttp.url,
    availableClis: () => ['codex', 'claude', 'grok'],
    ...service.swarmHooks(),
  });
  swarmHttp = new SwarmHttpServer(swarm);
  await swarmHttp.listen();
  service.attachSwarm(swarm);
  t.after(async () => {
    await swarm.dispose();
    await swarmHttp.close();
    swarmStore.close();
  });
  const swarmChanges = [];
  const changed = swarm.changed.bind(swarm);
  swarm.changed = (id, reason) => { swarmChanges.push([id, reason]); changed(id, reason); };

  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.call('CreateTask', { title: 'life', repoId: ws.primaryRepoId });
  await orch.call('SpawnAgent', { handle: 'dev', cli: 'codex', taskId: 'TASK-1', brief: 'idle' });
  await orch.call('SpawnAgent', { handle: 'other', cli: 'codex', taskId: 'TASK-1', brief: 'idle' });
  const agent = (handle) => store.listAgents(ws.id, { includeArchived: true }).find((a) => a.handle === handle);
  await waitFor(() => agent('dev')?.status === 'idle' && agent('other')?.status === 'idle', { label: 'agents idle' });

  const center = service.git.approvals;
  const scope = `workstream:${ws.id}`;
  let n = 0;
  const ask = (view) => center.request(scope, {
    view: { tool: 'GitCommit', actorLabel: 'x', role: 'task-agent', plane: 'workstream', swarmId: null, worktreePath: null, branch: null, headOid: null, paths: [], message: null, sourceOid: null, remote: null, remoteUrl: null, targetRef: null, payloadHash: `h${n += 1}`, requiredLevel: 'local-commit', driver: null, cause: 'push', hooks: [], reason: '', ...view },
    execute: async () => ({ ok: true, commitOid: 'c0ffee' }),
    notify: (text) => service.git.host.notifyAgent?.(ws.id, view.actorId, text),
  });
  const ids = () => service.gitDeliverySnapshot(ws.id).approvals.map((v) => v.actorId).sort();

  // Nested Swarm first, so its view refresh can be observed.
  await orch.call('CreateTask', { title: 'nested', repoId: ws.primaryRepoId });
  const started = await orch.call('StartTaskSwarm', { taskId: 'TASK-2', objective: 'nested', mode: 'swarm' });
  await orch.call('swarm', { action: 'add', name: 'sm', cli: 'codex', brief: 'idle' });
  const member = () => swarmStore.findMember(started.swarmId, 'sm');
  await waitFor(() => member() && !swarm.isMemberBusy(member()), { label: 'nested member idle' });

  // P2-4: a Workstream approval change refreshes its nested Swarm's view.
  swarmChanges.length = 0;
  ask({ actorId: agent('dev').id });
  assert.ok(swarmChanges.some(([id, reason]) => id === started.swarmId && reason === 'swarm:git-approval'), 'nested Swarm notified');
  assert.equal(swarm.gitDeliverySnapshot(started.swarmId).approvals.length, 1);

  // P2-2: an approval outcome that cannot be queued lands on the board and wakes the Orchestrator.
  const enqueue = service.runner.enqueueMessage;
  service.runner.enqueueMessage = () => { throw new Error('这个 Agent 正在归档，请稍后再发消息。'); };
  try {
    const outcome = await service.respondGitApproval(ws.id, service.gitDeliverySnapshot(ws.id).approvals[0].id, 'allow-once');
    assert.equal(outcome.result.ok, true);
  } finally {
    service.runner.enqueueMessage = enqueue;
  }
  const kept = store.listBoardEvents(ws.id).filter((e) => e.kind === 'agent-outcome' && e.summary.includes('未能送达 @dev'));
  assert.equal(kept.length, 1, 'the outcome is kept on the board');
  assert.ok(kept[0].summary.includes('c0ffee'), 'with the commit OID');

  // P2-3: a goal of keep-changes ends trust and withdraws pending requests.
  const trusted = ask({ actorId: agent('dev').id });
  await service.respondGitApproval(ws.id, trusted.approvalId, 'allow-session');
  assert.equal(service.gitDeliverySnapshot(ws.id).sessionTrusted, true);
  ask({ actorId: agent('dev').id });
  await service.updateGitDelivery(ws.id, { goal: 'keep-changes' });
  assert.equal(service.gitDeliverySnapshot(ws.id).sessionTrusted, false, 'keep-changes goal ends trust');
  assert.deepEqual(ids(), [], 'and withdraws requests');
  await service.updateGitDelivery(ws.id, { goal: 'push-branch' });

  // P2-1: archiving an agent withdraws only its requests.
  await waitFor(() => agent('dev')?.status === 'idle' && rt.service.runner.queuedMessages(agent('dev').id) === 0 && !rt.service.runner.isRunning(agent('dev').id), { label: 'dev idle before archive' });
  ask({ actorId: agent('dev').id });
  ask({ actorId: agent('other').id });
  await service.archiveAgent(service.authenticate(service.userCredentials(ws.id).token), { sessionId: 'dev' });
  assert.deepEqual(ids(), [agent('other').id]);

  // Killing a nested member withdraws its requests from the Workstream queue.
  ask({ actorId: member().id, plane: 'swarm', swarmId: started.swarmId, role: 'swarm-member' });
  assert.equal(ids().length, 2);
  await swarm.killMember(started.swarmId, 'sm', { force: true });
  assert.deepEqual(ids(), [agent('other').id]);

  // Removing the nested Swarm withdraws whatever its members still had queued, and only that.
  ask({ actorId: 'ghost-member', plane: 'swarm', swarmId: started.swarmId, role: 'swarm-member' });
  assert.equal(ids().length, 2);
  assert.equal(await swarm.removeSession(started.swarmId), true);
  assert.deepEqual(ids(), [agent('other').id]);
});

// ---------------------------------------------------------------- plain Swarm: member kill and keep-changes goal

test('plain Swarm: a killed member\'s requests are withdrawn and a keep-changes goal ends trust', { timeout: 300_000 }, async (t) => {
  const fx = fixture(t);
  const store = new SwarmStore();
  store.load();
  let http;
  const service = new SwarmService({
    store, launchDriver: (spec) => new ScriptedMember(spec, async () => 'idle'), endpointUrl: () => http.url, availableClis: () => ['codex'],
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => {
    await service.dispose();
    await http.close();
    store.close();
  });
  const swarm = await service.createSwarm({ title: 'k', objective: 'k', repoPath: fx.repo, memberCeiling: AUTO_NET });
  await service.updateGitDelivery(swarm.id, { config: { ceiling: 'push-branch', allowedRemotes: ['origin'] }, goal: 'push-branch' });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const m = await service.addMember(coordinator, { name: 'm', cli: 'codex', brief: 'idle' });
  await waitFor(() => !service.isMemberBusy(store.getMember(m.id)), { label: 'member idle' });
  const approvals = service.git.approvalsFor(swarm.id);
  const scope = service.git.scopeKey(swarm.id);
  let n = 0;
  const ask = (actorId) => approvals.request(scope, {
    view: { tool: 'GitCommit', actorId, actorLabel: 'm', role: 'swarm-member', plane: 'swarm', swarmId: swarm.id, worktreePath: null, branch: null, headOid: null, paths: [], message: null, sourceOid: null, remote: null, remoteUrl: null, targetRef: null, payloadHash: `p${n += 1}`, requiredLevel: 'local-commit', driver: null, cause: 'push', hooks: [], reason: '' },
    execute: async () => ({ ok: true }), notify: () => {},
  });

  const trusted = ask(m.id);
  await service.respondGitApproval(swarm.id, trusted.approvalId, 'allow-session');
  assert.equal(service.gitDeliverySnapshot(swarm.id).sessionTrusted, true);
  await service.updateGitDelivery(swarm.id, { goal: 'keep-changes' });
  assert.equal(service.gitDeliverySnapshot(swarm.id).sessionTrusted, false, 'keep-changes goal ends trust');
  await service.updateGitDelivery(swarm.id, { goal: 'push-branch' });

  ask(m.id);
  ask('someone-else');
  await service.killMember(swarm.id, 'm', { force: true });
  assert.deepEqual(service.gitDeliverySnapshot(swarm.id).approvals.map((v) => v.actorId), ['someone-else']);
});
// ---------------------------------------------------------------- person-only strict IPC

test('IPC: git-approval-respond / git-session-trust-revoke are strict, person-only and read-only aware', async () => {
  const calls = [];
  const readOnly = { value: false };
  const wsService = {
    isDeleting: () => false,
    store: { onChanged: () => () => {}, isWorkstreamReadOnly: () => readOnly.value, assertWritable: () => {}, flushDurable: async () => {}, settleForRead: async () => {} },
    respondGitApproval: async (...args) => { calls.push(['ws-respond', ...args]); return { approvalId: args[1], decision: args[2], result: null }; },
    revokeGitSessionTrust: (...args) => { calls.push(['ws-revoke', ...args]); return { revoked: true }; },
  };
  const swService = {
    store: { flushDurable: async () => {}, settleForRead: async () => {} },
    respondGitApproval: async (...args) => { calls.push(['sw-respond', ...args]); return { approvalId: args[1], decision: args[2], result: null }; },
    revokeGitSessionTrust: (...args) => { calls.push(['sw-revoke', ...args]); return { revoked: false }; },
  };
  const ctx = { liveWindow: () => ({ webContents: { id: 7, send: () => {} }, isDestroyed: () => false }) };
  const wsIpc = registerWorkstreamIpc(ctx, { service: wsService, orchestratorSessionId: () => null, ensureOrchestratorSession: async () => 's', sendToOrchestrator: async () => ({ accepted: true }) });
  const swWritable = { value: true };
  const swIpc = registerSwarmIpc(ctx, {
    service: swService, start: async () => ({ swarmId: 'sw_x' }), unbind: async () => {},
    onMemberTimeline: () => () => {}, onChanged: () => () => {},
    assertSwarmWritable: () => { if (!swWritable.value) throw new Error('只读'); },
  });
  try {
    const person = { sender: { id: 7 } };
    const stranger = { sender: { id: 99 } };
    const id = 'gap_0123456789abcdef';
    const invoke = (channel, event, payload) => handlers.get(channel)(event, payload);

    assert.deepEqual(await invoke('workstream:git-approval-respond', person, { workstreamId: 'ws_abc123', approvalId: id, decision: 'allow-once' }),
      { ok: true, outcome: { approvalId: id, decision: 'allow-once', result: null } });
    assert.deepEqual(calls.at(-1), ['ws-respond', 'ws_abc123', id, 'allow-once']);
    assert.deepEqual(await invoke('workstream:git-session-trust-revoke', person, { workstreamId: 'ws_abc123' }), { ok: true, revoked: true });
    assert.deepEqual(await invoke('swarm:git-approval-respond', person, { swarmId: 'sw_abc', approvalId: id, decision: 'allow-session' }),
      { ok: true, outcome: { approvalId: id, decision: 'allow-session', result: null } });
    assert.deepEqual(await invoke('swarm:git-session-trust-revoke', person, { swarmId: 'sw_abc' }), { ok: true, revoked: false });
    const before = calls.length;

    // Strict: unknown keys, bad ids, unknown decisions and missing scopes are rejected before the service.
    for (const payload of [
      { workstreamId: 'ws_abc123', approvalId: id, decision: 'allow-once', agentId: 'wsa_abcdef' },
      { workstreamId: 'ws_abc123', approvalId: 'gap_123', decision: 'allow-once' },
      { workstreamId: 'ws_abc123', approvalId: id, decision: 'allow-forever' },
      { workstreamId: 'ws_abc123', approvalId: id },
      { approvalId: id, decision: 'deny' },
    ]) {
      assert.deepEqual(await invoke('workstream:git-approval-respond', person, payload), { ok: false, error: 'Invalid IPC payload' }, JSON.stringify(payload));
    }
    assert.deepEqual(await invoke('workstream:git-session-trust-revoke', person, { workstreamId: 'ws_abc123', all: true }), { ok: false, error: 'Invalid IPC payload' });
    assert.deepEqual(await invoke('swarm:git-approval-respond', person, { swarmId: 'sw_abc', approvalId: id, decision: 'allow-once', memberId: 'm' }), { ok: false, error: 'Invalid IPC payload' });
    // Person only: another sender never reaches the service.
    assert.equal((await invoke('workstream:git-approval-respond', stranger, { workstreamId: 'ws_abc123', approvalId: id, decision: 'allow-once' })).ok, false);
    assert.equal((await invoke('swarm:git-session-trust-revoke', stranger, { swarmId: 'sw_abc' })).ok, false);
    // Read-only snapshots refuse.
    readOnly.value = true;
    assert.equal((await invoke('workstream:git-approval-respond', person, { workstreamId: 'ws_abc123', approvalId: id, decision: 'deny' })).ok, false);
    swWritable.value = false;
    assert.equal((await invoke('swarm:git-approval-respond', person, { swarmId: 'sw_abc', approvalId: id, decision: 'deny' })).ok, false);
    assert.equal(calls.length, before, 'no refused call reached a service');
  } finally {
    wsIpc.dispose();
    swIpc.dispose();
  }
});
