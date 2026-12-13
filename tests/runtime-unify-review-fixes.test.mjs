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

// ---- P2-1 / P2-2: legacy import is atomic per Swarm, skips newer schemas, retries read-only owners.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SWARM_LEGACY_IMPORT_MARKER } from '../dist-electron/workstream/workstream-mesh-store.js';

const AT = '2026-12-01T00:00:00.000Z';
const legacySession = (id) => ({
  id, mode: 'swarm', phase: 'executing', title: id, objective: 'o', repoRootPath: '/repo', targetBranch: 'main',
  channels: [{ name: 'main', topic: '', createdBy: 'host', archived: false, createdAt: AT }], peerWakeCounts: {},
  budget: { maxTurnsWarning: 40, totalTurns: 0, startedAt: AT, warnedAt: null }, nextSeq: 2, coordinatorSessionId: null,
  coordinatorSeenSeq: 0, plan: null, createdAt: AT, updatedAt: AT, hostId: 'local',
});
const legacyMember = (id, swarmId) => ({
  id, swarmId, name: id.replace(/^swm_/, ''), roleKind: 'member', state: 'waiting', cliId: 'codex', model: null, effort: null, readOnly: false,
  workspaceMode: 'worktree', cwd: '/wt', worktreePath: '/wt', branch: null, ownsBranch: false, baseCommit: null, channels: [], brief: 'b',
  providerSessionId: null, lastSeenSeq: 0, pendingWakeSeqs: [], lastOutcomeUnknown: false, lastError: null, lastTurnText: null,
  turnCount: 0, postsThisTurn: 0, createdAt: AT, updatedAt: AT, killedAt: null,
});
const legacyPost = (swarmId, seq) => ({ seq, swarmId, channel: 'main', from: 'user', text: `post ${seq}`, mentions: [], channelMentions: [], refs: [], isDone: false, createdAt: AT });

function legacyEnv(t, { owner = () => null } = {}) {
  const root = tmpDir(t, 'aha-legacy-import-');
  const wsRoot = join(root, 'workstreams');
  const legacy = join(root, 'swarm-state.json');
  const open = () => {
    const store = new WorkstreamStore({ rootDir: () => wsRoot });
    store.load();
    const mesh = new WorkstreamMeshStore({ store, ownerFor: (s) => owner(store, s) ?? store.getDefaultWorkstreamId(), legacyFile: () => legacy });
    return { store, mesh, notice: mesh.load() };
  };
  const first = open();
  first.store.ensureUncategorizedWorkstream({ orchestratorCwd: root, cliId: 'codex' });
  const other = first.store.createWorkstream({ title: 'Other', orchestratorCwd: root });
  first.store.close();
  return { root, wsRoot, legacy, open, otherId: other.id, marker: join(wsRoot, SWARM_LEGACY_IMPORT_MARKER) };
}

test('P2-1: a legacy Swarm that cannot be imported leaves no partial records and stays pending', async (t) => {
  const env = legacyEnv(t);
  // An agent already uses the member's id: the import must fail before anything is written.
  const pre = env.open();
  const defId = pre.store.getDefaultWorkstreamId();
  pre.store.insertAgentRecord(defId, { ...pre.store.getAgent(defId, pre.store.getWorkstream(defId).orchestratorAgentId), id: 'swm_clash', role: 'task-agent', handle: 'clash' });
  pre.store.close();
  writeFileSync(env.legacy, JSON.stringify({
    version: 1,
    sessions: [legacySession('sw_bad'), legacySession('sw_good')],
    members: [legacyMember('swm_fine', 'sw_bad'), legacyMember('swm_clash', 'sw_bad'), legacyMember('swm_ok', 'sw_good')],
    posts: [legacyPost('sw_bad', 1), legacyPost('sw_good', 1)],
  }));
  const { store, mesh } = env.open();
  assert.equal(mesh.getSession('sw_bad'), undefined, 'no half-imported session');
  assert.equal(store.getAgent(defId, 'swm_fine'), undefined, 'no member of the failed Swarm was written');
  assert.equal(store.listBoardEvents(defId).filter((e) => e.swarmSessionId === 'sw_bad').length, 0, 'nor its posts');
  assert.ok(mesh.getSession('sw_good'), 'the other Swarm still imports');
  await store.flushDurable();
  store.close();
  const marker = JSON.parse(readFileSync(env.marker, 'utf8'));
  assert.deepEqual(marker.sessions, ['sw_good']);
  assert.deepEqual(marker.pending, ['sw_bad'], 'the failed Swarm is retried on a later start');
});

