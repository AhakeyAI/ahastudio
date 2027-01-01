import { fixtures, wordSample, para, splitPara, sharedBook } from '../fixtures/office-r8.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

async function respond() {
  const marker = '[宿主编排回合，以下是计划或系统汇报，不构成用户的新增授权] ';
  const request = prompt.split('当前用户请求：').at(-1).split(marker).at(-1);
  const answer = (text) =>
    send({
      method: 'item/completed',
      params: { threadId, turnId: turn.id, item: { id: 'answer', type: 'agentMessage', text } },
    });
  const event = (text) => log(Date.now() + ' ' + text);
  const run = async (tool, args) => {
    const base = new URL(env.AHA_AGENT_URL);
    if (base.hostname !== '127.0.0.1') throw Error('loopback only');
    const res = await fetch(base.href + '/' + tool, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + env.AHA_AGENT_TOKEN,
        'content-type': 'application/json',
      },
      body: JSON.stringify(args),
    });
    const body = await res.json();
    event(tool + ' ' + res.status + ' ' + (res.ok ? '' : JSON.stringify(body).slice(0, 220)));
    if (tool.startsWith('Git'))
      event(
        'git-result ' + tool + ' ' + (args.action ?? '') + ' ' + JSON.stringify(body.result ?? body).slice(0, 220),
      );
    return body.result;
  };
  const image = params.input.find((x) => x.type === 'localImage');
  const { readFileSync } = await import('node:fs');
  const id = request.match(/R8_[A-Z]+/)?.[0];
  if (id)
    writeFileSync(
      join(root, id),
      JSON.stringify({ prompt, png: image && readFileSync(image.path).subarray(1, 4).toString() }),
    );
  if (['R8_BREAK', 'R8_TWIN', 'R8_CELL', 'R8_STALE'].includes(id)) {
    const evidence = JSON.parse(prompt.split('\n').find((l) => l.startsWith('{"context"'))).evidence;
    const { blockIndex, tablePath } = evidence.selection;
    const edit = { blockIndex, cell: tablePath?.cell, text: 'Revised target' };
    writeFileSync(join(root, id + '.png'), readFileSync(image.path));
    if (id === 'R8_STALE') {
      const { existsSync } = await import('node:fs');
      const deadline = Date.now() + 8000;
      while (!existsSync(join(root, 'changed'))) {
        if (Date.now() > deadline) throw Error('test did not replace Word source');
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    const result = await run('OfficeEdit', { path: evidence.artifact.entry, edits: [edit] });
    writeFileSync(join(root, id + '.json'), JSON.stringify({ evidence, edit, result }));
  }
  if (id?.startsWith('R8_DATE')) {
    const evidence = JSON.parse(prompt.split('\n').find((l) => l.startsWith('{"context"'))).evidence;
    const result = await run('OfficeEdit', {
      path: evidence.artifact.entry,
      edits: [{ sheet: 'Summary', cell: 'D8', value: 77 }],
    });
    writeFileSync(join(root, id + '.json'), JSON.stringify({ evidence, result }));
  }
  if (id === 'R8_LINK') {
    const result = await run('OfficeEdit', { path: 'links.docx', edits: [{ blockIndex: 0, text: 'After' }] });
    writeFileSync(join(root, id + '.json'), JSON.stringify(result));
  }
  if (id === 'R8_HIDDEN') {
    for (const path of ['draft.docx', 'active.docx'])
      await run('OfficeEdit', { path, edits: [{ blockIndex: 0, text: 'AI ' + path }] });
  }
  if (id === 'R8_EDIT') {
    const ctx = await run('_context', {});
    event('offer ' + ctx.tools.includes('OfficeEdit'));
    const results = [];
    for (const input of [
      { path: 'draft.docx', edits: [{ blockIndex: 0, text: 'RevisedWord', color: '112244', bold: true }] },
      { path: 'deck.pptx', edits: [{ page: 2, shapeId: '7', text: 'RevisedSlide', color: 'FEA311' }] },
      {
        path: 'ledger.xlsx',
        edits: [
          { sheet: 'Data', cell: 'A1', value: 99 },
          { sheet: 'Data', cell: 'B2', formula: '=SUM(A1:A2)' },
        ],
      },
    ])
      results.push(await run('OfficeEdit', input));
    writeFileSync(join(root, 'changes'), JSON.stringify(results));
  }
  answer('完成 ' + id);
}
function setup(ctx) {
  const cli = join(ctx.root, 'fixture.mjs');
  const code = readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8').replace(
    "if (prompt.includes('P0C_DISPATCH')",
    'await (' + respond.toString() + ")(); if (prompt.includes('P0C_DISPATCH')",
  );
  writeFileSync(cli, code);
  symlinkSync(process.execPath, join(ctx.root, 'node'));
  for (const name of ['codex', 'opencode'])
    writeFileSync(join(ctx.root, name), '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n', {
      mode: 0o755,
    });
  const driver = join(ctx.root, 'driver.mjs');
  writeFileSync(driver, readFileSync(new URL('./support/office-driver.mjs', import.meta.url)));
  for (const name of ['pi', 'claude'])
    writeFileSync(
      join(ctx.root, name),
      '#!/bin/sh\nexec "' + process.execPath + '" "' + driver + '" ' + name + ' "$@"\n',
      { mode: 0o755 },
    );
  ctx.env.PATH = ctx.root + ':' + ctx.env.PATH;
  ctx.env.AHA_E2E_FIXTURE_ONLY = '1';
}
async function exercise(t, ctx, scenario, { prepare, primary = 'index.html' } = {}) {
  if (process.platform === 'win32') return t.skip('POSIX CLI');
  const cwd = join(ctx.root, 'project');
  mkdirSync(cwd);
  setup(ctx);
  await fixtures(cwd);
  await prepare?.(cwd);
  writeFileSync(join(ctx.root, 'soffice'), '#!/bin/sh\n/bin/cp "' + join(cwd, 'read.pdf') + '" source.pdf\n', {
    mode: 0o755,
  });
  await initProfile(ctx.userData);
  const app = await launchApp(ctx, { roomShell: true });
  const { page, electronApp } = app,
    native = dialogs(app);
  page.setDefaultTimeout(6500);
  page.on('pageerror', (e) => t.diagnostic('pageerror ' + String(e).slice(0, 200)));
  page.on('console', (m) => {
    if (m.type() === 'error') t.diagnostic(m.text().slice(0, 250));
  });
  const events = () =>
    existsSync(join(ctx.root, 'events')) ? readFileSync(join(ctx.root, 'events'), 'utf8') : '';
  const until = (text, fn) => waitFor(text, fn, { timeoutMs: 16000 });
  const shot = async (name) => {
    const dir = process.env.AHA_ROOM_SHOTS;
    if (dir) {
      mkdirSync(dir, { recursive: true });
      await page.screenshot({ path: join(dir, '20-' + name + '.png') });
    }
  };
  const info = page.locator('#info');
  const openFiles = async () => {
    if (!(await info.isVisible())) await page.click('#infoToggle');
    const slot = info.locator('.room-slots').getByRole('button', { name: '文件', exact: true });
    await slot.click();
    assert.equal(await slot.getAttribute('aria-pressed'), 'true');
    assert.equal(await info.locator('.room-secondary').count(), 0);
  };
  const ask = async (text) => {
    if (!(await page.locator('#question').isVisible())) await page.click('#chatToggle');
    // R9 can render the composer while the selected driver is still being probed.
    await page.waitForFunction(() => {
      const room = window.roomRuntime;
      return room?.drivers.some(d => d.id === room.provider && d.installed);
    });
    await page.fill('#question', text);
    await page.press('#question', 'Enter');
  };
  const view = () =>
    electronApp.evaluate(async ({ BrowserWindow }) => {
      const layers = BrowserWindow.getAllWindows()[0].contentView.children;
      const v = layers.find((v) => v.webContents.getURL().startsWith('http://127.0.0.1:'));
      return (
        v && {
          id: v.webContents.id,
          visible: v.getVisible(),
          text: await v.webContents.executeJavaScript('document.body.innerText'),
          dock: layers.find((l) => l.webContents.getURL().includes('dock.html'))?.getVisible(),
        }
      );
    });
  const text = async (value) => until(value, async () => (await view())?.text.includes(value));
  const project = async () => {
    await page.evaluate(() => {
      window.vibeMeet.artifacts.onRoom(({ instanceId, state }) => {
        if (state.model)
          window.roomRuntime = {
            instanceId,
            busy: state.dock?.busy,
            versionBusy: state.dock?.versionBusy,
            enabled: state.coordination?.enabled,
            readOnly: state.readOnly,
            provider: state.model.provider,
            drivers: state.model.drivers,
          };
      });
      const key = 'aha.launcher.prefs';
      localStorage.setItem(key, JSON.stringify({ defaultOrchestratorCli: 'codex' }));
      window.dispatchEvent(new StorageEvent('storage', { key }));
    });
    await native.nextOpenDialog({ filePaths: [cwd] });
    await page.getByRole('button', { name: '新建项目' }).click();
    await page.locator('.ro-products button', { hasText: primary }).click();
    await page.locator('#chat #empty').waitFor();
    await electronApp.evaluate(({ BrowserWindow }) => {
      const host = BrowserWindow.getAllWindows()[0].artifactTestHost;
      host.captures = [];
      const snapshots = host.workspaceBinding.snapshots,
        capture = snapshots.capture.bind(snapshots);
      snapshots.capture = async (...args) => {
        const r = await capture(...args);
        // Compete for the same directory from the snapshot restore path during a live turn.
        const lock = await snapshots.externalLock(args[0], async () => 'free').catch((e) => e.code);
        host.captures.push([Date.now(), args[1]?.trigger, args[1]?.agentId, r.snapshot.snapshotId, lock]);
        return r;
      };
    });
  };
  const captures = () =>
    electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].artifactTestHost.captures);
  try {
    const png = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 640;
      c.height = 360;
      const g = c.getContext('2d');
      g.fillStyle = '#123456';
      g.fillRect(0, 0, 640, 360);
      g.fillStyle = '#fff';
      g.font = '24px sans-serif';
      g.fillText('Local selection', 20, 60);
      return c.toDataURL().split(',')[1];
    });
    writeFileSync(join(cwd, 'pixel.png'), Buffer.from(png, 'base64'));
    await project();
    const main = await view();
    await openFiles();
    await info.locator('.wrp-tree').waitFor();
    const stage = page.locator('.room-surface:not([hidden]) .art-stage');
    const file = async (name) => {
      await openFiles();
      const row = info.locator('.wrp-tree-row[title="' + name + '"]');
      await row.click();
      await until('打开 ' + name, async () =>
        stage
          .count()
          .then(
            async (n) =>
              n &&
              (await stage.evaluate(
                (el) =>
                  el.closest('.room-surface').hidden === false &&
                  document.querySelector('.room-primary').dataset.active === 'false',
              )) &&
              (await electronApp.evaluate(
                ({ BrowserWindow }, id) => BrowserWindow.getAllWindows()[0].artifactTestHost.descriptor(id).entry,
                await stage.getAttribute('data-instance'),
              )) === name,
          ),
      );
    };
    const packet = async () =>
      electronApp.evaluate(
        ({ BrowserWindow }, id) =>
          BrowserWindow.getAllWindows()[0].artifactTestHost.evidenceService.getActivePacket(id),
        await stage.getAttribute('data-instance'),
      );
    const drag = async (loc, x = 0.02, y = 0.03, x2 = 0.7, y2 = 0.37) => {
      const b = await loc.boundingBox();
      t.diagnostic(
        'drag ' +
          JSON.stringify(b) +
          ' ' +
          (await page.evaluate(
            ([x, y]) => document.elementFromPoint(x, y)?.className,
            [b.x + x * b.width, b.y + y * b.height],
          )),
      );
      await page.mouse.move(b.x + x * b.width, b.y + y * b.height);
      await page.mouse.down();
      await page.mouse.move(b.x + x2 * b.width, b.y + y2 * b.height, { steps: 8 });
      await page.mouse.up();
    };
    const action = async (op, value) =>
      page.evaluate(
        ([op, value]) =>
          window.vibeMeet.artifacts.roomAction({ instanceId: window.roomRuntime.instanceId, op, value }),
        [op, value],
      );
    const send = async (id) => {
      await ask(id);
      await until('模型输入 ' + id, () => existsSync(join(ctx.root, id)));
      await until('回合结束', () => page.evaluate(() => window.roomRuntime.busy === false));
      return JSON.parse(readFileSync(join(ctx.root, id)));
    };
    await scenario({
      stage,
      file,
      packet,
      drag,
      action,
      main,
      send,
      cwd,
      page,
      native,
      ask,
      view,
      text,
      until,
      events,
      shot,
      info,
      project,
      captures,
      electronApp,
    });
    t.diagnostic('Snapshots ' + JSON.stringify(await captures()));
  } catch (e) {
    t.diagnostic(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(-1200),
    );
    t.diagnostic(events().slice(-700));
    await shot('failure').catch(() => {});
    throw e;
  } finally {
    t.diagnostic(
      events()
        .split('\n')
        .filter((s) => /^\d+ \d+ /.test(s))
        .join('\n'),
    );
  }
  await quitApp(app);
  await leakCheck(ctx);
}
spec('20-room-page', 'R8 reference tabs, paged and semantic Office selections, real localImage input', (t, ctx) =>
  exercise(
    t,
    ctx,
    async ({ page, stage, file, packet, drag, action, until, shot, main, view, send, events, cwd, captures }) => {
      await file('read.pdf');
      assert.equal((await view()).visible, false);
      await page.locator('.room-primary button').click();
      await until('主视图保留', async () => (await view())?.visible);
      assert.equal((await view()).id, main.id);
      await file('read.pdf');
      assert.equal(await page.locator('#tabs').getByText('read.pdf', { exact: true }).count(), 1);
      await stage.locator('.pdf-scroll .textLayer span').first().waitFor();
      await page.keyboard.press('Meta+f');
      assert.equal(
        await stage.locator('input[type=search]').evaluate((el) => el === document.activeElement),
        true,
      );
      await stage.locator('input[type=search]').fill('Section2');
      await stage.locator('.pdf-scroll[data-art-page="2"]').waitFor();
      await stage.getByText('缩略图', { exact: true }).click();
      await stage.getByText('适应窗口', { exact: true }).click();
      await stage.getByText('＋', { exact: true }).click();
      await stage.getByText('适应窗口', { exact: true }).click();
      await stage.locator('.pdf-scroll .textLayer span', { hasText: 'Section2' }).waitFor();
      await shot('pdf');
      await page.waitForTimeout(350);
      await drag(stage.locator('.pdf-scroll [data-page="2"] .art-region'));
      await until('PDF语义和裁片', async () => (await packet())?.screenshot?.dataUrl);
      assert.match((await packet()).excerpts[0].content, /Section2/);
      assert.match(await page.locator('#chatSelection').innerText(), /read.pdf/);
      assert.equal((await send('R8_PDF')).png, 'PNG');
      await file('draft.docx');
      await stage.getByText('R8Word').click();
      await until('Word语义和裁片', async () => (await packet())?.screenshot?.dataUrl);
      assert.equal((await packet()).selection.blockIndex, 0);
      await stage.getByText('88', { exact: true }).click();
      await until('表格单元格', async () => (await packet())?.selection.tablePath?.cell === 1);
      assert.equal((await packet()).excerpts[0].content, '88');
      await shot('word');
      const word = await send('R8_WORD');
      assert.equal(word.png, 'PNG');
      assert.match(word.prompt, /tablePath/);
      await file('deck.pptx');
      await stage.locator('nav button').nth(1).click();
      await stage.locator('.art-slides[data-art-page="2"]').waitFor();
      await drag(stage.locator('.art-region'));
      await until('PPT语义和裁片', async () => (await packet())?.screenshot?.dataUrl);
      assert.equal((await packet()).selection.objects[0].shapeId, '7');
      assert.match((await packet()).excerpts[0].content, /R8Slide2/);
      await shot('ppt');
      assert.equal((await send('R8_SLIDE')).png, 'PNG');
      await stage.locator('[data-convert=false]').click();
      await stage.locator('.pdf-scroll .textLayer span').first().waitFor();
      await stage.getByText('下一页', { exact: true }).click();
      await stage.locator('.pdf-scroll[data-art-page="2"]').waitFor();
      await page.locator('#chat').getByText('定位', { exact: true }).last().click();
      await stage.locator('[data-convert=false]').waitFor();
      await until('回到原生幻灯片', async () => (await packet())?.selection.objects?.[0].shapeId === '7');
      await action('clear');
      await stage.locator('[data-convert=false]').click();
      await stage.locator('.pdf-scroll[data-art-page="2"]').waitFor();
      await stage.locator('.pdf-scroll [data-page="2"] .textLayer span').first().waitFor();
      await page.waitForTimeout(350);
      await drag(stage.locator('.pdf-scroll [data-page="2"] .art-region'));
      await page.waitForTimeout(400);
      t.diagnostic(
        'paged ' + JSON.stringify((await packet())?.selection) + ' ' + JSON.stringify((await packet())?.excerpts),
      );
      await until(
        '精看文字和图片',
        async () => (await packet())?.screenshot && (await packet()).excerpts[0]?.content.includes('Section2'),
      );
      assert.equal((await send('R8_PAGED')).png, 'PNG');
      await stage.locator('[data-convert=true]').click();
      await page.locator('#chat').getByText('定位', { exact: true }).last().click();
      await stage.locator('[data-convert=true]').waitFor();
      await until('回到精看页', async () => (await packet())?.sceneState.converted);
      const initial = readFileSync(join(cwd, 'draft.docx'));
      await send('R8_EDIT');
      assert.match(events(), /offer true/);
      const results = JSON.parse(readFileSync(join(ctx.root, 'changes')));
      t.diagnostic(JSON.stringify(results));
      assert.equal(results.filter(Boolean).length, 3);
      await stage.locator('.pdf-scroll[data-art-page="2"]').waitFor();
      await stage.locator('[data-convert=true]').click();
      await stage.locator('.art-slides').getByText('RevisedSlide').waitFor();
      await page.locator('.room-primary button').click();
      await until('返回主产物', async () => (await view())?.visible);
      assert.equal((await view()).text, 'R8Primary');
      await file('draft.docx');
      await stage.getByText('RevisedWord').waitFor();
      const rollback = await page.evaluate((args) => window.vibeMeet.snapshots.restore(args), {
        cwd,
        snapshotId: results[0].before,
        paths: ['draft.docx'],
        backupCurrentFirst: true,
      });
      assert.ok(rollback.ok, rollback.error);
      assert.deepEqual(readFileSync(join(cwd, 'draft.docx')), initial);
      await stage.getByText('R8Word').waitFor();
    },
  ),
);
spec('20-room-sheet', 'R8 Univer, ranges, formulas and CSV', (t, ctx) =>
  exercise(t, ctx, async ({ page, stage, file, packet, drag, action, until, shot, send }) => {
    await file('ledger.xlsx');
    await stage.locator('.art-univer canvas:visible').first().waitFor();
    const formula = stage.getByLabel('公式栏');
    await until('日期', async () => (await formula.inputValue()) === '1/1/24');
    await shot('sheet');
    const el = stage.locator('.art-univer'),
      b = await el.boundingBox();
    await page.mouse.click(b.x + 235, b.y + 36);
    await until('公式栏', async () => (await formula.inputValue()) === '=1+2');
    await drag(el, 60 / b.width, 36 / b.height, 390 / b.width, 218 / b.height);
    // The previous single-cell pick also contains B1. Wait for the drag receipt.
    await until('表格区域', async () => {
      const selection = (await packet())?.selection;
      return selection?.rangeA1 === 'A1:D8' && selection.formulas?.B1 === '=1+2';
    });
    t.diagnostic(JSON.stringify((await packet()).selection));
    assert.equal((await packet()).selection.rangeA1, 'A1:D8');
    assert.match((await send('R8_SHEET')).prompt, /1\+2/);
    await stage.getByText('Data', { exact: true }).click();
    await until('多 Sheet', async () => (await formula.inputValue()) === 'R8Data');
    await file('grid.csv');
    await stage.locator('.art-univer canvas:visible').first().waitFor();
    await until('CSV', async () => (await formula.inputValue()) === '名称');
  }),
);
spec(
  '20-room-text',
  'R8 local Markdown images, suffixes, disk save, audio, fallback, image turn and new room',
  (t, ctx) =>
    exercise(t, ctx, async ({ page, stage, file, packet, drag, action, until, shot, cwd, send, native }) => {
      const video = await page.evaluate(async () => {
        const c = document.createElement('canvas');
        c.width = 320;
        c.height = 180;
        const ctx = c.getContext('2d'),
          stream = c.captureStream(10);
        const recorder = new MediaRecorder(stream, { mimeType: 'video/webm;codecs=vp8' });
        const chunks = [];
        recorder.ondataavailable = (e) => chunks.push(e.data);
        const finished = new Promise((resolve) => (recorder.onstop = resolve));
        recorder.start();
        for (let n = 0; n < 10; n++) {
          ctx.fillStyle = n % 2 ? '#123456' : '#654321';
          ctx.fillRect(0, 0, 320, 180);
          await new Promise((resolve) => setTimeout(resolve, 90));
        }
        recorder.stop();
        await finished;
        stream.getTracks().forEach((track) => track.stop());
        return [...new Uint8Array(await new Blob(chunks).arrayBuffer())];
      });
      writeFileSync(join(cwd, 'clip.webm'), Buffer.from(video));
      await file('notes.md');
      await stage.locator('.art-markdown img[src^="data:image/"]').waitFor();
      assert.equal(await stage.locator('.art-markdown img').count(), 1);
      assert.equal(await stage.locator('.art-markdown b').count(), 0);
      await stage.getByText('目录大纲', { exact: true }).click();
      await stage.locator('.art-outline button').click();
      await stage.locator('input[type=search]').fill('R8Notes');
      await stage.locator('.art-markdown .art-found').first().waitFor();
      await page.getByLabel('关闭 notes.md', { exact: true }).click();
      await page.locator('.room-primary[data-active=true]').waitFor();
      for (const name of ['test.ini', 'test.env', 'app.log']) {
        await file(name);
        await page.keyboard.press('Meta+f');
        const search = stage.locator('input[type=search]');
        await search.fill('R8');
        await stage.getByText('自动折行', { exact: true }).click();
        await stage.locator('[data-line="0"]').first().waitFor();
      }
      await shot('log');
      await page.waitForTimeout(1050);
      writeFileSync(join(cwd, 'app.log'), 'ExternalSave');
      await stage.getByText('ExternalSave').first().waitFor();
      await file('silence.wav');
      await stage.locator('audio').evaluate(async (el) => {
        el.muted = true;
        await el.play();
      });
      await until('音频播放', async () => await stage.locator('audio').evaluate((el) => el.currentTime > 0));
      await file('clip.webm');
      await stage.locator('video').evaluate(async (el) => {
        el.muted = true;
        await el.play();
      });
      await until(
        '视频播放',
        async () => await stage.locator('video').evaluate((el) => el.currentTime > 0 && el.videoWidth === 320),
      );
      await file('other.tsv');
      await stage.getByText('用系统默认应用打开', { exact: true }).click();
      await stage.locator('[title*="Finder"]').click();
      for (const kind of ['openPath', 'showItemInFolder'])
        await until(kind, async () =>
          (await native.calls()).some((c) => c.kind === kind && c.path.endsWith('/other.tsv')),
        );
      await file('pixel.png');
      await stage.getByText('1:1', { exact: true }).click();
      await stage.getByText('＋', { exact: true }).click();
      await stage.getByText('拖拽平移', { exact: true }).click();
      await drag(stage.locator('.art-region'), 0.6, 0.4, 0.2, 0.3);
      assert.ok(await stage.locator('.art-scroll').evaluate((el) => el.scrollLeft > 0));
      await stage.getByText('恢复框选', { exact: true }).click();
      await stage.getByText('适应窗口', { exact: true }).click();
      await until('适应图片', async () => (await stage.locator('.art-region').boundingBox()).width <= 640);
      await drag(stage.locator('.art-region'));
      await until('图片裁片', async () => (await packet())?.screenshot?.dataUrl);
      const sent = await send('R8_IMAGE');
      assert.equal(sent.png, 'PNG');
      assert.match(sent.prompt, /pixel.png/);
      await page.locator('[title="以此文件新开讨论室"]').click();
      await page.locator('.room-primary').getByText('pixel.png', { exact: true }).waitFor();
      assert.equal(await page.locator('#tabs').getByText('app.log').count(), 0);
      await shot('new-room');
      await page.locator('.roomItem', { hasText: '项目讨论室' }).click();
      await page.locator('.room-primary').getByText('index.html', { exact: true }).waitFor();
      await page.locator('#tabs').getByText('app.log', { exact: true }).waitFor();
      await file('pixel.png');
      await page.locator('[title="以此文件新开讨论室"]').click();
      await page.getByRole('button', { name: '另开一室' }).waitFor();
      await page.getByRole('button', { name: '取消', exact: true }).last().click();
    }),
);
for (const cliId of ['claude', 'pi']) {
  spec('20-room-' + cliId, 'R8 driver OfficeEdit ' + cliId, (t, ctx) =>
    exercise(t, ctx, async ({ stage, file, action, until, ask, events, cwd, page, drag, packet }) => {
      await file('deck.pptx');
      await stage.locator('nav button').nth(1).click();
      await page.waitForFunction(id => window.roomRuntime?.drivers.some(d => d.id === id && d.installed), cliId);
      const selected = await action('model', { member: 'main', modelConfig: { mode: 'custom', cliId } });
      assert.ok(selected.ok, selected.error);
      await until('切换引擎', () => page.evaluate((id) => window.roomRuntime.provider === id, cliId));
      await drag(stage.locator('.art-region'));
      await until('选区', async () => (await packet())?.selection.objects?.[0].shapeId === '7');
      await ask('R8_DRIVER');
      const result = join(ctx.root, cliId + '-changes');
      await until('改稿', () => existsSync(result));
      const changes = JSON.parse(readFileSync(result));
      t.diagnostic(JSON.stringify(changes));
      assert.equal(changes.filter((c) => c.before && c.after && c.before !== c.after).length, 3);
      assert.ok(events().includes(cliId + ' offer true'));
      assert.equal(events().split(cliId + ' permission allow').length, 4);
      await stage
        .locator('.art-slides[data-art-page="2"]')
        .getByText(cliId + 'Slide')
        .waitFor();
      // The local edit can be visible before the room releases the reference-switch guard.
      await until('改稿回合与刷新完成', () => page.evaluate(() =>
        window.roomRuntime.busy === false && !window.roomRuntime.versionBusy));
      await file('draft.docx');
      await stage.getByText(cliId + 'Word').waitFor();
    }),
  );
}

