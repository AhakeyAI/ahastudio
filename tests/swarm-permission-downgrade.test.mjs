import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';

function makeRepo(t) {
  const parent = mkdtempSync(join(tmpdir(), 'aha-swarm-downgrade-'));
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

async function waitFor(predicate, label = 'condition') {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await delay(20);
  }
}

class FakeDriver {
  constructor(spec) {
    this.spec = spec;
    this.provider = spec.cliId;
    this.alive = true;
    this.exitConfirmed = new Promise((resolve) => { this.markExited = resolve; });
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.openInputs = [];
    this.turns = 0;
    this.closeCalls = 0;
  }

  async open(input) {
    this.openInputs.push(input);
    this.sessionId = input.resumeSessionId ?? `fake-${this.spec.memberName}`;
    return this.sessionId;
  }

  async startTurn({ turnKey }) {
    this.busy = true;
    this.latestTurnKey = turnKey;
    this.turns += 1;
    setImmediate(() => {
      this.busy = false;
      this.spec.events.onTurnCompleted(turnKey, {
        turnId: turnKey, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null,
      });
    });
    return { status: 'accepted' };
  }

  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() { this.closeCalls += 1; this.alive = false; this.markExited(); }
}

async function setup(t, cli) {
  const repo = makeRepo(t);
  const store = new SwarmStore();
  store.load();
  const drivers = [];
  const service = new SwarmService({
    store,
    launchDriver: (spec) => {
      const driver = new FakeDriver(spec);
      drivers.push(driver);
      return driver;
    },
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    availableClis: () => [cli],
  });
  t.after(async () => { await service.dispose(); store.close(); });
  const swarm = await service.createSwarm({
    title: 'downgrade', objective: 'test', repoPath: repo,
    memberCeiling: { policy: 'workspace-write', network: false },
  });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await service.addMember(coordinator, { name: 'writer', cli, brief: 'inspect the repository' });
  await waitFor(() => store.getMember(member.id).turnCount === 1, 'initial writable turn');
  assert.equal(drivers.length, 1);
  assert.equal(drivers[0].spec.policy, 'workspace-write');
  store.runMutation(() => {
    const current = store.getMember(member.id);
    current.grants = ['commandexecution\nnpm install left-pad'];
    current.grantRequests = [{ id: 'g-old', key: current.grants[0], summary: 'old write grant', reason: 'test', at: new Date().toISOString() }];
  });
  return { service, store, swarm, coordinator, member, drivers };
}

test('an existing writable member relaunches and resumes read-only after the coordinator downgrades', async (t) => {
  const { service, store, swarm, coordinator, member, drivers } = await setup(t, 'codex');
  assert.equal(service.setMemberCeiling(swarm.id, { policy: 'read-only', network: false }), true);
  assert.deepEqual(store.getMember(member.id).grants, []);
  assert.deepEqual(store.getMember(member.id).grantRequests, []);
  await assert.rejects(async () => service.grantFromChat(swarm.id, member.name, 'g-old'), /没有编号/);

  service.postMessage(coordinator, { text: '@writer continue read-only' });
  await waitFor(() => drivers.length === 2 && store.getMember(member.id).turnCount === 2, 'read-only resumed turn');
  assert.equal(drivers[0].closeCalls, 1, 'the old writer closes before its replacement opens');
  assert.equal(drivers[1].spec.policy, 'read-only');
  assert.equal(drivers[1].openInputs[0].policy, 'read-only');
  assert.equal(drivers[1].openInputs[0].resumeSessionId, 'fake-writer');
  assert.equal(drivers[1].turns, 1);
});

test('Claude relaunch waits for OS exit and receives resume context at process launch', async t => {
  const { service, store, swarm, coordinator, member, drivers } = await setup(t, 'claude');
  let confirmExit;
  drivers[0].exitConfirmed = new Promise(resolve => { confirmExit = resolve; });
  service.setMemberCeiling(swarm.id, { policy: 'read-only', network: false });
  service.postMessage(coordinator, { text: '@writer review' });
  try {
    await waitFor(() => drivers[0].closeCalls > 0);
    assert.equal(drivers.length, 1);
  } finally {
    confirmExit();
  }
  await waitFor(() => store.getMember(member.id).turnCount === 2);
  assert.equal(drivers[1].spec.resumeSessionId, 'fake-writer');
  assert.ok(drivers[1].spec.developerInstructions);
  assert.equal(drivers[1].spec.developerInstructions, drivers[1].openInputs[0].developerInstructions);
});

