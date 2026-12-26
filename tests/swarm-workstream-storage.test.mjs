// Runtime Swarms: one member per agent, one Board row per post, no legacy import.
import { runtimeStore } from './helpers/sqlite-runtime.mjs';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { RuntimeSwarms } from '../dist-electron/workstream/runtime-swarms.js';
import { makeRepo, makeRuntime, tmpDir } from './helpers/workstream-harness.mjs';

function session(id, extra = {}) {
  const at = '2026-12-01T00:00:00.000Z';
  return {
    id, mode: 'swarm', phase: 'executing', title: id, objective: 'o', repoRootPath: '/repo', targetBranch: 'main',
    channels: [{ name: 'main', topic: '', createdBy: 'host', archived: false, createdAt: at }], peerWakeCounts: {},
    budget: { maxTurnsWarning: 40, totalTurns: 0, startedAt: at, warnedAt: null }, nextSeq: 1, coordinatorSessionId: null,
    coordinatorSeenSeq: 0, plan: null, createdAt: at, updatedAt: at, hostId: 'local', ...extra,
  };
}

function member(id, swarmId, state = 'waiting', extra = {}) {
  const at = '2026-12-01T00:00:00.000Z';
  return {
    id, swarmId, name: id.replace(/^swm_/, ''), roleKind: 'member', state, cliId: 'codex', model: null, effort: null, readOnly: false,
    workspaceMode: 'worktree', cwd: '/wt', worktreePath: '/wt', branch: null, ownsBranch: false, baseCommit: null, channels: [], brief: 'b',
    providerSessionId: null, lastSeenSeq: 0, pendingWakeSeqs: [], lastOutcomeUnknown: false, lastError: null, lastTurnText: null,
    turnCount: 0, postsThisTurn: 0, createdAt: at, updatedAt: at, killedAt: null, ...extra,
  };
}

async function setup(t) {
  const root = tmpDir(t, 'aha-mesh-store-');
  const userData = join(root, 'userData');
  const wsRoot = join(userData, 'workstreams');
  const legacy = join(userData, 'swarm-state.json');
  const owners = {};
  const open = async () => {
    const store = await runtimeStore(t, root);
    const mesh = new RuntimeSwarms({
      store,
      ownerFor: (s) => store.listWorkstreams().find((ws) => ws.swarmSessionIds.includes(s.id))?.id ?? owners[s.coordinatorSessionId] ?? store.getDefaultWorkstreamId(),
    });
    await mesh.hydrate();
    return { store, mesh };
  };
  const first = await open();
  const def = first.store.ensureUncategorizedWorkstream({ orchestratorCwd: root, cliId: 'codex' });
  const feature = first.store.createWorkstream({ title: 'Feature', orchestratorCwd: root });
  await first.store.flushDurable();
  first.store.close();
  return { root, userData, wsRoot, legacy, owners, open, defId: def.id ?? first.store.getDefaultWorkstreamId(), featureId: feature.id };
}

