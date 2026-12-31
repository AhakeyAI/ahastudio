// Phase 1 launch flow (transpiled from src/lib directly): the launcher catalog cache and launch
// preferences, driver-legal starting tiers, sidebar project order and internal Orchestrator folders,
// workspace shortcut routing, spacebar mute gating, the new-conversation and Workstream template models and tab dots.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-launch-flow-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const emitted = new Map();
function emit(name) {
  if (emitted.has(name)) return emitted.get(name);
  const source = readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), 'utf8');
  let output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
  output = output.replace(/from '\.\/([\w-]+)'/g, (_, dep) => `from './${dep}.mjs'`);
  for (const [, dep] of source.matchAll(/^import (?!type )[^;]*from '\.\/([\w-]+)'/gm)) emit(dep);
  const file = join(dir, `${name}.mjs`);
  writeFileSync(file, output, 'utf8');
  const href = pathToFileURL(file).href;
  emitted.set(name, href);
  return href;
}

const catalogMod = await import(emit('launcher-catalog'));
const dirs = await import(emit('project-directories'));
const keys = await import(emit('workspace-shortcuts'));
const space = await import(emit('spacebar-mute'));
const ncm = await import(emit('new-conversation-model'));
const templates = await import(emit('workstream-templates'));
const setupModel = await import(emit('new-workstream-setup'));
const tabStatus = await import(emit('session-tab-status'));

const cli = (id, label = id) => ({ id, label, command: id, binaryPath: `C:/bin/${id}.exe` });
const caps = (policies, orchestration = true) => ({ policies, orchestration, network: false, history: false, terminalResume: false, usageLimits: false });
const driver = (id, installed, policies, orchestration = true) => ({ id, installed, command: id, capabilities: caps(policies, orchestration) });

test('catalog: one scan serves every reader, refresh keeps the old lists when a source fails', async () => {
  let now = 1000;
  let calls = 0;
  let failClis = false;
  const api = {
    listClis: async () => { calls += 1; return failClis ? { ok: false, error: 'scan failed' } : { ok: true, clis: [cli('codex'), cli('aider', 'Aider')] }; },
    listShells: async () => ({ ok: true, shells: [cli('pwsh', 'PowerShell')], defaultCwd: 'C:/Users/me' }),
    drivers: async () => ({ ok: true, drivers: [driver('codex', true, ['workspace-write', 'read-only', 'full-auto'])] }),
  };
  const catalog = catalogMod.createLauncherCatalog({ api: () => api, now: () => now });
  assert.equal(catalog.getSnapshot().loaded, false);
  catalog.warm();
  catalog.warm();
  const ready = await catalog.ready();
  assert.equal(calls, 1, 'concurrent warm/ready share one scan');
  assert.deepEqual(ready.clis.map((c) => c.id), ['codex', 'aider']);
  assert.equal(ready.defaultCwd, 'C:/Users/me');

  await catalog.refresh();
  assert.equal(calls, 1, 'fresh data is not rescanned');
  now += catalogMod.LAUNCHER_CATALOG_STALE_MS + 1;
  failClis = true;
  const after = await catalog.refresh();
  assert.equal(calls, 2);
  assert.deepEqual(after.clis.map((c) => c.id), ['codex', 'aider'], 'a failed source keeps its previous list');
  assert.equal(after.error, 'scan failed');
  assert.equal(after.refreshing, false);
});

test('catalog: without a host API it settles as loaded and empty', async () => {
  const catalog = catalogMod.createLauncherCatalog({ api: () => undefined });
  const state = await catalog.ready();
  assert.equal(state.loaded, true);
  assert.deepEqual(state.clis, []);
});

