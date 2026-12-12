import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { WorkerTimeline, WorkerTimelinePatchCoalescer, TIMELINE_LIMITS } from '../dist-electron/orchestration/worker-timeline.js';

const source = await readFile(new URL('../src/lib/worker-timeline-model.ts', import.meta.url), 'utf8');
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
});
const { applyWorkerTimelinePatch: merge } = await import('data:text/javascript;base64,' + Buffer.from(outputText).toString('base64'));

test('saving reuses only unchanged archives, keeps metadata fresh and drops excluded sessions', async t => {
  const manager = new AgentSessionManager({});
  const save = () => JSON.parse(manager.serialize()).sessions;
  const add = id => manager.track({ id, provider: 'codex', providerSessionId: id, createdAt: Number(id) });
  const a = add('1');
  const b = add('2');
  const countA = t.mock.method(a.timeline, 'archive').mock;
  const countB = t.mock.method(b.timeline, 'archive').mock;
  save();
  await manager.rename('1', 'updated');
  assert.equal(save().find(session => session.id === '1').title, 'updated');
  assert.equal(countA.callCount(), 1);
  a.timeline.beginTurn({ dispatchId: 'd', prompt: 'hello' });
  assert.equal(save().find(session => session.id === '1').timeline.turns[0].prompt, 'hello');
  assert.equal(countA.callCount(), 2);
  assert.equal(countB.callCount(), 1);
  b.timeline.setMeta({ alive: false });
  assert.equal(save().find(session => session.id === '2').timeline.alive, false);
  assert.equal(countB.callCount(), 2);
  manager.sessions.delete('2');
  assert.equal(save().length, 1);
  assert.equal(manager.archives.has(b.timeline), false);
});

function stream(t) {
  let snapshot = null;
  let last;
  const batch = new WorkerTimelinePatchCoalescer(patch => {
    last = patch;
    snapshot = merge(snapshot, patch);
  });
  t.after(() => batch.dispose());
  const timeline = new WorkerTimeline({
    workerHandle: 'w', cliId: 'codex', model: null, readOnly: true, onPatch: change => batch.push(change),
  });
  return {
    timeline, begin: id => timeline.beginTurn({ dispatchId: String(id), prompt: 'hi' }),
    add: (id, text = id) => timeline.apply({ type: 'notice', level: 'info', id, text }),
    flush: () => { batch.flush(); return snapshot; }, patch: () => last,
  };
}

test('500 turns retain the same window on both sides, including a batch larger than the window', t => {
  const { timeline, begin, flush, patch } = stream(t);
  for (let i = 0; i < 500; i++) {
    begin(i);
    if (i < 250) flush();
  }
  const snapshot = flush();
  assert.equal(snapshot.turns.length, TIMELINE_LIMITS.maxTurns);
  assert.deepEqual(snapshot, timeline.snapshot());
  assert.equal(patch().turns.length, TIMELINE_LIMITS.maxTurns);
  assert.equal(merge(snapshot, patch()), snapshot);
});

test('item eviction is scoped to one turn and same-batch updates cannot revive evicted items', t => {
  const { timeline, begin, add, flush } = stream(t);
  begin(1);
  add('0');
  begin(2);
  for (let i = 0; i < TIMELINE_LIMITS.maxItemsPerTurn; i++) add(String(i));
  const before = flush();
  add('0', 'pending update');
  add('1', 'also evicted');
  add('next');
  add('0', 'new incarnation');
  const after = flush();
  assert.equal(before.turns[1].items[0].text, '0');
  assert.equal(after.turns[0], before.turns[0]);
  assert.equal(after.turns[1].items.at(-1).text, 'new incarnation');
  assert.deepEqual(after, timeline.snapshot());
});

test('large live updates trim older content while preserving pending decisions and current output', t => {
  const { timeline, begin, add, flush } = stream(t);
  begin(1);
  timeline.upsertApproval({ approvalId: 'a', dispatchId: '1', method: 'm', tool: 'x', status: 'pending' });
  for (let i = 0; i < 16; i++) add(String(i), '大'.repeat(60000));
  const snapshot = flush();
  assert.equal(snapshot.turns[0].itemsTrimmed, true);
  assert.equal(snapshot.turns[0].items[0].kind, 'approval');
  assert.equal(snapshot.turns[0].items.at(-1).id, '15');
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) < TIMELINE_LIMITS.liveBytes);
  assert.equal(timeline.activeTurn.items.length, 17);
});

