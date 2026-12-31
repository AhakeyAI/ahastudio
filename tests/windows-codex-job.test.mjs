import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { compileWindowsJobLauncher } from '../scripts/copy-preloads.mjs';
import {
  defaultWindowsJobLauncherCacheDir,
  findWindowsCsc,
  quoteWindowsArgument,
  resetWindowsJobLauncherCacheForTests,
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

test('defaultWindowsJobLauncherCacheDir prefers LOCALAPPDATA, falls back to homedir, then tmpdir', () => {
  assert.equal(
    defaultWindowsJobLauncherCacheDir(
      { LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' },
      () => 'C:\\Users\\alice',
      () => 'C:\\Temp',
    ),
    join('C:\\Users\\alice\\AppData\\Local', 'AhaStudio', 'launcher-cache'),
  );
  assert.equal(
    defaultWindowsJobLauncherCacheDir(
      { LOCALAPPDATA: '   ' },
      () => '/home/alice',
      () => '/tmp',
    ),
    join('/home/alice', '.ahastudio', 'launcher-cache'),
  );
  assert.equal(
    defaultWindowsJobLauncherCacheDir(
      {},
      () => { throw new Error('no home'); },
      () => '/tmp',
    ),
    join('/tmp', 'ahastudio-launcher-cache'),
  );
});

test('resolveWindowsJobLauncher follows Level 1 -> Level 2 (cached atomic compile) -> Level 3 (powershell)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-resolve-'));
  t.after(() => {
    resetWindowsJobLauncherCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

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

  // Level 2: prebuilt missing -> compile atomically into 32-hex content-hashed cache with .sha256 sidecar.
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
  assert.match(level2First.exePath, /aha-job-launcher-[a-f0-9]{32}\.exe$/);
  assert.equal(existsSync(level2First.exePath), true);
  assert.equal(existsSync(`${level2First.exePath}.sha256`), true);
  assert.equal(
    readFileSync(`${level2First.exePath}.sha256`, 'utf8').trim(),
    createHash('sha256').update('compiled-v1').digest('hex'),
  );
  assert.equal(compileCalls, 1);
  assert.deepEqual(readdirSync(cacheDir).filter((name) => name.includes('.tmp.')), []);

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
  assert.deepEqual(readdirSync(failCacheDir).filter((name) => name.includes('.tmp.')), []);

  const emptyOutputCacheDir = join(dir, 'cache-empty-out');
  const compileEmpty = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir: emptyOutputCacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: (_csc, _src, outExe) => {
      writeFileSync(outExe, '');
    },
  });
  assert.deepEqual(compileEmpty, { kind: 'powershell' });
  assert.deepEqual(readdirSync(emptyOutputCacheDir).filter((name) => name.includes('.tmp.')), []);

  const missingSource = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [join(dir, 'nonexistent.cs')],
    cacheDir: join(dir, 'cache-no-src'),
    cscPath: 'C:\\fake\\csc.exe',
  });
  assert.deepEqual(missingSource, { kind: 'powershell' });
});

