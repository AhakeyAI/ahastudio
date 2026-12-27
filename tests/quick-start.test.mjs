// B3 quick start: the guide's agent rows, recommendation, environment notes, project gates and
// permission line, fed with real B1 discovery (mock programs in temp folders), real B2 checks (with
// injected offline outputs) and the real local-tools IPC; plus the onboarding client and start guard.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { ipcMain, webContents } from 'electron';
import { ToolChecksService } from '../dist-electron/local-tools/cli-checks.js';
import { LocalToolsService, localTools } from '../dist-electron/local-tools/service.js';
import { registerLocalToolsIpc } from '../dist-electron/ipc/local-tools.js';
import { inspectWorkspaceDirectory } from '../dist-electron/git/workspace-inspect.js';
import { inspectGitRepo } from '../dist-electron/git/git-service.js';

const dir = mkdtempSync(join(tmpdir(), 'aha-quick-start-'));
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

const qs = await import(emit('quick-start-model'));
const catalog = await import(emit('launcher-catalog'));
const onboarding = await import(emit('onboarding-client'));

const isWin = process.platform === 'win32';
const delimiter = isWin ? ';' : ':';
const exe = (name) => (isWin ? `${name}.exe` : name);

const result = (stdout = '', extra = {}) => ({
  exitCode: 0, stdout, stderr: '', timedOut: false, overflow: false, canceled: false, spawnError: null, durationMs: 1, ...extra,
});

const STATIC_POLICIES = {
  codex: ['workspace-write', 'read-only', 'full-auto'],
  claude: ['workspace-write', 'read-only', 'full-auto'],
  antigravity: ['workspace-write', 'full-auto'],
  grok: ['workspace-write', 'full-auto'],
  opencode: ['workspace-write', 'read-only', 'full-auto'],
  pi: ['read-only', 'full-auto'],
};
const ORCHESTRATORS = ['codex', 'claude', 'antigravity', 'grok'];

const AUTH = {
  codexChatGpt: result('Logged in using ChatGPT\n'),
  codexSignedOut: result('', { exitCode: 1, stderr: 'Not logged in\n' }),
  codexOffline: result('', { exitCode: 1, stderr: 'Error checking login status: getaddrinfo ENOTFOUND auth.openai.com' }),
  codexTimeout: result('', { timedOut: true, exitCode: null }),
  claudeSignedIn: result(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'a@b.example' })),
  claudeExpired: result(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: 1000 })),
  claudeSignedOut: result(JSON.stringify({ loggedIn: false }), { exitCode: 1 }),
  opencodeProviders: result(JSON.stringify([{ id: 'deepseek', name: 'DeepSeek', connections: [{ type: 'credential', method: 'api', label: 'k' }] }])),
};

