import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  LONG_E2E_TESTS,
  parseRunnerArgs,
  resolveConcurrency,
  selectTestFiles,
  shouldForceExit,
} from '../scripts/run-tests.mjs';
import {
  isPrereleaseVersion,
  normalizeTag,
  resolveReleasePlan,
  resolveUpdateChannel,
} from '../scripts/verify-release-version.mjs';
import { parseUpdateMetadataYaml, stageReleaseArtifacts } from '../scripts/stage-release-artifacts.mjs';
import { macAppPath, readBuilderConfig, releaseDir, winUnpackedExePath } from '../scripts/packaged-app.mjs';
import ghTestReporter from '../scripts/gh-test-reporter.mjs';

test('run-tests splits fast suite from long real-Git E2E and applies Windows concurrency default', () => {
  const files = [
    'a.test.mjs',
    'workstream-swarm-git-e2e.test.mjs',
    'permission-cross-layer-e2e.test.mjs',
    'z.test.mjs',
  ];

  assert.equal(LONG_E2E_TESTS.has('workstream-swarm-git-e2e.test.mjs'), true);
  assert.equal(LONG_E2E_TESTS.has('permission-cross-layer-e2e.test.mjs'), true);
  assert.deepEqual(selectTestFiles(files, 'fast'), ['a.test.mjs', 'z.test.mjs']);
  assert.deepEqual(selectTestFiles(files, 'e2e'), ['workstream-swarm-git-e2e.test.mjs', 'permission-cross-layer-e2e.test.mjs']);
  assert.deepEqual(selectTestFiles(files, 'all'), files);

  assert.deepEqual(parseRunnerArgs(['--fast', '--concurrency=4', '--test-name-pattern=foo']), {
    mode: 'fast',
    concurrency: '4',
    extraNodeArgs: ['--test-name-pattern=foo'],
    explicitFiles: [],
  });

  assert.equal(
    resolveConcurrency({ explicitConcurrency: null, envConcurrency: undefined, platform: 'win32', fileCount: 10 }),
    2,
  );
  assert.equal(
    resolveConcurrency({ explicitConcurrency: null, envConcurrency: undefined, platform: 'linux', fileCount: 10 }),
    null,
  );
  assert.equal(
    resolveConcurrency({ explicitConcurrency: null, envConcurrency: '3', platform: 'linux', fileCount: 10 }),
    3,
  );
  assert.equal(
    resolveConcurrency({ explicitConcurrency: null, envConcurrency: undefined, platform: 'win32', fileCount: 1 }),
    null,
  );
  assert.throws(
    () => resolveConcurrency({ explicitConcurrency: '0', envConcurrency: undefined, platform: 'linux', fileCount: 2 }),
    /Invalid test concurrency/,
  );

  assert.equal(shouldForceExit('win32'), false);
  assert.equal(shouldForceExit('linux'), true);
  assert.equal(shouldForceExit('darwin'), true);
});

