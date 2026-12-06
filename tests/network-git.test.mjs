import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runGitCommand, runNetworkGitCommand, resolveLinkedWorktreeGitCommonDir } from '../dist-electron/git/git-exec.js';

async function tempDirectory(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'aha-network-git-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return cwd;
}

// Git runs the alias locally. Its child inspects the inherited per-command overrides.
const fixtureArgs = (failures, output = '') => [
  '-c', 'alias.fixture=!f() { n=0; test ! -f trace || n=$(wc -l <trace); ' +
    'git config --get http.sslBackend >backend; git config --get http.version >version; ' +
    'printf "%s|%s\\n" "$(cat backend)" "$(cat version)" >>trace; printf "%s" "' + output + '"; case "$n" in ' +
    failures.map((message, index) => index + ") printf '%s\\n' '" + message + "' >&2; return 1;;").join(' ') +
    ' esac; printf "%s" ok; }; f',
  'fixture',
];
const readTrace = async cwd => (await readFile(join(cwd, 'trace'), 'utf8')).trim().split(/\r?\n/);

test('network Git uses Windows schannel fallback only for the next invocation', {
  skip: process.platform !== 'win32',
}, async t => {
  const cwd = await tempDirectory(t);
  const options = { cwd, retryDelaysMs: [0, 0] };
  const args = fixtureArgs(['schannel: failed TLS handshake']);
  const result = await runNetworkGitCommand(args, options);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'ok');
  const trace = await readTrace(cwd);
  assert.equal(trace.length, 2);
  assert.equal(trace[1], 'openssl|HTTP/1.1');
  await runGitCommand(args, { cwd });
  assert.equal((await readTrace(cwd))[2], trace[0], 'the fallback did not change Git config');
});

test('an unsupported OpenSSL fallback restores the original arguments', {
  skip: process.platform !== 'win32',
}, async t => {
  const cwd = await tempDirectory(t);
  const result = await runNetworkGitCommand(fixtureArgs([
    'schannel: SEC_E_INTERNAL_ERROR', 'Unsupported SSL backend "openssl"',
  ]), { cwd, retryDelaysMs: [0, 0] });
  assert.equal(result.exitCode, 0);
  const trace = await readTrace(cwd);
  assert.deepEqual(trace, [trace[0], 'openssl|HTTP/1.1', trace[0]]);
});

test('transient retries reuse original arguments and run preparation before each retry', async t => {
  const cwd = await tempDirectory(t);
  const beforeRetry = [];
  const result = await runNetworkGitCommand(fixtureArgs([
    'connection was reset', 'unexpected EOF',
  ]), { cwd, retryDelaysMs: [0, 0], beforeRetry: async () => beforeRetry.push((await readTrace(cwd)).length) });
  assert.equal(result.exitCode, 0);
  assert.deepEqual(beforeRetry, [1, 2]);
  const trace = await readTrace(cwd);
  assert.deepEqual(trace, [trace[0], trace[0], trace[0]]);
});

test('authentication and rejected hooks preserve the first failure', async t => {
  for (const error of ['TLS: authentication failed', 'pre-receive hook declined: connection reset']) {
    const cwd = await tempDirectory(t);
    const result = await runNetworkGitCommand(fixtureArgs([error]), {
      cwd, retryDelaysMs: [0, 0], beforeRetry: () => assert.fail('must not retry'),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.stderr.trim(), error);
    assert.equal((await readTrace(cwd)).length, 1);
  }
});

test('porcelain hook rejection takes precedence over a network message from the remote hook', async t => {
  const cwd = await tempDirectory(t);
  const result = await runNetworkGitCommand(fixtureArgs(['remote: TLS connection reset'],
    '[remote rejected] (pre-receive hook declined)'), {
    cwd, retryDelaysMs: [0, 0], beforeRetry: () => assert.fail('must not retry a rejected push'),
  });
  assert.equal(result.exitCode, 1);
  assert.equal((await readTrace(cwd)).length, 1);
});

test('porcelain push denials suppress retries even when stderr mentions TLS', async t => {
  const diagnostic = 'remote: TLS policy check failed\nerror: failed to push some refs';
  for (const rejection of ['[remote rejected] (GH013: repository rule violation)', '[rejected] (stale info)']) {
    const cwd = await tempDirectory(t);
    const stdout = '!\tHEAD:refs/heads/main\t' + rejection;
    const result = await runNetworkGitCommand(fixtureArgs([diagnostic], stdout), {
      cwd, retryDelaysMs: [0, 0], beforeRetry: () => assert.fail('must not retry a rejected push'),
    });
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout, stdout);
    assert.equal(result.stderr.trim(), diagnostic);
    assert.equal((await readTrace(cwd)).length, 1);
  }
});

test('authentication or refusal in either stream takes precedence over network diagnostics', async t => {
  const cases = [
    ['remote: TLS policy check failed', '[rejected] (fetch first)'],
    ['remote: TLS policy check failed', 'Authentication failed'],
    ['remote: TLS policy check failed\nerror: cannot lock ref refs/heads/main', ''],
    ['remote: TLS policy check failed\nerror: failed to push some refs', ''],
  ];
  for (const [stderr, stdout] of cases) {
    const cwd = await tempDirectory(t);
    const result = await runNetworkGitCommand(fixtureArgs([stderr], stdout), {
      cwd, retryDelaysMs: [0, 0], beforeRetry: () => assert.fail('must not retry a definitive failure'),
    });
    assert.equal(result.exitCode, 1);
    assert.equal((await readTrace(cwd)).length, 1);
  }
});

test('an abort during retry preparation stops before launching the next Git process', async t => {
  const cwd = await tempDirectory(t);
  const controller = new AbortController();
  const reason = new Error('retry cancelled');
  await assert.rejects(runNetworkGitCommand(fixtureArgs(['connection reset']), {
    cwd, retryDelaysMs: [0, 0], signal: controller.signal, beforeRetry: () => controller.abort(reason),
  }), error => error === reason);
  assert.equal((await readTrace(cwd)).length, 1);
  await assert.rejects(runNetworkGitCommand(fixtureArgs([]), { cwd, signal: controller.signal }), error => error === reason);
  assert.equal((await readTrace(cwd)).length, 1);
});

test('only a linked checkout resolves to its repository metadata directory', async t => {
  const root = await tempDirectory(t);
  const main = join(root, 'main with spaces');
  const linked = join(root, 'linked');
  await mkdir(main);
  const git = async (args, stdin) => {
    const result = await runGitCommand(args, { cwd: main, stdin });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };
  assert.equal(await resolveLinkedWorktreeGitCommonDir(root), undefined);
  await git(['init', '-b', 'main']);
  const tree = await git(['mktree'], '');
  const commit = await git(['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit-tree', tree, '-m', 'fixture']);
  await git(['update-ref', 'refs/heads/main', commit]);
  await git(['worktree', 'add', '--detach', linked, commit]);
  assert.equal(await resolveLinkedWorktreeGitCommonDir(main), undefined);
  assert.equal(await resolveLinkedWorktreeGitCommonDir(linked), await realpath(join(main, '.git')));
});
