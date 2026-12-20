import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import electron from 'electron';
import { DurableTimelines, TimelineJournal } from '../dist-electron/agent-runtime/timeline-journal.js';
import { registerSwarmIpc } from '../dist-electron/ipc/swarm.js';
import { registerWorkstreamIpc } from '../dist-electron/ipc/workstream.js';
import { SwarmHttpServer } from '../dist-electron/swarm/swarm-http.js';
import { SwarmService } from '../dist-electron/swarm/swarm-service.js';
import { RuntimeSwarms } from '../dist-electron/workstream/runtime-swarms.js';
import { WorkstreamHttpServer } from '../dist-electron/workstream/workstream-http.js';
import { WorkstreamService } from '../dist-electron/workstream/workstream-service.js';
import { buildWorkstreamSnapshot } from '../dist-electron/workstream/workstream-view.js';
import { questions, runtime, smoke } from './helpers/p3b-smoke.mjs';
import { insertTestMember } from './helpers/sqlite-runtime.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-p3b-'));
  let rt;
  t.after(async () => {
    try { await rt?.close().catch(() => {}); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); }
  });
  return { root, async open() { await rt?.close().catch(() => {}); rt = await runtime(root); return rt; } };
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

function makeTeamSession(id, repoRootPath, extra = {}) {
  const at = new Date().toISOString();
  return {
    id, mode: 'swarm', phase: 'executing', title: id, objective: 'test', repoRootPath, targetBranch: 'main',
    channels: [{ name: 'main', topic: '', createdBy: 'host', archived: false, createdAt: at }], peerWakeCounts: {},
    nextSeq: 1, coordinatorSessionId: null, coordinatorSeenSeq: 0,
    budget: { maxTurnsWarning: 40, totalTurns: 0, startedAt: at, warnedAt: null }, createdAt: at, updatedAt: at,
    ...extra,
  };
}

function makeTeamMember(id, swarmId, name, cwd, extra = {}) {
  const at = new Date().toISOString();
  return {
    id, swarmId, name, roleKind: 'member', state: 'waiting', cliId: 'codex', model: null, effort: null,
    readOnly: true, workspaceMode: 'inherit', cwd, worktreePath: null, branch: null, ownsBranch: false,
    baseCommit: null, channels: [], brief: 'test', providerSessionId: null, lastSeenSeq: 0, pendingWakeSeqs: [],
    lastOutcomeUnknown: false, lastError: null, lastTurnText: null, turnCount: 0, postsThisTurn: 0,
    createdAt: at, updatedAt: at, killedAt: null, ...extra,
  };
}

test('P3B R1-1: unbinding a repo keeps historical task updates and nested Swarm member inserts writable', async t => {
  const f = fixture(t);
  const { store, service, db } = await f.open();
  const repoPath = join(f.root, 'repo-a');
  mkdirSync(repoPath, { recursive: true });
  const ws = store.createWorkstream({ title: 'UnbindRepo', repos: [{ rootPath: repoPath, label: 'repo-a' }] });
  const repoId = ws.repos[0].repoId;
  const mesh = new RuntimeSwarms({
    store,
    ownerFor: () => ws.id,
    taskForSwarm: (wsId, swarmId) => service.tasks.listTasks(wsId).find(x => x.swarmSessionId === swarmId) ?? null,
  });
  await mesh.hydrate();
  mesh.insertSession(makeTeamSession('sw_unbind', repoPath), ws.id);
  store.linkSwarmSession(ws.id, 'sw_unbind');
  const task = service.tasks.createTask(ws.id, { title: 'Bound task', repoId, executionMode: 'swarm', swarmSessionId: 'sw_unbind' });
  await store.flushDurable();

  assert.equal(store.unbindRepo(ws.id, repoId), true);
  await store.flushDurable();

  const updated = service.tasks.updateTask(ws.id, task.id, { status: 'in_progress', notes: 'updated after unbind' });
  assert.equal(updated.repoId, repoId);
  assert.equal(updated.status, 'in_progress');
  mesh.insertMember(makeTeamMember('swm_after_unbind', 'sw_unbind', 'helper', repoPath));

  await store.flushDurable();
  assert.equal(store.isReadOnly(), false);
  assert.equal((await db.getTask({ workstreamId: ws.id, taskId: task.id })).status, 'in_progress');
  assert.equal((await db.getTask({ workstreamId: ws.id, taskId: task.id })).repoId, repoId);
  assert.equal(store.getAgent(ws.id, 'swm_after_unbind').repoId, null);
  assert.equal(store.getAgent(ws.id, 'swm_after_unbind').taskId, task.id);
});