async function waitFor(predicate, what, ms = 15_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/**
 * A machine with only the given programs on PATH. Every program file is real (found by the B1
 * resolver); its outputs come from `outputs` so no real CLI, account or network is touched.
 */
async function machine(t, { programs = [], outputs = {}, shell = true, controlPlane = true, mcpServer = true, hold = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aha-b3-machine-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const bin = join(root, 'bin');
  await mkdir(bin, { recursive: true });
  for (const name of programs) await writeFile(join(bin, exe(name)), isWin ? '' : '#!/bin/sh\n', { mode: 0o755 });
  const shellPath = shell ? join(bin, exe('aha-shell')) : null;
  if (shellPath) await writeFile(shellPath, isWin ? '' : '#!/bin/sh\n', { mode: 0o755 });
  const home = join(root, 'home');
  const env = { PATH: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD', APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'), HOME: home, USERPROFILE: home };
  const service = new LocalToolsService({ env: () => env, probeNpmPrefix: false, systemLocations: false });
  const runs = [];
  const held = [];
  const run = async (command) => {
    const id = basename(command.file).replace(/\.(exe|cmd|bat)$/i, '');
    const args = command.args.join(' ');
    runs.push(`${id} ${args}`);
    if (args === '--version') return result(id === 'git' ? 'git version 2.45.1\n' : id === 'node' ? 'v22.1.0\n' : '1.2.3\n');
    if (hold) return new Promise((resolve) => held.push(() => resolve(outputs[id] ?? result('', { exitCode: 1 }))));
    return outputs[id] ?? result('', { exitCode: 1 });
  };
  const checks = new ToolChecksService({ tools: service, run, home: () => home });
  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (name, fn) => handlers.set(name, fn));
  t.mock.method(webContents, 'getAllWebContents', () => []);
  const drivers = Object.keys(STATIC_POLICIES).map((id) => ({ id, capabilities: { orchestration: ORCHESTRATORS.includes(id) } }));
  const ipc = registerLocalToolsIpc({
    service, checks, drivers: () => drivers, controlPlaneReady: () => controlPlane, mcpServerReady: () => mcpServer,
    shellPath: () => shellPath, isPersonSender: (id) => id === 1, openTerminal: () => assert.fail('the guide model never opens a terminal'),
  });
  t.after(() => { ipc.dispose(); checks.dispose(); });
  const call = async (name, payload = {}) => {
    const answer = await handlers.get(`local-tools:${name}`)({ sender: { id: 1 } }, payload);
    assert.equal(answer.ok, true, `${name}: ${answer.error ?? ''}`);
    return answer;
  };

  /** What the guide reads, exactly as the renderer stores receive it over IPC. */
  const read = async ({ settle = true } = {}) => {
    const { tools } = await call('list');
    await call('checks', {});
    if (settle) await waitFor(() => !checks.busy(), 'background checks');
    const snapshot = (await call('checks', { kinds: ['version'] })).checks;
    const { environment } = await call('environment', {});
    const rendererDrivers = Object.keys(STATIC_POLICIES).map((id) => ({
      id, installed: Boolean(tools.find((tool) => tool.id === id)?.path), command: id,
      capabilities: { policies: STATIC_POLICIES[id], orchestration: ORCHESTRATORS.includes(id), network: false, history: false, terminalResume: false, usageLimits: false },
    }));
    const clis = tools.filter((tool) => tool.kind === 'cli' && tool.path).map((tool) => ({ id: tool.id, label: tool.label, command: tool.command, binaryPath: tool.path }));
    const state = { clis, drivers: rendererDrivers, tools };
    const agents = qs.quickStartAgents({
      tools,
      checks: Object.fromEntries(snapshot.map((entry) => [entry.id, entry])),
      checksLoaded: true,
      sessionAgents: catalog.launcherAgents(state, 'session'),
      orchestratorAgents: catalog.launcherAgents(state, 'orchestrator'),
    });
    return { agents, environment, tools };
  };
  return { root, bin, service, checks, runs, held, read, call };
}

const byId = (agents, id) => agents.find((agent) => agent.id === id);

// --------------------------------------------------------------- Agent rows

test('one signed-in CLI: all ten CLIs are listed in order, the found one is ready and recommended', async (t) => {
  const m = await machine(t, { programs: ['codex', 'git', 'node'], outputs: { codex: AUTH.codexChatGpt } });
  const { agents, environment } = await m.read();
  assert.deepEqual(agents.map((agent) => agent.id), [...qs.QUICK_START_CLI_ORDER]);
  const codex = byId(agents, 'codex');
  assert.deepEqual([codex.readiness, codex.surface, codex.orchestrationReady, codex.status.label], ['ready', 'desktop', true, '可以使用']);
  for (const agent of agents.filter((row) => row.id !== 'codex')) assert.equal(agent.readiness, 'missing', agent.id);
  assert.deepEqual(qs.recommendAgent(agents, null), { id: 'codex', reason: 'signed-in' });
  const headline = qs.environmentHeadline({ loaded: true, agents, environment });
  assert.equal(headline.title, '已找到 1 个编程工具，可以开始工作。');
  assert.deepEqual(headline.notes, []);
  assert.deepEqual(m.runs.filter((entry) => !entry.endsWith('--version')), ['codex login status'], 'only the automatic local status command ran');
  assert.equal(qs.costNote(codex), '对话将使用你本机 Codex 的账号和额度。');
});