test('dispose returns after five seconds without releasing a live writer', async t => {
  const { service, member, drivers } = await setup(t, 'claude');
  let confirmExit;
  drivers[0].exitConfirmed = new Promise(resolve => { confirmExit = resolve; });
  const started = Date.now();
  const safety = setTimeout(confirmExit, 8_000);
  try {
    await service.dispose();
    assert.ok(Date.now() - started < 7_500);
    assert.equal(service.runtime.has(member.id), true);
  } finally {
    clearTimeout(safety);
    confirmExit();
  }
});

test('Swarm records one board notice for HEAD and main checkout status changes during a turn', async t => {
  const { service, store, swarm, coordinator, member, drivers } = await setup(t, 'claude');
  const repo = swarm.repoRootPath;
  const sibling = join(repo, '..', 'sibling');
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'sibling', sibling], { cwd: repo });
  const driver = drivers[0];
  const start = driver.startTurn.bind(driver);
  driver.startTurn = input => {
    execFileSync('git', ['commit', '--allow-empty', '-qm', 'probe'], { cwd: member.cwd });
    writeFileSync(join(repo, 'audit.txt'), 'main');
    writeFileSync(join(sibling, 'audit.txt'), 'sibling');
    return start(input);
  };
  service.postMessage(coordinator, { text: '@writer inspect' });
  const audit = await waitFor(() => store.getMember(member.id).lastBoundaryAudit);
  assert.match(audit, /HEAD/);
  assert.ok(audit.includes(repo.replaceAll('\\', '/')));
  assert.ok(!audit.includes(sibling.replaceAll('\\', '/')), 'sibling worktree edits are not audited');
  assert.equal(store.listPosts(swarm.id).filter(p => p.text.includes('[回合审计]')).length, 1);
});

test('members editing only their own worktrees during a turn raise no boundary audit', async t => {
  const { service, store, swarm, coordinator, member, drivers } = await setup(t, 'claude');
  const second = await service.addMember(coordinator, { name: 'writer2', cli: 'claude', brief: 'inspect the repository' });
  await waitFor(() => store.getMember(second.id).turnCount === 1, 'second member initial turn');
  assert.equal(drivers.length, 2);
  for (const [index, cwd] of [member.cwd, second.cwd].entries()) {
    const driver = drivers[index];
    const start = driver.startTurn.bind(driver);
    driver.startTurn = input => {
      writeFileSync(join(cwd, 'own-edit.txt'), `member ${index}`);
      return start(input);
    };
  }
  service.postMessage(coordinator, { text: '@writer inspect' });
  service.postMessage(coordinator, { text: '@writer2 inspect' });
  await waitFor(() => store.getMember(member.id).turnCount === 2 && store.getMember(second.id).turnCount === 2, 'both members finish their turns');
  await waitFor(() => service.audits.size === 0, 'turn audits settle');
  assert.equal(store.getMember(member.id).lastBoundaryAudit, undefined);
  assert.equal(store.getMember(second.id).lastBoundaryAudit, undefined);
  assert.equal(store.listPosts(swarm.id).filter(p => p.text.includes('[回合审计]')).length, 0);
});

test('a writable member whose driver lacks read-only support pauses instead of launching or reusing its writer', async (t) => {
  const { service, store, swarm, coordinator, member, drivers } = await setup(t, 'grok');
  service.setMemberCeiling(swarm.id, { policy: 'read-only', network: false });
  service.postMessage(coordinator, { text: '@writer continue read-only' });
  await waitFor(() => store.getMember(member.id).lastError?.includes('read-only'), 'read-only hold');

  const held = store.getMember(member.id);
  assert.equal(held.state, 'stopped');
  assert.ok(held.pendingWakeSeqs.length > 0, 'the wake remains pending until the member can run read-only');
  assert.deepEqual(held.grants, []);
  assert.deepEqual(held.grantRequests, []);
  assert.equal(drivers.length, 1, 'no unsupported read-only driver is launched');
  assert.equal(drivers[0].turns, 1, 'the existing workspace-write runtime is not reused');
  assert.equal(drivers[0].closeCalls, 0, 'holding does not release a runtime without an exit handshake');
  const refusal = await service.onRequest(member.id, {
    kind: 'approval', method: 'item/commandExecution/requestApproval', toolInput: 'npm install left-pad',
    command: 'npm install left-pad', cwd: held.cwd, signal: new AbortController().signal,
  });
  assert.equal(refusal.decision, 'decline', 'a stale write grant cannot survive the downgrade');
  assert.deepEqual(store.getMember(member.id).grantRequests, [], 'a write refused under the read-only ceiling queues no grant request');
  assert.deepEqual(store.getMember(member.id).grants, []);
});
