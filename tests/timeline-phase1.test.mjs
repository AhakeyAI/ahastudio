import assert from 'node:assert/strict';
import { test } from 'node:test';
import { serialize } from 'node:v8';
import { ipcMain } from 'electron';
import { TimelineJournal } from '../dist-electron/agent-runtime/timeline-journal.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { registerAgentSessionsIpc } from '../dist-electron/ipc/agent-sessions.js';
import {
  LiveCommandOutputs, TIMELINE_LIMITS, trimTimelineSnapshot, WorkerTimeline, WorkerTimelinePatchCoalescer,
} from '../dist-electron/orchestration/worker-timeline.js';

const defaults = { workerHandle: 'agent-session-00000000-0000-4000-8000-000000000001', cliId: 'codex', model: null, readOnly: true };
const delta = text => ({ type: 'delta', kind: 'command', id: 'cmd', field: 'output', delta: text });
const bytes = value => Buffer.byteLength(JSON.stringify(value));

// Independent slow reference using the original whole-snapshot budget and trim order.
function reference(snapshot, limit) {
  const copy = structuredClone(snapshot);
  let size = bytes(copy);
  while (size > limit && copy.turns.length > 1) {
    size -= bytes(copy.turns.shift()) + 1;
    copy.olderHistory = true;
  }
  const turn = copy.turns[0];
  while (size > limit && turn?.items.length > 1 && turn.items[0].kind !== 'settlement') {
    size -= bytes(turn.items.shift()) + 1;
    turn.itemsBefore = (turn.itemsBefore ?? 0) + 1;
    turn.itemsTrimmed = true;
  }
  return copy;
}

test('durable tail selection matches full trimming at exact UTF-8 boundaries without aliasing', () => {
  const timeline = new WorkerTimeline(defaults);
  const check = () => {
    const input = timeline.snapshot(1e8);
    const limits = new Set([0, 1, 512, bytes(input), bytes(input) + 1]);
    let size = bytes(input);
    for (const turn of input.turns.slice(0, -1)) {
      size -= bytes(turn) + 1;
      limits.add(size);
    }
    for (const item of input.turns.at(-1)?.items ?? []) {
      size -= bytes(item) + 1;
      limits.add(size);
    }
    for (const limit of limits) {
      for (const budget of [limit, limit - 1]) {
        const result = trimTimelineSnapshot(input, budget, { durable: true });
        assert.deepEqual(result, reference(input, budget));
        if (result.turns.length) {
          result.turns.at(-1).items.length = 0;
          assert.deepEqual(input, timeline.snapshot(1e8));
        }
      }
    }
  };
  check();
  for (let i = 0; i < 4; i++) {
    timeline.beginTurn({ dispatchId: String(i), prompt: '多语言🙂' });
    check();
    timeline.upsertApproval({ approvalId: 'a' + i, dispatchId: String(i), method: 'm', tool: 'x', status: 'pending' });
    for (let j = 0; j < 4; j++) timeline.apply({ type: 'notice', text: '行\n"😀'.repeat(40 + j) });
    check();
    timeline.completeTurn({ status: 'completed' });
    timeline.addSettlement(String(i), { settlement: 'done', diff: null, summary: 'end', findings: [] });
    timeline.noticeOnTurn(timeline.snapshot().turns.at(-1).key, { id: 'extra', level: 'info', text: 'more' });
    check();
  }
});

test('small durable snapshots stop reading once the tail fills the budget', () => {
  const old = { get items() { throw new Error('read a turn outside the window'); } };
  const input = { ...defaults, turns: [old, { items: [{ kind: 'notice', text: 'x'.repeat(4096) }] }, { items: [] }] };
  const result = trimTimelineSnapshot(input, 1024, { durable: true });
  assert.deepEqual(result.turns, [{ items: [] }]);
  assert.equal(result.olderHistory, true);
});