test('transient driver updates notify views without scheduling a save', () => {
  const manager = new AgentSessionManager({});
  const session = manager.track({ id: 's', provider: 'codex', providerSessionId: 'p' });
  const events = manager.eventsFor(session, session.generation);
  const updates = [];
  manager.onSessionsChanged(([info]) => updates.push(info));
  manager.writer = { write: () => assert.fail('transient update scheduled persistence') };
  events.onGoalChanged({ objective: 'test' });
  events.onPermissionStateChanged({ readOnly: true });
  events.onAutoReviewDenied('turn', { reason: 'denied' });
  assert.equal(updates.length, 3);
  assert.equal(updates[0].goal.objective, 'test');
  assert.equal(updates[1].effectivePermission.readOnly, true);
  assert.equal(updates[2].autoReviewDenial.reason, 'denied');
});

test('live trimming keeps running steps in place through later deltas', t => {
  const { timeline, begin, add, flush } = stream(t);
  begin(1);
  for (const kind of ['command', 'tool_call', 'message']) {
    timeline.apply({ type: 'item', item: { id: kind, kind, status: 'running',
      ...(kind === 'command' ? { output: 'x'.repeat(60000) } : {}) } });
  }
  for (let i = 0; i < 40; i++) add('bulk' + i, 'b'.repeat(60000));
  const before = flush();
  timeline.apply({ type: 'delta', id: 'command', kind: 'command', field: 'output', delta: 'more' });
  const after = flush();
  for (const snapshot of [before, after]) {
    assert.deepEqual(snapshot.turns[0].items.slice(0, 3).map(item => item.id), ['command', 'tool_call', 'message']);
    assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= TIMELINE_LIMITS.liveBytes);
  }
  assert.equal(before.turns[0].items[0].output.length, 60000);
  assert.ok(after.turns[0].items[0].output.endsWith('more'));
});

test('late updates to locally trimmed items recover their place before newer items', t => {
  const { begin, add, flush } = stream(t);
  begin(1);
  for (let i = 0; i < 40; i++) add('bulk' + i, 'b'.repeat(60000));
  assert.equal(flush().turns[0].items[0].id, 'bulk6');
  add('bulk1', 'short update');
  const items = flush().turns[0].items;
  assert.equal(items[0].id, 'bulk1');
  assert.equal(items.at(-1).id, 'bulk39');
});

test('prompt-only streams match the capped snapshot even across separate flushes', t => {
  const { timeline, flush } = stream(t);
  let before;
  for (let i = 0; i < 200; i++) {
    timeline.beginTurn({ dispatchId: String(i), prompt: 'x'.repeat(16384) });
    if (i === 10) before = flush();
    if (i === 140) flush();
  }
  const live = flush();
  const expected = timeline.snapshot();
  assert.equal(Buffer.byteLength(JSON.stringify(live)), Buffer.byteLength(JSON.stringify(expected)));
  assert.deepEqual(live, expected);
  assert.equal(before.turns[0].prompt.length, 16384);
});

test('header pressure drops old empty turns before the newest turn', t => {
  const { begin, flush, patch } = stream(t);
  for (let i = 0; i < 40; i++) begin(i);
  flush();
  const live = merge(null, { ...patch(), liveBytes: 1024 });
  assert.ok(Buffer.byteLength(JSON.stringify(live)) <= 1024);
  assert.equal(live.turns.at(-1).dispatchId, '39');
});

test('context usage samples refresh the view without scheduling persistence', () => {
  const manager = new AgentSessionManager({});
  const session = manager.track({ id: 's', provider: 'codex', providerSessionId: 'p' });
  const events = manager.eventsFor(session, session.generation);
  let usage;
  manager.onSessionsChanged(([info]) => { usage = info.contextUsage; });
  manager.writer = { write: () => assert.fail('context usage scheduled persistence') };
  events.onContextUsage({ usage: { inputTokens: 100 }, contextWindow: 1000 });
  assert.equal(usage.usedTokens, 100);
});
