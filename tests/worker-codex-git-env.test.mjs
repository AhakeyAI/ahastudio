import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { launchHeadlessWorkerDriver } from '../dist-electron/agent-drivers/driver-registry.js';
import { createSwarmDriverLauncher } from '../dist-electron/swarm/swarm-drivers.js';
import { createWorkstreamDriverLauncher } from '../dist-electron/workstream/workstream-agent-runner.js';

test('invalid MCP configuration fails before installing worker Git hooks', t => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-invalid-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const mcp = { requiredTool: 'SendMessage', approvedTools: ['bad.name'] };
  const launch = createWorkstreamDriverLauncher({ userDataDir: dir, nodePath: 'node', mcpServerPath: 'stub' });
  assert.throws(() => launch({ cliId: 'codex', cwd: dir, credentials, ...mcp }), /approvedTools/);
  for (const id of ['claude', 'antigravity', 'grok']) {
    assert.throws(() => launchHeadlessWorkerDriver(id, dir, events, { mcp, userDataDir: dir }), /approvedTools/);
  }
  assert.deepEqual(readdirSync(dir), []);
});

const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

function fakeCodex(t, dir) {
  const bin = join(dir, 'bin');
  const entry = join(bin, 'node_modules', '@openai', 'codex', 'bin');
  mkdirSync(entry, { recursive: true });
  const trace = join(dir, 'trace.json').replaceAll('\\', '/');
  const entryJs = join(entry, 'codex.js');
  // The host may already supply GIT_CONFIG_COUNT entries. Read only the guard's appended slots.
  const offset = Number(process.env.GIT_CONFIG_COUNT || 0);
  writeFileSync(entryJs,
    `require('node:fs').writeFileSync(${JSON.stringify(trace)},JSON.stringify({k0:process.env.GIT_CONFIG_KEY_${offset},k1:process.env.GIT_CONFIG_KEY_${offset + 1},v1:process.env.GIT_CONFIG_VALUE_${offset + 1}}));`);
  if (process.platform === 'win32') {
    // where.exe finds the .cmd wrapper and the pilot runs the npm entry point with Node.
    writeFileSync(join(bin, 'codex.cmd'), '@echo off');
  } else {
    // which needs an executable, extensionless codex; the pilot spawns it directly.
    const script = join(bin, 'codex');
    writeFileSync(script, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(entryJs)} "$@"\n`);
    chmodSync(script, 0o755);
  }
  const before = process.env.PATH;
  process.env.PATH = before ? bin + delimiter + before : bin;
  t.after(() => {
    if (before === undefined) delete process.env.PATH;
    else process.env.PATH = before;
  });
}

function gitRepo(dir) {
  for (const args of [['init'], ['remote', 'add', 'origin', 'https://example.invalid/x.git']]) {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  }
}

async function traceEnv(trace) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { return JSON.parse(readFileSync(trace, 'utf8')); } catch {}
    if (Date.now() > deadline) throw new Error('the fake Codex never wrote its environment trace');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

const events = { onTurnStarted() {}, onTurnCompleted() {}, onExit() {}, onRequest: async () => ({ decision: 'decline' }) };
const credentials = { url: 'http://127.0.0.1:1/x', token: 'secret' };

test('a Swarm Codex worker launches with the Git guard environment', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-codex-env-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  gitRepo(dir);
  fakeCodex(t, dir);
  const trace = join(dir, 'trace.json');
  const swarmLauncher = createSwarmDriverLauncher({ mcpServerPath: 'mcp.cjs', nodePath: process.execPath });
  const driver = swarmLauncher({
    cliId: 'codex', cwd: dir, policy: 'full-auto', credentials,
    requiredTool: 'post_message', approvedTools: [], events,
  });
  t.after(() => driver.close().catch(() => {}));
  const env = await traceEnv(trace);
  assert.equal(env.k0, 'core.hooksPath');
  assert.equal(env.k1, 'remote.origin.pushurl');
  assert.equal(env.v1, 'aha-blocked://push-disabled');
});

test('a Workstream Codex worker launches with the Git guard environment', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-codex-env-ws-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  gitRepo(dir);
  fakeCodex(t, dir);
  const trace = join(dir, 'trace.json');
  const wsLauncher = createWorkstreamDriverLauncher({ mcpServerPath: 'mcp.cjs', nodePath: process.execPath });
  const driver = wsLauncher({
    workstreamId: 'ws', agentId: 'a', handle: 'h', role: 'task-agent',
    cliId: 'codex', cwd: dir, policy: 'full-auto', network: false,
    executionScope: 'sandboxed-worker', credentials,
    approvedTools: [], requiredTool: 'SendMessage', developerInstructions: '',
    resumeSessionId: null, events,
  });
  t.after(() => driver.close().catch(() => {}));
  const env = await traceEnv(trace);
  assert.equal(env.k0, 'core.hooksPath');
});
