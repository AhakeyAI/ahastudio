import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';
import { openRoomInfo } from './support/room-info.mjs';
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
    const tabs = () => info.locator('.room-slots button > span').allTextContents();
    const open = name => openRoomInfo(info, name);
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
      await page.getByRole('button', { name: '确认创建项目', exact: true }).click();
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
      const defaults = ['文件', '任务', '版本', '协作'];
      assert.deepEqual(await tabs(), defaults);
      assert.equal(await chat.isVisible(), false);
      const direct = async () => {
        assert.equal(await info.locator('.room-secondary').count(),0);
        const nav = await info.locator('.room-nav').boundingBox();
        const body = await info.locator('.wrp-body').boundingBox();
        assert.ok(Math.abs(nav.y + nav.height - body.y) < 1);
      };
      await direct();
      await info.getByLabel('更多栏目').click();
      const launchers = info.locator('.room-catalog [data-entry]');
      assert.equal(await info.locator('.room-catalog [data-pinned=true]').count(),4);
      assert.deepEqual(await launchers.evaluateAll(bs => bs.map(b => b.ariaLabel)), [
        '文件', '任务', '版本', '协作',
        '工作流设置', '目录归档', '画面',
      ]);
      assert.ok(await launchers.evaluateAll(bs => bs.every(b => /[一-龥]/.test(b.title))));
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
      await page.waitForFunction(() => document.querySelectorAll('.roomItem').length === 2);
      await page.locator('.roomItem').first().click();
      await stage('index.html');
      await toolbar();
      await page.locator('aside #chat').waitFor();
      await stage('index.html');
      assert.equal(await current.count(), 0);
      await filePanel();
      await info.locator('.wrp-tree-row[title="sample.md"]').click();
      await page.locator('.room-agent-tab[data-active=true] [title="sample.md"]').waitFor();
      await stage('index.html');
      await page.getByLabel('关闭 sample.md',{exact:true}).click();
      await info.getByLabel('在产物舞台预览 sample.md').waitFor();
      await page.locator('.room-primary[data-active=true]').waitFor();
      await info.locator('.wrp-tree-row[title="next.htm"]').click();
      await page.locator('.room-agent-tab[data-active=true] [title="next.htm"]').waitFor();
      await page.getByLabel('关闭 next.htm',{exact:true}).click();
      await page.locator('.room-primary[data-active=true]').waitFor();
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
      await open('记忆');
      await info.getByRole('radio', { name: '本项目' }).click();
      await info.getByLabel('添加记忆').fill('R2 memory');
      await info.getByLabel('添加记忆').press('Enter');
      await info.locator('.mp-fact-text', { hasText: 'R2 memory' }).waitFor();
      await button('版本').click();
      await info.locator('.snap-panel').waitFor();
      await direct();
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
      assert.deepEqual(await tabs(), defaults);
      await direct();
      if (process.env.AHA_R10_IMAGES) await info.screenshot({path:join(process.env.AHA_R10_IMAGES, 'empty-git.png')});
      await info.getByLabel('更多栏目').click();
      assert.equal(await info.locator('[data-entry=worktrees],[data-entry=changes]').count(),0);
      await page.keyboard.press('Escape');
      await info.locator('.snap-panel').waitFor();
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
      await info.locator('.wrp-tree').waitFor();
      assert.deepEqual(await tabs(), defaults);
      await button('版本').click();
      await info.locator('.room-secondary [data-entry=snapshots][aria-pressed=true]').waitFor();
      assert.deepEqual(await info.locator('.room-secondary [data-entry]').evaluateAll(bs=>bs.map(b=>b.ariaLabel)),
        ['快照','变更','工作树']);
      await open('记忆');
      await info.locator('.mp-fact-text', { hasText: 'R2 memory' }).waitFor();
      await open('快照');
      await info.locator('.snap-panel').waitFor();
      await open('工作树');
      await info.locator('.wrp-worktrees .wrp-wt-item').first().waitFor();
      assert.equal(await info.locator('.gds-scope-bar button,.gds-settings').count(), 0);
      await open('公告');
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
      await open('清单');
      await info.locator('.ws-delivery-bar').waitFor();
      assert.equal(await info.getByText('开发工作台任务 · 只读').count(), 0);
      await info.getByText('R2 existing task', { exact: true }).first().click();
      await info.locator('.ws-task-detail').waitFor();
      await info.locator('.ws-td-status-picker').waitFor();
      assert.match(await info.innerText(), /删除/);
      assert.doesNotMatch(await info.innerText(), /转为工单/);
      await shot('task');
      await button('协作').click();
      assert.equal(await info.locator('.room-secondary [aria-pressed=true]').innerText(), '公告');
      for (const [label, tab] of [
        ['共享文档', 'docs'],
        ['助理', 'members'],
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
      const foldedBar = await electronApp.evaluate(async ({ BrowserWindow }, capture) => {
        const wc = BrowserWindow.getAllWindows()[0].contentView.children
          .find(view => view.webContents.getURL().endsWith('/room/dock.html')).webContents;
        return {
          metrics: await wc.executeJavaScript('[innerWidth,innerHeight,document.querySelectorAll(".room-config-trigger").length]'),
          png: capture ? (await wc.capturePage()).toPNG().toString('base64') : null,
        };
      }, !!process.env.AHA_ROOM_SHOTS);
      assert.deepEqual(foldedBar.metrics, [350, 182, 0]);
      if (foldedBar.png) writeFileSync(join(process.env.AHA_ROOM_SHOTS,'collapsed-dock.png'), Buffer.from(foldedBar.png,'base64'));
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
      if (await page.locator('#drawer').isVisible()) await page.keyboard.press('Escape');
      const trigger = page.locator('#composeBar .room-config-trigger');
      const menu = page.locator('.room-config-menu');
      const selectEngine = id => menu.locator('[data-engine="'+id+'"]').click();
      const apply = async () => {
        await menu.getByRole('button',{name:'应用',exact:true}).click();
        await menu.waitFor({state:'hidden'});
      };
      await trigger.click();
      assert.deepEqual(await menu.locator('[data-engine]').evaluateAll(bs => bs.map(b => b.dataset.engine)),
        ['codex','claude','pi','opencode','antigravity']);
      assert.equal(await trigger.getAttribute('data-provider'),'codex');
      await menu.getByText(/Codex.*操作系统.*每轮断网/).waitFor();
      await setReadOnlyDrivers(['codex']);
      for (const [cli, policy] of [
        ['claude', /Claude Code.*只读回合.*plan.*写入、终端、MCP 与联网工具/],
        ['pi', /Pi.*只读回合.*写入、终端、MCP 与联网工具.*主助手默认没有显式联网调研工具/],
        ['opencode', /OpenCode.*受限只读、不保证严格离线/],
      ]) {
        await selectEngine(cli);
        await menu.getByText(policy).waitFor();
        await apply();
        await page.locator('#composeBar [data-provider="'+cli+'"]').waitFor();
        await trigger.click();
        await menu.getByText(policy).waitFor();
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
          // The addressed assistant has its own model. Check attachments with the selected main assistant.
          await page.fill('#question', '@林夏 检查');
          await page.locator('#composeBar [data-provider=opencode]').waitFor();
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
        await trigger.click();
      }
      await menu.getByText(/OpenCode 仅支持/).waitFor();
      await shot('model');
      assert.equal(await menu.getByLabel('推理强度').count(), 0);
      await selectEngine('codex');
      await menu.getByLabel('模型 ID', { exact: true }).fill('fixture-r2');
      const slider = menu.getByLabel('推理强度');
      await slider.press('Home');
      for (let i=0; i<Number(await slider.getAttribute('max')) && await slider.getAttribute('aria-valuetext') !== '高'; i++)
        await slider.press('ArrowRight');
      assert.equal(await slider.getAttribute('aria-valuetext'), '高');
      await apply();
      await page.locator('#composeBar [data-provider=codex]').waitFor();
      assert.match(await trigger.getAttribute('aria-label'), /Codex.*fixture-r2.*思考高/);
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

spec('15-room-navigation', 'R10 pointer and keyboard layout, flyout, fixed children, migration, deletion and restart', async (t, ctx) => {
  const repo = join(ctx.root, 'repo');
  const folder = join(ctx.root, 'plain');
  for (const root of [repo, folder]) {
    mkdirSync(root);
    writeFileSync(join(root, 'index.html'), '<h1>Navigation</h1>');
  }
  for (let i=0;i<70;i++) writeFileSync(join(folder,'file-'+i+'.txt'),'data');
  await git(ctx, ['init', '-q', '-b', 'preview'], repo);
  await git(ctx, ['-c','user.name=Fixture','-c','user.email=r10@example.invalid','commit','--allow-empty','-qm','empty'], repo);
  installRoomProviders(ctx);
  await initProfile(ctx.userData);
  const app = await launchApp(ctx, { roomShell:true });
  const { page } = app;
  page.setDefaultTimeout(10000);
  const info = page.locator('#info');
  const nav = info.locator('.room-nav');
  const slots = nav.locator('[data-slot]');
  const labels = () => slots.evaluateAll(bs => bs.map(b => b.ariaLabel));
  const key = 'aha.discussion.infoSlots.v2';
  const saved = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), key);
  const shot = async (name, target=info) => {
    if (process.env.AHA_R10_IMAGES) await target.screenshot({path:join(process.env.AHA_R10_IMAGES, name+'.png')});
  };
  const more = nav.getByLabel('更多栏目');
  const catalog = info.locator('.room-catalog');
  const item = id => catalog.locator('[data-entry="'+id+'"]');
  const sub = id => info.locator('.room-secondary [data-entry="'+id+'"]');
  const button = name => page.getByRole('button', {name, exact:true});
  const add = async root => {
    await dialogs(app).nextOpenDialog({filePaths:[root]});
    await button('新建项目').click();
    await button('确认创建项目').click();
    await page.locator('.room-primary').getByText('index.html',{exact:true}).waitFor();
    await page.locator('#chat').waitFor();
    await page.click('#infoToggle');
  };
  const defaults = ['文件','任务','版本','协作'];
  const center = async el => {
    const box = await el.boundingBox();
    assert.ok(box);
    return [Math.round(box.x+box.width/2),Math.round(box.y+box.height/2)];
  };
  const floating = page.locator('.room-nav-float');
  const drag = async (from, to, cancel) => {
    const [x,y] = await center(from);
    await page.mouse.move(x,y);
    await page.mouse.down();
    await page.mouse.move(x+6,y);
    assert.equal(await floating.count(),0);
    await page.mouse.move(x+7,y);
    await floating.waitFor();
    assert.ok(await from.evaluate(el => Number(getComputedStyle(el).opacity) < 1));
    await page.mouse.move(...await center(to),{steps:6});
    if (cancel === 'outside') assert.equal(await info.locator('.drop').count(),0);
    else {
      await info.locator('.drop').waitFor();
      assert.match(await to.getAttribute('class'),/drop/);
    }
    if (cancel === 'Escape') await page.keyboard.press('Escape');
    if (cancel === 'blur') await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    if (cancel === 'pointercancel') await from.evaluate(el =>
      el.dispatchEvent(new PointerEvent('pointercancel',{bubbles:true,pointerId:1})));
    if (!cancel && from === dragProof) await shot('drag',page);
    await page.mouse.up();
    await page.locator('.room-nav-float,#info .from,#info .drop').first().waitFor({state:'detached'});
  };
  const catalogOrder = () => catalog.locator('button').evaluateAll(bs=>bs.map(b=>b.dataset.entry));
  const selected = async (id,leaf) => {
    assert.deepEqual(await nav.locator('.room-slots [aria-pressed=true]').evaluateAll(bs=>bs.map(b=>b.dataset.entry)),
      id ? [id] : []);
    assert.equal(await more.getAttribute('aria-pressed'),String(!id));
    if (leaf) assert.equal(await sub(leaf).getAttribute('aria-pressed'),'true');
    else assert.equal(await info.locator('.room-secondary').count(),0);
  };
  const fits = async () => {
    await catalog.waitFor();
    assert.ok(await catalog.evaluate(menu=>{
      const trigger = document.querySelector('#info [aria-label=更多栏目]').getBoundingClientRect();
      const box=menu.getBoundingClientRect(), panel=menu.closest('#info').getBoundingClientRect();
      return box.right<=Math.min(innerWidth,panel.right) && box.left>=panel.left && box.y>=trigger.bottom &&
        box.bottom<=Math.min(innerHeight,panel.bottom) && box.x<=trigger.x && box.right>=trigger.x &&
        menu.scrollWidth<=menu.clientWidth && document.elementFromPoint(box.x+10,box.y+10)?.closest('.room-catalog')===menu;
    }));
  };
  await add(repo);
  await info.locator('.wrp-tree').waitFor();
  await shot('files');
  assert.deepEqual(await labels(),defaults);
  assert.equal(await nav.locator('[data-entry] svg').count(),0);
  const dragProof = slots.first();
  for (const cancel of ['Escape','blur','pointercancel']) {
    await drag(slots.first(),slots.nth(1),cancel);
    assert.deepEqual(await labels(),defaults);
    assert.equal(await saved(),null);
    await selected('files');
  }
  await slots.nth(2).click();
  await selected('version','snapshots');
  const snapshots = await info.locator('.snap-panel').elementHandle();
  const y = (await sub('snapshots').boundingBox()).y;
  await more.click();
  await fits();
  await selected('version','snapshots');
  assert.equal((await sub('snapshots').boundingBox()).y,y);
  assert.ok(await snapshots.evaluate(el=>el.isConnected));
  assert.deepEqual(await catalogOrder(),['files','tasks','version','collab','settings','archive','screen']);
  assert.equal(await info.locator('.room-nav small,[aria-label=自定义导航],[aria-label=返回更多]').count(),0);
  await shot('compact');
  const gap = await nav.locator('.room-slots').evaluate(el => {
    const last = el.lastElementChild.getBoundingClientRect();
    return { left: last.right, right: el.getBoundingClientRect().right, y: last.top + last.height / 2 };
  });
  assert.ok(gap.right - gap.left > 5);
  await page.mouse.click((gap.left + gap.right) / 2, gap.y);
  await catalog.waitFor({state:'detached'});
  await selected('version','snapshots');
  await more.click();
  await item('collab').click();
  await info.locator('.swarm-body.is-board').waitFor();
  await selected('collab','board');
  await info.getByText('看板历史',{exact:true}).waitFor();
  await info.getByText('提问记录',{exact:true}).waitFor();
  assert.deepEqual(await info.locator('.room-secondary button').evaluateAll(bs=>bs.map(b=>b.ariaLabel)),['公告','共享文档','记忆']);
  assert.equal(await info.locator('.room-secondary svg,.room-secondary strong').count(),0);
  await shot('announcement');
  const search=info.getByLabel('Search board',{exact:true});
  await search.fill('keep selection');
  const input=await search.elementHandle();
  await input.evaluate(el=>el.setSelectionRange(2,8));
  const kept=async()=>assert.deepEqual(await input.evaluate(el=>
    [el.isConnected,el===document.activeElement,el.value,el.selectionStart,el.selectionEnd]),[true,true,'keep selection',2,8]);
  await more.click();
  await kept();
  await page.keyboard.press('Escape');
  await kept();
  await more.click();
  await more.click();
  await kept();
  await more.click();
  await page.mouse.click(...await center(info.locator('#infoFooter')));
  await catalog.waitFor({state:'detached'});
  await more.press('Enter');
  await item('files').waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await more.evaluate(el=>el===document.activeElement));
  assert.equal(await saved(),null);
  await slots.first().click();
  await drag(dragProof,slots.nth(1));
  assert.deepEqual(await labels(),['任务','文件','版本','协作']);
  await selected('files');
  await slots.first().click();
  await selected('tasks','list');
  await sub('graph').click();
  await slots.nth(2).click();
  await sub('changes').locator('.room-count').waitFor();
  assert.equal(await sub('changes').locator('.room-count').innerText(),'1');
  assert.equal(await slots.nth(2).locator('.room-count').innerText(),'1');
  await shot('git');
  await slots.first().click();
  await selected('tasks','graph');
  const [x,y2]=await center(sub('agents'));
  await page.mouse.move(x,y2);
  await page.mouse.down();
  await page.mouse.move(...await center(slots.nth(1)),{steps:6});
  assert.equal(await floating.count(),0);
  await page.mouse.up();
  const original=['tasks','files','version','collab'];
  assert.deepEqual(await saved(),original);
  await selected('tasks','graph');
  for (const cancel of ['outside','Escape','blur','pointercancel']) {
    await more.click();
    await drag(item('archive'),cancel==='outside'?item('screen'):slots.last(),cancel);
    if (await catalog.isVisible()) await page.keyboard.press('Escape');
    assert.deepEqual(await saved(),original);
    await selected('tasks','graph');
  }
  await more.click();
  await drag(item('archive'),slots.last());
  assert.equal(await catalog.count(),0);
  await selected('tasks','graph');
  assert.deepEqual(await labels(),['任务','文件','版本','目录归档']);
  assert.equal(await slots.last().innerText(),'归档');
  await shot('replaced');
  t.diagnostic('top and popup drag, cancellation and active graph verified ' + JSON.stringify(await saved()));
  await more.click();
  assert.deepEqual(await catalogOrder(),['tasks','files','version','archive','collab','settings','screen']);
  await item('collab').click();
  await selected(null,'board');
  await more.click();
  assert.equal(await item('collab').getAttribute('aria-pressed'),'true');
  await shot('unpinned');
  await drag(item('tasks'),item('files'));
  await selected(null,'board');
  assert.deepEqual(await labels(),['文件','任务','版本','目录归档']);
  await more.click();
  await drag(item('settings'),item('files'));
  assert.equal(await slots.first().innerText(),'设置');
  await selected(null,'board');
  await slots.last().click();
  await info.locator('.room-archive').waitFor();
  await selected('archive');
  await slots.nth(2).click();
  await selected('version','snapshots');
  await more.press('Alt+0');
  assert.deepEqual(await labels(),defaults);
  await more.press('Alt+Backspace');
  assert.deepEqual(await labels(),['工作流设置','任务','版本','目录归档']);
  await more.press('Alt+Backspace');
  assert.deepEqual(await labels(),['文件','任务','版本','目录归档']);
  await more.press('Alt+0');
  await more.click();
  await item('settings').press('Alt+1');
  await selected('version','snapshots');
  const pinned = ['settings','tasks','version','collab'];
  assert.deepEqual(await saved(),pinned);
  const aside = page.locator('#content > aside');
  await more.click();
  for (const width of [320,319,248]) {
    await aside.evaluate((el,width) => el.style.cssText = 'width:'+(width+1)+'px; min-width:0',width);
    await page.waitForFunction(w => document.querySelector('#info').clientWidth === w,width);
    assert.equal(await nav.locator('.room-widen').isVisible(),width>319);
    assert.equal(await slots.locator('small').count(),0);
    await fits();
    assert.ok(await nav.evaluate(el => el.scrollWidth <= el.clientWidth &&
      [...el.querySelectorAll('button')].filter(b=>b.clientWidth).every(b => b.offsetHeight <= 32 && b.scrollWidth <= b.clientWidth)));
    if (width===319) await shot('narrow');
  }
  await aside.evaluate(el => el.removeAttribute('style'));
  await page.keyboard.press('Escape');
  assert.equal(await catalog.count(),0);
  const normal = await aside.boundingBox();
  await button('宽屏展开').click();
  await more.click();
  await fits();
  await shot('wide',page);
  await more.click();
  await button('恢复面板宽度').click();
  assert.equal((await aside.boundingBox()).width,normal.width);
  await button('新建讨论室').click();
  await button('先开始讨论').click();
  await page.locator('.room-center #chat').waitFor();
  await page.click('#infoToggle');
  await info.locator('.room-slots [data-entry=settings][aria-pressed=true]').waitFor();
  const centered = (await info.boundingBox()).width;
  await button('宽屏展开').click();
  assert.ok((await info.boundingBox()).width > centered);
  await button('恢复面板宽度').click();
  assert.equal((await info.boundingBox()).width,centered);
  await page.locator('.roomItem.on').click({button:'right'});
  await page.getByRole('menuitem',{name:'删除'}).click();
  await button('确认删除').click();
  await page.locator('.roomItem').nth(1).waitFor({state:'detached'});
  await page.locator('.room-primary',{hasText:'index.html'}).waitFor();
  assert.deepEqual(await saved(),pinned);
  await add(folder);
  await selected('settings');
  await more.click();
  await item('files').click();
  const tree=info.locator('.wrp-tree');
  await tree.getByText('file-60.txt',{exact:true}).waitFor({state:'attached'});
  await selected(null);
  const treeNode=await tree.elementHandle();
  assert.equal(await treeNode.evaluate(el=>el.scrollTop=210),210);
  await more.click();
  await page.keyboard.press('Escape');
  assert.ok(await treeNode.evaluate(el=>el.isConnected && el.scrollTop===210));
  await slots.nth(2).click();
  await info.locator('.snap-panel').waitFor();
  await selected('version');
  await shot('plain-snapshots');
  await more.click();
  assert.equal(await item('changes').count()+await item('worktrees').count(),0);
  assert.equal(await item('screen').count(),1);
  assert.deepEqual(await saved(),pinned);
  await more.click();
  await drag(slots.first(),slots.last());
  assert.deepEqual(await labels(),['协作','任务','版本','工作流设置']);
  await more.press('Alt+Backspace');
  assert.deepEqual(await saved(),pinned);
  await page.locator('.projectName[title="'+repo+'"]').click();
  await page.locator('#chat').waitFor();
  await page.click('#infoToggle');
  await info.locator('.room-slots [data-entry=settings][aria-pressed=true]').waitFor();
  assert.deepEqual(await labels(),['工作流设置','任务','版本','协作']);
  assert.deepEqual(await saved(),pinned);
  await quitApp(app);
  const again = await launchApp(ctx,{ roomShell:true, label:'restart' });
  await again.page.locator('#chat').waitFor();
  await again.page.click('#infoToggle');
  await again.page.locator('.room-slots [data-entry=settings][aria-pressed=true]').waitFor();
  assert.deepEqual(await again.page.locator('.room-slots button').evaluateAll(bs=>bs.map(b=>b.ariaLabel)),
    ['工作流设置','任务','版本','协作']);
  await shot('restart',again.page.locator('#info'));
  await again.page.evaluate(key=>localStorage.setItem(key,JSON.stringify(['docs','board','worktrees','agents'])),key);
  await quitApp(again);
  for (const label of ['migration','migrated-restart']) {
    const migrated=await launchApp(ctx,{roomShell:true,label});
    const p=migrated.page;
    await p.locator('#chat').waitFor();
    await p.click('#infoToggle');
    await p.locator('#info .room-secondary [data-entry=board][aria-pressed=true]').waitFor();
    assert.deepEqual(await p.locator('.room-slots button').evaluateAll(bs=>bs.map(b=>b.dataset.entry)),['collab','version','tasks','files']);
    assert.deepEqual(await p.evaluate(key=>JSON.parse(localStorage.getItem(key)),key),['collab','version','tasks','files']);
    await p.locator('.room-slots [data-entry=version]').click();
    await p.locator('.room-secondary [data-entry=worktrees]').click();
    await p.locator('.wrp-worktrees .wrp-wt-item').first().waitFor();
    t.diagnostic(label+' '+await p.evaluate(key=>localStorage.getItem(key),key));
    await shot(label,p.locator('#info'));
    await quitApp(migrated);
  }
  await leakCheck(ctx);
});

