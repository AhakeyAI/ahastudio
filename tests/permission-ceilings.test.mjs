// Stage 4: sub-agent ceilings follow the coordinator's running permission across all five modes plus
// read-only; worker approvals stay inside the worktree, person-only requests always reach the person,
// and no sandboxed worker launch can escalate past its sandbox.
import { answerOrHold } from './helpers/held-approval.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  codexPermissionPolicy, sameCeiling, snapshotRunningPermission, workerAutonomyTier,
} from '../dist-electron/orchestration/agent-permissions.js';
import { claudeLaunchArgs } from '../dist-electron/agent-drivers/claude/claude-protocol.js';
import { ACP_LAUNCH_SPECS, acpLaunchArgs } from '../dist-electron/agent-drivers/acp/acp-dialects.js';
import { memberCeilingGuidance } from '../dist-electron/agent-runtime/autonomy.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';

const S = (permissionMode, readOnly = false) => ({ permissionMode, readOnly });
const ceiling = (permissionMode, readOnly = false, network = false) => snapshotRunningPermission({ permission: S(permissionMode, readOnly), network });
const effective = (requested, eff, extra = {}) => ({
  requested, effective: eff, reported: null, pendingNextTurn: false, fallbackReason: null, activeMode: null, ...extra,
});

test('snapshotRunningPermission uses the landed running state and treats an unlanded pick as ask', () => {
  // No driver yet: the stored state is what the conversation launches with.
  assert.deepEqual(snapshotRunningPermission({ permission: S('auto'), network: true }), { policy: 'full-auto', network: true, permission: S('auto') });
  // Landed: the clamped effective state counts, not the intent.
  assert.deepEqual(
    snapshotRunningPermission({ permission: S('accept-edits'), effectivePermission: effective(S('accept-edits'), S('ask')) }).permission,
    S('ask'),
  );
  // Pending next turn: never pre-escalate.
  const pending = snapshotRunningPermission({
    permission: S('full-access'), network: true,
    effectivePermission: effective(S('full-access'), S('full-access'), { pendingNextTurn: true, activeMode: 'ask' }),
  });
  assert.deepEqual(pending.permission, S('ask'));
  assert.equal(pending.policy, 'workspace-write');
  // A pick the driver has not seen yet (requested differs from the stored intent) also counts as ask.
  assert.deepEqual(
    snapshotRunningPermission({ permission: S('full-access'), effectivePermission: effective(S('ask'), S('ask')) }).permission,
    S('ask'),
  );
  // Read-only survives a pending switch either way, and turns the network off.
  const ro = snapshotRunningPermission({
    permission: S('auto', true), network: true, effectivePermission: effective(S('auto', true), S('auto', true), { pendingNextTurn: true }),
  });
  assert.deepEqual(ro, { policy: 'read-only', network: false, permission: S('ask', true) });
  // Legacy-only sessions migrate losslessly.
  assert.deepEqual(snapshotRunningPermission({ policy: 'full-auto', network: false }).permission, S('full-access'));
  assert.deepEqual(snapshotRunningPermission({ policy: 'read-only' }).permission, S('ask', true));
  // Starting with nothing reported yet counts as ask; a stopped or failed conversation keeps its stored state.
  assert.deepEqual(snapshotRunningPermission({ permission: S('full-access'), status: 'starting', network: true }), { policy: 'workspace-write', network: true, permission: S('ask') });
  assert.deepEqual(snapshotRunningPermission({ permission: S('auto', true), status: 'starting' }).permission, S('ask', true));
  assert.deepEqual(snapshotRunningPermission({ permission: S('full-access'), status: 'failed' }).permission, S('full-access'));
  assert.ok(sameCeiling({ policy: 'workspace-write', network: false }, { policy: 'workspace-write', network: false, permission: S('ask') }));
  assert.ok(!sameCeiling(ceiling('ask'), ceiling('accept-edits')));
});

