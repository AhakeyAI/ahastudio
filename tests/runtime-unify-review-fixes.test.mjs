// Review fixes for the runtime unification (P1 / P2 / race): shutdown ordering, the nested member
// writer fence, atomic legacy import, coordinator wake cleanup and control-plane details.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { WorkstreamMeshStore } from '../dist-electron/workstream/workstream-mesh-store.js';
import { shutdownAgentPlatform } from '../dist-electron/workstream/workstream-session-sync.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';
import { makeRepo, makeRuntime, tmpDir, waitFor } from './helpers/workstream-harness.mjs';
import { join } from 'node:path';

/** A Swarm member driver whose OS exit only the test confirms; turns hang until the test ends them. */
class HeldDriver {
  constructor(spec) {
    this.spec = spec;
    this.provider = spec.cliId;
    this.alive = true;
    this.busy = false;
    this.closing = false;
    this.sessionId = null;
    this.latestTurnKey = null;
    this.turns = 0;
    this.exitConfirmed = new Promise((resolve) => { this.confirmExit = resolve; });
  }

  async open(input) { this.sessionId = input.resumeSessionId ?? `fake-${this.spec.memberName}`; return this.sessionId; }
  async startTurn({ turnKey }) { this.busy = true; this.latestTurnKey = turnKey; this.turns += 1; return { status: 'accepted' }; }
  async interrupt() { return false; }
  async waitForIdle() { return true; }
  read() { return null; }
  redactText(text) { return text; }
  async close() { this.alive = false; }
}

test('P1-1: app exit flushes Swarm member bookkeeping into the shared Workstream store before it closes', async (t) => {
  const root = tmpDir(t, 'aha-shutdown-order-');
  const wsRoot = join(root, 'workstreams');
  const open = () => {
    const store = new WorkstreamStore({ rootDir: () => wsRoot });
    store.load();
    const mesh = new WorkstreamMeshStore({ store, ownerFor: () => store.getDefaultWorkstreamId() });
    mesh.load();
    return { store, mesh };
  };
  const first = open();
  first.store.ensureUncategorizedWorkstream({ orchestratorCwd: root, cliId: 'codex' });
  const at = new Date().toISOString();
  first.mesh.insertSession({
    id: 'sw_exit', mode: 'swarm', phase: 'executing', title: 'exit', objective: 'o', repoRootPath: root, targetBranch: 'main',
    channels: [{ name: 'main', topic: '', createdBy: 'host', archived: false, createdAt: at }], peerWakeCounts: {},
    budget: { maxTurnsWarning: 40, totalTurns: 0, startedAt: at, warnedAt: null }, nextSeq: 1, coordinatorSeenSeq: 0, plan: null, createdAt: at, updatedAt: at, hostId: 'local',
  });
  first.mesh.insertMember({
    id: 'swm_live', swarmId: 'sw_exit', name: 'live', roleKind: 'member', state: 'working', cliId: 'codex', model: null, effort: null, readOnly: false,
    workspaceMode: 'worktree', cwd: root, worktreePath: root, branch: null, ownsBranch: false, baseCommit: null, channels: [], brief: 'b',
    providerSessionId: null, lastSeenSeq: 0, pendingWakeSeqs: [], lastOutcomeUnknown: false, lastError: null, lastTurnText: null,
    turnCount: 0, postsThisTurn: 0, createdAt: at, updatedAt: at, killedAt: null,
  });
  await first.store.flushDurable();
  // The member's process reports its exit only while the Swarm is being disposed (well after a
  // parallel Workstream shutdown would have closed the store).
  const swarm = {
    dispose: async () => {
      await delay(150);
      first.mesh.runMutation(() => {
        const member = first.mesh.getMember('swm_live');
        member.state = 'stopped';
        member.lastError = 'process exited during shutdown';
        member.lastOutcomeUnknown = true;
      });
    },
  };
  const warnings = [];
  await shutdownAgentPlatform({ swarm, swarmStore: first.mesh, workstream: { store: first.store }, warn: (m, e) => warnings.push([m, e]) });
  assert.deepEqual(warnings, []);

  const reopened = open();
  const agent = reopened.store.getAgent(reopened.store.getDefaultWorkstreamId(), 'swm_live');
  assert.equal(agent.mesh.state, 'stopped', 'the exit bookkeeping reached disk');
  assert.equal(agent.lastOutcomeUnknown, true, 'the I4 unknown flag survived the app exit');
  assert.equal(agent.lastError, 'process exited during shutdown');
  reopened.store.close();
});

test('P1-2: outcome checks, person acks and Workstream deletion wait for a nested member\'s OS exit', async (t) => {
  const root = tmpDir(t, 'aha-member-fence-');
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const mesh = new WorkstreamMeshStore({ store: rt.store, ownerFor: () => rt.ws.id });
  mesh.load();
  const drivers = [];
  const swarm = new SwarmService({
    store: mesh,
    launchDriver: (spec) => { const d = new HeldDriver(spec); drivers.push(d); return d; },
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    availableClis: () => ['codex'],
    exitConfirmMs: 150,
  });
  t.after(async () => { for (const d of drivers) d.confirmExit(); await swarm.dispose(); });
  rt.service.attachSwarm(swarm);
  const session = await swarm.createSwarm({ title: 'fence', objective: 'o', repoPath: repo });
  rt.store.linkSwarmSession(rt.ws.id, session.id);
  const coordinator = { swarmId: session.id, role: 'coordinator', name: 'coordinator', memberId: null };
  const member = await swarm.addMember(coordinator, { name: 'writer', cli: 'codex', brief: 'x' });
  await waitFor(() => drivers[0]?.turns === 1, { label: 'turn accepted' });
  drivers[0].spec.events.onExit('stdout closed', null);
  await waitFor(() => rt.store.getAgent(rt.ws.id, member.id)?.lastOutcomeUnknown, { label: 'unknown outcome' });
  assert.equal(swarm.hasLiveWriter(member.id), true);

  const user = rt.service.personCaller(rt.ws.id);
  const stillWriting = (error) => error.data?.reason === 'writer_still_running';
  await assert.rejects(rt.service.inspectAgentOutcome(user, { sessionId: member.id }), stillWriting);
  assert.throws(() => rt.service.acknowledgeUnknownOutcomeByPerson(rt.ws.id, member.id), stillWriting);
  await assert.rejects(rt.service.deleteWorkstream(rt.ws.id), (error) => ['writer_still_running', 'stop_unconfirmed'].includes(error.data?.reason));
  assert.ok(rt.store.getWorkstream(rt.ws.id), 'the Workstream is still there');

  drivers[0].confirmExit();
  await waitFor(() => !swarm.hasLiveWriter(member.id), { label: 'OS exit' });
  const inspected = await rt.service.inspectAgentOutcome(user, { sessionId: member.id });
  assert.ok(inspected.ackToken, 'inspection is allowed once the OS confirmed the exit');
  assert.equal(rt.service.acknowledgeUnknownOutcomeByPerson(rt.ws.id, member.id).lastOutcomeUnknown, false);
});
