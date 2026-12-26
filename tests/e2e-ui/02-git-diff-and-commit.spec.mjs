// Golden path 2: a real Git repository added through the UI, its diff reviewed in the Git changes
// panel, staged and committed through the panel — verified with real git afterwards.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addFolderViaUi,
  dialogs,
  git,
  launchApp,
  leakCheck,
  nonce,
  quitApp,
  spec,
  waitFor,
} from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

spec('02-git-diff-and-commit', 'git diff review, staging and commit through the panel', async (t, ctx) => {
  const marker = `AHA_GOLDEN_DIFF_${nonce()}`;
  const commitMessage = `test(e2e): golden commit ${nonce()}`;
  const repo = join(ctx.root, 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  const original = 'alpha\nbeta\ngamma\n';
  writeFileSync(join(repo, 'README.md'), '# golden path repo\n');
  writeFileSync(join(repo, 'src', 'app.txt'), original);

  await git(ctx, ['init', '-b', 'main'], repo);
  await git(ctx, ['config', 'user.name', 'Aha E2E'], repo);
  await git(ctx, ['config', 'user.email', 'e2e@example.invalid'], repo);
  await git(ctx, ['config', 'commit.gpgsign', 'false'], repo);
  await git(ctx, ['config', 'core.autocrlf', 'false'], repo);
  await git(ctx, ['add', '-A'], repo);
  await git(ctx, ['commit', '-m', 'chore: initial'], repo);
  writeFileSync(join(repo, 'src', 'app.txt'), original.replace('beta', marker));

  await initProfile(ctx.userData);
  const first = await launchApp(ctx);
  const page = first.page;
  page.setDefaultTimeout(15_000);
  await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });

  // Add the repo through the real UI: landing action → open dialog → grant confirmation.
  const dialogsApi = dialogs(first);
  await dialogsApi.nextOpenDialog({ filePaths: [repo] });
  await dialogsApi.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await waitFor('repo row is the selected folder in the sidebar', async () => {
    return (await page.locator('.terminal-directory-row.is-selected').allTextContents())
      .some((text) => text.includes('repo'));
  });

  // Open the right panel's Git changes tool and select the modified file.
  await page.getByRole('button', { name: /Git、文件与工作/ }).first().click();
  const panel = page.locator('.workspace-right-panel');
  await panel.waitFor({ state: 'visible' });
  const fileRow = panel.locator('.wrp-file-row', { has: page.locator('.wrp-file-name', { hasText: 'app.txt' }) });
  await fileRow.waitFor({ state: 'visible', timeout: 20_000 });
  assert.equal((await fileRow.locator('.wrp-letter').textContent()).trim(), 'M', 'src/app.txt is listed as modified');
  await fileRow.locator('.wrp-file-main').click();

  // The diff preview renders the real deletion and the nonce addition.
  const diffTable = panel.locator('.udiff-table').last();
  await diffTable.waitFor({ state: 'visible' });
  await waitFor('diff rows rendered', async () => {
    const rows = await panel.locator('.udiff-row').allTextContents();
    return rows.length > 2;
  });
  const delRows = await panel.locator('.udiff-row.is-del').allTextContents();
  const addRows = await panel.locator('.udiff-row.is-add').allTextContents();
  assert.ok(delRows.some((text) => text.includes('beta')), `a deletion row shows the old line, got: ${JSON.stringify(delRows)}`);
  assert.ok(addRows.some((text) => text.includes(marker)), `an addition row shows ${marker}, got: ${JSON.stringify(addRows)}`);

  // Stage the file through its row action, verify with real git.
  await fileRow.getByRole('button', { name: '暂存更改' }).click();
  await waitFor('src/app.txt staged (real git)', async () => {
    return (await git(ctx, ['diff', '--cached', '--name-only'], repo)) === 'src/app.txt';
  }, { timeoutMs: 15_000 });

  // Commit through the panel.
  await panel.getByRole('textbox', { name: '提交信息' }).fill(commitMessage);
  await panel.getByRole('button', { name: /提交 \(/ }).click();
  await panel.getByText('工作区干净，没有需要提交的更改。').waitFor({ state: 'visible', timeout: 20_000 });

  // Real-git assertions in the isolated environment.
  assert.equal(await git(ctx, ['log', '-1', '--pretty=%s'], repo), commitMessage);
  assert.equal(await git(ctx, ['status', '--porcelain'], repo), '');
  assert.equal(await git(ctx, ['rev-list', '--count', 'HEAD'], repo), '2');
  assert.ok((await git(ctx, ['show', 'HEAD:src/app.txt'], repo)).includes(marker));

  await quitApp(first);
  await leakCheck(ctx);
});
