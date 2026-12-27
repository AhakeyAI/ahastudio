import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

// Runs inside the local app-server fixture, after Codex turn/start has crossed
// the real provider boundary. Synchronize on files, not timing assumptions.
async function respond({ params, send, threadId, turn, root, delay, join, existsSync, writeFileSync }) {
  const { readFileSync } = await import('node:fs');
  const { createHash } = await import('node:crypto');
  const text = params.input.find((x) => x.type === 'text').text;
  const file = params.input.find((x) => x.type === 'localImage');
  const emit = (method, data) => send({ method, params: { threadId, turnId: turn.id, ...data } });
  const item = (type, id, fields = {}, done = false) =>
    emit(done ? 'item/completed' : 'item/started', { item: { type, id, ...fields } });
  const delta = (delta) => emit('item/agentMessage/delta', { itemId: 'msg', delta });
  const pause = async (name) => {
    for (let i = 0; i < 600 && !existsSync(join(root, name)); i++) await delay(50);
  };
  let answer;
  const typed = '\n\n```ts\nconst API_KEY: string = "FAKE_TYP';
  const parts = [
    ['grouped', 'ED";\nfunction parse(token: string) { return token; }\nconst token = await getAccessToken();\nconst API_KEY = ("FAKE_GRO'],
    ['named', 'UPED");\nlet token; token = await getAccessToken();\nconst session = { token: getAccessToken() };\n```\n\n```ruby\nlogin(user: "Alice", password: "FAKE_PAR'],
    ['multiple', 'AM")\n```\n\n```ts\nconst username = "Alice", API_KEY: string = "FAKE_TYP'],
    ['exports', 'ED2";\n```\n\n```sh\nexport X=x DB_PASSWORD=abc,user=FAKE_PA'],
    ['inline', 'IR\nDB_PASSWORD=abc,user=FAKE_INLINE printenv DB_PASSWORD'],
    ['env-prefix', '\n```\n\n```dotenv\nDB_PASSWORD = FAKE_ENV'],
    ['env-tail', '(7!\n# end of value'],
    ['default', '\n```\n\n```ts\nconst auth = (token: "auto" | string = "FAKE_DEF'],
    ['flow', 'AULT") => token;\nconst parse = (token: "kind" | "tag") => token;\n```\n\n```yaml\ncredentials: {password: FAKE_YAML!9, user: dev}'],
  ];
  const tail = '\n```';
  const rest = parts.map(([, chunk]) => chunk).join('') + tail;
  const examples = "\n\n`export DB_PASSWORD=abc]FAKE_BRACKET`\n\nhttps://o'brien:FAKE_URL@example.invalid/path" +
    '\n\n<redacted>\n验证码模块仍有两项未完成\n请检查密码输入框\n\n前<redacted>后 `<redacted>`\n\n```txt\n<redacted>\n```';
  const rich = '\n\n中文**“按钮文案”**中文\n\n- 检查验证码按钮\n- design token\n\n```js\nconst value = 1;\n```' +
    '\n\n[本地](file:///etc) [脚本](javascript:alert) ![图](https://example.invalid/p) <img src="bad" onerror="alert()"> TASK-42' +
    '\n\n[外链](https://example.invalid)\n\n<script>window.unsafe = true</script>\n\n<div>隐藏块</div>';
  if (text.split('当前用户请求：').at(-1).includes('只读核对选区事实')) {
    answer = '独立结果 Authorization: Basic FAKE_REVIEW SECRET_KEY=FAKE_REVIEW https://alice:1234!FAKE_REVIEW@example.invalid/' +
      typed + rest + examples + rich;
  } else if (text.split('当前用户请求：').at(-1).includes('安排分工')) {
    writeFileSync(join(root, 'text-only.json'), JSON.stringify(params.input));
    answer = JSON.stringify({
      answer: '已准备好',
      assignments: [{ member: 'design', question: '复查颜色 TOKEN=FAKE_TASK' }],
    });
    item('agentMessage', 'msg');
    delta('{');
    await delay(120);
    delta(answer.slice(1));
    await pause('finish-plan');
  } else {
    const hash = file && createHash('sha256').update(readFileSync(file.path)).digest('hex');
    writeFileSync(join(root, 'wire.json'), JSON.stringify({ text, file, hash }));
    item('reasoning', 'reason', { summary: ['检查页面', 'PRIVATE_SECOND'], content: ['PRIVATE_RAW'] });
    item('commandExecution', 'search', { command: 'rg "token" src/', status: 'completed' }, true);
    item('commandExecution', 'git', {
      command: 'git add --update src/ && git status --untracked-files=all',
      status: 'completed',
    }, true);
    for (const [id, command] of [
      ['continuation', 'curl -u ' + String.fromCharCode(92, 10) + '  demo:FAKE_DEMO https://example.invalid'],
      ['argv', ['curl', '--user', 'demo:one FAKE_DEMO', 'https://example.invalid']],
    ]) {
      item('commandExecution', id, { command });
      await pause(id);
      item('commandExecution', id, { command, status: 'completed' }, true);
    }
    item('commandExecution', 'cmd', {
      command: 'curl -u demo:FAKE_DEMO https://example.invalid/original',
      aggregatedOutput: 'PRIVATE_OUT',
    });
    await pause('after-command');
    item(
      'commandExecution',
      'cmd',
      {
        command: 'curl --user="demo:FAKE_LONG" https://example.invalid',
        aggregatedOutput: 'PRIVATE_OUT',
        status: 'completed',
      },
      true,
    );
    item('fileChange', 'change', {
      changes: [{ path: 'site/layout.css', kind: 'update', diff: 'PRIVATE_DIFF' }],
    });
    item('plan', 'plan', { text: '核对按钮位置' });
    item('mcpToolCall', 'tool', { tool: 'preview', arguments: { hidden: 'PRIVATE_ARGS' } });
    emit('item/mcpToolCall/progress', { itemId: 'tool', message: '更新预览' });
    await pause('show-message');
    item('agentMessage', 'msg');
    const first = '首段内容 DB_PASSWORD==FAKE_LITERAL 密码输入框 TOKEN=FAKE_STREAM .sk-title SECRET_KEY=FAKE_SYNTH redis://:FAKE_';
    delta(first);
    await pause('grow');
    const paragraph = '检查布局与对齐。\n'.repeat(70);
    const more = 'PARTIAL@example.invalid:6379/0' + typed;
    delta(more);
    await pause('typed');
    for (const [name, chunk] of parts) {
      delta(chunk);
      await pause(name);
    }
    delta(tail + examples + '\n\n' + paragraph);
    await pause('scroll');
    delta('保留位置' + paragraph);
    await pause('finish');
    answer = first + more + rest + examples + '\n\n' + paragraph + '保留位置' + paragraph + '全部完成' + rich;
  }
  item('agentMessage', 'msg', { text: answer }, true);
}

