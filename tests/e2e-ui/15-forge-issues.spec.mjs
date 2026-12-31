// Golden path 15: from an issue to its own worktree and to Workstream tasks. Only GitHub's network is fake;
// the worktree, prompts, issue ownership, task import and coordinator draft are the app's own.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
import { initProfile } from './support/profile.mjs';

const fakeGitHub = (launch) => launch.electronApp.evaluate(({ net, BrowserWindow }) => {
  const { EventEmitter } = process.getBuiltinModule('node:events');
  const { Readable } = process.getBuiltinModule('node:stream');
  const AT = '2026-01-01T00:00:00Z';
  globalThis.__issues = { failTen: true };
  const item = (number, title, state = 'OPEN') => ({
    number, title, url: `https://github.com/octo/demo/issues/${number}`, state, stateReason: state === 'OPEN' ? null : 'COMPLETED',
    createdAt: '2026-01-01T00:00:00Z', updatedAt: AT, author: { login: 'ann' }, repository: { nameWithOwner: 'octo/demo' },
    comments: { totalCount: number === 7 ? 2 : 0 }, labels: { nodes: [{ name: 'bug', color: 'd73a4a' }] },
  });
  const comment = (id, login, authorAssociation, body) => ({
    id, body, createdAt: AT, url: `https://github.com/octo/demo/issues/7#${id}`, viewerDidAuthor: false, authorAssociation, author: { login },
  });
  const detail = (number) => ({
    ...item(number, number === 7 ? 'Keep sessions alive' : number === 8 ? 'Explain retries' : 'Fix the remaining bug'),
    body: number === 7 ? 'The **session** ends too early.' : `Please fix issue ${number}.`,
    viewerDidAuthor: false, authorAssociation: 'NONE',
    comments: {
      totalCount: number === 7 ? 2 : 0,
      nodes: number === 7 ? [comment('c1', 'ann', 'MEMBER', 'member comment'), comment('c2', 'eve', 'NONE', 'outside comment')] : [],
    },
    assignees: { nodes: [{ login: 'ann' }] },
    closedByPullRequestsReferences: {
      nodes: number === 7 ? [{ number: 20, title: 'Keep the session', state: 'OPEN', repository: { nameWithOwner: 'octo/demo' } }] : [],
    },
  });
  const page = (numbers) => ({
    issueCount: numbers.length, pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [...numbers.map(number => item(number, number === 7 ? 'Keep sessions alive' : number === 8 ? 'Explain retries' : number === 10 ? 'Fix the remaining bug' : 'Old issue')),
      ...(numbers.length > 1 ? [null, {}] : [])],
  });
  const real = net.request.bind(net);
  net.request = (options) => {
    const url = String(options?.url);
    if (!url.startsWith('https://api.github.com/')) return real(options);
    const request = new EventEmitter();
    request.setHeader = () => {};
    request.abort = () => {};
    request.end = (body) => setImmediate(() => {
      const payload = body ? JSON.parse(body) : {};
      const { query = '', variables = {} } = payload;
      let reply;
      if (query.includes('closedByPullRequestsReferences')) {
        if (variables.number === 10 && globalThis.__issues.failTen) {
          reply = { data: { repository: { defaultBranchRef: { name: 'main' }, issue: null } }, errors: [{ type: 'NOT_FOUND' }] };
        } else {
          reply = { data: { repository: { defaultBranchRef: { name: 'main' }, issue: detail(variables.number) } } };
        }
      } else if (query.includes('... on Issue')) {
        const closed = Object.values(variables).some(value => typeof value === 'string' && value.includes('is:closed'));
        const none = Object.values(variables).some(value => typeof value === 'string' && value.includes('no such issue'));
        const numbers = none ? [] : closed ? [11] : [7, 8, 10];
        const data = {};
        for (const section of ['assigned', 'repos', 'mine']) {
          if (!variables[section]) continue;
          data[section] = page(section === 'assigned' ? numbers.filter(number => number === 7 || number === 11)
            : section === 'mine' ? numbers.filter(number => number === 8) : numbers);
        }
        reply = { data };
      } else if (query.includes('viewer')) {
        reply = { data: { viewer: { login: 'octo' } } };
      } else if (variables.mine) {
        const empty = { issueCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
        reply = { data: { mine: empty, requested: empty, team: empty } };
      } else {
        reply = { data: { repository: { nameWithOwner: 'octo/demo', parent: null, open: { nodes: [] }, done: { nodes: [] } } } };
      }
      const response = Readable.from([Buffer.from(JSON.stringify(reply))]);
      request.emit('response', Object.assign(response, { statusCode: 200, headers: { 'content-type': 'application/json' } }));
    });
    return request;
  };
  BrowserWindow.getFocusedWindow = () => BrowserWindow.getAllWindows()[0] ?? null;
});

spec('15-forge-issues', 'an issue reaches a worktree, an existing conversation, and Workstream tasks', async (_t, ctx) => {
  const sent = installMockCodex(ctx);
  ctx.env.GH_TOKEN = 'test-token';
  const shot = async (page, name) => {
    if (!process.env.AHA_E2E_SHOTS) return;
    mkdirSync(process.env.AHA_E2E_SHOTS, { recursive: true });
    await page.screenshot({ path: join(process.env.AHA_E2E_SHOTS, `${name}.png`) });
  };
  const repo = join(ctx.root, 'repo');
  const hub = join(ctx.root, 'hub.git');
  const tree = join(ctx.root, 'repo-issue-7');
  mkdirSync(repo, { recursive: true });
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  for (const args of [
    ['init', '-b', 'main'], ['config', 'user.name', 'Aha E2E'], ['config', 'user.email', 'e2e@example.invalid'], ['config', 'commit.gpgsign', 'false'],
    ['add', '-A'], ['commit', '-m', 'chore: initial'], ['clone', '--bare', repo, hub], ['remote', 'add', 'origin', 'git@github.com:octo/demo.git'],
  ]) await git(ctx, args, repo);
  const ssh = join(ctx.root, 'ssh.mjs');
  writeFileSync(ssh, `import { spawn } from 'node:child_process';
const service = /git-(receive|upload)-pack/.exec(process.argv.slice(2).join(' '))[1];
spawn('git', [service + '-pack', ${JSON.stringify(hub)}], { stdio: 'inherit' }).on('exit', (code) => process.exit(code ?? 1));
`);
  Object.assign(ctx.env, { GIT_SSH_COMMAND: `node "${ssh.replaceAll('\\', '/')}"`, GIT_SSH_VARIANT: 'simple' });
  await initProfile(ctx.userData);

  const launch = await launchApp(ctx);
  const { page } = launch;
  page.setDefaultTimeout(20_000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });
  await fakeGitHub(launch);
  const native = dialogs(launch);
  await native.nextOpenDialog({ filePaths: [repo] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'repo' }).waitFor();
  const composer = () => page.getByRole('textbox', { name: '消息', exact: true }).filter({ visible: true });
  await page.keyboard.press('ControlOrMeta+n');
  await composer().waitFor({ timeout: 30_000 });
  await composer().fill('main checkout');
  await composer().press('Enter');
  await page.locator('.terminal-session-wrap', { hasText: 'main checkout' }).first().waitFor({ timeout: 30_000 });

  await page.getByRole('button', { name: '新建 Workstream' }).first().click();
  const setup = page.getByRole('dialog');
  await setup.getByRole('button', { name: '继续' }).click();
  await setup.getByRole('textbox', { name: '名称' }).fill('Issue 任务');
  await setup.getByRole('button', { name: '启动 Workstream' }).click();
  await setup.waitFor({ state: 'hidden', timeout: 60_000 });
  await composer().waitFor({ timeout: 30_000 });
  const workstreamId = await page.evaluate(async () => {
    const reply = await window.vibeMeet.workstream.snapshot({});
    if (!reply.ok || !reply.snapshot.activeWorkstreamId) throw new Error('Workstream 没有启动');
    return reply.snapshot.activeWorkstreamId;
  });

  // The three groups, state filter, search and pasted links all use the real Issue query and mapping.
  await page.keyboard.press('Control+Shift+R');
  const review = page.getByRole('region', { name: '代码审查', exact: true });
  await review.getByRole('radio', { name: 'Issue', exact: true }).click();
  const repos = review.getByRole('region', { name: '本机仓库', exact: true });
  await repos.getByText('Keep sessions alive').waitFor();
  await review.getByRole('region', { name: '指派给我', exact: true }).getByText('Keep sessions alive').waitFor();
  await review.getByRole('region', { name: '我创建的', exact: true }).getByText('Explain retries').waitFor();
  const search = review.getByRole('textbox', { name: '搜索或粘贴 Issue 链接' });
  await search.fill('no such issue');
  await repos.getByText('没有 Issue').waitFor();
  await search.fill('');
  await repos.getByText('Explain retries').waitFor();
  await review.getByRole('radio', { name: '已关闭', exact: true }).click();
  await repos.getByText('Old issue').waitFor();
  await review.getByRole('radio', { name: '未关闭', exact: true }).click();
  await repos.getByText('Keep sessions alive').waitFor();
  await search.fill('https://github.com/octo/demo/issues/7');
  const detail = review.getByRole('main', { name: 'Issue #7' });
  await detail.getByRole('heading', { name: 'Keep sessions alive' }).waitFor();
  await detail.getByText('The session ends too early.').waitFor();
  await detail.getByText('outside comment').waitFor();
  await detail.getByText('Keep the session', { exact: true }).waitFor();
  await shot(page, '01-issue');

  // The member's comment is picked, the outside user's is not. A new conversation gets a new branch and worktree.
  await detail.getByRole('button', { name: '开始处理…' }).click();
  const start = page.getByRole('dialog', { name: '处理 Issue' });
  const member = start.getByRole('checkbox', { name: /member comment/ });
  const outside = start.getByRole('checkbox', { name: /outside comment/ });
  assert.equal(await member.isChecked(), true);
  assert.equal(await outside.isChecked(), false);
  const target = start.getByRole('button', { name: '交给' });
  await waitFor('the targets are ready', () => target.isEnabled());
  assert.match(await target.innerText(), /新建对话/);
  await shot(page, '02-start');
  await start.getByRole('button', { name: '填入 Issue 和 1 条评论' }).click();
  await start.waitFor({ state: 'detached', timeout: 60_000 });
  const pill = page.getByRole('group', { name: '返回代码审查' });
  await pill.waitFor();
  await waitFor('the issue draft arrives', async () => /github-content/.test(await composer().inputValue()));
  const draft = await composer().inputValue();
  for (const part of ['Keep sessions alive', 'The **session** ends too early.', 'member comment', '不要推送']) assert.ok(draft.includes(part), part);
  assert.ok(!draft.includes('outside comment'));
  assert.ok(!JSON.stringify(sent()).includes('member comment'), 'the draft is not sent for the person');
  assert.ok(existsSync(join(tree, '.git')));
  assert.equal(String(await git(ctx, ['branch', '--show-current'], tree)).trim(), 'fix/issue-7-keep-sessions-alive');
  assert.equal(String(await git(ctx, ['rev-parse', 'HEAD'], tree)).trim(), String(await git(ctx, ['--git-dir', hub, 'rev-parse', 'refs/heads/main'], ctx.root)).trim());
  await shot(page, '03-issue-draft');
  await composer().press('Control+End');
  await composer().press('Enter');
  await waitFor('the person sends the issue', async () => JSON.stringify(sent()).includes('member comment'));

  // Once that conversation has a turn, the Issue names it and can fill its composer again without another worktree.
  await pill.getByRole('button', { name: /^返回代码审查/ }).click();
  await detail.locator('.crv-facts .crv-owners').first().locator('.crv-owner').waitFor();
  await shot(page, '04-working');
  await detail.getByRole('button', { name: '开始处理…' }).click();
  await waitFor('the current worker is the default', async () => !/新建对话/.test(await target.innerText()));
  assert.equal(await start.getByRole('checkbox', { name: /outside comment/ }).isChecked(), false);
  await start.getByRole('button', { name: '填入 Issue 和 1 条评论' }).click();
  await start.waitFor({ state: 'detached', timeout: 30_000 });
  await waitFor('the existing conversation gets the draft', async () => (await composer().inputValue()).includes('member comment'));
  await pill.getByRole('button', { name: /^返回代码审查/ }).click();

  // Three imports: two succeed, one fails, and a retry finishes just the failed one.
  await review.getByRole('button', { name: '多选', exact: true }).click();
  for (const number of [7, 8, 10]) await repos.locator(`.crv-row[title="octo/demo#${number}"]`).click();
  await review.locator('.crv-ticked').getByRole('button', { name: '导入为任务…' }).click();
  const importing = page.getByRole('dialog', { name: '导入为任务' });
  const chooseWorkstream = async () => {
    const select = importing.getByRole('button', { name: '导入到' });
    await waitFor('Workstreams are ready', () => select.isEnabled());
    await select.click();
    await page.getByRole('menuitemradio', { name: /Issue 任务/ }).click();
  };
  await chooseWorkstream();
  await importing.getByRole('button', { name: '导入 3 个', exact: true }).click();
  await waitFor('the partial results arrive', async () => (await importing.locator('.fixd-result').allInnerTexts()).some(text => text.includes('失败')));
  const partial = await importing.locator('.fixd-result').allInnerTexts();
  assert.equal(partial.filter(text => text.includes('已创建')).length, 2);
  assert.equal(partial.filter(text => text.includes('失败')).length, 1);
  await shot(page, '05-import-partial');
  await launch.electronApp.evaluate(() => { globalThis.__issues.failTen = false; });
  await importing.getByRole('button', { name: '重试 1 个', exact: true }).click();
  await waitFor('the retry creates the last task', async () => {
    const texts = await importing.locator('.fixd-result').allInnerTexts();
    return texts.length === 3 && texts.every(text => text.includes('已创建'));
  });
  const tasks = async () => page.evaluate(async (id) => {
    const reply = await window.vibeMeet.workstream.snapshot({ workstreamId: id });
    if (!reply.ok) throw new Error(reply.error);
    return reply.snapshot.tasks.map(task => ({ id: task.id, title: task.title, links: task.links }));
  }, workstreamId);
  assert.equal((await tasks()).length, 3);
  await importing.getByRole('button', { name: '交给协调者…' }).click();
  await importing.waitFor({ state: 'detached' });
  await waitFor('the coordinator draft arrives', async () => (await composer().inputValue()).includes('请安排处理从 GitHub Issue 导入的任务'));
  const coordinated = await composer().inputValue();
  for (const task of await tasks()) assert.ok(coordinated.includes(task.id), task.id);
  assert.match(coordinated, /不要推送，也不要合入目标分支/);
  assert.ok(!JSON.stringify(sent()).includes('请安排处理从 GitHub Issue 导入的任务'));
  await shot(page, '06-coordinator-draft');

  // Importing the same Issue again finds its task instead of creating another.
  await pill.getByRole('button', { name: /^返回代码审查/ }).click();
  await detail.getByRole('button', { name: '导入为任务…' }).click();
  await chooseWorkstream();
  await importing.getByRole('button', { name: '导入 1 个', exact: true }).click();
  await importing.getByText(/之前已导入/).waitFor();
  assert.equal((await tasks()).length, 3);
  await shot(page, '07-duplicate');
  await importing.getByRole('button', { name: '完成', exact: true }).click();
  await importing.waitFor({ state: 'detached' });

  if (process.env.AHA_E2E_SHOTS) {
    await page.getByRole('button', { name: /^设置 \(/ }).first().click();
    await page.getByRole('region', { name: '设置' }).getByRole('button', { name: '外观', exact: true }).click();
    await page.getByRole('radio', { name: '浅色' }).first().click();
    await page.keyboard.press('Escape');
    await review.waitFor({ state: 'visible' });
    await detail.getByRole('heading', { name: 'Keep sessions alive' }).waitFor();
    await shot(page, '08-light-issue');
    await detail.getByRole('button', { name: '开始处理…' }).click();
    await start.getByRole('checkbox', { name: /outside comment/ }).waitFor();
    await waitFor('the light dialog finds its targets', () => target.isEnabled());
    await shot(page, '09-light-start');
    await page.keyboard.press('Escape');
    await start.waitFor({ state: 'detached' });
  }
  assert.deepEqual(errors, []);
  await quitApp(launch);
  await leakCheck(ctx);
});