test('workerAutonomyTier maps every mode, read-only, legacy ceilings and caps (caps only lower)', () => {
  const tier = (c, agent = {}) => workerAutonomyTier(c, agent);
  assert.equal(tier(ceiling('own')), 'ask');
  assert.equal(tier(ceiling('ask')), 'ask');
  assert.equal(tier(ceiling('accept-edits')), 'accept-edits');
  assert.equal(tier(ceiling('auto')), 'autonomous');
  assert.equal(tier(ceiling('full-access')), 'autonomous');
  for (const mode of ['own', 'ask', 'accept-edits', 'auto', 'full-access']) assert.equal(tier(ceiling(mode, true)), 'read-only', mode);
  assert.equal(tier(ceiling('full-access'), { readOnly: true }), 'read-only');
  // Legacy snapshots (no `permission`) and a missing ceiling.
  assert.equal(tier({ policy: 'read-only', network: false }), 'read-only');
  assert.equal(tier({ policy: 'workspace-write', network: false }), 'ask');
  assert.equal(tier({ policy: 'full-auto', network: false }), 'autonomous');
  assert.equal(tier(undefined), 'ask');
  // A malformed permission falls back to the legacy policy instead of widening.
  assert.equal(tier({ policy: 'read-only', network: false, permission: { permissionMode: 'yolo', readOnly: false } }), 'read-only');
  // Caps.
  assert.equal(tier(ceiling('full-access'), { policyCap: 'workspace-write' }), 'accept-edits');
  assert.equal(tier(ceiling('ask'), { policyCap: 'full-auto' }), 'ask', 'a cap never raises');
  assert.equal(tier(ceiling('accept-edits'), { policyCap: 'full-auto' }), 'accept-edits');
});

test('coordinator guidance describes the tier members really get', () => {
  assert.match(memberCeilingGuidance({ memberCeiling: ceiling('auto') }), /autonomous tier/);
  assert.match(memberCeilingGuidance({ memberCeiling: ceiling('accept-edits') }), /accept-edits tier/);
  assert.match(memberCeilingGuidance({ memberCeiling: ceiling('ask') }), /ask tier/);
  assert.match(memberCeilingGuidance({ memberCeiling: ceiling('full-access', true) }), /read-only/);
});

test('sandboxed workers never get unsandboxed Codex, Claude bypass, or Antigravity skip-permissions', () => {
  for (const mode of ['own', 'ask', 'accept-edits', 'auto', 'full-access']) {
    for (const readOnly of [false, true]) {
      const state = S(mode, readOnly);
      assert.notEqual(codexPermissionPolicy(state, 'sandboxed-worker')?.sandbox, 'danger-full-access', `codex ${mode}`);
      assert.notEqual(codexPermissionPolicy(state, 'sandboxed-worker'), null, 'a worker never runs on its own Codex config');
      const claude = claudeLaunchArgs({ policy: 'full-auto', permission: state, executionScope: 'sandboxed-worker' });
      assert.ok(!claude.includes('bypassPermissions') && !claude.includes('--allow-dangerously-skip-permissions'), `claude ${mode}`);
      const agy = acpLaunchArgs(ACP_LAUNCH_SPECS.antigravity, state, 'sandboxed-worker');
      assert.ok(!agy.some((arg) => /dangerously-skip-permissions/.test(arg)), `antigravity ${mode}`);
    }
  }
  // Legacy callers that omit the scope are workers too.
  assert.ok(!claudeLaunchArgs({ policy: 'full-auto' }).includes('bypassPermissions'));
  // The same picks do unlock full access in a person's direct conversation.
  assert.equal(codexPermissionPolicy(S('full-access'), 'direct').sandbox, 'danger-full-access');
  assert.ok(acpLaunchArgs(ACP_LAUNCH_SPECS.antigravity, S('full-access'), 'direct').some((arg) => /dangerously-skip-permissions/.test(arg)));
});

function makeRepo(t) {
  const parent = mkdtempSync(join(tmpdir(), 'aha-perm-ceiling-'));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const repo = join(parent, 'repo');
  mkdirSync(repo);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'swarm@test.local');
  git('config', 'user.name', 'Swarm Test');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return repo;
}

class IdleDriver {
  constructor(spec, opens) { this.spec = spec; this.opens = opens; this.provider = spec.cliId; this.alive = true; this.busy = false; this.sessionId = null; }
  async open(input) { this.opens.push({ member: this.spec.memberName, ...input }); this.sessionId = `fake-${this.spec.memberName}`; return this.sessionId; }
  async startTurn({ turnKey }) {
    setImmediate(() => this.spec.events.onTurnCompleted(turnKey, { turnId: turnKey, stopReason: 'completed', finalText: '', diff: null, usage: null, error: null }));
    return { status: 'accepted' };
  }
  redactText(text) { return text; }
  async close() { this.alive = false; }
}

async function makeService(t) {
  const store = new SwarmStore();
  store.load();
  const specs = [];
  const opens = [];
  let http;
  const service = new SwarmService({
    store,
    launchDriver: (spec) => { specs.push(spec); return new IdleDriver(spec, opens); },
    endpointUrl: () => http.url,
    availableClis: () => ['codex', 'claude', 'antigravity'],
    coordinatorTurn: () => null,
  });
  http = new SwarmHttpServer(service);
  await http.listen();
  t.after(async () => { await service.dispose(); await http.close(); store.close(); });
  return { service, specs, opens };
}

