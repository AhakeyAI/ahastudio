import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { RoomCatalog, inCatalogDirectory } from '../dist-electron/artifact-host/room-catalog.js';
import { catalogChild, openCodeModels } from '../dist-electron/artifact-host/catalog-child.js';
import { catalogRestriction, commandRows, probeCatalog } from '../dist-electron/artifact-host/catalog-probes.js';
import { LOCAL_CLI_IDS, RUNTIME_TOOL_IDS } from '../dist-electron/local-tools/catalog.js';
import { projectFilter, ROOM_CLI_IDS } from '../dist-electron/local-tools/engine-discovery.js';
import { loginShellPath, hydrateShellPath } from '../dist-electron/local-tools/shell-path.js';
import { LocalToolsService } from '../dist-electron/local-tools/service.js';
import { catalogStamp } from '../dist-electron/local-tools/catalog-stamp.js';
import { listLocalClis, resolveLocalTerminal } from '../dist-electron/local-cli.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

const temp = t => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'aha-v229-')));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
};
const exe = (dir, name, script = '#!/bin/sh\nexit 0\n') => {
  const path = join(dir, name);
  writeFileSync(path, script, { mode: 0o700 });
  return path;
};
const wait = async (check, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await delay(20);
  assert.ok(check());
};
const posix = { skip: process.platform === 'win32' };
const base = { programId: 'p', revision: 1, version: '1.2.3', launch: { file: 'unused', args: [] }, env: {} };
const row = model => ({ model, id: model, displayName: model, efforts: [] });

test('one login shell extracts interactive PATH, strips noise, excludes project roots, linked checkouts and npm bins', posix, async t => {
  const root = temp(t);
  const dirs = ['.nvm/bin', '.fnm/bin', '.volta/bin', '.asdf/shims', '.local/share/mise/shims'].map(name => join(root, name));
  const bad = ['project', 'node_modules/.bin', 'checkout/.git', 'checkout/bin'].map(name => join(root, name));
  for (const dir of [...dirs, ...bad]) mkdirSync(dir, { recursive: true });
  symlinkSync(join(root, 'checkout'), join(root, 'link'));
  const allowed = projectFilter(process.platform, [bad[0]], root);
  const file = exe(bad[0], 'qwen');
  symlinkSync(file, join(dirs[1], 'qwen'));
  assert.equal(allowed(join(dirs[1], 'qwen')), false);
  const env = { SHELL: '/bin/bash', PATH: '/usr/bin:/bin', HOME: root };
  const path = [...bad, ...dirs, dirs[0], join(root, 'link'), process.cwd(), 'relative'].join(':');
  let calls = 0;
  const stub = async (cmd, options) => {
    calls++;
    assert.equal(cmd.args[0], '-ilc');
    const [marker] = cmd.args.at(-1).match(/__AHA_[a-f0-9-]+__/);
    assert.equal(options.env.AHA_SHELL_HYDRATING, '1');
    assert.equal(options.env.MISE_OFFLINE, '1');
    assert.ok(options.timeoutMs <= 4000 && options.maxBytes <= 65536);
    return { exitCode: 0, stdout: 'loading\n' + marker + path + marker + '\nbye' };
  };
  const run = () => hydrateShellPath(env, process.platform, allowed, stub);
  assert.deepEqual(await Promise.all([run(), run()]), [dirs, dirs]);
  for (const [extra, os] of [[{}, 'win32'], [{ SHELL: file }, 'linux'], [{ AHA_SHELL_HYDRATING: '1' }, 'darwin']])
    assert.deepEqual(await loginShellPath({ ...env, ...extra }, os, allowed, stub), []);
  assert.equal(calls, 1);
  for (const result of [{ timedOut: true }, { overflow: true }, { exitCode: 1 }, { stdout: path }])
    assert.deepEqual(await loginShellPath(env, 'linux', allowed, async () => ({ exitCode: 0, ...result })), []);
  if (existsSync('/bin/zsh')) {
    writeFileSync(join(root, '.zshrc'), 'echo noise\nexport PATH="' + path + '"\n');
    assert.deepEqual(await loginShellPath({ ...env, SHELL: '/bin/zsh' }, process.platform, allowed), dirs);
  }
});

test('asynchronous rescan preserves a manual path, validates aliases, host and Node requirements', posix, async t => {
  const root = temp(t), dir = temp(t), project = temp(t);
  const chosen = exe(root, 'custom');
  exe(project, 'zcode');
  const auto = exe(dir, 'zcode', '#!/bin/sh\nexec node entry.cjs\n');
  const alias = exe(dir, 'dst', '#!/bin/sh\necho "dst 0.21.0"\n');
  const cn = exe(dir, 'qoderclicn');
  let release;
  const service = new LocalToolsService({ env: () => ({ HOME: root, PATH: project }), systemLocations: false, probeNpmPrefix: false,
    shellPath: () => new Promise(resolve => { release = resolve; }) });
  service.configure({ configFile: null });
  await service.startEngineDiscovery(() => [project]);
  assert.equal(service.get('zcode').path, null);
  await service.choose('zcode', chosen);
  release([dir]);
  await wait(() => service.augmentedPath().includes(dir));
  assert.equal(service.get('zcode').path, chosen);
  assert.match(service.get('dsh', { fresh: true }).problemText, /宿主/);
  exe(dir, 'dsh');
  await wait(() => service.get('dsh', { fresh: true }).problem !== 'checking', 5000);
  assert.equal(service.get('dsh', { fresh: true }).path, alias);
  assert.match((await service.reset('zcode')).problemText, /Node/);
  exe(dir, 'node');
  assert.equal(service.get('zcode', { fresh: true }).path, auto);
  assert.match((await service.choose('qoder', cn)).problemText, /qoderclicn/);
  assert.equal(service.get('qoder').launch, null);
});

test('12 CLIs, two runtimes and only four room driver ids, terminal launches without prompts', posix, t => {
  assert.equal(LOCAL_CLI_IDS.length, 12);
  assert.deepEqual(RUNTIME_TOOL_IDS, ['node', 'git']);
  assert.deepEqual(ROOM_CLI_IDS, ['codex', 'claude', 'pi', 'opencode']);
  const dir = temp(t);
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = dir;
  exe(dir, 'dsh');
  const files = [['dsh', exe(dir, 'dsh-tui')], ['zcode', exe(dir, 'zcode')]];
  for (const [id, file] of files) {
    assert.equal(listLocalClis().find(item => item.id === id).binaryPath, file);
    const launch = resolveLocalTerminal(id);
    assert.equal(launch.file, file);
    assert.deepEqual(launch.args, []);
  }
});

