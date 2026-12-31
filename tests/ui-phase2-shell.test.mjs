// Phase 2 shell (transpiled from src/lib directly): visual-style presets, hex validation, persistence
// and fallback; sidebar width clamp / collapse persistence, per-project collapse and the bind
// decision; Ctrl/Cmd+, and Ctrl/Cmd+B routing; the voice → composer target registry.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-ui-phase2-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function emit(name, tag = '') {
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  const file = join(dir, `${name}${tag}.mjs`);
  // Sibling src/lib imports resolve to the emitted sibling modules.
  writeFileSync(file, output.replace(/from '(\.\/[\w-]+)'/g, "from '$1.mjs'"), 'utf8');
  return pathToFileURL(file).href;
}

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)); },
    removeItem: (key) => { data.delete(key); },
  };
}

const layout = await import(emit('sidebar-layout'));
const keys = await import(emit('workspace-shortcuts'));
emit('composer-drafts');
const targets = await import(emit('composer-targets'));

// Each load gets a fresh module instance: the store reads storage at import time.
async function loadVisualStyle(tag, initial) {
  globalThis.localStorage = memoryStorage(initial);
  return { mod: await import(emit('visual-style', tag)), storage: globalThis.localStorage };
}

test('visual style: hex normalization accepts #RGB / #RRGGBB with or without #, rejects the rest', async () => {
  const { mod } = await loadVisualStyle('-hex');
  assert.equal(mod.normalizeHexColor('#abc'), '#AABBCC');
  assert.equal(mod.normalizeHexColor('abc'), '#AABBCC');
  assert.equal(mod.normalizeHexColor(' #1e1e2e '), '#1E1E2E');
  assert.equal(mod.normalizeHexColor('1E1E2E'), '#1E1E2E');
  for (const bad of ['', '#12', '#1234', '#12345g', 'red', 'rgb(0,0,0)', '#1234567', null, 42]) {
    assert.equal(mod.normalizeHexColor(bad), null, `rejects ${String(bad)}`);
  }
  const result = mod.withSeed(mod.DEFAULT_VISUAL_STYLE, 'dark', 'accent', 'nope');
  assert.equal(result.ok, false);
  assert.match(result.error, /#RRGGBB/);
});

test('visual style: presets resolve per appearance, overrides layer on top and drop when equal to the preset', async () => {
  const { mod } = await loadVisualStyle('-seeds');
  const base = mod.DEFAULT_VISUAL_STYLE;
  assert.equal(base.preset, 'catppuccin');
  assert.deepEqual(mod.resolveSeeds(base, 'dark'), mod.VISUAL_PRESETS.catppuccin.seeds.dark);
  for (const preset of Object.values(mod.VISUAL_PRESETS)) {
    for (const appearance of ['light', 'dark']) {
      for (const key of mod.SEED_KEYS) assert.equal(mod.normalizeHexColor(preset.seeds[appearance][key]), preset.seeds[appearance][key]);
    }
  }

  const edited = mod.withSeed(base, 'dark', 'accent', '#f0a');
  assert.equal(edited.ok, true);
  assert.equal(mod.resolveSeeds(edited.state, 'dark').accent, '#FF00AA');
  assert.equal(mod.resolveSeeds(edited.state, 'light').accent, mod.VISUAL_PRESETS.catppuccin.seeds.light.accent, 'other appearance untouched');
  assert.equal(mod.hasOverrides(edited.state), true);

  const back = mod.withSeed(edited.state, 'dark', 'accent', mod.VISUAL_PRESETS.catppuccin.seeds.dark.accent.toLowerCase());
  assert.equal(back.ok, true);
  assert.equal(mod.hasOverrides(back.state), false, 'choosing the preset value removes the override');

  const orca = mod.withPreset(edited.state, 'orca');
  assert.deepEqual(orca, { preset: 'orca', overrides: { light: {}, dark: {} } });
  assert.deepEqual(mod.canvasColors(orca), { light: mod.VISUAL_PRESETS.orca.seeds.light.bg, dark: mod.VISUAL_PRESETS.orca.seeds.dark.bg });
  assert.deepEqual(mod.withPresetDefaults(edited.state), { preset: 'catppuccin', overrides: { light: {}, dark: {} } });
});

test('visual style: persisted JSON round-trips; corrupt, unknown, or invalid values fall back safely', async () => {
  const { mod } = await loadVisualStyle('-parse');
  const state = { preset: 'orca', overrides: { light: { bg: '#FFFFFF' }, dark: { accent: '#112233', fg: '#EEEEEE' } } };
  assert.deepEqual(mod.parseVisualStyle(mod.serializeVisualStyle(state)), state);
  const graphite = { preset: 'graphite', overrides: { light: {}, dark: {} } };
  assert.deepEqual(mod.parseVisualStyle(mod.serializeVisualStyle(graphite)), graphite);
  for (const raw of [null, undefined, '', '{', '[]', '42', 'null']) {
    assert.deepEqual(mod.parseVisualStyle(raw), mod.DEFAULT_VISUAL_STYLE, `fallback for ${String(raw)}`);
  }
  assert.deepEqual(
    mod.parseVisualStyle(JSON.stringify({ preset: 'solarized', overrides: { dark: { accent: 'blue', bg: '#abc', bogus: '#000000' }, light: 'x' } })),
    { preset: 'catppuccin', overrides: { light: {}, dark: { bg: '#AABBCC' } } },
  );
});

test('visual style store: loads persisted state, persists edits, rejects invalid input without writing', async () => {
  const stored = JSON.stringify({ preset: 'orca', overrides: { light: {}, dark: { accent: '#123456' } } });
  const { mod, storage } = await loadVisualStyle('-store', { 'aha.visualStyle': stored });
  const store = mod.visualStyleStore;
  assert.equal(store.getState().preset, 'orca');
  assert.equal(mod.resolveSeeds(store.getState(), 'dark').accent, '#123456');

  let notified = 0;
  const unsubscribe = store.subscribe(() => { notified += 1; });
  assert.match(store.setSeed('dark', 'bg', 'zzz'), /#RRGGBB/);
  assert.equal(notified, 0);
  assert.equal(storage.getItem('aha.visualStyle'), stored, 'invalid input writes nothing');

  assert.equal(store.setSeed('dark', 'bg', '#010203'), null);
  assert.equal(notified, 1);
  assert.equal(JSON.parse(storage.getItem('aha.visualStyle')).overrides.dark.bg, '#010203');

  store.resetToPresetDefaults();
  assert.deepEqual(JSON.parse(storage.getItem('aha.visualStyle')), { preset: 'orca', overrides: { light: {}, dark: {} } });
  store.setPreset('catppuccin');
  assert.equal(JSON.parse(storage.getItem('aha.visualStyle')).preset, 'catppuccin');
  const before = notified;
  store.setPreset('catppuccin');
  assert.equal(notified, before, 'reselecting the clean active preset is a no-op');
  unsubscribe();
});

test('sidebar layout: width clamps to 220–460 with a 248 default; collapse state persists', () => {
  assert.equal(layout.clampSidebarWidth(100), 220);
  assert.equal(layout.clampSidebarWidth(999), 460);
  assert.equal(layout.clampSidebarWidth(300.6), 301);
  assert.equal(layout.clampSidebarWidth(Number.NaN), 248);

  const storage = memoryStorage();
  assert.equal(layout.readSidebarWidth(storage), 248);
  assert.equal(layout.writeSidebarWidth(storage, 1000), 460);
  assert.equal(layout.readSidebarWidth(storage), 460);
  storage.setItem(layout.SIDEBAR_WIDTH_KEY, 'garbage');
  assert.equal(layout.readSidebarWidth(storage), 248);
  storage.setItem(layout.SIDEBAR_WIDTH_KEY, '10');
  assert.equal(layout.readSidebarWidth(storage), 220);

  assert.equal(layout.readSidebarCollapsed(storage), false);
  layout.writeSidebarCollapsed(storage, true);
  assert.equal(layout.readSidebarCollapsed(storage), true);
  layout.writeSidebarCollapsed(storage, false);
  assert.equal(layout.readSidebarCollapsed(storage), false);
});

test('sidebar layout: project collapse is per folder, path-normalized, and survives reload', () => {
  const storage = memoryStorage();
  let collapsed = layout.readCollapsedProjects(storage);
  assert.equal(collapsed.size, 0);
  collapsed = layout.toggleCollapsedProject(collapsed, 'C:\\Code\\App\\');
  assert.equal(layout.isProjectCollapsed(collapsed, 'c:/code/app'), true);
  assert.equal(layout.isProjectCollapsed(collapsed, 'C:/Code/Other'), false);
  layout.writeCollapsedProjects(storage, collapsed);
  const reloaded = layout.readCollapsedProjects(storage);
  assert.equal(layout.isProjectCollapsed(reloaded, 'C:\\Code\\App'), true);
  assert.equal(layout.isProjectCollapsed(layout.toggleCollapsedProject(reloaded, 'c:/code/app'), 'C:\\Code\\App'), false);
  storage.setItem(layout.COLLAPSED_PROJECTS_KEY, '{bad json');
  assert.equal(layout.readCollapsedProjects(storage).size, 0);
  storage.setItem(layout.COLLAPSED_PROJECTS_KEY, JSON.stringify(['a', 3, null]));
  assert.deepEqual([...layout.readCollapsedProjects(storage)], ['a']);
});

test('sidebar layout: project menu offers bind / unbind only for a real, writable, active Workstream', () => {
  const ws = { id: 'ws1', title: '支付重构', isDefault: false, status: 'active', repos: [{ repoId: 'r1', rootPath: 'C:\\Code\\Pay' }] };
  assert.deepEqual(layout.projectBindAction('c:/code/pay/', ws, false), { kind: 'unbind', workstreamId: 'ws1', repoId: 'r1', title: '支付重构' });
  assert.deepEqual(layout.projectBindAction('C:/Code/Web', ws, false), { kind: 'bind', workstreamId: 'ws1', title: '支付重构' });
  assert.equal(layout.projectBindAction('C:/Code/Web', ws, true), null, 'read-only snapshot');
  assert.equal(layout.projectBindAction('C:/Code/Web', { ...ws, isDefault: true }, false), null, 'default Workstream');
  assert.equal(layout.projectBindAction('C:/Code/Web', { ...ws, status: 'archived' }, false), null);
  assert.equal(layout.projectBindAction('C:/Code/Web', null, false), null);
});

const ev = (key, mods = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
const ctx = (extra = {}) => ({ mac: false, inTerminal: false, inTextField: false, inDialog: false, activeKind: 'none', ...extra });

test('shortcuts: Ctrl/Cmd+, opens settings everywhere; Ctrl/Cmd+B toggles the sidebar except Ctrl+B in a terminal', () => {
  assert.equal(keys.resolveWorkspaceShortcut(ev(',', { ctrlKey: true }), ctx()), 'open-settings');
  assert.equal(keys.resolveWorkspaceShortcut(ev(',', { ctrlKey: true }), ctx({ inTerminal: true, activeKind: 'terminal' })), 'open-settings');
  assert.equal(keys.resolveWorkspaceShortcut(ev(',', { metaKey: true }), ctx({ mac: true, inTextField: true })), 'open-settings');
  assert.equal(keys.resolveWorkspaceShortcut(ev(',', { ctrlKey: true }), ctx({ mac: true })), null, 'Ctrl+, is not ⌘, on macOS');
  assert.equal(keys.resolveWorkspaceShortcut(ev(',', { ctrlKey: true, shiftKey: true }), ctx()), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev(',', { ctrlKey: true }), ctx({ inDialog: true })), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev(',', { ctrlKey: true, isComposing: true }), ctx()), null);

  assert.equal(keys.resolveWorkspaceShortcut(ev('b', { ctrlKey: true }), ctx({ activeKind: 'session', inTextField: true })), 'toggle-sidebar');
  assert.equal(keys.resolveWorkspaceShortcut(ev('B', { ctrlKey: true }), ctx()), 'toggle-sidebar');
  assert.equal(keys.resolveWorkspaceShortcut(ev('b', { ctrlKey: true }), ctx({ inTerminal: true, activeKind: 'terminal' })), null, 'Ctrl+B stays readline back-char / tmux prefix');
  assert.equal(keys.resolveWorkspaceShortcut(ev('b', { metaKey: true }), ctx({ mac: true, inTerminal: true, activeKind: 'terminal' })), 'toggle-sidebar');
  assert.equal(keys.resolveWorkspaceShortcut(ev('b', { ctrlKey: true, altKey: true }), ctx()), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev('b', { ctrlKey: true }), ctx({ inDialog: true })), null);
});

