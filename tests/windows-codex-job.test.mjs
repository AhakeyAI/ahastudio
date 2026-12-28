import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  findWindowsCsc,
  quoteWindowsArgument,
  resolveWindowsJobLauncher,
  spawnWindowsCodexJob,
  spawnWindowsCodexJobWithLauncher,
  unpackAsarPath,
} from '../dist-electron/orchestration/windows-codex-job.js';

function collectProcess(child, stdinText) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    if (stdinText !== undefined) {
      child.stdin.end(stdinText);
    } else {
      child.stdin.end();
    }
  });
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitForPidExit(pid, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await delay(50);
  }
  return !isPidAlive(pid);
}

test('unpackAsarPath rewrites app.asar segments to app.asar.unpacked', () => {
  assert.equal(
    unpackAsarPath('C:\\Program Files\\AhaStudio\\resources\\app.asar\\dist-electron\\orchestration\\aha-job-launcher.exe'),
    'C:\\Program Files\\AhaStudio\\resources\\app.asar.unpacked\\dist-electron\\orchestration\\aha-job-launcher.exe',
  );
  assert.equal(
    unpackAsarPath('/opt/ahastudio/resources/app.asar/dist-electron/orchestration/aha-job-launcher.cs'),
    '/opt/ahastudio/resources/app.asar.unpacked/dist-electron/orchestration/aha-job-launcher.cs',
  );
  const devPath = 'C:\\repo\\dist-electron\\orchestration\\aha-job-launcher.exe';
  assert.equal(unpackAsarPath(devPath), devPath);
});

test('quoteWindowsArgument handles spaces, quotes, backslashes, empty strings, and Unicode', () => {
  assert.equal(quoteWindowsArgument('plain'), '"plain"');
  assert.equal(quoteWindowsArgument(''), '""');
  assert.equal(quoteWindowsArgument('hello world'), '"hello world"');
  assert.equal(quoteWindowsArgument('a"b'), '"a\\"b"');
  assert.equal(quoteWindowsArgument('C:\\path\\'), '"C:\\path\\\\"');
  assert.equal(quoteWindowsArgument('a\\"b'), '"a\\\\\\"b"');
  assert.equal(quoteWindowsArgument('中文 参数'), '"中文 参数"');
});

test('findWindowsCsc prefers Framework64 and falls back to 32-bit Framework', () => {
  const root = 'C:\\Windows';
  const csc64 = win32.join(root, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const csc32 = win32.join(root, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');

  assert.equal(findWindowsCsc(root, (p) => p === csc64 || p === csc32), csc64);
  assert.equal(findWindowsCsc(root, (p) => p === csc32), csc32);
  assert.equal(findWindowsCsc(root, () => false), null);
});

test('resolveWindowsJobLauncher follows Level 1 -> Level 2 (cached atomic compile) -> Level 3 (powershell)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-resolve-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Level 1: prebuilt exe exists.
  const prebuiltExe = join(dir, 'prebuilt.exe');
  writeFileSync(prebuiltExe, 'fake-exe');
  let compileCalls = 0;
  const level1 = resolveWindowsJobLauncher({
    prebuiltExePath: prebuiltExe,
    sourcePaths: [],
    cacheDir: dir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: () => { compileCalls += 1; },
  });
  assert.deepEqual(level1, { kind: 'prebuilt', exePath: prebuiltExe });
  assert.equal(compileCalls, 0);

  // Level 2: prebuilt missing -> compile atomically into content-hashed cache and reuse on next call.
  const sourceCs = join(dir, 'aha-job-launcher.cs');
  const cacheDir = join(dir, 'cache');
  writeFileSync(sourceCs, '// launcher source v1\n', 'utf8');
  const compileOutputs = [];
  const level2First = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: (_csc, _src, outExe) => {
      compileCalls += 1;
      compileOutputs.push(outExe);
      assert.match(outExe, /\.tmp\.exe$/, 'Level-2 compile must target a temporary file before atomic rename');
      writeFileSync(outExe, 'compiled-v1');
    },
  });
  assert.equal(level2First.kind, 'compiled');
  assert.match(level2First.exePath, /aha-job-launcher-[a-f0-9]{16}\.exe$/);
  assert.equal(existsSync(level2First.exePath), true);
  assert.equal(compileCalls, 1);
  assert.deepEqual(readdirSync(cacheDir).filter((name) => name.endsWith('.tmp.exe')), []);

  // Second resolution with unchanged source must hit the content-hashed cache without recompiling.
  const level2Second = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: () => { compileCalls += 1; },
  });
  assert.deepEqual(level2Second, level2First);
  assert.equal(compileCalls, 1);

  // Changing the source invalidates the hash and compiles a fresh target.
  writeFileSync(sourceCs, '// launcher source v2\n', 'utf8');
  const level2Updated = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: (_csc, _src, outExe) => {
      compileCalls += 1;
      writeFileSync(outExe, 'compiled-v2');
    },
  });
  assert.equal(level2Updated.kind, 'compiled');
  assert.notEqual(level2Updated.exePath, level2First.exePath);
  assert.equal(compileCalls, 2);

  // Level 3: fallback to PowerShell when csc.exe is unavailable or compilation throws.
  const noCsc = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir: join(dir, 'cache-no-csc'),
    cscPath: null,
  });
  assert.deepEqual(noCsc, { kind: 'powershell' });

  const failCacheDir = join(dir, 'cache-fail');
  const compileFailed = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir: failCacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: (_csc, _src, outExe) => {
      writeFileSync(outExe, 'partial');
      throw new Error('simulated csc failure');
    },
  });
  assert.deepEqual(compileFailed, { kind: 'powershell' });
  assert.deepEqual(readdirSync(failCacheDir).filter((name) => name.endsWith('.tmp.exe')), []);

  const missingSource = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [join(dir, 'nonexistent.cs')],
    cacheDir: join(dir, 'cache-no-src'),
    cscPath: 'C:\\fake\\csc.exe',
  });
  assert.deepEqual(missingSource, { kind: 'powershell' });
});