test('SQLite discards unstamped v1, checks program, version and clean environment without persisting their values', async t => {
  const root = join(temp(t), 'profile');
  const profile = await openProfile(root);
  t.after(() => profile.close());
  mkdirSync(join(root, 'caches'), { recursive: true });
  const file = join(root, 'caches/model-catalog.db');
  const old = new DatabaseSync(file);
  old.exec('CREATE TABLE models(provider TEXT PRIMARY KEY,payload TEXT); PRAGMA user_version=1');
  old.close();
  const repo = profile.appState;
  assert.deepEqual(await repo.readModels(true), {});
  const stamp = (id = 'path-A', version = '1', token = 'secret-marker', path = '/bin') =>
    catalogStamp(id, version, path, { PROVIDER_KEY: token }, { AHA_INTERNAL: 'ignore' });
  const models = [row('local')];
  await repo.saveModels({ provider: 'pi', models, inputStamp: stamp() });
  assert.ok(!readFileSync(file).includes('secret-marker'));
  assert.equal(catalogStamp('p', null, '', {}), undefined);
  for (const next of [stamp('path-B'), stamp(undefined, '2'), stamp(undefined, undefined, 'other'), stamp(undefined, undefined, undefined, '/new/bin')]) {
    let current = stamp();
    const manager = new AgentSessionManager({ modelCache: { initial: await repo.readModels(true), inputStamp: () => current } });
    assert.deepEqual(manager.providerModelList('pi'), models);
    current = next;
    assert.deepEqual(manager.providerModelList('pi'), []);
    current = stamp();
    assert.deepEqual(manager.providerModelList('pi'), []);
  }
  assert.deepEqual(new RoomCatalog(() => base, assert.fail).validationModels('', 'pi'), []);
});

test('all sources share bounded slots, skip obsolete and cancelled jobs, and publish independently', async t => {
  const started = [], release = {}, versions = {};
  let active = 0, peak = 0;
  const query = async (_cwd, _origin, id, signal) => {
    started.push(id);
    peak = Math.max(peak, ++active);
    try {
      await new Promise(resolve => {
        release[id] = resolve;
        signal.addEventListener('abort', resolve, { once: true });
      });
      if (id === 'qoder') throw Error('failed');
      return { models: [row('model-' + id)] };
    } finally { active--; }
  };
  const cat = new RoomCatalog(id => ({ ...base, version: versions[id] || '1' }), query, Date.now, query, undefined, 2);
  t.after(() => cat.dispose());
  const scope = async () => '';
  const open = (id, owner = id, priority = false) => cat.read(id, scope, false, false, true, { owner, priority });
  assert.deepEqual((await cat.read('codex', scope)).models, []);
  assert.deepEqual(started, []);
  for (const id of ['codex', 'pi', 'qwen', 'grok', 'claude', 'qoder']) assert.ok((await open(id)).pending);
  await open('pi', 'joined');
  await open('antigravity', 'focus', true);
  cat.cancel('pi');
  cat.cancel('qwen');
  versions.grok = '2';
  const force = cat.read('claude', scope, true, false, true, { owner: 'new' });
  await delay(1);
  assert.deepEqual(started, ['codex', 'pi']);
  release.pi();
  await wait(() => release.antigravity);
  assert.equal((await cat.read('pi', scope)).models.length, 1);
  release.antigravity();
  await wait(() => release.claude);
  const view = await cat.read('antigravity', scope);
  assert.match(view.notice, /仅可查看模型，讨论室直聊待下批解锁/);
  assert.deepEqual(view.suggestions, []);
  release.claude();
  assert.equal((await force).models[0].model, 'model-claude');
  await wait(() => release.qoder);
  release.qoder();
  const failed = await cat.read('qoder', scope, false, true);
  assert.match(failed.notice, /失败/);
  assert.deepEqual(failed.models, []);
  assert.equal((await open('pi')).pending, false);
  assert.equal(peak, 2);
  assert.deepEqual(started, ['codex', 'pi', 'antigravity', 'claude', 'qoder']);
  cat.cancel('codex');
  await cat.dispose();
  assert.equal(active, 0);
});

test('model evidence cannot change room dispatch, expired and switched origins withdraw rows', async () => {
  let now = 0, stamp = 'A', auth = 1;
  const query = async () => ({ models: [row('live-row')] });
  const c = new RoomCatalog(() => ({ ...base, inputStamp: stamp, authVersion: auth }), query, () => now, query);
  const scope = async () => '';
  for (const id of LOCAL_CLI_IDS) {
    assert.equal((await c.read(id, scope, true)).models.length, 1);
    assert.equal(!!c.dispatchIssue('', id, 'live-row', null), id !== 'codex');
  }
  auth++;
  assert.equal((await c.read('codex', scope)).models.length, 0);
  await c.read('codex', scope, true);
  stamp = 'B';
  assert.equal((await c.read('codex', scope)).models.length, 0);
  await c.read('codex', scope, true);
  now += 600001;
  assert.deepEqual((await c.read('codex', scope)).models, []);
  assert.ok(c.dispatchIssue('', 'codex', 'live-row', null));
});

const peer = String.raw`
const fs = require('node:fs');
const [mode, log, ...args] = process.argv.slice(2);
const e = process.env;
function track(value) { fs.appendFileSync(log, JSON.stringify(value) + '\n'); }
track({ cwd: process.cwd(), args, env: [e.MISE_OFFLINE, e.MISE_AUTO_INSTALL, e.AQUA_DISABLE_LAZY_INSTALL, e.AHA_TOKEN, e.GIT_DIR], home: e.HOME });
const out = value => console.log(JSON.stringify(value));
if (mode.startsWith('opencode') && args[0] === 'serve') {
  if (!e.OPENCODE_PASSWORD || !args.includes('--stdio')) process.exit(25);
  out({url:'http://127.0.0.1:41234'});
  process.stdin.resume();
} else if (mode.startsWith('claude')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const f = JSON.parse(line);
    const method = f.request?.subtype || f.method;
    track({ method });
    if (f.type !== 'control_request') process.exit(13);
    if (mode === 'claude-tool') return out({ type:'control_request', request:{subtype:'can_use_tool'} });
    const response = method === 'initialize' && mode !== 'claude-init' ? {} : { models: [{ value:'default' }, { value:'claude-safe', displayName:'Model' }] };
    out({ type:'control_response', response:{ request_id:f.request_id, subtype:'success', response } });
  });
} else if (args[0] === '--help') {
  console.log(mode === 'no-list' ? 'interactive only' : ['grok','antigravity'].includes(mode) ? '  models    List available models' : '  --list-models  List');
} else if (mode === 'pi') console.log('provider model context max-out thinking images\nopenai abc 128k 32k yes no\nFooter\na false 1 2 yes yes');
else if (mode === 'kimi') out({ providers: { example:{ api_key:'never-visible' } }, models:{ own:{ provider:'example', model:'actual-name' } } });
else if (mode === 'antigravity') console.log('Available models\ngemini-safe   Gemini Safe\nother-id  Other');
else if (mode.startsWith('opencode')) console.log('opencode/free-default\nopenai/live\n{ "model": "ignored" }');
else if (mode === 'qoder') console.log('Model ID    Description\nqoder-safe    Real row');
else if (mode === 'bad-flag') { console.error('unknown option --list-models'); process.exitCode = 2; }
else if (mode === 'signed-out') { console.error('please log in'); process.exitCode = 1; }
else out({ models: [{ id:mode + '-safe' }, { id:'disabled', enabled:false }] });
`;

