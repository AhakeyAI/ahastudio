import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { book } from '../fixtures/office.mjs';
import { docx as word, pptx as slides } from '../fixtures/office-r8.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';
import { addFolderViaUi, dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

// Exercise the visible Univer grid (default widths and row heights in book()).
function cellAt(page,name) {
  const boundingBox=async()=>{
    const canvas=page.locator('.art-univer canvas:visible').first();
    await canvas.waitFor();
    const rect=await page.locator('.art-univer').boundingBox();
    return {x:rect.x+68+88*(name.charCodeAt(0)-65),y:rect.y+35+24*(Number(name.slice(1))-1)};
  };
  const hover=async()=>{const {x,y}=await boundingBox();await page.mouse.move(x,y,{steps:4})};
  return {boundingBox,hover,click:async()=>{await hover();await page.mouse.down();await page.mouse.up()},
    dragTo:async target=>{await hover();await page.mouse.down();await target.hover();await page.mouse.up()}};
}
async function slidePick(page) {
  const r=await page.locator('.art-slides .art-region').boundingBox();
  await page.mouse.move(r.x+r.width*.03,r.y+r.height*.05);await page.mouse.down();
  await page.mouse.move(r.x+r.width*.75,r.y+r.height*.39,{steps:6});await page.mouse.up();
}

spec(
  '08-artifact-docs-media',
  'read frozen media and office files, deliver selected regions and recall versions',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'empty-demo');
    mkdirSync(cwd);
    const pdf = await PDFDocument.create();
    pdf.addPage([300, 400]).drawText('Hello token PDF', { x: 12, y: 370, size: 12 });
    const files = {
      'readme.md': '# 原版本 验证码 token=FAKE_MD',
      'token.pdf': await pdf.save(),
      'report.docx': await word('你好 密码 token=FAKE_WORD'),
      'demo.pptx': await slides('开场 验证码 token=FAKE_PPT'),
      'data.xlsx': await book('销售额 密码 token=FAKE_CELL'),
      'token.ts': 'const x="验证码 token=FAKE_CODE";',
      'token.diff': '@@ -1 +1 @@\n-old\n+密码 token=FAKE_DIFF\n',
    };
    for (const [name, data] of Object.entries(files)) writeFileSync(join(cwd, name), data);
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
      const png = await page.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 240;
        canvas.height = 160;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#42a';
        ctx.fillRect(0, 0, 240, 160);
        ctx.fillStyle = 'white';
        ctx.fillText('验证码 token', 18, 34);
        return canvas.toDataURL().split(',')[1];
      });
      writeFileSync(join(cwd, '密码.png'), Buffer.from(png, 'base64'));
      const original = readdirSync(cwd).sort();
      const native = dialogs(first);
      await native.nextOpenDialog({ filePaths: [cwd] });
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

      const open = async (name) => {
        await panel.getByRole('button', { name: '在产物舞台预览 ' + name, exact: true }).click();
        await page.locator('.art-document').waitFor();
      };
      const close = async (earlierVersion) => {
        if (earlierVersion) {
          await page.getByRole('button', { name: '清除选区' }).click();
          await page.locator('.art-selection').waitFor({ state: 'hidden' });
          // Both frozen workspaces contain the same non-Markdown fixtures.
          // Reopen each in the earlier version and read the actual document again.
          const versions = page.getByLabel('产物版本');
          const current = await versions.inputValue();
          assert.notEqual(current, earlierVersion);
          const read = snapshotId => page.evaluate(async snapshotId => {
            const instanceId = document.querySelector('.art-stage').dataset.instance;
            const result = await window.vibeMeet.artifacts.readDocument({ instanceId, snapshotId });
            if (!result.ok) throw Error(result.error);
            return result.document;
          }, snapshotId);
          const shown = await read(current);
          await versions.selectOption(earlierVersion);
          const past = await waitFor('earlier frozen document', () => read(earlierVersion));
          assert.deepEqual(past, shown);
          t.diagnostic('recalled ' + earlierVersion.slice(0, 7) + ' after clearing ' + current.slice(0, 7));
        }
        assert.equal(await page.locator('.art-selection').count(), 0);
        await page.getByRole('button', { name: '关闭产物', exact: true }).click();
        await page.locator('.art-stage').waitFor({ state: 'hidden' });
      };
      const send = async (expected) => {
        await page.locator('.art-selection').waitFor();
        const p = await page.evaluate(() => window.latest.packet);
        assert.equal(p.schemaVersion, 1);
        assert.equal('privacy' in p, false);
        if (!p.excerpts.length && !p.screenshot) assert.match(p.label, /仅发送定位信息/);
        if (expected.startsWith('FAKE_')) assert.ok(p.excerpts[0].content.includes(expected), expected);
        await page.getByRole('button', { name: '保存对比点', exact: true }).click();
        await page.getByText(/对比点已保存/).waitFor();
        const offset = events().length;
        await page.getByRole('button', { name: '发送到对话', exact: true }).click();
        await waitFor('fixture receives ' + expected, () => {
          const sent = events().slice(offset);
          return sent.includes(expected) && sent.includes(p.snapshotId);
        });
        t.diagnostic('sent ' + p.artifact.entry + ' · ' + p.selection.type + ' · ' + expected);
      };
      await open('readme.md');
      await page.locator('.art-markdown h1', { hasText: '原版本' }).click();
      await page.locator('.art-selection').waitFor();
      await send('FAKE_MD');
      const version = await page.getByLabel('产物版本').inputValue();
      writeFileSync(join(cwd, 'readme.md'), '# 新版本');
      await page.getByRole('button', { name: /刷新 · / }).click();
      await page.locator('.art-markdown h1', { hasText: '新版本' }).waitFor();
      await page.getByLabel('产物版本').selectOption(version);
      await page.locator('.art-markdown h1', { hasText: '原版本' }).waitFor();
      assert.equal(readFileSync(join(cwd, 'readme.md'), 'utf8'), '# 新版本');
      await close();
      await open('token.ts');
      await page.locator('.wrp-code-text', { hasText: 'const x' }).waitFor();
      await page.locator('.wrp-code-gutter').click();
      await send('FAKE_CODE');
      await close(version);
      await open('token.diff');
      await page.locator('.udiff-row.is-add .udiff-ln.is-pickable').last().click();
      await send('FAKE_DIFF');
      await close(version);
      await open('report.docx');
      await page.locator('.art-word td', { hasText: '88' }).waitFor();
      await page.locator('.art-word p', { hasText: '你好' }).click();
      await send('FAKE_WORD');
      await page.locator('.art-selection').waitFor();
      await close(version);
      await open('demo.pptx');
      await page.locator('.art-slides', { hasText: '开场' }).waitFor();
      await slidePick(page);
      await send('FAKE_PPT');
      await close(version);
      await open('token.pdf');
      await page.locator('.art-region canvas').waitFor();
      assert.ok(
        await page.locator('.art-region canvas').evaluate(
          (c) =>
            c.width > 100 &&
            c
              .getContext('2d')
              .getImageData(0, 0, c.width, c.height)
              .data.some((v, i) => i % 4 === 0 && v < 100),
        ),
      );
      const box = await page.locator('.art-region canvas').boundingBox();
      await page.mouse.move(box.x + 10, box.y + 10);
      await page.mouse.down();
      await page.mouse.move(box.x + 80, box.y + 50, { steps: 4 });
      await page.mouse.up();
      await send('doc-page-rect');
      assert.equal(await page.evaluate(() => window.latest.packet.screenshot.mime), 'image/png');
      await close(version);
      await open('data.xlsx');
      const cell = (name) => cellAt(page,name);
      await cell('A1').dragTo(cell('C3'));
      await send('FAKE_CELL');
      assert.equal(await page.evaluate(() => window.latest.packet.selection.rangeA1), 'A1:C3');
      assert.match(await page.evaluate(() => window.latest.packet.excerpts[0].content), /销售额/);
      await close(version);
      await open('密码.png');
      const rect = await page.locator('.art-region img').boundingBox();
      await page.mouse.move(rect.x + 10, rect.y + 10);
      await page.mouse.down();
      await page.mouse.move(rect.x + 125, rect.y + 95, { steps: 5 });
      await page.mouse.up();
      await send('image-rect');
      assert.ok(await page.evaluate(() => window.latest.packet.screenshot.width > 100));
      await close(version);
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

