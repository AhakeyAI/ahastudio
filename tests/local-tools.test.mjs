// Local program discovery (electron/local-tools): PATH order and launcher extensions, npm shim launch
// plans, the person's chosen program (never replaced by a PATH hit, never silently dropped), the
// lookup cache, background refresh, change events, what each CLI can be used for, and the IPC.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BrowserWindow, dialog, ipcMain, webContents } from 'electron';
import { findCommand, searchDirs } from '../dist-electron/local-tools/resolver.js';
import { launchPlanFor } from '../dist-electron/local-tools/launch-plan.js';
import { gitBinary, gitCapabilities, runGitCommand } from '../dist-electron/git/git-exec.js';
import { workerGitEnvironment } from '../dist-electron/git/worker-git.js';
import { resolveMcpLaunchArgs } from '../dist-electron/local-cli.js';
import { WorkspaceFileSearch } from '../dist-electron/agent-drivers/workspace-file-search.js';
import { createSwarmDriverLauncher } from '../dist-electron/swarm/swarm-drivers.js';
import { createWorkstreamDriverLauncher } from '../dist-electron/workstream/workstream-agent-runner.js';
import { LocalToolsService, localTools, requireMcpNode, toolUses } from '../dist-electron/local-tools/service.js';
import { registerLocalToolsIpc, summarizeLocalTools } from '../dist-electron/ipc/local-tools.js';

const isWin = process.platform === 'win32';
const delimiter = isWin ? ';' : ':';
const programName = (command) => (isWin ? `${command}.exe` : command);

async function program(dir, name, body = isWin ? '' : '#!/bin/sh\n', mode = 0o755) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  await writeFile(file, body, { mode });
  return file;
}

async function tempRoot(t, prefix) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

/** An environment that sees only `dirs` plus empty per-user folders under `root`. */
function isolatedEnv(root, dirs) {
  const home = join(root, 'home');
  return {
    PATH: dirs.join(delimiter),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    APPDATA: join(root, 'appdata'),
    LOCALAPPDATA: join(root, 'localappdata'),
    HOME: home,
    USERPROFILE: home,
  };
}

test('resolver: PATH order wins, launcher extensions follow PATHEXT, npm\'s extensionless script is skipped', { skip: !isWin }, async (t) => {
  const root = await tempRoot(t, 'aha-local-tools-');
  const first = join(root, '中文 目录 with space');
  const second = join(root, 'second');
  await program(first, 'codex', '#!/bin/sh\nexec node codex.js\n');
  const exe = await program(second, 'codex.exe');
  const cmd = await program(second, 'codex.cmd', '@echo off\r\n');
  const ctx = (pathext, dirs = [`"${first}"`, second]) => ({ env: { ...isolatedEnv(root, []), PATH: dirs.join(';'), PATHEXT: pathext }, platform: 'win32', systemLocations: false });

  assert.deepEqual(findCommand('codex', ctx('.COM;.EXE;.BAT;.CMD')), { path: exe, foundBy: 'path' });
  assert.deepEqual(findCommand('codex', ctx('.CMD;.EXE')), { path: cmd, foundBy: 'path' }, 'PATHEXT order decides inside one folder');
  assert.deepEqual(findCommand('codex', ctx('.JS;.PS1')), { path: exe, foundBy: 'path' }, 'non-launcher PATHEXT falls back to the four launchers');
  assert.equal(searchDirs(ctx('.EXE'))[0], first, 'quotes around a PATH entry are removed');

  const chinese = await program(first, 'codex.cmd', '@echo off\r\n');
  assert.deepEqual(findCommand('codex', ctx('.COM;.EXE;.BAT;.CMD')), { path: chinese, foundBy: 'path' }, 'earlier PATH folder wins, Chinese and spaces included');
  assert.equal(findCommand('../codex', ctx('.EXE')), null, 'only bare command names are searched');
  await program(second, 'notes.txt.exe');
  assert.equal(findCommand('missing-tool', ctx('.EXE')), null);
});