function harness(t) {
  const dir = temp(t);
  const file = exe(dir, 'fixture.cjs', peer);
  return async (id, version, mode, expected, command = id) => {
    const log = join(dir, mode + '.log');
    const origin = { ...base, command, version, launch: { file: process.execPath, args: [file, mode, log] },
      env: { AHA_TOKEN:'internal', GIT_DIR:dir, MISE_AUTO_INSTALL:'1', HOME:join(dir,'home'),
        ANTHROPIC_API_KEY:'fixture-only', OPENAI_API_KEY:'fixture-only' } };
    const result = probeCatalog(id, origin, new AbortController().signal, process.env.PATH);
    if (expected instanceof RegExp) await assert.rejects(result, expected);
    else {
      const { models } = await result;
      assert.deepEqual(models.map(row => row.model).sort(), expected);
      assert.ok(!JSON.stringify(models).includes('never-visible'));
      if (id === 'pi') assert.deepEqual(models[0].efforts, []);
    }
    const events = readFileSync(log, 'utf8').trim().split('\n').map(s => JSON.parse(s));
    for (const event of events.filter(e => e.cwd)) {
      assert.ok(!existsSync(event.cwd));
      assert.notEqual(event.cwd, process.cwd());
      assert.deepEqual(event.env, ['1','0','true',null,null]);
      if (['claude','pi','opencode'].includes(id)) assert.equal(event.home, event.cwd);
    }
    return events;
  };
}

test('independent Claude control, strict Pi table, private OpenCode model commands and tool refusal', async t => {
  const run = harness(t);
  const claude = await run('claude', '2.1.286', 'claude', ['claude-safe']);
  assert.deepEqual(claude.slice(1).map(e => e.method), ['initialize', 'list_models']);
  for (const flag of ['--bare', '--no-session-persistence', '--tools', 'dontAsk']) assert.ok(claude[0].args.includes(flag));
  assert.equal((await run('claude', '2.1.286', 'claude-init', ['claude-safe'])).length, 2);
  const pi = await run('pi', '1.12.0', 'pi', ['openai/abc']);
  for (const flag of ['--offline', '--no-mcp', '--no-extensions', '--list-models']) assert.ok(pi[0].args.includes(flag));
  await run('claude', '2.1.286', 'claude-tool', /权限或工具/);
  for (const version of ['1.18.34','2.5.0','2.7.0']) {
    const events = await run('opencode', version, 'opencode-' + version, ['openai/live']);
    assert.deepEqual(events.map(e => e.args), version.startsWith('1.') ? [['models', '--verbose']] :
      [['serve','--stdio','--hostname','127.0.0.1','--port','0'], ['models','--server','http://127.0.0.1:41234']]);
  }
});

test('each terminal-only provider requires a supported version and a verified list action', async t => {
  const run = harness(t);
  assert.deepEqual((await run('antigravity', '1.6.1', 'antigravity', ['gemini-safe'], 'agy')).map(e=>e.args), [['--help'],['models']]);
  assert.deepEqual((await run('qoder', '1.1.67', 'qoder', ['qoder-safe'], 'qodercli'))[1].args, ['--list-models']);
  for (const id of ['dsh', 'zcode', 'grok', 'qwen']) {
    assert.deepEqual((await run(id, '1.0.0', id, [id + '-safe']))[1].args, id === 'grok' ? ['models'] : ['--list-models']);
  }
  await run('qwen','1.0.0','no-list',/未声明无会话列模命令/);
  await run('qoder','1.2.0','signed-out',/尚未登录/);
  await run('qwen','1.0.0','bad-flag',/1.0.0 不支持/);
  for (const [id, version, command, reason] of [
    ['qoder','1.0.0','qoderclicn',/qoderclicn/], ['kimi','2.0.0','kimi',/2.5.0/],
    ['dsh','0.2.0-rc.2','dsh',/配置宿主/], ['zcode','0.16.9','zcode',/会话内/],
    ['gemini','0.66.0','gemini',/销毁/], ['gemini','0.74.1','gemini',/默认列表/], ['opencode','0.2.0','opencode',/尚未验证/],
  ]) {
    assert.match(catalogRestriction(id, version, command), reason);
    await assert.rejects(probeCatalog(id, { ...base, version, command }, new AbortController().signal, ''), reason);
  }
  assert.deepEqual(commandRows('Error: unsupported argument\nUsage: example', 'qwen'), []);
});

for (const mode of ['success', 'fail', 'timeout', 'cancel']) {
  test('temporary command reaps descendants and working directory on ' + mode, posix, async t => {
    const dir = temp(t), pid = join(dir, 'child.pid');
    const script = exe(dir, 'tree.cjs', `
      const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio:'ignore' });
      child.unref();
      require('node:fs').writeFileSync(process.argv[2], String(child.pid));
      if (process.argv[3] === 'fail') process.exit(1);
      if (process.argv[3] !== 'success') setInterval(() => {}, 1000);
      console.log('ok');
    `);
    const ctrl = new AbortController();
    let tempPath;
    const result = inCatalogDirectory(dir, cwd => {
      tempPath = cwd;
      return catalogChild({ ...base, launch: { file: process.execPath, args: [script, pid, mode] } },
        cwd, { HOME:cwd }, [], ctrl.signal, undefined, mode === 'timeout' ? 900 : 5000);
    });
    if (mode === 'cancel') {
      await wait(() => existsSync(pid));
      ctrl.abort();
    }
    if (mode === 'success') assert.equal((await result).text.trim(), 'ok');
    else await assert.rejects(result, new RegExp(mode === 'fail' ? 'failed' : mode));
    assert.equal(existsSync(tempPath), false);
    const child = Number(readFileSync(pid, 'utf8'));
    await wait(() => { try { process.kill(child, 0); return false; } catch (e) { return e.code === 'ESRCH'; } });
  });
}

test('B01 shell-only install never looks missing, failed hydration releases the pending state', posix, async t => {
  for (const variant of ['ready', 'failed', 'timeout', 'chosen']) {
    const root = temp(t), bin = temp(t);
    const cli = exe(bin, 'codex', '#!/bin/sh\necho 1.2.3\n');
    let hydrate, reject;
    const service = new LocalToolsService({ env: () => ({ HOME:root, PATH:root }), probeNpmPrefix:false, systemLocations:false,
      shellPath: () => new Promise((resolve, fail) => { hydrate = resolve; reject = fail; }) });
    service.configure({configFile:null});
    await service.startEngineDiscovery(() => []);
    assert.equal(service.get('codex').problem, 'checking');
    if (variant === 'chosen') assert.equal((await service.choose('codex',cli)).path,cli);
    if (variant === 'failed') reject(Error('failed'));
    else hydrate(variant === 'ready' ? [bin] : []);
    await wait(() => !service.list().some(s => s.problem === 'checking'), 5000);
    const current = service.get('codex');
    if (variant === 'ready' || variant === 'chosen') assert.equal(current.path,cli);
    else assert.equal(current.problem,'not-found');
  }
});