test('several CLIs: a confirmed desktop sign-in beats list order, unknown is not signed out, terminal-only CLIs open in a terminal', async (t) => {
  const m = await machine(t, {
    programs: ['codex', 'claude', 'opencode', 'agy', 'gemini', 'kimi', 'git', 'node'],
    outputs: { codex: AUTH.codexOffline, claude: AUTH.claudeSignedIn, opencode: AUTH.opencodeProviders },
  });
  const { agents } = await m.read();
  const codex = byId(agents, 'codex');
  assert.equal(codex.readiness, 'auth-unknown', 'a network failure is not "signed out"');
  assert.equal(codex.auth, 'unknown');
  assert.match(codex.detail, /暂时无法确认登录状态/);
  assert.ok(qs.isStartable(codex), 'an unknown sign-in may still start');
  assert.equal(byId(agents, 'claude').readiness, 'ready');
  assert.equal(byId(agents, 'opencode').readiness, 'ready', 'configured providers count as other auth');
  const agy = byId(agents, 'antigravity');
  assert.deepEqual([agy.readiness, agy.authPending], ['auth-unknown', false], 'the online check waits for the person');
  assert.ok(!m.runs.some((entry) => entry.startsWith('agy login')), 'no automatic online check');
  for (const id of ['gemini', 'kimi']) {
    const row = byId(agents, id);
    assert.deepEqual([row.surface, row.orchestration], ['terminal', false], id);
    assert.match(row.detail, /会在终端中打开/);
  }
  assert.deepEqual(qs.recommendAgent(agents, null), { id: 'claude', reason: 'signed-in' });
  assert.deepEqual(qs.recommendAgent(agents, 'codex'), { id: 'codex', reason: 'default' }, 'a startable saved default wins');
  assert.deepEqual(qs.recommendAgent(agents, 'gemini'), { id: 'gemini', reason: 'default' });
  assert.deepEqual(qs.recommendAgent(agents, 'grok'), { id: 'claude', reason: 'signed-in' }, 'a saved default that is not installed is ignored');
  assert.deepEqual(qs.recommendAgent(agents, 'no-such-cli'), { id: 'claude', reason: 'signed-in' });
  // The recommendation is stable across repeated reads of the same machine.
  const again = await m.read();
  assert.deepEqual(qs.recommendAgent(again.agents, null), { id: 'claude', reason: 'signed-in' });
});

test('installed but sign-in unconfirmed (timeout) is recommended over a terminal-only CLI', async (t) => {
  const m = await machine(t, { programs: ['codex', 'kimi', 'node', 'git'], outputs: { codex: AUTH.codexTimeout } });
  const { agents } = await m.read();
  assert.equal(byId(agents, 'codex').readiness, 'auth-unknown');
  assert.deepEqual(qs.recommendAgent(agents, null), { id: 'codex', reason: 'installed' });
});

test('no CLI at all: nothing is recommended, chat is blocked, the terminal still opens', async (t) => {
  const m = await machine(t, { programs: ['git', 'node'] });
  const { agents, environment } = await m.read();
  assert.ok(agents.every((agent) => agent.readiness === 'missing' && !qs.isStartable(agent)));
  assert.deepEqual(qs.recommendAgent(agents, null), { id: null, reason: null });
  assert.equal(qs.environmentHeadline({ loaded: true, agents, environment }).title, '还没有找到编程工具。可以先打开本地终端，或按官方说明安装一个。');
  assert.equal(qs.chatGate(null, null).ok, false);
  assert.equal(qs.chatGate(byId(agents, 'codex'), null).reason, 'Codex 还没有安装。');
  assert.deepEqual(qs.terminalGate(environment, null), { ok: true, reason: null });
  assert.equal(qs.workstreamGate({ available: true, readOnly: false, project: null, environment, orchestrators: agents }).ok, false);
});