const wordCases = [
  ['BREAK', para('Target paragraph') + para('Other paragraph'), 'Target paragraph', 0, 1],
  ['TWIN', para('Twin') + para('Twin') + para('Other paragraph'), 'Twin', 1, 2],
  [
    'CELL',
    '<w:tbl><w:tr><w:tc>' +
      para('Twin') +
      '</w:tc><w:tc>' +
      para('Twin') +
      '</w:tc></w:tr></w:tbl>' +
      para('Other paragraph'),
    'Twin',
    1,
    1,
    1,
  ],
];
for (const [key, body, title, nth, index, cell] of wordCases) {
  spec('20-word-' + key, 'R8 B1 source and edit ' + key, (t, ctx) =>
    exercise(
      t,
      ctx,
      async ({ file, stage, page, send, packet, until, cwd, shot }) => {
        const { parseDocx } = await import('../../dist-electron/artifacts/office/docx-parser.js');
        const id = 'R8_' + key;
        const path = join(cwd, 'break.docx');
        const original = readFileSync(path);
        const before = (await parseDocx(original)).paragraphs;
        await file('break.docx');
        await stage.getByText(title, { exact: true }).nth(nth).click();
        await until('Word PNG', async () => !!(await packet())?.screenshot);
        const selected = stage.locator('.art-word article [data-selected=true]');
        await selected.first().waitFor();
        const highlight = await selected.evaluateAll((nodes) =>
          nodes.map((el) => [el.textContent, el.dataset.block, el.dataset.cell]),
        );
        await shot(key);
        const input = await send(id);
        const { evidence, edit, result } = JSON.parse(readFileSync(join(ctx.root, id + '.json')));
        const after = (await parseDocx(readFileSync(path))).paragraphs;
        const trace = { before, highlight, evidence, edit, result, after };
        t.diagnostic(JSON.stringify(trace));
        const dir = process.env.AHA_ROOM_SHOTS;
        if (dir) {
          writeFileSync(join(dir, key + '.json'), JSON.stringify(trace, null, 2));
          writeFileSync(join(dir, key + '.png'), readFileSync(join(ctx.root, id + '.png')));
        }
        assert.equal(input.png, 'PNG');
        assert.equal(evidence.selection.blockIndex, index);
        assert.equal(evidence.selection.tablePath?.cell, cell);
        assert.equal(evidence.excerpts[0].content, title);
        assert.deepEqual(highlight, [[title, String(index), cell === undefined ? undefined : String(cell)]]);
        assert.ok(result.before && result.after && result.before !== result.after);
        const expected = [...before];
        expected[index] = cell === undefined ? 'Revised target' : 'Twin\tRevised target';
        assert.deepEqual(after, expected);
        await stage.getByText('Revised target', { exact: true }).waitFor();
        await page.locator('#chat').getByText('定位', { exact: true }).last().click();
        await until(
          '历史原段',
          async () => (await selected.count()) === 1 && (await selected.first().innerText()) === title,
        );
        assert.equal(await selected.getAttribute('data-block'), String(index));
        if (cell !== undefined) assert.equal(await selected.getAttribute('data-cell'), String(cell));
        await shot(key + '-history');
        const rollback = await page.evaluate((args) => window.vibeMeet.snapshots.restore(args), {
          cwd,
          snapshotId: result.before,
          paths: ['break.docx'],
          backupCurrentFirst: true,
        });
        assert.ok(rollback.ok, rollback.error);
        assert.deepEqual(readFileSync(path), original);
      },
      { prepare: async (cwd) => writeFileSync(join(cwd, 'break.docx'), await wordSample(splitPara + body)) },
    ),
  );
}

