// Golden path 11: GitHub settings and the pull request line of the Git changes panel. GitHub itself is
// answered in the main process, so the spec needs no network and no account.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

const PR_URL = 'https://github.com/octo/demo/pull/7';

/** Answers `channel` with `globalThis.__forge[channel]`, which the spec replaces as it goes. */
const answer = (launch, channel, reply) => launch.electronApp.evaluate(({ ipcMain }, [name, value]) => {
  globalThis.__forge ??= { calls: [] };
  globalThis.__forge[name] = value;
  ipcMain.removeHandler(name);
  ipcMain.handle(name, (_event, input) => {
    globalThis.__forge.calls.push([name, input]);
    return globalThis.__forge[name];
  });
}, [channel, reply]);
const calls = (launch, channel) => launch.electronApp.evaluate(
  (_electron, name) => globalThis.__forge.calls.filter(([called]) => called === name).length, channel,
);
const announce = (launch) => launch.electronApp.evaluate(({ BrowserWindow }) => {
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send('forge:credentials-changed');
});
const pullRequest = (more = {}) => ({
  ok: true,
  value: {
    kind: 'pull-request', repo: { host: 'github.com', path: 'octo/demo' }, branch: 'feat/demo', localHead: null,
    pullRequest: {
      repo: { host: 'github.com', path: 'octo/demo' }, number: 7, headRepo: 'octo/demo', headBranch: 'feat/demo',
      title: 'Show the pull request of this branch', url: PR_URL, state: 'open', draft: false, headOid: 'a'.repeat(40), baseBranch: 'main',
      checks: { state: 'failing', total: 3, failed: 1, pending: 0 },
      reviewDecision: 'changes_requested', unresolvedThreads: 2, unresolvedIncomplete: false, ...more,
    },
  },
});

spec('11-forge', 'GitHub sign-in settings and the pull request of the current branch', async (t, ctx) => {
  const repo = join(ctx.root, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  await git(ctx, ['init', '-b', 'feat/demo'], repo);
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
  const dialogsApi = dialogs(launch);
  await dialogsApi.nextOpenDialog({ filePaths: [repo] });
  await dialogsApi.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'repo' }).waitFor();

  // The real service, without any credential: a hint that leads to settings and no request.
  await page.getByRole('button', { name: /Git、文件与工作/ }).first().click();
  const bar = page.locator('.workspace-right-panel .wrp-pr');
  await bar.getByRole('button', { name: '设置' }).waitFor({ timeout: 30_000 });

  await answer(launch, 'forge:branch-status', pullRequest());
  await announce(launch);
  await bar.getByText('Show the pull request of this branch').waitFor();
  const text = await bar.textContent();
  for (const part of ['#7', '开放', '1 项检查失败', '要求修改', '2 条未解决']) assert.ok(text.includes(part), `${part} in ${text}`);
  await bar.locator('.wrp-pr-main').click();
  await waitFor('the pull request opens in the browser', async () =>
    (await dialogsApi.calls()).some((call) => call.kind === 'openExternal' && call.url === PR_URL));

  // A manual refresh reads again; a failure offers another try and no stale pull request.
  await answer(launch, 'forge:branch-status', { ok: true, value: { kind: 'failed', failure: { code: 'offline', message: '无法连接 GitHub' } } });
  await bar.getByRole('button', { name: '刷新 PR 状态' }).click();
  await bar.getByText('无法连接 GitHub').waitFor();
  assert.equal(await bar.getByText('#7').count(), 0);
  await answer(launch, 'forge:branch-status', pullRequest({ draft: true }));
  await bar.getByRole('button', { name: '刷新 PR 状态' }).click();
  await bar.getByText('草稿').waitFor();

  // The default branch without a pull request leaves nothing behind.
  await answer(launch, 'forge:branch-status', { ok: true, value: { kind: 'no-pull-request', repo: { host: 'github.com', path: 'octo/demo' }, branch: 'other', isDefault: true } });
  await git(ctx, ['switch', '-c', 'other'], repo);
  await waitFor('the line is gone on the other branch', async () => (await bar.count()) === 0);

  // Settings: a refused token stays in the field with the reason, an accepted one leaves it.
  const status = (more) => ({ ok: true, value: { host: 'github.com', source: null, saved: false, account: null, failure: null, ...more } });
  await answer(launch, 'forge:host-status', status());
  await page.getByRole('button', { name: /^设置 \(/ }).first().click();
  await page.locator('.settings-nav button[data-section="forge"]').click();
  const field = page.locator('#forge-token-input');
  await page.getByText('未登录', { exact: true }).waitFor();
  assert.equal(await field.getAttribute('type'), 'password');
  await answer(launch, 'forge:save-token', { ok: false, failure: { code: 'unauthorized', message: 'GitHub 拒绝了这个 Token' } });
  await field.fill('test-token');
  await page.getByRole('button', { name: '验证并保存' }).click();
  await page.getByText('GitHub 拒绝了这个 Token').waitFor();
  assert.equal(await field.inputValue(), 'test-token');
  const account = { host: 'github.com', login: 'octo-person', source: 'app' };
  await answer(launch, 'forge:save-token', { ok: true, value: account });
  await answer(launch, 'forge:host-status', status({ source: 'app', saved: true, account }));
  await page.getByRole('button', { name: '验证并保存' }).click();
  await page.getByText('Token 已验证并加密保存').waitFor();
  assert.equal(await field.inputValue(), '');
  await announce(launch);
  await page.getByText('octo-person').waitFor();
  await answer(launch, 'forge:delete-token', { ok: true, value: undefined });
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await page.getByText('Token 已删除').waitFor();
  assert.equal(await calls(launch, 'forge:delete-token'), 1);
  await page.getByRole('button', { name: '在 GitHub 创建 Token' }).click();
  await waitFor('the token page opens in the browser', async () =>
    (await dialogsApi.calls()).some((call) => call.kind === 'openExternal' && call.url.endsWith('/personal-access-tokens/new')));

  assert.deepEqual(errors, []);
  await quitApp(launch);
  await leakCheck(ctx);
});