test('a Swarm is one set of Workstream records: session in swarms, members as agents, posts as board events', async (t) => {
  const env = await setup(t);
  env.owners['conv-feature'] = env.featureId;
  const { store, mesh } = await env.open();
  mesh.insertSession(session('sw_conv', { coordinatorSessionId: 'conv-feature' }));
  const m = member('swm_writer', 'sw_conv');
  mesh.insertMember(m);
  mesh.runMutation(() => {
    m.state = 'working';
    m.pendingWakeSeqs = [1];
    mesh.appendPost(mesh.getSession('sw_conv'), { channel: 'main', from: 'user', text: '@writer go', mentions: ['writer'], channelMentions: [], refs: [], isDone: false });
  });
  assert.equal(mesh.ownerOf('sw_conv'), env.featureId);
  const agent = store.getAgent(env.featureId, 'swm_writer');
  assert.equal(agent.role, 'swarm-member');
  assert.equal(agent.swarmMemberId, 'swm_writer', 'the member is its own agent record (no mirror)');
  assert.equal(agent.status, 'running', 'the Workstream run state follows the protocol state');
  assert.equal(agent.mesh.state, 'working');
  assert.equal(store.listAgents(env.featureId).filter((a) => a.role === 'swarm-member').length, 1);
  const events = store.listBoardEvents(env.featureId).filter((e) => e.kind === 'swarm-post');
  assert.equal(events.length, 1);
  assert.equal(events[0].post.text, '@writer go');
  assert.equal(events[0].swarmSeq, 1);
  await store.flushDurable();
  assert.deepEqual((await store.db.listSwarms({ workstreamId: env.featureId })).map(s => s.id), ['sw_conv']);
  assert.deepEqual((await store.db.getWorkstream({ id: env.featureId })).swarmSessionIds, [], 'plain is not nested');
  store.close();

  const reopened = await env.open();
  const back = reopened.mesh.getMember('swm_writer');
  assert.equal(back.state, 'stopped', 'no process survives a restart');
  assert.equal(back.lastOutcomeUnknown, true, 'a mid-turn member is flagged unknown (I4)');
  assert.equal(reopened.store.getAgent(env.featureId, 'swm_writer').status, 'idle');
  assert.deepEqual(reopened.mesh.listPosts('sw_conv').map((p) => [p.seq, p.text]), [[1, '@writer go']]);
  assert.equal(reopened.mesh.getSession('sw_conv').nextSeq, 2);
  const view = structuredClone(back);
  assert.equal(view.name, 'writer', 'member views clone like plain objects');
  reopened.store.close();
});

test('remote mesh identity, revoked permissions and per-turn receipts survive restart', async (t) => {
  const env = await setup(t);
  const { store, mesh } = await env.open();
  mesh.insertSession(session('sw_remote'));
  const remote = member('swm_remote', 'sw_remote', 'working', {
    remoteDeviceId: 'B', remoteOrigin: 'owner', remoteAttemptId: 'attempt', remoteTaskId: 'remote-task', remoteReceiptKeys: ['first'],
  });
  mesh.insertMember(remote);
  mesh.runMutation(() => {
    remote.remotePermissionRevoked = true;
    remote.remoteReceiptKeys = [...remote.remoteReceiptKeys, 'second'];
  });
  assert.equal(store.getAgent(env.defId, remote.id).remotePermissionRevoked, true);
  await store.flushDurable();
  store.close();

  const reopened = await env.open();
  const back = reopened.mesh.getMember(remote.id);
  assert.equal(back.remoteTaskId, 'remote-task');
  assert.equal(back.state, 'working');
  assert.equal(back.lastOutcomeUnknown, false);
  assert.equal(back.remotePermissionRevoked, true);
  assert.deepEqual(back.remoteReceiptKeys, ['first', 'second']);
  reopened.store.close();
});

test('deleting a Workstream retires and removes the plain Swarms it owns, and never recreates its folder', async (t) => {
  const { SwarmService } = await import('../dist-electron/swarm/swarm-service.js');
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const victim = rt.store.createWorkstream({ title: 'Doomed', goal: 'g', repos: [{ rootPath: repo, label: 'app' }] });
  const mesh = new RuntimeSwarms({ store: rt.store, ownerFor: () => victim.id });
  await mesh.hydrate();
  const swarm = new SwarmService({ store: mesh, launchDriver: () => { throw new Error('no members here'); }, endpointUrl: () => 'http://127.0.0.1:1/swarm', availableClis: () => ['codex'] });
  t.after(() => swarm.dispose());
  rt.service.attachSwarm(swarm);
  const plain = await swarm.createSwarm({ title: 'plain', objective: 'o', repoPath: repo, coordinatorSessionId: 'conv-1' });
  assert.equal(mesh.ownerOf(plain.id), victim.id);
  await rt.service.deleteWorkstream(victim.id);
  assert.equal(mesh.getSession(plain.id), undefined, 'an owned plain Swarm goes with its Workstream');
  await assert.rejects(swarm.createSwarm({ title: 'later', objective: 'o', repoPath: repo }), /Workstream 不存在/, 'a removed Workstream owns nothing new');
  await rt.store.flushDurable();
  assert.equal(await rt.store.db.getWorkstream({ id: victim.id }), null);
  assert.equal(existsSync(join(root, 'shared-space', victim.id)), false);
});
