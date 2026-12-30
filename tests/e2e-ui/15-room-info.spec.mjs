import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

spec(
  '15-room-info',
  'R2 native tools, Git transition, editable tasks, model routing, footer, overlays and banners',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'room-fixture');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'index.html'), '<html><body>synthetic room</body></html>');
    const cli = join(ctx.root, 'fixture.mjs');
    writeFileSync(
      cli,
      readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8')
        .replace(
          'log(method);',
          "log(method);if(method.startsWith('thread/'))log('ROOM '+JSON.stringify([params.model,params.sandbox,params.config?.web_search]));",
        )
        .replace(
          "if (prompt.includes('P0C_DISPATCH')",
          `log('TURN '+JSON.stringify([params.effort,params.sandboxPolicy?.type,params.sandboxPolicy?.networkAccess]));
 if(prompt.includes('宿主已批准以下编排计划'))await call('CreateTask',{title:'R2 existing task'});
 if(prompt.includes('R2_HOLD'))await delay(6000);
 send({method:'item/completed',params:{threadId,turnId:turn.id,item:{id:'answer',type:'agentMessage',text:prompt.endsWith('R2_SEED')?JSON.stringify({roomPlan:{summary:'测试',tasks:[{title:'R2 existing task',role:'测试',writes:false,dependsOn:[]}]}}):'R2 fixture reply'}}});
 if (prompt.includes('P0C_DISPATCH')`,
        ),
    );
    symlinkSync(process.execPath, join(ctx.root, 'node'));
    for (const name of ['codex', 'opencode', 'claude', 'pi'])
      writeFileSync(join(ctx.root, name), '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n', {
        mode: 0o755,
      });
    ctx.env.PATH = ctx.root + ':' + ctx.env.PATH;
    ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
    ctx.env.AHA_E2E_ROOM_PERMISSIONS = '1';
    await initProfile(ctx.userData);
    const app = await launchApp(ctx, { roomShell: true }),
      { page, electronApp } = app,
      native = dialogs(app);
    page.setDefaultTimeout(9000);
    const shot = async (name) => {
      const dir = process.env.AHA_ROOM_SHOTS;
      if (!dir) return;
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, name + '.png') });
    };
    const info = page.locator('#info'),
      footer = page.locator('#infoFooter');
    const tabs = () => info.locator('.wrp-tabs button[aria-pressed]').allTextContents();
    const open = async (name) => {
      await page.locator('.room-launcher').waitFor({ state: 'detached' });
      await info.getByLabel('打开面板', { exact: true }).click();
      await page.locator('.room-launcher').getByText(name, { exact: true }).click();
      await info.locator('.wrp-tabs button[aria-pressed=true]', { hasText: name }).waitFor();
    };
    const chat = page.locator('#chat');
    const events = () =>
      existsSync(join(ctx.root, 'events')) ? readFileSync(join(ctx.root, 'events'), 'utf8') : '';
    const webVisible = () =>
      electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]
          .contentView.children.find((v) => v.webContents.getURL().startsWith('http://127.0.0.1:'))
          ?.getVisible(),
      );
    const send = async (text) => {
      await page.fill('#question', text);
      await page.press('#question', 'Enter');
    };
    const button = (name) => page.getByRole('button', { name, exact: true });
    const activeId = () =>
      page.evaluate(async () => (await window.vibeMeet.workstream.snapshot()).snapshot.activeWorkstreamId);
    try {
      await page.evaluate(() => {
        window.vibeMeet.artifacts.onRoom(({ state }) => {
          if (state.model) window.r4Policy = [state.model.provider, state.readOnly];
        });
        window.storageCalls = [];
        for (const name of ['getItem', 'setItem']) {
          const original = Storage.prototype[name];
          Storage.prototype[name] = function (key, ...rest) {
            if (key.startsWith('aha.room.entry.') || key === 'aha.files.showHidden') {
              window.storageCalls.push([name, key.split('.').slice(0, 3).join('.')]);
              throw new DOMException('synthetic storage denial', name === 'getItem' ? 'SecurityError' : 'QuotaExceededError');
            }
            return original.call(this, key, ...rest);
          };
        }
        const key = 'aha.launcher.prefs';
        localStorage.setItem(key, JSON.stringify({ defaultOrchestratorCli: 'codex' }));
        window.dispatchEvent(new StorageEvent('storage', { key }));
      });
      await native.nextOpenDialog({ filePaths: [cwd] });
      await button('新建项目').click();
      await page.locator('aside #chat #empty').waitFor();
      const id = await activeId();
      await waitFor('live surface', webVisible);
      const saveGlobal = (cliId, model, effort) =>
        page.evaluate(
          (coordinator) => window.vibeMeet.orchestrationSettings.set({ agentModels: { coordinator } }),
          { cliId, model, effort, mode: 'fixed' },
        );
      const stale = await saveGlobal('claude', 'sonnet', 'high');
      assert.ok(stale.ok, stale.error);
      await send('@阿澈 R2_GLOBAL');
      await chat.locator('.answer').filter({ hasText: 'R2 fixture reply' }).first().waitFor();
      await chat.locator('#avatars .working').waitFor({ state: 'detached' });
      assert.ok(events().includes('ROOM [null,"read-only","disabled"]'));
      assert.ok(events().includes('TURN [null,"readOnly",false]'));
      const matching = await saveGlobal('codex', 'fixture-global', 'medium');
      assert.ok(matching.ok, matching.error);
      await send('@阿澈 R2_MATCHED');
      await chat.locator('.answer').filter({ hasText: 'R2 fixture reply' }).nth(1).waitFor();
      await chat.locator('#avatars .working').waitFor({ state: 'detached' });
      assert.ok(events().includes('ROOM ["fixture-global","read-only","disabled"]'));
      assert.ok(events().includes('TURN ["medium","readOnly",false]'));
      for (const method of ['click', 'keyboard']) {
        if (method === 'click') await button('全局搜索').click();
        else await page.keyboard.press('Control+k');
        await page.getByLabel('搜索历史').waitFor();
        await waitFor('search covers native surface', async () => (await webVisible()) === false);
        await page.keyboard.press('Escape');
        await waitFor('closing search restores surface', webVisible);
      }
      const setReadOnlyDrivers = (drivers) => electronApp.evaluate((_, ids) => globalThis.__ahaE2eRoomPermissions(ids), drivers);
      const expectPolicy = (provider, readOnly) => page.waitForFunction(([id, locked]) =>
        window.r4Policy?.[0] === id && window.r4Policy[1] === locked, [provider, readOnly]);
      await setReadOnlyDrivers(['codex']);
      await expectPolicy('codex', true);
      await send('@林夏 R4_READONLY');
      await chat.locator('.answer').filter({ hasText: 'R2 fixture reply' }).nth(2).waitFor();
      await chat.locator('#avatars .working').waitFor({ state: 'detached' });
      assert.match(events().split('TURN ').at(-1), /"readOnly",false/);
      await setReadOnlyDrivers([]);
      await expectPolicy('codex', false);
      const version = page.locator('#versionMenu');
      const initialVersion = await version.getAttribute('data-version');
      assert.match(initialVersion, /^[a-f0-9]{64}$/);
      await version.click();
      const picker = page.getByRole('dialog', { name: '版本号' });
      const refresh = picker.getByRole('button', { name: '检查并刷新工作区更新' });
      await refresh.click();
      await picker.getByText('已是最新').waitFor();
      assert.equal(await version.getAttribute('data-version'), initialVersion);
      writeFileSync(join(cwd, 'next.htm'), '<p>second</p>');
      writeFileSync(join(cwd, 'sample.md'), '## R4');
      mkdirSync(join(cwd, 'dist'));
      writeFileSync(join(cwd, 'dist/index.html'), '<h1>R4 output</h1>');
      await refresh.click();
      await waitFor('manual workspace refresh', async () =>
        (await version.getAttribute('data-version')) !== initialVersion && await version.isEnabled());
      assert.match(await picker.locator('[data-version=working]').innerText(), /最新/);
      await page.keyboard.press('Escape');
      await picker.waitFor({ state: 'hidden' });
      t.diagnostic('Version popover verified unchanged and added files on the static preview');
      await page.click('#infoToggle');
      await info.locator('.wrp-tree').waitFor();
      assert.deepEqual(await tabs(), ['文件', '快照', '记忆']);
      assert.equal(await chat.isVisible(), false);
      await info.getByLabel('打开面板', { exact: true }).click();
      const launchers = page.locator('.room-launcher [role=menuitem]');
      assert.deepEqual(await launchers.locator('em').allTextContents(), Array(3).fill('已打开'));
      assert.ok((await launchers.locator('small').allTextContents()).every((s) => /[一-龥]/.test(s)));
      assert.equal(await launchers.locator('small').count(), 11);
      assert.deepEqual(await launchers.locator(':scope > span > span').allTextContents(), [
        '文件',
        '快照',
        '记忆',
        '代理',
        '关系图',
        '公告板',
        '文档',
        '任务',
        '工作流设置',
        '画面',
        '历史',
      ]);
      await page.keyboard.press('Escape');
      const toolbar = async () => assert.equal((await page.locator('.room-bar').boundingBox()).height, 50);
      const current = page.getByLabel('当前产物', { exact: true });
      const stage = (entry) => waitFor('stage entry ' + entry, async () =>
        page.evaluate((entry) => document.querySelector('.room-primary')?.innerText === entry, entry));
      const filePanel = async () => {
        await page.click('#infoToggle');
        await info.locator('.wrp-tree').waitFor();
        assert.equal(await info.getByLabel('外部画面类型').count(), 0);
        assert.equal(await info.locator('.wrp-files details[open]').count(), 0);
        assert.equal(await info.locator('.art-url').isVisible(), false);
      };
      assert.equal(await current.count(), 0);
      await info.getByLabel('显示隐藏文件').click();
      await info.getByLabel('隐藏隐藏文件').waitFor();
      const calls = await page.evaluate(() => window.storageCalls);
      for (const name of ['getItem', 'setItem'])
        assert.ok(calls.some(([method, path]) => method === name && path === 'aha.files.showHidden'));
      assert.ok(!calls.some(([,path]) => path === 'aha.room.entry'));
      const server = createServer((_req, res) => res.end('<title>Local R4</title>'));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      t.after(() => server.close());
      const url = 'http://127.0.0.1:' + server.address().port + '/';
      await info.locator('.wrp-files summary').click();
      await info.getByLabel('本地服务地址').fill(url);
      await button('预览本地服务').click();
      await page.getByText(/主产物已固定/).waitFor();
      await stage('index.html');
      await toolbar();
      await page.click('#chatToggle');
      await page.locator('aside #chat').waitFor();
      await stage('index.html');
      assert.equal(await current.count(), 0);
      await filePanel();
      await info.locator('.wrp-tree-row[title="sample.md"]').click();
      await info.locator('.wrp-preview-host').waitFor();
      await info.getByLabel('关闭预览').click();
      await info.getByLabel('在产物舞台预览 sample.md').waitFor();
      await info.locator('.wrp-tree-row[title="next.htm"]').click();
      await page.getByText(/主产物已固定/).waitFor();
      await stage('index.html');
      assert.equal(await current.count(), 0);
      await toolbar();
      await button('新建讨论室').click();
      await page.locator('.discussion-products').getByText('dist/index.html',{exact:true}).click();
      await stage('dist/index.html');
      const notice = page.getByText('当前构建预览（未纳入快照版本冻结）', { exact: true }).first();
      await notice.waitFor();
      await page.click('#chatToggle');
      await notice.waitFor();
      const rect = await notice.boundingBox();
      await waitFor('native preview starts below build notice', async () => electronApp.evaluate(
        ({ BrowserWindow }, y) => BrowserWindow.getAllWindows()[0].contentView.children.some((view) =>
          view.getVisible() && view.webContents.getURL().startsWith('http://127.0.0.1:') && view.getBounds().y >= y - 1),
        rect.y + rect.height));
      await toolbar();
      await page.locator('.roomItem').first().click();
      await stage('index.html');
      await filePanel();
      await open('画面');
      assert.equal(await info.getByLabel('外部画面类型').count(), 1);
      await button('关闭画面').click();
      await button('记忆').click();
      await info.getByRole('radio', { name: '本项目' }).click();
      await info.getByLabel('添加记忆').fill('R2 memory');
      await info.getByLabel('添加记忆').press('Enter');
      await info.locator('.mp-fact-text', { hasText: 'R2 memory' }).waitFor();
      await button('快照').click();
      await info.locator('.snap-save').click();
      await info.getByText('当前基线').first().waitFor();
      writeFileSync(join(cwd, 'notes.txt'), 'R2 diff\n');
      await info.getByLabel('刷新快照').click();
      await info.locator('.snap-file button[title="notes.txt"]').first().click();
      await info.locator('.wrp-preview-host .udiff-row.is-add', { hasText: 'R2 diff' }).waitFor();
      assert.equal(
        await info.locator('.wrp-preview-host textarea,.wrp-preview-host [contenteditable=true]').count(),
        0,
      );
      assert.equal(
        await info
          .locator('.wrp-preview-host')
          .getByRole('button', { name: /发送到 Agent/ })
          .count(),
        0,
      );
      await shot('snapshot');
      await info.getByLabel('收起预览').click();
      await button('展开预览').click();
      await info.locator('.wrp-preview-host .udiff-row.is-add', { hasText: 'R2 diff' }).waitFor();
      await info.getByLabel('关闭预览').click();
      await info.getByLabel('快照更多操作').click();
      await page.getByText('高级：初始化为 Git 仓库').click();
      assert.equal(existsSync(join(cwd, '.git')), false);
      await button('确认初始化').click();
      await info.getByText('已初始化空 Git 仓。').waitFor();
      assert.equal(await activeId(), id);
      assert.deepEqual(await tabs(), ['文件', '快照', '记忆']);
      await info.getByLabel('快照更多操作').click();
      assert.equal(await page.getByText('高级：初始化为 Git 仓库').count(), 0);
      await page.keyboard.press('Escape');
      await git(ctx, ['add', '.'], cwd);
      await git(
        ctx,
        ['-c', 'user.name=Fixture', '-c', 'user.email=r2@example.invalid', 'commit', '-qm', 'fixture'],
        cwd,
      );
      await page.locator('.roomItem').first().click();
      await page.locator('#chat').waitFor();
      await page.click('#infoToggle');
      await info.locator('button[aria-pressed=true]', { hasText: '变更' }).waitFor();
      assert.deepEqual(await tabs(), ['变更', '文件', '记忆']);
      await button('记忆').click();
      await info.locator('.mp-fact-text', { hasText: 'R2 memory' }).waitFor();
      await open('快照');
      await info.locator('.snap-panel').waitFor();
      await open('工作树');
      await info.locator('.wrp-worktrees .wrp-wt-item').first().waitFor();
      assert.equal(await info.locator('.gds-scope-bar button,.gds-settings').count(), 0);
      await open('公告板');
      await info.locator('.swarm-body.is-board').waitFor();
      const seeded = await page.evaluate(async (workstreamId) => {
        const api = window.vibeMeet.workstream,
          ws = (await api.snapshot()).snapshot.workstreams.find((w) => w.id === workstreamId);
        return api.sendToAgent({ workstreamId, agentId: ws.orchestratorAgentId, text: 'R2_SEED' });
      }, id);
      assert.equal(seeded.ok, false);
      assert.match(seeded.error, /发起讨论室/);
      await page.click('#chatToggle');
      await send('R2_SEED');
      await button('确认并启动').click();
      await waitFor('room fixture task', () => events().includes('CreateTask 200'));
      await page.click('#infoToggle');
      await open('任务');
      await info.locator('.ws-delivery-bar').waitFor();
      assert.equal(await info.getByText('开发工作台任务 · 只读').count(), 0);
      await info.getByText('R2 existing task', { exact: true }).first().click();
      await info.locator('.ws-task-detail').waitFor();
      await info.locator('.ws-td-status-picker').waitFor();
      assert.match(await info.innerText(), /删除/);
      assert.doesNotMatch(await info.innerText(), /转为工单/);
      await shot('task');
      await button('关闭任务').click();
      assert.equal(await info.locator('.wrp-tabs [aria-pressed=true]').innerText(), '公告板');
      for (const [label, tab] of [
        ['文档', 'docs'],
        ['代理', 'members'],
        ['关系图', 'graph'],
      ]) {
        await open(label);
        await info.locator('.swarm-body.is-' + tab).waitFor();
      }
      await button('宽屏展开').click();
      const measure = () =>
        page.evaluate(() =>
          ['#content', 'aside.room-wide', '#stage'].map(
            (s) => document.querySelector(s).getBoundingClientRect().width,
          ),
        );
      const measured = await measure();
      assert.ok(
        Math.abs(measured[1] - Math.min(measured[0] * 0.65, measured[0] - 384)) < 1,
        JSON.stringify(measured),
      );
      assert.ok(measured[2] >= 384);
      await button('收起项目栏').click();
      const folded = await measure();
      assert.ok(Math.abs(folded[1] - Math.min(folded[0] * 0.65, folded[0] - 384)) < 1);
      await button('展开项目栏').click();
      const dock = await electronApp.evaluate(async ({ BrowserWindow }) => {
        const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) =>
          v.webContents.getURL().endsWith('/room/dock.html'),
        );
        return {
          visible: view.getVisible(),
          width: view.getBounds().width,
          background: await view.webContents.executeJavaScript(
            'getComputedStyle(document.body).backgroundColor',
          ),
        };
      });
      assert.equal(dock.visible, true);
      assert.equal(dock.background, 'rgba(0, 0, 0, 0)');
      assert.equal((await page.locator('.room-bar').boundingBox()).height, 50);
      await footer.getByLabel('项目与语音').click();
      await footer.getByText(cwd, { exact: true }).waitFor();
      await shot('wide');
      await footer.getByText('语音设置').click();
      await page.locator('.settings-content h2', { hasText: '语音输入' }).waitFor();
      await page.getByRole('button', { name: /返回讨论室/ }).click();
      await page.click('#chatToggle');
      await chat.waitFor();
      assert.equal(await info.count(), 0);
      assert.ok((await chat.boundingBox()).width <= 440);
      await page.click('#options');
      await button('管理 CLI 与模型').click();
      await page.locator('.settings-window').waitFor();
      await page.getByRole('button', { name: /返回讨论室/ }).click();
      await page.getByLabel('模型配置').selectOption('custom');
      const provider = page.getByLabel('讨论室 CLI', { exact: true });
      assert.deepEqual(await provider.locator('option').evaluateAll((opts) => opts.map((o) => o.value)), [
        'codex',
        'claude',
        'opencode',
        'pi',
      ]);
      await page.getByText(/当前生效 · Codex.*操作系统.*每轮断网/).waitFor();
      await setReadOnlyDrivers(['codex']);
      for (const [cli, policy] of [
        ['claude', /Claude Code.*只读回合.*plan.*写入、终端、MCP 与联网工具/],
        ['pi', /Pi.*只读回合.*写入、终端、MCP 与联网工具.*主助手默认没有显式联网调研工具/],
        ['opencode', /OpenCode.*受限只读、不保证严格离线/],
      ]) {
        await provider.selectOption(cli);
        await page.locator('.room-model p').filter({ hasText: policy }).waitFor();
        await button('应用模型设置').click();
        await page
          .locator('.room-model p')
          .filter({ hasText: '当前生效' })
          .filter({ hasText: policy })
          .waitFor();
        await expectPolicy(cli, cli === 'opencode');
        await setReadOnlyDrivers([cli]);
        await expectPolicy(cli, true);
        await setReadOnlyDrivers(['codex']);
        await expectPolicy(cli, cli === 'opencode');
        await page.keyboard.press('Escape');
        await page.fill('#question', '@阿澈 检查');
        assert.equal(await chat.locator('.room-readonly').count(), 0);
        const input = chat.locator('#inputBox');
        assert.doesNotMatch(await input.innerText(), /沙箱|断网|离线|原生图像输入/);
        if (cli === 'opencode') {
          await input.locator('input[type=file]').setInputFiles({
            name: 'check.png',
            mimeType: 'image/png',
            buffer: Buffer.from(
              'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
              'base64',
            ),
          });
          await input.getByText(/OpenCode 不支持原生图像输入/).waitFor();
          await input.getByLabel('移除 check.png').click();
          assert.doesNotMatch(await input.innerText(), /原生图像输入/);
        }
        await shot('status-' + cli);
        await page.fill('#question', '');
        await page.click('#options');
      }
      await page.getByText(/OpenCode 仅支持/).waitFor();
      await shot('model');
      assert.equal(await page.getByLabel('推理档位').count(), 0);
      await provider.selectOption('codex');
      await page.getByLabel('模型 ID', { exact: true }).fill('fixture-r2');
      await page.getByLabel('推理档位').selectOption('high');
      await button('应用模型设置').click();
      await page.getByText(/本讨论室指定 · codex · fixture-r2 · high/).waitFor();
      await page.keyboard.press('Escape');
      await expectPolicy('codex', true);
      await setReadOnlyDrivers([]);
      await expectPolicy('codex', false);
      await send('@林夏 R2_HOLD');
      await waitFor(
        'custom model dispatch',
        () =>
          events().includes('ROOM ["fixture-r2","workspace-write","live"]') &&
          events().includes('TURN ["high","workspaceWrite",true]'),
      );
      await page.click('#infoToggle');
      await footer.getByText(/林夏 处理中/).waitFor();
      await footer.getByText('一键停止').click();
      await footer.getByText('确认状态并解锁').waitFor();
      await footer.getByText(/人空闲/).waitFor();
      await footer.getByText('确认状态并解锁').click();
      await footer.getByText('确认状态并解锁').waitFor({ state: 'detached' });
      await electronApp.evaluate(({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0].webContents;
        wc.send('diagnostics:persistence-fatal', { code: 'R2_TEST', message: 'fixture' });
        wc.send('app-update:changed', { status: 'available', availableUpdate: { version: '9.9.9' } });
      });
      await page.locator('.room-notices .app-update-banner').waitFor();
      await page.locator('.room-notices .orchestration-persistence-banner').waitFor();
      assert.equal((await page.locator('.room-bar').boundingBox()).height, 50);
      assert.ok((await page.locator('.room-notices').boundingBox()).height > 50);
      await shot('banners');
      t.diagnostic(
        JSON.stringify({
          measured,
          folded,
          dock,
          projectRetained: id === (await activeId()),
          model: events()
            .split('\n')
            .filter((s) => s.includes('ROOM ') || s.includes('TURN ')),
        }),
      );
    } catch (e) {
      t.diagnostic(events().slice(-900));
      t.diagnostic(
        (
          await page
            .locator('body')
            .innerText()
            .catch(() => '')
        ).slice(-1000),
      );
      throw e;
    }
    await quitApp(app);
    await leakCheck(ctx);
  },
);