test('terminal-only machine: the CLI is recommended as a terminal start and cannot orchestrate', async (t) => {
  const m = await machine(t, { programs: ['kimi', 'git', 'node'] });
  const { agents, environment } = await m.read();
  const kimi = byId(agents, 'kimi');
  assert.deepEqual([kimi.surface, kimi.readiness], ['terminal', 'auth-unknown']);
  assert.deepEqual(qs.recommendAgent(agents, null), { id: 'kimi', reason: 'terminal' });
  assert.equal(qs.chatGate(kimi, null).ok, true);
  assert.equal(qs.workstreamOrchestrator(kimi), null);
  assert.match(qs.workstreamGate({ available: true, readOnly: false, project: null, environment, orchestrators: agents }).reason, /才能编排/);
});

test('sign-in problems: signed out and expired need a login, are never started, and only win when nothing else can start', async (t) => {
  const m = await machine(t, { programs: ['codex', 'claude', 'node', 'git'], outputs: { codex: AUTH.codexSignedOut, claude: AUTH.claudeExpired } });
  const { agents, environment } = await m.read();
  const codex = byId(agents, 'codex');
  const claude = byId(agents, 'claude');
  assert.deepEqual([codex.readiness, codex.status.label, codex.detail], ['needs-login', '需要登录', '还没有登录，登录后即可使用。']);
  assert.deepEqual([claude.readiness, claude.detail], ['needs-login', '登录已失效，重新登录后即可使用。']);
  assert.equal(qs.chatGate(codex, null).reason, '请先登录 Codex。');
  for (const agent of [codex, claude]) {
    assert.equal(agent.orchestrationReady, false);
    assert.equal(qs.workstreamOrchestrator(agent), null);
  }
  assert.match(qs.workstreamGate({ available: true, readOnly: false, project: null, environment, orchestrators: agents }).reason, /先登录/);
  assert.deepEqual(qs.recommendAgent(agents, null), { id: 'codex', reason: 'needs-login' });
  assert.deepEqual(qs.recommendAgent(agents, 'claude'), { id: 'codex', reason: 'needs-login' }, 'a saved default that needs a login is not "ready"');
  assert.equal(qs.environmentHeadline({ loaded: true, agents, environment }).title, '找到 2 个编程工具，登录后即可开始对话。');
});

test('a chosen program that disappeared needs repair; discovery never falls back to another copy', async (t) => {
  const m = await machine(t, { programs: ['codex', 'claude', 'node', 'git'], outputs: { codex: AUTH.codexChatGpt, claude: AUTH.claudeSignedIn } });
  const custom = join(m.root, 'custom', exe('codex'));
  await mkdir(join(m.root, 'custom'), { recursive: true });
  await writeFile(custom, isWin ? '' : '#!/bin/sh\n', { mode: 0o755 });
  await m.service.choose('codex', custom);
  await rm(custom);
  await m.service.refresh(['codex']);
  const { agents, environment } = await m.read();
  const codex = byId(agents, 'codex');
  assert.equal(codex.tool.problem, 'chosen-missing');
  assert.equal(codex.readiness, 'needs-repair');
  assert.match(codex.detail, /已不存在/);
  assert.equal(codex.tool.path, null, 'the copy on PATH is not used instead');
  assert.equal(qs.chatGate(codex, null).ok, false);
  assert.deepEqual(qs.recommendAgent(agents, 'codex'), { id: 'claude', reason: 'signed-in' });
  assert.equal(qs.environmentHeadline({ loaded: true, agents, environment }).title, '已找到 1 个编程工具，可以开始工作。');
});

// --------------------------------------------------------------- Environment

test('missing Node.js: conversations still start, orchestration and Workstreams wait for it', async (t) => {
  const m = await machine(t, { programs: ['codex', 'git'], outputs: { codex: AUTH.codexChatGpt } });
  const { agents, environment } = await m.read();
  const codex = byId(agents, 'codex');
  assert.equal(qs.chatGate(codex, { kind: 'folder' }).ok, true);
  assert.equal(codex.orchestrationReady, false);
  const notes = qs.environmentHeadline({ loaded: true, agents, environment }).notes;
  assert.deepEqual(notes.map((note) => note.id), ['node'], 'the MCP note is folded into the Node.js note');
  assert.equal(notes[0].text, '暂未找到 Node.js，你仍可使用普通对话，安装后即可使用多 Agent 协作。');
  const project = { path: 'C:/p', name: 'p', kind: 'git', root: 'C:/p', error: null };
  assert.equal(qs.workstreamGate({ available: true, readOnly: false, project, environment, orchestrators: agents }).reason, '多 Agent 协作需要 Node.js，安装后点「重新检测」。');
});

