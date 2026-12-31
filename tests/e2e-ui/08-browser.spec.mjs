import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

import { demo } from './support/browser-demo.mjs';

spec('08-browser', 'browser navigation, isolation, moving and restoring a tab', async (t, ctx) => {
  await initProfile(ctx.userData);
  const shots = process.env.AHA_BROWSER_SHOTS;
  const live = !!process.env.AHA_BROWSER_LIVE;
  const repo = join(ctx.root, 'northstar');
  mkdirSync(repo);
  let hits = 0;
  // The page's own API on another local port.
  const service = createServer((_, res) => {
    hits++;
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.end('api');
  });
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.end(req.url.startsWith('/detail') ? '<title>详情</title>详情' : demo);
  });
  for (const srv of [service, server]) {
    srv.listen(0, '127.0.0.1');
    await once(srv, 'listening');
    t.after(() => {
      srv.closeAllConnections();
      srv.close();
    });
  }
  const site = 'http://127.0.0.1:' + server.address().port;
  const app = await launchApp(ctx);
  const { page, electronApp } = app;
  page.setDefaultTimeout(9000);
  const btn = (name) => page.getByRole('button', { name, exact: true });
  const native = dialogs(app);
  await native.nextOpenDialog({ filePaths: [repo] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'northstar' }).waitFor();
  const guest = (source) =>
    electronApp.evaluate(({ BrowserWindow }, source) => {
      const view = BrowserWindow.getAllWindows()[0].contentView.children.at(-1);
      return view?.webContents?.executeJavaScript(source);
    }, source);
  async function shot(name) {
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    await page.waitForTimeout(650);
    const result = await electronApp.evaluate(async ({ BrowserWindow, desktopCapturer }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const src = (
        await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1600, height: 1000 } })
      ).find((s) => s.id === win.getMediaSourceId());
      return src?.thumbnail.toPNG().toString('base64');
    });
    if (result) writeFileSync(join(shots, name + '.png'), Buffer.from(result, 'base64'));
    else await page.screenshot({ path: join(shots, name + '.png') });
  }
  if (shots) await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive());
  await btn('内置浏览器').click();
  const address = page.getByLabel('网页地址', { exact: true });
  await address.fill(site + '/weekly?week=52');
  await address.press('Enter');
  await waitFor('local page', async () => (await guest('document.title')) === '工作周报', { timeoutMs: 10000 });
  assert.equal(await guest('typeof window.vibeMeet + "/" +typeof require'), 'undefined/undefined');
  const api = 'http://localhost:' + service.address().port + '/';
  assert.equal(await guest(`fetch('${api}').then((r) => r.text())`), 'api');
  await guest(`location.href='${api}';void 0`);
  await btn('内置浏览器打开').waitFor();
  await btn('取消').click();
  await waitFor('still on its own site', async () => (await guest('document.title')) === '工作周报');
  await shot('local');
  await guest('document.querySelector("input").checked=false;void 0');
  await btn('在主舞台展开').click();
  await waitFor('stage wide', async () => (await guest('innerWidth')) > 850);
  assert.equal(await guest('document.querySelector("input").checked'), false);
  await btn('浏览器选项').click();
  await btn('设备尺寸').click();
  await page.getByText('手机', { exact: false }).first().click();
  await waitFor('device width', async () => (await guest('innerWidth')) === 390, { timeoutMs: 5000 });
  await shot('mobile');
  await btn('自适应').click();
  await waitFor('reset viewport', async () => (await guest('innerWidth')) > 850);
  await guest('document.querySelector("a").click();void 0');
  await waitFor('detail', async () => (await guest('document.title')) === '详情');
  await page.locator('.ab-nav').getByRole('button', { name: '后退' }).click();
  await waitFor('history', async () => (await guest('document.title')) === '工作周报');
  await address.press('ControlOrMeta+f');
  await page.getByLabel('在网页中查找').fill('团队');
  await waitFor('matches', async () => /\/ 2/.test(await page.locator('.ab-find small').innerText()), {
    timeoutMs: 5000,
  });
  await btn('关闭查找').click();
  await btn('新建网页').click();
  assert.equal(await page.locator('.ab-tab').count(), 2);
  await page.locator('.ab-local').getByText(new URL(site).host, { exact: true }).waitFor();
  await shot('new-tab');
  if (live) {
    // The default search, through whatever proxy this machine uses.
    await address.fill('electron webcontentsview');
    await address.press('Enter');
    await waitFor(
      'default search',
      async () => /google\./.test(await guest('location.hostname')) && (await guest('document.body.innerText.length')) > 20,
      { timeoutMs: 22000 },
    );
    console.log('Live search', await guest('location.hostname + " | " + document.title'));
    await page.waitForTimeout(800);
    await shot('search');
    await address.fill('https://www.electronjs.org/docs/latest/api/web-contents-view');
    await address.press('Enter');
    await waitFor(
      'live HTTPS',
      async () => (await guest('document.querySelector("h1")?.textContent')) === 'WebContentsView',
      { timeoutMs: 22000 },
    );
    await page.waitForTimeout(1200);
    await page.locator('.ab-viewport').waitFor({ state: 'visible', timeout: 3000 });
    assert.equal(await guest('document.querySelector("h1")?.textContent'), 'WebContentsView');
    await shot('external');
    await btn('浏览器选项').click();
    await btn('截图标注').click();
    await page.locator('.mk-sheet canvas').waitFor();
    await btn('预览并添加').click();
    const preview = page.getByAltText('实际发送图片');
    await preview.waitFor();
    assert.equal(await page.locator('.mk-source').getAttribute('title'), 'https://www.electronjs.org');
    assert.ok(
      await preview.evaluate(async (img) => {
        await img.decode();
        return img.naturalWidth > 300 && img.naturalHeight > 300 && img.src.startsWith('data:image/png;base64,');
      }),
    );
    if (shots) await page.screenshot({ path: join(shots, 'external-preview.png'), scale: 'css' });
    await btn('关闭标注').click();
    await page.locator('.markup-editor').waitFor({ state: 'hidden' });
    await btn('选择元素').click();
    await waitFor('external picker armed', async () =>
      electronApp.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows()[0]
          .contentView.children.at(-1)
          ?.webContents?.executeJavaScriptInIsolatedWorld(1002, [{ code: '!!globalThis.__ahaPicker' }]),
      ),
    );
    assert.equal(await btn('记录控制台错误').count(), 0);
    const point = await guest(
      '(()=>{const box=document.querySelector("h1").getBoundingClientRect();return {x:Math.round(box.left+16),y:Math.round(box.top+box.height/2)}})()',
    );
    await electronApp.evaluate(({ BrowserWindow }, pos) => {
      const wc = BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents;
      for (const type of ['mouseMove', 'mouseDown', 'mouseUp'])
        wc.sendInputEvent({ type, ...pos, button: 'left', clickCount: 1 });
    }, point);
    await btn('查看反馈 (1)').click();
    await page.locator('.grab-title strong', { hasText: 'WebContentsView' }).waitFor();
    assert.equal(await page.locator('.grab-hint').count(), 0);
    await page.locator('.grab-review summary').click();
    assert.match(await page.locator('.grab-review pre').innerText(), /fontSize=/);
    if (shots) await page.screenshot({ path: join(shots, 'external-element.png'), scale: 'css' });
    await btn('移除元素 1').click();
    await waitFor(
      'resume after selection',
      async () => (await guest('document.querySelector("h1")?.textContent')) === 'WebContentsView',
    );
  }
  await btn('关闭网页').last().click();
  await waitFor('first tab restored', async () => (await guest('document.title')) === '工作周报');
  // Losing only the guest must not take the main window or its tabs with it.
  await electronApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents.forcefullyCrashRenderer(),
  );
  await page.getByText('网页进程已退出，请重新加载').waitFor();
  await btn('重新加载').click();
  await waitFor('recover from crash', async () => (await guest('document.title')) === '工作周报', {
    timeoutMs: 8000,
  });
  await page.evaluate(() => window.vibeMeet.shellPty.openLink({ target: 'https://example.org/guide' }));
  await btn('内置浏览器打开').waitFor();
  await btn('取消').click();
  await page.evaluate((url) => window.vibeMeet.shellPty.openLink({ target: url }), site + '/detail');
  await waitFor('internal development link', async () => (await guest('document.title')) === '详情');
  await btn('关闭网页').last().click();
  assert.equal(hits, 1);

  // The fifth page puts the oldest one to sleep. Its address, title and history are back when it is selected.
  await guest('document.querySelector("a").click();void 0');
  await waitFor('second entry', async () => (await guest('document.title')) === '详情');
  const slept = await guest('location.href');
  for (let n = 1; n <= 4; n++) {
    await btn('新建网页').click();
    await address.fill(site + '/detail?tab=' + n);
    await address.press('Enter');
    await waitFor('page ' + n, async () => (await guest('location.search')) === '?tab=' + n);
  }
  const guests = () =>
    electronApp.evaluate(({ webContents }, site) => webContents.getAllWebContents().filter((w) => w.getURL().startsWith(site)).length, site);
  await waitFor('one page asleep', async () => (await guests()) === 4);
  const first = page.locator('.ab-tab').first();
  assert.equal(await first.innerText(), '详情');
  await first.locator('button').first().click();
  await waitFor('slept page restored', async () => (await guest('location.href')) === slept);
  assert.equal(await address.inputValue(), slept);
  await shot('restored');
  await page.locator('.ab-nav').getByRole('button', { name: '后退' }).click();
  await waitFor('its history', async () => (await guest('document.title')) === '工作周报');
  for (let n = 4; n > 0; n--) await btn('关闭网页').last().click();
  await waitFor('first page left', async () => (await guests()) === 1);
  // Use a synthetic cookie on a reserved origin. No personal browser data or account.
  await electronApp.evaluate(async ({ session }) => {
    const jar = session.fromPartition('persist:aha-browser-v1').cookies;
    await jar.set({
      url: 'https://fixture.invalid',
      name: 'p1-login',
      value: 'test',
      httpOnly: true,
      expirationDate: Date.now() / 1000 + 600,
    });
    await jar.flushStore();
  });
  const state = await page.evaluate(() => window.vibeMeet.workspaceState.get());
  assert.equal(state.state.browser.tabs.length, 1);
  assert.equal(state.state.browser.tabs[0].origin, site);
  assert.ok(!JSON.stringify(state.state.browser).includes('week=52'));
  if (shots) await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  await quitApp(app);
  const next = await launchApp(ctx);
  await next.page.locator('.terminal-directory-row', { hasText: 'northstar' }).first().click();
  await next.page.getByRole('button', { name: '内置浏览器' }).click();
  await next.page.getByRole('button', { name: '打开站点' }).waitFor({ timeout: 8000 });
  const cookieCount = () =>
    next.electronApp.evaluate(
      async ({ session }) =>
        (await session.fromPartition('persist:aha-browser-v1').cookies.get({ name: 'p1-login' })).length,
    );
  assert.equal(await cookieCount(), 1);
  await next.page.getByRole('button', { name: '浏览器选项' }).click();
  await next.page.getByText('清除浏览数据…').click();
  await next.page.getByText('确认清除').click();
  await next.page.locator('.ab-pane').waitFor({ state: 'hidden', timeout: 10000 });
  assert.equal(await cookieCount(), 0);
  await quitApp(next);
  await leakCheck(ctx);
});
