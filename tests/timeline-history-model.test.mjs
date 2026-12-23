// Durable-history paging in the renderer (transpiled from src/lib directly).
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-timeline-history-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const source = readFileSync(new URL('../src/lib/timeline-history-model.ts', import.meta.url), 'utf8');
const file = join(dir, 'timeline-history-model.mjs');
writeFileSync(file, ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
const m = await import(pathToFileURL(file).href);

const turn = (n, items = []) => ({
  key: `d${n}#${n}`, dispatchId: `d${n}`, turnId: null, generation: n, prompt: `p${n}`, startedAt: n, completedAt: n,
  status: 'completed', stopReason: null, usage: null, error: null, items,
});
const item = (id) => ({ id, kind: 'notice', level: 'info', text: id, startedAt: 1, completedAt: 1 });
const live = (turns, extra = {}) => ({ workerHandle: 'swarm:m1', providerSessionId: null, cliId: 'codex', model: null, readOnly: false, alive: true, seq: 1, turns, ...extra });

test('older pages go in front of the live window, keep its patches and report when history ends', () => {
  const snap = live([turn(51), turn(52)], { olderHistory: true });
  let state = m.EMPTY_TIMELINE_HISTORY;
  assert.equal(m.mergeTimelineHistory(snap, state), snap, 'nothing loaded: the live snapshot as is');
  assert.deepEqual(m.olderPageRequest(snap), { beforeTurn: 'd51#51' });
  state = m.addOlderPage(state, { turns: [turn(1), turn(2), turn(51)], more: true }, 'd51#51');
  let merged = m.mergeTimelineHistory(snap, state);
  assert.deepEqual(merged.turns.map((t) => t.generation), [1, 2, 51, 52]);
  assert.equal(merged.olderHistory, true);
  assert.deepEqual(m.olderPageRequest(merged), { beforeTurn: 'd1#1' });
  state = m.addOlderPage(state, { turns: [turn(0)], more: false }, 'd51#51');
  // A streamed patch to the live window keeps the loaded pages.
  const patched = live([turn(51), { ...turn(52), status: 'running' }, turn(53)], { olderHistory: true });
  assert.equal(m.reconcileTimelineHistory(state, patched), state);
  merged = m.mergeTimelineHistory(patched, state);
  assert.deepEqual(merged.turns.map((t) => t.generation), [0, 1, 2, 51, 52, 53]);
  assert.equal(merged.olderHistory, undefined);
  assert.equal(m.olderPageRequest(merged), null);
});

test('loaded pages reset once turns leave the live window, so the list never shows a gap', () => {
  let state = m.addOlderPage(m.EMPTY_TIMELINE_HISTORY, { turns: [turn(1)], more: false }, 'd51#51');
  const moved = live([turn(52), turn(53)], { olderHistory: true });
  state = m.reconcileTimelineHistory(state, moved);
  assert.deepEqual(state.older, []);
  assert.equal(state.more, null);
  assert.deepEqual(m.mergeTimelineHistory(moved, state).turns.map((t) => t.generation), [52, 53]);
});

test('earlier items of a large turn are prepended once and the remaining ordinal follows the latest page', () => {
  const big = { ...turn(7, [item('i40'), item('i41')]), itemsBefore: 40 };
  const snap = live([big]);
  let state = m.addItemsPage(m.EMPTY_TIMELINE_HISTORY, big.key, { turns: [{ ...turn(7, [item('i20'), item('i39')]), itemsBefore: 20 }], more: true });
  let merged = m.mergeTimelineHistory(snap, state);
  assert.deepEqual(merged.turns[0].items.map((i) => i.id), ['i20', 'i39', 'i40', 'i41']);
  assert.equal(merged.turns[0].itemsBefore, 20);
  state = m.addItemsPage(state, big.key, { turns: [turn(7, [item('i0'), item('i20')])], more: false });
  merged = m.mergeTimelineHistory(snap, state);
  assert.deepEqual(merged.turns[0].items.map((i) => i.id), ['i0', 'i20', 'i39', 'i40', 'i41']);
  assert.equal('itemsBefore' in merged.turns[0], false);
  assert.equal(m.addItemsPage(state, 'missing', { turns: [], more: false }), state);
});

test('item pages are freed only when their parent turns leave the live and paged history', () => {
  let state = m.addOlderPage(m.EMPTY_TIMELINE_HISTORY, { turns: [turn(1)], more: false }, 'd2#2');
  for (const n of [1, 2, 3]) {
    state = m.addItemsPage(state, turn(n).key, { turns: [turn(n, [item('large')])], more: false });
  }
  assert.equal(m.reconcileTimelineHistory(state, live([turn(2), turn(3)])), state);
  state = m.reconcileTimelineHistory(state, live([turn(3)]));
  assert.deepEqual(Object.keys(state.extras), ['d3#3']);
  assert.deepEqual(m.reconcileTimelineHistory(state, null).extras, {});
});
