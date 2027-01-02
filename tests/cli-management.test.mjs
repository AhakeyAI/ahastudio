// B2 CLI management (electron/local-tools): version and sign-in parsers, the bounded probe, the
// background check scheduler (two at a time, shared runs, stale answers dropped, retry on a cold
// start), the clean terminal launcher, the environment summary and the person-only IPC.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ipcMain, webContents } from 'electron';
import { LOCAL_TOOLS } from '../dist-electron/local-tools/catalog.js';
import {
  CLI_ADAPTERS, maskEmail, parseAntigravityAuth, parseClaudeAuth, parseCodexAuth, parseOpenCodeAuth, parseVersion, terminalArgs,
} from '../dist-electron/local-tools/cli-adapters.js';
import { ToolChecksService } from '../dist-electron/local-tools/cli-checks.js';
import { cleanToolEnv } from '../dist-electron/local-tools/clean-env.js';
import { openCleanTerminal } from '../dist-electron/local-tools/clean-terminal.js';
import { summarizeEnvironment } from '../dist-electron/local-tools/environment.js';
import { runProbe } from '../dist-electron/local-tools/probe.js';
import { LocalToolsService } from '../dist-electron/local-tools/service.js';
import { registerLocalToolsIpc } from '../dist-electron/ipc/local-tools.js';
import { CODEX_QUERY_METHODS } from '../dist-electron/orchestration/codex-app-server-pilot.js';

const isWin = process.platform === 'win32';
const delimiter = isWin ? ';' : ':';
const programName = (command) => (isWin ? `${command}.exe` : command);

async function tempRoot(t, prefix) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  // Ended process trees can hold the folder for a moment on Windows.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return root;
}

async function program(dir, name, body = isWin ? '' : '#!/bin/sh\n', mode = 0o755) {
  await mkdir(dir, { recursive: true });
  const file = join(dir, name);
  await writeFile(file, body, { mode });
  return file;
}

function isolatedEnv(root, dirs) {
  const home = join(root, 'home');
  return { PATH: dirs.join(delimiter), PATHEXT: '.COM;.EXE;.BAT;.CMD', APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'), HOME: home, USERPROFILE: home };
}

const result = (stdout = '', extra = {}) => ({
  exitCode: 0, stdout, stderr: '', timedOut: false, overflow: false, canceled: false, spawnError: null, durationMs: 1, ...extra,
});

async function waitFor(predicate, what, ms = 15_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`timed out waiting for ${what}`);
}

// ------------------------------------------------------------------ parsers

test('parsers: versions come from stdout first; failures say why instead of guessing', () => {
  assert.deepEqual(parseVersion(result('codex-cli 0.179.0\n')), { version: '0.179.0', issue: null, detail: null });
  assert.equal(parseVersion(result('2.1.352 (Claude Code)\n')).version, '2.1.352');
  assert.equal(parseVersion(result('', { stderr: 'v1.10.0\n' })).version, '1.10.0', 'stderr only when stdout is empty');
  assert.equal(parseVersion(result('1.6.0\n', { stderr: 'Warning: certificate 9.9.9\n' })).version, '1.6.0');
  assert.equal(parseVersion(result('', { timedOut: true, exitCode: null })).issue, 'timeout');
  assert.equal(parseVersion(result('x'.repeat(10), { overflow: true, exitCode: null })).issue, 'output-too-large');
  assert.equal(parseVersion(result('', { spawnError: 'ENOENT', exitCode: null })).issue, 'not-started');
  assert.equal(parseVersion(result('', { exitCode: 2, stderr: "error: unexpected argument '--version'" })).issue, 'version-unsupported');
  assert.equal(parseVersion(result('no digits here')).issue, 'failed');
  assert.equal(parseVersion(result('', { exitCode: 1 })).issue, 'failed');
});

test('parsers: Codex sign-in states, API keys and failures that are not "signed out"', () => {
  const chatgpt = parseCodexAuth(result('Logged in using ChatGPT\n'));
  assert.deepEqual([chatgpt.state, chatgpt.method], ['signed-in', 'subscription']);
  const key = parseCodexAuth(result('Logged in using an API key - sk-proj-***ABCD\n'));
  assert.deepEqual([key.state, key.method], ['other-auth', 'api-key']);
  assert.ok(!JSON.stringify(key).includes('sk-'), 'the key fragment never leaves the parser');
  assert.equal(parseCodexAuth(result('Logged in using Amazon Bedrock\n')).method, 'cloud');
  assert.equal(parseCodexAuth(result('', { exitCode: 1, stderr: 'Not logged in\n' })).state, 'signed-out');
  const timeout = parseCodexAuth(result('', { timedOut: true, exitCode: null }));
  assert.deepEqual([timeout.state, timeout.issue], ['unknown', 'timeout']);
  const offline = parseCodexAuth(result('', { exitCode: 1, stderr: 'Error checking login status: getaddrinfo ENOTFOUND auth.openai.com' }));
  assert.deepEqual([offline.state, offline.issue], ['unknown', 'network']);
  assert.equal(parseCodexAuth(result('', { exitCode: 1, stderr: 'Error checking login status: 401 Unauthorized' })).state, 'expired');
  assert.equal(parseCodexAuth(result('', { exitCode: 1, stderr: "error: unrecognized subcommand 'status'" })).issue, 'version-unsupported');
  assert.equal(parseCodexAuth(result('', { overflow: true, exitCode: null })).issue, 'output-too-large');
});

