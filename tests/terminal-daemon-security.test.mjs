import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { endpointFor, prepareDataDir } from '../dist-electron/terminal-daemon/storage.js';
import { ensureTerminalDaemon } from '../dist-electron/terminal-daemon/launcher.js';
import { join, resolve } from 'node:path';

const execute = promisify(execFile);
test('startup rejects connections before security setup and releases the endpoint on ACL failure', {
  timeout: 20_000,
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aha acl gate 中文 '));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await execute(process.execPath, [resolve('tests/fixtures/terminal-daemon-security.mjs'), dataDir], {
    windowsHide: true, timeout: 15_000,
  });
  assert.deepEqual(JSON.parse(await readFile(join(dataDir, 'result.json'), 'utf8')), {
    preReadyRejected: true, aclFailureClosed: true,
  });
});

test('concurrent Unix launchers recover a stale socket and reach the same daemon', {
  skip: process.platform === 'win32', timeout: 20000,
}, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aha-stale-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await prepareDataDir(dataDir);
  const stale = fork('--eval', ["require('node:net').createServer().listen(process.argv[1], () => process.send('ready'))", endpointFor(dataDir)],
    { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  await once(stale, 'message');
  const exited = once(stale, 'exit');
  stale.kill('SIGKILL');
  await exited;
  const opts = { dataDir, runtimePath: process.execPath };
  const clients = await Promise.all([ensureTerminalDaemon(opts), ensureTerminalDaemon(opts)]);
  try {
    assert.equal(clients[0].descriptor.instanceId, clients[1].descriptor.instanceId);
    assert.deepEqual(await clients[0].inventory(), []);
  } finally {
    for (const client of clients) client.disconnect();
  }
});

test('PowerShell constrained language rejects the ACL helper rather than bypassing it', {
  skip: process.platform !== 'win32', timeout: 15_000,
}, async () => {
  const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const helper = resolve('electron/terminal-daemon/windows-pipe-acl.ps1').replaceAll("'", "''");
  await assert.rejects(execute(powershell, ['-NoProfile', '-NonInteractive', '-Command',
    `$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'; & '${helper}' -PipeName '\\\\.\\pipe\\aha-unavailable-test'`,
  ], { windowsHide: true, timeout: 10_000 }), error => error.code !== 0 && /Add-Type/.test(error.stderr));
});