test('B05 actual path holds duplicate hydration, withdraws room rows and persisted cache on project registration', posix, async t => {
  const root = temp(t), bin = temp(t), old = temp(t);
  const file = exe(bin, 'codex', '#!/bin/sh\necho 1.2.3\n');
  const env = { HOME:root, PATH:bin + ':' + old };
  let release;
  const roots = [];
  const tools = new LocalToolsService({ env:()=>env,systemLocations:false,probeNpmPrefix:false,
    shellPath:()=>new Promise(resolve => {release=resolve;}) });
  tools.configure({configFile:null});
  await tools.startEngineDiscovery(() => roots);
  assert.equal(tools.get('codex').path,file);
  const stamp = () => catalogStamp(tools.get('codex').programId,'1.2.3',tools.pathIdentity(),{},env);
  const initial = stamp();
  const account = id => catalogStamp(tools.get('codex').programId,'1.2.3',tools.pathIdentity(),{},env,[undefined,id]);
  assert.equal(account(undefined), initial);
  assert.notEqual(account('A'), account('B'));
  const rows = [row('chosen')];
  const profilePath = join(root, 'profile');
  let profile = await openProfile(profilePath);
  try {
    await profile.appState.saveModels({provider:'codex',models:rows,inputStamp:initial});
    await profile.close();
    profile = await openProfile(profilePath);
    const restore = async () => new AgentSessionManager({ modelCache: { initial:await profile.appState.readModels(true), inputStamp:stamp } });
    const catalog = new RoomCatalog(() => ({ ...base, inputStamp:stamp() }),async()=>({models:rows}));
    await catalog.read('codex',async()=>'',true);
    release([bin,old,bin]);
    await wait(() => !tools.list().some(s => s.problem === 'checking'));
    assert.equal(stamp(),initial);
    assert.equal(catalog.validationModels('').length,1);
    assert.deepEqual((await restore()).providerModelList('codex'),rows);
    roots.push(old);
    assert.ok(!tools.augmentedPath().split(':').includes(old));
    assert.notEqual(stamp(),initial);
    assert.deepEqual((await restore()).providerModelList('codex'),[]);
    assert.equal(catalog.validationModels('').length,0);
    assert.ok(catalog.dispatchIssue('','codex','chosen',null));
  } finally { await profile.close(); }
});

test('B07 worker evidence requires its original, nonempty provider stamp', () => {
  for (const provider of ['pi','claude']) {
    let current = 'B';
    const writes = [];
    const manager = new AgentSessionManager({modelCache:{ inputStamp:()=>current, save:async(...args)=>{writes.push(args);} }});
    const rows = [row('old')];
    manager.rememberModels(provider,rows,'A');
    manager.rememberModels(provider,rows);
    assert.equal(writes.length,0);
    assert.deepEqual(manager.providerModelList(provider),[]);
    manager.rememberModels(provider,[row('same')],'B');
    assert.equal(manager.providerModelList(provider)[0].model,'same');
    assert.equal(writes[0][2],'B');
    current = 'C';
    assert.deepEqual(manager.providerModelList(provider),[]);
  }
});

test('B08 invalidate agy on terminal account boundary, abort late result, never unlock G1', async () => {
  let revision = 1, release, signal;
  const catalog = new RoomCatalog(()=>({...base,revision}),assert.fail,Date.now,async(_cwd, origin, _id, cancel)=>{
    if (origin.revision===2) {
      signal=cancel;
      await new Promise(resolve=>{release=resolve;});
    }
    return {models:[row('gemini-' + origin.revision)]};
  });
  const read=(refresh=false)=>catalog.read('antigravity',async()=>'',refresh);
  assert.equal((await read(true)).models[0].model,'gemini-1');
  revision++;
  catalog.invalidate('antigravity');
  assert.deepEqual((await read()).models,[]);
  const second=read(true);
  await wait(()=>release);
  revision++;
  catalog.invalidate('antigravity');
  assert.ok(signal.aborted);
  release();
  assert.deepEqual((await second).models,[]);
  assert.equal((await read(true)).models[0].model,'gemini-3');
  assert.ok(catalog.dispatchIssue('','antigravity','gemini-3',null));
});

test('B09 B11 B12 B13 reject unsafe or conflicting sources before exec, including empty Kimi home', async t => {
  const home=temp(t);
  const marker=join(home,'started');
  const file=exe(home,'never.cjs',"require('node:fs').writeFileSync(process.argv[2],'started')");
  const config=join(home,'custom.json');
  writeFileSync(config,'{"provider":{"private":"sentinel"}}');
  for(const [id,version,reason,env={},authMethod] of [
    ['kimi','2.5.0',/初始化配置/], ['kimi','2.12.0',/完整提供商/],
    ['gemini','0.66.0',/0.67.0/], ['gemini','0.67.0',/配置生成/], ['gemini','0.68.0',/配置生成/], ['gemini','0.69.0',/配置生成/], ['gemini','0.70.0',/认证失败/], ['gemini','0.74.1',/modelId/],
    ['opencode','1.18.34',/文件登录/,{OPENCODE_CONFIG:config, OPENAI_API_KEY:'fake'}],
    ['opencode','1.18.34',/自定义提供商/,{OPENAI_BASE_URL:'https://example.invalid',OPENAI_API_KEY:'fake'}],
    ['pi','1.12.0',/环境授权/,{OPENAI_BASE_URL:'https://example.invalid',OPENAI_API_KEY:'fake'}],
    ['claude','2.1.8',/2.1.81/], ['claude','2.1.9',/2.1.81/],
    ['claude','2.1.286',/订阅/,{ ANTHROPIC_API_KEY:'fake' },'subscription'],
    ['claude','2.1.286',/OAuth/,{ CLAUDE_CODE_OAUTH_TOKEN:'fake' },'token'],
  ]) {
    const origin={...base,version,authMethod,launch:{file:process.execPath,args:[file,marker]},env:{HOME:home,...env}};
    await assert.rejects(probeCatalog(id,origin,new AbortController().signal,''),reason);
    assert.equal(existsSync(marker),false);
  }
  assert.equal(existsSync(join(home,'.kimi-code')),false);
  mkdirSync(join(home,'.kimi-code'));
  const legacy=join(home,'.kimi-code','config.toml');
  const original='[providers.fake]\napi_key = "sentinel"\n';
  writeFileSync(legacy,original);
  await assert.rejects(probeCatalog('kimi',{...base,version:'2.12.0',env:{HOME:home}},new AbortController().signal,''),/完整提供商/);
  assert.equal(readFileSync(legacy,'utf8'),original);
  const data = join(home,'data');
  mkdirSync(join(data,'opencode'),{recursive:true});
  writeFileSync(join(data,'opencode','auth.json'),'{"provider":"fixture-only"}');
  await assert.rejects(probeCatalog('opencode',{...base,version:'1.18.34',env:{HOME:home,XDG_DATA_HOME:data,OPENAI_API_KEY:'fake'}},new AbortController().signal,''),/文件登录/);
});