test('H1 integrity: rejects 0-byte files, colliding directories, and tampered Level-2 executables', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-integrity-'));
  t.after(() => {
    resetWindowsJobLauncherCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  const sourceCs = join(dir, 'aha-job-launcher.cs');
  const sourceContent = '// integrity check source\n';
  writeFileSync(sourceCs, sourceContent, 'utf8');
  const expectedHash = createHash('sha256').update(sourceContent).digest('hex').slice(0, 32);

  // Level-1 0-byte file and colliding directory must not be accepted as prebuilt.
  const zeroPrebuilt = join(dir, 'zero-prebuilt.exe');
  writeFileSync(zeroPrebuilt, '');
  const dirPrebuilt = join(dir, 'dir-prebuilt.exe');
  mkdirSync(dirPrebuilt);

  const cacheDir = join(dir, 'cache');
  let compileCalls = 0;
  const compileFake = (_csc, _src, outExe) => {
    compileCalls += 1;
    writeFileSync(outExe, `legit-binary-${compileCalls}`);
  };

  const fromZeroPrebuilt = resolveWindowsJobLauncher({
    prebuiltExePath: zeroPrebuilt,
    sourcePaths: [sourceCs],
    cacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: compileFake,
  });
  assert.equal(fromZeroPrebuilt.kind, 'compiled');
  assert.equal(compileCalls, 1);

  const fromDirPrebuilt = resolveWindowsJobLauncher({
    prebuiltExePath: dirPrebuilt,
    sourcePaths: [sourceCs],
    cacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: compileFake,
  });
  assert.equal(fromDirPrebuilt.kind, 'compiled');
  assert.equal(compileCalls, 1, 'valid Level-2 cache hit should not recompile');

  const targetExe = join(cacheDir, `aha-job-launcher-${expectedHash}.exe`);
  const targetSha = `${targetExe}.sha256`;

  // 1) Tampered exe bytes (digest mismatch with .sha256) must force recompile.
  writeFileSync(targetExe, 'tampered-payload');
  const afterTamper = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: compileFake,
  });
  assert.equal(afterTamper.kind, 'compiled');
  assert.equal(compileCalls, 2);
  assert.equal(readFileSync(targetExe, 'utf8'), 'legit-binary-2');
  assert.equal(
    readFileSync(targetSha, 'utf8').trim(),
    createHash('sha256').update('legit-binary-2').digest('hex'),
  );

  // 2) 0-byte cached exe must force recompile.
  writeFileSync(targetExe, '');
  const afterZero = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: compileFake,
  });
  assert.equal(afterZero.kind, 'compiled');
  assert.equal(compileCalls, 3);

  // 3) Colliding directory at targetExe must be cleaned up and recompiled.
  rmSync(targetExe, { force: true });
  mkdirSync(targetExe);
  const afterDirCollision = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: compileFake,
  });
  assert.equal(afterDirCollision.kind, 'compiled');
  assert.equal(compileCalls, 4);
  assert.equal(readFileSync(targetExe, 'utf8'), 'legit-binary-4');

  // 4) Missing sidecar .sha256 must force recompile.
  rmSync(targetSha, { force: true });
  const afterMissingSha = resolveWindowsJobLauncher({
    prebuiltExePath: join(dir, 'missing.exe'),
    sourcePaths: [sourceCs],
    cacheDir,
    cscPath: 'C:\\fake\\csc.exe',
    compile: compileFake,
  });
  assert.equal(afterMissingSha.kind, 'compiled');
  assert.equal(compileCalls, 5);
});