test('Swarm members: accept-edits allows only confined edits, ask holds edits, person-only is never auto-answered', async (t) => {
  const repo = makeRepo(t);
  const { service, specs, opens } = await makeService(t);
  const swarm = await service.createSwarm({ title: 'c', objective: 'o', repoPath: repo, memberCeiling: ceiling('accept-edits') });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await service.addMember(coordinator, { name: 'api', cli: 'claude', brief: 'build' });
  // A ceiling change during the first launch relaunches the member, which settles its waiting requests.
  const deadline = Date.now() + 10_000;
  while (opens.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  while (service.isMemberBusy(service.store.getMember(member.id)) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  const signal = new AbortController().signal;
  const edit = (path, extra = {}) => service.onRequest(member.id, { kind: 'approval', method: 'item/fileChange/requestApproval', toolInput: path, paths: [path], cwd: member.cwd, signal, ...extra });
  const run = (command, extra = {}) => service.onRequest(member.id, { kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: command, command, cwd: member.cwd, signal, ...extra });

  assert.equal((await edit(join(member.cwd, 'a.txt'))).decision, 'accept', 'confined edit at accept-edits');
  assert.equal((await edit(join(repo, 'a.txt'))).decision, 'decline', 'main checkout edit');
  assert.equal(await answerOrHold(run('npm install left-pad')), 'hold', 'other shell commands wait for the person');
  assert.equal((await run('git status')).decision, 'accept', 'read-only inspection');

  service.setMemberCeiling(swarm.id, ceiling('ask'));
  assert.equal(await answerOrHold(edit(join(member.cwd, 'b.txt'))), 'hold', 'ask holds edits for the person');
  assert.ok(service.store.getMember(member.id).grantRequests.some((r) => r.summary.includes('b.txt')), 'the coordinator is offered a one-time grant');

  service.setMemberCeiling(swarm.id, ceiling('full-access'));
  assert.equal((await run('npm install left-pad')).decision, 'accept', 'autonomous inside the worktree');
  assert.equal(await answerOrHold(run('npm test', { personOnly: true })), 'hold', 'person-only never auto-answered, even autonomous');
  assert.match(service.store.getMember(member.id).grantRequests.at(-1).reason, /only the person/);
  assert.equal(await answerOrHold(edit(join(member.cwd, 'c.txt'), { personOnly: true })), 'hold');

  service.setMemberCeiling(swarm.id, ceiling('auto', true));
  assert.equal((await edit(join(member.cwd, 'd.txt'))).decision, 'decline', 'a read-only ceiling never auto-allows edits');

  // Every member launch is a sandboxed worker.
  assert.ok(specs.length > 0 && specs.every((spec) => spec.executionScope === 'sandboxed-worker'));
  assert.ok(opens.length > 0);
  for (const open of opens) assert.equal(open.executionScope, 'sandboxed-worker', `${open.member} opens as a sandboxed worker`);
});

test('Swarm hard sandbox and person-only decisions precede cached same-key grants', async (t) => {
  const repo = makeRepo(t);
  const { service, opens } = await makeService(t);
  const swarm = await service.createSwarm({ title: 'c', objective: 'o', repoPath: repo, memberCeiling: ceiling('ask') });
  const member = await service.addMember(
    { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null },
    { name: 'api', cli: 'claude', brief: 'build' },
  );
  const deadline = Date.now() + 10_000;
  while ((opens.length === 0 || service.isMemberBusy(service.store.getMember(member.id))) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  const signal = new AbortController().signal;
  const command = 'npm run person-only-check';
  const run = (extra = {}) => service.onRequest(member.id, {
    kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: command, command, cwd: member.cwd, signal, ...extra,
  });

  assert.equal(await answerOrHold(run()), 'hold');
  const pending = service.store.getMember(member.id).grantRequests.at(-1);
  assert.ok(pending?.key);
  service.store.runMutation(() => {
    member.grants = [pending.key];
    member.grantRequests = [];
  });
  service.setMemberCeiling(swarm.id, ceiling('full-access'));

  assert.equal(await answerOrHold(run({ personOnly: true })), 'hold');
  assert.deepEqual(service.store.getMember(member.id).grants, [pending.key], 'a cached grant is not this request\'s confirmation');

  const bypass = await run({ dangerouslyDisableSandbox: true });
  assert.equal(bypass.decision, 'decline');
  assert.match(bypass.reason, /outside the sandbox/);
  assert.deepEqual(service.store.getMember(member.id).grants, [pending.key], 'a hard boundary is never grantable');

  assert.equal((await run()).decision, 'accept', 'the otherwise identical ordinary request can use the grant');
  assert.deepEqual(service.store.getMember(member.id).grants, []);
});
