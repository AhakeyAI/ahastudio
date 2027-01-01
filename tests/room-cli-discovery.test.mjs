import assert from 'node:assert/strict';
import test from 'node:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { LocalToolsService } from '../dist-electron/local-tools/service.js';
import { ToolChecksService } from '../dist-electron/local-tools/cli-checks.js';
import { findCommand } from '../dist-electron/local-tools/resolver.js';
import { launchPlanFor } from '../dist-electron/local-tools/launch-plan.js';
import { projectFilter } from '../dist-electron/local-tools/engine-discovery.js';
import { runProbe } from '../dist-electron/local-tools/probe.js';
import { resolveRoomModel } from '../dist-electron/artifact-host/room-models.js';

function sandbox(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aha CLI ')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { HOME: root, PATH: '/usr/bin:/bin', LANG: 'C' };
  const configFile = join(root, 'local-tools.json');
  const roots = [];
  const start = async () => {
    const service = new LocalToolsService({ env: () => env, platform: 'darwin', systemLocations: false, probeNpmPrefix: false });
    service.configure({ configFile });
    await service.startEngineDiscovery(() => roots);
    return service;
  };
  return { root, env, roots, start, configFile, config: () => JSON.parse(readFileSync(configFile, 'utf8')) };
}
const posix = { skip: process.platform === 'win32' };
function program(dir, name, marker, version = 'echo "1.2.3"') {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, '#!/bin/sh\nif [ "$1" = --version ]; then ' + version + '; else echo "' + marker + '"; fi\n', { mode: 0o755 });
  return file;
}
function execute(service, name, env) {
  const launch = service.launchCommand(name);
  return execFileSync(launch.file, [...launch.args, 'local-test'], { env, encoding: 'utf8' }).trim();
}

test('R3 macOS search order, ChatGPT exact launcher and no broad bundle lookup', () => {
  const ctx = { env: { HOME: '/Users/isolated', PATH: '/usr/bin:/bin' }, platform: 'darwin' };
  const codex = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
  const bundle = file => file.startsWith('/Applications/');
  assert.deepEqual(findCommand('codex', ctx, bundle), { path: codex, foundBy: 'known-location' });
  assert.equal(findCommand('codex', { ...ctx, systemLocations: false }, bundle), null);
  assert.equal(findCommand('codex', { ...ctx, platform: 'linux' }, bundle), null);
  for (const name of ['claude', 'pi', 'opencode']) assert.equal(findCommand(name, ctx, bundle), null);
  assert.equal(findCommand('opencode', ctx, file => file === '/opt/homebrew/bin/opencode').path, '/opt/homebrew/bin/opencode');
});

test('R3 macOS four real executable fixtures in paths with spaces; sign-in is independent of install memory', posix, async t => {
  const { root, env, start, config } = sandbox(t);
  const brew = join(root, 'Homebrew prefix/bin');
  const npm = join(root, 'npm prefix');
  env.PATH = brew + ':' + env.PATH;
  env.NPM_CONFIG_PREFIX = npm;
  const files = {
    codex: program(join(root, 'bin'), 'codex', 'codex'),
    claude: program(join(root, '.local/bin'), 'claude', 'claude'),
    pi: program(join(npm, 'bin'), 'pi', 'pi'),
    opencode: program(brew, 'opencode', 'opencode'),
  };
  const service = await start();
  for (const [id, path] of Object.entries(files)) {
    assert.deepEqual(service.get(id).launch, { file: path, args: [] });
    assert.match(service.get(id).programId, /^[0-9a-f]{64}$/);
    assert.equal(execute(service, id, env), id);
    assert.deepEqual(config().automatic[id], { path, foundBy: 'path' });
    t.diagnostic(id + ' --version=1.2.3, invoked ' + path.replace(root, '<home with spaces>'));
  }
  assert.deepEqual(config().chosen, {});
});