test('agents: one row per agent, orchestrator mode lists only drivers allowed to orchestrate', () => {
  const state = {
    clis: [cli('codex'), cli('pi'), cli('aider', 'Aider')],
    drivers: [
      driver('codex', true, ['workspace-write', 'read-only', 'full-auto']),
      driver('claude', false, ['workspace-write', 'read-only', 'full-auto']),
      driver('opencode', false, ['workspace-write', 'read-only', 'full-auto'], false),
      driver('pi', true, ['read-only', 'full-auto'], false),
    ],
  };
  const session = catalogMod.launcherAgents(state, 'session');
  assert.deepEqual(session.map((a) => a.id), ['codex', 'claude', 'antigravity', 'grok', 'opencode', 'pi', 'aider']);
  const aider = session.find((a) => a.id === 'aider');
  assert.deepEqual([aider.desktop, aider.terminal, aider.installed], [false, true, true]);
  assert.equal(session.find((a) => a.id === 'claude').installed, false);

  const orch = catalogMod.launcherAgents(state, 'orchestrator');
  assert.deepEqual(orch.map((a) => a.id), ['codex', 'claude', 'antigravity', 'grok'], 'opencode / pi never orchestrate');
  assert.equal(catalogMod.canLaunchAgent(orch[0], 'orchestrator'), true);
  assert.equal(catalogMod.canLaunchAgent(orch[1], 'orchestrator'), false, 'an uninstalled driver cannot be picked');
  assert.deepEqual(catalogMod.filterLauncherAgents(session, 'AID').map((a) => a.id), ['aider']);
});

const use = (ok, reason = null) => ({ ok, reason });
const tool = (id, { path = `C:/bin/${id}.exe`, source = 'auto', terminal = use(true), desktop = use(true), orchestration = use(true), problemText = null } = {}) => ({
  id, kind: 'cli', label: id, command: id, path, source, chosenPath: source === 'chosen' ? `D:/mine/${id}.exe` : null, foundBy: path ? 'path' : null,
  launch: path ? { file: path, args: [] } : null, problem: problemText ? 'x' : null, problemText, checkedAt: 0,
  uses: { terminal, desktop, orchestration },
});

test('agents: host tool status decides each surface and explains why a row cannot launch', () => {
  const drivers = [
    driver('codex', true, ['workspace-write', 'read-only', 'full-auto']),
    driver('claude', true, ['workspace-write', 'read-only', 'full-auto']),
  ];
  const tools = [
    tool('codex', { path: 'D:/mine/codex.cmd', source: 'chosen', orchestration: use(false, '协作服务没有启动，请重启 AhaStudio 后再试。') }),
    tool('claude', {
      path: null, source: 'chosen', problemText: '你选择的程序已不存在',
      terminal: use(false, '你选择的程序已不存在'), desktop: use(false, '你选择的程序已不存在'), orchestration: use(false, '你选择的程序已不存在'),
    }),
    tool('gemini', { path: null, source: 'chosen', terminal: use(false, '你选择的程序已不存在：gemini'), desktop: use(false, 'x'), orchestration: use(false, 'x') }),
    tool('kimi', { path: null, terminal: use(false, '没有找到 kimi'), desktop: use(false, 'x'), orchestration: use(false, 'x') }),
  ];
  // listClis only reports CLIs that were found; claude's chosen program is gone.
  const state = { clis: [cli('codex')], drivers, tools };

  const orch = catalogMod.launcherAgents(state, 'orchestrator');
  const codex = orch.find((a) => a.id === 'codex');
  assert.equal(codex.binaryPath, 'D:/mine/codex.cmd', 'the path comes from the tool status, the same one the process uses');
  assert.equal(codex.desktop, true);
  assert.equal(catalogMod.canLaunchAgent(codex, 'orchestrator'), false, 'no control plane, no Orchestrator');
  assert.match(catalogMod.launchUnavailableReason(codex, 'orchestrator'), /协作服务没有启动/);
  assert.equal(catalogMod.canLaunchAgent(codex, 'session'), true);
  assert.equal(catalogMod.launchUnavailableReason(codex, 'session'), null);

  const session = catalogMod.launcherAgents(state, 'session');
  const claude = session.find((a) => a.id === 'claude');
  assert.deepEqual([claude.installed, claude.desktop, claude.terminal], [false, false, false], 'a missing choice never falls back');
  assert.equal(catalogMod.launchUnavailableReason(claude, 'session'), '你选择的程序已不存在');
  assert.equal(catalogMod.launchUnavailableReason(claude, 'session', true), '你选择的程序已不存在');
  const gemini = session.find((a) => a.id === 'gemini');
  assert.ok(gemini, 'a terminal-only CLI whose chosen program vanished stays visible');
  assert.equal(catalogMod.launchUnavailableReason(gemini, 'session'), '你选择的程序已不存在：gemini');
  assert.equal(session.some((a) => a.id === 'kimi'), false, 'never-installed terminal-only CLIs stay hidden');
  assert.equal(catalogMod.resolveDefaultAgent('claude', session, 'session'), 'codex');
});

