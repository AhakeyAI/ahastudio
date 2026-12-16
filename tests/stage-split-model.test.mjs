// Main-stage side-by-side split (transpiled from src/lib directly): the pure split model's invariants
// (primary and secondary never match, dead / off-folder ids never render), open / toggle / swap /
// select / close transitions, focus, ratio clamping, narrow-stage stacking, retained visibility, and
// the localStorage preferences round trip.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import ts from 'typescript';

const moduleUrl = (source) => `data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
}).outputText).toString('base64')}`;
const loadTs = async (relPath, rewrites = {}) => {
  let src = await readFile(new URL(relPath, import.meta.url), 'utf8');
  for (const [from, toUrl] of Object.entries(rewrites)) src = src.replaceAll(`'${from}'`, JSON.stringify(toUrl));
  return moduleUrl(src);
};

const modelUrl = await loadTs('../src/lib/stage-split-model.ts');
const m = await import(modelUrl);
const store = await import(await loadTs('../src/lib/stage-split-store.ts', { './stage-split-model': modelUrl }));

const S = (over = {}) => ({ ...m.DEFAULT_STAGE_SPLIT, ...over });
const open = (secondaryId, over = {}) => S({ open: true, secondaryId, ...over });
const ids = ['conv', 'term', 'diff', 'file'];

test('split model: defaults, ratio clamping and double-click equalize value', () => {
  assert.deepEqual(m.DEFAULT_STAGE_SPLIT, { open: false, secondaryId: null, direction: 'horizontal', ratio: 0.5, focused: 'primary' });
  assert.equal(m.clampStageSplitRatio(0.05), 0.2);
  assert.equal(m.clampStageSplitRatio(0.95), 0.8);
  assert.equal(m.clampStageSplitRatio(0.42), 0.42);
  assert.equal(m.clampStageSplitRatio(Number.NaN), 0.5);
  assert.equal(m.clampStageSplitRatio(Infinity), 0.5);
  const s = open('term');
  assert.equal(m.setStageSplitRatio(s, 0.5), s, 'unchanged ratio keeps the same object');
  assert.equal(m.setStageSplitRatio(s, 0.01).ratio, 0.2);
  assert.equal(m.setStageSplitRatio(s, 2).ratio, 0.8);
  assert.equal(m.stageSplitRatioAt(300, 1000), 0.3);
  assert.equal(m.stageSplitRatioAt(50, 1000), 0.2);
  assert.equal(m.stageSplitRatioAt(980, 1000), 0.8);
  assert.equal(m.stageSplitRatioAt(10, 0), 0.5, 'unmeasured stage (display:none) falls back to an even split');
  assert.equal(m.stageSplitRatioForKey(0.5, 'ArrowLeft', 'horizontal'), 0.48);
  assert.equal(m.stageSplitRatioForKey(0.5, 'ArrowDown', 'vertical'), 0.52);
  assert.equal(m.stageSplitRatioForKey(0.5, 'ArrowDown', 'horizontal'), null);
  assert.equal(m.stageSplitRatioForKey(0.5, 'Home', 'horizontal'), 0.2);
  assert.equal(m.stageSplitRatioForKey(0.5, 'End', 'vertical'), 0.8);
  assert.equal(m.stageSplitRatioForKey(0.21, 'ArrowLeft', 'horizontal'), 0.2);
});

test('split model: resolve never shows primary === secondary, a missing id or an off-folder tab, and keeps the stored pair', () => {
  const s = open('term');
  assert.equal(m.resolveStageSplit(s, 'conv', ids), s, 'a valid split is returned as is');
  assert.deepEqual(m.resolveStageSplit(s, 'term', ids), S(), 'secondary equal to primary shows no split');
  assert.deepEqual(m.resolveStageSplit(s, null, ids), S(), 'no primary (landing) shows no split');
  assert.deepEqual(m.resolveStageSplit(s, 'conv', ['conv', 'diff']), S(), 'secondary not visible (closed or another folder)');
  assert.deepEqual(m.resolveStageSplit(s, 'other', ['other', 'diff']), S(), 'folder switch: the other folder shows no split');
  assert.equal(m.resolveStageSplit(s, 'conv', ids), s, 'back in the folder: the pair shows again (stored state unchanged)');
  assert.deepEqual(m.resolveStageSplit(s, 'ghost', ids), S(), 'primary not visible');
  assert.deepEqual(m.resolveStageSplit(S({ secondaryId: 'term' }), 'conv', ids), S(), 'closed split stays closed');
  const keepPrefs = m.resolveStageSplit(open('term', { direction: 'vertical', ratio: 0.3 }), 'term', ids);
  assert.equal(keepPrefs.direction, 'vertical');
  assert.equal(keepPrefs.ratio, 0.3, 'reconciling keeps direction and ratio');
});

