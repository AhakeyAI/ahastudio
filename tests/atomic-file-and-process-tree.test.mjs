import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  recoverInterruptedGuardedFileOperation,
  removeFileAtomicallyIfUnchanged,
  writeFileAtomically,
  writeFileAtomicallyIfUnchanged,
} from '../dist-electron/persistence/atomic-file-publication.js';
import {
  SPAWN_AGENT_PROCESS_GROUP,
  isProcessTreeAlive,
  killProcessTree,
  markProcessGroupLeader,
} from '../dist-electron/agent-drivers/process-tree.js';

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function leftoverNames(dir) {
  return readdirSync(dir).filter((name) => name.includes('.tmp') || name.includes('.aha-guarded') || name.includes('.link-probe'));
}

test('writeFileAtomically creates and overwrites without temporary siblings', (t) => {
  const dir = tempDir(t, 'aha-atomic-write-');
  const target = join(dir, 'state.json');
  writeFileAtomically(target, 'first');
  assert.equal(readFileSync(target, 'utf8'), 'first');
  writeFileAtomically(target, 'second');
  assert.equal(readFileSync(target, 'utf8'), 'second');
  assert.deepEqual(readdirSync(dir), ['state.json']);
  assert.deepEqual(leftoverNames(dir), []);
});

test('writeFileAtomically failures clean their temporary file', (t) => {
  const dir = tempDir(t, 'aha-atomic-failure-');
  const directoryTarget = join(dir, 'target');
  mkdirSync(directoryTarget);
  assert.throws(() => writeFileAtomically(directoryTarget, 'data'));
  assert.deepEqual(leftoverNames(dir), []);
  assert.deepEqual(readdirSync(dir), ['target']);

  const missingParent = join(dir, 'missing');
  assert.throws(() => writeFileAtomically(join(missingParent, 'state'), 'data'));
  assert.equal(existsSync(missingParent), false);
  assert.deepEqual(leftoverNames(dir), []);
});

test('writeFileAtomicallyIfUnchanged publishes only when the current contents match the expectation', (t) => {
  const dir = tempDir(t, 'aha-atomic-guarded-write-');
  const target = join(dir, 'guarded.txt');

  assert.equal(writeFileAtomicallyIfUnchanged(target, null, 'created'), true);
  assert.equal(readFileSync(target, 'utf8'), 'created');
  assert.deepEqual(leftoverNames(dir), []);

  assert.equal(writeFileAtomicallyIfUnchanged(target, null, 'must-not-write'), false);
  assert.equal(readFileSync(target, 'utf8'), 'created');
  assert.deepEqual(leftoverNames(dir), []);

  assert.equal(writeFileAtomicallyIfUnchanged(target, 'created', 'replaced'), true);
  assert.equal(readFileSync(target, 'utf8'), 'replaced');
  assert.deepEqual(leftoverNames(dir), []);

  assert.equal(writeFileAtomicallyIfUnchanged(target, 'wrong expectation', 'must-not-write'), false);
  assert.equal(readFileSync(target, 'utf8'), 'replaced');
  assert.deepEqual(leftoverNames(dir), []);

  const absent = join(dir, 'absent.txt');
  assert.equal(writeFileAtomicallyIfUnchanged(absent, 'expected', 'must-not-write'), false);
  assert.equal(existsSync(absent), false);
  assert.deepEqual(leftoverNames(dir), []);
  assert.deepEqual(readdirSync(dir).sort(), ['guarded.txt']);
});

test('removeFileAtomicallyIfUnchanged removes a match and restores a mismatch byte-for-byte', (t) => {
  const dir = tempDir(t, 'aha-atomic-remove-');
  const target = join(dir, 'remove.txt');
  writeFileSync(target, 'original');
  assert.equal(removeFileAtomicallyIfUnchanged(target, 'wrong'), false);
  assert.equal(readFileSync(target, 'utf8'), 'original');
  assert.deepEqual(leftoverNames(dir), []);

  assert.equal(removeFileAtomicallyIfUnchanged(target, 'original'), true);
  assert.equal(existsSync(target), false);
  assert.equal(removeFileAtomicallyIfUnchanged(target, 'original'), false);
  assert.deepEqual(leftoverNames(dir), []);
  assert.deepEqual(readdirSync(dir), []);
});

