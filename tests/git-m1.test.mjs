import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { ipcMain } from 'electron';
import { registerGitIpc } from '../dist-electron/ipc/git.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { remoteTargets, syncRemote, trackingCoverage } from '../dist-electron/git/git-remotes.js';
import { gitCapabilities, runGitCommand } from '../dist-electron/git/git-exec.js';
import { deleteMergedBranch } from '../dist-electron/git/git-merge-proof.js';
import { gitError, withGitLocks } from '../dist-electron/git/git-lock.js';
import { getGitStatus, commitGitChanges, getGitDiff } from '../dist-electron/git/git-service.js';
import { generateGitMessage } from '../dist-electron/git/git-commit-message.js';

const wait = ms => new Promise(r => setTimeout(r, ms));
function fixture(t, empty = false) {
  const base = mkdtempSync(join(tmpdir(), 'aha Git M1 '));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const cwd = join(base, '开发');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=M1', '-c', 'user.email=m1@example.test', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe', encoding: 'utf8' }).trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'M1');
  git('config', 'user.email', 'm1@example.test');
  git('config', 'commit.gpgsign', 'false');
  if (!empty) git('commit', '--allow-empty', '-m', 'init');
  const remote = join(base, 'remote.git');
  git('init', '--bare', '-b', 'main', remote);
  git('remote', 'add', 'origin', remote);
  const state = async () => {
    const { identity, stagedHash } = await getGitStatus(cwd);
    return { cwd, identity, stagedHash };
  };
  const request = async (action, remote) => {
    const input = { ...await state(), remote };
    const result = await remoteTargets(input);
    assert.ok(result.ok, result.error);
    return { ...input, action, stamp: result.stamp };
  };
  const sync = async action => {
    const result = await syncRemote(await request(action));
    assert.ok(result.ok, result.error);
  };
  return { git, cwd, base, state, request, sync, remote };
}

test('bare remote: publish, push, fetch, fast-forward, reject divergence and detect deleted upstream', async t => {
  const { git, base, sync, cwd, remote, request } = fixture(t);
  await sync('publishBranch');
  assert.equal(git('rev-parse', '--abbrev-ref', '@{u}'), 'origin/main');
  git('commit', '--allow-empty', '-m', 'next');
  await sync('push');
  const other = join(base, 'other');
  git('clone', remote, other);
  const advance = () => {
    git('-C', other, 'commit', '--allow-empty', '-m', 'other');
    git('-C', other, 'push');
  };
  advance();
  await sync('fetch');
  assert.equal((await getGitStatus(cwd)).behind, 1);
  await sync('pull');
  assert.equal(git('rev-parse', 'HEAD'), git('-C', other, 'rev-parse', 'HEAD'));
  advance();
  git('commit', '--allow-empty', '-m', 'local');
  const head = git('rev-parse', 'HEAD');
  const fail = await syncRemote(await request('pull'));
  assert.equal(fail.code, 'diverged', fail.error);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal((await syncRemote(await request('push'))).code, 'diverged');
  git('--git-dir=' + remote, 'update-ref', '-d', 'refs/heads/main');
  await sync('fetch');
  assert.equal((await getGitStatus(cwd)).upstreamGone, true);
});