test('verify-release-version enforces tag/package version parity and detects prereleases', () => {
  const dryRun = resolveReleasePlan({ packageVersion: '1.2.3', eventName: 'workflow_dispatch', githubRef: 'refs/tags/v1.2.3' });
  assert.equal(dryRun.shouldPublish, false);
  assert.equal(dryRun.isDraft, true);
  assert.equal(normalizeTag('refs/tags/v1.2.3'), 'v1.2.3');
  assert.equal(isPrereleaseVersion('1.2.3'), false);
  assert.equal(isPrereleaseVersion('1.2.3-beta.1'), true);
  assert.equal(isPrereleaseVersion('1.2.3+build.4'), false);
  assert.equal(resolveUpdateChannel('1.2.3', false), 'latest');
  assert.equal(resolveUpdateChannel('1.2.3-beta.1', true), 'beta');
  assert.throws(() => resolveUpdateChannel('1.2.3', true), /beta/);

  assert.deepEqual(
    resolveReleasePlan({
      packageVersion: '0.2.0',
      eventName: 'push',
      githubRef: 'refs/tags/v0.2.0',
    }),
    {
      version: '0.2.0',
      tag: 'v0.2.0',
      isPrerelease: false,
      channel: 'latest',
      isDraft: false,
      shouldPublish: true,
    },
  );

  assert.deepEqual(
    resolveReleasePlan({
      packageVersion: '0.2.0-beta.1',
      eventName: 'push',
      githubRef: 'refs/tags/v0.2.0-beta.1',
    }),
    {
      version: '0.2.0-beta.1',
      tag: 'v0.2.0-beta.1',
      isPrerelease: true,
      channel: 'beta',
      isDraft: false,
      shouldPublish: true,
    },
  );

  assert.throws(
    () =>
      resolveReleasePlan({
        packageVersion: '0.1.0',
        eventName: 'push',
        githubRef: 'refs/tags/v0.2.0',
      }),
    /does not match package\.json version/,
  );

  assert.deepEqual(
    resolveReleasePlan({
      packageVersion: '0.1.0',
      eventName: 'workflow_dispatch',
      githubRef: 'refs/heads/main',
      inputPublish: false,
    }),
    {
      version: '0.1.0',
      tag: 'v0.1.0',
      isPrerelease: false,
      channel: 'latest',
      isDraft: true,
      shouldPublish: false,
    },
  );
});

