// Offline regressions for the session list, visibility gates and the two cache tiers.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import { ipcMain } from 'electron';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { WorkerTimeline, WorkerTimelinePatchCoalescer, LiveCommandOutputs } from '../dist-electron/orchestration/worker-timeline.js';
import { registerAgentSessionsIpc } from '../dist-electron/ipc/agent-sessions.js';

const bundle = await build({ stdin: { resolveDir: process.cwd(), contents: `
  export { agentSessionClient } from './src/lib/agent-session-client';
  export { createTimelineSnapshotStore } from './src/lib/timeline-snapshot-store';
  export { buildActivityItems, timelineEvents } from './src/lib/activity-center-model';
` }, write: false, format: 'esm', bundle: true });
const { createTimelineSnapshotStore, agentSessionClient, buildActivityItems, timelineEvents } =
  await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
const id = n => 'agent-session-00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const session = n => ({ id: id(n), provider: 'codex', status: 'running', cwd: 'C:/demo', title: 'test',
  providerSessionId: null, pendingQuestions: [], queued: [], createdAt: 1 });
const turn = (key, text) => ({ key, generation: Number(key), startedAt: 1, prompt: '', status: 'running',
  items: [{ kind: 'message', role: 'assistant', id: 'msg', status: 'running', text }] });
const snap = (workerHandle, seq, turns = []) => ({ workerHandle, seq, turns });
const patch = (workerHandle, seq, turns) => ({ workerHandle, seq, header: { workerHandle, seq }, turns });
const options = { cliId: 'codex', model: null, readOnly: false };

test('a single event clones just the changed row, including removal and storage-wide recovery', async t => {
  const manager = new AgentSessionManager({});
  const first = manager.track(session(0));
  for (let i = 1; i < 1000; i++) manager.track(session(i));
  const changes = [];
  t.after(manager.onSessionChange(change => changes.push(change)));
  const events = manager.eventsFor(first, first.generation);
  events.onGoalChanged({ objective: 'small' });
  events.onPermissionStateChanged({ readOnly: true });
  assert.deepEqual(changes.map(row => row.revision), [1, 2]);
  assert.equal(changes[0].upsert.length, 1);
  assert.ok(JSON.stringify(changes[0]).length < 1024);
  assert.equal(changes[0].detailOnly, true);
  assert.equal(changes[1].detailOnly, undefined);
  changes[0].upsert[0].goal.objective = 'changed';
  assert.equal(first.info.goal.objective, 'small');
  manager.storageFailed({ code: 'IO', message: 'test', at: 2 });
  assert.equal(changes.at(-1).upsert.length, 1000);
  manager.storageRecovered([]);
  assert.ok(changes.at(-1).upsert.every(info => !info.storageError));
  await manager.close(id(0));
  assert.deepEqual(changes.at(-1).removed, [id(0)]);
  assert.equal(changes.at(-1).upsert.length, 0);
  assert.equal(manager.sessionRevision, 5);
});

test('initial snapshot races, version gaps, stale events, isolated listeners and deletion', async t => {
  const reads = [];
  let publish;
  globalThis.window = { vibeMeet: { agentSessions: {
    onChanged: fn => { publish = fn; },
    list: () => new Promise(resolve => reads.push(resolve)),
  } } };
  t.after(() => { delete globalThis.window; });
  const client = agentSessionClient;
  let list = 0, a = 0, b = 0;
  t.after(client.subscribe(() => list++));
  t.after(client.subscribeSession(id(0), () => a++));
  t.after(client.subscribeSession(id(1), () => b++));
  const upsert = (revision, n, title, detailOnly = false) =>
    publish({ revision, upsert: [{ ...session(n), title }], removed: [], detailOnly });
  upsert(6, 0, 'during fetch');
  reads.shift()({ ok: true, revision: 5, sessions: [session(0), session(1)] });
  await tick();
  const overview = client.getOverview();
  const second = client.getSession(id(1));
  assert.equal(client.getSession(id(0)).title, 'during fetch');
  list = a = b = 0;
  upsert(7, 0, 'new goal', true);
  assert.deepEqual([list, a, b], [0, 1, 0]);
  assert.equal(client.getOverview(), overview);
  assert.equal(client.getSnapshot()[0].title, 'new goal');
  upsert(6, 0, 'stale');
  upsert(8, 0, 'renamed');
  assert.equal(client.getSession(id(1)), second);
  assert.equal(client.getOverview()[0].title, 'renamed');
  assert.deepEqual([list, a, b], [1, 2, 0]);
  upsert(10, 1, 'newer than missed removal');
  assert.equal(reads.length, 1);
  reads.shift()({ ok: true, revision: 9, sessions: [session(1)] });
  await tick();
  assert.equal(client.getSession(id(0)), undefined);
  assert.equal(client.getSession(id(1)).title, 'newer than missed removal');
  publish({ revision: 11, upsert: [], removed: [id(1)] });
  assert.deepEqual(client.getSnapshot(), []);
});

