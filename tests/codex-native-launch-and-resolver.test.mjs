// Regression tests for Phase 2.4:
// 1. Direct native binary resolution for @openai/codex (modern + legacy + POSIX + fallback)
// 2. ~/.npmrc stat-signature + TTL cache in resolver.ts
// 3. Short-window micro-cache for LocalToolsService.get(..., { fresh: true })
// 4. CodexCatalog.listModels() in-flight dedupe & seedModels()
// 5. codexCatalogClient.sessionModels() concurrent IPC dedupe & cleanup
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agentEnvironment, spawnAgentProcess } from '../dist-electron/agent-drivers/agent-process.js';
import { CODEX_NPM_NATIVE } from '../dist-electron/local-tools/catalog.js';
import { applyLaunchPlanEnv, launchPlanFor, resolveNpmNativePlan } from '../dist-electron/local-tools/launch-plan.js';
import { clearNpmrcPrefixCache, createNpmrcPrefixCache, findCommand, npmrcPrefix } from '../dist-electron/local-tools/resolver.js';
import { LocalToolsService, localTools } from '../dist-electron/local-tools/service.js';
import { launchCodexPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { CodexCatalog } from '../dist-electron/orchestration/codex-catalog.js';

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

async function loadAgentSessionClient() {
  try {
    const { build } = await import('esbuild');
    const bundle = await build({
      stdin: {
        resolveDir: process.cwd(),
        contents: `export { codexCatalogClient } from './src/lib/agent-session-client';`,
      },
      write: false,
      format: 'esm',
      bundle: true,
    });
    return import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'));
  } catch {
    // Fallback for Node 24+ native TS stripping when esbuild is unavailable.
    return import('../src/lib/agent-session-client.ts');
  }
}

test('launch-plan: resolves @openai/codex native binary directly (nested, hoisted, legacy pathPrepend, POSIX, and fallback)', () => {
  const codexShim = 'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
  const entry = 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js';
  const pkgRoot = 'C:\\npm\\node_modules\\@openai\\codex';

  // 1. Modern layout (@openai/codex >= 0.120): nested optionalDependency vendor/<triple>/bin/codex.exe
  const modernNested = 'C:\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\bin\\codex.exe';
  const nestedResult = launchPlanFor('C:\\npm\\codex.cmd', null, {
    read: () => codexShim,
    exists: (p) => p === entry || p === modernNested,
    isDirectory: () => false,
    realpath: (p) => p,
    npmNative: CODEX_NPM_NATIVE,
    platform: 'win32',
    arch: 'x64',
  });
  assert.deepEqual(nestedResult, {
    ok: true,
    plan: {
      kind: 'native',
      file: modernNested,
      args: [],
      env: {
        CODEX_MANAGED_BY_NPM: '1',
        CODEX_MANAGED_PACKAGE_ROOT: pkgRoot,
      },
    },
  }, 'modern nested codex.exe launches directly without requiring node');

  // 2. Legacy layout: hoisted platform subpackage vendor/<triple>/codex/codex.exe + vendor/<triple>/path
  const legacyHoisted = 'C:\\npm\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\codex\\codex.exe';
  const legacyHelperPath = 'C:\\npm\\node_modules\\@openai\\codex-win32-x64\\vendor\\x86_64-pc-windows-msvc\\path';
  const legacyResult = launchPlanFor('C:\\npm\\codex.cmd', 'C:\\node\\node.exe', {
    read: () => codexShim,
    exists: (p) => p === entry || p === legacyHoisted,
    isDirectory: (p) => p === legacyHelperPath,
    realpath: (p) => p,
    npmNative: CODEX_NPM_NATIVE,
    platform: 'win32',
    arch: 'x64',
  });
  assert.deepEqual(legacyResult, {
    ok: true,
    plan: {
      kind: 'native',
      file: legacyHoisted,
      args: [],
      env: {
        CODEX_MANAGED_BY_NPM: '1',
        CODEX_MANAGED_PACKAGE_ROOT: pkgRoot,
      },
      pathPrepend: [legacyHelperPath],
    },
  }, 'legacy vendor/<triple>/codex/codex.exe preserves vendor/<triple>/path via pathPrepend');

  // Verify applyLaunchPlanEnv merges env & prepends PATH without duplicates (case-insensitive on win32)
  const merged = applyLaunchPlanEnv(
    { Path: 'C:\\Windows\\System32', OTHER: 'ok' },
    legacyResult.plan,
    'win32',
  );
  assert.equal(merged.CODEX_MANAGED_BY_NPM, '1');
  assert.equal(merged.CODEX_MANAGED_PACKAGE_ROOT, pkgRoot);
  assert.equal(merged.Path, `${legacyHelperPath};C:\\Windows\\System32`);
  assert.equal(merged.OTHER, 'ok');
  const mergedAgain = applyLaunchPlanEnv(merged, legacyResult.plan, 'win32');
  assert.equal(mergedAgain.Path, merged.Path, 'pathPrepend is idempotent');

  // 3. Missing platform package falls back cleanly to node codex.js (and reports node-missing if node is absent)
  const fallback = launchPlanFor('C:\\npm\\codex.cmd', 'C:\\node\\node.exe', {
    read: () => codexShim,
    exists: (p) => p === entry,
    realpath: (p) => p,
    npmNative: CODEX_NPM_NATIVE,
    platform: 'win32',
    arch: 'x64',
  });
  assert.deepEqual(fallback, {
    ok: true,
    plan: { kind: 'node-script', file: 'C:\\node\\node.exe', args: [entry], entry },
  });
  assert.deepEqual(
    launchPlanFor('C:\\npm\\codex.cmd', null, {
      read: () => codexShim,
      exists: (p) => p === entry,
      realpath: (p) => p,
      npmNative: CODEX_NPM_NATIVE,
      platform: 'win32',
      arch: 'x64',
    }),
    { ok: false, problem: 'node-missing' },
  );

  // 4. POSIX symlink (/usr/local/bin/codex -> .../node_modules/@openai/codex/bin/codex.js)
  const posixEntry = '/usr/local/lib/node_modules/@openai/codex/bin/codex.js';
  const posixNative = '/usr/local/lib/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex';
  const posixResult = launchPlanFor('/usr/local/bin/codex', null, {
    exists: (p) => p === posixNative,
    isDirectory: () => false,
    realpath: (p) => (p === '/usr/local/bin/codex' ? posixEntry : p),
    npmNative: CODEX_NPM_NATIVE,
    platform: 'darwin',
    arch: 'arm64',
  });
  assert.deepEqual(posixResult, {
    ok: true,
    plan: {
      kind: 'native',
      file: posixNative,
      args: [],
      env: {
        CODEX_MANAGED_BY_NPM: '1',
        CODEX_MANAGED_PACKAGE_ROOT: '/usr/local/lib/node_modules/@openai/codex',
      },
    },
  });
});

test('service: codex.cmd launches native codex.exe without Node and falls back to node codex.js when native binary disappears', { skip: !isWin }, async (t) => {
  const root = await tempRoot(t, 'aha-codex-native-svc-');
  const npmDir = join(root, 'npm');
  const nodeDir = join(root, 'node');
  const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const pkgName = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64';

  await program(
    npmDir,
    'codex.cmd',
    '"%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
  );
  const codexJs = await program(join(npmDir, 'node_modules', '@openai', 'codex', 'bin'), 'codex.js', '');
  const nativeExe = await program(
    join(npmDir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', pkgName, 'vendor', triple, 'bin'),
    'codex.exe',
    '',
  );

  // Even without Node on PATH, native codex.exe starts cleanly!
  const env = isolatedEnv(root, [npmDir]);
  let now = 10_000;
  const service = new LocalToolsService({
    env: () => env,
    now: () => now,
    probeNpmPrefix: false,
    systemLocations: false,
  });

  const status = service.get('codex');
  assert.equal(status.problem, null);
  assert.equal(status.launch?.file, nativeExe);
  assert.deepEqual(status.launch?.args, []);
  assert.equal(status.launch?.env?.CODEX_MANAGED_BY_NPM, '1');
  assert.equal(service.launchCommand('codex').file, nativeExe);

  // Removing native codex.exe immediately falls back: without node -> node-missing; with node -> node codex.js
  await rm(nativeExe);
  const missingNode = service.get('codex', { fresh: true });
  assert.equal(missingNode.problem, 'node-missing');
  assert.equal(missingNode.launch, null);

  const nodeExe = await program(nodeDir, 'node.exe', '');
  env.PATH = [npmDir, nodeDir].join(delimiter);
  const fallback = service.get('codex', { fresh: true });
  assert.equal(fallback.problem, null);
  assert.deepEqual(fallback.launch, { file: nodeExe, args: [codexJs] });
});

test('resolver: npmrcPrefix caches by stat signature + TTL and invalidates immediately on edit, create, or delete', async (t) => {
  const root = await tempRoot(t, 'aha-npmrc-cache-');
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const npmrc = join(home, '.npmrc');
  clearNpmrcPrefixCache();
  t.after(() => clearNpmrcPrefixCache());

  const cache = createNpmrcPrefixCache();
  let now = 5_000;
  let reads = 0;
  const { readFileSync } = await import('node:fs');
  const readSpy = (p) => {
    reads += 1;
    return readFileSync(p, 'utf8');
  };

  // Missing file: cached as missing, zero readFile calls
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy, cache }), null);
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy, cache }), null);
  assert.equal(reads, 0, 'missing .npmrc never invokes readFile');

  // Create .npmrc: immediately noticed via stat signature change
  await writeFile(npmrc, 'prefix = ~/my-npm-global\n', 'utf8');
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy, cache }), `${home}/my-npm-global`);
  assert.equal(reads, 1);

  // Cache hit within 2,000 ms TTL skips readFile
  now += 500;
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy, cache }), `${home}/my-npm-global`);
  assert.equal(reads, 1, 'repeated reads within TTL hit cache without reading disk');

  // Modifying .npmrc immediately invalidates even within TTL
  await writeFile(npmrc, 'registry=https://registry.npmjs.org\nprefix="/custom/npm-prefix-v2"\n', 'utf8');
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy, cache }), '/custom/npm-prefix-v2');
  assert.equal(reads, 2, 'edited .npmrc invalidates cache immediately');

  // TTL expiration re-reads even when file is unchanged
  now += 2_001;
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy, cache }), '/custom/npm-prefix-v2');
  assert.equal(reads, 3, 'cache re-reads after TTL expires');

  // Deleting .npmrc immediately invalidates and returns null without reading
  await rm(npmrc);
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy, cache }), null);
  assert.equal(reads, 3);
});

