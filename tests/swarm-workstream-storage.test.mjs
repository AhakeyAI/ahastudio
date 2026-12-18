// P2: a Swarm lives in its owning Workstream's records: the session in `workstream.json` `swarms`,
// each member as a `swarm-member` agent (`mesh` holds the protocol fields), each post as a board
// event. The legacy `swarm-state.json` is imported read-only once and never written, moved or deleted.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import { SWARM_LEGACY_IMPORT_MARKER, WorkstreamMeshStore } from '../dist-electron/workstream/workstream-mesh-store.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';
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

const post = (swarmId, seq, text) => ({ seq, swarmId, channel: 'main', from: 'user', text, mentions: [], channelMentions: [], refs: [], isDone: false, createdAt: '2026-12-01T00:00:00.000Z' });

function setup(t) {
  const root = tmpDir(t, 'aha-mesh-store-');
  const userData = join(root, 'userData');
  const wsRoot = join(userData, 'workstreams');
  const legacy = join(userData, 'swarm-state.json');
  const owners = {};
  const open = () => {
    const store = new WorkstreamStore({ rootDir: () => wsRoot });
    store.load();
    const mesh = new WorkstreamMeshStore({
      store,
      ownerFor: (s) => store.listWorkstreams().find((ws) => ws.swarmSessionIds.includes(s.id))?.id ?? owners[s.coordinatorSessionId] ?? store.getDefaultWorkstreamId(),
      legacyFile: () => legacy,
    });
    return { store, mesh, notice: mesh.load() };
  };
  const first = open();
  const def = first.store.ensureUncategorizedWorkstream({ orchestratorCwd: root, cliId: 'codex' });
  const feature = first.store.createWorkstream({ title: 'Feature', orchestratorCwd: root });
  first.store.close();
  return { root, userData, wsRoot, legacy, owners, open, defId: def.id ?? first.store.getDefaultWorkstreamId(), featureId: feature.id };
}

test('a Swarm is one set of Workstream records: session in swarms, members as agents, posts as board events', async (t) => {
  const env = setup(t);
  env.owners['conv-feature'] = env.featureId;
  const { store, mesh } = env.open();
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
  const persisted = JSON.parse(readFileSync(join(env.wsRoot, env.featureId, 'workstream.json'), 'utf8'));
  assert.equal(persisted.version, 2);
  assert.deepEqual(persisted.swarms.map((s) => s.id), ['sw_conv']);
  store.close();

  const reopened = env.open();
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
  const env = setup(t);
  const { store, mesh } = env.open();
  mesh.insertSession(session('sw_remote'));
  const remote = member('swm_remote', 'sw_remote', 'working', {
    remoteTaskId: 'remote-task', remoteReceiptKeys: ['first'],
  });
  mesh.insertMember(remote);
  mesh.runMutation(() => {
    remote.remotePermissionRevoked = true;
    remote.remoteReceiptKeys = [...remote.remoteReceiptKeys, 'second'];
  });
  assert.equal(store.getAgent(env.defId, remote.id).remotePermissionRevoked, true);
  await store.flushDurable();
  store.close();

  const reopened = env.open();
  const back = reopened.mesh.getMember(remote.id);
  assert.equal(back.remoteTaskId, 'remote-task');
  assert.equal(back.state, 'working');
  assert.equal(back.lastOutcomeUnknown, false);
  assert.equal(back.remotePermissionRevoked, true);
  assert.deepEqual(back.remoteReceiptKeys, ['first', 'second']);
  reopened.store.close();
});