spec('20-word-stale', 'R8 B1 reject stale source after delivery', (t, ctx) =>
  exercise(t, ctx, async ({ stage, file, packet, send, until, cwd, events }) => {
    await file('draft.docx');
    await stage.getByText('R8Word', { exact: true }).click();
    await until('来源', async () => !!(await packet())?.selection.wordSource);
    const done = send('R8_STALE');
    await until('驱动收到原文', () => existsSync(join(ctx.root, 'R8_STALE.png')));
    const replacement = await wordSample(para('New paragraph') + para('R8Word'));
    writeFileSync(join(cwd, 'draft.docx'), replacement);
    writeFileSync(join(ctx.root, 'changed'), '');
    await done;
    assert.match(events(), /原文已变化.*重新圈选/);
    assert.deepEqual(readFileSync(join(cwd, 'draft.docx')), replacement);
  }),
);

spec('20-word-edges', 'R8 B2 paper edges in narrow windows', (t, ctx) =>
  exercise(
    t,
    ctx,
    async ({ file, page, stage, electronApp, packet, until, action, shot }) => {
      for (const name of ['landscape', 'portrait']) {
        await file(name + '.docx');
        const word = stage.locator('.art-word');
        await word.getByText('Lead', { exact: true }).waitFor();
        for (const [zoom, hide] of [
          [1, false],
          [1.15, true],
          [1.15, false],
          [1, false],
        ]) {
          if ((await page.locator('#info').isVisible()) === hide) await page.click('#infoToggle');
          await electronApp.evaluate(
            ({ BrowserWindow }, z) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(z),
            zoom,
          );
          await page.waitForTimeout(350);
          for (const right of [false, true]) {
            const x = await word.evaluate((el, right) => {
              el.scrollLeft = right ? el.scrollWidth : 0;
              const spans = el.shadowRoot.querySelectorAll('article p span');
              const text = spans[right ? spans.length - 1 : 0];
              const { left } = el.getBoundingClientRect(),
                box = text.getBoundingClientRect();
              return {
                text: text.textContent,
                left: box.left - left,
                right: box.right - left,
                width: el.clientWidth,
                offset: el.scrollLeft,
              };
            }, right);
            t.diagnostic(JSON.stringify({ name, zoom, hide, x }));
            assert.ok(x.left >= 0 && x.right <= x.width + 1);
            await word.getByText(x.text, { exact: true }).click();
            await until(
              '边缘可选',
              async () => (await packet())?.excerpts[0]?.content === x.text && (await packet())?.screenshot,
            );
            if (zoom === 1 && !hide) await shot(name + (right ? '-end' : '-start'));
            await action('clear');
          }
        }
      }
    },
    {
      prepare: async (cwd) => {
        for (const name of ['landscape', 'portrait'])
          writeFileSync(
            join(cwd, name + '.docx'),
            await wordSample(para('Lead') + para('End', true), name === 'landscape'),
          );
      },
    },
  ),
);

