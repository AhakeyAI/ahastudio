// U4: every Swarm belongs to a Workstream and lives in that Workstream's folder (`swarms.json`); the
// legacy `swarm-state.json` is imported read-only once and never written, moved or deleted.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { SWARM_LEGACY_IMPORT_MARKER, SwarmStore, WORKSTREAM_SWARMS_FILENAME } from '../dist-electron/swarm/swarm-store.js';

function session(id, extra = {}) {
  const at = '2026-12-01T00:00:00.000Z';
  return {
    id, mode: 'swarm', phase: 'executing', title: id, objective: 'o', repoRootPath: '/repo', targetBranch: 'main',
    channels: [{ name: 'main', topic: '', createdBy: 'host', archived: false, createdAt: at }], peerWakeCounts: {},
    budget: { maxTurnsWarning: 40, totalTurns: 0, startedAt: at, warnedAt: null }, nextSeq: 1, coordinatorSessionId: null,
    coordinatorSeenSeq: 0, plan: null, createdAt: at, updatedAt: at, hostId: 'local', ...extra,
  };
}

function member(id, swarmId, state = 'waiting') {
  const at = '2026-12-01T00:00:00.000Z';
  return {
    id, swarmId, name: id, roleKind: 'member', state, cliId: 'codex', model: null, effort: null, readOnly: false, workspaceMode: 'worktree',
    cwd: '/wt', worktreePath: '/wt', branch: null, ownsBranch: false, baseCommit: null, channels: [], brief: 'b', providerSessionId: null,
    lastSeenSeq: 0, pendingWakeSeqs: [], lastOutcomeUnknown: false, lastError: null, lastTurnText: null, turnCount: 0, postsThisTurn: 0,
    createdAt: at, updatedAt: at, killedAt: null,
  };
}