test('command queue accounting matches full JSON through escaping, split pairs, rewrites and tail rotation', async t => {
  const pauses = [];
  const journal = new TimelineJournal({ port: { writeHistory: async () => {} }, highWaterBytes: 8000, onPressure: v => pauses.push(v) });
  t.after(() => journal.close());
  const timeline = new WorkerTimeline({ ...defaults, history: journal.sink(defaults.workerHandle),
    redact: text => text.replaceAll('hidden-value', '[redacted]') });
  timeline.beginTurn({ dispatchId: 'one', prompt: 'log' });
  const check = event => {
    timeline.apply(event);
    const item = timeline.activeTurn.items[0];
    assert.equal(journal.sizes.get('i' + defaults.workerHandle + '\0one#1\0cmd'), JSON.stringify(item).length * 2);
  };
  const replace = output => check({ type: 'item', item: { id: 'cmd', kind: 'command', output, status: 'running' } });
  replace('a');
  for (const text of ['\ud83d', '\ude00', '"\\\n\t\0', 'hidden-', 'value', 'x'.repeat(5000)]) check(delta(text));
  assert.ok(!timeline.activeTurn.items[0].output.includes('hidden-value'));
  assert.equal(pauses.at(-1), true);
  await journal.flush();
  assert.equal(pauses.at(-1), false);
  replace('😀' + 'a'.repeat(TIMELINE_LIMITS.output - 2));
  check(delta('y'));
  for (const text of ['\0', 'x', '\t', '😀'.repeat(500), '汉'.repeat(70000), 'x'.repeat(65536)]) check(delta(text));
  replace('x'.repeat(TIMELINE_LIMITS.output));
  for (let i = 1; i <= 70; i++) check(delta('片"\n\\🙂'.repeat(i)));
  timeline.completeTurn({ status: 'completed' });
  await journal.flush();
  assert.equal(journal.stats().pendingBytes, 0);
});

test('folded streaming commands stay within a wire budget including the final full patch', t => {
  const outputs = new LiveCommandOutputs();
  let size = 0, last;
  const batch = new WorkerTimelinePatchCoalescer(patch => {
    size += serialize(patch).length;
    last = patch.turns[0].items[0];
  }, 40, outputs);
  t.after(() => batch.dispose());
  const tl = new WorkerTimeline({ ...defaults, onPatch: change => batch.push(change) });
  tl.beginTurn({ dispatchId: 'one', prompt: 'hi' });
  for (let i = 0; i < 64; i++) {
    tl.apply(delta('中文😀'.repeat(1024)));
    batch.flush();
    assert.ok(last.output.length <= 2048);
    assert.ok(last.liveOutput.preview);
  }
  const { token } = last.liveOutput;
  tl.endActiveTurn('failed', 'interrupted');
  batch.flush();
  assert.equal(last.status, 'failed');
  assert.deepEqual(last, tl.snapshot().turns[0].items[0]);
  assert.equal(outputs.read(token, 'read'), null);
  assert.ok(size < 600 * 1024, String(size));
});