test('R3 memory is revalidated even when PATH changes, skips project aliases, replaces broken versions, and clears after removal', posix, async t => {
  const { root, env, roots, start, config } = sandbox(t);
  const a = program(join(root, 'A bin'), 'codex', 'A');
  const b = program(join(root, 'B bin'), 'codex', 'B');
  const project = join(root, 'non-git project');
  roots.push(project);
  const bad = program(join(project, 'bin'), 'codex', 'project', 'exit 9');
  const alias = join(root, 'linked bin');
  symlinkSync(join(project, 'bin'), alias);
  const gitRoot = join(root, 'unregistered checkout');
  mkdirSync(join(gitRoot, '.git'), { recursive: true });
  const marker = join(root, 'must-not-run');
  const tripwire = 'echo x > "' + marker + '"; echo 9.9.9';
  program(join(gitRoot, 'bin'), 'codex', 'checkout', tripwire);
  program(join(project, 'bin'), 'codex', 'project', tripwire);
  env.PATH = ['.', 'relative/bin', alias, join(project, 'bin'), join(gitRoot, 'bin'), join(root, 'A bin')].join(':');
  const first = await start();
  assert.equal(first.get('codex').path, a);
  env.PATH = env.PATH.replace('A bin', 'B bin');
  const second = await start();
  assert.equal(execute(second, 'codex', env), 'A');
  writeFileSync(a, '#!/bin/sh\necho 1.0.0; exit 1\n');
  assert.equal(second.get('codex').launch, null, 'a changed file is not used before it is checked again');
  await second.refresh(['codex']);
  assert.equal(execute(second, 'codex', env), 'B');
  assert.equal(config().automatic.codex.path, b);
  chmodSync(b, 0o644);
  await second.refresh(['codex']);
  assert.equal(second.get('codex').problem, 'program-invalid');
  assert.throws(() => second.launchCommand('codex'));
  rmSync(b);
  await second.refresh(['codex']);
  assert.equal(second.get('codex').problem, 'not-found');
  assert.equal(config().automatic, undefined);
  assert.throws(() => readFileSync(marker), { code: 'ENOENT' });
  assert.equal(projectFilter('darwin', roots, root)(bad), false);
});

test('R3 manual path survives restart, invalidation and a delayed answer, with no automatic substitution', posix, async t => {
  const { root, env, start, config } = sandbox(t);
  const a = program(join(root, 'bin'), 'codex', 'A');
  const b = program(join(root, 'custom'), 'B CLI', 'B');
  const first = await start();
  await first.choose('codex', b);
  const service = await start();
  assert.equal(execute(service, 'codex', env), 'B');
  const calls = [];
  const checks = new ToolChecksService({ tools: service, env: () => env, home: () => root,
    run: cmd => new Promise(resolve => { calls.push({ cmd, resolve }); }) });
  t.after(() => checks.dispose());
  checks.request(['codex'], ['version', 'auth']);
  assert.deepEqual(calls[0].cmd, { file: b, args: ['login', 'status'] });
  renameSync(b, b + '.gone');
  await service.refresh(['codex']);
  assert.equal(service.get('codex').problem, 'chosen-missing');
  assert.equal(config().chosen.codex, b);
  assert.throws(() => service.launchCommand('codex'), /重新选择/);
  program(join(root, 'custom'), 'B CLI', 'B', 'echo invalid');
  await service.refresh(['codex']);
  assert.equal(service.get('codex').problem, 'program-invalid');
  assert.equal(config().chosen.codex, b);
  assert.throws(() => service.launchCommand('codex'));
  await service.reset('codex');
  checks.request(['codex'], ['version', 'auth']);
  assert.equal(calls.at(-1).cmd.file, a);
  const result = (stdout, exitCode) => ({ stdout, stderr: '', exitCode, durationMs: 1 });
  calls.at(-1).resolve(result('Not logged in', 1));
  calls[0].resolve(result('Logged in using ChatGPT', 0));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(checks.snapshot(['codex'])[0].auth.finding.state, 'signed-out');
  assert.deepEqual(config(), { version: 1, chosen: {}, automatic: { codex: { path: a, foundBy: 'path' } } });
  assert.equal(execute(service, 'codex', env), 'A');
});

test('R3 a broken explicit choice does not silently change provider; changing binaries invalidates warm reuse', () => {
  const blocked = resolveRoomModel(undefined, false, { installed: ['claude'], preferred: 'codex', unavailableChoices: ['codex'] });
  assert.equal(blocked.provider, 'codex');
  assert.ok(blocked.error);
  const identity = key => resolveRoomModel(undefined, false, { installed: ['pi'], programId: () => key }).programId;
  assert.notEqual(identity('program-a'), identity('program-b'));
});