test('resolver: PATH order wins and files without execute permission are skipped', { skip: isWin }, async (t) => {
  const root = await tempRoot(t, 'aha-local-tools-');
  const first = join(root, 'first dir');
  const second = join(root, 'second');
  await program(first, 'codex', '#!/bin/sh\n', 0o644);
  const runnable = await program(second, 'codex');
  const ctx = { env: isolatedEnv(root, [first, second]), platform: process.platform, systemLocations: false };
  assert.deepEqual(findCommand('codex', ctx), { path: runnable, foundBy: 'path' });
  const earlier = await program(join(root, 'earlier'), 'codex');
  assert.deepEqual(findCommand('codex', { ...ctx, env: isolatedEnv(root, [join(root, 'earlier'), second]) }), { path: earlier, foundBy: 'path' });
});

test('launch plan: npm shims run their JS entry through node, or their packaged exe; others start as themselves', () => {
  const codexShim = 'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  const claudeShim = 'CALL :find_dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n';
  const entry = 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js';
  const claudeExe = 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
  const all = () => true;

  assert.deepEqual(launchPlanFor('C:\\npm\\codex.cmd', 'C:\\node\\node.exe', { read: () => codexShim, exists: all }),
    { ok: true, plan: { kind: 'node-script', file: 'C:\\node\\node.exe', args: [entry], entry } });
  assert.deepEqual(launchPlanFor('C:\\npm\\codex.cmd', null, { read: () => codexShim, exists: all }), { ok: false, problem: 'node-missing' });
  assert.deepEqual(launchPlanFor('C:\\npm\\claude.cmd', null, { read: () => claudeShim, exists: all }),
    { ok: true, plan: { kind: 'native', file: claudeExe, args: [] } }, 'a packaged exe needs no node');
  assert.deepEqual(launchPlanFor('C:\\npm\\codex.cmd', 'node', { read: () => codexShim, exists: () => false }), { ok: false, problem: 'launcher-unsupported' },
    'a shim whose entry is gone cannot be started without a shell');
  assert.deepEqual(launchPlanFor('C:\\npm\\odd.bat', 'node', { read: () => 'echo hi', exists: all }), { ok: false, problem: 'launcher-unsupported' });
  const known = 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js';
  assert.deepEqual(launchPlanFor('C:\\npm\\codex.cmd', 'node', { read: () => '@echo off', exists: (p) => p === known, npmEntry: '@openai/codex/bin/codex.js' }),
    { ok: true, plan: { kind: 'node-script', file: 'node', args: [known], entry: known } }, 'an unreadable shim falls back to the package\'s known entry');
  assert.deepEqual(launchPlanFor('C:\\tools\\agy.exe', null), { ok: true, plan: { kind: 'native', file: 'C:\\tools\\agy.exe', args: [] } });
});

