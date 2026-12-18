import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DurableTimelines, TimelineJournal } from '../dist-electron/agent-runtime/timeline-journal.js';
import { questions, runtime, smoke } from './helpers/p3b-smoke.mjs';
import { insertTestMember } from './helpers/sqlite-runtime.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-p3b-'));
  let rt;
  t.after(async () => {
    try { await rt?.close(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  return { root, async open() { await rt?.close(); rt = await runtime(root); return rt; } };
}

test('P3B: real reopen keeps every domain and ignores malformed legacy stores', async t => {
  const { root } = fixture(t);
  const legacy = ['workstreams/index.json', 'workstreams/ws_default/workstream.json', 'workstreams/ws_default/board.jsonl', 'swarm-state.json', 'orchestration-state.json'];
  mkdirSync(join(root, 'workstreams/ws_default'), { recursive: true });
  for (const file of legacy) writeFileSync(join(root, file), 'not JSON');
  await smoke(root, 'create');
  await smoke(root, 'read');
  for (const file of legacy) assert.equal(readFileSync(join(root, file), 'utf8'), 'not JSON');
  assert.equal(existsSync(join(root, 'profile/workstreams')), false);
});

test('P3B: forward, backward and filtered cursors retain Board >2000 and AskUser >200, including equal timestamps', async t => {
  const f = fixture(t);
  const { store, service } = await f.open();
  const ws = store.createWorkstream({ title: 'Pages', orchestratorCwd: f.root });
  for (let i = 1; i <= 2010; i++) store.appendBoardEvent(ws.id, { kind: 'agent-message', from: 'user', channel: i % 73 ? 'main' : 'rare', summary: `note ${i}` });
  const expected = new Set();
  for (let i = 0; i < 215; i++) {
    const { item } = service.askUser.enqueue(ws.id, { askedByAgentId: ws.orchestratorAgentId, questions });
    if (i % 2 === 0) service.askUser.dismiss(ws.id, item.id);
    expected.add(item.id);
  }
  const reopened = await f.open();
  assert.equal(reopened.service.askUser.listPending(ws.id).length, 107);
  assert.equal(reopened.store.listBoardEvents(ws.id).length, 100);
  const all = [];
  for (let after = 0; ; ) {
    const page = await reopened.store.boardPage(ws.id, { after, limit: 97 });
    all.push(...page.events.map(e => e.seq));
    if (!page.more) break;
    after = page.cursor;
  }
  assert.deepEqual(all, Array.from({ length: 2333 }, (_, i) => i + 1));
  const rare = [];
  for (let before; ; ) {
    const page = await reopened.store.boardPage(ws.id, { before, limit: 3, channel: 'rare' });
    rare.unshift(...page.events.map(e => e.seq));
    if (!page.more) break;
    before = page.cursor;
  }
  assert.deepEqual(rare, all.filter(seq => seq <= 2010 && seq % 73 === 0));
  for (let after = null; ; ) {
    const page = await reopened.store.askPage(ws.id, { after, limit: 17 });
    for (const item of page.items) assert.ok(expected.delete(item.id));
    if (!page.more) break;
    after = page.cursor;
  }
  assert.equal(expected.size, 0);
});

test('P3B: crash gates, member identity and single-use inspections survive real profile boundaries', async t => {
  const f = fixture(t);
  const { store } = await f.open();
  const ws = store.createWorkstream({ title: 'Recovery', orchestratorCwd: f.root });
  const agent = store.insertAgent(ws.id, { role: 'task-agent', handle: 'dev', title: 'Dev', cliId: 'codex', cwd: f.root });
  const member = insertTestMember(store, ws, 'writer');
  store.linkSwarmSession(ws.id, member.swarmSessionId);
  for (const id of [ws.orchestratorAgentId, agent.id, member.id]) store.updateAgent(ws.id, id, { status: 'running' });
  const next = await f.open();
  assert.deepEqual(next.store.getWorkstream(ws.id).swarmSessionIds, ['sw_x']);
  assert.equal(next.mesh.getMember(member.id).lastOutcomeUnknown, true);
  assert.equal(next.store.getAgent(ws.id, ws.orchestratorAgentId).lastOutcomeUnknown, true);
  const snapshot = { timelineSeq: 7, dirtyHash: 'hash', worktreeHead: null };
  const inspect = () => next.store.recordOutcomeInspection(ws.id, agent.id, snapshot).ackToken;
  const token = inspect();
  const proof = { via: 'ack-token', ackToken: token, current: snapshot };
  assert.equal(next.store.acknowledgeUnknownOutcome(ws.id, agent.id, { ...proof, current: { ...snapshot, timelineSeq: 8 } }).code, 'outcome_changed');
  await next.store.flushDurable();
  assert.equal((await next.db.getAgent({ workstreamId: ws.id, agentId: agent.id })).outcomeInspection, null);
  assert.equal(next.store.acknowledgeUnknownOutcome(ws.id, agent.id, proof).code, 'not_inspected');
  const unspent = inspect();
  const later = await f.open();
  assert.equal(later.store.acknowledgeUnknownOutcome(ws.id, agent.id, { ...proof, ackToken: unspent }).code, 'not_inspected');
  assert.equal(later.store.acknowledgeUnknownOutcome(ws.id, member.id, { via: 'person' }).ok, true);
  assert.equal(later.mesh.getMember(member.id).lastOutcomeUnknown, false);
  assert.equal(later.store.checkAgentWake(ws.id, agent.id, 'retry').allowed, false);
});

test('P3B: plain and nested teams keep distinct coordination, cursors and ownership after profile restart', async t => {
  const f = fixture(t);
  const { store, mesh } = await f.open();
  const ws = store.createWorkstream({ title: 'Teams', orchestratorCwd: f.root });
  const at = new Date().toISOString();
  for (const id of ['sw_plain', 'sw_nested']) {
    const team = { id, mode: 'swarm', phase: 'executing', title: id, objective: 'test', repoRootPath: f.root,
      targetBranch: 'main', channels: [], peerWakeCounts: {}, nextSeq: 1, coordinatorSessionId: `chat-${id}`, coordinatorSeenSeq: 0,
      budget: { maxTurnsWarning: 40, totalTurns: 0, startedAt: at, warnedAt: null }, createdAt: at, updatedAt: at };
    mesh.insertSession(team, ws.id);
    if (id === 'sw_nested') store.linkSwarmSession(ws.id, id);
    mesh.runMutation(() => {
      mesh.appendPost(team, { channel: 'main', from: 'user', text: id, mentions: [], channelMentions: [], refs: [], isDone: false });
      team.coordinatorSeenSeq = 1;
      team.memberCeiling = { policy: 'read-only', network: false };
    });
  }
  const next = await f.open();
  assert.deepEqual(next.store.getWorkstream(ws.id).swarmSessionIds, ['sw_nested']);
  for (const id of ['sw_plain', 'sw_nested']) {
    assert.equal(next.mesh.ownerOf(id), ws.id);
    const team = next.mesh.getSession(id);
    assert.equal(team.coordinatorSessionId, `chat-${id}`);
    assert.equal(team.coordinatorSeenSeq, 1);
    assert.equal(team.memberCeiling.policy, 'read-only');
    assert.equal(team.nextSeq, 2);
    assert.equal(next.mesh.getPost(id, 1).text, id);
  }
  next.store.updateWorkstream(ws.id, { status: 'archived' });
  assert.equal(next.mesh.canDispatch('sw_plain'), false);
  assert.equal(next.mesh.canDispatch('sw_nested'), false);
});

test('P3B: a refused Orchestrator close keeps the owner and Shared Space; retry removes both', async t => {
  const f = fixture(t);
  const { store, service, db } = await f.open();
  const ws = store.createWorkstream({ title: 'Delete', orchestratorCwd: f.root });
  const body = join(f.root, 'profile', 'shared-space', ws.id, 'plan.md');
  const result = await service.space.writeDoc({ workstreamId: ws.id, path: 'plan.md', mime: 'text/markdown', actor: 'user', content: Buffer.from('keep') });
  assert.ok(result.ok);
  await assert.rejects(service.deleteWorkstream(ws.id, { beforeRemove: async () => {
    assert.throws(() => service.restoreWorkstream(ws.id), /正在删除/);
    throw new Error('exit unconfirmed');
  } }), /exit unconfirmed/);
  assert.equal((await db.getWorkstream({ id: ws.id })).status, 'archived');
  assert.equal(readFileSync(body, 'utf8'), 'keep');
  await service.deleteWorkstream(ws.id);
  assert.equal(await db.getWorkstream({ id: ws.id }), null);
  assert.equal(existsSync(body), false);
});

test('P3B: stale CAS rolls back the entire dispatch, fences later writes and emits no success notification', async t => {
  const f = fixture(t);
  const { db, store, service } = await f.open();
  const ws = store.createWorkstream({ title: 'Before', orchestratorCwd: f.root });
  await store.flushDurable();
  await db.updateWorkstream({ id: ws.id, patch: { title: 'Concurrent' }, expectedRevision: 1, at: Date.now() });
  const events = [];
  store.onChanged(id => events.push(id));
  service.tasks.createTask(ws.id, { title: 'rolled back' });
  store.updateWorkstream(ws.id, { title: 'stale' });
  await assert.rejects(store.flushDurable(), { code: 'CONFLICT' });
  assert.equal(store.isReadOnly(), true);
  assert.throws(() => store.setActiveWorkstream(ws.id), { code: 'state_read_only' });
  assert.deepEqual(events, []);
  assert.equal((await db.getWorkstream({ id: ws.id })).title, 'Concurrent');
  assert.deepEqual((await db.listTasks({ workstreamId: ws.id })).tasks, []);
  assert.deepEqual((await db.boardPage({ workstreamId: ws.id })).events, []);
  await assert.rejects(service.close(), { code: 'CONFLICT' });
});

test('P3B: a detached journal cannot recreate a deleted owner from late output', async t => {
  const f = fixture(t);
  const { store, service, history } = await f.open();
  const ws = store.createWorkstream({ title: 'Temporary', orchestratorCwd: f.root });
  await store.flushDurable();
  const journal = new TimelineJournal({ port: history });
  const timelines = new DurableTimelines(journal, history);
  const owner = { id: 'workstream:dev', kind: 'workstream-agent', workstreamId: ws.id, agentId: 'dev', swarmId: null, cliId: 'codex' };
  const { history: sink } = timelines.bind(owner, null);
  await journal.flush();
  timelines.detachWorkstream(ws.id);
  await service.deleteWorkstream(ws.id);
  sink.meta({ cliId: 'claude', providerSessionId: 'late' });
  sink.turn({ generation: 2 });
  sink.text({ chunks: ['late'] });
  assert.throws(() => timelines.bind(owner, null), /removed/);
  await journal.close();
  const next = await f.open();
  assert.equal(await next.db.getWorkstream({ id: ws.id }), null);
  assert.deepEqual(await next.history.historySessions({ kind: 'workstream-agent', includeClosed: true }), []);
});