test('the legacy swarm-state.json is imported read-only once; an old bridge mirror merges into the member', async (t) => {
  const env = setup(t);
  // An older build mirrored the nested member into the Feature Workstream and projected one post.
  const pre = env.open();
  pre.store.linkSwarmSession(env.featureId, 'sw_nested');
  pre.store.insertAgent(env.featureId, { role: 'swarm-member', title: '@writer（nested）', handle: 'writer', cliId: 'codex', readOnly: false, cwd: '/wt', swarmSessionId: 'sw_nested', swarmMemberId: 'swm_writer' });
  pre.store.appendBoardEvent(env.featureId, { kind: 'swarm-post', channel: 'main', from: 'user', summary: 'first (projected)', swarmSessionId: 'sw_nested', swarmSeq: 1, refs: [] });
  pre.store.close();
  const legacyText = `${JSON.stringify({
    version: 1,
    sessions: [session('sw_nested', { nextSeq: 3 }), session('sw_plain')],
    members: [member('swm_writer', 'sw_nested', 'working'), member('swm_old', 'sw_plain')],
    posts: [post('sw_nested', 1, 'first'), post('sw_nested', 2, 'second'), post('sw_plain', 1, 'plain post')],
  })}\n`;
  writeFileSync(env.legacy, legacyText);

  const { store, mesh, notice } = env.open();
  assert.match(notice, /Imported 2 Swarm/);
  assert.equal(mesh.ownerOf('sw_nested'), env.featureId);
  assert.equal(mesh.ownerOf('sw_plain'), env.defId);
  const writers = store.listAgents(env.featureId, { includeArchived: true }).filter((a) => a.swarmMemberId === 'swm_writer');
  assert.equal(writers.length, 1, 'the mirror and the member became one record');
  assert.equal(writers[0].id, 'swm_writer');
  assert.equal(writers[0].handle, 'writer', 'it keeps the handle the person knew');
  assert.equal(writers[0].lastOutcomeUnknown, true);
  assert.deepEqual(mesh.listPosts('sw_nested').map((p) => [p.seq, p.text]), [[1, 'first (projected)'], [2, 'second']], 'projected posts are not duplicated');
  assert.equal(store.listBoardEvents(env.featureId).filter((e) => e.kind === 'swarm-post').length, 2);
  await store.flushDurable();
  store.close();
  assert.equal(readFileSync(env.legacy, 'utf8'), legacyText, 'the legacy file is never written');
  assert.equal(existsSync(`${env.legacy}.bak`), false, 'nor backed up or rotated');
  assert.deepEqual(JSON.parse(readFileSync(join(env.wsRoot, SWARM_LEGACY_IMPORT_MARKER), 'utf8')).sessions.sort(), ['sw_nested', 'sw_plain']);

  const second = env.open();
  assert.equal(second.notice, null, 'never imported twice');
  second.mesh.removeSession('sw_plain');
  await second.store.flushDurable();
  second.store.close();
  const third = env.open();
  assert.equal(third.mesh.getSession('sw_plain'), undefined);
  assert.ok(third.mesh.getSession('sw_nested'));
  third.store.close();
});

test('Swarms of a read-only Workstream refuse writes and get no recovery side effects', async (t) => {
  const env = setup(t);
  const { store, mesh } = env.open();
  mesh.insertSession(session('sw_ro'));
  mesh.insertMember(member('swm_ro', 'sw_ro', 'working'));
  await store.flushDurable();
  store.close();
  // A newer build bumped this Workstream's schema.
  const file = join(env.wsRoot, env.defId, 'workstream.json');
  const newer = JSON.parse(readFileSync(file, 'utf8'));
  newer.version = 99;
  writeFileSync(file, JSON.stringify(newer));
  const text = readFileSync(file, 'utf8');
  const reopened = env.open();
  assert.equal(reopened.mesh.isSessionReadOnly('sw_ro'), true);
  assert.equal(reopened.mesh.getMember('swm_ro').state, 'working', 'no recovery on a read-only Workstream');
  assert.throws(() => reopened.mesh.runMutation(() => { reopened.mesh.getMember('swm_ro').state = 'stopped'; }), (error) => error.code === 'state_read_only');
  assert.throws(() => reopened.mesh.getSession('sw_ro').nextSeq = 5, TypeError);
  await reopened.store.flushDurable();
  reopened.store.close();
  assert.equal(readFileSync(file, 'utf8'), text);
});

test('deleting a Workstream retires and removes the plain Swarms it owns, and never recreates its folder', async (t) => {
  const { SwarmService } = await import('../dist-electron/swarm/swarm-service.js');
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const victim = rt.store.createWorkstream({ title: 'Doomed', goal: 'g', repos: [{ rootPath: repo, label: 'app' }] });
  const mesh = new WorkstreamMeshStore({ store: rt.store, ownerFor: () => victim.id });
  mesh.load();
  const swarm = new SwarmService({ store: mesh, launchDriver: () => { throw new Error('no members here'); }, endpointUrl: () => 'http://127.0.0.1:1/swarm', availableClis: () => ['codex'] });
  t.after(() => swarm.dispose());
  rt.service.attachSwarm(swarm);
  const plain = await swarm.createSwarm({ title: 'plain', objective: 'o', repoPath: repo, coordinatorSessionId: 'conv-1' });
  assert.equal(mesh.ownerOf(plain.id), victim.id);
  await rt.service.deleteWorkstream(victim.id);
  assert.equal(mesh.getSession(plain.id), undefined, 'an owned plain Swarm goes with its Workstream');
  await assert.rejects(swarm.createSwarm({ title: 'later', objective: 'o', repoPath: repo }), /没有可写的 Workstream/, 'a removed Workstream owns nothing new');
  await rt.store.flushDurable();
  assert.equal(existsSync(rt.store.workstreamDir(victim.id)), false, 'the removed folder is never written again');
  rmSync(join(root, 'nothing'), { force: true });
});
