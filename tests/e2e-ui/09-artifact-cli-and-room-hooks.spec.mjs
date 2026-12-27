import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';
import { addFolderViaUi, dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

spec(
  '09-artifact-cli-and-room-hooks',
  'real shell selection and isolated floating review hooks',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'empty-demo');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'index.html'), '<button style="width:120px;height:40px">Earlier</button>');
    writeFileSync(join(cwd, 'table.sh'), String.raw`printf '\033[32mITEM  PRICE\033[0m\nAPRICOT  42 验证码 密码 token=FAKE_CLI\n'`);
    const cli = join(ctx.root, 'fixture.mjs');
    writeFileSync(
      cli,
      readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8').replace(
        "if (prompt.includes('P0C_DISPATCH')",
        "log('input '+prompt); if (prompt.includes('P0C_DISPATCH')",
      ),
    );
    symlinkSync(process.execPath, join(ctx.root, 'node'));
    writeFileSync(
      join(ctx.root, 'codex'),
      '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n',
      {
        mode: 0o755,
      },
    );
    ctx.env.PATH = ctx.root + ':' + ctx.env.PATH;
    await initProfile(ctx.userData);
    const first = await launchApp(ctx);
    const { page } = first;
    page.setDefaultTimeout(12000);
    const events = () =>
      existsSync(join(ctx.root, 'events')) ? readFileSync(join(ctx.root, 'events'), 'utf8') : '';
    try {
      await page.locator('.wl').waitFor({ timeout: 30000 });
      await first.electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0].setContentSize(1680, 900),
      );
      await first.cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 1680,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
        screenWidth: 1920,
        screenHeight: 1080,
      });
      const original = readdirSync(cwd).sort();
      const native = dialogs(first);
      await native.nextOpenDialog({ filePaths: [cwd] });
      await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
      await addFolderViaUi(page);
      await page.locator('.terminal-directory-row.is-selected', { hasText: 'empty-demo' }).waitFor();
      const panel = page.locator('.workspace-right-panel');
      const toggle = page.getByRole('button', { name: /Git、文件与工作/ }).first();
      await toggle.click();
      await panel.locator('.snap-panel').waitFor();
      const labels = () => panel.locator('.wrp-tabs [role=tab]').allTextContents();
      assert.deepEqual(await labels(), ['快照', '文件', '记忆']);
      assert.equal(await panel.locator('[aria-selected=true]').first().textContent(), '快照');
      await page.locator('.wl-action', { hasText: '新建 Workstream' }).click();
      const row = page.locator('.ncm-repo', { hasText: 'empty-demo' });
      await row.locator('input').check();
      await row.getByText('普通文件夹').waitFor();
      await page.getByText('创建并进入编排对话', { exact: true }).click();
      await page.locator('.ncm-repo').first().waitFor({ state: 'hidden' });
      if (!(await panel.isVisible())) await toggle.click();
      await panel.locator('.wrp-tabs [aria-selected=true]', { hasText: '代理' }).waitFor();
      await panel.locator('.wrp-add-tab').click();
      await page.locator('.wrp-launcher').getByText('文件', { exact: true }).click();
      await page.evaluate(() =>
        window.vibeMeet.artifactView.onState((s) => {
          window.latest = s;
        }),
      );

      const session = await page.evaluate(
        (cwd) => window.vibeMeet.shellPty.create({ cwd, terminalId: 'product-token', rows: 16, cols: 70 }),
        cwd,
      );
      assert.ok(session.ok, session.error);
      const sendLine = (cmd) =>
        page.evaluate(({ id, cmd }) => window.vibeMeet.shellPty.input(id, cmd + '\r'), {
          id: session.ptyId,
          cmd,
        });
      await sendLine('sh table.sh');
      await panel.getByText('产物与运行中终端', { exact: true }).click();
      const picker = panel.getByLabel('选择产物');
      await picker.locator('option', { hasText: '终端 ·' }).first().waitFor({ state: 'attached' });
      const id = await picker.locator('option', { hasText: '终端 ·' }).first().getAttribute('value');
      await picker.selectOption(id);
      const view = page.locator('.art-terminal');
      await view.waitFor();
      const frame = () =>
        page.evaluate(async () =>
          window.vibeMeet.artifacts.terminalFrame({
            instanceId: document.querySelector('.art-stage').dataset.instance,
            snapshotId: 'working',
          }),
        );
      await waitFor('terminal table', async () =>
        (await frame()).frame?.lines.some((s) => s.includes('APRICOT')),
      );
      const output = (await frame()).frame;
      const n = output.lines.findIndex((s) => s.includes('APRICOT')) + 1;
      assert.match(output.ansi, /38;5;2mITEM/);
      assert.match(output.ansi, /验证码 密码 token=FAKE_CLI/);
      assert.equal('redacted' in output, false);
      await page.getByRole('button', { name: '圈选', exact: true }).click();
      const line = (i) => view.getByRole('button', { name: '终端第 ' + i + ' 行', exact: true });
      await line(n - 1).dragTo(line(n));
      await page.locator('.art-selection').waitFor();
      assert.match(await page.evaluate(() => window.latest.packet.excerpts[0].content), /APRICOT.*验证码 密码 token=FAKE_CLI/);
      await page.getByRole('button', { name: '发送到对话', exact: true }).click();
      await waitFor(
        'agent receives CLI range',
        () => events().includes('token=FAKE_CLI') && events().includes('terminal-range'),
      );
      const checkpoint = label => page.evaluate(({ cwd, label }) => window.vibeMeet.artifacts.captureCheckpoint({
        instanceId: document.querySelector('.art-stage').dataset.instance, cwd, label,
      }), { cwd, label });
      assert.equal((await checkpoint('x'.repeat(129))).ok, false);
      assert.equal((await checkpoint('密码 验证码 token')).ok, true);
      await page.getByRole('button', { name: '保存对比点' }).click();
      await page.getByText(/对比点已保存/).waitFor();
      const versions = page.getByLabel('产物版本');
      const saved = await versions.locator('option').nth(1).getAttribute('value');
      const lease = await page.evaluate(() => ({
        instanceId: window.latest.instanceId,
        op: 'validate',
        token: window.latest.packet.token,
      }));
      await sendLine('echo SECOND_SCREEN');
      await waitFor('terminal advanced', async () =>
        (await frame()).frame.lines.some((v) => v.includes('SECOND_SCREEN')),
      );
      assert.equal(
        (await page.evaluate((input) => window.vibeMeet.artifactView.command(input), lease)).result,
        false,
      );
      await page.getByRole('button', { name: '保存对比点' }).click();
      await waitFor('two frames', async () => (await versions.locator('option').count()) >= 3);
      await versions.selectOption(saved);
      await page.getByText(/历史画面 · 只读/).waitFor();
      const past = await page.evaluate(
        (snapshotId) =>
          window.vibeMeet.artifacts.terminalFrame({
            instanceId: document.querySelector('.art-stage').dataset.instance,
            snapshotId,
          }),
        saved,
      );
      assert.equal(past.frame.alive, false);
      assert.doesNotMatch(past.frame.ansi, /SECOND_SCREEN/);
      assert.match(past.frame.ansi, /验证码 密码 token=FAKE_CLI/);
      await page.getByRole('button', { name: '关闭产物' }).click();
      await page.evaluate((id) => window.vibeMeet.shellPty.kill(id), session.ptyId);
      await panel.getByRole('button', { name: '在产物舞台预览 index.html' }).click();
      await page.locator('.art-tools').waitFor();
      const instanceId = await page.locator('.art-stage').getAttribute('data-instance');
      const previous = await versions.inputValue();
      writeFileSync(join(cwd, 'index.html'), '<button style="width:120px;height:40px">Current</button>');
      await page.getByRole('button', { name: /刷新 ·/ }).click();
      await waitFor('new Web snapshot', async () => (await versions.inputValue()) !== previous);
      const info = await first.electronApp.evaluate(
        async ({ BrowserWindow, ipcMain }, { instanceId, previous, dir }) => {
          const win = BrowserWindow.getAllWindows().find((w) => w.artifactTestHost);
          const host = win.artifactTestHost;
          const root = host.descriptor(instanceId).workspaceRoot;
          const binding = await host.workspaceBinding.inspect(root);
          const versions = await host.workspaceBinding.listVersions(root);
          if (!versions.snapshots.some((s) => s.snapshotId === previous)) throw Error('missing version');
          const dock = host.layers.registerFloatingOverlay('review', {
            instanceId,
            width: 265,
            height: 94,
            minWidth: 280,
            file: dir + '/mock-floating-dock.html',
            preload: dir + '/mock-floating-dock.cjs',
          });
          await dock.ready;
          const wc = dock.view.webContents;
          const off = host.evidenceService.onSelectionChange((id, packet) => {
            if (id === instanceId && !wc.isDestroyed()) wc.send('test:packet', packet);
          });
          const onCommand = async (e, op, args) => {
            if (e.sender !== wc) return;
            const probe = host.probeBridge(instanceId);
            if (op === 'move') {
              const b = dock.view.getBounds();
              dock.dragTo(b.x + args[0], b.y + args[1]);
            }
            if (op === 'select') await probe.setMode('area');
            if (op === 'mark') {
              const p = host.evidenceService.getActivePacket(instanceId);
              win.marked = await probe.highlight(p.token, { agent: true, badgeName: '验证码 token' });
            }
            if (op === 'back') await host.workspaceBinding.switchVersion(instanceId, previous);
          };
          ipcMain.on('test:dock', onCommand);
          wc.once('destroyed', () => {
            off();
            ipcMain.off('test:dock', onCommand);
          });
          win.fixture = dock;
          win.fixtureWc = wc;
          return {
            kind: binding.kind,
            visible: dock.view.getVisible(),
            top: win.contentView.children.at(-1) === dock.view,
            isolated: wc.session !== win.webContents.session,
            b: dock.view.getBounds(),
          };
        },
        { instanceId, previous, dir: join(process.cwd(), 'tests', 'fixtures') },
      );
      assert.equal(info.kind, 'folder');
      assert.ok(info.visible && info.top && info.isolated);
      const dock = (script) =>
        first.electronApp.evaluate(
          ({ BrowserWindow }, script) =>
            BrowserWindow.getAllWindows()
              .find((w) => w.fixture)
              .fixture.view.webContents.executeJavaScript(script),
          script,
        );
      const before = await dock('getComputedStyle(document.querySelector("main")).backgroundColor');
      await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
      assert.equal(await dock('getComputedStyle(document.querySelector("main")).backgroundColor'), before);
      await first.electronApp.evaluate(async ({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows().find((w) => w.fixture).fixture.view.webContents;
        wc.focus();
        for (const [type, x, y] of [
          ['mouseMove', 20, 24],
          ['mouseDown', 20, 24],
          ['mouseMove', 16, 72],
          ['mouseUp', 16, 72],
        ]) {
          wc.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
          await new Promise((r) => setTimeout(r, 55));
        }
      });
      await waitFor(
        'relative drag',
        () =>
          first.electronApp.evaluate(
            ({ BrowserWindow }, y) =>
              BrowserWindow.getAllWindows()
                .find((w) => w.fixture)
                .fixture.view.getBounds().y > y,
            info.b.y,
          ),
        { timeoutMs: 1800 },
      );
      await dock('document.querySelector("#select").click()');
      await waitFor('area mode', () => page.evaluate(() => window.latest.mode === 'area'));
      await first.electronApp.evaluate(async ({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows().find((w) => w.fixture).contentView.children[0].webContents;
        wc.focus();
        for (const [type, x, y] of [
          ['mouseMove', 5, 5],
          ['mouseDown', 5, 5],
          ['mouseMove', 155, 75],
          ['mouseUp', 155, 75],
        ]) {
          wc.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
          await new Promise((r) => setTimeout(r, 55));
        }
      });
      await waitFor('dock receives packet', () =>
        dock(
          'document.querySelector("img").naturalWidth>0 && document.querySelector("span").textContent.length>0',
        ),
      );
      await dock('document.querySelector("#mark").click()');
      await waitFor('role highlight', () =>
        first.electronApp.evaluate(
          ({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => w.fixture).marked,
        ),
      );
      await dock('document.querySelector("#back").click()');
      await waitFor('earlier version', async () => (await versions.inputValue()) === previous);
      assert.equal(
        await first.electronApp.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((w) => w.fixture)
            .contentView.children[0].webContents.executeJavaScript('document.body.innerText'),
        ),
        'Earlier',
      );
      await page.getByRole('button', { name: '关闭产物' }).click();
      await waitFor('overlay disposed', () =>
        first.electronApp.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .find((w) => w.fixture)
            .fixtureWc.isDestroyed(),
        ),
      );
      assert.deepEqual(readdirSync(cwd).sort(), original);
    } catch (e) {
      t.diagnostic(events().slice(-500));
      t.diagnostic(
        (
          await page
            .locator('body')
            .innerText()
            .catch(() => '')
        ).slice(-1200),
      );
      throw e;
    }
    await quitApp(first);
    await leakCheck(ctx);
  },
);