test('Windows: build produces prebuilt aha-job-launcher.exe and spawnWindowsCodexJob selects it', {
  skip: process.platform !== 'win32',
}, () => {
  const resolved = resolveWindowsJobLauncher();
  assert.equal(resolved.kind, 'prebuilt', `expected prebuilt launcher, got ${JSON.stringify(resolved)}`);
  assert.equal(existsSync(resolved.exePath), true);
  assert.match(resolved.exePath, /aha-job-launcher\.exe$/i);
});

test('Windows: prebuilt launcher forwards stdio, exit codes, complex args, and strips AHA_PILOT_JOB_* env', {
  skip: process.platform !== 'win32',
}, async () => {
  const probeScript = `
    let input = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { input += c; });
    process.stdin.on('end', () => {
      const leaked = Object.keys(process.env).filter((k) => /^AHA_PILOT_JOB_/i.test(k));
      process.stderr.write('STDERR_MARKER:测试\\n');
      process.stdout.write(JSON.stringify({
        args: process.argv.slice(1),
        stdin: input,
        custom: process.env.AHA_TEST_CUSTOM,
        leaked,
      }));
    });
  `;
  const testArgs = [
    'plain',
    'with spaces',
    'quote"inside',
    'trailing\\slash\\',
    'mixed\\"slashes\\\\',
    '',
    '中文参数 测试 🚀',
  ];
  const child = spawnWindowsCodexJob(
    process.execPath,
    ['-e', probeScript, ...testArgs],
    process.cwd(),
    { ...process.env, AHA_TEST_CUSTOM: 'preserved-value' },
  );
  const stdinPayload = 'hello stdin\n第二行输入\n';
  const result = await collectProcess(child, stdinPayload);

  assert.equal(result.code, 0, `unexpected exit code ${result.code}, stderr=${result.stderr}`);
  assert.match(result.stderr, /STDERR_MARKER:测试/);
  const payload = JSON.parse(result.stdout);
  assert.deepEqual(payload.args, testArgs);
  assert.equal(payload.stdin, stdinPayload);
  assert.equal(payload.custom, 'preserved-value');
  assert.deepEqual(payload.leaked, [], 'AHA_PILOT_JOB_* must never leak into child env');

  // Non-zero exit code propagation.
  const nonZero = await collectProcess(
    spawnWindowsCodexJob(process.execPath, ['-e', 'process.exit(42)'], process.cwd(), process.env),
  );
  assert.equal(nonZero.code, 42);

  // Missing target executable returns exit code 1 with Win32 error message on stderr.
  const missingTarget = await collectProcess(
    spawnWindowsCodexJob('C:\\nonexistent-aha-job-target-99999.exe', [], process.cwd(), process.env),
  );
  assert.equal(missingTarget.code, 1);
  assert.ok(missingTarget.stderr.trim().length > 0, 'missing target should write error message to stderr');
});

