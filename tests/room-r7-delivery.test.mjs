import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SystemWakeQueue } from '../dist-electron/agent-runtime/wake-queue.js';
import { TimelineHistoryReader } from '../dist-electron/agent-runtime/timeline-journal.js';
import { RoomCoordination } from '../dist-electron/artifact-host/room-coordination.js';
import { RoomHistory } from '../dist-electron/artifact-host/room-turn.js';
import { boardVisible } from '../dist-electron/persistence/board-access.js';
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js';
import { identity } from '../dist-electron/artifact-host/room-relocate.js';

function project(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-r7-delivery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('R7 reassignment preserves verified turns, rejects unknown sessions and stale approvals', async t => {
  const root = project(t);
  const a = randomUUID(), b = randomUUID(), agent = { id: 'first', workstreamId: 'ws', taskId: 'B', providerSessionId: 'sb' };
  const artifact = 'report.md';
  const projectRecord = { root, proof: identity(root), artifact, roomId: b, state: 'ready', unknown: false,
    taskRooms: { A: a, B: b }, taskArtifacts: { A: artifact, B: artifact }, taskVersions: { A: '1', B: '2' },
    turns: {
      old: { agent: agent.id, task: 'A', room: a, session: 'sa', artifact, version: '1' },
      live: { agent: agent.id, task: 'B', room: b, session: 'sb', artifact, version: '2' },
    } };
  writeFileSync(join(root, 'coordination.json'), JSON.stringify([['ws', projectRecord]]));
  const store = { getWorkstream: () => ({ repos: [{ rootPath: root }] }), getActiveWorkstreamId: () => 'ws',
    getAgent: () => agent };
  const service = { store, wakeQueue: { notifySessionIdle() {} },
    runner: { pendingTurn: (_id, _agent, key) => ({ perm_b: 'live', perm_a: 'old' })[key] } };
  const control = new RoomCoordination(root, service, {});
  t.after(await control.load());
  const focus = roomId => control.attach({ root, roomId, writable: () => true, artifact: () => artifact }, false);
  const timeline = () => control.timeline('ws', agent.id, {
    alive: true, turns: ['old', 'unknown', 'live'].map(key => ({ key })),
  });
  const approve = requestId => control.allowed('ws', { agentId: agent.id, requestId });
  focus(b);
  assert.equal(control.mayResume(agent), true);
  assert.equal(control.mayResume({ ...agent, providerSessionId: 'sa' }), false);
  assert.equal(control.mayResume({ ...agent, providerSessionId: 'unknown' }), false);
  assert.deepEqual(timeline().turns, [{ key: 'live' }]);
  assert.equal(approve('perm_b'), true);
  assert.equal(approve('perm_a'), false);
  const filter = control.historyFilter('workstream:first');
  focus(a);
  assert.throws(() => filter('live'), /发起讨论室/);
  assert.equal(approve('perm_b'), false);
  assert.deepEqual(timeline().turns, [{ key: 'old' }]);
  assert.equal(timeline().alive, false);
  control.setShell(false);
  assert.equal(timeline().turns.length, 3);
});

test('R7 older pages can cross an entire page of turns belonging to another room', async () => {
  const reader = new TimelineHistoryReader();
  reader.page = async (_id, { beforeTurn }) => beforeTurn === 'b'
    ? { turns: [{ key: 'a' }], more: false, bytes: 12 }
    : { turns: [{ key: 'b' }], more: true, bytes: 12 };
  const page = await reader.visiblePage('workstream:first', {}, key => key === 'a');
  assert.deepEqual(page.turns, [{ key: 'a' }]);
  assert.equal(page.more, false);
});

test('R7 mixed wake batches claim, display and settle only the eligible subset', async t => {
  const claims = [], outcomes = [], delivered = [];
  const queue = new SystemWakeQueue({ journal: {
    record() {}, confirm() {},
    async claim(input) { claims.push(input); },
    async settle(result) { outcomes.push(result); },
  } });
  t.after(() => queue.close());
  let owner = 'A';
  queue.addResolver(() => ({ title: 'w', scope: 'Workstream', isSuspended: () => false, isBusy: () => false,
    accepts: e => e.dedupeKey === owner,
    deliver: async prompt => { delivered.push(prompt); return { status: 'accepted' }; },
  }));
  for (const key of ['B', 'A', 'unknown'])
    queue.enqueue('ws', { id: key, priority: 'P1', kind: 'notice', text: 'from-' + key, dedupeKey: key });
  await queue.flush('ws');
  await queue.flush('ws');
  assert.deepEqual(queue.pending('ws').map(e => e.id), ['B', 'unknown']);
  owner = 'B';
  await queue.flush('ws');
  assert.deepEqual(claims.map(c => c.ids), [['A'], ['B']]);
  assert.deepEqual(outcomes.map(c => c.deliveryId), claims.map(c => c.deliveryId));
  assert.deepEqual(delivered.map(p => p.match(/from-\w+/g)), [['from-A'], ['from-B']]);
  assert.deepEqual(queue.pending('ws').map(e => e.id), ['unknown']);
});

test('R7 room history retains an unconsumed request and its conditions through trimming', async t => {
  const dir = project(t), history = new RoomHistory(dir, 'A');
  const followUp = { id: randomUUID(), room: 'A', text: 'next', packet: 'pick', version: 'v1' };
  const rows = [{ job: { status: 'completed', queued: true, followUp } }, ...Array.from({ length: 220 }, (_, id) => ({ id }))];
  await history.save(rows);
  assert.deepEqual((await history.load())[0].job.followUp, followUp);
  assert.deepEqual(await new RoomHistory(dir, 'B').load(), []);
});

test('R7 explicit takeover reserves existing wakes once, a later report follows its original room', async t => {
  const root = project(t);
  const roomId = randomUUID();
  const record = { root, proof: identity(root), state: 'ready', unknown: false, artifact: null,
    taskRooms: { A: roomId }, workbenchWakes: ['taken'] };
  writeFileSync(join(root, 'coordination.json'), JSON.stringify([['ws', record]]));
  const store = { getWorkstream: () => ({ repos: [{ rootPath: root }] }), getActiveWorkstreamId: () => 'ws',
    listAgents: () => [] };
  const events = [{ id: 'taken', dedupeKey: 'task:A:old' }, { id: 'later', dedupeKey: 'task:A:new' }];
  const service = { store, wakeQueue: { notifySessionIdle() {}, isInFlight: () => false, pending: () => events } };
  const control = new RoomCoordination(root, service, {});
  t.after(await control.load());
  control.attach({ root, roomId, writable: () => true, artifact: () => 'report.md' }, false);
  assert.equal(control.mayClaim('ws', roomId), false);
  assert.equal(control.acceptsWake('ws', events[0]), true);
  assert.equal(control.acceptsWake('ws', events[1]), false);
  events.shift();
  assert.equal(control.acceptsWake('ws', events[0]), false);
  const comment = { id: 'new-comment', kind: 'doc-comment', dedupeKey: 'room-comment:' + roomId + ':c1' };
  assert.equal(control.acceptsWake('ws', comment), false);
  // Startup may restore wakes before a shell exists. A committed deletion
  // releases only its original room's records to the native workbench.
  writeFileSync(join(root, 'directory.json'), JSON.stringify({ version: 1, claimed: [], purge: [],
    projects: [{ id: 'ws', hidden: true, pinned: false, rooms: [] }] }));
  const restored = new RoomCoordination(root, service, {});
  t.after(await restored.load());
  assert.equal(restored.acceptsWake('ws', events[0]), true);
  assert.equal(restored.acceptsWake('ws', comment), true);
  control.roomRemoved = a => a.workstreamId === 'ws' && a.roomId === roomId;
  assert.equal(control.acceptsWake('ws', comment), true);
  assert.equal(control.acceptsWake('ws', events[0]), true);
  control.roomRemoved = undefined;
  assert.equal(control.mayClaim('ws', roomId), true);
  events.push({ id: 'unknown' });
  assert.equal(control.mayClaim('ws', roomId), false);
});

test('R7 legacy AskUser transfers cannot inherit visibility from an ordinary task', () => {
  const scope = { workstreamId: 'ws', tasks: new Set(['A']), asks: new Set(['ask_a', 'ask_b']) };
  const task = { type: 'task', value: 'A' };
  const ask = { type: 'ask', value: 'ask_a' };
  const base = { workstreamId: 'ws', taskId: 'A', channel: 'workstream', refs: [task] };
  for (const [kind, from, summary] of [
    ['agent-message', 'user', '[from @user] [AskUser ask_a] 人答复了问题 ask_a：蓝色'],
    ['agent-message', 'user', '（复活）[from @user] [AskUser ask_a] 人跳过了问题 ask_a'],
    ['agent-outcome', 'host', '未能把问题 ask_a 的答复结果送回 @one（已改派）：蓝色'],
    ['agent-outcome', 'host', '未能把问题 ask_a 的跳过结果送回 @one（已改派）：已跳过'],
  ]) {
    const legacy = { ...base, kind, from, summary };
    const linked = { ...legacy, refs: [ask, task] };
    assert.equal(boardVisible(scope, legacy), false);
    assert.equal(boardVisible(scope, { ...legacy, refs: [] }), false);
    assert.equal(boardVisible(scope, { ...legacy, refs: [{ ...ask, value: 'ask_b' }, task] }), false);
    assert.equal(boardVisible(scope, linked), true);
    assert.equal(boardVisible({ ...scope, asks: new Set() }, linked), false);
    assert.equal(boardVisible({ ...scope, tasks: new Set() }, linked), false);
    assert.equal(boardVisible(scope, { ...legacy, summary: '普通任务记录引用 ' + summary }), true);
    assert.equal(boardVisible(scope, { ...legacy, kind: 'ask-user', channel: 'attention',
      refs: [{ type: 'doc', value: 'document://public.md' }] }), true);
  }
});

test('R7 shared publications and private projections keep distinct visibility across board pages', async () => {
  const scope = { workstreamId: 'ws', tasks: new Set(['A']), asks: new Set(['ask_a']) };
  const origin = { workstreamId: 'ws', kind: 'ask-user', taskId: null, channel: 'workstream', refs: [] };
  const request = { type: 'ask', value: 'ask_a' };
  for (const kind of ['ask-user', 'agent-outcome', 'agent-message']) {
    const event = { ...origin, kind, refs: [request] };
    assert.ok(boardVisible(scope, event));
    for (const invalid of [{ refs: [] }, { taskId: 'B' }, { workstreamId: 'other' },
      { refs: [request, { type: 'ask', value: 'unknown' }] }])
      assert.equal(boardVisible(scope, { ...event, ...invalid }), false);
  }
  const publication = { ...origin, channel: 'attention', refs: [{ type: 'doc', value: 'document://public.md' }] };
  assert.ok(boardVisible(scope, publication));
  const rows = Array.from({ length: 405 }, (_, i) => ({ ...(i % 202 === 0 ? publication : origin), seq: i + 1, createdAt: 10 }));
  const store = { async settleForRead() {}, db: { async boardPage({ after, before, limit }) {
    const forward = after !== undefined;
    const all = forward ? rows.filter(e => e.seq > after) : rows.filter(e => e.seq < (before ?? Infinity)).reverse();
    const events = all.slice(0, limit);
    const cursor = events.at(-1)?.seq;
    return { cursor, more: all.length > limit, events: forward ? events : events.reverse() };
  } } };
  const read = opts => WorkstreamStore.prototype.boardPage.call(store, 'ws', { ...opts, limit: 2 }, scope);
  for (const forward of [true, false]) {
    const first = await read(forward ? { after: 0 } : {});
    assert.deepEqual(first.events.map(e => e.seq), forward ? [1, 203] : [203, 405]);
    assert.ok(first.more);
    assert.equal(first.cursor, 203);
    const last = await read(forward ? { after: first.cursor } : { before: first.cursor });
    assert.deepEqual(last.events.map(e => e.seq), forward ? [405] : [1]);
    assert.equal(last.more, false);
  }
});

test('R7 an idle workbench cannot claim future room events even after an empty takeover or a restart', async t => {
  const root = project(t), roomId = randomUUID(), beta = randomUUID();
  const store = { getWorkstream: () => ({ repos: [{ rootPath: root }] }), getActiveWorkstreamId: () => 'ws', listAgents: () => [] };
  const claims = [], receipts = [], prompts = [];
  const wakeQueue = new SystemWakeQueue({ journal: {
    record() {}, confirm() {},
    async claim(input) { claims.push(input); },
    async settle(result) { receipts.push(result); },
  } });
  t.after(() => wakeQueue.close());
  const record = { root, proof: identity(root), state: 'ready', unknown: false, artifact: null,
    taskRooms: { A: roomId, B: beta }, workbenchWakes: [] };
  const open = async () => {
    writeFileSync(join(root, 'coordination.json'), JSON.stringify([['ws', record]]));
    const c = new RoomCoordination(root, { store, wakeQueue }, {});
    t.after(await c.load());
    return c;
  };
  let control = await open();
  wakeQueue.addResolver(() => ({ title: 'test', scope: 'Workstream', isBusy: () => false, isSuspended: () => false,
    accepts: event => control.acceptsWake('ws', event),
    deliver: async prompt => { prompts.push(prompt); return { status: 'accepted' }; },
  }));
  for (const key of ['A', 'B', 'unknown'])
    wakeQueue.enqueue('ws', { id: key, kind: 'notice', text: 'from-' + key, priority: 'P1', dedupeKey: 'task:' + key + ':new' });
  await wakeQueue.flush('ws');
  await wakeQueue.flush('ws');
  assert.deepEqual(claims.map(c => c.ids), [['unknown']]);
  record.workbenchWakes = ['B'];
  control = await open();
  await wakeQueue.flush('ws');
  await wakeQueue.flush('ws');
  assert.deepEqual(claims.map(c => c.ids), [['unknown'], ['B']]);
  assert.deepEqual(wakeQueue.pending('ws').map(e => e.id), ['A']);
  Object.assign(record, { roomId, artifact: 'report.md', workbenchWakes: undefined });
  control = await open();
  await wakeQueue.flush('ws');
  assert.deepEqual(claims.map(c => c.ids), [['unknown'], ['B'], ['A']]);
  assert.deepEqual(prompts.map(p => p.match(/from-\w+/g)), [['from-unknown'], ['from-B'], ['from-A']]);
  assert.deepEqual(receipts.map(r => r.deliveryId), claims.map(c => c.deliveryId));
});

test('R7 question pages expose only verified rows and the last visible cursor', async () => {
  const scope = { workstreamId: 'ws', tasks: new Set(['A']), asks: new Set(['q1', 'q3', 'q4']) };
  const rows = ['q1', 'q2', 'q3', 'q4', 'q5'].map((id, i) => ({
    id, taskId: id === 'q3' ? 'B' : 'A', createdAt: i + 1, answeredAt: null,
  }));
  const store = { async settleForRead() {}, db: { async listAskUser({ after }) {
    const row = rows[after?.createdAt ?? 0];
    return { items: row ? [row] : [], more: !!row && row !== rows.at(-1),
      cursor: row && { id: row.id, createdAt: row.createdAt } };
  } } };
  const read = after => WorkstreamStore.prototype.askPage.call(store, 'ws', { after, limit: 1 }, scope);
  const first = await read();
  assert.ok(first.more);
  assert.deepEqual(first.cursor, { createdAt: 1, id: 'q1' });
  const next = await read(first.cursor);
  assert.equal(next.more, false);
  assert.deepEqual(next.items.map(i => i.id), ['q4']);
  assert.deepEqual(next.cursor, { createdAt: 4, id: 'q4' });
});