test('split model: toggle picks a preferred, then the next, then the previous tab; never the primary', () => {
  assert.deepEqual(m.toggleStageSplit(S(), 'conv', ids), open('term'));
  assert.deepEqual(m.toggleStageSplit(S(), 'file', ids), open('diff'), 'last tab: the one before it');
  assert.deepEqual(m.toggleStageSplit(S(), 'conv', ids, ['conv', 'gone', 'file']), open('file'), 'preferred skips primary and dead ids');
  assert.deepEqual(m.toggleStageSplit(open('term'), 'conv', ids), S(), 'open split closes');
  assert.deepEqual(m.toggleStageSplit(S(), 'conv', ['conv']), S(), 'a single tab cannot split');
  assert.deepEqual(m.toggleStageSplit(S(), null, ids), S(), 'landing cannot split');
  assert.deepEqual(m.toggleStageSplit(open('term'), 'term', ids), open('diff'), 'a stale pair (secondary became primary) re-opens with a valid secondary');
  assert.equal(m.pickStageSplitCandidate('x', ['a', 'b']), 'a', 'primary not listed: first other tab');
  assert.equal(m.pickStageSplitCandidate('a', []), null);
});

test('split model: open in split binds the secondary; opening the primary trades places instead of duplicating', () => {
  let r = m.openInStageSplit(S(), 'conv', 'diff', ids);
  assert.deepEqual(r, { state: open('diff', { focused: 'secondary' }), primaryId: 'conv' });
  r = m.openInStageSplit(r.state, 'conv', 'file', ids);
  assert.deepEqual(r, { state: open('file', { focused: 'secondary' }), primaryId: 'conv' }, 'another preview replaces the secondary, primary untouched');
  r = m.openInStageSplit(open('file'), 'conv', 'conv', ids);
  assert.deepEqual(r, { state: open('conv', { focused: 'secondary' }), primaryId: 'file' }, 'primary into split: the old secondary becomes primary');
  r = m.openInStageSplit(S(), 'conv', 'conv', ids, ['diff']);
  assert.deepEqual(r, { state: open('conv', { focused: 'secondary' }), primaryId: 'diff' }, 'no split yet: a preferred tab becomes primary');
  r = m.openInStageSplit(S(), 'conv', 'conv', ['conv']);
  assert.deepEqual(r, { state: S(), primaryId: 'conv' }, 'only one tab: nothing changes');
  r = m.openInStageSplit(S(), 'conv', 'ghost', ids);
  assert.deepEqual(r, { state: S(), primaryId: 'conv' }, 'a tab outside the visible set is never bound');
  r = m.openInStageSplit(S(), null, 'diff', ids);
  assert.equal(r.primaryId, 'file', 'no primary yet: the neighbouring tab fills it');
  assert.notEqual(r.primaryId, r.state.secondaryId);
});

test('split model: swap trades panes and keeps focus on the same content', () => {
  const r = m.swapStageSplit(open('term', { focused: 'primary' }), 'conv', ids);
  assert.deepEqual(r, { state: open('conv', { focused: 'secondary' }), primaryId: 'term' });
  const back = m.swapStageSplit(r.state, r.primaryId, ids);
  assert.deepEqual(back, { state: open('term', { focused: 'primary' }), primaryId: 'conv' });
  const closed = S();
  assert.deepEqual(m.swapStageSplit(closed, 'conv', ids), { state: closed, primaryId: 'conv' }, 'no split: no-op');
});

test('split model: selecting the secondary tab focuses it; any other tab becomes primary', () => {
  const s = open('term');
  let r = m.selectStageSplitTab(s, 'conv', 'term', ids);
  assert.deepEqual(r, { state: open('term', { focused: 'secondary' }), primaryId: 'conv' });
  assert.equal(m.selectStageSplitTab(r.state, 'conv', 'term', ids).state, r.state, 'already focused: same object');
  r = m.selectStageSplitTab(r.state, 'conv', 'diff', ids);
  assert.deepEqual(r, { state: open('term', { focused: 'primary' }), primaryId: 'diff' });
  r = m.selectStageSplitTab(S(), 'conv', 'term', ids);
  assert.deepEqual(r, { state: S(), primaryId: 'term' }, 'no split: plain tab switch');
  // Selecting a different-folder tab while split: the pair does not resolve there.
  r = m.selectStageSplitTab(s, 'conv', 'other', ['other']);
  assert.deepEqual(m.resolveStageSplit(r.state, r.primaryId, ['other']), S());
});