test('L-1: npmrcPrefix normalizes Windows cache keys case-insensitively and isolates custom stat/readFile from shared cache', async (t) => {
  const root = await tempRoot(t, 'aha-npmrc-l1-');
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const npmrc = join(home, '.npmrc');
  await writeFile(npmrc, 'prefix=/real-prefix\n', 'utf8');
  clearNpmrcPrefixCache();
  t.after(() => clearNpmrcPrefixCache());

  // 1. Windows cache key case normalization
  const winCache = createNpmrcPrefixCache();
  let winReads = 0;
  const fakeStat = () => ({ isFile: () => true, dev: 1n, ino: 2n, mtimeNs: 3n, size: 20n });
  const fakeRead = () => {
    winReads += 1;
    return 'prefix=C:\\npm-global\r\n';
  };
  assert.equal(npmrcPrefix('C:\\Users\\Alice', 'win32', { now: () => 1_000, stat: fakeStat, readFile: fakeRead, cache: winCache }), 'C:\\npm-global');
  assert.equal(npmrcPrefix('c:\\users\\alice', 'win32', { now: () => 1_100, stat: fakeStat, readFile: fakeRead, cache: winCache }), 'C:\\npm-global');
  assert.equal(winReads, 1, 'Windows cache keys differing only in case share one slot');

  // 2. Custom readFile/stat without explicit cache never reads or pollutes the shared module cache
  assert.equal(npmrcPrefix(home, process.platform), '/real-prefix');
  assert.equal(
    npmrcPrefix(home, process.platform, {
      stat: fakeStat,
      readFile: () => 'prefix=/stubbed-prefix\n',
    }),
    '/stubbed-prefix',
    'custom stat/readFile bypasses shared module cache instead of returning cached real value',
  );
  assert.equal(
    npmrcPrefix(home, process.platform),
    '/real-prefix',
    'custom stat/readFile never pollutes the shared module cache',
  );
});

