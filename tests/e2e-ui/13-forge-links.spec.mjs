// Golden path 13: a pull request on the conversation it belongs to. Only Electron's network is replaced, so linking,
// storage, watching and the sidebar are the app's own.

import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
import { initProfile } from './support/profile.mjs';

const BRANCHES = { 'feat/demo': 7, 'feat/tree': 8 };

/** Answers api.github.com from `globalThis.__pulls`; the window counts as focused, whatever is in front of it. */
const fakeGitHub = (launch, pulls) => launch.electronApp.evaluate(({ net, BrowserWindow }, [branches, seed]) => {
  const { EventEmitter } = process.getBuiltinModule('node:events');
  const { Readable } = process.getBuiltinModule('node:stream');
  globalThis.__pulls = seed;
  const real = net.request.bind(net);
  const node = (number) => {
    const { title, state, checks } = globalThis.__pulls[number];
    const count = [{ state: checks, count: 1 }];
    return {
      title, state, url: `https://github.com/octo/demo/pull/${number}`, isDraft: false, headRefOid: 'a'.repeat(40), baseRefName: 'main', reviewDecision: null,
      reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
      commits: { nodes: [{ commit: { statusCheckRollup: { state: checks, contexts: { totalCount: 1, checkRunCountsByState: count, statusContextCountsByState: [], nodes: [] } } } }] },
      body: '', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', additions: 1, deletions: 0, changedFiles: 1, mergeable: 'MERGEABLE',
      headRefName: Object.keys(branches).find((name) => branches[name] === number), author: { login: 'octo' }, headRepository: { nameWithOwner: 'octo/demo' },
      labels: { nodes: [] }, reviewRequests: { nodes: [] }, latestReviews: { nodes: [] }, timelineItems: { pageInfo: { hasPreviousPage: false }, nodes: [] },
    };
  };
  const reply = ({ variables }) => {
    const repository = { nameWithOwner: 'octo/demo', parent: null };
    if (variables.number) return { ...repository, pullRequest: node(variables.number) };
    const number = branches[variables.branch];
    const nodes = number ? [{ number, headRefOid: 'a'.repeat(40), headRepository: { nameWithOwner: 'octo/demo' } }] : [];
    return { ...repository, open: { nodes }, done: { nodes: [] } };
  };
  net.request = (options) => {
    if (!String(options?.url).startsWith('https://api.github.com/')) return real(options);
    const request = new EventEmitter();
    request.setHeader = () => {};
    request.abort = () => {};
    request.end = (body) => setImmediate(() => {
      const asked = JSON.parse(body);
      const page = (numbers) => ({ issueCount: numbers.length, pageInfo: { hasNextPage: false, endCursor: null },
        nodes: numbers.map((number) => ({ ...node(number), number, repository: { nameWithOwner: 'octo/demo' } })) });
      const data = asked.variables.mine ? { mine: page([7, 8]), requested: page([]), team: page([]) } : { repository: reply(asked) };
      const response = Readable.from([Buffer.from(JSON.stringify({ data }))]);
      request.emit('response', Object.assign(response, { statusCode: 200, headers: { 'content-type': 'application/json' } }));
    });
    return request;
  };
  BrowserWindow.getFocusedWindow = () => BrowserWindow.getAllWindows()[0] ?? null;
}, [BRANCHES, pulls]);