test('split model: closing the secondary closes the split; closing the primary promotes the secondary', () => {
  const s = open('term', { ratio: 0.3, direction: 'vertical', focused: 'secondary' });
  assert.deepEqual(m.stageSplitAfterClose(s, 'conv', 'term'), { state: S({ ratio: 0.3, direction: 'vertical' }), primaryId: 'conv' });
  assert.deepEqual(m.stageSplitAfterClose(s, 'conv', 'conv'), { state: S({ ratio: 0.3, direction: 'vertical' }), primaryId: 'term' });
  assert.deepEqual(m.stageSplitAfterClose(s, 'conv', 'diff'), { state: s, primaryId: 'conv' }, 'an unrelated tab changes nothing');
  assert.deepEqual(m.stageSplitAfterClose(S(), 'conv', 'conv'), { state: S(), primaryId: null }, 'no split: the workspace picks the next tab');
  assert.deepEqual(m.pruneStageSplit(s, new Set(['conv'])), S({ ratio: 0.3, direction: 'vertical' }), 'secondary closed elsewhere');
  assert.equal(m.pruneStageSplit(s, ['conv', 'term']), s);
  assert.deepEqual(m.pruneStageSplit(S({ open: true }), []), S(), 'an open split without a secondary is closed');
});

test('split model: focus, direction toggle and narrow-stage stacking', () => {
  const s = open('term');
  assert.equal(m.focusStageSplit(s, 'primary'), s);
  assert.equal(m.focusStageSplit(s, 'secondary').focused, 'secondary');
  assert.equal(m.focusStageSplit(S(), 'secondary').focused, 'primary', 'no secondary to focus');
  assert.equal(m.toggleStageSplitDirection(s).direction, 'vertical');
  assert.equal(m.toggleStageSplitDirection(m.toggleStageSplitDirection(s)).direction, 'horizontal');
  assert.equal(m.setStageSplitDirection(s, 'horizontal'), s);
  assert.equal(m.STAGE_SPLIT_NARROW_WIDTH, 880);
  assert.equal(m.effectiveStageSplitDirection('horizontal', 879), 'vertical', 'narrow stage stacks');
  assert.equal(m.effectiveStageSplitDirection('horizontal', 880), 'horizontal');
  assert.equal(m.effectiveStageSplitDirection('vertical', 2000), 'vertical');
  assert.equal(m.effectiveStageSplitDirection('horizontal', 0), 'horizontal', 'unmeasured (hidden) stage keeps the preference');
  assert.equal(m.effectiveStageSplitDirection('horizontal', null), 'horizontal');
});

test('split model: retained visibility shows exactly primary and secondary; overlays block input', () => {
  assert.deepEqual(m.stageSplitVisibility('conv', 'conv', 'term', false), { hidden: false, interactive: true, slot: 'primary' });
  assert.deepEqual(m.stageSplitVisibility('term', 'conv', 'term', false), { hidden: false, interactive: true, slot: 'secondary' });
  assert.deepEqual(m.stageSplitVisibility('diff', 'conv', 'term', false), { hidden: true, interactive: false, slot: null });
  assert.deepEqual(m.stageSplitVisibility('term', 'conv', 'term', true), { hidden: false, interactive: false, slot: 'secondary' });
  assert.deepEqual(m.stageSplitVisibility('term', null, 'term', false), { hidden: false, interactive: true, slot: 'secondary' }, 'agent view covers the primary; the secondary stays');
  assert.deepEqual(m.stageSplitVisibility('conv', 'conv', null, false), { hidden: false, interactive: true, slot: 'primary' });
});

test('split store: preferences round-trip through localStorage, junk falls back to defaults', () => {
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, String(v)) };
  assert.deepEqual(store.readStageSplit(storage), m.DEFAULT_STAGE_SPLIT);
  store.writeStageSplit(storage, open('term', { direction: 'vertical', ratio: 0.31, focused: 'secondary' }));
  assert.deepEqual(JSON.parse(data.get(store.STAGE_SPLIT_STORAGE_KEY)), { open: true, secondaryId: 'term', direction: 'vertical', ratio: 0.31 });
  assert.deepEqual(store.readStageSplit(storage), open('term', { direction: 'vertical', ratio: 0.31 }), 'focus is not persisted');
  store.writeStageSplit(storage, S({ ratio: 0.7 }));
  assert.deepEqual(store.readStageSplit(storage), S({ ratio: 0.7 }));
  for (const raw of ['{', 'null', '42', '"x"', '[]']) assert.deepEqual(store.parseStageSplit(raw), m.DEFAULT_STAGE_SPLIT, raw);
  assert.deepEqual(store.parseStageSplit(JSON.stringify({ open: true, secondaryId: '', direction: 'diagonal', ratio: 9 })), S({ ratio: 0.8 }));
  assert.deepEqual(store.parseStageSplit(JSON.stringify({ open: true, secondaryId: 5 })), S(), 'an open split needs a string id');
  assert.deepEqual(store.readStageSplit({ getItem() { throw new Error('denied'); } }), m.DEFAULT_STAGE_SPLIT);
  assert.doesNotThrow(() => store.writeStageSplit({ setItem() { throw new Error('quota'); } }, S()));
  assert.deepEqual(store.readStageSplit(undefined), m.DEFAULT_STAGE_SPLIT);
  // Reconciled on mount: a persisted pair whose window is gone never renders.
  const restored = store.parseStageSplit(JSON.stringify({ open: true, secondaryId: 'gone', direction: 'horizontal', ratio: 0.4 }));
  assert.deepEqual(m.resolveStageSplit(restored, 'conv', ids), S({ ratio: 0.4 }));
});