test('stage-release-artifacts stages installers, mac update zips, validated update metadata and enforces channel isolation', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'aha-stage-release-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const sha512 = (content) => createHash('sha512').update(content).digest('base64');

  // 1. Stable Windows build: emits latest.yml and mirrors beta.yml; ignores builder-debug.yml & win-unpacked.
  const stableReleaseDir = join(root, 'release-stable');
  const stableOutDir = join(root, 'out-stable');
  mkdirSync(join(stableReleaseDir, 'win-unpacked'), { recursive: true });
  writeFileSync(join(stableReleaseDir, 'win-unpacked', 'AhaStudio.exe'), 'unpacked');
  writeFileSync(join(stableReleaseDir, 'builder-debug.yml'), 'debug: true\n');
  const winBytes = Buffer.from('MZ-stable-installer-binary');
  writeFileSync(join(stableReleaseDir, 'AhaStudio-0.2.0-win-x64.exe'), winBytes);
  writeFileSync(join(stableReleaseDir, 'AhaStudio-0.2.0-win-x64.exe.blockmap'), 'blockmap-data');
  writeFileSync(
    join(stableReleaseDir, 'latest.yml'),
    [
      'version: 0.2.0',
      'files:',
      '  - url: AhaStudio-0.2.0-win-x64.exe',
      `    sha512: ${sha512(winBytes)}`,
      `    size: ${winBytes.length}`,
      'path: AhaStudio-0.2.0-win-x64.exe',
      `sha512: ${sha512(winBytes)}`,
      "releaseDate: '2026-12-20T06:00:00.000Z'",
      '',
    ].join('\n'),
  );

  const stagedStable = stageReleaseArtifacts({ releaseDir: stableReleaseDir, outputDir: stableOutDir, requireMetadata: true });
  assert.deepEqual(
    stagedStable.map((f) => f.name),
    [
      'AhaStudio-0.2.0-win-x64.exe',
      'AhaStudio-0.2.0-win-x64.exe.blockmap',
      'beta.yml',
      'latest.yml',
    ],
  );
  assert.equal(existsSync(join(stableOutDir, 'builder-debug.yml')), false);
  assert.equal(existsSync(join(stableOutDir, 'win-unpacked')), false);
  assert.equal(readFileSync(join(stableOutDir, 'beta.yml'), 'utf8'), readFileSync(join(stableOutDir, 'latest.yml'), 'utf8'));
  const parsed = parseUpdateMetadataYaml(readFileSync(join(stableOutDir, 'latest.yml'), 'utf8'));
  assert.equal(parsed.version, '0.2.0');
  assert.equal(parsed.files[0].size, winBytes.length);

  // 2. Prerelease macOS build: stages dmg + mac zip + beta-mac.yml and NEVER emits latest-mac.yml.
  const betaReleaseDir = join(root, 'release-beta-mac');
  const betaOutDir = join(root, 'out-beta-mac');
  mkdirSync(betaReleaseDir, { recursive: true });
  const dmgBytes = Buffer.from('dmg-bytes');
  const zipBytes = Buffer.from('PK\x03\x04mac-zip-bytes');
  writeFileSync(join(betaReleaseDir, 'AhaStudio-0.3.0-beta.1-mac-arm64.dmg'), dmgBytes);
  writeFileSync(join(betaReleaseDir, 'AhaStudio-0.3.0-beta.1-mac-arm64.zip'), zipBytes);
  writeFileSync(join(betaReleaseDir, 'AhaStudio-0.3.0-beta.1-mac-arm64.zip.blockmap'), 'zip-blockmap');
  writeFileSync(
    join(betaReleaseDir, 'beta-mac.yml'),
    [
      'version: 0.3.0-beta.1',
      'files:',
      '  - url: AhaStudio-0.3.0-beta.1-mac-arm64.zip',
      `    sha512: ${sha512(zipBytes)}`,
      `    size: ${zipBytes.length}`,
      '  - url: AhaStudio-0.3.0-beta.1-mac-arm64.dmg',
      `    sha512: ${sha512(dmgBytes)}`,
      `    size: ${dmgBytes.length}`,
      'path: AhaStudio-0.3.0-beta.1-mac-arm64.zip',
      `sha512: ${sha512(zipBytes)}`,
      '',
    ].join('\n'),
  );
  // Even if latest-mac.yml existed in release/, prerelease staging must strip it.
  writeFileSync(join(betaReleaseDir, 'latest-mac.yml'), readFileSync(join(betaReleaseDir, 'beta-mac.yml'), 'utf8'));

  const stagedBeta = stageReleaseArtifacts({ releaseDir: betaReleaseDir, outputDir: betaOutDir, isPrerelease: true, requireMetadata: true });
  const betaNames = stagedBeta.map((f) => f.name);
  assert.ok(betaNames.includes('AhaStudio-0.3.0-beta.1-mac-arm64.dmg'));
  assert.ok(betaNames.includes('AhaStudio-0.3.0-beta.1-mac-arm64.zip'));
  assert.ok(betaNames.includes('beta-mac.yml'));
  assert.equal(betaNames.includes('latest-mac.yml'), false, 'prerelease must never emit latest-mac.yml');

  // 3. Tampered SHA-512 in metadata is rejected before publishing.
  const badShaDir = join(root, 'release-bad-sha');
  mkdirSync(badShaDir, { recursive: true });
  writeFileSync(join(badShaDir, 'AhaStudio-0.2.0-win-x64.exe'), winBytes);
  writeFileSync(
    join(badShaDir, 'latest.yml'),
    `version: 0.2.0\nfiles:\n  - url: AhaStudio-0.2.0-win-x64.exe\n    sha512: ${sha512(Buffer.from('wrong'))}\n    size: ${winBytes.length}\npath: AhaStudio-0.2.0-win-x64.exe\nsha512: ${sha512(Buffer.from('wrong'))}\n`,
  );
  assert.throws(
    () => stageReleaseArtifacts({ releaseDir: badShaDir, outputDir: join(root, 'out-bad-sha'), requireMetadata: true }),
    /SHA-512 mismatch/,
  );

  // 4. Missing metadata fails when requireMetadata=true; missing installer always fails.
  const noMetaDir = join(root, 'release-no-meta');
  mkdirSync(noMetaDir, { recursive: true });
  writeFileSync(join(noMetaDir, 'AhaStudio-0.2.0-win-x64.exe'), winBytes);
  assert.throws(
    () => stageReleaseArtifacts({ releaseDir: noMetaDir, outputDir: join(root, 'out-no-meta'), requireMetadata: true }),
    /No electron-updater metadata/,
  );

  const emptyReleaseDir = join(root, 'empty-release');
  mkdirSync(emptyReleaseDir, { recursive: true });
  writeFileSync(join(emptyReleaseDir, 'builder-effective-config.yaml'), 'foo: bar\n');
  assert.throws(
    () => stageReleaseArtifacts({ releaseDir: emptyReleaseDir, outputDir: join(root, 'out-empty') }),
    /No distributable installer/,
  );
});