test('H1 self-heal: cachedResolution invalidates when exe disappears or is tampered', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-cached-heal-'));
  t.after(() => {
    resetWindowsJobLauncherCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  const prebuiltExe = join(dir, 'prebuilt.exe');
  const sourceCs = join(dir, 'aha-job-launcher.cs');
  const cacheDir = join(dir, 'cache');
  writeFileSync(prebuiltExe, 'prebuilt-bytes');
  writeFileSync(sourceCs, '// cached heal source\n', 'utf8');

  let compileCalls = 0;
  let allowCompile = true;
  resetWindowsJobLauncherCacheForTests({
    defaultResolveOptions: {
      prebuiltExePath: prebuiltExe,
      sourcePaths: [sourceCs],
      cacheDir,
      cscPath: 'C:\\fake\\csc.exe',
      compile: (_csc, _src, outExe) => {
        compileCalls += 1;
        if (!allowCompile) throw new Error('csc unavailable');
        writeFileSync(outExe, `recompiled-${compileCalls}`);
      },
    },
  });

  // Initial resolution caches Level-1 prebuilt.
  const first = resolveWindowsJobLauncher();
  assert.deepEqual(first, { kind: 'prebuilt', exePath: prebuiltExe });
  assert.equal(compileCalls, 0);

  // Simulate AV quarantine deleting the cached prebuilt exe -> auto-degrades to Level-2.
  rmSync(prebuiltExe, { force: true });
  const second = resolveWindowsJobLauncher();
  assert.equal(second.kind, 'compiled');
  assert.equal(compileCalls, 1);

  // Subsequent call hits cached Level-2 without recompiling.
  const third = resolveWindowsJobLauncher();
  assert.deepEqual(third, second);
  assert.equal(compileCalls, 1);

  // Simulate cache deletion while csc.exe also fails -> auto-degrades to Level-3 PowerShell.
  allowCompile = false;
  rmSync(second.exePath, { force: true });
  const fourth = resolveWindowsJobLauncher();
  assert.deepEqual(fourth, { kind: 'powershell' });
  assert.equal(compileCalls, 2);
});

test('H1 self-heal: spawn ENOENT/EACCES/EBUSY/EPERM invalidates cache, blocks bad path, and degrades', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-spawn-heal-'));
  t.after(() => {
    resetWindowsJobLauncherCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  const prebuiltExe = join(dir, 'prebuilt.exe');
  const sourceCs = join(dir, 'aha-job-launcher.cs');
  const cacheDir = join(dir, 'cache');
  writeFileSync(prebuiltExe, 'prebuilt-bytes');
  writeFileSync(sourceCs, '// spawn heal source\n', 'utf8');

  let nowMs = 1_000_000;
  const spawnedCommands = [];
  const nextErrors = ['EACCES', 'EPERM', null];
  const fakeSpawn = (command) => {
    spawnedCommands.push(command);
    const child = new EventEmitter();
    const errCode = nextErrors.shift();
    if (errCode) {
      queueMicrotask(() => {
        const err = Object.assign(new Error(`simulated ${errCode}`), { code: errCode });
        child.emit('error', err);
      });
    }
    return child;
  };

  resetWindowsJobLauncherCacheForTests({
    now: () => nowMs,
    spawnImpl: fakeSpawn,
    defaultResolveOptions: {
      prebuiltExePath: prebuiltExe,
      sourcePaths: [sourceCs],
      cacheDir,
      cscPath: 'C:\\fake\\csc.exe',
      compile: (_csc, _src, outExe) => {
        writeFileSync(outExe, 'compiled-bytes');
      },
    },
  });

  // 1st spawn uses Level-1 prebuilt and hits EACCES -> error still reaches caller, cache clears, path is blocked.
  const child1 = spawnWindowsCodexJob('node.exe', ['-v'], dir, {});
  const err1 = await new Promise((resolve) => child1.once('error', resolve));
  assert.equal(err1.code, 'EACCES');
  assert.equal(spawnedCommands[0], prebuiltExe);

  // Even though prebuiltExe still exists on disk, next resolution skips the blocked path and uses Level-2.
  const afterPrebuiltFail = resolveWindowsJobLauncher();
  assert.equal(afterPrebuiltFail.kind, 'compiled');

  // 2nd spawn uses Level-2 compiled and hits EPERM -> degrades to Level-3 PowerShell on next spawn.
  const child2 = spawnWindowsCodexJob('node.exe', ['-v'], dir, {});
  const err2 = await new Promise((resolve) => child2.once('error', resolve));
  assert.equal(err2.code, 'EPERM');
  assert.equal(spawnedCommands[1], afterPrebuiltFail.exePath);

  assert.deepEqual(resolveWindowsJobLauncher(), { kind: 'powershell' });

  // 3rd spawn runs PowerShell fallback.
  spawnWindowsCodexJob('node.exe', ['-v'], dir, {});
  assert.match(spawnedCommands[2], /powershell\.exe$/i);

  // After the short blacklist TTL expires, Level-1 is re-probed automatically.
  nowMs += 5 * 60_000 + 1;
  assert.deepEqual(resolveWindowsJobLauncher(), { kind: 'prebuilt', exePath: prebuiltExe });

  // Verify ENOENT and EBUSY also trigger self-heal, while unrelated error codes (EINVAL) do not block.
  const otherCodes = ['EINVAL', 'ENOENT', 'EBUSY'];
  resetWindowsJobLauncherCacheForTests({
    now: () => nowMs,
    spawnImpl: (command) => {
      const child = new EventEmitter();
      const code = otherCodes.shift();
      queueMicrotask(() => {
        child.emit('error', Object.assign(new Error(`simulated ${code} for ${command}`), { code }));
      });
      return child;
    },
    defaultResolveOptions: {
      prebuiltExePath: prebuiltExe,
      sourcePaths: [sourceCs],
      cacheDir,
      cscPath: 'C:\\fake\\csc.exe',
      compile: (_csc, _src, outExe) => {
        writeFileSync(outExe, 'compiled-bytes-2');
      },
    },
  });

  // EINVAL does not invalidate or block Level-1.
  const childInvalid = spawnWindowsCodexJob('node.exe', ['-v'], dir, {});
  const errInvalid = await new Promise((resolve) => childInvalid.once('error', resolve));
  assert.equal(errInvalid.code, 'EINVAL');
  assert.deepEqual(resolveWindowsJobLauncher(), { kind: 'prebuilt', exePath: prebuiltExe });

  // ENOENT blocks Level-1 -> degrades to Level-2.
  const childEnoent = spawnWindowsCodexJob('node.exe', ['-v'], dir, {});
  const errEnoent = await new Promise((resolve) => childEnoent.once('error', resolve));
  assert.equal(errEnoent.code, 'ENOENT');
  assert.equal(resolveWindowsJobLauncher().kind, 'compiled');

  // EBUSY blocks Level-2 -> degrades to Level-3 PowerShell.
  const childEbusy = spawnWindowsCodexJob('node.exe', ['-v'], dir, {});
  const errEbusy = await new Promise((resolve) => childEbusy.once('error', resolve));
  assert.equal(errEbusy.code, 'EBUSY');
  assert.deepEqual(resolveWindowsJobLauncher(), { kind: 'powershell' });
});

test('H1 self-heal: real child_process.spawn ENOENT invalidates and blocks failing launcher path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-real-enoent-'));
  t.after(() => {
    resetWindowsJobLauncherCacheForTests();
    rmSync(dir, { recursive: true, force: true });
  });

  const ghostExe = join(dir, 'ghost-launcher.exe');
  const child = spawnWindowsCodexJobWithLauncher(
    { kind: 'prebuilt', exePath: ghostExe },
    process.execPath,
    ['-v'],
    dir,
    process.env,
  );
  const err = await new Promise((resolve) => child.once('error', resolve));
  assert.equal(err.code, 'ENOENT');

  // Recreate the file at the same path; it stays blocked for the short blacklist window and degrades to powershell.
  writeFileSync(ghostExe, 'reappeared-bad-exe');
  const resolved = resolveWindowsJobLauncher({
    prebuiltExePath: ghostExe,
    sourcePaths: [],
    cscPath: null,
  });
  assert.deepEqual(resolved, { kind: 'powershell' });
});