test('shortcut: Mod+\\ toggles the stage split everywhere except inside a Windows / Linux terminal (SIGQUIT)', async () => {
  const keys = await import(await loadTs('../src/lib/workspace-shortcuts.ts'));
  const ev = (key, over = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...over });
  const ctx = (over = {}) => ({ mac: false, inTerminal: false, inTextField: false, inDialog: false, activeKind: 'session', ...over });
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { ctrlKey: true }), ctx()), 'toggle-stage-split');
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { ctrlKey: true }), ctx({ inTextField: true })), 'toggle-stage-split', 'works from the composer');
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { ctrlKey: true }), ctx({ activeKind: 'terminal' })), 'toggle-stage-split');
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { ctrlKey: true }), ctx({ activeKind: 'terminal', inTerminal: true })), null, 'Ctrl+\\ stays SIGQUIT in a shell');
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { metaKey: true }), ctx({ mac: true, inTerminal: true, activeKind: 'terminal' })), 'toggle-stage-split');
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { ctrlKey: true }), ctx({ mac: true })), null, 'Ctrl+\\ is not ⌘\\ on macOS');
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { ctrlKey: true }), ctx({ activeKind: 'none' })), null, 'nothing to split on the landing');
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { ctrlKey: true, shiftKey: true }), ctx()), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { ctrlKey: true, altKey: true }), ctx()), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev('\\', { ctrlKey: true }), ctx({ inDialog: true })), null);
  assert.equal(keys.overlayShortcutAction('toggle-stage-split'), 'blocked', 'settings overlay: the hidden stage is not split');
  // Terminal-internal pane splits keep their own chords.
  const cs = { ctrlKey: true, shiftKey: true };
  assert.equal(keys.resolveWorkspaceShortcut(ev('D', cs), ctx({ activeKind: 'terminal', inTerminal: true })), 'split-horizontal');
  assert.equal(keys.resolveWorkspaceShortcut(ev('E', cs), ctx({ activeKind: 'terminal', inTerminal: true })), 'split-vertical');
});

test('split wiring: new split terminal joins the shown folder, swap hides under a sub-agent, dead secondaries are pruned', async () => {
  const closed = S({ ratio: 0.3 });
  assert.equal(m.pruneStageSplit(closed, []), closed, 'a closed split is returned as is, so the prune effect never loops');
  const read = (rel) => readFile(new URL(rel, import.meta.url), 'utf8');
  const [workspace, stage, header] = await Promise.all([
    read('../src/components/LocalTerminalWorkspace.tsx'),
    read('../src/components/workspace/WorkspaceStage.tsx'),
    read('../src/components/workspace/StageSplitHeader.tsx'),
  ]);
  const newTerminal = workspace.slice(workspace.indexOf('const openTerminalInSplit'), workspace.indexOf('const toggleSplit'));
  assert.match(newTerminal, /const at = selectedCwd \?\? activePaneCwd;/, 'filed under the folder whose tabs are split candidates');
  assert.match(workspace, /if \(!stageWindowStore\.isHydrated\(\)\) return;\s*const liveIds[^;]+;\s*setSplitState\(\(prev\) => pruneStageSplit\(prev, liveIds\)\);/);
  assert.match(stage, /primaryId=\{primaryId\}/, 'the header marks no primary tab while a sub-agent covers it');
  assert.match(stage, /\{\.\.\.\(agentView \? \{\} : \{ onSwap: split\.actions\.swap \}\)\}/);
  assert.match(header, /onSwap\?: \(\) => void;/);
  assert.match(header, /\{onSwap && \(/);
});