test('Windows: killing launcher terminates entire Job Object process tree including grandchild', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-tree-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'grandchild.pid');

  // Child spawns a long-lived grandchild, records its PID, and stays alive.
  const childScript = `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    writeFileSync(process.argv[1], String(grand.pid));
    console.log('READY');
    setInterval(() => {}, 1000);
  `;

  const launcher = spawnWindowsCodexJob(
    process.execPath,
    ['-e', childScript, pidFile],
    dir,
    process.env,
  );
  let grandchildPid = null;
  t.after(() => {
    try { launcher.kill(); } catch {}
    if (grandchildPid && isPidAlive(grandchildPid)) {
      try { process.kill(grandchildPid, 'SIGKILL'); } catch {}
    }
  });

  await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    launcher.stdout.setEncoding('utf8');
    launcher.stderr.setEncoding('utf8');
    launcher.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('READY')) resolve();
    });
    launcher.stderr.on('data', (chunk) => { stderr += chunk; });
    launcher.once('close', (code) => {
      if (!stdout.includes('READY')) {
        reject(new Error(`launcher exited early with code=${code} stderr=${stderr}`));
      }
    });
  });

  grandchildPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0, `invalid grandchild pid: ${grandchildPid}`);
  assert.equal(isPidAlive(grandchildPid), true, 'grandchild should be alive before launcher is killed');

  const closed = new Promise((resolve) => launcher.once('close', resolve));
  launcher.kill();
  await closed;

  const exited = await waitForPidExit(grandchildPid, 5_000);
  assert.equal(exited, true, `grandchild PID ${grandchildPid} survived after launcher exited — Job KILL_ON_JOB_CLOSE broken`);
});

test('Windows: owner process exit causes launcher to exit and terminate its Job tree', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const { spawn } = await import('node:child_process');
  const { pathToFileURL } = await import('node:url');
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-owner-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pidFile = join(dir, 'target.pid');
  const modUrl = pathToFileURL(join(process.cwd(), 'dist-electron', 'orchestration', 'windows-codex-job.js')).href;

  // Run an un-jobbed intermediate owner that spawns a long-lived child via spawnWindowsCodexJob.
  const ownerScript = `
    import { writeFileSync } from 'node:fs';
    import { spawnWindowsCodexJob } from ${JSON.stringify(modUrl)};
    const targetScript = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); console.log('CHILD_READY'); setInterval(() => {}, 1000);";
    const child = spawnWindowsCodexJob(process.execPath, ['-e', targetScript, process.argv[1]], process.cwd(), process.env);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (chunk.includes('CHILD_READY')) process.stdout.write('OWNER_READY\\n');
    });
    setInterval(() => {}, 1000);
  `;

  const owner = spawn(process.execPath, ['--input-type=module', '-e', ownerScript, pidFile], {
    cwd: dir,
    stdio: 'pipe',
    windowsHide: true,
  });
  let targetPid = null;
  t.after(() => {
    try { owner.kill(); } catch {}
    if (targetPid && isPidAlive(targetPid)) {
      try { process.kill(targetPid, 'SIGKILL'); } catch {}
    }
  });

  await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    owner.stdout.setEncoding('utf8');
    owner.stderr.setEncoding('utf8');
    owner.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('OWNER_READY')) resolve();
    });
    owner.stderr.on('data', (chunk) => { stderr += chunk; });
    owner.once('close', (code) => {
      if (!stdout.includes('OWNER_READY')) {
        reject(new Error(`owner exited early with code=${code} stderr=${stderr}`));
      }
    });
  });

  targetPid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(targetPid) && targetPid > 0, `invalid target pid: ${targetPid}`);
  assert.equal(isPidAlive(targetPid), true, 'target child should be alive while owner is running');

  const ownerClosed = new Promise((resolve) => owner.once('close', resolve));
  owner.kill();
  await ownerClosed;

  const targetExited = await waitForPidExit(targetPid, 5_000);
  assert.equal(targetExited, true, `target PID ${targetPid} survived after owner exited — owner watcher broken`);
});

test('Windows: Level-2 csc.exe compiled launcher and Level-3 PowerShell fallback both execute cleanly', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Level 2: force csc.exe compilation into an isolated cache directory and execute it.
  const compiled = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'nonexistent-prebuilt.exe'),
    cacheDir: dir,
  });
  assert.equal(compiled.kind, 'compiled');
  assert.equal(existsSync(compiled.exePath), true);

  const probe = `
    const leaked = Object.keys(process.env).filter((k) => /^AHA_PILOT_JOB_/i.test(k));
    process.stdout.write(JSON.stringify({ ok: true, arg: process.argv[1], leaked }));
  `;
  const level2Run = await collectProcess(
    spawnWindowsCodexJobWithLauncher(compiled, process.execPath, ['-e', probe, 'level2-ok'], process.cwd(), process.env),
  );
  assert.equal(level2Run.code, 0, `Level-2 failed: ${level2Run.stderr}`);
  assert.deepEqual(JSON.parse(level2Run.stdout), { ok: true, arg: 'level2-ok', leaked: [] });

  // Level 3: explicit PowerShell fallback path still works identically.
  const level3Run = await collectProcess(
    spawnWindowsCodexJobWithLauncher({ kind: 'powershell' }, process.execPath, ['-e', probe, 'level3-ok'], process.cwd(), process.env),
  );
  assert.equal(level3Run.code, 0, `Level-3 failed: ${level3Run.stderr}`);
  assert.deepEqual(JSON.parse(level3Run.stdout), { ok: true, arg: 'level3-ok', leaked: [] });
});