test('P2-2: a newer-schema legacy file is never imported and writes no marker', async (t) => {
  const env = legacyEnv(t);
  const text = JSON.stringify({ version: 99, sessions: [legacySession('sw_future')], members: [], posts: [] });
  writeFileSync(env.legacy, text);
  const { store, mesh, notice } = env.open();
  assert.match(notice, /newer schema/);
  assert.equal(mesh.getSession('sw_future'), undefined);
  store.close();
  assert.equal(existsSync(env.marker), false, 'a later build that understands it can still import it');
  assert.equal(readFileSync(env.legacy, 'utf8'), text);
});

test('P2-2: Swarms skipped for a read-only owner stay pending and import once it accepts writes', async (t) => {
  const env = legacyEnv(t, { owner: (store, s) => (s.id === 'sw_later' ? store.listWorkstreams().find((w) => w.title === 'Other')?.id : null) });
  writeFileSync(env.legacy, JSON.stringify({
    version: 1, sessions: [legacySession('sw_now'), legacySession('sw_later')],
    members: [legacyMember('swm_now', 'sw_now'), legacyMember('swm_later', 'sw_later')], posts: [],
  }));
  const file = join(env.wsRoot, env.otherId, 'workstream.json');
  const original = readFileSync(file, 'utf8');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(original), version: 99 }));
  const first = env.open();
  assert.ok(first.mesh.getSession('sw_now'));
  assert.equal(first.mesh.getSession('sw_later'), undefined, 'not imported into a read-only Workstream');
  await first.store.flushDurable();
  first.store.close();
  assert.deepEqual(JSON.parse(readFileSync(env.marker, 'utf8')).pending, ['sw_later']);

  writeFileSync(file, original);
  const second = env.open();
  assert.equal(second.mesh.ownerOf('sw_later'), env.otherId, 'retried once the owner is writable');
  assert.equal(second.mesh.listSessions().filter((s) => s.id === 'sw_now').length, 1, 'already imported Swarms are not imported again');
  await second.store.flushDurable();
  second.store.close();
  const marker = JSON.parse(readFileSync(env.marker, 'utf8'));
  assert.deepEqual(marker.pending, []);
  assert.deepEqual(marker.sessions.sort(), ['sw_later', 'sw_now']);
});

// ---- P2-3: an unbound or removed Swarm never wakes its old conversation.

import { SystemWakeQueue } from '../dist-electron/agent-runtime/wake-queue.js';
import { SwarmCoordinatorWakes, swarmCoordinatorWakeKey } from '../dist-electron/swarm/swarm-coordinator.js';
import { SwarmStore } from '../dist-electron/swarm/swarm-store.js';

