// B2 CLI management, renderer side (transpiled from src/lib): grouping and status text, sign-in
// states, the three ways to use a CLI, default agents and their fallbacks, offered actions, the
// local tools store (discovery first, stale answers dropped, every window in sync) and launch
// preferences shared between windows.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const dir = mkdtempSync(join(tmpdir(), 'aha-cli-mgmt-'));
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

const model = await import(emit('cli-management-model'));
const storeMod = await import(emit('local-tools-store'));
const catalog = await import(emit('launcher-catalog'));

const ok = { ok: true, reason: null };
const no = (reason) => ({ ok: false, reason });
function tool(id, extra = {}) {
  return {
    id, kind: 'cli', label: id === 'codex' ? 'Codex' : id, command: id, path: `C:/bin/${id}.exe`, source: 'auto', chosenPath: null,
    foundBy: 'path', launch: { file: `C:/bin/${id}.exe`, args: [] }, problem: null, problemText: null, checkedAt: 0,
    uses: { terminal: ok, desktop: ok, orchestration: ok }, supports: { desktop: true, orchestration: true }, ...extra,
  };
}
const missingTool = (id) => tool(id, { path: null, launch: null, foundBy: null, problem: 'not-found', problemText: `没有找到 ${id}`, uses: { terminal: no('没有找到'), desktop: no('没有找到'), orchestration: no('没有找到') } });
const auth = (extra = {}) => ({ phase: 'done', supported: true, auto: true, note: null, unsupportedReason: null, finding: null, checkedAt: 1, durationMs: 1, command: 'x', ...extra });
const finding = (state, extra = {}) => ({ state, method: null, detail: 'd', account: null, plan: null, providers: null, issue: null, ...extra });

test('model: groups, the missing chosen program, version text', () => {
  const chosenGone = tool('claude', { path: null, launch: null, source: 'chosen', chosenPath: 'C:/old/claude.exe', foundBy: null, problem: 'chosen-missing', problemText: '你选择的程序已不存在' });
  const groups = model.groupTools([tool('codex'), chosenGone, missingTool('kimi'), { ...tool('git'), kind: 'runtime' }]);
  assert.deepEqual([groups.ready.map((t) => t.id), groups.attention.map((t) => t.id), groups.missing.map((t) => t.id)], [['codex'], ['claude'], ['kimi']]);
  const install = model.installStatus(chosenGone);
  assert.equal(install.label, '所选程序不存在 · 需要修复');
  assert.equal(install.tone, 'bad');
  assert.equal(model.sourceText(chosenGone), '你选择的程序（文件已不存在）');

  const version = (extra) => ({ phase: 'done', version: null, issue: null, detail: null, checkedAt: 1, durationMs: 1, command: 'codex --version', ...extra });
  assert.equal(model.versionText(tool('codex'), version({ version: '0.179.0' })).label, '0.179.0');
  assert.equal(model.versionText(tool('codex'), version({ issue: 'timeout' })).label, '版本未知（检测超时）');
  assert.equal(model.versionText(tool('codex'), version({ phase: 'checking' })).label, '正在检测版本…');
  assert.equal(model.versionText(tool('codex'), null).label, '版本待检测');
  assert.equal(model.versionText(missingTool('kimi'), null).label, '—');
});