test('missing Git, shell or collaboration service each block only what needs them', async (t) => {
  const project = { path: 'C:/p', name: 'p', kind: 'git', root: 'C:/p', error: null };
  const noGit = await machine(t, { programs: ['codex', 'node'], outputs: { codex: AUTH.codexChatGpt } });
  let { agents, environment } = await noGit.read();
  assert.deepEqual(qs.environmentHeadline({ loaded: true, agents, environment }).notes.map((note) => note.id), ['git']);
  assert.equal(qs.workstreamGate({ available: true, readOnly: false, project: { ...project, kind: 'folder' }, environment, orchestrators: agents }).ok, true);
  assert.equal(qs.chatGate(byId(agents, 'codex'), project).ok, true);

  const noShell = await machine(t, { programs: ['codex', 'node', 'git'], outputs: { codex: AUTH.codexChatGpt }, shell: false });
  ({ agents, environment } = await noShell.read());
  assert.equal(qs.terminalGate(environment, null).ok, false);
  assert.equal(qs.chatGate(byId(agents, 'codex'), project).ok, true);

  const noMcp = await machine(t, { programs: ['codex', 'node', 'git'], outputs: { codex: AUTH.codexChatGpt }, mcpServer: false });
  ({ agents, environment } = await noMcp.read());
  assert.deepEqual(qs.environmentHeadline({ loaded: true, agents, environment }).notes.map((note) => note.id), ['mcp']);
  assert.equal(qs.workstreamGate({ available: true, readOnly: false, project, environment, orchestrators: agents }).reason, '协作服务组件缺失。');

  const ready = await machine(t, { programs: ['codex', 'node', 'git'], outputs: { codex: AUTH.codexChatGpt } });
  ({ agents, environment } = await ready.read());
  assert.deepEqual(qs.workstreamGate({ available: true, readOnly: false, project, environment, orchestrators: agents }), { ok: true, reason: null });
  assert.equal(qs.workstreamGate({ available: false, readOnly: false, project, environment, orchestrators: agents }).ok, false);
  assert.equal(qs.workstreamGate({ available: true, readOnly: true, project, environment, orchestrators: agents }).ok, false);
  assert.equal(qs.workstreamOrchestrator(byId(agents, 'codex')), 'codex');
});

test('loading: the headline waits for discovery', () => {
  assert.equal(qs.environmentHeadline({ loaded: false, agents: [], environment: null }).title, '正在查找本机编程工具…');
});

// ------------------------------------------------------ Async recommendation

test('a running sign-in check keeps the recommendation open until it lands or the wait runs out', async (t) => {
  const m = await machine(t, { programs: ['codex', 'claude', 'node', 'git'], outputs: { codex: AUTH.codexChatGpt, claude: AUTH.claudeSignedIn }, hold: true });
  const pending = await m.read({ settle: false });
  await waitFor(() => m.held.length > 0, 'held checks');
  const fresh = await m.read({ settle: false });
  assert.ok(byId(fresh.agents, 'codex').authPending, 'the Codex check is still running');
  assert.equal(byId(fresh.agents, 'codex').status.label, '已安装 · 正在确认登录');
  assert.equal(qs.recommendationSettled({ loaded: true, agents: fresh.agents, preferred: null, waitedMs: 0 }), false);
  assert.equal(qs.recommendationSettled({ loaded: true, agents: fresh.agents, preferred: null, waitedMs: qs.RECOMMENDATION_WAIT_MS }), true);
  assert.equal(qs.recommendationSettled({ loaded: false, agents: fresh.agents, preferred: null, waitedMs: 99_999 }), false);
  assert.equal(qs.recommendationSettled({ loaded: true, agents: fresh.agents, preferred: 'codex', waitedMs: 0 }), true, 'a startable saved default settles at once');
  assert.ok(pending.agents.length > 0);

  // The person picks Claude Code while checks are still running; the later answers never replace it.
  const draft = qs.createQuickStartDraft();
  draft.pick('claude');
  while (m.held.length) m.held.shift()();
  await waitFor(() => !m.checks.busy(), 'checks done');
  const done = await m.read();
  const recommendation = qs.recommendAgent(done.agents, null);
  draft.adoptRecommendation(recommendation.id);
  assert.deepEqual([draft.getSnapshot().agentId, draft.getSnapshot().byUser], ['claude', true]);
  assert.equal(qs.selectedAgentId({ draft: draft.getSnapshot(), recommendation, settled: true }), 'claude');
});