test('catalog: tool changes from the host update the menu and rescan, including mid-scan', async () => {
  let listCalls = 0;
  let release;
  let onChange;
  const api = {
    listClis: async () => {
      listCalls += 1;
      if (listCalls === 1) await new Promise((resolve) => { release = resolve; });
      return { ok: true, clis: [cli('codex')] };
    },
    listShells: async () => ({ ok: true, shells: [], defaultCwd: 'C:/' }),
    tools: async () => ({ ok: true, tools: [tool('codex')] }),
  };
  const catalog = catalogMod.createLauncherCatalog({
    api: () => api,
    watch: (fn) => { onChange = fn; return () => {}; },
  });
  const first = catalog.ready();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(typeof onChange, 'function', 'the catalog subscribes on its first scan');
  onChange([tool('codex', { path: 'D:/mine/codex.exe', source: 'chosen' })]);
  assert.equal(catalog.getSnapshot().tools[0].path, 'D:/mine/codex.exe', 'pushed tools apply at once');
  release();
  await first;
  for (let i = 0; i < 5 && listCalls < 2; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listCalls, 2, 'a change during a scan triggers one more scan afterwards');
  await catalog.ready();
  onChange([tool('codex')]);
  for (let i = 0; i < 5 && listCalls < 3; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(listCalls, 3);
});
test('policy: a new conversation always starts in a tier the driver enforces', () => {
  assert.equal(catalogMod.resolveLaunchPolicy('pi', null, 'workspace-write'), 'workspace-write');
  assert.equal(catalogMod.resolveLaunchPolicy('pi', caps(['read-only', 'full-auto']), 'workspace-write'), 'read-only', 'host capabilities without workspace-write clamp to read-only');
  assert.equal(catalogMod.resolveLaunchPolicy('pi', caps(['read-only', 'full-auto']), 'full-auto'), 'full-auto');
  assert.equal(catalogMod.resolveLaunchPolicy('grok', null, 'read-only'), 'workspace-write');
  assert.equal(catalogMod.resolveLaunchPolicy('codex', undefined), 'workspace-write');
  assert.deepEqual([...catalogMod.staticDriverPolicies('antigravity')], ['workspace-write', 'full-auto']);
});

test('prefs: parse defensively, persist updates, fall back when the saved default cannot launch', () => {
  assert.deepEqual(catalogMod.parseLauncherPrefs('{bad'), {
    defaultOrchestratorCli: null,
    defaultSessionCli: null,
    defaultSessionSurface: 'desktop',
    disabledClis: [],
    defaultSurfaces: {},
  });
  assert.deepEqual(
    catalogMod.parseLauncherPrefs(JSON.stringify({
      defaultOrchestratorCli: 'claude',
      defaultSessionCli: '../evil',
      defaultSessionSurface: 'terminal',
      disabledClis: ['grok', '../bad', 'grok'],
      defaultSurfaces: { codex: 'terminal', '../evil': 'desktop', claude: 'invalid' },
    })),
    {
      defaultOrchestratorCli: 'claude',
      defaultSessionCli: null,
      defaultSessionSurface: 'terminal',
      disabledClis: ['grok'],
      defaultSurfaces: { codex: 'terminal' },
    },
  );
  const data = new Map();
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) };
  const store = catalogMod.createLauncherPrefsStore(() => storage);
  let notified = 0;
  store.subscribe(() => { notified += 1; });
  store.update({ defaultSessionCli: 'claude' });
  assert.equal(notified, 1);
  assert.equal(JSON.parse(data.get(catalogMod.LAUNCHER_PREFS_KEY)).defaultSessionCli, 'claude');
  assert.equal(catalogMod.createLauncherPrefsStore(() => storage).getSnapshot().defaultSessionCli, 'claude');

  const agents = catalogMod.launcherAgents({ clis: [], drivers: [driver('codex', false, ['workspace-write']), driver('claude', true, ['workspace-write'])] }, 'orchestrator');
  assert.equal(catalogMod.resolveDefaultAgent('codex', agents, 'orchestrator'), 'claude', 'saved default is not installed');
  assert.equal(catalogMod.resolveDefaultAgent('claude', agents, 'orchestrator'), 'claude');
  assert.equal(catalogMod.resolveDefaultAgent(null, [], 'orchestrator'), 'codex');
});