test('publishBranch from a single-branch clone adds a fetch rule and sets @{u}', async t => {
  const { git, sync, remote } = fixture(t);
  await sync('publishBranch');
  git('config', '--replace-all', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main');
  git('checkout', '-b', 'feat/single-branch-test');
  git('commit', '--allow-empty', '-m', 'feature');
  await sync('publishBranch');
  assert.equal(git('rev-parse', '--abbrev-ref', '@{u}'), 'origin/feat/single-branch-test');
  assert.equal(git('rev-parse', '@{u}'), git('rev-parse', 'HEAD'));
  assert.equal(git('--git-dir=' + remote, 'rev-parse', 'refs/heads/feat/single-branch-test'), git('rev-parse', 'HEAD'));
  assert.deepEqual(git('config', '--get-all', 'remote.origin.fetch').split(/\r?\n/), [
    '+refs/heads/main:refs/remotes/origin/main',
    '+refs/heads/feat/single-branch-test:refs/remotes/origin/feat/single-branch-test',
  ]);
  assert.equal(trackingCoverage(['+refs/heads/*:refs/remotes/origin/*'], 'origin', 'a/b'), 'covered');
  assert.equal(trackingCoverage(['+refs/heads/main:refs/remotes/origin/main'], 'origin', 'a'), 'missing');
  assert.equal(trackingCoverage(['+refs/heads/*:refs/remotes/mirror/*'], 'origin', 'a'), 'custom');
  assert.equal(trackingCoverage(['+refs/heads/*:refs/remotes/origin/*', '^refs/heads/tmp/*'], 'origin', 'a'), 'custom');
});

test('ambiguous targets, fork preference, changed URL, custom push rule and stale checkout fail closed', async t => {
  const { git, base, request, state, remote } = fixture(t);
  const stale = await request('push');
  git('remote', 'set-url', 'origin', join(base, 'moved'));
  assert.match((await syncRemote(stale)).error, /变化/);
  git('remote', 'add', 'fork', remote);
  assert.ok((await remoteTargets(await state())).pushIssue);
  git('config', 'remote.pushDefault', 'origin');
  git('config', 'branch.main.pushRemote', 'fork');
  assert.equal((await remoteTargets(await state())).push, 'fork');
  assert.equal((await remoteTargets({ ...await state(), remote: 'origin' })).push, 'origin');
  git('config', 'remote.fork.push', 'HEAD:refs/heads/unsafe');
  assert.match((await syncRemote(await request('push'))).error, /自定义/);
  const before = await request('fetch', 'fork');
  git('checkout', '-b', 'other');
  assert.match((await syncRemote(before)).error, /变化/);
  assert.equal(git('--git-dir=' + remote, 'branch'), '');
});

test('safe branch deletion requires expected tip, no occupancy and containment by current target', async t => {
  const { git, base, state } = fixture(t);
  git('branch', 'included');
  const oid = git('rev-parse', 'HEAD');
  const del = async (branch, tip = oid) => deleteMergedBranch({ ...await state(), branch, oid: tip });
  git('worktree', 'add', join(base, 'linked'), 'included');
  assert.match((await del('included')).error, /占用/);
  git('worktree', 'remove', join(base, 'linked'));
  assert.ok((await del('included')).ok);
  git('checkout', '-b', 'unmerged');
  git('commit', '--allow-empty', '-m', 'unique');
  const tip = git('rev-parse', 'HEAD');
  git('checkout', 'main');
  assert.match((await del('unmerged')).error, /变化/);
  assert.match((await del('unmerged', tip)).error, /保留/);
});

test('draft generation isolates staged content, masks secrets, bounds bytes, rejects stale index and cancellation', async t => {
  const { git, cwd, state } = fixture(t, true);
  const file = join(cwd, 'data.txt');
  writeFileSync(file, 'api_key=SUPERSECRET123456\n' + '中'.repeat(10000));
  git('add', 'data.txt');
  writeFileSync(file, 'UNSTAGED_PRIVATE');
  const input = { ...await state(), cli: 'codex' };
  const controller = new AbortController();
  assert.equal(await generateGitMessage(input, controller.signal, async ({prompt}) => {
    assert.doesNotMatch(prompt, /UNSTAGED_PRIVATE|SUPERSECRET/);
    assert.match(prompt, /已截断/);
    assert.match(prompt, /data.txt/);
    assert.ok(Buffer.byteLength(prompt) < 17000);
    assert.ok(!prompt.includes('\uFFFD'), 'truncation split a multi-byte character');
    return 'feat: test';
  }), 'feat: test');
  await assert.rejects(generateGitMessage(input, controller.signal, async () => { git('add', 'data.txt'); return 'stale'; }), /变化/);
  controller.abort();
  await assert.rejects(generateGitMessage(input, controller.signal, async () => 'unexpected'), /abort/i);
});

test('writes serialize, reads proceed independently, stale sibling commits cannot duplicate', async t => {
  const { git, cwd, state, base } = fixture(t);
  const other = join(base, 'sibling');
  git('worktree', 'add', '-b', 'other', other);
  writeFileSync(join(cwd, 'a'), 'a');
  git('add', 'a');
  const input = { ...await state(), message: 'single' };
  let release;
  const gate = new Promise(r => { release = r; });
  let entered;
  const locked = new Promise(r => { entered = r; });
  const lock = withGitLocks(null, [cwd], async () => { entered(); await gate; });
  await locked;
  const writes = Promise.all([commitGitChanges(input), commitGitChanges(input)]);
  const read = await getGitDiff({ cwd: other });
  assert.ok(read.ok);
  release();
  await lock;
  assert.equal((await writes).filter(r => r.ok).length, 1);
  assert.equal(git('rev-list', '--count', 'HEAD'), '2');
});

test('termination waits for close before next writer, errors sanitized, help probe resolves', async t => {
  const { git, cwd } = fixture(t);
  assert.ok((await gitCapabilities(cwd)).version.includes('git'));
  assert.equal(gitError('Authentication failed https://test:abc@host/foo').code, 'auth_failed');
  assert.doesNotMatch(gitError('https://secret@host/a?key=value').error, /secret|value/);
  assert.equal(gitError('pre-commit hook failed').code, 'hook_failed');
  git('config', 'alias.waiter', '!node hang.cjs');
  writeFileSync(join(cwd, 'hang.cjs'), "require('fs').writeFileSync('started', '1');setTimeout(()=>require('fs').writeFileSync('late','1'), 1800)");
  const controller = new AbortController();
  const events = [];
  const first = withGitLocks(null, [cwd], async () => {
    await assert.rejects(runGitCommand(['waiter'], { cwd, signal: controller.signal, timeoutMs: 6000 }), /取消/);
    events.push('stopped');
  });
  for (let i = 0; i < 80 && !existsSync(join(cwd,'started')); i++) await wait(50);
  assert.ok(existsSync(join(cwd, 'started')));
  const second = withGitLocks(null, [cwd], async () => { events.push('next'); });
  controller.abort();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['stopped','next']);
  await assert.rejects(runGitCommand(['waiter'], { cwd, timeoutMs: 400 }), /超时/);
  await wait(2000);
  assert.equal(existsSync(join(cwd, 'late')), false);
});

