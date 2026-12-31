import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addFolderViaUi, dialogs, launchApp, leakCheck, openConversations, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';
import { installMockCodex } from './support/mock-codex.mjs';

const demo = `<!doctype html><meta charset="UTF-8"><title>本地预览</title>
<style>
*{box-sizing:border-box}body{background:#f4f6fa;color:#172a40;font:14px system-ui;margin:0;padding:24px}
main{max-width:620px;margin:auto;padding:24px;background:white;border:1px solid #e3e8f0;border-radius:18px}
h1{font-size:24px;margin:12px 0 8px}p{color:#53677f;margin:6px 0 16px}
input,button{border-radius:8px;padding:10px 12px;font:inherit}input{width:100%;border:1px solid #cfd9e3;margin:8px 0 16px}
button{cursor:pointer;background:#0b7366;color:white;border:none;margin-right:8px}button+button{color:#185f5b;background:#e6f5f2}
b{color:#0b7366}section{padding:15px;background:#ecf6f5;margin-top:20px;border-radius:10px;overflow-wrap:anywhere}
</style><main><b>WORKSPACE / 项目设置</b><h1>创建工作区</h1><p>设置名称后，在下方查看预览。</p>
<label>名称<input id="title" placeholder="输入工作区名称"></label><button id="apply">更新预览</button><button id="route">切换页面</button><button id="reload">重新加载</button><button id="away">离开站点</button>
<section id="preview">尚未填写名称</section><p id="scope"></p><input type="password" value="private-form-field" hidden>
<!-- fields -->
</main><script>
document.getElementById('scope').textContent=document.cookie||localStorage.saved?'已有登录状态':'全新环境';
document.cookie='test=1';localStorage.saved='1';
document.getElementById('apply').onclick=()=>{document.getElementById('preview').textContent='欢迎使用 '+document.getElementById('title').value;fetch('SECOND_ORIGIN',{mode:'no-cors'}).catch(()=>{});console.error('example validation warning');console.error('token=private-console-field')};
document.getElementById('route').onclick=()=>{history.pushState({},'', '/changed?tab=2');document.getElementById('preview').textContent='新的路由'};
document.getElementById('reload').onclick=()=>location.reload();
document.getElementById('away').onclick=()=>{location.href='SECOND_ORIGIN'};
</script>`;
spec(
  '13-browser-agent',
  'local browser tools use an isolated page, survive reloads and routes, and stop on cancellation',
  async (t, ctx) => {
    const trace = installMockCodex(ctx, { browser: true });
    await initProfile(ctx.userData);
    const repo = join(ctx.root, 'preview-app');
    mkdirSync(repo);
    const requests = [];
    const fields = `<textarea rows="1">private-initial-value</textarea>
<div style="opacity:0"><span>invisible-example</span><button>hidden-action</button></div>
<button>展开详情<span data-private>private-detail</span></button>
<label>验证码<input placeholder="sensitive-field"></label>`;
    let extraFields = '';
    let crossOriginRequests = 0;
    const other = createServer((_, res) => {
      crossOriginRequests++;
      res.end();
    });
    other.listen(0, '127.0.0.1');
    await once(other, 'listening');
    t.after(() => {
      other.closeAllConnections();
      other.close();
    });
    const server = createServer((req, res) => {
      if (req.url === '/') requests.push(req.headers.cookie || '');
      res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' });
      res.end(
        demo
          .replace('<!-- fields -->', extraFields)
          .replaceAll('SECOND_ORIGIN', 'http://127.0.0.1:' + other.address().port + '/check'),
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
    page.setDefaultTimeout(15000);
    const shots = process.env.AHA_P5_SHOTS;
    await electronApp.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      win.webContents.setBackgroundThrottling(false);
    });
    const shot = async (name) => {
      if (!shots) return;
      mkdirSync(shots, { recursive: true });
      await page.waitForTimeout(250);
      const bytes = await electronApp.evaluate(async ({ BrowserWindow, desktopCapturer }) => {
        const id = BrowserWindow.getAllWindows()[0].getMediaSourceId();
        return (await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1440, height: 900 } }))
          .find((s) => s.id === id)
          ?.thumbnail.toPNG()
          .toString('base64');
      });
      writeFileSync(join(shots, name + '.png'), Buffer.from(bytes, 'base64'));
    };
    const btn = (name) => page.getByRole('button', { name, exact: true });
    await page.locator('.wl').waitFor({ timeout: 30000 });
    const native = dialogs(app);
    await native.nextOpenDialog({ filePaths: [repo] });
    await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
    await addFolderViaUi(page);
    await page.locator('.terminal-directory-row.is-selected', { hasText: 'preview-app' }).waitFor();
    await page.keyboard.press('ControlOrMeta+n');
    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    async function ask(text) {
      await composer.fill(text);
      await composer.press('Enter');
    }
    let count = 0;
    async function report() {
      const check = await waitFor(
        'browser MCP response',
        () => trace().filter((t) => t.method === 'browser-check')[count],
      );
      count++;
      assert.ok(!check.report.failure, check.report.failure);
      console.log('Browser tools', count, JSON.stringify(check.report).slice(0, 1400));
      return check.report;
    }
    await ask('检查本地工作区的移动端布局');
    const no = await report();
    assert.equal(no.tools.length, 5);
    assert.equal(no.opened.status, 'refused');
    await btn('内置浏览器').click();
    const address = page.getByLabel('网页地址', { exact: true });
    await address.fill(site + '/');
    await address.press('Enter');
    await page.locator('.ab-tab').getByText('本地预览').waitFor();
    const original = async (code = "document.getElementById('title').value") =>
      electronApp.evaluate(async ({ webContents, BrowserWindow }, { site, code }) => {
        // The isolated copy on top has the same address.
        const pages = webContents.getAllWebContents().filter((w) => w.getURL() === site + '/');
        const shown = BrowserWindow.getAllWindows()[0].contentView.children.at(-1)?.webContents;
        const guest = pages.length > 1 ? pages.find((w) => w !== shown) : pages[0];
        return guest && guest.executeJavaScript(code);
      }, { site, code });
    await electronApp.evaluate(
      ({ webContents }, site) =>
        webContents
          .getAllWebContents()
          .find((w) => w.getURL() === site + '/')
          .executeJavaScript("document.getElementById('title').value='个人草稿'"),
      site,
    );
    assert.equal(await btn('Agent 验证').count(), 0);
    assert.equal(await page.getByRole('group', { name: '授权 Agent 验证' }).count(), 0);
    const legacy = await page.evaluate(() =>
      window.vibeMeet.browser.command({ action: 'authorize', id: crypto.randomUUID() }),
    );
    assert.equal(legacy.ok, false);
    await ask('窗口未显示时检查开发页');
    assert.equal((await report()).opened.status, 'refused');
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive());
    await shot('01-browser');
    await ask('检查工作区表单，用 AhaStudio 填写名称，切到手机尺寸并截图。');
    const result = await report();
    assert.equal(result.opened.status, 'ok');
    assert.equal(result.denied.status, 'refused');
    assert.match(result.first.text, /全新环境/);
    assert.equal(result.filled.status, 'ok');
    assert.equal(result.clicked.status, 'ok');
    assert.equal(result.stale.status, 'refused');
    assert.equal(result.scrolled.status, 'ok');
    assert.equal(result.after.width, 390);
    assert.equal(crossOriginRequests, 1, 'the page reaches the API on another local port');
    const internal = (origin) => original(`fetch('http://${origin}:${result.internalPort}/',{mode:'no-cors'}).then(()=>'reached',()=>'blocked')`);
    assert.deepEqual([await internal('127.0.0.1'), await internal('localhost')], ['blocked', 'blocked']);
    assert.equal(await original(`fetch('http://localhost:${other.address().port}/',{mode:'no-cors'}).then(()=>'reached',()=>'blocked')`), 'reached');
    assert.match(result.after.text, /欢迎使用 AhaStudio/);
    assert.ok(result.image.image > 500);
    assert.ok(result.errors.errors.includes('example validation warning'));
    assert.doesNotMatch(JSON.stringify(result), /private-console-field|private-form-field|个人草稿/);
    assert.deepEqual(requests, ['', '']);
    if (shots) writeFileSync(join(shots, '02-agent.jpg'), readFileSync(join(ctx.root, 'codex-trace.jsonl.jpg')));
    await shot('03-active');
    const id = await page.evaluate(
      async () =>
        (await window.vibeMeet.agentSessions.list()).sessions.find((s) => s.sessionRole === 'standalone').id,
    );
    await page.evaluate((id) => window.vibeMeet.agentSessions.interrupt({ id }), id);
    await btn('停止验证').waitFor({ state: 'hidden' });
    await waitFor('original page returned', async () => (await original()) === '个人草稿');
    await shot('04-restored');
    const setReadOnly = async (readOnly) => {
      await waitFor('idle before changing permissions', () =>
        page.evaluate(
          async (id) =>
            (await window.vibeMeet.agentSessions.list()).sessions.find((s) => s.id === id)?.status === 'idle',
          id,
        ),
      );
      const changed = await page.evaluate(
        ({ id, readOnly }) =>
          window.vibeMeet.agentSessions.setPermission({ id, permission: { permissionMode: 'ask', readOnly } }),
        { id, readOnly },
      );
      assert.ok(changed.ok, changed.error);
    };
    await setReadOnly(true);
    extraFields = fields;
    await ask('只读检查表单字段');
    const restricted = await report();
    assert.deepEqual(restricted.opened.allowed, ['read', 'screenshot', 'console']);
    assert.equal(restricted.blocked.status, 'refused');
    assert.ok(restricted.image.image > 500);
    assert.ok(restricted.first.controls.some((c) => c.label === '展开详情'));
    assert.ok(restricted.first.controls.some((c) => c.tag === 'textarea'));
    assert.doesNotMatch(
      JSON.stringify(restricted),
      /private-initial-value|invisible-example|hidden-action|private-detail|sensitive-field/,
    );
    extraFields = '';
    await setReadOnly(false);
    await ask('检查操作光标，点击更新预览，然后等我停止。');
    await page.getByText(/隔离验证中/).waitFor();
    await page.getByText(/读取页面 · /).waitFor();
    await waitFor('cursor above isolated preview', () =>
      electronApp.evaluate(async ({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0].contentView.children.at(-1)?.webContents;
        return wc?.executeJavaScriptInIsolatedWorld(1003, [
          {
            code: 'globalThis.__ahaPointer?.svg.style.display==="block" && globalThis.__ahaPointer.host.style.display==="block"',
          },
        ]);
      }),
    );
    await shot('05-pointer');
    await btn('停止验证').click();
    const revoked = await report();
    assert.equal(revoked.first.status, 'ok');
    assert.equal(revoked.clicked.status, 'ok');
    assert.equal(revoked.late.status, 'refused');
    assert.equal(revoked.reopen.status, 'refused');
    await ask('检查切换页面');
    const route = await report();
    assert.deepEqual([route.route.status, route.route.navigated], ['ok', true]);
    assert.match(route.stale.error, /Read the controls again/);
    assert.match(route.routed.text, /新的路由/);
    assert.deepEqual([route.reloaded.status, route.reloaded.navigated], ['ok', true]);
    assert.match(route.fresh.text, /尚未填写名称/, 'a reload starts the page over');
    assert.ok(route.shot.image > 500);
    assert.equal(route.again.page, route.opened.page, 'the same preview all along');
    assert.equal(route.away.status, 'refused');
    assert.equal(route.gone.status, 'refused');
    assert.equal(route.back.status, 'ok', 'only the person can end it for the turn');
    assert.match(route.home.text, /尚未填写名称/);
    await btn('停止验证').waitFor({ state: 'hidden' });
    // Saving a file reloads the person's own page too, before and during a check.
    await ask('原页面刷新期间读取，等我停止。');
    await page.getByText(/读取页面 · /).waitFor();
    await original("document.title='刷新前';setTimeout(()=>location.reload(),50);void 0");
    await waitFor('the original page reloaded', async () => (await original('document.title')) === '本地预览' && (await original()) === '');
    await page.waitForTimeout(900);
    assert.equal(await btn('停止验证').count(), 1);
    await shot('06-reloaded');
    await btn('停止验证').click();
    const kept = await report();
    assert.equal(kept.late.status, 'refused');
    assert.equal(kept.reopen.status, 'refused', 'the person ended it');
    await original("document.getElementById('title').value='个人草稿';void 0");
    await ask('服务重启后继续读取');
    await page.getByText(/读取页面 · /).waitFor();
    const { port } = server.address();
    server.close();
    server.closeAllConnections();
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].contentView.children.at(-1).webContents.reload());
    await page.waitForTimeout(1500);
    server.listen(port, '127.0.0.1');
    const restarted = await report();
    assert.match(restarted.down.error, /not loading now/);
    assert.equal(restarted.up.status, 'ok');
    assert.match(restarted.up.text, /创建工作区/);
    await ask('检查页面并正常结束');
    assert.equal((await report()).first.status, 'ok');
    await btn('停止验证').waitFor({ state: 'hidden' });
    assert.equal(await original(), '个人草稿');
    await ask('读取后等我停止。');
    await page.getByText(/隔离验证中/).waitFor();
    await page.getByText(/读取页面 · /).waitFor();
    const toggle = async (value) =>
      page.evaluate((value) => window.vibeMeet.orchestrationSettings.set({ agentBrowserEnabled: value }), value);
    assert.ok((await toggle(false)).ok);
    await btn('停止验证').waitFor({ state: 'hidden' });
    assert.equal(await btn('Agent 验证').count(), 0);
    assert.equal((await report()).late.status, 'refused');
    await ask('检查工具列表');
    assert.deepEqual((await report()).tools, []);
    assert.ok((await toggle(true)).ok);
    await ask('读取后等我停止。');
    await page.getByText(/读取页面 · /).waitFor();
    await btn('收起浏览器').click();
    assert.equal((await report()).late.status, 'refused');
    // Opening a second conversation in the same folder must not transfer this page.
    await btn('查看验证过的网页').click();
    await address.waitFor();
    assert.equal(await btn('停止验证').count(), 0);
    assert.ok(
      (
        await page.evaluate(() =>
          window.vibeMeet.orchestrationSettings.set({
            htmlWidgetsEnabled: false,
            autoMemoryEnabled: false,
            swarmAutoTeam: false,
          }),
        )
      ).ok,
    );
    await ask('切换对话前读取页面，等我停止。');
    await page.getByText(/读取页面 · /).waitFor();
    await page
      .locator('.terminal-workspace-sidebar')
      .getByRole('button', { name: /^新建对话/ })
      .click();
    await waitFor('second conversation', async () => (await openConversations(page)) === 2);
    await btn('停止验证').waitFor({ state: 'hidden' });
    const switched = await report();
    assert.equal(switched.late.status, 'refused');
    assert.equal(switched.reopen.status, 'refused');
    if (!(await address.isVisible())) await btn('内置浏览器').click();
    await address.waitFor();
    assert.equal(await address.inputValue(), site + '/');
    await ask('尝试读取另一对话的网页');
    const otherSession = await report();
    assert.equal(otherSession.tools.length, 5);
    assert.equal(await btn('查看验证过的网页').count(), 0);
    assert.equal(otherSession.opened.status, 'refused');
    assert.equal(await original(), '个人草稿');
    await waitFor('all temporary views closed', () =>
      electronApp.evaluate(
        ({ webContents }, site) =>
          webContents.getAllWebContents().filter((w) => w.getURL().startsWith(site)).length === 1,
        site,
      ),
    );
    await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    await quitApp(app);
    await leakCheck(ctx);
  },
);