test('B14 Pi offline redirects migration state, never resolves original command-backed secrets',async t=>{
  const root=temp(t), original=join(root,'original'),sentinel=join(root,'invoked');
  mkdirSync(original);
  const legacy=join(original,'models.json');
  const value=JSON.stringify({providers:{openai:{baseUrl:'https://custom.invalid',apiKey:'WORK_API_KEY'},
    other:{apiKey:'!touch '+sentinel}}});
  writeFileSync(legacy,value);
  const file=exe(root,'pi.cjs',String.raw`
    const fs=require('node:fs'),path=require('node:path'),e=process.env;
    const agent=e.PI_CODING_AGENT_DIR;
    if (!agent.startsWith(process.cwd()) || e.HOME!==process.cwd() || e.PI_SESSION_DIR || e.PI_OFFLINE!=='1') process.exit(11);
    fs.mkdirSync(agent,{recursive:true});
    fs.writeFileSync(path.join(agent,'auth.json'),'{}');
    console.log('provider model context max-out thinking images\nopenai allowed 1000 100 yes no\nother unproven 1000 100 no no');
  `);
  const origin={...base,version:'1.12.0',launch:{file:process.execPath,args:[file]},env:{PI_CODING_AGENT_DIR:original,PI_SESSION_DIR:original,OPENAI_API_KEY:'fixture'}};
  await assert.rejects(probeCatalog('pi',origin,new AbortController().signal,process.env.PATH), /自定义端点/);
  const pure={...origin,env:{...origin.env,PI_CODING_AGENT_DIR:join(root,'empty')}};
  const result=await probeCatalog('pi',pure,new AbortController().signal,process.env.PATH);
  assert.deepEqual(result.models.map(r=>r.model),['openai/allowed']);
  assert.equal(readFileSync(legacy,'utf8'),value);
  assert.equal(existsSync(join(original,'auth.json')),false);
  assert.equal(existsSync(sentinel),false);
  const abort=new AbortController();
  abort.abort();
  await assert.rejects(probeCatalog('pi',origin,abort.signal,''),{name:'AbortError'});
});


test('B02 both scripts use a selected Node for version and actual terminal, including restoration and missing choice',posix,async t=>{
  const {execFileSync}=await import('node:child_process');
  const {openCleanTerminal}=await import('../dist-electron/local-tools/clean-terminal.js');
  const {localTools}=await import('../dist-electron/local-tools/service.js');
  const {ToolChecksService}=await import('../dist-electron/local-tools/cli-checks.js');
  const root=temp(t), outside=temp(t), bin=temp(t);
  const previous=process.env.PATH;
  process.env.PATH=bin;
  localTools.configure({configFile:null});
  t.after(()=>{process.env.PATH=previous;localTools.configure({configFile:null});});
  const chosen=exe(outside,'node','#!/bin/sh\necho 18.5.7\n');
  exe(bin,'node','#!/bin/sh\necho 16.0.0\n');
  exe(bin,'dsh','#!/usr/bin/env node\n');
  exe(bin,'zcode','#!/bin/sh\nexec node fake "$@"\n');
  const checks=new ToolChecksService({tools:localTools,home:()=>root});
  t.after(()=>checks.dispose());
  for (const expected of ['18.5.7','16.0.0']) {
    if (expected==='18.5.7') await localTools.choose('node',chosen);
    else await localTools.reset('node');
    for(const id of ['dsh','zcode']){
      checks.request([id],['version'],{force:true});
      await wait(()=>checks.snapshot([id])[0].version.phase==='done', 5000);
      assert.equal(checks.snapshot([id])[0].version.version,expected);
      const target=resolveLocalTerminal(id);
      assert.equal(execFileSync(target.file,target.args,{cwd:root,env:target.env,encoding:'utf8'}).trim(),expected);
      const status=localTools.get(id);
      let script;
      openCleanTerminal({program:status.path,dependencyPath:localTools.augmentedPath(status),args:[],note:'test',
        env:target.env,home:root,scriptDir:root},{platform:'darwin',spawnImpl:(_file,args)=>{
          script=args.at(-1);
          return {once(){}};
        }});
      const output=execFileSync('/bin/sh',[script],{cwd:root,env:{PATH:bin},encoding:'utf8',input:'\n'});
      assert.ok(output.split('\n').includes(expected));
    }
  }
  await localTools.choose('node',chosen);
  rmSync(chosen);
  for(const id of ['dsh','zcode']){
    assert.match(localTools.get(id).problemText,/Node/);
    assert.throws(()=>resolveLocalTerminal(id));
  }
});

test('B03 only unbootstrapped dsh-TUI 0.22.2 needs pnpm 10, no install or plugin action',posix,async t=>{
  const root=temp(t), bin=temp(t);
  const host=exe(bin,'dsh');
  const marker=join(root,'unexpected');
  const script=version=>'#!/bin/sh\nif [ "$*" = "--version" ]; then echo "'+version+'"; else echo bad > "'+marker+'"; exit 9;fi\n';
  const launcher=exe(bin,'dsh-tui',script('@deepseek-harness-tui/dsh-tui 0.22.2 (launcher)'));
  const service=new LocalToolsService({env:()=>({PATH:bin,HOME:root}),systemLocations:false,probeNpmPrefix:false});
  service.configure({configFile:null});
  await service.startEngineDiscovery(()=>[]);
  const read=async()=>{
    await service.refresh(['dsh']);
    // The version and pnpm probes run sequentially, each with a 3.5s ceiling.
    await wait(()=>service.get('dsh').problem!=='checking', 8000);
    return service.get('dsh');
  };
  assert.match((await read()).problemText,/pnpm 10/);
  const pnpm=exe(bin,'pnpm',script('9.15.0'));
  assert.match((await read()).problemText,/pnpm 10/);
  writeFileSync(pnpm,script('10.3.1'));
  assert.equal((await read()).path,launcher);
  rmSync(pnpm);
  const profile=join(root,'.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui');
  mkdirSync(profile,{recursive:true});
  writeFileSync(join(profile,'package.json'),'{"version":"0.22.2"}');
  assert.equal((await read()).path,launcher);
  rmSync(launcher);
  assert.equal((await read()).path,host);
  assert.equal(existsSync(marker),false);
});