test('L-2: resolveNpmNativePlan rejects non-launchable POSIX candidates when deps.exists is not mocked', async (t) => {
  const root = await tempRoot(t, 'aha-posix-launchable-');
  const pkgRoot = join(root, 'node_modules', '@openai', 'codex');
  const entry = join(pkgRoot, 'bin', 'codex.js');
  await program(join(pkgRoot, 'bin'), 'codex.js', '#!/usr/bin/env node\n', 0o755);

  // A directory at vendor/<triple>/bin/codex exists on disk (existsSync=true) but is NOT a launchable file.
  const dirCandidate = join(pkgRoot, 'node_modules', '@openai', 'codex-linux-x64', 'vendor', 'x86_64-unknown-linux-musl', 'bin', 'codex');
  await mkdir(dirCandidate, { recursive: true });
  assert.equal(
    resolveNpmNativePlan(entry, CODEX_NPM_NATIVE, { platform: 'linux', arch: 'x64' }),
    null,
    'non-file directory at POSIX binary path is rejected by isLaunchableFile',
  );

  // On real POSIX, a regular file missing +x is also rejected until chmod 0o755.
  if (!isWin) {
    await rm(dirCandidate, { recursive: true, force: true });
    await writeFile(dirCandidate, '#!/bin/sh\n', { mode: 0o644 });
    assert.equal(
      resolveNpmNativePlan(entry, CODEX_NPM_NATIVE, { platform: 'linux', arch: 'x64' }),
      null,
      'POSIX binary without execute bit falls back instead of failing with EACCES',
    );
    await chmod(dirCandidate, 0o755);
    const resolved = resolveNpmNativePlan(entry, CODEX_NPM_NATIVE, { platform: 'linux', arch: 'x64' });
    assert.equal(resolved?.file, dirCandidate);
  }
});