test('spawn-level failure rejects promptly and releases the lock for the next writer', async t => {
  const { base } = fixture(t);
  const missing = join(base, 'missing-dir');
  const events = [];
  let entered;
  const holding = new Promise(r => { entered = r; });
  const first = withGitLocks(null, [missing], async () => {
    entered();
    await assert.rejects(runGitCommand(['status'], { cwd: missing, timeoutMs: 60000 }), /ENOENT|spawn/);
    events.push('failed');
  });
  await holding;
  const second = withGitLocks(null, [missing], async () => { events.push('next'); });
  let timer;
  const hung = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('lock held after spawn failure')), 5000); });
  try { await Promise.race([Promise.all([first, second]), hung]); } finally { clearTimeout(timer); }
  assert.deepEqual(events, ['failed', 'next']);
});

test('loopback auth rejection and unreachable push do not prompt, leak credentials or report success', { timeout: 30000 }, async t => {
  const { git, request } = fixture(t);
  const server = createServer((_req, res) => {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="local-fixture"' });
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = 'http://127.0.0.1:' + server.address().port + '/repo.git';
  git('config', 'credential.helper', '');
  git('config', 'http.proxy', '');
  git('remote', 'set-url', 'origin', addr);
  const auth = await syncRemote(await request('fetch'));
  assert.equal(auth.code, 'auth_failed', auth.error);
  await new Promise(resolve => server.close(resolve));
  const result = await syncRemote(await request('push'));
  assert.equal(result.code, 'unknown', result.error);
  assert.match(result.error, /未知/);
  const retry = await syncRemote(await request('push'));
  assert.match(retry.error, /阻止重复推送/);
  assert.doesNotMatch(gitError('pre-commit hook: token=secret1234567890').error, /secret1234567890/);
});

test('real pre-commit hook rejection keeps staged changes, masks diagnostics and supplies repair context', async t => {
  const { git, cwd, state } = fixture(t);
  const hooks = join(cwd, '.git', 'test-hooks');
  mkdirSync(hooks);
  git('config', 'core.hooksPath', hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho "pre-commit hook: token=secret1234567890" >&2\nexit 1\n', { mode: 0o755 });
  writeFileSync(join(cwd, 'a'), 'file');
  git('add', 'a');
  const result = await commitGitChanges({ ...await state(), message: 'blocked' });
  assert.equal(result.code, 'hook_failed', result.error);
  assert.match(result.error, /pre-commit hook:/);
  assert.doesNotMatch(result.error, /secret1234567890/);
  assert.equal(git('diff', '--cached', '--name-only'), 'a');
  assert.equal(git('rev-list', '--count', 'HEAD'), '1');
});

test('new IPC requires bound identity, strict schema and authorized sender, publishes git:changed', async t => {
  const { cwd, state } = fixture(t);
  const handlers = new Map();
  const changed = [];
  t.mock.method(ipcMain, 'handle', (key, handler) => handlers.set(key, handler));
  registerGitIpc({ liveWindow: () => ({ webContents: { id: 10, send: (name, value) => changed.push({name, value}) } }) });
  const call = (name, input, id = 10) => handlers.get('git:' + name)({sender:{id}},input);
  const input = { cwd, identity:(await state()).identity };
  assert.equal((await call('targets',input)).ok, false);
  assert.ok((await call('status',{cwd})).ok);
  assert.equal((await call('targets',input,11)).ok, false);
  assert.equal((await call('targets',{...input, args:['--force']})).ok, false);
  const targets = await call('targets',input);
  assert.ok(targets.ok);
  assert.ok((await call('sync',{...input, action:'fetch', stamp:targets.stamp,requestId:randomUUID()})).ok);
  assert.equal(changed.at(-1).name, 'git:changed');
  assert.ok(changed.at(-1).value.commonDir);
});

test('mixed changes prioritize commit, conflicts precede commit, draft keys and diagnostic payload are scoped', async () => {
  const code = ts.transpileModule(readFileSync(new URL('../src/lib/git-primary-action.ts', import.meta.url), 'utf8'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const { gitPrimaryAction, gitDraftKey, gitRepairPrompt } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const status = { ok:true, branch:'feature', head:'abc', entries:[{staged:true,unstaged:true}] };
  assert.equal(gitPrimaryAction(status, false), 'commit');
  assert.notEqual(gitDraftKey('a', status), gitDraftKey('a',{...status,branch:'other'}));
  status.entries.push({conflicted:true});
  assert.equal(gitPrimaryAction(status, false), 'repair');
  assert.match(gitRepairPrompt(status, 'hook failed'), /hook failed/);
  status.entries = [];
  assert.equal(gitPrimaryAction({...status,upstreamGone:true}, false), 'gone');
});