test('parsers: Claude Code JSON on stdout only, masked email, third-party and long-lived tokens', () => {
  const json = (value, extra) => result(`${JSON.stringify(value)}\n`, extra);
  const signedIn = parseClaudeAuth(json({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'jane.doe@example.com', subscriptionType: 'max' }));
  assert.deepEqual([signedIn.state, signedIn.method, signedIn.account, signedIn.plan], ['signed-in', 'subscription', 'j***@e***.com', 'max']);
  assert.ok(!JSON.stringify(signedIn).includes('jane.doe'), 'the full email is never kept');
  const token = parseClaudeAuth(json({ loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' }));
  assert.deepEqual([token.state, token.method], ['other-auth', 'token']);
  assert.equal(parseClaudeAuth(json({ loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty' })).method, 'api-key');
  const bedrock = parseClaudeAuth(json({ loggedIn: true, authMethod: 'none', apiProvider: 'bedrock' }));
  assert.deepEqual([bedrock.state, bedrock.method], ['other-auth', 'cloud']);
  assert.match(bedrock.detail, /Amazon Bedrock/);
  assert.equal(parseClaudeAuth(json({ loggedIn: false }, { exitCode: 1 })).state, 'signed-out');
  assert.equal(parseClaudeAuth(json({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt: 1000 }), 5000).state, 'expired');
  const noisy = parseClaudeAuth(result('', { stderr: '{"loggedIn": false} Warning: NODE_EXTRA_CA_CERTS', exitCode: 0 }));
  assert.equal(noisy.state, 'unknown', 'stderr is never parsed as the answer');
  assert.equal(parseClaudeAuth(result('', { timedOut: true, exitCode: null })).issue, 'timeout');
});

test('parsers: Antigravity and OpenCode (several providers, never one account)', () => {
  const agy = parseAntigravityAuth(result('Signed in as someone@gmail.com (Google OAuth).\n'));
  assert.deepEqual([agy.state, agy.account], ['signed-in', 's***@g***.com']);
  assert.equal(parseAntigravityAuth(result('Not signed in.\n', { exitCode: 1 })).state, 'signed-out');
  assert.equal(parseAntigravityAuth(result('', { exitCode: 1, stderr: 'fetch failed: ECONNREFUSED' })).issue, 'network');

  const list = [
    { id: 'anthropic', name: 'Anthropic', connections: [{ type: 'credential', method: 'oauth', label: 'x' }] },
    { id: 'openai', name: 'OpenAI', connections: [{ type: 'env', name: 'OPENAI_API_KEY' }] },
    { id: 'deepseek', name: 'DeepSeek', connections: [{ type: 'credential', method: 'api', label: 'key' }] },
    { id: 'empty', name: 'Unused', connections: [] },
  ];
  const oc = parseOpenCodeAuth(result(JSON.stringify(list)));
  assert.deepEqual([oc.state, oc.method, oc.account], ['other-auth', 'providers', null]);
  assert.deepEqual(oc.providers, [{ name: 'Anthropic', via: 'login' }, { name: 'OpenAI', via: 'env' }, { name: 'DeepSeek', via: 'api-key' }]);
  assert.ok(!JSON.stringify(oc).includes('OPENAI_API_KEY'), 'variable names and labels are not kept');
  assert.equal(parseOpenCodeAuth(result('[]')).state, 'signed-out');
  assert.equal(parseOpenCodeAuth(result('not json')).state, 'unknown');
  assert.equal(maskEmail('ab'), '***');
});

test('adapters: only status commands run in the background; secrets-printing commands are never used', () => {
  for (const adapter of Object.values(CLI_ADAPTERS)) {
    if (adapter.auth) {
      assert.ok(!adapter.auth.args.some((arg) => /export|print|key|token/i.test(arg)), `${adapter.id} auth check reads no secret`);
      assert.ok(!adapter.auth.args.some((arg) => /^log(in|out)$/.test(arg)) || adapter.auth.args.some((arg) => /status/.test(arg)), `${adapter.id} only asks for status`);
    } else {
      assert.ok(adapter.unsupportedReason, `${adapter.id} explains why it cannot be checked`);
    }
  }
  assert.equal(CLI_ADAPTERS.pi.accountModel, 'providers');
  assert.equal(CLI_ADAPTERS.opencode.accountModel, 'providers');
  assert.deepEqual(terminalArgs('codex', 'logout'), ['logout']);
  assert.deepEqual(terminalArgs('pi', 'open'), []);
  assert.equal(terminalArgs('pi', 'login'), null, 'Pi signs in inside the CLI');
  assert.ok(CODEX_QUERY_METHODS.has('account/read') && CODEX_QUERY_METHODS.has('account/rateLimits/read'));
});

// ------------------------------------------------------------------ probe

test('probe: time limit, output cap, cancel and a missing program each end cleanly', async (t) => {
  const root = await tempRoot(t, 'aha-b2-probe-');
  const dir = join(root, '中文 目录 with space');
  const hang = await program(dir, 'hang.js', 'setInterval(() => {}, 1000);\nprocess.stdout.write("partial");\n');
  const flood = await program(dir, 'flood.js', 'process.stdout.write("x".repeat(200000));\nsetInterval(() => {}, 1000);\n');
  const echo = await program(dir, 'echo.js', 'console.log(JSON.stringify({ args: process.argv.slice(2), aha: process.env.AHA_SECRET ?? null }));\n');
  const opts = { env: cleanToolEnv({ ...process.env, AHA_SECRET: 'x' }, process.env.PATH ?? ''), cwd: tmpdir() };

  const ok = await runProbe({ file: process.execPath, args: [echo, '--version', '带 空格'] }, { ...opts, timeoutMs: 10_000 });
  assert.equal(ok.exitCode, 0);
  assert.deepEqual(JSON.parse(ok.stdout), { args: ['--version', '带 空格'], aha: null }, 'arguments arrive as given and app variables are gone');

  const started = Date.now();
  const timed = await runProbe({ file: process.execPath, args: [hang] }, { ...opts, timeoutMs: 400 });
  assert.equal(timed.timedOut, true);
  assert.ok(Date.now() - started < 5_000);

  const big = await runProbe({ file: process.execPath, args: [flood] }, { ...opts, timeoutMs: 10_000, maxBytes: 4096 });
  assert.equal(big.overflow, true);
  assert.ok(big.stdout.length <= 4096, 'output past the cap is dropped');

  const controller = new AbortController();
  const pending = runProbe({ file: process.execPath, args: [hang] }, { ...opts, timeoutMs: 10_000, signal: controller.signal });
  setTimeout(() => controller.abort(), 100);
  assert.equal((await pending).canceled, true);

  const missing = await runProbe({ file: join(dir, programName('nope')), args: [] }, { ...opts, timeoutMs: 2_000 });
  assert.ok(missing.spawnError, 'a missing program reports why it could not start');
});

// ------------------------------------------------------------------ check scheduler

function fakeSource(statuses, path = 'C:/fake-path') {
  const listeners = new Set();
  const status = (id) => statuses[id] ?? {
    id, kind: LOCAL_TOOLS[id].kind, label: LOCAL_TOOLS[id].label, command: LOCAL_TOOLS[id].command, path: null, source: 'auto',
    chosenPath: null, foundBy: null, launch: null, problem: 'not-found', problemText: 'missing', checkedAt: 0,
  };
  return {
    get: status,
    augmentedPath: () => path,
    onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    emit: (ids) => { for (const listener of listeners) listener(ids.map(status)); },
  };
}

function found(id, file, extra = {}) {
  return {
    id, kind: LOCAL_TOOLS[id].kind, label: LOCAL_TOOLS[id].label, command: LOCAL_TOOLS[id].command, path: file, source: 'auto',
    chosenPath: null, foundBy: 'path', launch: { file, args: [] }, problem: null, problemText: null, checkedAt: 0, ...extra,
  };
}

function deferredRunner() {
  const calls = [];
  let active = 0;
  let peak = 0;
  const run = (command, options) => new Promise((resolve) => {
    active++;
    peak = Math.max(peak, active);
    calls.push({ command, options, resolve: (value) => { active--; resolve(value); } });
  });
  return { run, calls, peak: () => peak };
}

test('Codex login follows only the effective environment and discards late status, without new cold checks', async t => {
  const root = await tempRoot(t, 'aha-codex-env-');
  const tools = fakeSource({codex:found('codex',await program(root,programName('codex')))},'trusted');
  const runner = deferredRunner();
  let revision = 'r0', profile = 'earlier';
  const checks = new ToolChecksService({
    tools, run:runner.run, home:()=>root, now:()=>50,
    env:()=>({TEST_PROFILE:'outer',AHA_INTERNAL:'drop',HOME:root}),
    codexAuth:{ revision:()=>revision, env:()=>({
      TEST_PROFILE:profile, PATH:'wrong', HOME:'wrong', NODE_OPTIONS:'wrong', ELECTRON_RUN_AS_NODE:'wrong',
    }) },
  });
  t.after(()=>checks.dispose());
  revision = 'r1';
  checks.syncCodexEnvironment();
  assert.equal(runner.calls.length,0);
  const [info] = checks.request(['codex'],['auth']);
  const context = () => checks.codexRoomAuth(info.programId);
  assert.deepEqual(runner.calls[0].options.env,{TEST_PROFILE:'earlier',HOME:root,PATH:'trusted',NO_COLOR:'1',
    MISE_OFFLINE:'1',MISE_AUTO_INSTALL:'0',AQUA_DISABLE_LAZY_INSTALL:'true',COREPACK_ENABLE_NETWORK:'0',NPM_CONFIG_OFFLINE:'true'});
  const first = context().generation;
  profile = 'effective';
  revision = 'r2';
  checks.syncCodexEnvironment();
  assert.equal(runner.calls[0].options.signal.aborted,true);
  assert.equal(runner.calls[1].options.env.TEST_PROFILE,'effective');
  assert.match(context().problem,/正在核对/);
  assert.ok(context().generation>first);
  runner.calls[1].resolve(result('Logged in using ChatGPT'));
  await waitFor(()=>!context().problem,'current login');
  const next = context();
  runner.calls[0].resolve(result('Not logged in',{exitCode:1}));
  await waitFor(()=>!checks.busy(),'late logout');
  assert.deepEqual(context(),next);
  checks.syncCodexEnvironment();
  checks.request(['codex'],['auth']);
  assert.equal(runner.calls.length,2,'same environment keeps its TTL');
  assert.doesNotMatch(JSON.stringify(checks.snapshot(['codex'])),/earlier|effective|TEST_PROFILE|outer/);
  checks.request(['codex'],['version']);
  assert.equal(runner.calls[2].options.env.TEST_PROFILE,'outer','unrelated version checks are unchanged');
  runner.calls[2].resolve(result('codex-cli 1.0.0'));
  await waitFor(()=>!checks.busy(),'version');
  revision = 'r3';
  assert.match(context().problem,/正在核对/);
  runner.calls[3].resolve(result('Not logged in',{exitCode:1}));
  await waitFor(()=>!checks.busy(),'new logout');
  assert.match(context().problem,/未确认/);
  assert.equal(checks.snapshot(['codex'])[0].version.phase,'done');
});

test('R05 Codex status merges pending readers and discards a response from a replaced source', async t => {
  const root = await tempRoot(t, 'aha-codex-source-');
  const tools = fakeSource({ codex: found('codex', await program(root, programName('codex'))) });
  const runner = deferredRunner();
  let stamp = 'original';
  const checks = new ToolChecksService({
    tools, run: runner.run, home: () => root,
    codexAuth: { revision: () => undefined, env: () => ({}), statusStamp: () => stamp },
  });
  t.after(() => checks.dispose());
  const request = () => checks.request(['codex'], ['auth'])[0].auth;
  assert.equal(request().phase, 'checking');
  assert.equal(request().phase, 'checking');
  assert.equal(runner.calls.length, 1);
  stamp = 'replaced';
  runner.calls[0].resolve(result('Logged in using ChatGPT'));
  await waitFor(() => !checks.busy(), 'superseded check');
  const auth = checks.snapshot(['codex'])[0].auth;
  assert.equal(auth.finding, null);
  assert.equal(auth.checkedAt, null);
  assert.equal(checks.sameCodexStatusSource(), false);
  assert.equal(runner.calls.length, 1, 'no automatic restart');
  request();
  runner.calls[1].resolve(result('Logged in using ChatGPT'));
  await waitFor(() => !checks.busy(), 'fresh check');
  assert.equal(checks.sameCodexStatusSource(), true);
  stamp = undefined;
  assert.equal(checks.sameCodexStatusSource(), false);
});

test('checks: at most two at once, identical requests share a run, B1 results stay usable meanwhile', async (t) => {
  const root = await tempRoot(t, 'aha-b2-checks-');
  const ids = ['codex', 'claude', 'opencode', 'grok', 'pi'];
  const statuses = {};
  for (const id of ids) statuses[id] = found(id, await program(root, programName(id)));
  const runner = deferredRunner();
  const checks = new ToolChecksService({ tools: fakeSource(statuses), run: runner.run, home: () => root });
  t.after(() => checks.dispose());

  const first = checks.request(ids, ['version']);
  checks.request(ids, ['version']);
  assert.ok(first.every((entry) => entry.version.phase === 'checking'));
  assert.equal(runner.calls.length, 2, 'two checks start, the rest wait');
  while (runner.calls.some((call) => !call.done)) {
    const call = runner.calls.find((entry) => !entry.done);
    call.done = true;
    call.resolve(result('1.2.3\n'));
    await new Promise((resolve) => setImmediate(resolve));
  }
  await waitFor(() => !checks.busy(), 'checks to finish');
  assert.equal(runner.calls.length, ids.length, 'one run per tool despite the repeated request');
  assert.equal(runner.peak(), 2);
  assert.ok(checks.snapshot(ids).every((entry) => entry.version.version === '1.2.3'));
  checks.request(ids, ['version']);
  assert.equal(runner.calls.length, ids.length, 'a known version is not checked again without force');
});

test('checks: a newer request wins over an older answer that arrives later; revisions only grow', async (t) => {
  const root = await tempRoot(t, 'aha-b2-checks-');
  const runner = deferredRunner();
  const checks = new ToolChecksService({ tools: fakeSource({ codex: found('codex', await program(root, programName('codex'))) }), run: runner.run });
  t.after(() => checks.dispose());
  const revisions = [];
  checks.onChange((_, revision) => revisions.push(revision));

  checks.request(['codex'], ['version']);
  checks.request(['codex'], ['version'], { force: true });
  assert.equal(runner.calls.length, 2);
  assert.equal(runner.calls[0].options.signal.aborted, true, 'the older run is stopped');
  runner.calls[1].resolve(result('2.0.0'));
  await waitFor(() => checks.snapshot(['codex'])[0].version.phase === 'done', 'new answer');
  runner.calls[0].resolve(result('1.0.0'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(checks.snapshot(['codex'])[0].version.version, '2.0.0', 'the late older answer is dropped');
  assert.ok(revisions.length > 0);
  assert.deepEqual(revisions, [...revisions].sort((a, b) => a - b));
  assert.equal(checks.revision(), revisions.at(-1));
});

test('checks: a cold-start timeout is retried once with more time; a second timeout stays "unknown", never "signed out"', async (t) => {
  const root = await tempRoot(t, 'aha-b2-checks-');
  const seen = [];
  let timeouts = 1;
  const run = async (command, options) => {
    seen.push({ args: command.args, timeoutMs: options.timeoutMs, env: options.env, cwd: options.cwd });
    if (timeouts-- > 0) return result('', { timedOut: true, exitCode: null, durationMs: options.timeoutMs });
    return result('0.179.0', { durationMs: 50 });
  };
  const checks = new ToolChecksService({
    tools: fakeSource({ codex: found('codex', await program(root, programName('codex'))) }, 'C:/clean-path'),
    run, home: () => root,
    env: () => ({ PATH: 'C:/app', AHA_CONTROL_TOKEN: 'secret', VIBE_MEET_HOOK: 'x', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--inspect', KEEP: '1' }),
  });
  t.after(() => checks.dispose());
  checks.request(['codex'], ['version']);
  await waitFor(() => !checks.busy(), 'version');
  const version = checks.snapshot(['codex'])[0].version;
  assert.equal(version.version, '0.179.0');
  assert.deepEqual(seen.map((entry) => entry.timeoutMs), [CLI_ADAPTERS.codex.version.timeoutMs, CLI_ADAPTERS.codex.version.timeoutMs * 2]);
  assert.equal(version.durationMs, CLI_ADAPTERS.codex.version.timeoutMs + 50, 'the time shown includes both tries');
  const env = seen[0].env;
  assert.deepEqual(Object.keys(env).filter((key) => /AHA_|VIBE_MEET|ELECTRON|NODE_OPTIONS/.test(key)), []);
  assert.equal(env.PATH, 'C:/clean-path');
  assert.equal(env.KEEP, '1');
  assert.equal(seen[0].cwd, root, 'checks run in the home folder, not a project');

  timeouts = 2;
  checks.request(['codex'], ['auth'], { force: true });
  await waitFor(() => !checks.busy(), 'auth');
  const auth = checks.snapshot(['codex'])[0].auth;
  assert.deepEqual([auth.finding.state, auth.finding.issue], ['unknown', 'timeout']);
  assert.match(checks.codexRoomAuth(checks.snapshot(['codex'])[0].programId).problem, /未确认/);
  assert.deepEqual(seen.at(-1).args, ['login', 'status']);
});

test('checks: manual-only and unsupported sign-in checks, the answer TTL, and a changed program', async (t) => {
  const root = await tempRoot(t, 'aha-b2-checks-');
  let now = 1_000_000;
  const files = { agy: await program(root, programName('agy')), grok: await program(root, programName('grok')), codex: await program(root, programName('codex')) };
  const statuses = { antigravity: found('antigravity', files.agy), grok: found('grok', files.grok), codex: found('codex', files.codex) };
  const source = fakeSource(statuses);
  const calls = [];
  const run = async (command) => {
    calls.push(command.args.join(' '));
    return command.args.includes('--version') ? result('1.0.0') : result('Logged in using ChatGPT');
  };
  const checks = new ToolChecksService({ tools: source, run, now: () => now, authTtlMs: 60_000 });
  t.after(() => checks.dispose());

  checks.request(['antigravity', 'grok', 'codex'], ['auth']);
  await waitFor(() => !checks.busy(), 'auto auth');
  assert.deepEqual(calls, ['login status'], 'Antigravity waits for the person; Grok has nothing to run');
  const [agy, grok] = checks.snapshot(['antigravity', 'grok']);
  assert.deepEqual([agy.auth.phase, agy.auth.auto, Boolean(agy.auth.note)], ['idle', false, true]);
  assert.deepEqual([grok.auth.supported, Boolean(grok.auth.unsupportedReason)], [false, true]);

  const codexKey = checks.snapshot(['codex'])[0].programId;
  const current = checks.codexRoomAuth(codexKey);
  assert.equal(current.problem, undefined);
  assert.ok(checks.codexRoomAuth('different-program').problem);
  checks.request(['codex'], ['auth']);
  assert.deepEqual(checks.codexRoomAuth(codexKey), current);
  assert.equal(calls.length, 1, 'a fresh answer is reused');
  now += 61_000;
  checks.request(['codex'], ['auth']);
  assert.match(checks.codexRoomAuth(codexKey).problem, /正在核对/);
  await waitFor(() => !checks.busy(), 'expired auth');
  assert.notEqual(checks.codexRoomAuth(codexKey).generation, current.generation);
  assert.equal(calls.length, 2, 'an old answer is checked again');

  checks.request(['codex'], ['version']);
  await waitFor(() => !checks.busy(), 'version');
  const moved = await program(join(root, 'other'), programName('codex'));
  statuses.codex = found('codex', moved, { source: 'chosen', chosenPath: moved, foundBy: 'chosen' });
  source.emit(['codex']);
  assert.equal(checks.snapshot(['codex'])[0].version.version, null, 'answers for the old program are dropped');
  await waitFor(() => !checks.busy() && checks.snapshot(['codex'])[0].version.phase === 'done', 're-check');
  assert.ok(calls.filter((entry) => entry === '--version').length >= 2, 'the new program is checked again');

  statuses.codex = { ...statuses.codex, path: null, launch: null, problem: 'chosen-missing', problemText: 'gone' };
  source.emit(['codex']);
  const before = calls.length;
  checks.request(['codex'], ['version', 'auth'], { force: true, manual: true });
  assert.equal(calls.length, before, 'a missing chosen program is never checked (or replaced)');
  assert.equal(checks.snapshot(['codex'])[0].version.phase, 'idle');
});

test('checks: an npm shim in a folder with spaces and Chinese runs through the B1 launch plan', { skip: !isWin }, async (t) => {
  const root = await tempRoot(t, 'aha-b2-shim-');
  const npmDir = join(root, 'npm 全局 dir');
  const shim = 'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  await program(npmDir, 'codex.cmd', shim);
  await program(join(npmDir, 'node_modules', '@openai', 'codex', 'bin'), 'codex.js',
    'const a = process.argv.slice(2).join(" ");\nif (a === "--version") console.log("codex-cli 9.8.7");\nelse if (a === "login status") console.log("Logged in using ChatGPT");\nelse process.exit(3);\n');
  const service = new LocalToolsService({ env: () => isolatedEnv(root, [npmDir, dirname(process.execPath)]), probeNpmPrefix: false, systemLocations: false });
  const status = service.get('codex');
  assert.equal(status.path, join(npmDir, 'codex.cmd'));
  assert.equal(status.launch.file.toLowerCase(), process.execPath.toLowerCase(), 'the shim runs as node + entry, no shell');
  const checks = new ToolChecksService({ tools: service, home: () => root });
  t.after(() => checks.dispose());
  checks.request(['codex'], ['version', 'auth']);
  await waitFor(() => !checks.busy(), 'shim checks');
  const [entry] = checks.snapshot(['codex']);
  assert.equal(entry.version.version, '9.8.7');
  assert.equal(entry.auth.finding.state, 'signed-in');
  assert.equal(entry.version.command, 'codex --version');
});

test('checks: replacing both queued and running programs drops stale results and settles both slots', async (t) => {
  const root = await tempRoot(t, 'aha-b2-replace-');
  const ids = ['codex', 'claude'];
  const statuses = {};
  for (const id of ids) statuses[id] = found(id, await program(root, programName(id)));
  let release;
  let calls = 0;
  const checks = new ToolChecksService({ tools: fakeSource(statuses), concurrency: 1,
    run: async () => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : result('2.0.0') });
  t.after(() => checks.dispose());
  checks.request(ids, ['version']);
  for (const id of ids) await writeFile(statuses[id].path, 'in-place update');
  release(result('1.0.0'));
  await waitFor(() => !checks.busy(), 'changed files');
  assert.deepEqual(checks.snapshot(ids).map(x => [x.version.phase, x.version.version]), [['done', '2.0.0'], ['done', '2.0.0']]);
  assert.equal(calls, 3);
});

test('checks: a manual online check does not authorize a new program or an automatic retry', async (t) => {
  const root = await tempRoot(t, 'aha-b2-online-');
  const statuses = { antigravity: found('antigravity', await program(root, programName('agy'))) };
  const source = fakeSource(statuses);
  let calls = 0;
  const checks = new ToolChecksService({ tools: source, run: async () => {
    calls++;
    return result('Signed in as user@example.test (Google OAuth).');
  } });
  t.after(() => checks.dispose());
  checks.request(['antigravity'], ['auth'], { manual: true });
  await waitFor(() => !checks.busy(), 'manual check');
  statuses.antigravity = found('antigravity', await program(root, programName('agy2')));
  source.emit(['antigravity']);
  await waitFor(() => !checks.busy(), 'changed program');
  assert.equal(calls, 1);
  assert.equal(checks.snapshot(['antigravity'])[0].auth.phase, 'idle');
});

test('parsers: inconclusive and mixed login results cannot assert an account state', () => {
  assert.equal(parseAntigravityAuth(result('unrecognized response')).state, 'unknown');
  assert.equal(parseAntigravityAuth(result('network error')).issue, 'network');
  assert.equal(parseAntigravityAuth(result('Not signed in.', { exitCode: 1, stderr: 'request timed out' })).issue, 'timeout');
  assert.equal(parseCodexAuth(result('Not logged in', { exitCode: 1, stderr: 'ENOTFOUND' })).issue, 'network');
  assert.equal(parseClaudeAuth(result('{"loggedIn":false}', { exitCode: 1, stderr: 'quota exceeded' })).issue, 'quota');
  assert.equal(parseOpenCodeAuth(result('[]', { stderr: 'ECONNRESET' })).state, 'unknown');
  assert.equal(parseCodexAuth(result('Logged in using ChatGPT', { exitCode: 2 })).state, 'unknown');
  assert.equal(parseAntigravityAuth(result('Not signed in.', { exitCode: 1, stderr: 'rate limit' })).issue, 'quota');
});

test('Qoder discovers qoder and qodercli in PATH order while keeping a missing choice blocked', async (t) => {
  const root = await tempRoot(t, 'aha-b2-qoder-');
  const first = join(root, 'first');
  const last = join(root, 'last');
  const service = new LocalToolsService({ env: () => isolatedEnv(root, [first, last]), probeNpmPrefix: false, systemLocations: false });
  const old = await program(first, programName('qodercli'));
  const current = await program(last, programName('qoder'));
  assert.equal(service.get('qoder').path, old);
  assert.equal(service.get('qoder').command, 'qodercli');
  await rm(old);
  await service.refresh(['qoder']);
  assert.equal(service.get('qoder').path, current);
  assert.equal(service.launchCommand('qodercli').file, current);
  const preferred = await program(first, programName('qoder'));
  await program(first, programName('qodercli'));
  await service.refresh();
  assert.equal(service.get('qoder').path, preferred);
  await service.choose('qoder', current);
  await rm(current);
  for (const name of ['qoder', 'qodercli']) assert.throws(() => service.launchCommand(name), /已不存在/);
  assert.equal((await service.reset('qoder')).path, preferred);
});

function ipcFixture(t, options = {}) {
  const handlers = new Map();
  const sent = [];
  t.mock.method(ipcMain, 'handle', (name, fn) => handlers.set(name, fn));
  t.mock.method(webContents, 'getAllWebContents', () => [{ id: 7, isDestroyed: () => false, send: (name, payload) => sent.push({ name, payload }) }]);
  const statuses = { codex: found('codex', 'codex-A'), node: found('node', 'node'), antigravity: found('antigravity', 'agy') };
  const service = fakeSource(statuses);
  service.list = () => Object.values(statuses);
  service.findProgram = () => null;
  const runs = [];
  const checks = new ToolChecksService({ tools: service, run: async command => { runs.push(command); return result('1.0.0'); } });
  const ipc = registerLocalToolsIpc({
    service, checks, drivers: () => [{ id: 'codex', capabilities: { orchestration: true } }],
    controlPlaneReady: () => true, isPersonSender: id => id === 7, ...options,
  });
  t.after(() => { ipc.dispose(); checks.dispose(); });
  const call = (name, payload = {}) => handlers.get('local-tools:' + name)({ sender: { id: 7 } }, payload);
  return { call, statuses, service, runs, sent };
}

test('IPC: replacing Codex during an account read detaches the old query and rejects stale answers', async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const closed = [];
  const { call, statuses, service } = ipcFixture(t, { codexAccount: () => {
    const source = statuses.codex.path;
    return {
      readAccount: async () => { if (source === 'codex-A') await gate; return { type: 'chatgpt', workspaceName: source }; },
      readRateLimits: async () => null,
      dispose: async () => { closed.push(source); },
    };
  } });
  const first = call('codex-account');
  await new Promise(resolve => setImmediate(resolve));
  statuses.codex = found('codex', 'codex-B');
  service.emit(['codex']);
  const second = call('codex-account');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, false);
  assert.equal(b.summary.account.workspaceName, 'codex-B');
  assert.deepEqual(closed.sort(), ['codex-A', 'codex-B']);
});

test('IPC: missing MCP server disables orchestration only, and returns after repair', async t => {
  let ready = false;
  const { call, sent } = ipcFixture(t, { mcpServerReady: () => ready });
  const uses = async () => (await call('list')).tools.find(tool => tool.id === 'codex').uses;
  assert.equal((await call('environment')).environment.find(t => t.id === 'mcp').state, 'problem');
  const current = await uses();
  assert.deepEqual([current.desktop.ok, current.terminal.ok, current.orchestration.ok], [true, true, false]);
  assert.match(current.orchestration.reason, /组件缺失/);
  ready = true;
  await call('environment');
  const update = sent.filter(event => event.name === 'local-tools:changed').at(-1);
  assert.equal(update.payload.find(tool => tool.id === 'codex').uses.orchestration.ok, true);
  assert.equal((await uses()).orchestration.ok, true);
});

test('IPC: untracked terminals prompt for manual completion and tracked closes never grant online checks', async t => {
  const { call, sent, runs } = ipcFixture(t, { openTerminal: request => ({ closed: request.program === 'agy' ? Promise.resolve() : null }) });
  const opened = await call('open-terminal', { id: 'codex', action: 'login' });
  assert.equal(opened.tracksClose, false);
  assert.equal(sent.at(-1).payload.state, 'manual');
  await call('open-terminal', { id: 'antigravity', action: 'open' });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!runs.some(c => c.args.includes('--status')));
});

// ------------------------------------------------------------------ clean terminal

test('terminal: Windows script is ASCII, calls the program (so the window stays), keeps paths and secrets out', async (t) => {
  const root = await tempRoot(t, 'aha-b2-term-');
  const scriptDir = join(root, 'scripts');
  const spawned = [];
  let exit;
  const spawnImpl = (file, args, options) => {
    const handlers = {};
    spawned.push({ file, args, options });
    const child = { once: (event, fn) => { handlers[event] = fn; return child; } };
    exit = () => handlers.exit?.(0);
    return child;
  };
  const program = join(root, '程序 & dir', 'codex.cmd');
  const env = cleanToolEnv({ ...process.env, AHA_TOKEN: 'secret-token', PATH: 'x' }, 'C:/clean');
  const opened = openCleanTerminal({ program, args: ['auth', 'login'], note: '登录 "Codex" & 继续 %PATH%', env, home: root, scriptDir },
    { platform: 'win32', comspec: 'C:\\Windows\\System32\\cmd.exe', powershell: null, linuxTerminals: [], spawnImpl });
  const [name] = await readdir(scriptDir);
  const body = await readFile(join(scriptDir, name), 'utf8');
  assert.ok(/^[\x00-\x7f]*$/.test(body), 'the script is plain ASCII');
  assert.match(body, /call "%AHASTUDIO_TERMINAL_PROGRAM%" auth login/);
  assert.match(body, /pause/);
  assert.ok(!body.includes(program) && !body.includes('secret-token'));
  const [launch] = spawned;
  assert.equal(launch.options.env.AHASTUDIO_TERMINAL_PROGRAM, program);
  assert.ok(!('AHA_TOKEN' in launch.options.env));
  assert.ok(!/[&"%]/.test(launch.options.env.AHASTUDIO_TERMINAL_NOTE), 'the note cannot run commands');
  assert.equal(launch.options.cwd, root, 'starts in the home folder, not a project');
  assert.match(launch.args.at(-1), /start "AhaStudio" \/wait .*\/d \/c/);
  let closed = false;
  void opened.closed.then(() => { closed = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, false, 'still open until the window closes');
  exit();
  await opened.closed;
  assert.deepEqual(await readdir(scriptDir), [], 'the script is removed once the window closes');

  const host = { platform: 'win32', comspec: 'cmd.exe', powershell: null, linuxTerminals: [], spawnImpl };
  assert.throws(() => openCleanTerminal({ program, args: ['a b'], note: '', env, home: root, scriptDir }, host), /不受支持/);
  assert.throws(() => openCleanTerminal({ program, args: ['&calc'], note: '', env, home: root, scriptDir }, host), /不受支持/);
  assert.throws(() => openCleanTerminal({ program: join(root, '100%', 'x.cmd'), args: [], note: '', env, home: root, scriptDir }, host), /不支持的字符/);
});

test('terminal: macOS opens Terminal.app, Linux waits for gnome-terminal or reports no emulator', async (t) => {
  const root = await tempRoot(t, 'aha-b2-term-');
  const spawned = [];
  const spawnImpl = (file, args) => {
    spawned.push({ file, args });
    const child = { once: () => child };
    return child;
  };
  const request = { program: '/usr/local/bin/codex', args: ['login'], note: 'hi', env: {}, home: root, scriptDir: join(root, 's') };
  const mac = openCleanTerminal(request, { platform: 'darwin', comspec: '', powershell: null, linuxTerminals: [], spawnImpl });
  assert.equal(mac.closed, null, 'Terminal.app does not report the window closing');
  assert.deepEqual(spawned[0].args.slice(0, 2), ['-a', 'Terminal']);
  assert.match(await readFile(spawned[0].args[2], 'utf8'), /'\/usr\/local\/bin\/codex' login/);
  const linux = openCleanTerminal(request, { platform: 'linux', comspec: '', powershell: null, linuxTerminals: [{ command: 'gnome-terminal', path: '/usr/bin/gnome-terminal' }], spawnImpl });
  assert.ok(linux.closed);
  assert.deepEqual(spawned[1].args.slice(0, 3), ['--wait', '--', '/bin/sh']);
  assert.throws(() => openCleanTerminal(request, { platform: 'linux', comspec: '', powershell: null, linuxTerminals: [], spawnImpl }), /没有找到可用的终端程序/);
});

// ------------------------------------------------------------------ environment

test('environment: missing Git, Node.js, shell or MCP each say what they limit, and only that', () => {
  const missing = (id) => ({ id, kind: 'runtime', label: id, command: id, path: null, source: 'auto', chosenPath: null, foundBy: null, launch: null, problem: 'not-found', problemText: `没有找到 ${id}`, checkedAt: 0 });
  const version = { phase: 'idle', version: null, issue: null, detail: null, checkedAt: null, durationMs: null, command: '' };
  const items = summarizeEnvironment({
    git: missing('git'), node: missing('node'), gitVersion: version, nodeVersion: version,
    shell: { path: null, launchable: false }, controlPlaneReady: true, mcpServerReady: true,
  });
  assert.deepEqual(items.map((item) => [item.id, item.state]), [['git', 'missing'], ['node', 'missing'], ['shell', 'missing'], ['mcp', 'problem']]);
  assert.match(items[0].affects, /工作树/);
  assert.match(items[0].affects, /桌面对话不受影响/);
  assert.match(items[1].affects, /编排/);
  assert.match(items[3].problem, /Node\.js/);
  assert.ok(items.every((item) => item.fix));

  const ok = (id) => ({ ...missing(id), path: `/bin/${id}`, problem: null, problemText: null, foundBy: 'path', launch: { file: `/bin/${id}`, args: [] } });
  const healthy = summarizeEnvironment({
    git: ok('git'), node: ok('node'), gitVersion: { ...version, phase: 'done', version: '2.52.0' }, nodeVersion: version,
    shell: { path: '/bin/zsh', launchable: true }, controlPlaneReady: false, mcpServerReady: true,
  });
  assert.equal(healthy[0].version, '2.52.0');
  assert.deepEqual(healthy.map((item) => item.state), ['ok', 'ok', 'ok', 'problem']);
  assert.match(healthy[3].problem, /没有启动/);
  const chosenGone = summarizeEnvironment({
    git: { ...missing('git'), source: 'chosen', chosenPath: '/gone/git', problem: 'chosen-missing' }, node: ok('node'),
    gitVersion: version, nodeVersion: version, shell: { path: '/bin/zsh', launchable: true }, controlPlaneReady: true, mcpServerReady: false,
  });
  assert.equal(chosenGone[0].state, 'problem');
  assert.equal(chosenGone[0].path, '/gone/git');
  assert.match(chosenGone[3].fix, /重新安装/);
});

test('service: a failed config write keeps the old choice', async (t) => {
  const root = await tempRoot(t, 'aha-b2-config-');
  const autoDir = join(root, 'auto');
  const auto = await program(autoDir, programName('codex'));
  const chosen = await program(join(root, 'picked'), programName('codex'));
  const blocker = await program(root, 'not-a-folder', 'x');
  const service = new LocalToolsService({ env: () => isolatedEnv(root, [autoDir]), probeNpmPrefix: false, systemLocations: false });
  service.configure({ configFile: join(blocker, 'local-tools.json') });
  await assert.rejects(service.choose('codex', chosen));
  const after = service.get('codex');
  assert.deepEqual([after.path, after.source], [auto, 'auto']);
});

// ------------------------------------------------------------------ IPC

test('ipc: new channels are person-only, strictly validated, and the renderer never names a program or URL', async (t) => {
  const root = await tempRoot(t, 'aha-b2-ipc-');
  const autoDir = join(root, 'auto');
  await program(autoDir, programName('codex'));
  await program(autoDir, programName('pi'));
  await program(join(root, 'node'), programName('node'));
  const service = new LocalToolsService({ env: () => isolatedEnv(root, [autoDir, join(root, 'node')]), probeNpmPrefix: false, systemLocations: false });
  service.configure({ configFile: join(root, 'local-tools.json') });

  const handlers = new Map();
  t.mock.method(ipcMain, 'handle', (channel, fn) => handlers.set(channel, fn));
  const sent = [];
  const contents = (id) => ({ id, isDestroyed: () => false, send: (channel, payload) => sent.push({ id, channel, payload }) });
  t.mock.method(webContents, 'getAllWebContents', () => [contents(7), contents(9)]);

  const runs = [];
  const checks = new ToolChecksService({
    tools: service,
    run: async (command) => {
      runs.push(command.args.join(' '));
      return command.args.includes('--version') ? result('0.179.0') : result('Logged in using ChatGPT');
    },
  });
  t.after(() => checks.dispose());
  const terminals = [];
  let closeTerminal;
  const opened = [];
  const copied = [];
  let accountCalls = 0;
  let accountGate;
  const gate = new Promise((resolve) => { accountGate = resolve; });
  process.env.AHA_B2_TEST_SECRET = 'should-not-leak';
  t.after(() => { delete process.env.AHA_B2_TEST_SECRET; });
  const ipc = registerLocalToolsIpc({
    isPersonSender: (id) => id === 7,
    drivers: () => [{ id: 'codex', capabilities: { orchestration: true } }, { id: 'pi', capabilities: { orchestration: false } }],
    controlPlaneReady: () => true,
    service, checks,
    shellPath: () => process.execPath,
    terminalScriptDir: join(root, 'scripts'),
    openTerminal: (request) => {
      terminals.push(request);
      return { closed: new Promise((resolve) => { closeTerminal = resolve; }) };
    },
    openExternal: async (url) => { opened.push(url); },
    writeClipboard: (value) => copied.push(value),
    codexAccount: () => ({
      readAccount: async () => { accountCalls++; await gate; return { type: 'chatgpt', email: 'person@example.com', planType: 'plus', workspaceName: null }; },
      readRateLimits: async () => { throw new Error('fetch failed: ETIMEDOUT'); },
    }),
    home: () => root,
  });
  t.after(() => ipc.dispose());
  const call = (name, payload, sender = 7) => handlers.get(`local-tools:${name}`)({ sender: { id: sender } }, payload);

  for (const [name, payload] of [['meta', {}], ['checks', {}], ['environment', {}], ['open-terminal', { id: 'codex', action: 'login' }],
    ['open-guide', { id: 'codex', link: 'docs' }], ['copy', { id: 'codex', what: 'path' }], ['codex-account', {}]]) {
    assert.equal((await call(name, payload, 9)).ok, false, `${name} refuses other windows`);
  }
  assert.equal(terminals.length + opened.length + copied.length + accountCalls, 0);

  for (const [name, payload] of [
    ['open-terminal', { id: 'codex', action: 'rm' }],
    ['open-terminal', { id: 'git', action: 'open' }],
    ['open-terminal', { id: 'codex', action: 'login', program: 'C:/evil.exe' }],
    ['open-terminal', { id: 'codex', action: 'login', args: ['--x'] }],
    ['open-guide', { id: 'codex', link: 'docs', url: 'https://evil.example' }],
    ['open-guide', { id: 'git', link: 'docs' }],
    ['copy', { id: 'codex', what: 'install', index: 99 }],
    ['copy', { id: 'codex', what: 'text', value: 'x' }],
    ['checks', { ids: ['bash'] }],
    ['checks', { kinds: ['token'] }],
  ]) {
    assert.equal((await call(name, payload)).ok, false, `${name} ${JSON.stringify(payload)} is refused`);
  }
  assert.equal(terminals.length + opened.length + copied.length, 0);

  const meta = await call('meta', {});
  const codexMeta = meta.clis.find((cli) => cli.id === 'codex');
  assert.ok(codexMeta.terminalActions.includes('logout') && codexMeta.appUsage);
  assert.deepEqual(meta.clis.find((cli) => cli.id === 'pi').terminalActions, ['open']);

  sent.length = 0;
  const first = await call('checks', { ids: ['codex'] });
  assert.equal(first.ok, true);
  assert.equal(typeof first.revision, 'number');
  await waitFor(() => !checks.busy(), 'ipc checks');
  await waitFor(() => sent.some((m) => m.channel === 'local-tools:checks-changed'), 'checks broadcast');
  const broadcast = sent.filter((m) => m.channel === 'local-tools:checks-changed').at(-1);
  assert.ok(sent.every((m) => m.id === 7), 'only person windows hear about checks');
  assert.equal(broadcast.payload.environment.length, 4);
  assert.ok(broadcast.payload.revision >= first.revision);
  assert.equal(broadcast.payload.checks.find((entry) => entry.id === 'codex').version.version, '0.179.0');

  const unconfirmed = await call('open-terminal', { id: 'codex', action: 'logout' });
  assert.equal(unconfirmed.ok, false);
  assert.match(unconfirmed.error, /确认/);
  assert.equal(terminals.length, 0, 'sign-out needs the person to confirm first');
  assert.equal((await call('open-terminal', { id: 'pi', action: 'login' })).ok, false, 'Pi has no shell login');

  const runsBefore = runs.length;
  const logout = await call('open-terminal', { id: 'codex', action: 'logout', confirmed: true });
  assert.deepEqual(logout, { ok: true, tracksClose: true });
  const [request] = terminals;
  assert.equal(request.program, service.get('codex').path);
  assert.deepEqual(request.args, ['logout']);
  assert.equal(request.home, root);
  assert.ok(!Object.keys(request.env).some((key) => key.startsWith('AHA_')), 'no app variables or tokens reach the terminal');
  assert.ok(sent.some((m) => m.channel === 'local-tools:terminal' && m.payload.state === 'opened'));
  closeTerminal();
  await waitFor(() => sent.some((m) => m.channel === 'local-tools:terminal' && m.payload.state === 'closed'), 'terminal closed');
  await waitFor(() => runs.length > runsBefore && !checks.busy(), 'auth recheck after the window closed');
  assert.equal(runs.at(-1), 'login status');

  const beforeCancel = runs.length;
  assert.equal((await call('open-terminal', { id: 'codex', action: 'login' })).ok, true);
  // Closing the window without signing in cancels the action; it still triggers a fresh check.
  closeTerminal();
  await waitFor(() => runs.length > beforeCancel && !checks.busy(), 'auth recheck after login was canceled');
  assert.equal(runs.at(-1), 'login status');

  const piOpen = await call('open-terminal', { id: 'pi', action: 'open' });
  assert.equal(piOpen.ok, true);
  assert.match(terminals.at(-1).note, /\/login/);

  assert.deepEqual(await call('open-guide', { id: 'codex', link: 'install' }), { ok: true });
  assert.match(opened.at(-1), /^https:\/\//);
  assert.deepEqual(await call('open-guide', { id: 'node', link: 'install' }), { ok: true });
  assert.match(opened.at(-1), /nodejs\.org/);
  assert.deepEqual(await call('copy', { id: 'codex', what: 'install', index: 0 }), { ok: true });
  assert.match(copied.at(-1), /@openai\/codex/);

  const pending = [call('codex-account', {}), call('codex-account', {})];
  await new Promise((resolve) => setTimeout(resolve, 20));
  accountGate();
  const [a, b] = await Promise.all(pending);
  assert.equal(accountCalls, 1, 'two clicks share one read');
  assert.equal(a.summary.account.email, 'p***@e***.com');
  assert.ok(!JSON.stringify(a).includes('person@'), 'the email is masked before it leaves the host');
  assert.equal(a.summary.limits, null);
  assert.match(a.summary.limitsError, /网络不可用或超时/);
  assert.equal(b.ok, true);

  const env = await call('environment', {});
  assert.deepEqual(env.environment.map((item) => item.id), ['git', 'node', 'shell', 'mcp']);
  assert.equal(env.environment[0].state, 'missing');

  const chosen = await program(join(root, 'picked'), programName('codex'));
  await service.choose('codex', chosen);
  await rm(chosen);
  const before = terminals.length;
  const gone = await call('open-terminal', { id: 'codex', action: 'login' });
  assert.equal(gone.ok, false);
  assert.match(gone.error, /已不存在/);
  assert.equal(terminals.length, before, 'a missing chosen program is never swapped for the one on PATH');
});

test('R02 Mac default login exports the effective home without copying other CLI variables',async t=>{
  const requests=[];
  const {call}=ipcFixture(t,{ platform:'darwin', codexAuth:{ revision:()=>undefined, env:()=>({TEST_PRIVATE:'SYNTHETIC_PRIVATE'}) },
    openTerminal:req=>{requests.push(req);return {closed:null};} });
  assert.equal((await call('open-terminal',{id:'codex',action:'login'})).ok,true);
  const [request]=requests;
  assert.equal(request.codexHome,process.env.CODEX_HOME??join(process.env.HOME||request.home,'.codex'));
  assert.equal(request.env.CODEX_HOME,request.codexHome);
  assert.equal(request.env.TEST_PRIVATE,undefined);
});

test('B08 agy login, switch, logout, terminal close and recheck revoke views without granting online checks',async t=>{
  const invalidated=[];
  let close;
  const {call,runs}=ipcFixture(t,{ accountChanged:id=>invalidated.push(id),
    openTerminal:()=>({closed:new Promise(resolve=>{close=resolve;})}) });
  for(const action of ['login','switch-account','logout','open']){
    const start=invalidated.length;
    assert.equal((await call('open-terminal',{id:'antigravity',action,confirmed:true})).ok,true);
    assert.equal(invalidated.length,start+1);
    close();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(invalidated.length,start+2);
  }
  await call('checks',{ids:['antigravity'],kinds:['version','auth'],force:true});
  assert.equal(invalidated.length,8,'a version rescan does not check the agy login');
  assert.ok(invalidated.every(id=>id==='antigravity'));
  assert.equal(runs.filter(r=>r.args.includes('--status')).length,0);
  await call('checks',{ids:['antigravity'],kinds:['auth'],force:true,manual:true});
  assert.equal(invalidated.length,9);
  assert.equal(runs.filter(r=>r.args.includes('--status')).length,1);
});