spec(
  '13-room-web-stream',
  'native web selection, visible overlays, provider image, durable history and live room activity',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'web');
    mkdirSync(cwd);
    writeFileSync(
      join(cwd, 'index.html'),
      `<!doctype html><meta charset="utf-8">
    <style>
      body{height:1800px;margin:0}
      .pay{position:absolute;left:20px;top:30px;width:360px;height:74px;display:flex;align-items:center;filter:contrast(1.1);backdrop-filter:blur(1px)}
      .pay::before,.pay::after{content:"";width:6px;height:15px;background:green}
      .pay li::marker{content:"◆"}
      .pay input{width:70px}
      #ticker{position:absolute;top:260px}
      #ticker::before{content:"other"}
      #unsafe{position:absolute;left:20px;top:150px;width:160px;height:34px}
    </style>
    <section class="pay"><button class="purchase">确认支付</button>
      <img alt="图标" width="24" height="24" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=">
      <svg width="25" height="25"><rect width="25" height="25" fill="orange"/></svg>
      <input value="hello"><ul><li>订单</li></ul></section>
    <div id="unsafe" data-sensitive>限时优惠</div><div id="ticker"></div>
    <script>setInterval(()=>document.querySelector('#ticker').textContent=Date.now(),12)</script>`,
    );
    const cli = join(ctx.root, 'fixture.mjs');
    writeFileSync(
      cli,
      readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8').replace(
        "send({ method: 'turn/completed'",
        'await (' +
          respond.toString() +
          ")({params,send,threadId,turn,root,delay,join,existsSync,writeFileSync});send({ method: 'turn/completed'",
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
    const release = (name) => writeFileSync(join(ctx.root, name), '');
    const probe = (code, dock = false) =>
      electronApp.evaluate(
        ({ webContents }, { code, dock }) =>
          webContents
            .getAllWebContents()
            .find((wc) =>
              dock ? wc.getURL().endsWith('/room/dock.html') : wc.getURL().startsWith('http://127.0.0.1:'),
            )
            .executeJavaScript(code),
        { code, dock },
      );
    const marked = () => probe('!!document.querySelector("html > div")');
    // Read the actual blue rectangle through CDP, leaving the probe's closed
    // shadow root and the page's isolated execution world intact.
    const rectangle = () =>
      electronApp.evaluate(async ({ webContents }) => {
        const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith('http://127.0.0.1:'));
        const debug = wc.debugger;
        debug.attach();
        try {
          const { root } = await debug.sendCommand('DOM.getDocument', { depth: -1, pierce: true });
          const html = root.children.find((node) => node.nodeName === 'HTML');
          const layer = html.children.find((node) => node.nodeName === 'DIV' && node.shadowRoots?.length);
          const mark = layer.shadowRoots[0].children[0];
          const { object } = await debug.sendCommand('DOM.resolveNode', { nodeId: mark.nodeId });
          const { result } = await debug.sendCommand('Runtime.callFunctionOn', {
            objectId: object.objectId,
            functionDeclaration:
              'function(){return {rect:this.getBoundingClientRect().toJSON(),color:this.style.boxShadow}}',
            returnByValue: true,
          });
          return result.value;
        } finally {
          debug.detach();
        }
      });
    const resize = (width) =>
      electronApp.evaluate(
        ({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0].setContentSize(w, 800),
        width,
      );
    const pointer = (type, x, y) =>
      electronApp.evaluate(
        ({ webContents }, input) => {
          const wc = webContents.getAllWebContents().find((w) => w.getURL().startsWith('http://127.0.0.1:'));
          wc.focus();
          wc.sendInputEvent({ ...input, button: 'left', clickCount: 1 });
        },
        { type, x, y },
      );
    await page.evaluate(() => {
      window.roomErrors = [];
      new MutationObserver(() => {
        const error = document.querySelector('#error')?.textContent;
        if (error) window.roomErrors.push(error);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await probe(`document.body.insertAdjacentHTML('beforeend', '<div id="hero"><div></div><button>精选商品推荐 ↗</button></div>');
      document.head.insertAdjacentHTML('beforeend','<style>#hero{padding-top:calc(100vh - 270px)}#hero div{height:60px}#hero button{width:42vw;height:46px;display:block;margin:auto}@media(max-width:900px){#hero div{height:132px}#hero button{height:58px}}@media(max-width:580px){#hero div{height:172px}#hero button{height:68px}}</style>')`);
    const target = () => probe('document.querySelector("#hero button").getBoundingClientRect().toJSON()');
    const initial = await target();
    await pointer('mouseDown', 11, 12);
    await pointer('mouseUp', 11, 12);
    await page.click('#chatArea');
    await page.locator('aside[hidden]').waitFor({ state: 'attached' });
    await waitFor('full-width selection', async () => (await target()).width > initial.width + 100);
    const wide = await target();
    const x = Math.floor(wide.x) - 4,
      y = Math.floor(wide.y) - 4;
    const right = Math.ceil(wide.right) + 4,
      bottom = Math.ceil(wide.bottom) + 4;
    await pointer('mouseMove', x, y);
    await pointer('mouseDown', x, y);
    await pointer('mouseMove', right, bottom);
    const checkAlignment = async (what, expected, rgb = '82, 97, 239') => {
      const measured = await waitFor(
        what,
        async () => {
          const anchor = await target();
          if (!expected(anchor)) return;
          const { rect, color } = await rectangle();
          if (!color.includes(rgb)) return;
          const deltas = [
            rect.left - anchor.left,
            rect.top - anchor.top,
            rect.right - anchor.right,
            rect.bottom - anchor.bottom,
          ];
          const margins = [x - wide.left, y - wide.top, right - wide.right, bottom - wide.bottom];
          if (deltas.every((d, i) => Math.abs(d - margins[i]) <= 0.5)) return { anchor, rect };
        },
        { timeoutMs: 5000 },
      );
      t.diagnostic(what + ' ' + JSON.stringify(measured));
      return measured.anchor;
    };
    await checkAlignment('wide drag', (a) => a.width === wide.width);
    await pointer('mouseUp', right, bottom);
    await page.locator('aside:not([hidden]) #chatSelection img').waitFor();
    assert.match(await page.locator('#chatSelection').innerText(), /精选商品推荐/);
    const restored = await checkAlignment(
      'sidebar restored',
      (a) => a.y > wide.y + 50 && a.width < wide.width,
    );
    await resize(1000);
    const narrow = await checkAlignment('narrow window', (a) => a.y > restored.y && a.width < restored.width);
    await probe('document.querySelector("#hero button").style.height="74px"');
    await checkAlignment('button resized', (a) => a.height > narrow.height);
    await probe('scrollTo(0,80)');
    await checkAlignment('scrolled', (a) => a.y === narrow.y - 80);
    await page.click('#chatLocate');
    await page.locator('#drawer img').waitFor();
    await checkAlignment('locate after reflow', (a) => a.y === narrow.y - 80, '0, 147, 114');
    await page.keyboard.press('Escape');
    await page.click('#chatClear');
    await waitFor('highlight cleared', async () => !(await marked()));
    await probe('scrollTo(0,0);document.querySelector("#hero").remove()');
    await resize(1280);
    await waitFor('restored window', async () => (await probe('innerWidth')) > 580);
    assert.equal(await marked(), false);
    assert.deepEqual(await page.evaluate(() => window.roomErrors), []);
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
    const expectCrop = async () => {
      await page.locator('#error, #chatSelection img').first().waitFor();
      assert.deepEqual(await page.locator('#error').allInnerTexts(), []);
      assert.ok(await marked());
      assert.doesNotMatch(await page.locator('#chatSelection').innerText(), /HIDDEN_VALUE|PRIVATE/);
      await page.click('#chatClear');
      await page.locator('#chatSelection').waitFor({ state: 'detached' });
      assert.equal(await marked(), false);
    };
    for (const html of [
      '<div data-sensitive>限时优惠</div>',
      '<div data-private>限时优惠</div>',
      '<input type=password value="HIDDEN_VALUE">',
      '<input value="api_key=PRIVATE">',
      '<iframe></iframe>',
      '<object></object>',
      '<embed>',
    ]) {
      await probe(
        'document.querySelector("#unsafe").outerHTML=' + JSON.stringify(html.replace('>', ' id="unsafe">')),
      );
      await drag(128, 202);
      await expectCrop();
    }
    // HTML parsing drops frame outside a frameset. Insert it through the DOM.
    await probe(
      "(()=>{const f=document.createElement('frame');f.id='unsafe';f.style.display='block';document.querySelector('#unsafe').replaceWith(f)})()",
    );
    await drag(128, 202);
    await expectCrop();
    await probe("document.querySelector('#unsafe').remove()");
    const captureOverlay = async (html) => {
      await probe("document.body.insertAdjacentHTML('beforeend'," + JSON.stringify(html) + ')');
      await drag(16, 114);
      await expectCrop();
    };
    const paint =
      'left:25px;top:34px;width:110px;height:50px;background:#ff00ff;z-index:10;pointer-events:none';
    await probe("document.querySelector('#ticker').setAttribute('data-private','')");
    await captureOverlay(
      '<style id="paint">#ticker[data-private]::before{content:"SYNTHETIC_PAINT";position:fixed;' +
        paint +
        '}</style>',
    );
    await probe("document.querySelector('#paint').remove()");
    await captureOverlay(
      '<style id="paint">#ticker[data-private]::after{content:"";position:fixed;' + paint + '}</style>',
    );
    await probe(
      "document.querySelector('#ticker').removeAttribute('data-private');document.querySelector('#paint').remove()",
    );
    await captureOverlay(
      '<div data-sensitive id="shadow" style="position:absolute;top:260px;text-shadow:0 -220px magenta">SYNTHETIC_PAINT</div>',
    );
    // Include a fixed generated badge in the crop sent through the real provider boundary.
    await probe(`document.querySelector('#shadow').remove();
      document.querySelector('#ticker').setAttribute('data-private','');
      document.head.insertAdjacentHTML('beforeend','<style>#ticker::before{content:"";position:fixed;${paint}}</style>')`);
    await drag(16, 114);
    await page.locator('#chatSelection img').waitFor();
    assert.match(await page.locator('#chatSelection').innerText(), /确认支付/);
    assert.equal(await page.locator('#error').count(), 0);
    const data = await page.getAttribute('#chatSelection img', 'src');
    const badgePixels = await electronApp.evaluate(({ nativeImage }, uri) => {
      const buf = nativeImage.createFromDataURL(uri).toBitmap();
      let count = 0;
      for (let i = 0; i < buf.length; i += 4)
        if (buf[i] === 255 && buf[i + 1] === 0 && buf[i + 2] === 255) count++;
      return count;
    }, data);
    assert.ok(badgePixels > 1000, 'the generated badge must appear in the selected pixels');
    const hash = createHash('sha256')
      .update(Buffer.from(data.split(',')[1], 'base64'))
      .digest('hex');
    await page.waitForTimeout(3300);
    assert.ok(await marked());
    await probe('scrollTo(0,10)');
    await page.waitForTimeout(180);
    assert.ok(await marked(), 'scroll keeps the current highlight');
    await probe('scrollTo(0,0)');
    await page.click('#chatLocate');
    await page.locator('#drawer img').waitFor();
    await page.keyboard.press('Escape');
    await waitFor('current highlight restored', marked);
    await page.evaluate(() => {
      window.patches = [];
      window.exposed = [];
      window.rawPatches = [];
      window.vibeMeet.agentSessions.onTimelinePatch((patch) => window.rawPatches.push(patch));
      window.vibeMeet.artifacts.onRoom(({ state }) => {
        if (state.stream) window.patches.push(state);
        for (const row of state.rows ?? [])
          window.exposed.push([row.text, row.job?.question, row.job?.review, row.job?.progress, row.job?.activities]);
      });
    });
    await page.fill('#question', '@阿澈 检查支付区域 API_KEY=FAKE_INPUT');
    await page.press('#question', 'Enter');
    const cases = [
      ['continuation', 'curl -u \\ demo:FAKE_DEMO https://example.invalid'],
      ['argv', "curl --user 'demo:one FAKE_DEMO' https://example.invalid"],
    ];
    const gitCommand = 'git add --update src/ && git status --untracked-files=all';
    for (const [id, expected] of cases) {
      const running = page.locator('.workSteps[open] [data-kind=command][data-status=running]');
      await running.filter({ hasText: expected }).waitFor();
      await waitFor(id + ' floating card', async () =>
        (await probe('document.querySelector("#text").textContent', true)).includes(expected),
      );
      const card = await probe('document.querySelector("#text").textContent', true);
      const stream = await page.evaluate(() => window.patches.at(-1).stream);
      assert.equal(stream.activities.at(-1).detail, expected);
      assert.equal(stream.progress, '正在执行命令 · ' + expected);
      assert.doesNotMatch(card + (await running.innerText()), /PRIVATE/);
      t.diagnostic(id + ' floating card and live step verified ' + expected);
      release(id);
    }
    const liveCommand = 'curl -u demo:FAKE_DEMO https://example.invalid/original';
    await waitFor('floating card preserves the received command', async () =>
      (await probe('document.querySelector("#text").textContent', true)).includes(liveCommand),
    );
    const live = await page.locator('.workSteps').innerText();
    assert.ok(live.includes(liveCommand));
    assert.ok(live.includes('rg "token" src/'));
    assert.doesNotMatch(live, /PRIVATE/);
    assert.doesNotMatch(await probe('document.querySelector("#text").textContent', true), /PRIVATE/);
    release('after-command');
    await page.locator('.workSteps[open] [data-kind=tool_call]').filter({ hasText: '更新预览' }).waitFor();
    const work = await page.locator('.workSteps').innerText();
    assert.match(work, /检查页面/);
    const finalCommand = 'curl --user="demo:FAKE_LONG" https://example.invalid';
    assert.ok(work.includes(finalCommand));
    assert.match(work, /site\/layout.css/);
    assert.match(work, /整理计划.*核对按钮位置/);
    assert.doesNotMatch(work, /PRIVATE/);
    const wire = JSON.parse(readFileSync(join(ctx.root, 'wire.json'), 'utf8'));
    assert.equal(wire.file.type, 'localImage');
    assert.equal(wire.hash, hash);
    assert.ok(wire.text.includes(join(cwd, 'index.html')));
    assert.match(wire.text, /确认支付.*purchase/);
    assert.match(wire.text, /当前用户请求：检查支付区域 API_KEY=FAKE_INPUT/);
    await waitFor('floating card tracks tool progress', async () =>
      (await probe('document.querySelector("#text").textContent', true)).includes('更新预览'),
    );
    release('show-message');
    await page.locator('.answer').filter({ hasText: '首段内容' }).waitFor();
    assert.ok(await page.locator('.receipt').isVisible());
    const checkPartial = async (expected) => {
      const card = () => probe('document.querySelector("#text").textContent', true);
      await waitFor('partial value on dock', async () => (await card()).includes(expected.slice(-90)));
      await page.locator('.answer').filter({ hasText: expected }).waitFor();
      const patch = await page.evaluate(() => window.patches.at(-1).stream.text);
      assert.ok(patch.includes(expected));
      assert.equal(await card(), patch.slice(-90));
      assert.doesNotMatch((await card()) + patch + (await page.locator('#messages').innerText()), /PRIVATE/);
      t.diagnostic('Verified dock, IPC and live text before next delta ' + expected);
    };
    await checkPartial('DB_PASSWORD==FAKE_LITERAL 密码输入框 TOKEN=FAKE_STREAM .sk-title SECRET_KEY=FAKE_SYNTH redis://:FAKE_');
    release('grow');
    await checkPartial('const API_KEY: string = "FAKE_TYP');
    release('typed');
    for (const [name, expected] of [
      ['grouped', 'const API_KEY = ("FAKE_GRO'],
      ['named', 'login(user: "Alice", password: "FAKE_PAR'],
      ['multiple', 'const username = "Alice", API_KEY: string = "FAKE_TYP'],
      ['exports', 'export X=x DB_PASSWORD=abc,user=FAKE_PA'],
      ['inline', 'DB_PASSWORD=abc,user=FAKE_INLINE printenv DB_PASSWORD'],
      ['env-prefix', 'DB_PASSWORD = FAKE_ENV'],
      ['env-tail', 'DB_PASSWORD = FAKE_ENV(7!\n# end of value'],
      ['default', 'const auth = (token: "auto" | string = "FAKE_DEF'],
      ['flow', 'credentials: {password: FAKE_YAML!9, user: dev}'],
    ]) {
      await checkPartial(expected);
      release(name);
    }
    const placeholder = '<redacted>\n验证码模块仍有两项未完成\n请检查密码输入框';
    await page.locator('.answer p', { hasText: placeholder }).waitFor();
    assert.ok(await page.evaluate((sample) => window.patches.some(p => p.stream.text?.includes(sample)), placeholder));
    await page.waitForFunction(() => {
      const el = document.querySelector('#scroll');
      return el.scrollHeight > el.clientHeight + 500 && el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
    });
    await page.locator('#scroll').evaluate((el) => {
      el.scrollTop = 20;
    });
    await page.waitForTimeout(120);
    release('scroll');
    await page.locator('.answer').filter({ hasText: '保留位置' }).waitFor();
    assert.ok(await page.locator('#scroll').evaluate((el) => el.scrollTop <= 24));
    release('finish');
    await page.locator('.answer').filter({ hasText: '全部完成' }).waitFor();
    await page.locator('.workSteps:not([open])').waitFor();
    assert.equal(existsSync(wire.file.path), false);
    await page.click('#chatClear');
    await page.locator('#chatSelection').waitFor({ state: 'detached' });
    assert.equal(await marked(), false);
    await page.locator('.snap img').click();
    await page.locator('#drawer img').waitFor();
    assert.equal(await page.getAttribute('#drawer img', 'src'), data);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '定位', exact: true }).first().click();
    await page.locator('#chatSelection img').waitFor();
    await waitFor('historical selection located', marked);
    await page.getByRole('button', { name: '独立核对选区' }).click();
    const preserved = [
      'const API_KEY = ("FAKE_GROUPED");',
      'login(user: "Alice", password: "FAKE_PARAM")',
      'const username = "Alice", API_KEY: string = "FAKE_TYPED2";',
      'export X=x DB_PASSWORD=abc,user=FAKE_PAIR',
      'DB_PASSWORD=abc,user=FAKE_INLINE printenv DB_PASSWORD',
      'DB_PASSWORD = FAKE_ENV(7!',
      'const auth = (token: "auto" | string = "FAKE_DEFAULT") => token;',
      'const parse = (token: "kind" | "tag") => token;',
      'credentials: {password: FAKE_YAML!9, user: dev}',
      'let token; token = await getAccessToken();',
      'const session = { token: getAccessToken() };',
    ];
    const verifyMarkdown = async (page, phase) => {
      await page.locator('#messages summary', { hasText: '独立核对' }).click();
      const answers = page.locator('#messages .answer');
      await answers.filter({ hasText: '独立结果 Authorization: Basic FAKE_REVIEW' }).waitFor();
      await answers.filter({ hasText: '.sk-title SECRET_KEY=FAKE_SYNTH redis://:FAKE_PARTIAL@example.invalid:6379/0' }).waitFor();
      await answers.filter({ hasText: 'SECRET_KEY=FAKE_REVIEW https://alice:1234!FAKE_REVIEW@example.invalid/' }).waitFor();
      for (const prefix of ['首段内容', '独立结果 Authorization: Basic FAKE_REVIEW']) {
        const answer = answers.filter({ hasText: prefix });
        const paragraph = answer.locator('p', { hasText: '验证码模块仍有两项未完成' });
        assert.ok(await paragraph.isVisible());
        assert.equal(await paragraph.innerText(), placeholder);
        assert.equal(await answer.locator('p', { hasText: '前<redacted>后' }).textContent(), '前<redacted>后 <redacted>');
        assert.equal(await answer.locator('p code', { hasText: '<redacted>' }).textContent(), '<redacted>');
        assert.equal(await answer.locator('pre code.language-txt').textContent(), '<redacted>\n');
        assert.equal(await answer.locator('redacted').count(), 0);
        t.diagnostic(phase + ' ' + prefix + ' placeholder, Chinese paragraph and code verified');
      }
      assert.equal(await answers.locator('strong', { hasText: '“按钮文案”' }).count(), 2);
      assert.equal(await answers.locator('li', { hasText: '验证码按钮' }).count(), 2);
      assert.equal(await answers.locator('pre code', { hasText: 'const value' }).count(), 2);
      assert.equal(await answers.locator('pre code', { hasText: 'const API_KEY: string = "FAKE_TYPED";' }).count(), 2);
      assert.equal(await answers.locator('pre code', { hasText: 'function parse(token: string)' }).count(), 2);
      assert.equal(await answers.locator('pre code', { hasText: 'const token = await getAccessToken();' }).count(), 2);
      for (const line of preserved) assert.equal(await answers.locator('pre code', { hasText: line }).count(), 2, line);
      assert.equal(await answers.filter({ hasText: "https://o'brien:FAKE_URL@example.invalid/path" }).count(), 2);
      assert.equal(await answers.locator('code', { hasText: 'export DB_PASSWORD=abc]FAKE_BRACKET' }).count(), 2);
      assert.equal(await answers.locator('span', { hasText: '外链' }).count(), 2);
      assert.equal(await answers.locator('a,img,script,div,[onerror],[href],[src]').count(), 0);
      assert.equal(await answers.filter({ hasText: '隐藏块' }).count(), 0);
      assert.match(await page.locator('#messages').innerText(), /API_KEY=FAKE_INPUT/);
      assert.equal(await answers.filter({ hasText: 'TASK-42' }).count(), 2);
    };
    await verifyMarkdown(page, 'current');
    await page.click('#chatClear');
    await probe("document.querySelector('#ticker').removeAttribute('data-private')");
    await captureOverlay(
      '<div data-sensitive style="display:contents"><span id="child" style="position:absolute;top:260px"></span></div><style>#child::after{position:absolute;content:"SYNTHETIC_PAINT";' +
        paint +
        ';transform:translateY(-260px)}</style>',
    );
    await page.fill('#question', '安排分工');
    await page.press('#question', 'Enter');
    await page.locator('.receipt').filter({ hasText: '正在整理分工方案' }).waitFor();
    await page.waitForTimeout(300);
    assert.equal(await page.locator('.answer').last().innerText(), '');
    release('finish-plan');
    await page.getByText('已准备好', { exact: true }).waitFor();
    await page.getByText('确认分工并发送本选区', { exact: true }).waitFor();
    const textOnly = JSON.parse(readFileSync(join(ctx.root, 'text-only.json'), 'utf8'));
    assert.deepEqual(
      textOnly.map((item) => item.type),
      ['text'],
    );
    assert.doesNotMatch(textOnly[0].text, /SYNTHETIC_PAINT|FAKE_(?:DEMO|LONG)|"evidence"|base64/);
    assert.equal(
      await page.evaluate(() => window.rawPatches.length),
      0,
      'room events must bypass raw session IPC',
    );
    const { patches, exposed } = await page.evaluate(() => ({
      patches: window.patches,
      exposed: window.exposed,
    }));
    assert.ok(patches.length >= 4 && patches.every((p) => !p.rows && p.stream.rowId));
    assert.doesNotMatch(
      JSON.stringify([patches, exposed]),
      /PRIVATE|SYNTHETIC_PAINT|assignments|"answer"|base64/,
    );
    const history = join(ctx.userData, 'profiles', 'default', 'artifact-rooms');
    const rows = readdirSync(history)
      .filter((file) => /^[a-f0-9]{64}\.json$/.test(file))
      .map((file) => JSON.parse(readFileSync(join(history, file), 'utf8')))
      .find((rows) => rows[0]?.packet);
    assert.equal(rows[0].packet.screenshot.sha256, hash);
    assert.equal('privacy' in rows[0].packet, false);
    assert.equal(rows[1].job.activities.length, 9);
    assert.match(rows[1].job.review, /Basic FAKE_REVIEW/);
    assert.ok(rows[1].job.review.includes('SECRET_KEY=FAKE_REVIEW https://alice:1234!FAKE_REVIEW@example.invalid/'));
    assert.ok(rows[1].text.includes('.sk-title SECRET_KEY=FAKE_SYNTH redis://:FAKE_PARTIAL@example.invalid:6379/0'));
    assert.ok(rows[1].text.includes('首段内容 DB_PASSWORD==FAKE_LITERAL 密码输入框'));
    for (const text of [rows[1].text, rows[1].job.review]) {
      assert.ok(text.includes(placeholder + '\n\n前<redacted>后 `<redacted>`\n\n```txt\n<redacted>\n```'));
      assert.ok(text.includes('const API_KEY: string = "FAKE_TYPED";'));
      for (const line of preserved) assert.ok(text.split('\n').includes(line), line);
      assert.ok(text.includes("https://o'brien:FAKE_URL@example.invalid/path"));
      assert.ok(text.includes('`export DB_PASSWORD=abc]FAKE_BRACKET`'));
    }
    assert.equal(rows[3].job.assignments[0].question, '复查颜色 TOKEN=FAKE_TASK');
    assert.match(rows[0].text, /API_KEY=FAKE_INPUT/);
    assert.match(rows[1].job.question, /API_KEY=FAKE_INPUT/);
    assert.match(JSON.stringify(exposed), /FAKE_INPUT/);
    assert.match(JSON.stringify(patches), /FAKE_STREAM/);
    const commands = ['rg "token" src/', gitCommand, ...cases.map(([, expected]) => expected), finalCommand];
    assert.deepEqual(
      rows[1].job.activities.filter((a) => a.kind === 'command').map((a) => a.detail).sort(),
      commands.sort(),
    );
    await page.locator('.roomItem.on').click();
    await page.locator('.workSteps summary').first().click();
    await page.locator('.workSteps[open]').filter({ hasText: finalCommand }).waitFor();
    await verifyMarkdown(page, 'reopened');
    const reopened = await page.locator('.workSteps[open]').innerText();
    for (const command of commands) assert.ok(reopened.includes(command));
    assert.doesNotMatch(reopened + JSON.stringify(rows), /PRIVATE/);
    t.diagnostic('Disk and reopened commands verified ' + JSON.stringify(commands));
    t.diagnostic('Captured overlays, clear before text-only follow-up, no raw session IPC');
    assert.equal(rows[3].text, '已准备好');
    assert.equal(rows[2].packet, undefined);
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|SYNTHETIC_PAINT/);
    t.diagnostic(
      JSON.stringify({
        hash,
        badgePixels,
        patches: patches.length,
        steps: rows[1].job.activities.map((a) => a.kind),
      }),
    );
    await quitApp(first);
    const restarted = await launchApp(ctx, { roomShell: true });
    await verifyMarkdown(restarted.page, 'restarted');
    await quitApp(restarted);
    const logs = join(ctx.userData, 'runtime', 'logs');
    for (const file of readdirSync(logs, { recursive: true, withFileTypes: true })) {
      if (file.isFile())
        assert.ok(!/FAKE_(?:DEMO|LONG)/.test(readFileSync(join(file.parentPath, file.name), 'utf8')));
    }
    assert.ok(!/FAKE_(?:DEMO|LONG)/.test(first.output.join('')));
    await leakCheck(ctx);
  },
);