test('P3B R1-2: invalid foreign keys in AskUser, updateAgent and tasks are rejected synchronously without mutating memory or fencing', async t => {
  const f = fixture(t);
  const { store, service } = await f.open();
  const ws1 = store.createWorkstream({ title: 'WS1', orchestratorCwd: f.root });
  const ws2 = store.createWorkstream({ title: 'WS2', orchestratorCwd: f.root });
  service.tasks.createTask(ws2.id, { title: 'Other WS Task 1' });
  const otherTask = service.tasks.createTask(ws2.id, { title: 'Other WS Task 2' });
  const agent = store.insertAgent(ws1.id, { role: 'task-agent', handle: 'dev', title: 'Dev', cliId: 'codex', cwd: f.root });
  const validTask = service.tasks.createTask(ws1.id, { title: 'Valid WS1 Task' });

  assert.throws(() => service.askUser.enqueue(ws1.id, { askedByAgentId: ws1.orchestratorAgentId, taskId: 'TASK-999', questions }), err => err?.name === 'WorkstreamError');
  const orchCaller = { workstreamId: ws1.id, role: 'orchestrator', agentId: ws1.orchestratorAgentId, handle: 'orchestrator', sessionId: 'orch', swarmId: null, taskId: null, orchestratorAgentId: ws1.orchestratorAgentId };
  assert.throws(() => service.askUserQuestions(orchCaller, { taskId: otherTask.id, questions }), err => err?.name === 'WorkstreamError');
  assert.deepEqual(service.askUser.listPending(ws1.id), []);

  assert.throws(() => store.insertAgent(ws1.id, { role: 'task-agent', handle: 'bad', title: 'Bad', cliId: 'codex', cwd: f.root, taskId: 'TASK-999' }), err => err?.name === 'WorkstreamError');
  assert.throws(() => store.updateAgent(ws1.id, agent.id, { repoId: 'repo_missing' }), err => err?.name === 'WorkstreamError');
  assert.throws(() => store.updateAgent(ws1.id, agent.id, { taskId: 'TASK-999' }), err => err?.name === 'WorkstreamError');
  assert.throws(() => store.updateAgent(ws1.id, agent.id, { taskId: otherTask.id }), err => err?.name === 'WorkstreamError');
  assert.equal(store.getAgent(ws1.id, agent.id).repoId, null);
  assert.equal(store.getAgent(ws1.id, agent.id).taskId, null);

  assert.throws(() => service.tasks.createTask(ws1.id, { title: 'Bad Swarm', swarmSessionId: 'sw_missing' }), err => err?.name === 'WorkstreamError');
  assert.throws(() => service.tasks.updateTask(ws1.id, validTask.id, { swarmSessionId: 'sw_missing' }), err => err?.name === 'WorkstreamError');
  assert.equal(service.tasks.readTask(ws1.id, validTask.id).swarmSessionId, null);

  await store.flushDurable();
  assert.equal(store.isReadOnly(), false);
  const okAsk = service.askUser.enqueue(ws1.id, { askedByAgentId: ws1.orchestratorAgentId, taskId: validTask.id, questions });
  await store.flushDurable();
  assert.equal(okAsk.item.taskId, validTask.id);
});