test('project folders: selecting a listed folder keeps the order; internal Orchestrator folders stay out', () => {
  const list = ['D:/a', 'D:/b', 'D:/c'];
  assert.deepEqual(dirs.rememberProjectDirectory(list, 'd:\\b'), list, 'no reorder on select');
  assert.deepEqual(dirs.rememberProjectDirectory(list, 'D:/new'), ['D:/new', ...list]);
  assert.equal(dirs.rememberProjectDirectory(Array.from({ length: 20 }, (_, i) => `D:/p${i}`), 'D:/x').length, 20);

  const ws = (id, orchestratorCwd, repos, isDefault = false) => ({ id, orchestratorCwd, isDefault, repos: repos.map((rootPath) => ({ rootPath })) });
  const internal = dirs.internalOrchestratorCwds([ws('def', 'C:/Users/me', ['D:/a'], true), ws('w1', 'D:/a', ['D:/a'])]);
  assert.deepEqual(internal, ['C:/Users/me']);
  assert.equal(dirs.isInternalFolder('c:\\users\\me', internal, []), true);
  assert.equal(dirs.isInternalFolder('C:/Users/me', internal, ['C:/Users/me']), false, 'explicitly added folders stay');
  assert.equal(dirs.isInternalFolder('D:/a', internal, []), false);
});

const ev = (key, mods = {}) => ({ key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...mods });
const ctx = (extra = {}) => ({ mac: false, inTerminal: false, inTextField: false, inDialog: false, activeKind: 'none', ...extra });

test('shortcuts: global keys work on every tab kind; pane keys need a terminal; IME and dialogs are left alone', () => {
  assert.equal(keys.resolveWorkspaceShortcut(ev('k', { ctrlKey: true }), ctx()), 'quick-jump');
  assert.equal(keys.resolveWorkspaceShortcut(ev('N', { ctrlKey: true }), ctx({ activeKind: 'session', inTextField: true })), 'new-conversation');
  assert.equal(keys.resolveWorkspaceShortcut(ev('k', { metaKey: true }), ctx({ mac: true })), 'quick-jump');
  assert.equal(keys.resolveWorkspaceShortcut(ev('k', { ctrlKey: true }), ctx({ mac: true })), null, 'Ctrl+K on macOS is the shell kill-line');
  assert.equal(keys.resolveWorkspaceShortcut(ev('k', { ctrlKey: true }), ctx({ inTerminal: true, activeKind: 'terminal' })), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev('k', { metaKey: true }), ctx({ mac: true, inTerminal: true, activeKind: 'terminal' })), 'quick-jump');
  assert.equal(keys.resolveWorkspaceShortcut(ev('k', { ctrlKey: true, isComposing: true }), ctx()), null);
  assert.equal(keys.resolveWorkspaceShortcut({ ...ev('Process', { ctrlKey: true }), keyCode: 229 }), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev('k', { ctrlKey: true }), ctx({ inDialog: true })), null);

  const cs = { ctrlKey: true, shiftKey: true };
  assert.equal(keys.resolveWorkspaceShortcut(ev('G', cs), ctx()), 'toggle-right-panel');
  assert.equal(keys.resolveWorkspaceShortcut(ev('A', cs), ctx({ activeKind: 'terminal', inTerminal: true })), 'toggle-activity');
  assert.equal(keys.resolveWorkspaceShortcut(ev('R', cs), ctx({ activeKind: 'terminal', inTerminal: true })), 'toggle-code-review');
  assert.equal(keys.resolveWorkspaceShortcut(ev('a', { ctrlKey: true }), ctx()), null, 'plain Ctrl+A stays select-all');
  assert.equal(keys.resolveWorkspaceShortcut(ev('PageDown', cs), ctx({ activeKind: 'session' })), 'next-tab');
  assert.equal(keys.resolveWorkspaceShortcut(ev('PageUp', cs), ctx({ activeKind: 'none' })), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev('W', cs), ctx({ activeKind: 'session' })), 'close-tab');
  assert.equal(keys.resolveWorkspaceShortcut(ev('D', cs), ctx({ activeKind: 'session' })), null, 'no split on a conversation');
  assert.equal(keys.resolveWorkspaceShortcut(ev('D', cs), ctx({ activeKind: 'terminal', inTerminal: true })), 'split-horizontal');
  assert.equal(keys.resolveWorkspaceShortcut(ev('E', cs), ctx({ activeKind: 'terminal', inTextField: true })), null);
  assert.equal(keys.resolveWorkspaceShortcut(ev('}', cs), ctx({ activeKind: 'terminal' })), 'next-pane');
});