test('hidden activity cannot poison the detail base; reveal merges patches after a fresh snapshot', async () => {
  let detail, summary;
  const pending = [], watches = new Set();
  const store = createTimelineSnapshotStore(() => ({
    timeline: () => new Promise(resolve => pending.push(resolve)),
    activity: async () => ({ ok: true, timeline: snap('a', 1) }),
    onActivity: cb => { summary = cb; return () => {}; },
    onTimelinePatch: cb => { detail = cb; return () => {}; },
    watchTimeline: handle => { watches.add(handle); return () => watches.delete(handle); },
  }));
  const stop = store.openActivity('a');
  const hide = store.open('a');
  pending.shift()({ ok: true, timeline: snap('a', 3, [turn('1', 'initial')]) });
  await tick();
  hide();
  assert.equal(watches.size, 0);
  summary(snap('a', 8, [turn('2', 'summary')]));
  summary(snap('a', 6));
  assert.equal(store.getActivity('a').seq, 8);
  assert.equal(store.getState('a').timeline.seq, 3);
  const close = store.open('a');
  detail(patch('a', 15, [turn('3', 'live')]));
  assert.equal(store.getState('a').timeline.seq, 3);
  pending.shift()({ ok: true, timeline: snap('a', 12, [turn('1', 'initial'), turn('2', 'hidden text')]) });
  await tick();
  assert.deepEqual(store.getState('a').timeline.turns.map(t => t.items[0].text), ['initial', 'hidden text', 'live']);
  assert.equal(store.getActivity('a').seq, 15);
  close();
  const off = store.open('a');
  pending.shift()({ ok: false, error: 'offline' });
  await tick();
  detail(patch('a', 30, [turn('4', 'missing base')]));
  assert.equal(store.getState('a').error, 'offline');
  assert.equal(store.getState('a').timeline, null);
  off();
  stop();
  store.reset();
});

test('slow detail reads recover from both count and byte overflow without exposing a partial turn', async () => {
  const pending = [];
  let send;
  const store = createTimelineSnapshotStore(() => ({
    timeline: () => new Promise(resolve => pending.push(resolve)),
    watchTimeline: () => () => {},
    onTimelinePatch: fn => { send = fn; return () => {}; },
  }));
  const close = store.open('a');
  for (let i = 1; i <= 129; i++) send(patch('a', i, [turn('1', String(i))]));
  pending.shift()({ ok: true, timeline: snap('a', 0) });
  await tick();
  assert.equal(store.getState('a').timeline, null);
  send(patch('a', 130, [turn('1', 'x'.repeat(4 * 1024 * 1024))]));
  pending.shift()({ ok: true, timeline: snap('a', 129) });
  await tick();
  assert.equal(store.getState('a').timeline, null);
  send(patch('a', 131, [turn('2', 'next')]));
  pending.shift()({ ok: true, timeline: snap('a', 130, [turn('1', 'reloaded')]) });
  await tick();
  assert.deepEqual(store.getState('a').timeline.turns.map(t => t.items[0].text), ['reloaded', 'next']);
  close();
  store.reset();
});

test('byte budget protects split panes and history anchors, then releases them', async () => {
  const api = { timeline: async ({ id }) => ({ ok: true, timeline: snap(id, 1, [turn('1', '汉'.repeat(380))]) }) };
  const store = createTimelineSnapshotStore(() => api, 24, 1800);
  const left = store.open('left'), right = store.open('right');
  await tick();
  assert.deepEqual(store.cachedIds(), ['left', 'right']);
  const release = store.holdAnchor('left');
  left();
  assert.equal(store.cachedIds().length, 2);
  release();
  await tick();
  assert.deepEqual(store.cachedIds(), ['right']);
  assert.equal(store.getState('left').timeline, null);
  right();
  const close = store.open('third');
  await tick();
  assert.deepEqual(store.cachedIds(), ['third']);
  close();
});

