#!/usr/bin/env node
// Cross-platform runner for the node:test suite.
// Splits fast CI checks from the long real-Git adversarial-review E2E test,
// applies Windows ConPTY-safe concurrency, and strips ELECTRON_RUN_AS_NODE.

import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const LONG_E2E_TESTS = new Set(['workstream-swarm-git-e2e.test.mjs', 'permission-cross-layer-e2e.test.mjs']);

export function discoverTestFiles(testsDir) {
  return readdirSync(testsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
}

export function selectTestFiles(allFiles, mode) {
  if (mode === 'room') {
    return allFiles.filter((file) => file.startsWith('product-room-'));
  }
  if (mode === 'fast') {
    return allFiles.filter((file) => !LONG_E2E_TESTS.has(file));
  }
  if (mode === 'e2e') {
    return allFiles.filter((file) => LONG_E2E_TESTS.has(file));
  }
  return [...allFiles];
}

// Only top-level *.test.mjs files are Node suites. Desktop QA and real-CLI
// evaluations keep their separate opt-in entry points.
export function discoverSuite(repoRoot, mode) {
  const tests = selectTestFiles(discoverTestFiles(join(repoRoot, 'tests')), mode)
    .map((name) => join('tests', name));
  if (mode === 'e2e') return tests;
  return tests.concat(discoverTestFiles(join(repoRoot, 'room-a')).map((name) => join('room-a', name)));
}

export function parseRunnerArgs(argv) {
  let mode = 'all';
  let concurrency = null;
  const extraNodeArgs = [];
  const explicitFiles = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fast') {
      mode = 'fast';
    } else if (arg === '--room') {
      mode = 'room';
    } else if (arg === '--e2e') {
      mode = 'e2e';
    } else if (arg === '--all') {
      mode = 'all';
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = arg.slice('--concurrency='.length);
    } else if (arg === '--concurrency' && i + 1 < argv.length) {
      concurrency = argv[++i];
    } else if (arg.startsWith('-')) {
      extraNodeArgs.push(arg);
    } else {
      explicitFiles.push(arg);
    }
  }

  return { mode, concurrency, extraNodeArgs, explicitFiles };
}

export function resolveConcurrency({ explicitConcurrency, envConcurrency, platform, fileCount }) {
  if (fileCount <= 1) return null;
  const raw = explicitConcurrency ?? envConcurrency;
  if (raw != null && raw !== '') {
    const parsed = Number.parseInt(String(raw), 10);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`Invalid test concurrency: ${raw}`);
    }
    return parsed;
  }
  // More than 2 parallel test files fight over ConPTY handles on Windows.
  return platform === 'win32' ? 2 : null;
}

// On POSIX, @lydell/node-pty can keep a finished test worker's event loop alive.
// On Windows, --test-force-exit calls process.exit() while ConPTY background
// conout threads are still shutting down, deadlocking Node exit.
export function shouldForceExit(platform) {
  return platform !== 'win32';
}

function main() {
  const here = dirname(fileURLToPath(import.meta.url));
  const repoRoot = join(here, '..');
  const { mode, concurrency, extraNodeArgs, explicitFiles } = parseRunnerArgs(process.argv.slice(2));
  const files = explicitFiles.length > 0
    ? explicitFiles
    : discoverSuite(repoRoot, mode);

  if (files.length === 0) {
    console.error(`[run-tests] No test files matched mode "${mode}".`);
    process.exit(1);
  }

  const resolvedConcurrency = resolveConcurrency({
    explicitConcurrency: concurrency,
    envConcurrency: process.env.AHA_TEST_CONCURRENCY,
    platform: process.platform,
    fileCount: files.length,
  });

  const nodeArgs = ['--import', './tests/register-electron-stub.mjs', '--test'];
  if (shouldForceExit(process.platform) && !extraNodeArgs.includes('--test-force-exit')) {
    nodeArgs.push('--test-force-exit');
  }
  if (resolvedConcurrency != null) {
    nodeArgs.push(`--test-concurrency=${resolvedConcurrency}`);
  }
  const hasExplicitTimeout = extraNodeArgs.some((arg) => arg.startsWith('--test-timeout'));
  if ((mode === 'fast' || mode === 'room') && explicitFiles.length === 0 && !hasExplicitTimeout) {
    nodeArgs.push('--test-timeout=90000');
  }
  const hasExplicitReporter = extraNodeArgs.some((arg) => arg.startsWith('--test-reporter'));
  if (process.env.GITHUB_ACTIONS === 'true' && !hasExplicitReporter) {
    nodeArgs.push(
      '--test-reporter=spec',
      '--test-reporter-destination=stdout',
      '--test-reporter=./scripts/gh-test-reporter.mjs',
      '--test-reporter-destination=stdout',
    );
  }
  nodeArgs.push(...extraNodeArgs, ...files);

  const env = { ...process.env };
  // Unset inherited ELECTRON_RUN_AS_NODE so Electron-based daemon tests launch normally.
  delete env.ELECTRON_RUN_AS_NODE;

  console.log(
    `[run-tests] mode=${explicitFiles.length > 0 ? 'explicit' : mode} files=${files.length}` +
      (resolvedConcurrency != null ? ` concurrency=${resolvedConcurrency}` : ''),
  );

  const child = spawn(process.execPath, nodeArgs, {
    cwd: repoRoot,
    env,
    stdio: 'inherit',
  });

  child.on('exit', (code, signal) => {
    if (signal) {
      process.stderr.write(`[run-tests] terminated by signal ${signal}\n`);
      process.exit(1);
    }
    process.exit(code ?? 1);
  });

  child.on('error', (error) => {
    process.stderr.write(`[run-tests] failed to spawn node: ${error.message}\n`);
    process.exit(1);
  });
}

const isMain = process.argv[1]
  && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isMain) {
  main();
}