test('P3B R1-3: tripped profile keeps read-only IPC, HTTP, snapshot persistenceHealth and externally edited SpaceDoc readable without masking write errors', async t => {
  const f = fixture(t);
  const { db, store, service, mesh } = await f.open();
  const ws = store.createWorkstream({ title: 'ReadAfterTrip', orchestratorCwd: f.root });
  store.setActiveWorkstream(ws.id);
  const swarm = new SwarmService({
    store: mesh,
    launchDriver: () => { throw new Error('no launch'); },
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    availableClis: () => ['codex'],
    ...service.swarmHooks(),
  });
  t.after(() => swarm.dispose());
  service.attachSwarm(swarm);

  const task = service.tasks.createTask(ws.id, { title: 'Existing task' });
  store.appendBoardEvent(ws.id, { kind: 'agent-message', from: 'user', summary: 'before trip', taskId: task.id });
  service.askUser.enqueue(ws.id, { askedByAgentId: ws.orchestratorAgentId, taskId: task.id, questions });
  const team = makeTeamSession('sw_trip', f.root, { coordinatorSessionId: 'coord-1' });
  mesh.insertSession(team, ws.id);
  store.linkSwarmSession(ws.id, team.id);
  swarm.postMessage({ swarmId: team.id, role: 'user', name: 'user', memberId: null }, { text: 'hello before trip' });
  const wrote = await service.space.writeDoc({ workstreamId: ws.id, path: 'notes.md', mime: 'text/markdown', actor: 'user', content: Buffer.from('original') });
  assert.equal(wrote.ok, true);
  await store.flushDurable();

  // External edit on disk before reading in tripped mode.
  const diskDoc = join(f.root, 'profile', 'shared-space', ws.id, 'notes.md');
  writeFileSync(diskDoc, 'edited on disk');

  // Register real IPC and HTTP mounts.
  const handlers = new Map();
  const origHandle = electron.ipcMain.handle;
  const origRemove = electron.ipcMain.removeHandler;
  electron.ipcMain.handle = (ch, fn) => handlers.set(ch, fn);
  electron.ipcMain.removeHandler = (ch) => handlers.delete(ch);
  t.after(() => { electron.ipcMain.handle = origHandle; electron.ipcMain.removeHandler = origRemove; });
  const ctx = { liveWindow: () => ({ isDestroyed: () => false, webContents: { id: 1, isDestroyed: () => false, send: () => {} } }), getCurrentCwd: () => undefined };
  const wsIpc = registerWorkstreamIpc(ctx, {
    service, swarm,
    orchestratorSessionId: () => 'orch-1',
    ensureOrchestratorSession: async () => 'orch-1',
    sendToOrchestrator: async () => ({ accepted: true }),
  });
  const swIpc = registerSwarmIpc(ctx, {
    service: swarm,
    start: async () => ({ swarmId: team.id }),
    unbind: async () => {},
    onMemberTimeline: () => () => {},
    onChanged: () => () => {},
    assertSwarmWritable: (sid) => { if (mesh.isSessionReadOnly(sid)) throw new Error('state_read_only'); },
  });
  t.after(() => { wsIpc.dispose(); swIpc.dispose(); });

  const wsHttp = new WorkstreamHttpServer(service);
  const swHttp = new SwarmHttpServer(swarm);
  const wsUrl = await wsHttp.listen(0);
  const swUrl = await swHttp.listen(0);
  t.after(async () => { await wsHttp.close(); await swHttp.close(); });
  const orchCreds = service.orchestratorCredentials(ws.id, 'coord-1');
  service.bindOrchestratorSwarm(ws.id, team.id);
  const swarmCreds = swarm.coordinatorCredentials(team.id);

  // Force a CAS conflict to trip the store.
  const currentRev = (await db.getWorkstream({ id: ws.id })).revision;
  await db.updateWorkstream({ id: ws.id, patch: { title: 'OutOfBand' }, expectedRevision: currentRev, at: Date.now() });
  store.updateWorkstream(ws.id, { title: 'StaleWrite' });
  await assert.rejects(store.flushDurable(), { code: 'CONFLICT' });
  assert.equal(store.isReadOnly(), true);

  // 1) buildWorkstreamSnapshot & read-only IPC channels keep working and surface write_failed health.
  const snapView = await buildWorkstreamSnapshot(service, { workstreamId: ws.id, swarm });
  assert.equal(snapView.readOnly, true);
  assert.equal(snapView.persistenceHealth?.status, 'write_failed');

  const callIpc = (ch, payload) => handlers.get(ch)({ sender: { id: 1 } }, payload);
  const ipcSnap = await callIpc('workstream:snapshot', { workstreamId: ws.id });
  assert.equal(ipcSnap.ok, true);
  assert.equal(ipcSnap.snapshot.persistenceHealth?.status, 'write_failed');
  assert.equal((await callIpc('workstream:board-since', { workstreamId: ws.id, since: 0, limit: 20 })).ok, true);
  assert.equal((await callIpc('workstream:ask-page', { workstreamId: ws.id, limit: 20 })).ok, true);
  const ipcDoc = await callIpc('workstream:read-doc', { workstreamId: ws.id, path: 'notes.md' });
  assert.equal(ipcDoc.ok, true);
  assert.equal(ipcDoc.text, 'edited on disk');
  assert.equal((await callIpc('swarm:list', {})).ok, true);
  const ipcSwarmSnap = await callIpc('swarm:snapshot', { swarmId: team.id });
  assert.equal(ipcSwarmSnap.ok, true);
  assert.equal(ipcSwarmSnap.snapshot.readOnly, true);

  // Write IPC fails with state_read_only, NOT the historical CONFLICT error from finally.
  const ipcWrite = await callIpc('workstream:rename', { workstreamId: ws.id, title: 'Blocked' });
  assert.equal(ipcWrite.ok, false);
  assert.match(ipcWrite.error, /只读|不可写|只能查看/);
  const ipcSwarmWrite = await callIpc('swarm:post', { swarmId: team.id, text: 'blocked post' });
  assert.equal(ipcSwarmWrite.ok, false);
  assert.match(ipcSwarmWrite.error, /state_read_only|不可写|只读/);

  // 2) Control-plane HTTP read endpoints return 200; write endpoints return 409 state_read_only (not 500).
  const postJson = async (url, token, body) => {
    const res = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  assert.equal((await postJson(`${wsUrl}/ListTasks`, orchCreds.token, {})).status, 200);
  const spaceRead = await postJson(`${wsUrl}/SpaceDoc`, orchCreds.token, { action: 'read', path: 'notes.md' });
  assert.equal(spaceRead.status, 200);
  assert.equal(spaceRead.json.result.content, 'edited on disk');
  assert.equal(spaceRead.json.result.doc.version, 1);
  const wsWrite = await postJson(`${wsUrl}/CreateTask`, orchCreds.token, { title: 'Blocked' });
  assert.equal(wsWrite.status, 409);
  assert.equal(wsWrite.json.code, 'state_read_only');

  const swRead = await postJson(`${swUrl}/read_board`, swarmCreds.token, { since: 0 });
  assert.equal(swRead.status, 200);
  assert.equal(swRead.json.result.posts.length, 1);
  const swWrite = await postJson(`${swUrl}/post_message`, swarmCreds.token, { text: 'blocked' });
  assert.equal(swWrite.status, 409);
  assert.equal(swWrite.json.code, 'state_read_only');
});

test('P3B R1-4: force-archiving a running agent persists last_error, syncs RuntimeSwarms member and prevents later mesh CONFLICT', async t => {
  const f = fixture(t);
  const { db, store, mesh } = await f.open();
  const ws = store.createWorkstream({ title: 'ArchiveSync', orchestratorCwd: f.root });
  const team = makeTeamSession('sw_arch', f.root);
  mesh.insertSession(team, ws.id);
  const m = makeTeamMember('swm_arch', 'sw_arch', 'worker', f.root);
  mesh.insertMember(m);
  mesh.runMutation(() => {
    m.state = 'working';
    m.pendingWakeSeqs = [1];
  });
  await store.flushDurable();

  const archived = store.archiveAgent(ws.id, m.id, { keepWorkspace: false, force: true });
  await store.flushDurable();
  const dbRow = await db.getAgent({ workstreamId: ws.id, agentId: m.id });
  assert.equal(archived.lastOutcomeUnknown, true);
  assert.equal(archived.outcomeInspection, null);
  assert.ok(archived.lastError);
  assert.equal(dbRow.lastError, archived.lastError);
  assert.equal(dbRow.outcomeInspection, null);
  assert.equal(mesh.getMember(m.id).lastOutcomeUnknown, true);
  assert.equal(mesh.getMember(m.id).lastError, archived.lastError);
  assert.equal(mesh.getMember(m.id).state, 'killed');

  // Force-archiving a running kept member syncs RuntimeSwarms, and restoring after ack syncs too.
  const kept = makeTeamMember('swm_kept', 'sw_arch', 'kept', f.root);
  mesh.insertMember(kept);
  mesh.runMutation(() => { kept.state = 'working'; });
  await store.flushDurable();
  const keptArchived = store.archiveAgent(ws.id, kept.id, { keepWorkspace: true, force: true });
  assert.equal(keptArchived.outcomeInspection, null);
  assert.equal(mesh.getMember(kept.id).lastOutcomeUnknown, true);
  assert.equal(mesh.getMember(kept.id).state, 'stopped');
  assert.equal(store.acknowledgeUnknownOutcome(ws.id, kept.id, { via: 'person' }).ok, true);
  assert.equal(store.restoreArchivedAgent(ws.id, kept.id).allowed, true);
  assert.equal(mesh.getMember(kept.id).lastOutcomeUnknown, false);

  // A subsequent mesh mutation touching the session or attempting to revive the deleted member must never trip the profile.
  mesh.runMutation(() => { team.title = 'Updated team'; });
  assert.throws(() => mesh.runMutation(() => { mesh.getMember(m.id).state = 'working'; }), err => err?.name === 'OrchestrationError');
  await store.flushDurable();
  assert.equal(store.isReadOnly(), false);
});

test('P3B R1-5: RuntimeSwarms.removeSession unlinks in-memory swarmSessionIds and forgetWorkstream clears working-set maps', async t => {
  const f = fixture(t);
  const { store, mesh, db } = await f.open();
  const ws = store.createWorkstream({ title: 'SwarmCleanup', orchestratorCwd: f.root });
  for (const id of ['sw_one', 'sw_two']) {
    const s = makeTeamSession(id, f.root);
    mesh.insertSession(s, ws.id);
    store.linkSwarmSession(ws.id, id);
    const m = makeTeamMember(`m_${id}`, id, 'dev', f.root);
    mesh.insertMember(m);
    mesh.runMutation(() => {
      m.state = 'killed';
      m.killedAt = s.createdAt;
      mesh.appendPost(s, { channel: 'main', from: 'user', text: `hi ${id}`, mentions: [], channelMentions: [], refs: [], isDone: false });
    });
  }
  await store.flushDurable();
  assert.deepEqual(store.getWorkstream(ws.id).swarmSessionIds, ['sw_one', 'sw_two']);

  assert.equal(mesh.removeSession('sw_one'), true);
  assert.deepEqual(store.getWorkstream(ws.id).swarmSessionIds, ['sw_two']);
  await store.flushDurable();
  assert.deepEqual((await db.getWorkstream({ id: ws.id })).swarmSessionIds, ['sw_two']);

  await mesh.forgetWorkstream(ws.id);
  assert.equal(mesh.getSession('sw_two'), undefined);
  assert.equal(mesh.ownerOf('sw_two'), null);
  assert.deepEqual(mesh.sessionsOwnedBy(ws.id), []);
  assert.equal(mesh.getMember('m_sw_two'), undefined);
  assert.deepEqual(mesh.listPosts('sw_two'), []);
});

test('P3B R1-6: RuntimeSwarms.runMutation rolls back in-place session and member mutations and stages nothing on throw', async t => {
  const f = fixture(t);
  const { store, mesh, db } = await f.open();
  const ws = store.createWorkstream({ title: 'Rollback', orchestratorCwd: f.root });
  const team = makeTeamSession('sw_rb', f.root);
  mesh.insertSession(team, ws.id);
  const m = makeTeamMember('swm_rb', 'sw_rb', 'coder', f.root);
  mesh.insertMember(m);
  store.markAgentOutcomeUnknown(ws.id, m.id, 'crashed');
  await store.flushDurable();
  assert.equal(m.lastOutcomeUnknown, true);

  assert.throws(() => mesh.runMutation(() => {
    team.title = 'dirty-fn';
    m.brief = 'dirty-brief';
    throw new Error('fn failed');
  }), /fn failed/);
  assert.equal(team.title, 'sw_rb');
  assert.equal(mesh.getSession('sw_rb').title, 'sw_rb');
  assert.equal(m.brief, 'test');
  assert.equal(mesh.getMember('swm_rb').brief, 'test');

  // Member validation throw after a session mutation must also roll back session and leave revision untouched.
  assert.throws(() => mesh.runMutation(() => {
    team.title = 'dirty-validation';
    m.lastOutcomeUnknown = false;
  }), err => err?.code === 'operation_rejected');
  assert.equal(team.title, 'sw_rb');
  assert.equal(m.lastOutcomeUnknown, true);
  await store.flushDurable();
  assert.equal((await db.getSwarm({ swarmId: 'sw_rb' })).title, 'sw_rb');
  assert.equal((await db.getSwarm({ swarmId: 'sw_rb' })).revision, 1);

  mesh.runMutation(() => { team.title = 'clean-commit'; });
  await store.flushDurable();
  assert.equal(store.isReadOnly(), false);
  assert.equal((await db.getSwarm({ swarmId: 'sw_rb' })).title, 'clean-commit');
  assert.equal((await db.getSwarm({ swarmId: 'sw_rb' })).revision, 2);
});

test('P3B R1-7: failed removeWorkstream rolls back timeline detach and preserves owned Swarms until DB delete succeeds', async t => {
  const f = fixture(t);
  const { db, store, history } = await f.open();
  const journal = new TimelineJournal({ port: history });
  const timelines = new DurableTimelines(journal, history);
  t.after(() => journal.close());
  const service = new WorkstreamService({
    store,
    endpointUrl: () => '',
    availableClis: () => ['codex'],
    timelineHistory: timelines,
    drainTimelines: async id => { await journal.flush(); timelines.detachWorkstream(id); },
  });
  t.after(() => service.close().catch(() => {}));
  const mesh = new RuntimeSwarms({ store, ownerFor: () => store.getActiveWorkstreamId() });
  await mesh.hydrate();
  const swarm = new SwarmService({
    store: mesh,
    launchDriver: () => { throw new Error('no launch'); },
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    availableClis: () => ['codex'],
    history: timelines,
    ...service.swarmHooks(),
  });
  t.after(() => swarm.dispose());
  service.attachSwarm(swarm);

  const ws = store.createWorkstream({ title: 'ProtectedDelete', orchestratorCwd: f.root });
  const team = makeTeamSession('sw_survive', f.root);
  mesh.insertSession(team, ws.id);
  store.linkSwarmSession(ws.id, team.id);
  await store.flushDurable();

  const owner = { id: 'workstream:dev-survive', kind: 'workstream-agent', workstreamId: ws.id, agentId: 'dev', swarmId: null, cliId: 'codex' };
  const firstBind = timelines.bind(owner, null);
  firstBind.history.turn({ key: 't1', dispatchId: 'd1', generation: 1, status: 'completed', startedAt: Date.now(), items: [] });
  await journal.flush();

  // Open direct conversation blocks DB deleteWorkstream.
  const now = Date.now();
  await history.writeHistory({
    sessions: [{ id: 'direct-open', kind: 'direct', workstreamId: ws.id, agentId: null, swarmId: null, cliId: 'codex', providerThreadId: null, createdAt: now, updatedAt: now, closedAt: null, payload: null }],
    turns: [], items: [], texts: [], claims: [],
  });

  await assert.rejects(service.deleteWorkstream(ws.id), /Open conversations/);
  assert.ok(mesh.getSession(team.id), 'owned Swarm stays in memory when DB delete fails');
  assert.deepEqual(store.getWorkstream(ws.id).swarmSessionIds, [team.id]);
  assert.deepEqual((await db.listSwarms({ workstreamId: ws.id })).map(s => s.id), [team.id]);
  const rebound = timelines.bind(owner, null);
  assert.equal(rebound.generationBase, 1, 'timeline detach was cancelled and generationBase preserved');

  // Close the direct conversation and retry: deletion succeeds cleanly.
  await history.writeHistory({
    sessions: [{ id: 'direct-open', kind: 'direct', workstreamId: ws.id, agentId: null, swarmId: null, cliId: 'codex', providerThreadId: null, createdAt: now, updatedAt: now + 1, closedAt: now + 1, payload: null }],
    turns: [], items: [], texts: [], claims: [],
  });
  await service.deleteWorkstream(ws.id);
  assert.equal(await db.getWorkstream({ id: ws.id }), null);
  assert.equal(mesh.getSession(team.id), undefined);
  assert.throws(() => timelines.bind(owner, null), /removed/);
});

test('P3B R2-1: updateAgent rejects non-null waitingOn on unknown-outcome or deleted agents without fencing profile', async t => {
  const f = fixture(t);
  const { db, store } = await f.open();
  const ws = store.createWorkstream({ title: 'WaitingOnGuard', orchestratorCwd: f.root });
  const unknown = store.insertAgent(ws.id, { role: 'task-agent', title: 'u', handle: 'u', cliId: 'codex', cwd: f.root });
  const deleted = store.insertAgent(ws.id, { role: 'task-agent', title: 'd', handle: 'd', cliId: 'codex', cwd: f.root });
  store.markAgentOutcomeUnknown(ws.id, unknown.id, 'lost turn');
  store.archiveAgent(ws.id, deleted.id, { keepWorkspace: false, force: true });
  await store.flushDurable();

  assert.throws(() => store.updateAgent(ws.id, unknown.id, { waitingOn: 'permission' }), err => err?.code === 'outcome_unknown_requires_ack');
  assert.throws(() => store.updateAgent(ws.id, deleted.id, { waitingOn: 'permission' }), err => err?.code === 'agent_deleted');
  assert.throws(() => store.updateAgent(ws.id, unknown.id, { waitingOn: 'bogus' }), err => err?.code === 'invalid_argument');

  // Worker port also rejects with CONFLICT rather than raw SQLite CONSTRAINT.
  await assert.rejects(db.updateAgent({ workstreamId: ws.id, agentId: unknown.id, patch: { waitingOn: 'permission' }, at: Date.now() }), { code: 'CONFLICT' });
  await assert.rejects(db.updateAgent({ workstreamId: ws.id, agentId: deleted.id, patch: { waitingOn: 'permission' }, at: Date.now() }), { code: 'CONFLICT' });

  // Clearing waitingOn remains valid and the profile stays healthy.
  store.updateAgent(ws.id, unknown.id, { waitingOn: null, lastError: 'still safe' });
  await store.flushDurable();
  assert.equal(store.isReadOnly(), false);
  assert.equal((await db.getAgent({ workstreamId: ws.id, agentId: unknown.id })).lastError, 'still safe');
});

test('P3B R2-2: deleteWorkstream rolls back status & Shared Space cache on DB failure and keeps Workstream deliveryTarget for member cleanup', async t => {
  const f = fixture(t);
  const { db, store, service, history } = await f.open();
  const repoDir = join(f.root, 'repo');
  const wtDir = join(f.root, 'wt-member');
  const clearReadOnly = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) clearReadOnly(full);
      else try { chmodSync(full, 0o666); } catch {}
    }
  };
  try {
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
    git(repoDir, 'config', 'user.email', 'test@example.com');
    git(repoDir, 'config', 'user.name', 'Test');
    writeFileSync(join(repoDir, 'README.md'), 'init\n');
    git(repoDir, 'add', '.');
    git(repoDir, 'commit', '-m', 'init');
    git(repoDir, 'branch', 'release');
    const baseCommit = git(repoDir, 'rev-parse', 'HEAD');
    git(repoDir, 'worktree', 'add', '-b', 'aha/member-rel', wtDir, 'main');
    writeFileSync(join(wtDir, 'done.txt'), 'ok\n');
    git(wtDir, 'add', '.');
    git(wtDir, 'commit', '-m', 'feature');
    git(repoDir, 'checkout', 'release');
    git(repoDir, 'merge', '--ff-only', 'aha/member-rel');
    git(repoDir, 'checkout', 'main');

    const mesh = new RuntimeSwarms({ store, ownerFor: () => store.getActiveWorkstreamId() });
    await mesh.hydrate();
    const swarm = new SwarmService({
      store: mesh,
      launchDriver: () => { throw new Error('no launch'); },
      endpointUrl: () => 'http://127.0.0.1:1/swarm',
      availableClis: () => ['codex'],
      autoCleanup: () => true,
      ...service.swarmHooks(),
    });
    t.after(() => swarm.dispose());
    service.attachSwarm(swarm);

    const ws = store.createWorkstream({ title: 'DeleteDelivery', repos: [{ rootPath: repoDir, label: 'repo', defaultBranch: 'main' }] });
    store.updateWorkstreamGit(ws.id, {
      gitDeliveryConfig: { ceiling: 'deliver-target', allowedTargetBranches: ['release'], allowedPushRemotes: [], allowForcePush: false },
    });
    const written = await service.space.writeDoc({
      workstreamId: ws.id, path: 'setup-notes/guide.md', content: Buffer.from('# Guide\nrun tests'), mime: 'text/markdown', actor: 'user',
    });
    assert.equal(written.ok, true);
    const team = makeTeamSession('sw_del_rel', repoDir);
    team.targetBranch = 'main';
    mesh.insertSession(team, ws.id);
    store.linkSwarmSession(ws.id, team.id);
    const m = {
      ...makeTeamMember('swm_del_rel', team.id, 'worker', wtDir),
      workspaceMode: 'worktree', worktreePath: wtDir, branch: 'aha/member-rel', ownsBranch: true, baseCommit,
    };
    mesh.insertMember(m);
    await store.flushDurable();

    // Failure on removeWorkstream restores status='active' and keeps Shared Space sync cache intact.
    const now = Date.now();
    await history.writeHistory({
      sessions: [{ id: 'direct-r2-open', kind: 'direct', workstreamId: ws.id, agentId: null, swarmId: null, cliId: 'codex', providerThreadId: null, createdAt: now, updatedAt: now, closedAt: null, payload: null }],
      turns: [], items: [], texts: [], claims: [],
    });
    await assert.rejects(service.deleteWorkstream(ws.id), /Open conversations/);
    assert.equal(store.getWorkstream(ws.id).status, 'active');
    assert.equal((await db.getWorkstream({ id: ws.id })).status, 'active');
    assert.match(service.space.collectSetupNotes(ws.id), /run tests/);
    assert.ok(service.space.resolveReadableLocalPath(ws.id, 'setup-notes/guide.md'));

    // Once the open conversation closes, deleteWorkstream cleans both worktree and branch merged into 'release'.
    await history.writeHistory({
      sessions: [{ id: 'direct-r2-open', kind: 'direct', workstreamId: ws.id, agentId: null, swarmId: null, cliId: 'codex', providerThreadId: null, createdAt: now, updatedAt: now + 1, closedAt: now + 1, payload: null }],
      turns: [], items: [], texts: [], claims: [],
    });
    const res = await service.deleteWorkstream(ws.id);
    assert.deepEqual(res.keptWorktrees, []);
    assert.equal(existsSync(wtDir), false);
    assert.throws(() => git(repoDir, 'rev-parse', '--verify', 'refs/heads/aha/member-rel'));
  } finally {
    // Node 24 on Windows cannot rmSync read-only loose Git objects created by `git commit`.
    clearReadOnly(join(repoDir, '.git', 'objects'));
  }
});