test('model: every sign-in state reads differently; a timeout is never "needs sign-in"', () => {
  const codex = tool('codex');
  const view = (a, t = codex) => model.authView(t, a);
  assert.equal(view(null, missingTool('kimi')).state, 'not-installed');
  assert.equal(view(auth({ supported: false, unsupportedReason: '没有状态命令' })).state, 'unsupported');
  assert.equal(view(auth({ phase: 'idle' })).state, 'unchecked');
  const manual = view(auth({ phase: 'idle', auto: false, note: '需要联网' }));
  assert.deepEqual([manual.state, manual.manualNote, manual.canCheck], ['unchecked', '需要联网', true]);
  assert.equal(view(auth({ phase: 'checking' })).state, 'checking');
  assert.deepEqual([view(auth({ finding: finding('signed-in', { method: 'subscription', account: 'j***@e***.com' }) })).label, view(auth({ finding: finding('signed-in', { method: 'subscription', account: 'j***@e***.com' }) })).account], ['已登录', 'j***@e***.com']);
  const apiKey = view(auth({ finding: finding('other-auth', { method: 'api-key' }) }));
  assert.deepEqual([apiKey.label, apiKey.method], ['其他认证', 'API Key']);
  assert.equal(view(auth({ finding: finding('signed-out') })).label, '需要登录');
  assert.equal(view(auth({ finding: finding('expired') })).label, '登录已失效');
  const timeout = view(auth({ finding: finding('unknown', { issue: 'timeout' }) }));
  assert.deepEqual([timeout.label, timeout.tone], ['暂无法确认（检测超时）', 'warn']);
  assert.equal(view(auth({ finding: finding('unknown', { issue: 'network' }) })).label, '暂无法确认（网络不可用）');
  const providers = view(auth({ finding: finding('other-auth', { method: 'providers', providers: [{ name: 'OpenAI', via: 'env' }, { name: 'Anthropic', via: 'login' }] }) }), tool('opencode'));
  assert.deepEqual(providers.providers, [{ name: 'OpenAI', via: '环境变量' }, { name: 'Anthropic', via: '已登录' }]);
  assert.equal(providers.method, '多个模型供应商');
});

test('model: terminal, desktop and orchestration are judged separately with reasons', () => {
  const full = model.usageModes(tool('codex'));
  assert.deepEqual(full.map((m) => [m.id, m.state]), [['terminal', 'ok'], ['desktop', 'ok'], ['orchestration', 'ok']]);
  const kimi = model.usageModes(tool('kimi', { supports: { desktop: false, orchestration: false }, uses: { terminal: ok, desktop: no('无桌面驱动'), orchestration: no('无') } }));
  assert.deepEqual(kimi.map((m) => m.state), ['ok', 'unsupported', 'unsupported']);
  assert.match(kimi[1].reason, /可以在终端中使用/);
  const noNode = model.usageModes(tool('codex', { uses: { terminal: ok, desktop: no('Codex 需要 Node.js'), orchestration: no('协作服务没有启动') } }));
  assert.deepEqual(noNode.map((m) => [m.state, m.reason]), [['ok', null], ['blocked', 'Codex 需要 Node.js'], ['blocked', '协作服务没有启动']]);
  const pi = model.usageModes(tool('pi', { supports: { desktop: true, orchestration: false } }));
  assert.equal(pi[2].state, 'unsupported');
});

test('model: a default that cannot launch keeps the saved choice, names the stand-in and the reason', () => {
  const agent = (id, extra = {}) => ({ id, label: id === 'claude' ? 'Claude Code' : 'Codex', installed: true, desktop: true, terminal: true, orchestration: true, orchestrationReady: true, driverId: id, capabilities: null, command: id, binaryPath: null, ...extra });
  const agents = [agent('codex'), agent('claude', { installed: false, desktop: false, terminal: false, reasons: { terminal: '没有找到 Claude Code。', desktop: null, orchestration: null } })];
  const status = model.defaultStatus('session', 'claude', agents);
  assert.equal(status.preferred, 'claude', 'the preference is kept');
  assert.equal(status.effective, 'codex');
  assert.match(status.problem, /默认的 Claude Code 暂不可用：没有找到 Claude Code。新会话会先使用 Codex；修复后会自动恢复你的选择/);
  const badges = model.defaultBadges('claude', { session: status, orchestrator: model.defaultStatus('orchestrator', null, agents) });
  assert.deepEqual(badges.map((b) => [b.label, b.unavailable]), [['默认单聊（不可用）', true]]);
  assert.deepEqual(model.defaultBadges('codex', { session: status, orchestrator: model.defaultStatus('orchestrator', null, agents) }).map((b) => b.label), ['默认单聊', '默认编排']);
  assert.equal(model.canSetDefault('claude', 'session', agents).ok, false);
  assert.equal(model.canSetDefault('pi', 'orchestrator', agents).reason, '这个 CLI 不能作为编排 Agent。');
  assert.equal(model.defaultStatus('session', null, []).effective, null);
});