test('service: a chosen program wins, survives a restart, and a missing one is reported instead of falling back', async (t) => {
  const root = await tempRoot(t, 'aha-local-tools-');
  const autoDir = join(root, 'auto');
  const auto = await program(autoDir, programName('codex'));
  const chosen = await program(join(root, '我的 程序'), programName('my-codex'));
  const configFile = join(root, 'runtime', 'local-tools.json');
  const env = isolatedEnv(root, [autoDir]);
  const service = new LocalToolsService({ env: () => env, probeNpmPrefix: false, systemLocations: false });
  service.configure({ configFile });

  const before = service.get('codex');
  assert.deepEqual([before.path, before.source, before.foundBy, before.problem], [auto, 'auto', 'path', null]);

  const events = [];
  service.onChange((tools) => events.push(tools.find((tool) => tool.id === 'codex')));
  const picked = await service.choose('codex', chosen);
  assert.deepEqual([picked.path, picked.source, picked.chosenPath, picked.foundBy], [chosen, 'chosen', chosen, 'chosen']);
  assert.equal(service.resolveCommand('codex'), chosen, 'every caller resolves the chosen program');
  assert.equal(service.launchCommand('codex').file, chosen);
  assert.equal(events.length, 1);
  assert.equal(events[0].path, chosen);
  assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')), { version: 1, chosen: { codex: chosen } });

  const restarted = new LocalToolsService({ env: () => env, probeNpmPrefix: false, systemLocations: false });
  restarted.configure({ configFile });
  assert.equal(restarted.get('codex').path, chosen, 'the choice survives a restart');

  await rm(chosen);
  const missing = restarted.get('codex', { fresh: true });
  assert.deepEqual([missing.path, missing.source, missing.problem, missing.launch], [null, 'chosen', 'chosen-missing', null]);
  assert.match(missing.problemText, /已不存在/);
  assert.ok(missing.problemText.includes(chosen));
  assert.equal(restarted.resolveCommand('codex'), null, 'a same-named program on PATH never replaces the choice');
  assert.throws(() => restarted.launchCommand('codex'), /已不存在/);

  await assert.rejects(restarted.choose('codex', 'relative\\codex.exe'), /请选择可以直接运行的程序/);
  const notProgram = await program(root, isWin ? 'readme.txt' : 'readme', 'hi', 0o644);
  await assert.rejects(restarted.choose('codex', notProgram), /请选择可以直接运行的程序/);

  const reset = await restarted.reset('codex');
  assert.deepEqual([reset.path, reset.source, reset.chosenPath, reset.problem], [auto, 'auto', null, null]);
  assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')), { version: 1, chosen: {} });
});

test('missing chosen Git rejects commands, capabilities and worker setup even with Git on PATH', async (t) => {
  const root = await tempRoot(t, 'aha-local-git-');
  localTools.configure({ configFile: join(root, 'tools.json') });
  t.after(() => localTools.configure({ configFile: null }));
  const opts = { cwd: root, readOnly: true };
  assert.match((await runGitCommand(['--version'], opts)).stdout, /git version/);
  const chosen = await program(root, programName('chosen-git'));
  await localTools.choose('git', chosen);
  assert.equal(gitBinary(), chosen);
  await rm(chosen);
  const missing = (error) => error.message.includes(chosen) && error.message.includes('已不存在');
  await assert.rejects(runGitCommand(['--version'], opts), missing);
  await assert.rejects(gitCapabilities(root), missing);
  assert.throws(() => workerGitEnvironment(root, root), missing);
  await assert.rejects(new WorkspaceFileSearch().search(root, ''), missing);
  await localTools.reset('git');
  assert.match((await runGitCommand(['--version'], opts)).stdout, /git version/);
});

test('MCP launch requires the selected Node on every launch, until explicitly reset', async (t) => {
  const root = await tempRoot(t, 'aha-local-node-');
  localTools.configure({ configFile: join(root, 'tools.json') });
  t.after(() => localTools.configure({ configFile: null }));
  const automatic = localTools.nodePath();
  assert.ok(automatic);
  const chosen = await program(root, programName('chosen-node'));
  const opts = { mcpServerPath: join(root, 'proxy.cjs'), nodePath: requireMcpNode, userDataDir: root };
  const launchers = [createWorkstreamDriverLauncher(opts), createSwarmDriverLauncher(opts)];
  await localTools.choose('node', chosen);
  const args = () => resolveMcpLaunchArgs('codex', { mcpServerPath: join(root, 'proxy.cjs') });
  assert.ok(args().includes('mcp_servers.aha.command=' + JSON.stringify(chosen)));
  assert.ok(!args().some(arg => arg.includes('AHA_ORCHESTRATION_URL')));
  await rm(chosen);
  assert.throws(args, (error) => error.message.includes(chosen));
  // Never launch the machine's real CLI, even if the runtime guard regresses.
  const stub = await program(root, programName('claude'));
  await localTools.choose('claude', stub);
  await rm(stub);
  const spec = { cliId: 'claude', cwd: root, credentials: { url: 'http://127.0.0.1:1', token: 'test' }, requiredTool: null, approvedTools: [] };
  for (const launch of launchers) assert.throws(() => launch(spec), error => error.message.includes(chosen));
  await localTools.reset('node');
  assert.ok(args().includes('mcp_servers.aha.command=' + JSON.stringify(automatic)));
});