test('spacebar mute: only with the microphone on and never where space already acts', () => {
  const owner = (owned) => ({ closest: () => (owned ? {} : null) });
  const sp = ev(' ', { code: 'Space' });
  assert.equal(space.shouldHandleSpacebar(sp, false, null), false, 'microphone off: space is untouched');
  assert.equal(space.shouldHandleSpacebar(sp, true, null), true);
  assert.equal(space.shouldHandleSpacebar(sp, true, owner(false)), true);
  assert.equal(space.shouldHandleSpacebar(sp, true, owner(true)), false, 'buttons, menus, dialogs, fields, terminals');
  assert.equal(space.shouldHandleSpacebar(sp, true, { closest: () => null, isContentEditable: true }), false);
  assert.equal(space.shouldHandleSpacebar({ ...sp, shiftKey: true }, true, null), false);
  assert.equal(space.shouldHandleSpacebar({ ...sp, isComposing: true }, true, null), false);
  assert.equal(space.shouldHandleSpacebar(ev('a'), true, null), false);
});

test('new Workstream: repo conflicts skip the default Workstream', () => {
  const ws = (id, title, repos, extra = {}) => ({ id, title, isDefault: false, status: 'active', repos: repos.map((rootPath) => ({ rootPath })), ...extra });
  const all = [
    ws('def', '未分类', ['D:/app'], { isDefault: true }),
    ws('w1', '文档站', ['D:/docs']),
    ws('w2', '旧项目', ['D:/app'], { status: 'archived' }),
  ];
  assert.deepEqual(ncm.repoConflicts(['D:/app', 'd:\\docs'], all).map((c) => [c.path, c.workstream.id]), [['d:\\docs', 'w1']]);
  assert.deepEqual(ncm.uniqueFolders(['D:/a'], ['d:\\a', 'D:/b'], ['', 'D:/B']), ['D:/a', 'D:/b']);
  assert.deepEqual(ncm.quickJumpWorkstreams(all).map((w) => w.id), ['w1', 'def']);
});

test('new conversation: returns to an empty conversation of the same folder and agent, never to a used one', () => {
  const session = (id, extra = {}) => ({ id, title: '', cwd: 'D:/app', provider: 'codex', status: 'idle', queued: [], ...extra });
  const win = (id) => ({ id: `w-${id}`, type: 'agent-session', workerId: id });
  const pick = (list, opts = {}) => ncm.reusableEmptyTab(list.map((s) => win(s.id)), list, { cwd: 'd:\\app', provider: 'codex', hasDraft: () => false, ...opts })?.id ?? null;
  assert.equal(pick([session('a')]), 'w-a');
  assert.equal(pick([session('a', { status: 'starting' })]), 'w-a');
  for (const used of [
    { title: '修登录' }, { status: 'running' }, { status: 'closed' }, { status: 'failed', providerSessionId: null }, { status: 'failed', providerSessionId: 't1' },
    { queued: [{ id: 'm' }] }, { swarmId: 's' },
    { handoff: { ptyId: 'p', at: 1 } }, { sessionRole: 'orchestrator' }, { cwd: 'D:/other' }, { provider: 'claude' },
  ]) assert.equal(pick([session('a', used)]), null, JSON.stringify(used));
  const drafted = { hasDraft: (id) => id === 'd' };
  assert.equal(pick([session('a'), session('d')], drafted), 'w-d', 'the one with a draft comes back');
  assert.equal(pick([session('a'), session('d', { provider: 'claude' })], drafted), 'w-d', 'a draft is found again after switching agents');
  assert.equal(pick([session('d', { status: 'failed', providerSessionId: null })], drafted), 'w-d', 'a failed blank tab with a draft is still returned to');
  assert.equal(pick([session('d', { cwd: 'D:/other' })], drafted), null);
  assert.equal(pick([session('a')], { cwd: undefined }), null);
  assert.equal(ncm.reusableEmptyTab([], [session('a')], { cwd: 'D:/app', provider: 'codex', hasDraft: () => false }), null, 'a closed tab is not reused');
});

