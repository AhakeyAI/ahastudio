import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, openConversations, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';
import { WorkstreamStore } from '../../dist-electron/workstream/workstream-store.js';
import { WorkstreamTaskStore } from '../../dist-electron/workstream/workstream-tasks.js';

async function seedTask(ctx) {
  const dir = join(ctx.userData, 'profiles/default');
  const profile = await openProfile(dir);
  const store = new WorkstreamStore({ db: profile.orchestration, rootDir: () => dir });
  try {
    await store.load({ orchestratorCwd: ctx.root, cliId: 'codex' });
    const workstreamId = store.getDefaultWorkstreamId();
    const { id: taskId } = new WorkstreamTaskStore(store).createTask(workstreamId, { title: '临时预览' });
    await store.flushDurable();
    return { workstreamId, taskId };
  } finally {
    store.close();
    await profile.close();
  }
}

spec(
  '11-browser-worktrees',
  'same port, two Git worktrees: isolate bindings, selections, drafts, explicit retarget and cleanup',
  async (t, ctx) => {
    const trace = installMockCodex(ctx);
    await initProfile(ctx.userData);
    const source = await seedTask(ctx);
    const root = join(ctx.root, 'temp-repo');
    const a = join(ctx.root, 'frontend-A'),
      b = join(ctx.root, 'frontend-B');
    mkdirSync(root);
    await git(ctx, ['init', '-b', 'main'], root);
    await git(
      ctx,
      [
        '-c',
        'user.name=E2E',
        '-c',
        'user.email=e2e@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--allow-empty',
        '-m',
        'fixture',
      ],
      root,
    );
    for (const [branch, path] of [
      ['first', a],
      ['second', b],
    ]) {
      await git(ctx, ['worktree', 'add', '-b', branch, path, 'HEAD'], root);
    }
    const server = createServer((req, res) => {
      const tag = req.url === '/B' ? 'B' : 'A';
      res.setHeader('Content-Type', 'text/html;charset=utf-8');
      res.end(
        '<title>预览 ' +
          tag +
          '</title><button style="margin:15px;width:120px;height:55px" id="publish">版本 ' +
          tag +
          '</button>',
      );
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const site = 'http://127.0.0.1:' + server.address().port;
    const app = await launchApp(ctx);
    const { page, electronApp } = app;
    await electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.setBackgroundThrottling(false),
    );
    const native = dialogs(app);
    page.setDefaultTimeout(12000);
    const btn = (name) => page.getByRole('button', { name, exact: true });
    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    const guest = (code) =>
      electronApp.evaluate(
        ({ BrowserWindow }, code) =>
          BrowserWindow.getAllWindows()[0].contentView.children.at(-1)?.webContents?.executeJavaScript(code),
        code,
      );
    const click = async () => {
      await btn('选择元素').click();
      await page.waitForTimeout(350);
      await electronApp.evaluate(({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents;
        for (const type of ['mouseDown', 'mouseUp'])
          wc.sendInputEvent({ type, x: 42, y: 43, clickCount: 1, button: 'left' });
      });
      await btn('查看反馈 (1)').waitFor();
      await btn('查看反馈 (1)').click();
    };
    const add = async (root, tag) => {
      await native.nextOpenDialog({ filePaths: [root] });
      await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
      await addFolderViaUi(page);
      await page.locator('.terminal-directory-row.is-selected', { hasText: 'frontend-' + tag }).waitFor();
      await page.keyboard.press('ControlOrMeta+n');
      await composer.waitFor();
      await composer.fill('原始草稿 ' + tag);
      const sessionId = await waitFor('conversation identity', () =>
        page.evaluate(async (cwd) => {
          const { state } = await window.vibeMeet.workspaceState.get();
          return state?.windows.find((w) => w.cwd === cwd && w.type === 'agent-session')?.workerId;
        }, root),
      );
      const result = await page.evaluate(
        ({ cwd, url, sessionId }) =>
          window.vibeMeet.shellPty.openLink({ target: url, cwd, source: { targetKey: 'session:' + sessionId } }),
        { cwd: root, url: site + '/' + tag, sessionId },
      );
      assert.ok(result.ok);
      await page.locator('.ab-tab', { hasText: '预览 ' + tag }).waitFor();
      await waitFor('native tab ' + tag, async () => (await guest('document.title')) === '预览 ' + tag);
      assert.equal(await guest('localStorage.getItem("tag")'), null, 'same port must not imply same project');
      await guest('localStorage.setItem("tag","' + tag + '");void 0');
      await click();
      const choice = await page.getByLabel('反馈目标').inputValue();
      assert.equal(choice, 'session:' + sessionId);
      assert.ok((await page.locator('.grab-review header').innerText()).includes('frontend-' + tag));
      await page.getByLabel('元素说明 1').fill('反馈 ' + tag);
      await btn('返回网页').click();
      await btn('收起浏览器').click();
      return choice;
    };
    const first = await add(a, 'A');
    const second = await add(b, 'B');
    assert.notEqual(first, second);
    const select = async (tag) => {
      await page
        .locator('.terminal-directory-open', { hasText: 'frontend-' + tag })
        .first()
        .click();
      await page.locator('.terminal-directory-row.is-selected', { hasText: 'frontend-' + tag }).waitFor();
      await btn('内置浏览器').click();
      await page.locator('.ab-tab', { hasText: '预览 ' + tag }).waitFor();
      await waitFor('guest restored ' + tag, async () => (await guest('localStorage.getItem("tag")')) === tag);
      await btn('查看反馈 (1)').click();
      await page.getByText('版本 ' + tag, { exact: true }).waitFor();
      assert.equal(await page.getByLabel('反馈目标').inputValue(), tag === 'A' ? first : second);
      assert.equal(await page.getByLabel('元素说明 1').inputValue(), '反馈 ' + tag);
      await btn('添加到草稿').click();
      await btn('查看网页引用').waitFor();
      assert.equal(await btn('查看网页引用').count(), 1);
      assert.equal(await composer.inputValue(), '原始草稿 ' + tag + '\n\n反馈 ' + tag);
      await btn('查看网页引用').click();
      await page.locator('.web-ref-preview pre', { hasText: '版本 ' + tag }).waitFor();
      await btn('关闭预览').click();
      await btn('收起浏览器').click();
    };
    await select('A');
    await select('B');
    assert.equal(trace().filter((r) => r.method === 'turn/start').length, 0);
    await btn('移除网页引用').click();
    await composer.fill('当前会话');
    await composer.press('Enter');
    await waitFor('first message', () => trace().some((r) => r.method === 'turn/start'));
    await page
      .getByText(/模拟输出 1/)
      .first()
      .waitFor();
    await page.locator('.terminal-directory-row', { hasText: 'frontend-B' }).hover();
    await page.getByRole('button', { name: '在 frontend-B 新建对话' }).click();
    await waitFor('new conversation', async () => (await openConversations(page)) === 3);
    await waitFor('new composer ready', async () => (await composer.inputValue()) === '');
    await composer.fill('第二个目标');
    await btn('内置浏览器').click();
    await waitFor('same browser tab', async () => (await guest('document.title')) === '预览 B');
    await click();
    const target = page.getByLabel('反馈目标');
    assert.equal(await target.inputValue(), second, 'the original source remains the default');
    const choices = await target.locator('option').evaluateAll((nodes) => nodes.map((n) => n.value));
    assert.ok(!choices.includes(first));
    const other = choices.find((key) => key.startsWith('session:') && key !== second);
    assert.ok(other);
    await target.selectOption(other);
    await page.getByLabel('元素说明 1').fill('手动切换');
    await btn('添加到草稿').click();
    await btn('查看网页引用').waitFor();
    assert.equal(await composer.inputValue(), '第二个目标\n\n手动切换');
    assert.equal(trace().filter((r) => r.method === 'turn/start').length, 1);
    // A deleted task cannot transfer its old selection to a new window at the same port.
    await btn('收起浏览器').click();
    const opened = await page.evaluate(
      ({ source, url }) => window.vibeMeet.shellPty.openLink({ source, target: url }),
      { source, url: site + '/task' },
    );
    assert.ok(opened.ok);
    await page.locator('.ab-tab', { hasText: '预览 A' }).waitFor();
    await page.locator('.ab-pane footer', { hasText: source.taskId }).waitFor();
    await click();
    assert.ok((await page.locator('.grab-review header').innerText()).includes(source.taskId));
    const removed = await page.evaluate((source) => window.vibeMeet.workstream.deleteTask(source), source);
    assert.ok(removed.ok && removed.deleted);
    await page.getByText('原任务或工作树已不可用').waitFor();
    assert.equal(await page.locator('.grab-review').count(), 0);
    assert.equal(await btn('查看网页引用').count(), 1);
    assert.equal(await composer.inputValue(), '第二个目标\n\n手动切换');
    assert.equal(trace().filter((r) => r.method === 'turn/start').length, 1);
    console.log('Deleted task while reviewing: native view detached and other drafts unchanged');
    await quitApp(app);
    await leakCheck(ctx);
  },
);
