// Golden path 12: the code review page. GitHub is answered in the main process, so the spec needs no
// network and no account.

import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

/** Replaces `channel` with a function that runs in the main process and records what it was asked. */
const answer = (launch, channel, body) => launch.electronApp.evaluate(({ ipcMain }, [name, source]) => {
  globalThis.__review ??= [];
  ipcMain.removeHandler(name);
  const reply = new Function('input', source);
  ipcMain.handle(name, (_event, input) => {
    globalThis.__review.push([name, input]);
    return reply(input);
  });
}, [channel, body]);
const asked = (launch, channel) => launch.electronApp.evaluate(
  (_electron, name) => globalThis.__review.filter(([called]) => called === name).map(([, input]) => input), channel,
);

const now = new Date().toISOString();
const item = (number, more = {}) => ({
  repo: { host: 'github.com', path: 'octo/demo' }, number, title: `Change number ${number}`, url: `https://github.com/octo/demo/pull/${number}`,
  author: 'octo', state: 'open', draft: false, createdAt: now, updatedAt: now, checks: 'passing', ...more,
});
const list = (items, more = {}) => ({ items, total: items.length, cursor: null, ...more });
const comment = (id, body) => ({ id, author: 'ann', relation: 'member', body, at: now, url: `https://github.com/octo/demo/pull/1#${id}` });
const detail = {
  summary: {
    repo: { host: 'github.com', path: 'octo/demo' }, number: 1, headRepo: 'fork/demo', headBranch: 'feat/demo', title: 'Change number 1',
    url: 'https://github.com/octo/demo/pull/1', state: 'open', draft: false, headOid: 'a'.repeat(40), baseBranch: 'main',
    checks: { state: 'failing', total: 2, failed: 1, pending: 0 }, reviewDecision: 'changes_requested', unresolvedThreads: 1, unresolvedIncomplete: false, failedChecks: ['lint'], openThreads: ['t1'],
  },
  body: '## Why\n\nBecause **it** matters. ![shot](https://example.com/shot.png)\n\n<img src=x onerror="window.__pwned = 1"><script>window.__pwned = 1</script>\n\n[local](file:///C:/Windows/notepad.exe) [site](https://example.com/page)',
  author: 'octo', createdAt: now, updatedAt: now, additions: 5, deletions: 2, changedFiles: 2, conflicting: true,
  labels: [{ name: 'bug', color: '#ff0000' }], reviewers: [{ name: 'ann', state: 'changes_requested' }],
  checkRuns: [{ id: 'run:1', name: 'unit', group: 'CI', state: 'passed', url: null }, { id: 'run:2', name: 'lint', group: 'CI', state: 'failed', url: 'https://ci.example/lint' }], checkRunsOmitted: 0,
  activity: [
    { kind: 'event', id: 'opened', event: 'opened', author: 'octo', at: now },
    { kind: 'thread', id: 't1', at: now, path: 'src/a.ts', line: 4, resolved: false, outdated: false, omitted: 0, comments: [comment('c1', 'Please rename this')] },
    { kind: 'thread', id: 't2', at: now, path: 'src/b.ts', line: 9, resolved: true, outdated: false, omitted: 0, comments: [comment('c2', 'Settled long ago')] },
  ],
  activityIncomplete: false,
};
const files = {
  files: [
    { path: 'src/a.ts', previousPath: null, status: 'modified', additions: 1, deletions: 1, patch: '@@ -1,2 +1,2 @@\n const same = 1;\n-const before = 2;\n+const after = 2;' },
    { path: 'assets/logo.png', previousPath: null, status: 'added', additions: 0, deletions: 0, patch: null },
  ],
  more: false,
};
const ok = (value) => `return ${JSON.stringify({ ok: true, value })};`;
const failed = (failure) => `return ${JSON.stringify({ ok: false, failure })};`;