test('H-1: agentEnvironment, spawnAgentProcess, and launchCodexPilot wire applyLaunchPlanEnv with caller overrides and AHA hygiene', async (t) => {
  const root = await tempRoot(t, 'aha-h1-launch-env-');
  const vendorPath = join(root, 'vendor-path');
  const pkgRoot = join(root, 'codex-pkg');

  // 1. agentEnvironment applies launch.env + pathPrepend, lets extra override, and strips AHA_/envToDelete
  const built = agentEnvironment(
    { CODEX_MANAGED_BY_NPM: 'caller-override', CUSTOM_FLAG: '1' },
    ['DROP_ME'],
    {
      env: {
        CODEX_MANAGED_BY_NPM: '1',
        CODEX_MANAGED_PACKAGE_ROOT: pkgRoot,
        DROP_ME: 'should-be-dropped',
        AHA_SECRET: 'must-not-leak',
      },
      pathPrepend: [vendorPath],
    },
  );
  assert.equal(built.CODEX_MANAGED_BY_NPM, 'caller-override', 'caller extra env overrides launch default');
  assert.equal(built.CODEX_MANAGED_PACKAGE_ROOT, pkgRoot);
  assert.equal(built.CUSTOM_FLAG, '1');
  assert.equal(built.DROP_ME, undefined, 'envToDelete strips matching keys from launch env too');
  assert.equal(built.AHA_SECRET, undefined, 'AHA_* keys never leak from launch env');
  assert.equal((built.PATH ?? '').split(delimiter)[0], vendorPath, 'launch pathPrepend sits at front of PATH');

  // 2. spawnAgentProcess passes launch.env & launch.pathPrepend to the real child process
  const spawnOut = join(root, 'spawn-env.json');
  const dumpScript = `require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ managed: process.env.CODEX_MANAGED_BY_NPM ?? null, root: process.env.CODEX_MANAGED_PACKAGE_ROOT ?? null, pathHead: (process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':')[0], aha: process.env.AHA_LEAK ?? null, extra: process.env.CALLER_EXTRA ?? null }));`;
  t.mock.method(localTools, 'launchCommand', () => ({
    file: process.execPath,
    args: ['-e', dumpScript, spawnOut],
    env: { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: pkgRoot, AHA_LEAK: 'nope' },
    pathPrepend: [vendorPath],
  }));
  const child = spawnAgentProcess({
    command: 'codex',
    args: [],
    cwd: root,
    env: { CALLER_EXTRA: 'from-caller' },
  });
  await new Promise((resolve, reject) => {
    child.once('close', resolve);
    child.once('error', reject);
  });
  const spawnEnv = JSON.parse(await readFile(spawnOut, 'utf8'));
  assert.deepEqual(spawnEnv, {
    managed: '1',
    root: pkgRoot,
    pathHead: vendorPath,
    aha: null,
    extra: 'from-caller',
  });

  // 3. launchCodexPilot applies codex.launch env & pathPrepend and lets options.env override
  const pilotOut = join(root, 'pilot-env.json');
  t.mock.method(localTools, 'get', (id) => ({
    id,
    kind: 'cli',
    label: 'Codex',
    command: 'codex',
    path: process.execPath,
    source: 'auto',
    chosenPath: null,
    foundBy: 'path',
    launch: {
      file: process.execPath,
      args: ['-e', dumpScript, pilotOut],
      env: { CODEX_MANAGED_BY_NPM: '1', CODEX_MANAGED_PACKAGE_ROOT: pkgRoot },
      pathPrepend: [vendorPath],
    },
    problem: null,
    problemText: null,
    checkedAt: Date.now(),
  }));
  let exited;
  const exitDone = new Promise((resolve) => { exited = resolve; });
  const pilot = launchCodexPilot({
    cwd: root,
    env: { CODEX_MANAGED_BY_NPM: 'explicit', CALLER_EXTRA: 'pilot-opt' },
    events: {
      onTurnStarted: () => {},
      onTurnCompleted: () => {},
      onExit: () => exited(),
      onRequest: async () => ({ decision: 'decline' }),
    },
  });
  t.after(() => pilot.close());
  await exitDone;
  const pilotEnv = JSON.parse(await readFile(pilotOut, 'utf8'));
  assert.deepEqual(pilotEnv, {
    managed: 'explicit',
    root: pkgRoot,
    pathHead: vendorPath,
    aha: null,
    extra: 'pilot-opt',
  });
});

