// Worker Git environment: asynchronous preparation off the main thread, reuse by the synchronous
// launch, and hard timeouts when Git hangs (credential helper, network mount).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WORKER_GIT_TIMEOUT_MS, prepareWorkerGitEnvironment, workerGitEnvironment } from '../dist-electron/git/worker-git.js';
import { localTools } from '../dist-electron/local-tools/service.js';

function tempRoot(t, prefix) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
}

function configValues(env) {
  const out = {};
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i += 1) (out[env[`GIT_CONFIG_KEY_${i}`]] ??= []).push(env[`GIT_CONFIG_VALUE_${i}`]);
  return out;
}

test('prepared environments are reused by the synchronous launch that follows', async (t) => {
  const root = tempRoot(t, 'aha-worker-git-async-');
  const cwd = join(root, 'repo');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  git('init', '-q', cwd);
  git('-C', cwd, 'remote', 'add', 'origin', join(root, 'remote.git'));

  await prepareWorkerGitEnvironment(cwd, root);
  git('-C', cwd, 'remote', 'add', 'late', join(root, 'late.git'));
  const reused = configValues(workerGitEnvironment(cwd, root));
  assert.ok(reused['core.hooksPath'][0].startsWith(root));
  assert.ok(reused['remote.origin.pushurl'].includes('aha-blocked://push-disabled'));
  assert.equal(reused['remote.late.pushurl'], undefined, 'the prepared result was reused without probing Git again');

  const fresh = configValues(workerGitEnvironment(cwd, join(root, 'other-data')));
  assert.ok(fresh['remote.late.pushurl'].includes('aha-blocked://push-disabled'), 'an unprepared launch probes Git synchronously');
});

test('a failed preparation fails the next launch fast instead of probing the same Git again', async (t) => {
  const root = tempRoot(t, 'aha-worker-git-fail-');
  const missing = join(root, 'does-not-exist');
  const failure = await prepareWorkerGitEnvironment(missing, root).then(() => null, (error) => error);
  assert.ok(failure instanceof Error);
  const started = Date.now();
  assert.throws(() => workerGitEnvironment(missing, root), (error) => error === failure);
  assert.ok(Date.now() - started < 1000);
});

test('a hung Git is bounded on both paths and the async path never blocks the event loop', { timeout: 30_000 }, async (t) => {
  assert.equal(WORKER_GIT_TIMEOUT_MS, 10_000);
  // The production default stays 10s; the hang is exercised with a short override.
  const HANG_TIMEOUT_MS = 600;
  const root = tempRoot(t, 'aha-worker-git-hang-');
  const hang = join(root, 'hang.cjs');
  writeFileSync(hang, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);\n');
  localTools.configure({ configFile: join(root, 'tools.json') });
  t.after(() => localTools.configure({ configFile: null }));
  // A Node binary that blocks before running anything stands in for a Git that never answers.
  await localTools.choose('git', process.execPath);
  t.after(() => localTools.reset('git'));
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `--require ${JSON.stringify(hang)}`;
  t.after(() => { if (previous === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previous; });

  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 20);
  let started = Date.now();
  const asyncFailure = await prepareWorkerGitEnvironment(root, root, HANG_TIMEOUT_MS).then(() => null, (error) => error);
  clearInterval(ticker);
  const asyncMs = Date.now() - started;
  assert.ok(asyncFailure instanceof Error, 'the hung probe fails');
  assert.ok(asyncMs >= HANG_TIMEOUT_MS - 100 && asyncMs < HANG_TIMEOUT_MS + 5_000, `async took ${asyncMs}ms`);
  assert.ok(ticks >= 10, `the event loop kept running (${ticks} ticks)`);

  // The remembered failure is thrown at once; the next launch probes again with the sync timeout.
  assert.throws(() => workerGitEnvironment(root, root, HANG_TIMEOUT_MS), (error) => error === asyncFailure);
  started = Date.now();
  assert.throws(() => workerGitEnvironment(root, root, HANG_TIMEOUT_MS), (error) => error.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(error.message));
  const syncMs = Date.now() - started;
  assert.ok(syncMs >= HANG_TIMEOUT_MS - 100 && syncMs < HANG_TIMEOUT_MS + 5_000, `sync took ${syncMs}ms`);
});
