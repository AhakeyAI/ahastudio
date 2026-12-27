import { diagnoseFailure } from './support/launch-diagnostics.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';

import { join } from 'node:path';
import { addFolderViaUi, dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

spec(
  '10-artifact-room',
  'room roles, synthetic simulator, explicit crop delivery and durable recall',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, 'empty-demo');
    mkdirSync(cwd);
    writeFileSync(
      join(cwd, 'index.html'),
      readFileSync(new URL('../fixtures/room-tickets.html', import.meta.url)),
    );
    const cli = join(ctx.root, 'fixture.mjs');
    writeFileSync(
      cli,
      readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8')
        .replace("if (!process.argv.includes('app-server'))", `if (process.argv.includes('--input-format')) {
  let model = null, effort = null;
  const emit = value => console.log(JSON.stringify(value));
  for await (const line of createInterface({ input: process.stdin })) {
    const msg = JSON.parse(line);
    if (msg.type === 'control_request') {
      const req = msg.request;
      if (req.subtype === 'set_model') model = req.model;
      if (req.subtype === 'apply_flag_settings') effort = req.settings.effortLevel;
      const response = req.subtype === 'initialize'
        ? { models: [{ value: 'opus', displayName: 'Opus' }, { value: 'sonnet', displayName: 'Sonnet',
          supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] }] }
        : req.subtype === 'get_settings' ? { applied: { model: 'opus', effort: 'low' } } : {};
      emit({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response } });
    } else if (msg.type === 'user') {
      log('ROOM_DISPATCH ' + JSON.stringify(['claude', model, effort]));
      emit({ type: 'assistant', message: { id: 'fixture', role: 'assistant', content: [{ type: 'text', text: 'ROOM_REPLY' }] } });
      emit({ type: 'result', subtype: 'success' });
    }
  }
  process.exit(0);
}
if (!process.argv.includes('app-server'))`)
        .replace("reply({ thread: { id: threadId }", "if(params.config?.web_search)log('ROOM_CONFIG '+params.config.web_search+' '+params.sandbox);reply({ thread: { id: threadId }")
        .replace("const prompt = params.input", "log('ROOM_DISPATCH '+JSON.stringify(['codex',params.model,params.effort]));log('ROOM_TURN '+params.sandboxPolicy.type+' '+params.sandboxPolicy.networkAccess);const prompt = params.input")
        .replace('prompt.match(', "prompt.split('当前用户请求：').at(-1).match(")
        .replace(
          "send({ method: 'turn/completed'",
          "send({method:'item/completed',params:{threadId,turnId:turn.id,item:{id:'answer',type:'agentMessage',text:'ROOM_REPLY'}}});send({ method: 'turn/completed'",
        )
        .replace(
          "if (prompt.includes('P0C_DISPATCH')",
          "log('input '+prompt); if(params.input.some(x=>x.type==='localImage'&&existsSync(x.path)))log('crop attachment'); if (prompt.includes('P0C_DISPATCH')",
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
    symlinkSync(join(ctx.root, 'codex'), join(ctx.root, 'claude'));
    ctx.env.PATH = ctx.root + ':' + ctx.env.PATH;
    // A private SDK fixture. No adb on PATH, device, desktop or microphone access.
    ctx.env.ANDROID_SDK_ROOT = join(ctx.root, 'mock-sdk');
    mkdirSync(join(ctx.env.ANDROID_SDK_ROOT, 'platform-tools'), { recursive: true });
    writeFileSync(
      join(ctx.env.ANDROID_SDK_ROOT, 'platform-tools', 'adb'),
      [
        '#!/bin/sh',
        'case "$*" in',
        'version) echo Android-Debug-Bridge;;',
        '"-H 127.0.0.1 -P 5037 devices -l") echo "emulator-5554 device transport_id:7";;',
        '"-H 127.0.0.1 -P 5037 -t 7 emu avd name") echo PixelFixture; echo OK;;',
        '"-H 127.0.0.1 -P 5037 -t 7 shell "*) echo unsupported;;',
        '"-H 127.0.0.1 -P 5037 -t 7 exec-out screencap -p") cat "' + join(ctx.root, 'synthetic.png') + '";;',
        '*) exit 1;;',
        'esac',
      ].join('\n'),
      { mode: 0o755 },
    );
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

      const prefer = (defaultOrchestratorCli) => page.evaluate((cli) => {
        const key = 'aha.launcher.prefs';
        localStorage.setItem(key, JSON.stringify({ defaultOrchestratorCli: cli }));
        window.dispatchEvent(new StorageEvent('storage', { key }));
      }, defaultOrchestratorCli);
      const saved = await page.evaluate(() => window.vibeMeet.orchestrationSettings.set({
        agentModels: { coordinator: { cliId: 'claude', model: 'sonnet', effort: 'high', mode: 'fixed' } },
      }));
      assert.ok(saved.ok, saved.error);
      await prefer('codex');
      const dispatch = () => JSON.parse(events().split('ROOM_DISPATCH ').at(-1).split('\n')[0]);
      await panel.getByRole('button', { name: '在产物舞台预览 index.html' }).click();
      await page.locator('.art-tools').getByText('讨论室', { exact: true }).click();
      const floating = (script) =>
        first.electronApp.evaluate(
          ({ webContents }, script) =>
            webContents
              .getAllWebContents()
              .find((w) => w.getURL().endsWith('/room/dock.html'))
              .executeJavaScript(script),
          script,
        );
      const ready=()=>waitFor('room ready',()=>floating('document.querySelectorAll("#avatars button").length===3'));
      const open=async()=>{await ready();await floating('document.querySelector("#openChat").click()');await page.locator('aside #chat').waitFor()};
      const send=async(q,n)=>{
        await page.fill('#question',q);await page.press('#question','Enter');
        await waitFor('role reply',async()=>await page.locator('#messages .answer').filter({hasText:'ROOM_REPLY'}).count()===n,{timeoutMs:15000});
        await page.locator('#avatars .working').waitFor({ state: 'detached' });
      };
      await open();
      assert.equal(await page.locator('.workspace-stage-agent:visible,.stage-split-divider:visible,.room-shell').count(),0);
      await send('@设计 检查选票', 1);
      assert.deepEqual(dispatch(), ['codex', null, null]);
      await prefer('claude');
      await send('@设计 重新检查', 2);
      assert.deepEqual(dispatch(), ['claude', 'sonnet', 'high']);
      await prefer('codex');
      await send('@主助手 P0C_WRITE_direct', 3);
      assert.deepEqual(dispatch(), ['codex', null, null]);
      assert.ok(existsSync(join(cwd,'direct.txt')));
      await page.click('.closeSide');await page.getByRole('button',{name:'关闭产物'}).click();
      await waitFor('released dock',()=>first.electronApp.evaluate(({webContents})=>!webContents.getAllWebContents().some(w=>w.getURL().endsWith('/room/dock.html'))));
      const baseline = readdirSync(cwd).sort();
      const png = await page.evaluate(() => {
        const c = document.createElement('canvas');
        c.width = 240;
        c.height = 320;
        const g = c.getContext('2d');
        g.fillStyle = 'teal';
        g.fillRect(0, 0, 240, 320);
      g.fillStyle = 'white';
      g.textAlign = 'center';
      g.fillText('验证码 密码 token', 120, 160);
        return c.toDataURL().split(',')[1];
      });
      writeFileSync(join(ctx.root, 'synthetic.png'), Buffer.from(png, 'base64'));
      await panel.getByLabel('外部画面类型').selectOption('android');
      await panel.getByText('查找来源', { exact: true }).click();
      await panel.getByLabel('选择预览来源').selectOption({ index: 1 });
      const capture = (script) =>
        first.electronApp.evaluate(
          ({ webContents }, script) =>
            webContents
              .getAllWebContents()
              .find((w) => w.getURL().endsWith('/capture/index.html'))
              ?.executeJavaScript(script),
          script,
        );
      const startTime = Date.now();
      await waitFor('visible simulator host', () =>
        first.electronApp.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows()
            .flatMap((w) => w.contentView.children)
            .some(
              (view) =>
                view.webContents?.getURL().endsWith('/capture/index.html') &&
                view.getVisible() &&
                view.getBounds().width > 0 &&
                view.getBounds().height > 0,
            ),
        ),
      );
      await waitFor('isolated simulator view', () =>
        capture(
          'document.readyState==="complete" && !document.hidden && !document.querySelector("#start").disabled && document.querySelector("#start").textContent.includes("PixelFixture")',
        ),
      );
      t.diagnostic('visible and ready ms=' + (Date.now() - startTime));
      await capture('document.querySelector("#start").click()');
      await waitFor('mock frame', () => capture('document.querySelector("img").naturalWidth===240'));
      await capture('document.querySelector("#freeze").click()');
      assert.equal(await capture('document.querySelector("#freeze").textContent'),'恢复实时');
      await capture('document.querySelector("#freeze").click()');
      await page.locator('.art-tools').getByText('圈选', { exact: true }).click();
      await waitFor('ready to select', () => capture('!document.querySelector("canvas").hidden'));
      await capture(`{
       const canvas=document.querySelector('canvas'),r=canvas.getBoundingClientRect();
       canvas.setPointerCapture=()=>{};
       canvas.onpointerdown({clientX:r.left+r.width/2-20,clientY:r.top+r.height/2-20});
       canvas.onpointerup({clientX:r.left+r.width/2+20,clientY:r.top+r.height/2+20});
       if(document.querySelector('footer input') || document.querySelector('#confirm').disabled) throw Error('save unavailable');
        document.querySelector('#confirm').click()
      }`);
      await page.locator('.art-selection img').waitFor();
      const packet = await page.evaluate(() => window.latest.packet);
      assert.equal(packet.artifact.kind, 'mobile-simulator');
      assert.equal('privacy' in packet, false);
      assert.doesNotMatch(events(), /crop attachment/);
      assert.notEqual(packet.snapshotId, 'working');
      assert.ok(packet.screenshot.width < 240);
      assert.equal(packet.sceneState.sourceKind,'android');
      assert.equal(packet.sceneState.orientation,'portrait');
      await page.locator('.art-selection img').click();
      await waitFor('historical crop', () => capture('!document.querySelector("#history").hidden'));
      await capture('document.querySelector("#history").click()');
      const reopen = async () => {
        await page.locator('.art-tools').getByText('讨论室', { exact: true }).click();
        await open();
        await waitFor('history restored',async()=>(await page.locator('#messages .answer').count())>=2);
      };
      // Direct crop opens a new room and sends before a sidebar effect could run.
      await page.getByRole('button', { name: '裁片发给开发' }).click();
      await waitFor('crop opened and answered', async () =>
        (await page.locator('#messages .answer').filter({ hasText: 'ROOM_REPLY' }).count()) === 4);
      assert.deepEqual(dispatch(), ['codex', null, null]);
      assert.match(events(), /crop attachment/);
      assert.match(events(), /ROOM_CONFIG disabled read-only/);
      assert.match(events(), /ROOM_TURN readOnly false/);
      await page.locator('#avatars .working').waitFor({ state: 'detached' });
      await send('@主助手 P0C_WRITE_direct',5);
      t.diagnostic(events().split('\n').filter(line => line.includes('ROOM_DISPATCH')).join('\n'));
      assert.equal((events().match(/crop attachment/g)??[]).length,2);
      await capture('document.querySelector("#stop").click()');
      await page.evaluate(()=>window.vibeMeet.artifacts.closeRooms());
      await waitFor('closed before recall', () =>
        first.electronApp.evaluate(
          ({ webContents }) =>
            !webContents.getAllWebContents().some((w) => w.getURL().endsWith('/room/dock.html')),
        ),
      );
      await reopen();
      await page.locator('#messages .snap').first().click();await page.locator('#drawer img').waitFor();
      assert.equal(await page.getAttribute('#drawer img','src'),packet.screenshot.dataUrl);
      assert.equal(await capture('document.querySelector("#start").disabled'), true);
      assert.equal((events().match(/begin direct/g) ?? []).length, 2);
      assert.deepEqual(readdirSync(cwd).sort(), baseline);
      await page.getByRole('button', { name: '关闭产物' }).click();
      await waitFor('released', () =>
        first.electronApp.evaluate(
          ({ webContents }) =>
            !webContents.getAllWebContents().some((w) => w.getURL().endsWith('/capture/index.html')),
        ),
      );
    } catch (e) {
      t.diagnostic(events().split('\n').filter(line => line.includes('ROOM_DISPATCH')).join('\n'));
      t.diagnostic((await page.locator('#chat').innerText({timeout: 500}).catch(() => '')).slice(-350));
      await diagnoseFailure(first, e, (message) => t.diagnostic(message));
    } finally {
      const phases = first.output.join('').match(/\[capture-phase\] (?:start|first-frame|expired) \d+ \d+ (?:true|false)/g);
      t.diagnostic(JSON.stringify(phases ?? []));
    }
    await quitApp(first);
    t.diagnostic(JSON.stringify(first.lifecycle));
    await leakCheck(ctx);
  },
);