test('service: get(git, { fresh: true }) reuses healthy status within 1.5s without rescanning, and invalidates on delete, PATH, chosenPath, or failure', async (t) => {
  const root = await tempRoot(t, 'aha-service-microcache-');
  const dirA = join(root, 'bin-a');
  const dirB = join(root, 'bin-b');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });

  let now = 20_000;
  let gitFindCalls = 0;
  const env = isolatedEnv(root, [dirA, dirB]);
  const service = new LocalToolsService({
    env: () => env,
    now: () => now,
    probeNpmPrefix: false,
    systemLocations: false,
    find: (command, ...rest) => {
      if (command === 'git') gitFindCalls += 1;
      return findCommand(command, ...rest);
    },
  });

  // 1. Failure state (not-found) MUST NEVER skip fresh: true re-probe
  assert.equal(service.get('git', { fresh: true }).problem, 'not-found');
  assert.equal(gitFindCalls, 1);
  const gitA = await program(dirA, programName('git'));
  now += 100;
  const found = service.get('git', { fresh: true });
  assert.equal(found.path, gitA, 'newly installed git is found immediately on fresh: true');
  assert.equal(gitFindCalls, 2);

  // 2. Repeated fresh: true calls within 1,500 ms reuse healthy cache without directory scanning
  now += 200;
  assert.equal(service.get('git', { fresh: true }).path, gitA);
  now += 1_000;
  assert.equal(service.get('git', { fresh: true }).path, gitA);
  assert.equal(gitFindCalls, 2, 'healthy status within 1.5s skips full directory scan');

  // 3. Deleting the target file immediately invalidates micro-cache and rescans
  const gitB = await program(dirB, programName('git'));
  await rm(gitA);
  const fallback = service.get('git', { fresh: true });
  assert.equal(fallback.path, gitB, 'deleted binary immediately triggers rescan');
  assert.equal(gitFindCalls, 3);

  // 4. Changing env PATH immediately invalidates micro-cache
  const dirC = join(root, 'bin-c');
  const gitC = await program(dirC, programName('git'));
  env.PATH = [dirC, dirB].join(delimiter);
  assert.equal(service.get('git', { fresh: true }).path, gitC, 'PATH change invalidates immediately');
  assert.equal(gitFindCalls, 4);

  // 5. Choosing and resetting a path immediately clears micro-cache
  const chosenGit = await program(join(root, 'picked'), programName('my-git'));
  await service.choose('git', chosenGit);
  assert.equal(service.get('git', { fresh: true }).path, chosenGit);
  assert.equal(gitFindCalls, 4, 'chosen path never falls back to PATH scan');
  await service.reset('git');
  assert.equal(service.get('git', { fresh: true }).path, gitC);
  assert.equal(gitFindCalls, 5, 'reset clears cache and rescans once');

  // 6. Advancing time past 1,500 ms expires the micro-cache cleanly
  now += 1_501;
  assert.equal(service.get('git', { fresh: true }).path, gitC);
});