test('R3 background scan ignores project bins and aliases, discards late versions and respects a missing selection', posix, async t => {
  const { root, env, roots, start } = sandbox(t);
  const project = join(root, 'non-git project');
  roots.push(project);
  const bin = join(project, 'bin');
  program(bin, 'kimi', 'project');
  program(bin, 'qodercli', 'project');
  const link = join(root, 'linked bin');
  symlinkSync(bin, link);
  const safe = join(root, 'safe bin');
  env.PATH = [bin, link, safe].join(':');
  const service = await start();
  const calls = [];
  const checks = new ToolChecksService({ tools: service, env: () => env, home: () => root,
    run: cmd => new Promise(resolve => calls.push({ cmd, resolve })) });
  t.after(() => checks.dispose());
  checks.request(['kimi', 'qoder'], ['version']);
  assert.equal(calls.length, 0);
  const auto = program(safe, 'kimi', 'auto');
  await service.scanClis();
  await service.refresh(['kimi', 'qoder']);
  assert.equal(service.get('qoder').problem, 'not-found');
  assert.deepEqual(calls.map(c => c.cmd), [{ file: auto, args: ['--version'] }]);
  const manual = program(join(root, 'outside'), 'manual choice', 'manual');
  await service.choose('kimi', manual);
  assert.equal(calls[1].cmd.file, manual);
  const answer = stdout => ({ stdout, stderr: '', exitCode: 0, durationMs: 1 });
  calls[1].resolve(answer('6.0.0'));
  calls[0].resolve(answer('5.0.0'));
  await new Promise(resolve => setImmediate(resolve));
  await service.scanClis();
  const [current] = checks.snapshot(['kimi']);
  assert.equal(current.version.version, '6.0.0');
  assert.equal(current.programId, service.get('kimi').programId);
  rmSync(manual);
  await service.scanClis();
  assert.equal(service.get('kimi').problem, 'chosen-missing');
  assert.equal(service.get('kimi').chosenPath, manual);
  assert.equal(checks.snapshot(['kimi'])[0].version.version, null);
  assert.equal(calls.length, 2);
  await service.reset('kimi');
  assert.equal(calls[2].cmd.file, auto);
  calls[2].resolve(answer('5.0.0'));
});

test('R3 full scans retry failed versions once, sharing in-flight checks and retaining valid versions', posix, async t => {
  const { root, env, start } = sandbox(t);
  const ids = ['qoder', 'kimi', 'qwen', 'antigravity', 'grok', 'gemini'];
  const files = ids.map(id => program(join(root, 'bin'), id === 'antigravity' ? 'agy' : id, id));
  const service = await start();
  const calls = [];
  let release;
  const repaired = new Promise(resolve => { release = resolve; });
  const checks = new ToolChecksService({ tools: service, env: () => env, home: () => root,
    run: async cmd => {
      calls.push(cmd);
      if (calls.length <= files.length * 2) return { stdout: '', stderr: '', exitCode: 7, durationMs: 1 };
      await repaired;
      return { stdout: '8.8.8', stderr: '', exitCode: 0, durationMs: 1 };
    } });
  t.after(() => checks.dispose());
  const settle = async count => {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(checks.busy(), false);
    assert.equal(calls.length, count * ids.length);
    for (const file of files) assert.equal(calls.filter(cmd => cmd.file === file).length, count);
    for (const cmd of calls) assert.deepEqual(cmd.args, ['--version']);
  };
  checks.request(ids, ['version', 'auth']);
  await settle(1);
  await service.scanClis('npm-prefix');
  await settle(1);
  await service.scanClis();
  await settle(2);
  assert.ok(checks.snapshot(ids).every(c => c.version.issue === 'failed'));
  await service.scanClis();
  assert.ok(checks.snapshot(ids).every(c => c.version.phase === 'checking'));
  await service.scanClis();
  release();
  await settle(3);
  assert.ok(checks.snapshot(ids).every(c => c.version.version === '8.8.8'));
  await service.scanClis();
  checks.request(ids, ['version']);
  await settle(3);
});