test('composer targets: the latest registration wins and a stale unregister leaves it alone', () => {
  const got = [];
  const a = { append: (text) => got.push(['a', text]) };
  const b = { append: (text) => got.push(['b', text]) };
  const offA = targets.composerTargets.register('w1', a);
  const offB = targets.composerTargets.register('w1', b);
  offA();
  targets.composerTargets.get('w1').append('你好');
  assert.deepEqual(got, [['b', '你好']]);
  offB();
  assert.equal(targets.composerTargets.get('w1'), undefined);
});

test('shortcuts with embedded settings open: Mod+, returns to the workspace, openers dismiss it, stage keys are blocked', () => {
  assert.equal(keys.overlayShortcutAction('open-settings'), 'close-overlay');
  for (const shortcut of ['quick-jump', 'new-conversation', 'toggle-right-panel', 'toggle-activity', 'toggle-code-review']) {
    assert.equal(keys.overlayShortcutAction(shortcut), 'dismiss-and-run', shortcut);
  }
  for (const shortcut of ['toggle-sidebar', 'prev-tab', 'next-tab', 'close-tab', 'split-horizontal', 'split-vertical', 'prev-pane', 'next-pane']) {
    assert.equal(keys.overlayShortcutAction(shortcut), 'blocked', shortcut);
  }
});