test('CodexCatalog: listModels deduplicates concurrent in-flight requests, retries after error, and supports seedModels', async (t) => {
  let launches = 0;
  let page1Calls = 0;
  let page2Calls = 0;
  let releasePage1;
  let shouldFail = false;

  const catalog = new CodexCatalog(() => {
    launches += 1;
    return {
      alive: true,
      async query(method, params) {
        assert.equal(method, 'model/list');
        if (shouldFail) throw new Error('boom');
        if (!params.cursor) {
          page1Calls += 1;
          await new Promise((resolve) => { releasePage1 = resolve; });
          return {
            data: [{ id: 'gpt-5', model: 'gpt-5', displayName: 'GPT-5', description: '', isDefault: true, supportedReasoningEfforts: [], inputModalities: ['image'] }],
            nextCursor: 'p2',
          };
        }
        page2Calls += 1;
        return {
          data: [{ id: 'gpt-5-mini', model: 'gpt-5-mini', displayName: 'GPT-5 Mini', description: '', isDefault: false, supportedReasoningEfforts: [], inputModalities: [] }],
          nextCursor: null,
        };
      },
      async close() {},
    };
  }, 60_000);
  t.after(() => catalog.dispose());

  // Concurrent listModels() calls share a single paginated RPC sequence
  const pA = catalog.listModels();
  const pB = catalog.listModels();
  await Promise.resolve();
  releasePage1();
  const [modelsA, modelsB] = await Promise.all([pA, pB]);
  assert.deepEqual(modelsA.map((m) => m.id), ['gpt-5', 'gpt-5-mini']);
  assert.deepEqual(modelsB.map((m) => m.id), ['gpt-5', 'gpt-5-mini']);
  assert.equal(launches, 1);
  assert.equal(page1Calls, 1, 'concurrent callers share one in-flight model/list request');
  assert.equal(page2Calls, 1);

  // Forced failure clears in-flight state so retry succeeds
  shouldFail = true;
  await assert.rejects(catalog.listModels(true), /boom/);
  shouldFail = false;
  const retryPromise = catalog.listModels(true);
  await Promise.resolve();
  releasePage1();
  const retried = await retryPromise;
  assert.equal(retried.length, 2);
  assert.equal(page1Calls, 2);

  // seedModels avoids cold-starting an app-server process when cache is empty, and never overwrites a populated cache
  let seededLaunches = 0;
  const seeded = new CodexCatalog(() => {
    seededLaunches += 1;
    return {
      alive: true,
      async query() {
        return {
          data: [{ id: 'live-model', model: 'live-model', displayName: 'Live', description: '', isDefault: true, supportedReasoningEfforts: [], inputModalities: [] }],
          nextCursor: null,
        };
      },
      async close() {},
    };
  }, 60_000);
  t.after(() => seeded.dispose());

  seeded.seedModels([]);
  assert.deepEqual(seeded.cachedModelIds(), [], 'empty seed list is ignored');
  seeded.seedModels([{
    id: 'cached-model', model: 'cached-model', displayName: 'Cached', description: '',
    isDefault: true, efforts: [{ value: 'medium', description: '' }], defaultEffort: 'medium', images: true,
  }]);
  const fromSeed = await seeded.listModels();
  assert.deepEqual(fromSeed.map((m) => m.id), ['cached-model']);
  assert.equal(seededLaunches, 0, 'seeded models avoid launching a cold catalog process');

  // Second seed must not overwrite existing cache
  seeded.seedModels([{
    id: 'should-not-overwrite', model: 'should-not-overwrite', displayName: 'No', description: '',
    isDefault: false, efforts: [], defaultEffort: null, images: false,
  }]);
  assert.deepEqual((await seeded.listModels()).map((m) => m.id), ['cached-model']);

  // listModels(true) bypasses seed and queries the live server
  const forced = await seeded.listModels(true);
  assert.deepEqual(forced.map((m) => m.id), ['live-model']);
  assert.equal(seededLaunches, 1);
});