test('P3B R2-3: RuntimeSwarms.runMutation rejects setting state=working on unknown-outcome member while allowing queued wakes', async t => {
  const f = fixture(t);
  const { db, store, mesh } = await f.open();
  const ws = store.createWorkstream({ title: 'MeshUnknownGuard', orchestratorCwd: f.root });
  const team = makeTeamSession('sw_u', f.root);
  mesh.insertSession(team, ws.id);
  const m = makeTeamMember('swm_u', team.id, 'worker', f.root);
  mesh.insertMember(m);
  store.markAgentOutcomeUnknown(ws.id, m.id, 'crashed');
  await store.flushDurable();

  assert.throws(() => mesh.runMutation(() => { m.state = 'working'; }), err => err?.code === 'operation_rejected');
  assert.equal(m.state, 'waiting');

  // Coordinator/user may still queue a wake seq (held by pump until ack), and agent status remains idle.
  mesh.runMutation(() => { m.pendingWakeSeqs = [1]; });
  await store.flushDurable();
  const row = await db.getAgent({ workstreamId: ws.id, agentId: m.id });
  assert.equal(row.status, 'idle');
  assert.equal(row.mesh.state, 'waiting');
  assert.deepEqual(row.mesh.pendingWakeSeqs, [1]);
  assert.equal(store.isReadOnly(), false);
});