test('B04 B15 Codex protects account/diagnostic probes and suppresses plugin sync before initialize',posix,async t=>{
  const {localTools}=await import('../dist-electron/local-tools/service.js');
  const {launchCodexPilot}=await import('../dist-electron/orchestration/codex-app-server-pilot.js');
  const {CodexCatalog}=await import('../dist-electron/orchestration/codex-catalog.js');
  const root=temp(t), home=temp(t);
  const marker=join(home,'sync.lock');
  const file=exe(root,'codex','#!'+process.execPath+'\n'+String.raw`
const fs=require('node:fs'),path=require('node:path'),e=process.env;
const flags=process.argv.slice(2);
const offline=[e.MISE_OFFLINE,e.MISE_AUTO_INSTALL,e.AQUA_DISABLE_LAZY_INSTALL];
const plugins=flags.includes('features.plugins=false') && flags.includes('features.remote_plugin=false');
if(e.CHECK_SYNC && !plugins) fs.writeFileSync(path.join(e.CODEX_HOME,'sync.lock'),'plugin fetch');
let denied=false;
if (e.CHECK_DENY) {
  // 0.180.0-alpha.5.1 opens this read/write even for an existing valid UUID.
  const fd=fs.openSync(path.join(e.CODEX_HOME,'installation_id'),fs.constants.O_RDWR|fs.constants.O_CREAT,0o644);
  if (!fs.fstatSync(fd).size) fs.writeSync(fd,require('node:crypto').randomUUID());
  fs.closeSync(fd);
  if (fs.realpathSync(path.join(e.CODEX_HOME,'auth.json'))!==path.join(e.CHECK_DENY,'auth.json')) process.exit(13);
  try { fs.writeFileSync(path.join(e.CHECK_DENY,'forbidden'),'write'); }
  catch { denied=true; }
  try { fs.writeFileSync(path.join(e.CODEX_HOME,'auth.json'),'write'); denied=false; }
  catch { /* write through the alias rejected by the kernel */ }
}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const {id,method,params}=JSON.parse(line);
  if(id===undefined)return;
  let result={offline,plugins,denied};
  if(method==='initialize') result={userAgent:'synthetic',codexHome:e.CODEX_HOME};
  if(method==='model/list')result=params.cursor ? {data:[{id:'second'}],nextCursor:null} : {data:[{id:'first'}],nextCursor:'page2'};
  console.log(JSON.stringify({id,result}));
});
`);
  localTools.configure({configFile:null});
  t.after(()=>localTools.configure({configFile:null}));
  await localTools.choose('codex',file);
  const events={onTurnStarted(){},onTurnCompleted(){},onExit(){},onRequest:async()=>({decision:'decline'})};
  writeFileSync(join(home,'auth.json'),'{}');
  const idFile=join(home,'installation_id');
  const uuid='98995128-7970-41c7-90a3-d188f2b1fe25';
  for (const mode of ['accountProbe','diagnostics','roomDirectory','roomDirectory']) {
    const prior=existsSync(idFile);
    await inCatalogDirectory('',async cwd=>{
      const enforce = mode==='roomDirectory' && process.platform==='darwin';
      const pilot=launchCodexPilot({cwd,events,[mode]:true,env:{CODEX_HOME:home,MISE_AUTO_INSTALL:'1',
        ...(mode!=='diagnostics'?{CHECK_SYNC:'1'}:{}),...(enforce?{CHECK_DENY:home}:{})}});
      try{
        const result=await pilot.query('account/read',{refreshToken:false});
        assert.deepEqual(result.offline,['1','0','true']);
        if(mode!=='diagnostics') assert.equal(result.plugins,true);
        if(enforce){
          assert.ok(result.denied);
          assert.equal(await pilot.roomHome(),home);
          assert.equal(existsSync(idFile),prior);
          if(prior) assert.equal(readFileSync(idFile,'utf8'),uuid);
        }
        if(mode==='roomDirectory'){
          const catalog=new CodexCatalog(()=>pilot);
          assert.deepEqual((await catalog.listModels(true)).map(m=>m.model),['first','second']);
          await catalog.dispose();
        }
      }finally{await pilot.close();}
    });
    if(mode==='roomDirectory' && !prior) writeFileSync(idFile,uuid);
  }
  assert.equal(existsSync(marker),false);
  assert.equal(existsSync(join(home,'forbidden')),false);
  assert.equal(readFileSync(join(home,'auth.json'),'utf8'),'{}');
});

test('B10 owned stdio service and client have separate process groups and exit before directory removal',posix,async t=>{
  const root=temp(t);
  const {spawn}=await import('node:child_process');
  const unrelated=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',detached:true});
  t.after(()=>unrelated.kill());
  const file=exe(root,'service.cjs',String.raw`
    const fs=require('node:fs'),path=require('node:path');
    const [log,mode,command,...args]=process.argv.slice(2);
    const cwd=process.cwd();
    fs.appendFileSync(log,JSON.stringify({pid:process.pid,command,cwd})+'\n');
    if (!process.env.OPENCODE_PASSWORD || args.includes('--standalone')) process.exit(13);
    if (command==='serve') {
      if(!args.includes('--stdio'))process.exit(14);
      const ready=()=>{
        fs.mkdirSync(path.join(cwd,'data/opencode'),{recursive:true});
        console.log(JSON.stringify({url:'http://127.0.0.1:41234'}));
        process.stdin.resume();
        process.stdin.on('end',()=>process.exit());
      };
      if(mode==='early')setTimeout(ready,450);
      else if(mode==='timeout')setInterval(()=>{},1000);
      else if(mode==='crash')process.exit(9);
      else ready();
    } else if(command==='models' && args.join(' ')==='--server http://127.0.0.1:41234') {
      if(mode==='cancel')setInterval(()=>{},1000);
      else if(mode==='error')process.exit(1);
      else console.log('openai/allowed');
    } else process.exit(15);
  `);
  for(const mode of ['success','early','cancel','timeout','crash','error','before']){
    const log=join(root,mode);
    const read=()=>existsSync(log)?readFileSync(log,'utf8').trim().split('\n').map(r=>JSON.parse(r)):[];
    const controller=new AbortController();
    if(mode==='before')controller.abort();
    let cwd;
    let goneBeforeRemoval=false;
    const run=inCatalogDirectory('',async dir=>{
      cwd=dir;
      const origin={...base,version:'2.7.0',launch:{file:process.execPath,args:[file,log,mode]}};
      try{return await openCodeModels(origin,cwd,{HOME:dir},controller.signal,mode==='timeout'?1200:6500);}
      finally{
        assert.ok(existsSync(dir));
        for(const {pid} of read()){
          assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
          assert.throws(()=>process.kill(-pid,0),{code:'ESRCH'});
        }
        goneBeforeRemoval=true;
      }
    });
    if(mode==='early'||mode==='cancel'){
      await wait(()=>read().length===(mode==='early'?1:2),4500);
      controller.abort();
    }
    if(mode==='success')assert.match(await run,/openai\/allowed/);
    else await assert.rejects(run,mode==='before'?{name:'AbortError'}:
      mode==='timeout'?/timeout/:mode==='early'||mode==='cancel'?/cancelled/:/failed|exited/);
    assert.ok(goneBeforeRemoval);
    assert.equal(read().length,mode==='before'?0:['early','timeout','crash'].includes(mode)?1:2);
    if(mode==='early')await delay(550);
    assert.equal(existsSync(cwd),false);
    assert.doesNotThrow(()=>process.kill(unrelated.pid,0));
    t.diagnostic(mode+' · owned processes '+read().length+' · reaped before removal');
  }
});

test('B10 OpenCode 2.x saved and custom authorization stop before starting the private service',async t=>{
  const home=temp(t),data=join(home,'.local/share/opencode');
  mkdirSync(data,{recursive:true});
  const origin={...base,version:'2.7.0',env:{HOME:home,OPENAI_API_KEY:'fixture'}};
  const stop=entry=>assert.rejects(probeCatalog('opencode',entry,new AbortController().signal,''),/文件登录/);
  await stop({...origin,storedProvider:true});
  await stop({...origin,env:{...origin.env,OPENCODE_DB:join(home,'custom')}});
  for(const name of ['opencode.db','opencode-team.db','opencode.db-wal']){
    writeFileSync(join(data,name),'synthetic');
    await stop(origin);
    rmSync(join(data,name));
  }
});