spec('08-room-office', 'office picks return to the original room and send only the chosen evidence', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  const cwd = join(ctx.root, 'office');
  mkdirSync(cwd);
  const pdf = await PDFDocument.create();
  pdf.addPage([300, 360]).drawText('Page one', { x: 20, y: 310 });
  const files = {
    'data.xlsx': await book(), 'report.docx': await word('你好'), 'slides.pptx': await slides('开场'), 'page.pdf': await pdf.save(),
  };
  for (const [file, data] of Object.entries(files)) writeFileSync(join(cwd, file), data);
  await initProfile(ctx.userData);
  // Exercise paged previews regardless of whether the machine has an Office converter.
  const cache = join(ctx.userData, 'runtime', 'artifact-cache');
  mkdirSync(cache, { recursive: true });
  for (const file of ['report.docx', 'slides.pptx']) {
    const key = createHash('sha256').update(files[file]).digest('hex');
    writeFileSync(join(cache, key + '.pdf'), files['page.pdf']);
  }
  const cli = join(ctx.root, 'fixture.mjs');
  const source = readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8');
  writeFileSync(cli, source.replace("if (prompt.includes('P0C_DISPATCH')", `
    const { evidence } = JSON.parse(prompt.split('\\n')[1]);
    appendFileSync(join(root, 'sent'), JSON.stringify(evidence) + '\\n');
    send({ method:'item/completed', params:{threadId,turnId:turn.id,item:{id:'answer',type:'agentMessage',text:'收到选区'}} });
    if (prompt.includes('P0C_DISPATCH')`));
  symlinkSync(process.execPath, join(ctx.root, 'node'));
  writeFileSync(join(ctx.root, 'codex'), '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n', { mode: 0o755 });
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
  const app = await launchApp(ctx, { roomShell: true });
  const { page, electronApp } = app;
  page.setDefaultTimeout(12000);
  const dialog = dialogs(app);
  await dialog.nextOpenDialog({ filePaths: [cwd] });
  await page.getByRole('button', { name: '新建项目' }).click();
  await page.locator('.ro-products button', { hasText: 'data.xlsx' }).click();
  await page.locator('#chatArea:enabled').waitFor();
  await page.evaluate(() => {
    window.vibeMeet.artifactView.onState(s => { if ('packet' in s) window.selectionState = s; });
    window.vibeMeet.artifacts.onRoom(({ state }) => { if (state.dock) window.roomBusy = state.dock.busy; });
  });
  const dock = (id) => electronApp.evaluate(async ({ BrowserWindow }, id) => {
    const v = BrowserWindow.getAllWindows()[0].contentView.children.find(v => v.webContents.getURL().endsWith('/room/dock.html'));
    if (!v?.getVisible()) return;
    if (id) await v.webContents.executeJavaScript('document.getElementById(' + JSON.stringify(id) + ').click()');
    return v.webContents.executeJavaScript(`({
      label: document.getElementById("chosenLabel").textContent,
      selected: !document.getElementById("selection").hidden,
      ready: !document.getElementById("area").disabled
    })`);
  }, id);
  const sent = () => existsSync(join(ctx.root, 'sent'))
    ? readFileSync(join(ctx.root, 'sent'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  const selection = () => page.evaluate(() => window.selectionState);
  const cell = name => cellAt(page,name);
  // Hold only the snapshot read. Await the real select result so a stale
  // completion is observed while the next gesture is still down.
  const holdPick = () => electronApp.evaluate(({ BrowserWindow }) => {
    const docs = BrowserWindow.getAllWindows()[0].artifactTestHost.documents;
    const read = docs.bytes.bind(docs), select = docs.select.bind(docs);
    const start = Promise.withResolvers(), release = Promise.withResolvers();
    globalThis.pickGate = { start, release };
    docs.bytes = async (...args) => {
      docs.bytes = read;
      const data = await read(...args);
      start.resolve();
      await release.promise;
      return data;
    };
    docs.select = (...args) => {
      docs.select = select;
      const result = select(...args);
      globalThis.pickGate.done = result.then(r => r.packet.token, e => e.message);
      return result;
    };
  });
  const held = () => electronApp.evaluate(() => globalThis.pickGate.start.promise);
  const releasePick = () => electronApp.evaluate(() => {
    globalThis.pickGate.release.resolve();
    return globalThis.pickGate.done;
  });
  await page.click('#chatArea');
  await page.locator('#cancelSelection').waitFor();
  await holdPick();
  await cell('C3').click();
  await held();
  await cell('A1').hover();
  await page.mouse.down();
  await cell('B2').hover();
  assert.equal(await releasePick(), '选区已变更');
  assert.equal((await selection()).mode, 'area');
  await page.mouse.up();
  await page.locator('#chatSelection').waitFor();
  assert.equal((await selection()).packet.selection.rangeA1, 'A1:B2');

  await page.fill('#question', '重选后发送');
  await holdPick();
  await cell('C3').click();
  await held();
  await page.click('#ask');
  await page.locator('#error', { hasText: '选区尚未就绪' }).waitFor();
  assert.equal(await page.inputValue('#question'), '重选后发送');
  assert.deepEqual(sent(), []);
  const token = await releasePick();
  await waitFor('new selection', async () => (await selection()).packet?.token === token);
  assert.deepEqual(sent(), []);
  await page.click('#ask');
  const retry = await waitFor('retry delivered', () => sent()[0]);
  assert.equal(retry.selection.rangeA1, 'C3:C3');
  await page.locator('#chatSelection').waitFor({ state: 'hidden' });
  await page.waitForFunction(() => window.roomBusy === false);
  assert.equal(sent().length, 1);

  const pageHint = '在页内拖动框选';
  for (const [file, hint, block, excerpt] of [
    ['data.xlsx', '单击单元格或拖选范围', '', '销售额'],
    ['report.docx', '点击一个段落', '.art-word article p', '你好'],
    ['report.docx', pageHint],
    ['slides.pptx', '拖动框选幻灯片对象', '.art-slides', '开场'],
    ['slides.pptx', pageHint],
    ['page.pdf', pageHint],
  ]) {
    if (await page.locator('.room-primary').innerText() !== file) {
      await page.getByRole('button', { name: '新建讨论室' }).click();
      await page.locator('.discussion-products button', { hasText: file }).click();
      await page.locator('.room-primary', { hasText: file }).waitFor();
    }
    if (hint === pageHint && file !== 'page.pdf') await page.getByRole('button', { name: /本机转 PDF 精看/ }).click();
    if (hint === pageHint) await page.locator('.art-region canvas').waitFor();
    for (const floating of [false, true]) {
      const offset = sent().length;
      if (floating) {
        await page.click('#chatToggle');
        await waitFor('dock ready', async () => (await dock())?.ready);
        await dock('area');
      } else await page.click('#chatArea');
      assert.equal(await page.innerText('#cancelSelection'), hint + ' · Esc 取消');
      assert.equal(await page.isVisible('#chat'), false);
      if(hint===pageHint)await page.locator('.textLayer span',{hasText:'Page one'}).waitFor();
      if (block==='.art-slides') await slidePick(page);
      else if (block) await page.locator(block).first().click();
      else if (file === 'data.xlsx') await cell('A1').dragTo(cell('C3'));
      else {
        // The sidebar collapses and PDF.js recreates the scaled text layer.
        await page.waitForTimeout(380);
        const r=await page.locator('.textLayer span',{hasText:'Page one'}).boundingBox();
        await page.mouse.move(r.x-4,r.y-4);
        await page.mouse.down();
        await page.mouse.move(r.x+r.width+4,r.y+r.height+4, { steps: 4 });
        await page.mouse.up();
      }
      await page.locator('#cancelSelection').waitFor({ state: 'hidden' });
      const { packet, mode } = await selection();
      assert.equal(mode, 'operate');
      assert.equal(packet.artifact.entry, file);
      if (floating) {
        assert.equal(await page.isVisible('#chat'), false);
        const restored = await waitFor('restored dock', async () => {
          const d = await dock();
          return d?.selected && d;
        });
        assert.equal(restored.label, '已选 · ' + (packet.label.includes(file)?packet.label:file+' · '+packet.label));
        await dock('openChat');
      }
      await page.locator('#chatSelection').waitFor();
      assert.equal(await page.innerText('#chatLocate'), '已选 · ' + (packet.label.includes(file)?packet.label:file+' · '+packet.label));
      if (!block) {
        await page.click('#chatArea');
        await page.locator('#cancelSelection').waitFor();
        const r = await (hint === pageHint ? page.locator('.art-region canvas') : cell('C3')).boundingBox();
        await page.mouse.move(r.x + 5, r.y + 6);
        await page.mouse.down();
        await page.mouse.move(r.x + 75, r.y + 21, { steps: 4 });
        await page.keyboard.press('Escape');
        await page.mouse.up();
        await page.locator('#chatSelection').waitFor();
        assert.equal((await selection()).packet.token, packet.token);
      }
      assert.equal(sent().length, offset);
      await page.fill('#question', '核对选区');
      await page.press('#question', 'Enter');
      const received = await waitFor('driver evidence', () => sent()[offset]);
      assert.deepEqual(received.selection, packet.selection);
      assert.equal(received.snapshotId, packet.snapshotId);
      if (excerpt) assert.ok(received.excerpts[0].content.includes(excerpt));
      else {
        assert.equal(received.sceneState.converted, file !== 'page.pdf');
        assert.equal(received.selection.page, 1);
        assert.equal(packet.screenshot.mime,'image/png');
        assert.match(received.excerpts[0].content,/Page one/);
      }
      await page.locator('#chatSelection').waitFor({ state: 'hidden' });
      await page.waitForFunction(() => window.roomBusy === false);
      assert.equal((await selection()).packet, null);
      assert.equal(sent().length, offset + 1);
      t.diagnostic([floating ? 'dock' : 'sidebar', hint, received.label].join(' · '));
    }
  }
  await quitApp(app);
  await leakCheck(ctx);
});