test('main-window IPC opens and closes independent live views without persisting preview metadata', async t => {
  const handlers = new Map(), sent = [];
  const original = ipcMain.handle;
  ipcMain.handle = (name, fn) => handlers.set(name, fn);
  t.after(() => { ipcMain.handle = original; });
  const win = { isDestroyed: () => false, webContents: { id: 71, isDestroyed: () => false, send: (name, payload) => {
    if (name === 'agent-sessions:timeline-patch') sent.push(payload);
  } } };
  const manager = new AgentSessionManager({});
  const ipc = registerAgentSessionsIpc({ liveWindow: () => win, liveCommandOutputs: new LiveCommandOutputs() }, manager);
  t.after(() => ipc.dispose());
  const { timeline } = manager.track({ id: defaults.workerHandle, provider: 'codex' });
  timeline.beginTurn({ dispatchId: 'test', prompt: 'cmd' });
  const flush = async () => {
    for (let i = 0; !sent.length && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
    return sent.shift().turns[0].items[0];
  };
  const originalText = 'abc😀' + 'x'.repeat(2047);
  timeline.apply(delta(originalText));
  const first = await flush();
  assert.equal(first.output, 'x'.repeat(2047));
  const { token } = first.liveOutput;
  const handler = handlers.get('agent-sessions:live-output');
  const call = (action, id = 71) => handler({ sender: { id } }, { token, action });
  assert.equal((await call('read', 72)).ok, false);
  assert.equal((await call('read')).output, originalText);
  assert.equal((await call('open')).output, originalText);
  await call('open');
  await call('close');
  timeline.apply(delta('more'));
  const open = await flush();
  assert.equal(open.output, originalText + 'more');
  assert.equal(open.liveOutput.preview, false);
  await call('close');
  timeline.apply(delta('end'));
  assert.equal((await flush()).liveOutput.preview, true);
  timeline.apply({ type: 'item', item: { kind: 'command', id: 'cmd', status: 'completed', exitCode: 0 } });
  const final = await flush();
  assert.equal(final.output, originalText + 'moreend');
  assert.equal(final.liveOutput, undefined);
  assert.deepEqual(final, timeline.snapshot().turns[0].items[0]);
  assert.equal((await call('read')).output, null);
});

test('command previews stay isolated by worker and item incarnation, even with identical provider ids', t => {
  const outputs = new LiveCommandOutputs();
  const patches = new Map();
  const batch = new WorkerTimelinePatchCoalescer(patch => patches.set(patch.workerHandle, patch), 40, outputs);
  t.after(() => batch.dispose());
  const handles = [defaults.workerHandle, 'swarm:m1', 'workstream:a1'];
  const workers = handles.map(workerHandle => {
    const tl = new WorkerTimeline({ ...defaults, workerHandle, onPatch: change => batch.push(change),
      redact: text => text.replaceAll('secret-token', '[hidden]') });
    tl.beginTurn({ dispatchId: 'd', prompt: 'same' });
    tl.apply(delta(workerHandle + 'x'.repeat(5000) + 'secret-'));
    tl.apply(delta('token'));
    return tl;
  });
  batch.flush();
  const tokens = handles.map(id => patches.get(id).turns[0].items[0].liveOutput.token);
  assert.equal(new Set(tokens).size, 3);
  for (const [i, token] of tokens.entries()) {
    assert.equal(outputs.read(token, 'read'), handles[i] + 'x'.repeat(5000) + '[hidden]');
  }
  outputs.read(tokens[0], 'open');
  for (const tl of workers) tl.apply(delta('!'));
  batch.flush();
  assert.deepEqual(handles.map(id => patches.get(id).turns[0].items[0].liveOutput.preview), [false, true, true]);
  const tl = workers[0];
  for (let i = 0; i < TIMELINE_LIMITS.maxItemsPerTurn; i++) tl.apply({ type: 'notice', text: 'notice' });
  tl.apply(delta('replacement'.repeat(500)));
  batch.flush();
  assert.equal(outputs.read(tokens[0], 'read'), null);
  const replacement = patches.get(handles[0]).turns[0].items.at(-1);
  assert.ok(replacement.liveOutput.preview);
  assert.notEqual(replacement.liveOutput.token, tokens[0]);
  outputs.clear();
  assert.equal(outputs.read(replacement.liveOutput.token, 'read'), null);
  tl.apply(delta('after reload'));
  batch.flush();
  assert.ok(patches.get(handles[0]).turns[0].items[0].liveOutput.preview);
});

test('draining partial journal batches releases just the measured rows and accounts for retries', async t => {
  const snapshots = [];
  const journal = new TimelineJournal({
    maxEntries: 1, retryDelayMs: () => 60000,
    port: { async writeHistory(batch) {
      snapshots.push({ pending: journal.stats().pendingBytes, count: batch.items.length });
      if (snapshots.length === 1) throw new Error('temporary failure');
    } },
  });
  t.after(() => journal.close());
  const sink = journal.sink('session');
  const turn = { key: 'row', status: 'running', generation: 1, items: [] };
  const items = Array.from({ length: 5 }, (_, i) => ({
    kind: 'command', id: 'cmd' + i, status: 'running', output: '输出\n'.repeat(1200 + i),
  }));
  const session = { id: 'session', kind: 'direct', payload: null };
  const claim = { path: 'file', sessionId: 'session', turnKey: 'row', at: 1 };
  journal.session(session);
  journal.claim(claim);
  sink.turn(turn);
  for (const item of items) sink.item(turn, item);
  const size = rows => rows.reduce((sum, row) => sum + 2 * JSON.stringify(row).length, 0);
  const all = size([session, claim, { ...turn, items: undefined }, ...items]);
  assert.equal(journal.stats().pendingBytes, all);
  await assert.rejects(journal.flush(), /temporary failure/);
  await journal.flush();
  assert.deepEqual(snapshots.map(x => x.pending), [all, all, ...items.slice(1).map((_, i) =>
    size([{ ...turn, items: undefined }, ...items.slice(i + 1)]))]);
  assert.equal(journal.stats().pendingBytes, 0);
});

test('a mixed batch with a multi-batch field keeps FIFO chunks and withholds terminal status until drained', async t => {
  const batches = [];
  const journal = new TimelineJournal({ port: { async writeHistory(batch) { batches.push(batch); } } });
  t.after(() => journal.close());
  for (const [i, length] of [3 * 1024 * 1024, 512 * 1024, 3000].entries()) {
    const id = 's' + i;
    const tl = new WorkerTimeline({ ...defaults, workerHandle: id, history: journal.sink(id) });
    tl.beginTurn({ dispatchId: 'd', prompt: 'command' });
    tl.apply(delta(String(i).repeat(length)));
    tl.completeTurn({ status: 'completed' });
  }
  await journal.flush();
  assert.ok(batches.length > 1);
  const chunks = batches.flatMap(b => b.texts);
  for (const [i, length] of [3 * 1024 * 1024, 512 * 1024].entries()) {
    const id = 's' + i;
    let offset = 0;
    for (const row of chunks.filter(row => row.sessionId === id)) {
      assert.equal(row.offset, offset);
      offset += row.chunks.join('').length;
    }
    assert.equal(offset, length);
    const lastData = batches.findLastIndex(b => [...b.items, ...b.texts].some(row => row.sessionId === id));
    const final = batches.findIndex(b => b.turns.some(row => row.sessionId === id && row.turn.status === 'completed'));
    assert.ok(final >= lastData);
  }
  assert.ok(batches[0].turns.some(row => row.sessionId === 's0' && row.turn.status === 'running'));
  assert.equal(batches.flatMap(b => b.items).length, 3);
  assert.equal(journal.stats().pendingBytes, 0);
});

test('mixed batches with large single-blob replacements keep reserved items in the same batch', async t => {
  const batches = [];
  const journal = new TimelineJournal({ port: { async writeHistory(batch) { batches.push(batch); } } });
  t.after(() => journal.close());
  // Each replaceFull emits one ~1.6 MiB text write plus a ~128 KiB item row (4 sessions > 6 MiB).
  for (let i = 0; i < 4; i++) {
    const id = 'big' + i;
    const tl = new WorkerTimeline({ ...defaults, workerHandle: id, history: journal.sink(id) });
    tl.beginTurn({ dispatchId: 'd', prompt: 'bulk' });
    tl.apply({ type: 'item', item: { id: 'cmd', kind: 'command', command: 'dump', status: 'completed',
      output: String(i).repeat(800 * 1024) } });
    tl.completeTurn({ status: 'completed' });
  }
  await journal.flush();
  assert.equal(batches.length, 3);
  assert.equal(batches.flatMap(b => b.turns).length, 4, 'no extra running turn headers from crowded-out items');
  assert.equal(batches.flatMap(b => b.items).length, 4);
  for (const batch of batches) {
    assert.equal(batch.items.length, batch.turns.length);
    assert.ok(batch.turns.every(row => row.turn.status === 'completed'));
  }
  assert.equal(journal.stats().pendingBytes, 0);
});

test('LiveCommandOutputs sweeps finished commands that missed projection before hitting the 256 cap', () => {
  const outputs = new LiveCommandOutputs();
  const retained = [];
  for (let i = 0; i < 256; i++) {
    const item = {
      id: 'cmd' + i, kind: 'command', status: 'running', command: 'run', cwd: null,
      output: 'x'.repeat(3000), outputTruncated: false, exitCode: null, durationMs: null, startedAt: 1, completedAt: null,
    };
    retained.push(item);
    const projected = outputs.project(item);
    assert.ok(projected.liveOutput?.preview);
    // Simulate completion while no live window was attached (so project/forget was never called).
    item.status = 'completed';
  }
  const active = {
    id: 'cmd-live', kind: 'command', status: 'running', command: 'run', cwd: null,
    output: 'y'.repeat(3000), outputTruncated: false, exitCode: null, durationMs: null, startedAt: 1, completedAt: null,
  };
  const projected = outputs.project(active);
  assert.ok(projected.liveOutput?.preview, 'finished commands do not exhaust the 256 tracking cap');
  assert.equal(outputs.read(projected.liveOutput.token, 'read'), active.output);
  assert.equal(retained.length, 256);
});