test('model: actions follow what the CLI offers; sign-out and switching ask first', () => {
  const meta = (extra = {}) => ({ id: 'codex', docsUrl: 'https://d', installUrl: 'https://i', updateUrl: 'https://u', install: [], update: [], guideNote: null, terminalActions: ['open', 'login', 'logout', 'switch-account'], loginHint: null, accountModel: 'single', appUsage: true, ...extra });
  const codex = model.detailActions(tool('codex'), meta(), auth());
  for (const action of ['recheck', 'check-auth', 'choose', 'copy-path', 'open-terminal', 'login', 'switch-account', 'logout', 'codex-account', 'docs', 'update-guide']) assert.ok(codex.includes(action), action);
  assert.ok(!codex.includes('reset') && !codex.includes('usage') && !codex.includes('install-guide'));
  const pi = model.detailActions(tool('pi'), meta({ id: 'pi', terminalActions: ['open'], appUsage: false }), auth({ supported: false }));
  assert.ok(!pi.includes('login') && !pi.includes('check-auth') && pi.includes('open-terminal'));
  const gone = tool('codex', { path: null, launch: null, source: 'chosen', chosenPath: 'C:/x.exe', problem: 'chosen-missing' });
  const repair = model.detailActions(gone, meta(), auth());
  assert.ok(repair.includes('reset') && repair.includes('install-guide') && repair.includes('copy-path'));
  assert.ok(!repair.includes('login') && !repair.includes('codex-account'), 'nothing runs a missing program');
  assert.deepEqual(['open', 'login', 'logout', 'switch-account', 'usage'].filter(model.needsConfirmation), ['logout', 'switch-account']);
  assert.match(model.confirmationText('Codex', 'logout').body, /所有使用 Codex 的程序/);
  assert.equal(model.formatCheckedAt(null, 0), '尚未检测');
  assert.equal(model.formatCheckedAt(1000, 31_000), '30 秒前');
});

test('store: reopening checks freshness without duplicate listeners or forced online checks', async () => {
  const host = fakeHost();
  const bridge = host.bridge();
  const requests = [];
  const check = bridge.checks;
  bridge.checks = opts => { requests.push(opts); return check(); };
  const store = storeMod.createLocalToolsStore(() => bridge);
  store.start();
  await settle();
  store.start();
  await settle();
  assert.equal(requests.length, 2);
  assert.ok(requests.every(opts => !opts?.force && !opts?.manual));
  store.dispose();
});

test('store: an untracked terminal can be completed without waiting for a close event', async () => {
  const host = fakeHost();
  const bridge = host.bridge();
  const requests = [];
  const check = bridge.checks;
  bridge.checks = opts => { requests.push(opts); return check(); };
  const store = storeMod.createLocalToolsStore(() => bridge);
  store.start();
  await settle();
  await store.recheck('antigravity');
  assert.equal(requests.at(-1).manual, false);
  await store.recheck('antigravity', ['auth']);
  assert.equal(requests.at(-1).manual, true);
  host.broadcast('terminal', { id: 'codex', action: 'login', state: 'manual' });
  assert.equal(store.getSnapshot().manualTerminals.codex, 'login');
  assert.equal(store.getSnapshot().terminals.codex, undefined);
  await store.recheck('codex', ['auth']);
  assert.deepEqual(store.getSnapshot().manualTerminals, {});
  store.dispose();
});

test('store: repair and recheck failures stay visible and are not reported as success', async () => {
  const bridge = fakeHost().bridge();
  const store = storeMod.createLocalToolsStore(() => bridge);
  const failure = { ok: false, error: '无法读取检测结果' };
  bridge.checks = async () => failure;
  for (const action of ['choose', 'reset', 'recheck', 'refresh']) {
    store.clearError();
    assert.deepEqual(await store[action]('codex'), failure);
    assert.equal(store.getSnapshot().error, failure.error);
  }
  bridge.refresh = async () => ({ ok: false, error: '未能重新查找程序' });
  assert.equal((await store.recheck('codex')).error, '未能重新查找程序');
  bridge.environment = async () => failure;
  assert.deepEqual(await store.refreshEnvironment(), failure);
});