spec('13-forge-links', 'a pull request linked to a conversation stays on its sidebar row', async (t, ctx) => {
  installMockCodex(ctx);
  ctx.env.GH_TOKEN = 'test-token';
  const shot = async (page, name) => {
    if (!process.env.AHA_E2E_SHOTS) return;
    mkdirSync(process.env.AHA_E2E_SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.AHA_E2E_SHOTS, `${name}.png`) });
  };
  const repo = join(ctx.root, 'repo');
  const tree = join(ctx.root, 'tree');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  for (const args of [
    ['init', '-b', 'feat/demo'], ['config', 'user.name', 'Aha E2E'], ['config', 'user.email', 'e2e@example.invalid'], ['config', 'commit.gpgsign', 'false'],
    ['add', '-A'], ['commit', '-m', 'chore: initial'], ['remote', 'add', 'origin', 'https://github.com/octo/demo.git'], ['worktree', 'add', tree, '-b', 'feat/tree'],
  ]) await git(ctx, args, repo);
  await initProfile(ctx.userData);

  const pulls = {
    7: { title: 'Show linked pull requests', state: 'OPEN', checks: 'SUCCESS' },
    8: { title: 'Work in its own tree', state: 'OPEN', checks: 'PENDING' },
  };
  let launch = await launchApp(ctx, { label: 'first' });
  let { page } = launch;
  page.setDefaultTimeout(15_000);
  await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });
  await fakeGitHub(launch, pulls);
  const native = dialogs(launch);
  const converse = async (folder, name, message) => {
    await native.nextOpenDialog({ filePaths: [folder] });
    await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
    await addFolderViaUi(page);
    await page.locator('.terminal-directory-row.is-selected', { hasText: name }).waitFor();
    await page.keyboard.press('ControlOrMeta+n');
    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    await composer.waitFor({ state: 'visible', timeout: 30_000 });
    await composer.click();
    await composer.fill(message);
    await page.keyboard.press('Enter');
  };
  const row = () => page.locator('.terminal-session-wrap', { hasText: 'main checkout' }).first();
  const chip = () => row().locator('.forge-chip');

  await converse(repo, 'repo', 'main checkout');
  await row().waitFor({ timeout: 30_000 });
  await page.getByRole('button', { name: /Git、文件与工作/ }).first().click();
  const bar = page.locator('.workspace-right-panel .wrp-pr');
  await bar.getByText('Show linked pull requests').waitFor({ timeout: 30_000 });
  assert.equal(await chip().count(), 0, 'the main checkout is not linked by its branch');

  await bar.getByRole('button', { name: '关联到当前对话' }).click();
  await chip().getByText('#7').waitFor();
  assert.equal(await chip().getAttribute('data-tone'), 'success');
  await bar.getByRole('button', { name: '取消关联' }).waitFor();
  await shot(page, '01-linked');

  // The checks fail on GitHub: row and panel follow on their own.
  await launch.electronApp.evaluate(({ app, BrowserWindow }) => {
    globalThis.__pulls[7].checks = 'FAILURE';
    app.emit('browser-window-focus', {}, BrowserWindow.getAllWindows()[0]);
  });
  await waitFor('the chip turns red', async () => (await chip().getAttribute('data-tone')) === 'danger', { timeoutMs: 40_000 });
  await bar.getByText('1 项检查失败').waitFor();

  // A conversation alone in a worktree gets its pull request from the branch.
  await converse(tree, 'tree', 'own worktree');
  const own = () => page.locator('.terminal-session-wrap', { hasText: 'own worktree' }).first().locator('.forge-chip');
  await own().getByText('#8').waitFor({ timeout: 40_000 });
  assert.equal(await own().getAttribute('data-tone'), 'warning');
  await shot(page, '02-worktree');

  // The code review page names the conversation, leads there and back, and manages the link.
  const center = page.getByRole('region', { name: '代码审查' });
  const owners = center.locator('.crv-owners');
  await page.keyboard.press('ControlOrMeta+Shift+r');
  await center.getByText('Work in its own tree').first().click();
  await owners.getByRole('button', { name: 'own worktree 按分支' }).waitFor();
  await owners.getByRole('button', { name: '关联到…' }).click();
  const other = page.getByRole('menuitem', { name: /main checkout/ });
  await page.getByText('在这个仓库中工作').waitFor();
  await other.getByText('repo · feat/demo · 已关联 #7，会改为这个 PR').waitFor();
  await shot(page, '02b-review-link-menu');
  await page.keyboard.press('Escape');
  await owners.getByRole('button', { name: 'own worktree 按分支' }).click();
  await page.locator('.workspace-main, main').getByText('own worktree').first().waitFor();
  const pill = page.getByRole('group', { name: '返回代码审查' });
  await pill.waitFor();
  assert.equal(await center.count(), 0);
  await shot(page, '02c-review-jumped');
  await pill.getByRole('button', { name: /^返回代码审查/ }).click();
  await owners.getByRole('button', { name: '取消关联「own worktree」' }).click();
  await waitFor('the link is gone', async () => (await own().count()) === 0);
  assert.equal(await pill.count(), 0);
  await owners.getByRole('button', { name: '关联到…' }).click();
  await page.getByRole('menuitem', { name: /own worktree/ }).click();
  await owners.getByRole('button', { name: 'own worktree', exact: true }).waitFor();
  await own().getByText('#8').waitFor();
  await page.keyboard.press('ControlOrMeta+Shift+r');

  // Another branch in the main checkout changes nothing, and neither does a restart.
  await git(ctx, ['switch', '-c', 'other'], repo);
  await quitApp(launch);
  launch = await launchApp(ctx, { label: 'second' });
  ({ page } = launch);
  page.setDefaultTimeout(15_000);
  await fakeGitHub(launch, { ...pulls, 7: { ...pulls[7], state: 'MERGED' } });
  await chip().getByText('#7').waitFor({ timeout: 30_000 });
  await waitFor('the merged state arrives', async () => (await chip().getAttribute('data-tone')) === 'accent', { timeoutMs: 40_000 });
  await own().getByText('#8').waitFor({ timeout: 40_000 });

  await row().click({ button: 'right' });
  await page.getByRole('menuitem', { name: '在 GitHub 打开 PR #7' }).waitFor();
  await shot(page, '03-menu');
  await page.getByRole('menuitem', { name: '取消关联 PR #7' }).click();
  await waitFor('the chip is gone', async () => (await chip().count()) === 0);

  // A Workstream carries its pull request the same way. What its integration holds is made up here; the real thing
  // is covered by tests/forge-m2b-workstream-delivery.test.mjs.
  const workstreamId = await page.evaluate(async () => {
    const { snapshot } = await window.vibeMeet.workstream.snapshot({});
    const id = snapshot.workstreams[0].id;
    const linked = await window.vibeMeet.forge.link({ owner: `workstream:${id}`, repo: 'octo/demo', number: 8 });
    if (!linked.ok) throw new Error(linked.failure.message);
    return id;
  });
  const workstream = page.locator('.ws-row-wrap').first();
  await workstream.locator('.forge-chip', { hasText: '#8' }).waitFor();
  await page.keyboard.press('ControlOrMeta+Shift+r');
  const review = page.getByRole('region', { name: '代码审查' });
  await review.getByText('Work in its own tree').first().click();
  await shot(page, '03b-review-workstream');
  await review.locator('.crv-owner[title*="Workstream"]').click();
  await page.getByRole('group', { name: '返回代码审查' }).waitFor();
  await page.locator('.ws-row.is-active, .ws-row[aria-current], .ws-row.is-selected').first().waitFor();
  const deliver = (value) => launch.electronApp.evaluate(({ ipcMain, BrowserWindow }, [reply, id]) => {
    ipcMain.removeHandler('workstream:delivery-review');
    ipcMain.handle('workstream:delivery-review', () => ({ ok: true, deliveries: [], review: null, ...reply }));
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('workstream:changed', { workstreamId: id, reasons: ['workstream:git-delivery'] });
  }, [value, workstreamId]);
  await deliver({ review: {
    integrationId: 'i', branch: 'aha/integration/i', targetBranch: 'main', headOid: 'a'.repeat(40), targetOid: 'b'.repeat(40), sources: ['dev'], commits: ['feat: x'], commitCount: 1,
    files: [{ status: 'A', path: 'x.txt' }], fileCount: 1, blocked: 'main 是受保护分支，不能在这里合入。可以对协调者说「提交 PR」，或用你平时的流程。', blockedCode: 'protected', needsUpdate: false,
  } });
  await workstream.locator('.ws-row').click();
  await page.getByRole('tab', { name: /设置/ }).first().click();
  const section = page.getByRole('region', { name: '合入' });
  await section.getByText('PR #8 Work in its own tree').waitFor();
  await section.scrollIntoViewIfNeeded();
  await shot(page, '04-workstream-open');
  await section.getByRole('button', { name: '审查并合入' }).click();
  await page.getByText('可以对协调者说「提交 PR」').waitFor();
  assert.equal(await page.getByRole('button', { name: '合入 main' }).count(), 0);
  await page.keyboard.press('Escape');
  await deliver({ mergedPullRequest: { url: 'https://github.com/octo/demo/pull/8', number: 8, at: '2026-01-02T03:04:00.000Z', targetBranch: 'main' } });
  await section.getByText('要先拉取才包含这次改动').waitFor();
  await shot(page, '05-workstream-merged');

  await quitApp(launch);
  await leakCheck(ctx);
});