test('draft: an automatic pick fills an empty slot once and then stays; listeners hear every change', () => {
  const draft = qs.createQuickStartDraft();
  let heard = 0;
  const off = draft.subscribe(() => { heard += 1; });
  assert.equal(qs.selectedAgentId({ draft: draft.getSnapshot(), recommendation: { id: 'codex', reason: 'signed-in' }, settled: false }), null);
  draft.adoptRecommendation('codex');
  draft.adoptRecommendation('claude');
  assert.deepEqual([draft.getSnapshot().agentId, draft.getSnapshot().byUser], ['codex', false]);
  draft.update({ project: { path: 'C:/x', name: 'x', kind: 'folder', root: null, error: null }, projectChosen: true });
  draft.pick('gemini');
  assert.deepEqual([draft.getSnapshot().agentId, draft.getSnapshot().projectChosen], ['gemini', true], 'the project survives a new pick');
  off();
  draft.pick('kimi');
  assert.equal(heard, 3);
});

// ------------------------------------------------------------------- Project

test('project: a real Git repository, a plain folder and a missing folder', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aha-b3-project-')));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const repo = join(root, 'repo');
  const sub = join(repo, 'src');
  mkdirSync(sub, { recursive: true });
  execFileSync('git', ['init', '-q', repo]);
  const plain = join(root, 'plain');
  mkdirSync(plain);
  const missing = join(root, 'gone');

  const inRepo = qs.projectFromInspect(sub, await inspectWorkspaceDirectory(sub));
  assert.equal(inRepo.kind, 'git');
  assert.equal(inRepo.name, 'src');
  assert.equal((await realpath(inRepo.root)).toLowerCase(), repo.toLowerCase());
  const folder = qs.projectFromInspect(plain, await inspectWorkspaceDirectory(plain));
  assert.deepEqual([folder.kind, folder.root], ['folder', plain]);
  const gone = qs.projectFromInspect(missing, await inspectWorkspaceDirectory(missing));
  assert.equal(gone.kind, 'inaccessible');
  assert.ok(gone.error);
  // The plain folder stays a plain folder: inspecting never creates a repository.
  assert.equal((await inspectGitRepo(plain)).isGitRepo, false);

  const agent = { id: 'codex', label: 'Codex', readiness: 'ready', surface: 'desktop', orchestrationReady: true, detail: null };
  const env = [{ id: 'git', state: 'ok' }, { id: 'node', state: 'ok' }, { id: 'shell', state: 'ok' }, { id: 'mcp', state: 'ok' }];
  const ws = (project) => qs.workstreamGate({ available: true, readOnly: false, project, environment: env, orchestrators: [agent] });
  assert.equal(ws(inRepo).ok, true);
  assert.equal(ws(folder).ok, true);
  assert.equal(ws(null).reason, '先选择一个项目目录。');
  assert.equal(qs.chatGate(agent, folder).ok, true, 'a plain folder is fine for a conversation');
  assert.match(qs.chatGate(agent, null).reason, /选择项目文件夹/);
  assert.equal(qs.terminalGate(env, null).ok, true);
  assert.equal(qs.terminalGate(env, { ...folder, kind: 'checking' }).ok, false);
  assert.match(qs.chatGate(agent, gone).reason, /无法访问「gone」/);
  assert.match(qs.terminalGate(env, gone).reason, /无法访问/);
  assert.equal(qs.chatGate(agent, { ...folder, kind: 'checking' }).reason, '正在检查项目文件夹…');
  assert.equal(qs.PROJECT_KIND_LABELS.git, 'Git 仓库');
  assert.equal(qs.projectName('C:\\work\\demo\\'), 'demo');
});