test('L3 copy-preloads: uses .cs.sha256 content hash instead of mtime (recompiles even when mtime rolls back)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-copy-preloads-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const src = join(dir, 'aha-job-launcher.cs');
  const dest = join(dir, 'out', 'aha-job-launcher.exe');
  const stamp = join(dir, 'out', 'aha-job-launcher.cs.sha256');
  const v1 = '// launcher cs v1\n';
  const v2 = '// launcher cs v2 (reverted commit)\n';
  writeFileSync(src, v1, 'utf8');

  let compiles = 0;
  const fakeCompile = (_csc, sourceFile, outExe) => {
    compiles += 1;
    writeFileSync(outExe, `built-${compiles}:${readFileSync(sourceFile, 'utf8')}`);
  };

  // First build compiles and writes aha-job-launcher.cs.sha256.
  const first = compileWindowsJobLauncher({
    platform: 'win32',
    src,
    dest,
    cscPath: 'C:\\fake\\csc.exe',
    compile: fakeCompile,
  });
  assert.equal(first.compiled, true);
  assert.equal(compiles, 1);
  assert.equal(existsSync(stamp), true);
  assert.equal(readFileSync(stamp, 'utf8').trim(), createHash('sha256').update(v1).digest('hex'));

  // Second build with identical content skips compilation.
  const second = compileWindowsJobLauncher({
    platform: 'win32',
    src,
    dest,
    cscPath: 'C:\\fake\\csc.exe',
    compile: fakeCompile,
  });
  assert.equal(second.compiled, false);
  assert.equal(second.skipped, true);
  assert.equal(compiles, 1);

  // Change .cs content and roll back its mtime to 1 hour BEFORE dest's mtime (simulating git checkout).
  writeFileSync(src, v2, 'utf8');
  const past = new Date(Date.now() - 3_600_000);
  utimesSync(src, past, past);

  const third = compileWindowsJobLauncher({
    platform: 'win32',
    src,
    dest,
    cscPath: 'C:\\fake\\csc.exe',
    compile: fakeCompile,
  });
  assert.equal(third.compiled, true, 'content hash change must recompile even when source mtime is older than dest');
  assert.equal(compiles, 2);
  assert.equal(readFileSync(stamp, 'utf8').trim(), createHash('sha256').update(v2).digest('hex'));
  assert.match(readFileSync(dest, 'utf8'), /^built-2:/);

  // Truncated 0-byte dest must also trigger recompilation even if stamp matches.
  writeFileSync(dest, '');
  const fourth = compileWindowsJobLauncher({
    platform: 'win32',
    src,
    dest,
    cscPath: 'C:\\fake\\csc.exe',
    compile: fakeCompile,
  });
  assert.equal(fourth.compiled, true);
  assert.equal(compiles, 3);
});