for (const action of ['choose', 'reset']) {
  test('failed ' + action + ' never changes the active program or leaks into later writes', async (t) => {
    const root = await tempRoot(t, 'aha-local-write-');
    const configFile = join(root, 'tools.json');
    const first = await program(root, programName('first'));
    const second = await program(root, programName('second'));
    const service = new LocalToolsService({ env: () => isolatedEnv(root, [root]), probeNpmPrefix: false, systemLocations: false });
    service.configure({ configFile });
    await service.choose('claude', first);
    const events = [];
    service.onChange(tools => events.push(tools.find(tool => tool.id === 'claude').path));

    // A directory at the destination makes the atomic rename fail, even as an admin.
    await rename(configFile, configFile + '.bak');
    await mkdir(configFile);
    const pending = action === 'choose' ? service.choose('claude', second) : service.reset('claude');
    const during = service.get('claude').path;
    await assert.rejects(pending);
    assert.equal(service.launchCommand('claude').file, first);
    assert.equal(during, first);
    assert.deepEqual(events, []);

    await rm(configFile, { recursive: true });
    await rename(configFile + '.bak', configFile);
    await Promise.all([service.choose('pi', second), service.choose('codex', first)]);
    assert.deepEqual(JSON.parse(await readFile(configFile, 'utf8')).chosen, { claude: first, pi: second, codex: first });
    assert.deepEqual(events, [first, first]);
  });
}

test('service: unreadable or foreign config is ignored rather than trusted', async (t) => {
  const root = await tempRoot(t, 'aha-local-tools-');
  const configFile = join(root, 'local-tools.json');
  const service = new LocalToolsService({ env: () => isolatedEnv(root, []), probeNpmPrefix: false, systemLocations: false });
  await writeFile(configFile, '{not json');
  service.configure({ configFile });
  assert.equal(service.get('codex').source, 'auto');
  await writeFile(configFile, JSON.stringify({ version: 1, chosen: { codex: 'relative/codex', evil: '/bin/sh' } }));
  service.configure({ configFile });
  assert.equal(service.get('codex').source, 'auto', 'relative paths and unknown ids are dropped');
  await writeFile(configFile, JSON.stringify({ version: 2, chosen: { codex: join(root, 'codex.exe') } }));
  service.configure({ configFile });
  assert.equal(service.get('codex').source, 'auto', 'a newer format is not guessed at');
});

test('service: found programs are rechecked on every read; missing ones after 30 s, at once when fresh or PATH changes', async (t) => {
  const root = await tempRoot(t, 'aha-local-tools-');
  const dir = join(root, 'bin');
  await mkdir(dir, { recursive: true });
  let now = 1_000;
  const env = isolatedEnv(root, [dir]);
  const service = new LocalToolsService({ env: () => env, now: () => now, probeNpmPrefix: false, systemLocations: false });

  assert.equal(service.get('codex').problem, 'not-found');
  assert.match(service.get('codex').problemText, /没有找到 Codex/);
  const file = await program(dir, programName('codex'));
  assert.equal(service.get('codex').path, null, 'a recent "missing" answer is reused');
  assert.equal(service.get('codex', { fresh: true }).path, file, 'fresh looks again');
  await rm(file);
  assert.equal(service.get('codex').path, null, 'a found program that disappeared is noticed on the next read');
  await program(dir, programName('codex'));
  assert.equal(service.get('codex').path, null);
  now += 30_001;
  assert.equal(service.get('codex').path, file, 'missing programs are looked for again after 30 s');

  const other = join(root, 'other');
  const moved = await program(other, programName('codex'));
  env.PATH = [other, dir].join(delimiter);
  assert.equal(service.get('codex').path, moved, 'a PATH change invalidates the cache');
});

