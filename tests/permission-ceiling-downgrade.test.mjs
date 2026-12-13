// Permission ceiling downgrades that overlap a sub-agent's driver open, turn persistence, or held
// approvals: the latest effective ceiling decides, never the tier a process or request started with.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';

import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';
import { WorkstreamSessionSync } from '../dist-electron/workstream/workstream-session-sync.js';
import { FakeTaskDriver, makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

const READ_ONLY = { policy: 'read-only', network: false };

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/** A headless Swarm member whose first `open()` waits for the test. */
class GatedSwarmDriver {
  constructor(spec, registry, gate) {
    this.spec = spec;
    this.provider = spec.cliId;
    this.capabilities = { resume: true, steer: false, policies: ['read-only', 'workspace-write', 'full-auto'] };
    this.alive = true;
    this.exitConfirmed = new Promise((resolve) => { this.markExited = resolve; });
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.openInputs = [];
    this.turns = 0;
    this.closeCalls = 0;
    this.gate = gate;
    registry.push(this);
  }
  async open(input) {
    this.openInputs.push(input);
    await this.gate?.(this);
    this.sessionId = input.resumeSessionId ?? 'fake-member';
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

async function swarmWithMember(t, gate) {
  const root = tmpDir(t, 'aha-ceiling-swarm-');
  const repo = makeRepo(root);
  const store = new SwarmStore(() => join(root, 'swarm-state.json'));
  store.load();
  const drivers = [];
  const service = new SwarmService({
    store,
    launchDriver: (spec) => new GatedSwarmDriver(spec, drivers, drivers.length === 0 ? gate : null),
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    availableClis: () => ['codex'],
    autoCleanup: () => false,
  });
  t.after(async () => { await service.dispose(); store.close(); });
  const swarm = await service.createSwarm({
    title: 'downgrade race', objective: 'respect the latest ceiling', repoPath: repo,
    memberCeiling: { policy: 'workspace-write', network: false },
  });
  const coordinator = { swarmId: swarm.id, role: 'coordinator', name: 'coordinator', memberId: null };
  return { store, service, swarm, coordinator, drivers };
}

function assertReopenedReadOnly(drivers, store, memberId) {
  assert.equal(drivers[0].spec.policy, 'workspace-write');
  assert.equal(drivers[0].turns, 0, 'no turn reaches the runtime opened under the wider tier');
  assert.equal(drivers[0].closeCalls, 1, 'the wider runtime is closed before the replacement opens');
  assert.equal(drivers[1].spec.policy, 'read-only');
  assert.equal(drivers[1].openInputs[0].policy, 'read-only');
  assert.equal(drivers[1].turns, 1, 'the pending wake is delivered once, to the read-only runtime');
  assert.deepEqual(store.getMember(memberId).pendingWakeSeqs, []);
}

test('Swarm: a ceiling dropped while the member driver opens reopens read-only before the first turn', async (t) => {
  const opening = deferred();
  const release = deferred();
  const { store, service, swarm, coordinator, drivers } = await swarmWithMember(t, async () => {
    opening.resolve();
    await release.promise;
  });
  const member = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'inspect' });
  await opening.promise;
  assert.equal(service.setMemberCeiling(swarm.id, READ_ONLY), true);
  release.resolve();
  await waitFor(() => drivers.length === 2 && store.getMember(member.id).turnCount === 1, { label: 'read-only turn' });
  assertReopenedReadOnly(drivers, store, member.id);
});

test('Swarm: a ceiling dropped while the turn is persisted puts the wake back and reopens read-only', async (t) => {
  const flushing = deferred();
  const release = deferred();
  let armed = false;
  const { store, service, swarm, coordinator, drivers } = await swarmWithMember(t, async () => { armed = true; });
  const flush = store.flushDurable.bind(store);
  store.flushDurable = async () => {
    if (armed) {
      armed = false;
      flushing.resolve();
      await release.promise;
    }
    return flush();
  };
  const member = await service.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'inspect' });
  await flushing.promise;
  assert.equal(store.getMember(member.id).state, 'working');
  assert.equal(service.setMemberCeiling(swarm.id, READ_ONLY), true);
  release.resolve();
  await waitFor(() => drivers.length === 2 && store.getMember(member.id).turnCount === 1, { label: 'read-only turn after persist' });
  assertReopenedReadOnly(drivers, store, member.id);
});

class GatedTaskDriver extends FakeTaskDriver {
  async open(input) {
    await this.gate?.();
    return super.open(input);
  }
}