test('visual style: live preview needs a full #RRGGBB, so typing a 6-digit color is never cut at #RGB', async () => {
  const { mod } = await loadVisualStyle('-typing');
  const typed = '#1E1E2E';
  const previews = [];
  for (let i = 1; i <= typed.length; i += 1) {
    const prefix = typed.slice(0, i);
    if (mod.isFullHexColor(prefix)) previews.push(prefix);
  }
  assert.deepEqual(previews, ['#1E1E2E'], '#1E1 (valid #RGB) does not trigger a commit mid-typing');
  assert.equal(mod.isFullHexColor('1e1e2e'), true);
  assert.equal(mod.isFullHexColor('#abc'), false);
  assert.equal(mod.normalizeHexColor('#abc'), '#AABBCC', 'short form still expands on blur / Enter');
});

test('collapsed sidebar titlebar: draggable tab bar clears the toggle button with margin-left, not overlapping padding-left', () => {
  const css = readFileSync(new URL('../src/components/local-terminal-workspace.css', import.meta.url), 'utf8');
  const collapsedTabsRules = [...css.matchAll(/\.local-terminal-workspace\[data-sidebar="false"\]\s+\.terminal-workspace-tabs\s*\{([^}]+)\}/g)];
  assert.ok(collapsedTabsRules.length >= 2, 'expected desktop and handheld collapsed tab bar rules');
  for (const [, body] of collapsedTabsRules) {
    assert.match(body, /margin-left:\s*calc\(var\(--titlebar-leading-inset\)\s*\+\s*(?:36|52)px\)/);
    assert.doesNotMatch(body, /padding-left:/, 'padding-left lets -webkit-app-region: drag overlap the expand button');
  }
  const collapsedToolbar = css.match(/\.local-terminal-workspace\[data-sidebar="false"\]\s+\.terminal-workspace-toolbar\s*\{([^}]+)\}/);
  assert.ok(collapsedToolbar, 'expected collapsed toolbar rule');
  assert.match(collapsedToolbar[1], /background:\s*var\(--workspace-chrome\)/);
});