test('service: refresh shares concurrent identical runs, notices new installs and emits only on change', async (t) => {
  const root = await tempRoot(t, 'aha-local-tools-');
  const dir = join(root, 'bin');
  await mkdir(dir, { recursive: true });
  const service = new LocalToolsService({ env: () => isolatedEnv(root, [dir]), probeNpmPrefix: false, systemLocations: false });
  let events = 0;
  service.onChange(() => { events += 1; });

  assert.equal(service.get('codex').path, null);
  await service.refresh();
  const baseline = events;
  const file = await program(dir, programName('codex'));
  const a = service.refresh(['codex']);
  const b = service.refresh(['codex']);
  const c = service.refresh(['claude', 'codex']);
  assert.equal(a, b, 'identical concurrent refreshes share one run');
  assert.notEqual(a, c);
  const [tools] = await Promise.all([a, c]);
  assert.equal(tools.find((tool) => tool.id === 'codex').path, file);
  assert.equal(events, baseline + 1, 'one change, one event');
  await service.refresh(['codex']);
  assert.equal(events, baseline + 1, 'an unchanged rescan stays quiet');
  assert.notEqual(service.refresh(['codex']), a, 'a finished run is not reused');
});

test('service: a cached shim launch plan is dropped when its entry disappears or the shim changes', { skip: !isWin }, async (t) => {
  const root = await tempRoot(t, 'aha-local-tools-');
  const npm = join(root, 'npm');
  const nodeDir = join(root, 'node');
  await program(nodeDir, 'node.exe');
  const shim = await program(npm, 'pi.cmd', '"%dp0%\\node_modules\\pi\\cli.js" %*\r\n');
  const entry = await program(join(npm, 'node_modules', 'pi'), 'cli.js', '');
  const service = new LocalToolsService({ env: () => isolatedEnv(root, [npm, nodeDir]), probeNpmPrefix: false, systemLocations: false });
  assert.deepEqual(service.get('pi').launch, { file: join(nodeDir, 'node.exe'), args: [entry] });
  assert.deepEqual(service.list().find((tool) => tool.id === 'pi').launch, { file: join(nodeDir, 'node.exe'), args: [entry] });
  await rm(entry);
  const gone = service.get('pi');
  assert.deepEqual([gone.path, gone.launch, gone.problem], [shim, null, 'launcher-unsupported']);
  const other = await program(join(npm, 'node_modules', 'pi2'), 'main.js', '');
  await writeFile(shim, '"%dp0%\\node_modules\\pi2\\main.js" %*\r\n');
  assert.deepEqual(service.get('pi').launch.args, [other], 'an edited shim is read again');
});
test('uses: each surface says why it cannot be used', () => {
  const base = {
    id: 'codex', kind: 'cli', label: 'Codex', command: 'codex', source: 'auto', chosenPath: null, foundBy: 'path', checkedAt: 0,
  };
  const ok = { ...base, path: 'C:\\npm\\codex.cmd', launch: { file: 'node', args: ['codex.js'] }, problem: null, problemText: null };
  const node = { ...base, id: 'node', kind: 'runtime', path: 'C:\\node\\node.exe', launch: { file: 'C:\\node\\node.exe', args: [] }, problem: null, problemText: null };
  const noNode = { ...node, path: null, launch: null, problem: 'not-found', problemText: 'x' };
  const ctx = { hasDriver: true, canOrchestrate: true, node, controlPlaneReady: true };

  const all = toolUses(ok, ctx);
  assert.deepEqual([all.terminal.ok, all.desktop.ok, all.orchestration.ok], [true, true, true]);

  const noDriver = toolUses({ ...ok, label: 'Kimi' }, { ...ctx, hasDriver: false, canOrchestrate: false });
  assert.equal(noDriver.terminal.ok, true);
  assert.match(noDriver.desktop.reason, /Kimi 暂不支持桌面会话/);
  assert.match(noDriver.orchestration.reason, /不能担任协调者/);

  assert.match(toolUses(ok, { ...ctx, node: noNode }).orchestration.reason, /需要 Node\.js/);
  assert.match(toolUses(ok, { ...ctx, controlPlaneReady: false }).orchestration.reason, /协作服务没有启动/);

  const missing = { ...ok, path: null, launch: null, problem: 'not-found', problemText: '没有找到 Codex。' };
  const gone = toolUses(missing, ctx);
  assert.deepEqual([gone.terminal.reason, gone.desktop.reason, gone.orchestration.reason], ['没有找到 Codex。', '没有找到 Codex。', '没有找到 Codex。']);

  const shimOnly = { ...ok, launch: null, problem: 'node-missing', problemText: 'Codex 需要 Node.js' };
  const shim = toolUses(shimOnly, ctx);
  assert.equal(shim.terminal.ok, true, 'the terminal runs the shim itself');
  assert.equal(shim.desktop.reason, 'Codex 需要 Node.js');
});