test('M-4: CodexCatalog protects cache with modelsEpoch against slow/forced races, cleans up on dispose, and expires seeded entries faster', async (t) => {
  // 1. Slow listModels(false) finishing AFTER listModels(true) must NOT overwrite the newer result
  const resolvers = [];
  const catalog = new CodexCatalog(() => ({
    alive: true,
    query: () => new Promise((resolve) => { resolvers.push(resolve); }),
    close: async () => {},
  }), 60_000);
  t.after(() => catalog.dispose());

  const slowOld = catalog.listModels(false);
  const fastNew = catalog.listModels(true);
  await Promise.resolve();
  assert.equal(resolvers.length, 2, 'force=true starts a new epoch while non-force is in flight');

  // Newer forced call resolves first
  resolvers[1]({
    data: [{ id: 'new-model', model: 'new-model', displayName: 'New', description: '', isDefault: true, supportedReasoningEfforts: [], inputModalities: [] }],
    nextCursor: null,
  });
  assert.deepEqual((await fastNew).map((m) => m.id), ['new-model']);

  // Older slow call resolves later — must NOT overwrite cache
  resolvers[0]({
    data: [{ id: 'old-model', model: 'old-model', displayName: 'Old', description: '', isDefault: false, supportedReasoningEfforts: [], inputModalities: [] }],
    nextCursor: null,
  });
  await slowOld;
  assert.deepEqual(catalog.cachedModelIds(), ['new-model'], 'stale slower request never overwrites newer epoch');
  assert.deepEqual((await catalog.listModels()).map((m) => m.id), ['new-model']);

  // 2. dispose() invalidates in-flight responses so late responses never populate cache
  let resolveLate;
  const disposing = new CodexCatalog(() => ({
    alive: true,
    query: () => new Promise((resolve) => { resolveLate = resolve; }),
    close: async () => {},
  }), 60_000);
  const pendingBeforeDispose = disposing.listModels();
  await Promise.resolve();
  await disposing.dispose();
  resolveLate({
    data: [{ id: 'late-model', model: 'late-model', displayName: 'Late', description: '', isDefault: true, supportedReasoningEfforts: [], inputModalities: [] }],
    nextCursor: null,
  });
  await pendingBeforeDispose;
  assert.deepEqual(disposing.cachedModelIds(), [], 'late response after dispose does not populate cache');

  // 3. Seeded models expire after shorter 60s TTL; live fetch then uses full 10m TTL
  let now = 1_000;
  let liveQueries = 0;
  const timed = new CodexCatalog(() => ({
    alive: true,
    async query() {
      liveQueries += 1;
      return {
        data: [{ id: 'live-refreshed', model: 'live-refreshed', displayName: 'Live', description: '', isDefault: true, supportedReasoningEfforts: [], inputModalities: [] }],
        nextCursor: null,
      };
    },
    close: async () => {},
  }), 60_000, () => now);
  t.after(() => timed.dispose());

  timed.seedModels([{
    id: 'seeded-model', model: 'seeded-model', displayName: 'Seeded', description: '',
    isDefault: true, efforts: [], defaultEffort: null, images: false,
  }]);
  now += 30_000;
  assert.deepEqual((await timed.listModels()).map((m) => m.id), ['seeded-model']);
  assert.equal(liveQueries, 0, 'seeded cache serves within 60s with zero cold-start');

  now += 31_000; // total 61s > 60s seeded TTL
  assert.deepEqual((await timed.listModels()).map((m) => m.id), ['live-refreshed']);
  assert.equal(liveQueries, 1, 'seeded cache expires after 60s and refreshes live');

  now += 120_000; // 2m < 10m live TTL
  assert.deepEqual((await timed.listModels()).map((m) => m.id), ['live-refreshed']);
  assert.equal(liveQueries, 1, 'live cache stays valid for full 10m TTL');
});

test('H-2: sessionModels isolates starting->idle transitions, provider switches, and force=true reloads', async (t) => {
  const { codexCatalogClient } = await loadAgentSessionClient();
  const prevWindow = globalThis.window;
  t.after(() => {
    globalThis.window = prevWindow;
  });

  const resolvers = [];
  const calls = [];
  globalThis.window = {
    vibeMeet: {
      agentSessions: {
        models(opts) {
          calls.push(opts ?? null);
          return new Promise((resolve) => { resolvers.push(resolve); });
        },
      },
    },
  };

  // 1. starting -> idle race: idle request MUST NOT reuse in-flight starting request that returns []
  const startingReq1 = codexCatalogClient.sessionModels('sess-h2', 'claude', { status: 'starting' });
  const startingReq2 = codexCatalogClient.sessionModels('sess-h2', 'claude', { status: 'starting' });
  assert.equal(calls.length, 1, 'same-phase starting callers dedupe to 1 IPC');

  const idleReq1 = codexCatalogClient.sessionModels('sess-h2', 'claude', { status: 'idle' });
  const idleReq2 = codexCatalogClient.sessionModels('sess-h2', 'claude', { status: 'idle' });
  assert.equal(calls.length, 2, 'transition to idle opens a fresh IPC instead of reusing starting');

  // 2. Provider switch on same sessionId opens a separate IPC
  const switchedProviderReq = codexCatalogClient.sessionModels('sess-h2', 'antigravity', { status: 'idle' });
  assert.equal(calls.length, 3, 'provider switch never reuses old provider in-flight request');

  // 3. force: true bypasses in-flight dedupe for manual reload
  const forcedReq = codexCatalogClient.sessionModels('sess-h2', 'claude', { status: 'idle', force: true });
  assert.equal(calls.length, 4, 'force=true bypasses in-flight dedupe');

  const liveClaude = [{ id: 'claude-4', model: 'claude-4', displayName: 'Claude 4', description: '', isDefault: true, efforts: [], defaultEffort: null, images: true }];
  const liveAgy = [{ id: 'gemini-4', model: 'gemini-4', displayName: 'Gemini 4', description: '', isDefault: true, efforts: [], defaultEffort: null, images: true }];
  const reloadedClaude = [{ id: 'claude-4-reloaded', model: 'claude-4-reloaded', displayName: 'Claude 4R', description: '', isDefault: true, efforts: [], defaultEffort: null, images: true }];

  resolvers[0]({ ok: true, models: [] });
  resolvers[1]({ ok: true, models: liveClaude });
  resolvers[2]({ ok: true, models: liveAgy });
  resolvers[3]({ ok: true, models: reloadedClaude });

  assert.deepEqual(await startingReq1, []);
  assert.deepEqual(await startingReq2, []);
  assert.deepEqual(await idleReq1, liveClaude, 'idle call gets live models even though starting call was in flight');
  assert.deepEqual(await idleReq2, liveClaude);
  assert.deepEqual(await switchedProviderReq, liveAgy);
  assert.deepEqual(await forcedReq, reloadedClaude);
});