test('a conversation is listed from its first message on, and blank ones left behind are closed', () => {
  const session = (id, extra = {}) => ({ id, title: '', cwd: 'D:/app', provider: 'codex', status: 'idle', queued: [], ...extra });
  const win = (id) => ({ id: `w-${id}`, type: 'agent-session', workerId: id });
  const unsent = (extra) => ncm.isUnsentTab(win('a'), [session('a', extra)]);
  for (const status of ['idle', 'starting', 'suspended']) assert.equal(unsent({ status }), true, status);
  assert.equal(unsent({ status: 'failed', providerSessionId: null }), true, 'failed before start stays hidden');
  assert.equal(unsent({ status: 'failed' }), true, 'failed without providerSessionId stays hidden');
  for (const used of [{ title: '修登录' }, { status: 'running' }, { status: 'failed', providerSessionId: 't1' }, { queued: [{ id: 'm' }] }, { swarmId: 's' }, { sessionRole: 'orchestrator' }]) {
    assert.equal(unsent(used), false, JSON.stringify(used));
  }
  assert.equal(ncm.isUnsentTab({ id: 't', type: 'terminal' }, []), false);
  assert.equal(ncm.isUnsentTab(win('a'), []), false, 'a session not loaded yet is not hidden');

  const sessions = [
    session('new'), session('split'), session('draft'), session('left', { cwd: 'D:/other' }),
    session('failed-blank', { status: 'failed', providerSessionId: null }),
    session('failed-used', { status: 'failed', providerSessionId: 't-used' }),
    session('used', { title: 'x' }),
  ];
  const windows = [...sessions.map((one) => win(one.id)), { id: 't', type: 'terminal' }];
  const left = ncm.abandonedEmptyTabs(windows, sessions, { shown: ['w-new', 'w-split', null], hasDraft: (id) => id === 'draft' });
  assert.deepEqual(left.map((one) => one.id), ['w-left', 'w-failed-blank']);
});

test('Workstream templates: every role offers five, playbooks are complete and fit the setup-notes budget', () => {
  const all = templates.WORKSTREAM_CATEGORIES.flatMap((category) => {
    assert.equal(category.templates.length, 5, category.id);
    assert.equal(category.templates.at(-1).title, '自定义');
    return category.templates;
  });
  assert.equal(all.length, 30);
  assert.equal(new Set(all.map((item) => item.id)).size, all.length, 'ids are unique');
  for (const item of all) {
    assert.ok(item.summary, item.id);
    const text = templates.workstreamPlaybook(item);
    if (item.title === '自定义') {
      assert.equal(text, null);
      continue;
    }
    for (const line of [...item.steps, ...item.rules, ...item.done]) assert.ok(text.includes(line), item.id);
    assert.ok(item.steps.length >= 3 && item.rules.length && item.done.length, item.id);
    assert.ok(Buffer.byteLength(text) <= templates.PLAYBOOK_MAX_BYTES, `${item.id}: ${Buffer.byteLength(text)} bytes`);
  }
});

test('templates with panels: whole widget documents in the app\'s own look, without network or fixed colours', () => {
  const widgets = templates.WORKSTREAM_CATEGORIES.flatMap((one) => one.templates).flatMap((one) => one.initialWidgets ?? []);
  assert.deepEqual(widgets.map((one) => one.name), ['项目进度', '发布检查']);
  for (const { name, html, workspaceRead } of widgets) {
    assert.equal(workspaceRead, true, name);
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /aha\.workspace\?\./, `${name} copes without the access`);
    assert.doesNotMatch(html, /#[0-9a-f]{3,8}\b(?=[;"'\s}])|rgba?\(|hsla?\(|https?:|innerHTML|100vh/i, name);
    for (const [, script] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new Function('aha', script), name);
  }
});

