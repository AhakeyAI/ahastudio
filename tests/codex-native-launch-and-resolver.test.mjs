// Regression tests for Phase 2.4:
// 1. Direct native binary resolution for @openai/codex (modern + legacy + POSIX + fallback)
// 2. ~/.npmrc stat-signature + TTL cache in resolver.ts
// 3. Short-window micro-cache for LocalToolsService.get(..., { fresh: true })
// 4. CodexCatalog.listModels() in-flight dedupe & seedModels()
// 5. codexCatalogClient.sessionModels() concurrent IPC dedupe & cleanup
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { CODEX_NPM_NATIVE } from '../dist-electron/local-tools/catalog.js';
import { applyLaunchPlanEnv, launchPlanFor } from '../dist-electron/local-tools/launch-plan.js';
import { clearNpmrcPrefixCache, findCommand, npmrcPrefix } from '../dist-electron/local-tools/resolver.js';
import { LocalToolsService } from '../dist-electron/local-tools/service.js';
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

  let now = 5_000;
  let reads = 0;
  const { readFileSync } = await import('node:fs');
  const readSpy = (p) => {
    reads += 1;
    return readFileSync(p, 'utf8');
  };

  // Missing file: cached as missing, zero readFile calls
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy }), null);
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy }), null);
  assert.equal(reads, 0, 'missing .npmrc never invokes readFile');

  // Create .npmrc: immediately noticed via stat signature change
  await writeFile(npmrc, 'prefix = ~/my-npm-global\n', 'utf8');
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy }), `${home}/my-npm-global`);
  assert.equal(reads, 1);

  // Cache hit within 2,000 ms TTL skips readFile
  now += 500;
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy }), `${home}/my-npm-global`);
  assert.equal(reads, 1, 'repeated reads within TTL hit cache without reading disk');

  // Modifying .npmrc immediately invalidates even within TTL
  await writeFile(npmrc, 'registry=https://registry.npmjs.org\nprefix="/custom/npm-prefix-v2"\n', 'utf8');
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy }), '/custom/npm-prefix-v2');
  assert.equal(reads, 2, 'edited .npmrc invalidates cache immediately');

  // TTL expiration re-reads even when file is unchanged
  now += 2_001;
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy }), '/custom/npm-prefix-v2');
  assert.equal(reads, 3, 'cache re-reads after TTL expires');

  // Deleting .npmrc immediately invalidates and returns null without reading
  await rm(npmrc);
  assert.equal(npmrcPrefix(home, process.platform, { now: () => now, readFile: readSpy }), null);
  assert.equal(reads, 3);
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