test('codexCatalogClient: sessionModels deduplicates concurrent IPC per session and cleans up after settlement', async (t) => {
  const { codexCatalogClient } = await loadAgentSessionClient();
  const prevWindow = globalThis.window;
  t.after(() => {
    globalThis.window = prevWindow;
  });

  const calls = [];
  const resolvers = new Map();
  let codexAttempts = 0;

  globalThis.window = {
    vibeMeet: {
      agentSessions: {
        models(opts) {
          calls.push(opts ?? null);
          if (!opts) {
            codexAttempts += 1;
            if (codexAttempts === 1) return Promise.resolve({ ok: false, error: 'temporary' });
            return Promise.resolve({
              ok: true,
              models: [{ id: 'codex-1', model: 'codex-1', displayName: 'Codex 1', description: '', isDefault: true, efforts: [], defaultEffort: null, images: true }],
            });
          }
          return new Promise((resolve) => {
            resolvers.set(`${opts.id}:${calls.length}`, resolve);
          });
        },
      },
    },
  };

  // Non-Codex concurrent calls for the same session share one IPC request
  const req1 = codexCatalogClient.sessionModels('sess-a', 'claude');
  const req2 = codexCatalogClient.sessionModels('sess-a', 'claude');
  // A different session runs independently
  const reqOther = codexCatalogClient.sessionModels('sess-b', 'antigravity');
  assert.equal(calls.length, 2, 'two concurrent calls for sess-a emit one IPC; sess-b emits its own');
  assert.deepEqual(calls, [{ id: 'sess-a' }, { id: 'sess-b' }]);

  const claudeModels = [{ id: 'claude-sonnet', model: 'claude-sonnet', displayName: 'Sonnet', description: '', isDefault: true, efforts: [], defaultEffort: null, images: true }];
  const agyModels = [{ id: 'gemini-pro', model: 'gemini-pro', displayName: 'Gemini', description: '', isDefault: true, efforts: [], defaultEffort: null, images: true }];
  resolvers.get('sess-a:1')({ ok: true, models: claudeModels });
  resolvers.get('sess-b:2')({ ok: true, models: agyModels });

  const [res1, res2, resOther] = await Promise.all([req1, req2, reqOther]);
  assert.deepEqual(res1, claudeModels);
  assert.deepEqual(res2, claudeModels);
  assert.deepEqual(resOther, agyModels);

  // After settlement, a subsequent call issues a fresh IPC (entry was cleaned up)
  const req3 = codexCatalogClient.sessionModels('sess-a', 'claude');
  assert.equal(calls.length, 3, 'in-flight map entry is cleaned up after settlement');
  resolvers.get('sess-a:3')({ ok: false, error: 'driver starting' });
  assert.deepEqual(await req3, [], 'failed sessionModels resolves cleanly to []');

  // Codex branch (codexCatalogClient.models): failure clears cached promise so retry succeeds
  await assert.rejects(codexCatalogClient.sessionModels('sess-c', 'codex'), /temporary/);
  const [c1, c2] = await Promise.all([
    codexCatalogClient.sessionModels('sess-c', 'codex'),
    codexCatalogClient.models(),
  ]);
  assert.equal(c1[0].id, 'codex-1');
  assert.equal(c2[0].id, 'codex-1');
  assert.equal(codexAttempts, 2, 'after retry succeeds, concurrent Codex callers share the cached promise');
});