test('P2-3: unbinding or removing a Swarm drops the old conversation\'s queued wakes', async (t) => {
  const root = tmpDir(t, 'aha-unbind-wake-');
  const repo = makeRepo(root);
  const store = new SwarmStore();
  store.load();
  let wakesRef;
  const service = new SwarmService({
    store, launchDriver: () => { throw new Error('no members'); }, endpointUrl: () => 'http://127.0.0.1:1/swarm', availableClis: () => ['codex'],
    onChanged: (id) => wakesRef?.notify(id),
  });
  const queue = new SystemWakeQueue({ windowMs: 80 });
  const woken = [];
  wakesRef = new SwarmCoordinatorWakes({ service, queue, isIdle: () => true, wake: async (sessionId, prompt) => { woken.push({ sessionId, prompt }); return { status: 'accepted' }; } });
  t.after(async () => { wakesRef.dispose(); queue.close(); await service.dispose(); });
  const user = (swarmId) => ({ swarmId, role: 'user', name: 'user', memberId: null });

  const unbound = await service.createSwarm({ title: 'unbound', objective: 'o', repoPath: repo, coordinatorSessionId: 'conv-old' });
  service.postMessage(user(unbound.id), { text: '@coordinator before unbind' });
  assert.equal(queue.pending(swarmCoordinatorWakeKey('conv-old')).length, 1);
  service.bindCoordinatorSession(unbound.id, null);
  assert.equal(queue.pending(swarmCoordinatorWakeKey('conv-old')).length, 0, 'the old queue is dropped on unbind');

  const removed = await service.createSwarm({ title: 'removed', objective: 'o', repoPath: repo, coordinatorSessionId: 'conv-gone' });
  service.postMessage(user(removed.id), { text: '@coordinator before removal' });
  assert.equal(await service.removeSession(removed.id), true);
  assert.equal(queue.pending(swarmCoordinatorWakeKey('conv-gone')).length, 0, 'and on removal');

  // Even an event that slipped into a queue goes stale once its Swarm is rebound elsewhere.
  const rebound = await service.createSwarm({ title: 'rebound', objective: 'o', repoPath: repo, coordinatorSessionId: 'conv-a' });
  const kept = await service.createSwarm({ title: 'kept', objective: 'o', repoPath: repo, coordinatorSessionId: 'conv-a' });
  service.postMessage(user(rebound.id), { text: '@coordinator for a' });
  service.bindCoordinatorSession(rebound.id, 'conv-b');
  assert.ok(kept, 'conv-a still coordinates another Swarm, so its queue stays');
  await delay(250);
  assert.equal(woken.filter((w) => w.sessionId === 'conv-old' || w.sessionId === 'conv-gone').length, 0);
  assert.equal(woken.filter((w) => w.sessionId === 'conv-a' && /for a/.test(w.prompt)).length, 0, 'the rebound Swarm never wakes conv-a');
});

// ---- P2-5: control-plane details.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js';
import { AgentTokenTable } from '../dist-electron/agent-runtime/token-table.js';
import { swarmControlMount } from '../dist-electron/swarm/swarm-http.js';
import { OrchestrationError } from '../dist-electron/orchestration/orchestration-types.js';

const AGENT_MCP = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

function mcpCall(env, tool) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [AGENT_MCP], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const line = buffer.split('\n').find((l) => l.includes('"id":2'));
      if (line) { child.kill(); resolve(JSON.parse(line).result); }
    });
    child.on('error', reject);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: {} } })}\n`);
  });
}

test('P2-5: a refused Swarm caller gets the plain-text error even without a context; Swarm error data is token-scrubbed', async (t) => {
  const table = new AgentTokenTable();
  const tokens = table.scope('swarm');
  const token = tokens.issue({ name: 'writer' });
  const server = new AgentControlPlaneServer();
  const base = swarmControlMount({ authenticate: (tok) => tokens.lookup(tok) });
  server.mount({
    ...base,
    dispatch: async () => { throw new OrchestrationError('operation_rejected', 'refused', { echo: `token was ${token}` }); },
  });
  await server.listen();
  t.after(() => server.close());

  const unauthorized = await mcpCall({ AHA_AGENT_URL: server.url('swarm'), AHA_AGENT_TOKEN: 'f'.repeat(64) }, 'post_message');
  assert.equal(unauthorized.isError, true);
  assert.equal(unauthorized.content[0].text, 'Error: Unauthorized', 'Swarm callers expect `Error: <msg>`, not JSON');

  const res = await fetch(`${server.url('swarm')}/post_message`, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: '{}' });
  const body = await res.json();
  assert.equal(res.status, 409);
  assert.equal(JSON.stringify(body).includes(token), false, 'the caller token never comes back in error data');
  assert.match(body.data.echo, /\[redacted\]/);
});
