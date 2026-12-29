import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, readFileSync, existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  addFolderViaUi,
  closeActiveTerminalTab,
  dialogs,
  expectMarkerLine,
  launchApp,
  leakCheck,
  openTerminalTab,
  quitApp,
  spec,
  terminalRows,
  typeInTerminal,
  waitFor,
} from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
import { demo } from './support/browser-demo.mjs';

spec('09-browser-markup', 'mark up a frozen view, crop and deliver only after explicit send', async (t, ctx) => {
  const trace = installMockCodex(ctx);
  const turns = () => trace().filter((r) => r.method === 'turn/start');
  await initProfile(ctx.userData);
  const repo = join(ctx.root, 'northstar');
  mkdirSync(repo);
  const server = createServer((_, res) => {
    res.setHeader('Content-Type', 'text/html;charset=utf-8');
    res.end(demo + '<p>$untrusted</p>');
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
  page.setDefaultTimeout(13000);
  const shots = process.env.AHA_MARKUP_SHOTS;
  // Hidden windows can start throttling after the harness's initial frame probe.
  // A drag waits for dozens of frames. Keep the test host painting like a visible editor.
  if (!shots && !app.backgroundThrottlingDisabled) {
    await electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].webContents.setBackgroundThrottling(false),
    );
  }
  const shot = async (name) => {
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(shots, name + '.png'), scale: 'css' });
  };
  const button = (name) => page.getByRole('button', { name, exact: true });
  const native = dialogs(app);
  await native.nextOpenDialog({ filePaths: [repo] });
  await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
  await addFolderViaUi(page);
  await page.locator('.terminal-directory-row.is-selected', { hasText: 'northstar' }).waitFor();
  await page.keyboard.press('ControlOrMeta+n');
  const composer = page.getByRole('textbox', { name: '消息', exact: true });
  await composer.waitFor();
  await composer.fill('请调整周报卡片。');
  await button('内置浏览器').click();
  const address = page.getByLabel('网页地址', { exact: true });
  await address.fill(site + '/report?private=never-export');
  await address.press('Enter');
  await page.locator('.ab-tab').getByText('工作周报').waitFor();
  const attachments = join(ctx.userData, 'profiles/default/attachments');
  const marked = () =>
    existsSync(attachments) ? readdirSync(attachments, { recursive: true }).filter((p) => p.endsWith('.png')) : [];
  if (shots) await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].showInactive());
  const open = async () => {
    await page.waitForTimeout(420);
    await button('选择元素').click({ button: 'right' });
    await button('截图标注').click();
    await page.locator('.mk-sheet canvas').waitFor();
    await page.waitForTimeout(200);
  };
  await open();
  const grip = button('拖动工具栏');
  const before = await grip.boundingBox();
  await page.mouse.move(before.x + 7, before.y + 7);
  await page.mouse.down();
  await page.mouse.move(before.x + 40, before.y - 120, { steps: 8 });
  await page.mouse.up();
  assert.ok((await grip.boundingBox()).y < before.y - 90);
  await button('颜色和粗细').click();
  await button('蓝色').click();
  assert.equal(await button('蓝色').getAttribute('aria-pressed'), 'true');
  await button('取消').click();
  assert.deepEqual(marked(), []);
  await open();
  const canvas = page.locator('.mk-sheet canvas');
  const draw = async (tool, x, y, xx, yy) => {
    await button(tool).click();
    const b = await canvas.boundingBox();
    await page.mouse.move(b.x + x * b.width, b.y + y * b.height);
    await page.mouse.down();
    await page.mouse.move(b.x + xx * b.width, b.y + yy * b.height, { steps: 16 });
    await page.mouse.up();
  };
  await draw('画笔', 0.1, 0.14, 0.55, 0.14);
  await draw('橡皮擦', 0.2, 0.1, 0.2, 0.18);
  await button('撤销').click();
  await button('重做').click();
  await draw('矩形', 0.71, 0.285, 0.905, 0.35);
  await draw('箭头', 0.66, 0.2, 0.76, 0.276);
  await button('文字').click();
  const box = await canvas.boundingBox();
  await page.mouse.click(box.x + box.width * 0.44, box.y + box.height * 0.15);
  await page.getByLabel('标注文字').fill('突出环比增幅');
  await page.getByLabel('标注文字').press('Enter');
  await page.getByText(/3 处标注/).waitFor();
  await shot('01-markup');
  await draw('裁剪区域', 0.96, 0.72, 0.04, 0.105);
  await button('预览并添加').click();
  const preview = page.getByAltText('实际发送图片');
  await preview.waitFor();
  const destination = page.getByLabel('反馈目标');
  const firstSession = await destination.inputValue();
  const data = await preview.getAttribute('src');
  const png = Buffer.from(data.split(',')[1], 'base64');
  const original = await page.getByAltText('冻结的网页').evaluate((img) => img.naturalWidth);
  assert.ok(png.readUInt32BE(16) < original && png.readUInt32BE(16) > original * 0.88);
  const exported = join(ctx.root, 'exported.png');
  await native.nextSaveDialog({ filePath: exported });
  await button('保存').click();
  await waitFor('exported', () => existsSync(exported));
  assert.deepEqual(readFileSync(exported), png);
  // Test the actual Electron ClipboardItem without replacing the person's clipboard.
  await electronApp.evaluate(({ clipboard }) => {
    clipboard.write = async (items) => {
      const blob = await items[0].getType('image/png');
      globalThis.__p2Png = Buffer.from(await blob.arrayBuffer()).toString('base64');
    };
  });
  await button('复制').click();
  await page.getByText('已复制 PNG 图片').waitFor();
  assert.equal(await electronApp.evaluate(() => globalThis.__p2Png), png.toString('base64'));
  if (shots) writeFileSync(join(shots, 'result.png'), png);
  await page.getByLabel('反馈说明').fill('保留折线图，把环比增幅移到数字旁边。');
  await shot('02-preview');
  await button('添加到草稿').click();
  await button('查看网页引用').waitFor();
  await button('查看网页引用').click();
  assert.equal(await page.getByAltText('待发送的标注').getAttribute('src'), data);
  await button('关闭预览').click();
  assert.ok((await composer.inputValue()).includes('请调整周报卡片'));
  assert.ok(!(await composer.inputValue()).includes('untrusted'));
  assert.equal(turns().length, 0);
  assert.deepEqual(marked(), []);
  assert.ok(!(await page.evaluate(() => JSON.stringify(localStorage))).includes('data:image/png;base64,'));
  await button('收起浏览器').click();
  await shot('03-draft');
  await composer.press('Enter');
  await waitFor('one turn', () => turns().length === 1);
  const input = turns()[0].params.input;
  assert.ok(!JSON.stringify(input).includes('never-export'));
  const images = input.filter((a) => a.type === 'localImage');
  assert.equal(images.length, 1);
  assert.deepEqual(readFileSync(images[0].path), png);
  assert.equal(marked().length, 1);
  await button('查看网页引用').waitFor({ state: 'hidden' });
  await composer.fill('WAIT_FOR_INTERRUPT');
  await composer.press('Enter');
  await waitFor('second turn', () => turns().length === 2);
  await button('内置浏览器').click();
  await open();
  await draw('荧光笔', 0.08, 0.17, 0.34, 0.17);
  await draw('椭圆', 0.07, 0.3, 0.24, 0.42);
  await page.getByText(/2 处标注/).waitFor();
  await button('预览并添加').click();
  await button('添加到草稿').click();
  await button('查看网页引用').waitFor();
  await button('加入队列').click();
  await button('取回编辑').waitFor();
  assert.equal(marked().length, 2);
  await button('取回编辑').click();
  await button('查看网页引用').waitFor();
  assert.equal(marked().length, 1);
  await button('移除网页引用').click();
  assert.equal(turns().length, 2);
  // Deliver into an inactive conversation after scrolling. Compare raw pixels,
  // including both edges, with the physical rectangle inside the CSS crop.
  await button('收起浏览器').click();
  await page
    .locator('.terminal-workspace-sidebar')
    .getByRole('button', { name: /^新建对话/ })
    .click();
  const rows = page.locator('.terminal-workspace-sidebar .terminal-directory-session.is-two-line');
  await waitFor('second session', async () => (await rows.count()) === 2);
  await composer.fill('另一个对话的草稿');
  await button('内置浏览器').click();
  await waitFor('scroll fixture', () =>
    electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0]
        .contentView.children.at(-1)
        ?.webContents?.executeJavaScript('document.body.style.minHeight="200vh"; scrollTo(0, 140); scrollY > 0'),
    ),
  );
  await open();
  await draw('裁剪区域', 0.105, 0.155, 0.795, 0.705);
  const region = await page
    .locator('.mk-crop-box')
    .evaluate((el) => [el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight]);
  await button('预览并添加').click();
  await preview.waitFor();
  const check = await preview.evaluate(async (out, [x, y, w, h]) => {
    await out.decode();
    const base = document.querySelector('.mk-sheet img');
    const sheet = base.parentElement;
    const px = (v) => (v * base.naturalWidth) / sheet.offsetWidth;
    const py = (v) => (v * base.naturalHeight) / sheet.offsetHeight;
    const left = Math.ceil(px(x)),
      top = Math.ceil(py(y));
    const width = Math.floor(px(x + w)) - left,
      height = Math.floor(py(y + h)) - top;
    function read(img, l, t) {
      const node = document.createElement('canvas');
      node.width = img.naturalWidth;
      node.height = img.naturalHeight;
      const c = node.getContext('2d');
      c.drawImage(img, 0, 0);
      return c.getImageData(l, t, width, height).data;
    }
    const actual = read(out, 0, 0),
      expected = read(base, left, top);
    return {
      scale: px(1),
      width,
      height,
      exact: out.naturalWidth === width && out.naturalHeight === height && actual.every((v, i) => v === expected[i]),
    };
  }, region);
  console.log('Scrolled crop check', check);
  assert.ok(check.exact);
  assert.notEqual(await destination.inputValue(), firstSession);
  await destination.selectOption(firstSession);
  await page.getByLabel('反馈说明').fill('跨会话标注');
  await button('添加到草稿').click();
  await button('查看网页引用').waitFor();
  assert.equal(await composer.inputValue(), '跨会话标注');
  await button('收起浏览器').click();
  await rows.filter({ hasText: '新对话' }).first().click();
  await waitFor('other draft preserved', async () => (await composer.inputValue()) === '另一个对话的草稿');
  assert.equal(await button('查看网页引用').count(), 0);
  await rows.filter({ hasText: '请调整周报卡片' }).first().click();
  await button('查看网页引用').waitFor();
  assert.equal(await composer.inputValue(), '跨会话标注');
  await button('加入队列').click();
  await button('取回编辑').waitFor();
  assert.equal(marked().length, 2);
  // The terminal gets plain text only. Append a suffix by hand to prove no Enter was injected.
  await openTerminalTab(page);
  await typeInTerminal(page, 'echo P2_READY');
  await expectMarkerLine(page, 'P2_READY');
  await button('内置浏览器').click();
  await open();
  await button('预览并添加').click();
  await preview.waitFor();
  const terminal = await destination.locator('option[value^="pty:"]').first().getAttribute('value');
  await destination.selectOption(terminal);
  await page.getByLabel('反馈说明').fill('echo\nP2_PENDING');
  await button('仅粘贴文字到终端').click();
  await button('收起浏览器').click();
  await waitFor('terminal prompt contains the pasted note', async () =>
    (await terminalRows(page)).join('').replace(/\s+/g, '').includes('echoP2_PENDING'),
  );
  assert.equal(marked().length, 2);
  await typeInTerminal(page, '_OK');
  await expectMarkerLine(page, 'P2_PENDING_OK');
  await closeActiveTerminalTab(page);
  if (shots) await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  await quitApp(app);
  const restarted = await launchApp(ctx);
  restarted.page.setDefaultTimeout(15000);
  await restarted.page.locator('.terminal-directory-session', { hasText: '请调整周报卡片' }).first().click();
  await restarted.page.getByText(/已恢复排队标注/).waitFor();
  assert.equal(await restarted.page.getByRole('button', { name: '继续发送' }).count(), 0);
  await restarted.page.getByRole('button', { name: '取回编辑' }).click();
  await restarted.page.getByRole('button', { name: '查看网页引用' }).waitFor();
  const thumb = await restarted.page.getByAltText('标注预览').boundingBox();
  assert.ok(thumb.width <= 64 && thumb.height <= 64, 'recovery must not need a prior editor visit for thumbnail CSS');
  assert.equal(await restarted.page.getByRole('textbox', { name: '消息', exact: true }).inputValue(), '跨会话标注');
  assert.equal(marked().length, 1);
  assert.equal(turns().length, 2);
  await quitApp(restarted);
  await leakCheck(ctx);
});