function setup(t, { readOnly = [], owners = {} } = {}) {
  const userData = mkdtempSync(join(tmpdir(), 'aha-swarm-ws-storage-'));
  t.after(() => rmSync(userData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const root = join(userData, 'workstreams');
  const ids = ['ws_default', 'ws_feature', 'ws_newer'];
  for (const id of ids) mkdirSync(join(root, id), { recursive: true });
  const nested = { ws_feature: ['sw_nested'] };
  const placement = () => ({
    rootDir: () => root,
    workstreamDir: (id) => join(root, id),
    workstreamIds: () => ids,
    isWorkstreamReadOnly: (id) => readOnly.includes(id),
    ownerFor: (s) => Object.keys(nested).find((ws) => nested[ws].includes(s.id)) ?? owners[s.coordinatorSessionId] ?? 'ws_default',
    legacyFile: () => join(userData, 'swarm-state.json'),
  });
  return { userData, root, placement, open: () => { const store = SwarmStore.inWorkstreams(placement()); store.load(); return store; } };
}

test('new Swarms persist in their owning Workstream folder and reload from there', async (t) => {
  const { root, open } = setup(t, { owners: { 'conv-feature': 'ws_feature' } });
  const store = open();
  store.insertSession(session('sw_plain'));
  store.insertSession(session('sw_conv', { coordinatorSessionId: 'conv-feature' }));
  store.insertMember(member('m1', 'sw_conv', 'working'));
  store.runMutation(() => store.appendPost(store.getSession('sw_conv'), { channel: 'main', from: 'user', text: 'hi', mentions: [], channelMentions: [], refs: [], isDone: false }));
  await store.flushDurable();
  store.close();
  assert.equal(store.ownerOf('sw_plain'), 'ws_default');
  assert.equal(store.ownerOf('sw_conv'), 'ws_feature');
  const featureFile = JSON.parse(readFileSync(join(root, 'ws_feature', WORKSTREAM_SWARMS_FILENAME), 'utf8'));
  assert.deepEqual(featureFile.sessions.map((s) => s.id), ['sw_conv']);
  assert.deepEqual(featureFile.members.map((m) => m.id), ['m1']);
  assert.equal(featureFile.posts.length, 1);

  const reopened = open();
  assert.deepEqual(reopened.listSessions().map((s) => s.id).sort(), ['sw_conv', 'sw_plain']);
  assert.equal(reopened.getMember('m1').state, 'stopped', 'no process survives a restart');
  assert.equal(reopened.getMember('m1').lastOutcomeUnknown, true, 'a mid-turn member is flagged unknown (I4)');
  assert.deepEqual(reopened.sessionsOwnedBy('ws_feature').map((s) => s.id), ['sw_conv']);
  reopened.close();
});

test('the legacy swarm-state.json is imported read-only exactly once and stays byte-identical', async (t) => {
  const { userData, root, open } = setup(t);
  const legacy = join(userData, 'swarm-state.json');
  const legacyText = `${JSON.stringify({
    version: 1,
    sessions: [session('sw_nested'), session('sw_old')],
    members: [member('m_nested', 'sw_nested', 'working'), member('m_old', 'sw_old')],
    posts: [{ seq: 1, swarmId: 'sw_old', channel: 'main', from: 'user', text: 'legacy post', mentions: [], channelMentions: [], refs: [], isDone: false, createdAt: '2026-12-01T00:00:00.000Z' }],
  })}\n`;
  writeFileSync(legacy, legacyText);
  const store = open();
  assert.equal(store.ownerOf('sw_nested'), 'ws_feature', 'a nested Swarm goes to the Workstream that lists it');
  assert.equal(store.ownerOf('sw_old'), 'ws_default', 'a plain one goes to the default Workstream');
  assert.equal(store.getMember('m_nested').lastOutcomeUnknown, true);
  assert.equal(store.listPosts('sw_old')[0].text, 'legacy post');
  await store.flushDurable();
  store.close();
  assert.equal(readFileSync(legacy, 'utf8'), legacyText, 'the legacy file is never written');
  assert.equal(existsSync(join(userData, 'swarm-state.json.bak')), false, 'nor backed up or rotated');
  const marker = JSON.parse(readFileSync(join(root, SWARM_LEGACY_IMPORT_MARKER), 'utf8'));
  assert.deepEqual(marker.sessions.sort(), ['sw_nested', 'sw_old']);

  // Removing an imported Swarm never brings it back from the legacy file.
  const second = open();
  second.removeSession('sw_old');
  await second.flushDurable();
  second.close();
  const third = open();
  assert.equal(third.getSession('sw_old'), undefined);
  assert.ok(third.getSession('sw_nested'));
  third.close();
});

test('Swarms of a newer-version Workstream open read-only and are never written', async (t) => {
  const { root, open } = setup(t, { readOnly: ['ws_newer'], owners: { 'conv-newer': 'ws_newer' } });
  const file = join(root, 'ws_newer', WORKSTREAM_SWARMS_FILENAME);
  const text = `${JSON.stringify({ version: 1, sessions: [session('sw_ro')], members: [member('m_ro', 'sw_ro', 'working')], posts: [] })}\n`;
  writeFileSync(file, text);
  const store = open();
  assert.equal(store.isSessionReadOnly('sw_ro'), true);
  assert.equal(store.getMember('m_ro').state, 'working', 'no recovery side effects on a read-only Workstream');
  assert.throws(() => store.runMutation(() => { store.getMember('m_ro').state = 'stopped'; }), (error) => error.code === 'state_read_only');
  assert.throws(() => store.insertSession(session('sw_new', { coordinatorSessionId: 'conv-newer' })), (error) => error.code === 'state_read_only');
  store.insertSession(session('sw_ok'));
  await store.flushDurable();
  store.close();
  assert.equal(readFileSync(file, 'utf8'), text);
});

test('forgetWorkstream drops its Swarms and never recreates the removed folder', async (t) => {
  const { root, open } = setup(t, { owners: { 'conv-feature': 'ws_feature' } });
  const store = open();
  store.insertSession(session('sw_gone', { coordinatorSessionId: 'conv-feature' }));
  store.removeSession('sw_gone');
  await store.forgetWorkstream('ws_feature');
  rmSync(join(root, 'ws_feature'), { recursive: true, force: true });
  store.insertSession(session('sw_other'));
  await store.flushDurable();
  store.close();
  assert.equal(existsSync(join(root, 'ws_feature')), false);
  assert.deepEqual(store.sessionsOwnedBy('ws_feature'), []);
});

test('deleting a Workstream retires and removes the plain Swarms it owns, and never recreates its folder', async (t) => {
  const { SwarmService } = await import('../dist-electron/swarm/swarm-service.js');
  const { makeRepo, makeRuntime, tmpDir } = await import('./helpers/workstream-harness.mjs');
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const rt = await makeRuntime(t, { root, repo });
  const victim = rt.store.createWorkstream({ title: 'Doomed', goal: 'g', repos: [{ rootPath: repo, label: 'app' }] });
  const swarmStore = SwarmStore.inWorkstreams({
    rootDir: () => rt.store.rootDir(),
    workstreamDir: (id) => rt.store.workstreamDir(id),
    workstreamIds: () => rt.store.listWorkstreams().map((ws) => ws.id),
    isWorkstreamReadOnly: (id) => rt.store.isWorkstreamReadOnly(id),
    ownerFor: () => victim.id,
  });
  swarmStore.load();
  const swarm = new SwarmService({ store: swarmStore, launchDriver: () => { throw new Error('no members here'); }, endpointUrl: () => 'http://127.0.0.1:1/swarm', availableClis: () => ['codex'] });
  t.after(() => swarm.dispose());
  rt.service.attachSwarm(swarm);
  const plain = await swarm.createSwarm({ title: 'plain', objective: 'o', repoPath: repo, coordinatorSessionId: 'conv-1' });
  await swarmStore.flushDurable();
  assert.equal(swarmStore.ownerOf(plain.id), victim.id);
  assert.ok(existsSync(join(rt.store.workstreamDir(victim.id), WORKSTREAM_SWARMS_FILENAME)));

  await rt.service.deleteWorkstream(victim.id);
  assert.equal(swarmStore.getSession(plain.id), undefined, 'an owned plain Swarm goes with its Workstream');
  await assert.rejects(swarm.createSwarm({ title: 'later', objective: 'o', repoPath: repo }), /没有可写的 Workstream/, 'a removed Workstream owns nothing new');
  await swarmStore.flushDurable();
  assert.equal(existsSync(rt.store.workstreamDir(victim.id)), false, 'the removed folder is never written again');
});
