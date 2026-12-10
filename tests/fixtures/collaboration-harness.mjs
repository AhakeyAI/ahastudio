import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const hubRoot = process.env.AHASTUDIO_HUB_WORKTREE ?? resolve(here, '../../../hub-dispatch');
const hubFixture = join('services', 'remote', 'tests', 'station_collaboration_fixture.py');
const python = process.env.COLLABORATION_PYTHON ?? join(homedir(), '.codex', 'worktrees',
  'collaboration-baseline-upload', 'station-ctrl', 'runtime', 'etrnal-integration-2026-10-26',
  'verification-env', 'Scripts', 'python.exe');
const electron = createRequire(import.meta.url)('electron');
export const fixtureAvailable = existsSync(join(hubRoot, hubFixture)) && existsSync(python) &&
  existsSync(electron) && process.platform === 'win32';

function spawnFixture(command, args, cwd, stdio, environment) {
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1', ...environment };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(command, args, { cwd, env, windowsHide: true, stdio });
  const exited = new Promise(resolve => {
    child.once('exit', resolve);
    child.once('error', resolve);
  });
  return { child, exited };
}

function childLines(t, process, input, output) {
  const lines = createInterface({ input: output })[Symbol.asyncIterator]();
  input.on('error', () => {});
  const close = async () => {
    input.end();
    const timer = setTimeout(() => process.child.kill(), 4_000);
    try { await process.exited; } finally { clearTimeout(timer); }
  };
  t.after(close);
  return {
    close,
    write(value) { input.write(value + '\n'); },
    async reply(predicate) {
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw new Error('Collaboration fixture closed before reply');
        let message;
        try { message = JSON.parse(value); } catch { continue; }
        if (predicate(message)) return message;
      }
    },
  };
}

export async function startHub(t, { empty = false, sourceRoot = hubRoot } = {}) {
  const args = ['-B', hubFixture, ...(empty ? ['--empty'] : [])];
  const child = spawnFixture(python, args, sourceRoot, ['pipe', 'pipe', 'ignore']);
  const process = childLines(t, child, child.child.stdin, child.child.stdout);
  const { url, owner, token } = await process.reply(message => message.ready);
  return {
    account: { hubUrl: url, ownerId: owner }, token,
    async restart() {
      process.write('restart');
      await process.reply(message => message.restarted);
    },
  };
}

export async function startDevice(t, profile, environment) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const channel = once(server, 'connection');
  const child = spawnFixture(electron, [join(here, 'collaboration-electron.cjs'), profile,
    String(server.address().port)], undefined, 'ignore', environment);
  let socket;
  try {
    [socket] = await Promise.race([channel,
      child.exited.then(() => { throw new Error('Electron exited before opening the test channel'); })]);
  } finally { server.close(); }
  const process = childLines(t, child, socket, socket);
  await process.reply(message => message.ready);
  let nextId = 0;
  return {
    close: process.close,
    async kill() { child.child.kill(); await child.exited; },
    async call(method, ...args) {
      const id = ++nextId;
      process.write(JSON.stringify({ id, method, args }));
      const response = await process.reply(message => message.id === id);
      if ('error' in response) throw Object.assign(new Error(response.error), {
        status: response.status, code: response.code,
      });
      return response.value;
    },
  };
}

export async function until(read, predicate = Boolean, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await read();
    if (predicate(value)) return value;
    if (Date.now() >= deadline) break;
    await delay(50);
  }
  assert.fail('Collaboration fixture did not reach expected state');
}

export async function cleanupTerminalFixture(root, daemonDir, devices) {
  await Promise.allSettled(devices.map(device => device?.close()));
  const { TerminalClient } = await import('../../dist-electron/terminal-daemon/client.js');
  const client = await TerminalClient.connect(daemonDir).catch(() => undefined);
  if (client) {
    try {
      for (const row of await client.inventory()) {
        if (row.exited) continue;
        await client.attach(row.terminalId);
        await client.terminate(row.terminalId);
      }
    } finally { client.disconnect(); }
    for (let retry = 0; retry < 50; retry++) {
      try { process.kill(client.descriptor.pid, 0); } catch { break; }
      await delay(100);
    }
  }
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