test('Windows: build produces prebuilt aha-job-launcher.exe with .cs.sha256 stamp and spawnWindowsCodexJob selects it', {
  skip: process.platform !== 'win32',
}, () => {
  resetWindowsJobLauncherCacheForTests();
  const resolved = resolveWindowsJobLauncher();
  assert.equal(resolved.kind, 'prebuilt', `expected prebuilt launcher, got ${JSON.stringify(resolved)}`);
  assert.equal(existsSync(resolved.exePath), true);
  assert.match(resolved.exePath, /aha-job-launcher\.exe$/i);
  const stampPath = join(process.cwd(), 'dist-electron', 'orchestration', 'aha-job-launcher.cs.sha256');
  const csPath = join(process.cwd(), 'electron', 'orchestration', 'aha-job-launcher.cs');
  assert.equal(existsSync(stampPath), true, 'copy-preloads must write aha-job-launcher.cs.sha256');
  assert.equal(
    readFileSync(stampPath, 'utf8').trim(),
    createHash('sha256').update(readFileSync(csPath)).digest('hex'),
  );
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

test('Windows: L1 prebuilt launcher runs cleanly with ignored stdio handles', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const { spawn } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'aha-job-stdio-ignore-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const markerFile = join(dir, 'ok.txt');

  resetWindowsJobLauncherCacheForTests();
  const resolved = resolveWindowsJobLauncher();
  assert.equal(resolved.kind, 'prebuilt');

  const child = spawn(resolved.exePath, [], {
    cwd: dir,
    windowsHide: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      AHA_PILOT_JOB_FILE: process.execPath,
      AHA_PILOT_JOB_ARGS: [
        process.execPath,
        '-e',
        'require("node:fs").writeFileSync(process.argv[1], "stdio-ignore-ok")',
        markerFile,
      ].map(quoteWindowsArgument).join(' '),
      AHA_PILOT_JOB_OWNER: String(process.pid),
    },
  });
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  });
  assert.equal(exitCode, 0);
  assert.equal(readFileSync(markerFile, 'utf8'), 'stdio-ignore-ok');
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
  // The owner ran in this folder, and Windows can hold it for a moment after the process is gone.
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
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
