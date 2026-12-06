import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import test from 'node:test';
import { createPrivateRepository, repositorySetup } from '../dist-electron/collaboration/repository-creation.js';
import { discoverProject } from '../dist-electron/collaboration/project-identity.js';

function git(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
}

function createFakeGitHub(bareRemote, login = 'fixture') {
  const calls = [];
  const github = async (args) => {
    calls.push(args);
    if (args[0] === 'auth' && args[1] === 'status') return 'Logged in';
    if (args[0] === 'api' && args.at(-1) === 'user') {
      return JSON.stringify({ type: 'User', login });
    }
    if (args[0] === 'repo' && args[1] === 'create') return '';
    if (args[0] === 'repo' && args[1] === 'edit') return '';
    throw new Error(`Unexpected gh args: ${args.join(' ')}`);
  };
  return { github, calls, bareRemote };
}

test('plain empty folder auto-initializes git, creates empty initial commit, pushes, and resolves identity', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aha-auto-init-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bare = join(root, 'remote.git');
  git(root, 'init', '--bare', '-b', 'main', bare);
  const folder = join(root, '周报');
  await mkdir(folder);

  const plan = await repositorySetup(folder);
  assert.ok(plan);
  assert.equal(plan.needsInit, true);
  assert.equal(plan.needsInitialCommit, true);
  assert.equal(plan.branch, 'main');
  assert.equal(plan.commit, '');
  assert.equal(plan.suggestedName, 'ahastation-project');

  // Cancelling confirmCreate must leave zero side effects on disk.
  const { github, calls } = createFakeGitHub(bare);
  const cancelled = await createPrivateRepository({
    cwd: folder,
    name: 'weekly-report',
    github,
    confirmCreate: async () => false,
    confirmPush: async () => true,
    assertCurrent: () => {},
  });
  assert.equal(cancelled.status, 'cancelled');
  await assert.rejects(access(join(folder, '.git')));

  // Redirect github.com push URL to local bare repo via temporary git config env.
  const prevCount = process.env.GIT_CONFIG_COUNT;
  const prevKey0 = process.env.GIT_CONFIG_KEY_0;
  const prevVal0 = process.env.GIT_CONFIG_VALUE_0;
  const prevKey1 = process.env.GIT_CONFIG_KEY_1;
  const prevVal1 = process.env.GIT_CONFIG_VALUE_1;
  const prevKey2 = process.env.GIT_CONFIG_KEY_2;
  const prevVal2 = process.env.GIT_CONFIG_VALUE_2;
  process.env.GIT_CONFIG_COUNT = '3';
  process.env.GIT_CONFIG_KEY_0 = 'core.autocrlf';
  process.env.GIT_CONFIG_VALUE_0 = 'false';
  process.env.GIT_CONFIG_KEY_1 = `url.${bare.replace(/\\/g, '/')}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_1 = 'https://github.com/fixture/weekly-report';
  process.env.GIT_CONFIG_KEY_2 = 'protocol.file.allow';
  process.env.GIT_CONFIG_VALUE_2 = 'always';
  t.after(() => {
    const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore('GIT_CONFIG_COUNT', prevCount);
    restore('GIT_CONFIG_KEY_0', prevKey0);
    restore('GIT_CONFIG_VALUE_0', prevVal0);
    restore('GIT_CONFIG_KEY_1', prevKey1);
    restore('GIT_CONFIG_VALUE_1', prevVal1);
    restore('GIT_CONFIG_KEY_2', prevKey2);
    restore('GIT_CONFIG_VALUE_2', prevVal2);
  });

  const pushed = await createPrivateRepository({
    cwd: folder,
    name: 'weekly-report',
    github,
    confirmCreate: async () => true,
    confirmPush: async (_url, branch, commit) => {
      assert.equal(branch, 'main');
      assert.match(commit, /^[a-f0-9]{40}$/);
      return true;
    },
    assertCurrent: () => {},
  });
  assert.equal(pushed.status, 'pushed');
  assert.equal(pushed.url, 'https://github.com/fixture/weekly-report');
  assert.equal(git(folder, 'rev-parse', 'HEAD'), git(bare, 'rev-parse', 'main'));
  assert.equal(git(folder, 'ls-tree', '-r', '--name-only', 'HEAD'), '');
  assert.equal(await repositorySetup(folder), undefined);
  assert.deepEqual(calls.filter(c => c[0] === 'repo'), [
    ['repo', 'create', 'fixture/weekly-report', '--private'],
    ['repo', 'edit', 'fixture/weekly-report', '--default-branch', 'main'],
  ]);

  const discovered = await discoverProject(folder);
  assert.equal(discovered.status, 'resolved');
  assert.equal(discovered.repository?.canonicalUrl, 'https://github.com/fixture/weekly-report');
  assert.equal(discovered.repositoryIdentity.initialCommit, git(folder, 'rev-parse', 'HEAD'));
});

test('plain non-empty folder does not commit untracked secrets during auto-init', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aha-auto-init-files-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bare = join(root, 'remote.git');
  git(root, 'init', '--bare', '-b', 'main', bare);
  const folder = join(root, 'my-notes');
  await mkdir(folder);
  await writeFile(join(folder, '.env'), 'SECRET_TOKEN=do-not-leak\n');
  await writeFile(join(folder, 'draft.txt'), 'local draft\n');

  const { github } = createFakeGitHub(bare);
  const prevCount = process.env.GIT_CONFIG_COUNT;
  const prevKey0 = process.env.GIT_CONFIG_KEY_0;
  const prevVal0 = process.env.GIT_CONFIG_VALUE_0;
  const prevKey1 = process.env.GIT_CONFIG_KEY_1;
  const prevVal1 = process.env.GIT_CONFIG_VALUE_1;
  process.env.GIT_CONFIG_COUNT = '2';
  process.env.GIT_CONFIG_KEY_0 = `url.${bare.replace(/\\/g, '/')}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = 'https://github.com/fixture/my-notes';
  process.env.GIT_CONFIG_KEY_1 = 'protocol.file.allow';
  process.env.GIT_CONFIG_VALUE_1 = 'always';
  t.after(() => {
    const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore('GIT_CONFIG_COUNT', prevCount);
    restore('GIT_CONFIG_KEY_0', prevKey0);
    restore('GIT_CONFIG_VALUE_0', prevVal0);
    restore('GIT_CONFIG_KEY_1', prevKey1);
    restore('GIT_CONFIG_VALUE_1', prevVal1);
  });

  const pushed = await createPrivateRepository({
    cwd: folder,
    name: 'my-notes',
    github,
    confirmCreate: async () => true,
    confirmPush: async () => true,
    assertCurrent: () => {},
  });
  assert.equal(pushed.status, 'pushed');
  assert.equal(git(folder, 'ls-tree', '-r', '--name-only', 'HEAD'), '');
  const status = git(folder, 'status', '--short', '--untracked-files=all');
  assert.match(status, /\?\? \.env/);
  assert.match(status, /\?\? draft\.txt/);
});