const nav = await import(emit('nav-history'));
const jump = await import(emit('quick-jump-model'));

test('nav history: a new visit drops the forward branch; stepping skips closed tabs and the current one', () => {
  let h = nav.EMPTY_NAV_HISTORY;
  for (const id of ['a', 'b', 'b', 'c']) h = nav.navVisit(h, id);
  assert.deepEqual([...h.entries], ['a', 'b', 'c'], 'revisiting the current tab records nothing');
  const alive = (id) => id !== 'b';
  const back = nav.navStep(h, -1, alive);
  assert.equal(back.id, 'a', 'the closed tab b is skipped');
  assert.equal(nav.navStep(back.history, -1, alive), null);
  assert.equal(nav.navStep(back.history, 1, alive).id, 'c');
  const branched = nav.navVisit(back.history, 'd');
  assert.deepEqual([...branched.entries], ['a', 'd']);
  assert.equal(nav.navTarget(branched, 1, () => true), -1);
});

test('nav shortcuts: Mod+[ / Mod+] outside a shell; Ctrl+[ stays Escape inside a terminal', () => {
  const ctx = (extra = {}) => ({ mac: false, inTerminal: false, inTextField: false, inDialog: false, activeKind: 'session', ...extra });
  const ev = (key, extra = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...extra });
  assert.equal(keys.resolveWorkspaceShortcut(ev('[', { ctrlKey: true }), ctx()), 'nav-back');
  assert.equal(keys.resolveWorkspaceShortcut(ev(']', { ctrlKey: true }), ctx()), 'nav-forward');
  assert.equal(keys.resolveWorkspaceShortcut(ev('[', { ctrlKey: true }), ctx({ inTerminal: true, activeKind: 'terminal' })), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev('[', { metaKey: true }), ctx({ mac: true, inTerminal: true, activeKind: 'terminal' })), 'nav-back');
  assert.equal(keys.overlayShortcutAction('nav-back'), 'blocked');
});