function fakeHost() {
  const windows = new Set();
  const host = {
    tools: [tool('codex')],
    checksGate: null,
    broadcast(channel, payload) { for (const w of windows) w[channel]?.(payload); },
    bridge() {
      const w = {};
      windows.add(w);
      return {
        list: async () => ({ ok: true, tools: host.tools }),
        refresh: async () => ({ ok: true, tools: host.tools }),
        choose: async () => ({ ok: true, canceled: false, tools: host.tools }),
        reset: async () => ({ ok: true, tools: host.tools }),
        meta: async () => ({ ok: true, platform: 'win32', clis: [], runtimes: {} }),
        checks: async () => {
          if (host.checksGate) await host.checksGate;
          return { ok: true, checks: [{ id: 'codex', version: { phase: 'done', version: '1.0.0' }, auth: null }], revision: 3 };
        },
        environment: async () => ({ ok: true, environment: [], revision: 3 }),
        openTerminal: async () => ({ ok: true, tracksClose: true }),
        onChanged: (cb) => { w.changed = cb; return () => { w.changed = null; }; },
        onChecksChanged: (cb) => { w.checks = cb; return () => { w.checks = null; }; },
        onTerminal: (cb) => { w.terminal = cb; return () => { w.terminal = null; }; },
      };
    },
  };
  return host;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('store: the discovery list shows before checks; older revisions never replace newer ones', async () => {
  const host = fakeHost();
  let release;
  host.checksGate = new Promise((resolve) => { release = resolve; });
  const bridge = host.bridge();
  const store = storeMod.createLocalToolsStore(() => bridge);
  store.start();
  await settle();
  const early = store.getSnapshot();
  assert.equal(early.loaded, true);
  assert.deepEqual(early.tools.map((t) => t.id), ['codex'], 'B1 results are on screen while checks run');
  assert.deepEqual(early.checks, {});

  host.broadcast('checks', { checks: [{ id: 'codex', version: { phase: 'done', version: '2.0.0' }, auth: null }], environment: [], revision: 7 });
  assert.equal(store.getSnapshot().checks.codex.version.version, '2.0.0');
  release();
  await settle();
  assert.equal(store.getSnapshot().checks.codex.version.version, '2.0.0', 'the slower response (revision 3) is dropped');
  assert.equal(store.getSnapshot().checksRevision, 7);

  host.broadcast('terminal', { id: 'codex', action: 'login', state: 'opened' });
  assert.equal(store.getSnapshot().terminals.codex, 'login');
  host.broadcast('terminal', { id: 'codex', action: 'login', state: 'closed' });
  assert.deepEqual(store.getSnapshot().terminals, {});
  store.dispose();
});

test('store: two windows follow the same host broadcasts', async () => {
  const host = fakeHost();
  const main = storeMod.createLocalToolsStore(host.bridge.bind(host));
  const settings = storeMod.createLocalToolsStore(host.bridge.bind(host));
  main.start();
  settings.start();
  await settle();
  host.broadcast('changed', [missingTool('codex')]);
  host.broadcast('checks', { checks: [{ id: 'codex', version: { phase: 'idle', version: null }, auth: null }], environment: [{ id: 'git' }], revision: 10 });
  for (const store of [main, settings]) {
    assert.equal(store.getSnapshot().tools[0].problem, 'not-found');
    assert.equal(store.getSnapshot().checks.codex.version.phase, 'idle');
    assert.deepEqual(store.getSnapshot().environment, [{ id: 'git' }]);
  }
  const failed = await storeMod.createLocalToolsStore(() => undefined).openTerminal('codex', 'login');
  assert.equal(failed.ok, false);
  main.dispose();
  settings.dispose();
});

test('launch preferences: a default set in one window reaches the other window\'s menus', () => {
  const data = new Map();
  const storage = { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const watchers = [];
  const watch = (fn) => watchers.push(fn);
  const settingsWindow = catalog.createLauncherPrefsStore(() => storage, watch);
  const mainWindow = catalog.createLauncherPrefsStore(() => storage, watch);
  assert.equal(mainWindow.getSnapshot().defaultSessionCli, null);
  let heard = 0;
  mainWindow.subscribe(() => { heard++; });
  settingsWindow.update({ defaultSessionCli: 'claude', defaultOrchestratorCli: 'codex' });
  watchers[1]('unrelated.key');
  assert.equal(heard, 0, 'other keys are ignored');
  watchers[1](catalog.LAUNCHER_PREFS_KEY);
  assert.equal(heard, 1);
  assert.deepEqual([mainWindow.getSnapshot().defaultSessionCli, mainWindow.getSnapshot().defaultOrchestratorCli], ['claude', 'codex']);
  data.clear();
  watchers[1](null);
  assert.equal(mainWindow.getSnapshot().defaultSessionCli, null, 'storage cleared elsewhere');
});

test('launch prefs: per-CLI disabled state and surface overrides stay isolated and drive defaults', () => {
  const prefs = catalog.parseLauncherPrefs(JSON.stringify({
    defaultSessionCli: 'claude',
    defaultSessionSurface: 'desktop',
    disabledClis: ['claude', 'bad id!', 'claude'],
    defaultSurfaces: { codex: 'terminal', bad: 'nope' },
  }));
  assert.deepEqual(prefs.disabledClis, ['claude']);
  assert.deepEqual(prefs.defaultSurfaces, { codex: 'terminal' });
  assert.equal(catalog.isCliEnabled('claude', prefs), false);
  assert.equal(catalog.isCliEnabled('codex', prefs), true);
  assert.equal(catalog.resolveSessionSurface({ id: 'codex', desktop: true, terminal: true, driverId: 'codex' }, prefs), 'terminal');
  assert.equal(catalog.resolveSessionSurface({ id: 'grok', desktop: true, terminal: true, driverId: 'grok' }, prefs), 'desktop');
  assert.equal(catalog.resolveSessionSurface({ id: 'kimi', desktop: false, terminal: true, driverId: null }, prefs), 'terminal');

  const agent = (id) => ({ id, label: id === 'claude' ? 'Claude Code' : 'Codex', installed: true, desktop: true, terminal: true, orchestration: true, orchestrationReady: true, driverId: id, capabilities: null, command: id, binaryPath: null });
  const status = model.defaultStatus('session', 'claude', [agent('codex'), agent('claude')], [], prefs.disabledClis);
  assert.equal(status.effective, 'codex');
  assert.match(status.problem, /已在设置中停用/);
  assert.equal(model.canSetDefault('claude', 'session', [agent('claude')], prefs.disabledClis).ok, false);

  const reEnabled = { ...prefs, ...catalog.withCliEnabled(prefs, 'claude', true) };
  assert.deepEqual(reEnabled.disabledClis, []);
  const switched = { ...reEnabled, ...catalog.withDefaultSurface(reEnabled, 'grok', 'terminal') };
  assert.equal(switched.defaultSurfaces.grok, 'terminal');
});

test('model: updateView compares against current version and commandPreview hides env values', () => {
  const codex = tool('codex');
  const v1 = { phase: 'done', version: '0.179.0', issue: null, detail: null, checkedAt: 1, durationMs: 1, command: 'codex --version' };
  const v2 = { ...v1, version: '0.180.0' };
  const upd = { id: 'codex', phase: 'done', status: 'outdated', latestVersion: '0.180.0', checkedAt: 2, source: 'GitHub', error: null };
  assert.equal(model.updateView(codex, v1, upd).status, 'outdated');
  assert.equal(model.updateView(codex, v2, upd).status, 'latest');
  assert.equal(model.updateView(codex, null, upd).status, 'unknown');
  assert.equal(model.updateView(codex, v1, { ...upd, latestVersion: null, error: '网络不可用' }).status, 'unknown');
  assert.equal(model.compareVersions('1.2.3-alpha.1', '1.2.3'), -1);
  assert.equal(model.compareVersions('2.0.0', '1.99.9'), 1);

  const preview = model.commandPreview(codex, { permissionFlags: ['-a', 'on-request'], customArgs: '-m gpt-5', envKeys: ['OPENAI_BASE_URL'] });
  assert.equal(preview, 'codex -a on-request -m gpt-5 OPENAI_BASE_URL');
});

test('cli-env renderer helper: parses KEY=VALUE drafts, quotes values, and rejects reserved keys', async () => {
  const envMod = await import(emit('cli-env'));
  const parsed = envMod.parseCliEnvDraft('# proxy\nHTTP_PROXY=http://127.0.0.1:7890\nGREETING="hello world"');
  assert.deepEqual(parsed, { ok: true, env: { HTTP_PROXY: 'http://127.0.0.1:7890', GREETING: 'hello world' } });
  assert.equal(envMod.stringifyCliEnvDraft(parsed.env), 'GREETING="hello world"\nHTTP_PROXY=http://127.0.0.1:7890');
  assert.deepEqual(envMod.cliEnvKeyNames(parsed.env), ['GREETING', 'HTTP_PROXY']);
  assert.equal(envMod.parseCliEnvDraft('AHA_TOKEN=secret').ok, false);
  assert.equal(envMod.parseCliEnvDraft('NODE_OPTIONS=--inspect').ok, false);
  assert.equal(envMod.parseCliEnvDraft('BAD KEY=1').ok, false);
  assert.equal(envMod.parseCliEnvDraft('NO_EQUALS').ok, false);
  assert.equal(envMod.parseCliEnvDraft('A="unclosed').ok, false);
});

test('store: a delayed miss cannot finish a newer discovery or replace a chosen program', async () => {
  const host = fakeHost();
  const bridge = host.bridge();
  const store = storeMod.createLocalToolsStore(() => bridge);
  let reply;
  const late = () => new Promise(resolve => { reply = () => resolve({ ok: true, tools: [missingTool('codex')] }); });
  bridge.list = late;
  const reading = store.checkClis(['codex']);
  const pending = { ...missingTool('codex'), problem: 'checking' };
  host.broadcast('changed', [pending]);
  reply();
  await reading;
  assert.deepEqual(store.getSnapshot().tools, [pending]);
  bridge.refresh = late;
  const checking = store.recheck('codex');
  host.tools = [tool('codex', { source: 'chosen', chosenPath: 'C:/bin/codex.exe', programId: 'manual' })];
  await store.choose('codex');
  reply();
  await checking;
  assert.deepEqual(store.getSnapshot().tools, host.tools);
  store.dispose();
});

test('B06 Codex loads on every reopen, merges only the matching in-flight generation and rejects late answers', async t => {
  const original = globalThis.window;
  t.after(() => { globalThis.window = original; });
  let notify;
  const requests = [];
  globalThis.window = { vibeMeet:{ agentSessions:{
    onRoomCatalogInvalidated(fn) { notify = fn; return () => {}; },
    models: () => new Promise(resolve => requests.push(model => resolve({ok:true, models:[{model}]}))),
  } } };
  const { codexCatalogClient: client } = await import(emit('agent-session-client'));
  const open = id => client.sessionModels(id,'codex');
  const a=open('one'), joined=open('two');
  assert.equal(requests.length,1);
  requests[0]('A');
  assert.deepEqual(await a,await joined);
  const b=open('one');
  requests[1]('B');
  assert.equal((await b)[0].model,'B');
  const late=open('two');
  notify('codex');
  const newer=open('one');
  requests[2]('stale');
  assert.deepEqual(await late,[]);
  assert.equal(open('two'),newer);
  requests[3]('current');
  assert.equal((await newer)[0].model,'current');
});
