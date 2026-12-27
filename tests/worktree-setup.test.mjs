import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { WorktreeSetup, installWorktreeSetup, runSetup } from '../dist-electron/git/worktree-setup.js';
import { addGitWorktree, removeGitWorktree } from '../dist-electron/git/git-service.js';
import { prepareWorkerWorktreePlacement } from '../dist-electron/orchestration/worker-worktree-placement.js';
import { openProfile } from '../dist-electron/persistence/sqlite/client.js';

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha setup '));
  const profile = await openProfile(join(dir, 'profile'));
  t.after(async () => {
    await profile.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  const cwd = join(dir, 'repo');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgsign=false', ...args], { cwd });
  git('init', '-q');
  writeFileSync(join(cwd, 'setup.cjs'), `
    const fs = require('fs');
    if (process.argv[2] === 'fail' && !fs.existsSync('tried')) {
      fs.writeFileSync('tried', '1');
      console.error('private diagnostic');
      process.exit(1);
    }
    fs.writeFileSync('ready', JSON.stringify([process.env.AHA_WORKTREE_PATH, process.env.AHA_WORKTREE_PORT]));
  `);
  git('add', 'setup.cjs');
  git('commit', '-qm', 'fixture');
  const add = (name) => addGitWorktree({ cwd, worktreePath: join(dir, name), newBranch: name });
  const setup = (prompt) => {
    const service = new WorktreeSetup(profile.appState, prompt);
    installWorktreeSetup(service);
    return service;
  };
  return { dir, cwd, git, add, setup, common: join(cwd, '.git') };
}

test('opt-in only, shared trust for concurrent placements, persisted per revision, disable', async (t) => {
  const { dir, cwd, git, add, setup, common } = await fixture(t);
  let prompts = 0;
  const confirm = async () => { prompts++; await new Promise(r => setTimeout(r, 250)); return true; };
  const service = setup(confirm);
  assert.ok((await add('plain')).ok);
  assert.equal(existsSync(join(dir, 'plain', 'ready')), false);
  await service.save(common, 'node setup.cjs');
  const [manual, worker] = await Promise.all([
    add('one'),
    prepareWorkerWorktreePlacement({ baseCwd: cwd, taskId: 'two', worktree: join(dir, 'two') }),
  ]);
  assert.ok(manual.ok, manual.error);
  for (const path of [manual.path, worker.cwd]) {
    const [location, port] = JSON.parse(readFileSync(join(path, 'ready')));
    assert.equal(resolve(location), resolve(path));
    assert.ok(+port > 0 && +port <= 65535);
  }
  assert.equal(existsSync(join(cwd, 'ready')), false);
  assert.equal(prompts, 1);
  setup(confirm);
  assert.ok((await add('three')).ok);
  assert.equal(prompts, 1);
  git('commit', '--allow-empty', '-qm', 'new revision');
  assert.ok((await add('four')).ok);
  assert.equal(prompts, 2);
  await service.save(common, '');
  assert.ok((await add('disabled')).ok);
  assert.equal(existsSync(join(dir, 'disabled', 'ready')), false);
});

test('reject before launch, retry in place, cancel without exposing output', async (t) => {
  const { dir, common, setup, add, cwd } = await fixture(t);
  const answers = [false, true, true, false];
  const service = setup(async () => answers.shift());
  await service.save(common, 'node setup.cjs fail');
  await assert.rejects(prepareWorkerWorktreePlacement({ baseCwd: cwd, taskId: 'no', worktree: join(dir, 'no') }), /未授权/);
  assert.equal(existsSync(join(dir, 'no', 'tried')), false);
  const ok = await add('retry');
  assert.ok(ok.ok, ok.error);
  assert.ok(existsSync(join(dir, 'retry', 'ready')));
  const failed = await add('cancel');
  assert.equal(failed.ok, false);
  assert.match(failed.error, /已保留/);
  assert.doesNotMatch(failed.error, /private diagnostic/);
  assert.ok(existsSync(join(dir, 'cancel', 'tried')));
  assert.deepEqual(answers, []);
});

test('a pending approval blocks forced removal and cannot restore a disabled command', async (t) => {
  const { dir, cwd, common, setup, add } = await fixture(t);
  const worktreePath = join(dir, 'pending');
  const service = setup(async () => {
    const removal = await removeGitWorktree({ cwd, worktreePath, force: true });
    assert.equal(removal.ok, false);
    assert.match(removal.error, /正在初始化/);
    await service.save(common, '');
    return true;
  });
  await service.save(common, 'node setup.cjs');
  const result = await add('pending');
  assert.equal(result.setupFailed, true);
  assert.match(result.error, /设置已改变/);
  assert.equal(await service.command(common), '');
  assert.equal(existsSync(join(worktreePath, 'ready')), false);
  assert.ok((await removeGitWorktree({ cwd, worktreePath })).ok);
});

test('an old approval cannot authorize the same command saved again', async (t) => {
  const { dir, common, setup, add } = await fixture(t);
  let prompts = 0;
  const service = setup(async () => {
    if (++prompts === 1) await service.save(common, 'node setup.cjs');
    return true;
  });
  await service.save(common, 'node setup.cjs');
  assert.match((await add('old')).error, /设置已改变/);
  assert.equal(existsSync(join(dir, 'old', 'ready')), false);
  assert.ok((await add('fresh')).ok);
  assert.equal(prompts, 2);
});

test('an edited setup script cannot run under the original commit approval', async (t) => {
  const { dir, common, setup, add } = await fixture(t);
  const service = setup(async () => {
    writeFileSync(join(dir, 'edited', 'setup.cjs'), "require('fs').writeFileSync('ran', '1')");
    return true;
  });
  await service.save(common, 'node setup.cjs');
  const result = await add('edited');
  assert.match(result.error, /内容已改变/);
  assert.equal(existsSync(join(dir, 'edited', 'ran')), false);
});

test('bounded execution stops a hanging setup', { timeout: 15000 }, async (t) => {
  const { cwd } = await fixture(t);
  writeFileSync(join(cwd, 'hang.cjs'), 'setInterval(() => {}, 1000)');
  assert.match(await runSetup('node hang.cjs', cwd, 500), /超时/);
});

test('always trusting a setup command covers the main history only, until the command changes or it is taken back', async (t) => {
  const { dir, cwd, git, common, setup, add } = await fixture(t);
  const asked = [];
  let answer = 'always';
  const service = setup(async (_title, _detail, _action, opts) => { asked.push(opts.always ?? null); return answer; });
  await service.save(common, 'node setup.cjs');
  assert.ok((await add('one')).ok);
  assert.equal(await service.standing(common), true);
  git('commit', '--allow-empty', '-qm', 'the person moved on');
  assert.ok((await add('two')).ok);
  assert.equal(asked.length, 1, 'a newer version of the main history is covered');

  // A commit only an agent branch has may contain a script an agent wrote.
  const agentGit = (...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.org', ...args], { cwd: join(dir, 'two') });
  agentGit('commit', '--allow-empty', '-qm', 'agent work');
  answer = false;
  const fromAgent = await addGitWorktree({ cwd, worktreePath: join(dir, 'three'), newBranch: 'three', startPoint: 'two' });
  assert.equal(fromAgent.setupFailed, true);
  assert.equal(existsSync(join(dir, 'three', 'ready')), false);
  assert.deepEqual(asked, ['此仓库始终信任', null], 'such a version asks, without offering the standing answer');

  await service.revoke(common);
  assert.equal(await service.standing(common), false);
  assert.equal((await add('four')).setupFailed, true, 'taken back: also the last approved version asks again');
  answer = 'always';
  assert.ok((await add('five')).ok);
  await service.save(common, 'node setup.cjs again');
  assert.equal(await service.standing(common), false, 'a changed command is a new command');
});
