import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { addFolderViaUi, dialogs, git, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installMockCodex } from './support/mock-codex.mjs';
import { initProfile } from './support/profile.mjs';

import { openProfile } from '../../dist-electron/persistence/sqlite/client.js';
import { WidgetStore } from '../../dist-electron/widgets/widget-store.js';
import { appPaths } from '../../dist-electron/app-paths.js';

const HTML = `<!doctype html><meta charset="utf-8"><style>
body{margin:0;padding:24px;background:#f2f4f8;color:#17283c;font:14px system-ui;min-height:100vh;box-sizing:border-box}
nav,header,footer{display:flex;align-items:center;justify-content:space-between;gap:8px}
nav{font-weight:600;font-size:12px;letter-spacing:1px;color:#416a73}
i{background:#0c807b;color:white;border-radius:8px;padding:6px;font-style:normal;margin-right:8px}
h1,b{color:#17283c}h1{margin:32px 0 5px;font-size:25px;letter-spacing:-.5px}
p,footer{color:#617288;font-size:12px}p{margin:0 0 22px}
main{background:white;border:1px solid #dfe5ed;border-radius:16px;padding:22px}
b{font-size:32px;display:block;margin:6px 0}em{color:#117975;background:#e1f6ee;padding:4px 8px;border-radius:15px;font-style:normal;font-weight:600}
section{display:flex;gap:10px;align-items:end;height:170px;border-bottom:1px solid #ddd;background:repeating-linear-gradient(to top,#ecf2f5 0 1px,transparent 1px 40px)}
div{background:#b6deda;flex:1;border-radius:6px 6px 0 0}div:last-child{background:#0c807b}
footer{margin-top:10px}button{font:inherit;border:0;border-radius:8px;padding:9px 14px;background:#107b77;color:white;cursor:pointer}
</style>
<nav><span><i>R</i> READER &nbsp; / &nbsp; 阅读手记</span><span>十二月</span></nav>
<h1>每周阅读报告</h1><p>12 月 14 日 — 12 月 20 日</p>
<main><header><span>累计阅读<b id="count">…</b></span><em>↑ 18.2%</em></header>
<section><div style="height:46%"></div><div style="height:28%"></div><div style="height:72%"></div><div style="height:55%"></div><div style="height:65%"></div><div style="height:82%"></div><div style="height:94%"></div></section>
<footer><span>周一</span><span>周二</span><span>周三</span><span>周四</span><span>周五</span><span>周六</span><span>周日</span></footer></main>
<footer><span>每日目标 · 30 分钟</span><button>记录 10 分钟</button></footer>
<script>aha.state.watch(s=>document.querySelector('#count').textContent=(s.minutes??250)+' 分钟');
document.querySelector('button').onclick=()=>aha.state.change(d=>{ d.minutes=(d.minutes??250)+10; }).catch(()=>{});
</script>`;
const shots = process.env.AHA_CANVAS_SHOTS;
const deviceScale = process.env.AHA_CANVAS_SCALE ? Number(process.env.AHA_CANVAS_SCALE) : undefined;
const shot = async (page, name) => {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  await page.waitForTimeout(350);
  await page.screenshot({ path: join(shots, name + '.png'), scale: 'css' });
};
const prepare = async (app) => {
  await app.electronApp.evaluate(({ BrowserWindow }, show) => {
    const win = BrowserWindow.getAllWindows()[0];
    win.webContents.setBackgroundThrottling(false);
    if (show) win.showInactive();
  }, !!shots);
};
const finish = async (app) => {
  if (shots) await app.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
  await quitApp(app);
};
spec(
  '12-canvas',
  'canvas pins, exports, shares, annotates and restores snapshots without sending',
  async (t, ctx) => {
    const turns = installMockCodex(ctx);
    const prompts = () =>
      turns()
        .filter((one) => one.method === 'turn/start')
        .map((one) => JSON.stringify(one.params.input));
    const repo = join(ctx.root, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'README.md'), '# demo\n');
    await git(ctx, ['init', '-b', 'main'], repo);
    await initProfile(ctx.userData);

    const first = await launchApp(ctx, { label: 'first', deviceScale });
    await prepare(first);
    const page = first.page;
    page.setDefaultTimeout(15_000);
    await page.locator('.wl').waitFor({ state: 'visible', timeout: 30_000 });
    const native = dialogs(first);
    await native.nextOpenDialog({ filePaths: [repo] });
    await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
    await addFolderViaUi(page);
    await page.locator('.terminal-directory-row.is-selected', { hasText: 'repo' }).waitFor();

    await page.keyboard.press('ControlOrMeta+n');
    const composer = page.getByRole('textbox', { name: '消息', exact: true });
    await composer.waitFor({ state: 'visible', timeout: 30_000 });
    const say = async (text) => {
      await composer.click();
      await composer.fill(text);
      await page.keyboard.press('Enter');
    };
    await say('请把本周阅读记录做成一张可交互的周报。');
    await page
      .getByText(/模拟输出 1/)
      .first()
      .waitFor({ timeout: 30_000 });

    await say('/widget');
    const dialog = page.getByRole('dialog');
    await dialog.getByText('还没有组件', { exact: false }).waitFor();
    await dialog.getByRole('button', { name: '粘贴 HTML 新建' }).click();
    await dialog.getByLabel('名称').fill('阅读周报');
    await dialog.locator('textarea').fill(HTML);
    await dialog.getByRole('button', { name: '创建', exact: true }).click();
    await dialog.locator('iframe').waitFor();
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'hidden' });

    const card = page.locator('.aha-widget');

    await card.getByRole('button', { name: '在画布中打开' }).click();
    const panel = page.locator('.widget-canvas');
    const button = (name) => page.getByRole('button', { name, exact: true });
    const content = panel.frameLocator('iframe');
    await content.getByText('250 分钟').waitFor();
    await button('固定到此会话').click();
    await button('取消固定').waitFor();
    await content.getByRole('button').click();
    await content.getByText('260 分钟').waitFor();
    assert.equal(await page.locator('iframe.aha-widget-frame').count(), 1);
    // A message created against the initial data can arrive after the host pushed a newer state.
    const liveRealm = await (await panel.locator('iframe').elementHandle()).contentFrame();
    const late = await liveRealm.evaluate(
      () =>
        new Promise((resolve) => {
          function heard(event) {
            if (event.data?.kind !== 'settled' || event.data.id !== 'late') return;
            removeEventListener('message', heard);
            resolve(event.data.ok);
          }
          addEventListener('message', heard);
          parent.postMessage(
            { channel: 'aha-widget', id: 'late', kind: 'change', revision: 0, ops: [['s', ['minutes'], 999]] },
            '*',
          );
          setTimeout(() => resolve('timeout'), 2000);
        }),
    );
    assert.equal(late, false, 'a stale frame message cannot borrow the newer state revision');
    await liveRealm.evaluate(() =>
      Promise.all([
        aha.state.change((d) => {
          d.minutes += 1;
        }),
        aha.state.change((d) => {
          d.minutes -= 1;
        }),
      ]),
    );
    await content.getByText('260 分钟').waitFor();
    await shot(page, '01-side');
    await button('成果列表').click();
    await panel.getByLabel('搜索成果').fill('no-matching-canvas');
    await panel.getByText('没有匹配的成果').waitFor();
    await panel.getByLabel('搜索成果').fill('');
    await panel.locator('.wc-entry').first().waitFor();
    await shot(page, '01-library');
    await button('关闭列表').click();
    const settings = async (patch) => {
      const res = await page.evaluate((p) => window.vibeMeet.orchestrationSettings.set(p), patch);
      assert.equal(res.ok, true, res.error);
    };
    const oldFrame = await panel.locator('iframe').getAttribute('data-widget-frame');
    await settings({ widgetCanvasEnabled: false });
    await panel.waitFor({ state: 'hidden' });
    await card.frameLocator('iframe').getByText('260 分钟').waitFor();
    assert.equal(await button('在画布中打开').count(), 0);
    assert.equal(
      await page.evaluate(
        async (frame) =>
          (await window.vibeMeet.widgets.change({ frame, revision: 1, ops: [['s', ['minutes'], 999]] })).ok,
        oldFrame,
      ),
      false,
    );
    await settings({ widgetCanvasEnabled: true, htmlWidgetsEnabled: false });
    await page.getByText('生成式界面已关闭', { exact: true }).waitFor();
    assert.equal(await page.locator('iframe.aha-widget-frame').count(), 0);
    await settings({ htmlWidgetsEnabled: true });
    await content.getByText('260 分钟').waitFor();
    await page.waitForTimeout(400);
    const exported = join(ctx.root, 'canvas.png');
    await native.nextSaveDialog({ filePath: exported });
    await panel.getByText('PNG', { exact: true }).click();
    await waitFor('saved canvas', () => existsSync(exported));
    const png = readFileSync(exported);
    assert.ok(png.readUInt32BE(16) > 280 && png.readUInt32BE(20) > 200);
    const rect = await panel.locator('iframe').boundingBox();
    // The workbench can normalize window.devicePixelRatio. capturePage returns native display pixels.
    const { scale, zoom } = await first.electronApp.evaluate(({ screen, BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      return { scale: screen.getDisplayMatching(win.getBounds()).scaleFactor, zoom: win.webContents.getZoomFactor() };
    });
    console.log('Canvas capture', scale, zoom, png.readUInt32BE(16), png.readUInt32BE(20), rect);
    if (deviceScale) assert.equal(scale, deviceScale);
    for (const [size, offset] of [
      ['width', 16],
      ['height', 20],
    ]) {
      assert.ok(
        Math.abs(png.readUInt32BE(offset) - rect[size] * scale * zoom) < 5,
        'capture matches the iframe at display scale',
      );
    }
    if (shots) writeFileSync(join(shots, 'export.png'), png);
    const html = join(ctx.root, 'canvas.html');
    await native.nextMessageBox({ match: '导出包含脚本', button: '导出 HTML' });
    await native.nextSaveDialog({ filePath: html });
    await panel.getByText('HTML', { exact: true }).click();
    await waitFor('saved HTML', () => existsSync(html));
    assert.equal(readFileSync(html, 'utf8'), HTML);
    await panel.getByText('分享', { exact: true }).click();
    await page.getByLabel('分享说明').fill('周报初稿，周日阅读量最高。');
    await shot(page, '02-share');
    await button('确认发布').click();
    await page.getByLabel('分享说明').waitFor({ state: 'hidden' });
    await panel.getByText('标注', { exact: true }).click();
    const canvas = page.locator('.mk-sheet canvas');
    await canvas.waitFor();
    const frozen = await page.getByAltText('冻结的画布').getAttribute('src');
    const background = Buffer.from(frozen.split(',')[1], 'base64');
    if (!png.equals(background)) {
      // At 200% Chromium can round antialiased edges one level differently after resizing the preview.
      // Compare native pixels without the display colour conversion done by nativeImage.toBitmap().
      const diff = await page.evaluate(
        async (urls) => {
          const [a, b] = await Promise.all(
            urls.map(async (url) => {
              const bytes = Uint8Array.from(atob(url.split(',')[1]), (c) => c.charCodeAt(0));
              const decoder = new ImageDecoder({ type: 'image/png', data: bytes, colorSpaceConversion: 'none' });
              const { image } = await decoder.decode();
              try {
                const pixels = new Uint8Array(image.allocationSize());
                if (pixels.length !== image.codedWidth * image.codedHeight * 4) throw Error('Expected four channels');
                await image.copyTo(pixels);
                return pixels;
              } finally {
                image.close();
                decoder.close();
              }
            }),
          );
          let max = 0,
            changed = 0;
          for (let p = 0; p < a.length; p += 4) {
            let delta = 0;
            for (let c = 0; c < 4; c++) delta = Math.max(delta, Math.abs(a[p + c] - b[p + c]));
            max = Math.max(max, delta);
            if (delta) changed++;
          }
          return { max, changed, pixels: a.length / 4 };
        },
        ['data:image/png;base64,' + png.toString('base64'), frozen],
      );
      console.log('Canvas pixel comparison', diff);
      assert.equal(background.readUInt32BE(16), png.readUInt32BE(16));
      assert.equal(background.readUInt32BE(20), png.readUInt32BE(20));
      assert.ok(
        diff.pixels > 0 && diff.max <= 1 && diff.changed <= diff.pixels / 1000,
        'notifications must not enter captured canvas',
      );
    }
    await page.waitForTimeout(250);
    await button('矩形').click();
    const box = await canvas.boundingBox();
    await page.mouse.move(box.x + box.width * 0.05, box.y + box.height * 0.23);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.49, box.y + box.height * 0.39, { steps: 10 });
    await page.mouse.up();
    await shot(page, '03-mark');
    await button('预览并添加').click();
    await page.getByLabel('反馈说明').fill('把累计阅读时间改为小时和分钟。');
    assert.equal(await page.getByLabel('反馈目标').locator('option').count(), 1);
    await button('添加到草稿').click();
    await page.locator('.web-ref').waitFor();
    await waitFor('canvas mention', async () => (await composer.inputValue()).includes('widget:w'));
    assert.equal(prompts().length, 1);
    if (shots) await page.locator('.toast-viewport .aha-ui-toast').first().waitFor({ state: 'hidden' });
    await shot(page, '04-draft');
    const { id: sessionId, workstreamId } = await page.evaluate(async () =>
      (await window.vibeMeet.agentSessions.list()).sessions.find((s) => s.sessionRole === 'standalone'),
    );
    const path = await page.evaluate(async () => {
      const { snapshot } = await window.vibeMeet.workstream.snapshot();
      return snapshot.docs.find((d) => d.path.startsWith('canvas/')).path;
    });
    const read = () =>
      page.evaluate(async ({ workstreamId, path }) => window.vibeMeet.workstream.readDoc({ workstreamId, path }), {
        workstreamId,
        path,
      });
    const shared = await read();
    assert.ok(shared.dataUrl?.startsWith('data:image/png;base64,'));
    const comment = await page.evaluate(
      ({ workstreamId, path }) =>
        window.vibeMeet.workstream.addDocComment({ workstreamId, path, body: '确认这份阅读周报', dispatch: false }),
      { workstreamId, path },
    );
    assert.ok(comment.ok, comment.error);
    assert.equal(prompts().length, 1, 'publishing and commenting do not send a conversation turn');
    if (shots) writeFileSync(join(shots, 'shared.png'), Buffer.from(shared.dataUrl.split(',')[1], 'base64'));
    await native.nextMessageBox({ match: '删除对话也会删除固定画布', button: '取消，先保留' });
    const cancel = await page.evaluate((id) => window.vibeMeet.agentSessions.close({ id }), sessionId);
    assert.equal(cancel.ok, false);
    await finish(first);

    // Publish a second version using the same store as WidgetEdit between real desktop starts.
    const profile = await openProfile(appPaths(ctx.userData).profile);
    const store = await WidgetStore.open(profile.appState, () => true);
    const [{ id }] = store.list(sessionId);
    let legacy;
    try {
      legacy = await store.create(sessionId, '早期周报', HTML);
      await store.setCanvasPinned(legacy.id, true);
      await store.changeState(legacy.id, [['s', ['minutes'], 470]]);
      await store.write(legacy.id, { html: HTML.replace('每周阅读报告', '早期周报') });
      await store.write(id, { html: HTML.replace('每周阅读报告', '本周阅读趋势') });
      await store.changeState(id, [['s', ['minutes'], 310]]);
    } finally {
      await profile.close();
    }
    // Pre-snapshot profiles have HTML but no state document for a historical version.
    const db = new DatabaseSync(join(appPaths(ctx.userData).profile, 'app-state.db'));
    try {
      assert.equal(
        db.prepare('DELETE FROM state_documents WHERE domain=?').run('widget-snapshot:' + legacy.id + ':1').changes,
        1,
      );
    } finally {
      db.close();
    }
    const second = await launchApp(ctx, { label: 'second', deviceScale });
    await prepare(second);
    const again = second.page;
    again.setDefaultTimeout(15000);
    const side = again.locator('.widget-canvas');
    const frame = side.frameLocator('iframe');
    await frame.getByText('310 分钟').waitFor({ timeout: 40000 });
    const oldCard = again.locator('.aha-widget-older').first();
    await oldCard.locator('.aha-widget-line').click();
    const oldPreview = oldCard.frameLocator('iframe');
    await oldPreview.getByText('260 分钟').waitFor();
    await frame.getByRole('button').click();
    await frame.getByText('320 分钟').waitFor();
    await oldPreview.getByText('260 分钟').waitFor();
    await shot(again, '07-side-history');
    await oldCard.locator('.aha-widget-line').click();
    await side.getByRole('button', { name: '展开到主舞台' }).click();
    await side.getByText('历史', { exact: true }).click();
    await side.getByLabel('版本历史').selectOption('1');
    await frame.getByText('260 分钟').waitFor();
    await frame.getByRole('button').click();
    await frame.getByText('260 分钟').waitFor();
    const sandbox = await (await side.locator('iframe').elementHandle()).contentFrame();
    const refusals = await sandbox.evaluate(async () =>
      Promise.allSettled([
        aha.send('history'),
        aha.fill('history'),
        aha.state.change((d) => {
          d.minutes = 999;
        }),
      ]).then((results) => results.map((r) => r.status)),
    );
    assert.deepEqual(refusals, ['rejected', 'rejected', 'rejected']);
    const historyFrame = await side.locator('iframe').getAttribute('data-widget-frame');
    const preview = await again.evaluate(
      async (id) => (await window.vibeMeet.widgets.inspect({ id, version: 1 })).value,
      id,
    );
    const restore = (revision) =>
      again.evaluate((args) => window.vibeMeet.widgets.restore(args), {
        id,
        from: 1,
        latest: preview.latest,
        frame: historyFrame,
        mode: 'snapshot',
        revision,
      });
    assert.equal((await restore(preview.revision - 1)).ok, false, 'stale data must abort the restore');
    assert.equal(
      await again.evaluate(
        async (frame) =>
          (await window.vibeMeet.widgets.change({ frame, revision: 2, ops: [['s', ['minutes'], 999]] })).ok,
        historyFrame,
      ),
      false,
    );
    await side.getByText('回到最新', { exact: true }).click();
    await frame.getByText('320 分钟').waitFor();
    assert.equal((await restore(preview.revision)).ok, false, 'the closed preview cannot authorize a restore');
    assert.equal(await again.evaluate(async (id) => (await window.vibeMeet.widgets.get({ id })).value.latest, id), 2);
    await side.getByLabel('版本历史').selectOption('1');
    await frame.getByText('260 分钟').waitFor();
    await side.getByText('对比源码').click();
    await side
      .locator('.wc-source section')
      .last()
      .getByText(/本周阅读趋势/)
      .first()
      .waitFor();
    await side.getByText('返回预览').click();
    await frame.getByText('260 分钟').waitFor();
    await side.getByText('恢复此版').click();
    await shot(again, '05-history');
    await side.getByText('确认恢复', { exact: true }).click();
    await side.getByText('v3', { exact: true }).waitFor();
    await frame.getByText('260 分钟').waitFor();
    await shot(again, '06-stage');
    await side.getByLabel('切换画布').selectOption(legacy.id);
    await frame.getByText('470 分钟').waitFor();
    await side.getByText('历史', { exact: true }).click();
    await side.getByLabel('版本历史').selectOption('1');
    await frame.getByText('250 分钟').waitFor();
    await side.getByText(/无数据快照，仅恢复界面/).waitFor();
    await side.getByText('恢复此版').click();
    const confirm = side.getByText('确认恢复', { exact: true });
    assert.ok(await confirm.isDisabled());
    await shot(again, '08-legacy');
    await side.getByLabel('恢复数据').selectOption('keep');
    await confirm.click();
    await side.getByText('v3', { exact: true }).waitFor();
    await frame.getByText('470 分钟').waitFor();
    await dialogs(second).nextMessageBox({ match: '删除对话也会删除固定画布', button: '删除对话和画布' });
    const closed = await again.evaluate((id) => window.vibeMeet.agentSessions.close({ id }), sessionId);
    assert.equal(closed.ok, true);
    await waitFor('canvas removed', () =>
      again.evaluate(async (id) => !(await window.vibeMeet.widgets.get({ id })).value, id),
    );
    const kept = await again.evaluate(
      async ({ workstreamId, path }) => window.vibeMeet.workstream.readDoc({ workstreamId, path }),
      { workstreamId, path },
    );
    assert.equal(kept.dataUrl, shared.dataUrl);
    const comments = await again.evaluate(
      async (workstreamId) => (await window.vibeMeet.workstream.snapshot({ workstreamId })).snapshot.docComments,
      workstreamId,
    );
    assert.ok(
      comments.some((c) => c.id === comment.comment.id),
      'shared comments survive conversation deletion',
    );
    // Cancellation at the Workstream level must happen before stopping its coordinator.
    await dialogs(second).nextMessageBox({ match: '删除 Workstream 也会删除固定画布', button: '取消，先保留' });
    const cancelled = await again.evaluate(async (repo) => {
      const { workstream, widgets, agentSessions } = window.vibeMeet;
      const created = await workstream.createWorkstream({
        title: '画布删除保护',
        goal: '',
        repoPaths: [repo],
        cliId: 'codex',
      });
      if (!created.ok) throw Error(created.error);
      const scope = { workstreamId: created.workstream.id };
      const agent = await workstream.ensureOrchestrator(scope);
      if (!agent.ok) throw Error(agent.error);
      const made = await widgets.create({ sessionId: agent.sessionId, name: '不可丢失', html: '<b>v1</b>' });
      if (!made.ok) throw Error(made.error);
      const id = made.value.id;
      await widgets.pin({ id, pinned: true });
      const result = await workstream.deleteWorkstream(scope);
      return [
        result.ok,
        result.error,
        (await widgets.get({ id })).value?.pinned,
        (await agentSessions.list()).sessions.some((s) => s.id === agent.sessionId),
      ];
    }, repo);
    assert.deepEqual(cancelled, [false, '已取消删除，固定画布仍在原会话中', true, true]);
    await finish(second);
    await leakCheck(ctx);
  },
);