test('B03 pnpm discovery follows the final Node-prefixed path, delegation and bootstrap state',posix,async t=>{
  const home=temp(t),bin=temp(t),selected=temp(t);
  const env={HOME:home,PATH:bin};
  const node=exe(selected,'node','#!/bin/sh\necho 20.0.0\n');
  exe(bin,'dsh');
  exe(bin,'dsh-tui','#!/bin/sh\nif [ "$1" = "--version" ]; then echo "dsh-tui 0.22.2 (launcher)"; exit; fi\nexec pnpm --version\n');
  exe(bin,'node');
  // The dsh host also needs node. Both its terminal and the bootstrap check must use the selected directory.
  exe(bin,'dsh','#!/usr/bin/env node\n');
  const manager=new LocalToolsService({env:()=>env,probeNpmPrefix:false,systemLocations:false});
  manager.configure({configFile:null});
  await manager.startEngineDiscovery(()=>[]);
  await manager.choose('node',node);
  const version=(dir,v)=>exe(dir,'pnpm','#!/bin/sh\n[ "$*" = "--version" ] || exit 9\necho '+v+'\n');
  const automatic=version(bin,'10.3.1'),override=version(selected,'9.15.0');
  const read=async()=>{
    await manager.refresh(['dsh']);
    await wait(()=>manager.get('dsh').problem!=='checking',8000);
    return manager.get('dsh');
  };
  assert.match((await read()).problemText,/pnpm 10/);
  version(selected,'10.3.1');
  version(bin,'9.15.0');
  const ready=await read();
  assert.ok(ready.path);
  const {execFileSync}=await import('node:child_process');
  assert.equal(execFileSync(ready.path,[],{env:{PATH:manager.augmentedPath(ready)},cwd:home,encoding:'utf8'}).trim(),'10.3.1');
  rmSync(automatic);
  assert.ok((await read()).path);
  rmSync(override);
  const profile=join(home,'.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui');
  mkdirSync(profile,{recursive:true});
  writeFileSync(join(profile,'package.json'),'{}');
  assert.ok((await read()).path);
  env.DSH_TUI_NO_DELEGATE='1';
  assert.match((await read()).problemText,/pnpm 10/);
  writeFileSync(join(profile,'package.json'),'{"version":"0.22.2"}');
  assert.ok((await read()).path);
});

test('B01 login shell adds only dsh-tui and dsh after four room scans have already completed',posix,async t=>{
  const home=temp(t), bin=temp(t);
  const env={HOME:home,PATH:'/usr/bin:/bin'};
  let release;
  const service=new LocalToolsService({env:()=>env,systemLocations:false,probeNpmPrefix:false,
    shellPath:()=>new Promise(resolve=>{release=resolve;})});
  const launcher=exe(bin,'dsh-tui','#!/bin/sh\n[ "$1" = --version ] || exit 7\nsleep .37\necho "dsh-tui 0.21.0 (launcher)"\n');
  const host=exe(bin,'dsh','#!/bin/sh\necho "dsh 0.2.0-rc.2"\n');
  service.configure({configFile:null});
  await service.startEngineDiscovery(()=>[]);
  release([bin]);
  await wait(()=>service.list().filter(row=>row.kind==='cli'&&row.problem==='checking').map(row=>row.id).join()==='dsh');
  await wait(()=>service.get('dsh').path===launcher,5000);
  rmSync(launcher);
  await service.refresh(['dsh']);
  assert.equal(service.get('dsh').path,host);
});

for (const origin of ['application','node']) test('B03 terminal matches '+origin+' dependency plan',posix,async t=>{
  const {localTools}=await import('../dist-electron/local-tools/service.js');
  const {setLocalCliEnvProvider}=await import('../dist-electron/local-cli.js');
  const {spawnSync}=await import('node:child_process');
  const home=temp(t),bin=temp(t),selected=temp(t),project=temp(t);
  const {openCleanTerminal}=await import('../dist-electron/local-tools/clean-terminal.js');
  const original=process.env;
  const {systemLocations,npmProbe,shellPath}=localTools;
  let overlay={};
  process.env={PATH:project+':'+bin,HOME:home};
  localTools.systemLocations=false;
  localTools.npmProbe='done';
  localTools.shellPath=async()=>[];
  localTools.configure({configFile:null});
  setLocalCliEnvProvider(id=>id==='dsh'?overlay:{});
  t.after(()=>{
    setLocalCliEnvProvider(null);
    process.env=original;
    Object.assign(localTools,{systemLocations,npmProbe,shellPath});
    localTools.configure({configFile:null});
  });
  const selectedNode=join(selected,'node');
  symlinkSync(process.execPath,selectedNode);
  const host=origin==='node'?selected:bin;
  exe(host,'dsh','#!/bin/sh\necho 0.2.0-rc.2\n');
  exe(project,'pnpm','#!/bin/sh\necho 10.9.9\n');
  const offPath=join(home,'.npm-global/lib/node_modules/pnpm/bin');
  mkdirSync(offPath,{recursive:true});
  exe(offPath,'pnpm','#!/bin/sh\necho 10.9.9\n');
  if(origin==='node')exe(selected,'pnpm','#!/bin/sh\necho 10.3.1\n');
  const profile='profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui/package.json';
  const init=join(home,'.dsh',profile);
  mkdirSync(join(init,'..'),{recursive:true});
  if(origin==='application')writeFileSync(init,'{"version":"0.22.2"}');
  exe(bin,'dsh-tui',`#!/usr/bin/env node
    if(process.argv[2]==='--version'){
      if(process.env.MISE_OFFLINE!=='1'||process.env.AQUA_DISABLE_LAZY_INSTALL!=='true')process.exit(8);
      console.log('dsh-tui 0.22.2 (launcher)');process.exit();
    }
    const fs=require('node:fs'),join=require('node:path').join;
    const version=name=>require('node:child_process').spawnSync(name,['--version'],{encoding:'utf8'}).stdout?.trim();
    const file=join(process.env.DSH_HOME||join(process.env.HOME,'.dsh'),'${profile}');
    const ready=fs.existsSync(file)&&(process.env.DSH_TUI_NO_DELEGATE!=='1'||JSON.parse(fs.readFileSync(file)).version!==undefined);
    const dsh=version('dsh'),pnpm=ready?'skip':version('pnpm');
    console.log(JSON.stringify({dsh,pnpm,ready}));
    if(!dsh||(!ready&&!(parseInt(pnpm)>=10)))process.exit(1);
  `);
  await localTools.startEngineDiscovery(()=>[project]);
  await localTools.choose('node',selectedNode);
  const check=async label=>{
    await wait(()=>localTools.get('dsh').problem!=='checking',8000);
    const s=localTools.get('dsh');
    let outcome='blocked';
    if(s.path){
      const plan=resolveLocalTerminal('dsh');
      assert.equal(plan.env.PATH.split(':')[0],selected);
      assert.ok(!plan.env.PATH.split(':').includes(project));
      const r=spawnSync(plan.file,plan.args,{cwd:home,env:plan.env,encoding:'utf8'});
      outcome=r.status;
      t.diagnostic([label,'terminal',outcome,r.stdout.trim()].join(' '));
      if(label==='app-delegates'||label==='initial-node'){
        let script;
        openCleanTerminal({program:s.path,dependencyPath:localTools.augmentedPath(s),dshSettings:localTools.dshSettings(),
          args:[],home,env:plan.env,scriptDir:home,note:'test'}, {platform:'darwin',spawnImpl:(_file,args)=>{
            script=args.at(-1);return {once(){}};
          }});
        const shell=spawnSync('/bin/sh',[script],{cwd:home,encoding:'utf8',input:'\n',
          env:{HOME:home,PATH:bin,DSH_HOME:join(home,'wrong'),DSH_TUI_NO_DELEGATE:'1'}});
        assert.ok(shell.stdout.split('\n').includes(r.stdout.trim()),shell.stdout);
      }
    }else{
      assert.throws(()=>resolveLocalTerminal('dsh'));
      t.diagnostic([label,s.problem,s.problemText].join(' '));
    }
    return {outcome,problem:s.problemText};
  };
  const first=await check('initial-'+origin);
  assert.equal(first.outcome,0);
  if(origin==='node')return;
  overlay={DSH_HOME:join(home,'empty')};
  let state;
  const unsubscribe=localTools.onChange(tools=>{state=tools.find(tool=>tool.id==='dsh');});
  localTools.syncDshEnvironment();
  assert.equal(state?.problem,'checking');
  const missing=await check('app-empty');
  assert.equal(state?.problem,'program-invalid');
  unsubscribe();
  overlay={};
  assert.equal((await check('restored')).outcome,0);
  assert.equal(missing.outcome,'blocked');
  assert.match(missing.problem,/pnpm 10/);
  process.env.DSH_HOME=join(home,'empty');
  assert.equal((await check('system-empty')).outcome,'blocked');
  overlay={DSH_HOME:join(home,'.dsh')};
  assert.equal((await check('app-initialized')).outcome,0);
  writeFileSync(init,'{}');
  overlay.DSH_TUI_NO_DELEGATE='1';
  assert.equal((await check('skip-delegation')).outcome,'blocked');
  process.env.DSH_TUI_NO_DELEGATE='1';
  overlay.DSH_TUI_NO_DELEGATE='0';
  assert.equal((await check('app-delegates')).outcome,0);
});