spec('20-preserve', 'R8 B3 both Word positions on external and OfficeEdit refresh', (t, ctx) =>
  exercise(
    t,
    ctx,
    async ({ file, page, stage, until, cwd, send, shot, events }) => {
      const word = page.locator('.art-word');
      const main = word.first();
      const state = (el) =>
        el.evaluate((n) => ({
          top: n.scrollTop,
          width: n.clientWidth,
          first: n.shadowRoot.querySelector('article p').textContent,
        }));
      const change = async (file, text) => {
        const { editOffice } = await import('../../dist-electron/artifacts/office/office-edit.js');
        const path = join(cwd, file),
          bytes = await editOffice(readFileSync(path), { path: file, edits: [{ blockIndex: 0, text }] });
        const temp = join(cwd, '~$new');
        writeFileSync(temp, bytes);
        (await import('node:fs')).renameSync(temp, path);
      };
      await stage.getByText('Primary', { exact: true }).waitFor();
      await main.evaluate((el) => (el.scrollTop = 480));
      await page.waitForTimeout(300);
      t.diagnostic(JSON.stringify(await state(main)));
      await change('draft.docx', 'Visible');
      await stage.getByText('Visible', { exact: true }).waitFor();
      assert.equal((await state(main)).top, 480);
      await file('app.log');
      await stage.locator('[data-line]').first().waitFor();
      await change('draft.docx', 'Hidden');
      writeFileSync(join(cwd, 'app.log'), 'Active reference save');
      await stage.locator('[data-line]', { hasText: 'Active reference save' }).first().waitFor();
      await until('隐藏更新', async () => (await state(main)).first === 'Hidden');
      await page.waitForTimeout(2100);
      assert.equal((await state(main)).width, 0);
      const resume = async (label) => {
        await page.locator('.room-primary button').click();
        await stage.getByText(label, { exact: true }).waitFor();
        await page.waitForTimeout(300);
        const resumed = await state(main);
        t.diagnostic(JSON.stringify({ resumed }));
        assert.equal(resumed.top, 480);
      };
      await resume('Hidden');
      await file('active.docx');
      const ref = stage.locator('.art-word');
      await ref.getByText('Reference', { exact: true }).waitFor();
      await ref.evaluate((el) => (el.scrollTop = 242));
      await page.waitForTimeout(300);
      await change('active.docx', 'Visible ref');
      await ref.getByText('Visible ref', { exact: true }).waitFor();
      assert.equal((await state(ref)).top, 242);
      await send('R8_HIDDEN');
      await ref.getByText('AI active.docx', { exact: true }).waitFor();
      await until('隐藏主产物写后刷新', async () => (await state(main)).first === 'AI draft.docx');
      t.diagnostic(JSON.stringify({ primary: await state(main), reference: await state(ref) }));
      assert.equal((events().match(/OfficeEdit 200/g) ?? []).length, 2);
      assert.equal((await state(ref)).top, 242);
      await shot('reference-AI');
      await resume('AI draft.docx');
      await main.evaluate((el) => (el.scrollTop = 170));
      await page.waitForTimeout(450);
      assert.equal((await state(main)).top, 170);
      await shot('primary-AI');
    },
    {
      primary: 'draft.docx',
      prepare: async (cwd) => {
        const content = Array.from({ length: 90 }, (_, i) => para('Body ' + i)).join('');
        for (const [file, title] of [
          ['draft.docx', 'Primary'],
          ['active.docx', 'Reference'],
        ])
          writeFileSync(join(cwd, file), await wordSample(para(title) + content));
      },
    },
  ),
);