test('Workstream templates: answers and the skill go into the playbook; only the pilots ask', () => {
  const all = templates.WORKSTREAM_CATEGORIES.flatMap((category) => category.templates);
  const pilots = all.filter((item) => item.questions);
  assert.deepEqual(pilots.map((item) => [item.id, item.version, item.questions.length, item.skill?.name]), [
    ['general-research', 2, 3, undefined], ['engineering-experiments', 2, 3, 'autoresearch'],
  ]);
  const [research, experiments] = pilots;

  for (const item of all.filter((one) => !one.questions)) {
    const plain = templates.workstreamPlaybook(item);
    assert.equal(templates.workstreamPlaybook(item, { answers: ['x', 'y'], useSkill: true }), plain, item.id);
    assert.equal(templates.workstreamGoal(item, ['x']), '', item.id);
    assert.ok(!plain?.includes('这次的要求'), item.id);
  }

  const none = templates.workstreamPlaybook(experiments);
  assert.match(none, /- 我还没说明，协调者开工前先问我：想优化什么指标，目标是多少？用什么命令或方法测量？哪些不能变差或不能改？/);
  assert.ok(!none.includes('autoresearch'));
  const some = templates.workstreamPlaybook(experiments, { answers: ['构建时间\n\n## 假标题', '  ', '测试要通过'], useSkill: true });
  assert.match(some, /^- 想优化什么指标，目标是多少？构建时间 ## 假标题$/m, 'an answer stays on its line');
  assert.match(some, /^- 哪些不能变差或不能改？测试要通过$/m);
  assert.match(some, /先问我：用什么命令或方法测量？$/m);
  assert.match(some, /先加载 autoresearch skill/);
  assert.equal(templates.workstreamGoal(experiments, [' 构建\n时间 ']), '构建 时间');
  assert.ok(!templates.workstreamPlaybook(research, { answers: ['a', 'b', 'c'], useSkill: true }).includes('skill'));
  assert.ok(!templates.workstreamPlaybook(research, { answers: ['a', 'b', 'c'] }).includes('我还没说明'));

  // The longest allowed answers still reach the agents whole: 4 KiB minus the header the app adds.
  const longest = Array.from({ length: 3 }, () => '长'.repeat(templates.ANSWERS_MAX_BYTES / 9 | 0));
  assert.ok(templates.answersBytes(longest) <= templates.ANSWERS_MAX_BYTES);
  assert.ok(templates.answersBytes([...longest, '再长一点']) > templates.ANSWERS_MAX_BYTES);
  for (const item of pilots) {
    assert.ok(Buffer.byteLength(templates.workstreamPlaybook(item, { useSkill: true })) <= templates.PLAYBOOK_MAX_BYTES, item.id);
    assert.ok(Buffer.byteLength(templates.workstreamPlaybook(item, { answers: longest, useSkill: true })) <= 4_096 - 200, item.id);
  }
});

test('new Workstream skill: looked up per CLI, preset once one has it, never offered when all lack it', () => {
  const pick = (cliId) => ({ cliId, model: '', effort: null });
  const same = { coordinator: pick('codex'), sameForAgents: true, agent: pick(null) };
  const mixed = { coordinator: pick('codex'), sameForAgents: false, agent: pick('claude') };
  const open = { ...mixed, agent: pick(null) };
  const label = (id) => id.toUpperCase();
  assert.deepEqual([same, mixed, open].map(setupModel.skillClis), [['codex'], ['codex', 'claude'], ['codex']]);
  assert.deepEqual(setupModel.skillOffer(same, { codex: 'installed' }, label), { usable: true, preset: true, text: 'CODEX：已安装' });
  assert.deepEqual(setupModel.skillOffer(mixed, { codex: 'missing', claude: 'installed' }, label),
    { usable: true, preset: true, text: '协调者（CODEX）：没有找到；子 Agent（CLAUDE）：已安装' });
  assert.deepEqual(setupModel.skillOffer(open, { codex: 'installed' }, label),
    { usable: true, preset: true, text: '协调者（CODEX）：已安装；子 Agent：CLI 由协调者决定，无法确认' });
  const none = setupModel.skillOffer(mixed, { codex: 'missing', claude: 'missing' }, label);
  assert.deepEqual([none.usable, none.preset], [false, false]);
  const unknown = setupModel.skillOffer(same, {}, label);
  assert.deepEqual([unknown.usable, unknown.preset, unknown.text], [true, false, 'CODEX：无法确认']);
});

test('new Workstream name: the template, or the project for a blank one', () => {
  const list = templates.workstreamCategory('engineering').templates;
  assert.equal(templates.defaultWorkstreamName(list[0], 'site'), '日常开发');
  assert.equal(templates.defaultWorkstreamName(list.at(-1), 'site'), 'site');
  assert.equal(templates.defaultWorkstreamName(list.at(-1), null), '自定义');
  assert.equal(templates.workstreamCategory('nope').id, templates.DEFAULT_CATEGORY_ID);
});

test('new Workstream models: one shared model unless agents have their own default; only differences are stored', () => {
  const pick = (cliId, model = '', effort = null) => ({ cliId, model, effort });
  const plain = setupModel.initialModelSetup({}, 'codex');
  assert.deepEqual(plain, { coordinator: pick('codex'), sameForAgents: true, agent: pick(null) });
  assert.deepEqual(setupModel.modelSetupChanges(plain, {}), [{ role: 'task', setting: { cliId: 'codex', model: null, effort: null, mode: 'fixed' } }]);
  assert.deepEqual(setupModel.modelSetupChanges({ ...plain, sameForAgents: false }, {}), [], 'left to the coordinator, as without a setting');

  const global = {
    coordinator: { cliId: 'claude', model: 'opus', effort: 'high', mode: 'fixed' },
    task: { cliId: 'codex', model: 'gpt', effort: null, mode: 'default', fallback: { cliId: 'claude', model: null, effort: null } },
  };
  const own = setupModel.initialModelSetup(global, 'claude');
  assert.deepEqual(own, { coordinator: pick('claude', 'opus', 'high'), sameForAgents: false, agent: pick('codex', 'gpt') });
  assert.deepEqual(setupModel.modelSetupChanges(own, global), [], 'inherited choices keep following the global settings');
  assert.deepEqual(setupModel.initialModelSetup(global, 'codex').coordinator, pick('codex'), 'a model of another CLI never carries over');
  assert.deepEqual(setupModel.modelSetupChanges({ coordinator: pick('claude', ' sonnet '), sameForAgents: false, agent: pick(null) }, global), [
    { role: 'coordinator', setting: { cliId: 'claude', model: 'sonnet', effort: null, mode: 'fixed' } },
    { role: 'task', setting: { cliId: null, model: null, effort: null, mode: 'default' } },
  ]);
  assert.equal(setupModel.initialModelSetup({ 'task:review': global.task }, 'codex').sameForAgents, false, 'a model set for one kind of work is not shadowed');
});

test('session tab dot: shows the real run state, nothing while idle', () => {
  const info = (status, extra = {}) => ({ status, pendingQuestions: [], error: null, ...extra });
  assert.equal(tabStatus.sessionTabStatus(info('idle')), null);
  assert.equal(tabStatus.sessionTabStatus(undefined), null);
  assert.equal(tabStatus.sessionTabStatus(info('running')).tone, 'running');
  assert.equal(tabStatus.sessionTabStatus(info('starting')).tone, 'starting');
  assert.deepEqual(tabStatus.sessionTabStatus(info('failed', { error: 'boom' })), { tone: 'error', label: '错误：boom' });
  assert.equal(tabStatus.sessionTabStatus(info('running', { pendingQuestions: [{ requestId: 'q', questions: [] }] })).tone, 'waiting');
  assert.equal(tabStatus.sessionTabStatus(info('closed')).tone, 'exited');
});

test('policy: the renderer fallback tiers mirror the host driver capabilities', async () => {
  const { AGENT_DRIVER_CAPABILITIES } = await import('../dist-electron/agent-drivers/driver-capabilities.js');
  for (const [id, capabilities] of Object.entries(AGENT_DRIVER_CAPABILITIES)) {
    assert.deepEqual([...catalogMod.staticDriverPolicies(id)], [...capabilities.policies], id);
    assert.equal(catalogMod.ORCHESTRATOR_DRIVER_IDS.includes(id), capabilities.orchestration, `${id} orchestration`);
  }
});

test('autonomy presets: standard by default, only the person’s named remotes push unasked, cautious keeps work uncommitted', async () => {
  const presets = await import(emit('autonomy-presets'));
  assert.equal(presets.DEFAULT_AUTONOMY_PRESET, 'standard');
  assert.deepEqual(presets.autonomySetup('standard'), {
    permissionMode: 'auto', network: true, gitDelivery: { config: { ceiling: 'push-branch', allowedRemotes: ['origin'], pushApproval: 'always' }, goal: 'push-branch' },
  });
  assert.deepEqual(presets.autonomySetup('autonomous', ['upstream']).gitDelivery.config, { ceiling: 'push-branch', allowedRemotes: ['upstream'], pushApproval: 'never' });
  assert.deepEqual(presets.autonomySetup('autonomous').gitDelivery.config.allowedRemotes, [], 'no remote named, nowhere to push');
  const cautious = presets.autonomySetup('supervised');
  assert.deepEqual([cautious.permissionMode, cautious.network, cautious.gitDelivery.goal], ['accept-edits', false, 'keep-changes']);
  for (const id of presets.AUTONOMY_PRESET_IDS) assert.notEqual(presets.autonomySetup(id, ['origin']).gitDelivery.goal, 'deliver-target', 'no preset merges into the target branch');
});