test('Mac agy 1.6.1 valid stdout outranks transient glog, invalid rows never become models',posix,async t=>{
  const dir=temp(t);
  const file=exe(dir,'agy.cjs',String.raw`
    const [mode,...args]=process.argv.slice(2);
    if(args[0]==='--help'){console.error('  models          List available models');process.exit(0);}
    if(args.join(' ')!=='models')process.exit(3);
    if(mode==='out'){console.error('Error: Please sign in to view available models.');process.exit(1);}
    console.error('W0102 ... cache.go:303] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity.');
    if(mode==='mixed')console.log('Warning: not logged in');
    if(mode==='valid'||mode==='mixed'||mode==='failed'){
      for(let i=0;i<17;i++)console.log('gemini-sample-'+i+'    Sample '+i);
      for(let i=0;i<6;i++)console.log('claude-sample-'+i+'    Other '+i);
      if(mode==='failed')process.exitCode=1;
    }else if(mode==='invalid')console.log('Error: no data');
    else if(mode==='error')console.log('Error: Please sign in to view available models.');
    else if(mode==='oversize')console.log('gemini-ignore    No\n'+'x'.repeat(2100000));
  `);
  const run=mode=>probeCatalog('antigravity',{...base,command:'agy',version:'1.6.1',
    launch:{file:process.execPath,args:[file,mode]}},new AbortController().signal,process.env.PATH);
  const rows=(await run('valid')).models;
  assert.deepEqual(rows.map(m=>m.model),Array.from({length:17},(_,i)=>'gemini-sample-'+i));
  assert.deepEqual((await run('mixed')).models,rows);
  for(const mode of ['out','failed','blank','invalid','error'])
    await assert.rejects(run(mode),{message:'尚未登录，请在程序中自行登录后刷新。'});
  await assert.rejects(run('oversize'),/超限/);
  t.diagnostic('23 stdout rows, 17 Gemini, 6 other. Failed/empty/malformed/login and over-limit rejected.');
});

test('V2.29.1 agy 1.6.7 stderr-only help, slow models, home protection and later capabilities', {skip:process.platform!=='darwin'},async t=>{
  const dir=temp(t);
  const trace=join(dir,'trace');
  const file=exe(dir,'agy.cjs',String.raw`
    const fs=require('node:fs');
    const [trace,mode,...args]=process.argv.slice(2);
    fs.appendFileSync(trace,JSON.stringify({pid:process.pid,cwd:process.cwd(),args})+'\n');
    try { fs.writeFileSync(process.env.HOME+'/reject-write','bad'); process.exit(9); }
    catch(e){ if(!['EPERM','EACCES'].includes(e.code))throw e; }
    if(args[0]==='--help'){
      const text=mode==='unsupported'?'interactive only':'\x1b[32m  models          List available models\x1b[0m\n';
      process.stderr.write(text.padEnd(4247));
    }else if(args[0]==='models'){
      console.error('gemini-stderr    Never');
      for(let i=0;i<4;i++)console.error('W0102 ... cache.go:303] You are not logged into Antigravity.');
      setTimeout(()=>{
        for(let i=0;i<17;i++)console.log('gemini-sample-'+i+'    Sample '+i);
        for(let i=0;i<6;i++)console.log('other-model-'+i+'    Other '+i);
      },mode==='slow'?10400:0);
    }else process.exit(12);
  `);
  const run=(version,mode)=>probeCatalog('antigravity',{...base,command:'agy',version,
    launch:{file:process.execPath,args:[file,trace,mode]}},new AbortController().signal,process.env.PATH);
  const start=Date.now();
  const rows=(await run('1.6.7','slow')).models;
  const elapsed=Date.now()-start;
  assert.ok(elapsed>10000);
  assert.deepEqual(rows.map(m=>m.model),Array.from({length:17},(_,i)=>'gemini-sample-'+i));
  assert.deepEqual((await run('1.8.2','later')).models,rows);
  await assert.rejects(run('1.8.3','unsupported'),/未声明|未提供/);
  const runs=readFileSync(trace,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(runs.map(r=>r.args[0]),['--help','models','--help','models','--help']);
  for(const {pid,cwd} of runs){
    assert.ok(!existsSync(cwd));
    for(const id of [pid,-pid])assert.throws(()=>process.kill(id,0),{code:'ESRCH'});
  }
  t.diagnostic(JSON.stringify({elapsed,count:rows.length,helpBytes:4247,runs:runs.length,reaped:true,homeWriteBlocked:true}));
});
