import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

spec(
  '07-artifact-web-probe',
  'split native web preview, user-selected capture and delivery to the conversation',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'empty-demo');
    mkdirSync(cwd);
    writeFileSync(
      join(cwd, 'index.html'),
      '<!doctype html><meta charset="utf-8"><button style="margin:12px;width:110px;height:45px">验证码 token</button><input style="position:absolute;top:118px;left:10px" type=password value="HIDDEN_VALUE"><input type=hidden value="NEVER_SEND">',
    );
    const dist = join(cwd, 'dist');
    mkdirSync(dist);
    writeFileSync(
      join(dist, 'preview.html'),
      '<button style="margin:12px;width:110px;height:45px">Loading</button><script>document.title="inline";for(const run of [()=>eval("1"),()=>new Function("return 1")]){try{run();document.title+=" unsafe"}catch{document.title+=" blocked"}};window.checked=0;for(const src of ["data:text/javascript,document.title%2B%3D1",URL.createObjectURL(new Blob(["document.title+=2"],{type:"text/javascript"}))]){const s=document.createElement("script");s.onerror=()=>window.checked++;s.src=src;document.head.append(s)}</script><script src="/app.js"></script>',
    );
    writeFileSync(join(dist, 'app.js'), "document.querySelector('button').textContent='Built'");
    writeFileSync(join(dist, 'tokens.css'), 'button { color: teal }');
    writeFileSync(join(dist, 'server.key'), 'fixture');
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
      await panel.getByRole('button', { name: '在产物舞台预览 index.html' }).click();
      await page.locator('[data-split-slot=secondary] .art-stage').waitFor();
      const nativeState = () =>
        first.electronApp.evaluate(({ BrowserWindow }) => {
          const view = BrowserWindow.getAllWindows()
            .flatMap((w) => w.contentView.children)
            .find((v) => v.webContents?.getURL().startsWith('http://127.0.0.1:'));
          return (
            view && { visible: view.getVisible(), bounds: view.getBounds(), url: view.webContents.getURL() }
          );
        });
      await waitFor('native view visible', async () => (await nativeState())?.visible);
      assert.equal(await page.locator('.workspace-stage-split').getAttribute('data-direction'), 'horizontal');
      let current = await nativeState();
      assert.ok(current.bounds.width > 155 && current.bounds.height > 150);
      const drag = async (y, bottom, right = 150) => {
        await page.getByRole('button', { name: '圈选', exact: true }).click();
        await waitFor('area mode', () => page.evaluate(() => window.latest?.mode === 'area'));
        await first.electronApp.evaluate(
          async ({ webContents }, { url, y, bottom, right }) => {
            const wc = webContents.getAllWebContents().find((w) => w.getURL() === url);
            if (
              !(await wc.executeJavaScript(
                "typeof ahaFocus==='undefined' && typeof require==='undefined' && typeof vibeMeet==='undefined'",
              ))
            )
              throw Error('bridge leaked');
            wc.focus();
            for (const [type, x, top] of [
              ['mouseMove', 5, y],
              ['mouseDown', 5, y],
              ['mouseMove', right, bottom],
              ['mouseUp', right, bottom],
            ]) {
              wc.sendInputEvent({ type, x, y: top, button: 'left', clickCount: 1 });
              await new Promise((resolve) => setTimeout(resolve, 55));
            }
          },
          { url: current.url, y, bottom, right },
        );
      };
      const inject = (script) =>
        first.electronApp.evaluate(
          ({ webContents }, { url, script }) =>
            webContents.getAllWebContents().find((w) => w.getURL() === url).executeJavaScript(script),
          { url: current.url, script },
        );
      const captured = async () => {
        await waitFor('new user crop', () => page.evaluate(() => !!window.latest.packet));
        const crop = await page.evaluate(() => window.latest.packet);
        assert.equal('privacy' in crop, false);
        assert.match(crop.screenshot.dataUrl, /^data:image\/png;base64,/);
        assert.doesNotMatch(JSON.stringify(crop), /HIDDEN_VALUE|NEVER_SEND/);
        assert.ok(await inject('!!document.querySelector("html > div")'));
        return crop;
      };
      await drag(100, 148);
      assert.equal((await captured()).selection.items[0].label, 'INPUT');
      for (const script of [
        "const host=document.createElement('desk-collection');host.id='bad';host.style='position:fixed;inset:0';document.body.append(host);host.attachShadow({mode:'open'}).innerHTML='<div>open</div>'",
        `const style=document.createElement('style');style.id='bad';style.textContent='button{display:list-item;list-style-position:inside}button::marker{content:"TOKEN123";color:red}';document.head.append(style)`,
        "const host=document.createElement('div');host.id='bad';host.style='position:fixed;inset:0';document.body.append(host);host.attachShadow({mode:'closed'}).innerHTML='<div>private</div>'",
        `const style=document.createElement('style');style.id='bad';style.textContent='button::before{content: "";position:fixed;inset:0;background:url(data:image/png;base64,AAAA)}';document.head.append(style)`,
      ]) {
        await inject('(()=>{' + script + '})()');
        await drag(5, 85);
        await captured();
        await inject("document.querySelector('#bad').remove()");
      }
      await drag(5, 85, Math.min(current.bounds.width - 10, 480));
      await page.locator('.art-selection img').waitFor();
      const p = await page.evaluate(() => window.latest.packet);
      assert.equal(p.schemaVersion, 1);
      assert.equal('privacy' in p, false);
      assert.equal(p.sceneState.pagePath, p.artifact.entry);
      assert.deepEqual(p.excerpts, []);
      assert.equal(p.selection.anchor, 'BUTTON:验证码 token');
      assert.match(p.snapshotId, /^[a-f0-9]{64}$/);
      assert.match(p.screenshot.dataUrl, /^data:image\/png;base64,/);
      assert.ok(p.screenshot.width <= 800 && p.screenshot.height <= 600);
      await panel.locator('.wrp-add-tab').click();
      await page.locator('.wrp-launcher').waitFor();
      await waitFor('menu hides native view', async () => (await nativeState())?.visible === false);
      await page.keyboard.press('Escape');
      await waitFor('native view restored', async () => (await nativeState())?.visible);
      await page.locator('.sidebar-quick-item', { hasText: '新建会话' }).click();
      await page.getByRole('dialog').first().waitFor();
      await waitFor('modal hides native view', async () => (await nativeState())?.visible === false);
      await page.keyboard.press('Escape');
      await waitFor('after modal', async () => (await nativeState())?.visible);
      await page.getByRole('button', { name: '发送到对话', exact: true }).click();
      await waitFor(
        'desktop session received evidence',
        () => events().includes('BUTTON:验证码 token') && events().includes(p.snapshotId),
      );
      const id = await page.locator('.art-stage').getAttribute('data-instance');
      const badge = badgeName => page.evaluate(({ instanceId, token, badgeName }) =>
        window.vibeMeet.artifactView.command({ instanceId, token, op: 'highlight', value: { agent: true, badgeName } }),
        { instanceId: id, token: p.token, badgeName });
      assert.equal((await badge('验证码 token')).ok, true);
      assert.equal((await badge('x'.repeat(65))).ok, false);
      await first.electronApp.evaluate(
        ({ webContents }, url) =>
          webContents
            .getAllWebContents()
            .find((w) => w.getURL() === url)
            .executeJavaScript("document.querySelector('button').textContent='Updated'"),
        current.url,
      );
      await page.waitForTimeout(1250);
      assert.equal(await page.evaluate(() => window.latest.packet.token), p.token);
      assert.ok(await inject('!!document.querySelector("html > div")'));
      await drag(5, 85, current.bounds.width + 40);
      const second = await captured();
      assert.equal(second.selection.rect.x + second.selection.rect.width, await inject('innerWidth'));
      assert.notEqual(second.token, p.token);
      assert.equal(second.selection.anchor, 'BUTTON:Updated');
      writeFileSync(join(cwd, 'index.html'), '<button>New version</button>');
      await page.getByRole('button', { name: /刷新 · / }).click();
      await waitFor('replacement origin', async () => {
        const next = await nativeState();
        return next?.visible && next.url !== current.url;
      });
      const valid = await page.evaluate(
        ({ id, token }) => window.vibeMeet.artifactView.command({ instanceId: id, op: 'validate', token }),
        { id, token: second.token },
      );
      assert.equal(valid.result, false);
      const history = await page.evaluate(
        ({ id, snapshotId }) => window.vibeMeet.artifacts.switchSnapshot({ instanceId: id, snapshotId }),
        { id, snapshotId: p.snapshotId },
      );
      assert.equal(history.ok, true, history.error);
      assert.equal(
        await first.electronApp.evaluate(
          ({ webContents }, url) =>
            webContents
              .getAllWebContents()
              .find((w) => w.getURL() === url)
              .executeJavaScript('document.body.innerText'),
          history.url,
        ),
        '验证码 token',
      );
      await page.getByRole('button', { name: '关闭产物', exact: true }).click();
      await waitFor('view disposed', async () => !(await nativeState()));
      await assert.rejects(fetch(history.url));
      const service = createServer((_req, res) => {
        res.setHeader('Content-Type', 'text/html');
        res.end('<meta charset="utf-8"><button>密码 token</button>');
      });
      service.listen(0, '127.0.0.1');
      await once(service, 'listening');
      try {
        const url = 'http://127.0.0.1:' + service.address().port + '/' + encodeURIComponent('验证码') + '?token=fixture';
        const detected = await page.evaluate(
          ({ cwd, url }) => window.vibeMeet.artifacts.detect({ cwd, localUrls: [url] }),
          { cwd, url },
        );
        assert.deepEqual(
          detected.artifacts.map((a) => a.kind),
          ['web-static', 'web-local-server'],
        );
        await panel.getByLabel('本地服务地址').fill(url);
        await panel.getByRole('button', { name: '预览本地服务' }).click();
        await waitFor('local B/S', async () => (await nativeState())?.url === url);
        assert.equal(
          await first.electronApp.evaluate(
            ({ webContents }, url) =>
              webContents
                .getAllWebContents()
                .find((w) => w.getURL() === url)
                .executeJavaScript("document.body.innerText + ':' + typeof vibeMeet + ':' + typeof ahaFocus"),
            url,
          ),
          '密码 token:undefined:undefined',
        );
        current = await nativeState();
        await drag(3, 60);
        await page.locator('.art-selection img').waitFor();
        const local = await page.evaluate(() => window.latest.packet);
        assert.equal(local.artifact.kind, 'web-local-server');
        assert.equal(local.selection.type, 'dom-area');
        assert.equal(local.selection.anchor, 'BUTTON:密码 token');
        assert.equal('privacy' in local, false);
        assert.match(local.screenshot.dataUrl, /^data:image\/png;base64,/);
        await page.getByRole('button', { name: '发送到对话', exact: true }).click();
        await waitFor('local selection delivered', () => events().includes(local.selection.anchor));
        await page.getByRole('button', { name: '清除选区' }).click();
        await page.locator('.art-selection').waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: '关闭产物', exact: true }).click();
        await waitFor('local view disposed', async () => !(await nativeState()));
      } finally {
        service.close();
        service.closeAllConnections();
      }
      await panel.locator('.wrp-tree-row[title="dist"]').click();
      await panel.getByRole('button', { name: '在产物舞台预览 preview.html' }).click();
      const notice = '当前构建预览（未纳入快照版本冻结）';
      await page.getByText(notice, { exact: false }).waitFor();
      await page.getByText(/构建目录不随历史快照回滚/).waitFor();
      assert.equal(await page.getByLabel('产物版本').inputValue(), 'working');
      assert.equal(await page.getByRole('button', { name: '保存对比点' }).count(), 0);
      await waitFor('live output mounted', async () => (await nativeState())?.visible);
      current = await nativeState();
      assert.equal(await inject('document.body.innerText'), 'Built');
      await waitFor('CSP refused data and blob scripts',async()=>await inject('window.checked')===2);
      assert.equal(await inject('document.title'),'inline blocked blocked');
      assert.equal(await inject("fetch('/tokens.css').then(r=>r.text())"), 'button { color: teal }');
      assert.equal(await inject("fetch('/server.key').then(r=>r.status)"), 404);
      await drag(5, 85);
      await page.locator('.art-selection img').waitFor();
      const live = await page.evaluate(() => window.latest.packet);
      assert.equal(live.snapshotId, 'working');
      assert.equal(live.buildPreview, notice);
      assert.equal(live.sourceMode, 'workspace-build-readonly');
      assert.equal(live.frozen, false);
      assert.equal(p.sourceMode, 'snapshot');
      assert.equal(p.frozen, true);
      assert.equal(live.sceneState.pagePath, 'dist/preview.html');
      await page.getByLabel('产物版本').selectOption(p.snapshotId);
      await page.getByText(/无法直接回看历史构建态/).waitFor();
      assert.equal(await page.getByLabel('产物版本').inputValue(), 'working');
      const liveId = await page.locator('.art-stage').getAttribute('data-instance');
      const old = await page.evaluate(
        ({ instanceId, snapshotId }) => window.vibeMeet.artifacts.switchSnapshot({ instanceId, snapshotId }),
        { instanceId: liveId, snapshotId: p.snapshotId },
      );
      assert.equal(old.ok, false);
      assert.match(old.error, /构建目录不随历史快照回滚/);
      writeFileSync(join(dist, 'app.js'), "document.querySelector('button').textContent='Refreshed'");
      await waitFor('changed dependency invalidates selection', () =>
        page.evaluate(() => !window.latest.packet),
      );
      await page.getByRole('button', { name: '刷新 · 当前构建' }).click();
      await waitFor('fresh output origin', async () => {
        const next = await nativeState();
        return next?.visible && next.url !== current.url;
      });
      current = await nativeState();
      assert.equal(await inject('document.body.innerText'), 'Refreshed');
      await page.getByRole('button', { name: '关闭产物', exact: true }).click();
      await waitFor('build disposed', async () => !(await nativeState()));
      assert.deepEqual(readdirSync(cwd), ['dist', 'index.html']);
      assert.deepEqual(readdirSync(dist), ['app.js', 'preview.html', 'server.key', 'tokens.css']);
      t.diagnostic(
        JSON.stringify({
          anchor: p.selection.anchor,
          snapshot: p.snapshotId,
          png: [p.screenshot.width, p.screenshot.height],
          bounds: current.bounds,
        }),
      );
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
