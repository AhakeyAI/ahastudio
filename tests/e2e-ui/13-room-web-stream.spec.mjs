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
  const announcement = text.split('当前用户请求：').at(-1).match(/公告栏定位 (center|end|cover|decor|plain|edge|srgbPlain|srgbEdge|solid|transition|canvas|graze|linked|copy)/);
  const request = text.split('当前用户请求：').at(-1);
  if (request.includes('生命周期')) {
    const hash = file && createHash('sha256').update(readFileSync(file.path)).digest('hex');
    const { evidence } = JSON.parse(text.split('\n')[1]);
    const review = request.includes('只读核对选区事实');
    const action = review ? 'review' : request.includes('复查菜单') ? 'delegate' : 'ask';
    writeFileSync(join(root, action + '.json'), JSON.stringify({ hash, page: evidence?.sceneState?.pagePath }));
    if (action === 'ask') {
      item('reasoning', 'early', { summary: ['检查页面'] }, true);
      item('reasoning', 'late', { summary: [], content: ['## **核对菜单**\nPRIVATE_DETAIL'] }, true);
      item('mcpToolCall', 'mcp', { tool: 'CreateTask', arguments: { title: '复核导航', body: 'PRIVATE_ARGS' } });
      await pause('reply');
      answer = JSON.stringify({ answer: '生命周期检查完成', assignments: [{ member: 'design', question: '生命周期复查菜单' }] });
    } else answer = review ? '核对完成' : '复查完成';
  } else if (announcement) {
    answer = '已检查公告栏 ' + announcement[1];
    item('agentMessage', 'msg');
    delta(answer);
  } else if (text.split('当前用户请求：').at(-1).includes('只读核对选区事实')) {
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

async function launchWeb(ctx, cwd) {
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
  writeFileSync(join(ctx.root, 'codex'), '#!/bin/sh\nexec "' + process.execPath + '" "' + cli + '" "$@"\n', {
    mode: 0o755,
  });
  ctx.env.PATH = ctx.root + ':' + ctx.env.PATH;
  await initProfile(ctx.userData);
  const first = await launchApp(ctx, { roomShell: true });
  const { page, electronApp } = first;
  await first.cdp.send('Emulation.clearDeviceMetricsOverride');
  page.setDefaultTimeout(12000);
  const native = dialogs(first);
  await native.nextOpenDialog({ filePaths: [cwd] });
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
      const attached = debug.isAttached();
      if (!attached) debug.attach();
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
        if (!attached) debug.detach();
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
  return { first, page, electronApp, release, probe, marked, rectangle, resize, pointer, native };
}

spec(
  '13-room-web-reflow',
  'announcement selection follows sidebar reflow and historical recall',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'web');
    mkdirSync(cwd);
    writeFileSync(
      join(cwd, 'index.html'),
      `<!doctype html><meta charset="utf-8"><style>
      body { margin:0; font:18px/44px sans-serif }
      div { margin:32px 0; background:#fff1d6; text-align:center }
      #end { display:flex; justify-content:flex-end; gap:14px; padding-right:24px }
      :is([data-case="end"],[data-case="cover"],[data-case="decor"],
          [data-case="plain"],[data-case="edge"],[data-case^="srgb"],[data-case="solid"]) #end span { pointer-events:none }
      :is([data-case="plain"],[data-case="edge"],[data-case^="srgb"],[data-case="solid"]) #ticker::after {
        content:""; position:fixed; inset:108px 128px auto 0; height:44px; box-sizing:border-box;
        background:transparent; pointer-events:none; z-index:1; border-bottom:1px solid black
      }
      :is([data-case="plain"],[data-case="srgbPlain"]) #ticker::after { border:none }
      [data-case^="srgb"] #ticker::after { background:color(srgb 0 0 0 / 0) }
      [data-case="solid"] #ticker::after { background:black }
      :is([data-case="cover"],[data-case="decor"]) #end { position:relative }
      :is([data-case="cover"],[data-case="decor"]) #end::after {
        content:""; position:absolute; inset:0 128px 0 0; background:black; z-index:1; pointer-events:auto
      }
      [data-case="decor"] #end::after { background:rgba(255,255,255,0); border-bottom:1px solid black }
      #copy { display:none; width:75%; margin:30px auto; text-align:right; font:20px/30px monospace; word-break:break-all }
      [data-case="copy"] main { display:none }
      [data-case="copy"] #copy { display:block }
      @media(max-width:900px) { #copy { width:10ch } }
      [data-case="transition"] #end { transition:gap 420ms linear }
      @media(max-width:900px) { #end { gap:36px } }
      #canvas, #graze { display:none; margin:40px auto }
      canvas { background:linear-gradient(45deg, #238, #8de) }
      [data-case="canvas"] main, [data-case="graze"] main { display:none }
      [data-case="canvas"] #canvas { display:block }
      [data-case="graze"] #graze { display:flex; gap:10px; justify-content:center }
      #graze button { width:120px; height:40px }
    </style>
    <main><div id="center">新客首单立减 ¥50 / 全场满 <b>¥399</b> 包邮 <a href="#shop">即刻选购 ↗</a></div>
    <div id="end"><span>新客首单立减 ¥50 / 全场满 ¥399 包邮</span><a href="#shop">即刻选购 ↗</a></div></main>
    <a id="copy" href="#shop">abcdefghijklmnopqrstuvwx</a>
    <canvas id="canvas" width="400" height="160"></canvas>
    <section id="graze"><button>保存</button><canvas width="320" height="40"></canvas></section>
    <section id="ticker"></section>`,
    );
    const { first, page, probe, pointer, rectangle, resize, marked } = await launchWeb(ctx, cwd);
    await resize(1280);
    const edges = ['left', 'top', 'right', 'bottom'];
    await page.evaluate(() =>
      window.vibeMeet.artifactView.onState((state) => {
        if (state.packet) window.latestSelection = state;
      }),
    );
    await probe('window.resizes = 0; addEventListener("resize", () => window.resizes++)');
    const siblings = ['plain', 'edge', 'srgbPlain', 'srgbEdge', 'solid'];
    for (const id of [
      'center',
      'end',
      'cover',
      'decor',
      ...siblings,
      'transition',
      'canvas',
      'graze',
      'linked',
      'copy',
    ]) {
      const covered = id === 'cover' || id === 'solid';
      if (id === 'linked')
        await probe(`document.querySelector('#end').outerHTML =
        '<a id="end" href="#shop"><span>新客首单立减 ¥50 / 全场满 ¥399 包邮</span><span>即刻选购 ↗</span></a>'`);
      await probe(`document.body.dataset.case = "${id}"`);
      if (id.startsWith('srgb'))
        assert.equal(
          await probe('getComputedStyle(document.querySelector("#ticker"), "::after").backgroundColor'),
          'color(srgb 0 0 0 / 0)',
        );
      const media = id === 'canvas' || id === 'graze';
      // Independent geometry from the chosen characters or local intersection, never the probe's targets.
      const geometry = () =>
        probe(`(() => {
      const row = document.getElementById("${media || id === 'center' || id === 'copy' ? id : 'end'}");
      const view = { width: innerWidth, height: innerHeight, gap: getComputedStyle(row).gap };
      if (row.id === 'canvas' || row.id === 'graze') {
        const canvas = row.id === 'canvas';
        const b = (canvas ? row : row.querySelector('button')).getBoundingClientRect();
        const left = b.left + (canvas ? 160 : 0), top = b.top + (canvas ? 60 : 0);
        return { ...view, left, top, right: left + (canvas ? 80 : 135), bottom: top + 40 };
      }
      const start = row.querySelector("span")?.firstChild ?? row.firstChild;
      const range = document.createRange();
      if (row.id === 'copy') {
        range.setStart(start, 4);
        range.setEnd(start, 21);
      } else {
        range.setStart(start, start.data.indexOf("全场"));
        if (row.matches('a')) {
          const last = row.lastElementChild.firstChild;
          range.setEnd(last, last.length);
        } else range.setEndAfter(row.querySelector("a"));
      }
      if (${covered}) view.linkLeft = row.querySelector('a').getBoundingClientRect().left;
      const rects = [...range.getClientRects()];
      return { left: Math.min(...rects.map(r => r.left)), top: Math.min(...rects.map(r => r.top)),
        right: Math.max(...rects.map(r => r.right)), bottom: Math.max(...rects.map(r => r.bottom)),
        ...view };
    })()`);
      const narrow = await geometry();
      if (['end', 'cover', 'decor', ...siblings].includes(id))
        assert.equal(
          await probe('getComputedStyle(document.querySelector("#end span")).pointerEvents'),
          'none',
        );
      await page.click('#chatArea');
      await page.locator('aside[hidden]').waitFor({ state: 'attached' });
      const wide = await waitFor('room aside hidden', async () => {
        const g = await geometry();
        return g.width > narrow.width + 100 && (id !== 'transition' || g.gap === '14px') && g;
      });
      const drag =
        id === 'copy'
          ? edges.map((side, i) => (i < 2 ? Math.floor(wide[side]) - 2 : Math.ceil(wide[side]) + 2))
          : media
            ? edges.map((side) => Math.round(wide[side]))
            : [
                Math.floor(wide.left),
                Math.floor(wide.top) - 4,
                Math.ceil(wide.right) + 4,
                Math.ceil(wide.bottom) + 4,
              ];
      if (id === 'linked') [drag[1], drag[3]] = [116, 144];
      const margins = edges.map((side, i) => drag[i] - wide[side]);
      await pointer('mouseMove', drag[0], drag[1]);
      await pointer('mouseDown', drag[0], drag[1]);
      await pointer('mouseMove', drag[2], drag[3]);
      if (id === 'transition')
        await probe(
          `document.querySelector('#end').addEventListener('transitionend', () => window.gapFinished = true, {once: true})`,
        );
      await pointer('mouseUp', drag[2], drag[3]);
      await page.locator('aside:not([hidden]) #chatSelection img').waitFor();
      const original = await page.getAttribute('#chatSelection img', 'src');
      const assertGeometry = async (stage) => {
        const expected = await waitFor('room aside restored', async () => {
          const g = await geometry();
          return g.width === narrow.width && (id !== 'transition' || g.gap === '36px') && g;
        });
        if (id === 'transition' && stage === 'restored') {
          const count = await probe('window.resizes');
          await page.waitForTimeout(240);
          assert.equal(await probe('window.gapFinished'), true);
          assert.equal(await probe('window.resizes'), count, 'settling the gap needs no further resize');
        }
        await probe(
          'new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))',
        );
        const { rect, color } = await rectangle();
        const wanted = edges.map((side, i) => expected[side] + margins[i]);
        if (covered) wanted[0] = expected.linkLeft - 8;
        const errors = edges.map((side, i) => rect[side] - wanted[i]);
        const { selection, screenshot } = await page.evaluate(() => window.latestSelection.packet);
        const { x, y, width, height } = selection.rect;
        const crop = [x, y, x + width, y + height];
        const cropExpected = stage === 'restored' ? drag : wanted;
        const pixels = [screenshot.width, screenshot.height];
        const dpr = await probe('devicePixelRatio');
        t.diagnostic(
          JSON.stringify({ id, stage, wide, drag, expected, wanted, rect, errors, crop, pixels, dpr }),
        );
        if (covered) {
          assert.deepEqual(
            selection.items.map((item) => item.role),
            ['A'],
          );
          assert.doesNotMatch(JSON.stringify(selection), /全场|包邮|新客|SPAN/);
        } else if (siblings.includes(id)) {
          assert.deepEqual(
            selection.items.map((item) => item.role),
            ['SPAN', 'A'],
          );
          assert.deepEqual(
            selection.tracking.leaves.map((leaf) => leaf.kind),
            ['text', 'element'],
          );
        }
        assert.ok(
          crop.every((v, i) => Math.abs(v - cropExpected[i]) <= 1),
          JSON.stringify(crop),
        );
        assert.equal(await page.getAttribute('#chatSelection img', 'src'), screenshot.dataUrl);
        // Independently round the intended CSS crop inward before scaling to physical PNG pixels.
        const bytes = Buffer.from(screenshot.dataUrl.split(',')[1], 'base64');
        assert.equal(createHash('sha256').update(bytes).digest('hex'), screenshot.sha256);
        for (const i of [0, 1]) {
          const cssSize = Math.floor(cropExpected[i + 2]) - Math.ceil(cropExpected[i]);
          assert.equal(bytes.readUInt32BE(16 + i * 4), pixels[i]);
          assert.ok(Math.abs(pixels[i] - dpr * cssSize) <= 1);
        }
        assert.match(color, /82, 97, 239/);
        assert.ok(
          errors.every((e) => Math.abs(e) <= 1),
          JSON.stringify(errors),
        );
        assert.ok(
          rect.left >= 0 && rect.top >= 0 && rect.right <= expected.width && rect.bottom <= expected.height,
        );
      };
      await assertGeometry('restored');
      if (!media && id !== 'copy') assert.match(await page.locator('#chatSelection').innerText(), /即刻选购/);
      await page.click('#chatLocate');
      await page.locator('#drawer img').waitFor();
      assert.equal(await page.getAttribute('#drawer img', 'src'), original);
      await page.keyboard.press('Escape');
      await page.fill('#question', '@阿澈 公告栏定位 ' + id);
      await page.press('#question', 'Enter');
      await page
        .locator('.answer')
        .filter({ hasText: '已检查公告栏 ' + id })
        .waitFor();
      assert.equal(await page.locator('#chatSelection').count(), 0);
      await waitFor('selection cleared', async () => !(await marked()));
      const row = page.locator('.question').filter({ hasText: '公告栏定位 ' + id });
      const checkOriginal = async () => {
        await row.locator('.snap img').click();
        await page.locator('#drawer img').waitFor();
        assert.equal(await page.getAttribute('#drawer img', 'src'), original);
        await page.keyboard.press('Escape');
      };
      await checkOriginal();
      await row.locator('..').getByRole('button', { name: '定位', exact: true }).click();
      await page.locator('#chatSelection img').waitFor();
      await assertGeometry('recalled');
      if (id === 'end') {
        // An existing multi-target history must also drop newly covered text.
        await probe('document.body.dataset.case="cover"');
        const link = await probe('document.querySelector("#end a").getBoundingClientRect().toJSON()');
        await waitFor('only the uncovered link stays marked', async () => {
          const { rect } = await rectangle();
          return rect.left >= link.left - 8 && rect.left <= link.left && rect.right === link.right + 4;
        });
        await page.click('#chatClear');
        await waitFor('selection cleared', async () => !(await marked()));
        await row.locator('..').getByRole('button', { name: '定位', exact: true }).click();
        await page.locator('#chatSelection img').waitFor();
        const packet = await page.evaluate(() => window.latestSelection.packet);
        assert.deepEqual(
          packet.selection.items.map((item) => item.role),
          ['A'],
        );
        assert.deepEqual(
          packet.selection.tracking.leaves.map((leaf) => leaf.kind),
          ['element'],
        );
        assert.match(packet.label, /^即刻选购 ↗$/);
      }
      if (id === 'canvas') {
        const legacy = await page.evaluate(() => {
          const { instanceId, packet } = window.latestSelection;
          const { kind, anchor, items } = packet.selection;
          return window.vibeMeet.artifactView.command({
            instanceId,
            op: 'recall',
            value: {
              kind,
              anchor,
              label: packet.label,
              items: items.map(({ id, key, role }) => ({ id, key, role })),
              offset: { x: 160, y: 60, width: 80, height: 40 },
            },
          });
        });
        assert.ok(legacy.ok && legacy.result, JSON.stringify(legacy));
        await page.waitForFunction(() => !!window.latestSelection.packet.selection.offset);
        await page.locator('#chatSelection img').waitFor();
        await assertGeometry('legacy');
      }
      await checkOriginal();
      await page.click('#chatClear');
      await waitFor('selection cleared', async () => !(await marked()));
      const history = join(ctx.userData, 'profiles', 'default', 'artifact-rooms');
      const saved = readdirSync(history)
        .filter((file) => /^[a-f0-9]{64}\.json$/.test(file))
        .flatMap((file) => JSON.parse(readFileSync(join(history, file), 'utf8')))
        .find((row) => row.packet && row.text.endsWith('公告栏定位 ' + id)).packet;
      const hash = createHash('sha256')
        .update(Buffer.from(original.split(',')[1], 'base64'))
        .digest('hex');
      assert.equal(saved.screenshot.dataUrl, original);
      assert.equal(saved.screenshot.sha256, hash);
      assert.deepEqual(saved.selection.rect, {
        x: drag[0],
        y: drag[1],
        width: drag[2] - drag[0],
        height: drag[3] - drag[1],
      });
      const { leaves } = saved.selection.tracking;
      if (media) {
        assert.equal(leaves.length, id === 'canvas' ? 1 : 2);
        assert.equal(leaves.at(-1).part.width, id === 'canvas' ? 80 / 400 : 5 / 320);
      } else if (covered) {
        assert.deepEqual(
          leaves.map((leaf) => leaf.kind),
          ['element'],
        );
        assert.match(saved.label, /^即刻选购 ↗$/);
      } else if (id === 'copy') {
        assert.equal(leaves.length, 1);
        assert.deepEqual(
          leaves[0].runs.map(({ start, end }) => [start, end]),
          [[4, 21]],
        );
        await probe('document.querySelector("#copy").firstChild.data="ABCDEFGHIJKLMNOPQRSTUVWX"');
        await row.locator('..').getByRole('button', { name: '定位', exact: true }).click();
        await page.getByText('未找到历史选区，请重新框选', { exact: false }).first().waitFor();
        assert.equal(await marked(), false);
        await checkOriginal();
      } else {
        assert.deepEqual(
          leaves.map((leaf) => leaf.kind),
          id === 'center'
            ? ['text', 'text', 'element']
            : id === 'linked'
              ? ['text', 'text']
              : ['text', 'element'],
        );
        assert.deepEqual(
          leaves[0].runs.map((run) => run.child),
          id === 'center' ? [0, 2] : [0],
        );
        assert.equal(leaves[0].runs[0].start, '新客首单立减 ¥50 / '.length);
      }
      t.diagnostic(id + ' original PNG ' + hash);
    }
    await quitApp(first);
    await leakCheck(ctx);
  },
);