spec('20-pdf-pan', 'R8 B3 PDF pan and zoom after disk save', (t, ctx) =>
  exercise(t, ctx, async ({ file, stage, page, cwd, shot }) => {
    await file('read.pdf');
    const scroll = stage.locator('.pdf-scroll');
    await scroll.locator('.textLayer span').first().waitFor();
    for (let n = 0; n < 4; n++) await stage.getByText('＋', { exact: true }).click();
    await stage.getByText('下一页', { exact: true }).click();
    await page.waitForTimeout(650);
    await scroll.evaluate((el) => {
      el.scrollLeft = 200;
      el.scrollTop += 145;
    });
    const state = () =>
      scroll.evaluate((el) => ({
        left: el.scrollLeft,
        top: el.scrollTop,
        page: el.dataset.artPage,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
    await page.waitForTimeout(300);
    const before = await state();
    assert.equal(before.page, '2');
    assert.equal(before.left, 200);
    await shot('pdf-pan-before');
    const { PDFDocument } = await import('pdf-lib');
    const pdf = await PDFDocument.create();
    for (let i = 1; i <= 3; i++) pdf.addPage([500, 600]).drawText('RevisedPDF' + i, { x: 165, y: 410, size: 24 });
    writeFileSync(join(cwd, 'read.pdf'), await pdf.save());
    await scroll.locator('.textLayer span', { hasText: 'RevisedPDF2' }).waitFor();
    await page.waitForTimeout(900);
    const after = await state();
    t.diagnostic(JSON.stringify({ before, after }));
    await shot('pdf-pan-after');
    assert.deepEqual(after, before);
    const narrow = await PDFDocument.create();
    for (let i = 1; i <= 3; i++) narrow.addPage([225, 600]).drawText('Narrow' + i, { x: 45, y: 410, size: 24 });
    writeFileSync(join(cwd, 'read.pdf'), await narrow.save());
    await scroll.locator('.textLayer span', { hasText: 'Narrow2' }).waitFor();
    await page.waitForTimeout(450);
    const smaller = await state();
    t.diagnostic(JSON.stringify({ smaller }));
    assert.equal(smaller.left, 0);
    assert.equal(smaller.page, '2');
    assert.equal(smaller.top, before.top);
  }),
);

const epochs = ['0', 'false', '1', 'true', undefined];
spec('20-workbooks', 'R8 B4 B5 cached dates, formula bar and delivered references', (t, ctx) =>
  exercise(
    t,
    ctx,
    async ({ file, page, stage, drag, until, packet, send, cwd, shot }) => {
      const { parseXlsx } = await import('../../dist-electron/artifacts/office/xlsx-parser.js');
      const { default: JSZip } = await import('jszip');
      for (const [i, epoch] of epochs.entries()) {
        const expected = epoch === 'true' || epoch === '1' ? '1/2/28' : '1/1/24';
        const path = 'epoch' + i + '.xlsx';
        const id = 'R8_DATE' + 'ABCDE'[i];
        await file(path);
        const el = stage.locator('.art-univer');
        const canvas = el.locator('canvas:visible').first();
        await canvas.waitFor();
        const old = await canvas.elementHandle();
        const bar = stage.getByLabel('公式栏');
        await until('A1', async () => !!(await bar.inputValue()));
        const date = await bar.inputValue();
        const b = await el.boundingBox();
        await page.mouse.click(b.x + 235, b.y + 67);
        await until('B2', async () => (await packet())?.selection.rangeA1 === 'B2:B2');
        const formula = await bar.inputValue();
        const cache = (await packet()).excerpts[0].content;
        await shot('date-' + i);
        await drag(el, 60 / b.width, 36 / b.height, 390 / b.width, 218 / b.height);
        await until('A1:D8', async () => (await packet())?.selection.rangeA1 === 'A1:D8');
        await send(id);
        const { evidence, result } = JSON.parse(readFileSync(join(ctx.root, id + '.json')));
        await until('重新挂载', async () => !(await old.evaluate((n) => n.isConnected)));
        await canvas.waitFor();
        const reopened = await bar.inputValue();
        const bytes = readFileSync(join(cwd, path));
        const {
          sheets: [s],
        } = await parseXlsx(bytes);
        const raw = await (await JSZip.loadAsync(bytes)).file(s.file).async('string');
        const trace = {
          epoch: epoch ?? 'omitted',
          date,
          formula,
          cache,
          reopened,
          received: evidence.excerpts[0].content,
          formulas: evidence.selection.formulas,
          result,
        };
        t.diagnostic(JSON.stringify(trace));
        if (process.env.AHA_ROOM_SHOTS)
          writeFileSync(join(process.env.AHA_ROOM_SHOTS, id + '.json'), JSON.stringify(trace, null, 2));
        assert.equal(date, expected);
        assert.equal(reopened, expected);
        assert.equal(formula, '=C2+2');
        assert.equal(cache, '4');
        assert.equal(evidence.excerpts[0].content.split('\t')[0], expected);
        assert.equal(evidence.selection.formulas.B2, '=C2+2');
        assert.equal(evidence.excerpts[0].content.split('\n')[1].split('\t')[1], '4');
        assert.ok(result.before && result.after && result.before !== result.after);
        assert.equal(s.cells.D8, '77');
        assert.equal(s.cells.A1, expected);
        assert.equal(s.cells.B2, '4');
        assert.match(raw, /<c r="A1" s="1"><v>45292<\/v>/);
      }
    },
    {
      prepare: async (cwd) => {
        for (const [i, epoch] of epochs.entries())
          writeFileSync(join(cwd, 'epoch' + i + '.xlsx'), await sharedBook(epoch));
      },
    },
  ),
);

spec('20-quoted', 'R8 B6 local conversion and editing with harmless fields', (t, ctx) =>
  exercise(
    t,
    ctx,
    async ({ file, stage, page, cwd, send, until, shot }) => {
      const { parseDocx } = await import('../../dist-electron/artifacts/office/docx-parser.js');
      await file('links.docx');
      await stage.getByText('Before', { exact: true }).waitFor();
      await stage.locator('[data-convert=false]').click();
      const scroll = stage.locator('.pdf-scroll');
      await scroll.locator('.textLayer span').first().waitFor();
      for (let i = 0; i < 4; i++) await stage.getByText('＋', { exact: true }).click();
      await stage.getByText('下一页', { exact: true }).click();
      await page.waitForTimeout(650);
      await scroll.evaluate((n) => {
        n.scrollLeft = 200;
        n.scrollTop += 105;
      });
      const read = () => scroll.evaluate((n) => [n.dataset.artPage, n.scrollLeft, n.scrollTop]);
      await page.waitForTimeout(300);
      const before = await read(),
        old = await scroll.elementHandle();
      assert.equal(before[0], '2');
      assert.equal(before[1], 200);
      await send('R8_LINK');
      await until('转换文件重载', async () => !(await old.evaluate((n) => n.isConnected)));
      await scroll.locator('.textLayer span', { hasText: 'Section2' }).waitFor();
      await page.waitForTimeout(450);
      const after = await read();
      await shot('links-converted');
      const result = JSON.parse(readFileSync(join(ctx.root, 'R8_LINK.json')));
      const actual = (await parseDocx(readFileSync(join(cwd, 'links.docx')))).paragraphs;
      t.diagnostic(JSON.stringify({ before, after, result, actual }));
      assert.deepEqual(before, after);
      assert.ok(result.before && result.after && result.before !== result.after);
      assert.deepEqual(actual, ['After', 'Details', 'Details', 'Details', 'Details']);
      await stage.locator('[data-convert=true]').click();
      await stage.getByText('After', { exact: true }).waitFor();
    },
    {
      prepare: async (cwd) => {
        const fields = [
          'https://example.invalid/word',
          'https://example.invalid/hidden',
          'https://example.invalid/report',
          'mailto:info@example.invalid',
        ]
          .map(
            (href) =>
              '<w:p><w:fldSimple w:instr=" HYPERLINK &quot;' +
              href +
              '&quot; "><w:r><w:t>Details</w:t></w:r></w:fldSimple></w:p>',
          )
          .join('');
        writeFileSync(join(cwd, 'links.docx'), await wordSample(para('Before') + fields));
      },
    },
  ),
);

spec('20-word-fragment', 'R8 B1 split continuation has the same source in history', (t, ctx) =>
  exercise(
    t,
    ctx,
    async ({ file, stage, packet, until, send, page, shot }) => {
      await file('split.docx');
      await stage.getByText('Continued', { exact: true }).click();
      await until('分页续段', async () => !!(await packet())?.screenshot);
      const p = await packet();
      assert.equal(p.selection.blockIndex, 0);
      assert.equal(p.selection.wordFragment, 1);
      assert.equal(p.excerpts[0].content, 'LeadContinued');
      const { prompt, png } = await send('R8_CONTINUED');
      assert.equal(png, 'PNG');
      const { evidence } = JSON.parse(prompt.split('\n').find((l) => l.startsWith('{"context"')));
      assert.equal(evidence.selection.wordSource, p.selection.wordSource);
      assert.equal(evidence.excerpts[0].content, 'LeadContinued');
      t.diagnostic(JSON.stringify(evidence.selection));
      await page.locator('#chat').getByText('定位', { exact: true }).last().click();
      const active = stage.locator('.art-word article [data-selected=true]');
      await active.waitFor();
      assert.equal(await active.innerText(), 'Continued');
      await shot('split-history');
    },
    { prepare: async (cwd) => writeFileSync(join(cwd, 'split.docx'), await wordSample(splitPara + para('Next'))) },
  ),
);

spec('20-ppt-reselect', 'R8 PPT keeps the browsed slide on mode changes and follows explicit locate', (t, ctx) =>
  exercise(t, ctx, async ({ page, stage, file, packet, drag, until }) => {
    await file('deck.pptx');
    await page.click('#chatToggle');
    const slide = stage.locator('.art-slides');
    const region = slide.locator('.art-region');
    const browse = async (n) => {
      await stage.locator('nav button').nth(n - 1).click();
      await stage.locator('.art-slides[data-art-page="' + n + '"]').waitFor();
    };
    await browse(2);
    await drag(region);
    await page.locator('#chatLocate').waitFor();
    const original = await packet();
    assert.equal(original.selection.page, 2);
    assert.ok(original.screenshot.sha256);
    const retained = async (mode) => {
      await slide.locator('[data-mode="' + mode + '"]').waitFor();
      const current = await packet();
      assert.equal(current.token, original.token);
      assert.equal(current.screenshot.sha256, original.screenshot.sha256);
      assert.equal(await slide.getAttribute('data-art-page'), '1');
    };
    await browse(1);
    await page.click('#chatArea');
    await retained('area');
    await page.keyboard.press('Escape');
    await retained('operate');
    await page.click('#chatLocate');
    await stage.locator('.art-slides[data-art-page="2"]').waitFor();
    await page.locator('#drawer').getByText('返回', { exact: true }).click();
    await browse(1);
    await page.click('#chatArea');
    await retained('area');
    await drag(region);
    await until('新页选区就绪', async () => (await packet())?.selection.page === 1);
    const next = await packet();
    assert.notEqual(next.token, original.token);
    assert.ok(next.screenshot.sha256 && next.screenshot.sha256 !== original.screenshot.sha256);
    assert.notEqual(next.excerpts[0].content, original.excerpts[0].content);
    assert.equal(await slide.getAttribute('data-art-page'), '1');
  }),
);
