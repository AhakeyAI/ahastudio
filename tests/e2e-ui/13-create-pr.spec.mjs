// Golden path 13: creating a pull request from the Git changes panel, with every way it can stop halfway.
// GitHub and the push are answered in the main process, so the spec needs no network and no account.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

const PR_URL = 'https://github.com/octo/demo/pull/12';
const REPO = { host: 'github.com', path: 'octo/demo' };

/** Answers `channel` with the queued replies in order, the last one again and again. */
const answer = (launch, channel, ...replies) => launch.electronApp.evaluate(({ ipcMain }, [name, values]) => {
  globalThis.__pr ??= { calls: [] };
  globalThis.__pr[name] = values;
  ipcMain.removeHandler(name);
  ipcMain.handle(name, (_event, input) => {
    globalThis.__pr.calls.push([name, input]);
    const queue = globalThis.__pr[name];
    return queue.length > 1 ? queue.shift() : queue[0];
  });
}, [channel, replies]);
const calls = (launch, channel) => launch.electronApp.evaluate(
  (_electron, name) => globalThis.__pr.calls.filter(([called]) => called === name).map(([, input]) => input), channel,
);
const ok = (value) => ({ ok: true, value });
const plan = (more = {}) => ok({
  identity: 'a'.repeat(64), stamp: 'b'.repeat(64), remote: 'origin', remotes: ['origin'],
  head: { repo: 'octo/demo', branch: 'feat/search', oid: 'c'.repeat(40) }, base: { repo: 'octo/demo', branch: 'main' },
  baseRepos: ['octo/demo'], branches: ['main', 'release'], push: 'needed', pushIssue: '', uncommitted: 1,
  forkPoint: 'd'.repeat(40), commits: 3, commitsStale: false, title: '', body: '',
  templates: [{ name: 'pull_request_template.md', body: '## 改动\n\n## 验证\n' }], existing: null, ...more,
});
const created = { repo: 'octo/demo', number: 12, title: '支持按标签搜索', url: PR_URL, draft: true };