test('background approval, its resolution and completion reach activity without output or detail IPC', async t => {
  const handlers = new Map(), sent = [];
  t.mock.method(ipcMain, 'handle', (name, handler) => handlers.set(name, handler));
  const manager = new AgentSessionManager({});
  const info = session(0);
  const { timeline } = manager.track(info);
  const ctx = { timelineWatches: new Set(), liveWindow: () => ({ isDestroyed: () => false, webContents: {
    id: 7, isDestroyed: () => false, send: (name, payload) => sent.push({ name, payload }),
  } }) };
  const registration = registerAgentSessionsIpc(ctx, manager);
  t.after(() => registration.dispose());
  const watch = (visible, sender = 7, handle = info.id) =>
    handlers.get('agent-sessions:watch-timeline')({ sender: { id: sender } }, { id: handle, visible });
  assert.equal((await watch(true, 8)).ok, false);
  assert.equal((await watch(true, 7, 'invalid')).ok, false);
  timeline.beginTurn({ dispatchId: 'd', prompt: 'go' });
  timeline.apply({ type: 'item', item: { id: 'c', kind: 'command', command: 'build', output: 'large'.repeat(9000) } });
  timeline.apply({ type: 'item', item: { id: 'f', kind: 'file_change', files: [
    { path: 'a', diff: 'large'.repeat(9000) }, { path: 'b', diff: '+b' },
  ] } });
  const request = { approvalId: 'p', dispatchId: 'd', method: 'm', tool: 'test', input: 'review', status: 'pending' };
  timeline.upsertApproval(request);
  const activity = sent.at(-1).payload;
  assert.equal(sent.at(-1).name, 'agent-sessions:activity');
  assert.ok(!JSON.stringify(activity).includes('large'));
  const buildRow = value => buildActivityItems({ sessions: [info], timeline: () => value, workstreams: [], terminals: [],
    index: null, now: 1 }).items[0];
  assert.equal(buildRow(activity).detail.kind, 'approval');
  assert.ok(timelineEvents(activity).some(e => e.text.includes('2 个文件')));
  timeline.upsertApproval({ ...request, status: 'approved' });
  assert.equal(buildRow(sent.at(-1).payload).group, 'running');
  timeline.apply({ type: 'item', item: { id: 'm', kind: 'message', text: 'summary', role: 'assistant' } });
  timeline.completeTurn({ status: 'completed' });
  info.status = 'idle';
  assert.equal(buildRow(sent.at(-1).payload).detail.summary, 'summary');
  assert.equal(sent.filter(e => e.name.endsWith('timeline-patch')).length, 0);
  assert.equal((await watch(true)).ok, true);
  timeline.beginTurn({ dispatchId: 'd2', prompt: 'more' });
  await delay(90);
  assert.equal(sent.at(-1).name, 'agent-sessions:timeline-patch');
  await watch(false);
  assert.equal(ctx.timelineWatches.size, 0);
});

test('direct, Swarm and Workstream coalescers drop unobserved output even mid-batch', () => {
  const watches = new Set(), sent = [];
  const outputs = new LiveCommandOutputs();
  const batch = new WorkerTimelinePatchCoalescer(p => sent.push(p), 40, outputs, watches);
  for (const handle of [id(0), 'swarm:member1', 'workstream:task1']) {
    const tl = new WorkerTimeline({ ...options, workerHandle: handle, onPatch: c => batch.push(c) });
    tl.beginTurn({ dispatchId: 'd', prompt: 'work' });
    const append = () => tl.apply({ type: 'delta', kind: 'command', id: 'cmd', field: 'output', delta: 'x'.repeat(4096) });
    append();
    batch.flush();
    assert.equal(sent.length, 0);
    watches.add(handle);
    append();
    watches.delete(handle);
    batch.flush();
    assert.equal(sent.length, 0);
    watches.add(handle);
    append();
    batch.flush();
    const item = sent.pop().turns[0].items[0];
    assert.equal(outputs.read(item.liveOutput.token, 'read').length, 12288);
    watches.delete(handle);
    tl.completeTurn({ status: 'completed' });
    assert.equal(outputs.read(item.liveOutput.token, 'read'), null);
  }
  batch.dispose();
});
