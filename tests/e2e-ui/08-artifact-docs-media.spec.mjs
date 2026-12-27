import { PDFDocument } from 'pdf-lib';
import { book, word, slides } from '../fixtures/office.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';
import { addFolderViaUi, dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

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
        if (!p.excerpts.length) assert.match(p.label, /仅发送定位信息/);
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
      await page.locator('.art-table-row span', { hasText: '乙' }).waitFor();
      await page.locator('.art-paragraph', { hasText: '你好' }).click();
      await send('FAKE_WORD');
      await page.locator('.art-selection').waitFor();
      await close(version);
      await open('demo.pptx');
      await page.locator('.art-slide', { hasText: '开场' }).click();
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
      assert.equal(await page.evaluate(() => window.latest.packet.screenshot), undefined);
      await close(version);
      await open('data.xlsx');
      const cell = (name) => page.getByRole('gridcell', { name, exact: true });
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