test('Git missing: verify the directory before permitting desktop and terminal launches', async (t) => {
  const get = localTools.get.bind(localTools);
  t.mock.method(localTools, 'get', (id, opts) => id === 'git' ? { path: null, problemText: 'Git unavailable' } : get(id, opts));
  const result = await inspectGitRepo(dir);
  assert.equal(result.code, 'git-unavailable');
  const folder = qs.projectFromInspect(dir, await inspectWorkspaceDirectory(dir));
  assert.equal(folder.kind, 'folder');
  assert.equal(qs.chatGate({ readiness: 'ready', surface: 'desktop' }, folder).ok, true);
  assert.equal(qs.terminalGate(null, folder).ok, true);
  for (const bad of [join(dir, 'gone'), join(dir, 'quick-start-model.mjs')]) {
    assert.equal(qs.projectFromInspect(bad, await inspectGitRepo(bad)).kind, 'inaccessible');
  }
});

// ---------------------------------------------------------------- Permission

test('permission line reports the stored choice clamped to the surface and never raises it', () => {
  const order = ['own', 'ask', 'accept-edits', 'auto', 'full-access'];
  const rank = (state) => (state.readOnly ? -1 : order.indexOf(state.permissionMode));
  const agents = [
    ...Object.keys(STATIC_POLICIES).map((id) => ({
      id, surface: 'desktop',
      launcher: { driverId: id, capabilities: { policies: STATIC_POLICIES[id], orchestration: ORCHESTRATORS.includes(id) } },
    })),
    { id: 'gemini', surface: 'terminal', launcher: null },
    { id: 'qwen', surface: 'terminal', launcher: null },
  ];
  for (const choice of order) {
    const settings = { defaultChoice: choice, withoutAutoChoice: 'ask', overrides: {}, customArgs: {} };
    for (const agent of agents) {
      const line = qs.permissionLine(agent, settings);
      assert.ok(line, `${agent.id} ${choice}`);
      if (!line.state) continue;
      if (choice !== 'own') assert.ok(rank(line.state) <= order.indexOf(choice), `${agent.id}: ${choice} → ${line.label} is not higher`);
      if (agent.launcher) {
        const expected = catalog.resolveLaunchPermission(agent.id, agent.launcher.capabilities, settings).permission;
        assert.deepEqual(line.state, expected, `${agent.id}: the guide shows what the launch will use`);
      }
    }
  }
  const codexAsk = qs.permissionLine(agents[0], { defaultChoice: 'ask', withoutAutoChoice: 'ask', overrides: {}, customArgs: {} });
  assert.equal(codexAsk.label, '逐项确认');
  assert.equal(qs.permissionLine({ id: 'codex', surface: null, launcher: null }, null), null);
});