test('R3 a program that replaces itself on every version check gets only one replacement probe', posix, async t => {
  const { root, start } = sandbox(t);
  const log = join(root, 'calls');
  program(join(root, 'bin'), 'claude', 'changed',
    'echo version >> "' + log + '"; /bin/cp "$0" "$0.next" && /bin/mv "$0.next" "$0"; echo 1.2.3');
  const service = await start();
  assert.equal(service.get('claude').problem, 'program-invalid');
  assert.equal(service.get('claude').launch, null);
  assert.equal(readFileSync(log, 'utf8'), 'version\nversion\n');
});

test('R3 Windows simulation: PATH, user bin, npm JS and native shims and Program Files; no Windows execution claimed', async t => {
  const { root } = sandbox(t);
  const user = 'C:\\Users\\Test User';
  const appData = user + '\\AppData\\Roaming';
  const programFiles = 'D:\\Program Files';
  const env = { Path: '"C:\\Tools Path";.\\bin', Pathext: '.CMD;.EXE', UserProfile: user, AppData: appData, ProgramFiles: programFiles };
  const ctx = { platform: 'win32', env };
  const node = programFiles + '\\nodejs\\node.exe';
  assert.deepEqual(findCommand('node', ctx, file => file === node), { path: node, foundBy: 'known-location' });
  const cases = [
    ['codex', 'C:\\Tools Path\\codex.exe'],
    ['claude', user + '\\.local\\bin\\claude.exe'],
    ['pi', appData + '\\npm\\pi.cmd', 'node_modules\\pi-coding-agent\\cli.js'],
    ['opencode', programFiles + '\\opencode\\bin\\opencode.exe'],
    ['claude', appData + '\\npm\\claude.cmd', 'node_modules\\claude-code\\bin\\claude.exe'],
    ['kimi', appData + '\\npm\\kimi.cmd', 'node_modules\\kimi\\cli.js'],
    ...['qoder', 'qwen', 'agy', 'grok', 'gemini'].map(name => [name, 'C:\\Tools Path\\' + name + '.exe']),
  ];
  const allowed = projectFilter('win32', ['C:\\Workspace'], user);
  assert.equal(allowed('C:\\WORKSPACE\\tools\\codex.exe'), false);
  assert.equal(allowed('C:\\Workspace Two\\codex.exe'), true);
  for (const [id, path, entry] of cases) {
    const found = findCommand(id, ctx, file => file === path);
    assert.equal(found.path, path);
    const target = entry ? win32.join(win32.dirname(path), entry) : path;
    const plan = launchPlanFor(found.path, node, {
      read: () => '@echo off\r\n"%~dp0' + entry + '" %*\r\n', exists: file => file === target,
    });
    assert.equal(plan.ok, true);
    const script = entry?.endsWith('.js');
    const file = script ? node : target;
    const args = script ? [target, '--version'] : ['--version'];
    const result = await runProbe({ file: plan.plan.file, args: [...plan.plan.args, '--version'] }, {
      cwd: root, env: {}, timeoutMs: 3000, platform: 'win32',
      spawnImpl: (program, actual, options) => {
        assert.equal(program, file);
        assert.deepEqual(actual, args);
        assert.equal(options.shell, false);
        return spawn(process.execPath, ['-e', 'console.log("1.2.3")'], options);
      },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout.trim(), '1.2.3');
    t.diagnostic('simulated ' + found.foundBy + ' ' + found.path + ' => ' + JSON.stringify([file, ...args]));
  }
});

test('R3 scheduled and shared checks publish progress even when the result is another miss', posix, async t => {
  const { start } = sandbox(t);
  const service = await start();
  const states = [];
  const state = () => service.get('codex').problem;
  t.after(service.onChange(tools => {
    const problem = tools.find(tool => tool.id === 'codex').problem;
    if (states.at(-1) !== problem) states.push(problem);
  }));
  assert.equal(state(), 'not-found');
  service.scheduleCliScan();
  assert.equal(state(), 'checking', 'a read before the queued scan begins must not publish the old miss');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state(), 'not-found');
  const refresh = service.refresh(['codex']);
  assert.equal(service.refresh(['codex']), refresh);
  assert.equal(state(), 'checking');
  await refresh;
  assert.deepEqual(states, ['checking', 'not-found', 'checking', 'not-found']);
});