test('ipc: only the person\'s windows may list, choose or reset; the dialog picks the path, never the renderer', async (t) => {
  const root = await tempRoot(t, 'aha-local-tools-ipc-');
  const autoDir = join(root, 'auto');
  const auto = await program(autoDir, programName('codex'));
  const nodeFile = await program(join(root, 'node'), programName('node'));
  const chosen = await program(join(root, 'picked'), programName('codex'));
  const configFile = join(root, 'local-tools.json');
  const service = new LocalToolsService({ env: () => isolatedEnv(root, [autoDir, join(root, 'node')]), probeNpmPrefix: false, systemLocations: false });
  service.configure({ configFile });

  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, fn) => handlers.set(channel, fn));
  const sent = [];
  const contents = (id) => ({ id, isDestroyed: () => false, send: (channel, payload) => sent.push({ id, channel, payload }) });
  t.mock.method(webContents, 'getAllWebContents', () => [contents(7), contents(9)]);
  let pick = { canceled: true, filePaths: [] };
  const dialogs = [];
  const restore = { show: dialog.showOpenDialog, from: BrowserWindow.fromWebContents };
  dialog.showOpenDialog = async (...args) => { dialogs.push(args.at(-1)); return pick; };
  BrowserWindow.fromWebContents = () => null;
  t.after(() => { dialog.showOpenDialog = restore.show; BrowserWindow.fromWebContents = restore.from; });

  let ready = false;
  const ipc = registerLocalToolsIpc({
    isPersonSender: (id) => id === 7,
    drivers: () => [{ id: 'codex', capabilities: { orchestration: true } }, { id: 'pi', capabilities: { orchestration: false } }],
    controlPlaneReady: () => ready,
    service,
  });
  t.after(() => ipc.dispose());
  const call = (name, payload, sender = 7) => handlers.get(`local-tools:${name}`)({ sender: { id: sender } }, payload);

  assert.equal((await call('list', {}, 9)).ok, false, 'other windows are refused');
  const listed = await call('list', {});
  assert.equal(listed.ok, true);
  const codex = listed.tools.find((tool) => tool.id === 'codex');
  assert.equal(codex.path, auto);
  assert.equal(codex.uses.desktop.ok, true);
  assert.match(codex.uses.orchestration.reason, /协作服务没有启动/);
  assert.equal(listed.tools.find((tool) => tool.id === 'node').path, nodeFile);
  assert.equal(listed.tools.find((tool) => tool.id === 'node').uses, null, 'runtimes have no uses');
  ready = true;
  assert.equal((await call('refresh', { ids: ['codex'] })).tools.find((tool) => tool.id === 'codex').uses.orchestration.ok, true);
  assert.equal((await call('refresh', { ids: ['bash'] })).ok, false);

  assert.equal((await call('choose', { id: 'codex', path: chosen })).ok, false, 'the renderer cannot send a path');
  assert.equal((await call('choose', { id: 'nope' })).ok, false);
  const canceled = await call('choose', { id: 'codex' });
  assert.deepEqual([canceled.ok, canceled.canceled], [true, true]);
  assert.equal(service.get('codex').source, 'auto');
  assert.equal(dialogs.at(-1).defaultPath, autoDir, 'the dialog opens where the current program is');
  if (isWin) assert.deepEqual(dialogs.at(-1).filters[0].extensions, ['exe', 'cmd', 'bat', 'com']);

  sent.length = 0;
  pick = { canceled: false, filePaths: [chosen] };
  const picked = await call('choose', { id: 'codex' });
  assert.equal(picked.ok, true);
  assert.equal(picked.tools.find((tool) => tool.id === 'codex').source, 'chosen');
  assert.equal(picked.tools.find((tool) => tool.id === 'codex').path, chosen);
  assert.deepEqual(sent.map((m) => [m.id, m.channel]), [[7, 'local-tools:changed']], 'only person windows hear about it');
  assert.ok(sent[0].payload.find((tool) => tool.id === 'codex').uses, 'broadcasts carry uses');

  pick = { canceled: false, filePaths: [join(root, 'readme.txt')] };
  const bad = await call('choose', { id: 'codex' });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /请选择可以直接运行的程序/);
  assert.equal(service.get('codex').path, chosen, 'a refused pick keeps the old choice');

  const reset = await call('reset', { id: 'codex' });
  assert.equal(reset.tools.find((tool) => tool.id === 'codex').path, auto);
  assert.equal(service.get('codex').source, 'auto');
});