test('Workstream: a ceiling dropped while the sub-agent driver opens keeps the message queued and reopens read-only', async (t) => {
  const root = tmpDir(t, 'aha-ceiling-ws-open-');
  const repo = makeRepo(root);
  const opening = deferred();
  const release = deferred();
  const drivers = [];
  const rt = await makeRuntime(t, {
    root, repo,
    extra: {
      launchDriver: (spec) => {
        const driver = new GatedTaskDriver(spec, async () => 'done', drivers);
        if (drivers.length === 1) driver.gate = async () => { opening.resolve(); await release.promise; };
        return driver;
      },
    },
  });
  const orch = startMcp(rt.service.orchestratorCredentials(rt.ws.id));
  t.after(() => orch.close());
  await orch.tools();
  const spawned = await orch.call('SpawnAgent', { handle: 'writer', cli: 'codex', brief: 'write it' });
  assert.equal(spawned.policy, 'workspace-write');
  await opening.promise;
  rt.store.updateWorkstream(rt.ws.id, { autonomy: { memberCeiling: READ_ONLY } });
  release.resolve();
  const agent = () => rt.store.listAgents(rt.ws.id).find((a) => a.handle === 'writer');
  await waitFor(() => drivers.length === 2 && agent()?.turnCount === 1 && agent()?.status === 'idle', { label: 'read-only turn' });
  assert.equal(drivers[0].spec.policy, 'workspace-write');
  assert.equal(drivers[0].turns, 0, 'no turn reaches the runtime opened under the wider tier');
  assert.equal(drivers[0].alive, false);
  assert.equal(drivers[1].spec.policy, 'read-only');
  assert.equal(drivers[1].turns, 1);
  assert.match(drivers[1].prompts[0], /write it/, 'the queued brief is delivered to the read-only runtime');
});

test('Workstream: an agent under a read-only ceiling cannot consume, settle, or keep earlier write approvals', async (t) => {
  const root = tmpDir(t, 'aha-ceiling-ws-grants-');
  const repo = makeRepo(root);
  const results = {};
  const downgraded = deferred();
  const restored = deferred();
  const retryAgain = deferred();
  const rt = await makeRuntime(t, {
    root, repo,
    behaviors: {
      writer: async ({ request, cwd }) => {
        results.first = await request({ command: 'npm install left-pad', cwd });
        await downgraded.promise;
        results.retry = await request({ command: 'npm install left-pad', cwd });
        results.edit = await request({ method: 'item/fileChange/requestApproval', paths: [join(cwd, 'x.txt')], cwd });
        results.read = await request({ command: 'git status', cwd });
        await restored.promise;
        results.second = await request({ command: 'npm install lodash', cwd });
        results.queued = await request({ command: 'pip install requests', cwd });
        await retryAgain.promise;
        results.secondRetry = await request({ command: 'npm install lodash', cwd });
        return 'ok';
      },
    },
  });
  const { service, store, ws } = rt;
  const runner = service.runner;
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.tools();
  await orch.call('SpawnAgent', { handle: 'writer', cli: 'codex', brief: 'install things' });
  const held = (label) => waitFor(() => service.listPermissionRequests(ws.id)[0], { label });
  const readOnlyRefusal = (error) => error.code === 'operation_rejected' && error.data?.reason === 'read_only_ceiling';

  // A one-time grant cached while the ceiling was writable.
  const first = await held('first request');
  assert.equal(runner.settle(first.id, 'decline', 'test'), true);
  assert.equal(runner.grantOnce(first.id, 'test', first.agentId).retryNeeded, true);

  // The ceiling drops (no revoke pass yet): the grant is neither consumable nor re-issuable.
  store.updateWorkstream(ws.id, { autonomy: { memberCeiling: READ_ONLY } });
  assert.throws(() => runner.grantOnce(first.id, 'test', first.agentId), readOnlyRefusal);
  downgraded.resolve();
  const retry = await held('retry held instead of consuming the grant');
  assert.match(retry.summary, /npm install left-pad/);
  assert.equal(results.retry, undefined);
  assert.throws(() => service.grantAgentPermission(ws.id, retry.agentId, retry.id, { via: 'ui' }), readOnlyRefusal);
  await waitFor(() => results.read, { label: 'read-only steps' });
  assert.equal(results.retry.decision, 'decline', 'an approval refused by the ceiling declines the held request');
  assert.equal(results.edit.decision, 'decline');
  assert.match(results.edit.reason, /read-only/);
  assert.equal(results.read.decision, 'accept', 'true read-only operations are unaffected');

  // Writable again: a new grant and a queued write request, then the Orchestrator drops to read-only.
  store.updateWorkstream(ws.id, { autonomy: { memberCeiling: { policy: 'workspace-write', network: false } } });
  restored.resolve();
  const second = await held('second request');
  assert.equal(runner.settle(second.id, 'decline', 'test'), true);
  runner.grantOnce(second.id, 'test', second.agentId);
  const queued = await held('queued write request');
  assert.match(queued.summary, /pip install/);
  const sync = new WorkstreamSessionSync(service, () => null);
  sync.onSessionsChanged([{ id: 'orch-session', status: 'idle', policy: 'read-only', network: false, workstreamId: ws.id, sessionRole: 'orchestrator' }]);
  assert.equal(store.getWorkstream(ws.id).autonomy.memberCeiling.policy, 'read-only');
  await waitFor(() => results.queued, { label: 'queued request revoked' });
  assert.equal(results.queued.decision, 'decline');
  assert.equal(service.listPermissionRequests(ws.id).length, 0);

  // Even with the ceiling writable again, the revoked grant is gone: the retry asks once more.
  store.updateWorkstream(ws.id, { autonomy: { memberCeiling: { policy: 'workspace-write', network: false } } });
  retryAgain.resolve();
  const again = await held('retry after revoke');
  assert.match(again.summary, /npm install lodash/);
  assert.equal(runner.settle(again.id, 'decline', 'test'), true);
  await waitFor(() => results.secondRetry, { label: 'final retry settled' });
  assert.equal(results.secondRetry.decision, 'decline');
});