// Exercise the installed probe at exact CSS widths, independent of the room's sidebar dimensions.
spec(
  '13-room-web-geometry',
  'web geometry at 1200 and 800 with wrapping, clipping and missing targets',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'web');
    mkdirSync(cwd);
    writeFileSync(
      join(cwd, 'index.html'),
      `<!doctype html><meta charset="utf-8">
    <style>
      body { margin:0 }
      #row { display:flex; justify-content:center; gap:20px; margin-top:40px }
      button { box-sizing:border-box; width:120px; height:40px }
      #copy { display:block; height:auto; padding:0; border:0; margin:30px auto; width:75%; text-align:right; font:20px/30px monospace; word-break:break-all }
      #blank { width:50%; height:100px; margin:auto }
      body[class^="tick"] #ticker::after, body[class^="footer"] footer::after {
        content:""; position:fixed; inset:20px 0 auto; height:70px;
        box-sizing:border-box; background:transparent; pointer-events:none; z-index:1 }
      body.tickEdge #ticker::after { border-bottom:1px solid black }
      body.tickBorder #ticker::after { border-bottom:70px solid black }
      body.footerSrgb footer::after { background:color(srgb 0 0 0 / 0) }
      body.tickSolid #ticker::after, body.footerSolid footer::after { background:black }
      @media(max-width:900px) {
        #row { flex-direction:row-reverse; gap:60px }
        #copy { width:10ch }
      }
      @media(max-width:700px) { #row { display:none } }
    </style>
    <section id="row" data-aha-key="group"><button><span>保存</span><svg width="8" height="8"></svg></button><canvas width="80" height="40"></canvas></section>
    <button id="copy">abcdefghijklmnopqrstuvwx</button><section id="blank"></section>`,
    );
    const { first, electronApp, probe, pointer, marked, rectangle } = await launchWeb(ctx, cwd);
    const width = async (w) => {
      await electronApp.evaluate(async ({ webContents }, width) => {
        const debug = webContents
          .getAllWebContents()
          .find((w) => w.getURL().startsWith('http://127.0.0.1:')).debugger;
        if (!debug.isAttached()) debug.attach();
        await debug.sendCommand('Emulation.setDeviceMetricsOverride', {
          width,
          height: 750,
          deviceScaleFactor: 1,
          mobile: false,
        });
      }, w);
      await waitFor('viewport ' + w, async () => (await probe('innerWidth')) === w);
    };
    const call = (op, data) =>
      electronApp.evaluate(
        ({ webContents }, args) =>
          webContents
            .getAllWebContents()
            .find((w) => w.getURL().startsWith('http://127.0.0.1:'))
            .executeJavaScriptInIsolatedWorld(1012, [{ code: 'ahaFocus(...' + JSON.stringify(args) + ')' }]),
        [op, data],
      );
    async function drag(x, y, right, bottom) {
      await call('mode', 'area');
      await pointer('mouseDown', x, y);
      await pointer('mouseMove', right, bottom);
      await pointer('mouseUp', right, bottom);
      const picked = await waitFor('probe returned selection', () => call('poll'));
      assert.ok(picked.tracking, JSON.stringify(picked));
      assert.equal(await call('highlight', { id: 'selection' }), true);
      return picked;
    }
    const check = async (what, expected) => {
      const measured = await waitFor(
        what,
        async () => {
          const { rect } = await rectangle();
          const errors = ['left', 'top', 'right', 'bottom'].map((edge, i) => rect[edge] - expected[i]);
          assert.ok(
            errors.every((n) => Math.abs(n) <= 0.5),
            JSON.stringify({ expected, rect, errors }),
          );
          return { expected, errors };
        },
        { timeoutMs: 4000 },
      );
      t.diagnostic(what + ' ' + JSON.stringify(measured));
    };
    await width(1200);
    const centered = await drag(486, 36, 714, 84);
    assert.deepEqual(
      centered.items.map((item) => item.role),
      ['BUTTON', 'CANVAS'],
    );
    assert.equal(centered.anchor, 'BUTTON:保存');
    await width(800);
    await check('center reversed flex', [266, 36, 534, 84]);
    assert.deepEqual((await call('measure')).r, centered.r);
    await width(680);
    await waitFor('breakpoint hides both', async () => !(await marked()));
    await width(800);
    await check('breakpoint restored', [266, 36, 534, 84]);
    const legacy = await call('resolve', {
      kind: centered.kind,
      anchor: centered.anchor,
      label: '保存',
      items: [centered.items[0]],
      offset: { x: -4, y: -4, width: 128, height: 48 },
    });
    assert.deepEqual(legacy.r, { x: 406, y: 36, width: 128, height: 48 });
    const padded = await call('resolve', { ...legacy, offset: { x: -20, y: -15, width: 160, height: 70 } });
    assert.deepEqual(padded.r, { x: 390, y: 25, width: 160, height: 70 });
    await call('highlight', { id: 'selection' });
    await check('legacy offsets preserve large margins', [390, 25, 550, 95]);
    const recalled = await call('resolve', centered);
    assert.deepEqual(recalled.r, { x: 266, y: 36, width: 268, height: 48 });
    await call('highlight', { id: 'selection' });
    await check('recalled after flex reversal', [266, 36, 534, 84]);
    await probe('document.querySelector("canvas").style.visibility="hidden"');
    await check('only button remains', [406, 36, 534, 84]);
    const single = await call('resolve', centered);
    assert.equal(single.items.length, 1);
    assert.deepEqual(single.r, { x: 406, y: 36, width: 128, height: 48 });
    await call('highlight', { id: 'selection' });
    await probe('document.querySelector("button").style.cssText="position:fixed;top:-10px;left:-20px"');
    await check('top left clipped', [0, 0, 104, 34]);
    await probe('document.querySelector("button").style.cssText="position:fixed;right:-20px;bottom:-10px"');
    const h = await probe('innerHeight');
    await check('bottom right clipped', [696, h - 34, 800, h]);
    await probe('document.querySelector("#row button").remove()');
    await waitFor('all leaves gone', async () => !(await marked()));
    assert.equal(await call('resolve', centered), null);
    assert.equal(await marked(), false);
    await call('clear');
    await width(1200);
    const text = () =>
      probe(`(() => {
    const n = document.querySelector('#copy').firstChild, r = document.createRange();
    r.setStart(n, 4); r.setEnd(n, 21);
    const { left, top, right, bottom } = r.getBoundingClientRect();
    return [left, top, right, bottom];
  })()`);
    const wide = await text();
    const crop = wide.map((n, i) => (i < 2 ? Math.floor(n) - 2 : Math.ceil(n) + 2));
    const selection = await drag(...crop);
    assert.deepEqual(
      selection.items.map((item) => item.role),
      ['BUTTON'],
    );
    const [run] = selection.tracking.leaves[0].runs;
    assert.deepEqual([run.child, run.start, run.end], [0, 4, 21]);
    await probe('document.querySelector("#copy").style.width="75%"');
    await width(800);
    await check(
      'right aligned range',
      (await text()).map((v, i) => v + crop[i] - wide[i]),
    );
    await probe('document.querySelector("#copy").style.width=""');
    const wrapped = await text();
    assert.ok(wrapped[3] - wrapped[1] > 60);
    await check(
      'range wrapped across three lines',
      wrapped.map((v, i) => v + crop[i] - wide[i]),
    );
    const buttonRecall = await call('resolve', selection);
    assert.deepEqual(buttonRecall.tracking, selection.tracking);
    await call('highlight', { id: 'selection' });
    await check(
      'recalled button text',
      wrapped.map((v, i) => v + crop[i] - wide[i]),
    );
    await probe('document.querySelector("#copy").firstChild.data="abcdefghijklmnopqrstuvwx".toUpperCase()');
    assert.equal(await call('resolve', selection), null);
    assert.equal(await marked(), false);
    await width(1200);
    const blankY = () => probe('document.querySelector("#blank").getBoundingClientRect().y');
    const y = await blankY();
    const blank = await drag(450, y + 20, 600, y + 60);
    assert.equal(blank.tracking.leaves[0].kind, 'space');
    await width(800);
    const top = await blankY();
    await check('normalized blank area', [300, top + 20, 400, top + 60]);
    const area = await call('resolve', blank);
    assert.deepEqual(area.r, { x: 300, y: top + 20, width: 100, height: 40 });
    await call('highlight', { id: 'selection' });
    await probe('dispatchEvent(new Event("pagehide"))');
    await width(1200);
    assert.equal(await marked(), false);
    assert.equal(await call('valid'), false);

    // A small decoration outside the drag leaves the pointer-transparent text visible.
    await probe(`document.body.innerHTML =
      '<section style="pointer-events:none;margin:40px"><span>继承文字</span></section><aside hidden></aside><section id="ticker"></section><footer></footer>';
      document.head.insertAdjacentHTML('beforeend','<style>span::before{content:"";position:fixed;left:0;top:0;width:4px;height:4px;background:black}aside,body.blocked::after,body.direct span::after{content:"";position:fixed;inset:0;z-index:2;background:black}</style>')`);
    const bounds = await probe('document.querySelector("span").getBoundingClientRect().toJSON()');
    const inheritedDrag = [bounds.left, bounds.top, bounds.right, bounds.bottom].map((n, i) =>
      i < 2 ? Math.floor(n) - 2 : Math.ceil(n) + 2,
    );
    const inherited = await drag(...inheritedDrag);
    assert.equal(inherited.items[0].label, '继承文字');
    assert.equal(inherited.tracking.leaves[0].kind, 'text');
    await check('inherited pointer-events:none', inheritedDrag);
    // Toggle the same sibling while the original text is highlighted.
    for (const state of ['tickPlain', 'tickEdge', 'footerSrgb']) {
      await probe(`document.body.className="${state}";
        new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))`);
      if (state === 'footerSrgb')
        assert.equal(
          await probe('getComputedStyle(document.querySelector("footer"), "::after").backgroundColor'),
          'color(srgb 0 0 0 / 0)',
        );
      await check(state + ' visible', inheritedDrag);
      const current = await drag(...inheritedDrag);
      assert.equal(current.label, inherited.label);
      assert.deepEqual(current.tracking, inherited.tracking);
      const history = await call('resolve', inherited);
      assert.equal(history.label, '继承文字');
      assert.deepEqual(history.tracking, inherited.tracking);
      await call('highlight', { id: 'selection' });
      await check(state + ' history', inheritedDrag);
    }
    for (const cover of [
      'footerSolid',
      'aside',
      'aside with pointer-events:none',
      'body::after',
      'span::after',
      'tickSolid',
      'tickBorder',
    ]) {
      const cssClass = { 'body::after': 'blocked', 'span::after': 'direct' }[cover] ?? cover;
      const show = cover.startsWith('aside')
        ? `document.querySelector("aside").style.pointerEvents="${cover === 'aside' ? 'auto' : 'none'}";document.querySelector("aside").hidden=false`
        : `document.body.className="${cssClass}"`;
      const hide = 'document.body.className="";document.querySelector("aside").hidden=true';
      await probe(show);
      await waitFor('opaque cover hides range', async () => !(await marked()));
      await probe(hide);
      await check(cover + ' removed', inheritedDrag);
      await probe(show);
      assert.equal(await call('resolve', inherited), null);
      assert.equal(await marked(), false);
      for (let i = 0; i < 2; i++) {
        const covered = await drag(...inheritedDrag);
        assert.doesNotMatch(JSON.stringify(covered), /继承文字/);
        assert.deepEqual(
          covered.tracking.leaves.map((leaf) => leaf.kind),
          ['space'],
        );
        const history = await call('resolve', covered);
        assert.ok(history);
        assert.doesNotMatch(JSON.stringify(history), /继承文字/);
        assert.equal(history.tracking.leaves[0].kind, 'space');
        await call('clear');
        assert.equal(await marked(), false);
      }
      await probe(hide);
      assert.deepEqual((await call('resolve', inherited)).tracking, inherited.tracking);
      await call('highlight', { id: 'selection' });
      await check(cover + ' history restored', inheritedDrag);
    }

    // The large button's label is outside this drag. Its empty portion still scales locally.
    for (const tag of ['img', 'video', 'svg', 'input', 'button']) {
      await call('clear');
      await width(1052);
      await probe(
        `document.body.innerHTML = '<${tag} style="display:block;box-sizing:border-box;margin:40px auto;width:400px;height:160px;background:navy;text-align:left">${tag === 'button' ? '局部按钮' : ''}</${tag}>'`,
      );
      const part = await drag(486, 100, 566, 140);
      assert.deepEqual(part.tracking.leaves[0].part, { x: 0.4, y: 0.375, width: 0.2, height: 0.25 });
      await width(681);
      await check(tag + ' local intersection', [300.5, 100, 380.5, 140]);
      assert.deepEqual((await call('resolve', part)).r, { x: 300.5, y: 100, width: 80, height: 40 });
      await call('highlight', { id: 'selection' });
    }
    await probe('document.querySelector("button").style.width="200px"');
    await check('local crop scales with control', [320.5, 100, 360.5, 140]);

    // Check an intermediate frame and the final positions without another resize.
    await probe(`document.head.insertAdjacentHTML('beforeend', '<style>@keyframes shift {0%,15%{transform:none}20%,80%{transform:translateX(32px)}100%{transform:translateX(64px)}}</style>');
      document.querySelector('button').style.animation = 'shift 1s linear forwards'`);
    await check('CSS animation moving', [352.5, 100, 392.5, 140]);
    await check('CSS animation finished', [384.5, 100, 424.5, 140]);
    await probe('document.querySelector("button").style.animation="shift 1s linear infinite"');
    await check('CSS animation restarted', [352.5, 100, 392.5, 140]);
    await probe('document.querySelector("button").getAnimations()[0].cancel()');
    await check('CSS animation cancelled', [320.5, 100, 360.5, 140]);
    await call('clear');
    assert.equal(await marked(), false);
    await electronApp.evaluate(({ webContents }) =>
      webContents
        .getAllWebContents()
        .find((w) => w.getURL().startsWith('http://127.0.0.1:'))
        .debugger.detach(),
    );
    await quitApp(first);
    await leakCheck(ctx);
  },
);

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
    const { first, page, electronApp, release, probe, marked, rectangle, resize, pointer } = await launchWeb(ctx, cwd);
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
    const expectCrop = async (covered = false) => {
      await page.locator('#error, #chatSelection img').first().waitFor();
      assert.deepEqual(await page.locator('#error').allInnerTexts(), []);
      assert.ok(await marked());
      assert.doesNotMatch(await page.locator('#chatSelection').innerText(), /HIDDEN_VALUE|PRIVATE/);
      if (covered) assert.doesNotMatch(await page.locator('#chatSelection').innerText(), /确认支付/);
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
    const captureOverlay = async (html, covered = false) => {
      await probe("document.body.insertAdjacentHTML('beforeend'," + JSON.stringify(html) + ')');
      await drag(16, 114);
      await expectCrop(covered);
    };
    const paint =
      'left:25px;top:34px;width:110px;height:50px;background:#ff00ff;z-index:10;pointer-events:none';
    await probe("document.querySelector('#ticker').setAttribute('data-private','')");
    await captureOverlay(
      '<style id="paint">#ticker[data-private]::before{content:"SYNTHETIC_PAINT";position:fixed;' +
        paint +
        '}</style>',
      true,
    );
    await probe("document.querySelector('#paint').remove()");
    await captureOverlay(
      '<style id="paint">#ticker[data-private]::after{content:"";position:fixed;' + paint + '}</style>',
      true,
    );
    await probe(
      "document.querySelector('#ticker').removeAttribute('data-private');document.querySelector('#paint').remove()",
    );
    await captureOverlay(
      '<div data-sensitive id="shadow" style="position:absolute;top:260px;text-shadow:0 -220px magenta">SYNTHETIC_PAINT</div>',
    );
    // Keep the badge in the provider crop and the payment button visible beside it.
    await probe(`document.querySelector('#shadow').remove();
      document.querySelector('#ticker').setAttribute('data-private','');
      document.head.insertAdjacentHTML('beforeend','<style>#ticker::before{content:"";position:fixed;${paint};left:260px}</style>')`);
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

spec('13-room-selection-lifecycle', 'web crop survives real navigation, Esc and cancellation, then travels with its own job', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
  const cwd = join(ctx.root, 'site');
  const dist = join(cwd, 'dist');
  mkdirSync(dist, { recursive: true });
  const style = '<meta charset="utf-8"><style>body{margin:20px;font:16px system-ui}#card{position:fixed;top:90px;left:30px;width:180px;height:60px}</style>';
  writeFileSync(join(dist, 'index.html'), style + `
    <button id="toggle" onclick="card.hidden=!card.hidden">菜单</button>
    <a id="hash" href="#menu">锚点</a>
    <button id="push" onclick="history.pushState({},'', '/detail')">详情</button>
    <button id="replace" onclick="history.replaceState({},'', '/list')">列表</button>
    <button id="rebuild" onclick="card.replaceWith(card.cloneNode(true))">重建</button>
    <a id="next" href="/next.html">下一页</a>
    <button id="card">菜单动作</button>`);
  writeFileSync(join(dist, 'next.html'), style + '<button id="card">别的区域</button>');
  const { first, page, electronApp, release, probe, marked, pointer, native } = await launchWeb(ctx, cwd);
  const shot = async (name) => {
    const dir = process.env.AHA_ROOM_SHOTS;
    if (!dir) return;
    mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: join(dir, '13-' + name + '.png') });
    const png = await electronApp.evaluate(async ({ webContents }) => {
      const wc = webContents.getAllWebContents().find(w => w.getURL().startsWith('http://127.0.0.1:'));
      return (await wc.capturePage()).toPNG().toString('base64');
    });
    writeFileSync(join(dir, '13-' + name + '-web.png'), Buffer.from(png, 'base64'));
  };
  await page.evaluate(() => {
    window.changes = [];
    window.vibeMeet.artifactView.onState((s) => {
      if ('packet' in s) {
        window.changes.push(s.packet?.token ?? null);
        window.focusState = s;
      }
    });
  });
  const selection = page.locator('#chatSelection');
  const token = () => page.evaluate(() => window.focusState?.packet?.token);
  const click = async (id) => {
    const { x, y, width, height } = await probe('document.getElementById("' + id + '").getBoundingClientRect().toJSON()');
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp'])
      await pointer(type, Math.round(x + width / 2), Math.round(y + height / 2));
  };
  const drag = async (escape = false) => {
    const before = await token();
    await page.click('#chatArea');
    await page.locator('#cancelSelection').waitFor();
    await waitFor('area cursor', async () => await probe('document.documentElement.style.cursor') === 'crosshair');
    await pointer('mouseMove', 24, 84);
    await pointer('mouseDown', 24, 84);
    await pointer('mouseMove', 216, 156);
    if (escape) await electronApp.evaluate(({ webContents }) => {
      const wc = webContents.getAllWebContents().find(w => w.getURL().startsWith('http://127.0.0.1:'));
      for (const type of ['keyDown', 'keyUp']) wc.sendInputEvent({ type, keyCode: 'Escape' });
    });
    await pointer('mouseUp', 216, 156);
    await page.locator('aside:not([hidden]) #chatSelection img').waitFor();
    if (!escape) await waitFor('new packet', async () => !!await token() && (await token()) !== before);
    await waitFor('blue frame', marked);
    await page.waitForTimeout(380);
  };
  await drag();
  const original = await token();
  const image = await page.getAttribute('#chatSelection img', 'src');
  const hash = createHash('sha256').update(Buffer.from(image.split(',')[1], 'base64')).digest('hex');
  assert.match(await selection.innerText(), /菜单动作/);
  assert.equal(await page.evaluate(() => window.focusState.packet.sceneState.pagePath), 'dist/index.html');
  await shot('selected');
  await page.evaluate(() => { window.changes = []; });
  await click('toggle');
  await waitFor('hidden menu', async () => !(await marked()));
  await click('toggle');
  await waitFor('reopened menu', marked);
  await drag(true);
  assert.equal(await token(), original);
  for (const [id, suffix] of [['hash', '#menu'], ['push', '/detail'], ['replace', '/list']]) {
    await click(id);
    await waitFor('route ' + suffix, async () => (await probe('location.href')).endsWith(suffix));
    await page.waitForTimeout(1100);
    assert.ok(await marked());
    assert.equal(await token(), original);
  }
  await click('rebuild');
  await waitFor('old DOM removed', async () => !(await marked()));
  const locate = async () => {
    await page.click('#chatLocate');
    await page.locator('#drawer img').waitFor();
    assert.equal(await page.getAttribute('#drawer img', 'src'), image);
    await page.keyboard.press('Escape');
  };
  await locate();
  await waitFor('rebuilt menu located', marked);
  await click('next');
  await waitFor('next document mounted', async () => (await probe('document.body.innerText')).includes('别的区域') &&
    await page.evaluate(() => window.focusState.ready));
  await locate();
  await page.waitForTimeout(1100);
  assert.equal(await marked(), false);
  assert.ok((await page.evaluate(() => window.changes)).every(value => value === original));
  assert.equal(await page.getAttribute('#chatSelection img', 'src'), image);
  await shot('after-navigation');
  await page.selectOption('#approval', 'confirm');
  await native.nextMessageBox({ match: '确认发送给', button: '取消' });
  await page.fill('#question', '生命周期检查');
  await page.press('#question', 'Enter');
  await page.locator('#error').filter({ hasText: '取消' }).waitFor();
  assert.equal(await token(), original);
  assert.equal(existsSync(join(ctx.root, 'ask.json')), false);
  await native.nextMessageBox({ match: '确认发送给', button: '发送' });
  await page.press('#question', 'Enter');
  await selection.waitFor({ state: 'detached' });
  const receipt = async (name) => {
    const path = join(ctx.root, name + '.json');
    await waitFor('received ' + name, () => existsSync(path));
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { hash, page: 'dist/index.html' });
  };
  await receipt('ask');
  const work = page.locator('.workSteps[open]');
  await work.getByText(/创建任务.*复核导航/).waitFor();
  assert.equal(await work.locator('[data-kind=reasoning]').count(), 1);
  assert.match(await work.innerText(), /核对菜单/);
  assert.doesNotMatch(await work.innerText(), /PRIVATE/);
  await shot('in-flight');
  await drag();
  const next = await token();
  assert.notEqual(next, original);
  assert.match(await selection.innerText(), /别的区域/);
  release('reply');
  await page.getByText('生命周期检查完成', { exact: true }).waitFor();
  await page.locator('.job .receipt').waitFor({ state: 'detached' });
  assert.equal(await token(), next);
  assert.ok(await marked());
  await shot('new-selection');
  await page.click('#chatClear');
  await selection.waitFor({ state: 'detached' });
  await waitFor('explicit clear', async () => !(await marked()));
  for (const [button, action, label] of [
    ['独立核对选区', 'review', '独立核对'],
    ['确认分工并发送本选区', 'delegate', '复查完成'],
  ]) {
    await native.nextMessageBox({ match: '确认发送给', button: '发送' });
    await page.getByRole('button', { name: button }).click();
    await receipt(action);
    await page.getByText(new RegExp(label)).first().waitFor();
    assert.match((await native.calls()).at(-1).detail, /选区：菜单动作/);
    assert.equal(await selection.count(), 0);
    assert.equal(await marked(), false);
  }
  await page.locator('.job .receipt').first().waitFor({ state: 'detached' });
  assert.doesNotMatch(await page.locator('#chat').innerText(), /现场已变化|选区已失效|PRIVATE/);
  t.diagnostic('Esc, toggle, hash, push, replace, detached DOM, next document, cancellation, new crop, clear and three identical PNG deliveries ' + hash);
  await native.assertClean();
  await shot('follow-ups');
  await page.selectOption('#approval', 'auto');
  writeFileSync(join(dist, 'index.html'), '<body>构建源文件已变化</body>');
  await page.getByRole('button', { name: '确认分工并发送本选区' }).click();
  await page.locator('#error').filter({ hasText: '选区已失效' }).waitFor();
  assert.equal(await page.locator('.job').count(), 2);
  t.diagnostic('Changed build source rejected after active selection had cleared');
  await quitApp(first);
  await leakCheck(ctx);
});