test('summaries: CLIs without a desktop driver are terminal-only', () => {
  const service = new LocalToolsService({ env: () => ({ PATH: '' }), probeNpmPrefix: false, systemLocations: false });
  const tools = summarizeLocalTools(service.list(), { drivers: () => [], controlPlaneReady: () => true });
  const kimi = tools.find((tool) => tool.id === 'kimi');
  assert.equal(kimi.uses.desktop.ok, false);
  assert.equal(tools.find((tool) => tool.id === 'git').uses, null);
});

test('resolver: systemLocations: false skips hardcoded host paths while keeping PATH and HOME locations', () => {
  const macEnv = { PATH: '/tmp/custom-bin', HOME: '/tmp/home' };
  assert.ok(searchDirs({ env: macEnv, platform: 'darwin' }).includes('/opt/homebrew/bin'));
  assert.ok(!searchDirs({ env: macEnv, platform: 'darwin', systemLocations: false }).includes('/opt/homebrew/bin'));
  assert.ok(!searchDirs({ env: macEnv, platform: 'darwin', systemLocations: false }).includes('/usr/local/bin'));
  assert.ok(searchDirs({ env: macEnv, platform: 'darwin', systemLocations: false }).includes('/tmp/home/.local/bin'));
  const hitOnHost = (file) => file === '/opt/homebrew/bin/git' || file === 'C:\\Program Files\\git\\git.exe';
  assert.equal(findCommand('git', { env: macEnv, platform: 'darwin' }, hitOnHost)?.path, '/opt/homebrew/bin/git');
  assert.equal(findCommand('git', { env: macEnv, platform: 'darwin', systemLocations: false }, hitOnHost), null);
  const winEnv = { PATH: 'C:\\custom', HOME: 'C:\\home', APPDATA: 'C:\\appdata', LOCALAPPDATA: 'C:\\local' };
  assert.equal(findCommand('git', { env: winEnv, platform: 'win32' }, hitOnHost)?.path, 'C:\\Program Files\\git\\git.exe');
  assert.equal(findCommand('git', { env: winEnv, platform: 'win32', systemLocations: false }, hitOnHost), null);
});