test('P3B R2-4: RuntimeSwarms.runMutation rolls back appendPost and insertMember when a later check throws', async t => {
  const f = fixture(t);
  const { db, store, mesh } = await f.open();
  const ws = store.createWorkstream({ title: 'MeshPostRollback', orchestratorCwd: f.root });
  const team = makeTeamSession('sw_prb', f.root);
  mesh.insertSession(team, ws.id);
  const m = makeTeamMember('swm_prb', team.id, 'worker', f.root);
  mesh.insertMember(m);
  store.markAgentOutcomeUnknown(ws.id, m.id, 'lost');
  await store.flushDurable();

  assert.throws(() => mesh.runMutation(() => {
    mesh.appendPost(team, { channel: 'main', from: 'coordinator', text: 'ghost', mentions: [], channelMentions: [], refs: [], isDone: false });
    mesh.insertMember(makeTeamMember('swm_prb_ghost', team.id, 'ghost', f.root));
    m.lastOutcomeUnknown = false;
  }), err => err?.code === 'operation_rejected');

  assert.equal(team.nextSeq, 1);
  assert.deepEqual(mesh.listPosts(team.id), []);
  assert.equal(mesh.getMember('swm_prb_ghost'), undefined);
  assert.equal(store.getAgent(ws.id, 'swm_prb_ghost'), undefined);
  await store.flushDurable();
  assert.equal((await db.getSwarm({ swarmId: team.id })).nextSeq, 1);
  assert.equal((await db.boardPage({ workstreamId: ws.id, limit: 20 })).events.filter(e => e.kind === 'swarm-post').length, 0);
  assert.equal(await db.getAgent({ workstreamId: ws.id, agentId: 'swm_prb_ghost' }), null);

  // Subsequent valid post starts cleanly at seq 1.
  const posted = mesh.runMutation(() => mesh.appendPost(team, { channel: 'main', from: 'coordinator', text: 'real', mentions: [], channelMentions: [], refs: [], isDone: false }));
  assert.equal(posted.seq, 1);
  await store.flushDurable();
  assert.equal((await db.getSwarm({ swarmId: team.id })).nextSeq, 2);
});

