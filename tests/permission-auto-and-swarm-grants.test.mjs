import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { workerGitEnvironment } from '../dist-electron/git/worker-git.js';

import { makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs';

test('Workstream records a main checkout status change during an isolated worker turn', async t => {
  const root = tmpDir(t);
  const repo = makeRepo(root);
  const { store, service, ws } = await makeRuntime(t, {
    root, repo, behaviors: { writer: async () => { writeFileSync(join(repo, 'changed.txt'), 'during turn'); } },
  });
  const orch = startMcp(service.orchestratorCredentials(ws.id));
  t.after(() => orch.close());
  await orch.call('CreateTask', { title: 'Audit a turn', repoId: ws.primaryRepoId });
  await orch.call('SpawnAgent', { handle: 'writer', cli: 'claude', taskId: 'TASK-1', brief: 'audit fixture' });
  const agent = await waitFor(() => store.listAgents(ws.id).find(a => a.handle === 'writer' && a.lastBoundaryAudit));
  assert.match(agent.lastBoundaryAudit, /工作树状态已变化/);
  assert.equal(store.listBoardEvents(ws.id).filter(e => e.summary.includes('[回合审计]')).length, 1);
});

test('worker Git rejects commits and pushes including previously configured push destinations', t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-worker-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const remote = join(root, 'remote.git');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true });
  git('init', '-q', cwd);
  git('init', '-q', '--bare', remote);
  git('-C', cwd, 'config', 'user.name', 'Test');
  git('-C', cwd, 'config', 'user.email', 'worker@localhost');
  git('-C', cwd, 'commit', '--allow-empty', '-qm', 'initial');
  for (const name of ['origin', 'backup']) git('-C', cwd, 'remote', 'add', name, remote);
  const blocked = 'aha-blocked://push-disabled';
  const key = 'remote.origin.pushurl';
  git('-C', cwd, 'config', key, remote);
  if (git('-C', cwd, '-c', key + '=', '-c', key + '=' + blocked, 'remote', 'get-url', '--push', '--all', 'origin').trim() !== blocked) {
    const warnings = [];
    const warn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const env = workerGitEnvironment(cwd, root);
      assert.ok(env.GIT_CONFIG_COUNT, 'the worker still launches with its Git environment');
      assert.ok(warnings.some(w => w.includes('origin')), 'a warning names the remote whose push URL stays unblocked');
    } finally {
      console.warn = warn;
    }
    git('-C', cwd, 'config', '--unset-all', key);
  }
  const env = { ...process.env, ...workerGitEnvironment(cwd, root) };
  const guarded = (...args) => spawnSync('git', args, { cwd, env, windowsHide: true, encoding: 'utf8' });
  assert.equal(guarded('status', '--porcelain').status, 0);
  const commit = guarded('commit', '--allow-empty', '-m', 'probe');
  assert.notEqual(commit.status, 0);
  assert.match(commit.stderr, /Leave changes uncommitted/);
  for (const name of ['origin', 'backup']) {
    const push = guarded('push', name, 'HEAD:refs/heads/probe');
    assert.notEqual(push.status, 0);
    assert.match(push.stderr, /Pushing is disabled|aha-blocked/);
  }
  assert.equal(git('--git-dir', remote, 'for-each-ref'), '');
});

test('worker Git blocks pushes to unnamed destinations and survives a corrupt GIT_CONFIG_COUNT', t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-worker-git-push-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const remote = join(root, 'remote.git');
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true });
  git('init', '-q', cwd);
  git('init', '-q', '--bare', remote);
  git('-C', cwd, 'config', 'user.name', 'Test');
  git('-C', cwd, 'config', 'user.email', 'worker@localhost');
  git('-C', cwd, 'commit', '--allow-empty', '-qm', 'initial');
  const env = { ...process.env, ...workerGitEnvironment(cwd, root) };
  const push = spawnSync('git', ['push', remote, 'HEAD:refs/heads/x'], { cwd, env, windowsHide: true, encoding: 'utf8' });
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /Pushing is disabled/);
  assert.equal(git('--git-dir', remote, 'for-each-ref'), '');

  const before = process.env.GIT_CONFIG_COUNT;
  process.env.GIT_CONFIG_COUNT = 'abc';
  t.after(() => { if (before === undefined) delete process.env.GIT_CONFIG_COUNT; else process.env.GIT_CONFIG_COUNT = before; });
  const env2 = workerGitEnvironment(cwd, root);
  assert.equal(env2.GIT_CONFIG_KEY_0, 'core.hooksPath');
  assert.match(env2.GIT_CONFIG_COUNT, /^\d+$/);
});