test('interrupted guarded operations restore the held file without overwriting a newer target', (t) => {
  const dir = tempDir(t, 'aha-atomic-recover-');
  const target = join(dir, 'recover.txt');
  const held = `${target}.aha-guarded`;

  writeFileSync(held, 'held-content');
  recoverInterruptedGuardedFileOperation(target);
  assert.equal(readFileSync(target, 'utf8'), 'held-content');
  assert.equal(existsSync(held), false);

  writeFileSync(target, 'target-wins');
  writeFileSync(held, 'held-loses');
  recoverInterruptedGuardedFileOperation(target);
  assert.equal(readFileSync(target, 'utf8'), 'target-wins');
  assert.equal(existsSync(held), false);
  assert.deepEqual(readdirSync(dir), ['recover.txt']);
});

test('guarded write and remove paths recover a stale held file before comparing', (t) => {
  const dir = tempDir(t, 'aha-atomic-stale-held-');
  const target = join(dir, 'stale.txt');
  writeFileSync(`${target}.aha-guarded`, 'held-content');
  assert.equal(writeFileAtomicallyIfUnchanged(target, 'held-content', 'new-content'), true);
  assert.equal(readFileSync(target, 'utf8'), 'new-content');
  assert.deepEqual(readdirSync(dir), ['stale.txt']);

  writeFileSync(`${target}.aha-guarded`, 'new-content');
  assert.equal(removeFileAtomicallyIfUnchanged(target, 'new-content'), true);
  assert.equal(existsSync(target), false);
  assert.deepEqual(readdirSync(dir), []);
});

function waitForExit(child) {
  return child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve()
    : new Promise((resolve) => child.once('exit', resolve));
}

function pidDead(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

async function waitUntil(predicate, attempts = 200) {
  for (let i = 0; i < attempts; i++) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

test('isProcessTreeAlive rejects invalid, exited and huge pids and accepts the current process', async (t) => {
  for (const pid of [0, -1, NaN, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, 0x3ffffffc]) {
    assert.equal(isProcessTreeAlive(pid), false, String(pid));
  }
  assert.equal(isProcessTreeAlive(process.pid), true);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  await waitForExit(child);
  assert.equal(isProcessTreeAlive(child.pid), false);
});

test('killProcessTree signals an unmarked live child once and never signals an exited child', () => {
  const calls = [];
  killProcessTree({ pid: 12345, exitCode: 0, signalCode: null, kill: (signal) => calls.push(signal) });
  assert.deepEqual(calls, []);
  killProcessTree({ pid: 12345, exitCode: null, signalCode: null, kill: (signal) => calls.push(signal) });
  assert.deepEqual(calls, ['SIGKILL']);
});

test('killProcessTree terminates a real child tree according to the platform ownership model', async (t) => {
  const parentSource = `
    const { spawn } = require('node:child_process');
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(String(grandchild.pid));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['-e', parentSource], {
    detached: SPAWN_AGENT_PROCESS_GROUP,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  markProcessGroupLeader(child);
  let grandchildPid = null;
  t.after(() => {
    for (const pid of [child.pid, grandchildPid]) {
      if (!pid) continue;
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  });

  child.stdout.setEncoding('utf8');
  const pidLine = await new Promise((resolve, reject) => {
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += chunk;
      const match = text.match(/\d+/);
      if (match) resolve(match[0]);
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`parent exited before printing grandchild pid: ${text}`)));
  });
  grandchildPid = Number(pidLine);
  assert.ok(Number.isSafeInteger(grandchildPid));
  assert.equal(isProcessTreeAlive(child.pid), true);

  killProcessTree(child);
  await waitForExit(child);
  if (process.platform === 'win32') {
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    assert.equal(await waitUntil(() => !isProcessTreeAlive(child.pid)), true);
    try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
  } else {
    assert.equal(await waitUntil(() => pidDead(grandchildPid)), true);
    assert.equal(await waitUntil(() => !isProcessTreeAlive(child.pid)), true);
  }
});

test('on POSIX a leader exit reaps its still-running process group', { skip: process.platform === 'win32' }, async (t) => {
  const parentSource = `
    const { spawn } = require('node:child_process');
    const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    console.log(String(grandchild.pid));
    process.stdin.once('data', () => process.exit(0));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['-e', parentSource], {
    detached: SPAWN_AGENT_PROCESS_GROUP,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  markProcessGroupLeader(child);
  let grandchildPid = null;
  t.after(() => {
    for (const pid of [child.pid, grandchildPid]) {
      if (!pid) continue;
      try { process.kill(pid, 'SIGKILL'); } catch {}
    }
  });
  child.stdout.setEncoding('utf8');
  const pidLine = await new Promise((resolve, reject) => {
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += chunk;
      const match = text.match(/\d+/);
      if (match) resolve(match[0]);
    });
    child.once('error', reject);
  });
  grandchildPid = Number(pidLine);
  child.stdin.end('x');
  await waitForExit(child);
  assert.equal(await waitUntil(() => pidDead(grandchildPid)), true);
});