spec('13-create-pr', 'create a pull request from the changes panel', async (t, ctx) => {
  const repo = join(ctx.root, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  await git(ctx, ['init', '-b', 'feat/search'], repo);
  await git(ctx, ['config', 'user.name', 'Aha E2E'], repo);
  await git(ctx, ['config', 'user.email', 'e2e@example.invalid'], repo);
  await git(ctx, ['config', 'commit.gpgsign', 'false'], repo);
  await git(ctx, ['add', '-A'], repo);
  await git(ctx, ['commit', '-m', 'chore: initial'], repo);
  await git(ctx, ['remote', 'add', 'origin', 'https://github.com/octo/demo.git'], repo);

  await initProfile(ctx.userData);
  const launch = await launchApp(ctx);
  const { page } = launch;
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const none = (isDefault) => ok({ kind: 'no-pull-request', repo: REPO, branch: 'feat/search', isDefault });
  await answer(launch, 'forge:branch-status', none(true));
  const dialogsApi = dialogs(launch);
  await dialogsApi.nextOpenDialog({ filePaths: [repo] });
  await dialogsApi.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'repo' }).waitFor();
  await page.getByRole('button', { name: /Git、文件与工作/ }).first().click();
  const bar = page.locator('.workspace-right-panel .wrp-pr');

  // The default branch offers nothing; any other one does.
  await waitFor('the status was read', async () => (await calls(launch, 'forge:branch-status')).length > 0);
  await page.locator('.wrp-branch-trigger').waitFor();
  assert.equal(await bar.count(), 0);
  await answer(launch, 'forge:branch-status', none(false));
  await launch.electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('forge:credentials-changed');
  });
  await bar.getByText('这个分支还没有 PR').waitFor();

  await answer(launch, 'forge:create-plan', plan());
  await bar.getByRole('button', { name: '创建 PR' }).click();
  const dialog = page.getByRole('dialog', { name: '创建 PR' });
  await dialog.getByText('3 个提交 · 会先把分支推送到 origin/feat/search').waitFor();
  await dialog.getByText('有 1 个文件的改动还没提交').waitFor();
  const title = dialog.getByLabel('标题', { exact: true });
  const body = dialog.getByLabel('说明（Markdown，可以留空）');
  assert.equal(await body.inputValue(), '## 改动\n\n## 验证\n');
  const submit = dialog.getByRole('button', { name: /创建 PR$|创建草稿 PR$/ });
  assert.equal(await submit.isDisabled(), true, 'a title is required');
  await title.fill('支持按标签搜索');
  await body.fill('按标签过滤结果。');
  await dialog.getByRole('switch', { name: '创建为草稿' }).click();
  assert.equal(await submit.textContent(), '推送并创建草稿 PR');

  // Another target is read again before anything can be created, and the text stays.
  await answer(launch, 'forge:create-plan', { ok: false, failure: { code: 'not_found', message: 'octo/demo 没有分支 nope' } });
  const base = dialog.getByLabel('目标分支');
  await base.fill('nope');
  await base.press('Enter');
  await dialog.getByText('octo/demo 没有分支 nope').waitFor();
  assert.equal(await submit.isDisabled(), true);
  await answer(launch, 'forge:create-plan', plan({ base: { repo: 'octo/demo', branch: 'release' } }));
  await base.fill('release');
  await base.press('Enter');
  await waitFor('the new target is ready', async () => !(await submit.isDisabled()));
  assert.equal(await title.inputValue(), '支持按标签搜索');

  // Push refused: nothing was created. Then pushed but refused: only the second step is left.
  await answer(launch, 'forge:create-pull-request', ok({ kind: 'push-failed', message: '推送被拒绝' }));
  await submit.click();
  await dialog.getByText('分支没有推送成功，PR 未创建。推送被拒绝').waitFor();
  await answer(launch, 'forge:create-pull-request', ok({ kind: 'not-created', failure: { code: 'server_error', message: 'GitHub 暂时不可用（502）' } }));
  await answer(launch, 'forge:create-plan', plan({ base: { repo: 'octo/demo', branch: 'release' }, push: 'none' }));
  await waitFor('ready again', async () => !(await submit.isDisabled()));
  await submit.click();
  await dialog.getByText(/分支已推送，PR 未创建/).waitFor();
  await waitFor('only creating is left', async () => (await submit.textContent()) === '创建草稿 PR' && !(await submit.isDisabled()));

  // Unknown: creating is off until GitHub was asked again.
  await answer(launch, 'forge:create-pull-request', ok({ kind: 'unknown', failure: { code: 'offline', message: '无法连接 GitHub' } }));
  await submit.click();
  await dialog.getByText(/结果未知/).waitFor();
  await waitFor('the reason is in view', () => dialog.getByText(/结果未知/).evaluate((node) => node.getBoundingClientRect().bottom <= window.innerHeight));
  assert.equal(await submit.count(), 0);
  await answer(launch, 'forge:create-plan', { ok: false, failure: { code: 'offline', message: '还是连不上' } },
    plan({ base: { repo: 'octo/demo', branch: 'release' }, push: 'none' }));
  const verify = dialog.getByRole('button', { name: '重新核对' });
  await verify.click();
  await dialog.getByText('还是连不上').waitFor();
  assert.equal(await submit.count(), 0);
  await verify.click();
  await dialog.getByText('已核对：GitHub 上没有这个 PR').waitFor();
  assert.equal(await body.inputValue(), '按标签过滤结果。');

  const before = (await calls(launch, 'forge:create-pull-request')).length;
  await answer(launch, 'forge:create-pull-request', ok({ kind: 'created', pullRequest: created }));
  await answer(launch, 'forge:branch-status', none(false), ok({
    kind: 'pull-request', repo: REPO, branch: 'feat/search', localHead: null,
    pullRequest: {
      repo: REPO, number: 12, headRepo: 'octo/demo', headBranch: 'feat/search', title: created.title, url: PR_URL, state: 'open', draft: true,
      headOid: 'c'.repeat(40), baseBranch: 'release', checks: { state: 'none', total: 0, failed: 0, pending: 0 },
      reviewDecision: null, unresolvedThreads: 0, unresolvedIncomplete: false,
    },
  }));
  await submit.dblclick();
  const done = page.getByRole('dialog', { name: 'PR 已创建' });
  await done.getByText('octo/demo#12 支持按标签搜索（草稿）').waitFor();
  const sent = await calls(launch, 'forge:create-pull-request');
  assert.equal(sent.length, before + 1, 'a double click sends one request');
  assert.deepEqual(sent.at(-1).base, { repo: 'octo/demo', branch: 'release' });
  assert.deepEqual([sent.at(-1).title, sent.at(-1).body, sent.at(-1).draft], ['支持按标签搜索', '按标签过滤结果。', true]);
  await done.getByRole('button', { name: '在 GitHub 打开' }).click();
  await waitFor('the pull request opens in the browser', async () =>
    (await dialogsApi.calls()).some((call) => call.kind === 'openExternal' && call.url === PR_URL));
  await done.getByRole('button', { name: '关闭' }).first().click();
  // GitHub's first answer still misses it; the line asks again on its own.
  await bar.getByText(created.title).waitFor();

  assert.deepEqual(errors, []);
  await quitApp(launch);
  await leakCheck(ctx);
});