for (const baseCount of [0, 1]) {
  spec('15-room-git-badges-' + baseCount,
    'R10 Git badges and list agree on return from More ' + baseCount, async (t, ctx) => {
      const root = join(ctx.root, 'project');
      mkdirSync(root);
      writeFileSync(join(root, 'index.html'), '<main>Git status</main>');
      await git(ctx, ['init', '-q', '-b', 'main'], root);
      if (!baseCount) await git(ctx, ['add', 'index.html'], root);
      await git(ctx, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
        'commit', '--allow-empty', '-qm', 'seed'], root);
      installRoomProviders(ctx);
      await initProfile(ctx.userData);
      const app = await launchApp(ctx, { roomShell: true });
      const { page } = app;
      const button = name => page.getByRole('button', { name, exact: true });
      await dialogs(app).nextOpenDialog({ filePaths: [root] });
      await button('新建项目').click();
      await button('确认创建项目').click();
      await page.locator('#chat').waitFor();
      await page.click('#infoToggle');
      const info = page.locator('#info');
      const version = info.locator('.room-slots [data-entry=version]');
      const changes = info.locator('.room-secondary [data-entry=changes]');
      const list = info.locator('.wrp-change-list');
      const extra = join(root, 'background.txt');
      await version.click();
      await changes.click();
      await list.waitFor();
      await page.evaluate(() => {
        window.badgeFocusEvents = [];
        for (const type of ['blur', 'focus']) window.addEventListener(type, () => window.badgeFocusEvents.push(type));
      });
      const checks = [];
      for (const step of ['initial', 'add', 'remove']) {
        const previous = step === 'initial' ? null : await list.elementHandle();
        if (step !== 'initial') {
          await button('更多栏目').click();
          await info.locator('.room-catalog').waitFor();
          assert.ok(await previous.evaluate(el=>el.isConnected));
          if (step === 'add') writeFileSync(extra, 'background');
          else unlinkSync(extra);
          await version.click();
        }
        const names = baseCount ? ['index.html'] : [];
        if (step === 'add') names.unshift('background.txt');
        const porcelain = await git(ctx, ['status', '--porcelain'], root);
        assert.deepEqual(porcelain.trim().split('\n').filter(Boolean), names.map(name => '?? ' + name));
        // Wait only for the actual body transition. Read both badges in the same DOM snapshot.
        if (!names.length) await list.getByText(/工作区干净/).waitFor();
        else {
          await list.getByText(names[0], { exact: true }).waitFor();
          if (step === 'remove') await list.getByText('background.txt', { exact: true }).waitFor({ state: 'detached' });
        }
        const snapshot = await info.evaluate(panel => {
          const count = selector => panel.querySelector(selector + ' .room-count')?.textContent ?? null;
          return {
            files: [...panel.querySelectorAll('.wrp-change-list .wrp-file-name')].map(el => el.textContent).sort(),
            version: count('.room-slots [data-entry=version]'),
            changes: count('.room-secondary [data-entry=changes]'),
            focusEvents: window.badgeFocusEvents,
          };
        });
        t.diagnostic(JSON.stringify({ baseCount, step, git: names, ...snapshot }));
        if (previous) assert.ok(await previous.evaluate(el=>el===document.querySelector('#info .wrp-change-list')));
        assert.deepEqual(snapshot.files, names);
        assert.equal(await changes.getAttribute('aria-pressed'), 'true');
        assert.deepEqual(snapshot.focusEvents, []);
        if (process.env.AHA_R10_IMAGES && step !== 'initial') {
          await info.screenshot({ path: join(process.env.AHA_R10_IMAGES, 'badge-' + baseCount + '-' + step + '.png'), scale: 'css' });
        }
        const expected = names.length ? String(names.length) : null;
        checks.push(snapshot.version === expected && snapshot.changes === expected);
      }
      await quitApp(app);
      await leakCheck(ctx);
      assert.deepEqual(checks, [true, true, true]);
    });
}
