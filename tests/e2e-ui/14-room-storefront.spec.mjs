import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

// Hash the actual PNG at the provider boundary, before the temporary file is removed.
async function respond({ params, send, threadId, turn, root, join, writeFileSync }) {
  const { readFileSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const images = params.input.filter((item) => item.type === 'localImage');
  const text = params.input.find((item) => item.type === 'text').text;
  const hashes = images.map(({ path }) => createHash('sha256').update(readFileSync(path)).digest('hex'));
  writeFileSync(join(root, 'wire.json'), JSON.stringify({ text, hashes }));
  send({
    method: 'item/completed',
    params: { threadId, turnId: turn.id, item: { type: 'agentMessage', id: 'msg', text: '已检查灯具' } },
  });
}

spec(
  '14-room-storefront',
  'storefront drag delivers the lamp, icon button, classes and identical PNG without remote private text',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'desk-collection');
    mkdirSync(cwd);
    writeFileSync(
      join(cwd, 'index.html'),
      `<!doctype html><meta charset="utf-8">
      <style>
        body{margin:0;font:16px system-ui;color:#233729;counter-reset:order 1}
        desk-collection{display:block;position:relative;width:390px;height:500px}
        section{position:absolute;inset:12px 4px 0 12px;background:#f7f6ef;border-radius:14px}
        h2{position:absolute;left:26px;top:20px;margin:0}
        h2::before{content:"•";position:absolute;left:-16px}
        h2::after{content:" ";position:absolute;inset:0;background:linear-gradient(90deg,transparent,#efe7c8);mask-image:linear-gradient(transparent,black)}
        button{position:absolute;top:70px;left:20px;border:0;background:#275842;color:white;border-radius:14px;padding:8px 28px}
        button::after{content:"→";position:absolute;right:5px}
        .save{left:212px;background:#d9e0ba}
        section::before{content:counter(order);position:absolute;right:24px;top:20px}
        aside{position:absolute;top:340px;box-shadow:0 1px 8px #444,2px 0 3px 1px #000;
          text-shadow:0 -3px 1px #333,1px 2px #999;filter:contrast(1.4) saturate(1.1)}
        .modal{display:none;box-shadow:0 0 14px black}
        .modal::before,.modal input::after{content:"TOKEN123";position:fixed;inset:0}
      </style>
      <main><desk-collection><section>
        <h2 class="desk-lamp-card color-token">弧光台灯</h2>
        <button class="buy" data-aha-key=" " aria-label="  加入购物袋  ">加入购物袋</button>
        <button class="save" aria-selected="mixed" aria-label="  ">
          <input type="hidden" value="RAW_FIELD">
          <span hidden class="wl-action-title">HIDDEN_TITLE</span>
          <svg width="20" height="20"><path d="M1 1H19V19L10 13L1 19Z" fill="#275842"/></svg>
        </button>
        <aside data-private>REMOTE_VALUE</aside>
        <div class="modal" data-private><input type="password" value="NEVER_SHOW"></div>
      </section></desk-collection></main>`,
    );
    const cli = join(ctx.root, 'fixture.mjs');
    writeFileSync(
      cli,
      readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8').replace(
        "send({ method: 'turn/completed'",
        'await (' +
          respond.toString() +
          ")({params,send,threadId,turn,root,join,writeFileSync});send({ method: 'turn/completed'",
      ),
    );
    symlinkSync(process.execPath, join(ctx.root, 'node'));
    writeFileSync(
      join(ctx.root, 'codex'),
      '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n',
      { mode: 0o755 },
    );
    ctx.env.PATH = ctx.root + ':' + ctx.env.PATH;
    await initProfile(ctx.userData);
    const first = await launchApp(ctx, { roomShell: true });
    const { page, electronApp } = first;
    await first.cdp.send('Emulation.clearDeviceMetricsOverride');
    page.setDefaultTimeout(12000);
    const native = dialogs(first);
    await native.nextOpenDialog({ filePaths: [cwd] });
    await native.nextMessageBox({ match: 'Worker 将获得文件和命令行访问权限', button: '确认' });
    await page.getByRole('button', { name: '新建项目' }).click();
    await page.waitForFunction(() => document.querySelector('#chatArea')?.disabled === false);
    const probe = (code) =>
      electronApp.evaluate(
        ({ webContents }, code) =>
          webContents
            .getAllWebContents()
            .find((wc) => wc.getURL().startsWith('http://127.0.0.1:'))
            .executeJavaScript(code),
        code,
      );
    const drag = async (y, end) => {
      await page.click('#chatArea');
      await page.locator('#cancelSelection').waitFor();
      await page.waitForTimeout(180);
      await electronApp.evaluate(
        async ({ webContents }, [y, end]) => {
          const wc = webContents
            .getAllWebContents()
            .find((wc) => wc.getURL().startsWith('http://127.0.0.1:'));
          wc.focus();
          for (const [type, x, top] of [
            ['mouseMove', 8, y],
            ['mouseDown', 8, y],
            ['mouseMove', 390, end],
            ['mouseUp', 390, end],
          ]) {
            wc.sendInputEvent({ type, x, y: top, button: 'left', clickCount: 1 });
            await new Promise((r) => setTimeout(r, 45));
          }
        },
        [y, end],
      );
      await page.locator('aside #chat').waitFor();
    };
    const selected = async () => {
      await page.locator('#error, #chatSelection img').first().waitFor();
      assert.deepEqual(await page.locator('#error').allInnerTexts(), []);
      return page.getAttribute('#chatSelection img', 'src');
    };
    const marked = () => probe('!!document.querySelector("html > div")');
    await drag(8, 146);
    const data = await selected();
    const bytes = Buffer.from(data.split(',')[1], 'base64');
    const hash = createHash('sha256').update(bytes).digest('hex');
    assert.ok(bytes.length > 1000);
    assert.ok(await marked());
    assert.ok(!readdirSync(ctx.root).includes('wire.json'));
    // A hover transition or the hovered button being relabelled must not invalidate the frozen crop.
    await probe(
      "document.querySelector('.buy').style.transform='translateY(1px)';document.querySelector('.buy').textContent='已加入'",
    );
    await page.waitForTimeout(1150);
    assert.ok(await marked());
    assert.equal(await page.getAttribute('#chatSelection img', 'src'), data);
    await page.fill('#question', '@阿澈 检查台灯卡片');
    await page.press('#question', 'Enter');
    await waitFor('provider receives image', () => readdirSync(ctx.root).includes('wire.json'));
    const wire = JSON.parse(readFileSync(join(ctx.root, 'wire.json'), 'utf8'));
    assert.deepEqual(wire.hashes, [hash]);
    assert.ok(wire.text.includes(join(cwd, 'index.html')));
    assert.match(wire.text, /弧光台灯.*desk-lamp-card.*color-token/);
    assert.match(wire.text, /BUTTON.*save/);
    assert.match(wire.text, /当前用户请求：检查台灯卡片/);
    assert.doesNotMatch(wire.text, /NEVER_SHOW|REMOTE_VALUE|TOKEN123|RAW_FIELD|HIDDEN_TITLE/);
    await page.locator('.answer').filter({ hasText: '已检查灯具' }).waitFor();
    t.diagnostic(
      JSON.stringify({
        hash,
        bytes: bytes.length,
        source: 'desk-collection/index.html',
        targets: ['弧光台灯', '加入购物袋', 'BUTTON'],
      }),
    );
    const history = join(ctx.userData, 'profiles', 'default', 'artifact-rooms');
    const readRows = () =>
      readdirSync(history)
        .filter((file) => /^[a-f0-9]{64}\.json$/.test(file))
        .map((file) => JSON.parse(readFileSync(join(history, file), 'utf8')))
        .find((rows) => rows[0]?.packet);
    const rows = readRows();
    const packet = rows[0].packet;
    assert.equal(packet.screenshot.dataUrl, data);
    assert.deepEqual(packet.privacy, { verified: false, redacted: false });
    const { evidence } = JSON.parse(wire.text.split('\n')[1]);
    assert.equal(evidence.source.page, join(cwd, 'index.html'));
    assert.deepEqual(
      evidence.source.targets,
      packet.selection.items.map(({ label, role, classes }) => ({ text: label, role, classes })),
    );
    if (process.env.AHA_E2E_ARTIFACTS_DIR) {
      mkdirSync(ctx.artifacts, { recursive: true });
      writeFileSync(join(ctx.artifacts, 'selection.png'), bytes);
      writeFileSync(
        join(ctx.artifacts, 'provider.json'),
        JSON.stringify({ ...evidence.source, hashes: wire.hashes }, null, 2),
      );
    }
    assert.deepEqual(
      packet.selection.items.map((x) => x.label),
      ['弧光台灯', '加入购物袋', 'BUTTON'],
    );
    assert.doesNotMatch(JSON.stringify(rows), /NEVER_SHOW|REMOTE_VALUE|TOKEN123|RAW_FIELD|HIDDEN_TITLE/);
    await page.click('#chatClear');
    assert.equal(await marked(), false);
    await page.locator('.snap img').click();
    await page.locator('#drawer img').waitFor();
    assert.equal(await page.getAttribute('#drawer img', 'src'), data);
    await page.keyboard.press('Escape');
    await drag(188, 222);
    await selected();
    assert.match(await page.locator('#chatSelection').innerText(), /SECTION/);
    assert.doesNotMatch(await page.locator('#chatSelection').innerText(), /REMOTE_VALUE/);
    await page.click('#chatClear');
    // Two uniform green crops. Neither the off-crop footer nor the clipped
    // child may escape through a relocation key, the prompt or saved history.
    await probe("document.querySelector('style').remove()");
    // Keep the in-crop child, but omit a multiline sibling crossing the bottom
    // edge and a nested title clipped by its ancestor.
    await probe(`document.body.innerHTML = '<button style="position:absolute;left:8px;top:8px;width:382px;height:300px"><span style="position:absolute;left:30px;top:12px">可见标题</span><span style="position:absolute;top:70px;left:0;line-height:60px;white-space:pre">first line&#10;OUTSIDE_SELECTION_456</span><span style="clip-path:inset(100%)"><span class="wl-action-title">CLIPPED_TITLE_123</span></span></button>'`);
    await drag(8, 146);
    await selected();
    const mixed = await page.locator('#chatSelection').innerText();
    assert.match(mixed, /可见标题/);
    assert.doesNotMatch(mixed, /OUTSIDE_SELECTION_456|CLIPPED_TITLE_123/);
    await page.click('#chatClear');
    const cases = [
      [
        'DIV',
        '<div style="position:absolute;left:8px;top:8px;width:382px;height:470px;display:flex;align-items:flex-end;background:lime">OUTSIDE_SELECTION_456</div>',
      ],
      [
        'BUTTON',
        '<button style="position:absolute;left:8px;top:8px;width:382px;height:138px;border:0;background:lime"><span style="clip-path:inset(100%)">CLIPPED_TITLE_123</span></button>',
      ],
    ];
    const excluded = /OUTSIDE_SELECTION_456|CLIPPED_TITLE_123/;
    let count = 1;
    for (const associate of [true, false]) {
      if (!associate) {
        await page.click('#options');
        const checkbox = page.getByText('自动关联源码', { exact: true }).locator('input');
        assert.ok(await checkbox.isChecked());
        await checkbox.click();
        await waitFor('source association off', async () => !(await checkbox.isChecked()));
        await page.keyboard.press('Escape');
      }
      for (const [tag, html] of cases) {
        await probe('document.body.innerHTML=' + JSON.stringify(html));
        await drag(8, 146);
        const image = await selected();
        assert.ok(await marked());
        assert.doesNotMatch(await page.locator('#chatSelection').innerText(), excluded);
        const question = '检查绿色区域' + ++count;
        await page.fill('#question', '@阿澈 ' + question);
        await page.press('#question', 'Enter');
        await page
          .locator('.answer')
          .filter({ hasText: '已检查灯具' })
          .nth(count - 1)
          .waitFor();
        await page.locator('.job .receipt').first().waitFor({ state: 'detached' });
        const request = JSON.parse(readFileSync(join(ctx.root, 'wire.json'), 'utf8'));
        assert.ok(request.text.includes('当前用户请求：' + question));
        assert.doesNotMatch(request.text, excluded);
        const current = JSON.parse(request.text.split('\n')[1]).evidence;
        assert.equal(current.label, tag);
        assert.equal(current.selection.items[0].label, tag);
        assert.equal(current.selection.anchor, current.selection.items[0].key);
        if (associate) assert.equal(current.source.targets[0].text, tag);
        else assert.equal(current.source, undefined);
        const digest = createHash('sha256')
          .update(Buffer.from(image.split(',')[1], 'base64'))
          .digest('hex');
        assert.deepEqual(request.hashes, [digest]);
        const saved = readRows();
        assert.doesNotMatch(JSON.stringify(saved), excluded);
        const latest = saved.find((row) => row.text.endsWith(question))?.packet;
        assert.deepEqual(latest.selection, current.selection);
        assert.equal(latest.screenshot.dataUrl, image);
        await page.click('#chatClear');
        await page.locator('.snap img').last().click();
        await page.locator('#drawer img').waitFor();
        assert.equal(await page.getAttribute('#drawer img', 'src'), image);
        await page.keyboard.press('Escape');
        t.diagnostic(JSON.stringify({ associate, tag, anchor: current.selection.anchor, digest }));
      }
    }
    await quitApp(first);
    await leakCheck(ctx);
  },
);