spec('12-code-review', 'browse pull requests, read one and its changes', async (_t, ctx) => {
  const repo = join(ctx.root, 'repo');
  mkdirSync(repo, { recursive: true });
  await initProfile(ctx.userData);
  const launch = await launchApp(ctx);
  const { page } = launch;
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const dialogsApi = dialogs(launch);
  const opened = async () => (await dialogsApi.calls()).filter((call) => call.kind === 'openExternal').map((call) => call.url);
  await dialogsApi.nextOpenDialog({ filePaths: [repo] });
  await dialogsApi.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);

  const review = page.getByRole('region', { name: '代码审查', exact: true });
  const entry = page.getByRole('button', { name: /^代码审查/ }).first();

  // A sign-in problem says so and leads to settings, which take over the stage.
  await answer(launch, 'forge:pull-requests', failed({ code: 'signed_out', message: '尚未登录 GitHub' }));
  await entry.click();
  await review.getByRole('alert').waitFor();
  await review.getByRole('button', { name: '打开设置' }).click();
  await page.locator('.settings-nav button[data-section="forge"]').waitFor();

  // From settings the shortcut goes back to the page instead of closing it.
  const mine = Array.from({ length: 7 }, (_, index) => item(index + 1, index === 0 ? { checks: 'failing' } : {}));
  await answer(launch, 'forge:pull-requests', `
    const lists = ${JSON.stringify({ mine: list(mine, { total: 8, cursor: 'next' }), requested: list([item(20, { author: 'ann' })]), team: list([]) })};
    if (input.cursor) lists.mine = ${JSON.stringify(list([item(8)], { total: 8 }))};
    if (input.text) lists.mine = ${JSON.stringify(list([item(5)]))};
    if (input.state === 'closed') lists.mine = ${JSON.stringify(list([item(30, { state: 'merged' })]))};
    return { ok: true, value: { sections: Object.fromEntries(input.sections.map((id) => [id, lists[id]])), incomplete: false } };`);
  await launch.electronApp.evaluate(({ BrowserWindow }) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('forge:credentials-changed');
  });
  await page.keyboard.press('Control+Shift+R');
  const section = (name) => review.getByRole('region', { name, exact: true });
  await section('待我审查').getByText('Change number 20').waitFor();
  await section('需要我的团队审查').getByText('没有 Pull Request').waitFor();
  await page.locator('.settings-nav').waitFor({ state: 'detached' });

  // A long list starts short; the rest and the next page come on demand.
  const rows = section('我创建的').locator('.crv-row');
  assert.equal(await rows.count(), 5);
  await section('我创建的').getByRole('button', { name: /显示更多/ }).click();
  assert.equal(await rows.count(), 7);
  await section('我创建的').getByRole('button', { name: /加载更多/ }).click();
  await waitFor('the next page is added', async () => (await rows.count()) === 8);
  assert.deepEqual((await asked(launch, 'forge:pull-requests')).at(-1), { sections: ['mine'], text: '', state: 'open', cursor: 'next' });

  // Overview.
  await answer(launch, 'forge:pull-request', ok(detail));
  await answer(launch, 'forge:pull-request-files', ok(files));
  await rows.first().click();
  await review.getByRole('heading', { name: 'Change number 1' }).waitFor();
  const text = await review.locator('.crv-overview').innerText();
  for (const part of ['fork:feat/demo', '开放', '与 main 有冲突', '1 项检查失败', 'CI / lint', 'bug', 'Please rename this', 'src/a.ts:4']) {
    assert.ok(text.includes(part), `${part} in ${text}`);
  }
  assert.ok(!text.includes('Settled long ago'), 'a resolved discussion starts folded');

  // What people wrote on GitHub stays text: no image requests, no HTML, no local files.
  assert.equal(await review.locator('.crv-md :is(img, script)').count(), 0);
  assert.equal(await page.evaluate(() => window.__pwned), undefined);
  await review.getByText('local', { exact: true }).click();
  await review.getByText('site', { exact: true }).click();
  await waitFor('the web link opens', async () => (await opened()).includes('https://example.com/page'));
  await review.getByRole('button', { name: '在 GitHub 打开', exact: true }).click();
  await waitFor('the pull request opens', async () => (await opened()).includes(detail.summary.url));
  assert.ok((await opened()).every((url) => url.startsWith('https://')), String(await opened()));
  assert.ok((await dialogsApi.calls()).every((call) => !/openPath|showItem/i.test(call.kind)));

  // Changes.
  await review.getByRole('tab', { name: /差异/ }).click();
  const diff = review.locator('.crv-diff');
  await diff.getByText('const after = 2;').waitFor();
  await review.locator('.crv-file', { hasText: 'logo.png' }).click();
  await diff.getByText(/没有提供这个文件的差异/).waitFor();

  // The Activity Center takes its place, and the page comes back to the same pull request.
  await page.keyboard.press('Control+Shift+A');
  await review.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+Shift+R');
  await review.getByRole('heading', { name: 'Change number 1' }).waitFor();

  // A failed refresh keeps what was read and says so.
  await answer(launch, 'forge:pull-request', failed({ code: 'offline', message: '无法连接 GitHub' }));
  await review.getByRole('button', { name: '刷新 PR' }).click();
  await review.getByText(/刷新失败/).waitFor();
  await review.getByRole('heading', { name: 'Change number 1' }).waitFor();

  // Search, finished ones and a pasted link.
  const search = review.getByRole('textbox', { name: '搜索或粘贴 Pull Request 链接' });
  await search.fill('number 5');
  await waitFor('the search narrows the list', async () => (await rows.allInnerTexts()).join().includes('Change number 5') && (await rows.count()) === 1);
  await search.fill('');
  await review.getByText('已结束', { exact: true }).click();
  await section('我创建的').getByText('Change number 30').waitFor();
  const searches = (await asked(launch, 'forge:pull-requests')).length;
  await search.fill('https://github.com/other/place/pull/9/files');
  await waitFor('the pasted link is read', async () => (await asked(launch, 'forge:pull-request')).some(({ repo: path, number }) => path === 'other/place' && number === 9));
  await review.getByText('无法连接 GitHub').waitFor();
  assert.equal(await review.getByRole('heading', { name: 'Change number 1' }).count(), 0, 'another pull request is never shown in its place');
  assert.equal((await asked(launch, 'forge:pull-requests')).length, searches, 'a link is not searched for');

  // Escape clears the search first, then closes.
  await search.press('Escape');
  assert.equal(await search.inputValue(), '');
  await search.press('Escape');
  await review.waitFor({ state: 'detached' });

  assert.deepEqual(errors, []);
  await quitApp(launch);
  await leakCheck(ctx);
});