test('sidebar recency groups: buckets by local day, newest first, unknown time counts as current', () => {
  const now = new Date(2026, 5, 15, 12, 0, 0).getTime();
  const day = 86_400_000;
  const items = [
    { id: 'old', at: now - 40 * day }, { id: 'recent', at: now - 2 * day }, { id: 'week', at: now - 3 * day }, { id: 'today-early', at: now - 3 * 3_600_000 },
    { id: 'month', at: now - 20 * day }, { id: 'today-late', at: now - 60_000 }, { id: 'unknown', at: null },
  ];
  const groups = layout.groupByRecency(items, (item) => item.at, now);
  assert.deepEqual(groups.map((g) => [g.label, g.items.map((i) => i.id)]), [
    ['今天', ['unknown', 'today-late', 'today-early']],
    ['近 3 天', ['recent']],
    ['近 7 天', ['week']],
    ['近 30 天', ['month']],
    ['更早', ['old']],
  ]);
  assert.deepEqual(layout.groupByRecency([], () => 0, now), []);
  const storage = memoryStorage();
  assert.equal(layout.readSidebarGrouping(storage), 'time');
  layout.writeSidebarGrouping(storage, 'project');
  assert.equal(layout.readSidebarGrouping(storage), 'project');
});

test('quick jump: Tab cycles categories both ways; the range hides only dated, older entries', () => {
  assert.equal(jump.nextQuickJumpCategory('all', 1), 'sessions');
  assert.equal(jump.nextQuickJumpCategory('all', -1), 'actions');
  assert.equal(jump.nextQuickJumpCategory('actions', 1), 'all');
  assert.equal(jump.showsQuickJumpCategory('all', 'settings'), true);
  assert.equal(jump.showsQuickJumpCategory('pages', 'settings'), false);
  const now = 1_000 * 86_400_000;
  assert.equal(jump.withinQuickJumpRange(now - 8 * 86_400_000, '7', now), false);
  assert.equal(jump.withinQuickJumpRange(now - 8 * 86_400_000, '30', now), true);
  assert.equal(jump.withinQuickJumpRange(null, '7', now), true, 'a live tab with no timestamp is never hidden');
  assert.equal(jump.withinQuickJumpRange(0, 'all', now), true);
  assert.equal(jump.readQuickJumpRange(memoryStorage()), '30');
  assert.equal(jump.readQuickJumpRange(memoryStorage({ [jump.QUICK_JUMP_RANGE_KEY]: '90' })), '90');
  assert.equal(jump.readQuickJumpRange(memoryStorage({ [jump.QUICK_JUMP_RANGE_KEY]: 'bogus' })), '30');
});