test('packaged-app paths follow electron-builder productName and output directory', () => {
  const config = readBuilderConfig();
  assert.equal(config.productName, 'AhaStudio');
  assert.equal(config.appId, 'com.ahastudio.desktop');
  assert.equal(config.publish?.[0]?.provider, 'github');
  assert.equal(config.publish?.[0]?.owner, 'AhakeyAI');
  assert.equal(config.publish?.[0]?.repo, 'ahastudio');
  assert.deepEqual(config.mac?.target, ['dmg', 'zip']);
  assert.equal(config.mac?.artifactName, '${productName}-${version}-mac-${arch}.${ext}');
  for (const key of ['nsis', 'dmg', 'appImage']) {
    assert.match(config[key].artifactName, /^\$\{productName\}-\$\{version\}-(win|mac|linux)-\$\{arch\}\.\$\{ext\}$/, key);
  }
  assert.equal(winUnpackedExePath({ config }), join(releaseDir(config), 'win-unpacked', 'AhaStudio.exe'));
  assert.equal(macAppPath({ config }), join(releaseDir(config), 'mac-arm64', 'AhaStudio.app'));

  const custom = { productName: 'Other Name', directories: { output: 'out' } };
  const fakeRoot = resolve(tmpdir(), 'aha-fake-repo');
  assert.equal(winUnpackedExePath({ config: custom, root: fakeRoot }), join(fakeRoot, 'out', 'win-unpacked', 'Other Name.exe'));
  assert.equal(macAppPath({ config: custom, root: fakeRoot, outputDirName: 'mac' }), join(fakeRoot, 'out', 'mac', 'Other Name.app'));
  assert.throws(() => winUnpackedExePath({ config: {} }), /productName/);
});
test('gh-test-reporter emits GitHub Actions annotations for leaf failures and skips aggregate wrappers', async () => {
  async function* events() {
    yield { type: 'test:pass', data: { name: 'ok' } };
    yield {
      type: 'test:fail',
      data: {
        name: 'parent suite',
        file: join(process.cwd(), 'tests', 'example.test.mjs'),
        line: 1,
        details: { error: { failureType: 'subtestsFailed', message: '1 subtest failed' } },
      },
    };
    yield {
      type: 'test:fail',
      data: {
        name: 'checks a, b: c',
        file: join(process.cwd(), 'tests', 'example.test.mjs'),
        line: 42,
        details: { error: { code: 'ERR_TEST_FAILURE', message: 'boom\nline2' } },
      },
    };
  }

  const lines = [];
  for await (const chunk of ghTestReporter(events())) {
    lines.push(chunk);
  }
  assert.deepEqual(lines, [
    '::error file=tests/example.test.mjs,line=42,title=checks a%2C b%3A c::[ERR_TEST_FAILURE] boom%0Aline2\n',
  ]);
});

test('release plan refuses tags skipped by GitHub beta clients and stable tags marked as beta', () => {
  for (const version of ['1.0.0-rc.1', '1.0.0-alpha.1', '1.0.0-beta.bad']) {
    assert.throws(() => resolveReleasePlan({ packageVersion: version, eventName: 'push', githubRef: 'refs/tags/v' + version }), /beta/);
  }
  assert.throws(() => resolveReleasePlan({ packageVersion: '1.0.0', eventName: 'workflow_dispatch', inputPublish: true, inputPrerelease: true }), /beta/);
});