test('0-commit git init repository creates empty initial commit and succeeds', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aha-auto-init-unborn-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bare = join(root, 'remote.git');
  git(root, 'init', '--bare', '-b', 'main', bare);
  const folder = join(root, 'unborn-repo');
  await mkdir(folder);
  git(folder, 'init', '-b', 'main');

  const plan = await repositorySetup(folder);
  assert.ok(plan);
  assert.equal(plan.needsInit, false);
  assert.equal(plan.needsInitialCommit, true);
  assert.equal(plan.branch, 'main');
  assert.equal(plan.commit, '');
  assert.equal(plan.suggestedName, 'unborn-repo');

  const { github } = createFakeGitHub(bare);
  const prevCount = process.env.GIT_CONFIG_COUNT;
  const prevKey0 = process.env.GIT_CONFIG_KEY_0;
  const prevVal0 = process.env.GIT_CONFIG_VALUE_0;
  const prevKey1 = process.env.GIT_CONFIG_KEY_1;
  const prevVal1 = process.env.GIT_CONFIG_VALUE_1;
  process.env.GIT_CONFIG_COUNT = '2';
  process.env.GIT_CONFIG_KEY_0 = `url.${bare.replace(/\\/g, '/')}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = 'https://github.com/fixture/unborn-repo';
  process.env.GIT_CONFIG_KEY_1 = 'protocol.file.allow';
  process.env.GIT_CONFIG_VALUE_1 = 'always';
  t.after(() => {
    const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore('GIT_CONFIG_COUNT', prevCount);
    restore('GIT_CONFIG_KEY_0', prevKey0);
    restore('GIT_CONFIG_VALUE_0', prevVal0);
    restore('GIT_CONFIG_KEY_1', prevKey1);
    restore('GIT_CONFIG_VALUE_1', prevVal1);
  });

  const pushed = await createPrivateRepository({
    cwd: folder,
    name: 'unborn-repo',
    github,
    confirmCreate: async () => true,
    confirmPush: async () => true,
    assertCurrent: () => {},
  });
  assert.equal(pushed.status, 'pushed');
  assert.equal(git(folder, 'rev-parse', 'HEAD'), git(bare, 'rev-parse', 'main'));
});

test('safety guards reject filesystem root, home dir, tmpdir root, and parent of existing git repos', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aha-auto-init-guard-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(await repositorySetup(parse(root).root), undefined);
  assert.equal(await repositorySetup(homedir()), undefined);
  assert.equal(await repositorySetup(tmpdir()), undefined);

  // Parent directory containing a child Git repo must be rejected.
  const parentOfRepos = join(root, 'workspace');
  const childRepo = join(parentOfRepos, 'existing-repo');
  await mkdir(childRepo, { recursive: true });
  git(childRepo, 'init', '-b', 'main');
  assert.equal(await repositorySetup(parentOfRepos), undefined);

  // Broken .git file inside plain dir must be rejected.
  const broken = join(root, 'broken-git');
  await mkdir(broken);
  await writeFile(join(broken, '.git'), 'gitdir: ./missing-target\n');
  assert.equal(await repositorySetup(broken), undefined);
});

test('auto-init succeeds even when local/global git user.name and user.email are unset', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'aha-auto-init-noid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bare = join(root, 'remote.git');
  git(root, 'init', '--bare', '-b', 'main', bare);
  const folder = join(root, 'fresh-pc-folder');
  await mkdir(folder);
  const emptyGlobalConfig = join(root, 'empty-gitconfig');
  await writeFile(emptyGlobalConfig, '');

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM;
  const prevCount = process.env.GIT_CONFIG_COUNT;
  const prevKey0 = process.env.GIT_CONFIG_KEY_0;
  const prevVal0 = process.env.GIT_CONFIG_VALUE_0;
  const prevKey1 = process.env.GIT_CONFIG_KEY_1;
  const prevVal1 = process.env.GIT_CONFIG_VALUE_1;
  process.env.GIT_CONFIG_GLOBAL = emptyGlobalConfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_COUNT = '2';
  process.env.GIT_CONFIG_KEY_0 = `url.${bare.replace(/\\/g, '/')}.insteadOf`;
  process.env.GIT_CONFIG_VALUE_0 = 'https://github.com/fixture/fresh-pc-folder';
  process.env.GIT_CONFIG_KEY_1 = 'protocol.file.allow';
  process.env.GIT_CONFIG_VALUE_1 = 'always';
  t.after(() => {
    const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore('GIT_CONFIG_GLOBAL', prevGlobal);
    restore('GIT_CONFIG_NOSYSTEM', prevNoSys);
    restore('GIT_CONFIG_COUNT', prevCount);
    restore('GIT_CONFIG_KEY_0', prevKey0);
    restore('GIT_CONFIG_VALUE_0', prevVal0);
    restore('GIT_CONFIG_KEY_1', prevKey1);
    restore('GIT_CONFIG_VALUE_1', prevVal1);
  });

  const { github } = createFakeGitHub(bare, 'fixture');
  const pushed = await createPrivateRepository({
    cwd: folder,
    name: 'fresh-pc-folder',
    github,
    confirmCreate: async () => true,
    confirmPush: async () => true,
    assertCurrent: () => {},
  });
  assert.equal(pushed.status, 'pushed');
  assert.equal(git(folder, 'log', '-1', '--format=%an <%ae>'), 'fixture <fixture@users.noreply.github.com>');
});