test('terminal launch waits for a PTY, reuses its id, and cleans up after a tab failure', async () => {
  const source = readFileSync(new URL('../src/lib/launch-actions.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
  const windows = [], killed = [], calls = [];
  let result = { ok: false, error: 'shell missing' };
  const shellPty = { create: async input => { calls.push(input); return result; }, kill: async id => killed.push(id) };
  const stageWindowStore = { createWindow: async (_, opts) => windows.push(opts) };
  const exports = {};
  runInNewContext(outputText, {
    exports, crypto, window: { vibeMeet: { shellPty } },
    require: () => ({ stageWindowStore, launcherCatalog: { ready: async () => ({ defaultCwd: dir }) },
      terminalSessionStore: { getAppearance: () => ({}) } }),
  });
  await assert.rejects(exports.launchReadyTerminal(null), /shell missing/);
  result = { ok: true, exited: true, ptyId: 'ended' };
  await assert.rejects(exports.launchReadyTerminal(null), /已退出/);
  assert.equal(windows.length, 0);
  result = { ok: true, ptyId: 'live' };
  await exports.launchReadyTerminal(null);
  assert.equal(calls.at(-1).cwd, dir);
  assert.equal(windows[0].windowId, calls.at(-1).terminalId);
  assert.equal(windows[0].shellId, 'default');
  stageWindowStore.createWindow = async () => { throw Error('tab failed'); };
  await assert.rejects(exports.launchReadyTerminal({ id: 'kimi', label: 'Kimi' }, dir), /tab failed/);
  assert.equal(calls.at(-1).cliId, 'kimi');
  assert.deepEqual(killed, ['live']);
});

// ------------------------------------------------------------- Start guard

test('start guard: a second click while starting is ignored; a failure frees it for a retry', async () => {
  const guard = qs.createStartGuard();
  let release;
  let starts = 0;
  const first = guard.run('chat', () => { starts += 1; return new Promise((resolve) => { release = resolve; }); });
  assert.equal(guard.running, 'chat');
  assert.deepEqual(await guard.run('chat', async () => { starts += 1; }), { ran: false });
  assert.deepEqual(await guard.run('terminal', async () => { starts += 1; }), { ran: false }, 'another action waits too');
  release('ok');
  assert.deepEqual(await first, { ran: true, value: 'ok' });
  await assert.rejects(guard.run('chat', async () => { starts += 1; throw new Error('spawn failed'); }), /spawn failed/);
  assert.equal(guard.running, null);
  assert.deepEqual(await guard.run('chat', async () => { starts += 1; return 'retried'; }), { ran: true, value: 'retried' });
  assert.equal(starts, 3);
});

// ---------------------------------------------------------- Onboarding client

function bridge(initial, { failReport = false } = {}) {
  let changed = null;
  const calls = { get: 0, report: [] };
  return {
    calls,
    emit: (snapshot) => changed?.(snapshot),
    api: {
      get: async () => { calls.get += 1; await new Promise((resolve) => setTimeout(resolve, 5)); return { ok: true, ...initial }; },
      report: async (outcome) => {
        calls.report.push(outcome);
        if (failReport) throw new Error('ipc closed');
        return { ok: true, autoShow: false, status: outcome === 'dismissed' ? initial.status : outcome };
      },
      onChanged: (listener) => { changed = listener; return () => { changed = null; }; },
    },
  };
}

test('onboarding client: one host read, auto-show only from the host, a report closes it at once', async () => {
  const host = bridge({ autoShow: true, status: 'pending' });
  const client = onboarding.createOnboardingClient(() => host.api);
  const [a, b] = await Promise.all([client.load(), client.load()]);
  await client.load();
  assert.equal(host.calls.get, 1);
  assert.deepEqual(a.snapshot, { autoShow: true, status: 'pending' });
  assert.equal(a, b);
  await client.report('skipped');
  assert.deepEqual(client.getSnapshot().snapshot, { autoShow: false, status: 'skipped' });
  host.emit({ autoShow: false, status: 'completed' });
  assert.equal(client.getSnapshot().snapshot.status, 'completed');
  client.dispose();
});

test('onboarding client: dismissing keeps the stored state; a failed report still never reopens it; no bridge means no guide', async () => {
  const host = bridge({ autoShow: true, status: 'pending' }, { failReport: true });
  const client = onboarding.createOnboardingClient(() => host.api);
  await client.load();
  await client.report('dismissed');
  assert.deepEqual(client.getSnapshot().snapshot, { autoShow: false, status: 'pending' });
  assert.deepEqual(host.calls.report, ['dismissed']);
  client.dispose();

  const none = onboarding.createOnboardingClient(() => undefined);
  assert.deepEqual((await none.load()).snapshot, { autoShow: false, status: null });
  const broken = onboarding.createOnboardingClient(() => ({ ...host.api, get: async () => { throw new Error('no handler'); } }));
  assert.deepEqual((await broken.load()), { loaded: true, snapshot: { autoShow: false, status: null } });
});
