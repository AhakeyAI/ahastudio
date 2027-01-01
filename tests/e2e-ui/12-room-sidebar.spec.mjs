import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';

spec(
  '12-room-sidebar',
  'room sidebar, selection, attachments, parallel roles and native confirmation',
  async (t, ctx) => {
    if (process.platform === 'win32') return t.skip('POSIX CLI fixture');
    const cwd = join(ctx.root, '潮汐音乐节');
    mkdirSync(cwd);
    writeFileSync(
      join(cwd, 'index.html'),
      readFileSync(new URL('../fixtures/room-tickets.html', import.meta.url)),
    );
    const cli = join(ctx.root, 'fixture.mjs');
    writeFileSync(
      cli,
      readFileSync(new URL('./support/folder-cli.mjs', import.meta.url), 'utf8')
        .replace(
          'reply({ turn });',
          "const question = params.input.find(x => x.type === 'text').text.split('当前用户请求：').at(-1).split('\\n')[0];" +
          "if (['看配色','查计算边界'].includes(question)) {" +
          "writeFileSync(join(root, 'pending-' + question), '');" +
          "for (let i = 0; !existsSync(join(root, 'accept-' + question)); i++) {" +
          "if (i === 800) throw Error('Missing test acknowledgement'); await delay(25); }" +
          '} reply({ turn });',
        )
        .replace(
          'if (prompt.includes',
          "log('DISPATCH '+JSON.stringify([prompt.split('当前用户请求：').at(-1).split('\\n\\n[Attached ')[0],params.sandboxPolicy?.type,params.sandboxPolicy?.networkAccess]));if (prompt.includes",
        )
        .replace(
          "send({ method: 'turn/completed'",
          "await delay(2600);send({method:'item/completed',params:{threadId,turnId:turn.id,item:{id:'answer',type:'agentMessage',text:'本地回归测试 · '+prompt.split('当前用户请求：').at(-1).split('\\n\\n[Attached ')[0]}}});send({ method: 'turn/completed'",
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
    const first = await launchApp(ctx, { roomShell: true }),
      { page, electronApp, cdp } = first,
      native = dialogs(first);
    page.setDefaultTimeout(12000);
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    const dir = process.env.AHA_ROOM_SHOTS;
    if (dir) mkdirSync(dir, { recursive: true });
    const windowId = await electronApp.evaluate(({ BrowserWindow }, visible) => {
      const win = BrowserWindow.getAllWindows()[0];
      if (visible) {
        win.show();
        win.focus();
      }
      return win.getMediaSourceId().split(':')[1];
    }, !!dir);
    const shot = async (name) => {
      if (!dir || process.platform !== 'darwin') return;
      await page.waitForTimeout(550);
      execFileSync('/usr/sbin/screencapture', ['-x', '-o', '-l', windowId, join(dir, name + '.png')]);
    };
    const dock = (selector) =>
      electronApp.evaluate(async ({ BrowserWindow }, selector) => {
        const view = BrowserWindow.getAllWindows()[0].contentView.children.find((v) =>
          v.webContents.getURL().endsWith('/room/dock.html'),
        );
        if (!view) return null;
        if (selector)
          await view.webContents.executeJavaScript(
            'document.querySelector(' + JSON.stringify(selector) + ').click()',
          );
        return { ...view.getBounds(), visible: view.getVisible() };
      }, selector);
    const size = async (width, height) =>
      electronApp.evaluate(
        ({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setContentSize(w, h),
        [width, height],
      );
    const check = async () =>
      assert.ok(
        await page.evaluate(() => {
          const el = document.querySelector('#chat'),
            r = el.getBoundingClientRect(),
            bar = document.querySelector('#composeBar').getBoundingClientRect();
          return (
            r.width >= 322 &&
            bar.height <= 31 &&
            document.querySelector('#stage').getBoundingClientRect().right <= r.left &&
            [...document.querySelectorAll('#composeBar button,#composeBar select,#avatars button')].every(
              (b) => {
                const rect = b.getBoundingClientRect();
                return (
                  rect.width &&
                  rect.left >= r.left &&
                  rect.right <= r.right &&
                  rect.bottom <= innerHeight &&
                  b.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
                );
              },
            )
          );
        }),
      );
    await native.nextOpenDialog({ filePaths: [cwd] });
    await page.getByRole('button', { name: '新建项目' }).click();
    await page.getByRole('button', { name: '确认创建项目', exact: true }).click();
    await page.locator('aside #chat #empty').waitFor();
    await page.waitForFunction(() => !document.querySelector('#chatArea').disabled);
    assert.equal((await waitFor('room dock loaded', dock)).visible, false);
    assert.equal(await page.getAttribute('#chatToggle', 'aria-pressed'), 'true');
    const webVisible = () => electronApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].contentView.children.find((v) =>
        v.webContents.getURL().startsWith('http://127.0.0.1:'))?.getVisible());
    const checkSettings = async () => {
      await page.locator('.room-settings-overlay .settings-window').waitFor();
      await waitFor('settings cover native preview', async () => (await webVisible()) === false);
      assert.ok(await page.locator('.settings-back').evaluate((button) => {
        const r = button.getBoundingClientRect();
        const outer = button.closest('.room-settings-overlay').getBoundingClientRect();
        return outer.x === 0 && outer.y === 0 && outer.width === innerWidth && outer.height === innerHeight &&
          r.top >= 38 && r.bottom <= innerHeight && button.contains(document.elementFromPoint(r.x + 8, r.y + 8));
      }));
      assert.equal(await page.locator('#chat').isVisible(), false);
      await page.getByRole('button', { name: /返回讨论室/ }).click();
      await page.locator('aside #chat').waitFor();
      await waitFor('return restores native preview', webVisible);
    };
    await page.getByTitle('设置', { exact: true }).click();
    await checkSettings();
    await page.click('#chatMic');
    await page.selectOption('#drawer select', 'cloud');
    await page.getByText('配置讯飞', { exact: true }).click();
    await page.locator('.settings-content h2').filter({ hasText: '语音输入' }).waitFor();
    await checkSettings();
    await page.keyboard.press('Escape');
    await shot('01');
    const stage = await page.locator('#stage').boundingBox();
    await page.click('#chatToggle');
    await waitFor('dock visible', async () => {
      const d = await dock();
      return d.visible && d.width === 350 && d.height === 182;
    });
    assert.ok((await page.locator('#stage').boundingBox()).width > stage.width);
    await shot('02');
    await dock('#shrink');
    await waitFor('mini dock', async () => {
      const d = await dock();
      return d.width === 62 && d.height === 58;
    });
    await shot('02-mini');
    await dock('#expand');
    await dock('#hold');
    await page.getByText('语音输入', { exact: true }).waitFor();
    await shot('05');
    await page.keyboard.press('Escape');
    await page.click('#infoToggle');
    await page.locator('#info').waitFor();
    assert.deepEqual(await page.locator('#info .room-slots button').allTextContents(), ['文件','任务','版本','协作']);
    await page.locator('#info .wrp-tree').waitFor();
    assert.equal(await page.locator('#info .room-secondary').count(),0);
    assert.equal(await page.locator('.room-tasks,[data-ticket]').count(), 0);
    assert.equal(await page.locator('#chat').isVisible(), false);
    await shot('03');
    await dock('#latest');
    await page.locator('#chat').waitFor();
    await page.click('#invite');
    await shot('06-invite');
    await page.keyboard.press('Escape');
    await page.click('#options');
    await shot('06-settings');
    await page.keyboard.press('Escape');
    await page.click('#chatMic');
    await page.locator('#drawer').waitFor();
    await page.keyboard.press('Escape');
    await page.fill('#question', '布局');
    await page.click('#avatars .design');
    assert.equal(await page.inputValue('#question'), '@阿澈 布局');
    await page.click('#avatars .design');
    assert.equal(await page.inputValue('#question'), '布局');
    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      await page.dispatchEvent('#question', 'keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
        ...init,
      });
      assert.equal(await page.inputValue('#question'), '布局');
    }
    await page.press('#question', 'Shift+Enter');
    assert.match(await page.inputValue('#question'), /\n/);
    await page.fill('#question', '');
    await page.click('#chatArea');
    await page.locator('#cancelSelection').waitFor();
    assert.equal((await dock()).visible, false);
    await shot('04');
    await page.keyboard.press('Escape');
    await page.locator('aside #chat').waitFor();
    const selectTotal = async () => {
      await page.click('#chatArea');
      await page.locator('#cancelSelection').waitFor();
      await page.waitForTimeout(400);
      await electronApp.evaluate(async ({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0].contentView.children.find((v) =>
          v.webContents.getURL().startsWith('http://127.0.0.1:'),
        ).webContents;
        const r = await wc.executeJavaScript(
          "document.querySelector('.total').getBoundingClientRect().toJSON()",
        );
        for (const [type, k] of [
          ['mouseMove', 0.04],
          ['mouseDown', 0.04],
          ['mouseMove', 0.96],
          ['mouseUp', 0.96],
        ])
          wc.sendInputEvent({
            type,
            x: Math.round(r.x + r.width * k),
            y: Math.round(r.y + r.height * k),
            button: 'left',
            clickCount: 1,
            modifiers: type === 'mouseMove' && k > 0.5 ? ['leftButtonDown'] : [],
          });
      });
      await page.locator('#chatSelection').waitFor();
    };
    await selectTotal();
    await shot('04-selected');
    await page.click('#chatToggle');
    await waitFor('selected card', async () => {
      const d = await dock();
      return d.visible && d.width === 350 && d.height === 230;
    });
    await shot('02-selected');
    await dock('#openChat');
    await page.locator('#chatSelection').waitFor();
    await check();
    await size(920, 720);
    await page.waitForFunction(() => innerWidth === 920);
    await check();
    await shot('09');
    await size(1280, 800);
    await page.fill('#question', '@');
    await page.locator('#picker').waitFor();
    await shot('07-picker');
    await page.locator('#picker button').filter({ hasText: '小屿' }).click();
    assert.equal(await page.inputValue('#question'), '@小屿 ');
    await page.fill('#question', '@阿澈 看配色，@小屿 查计算边界');
    await page.press('#question', 'Enter');
    await waitFor('two concurrent jobs', async () => (await page.locator('.job .receipt').count()) === 2);
    await waitFor('both deliveries awaiting acknowledgement', () =>
      ['看配色', '查计算边界'].every(q => existsSync(join(ctx.root, 'pending-' + q))));
    assert.ok(await page.locator('#chatSelection img').isVisible());
    writeFileSync(join(ctx.root, 'accept-看配色'), '');
    await page.locator('#chatSelection').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.job .receipt').count(), 2);
    await selectTotal();
    const replacement = await page.getAttribute('#chatSelection img', 'src');
    writeFileSync(join(ctx.root, 'accept-查计算边界'), '');
    await shot('07');
    await waitFor(
      'two answers',
      async () => (await page.locator('.job .answer').filter({ hasText: '本地回归测试' }).count()) === 2,
    );
    await shot('07-done');
    const jobs = page.locator('.job');
    // A visible assistant delta no longer implies the turn has settled.
    const settled = () => page.locator('.job .receipt').first().waitFor({ state: 'detached' });
    await settled();
    assert.equal(await page.getAttribute('#chatSelection img', 'src'), replacement);
    await page.click('#chatClear');
    t.diagnostic('Held both acknowledgements, first consumed the crop before reply, second left the new crop in place');
    const dispatches = () =>
      readFileSync(join(ctx.root, 'events'), 'utf8')
        .split('\n')
        .filter((l) => l.includes('DISPATCH '))
        .map((l) => JSON.parse(l.split('DISPATCH ')[1]));
    const hold = async (selector = '#question') => {
      await page.focus(selector);
      await page.evaluate(() => {
        window.held = [];
        const detect = (e) => {
          if (e.key !== 'Enter') return;
          window.held.push([e.repeat, e.defaultPrevented]);
          if (e.repeat) document.removeEventListener('keydown', detect);
        };
        document.addEventListener('keydown', detect);
      });
      await page.keyboard.down('Enter');
      try {
        await page.waitForTimeout(500);
        await page.keyboard.down('Enter');
      } finally {
        await page.keyboard.up('Enter');
      }
      const keys = await page.evaluate(() => window.held);
      assert.equal(keys[0][0], false);
      assert.deepEqual(keys[1], [true, true]);
    };
    // R9 removed pre-send confirmation. Return one rejected host acknowledgment so the
    // original cancel, draft recovery and expired-job checks still exercise the real composer.
    assert.equal(await page.locator('#approval').count(), 0);
    const cancelNext = op => electronApp.evaluate((_, op) => {
      const load = process.getBuiltinModule('module').createRequire(process.cwd() + '/package.json');
      const proto = load('./dist-electron/artifact-host/room-host.js').RoomHost.prototype;
      const original = proto.action;
      proto.action = async function (...args) {
        if (args[1] !== op) return original.apply(this, args);
        proto.action = original;
        return {ok:false, error:'已取消'};
      };
    }, op);
    const composer = page.locator('.composer');
    for (const [action, name] of [
      ['排队', 'queue'],
      ['补充 / 改向', 'steer'],
    ]) {
      await page.fill('#question', '@阿澈 核查' + name);
      await page.press('#question', 'Enter');
      const job = jobs.last();
      await job.getByText(action, { exact: true }).click();
      await cancelNext(name);
      await page.fill('#question', '检查标题颜色');
      await page.press('#question', 'Enter');
      await page.locator('#error').filter({ hasText: '已取消' }).waitFor();
      assert.ok((await composer.innerText()).includes(action + ' · 阿澈'));
      await job.locator('.answer').filter({ hasText: '本地回归测试' }).waitFor();
      await settled();
      const count = await jobs.count();
      await page.press('#question', 'Enter');
      await page.locator('#error').filter({ hasText: '任务已变化' }).waitFor();
      await page.press('#question', 'Enter');
      await page.waitForTimeout(250);
      assert.equal(await page.inputValue('#question'), '检查标题颜色');
      assert.equal(await jobs.count(), count);
      assert.equal(await jobs.filter({ hasText: '林夏' }).count(), 0);
      await shot('expired-' + name);
      await composer.getByText('改为新消息给阿澈', { exact: true }).click();
      await hold();
      await waitFor('explicit reassignment', async () => (await jobs.count()) === count + 1);
      await jobs.last().locator('.answer').filter({ hasText: '检查标题颜色' }).waitFor();
      await settled();
      assert.match(await jobs.last().innerText(), /阿澈/);
      assert.equal(await jobs.count(), count + 1);
      if (name === 'queue') await shot('07-held');
      t.diagnostic(name + ' cancel and expired Enter x2 suppressed, explicit reassignment to design only');
    }
    await page.fill('#question', '@小屿 独立输入');
    await page.press('#question', 'Enter');
    await page.fill('#question', '@阿澈 后续输入');
    await jobs.last().locator('.answer').filter({ hasText: '独立输入' }).waitFor();
    await settled();
    assert.equal(await page.inputValue('#question'), '@阿澈 后续输入');
    await hold();
    await jobs.last().locator('.answer').filter({ hasText: '后续输入' }).waitFor();
    await settled();
    assert.match(await jobs.last().innerText(), /阿澈/);
    await shot('explicit-control');
    for (const type of ['drop', 'paste']) {
      await page.locator('#question').evaluate((el, type) => {
        const data = new DataTransfer();
        data.items.add(new File(['验证'], type + '.txt', { type: 'text/plain' }));
        el.dispatchEvent(
          type === 'drop'
            ? new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: data })
            : new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }),
        );
      }, type);
      await page.getByLabel('移除 ' + type + '.txt').click();
    }
    const chooser = page.waitForEvent('filechooser');
    await page.click('#attach');
    await (
      await chooser
    ).setFiles({ name: 'notes.md', mimeType: 'text/plain', buffer: Buffer.from('核对尺寸') });
    await page.locator('.fileChip').waitFor();
    await cancelNext('ask');
    await page.fill('#question', '@阿澈 带附件核对');
    await hold();
    await page.locator('#error').waitFor();
    assert.equal(await page.inputValue('#question'), '@阿澈 带附件核对');
    assert.equal(await page.locator('.fileChip').count(), 1);
    await hold();
    await page.locator('.fileRef').waitFor();
    assert.ok(!(await native.calls()).some(call => call.message?.includes('确认发送给')));
    await page.getByText('本地回归测试 · 带附件核对', { exact: true }).waitFor();
    await settled();
    const reads = dispatches();
    t.diagnostic('Addressed dispatches ' + JSON.stringify(reads));
    assert.equal(reads.length, 9);
    for (const [, policy, network] of reads) assert.deepEqual([policy, network], ['readOnly', false]);
    await selectTotal();
    assert.equal(await page.inputValue('#question'), '');
    await hold('#ask');
    await page.locator('#chatSelection').waitFor({ state: 'detached' });
    assert.equal(await jobs.last().locator('.receipt').count(), 1);
    await selectTotal();
    const nextImage = await page.getAttribute('#chatSelection img', 'src');
    await jobs.last().locator('.answer').filter({ hasText: '请分析这个选区' }).waitFor();
    await settled();
    assert.deepEqual(dispatches().slice(reads.length), [['请分析这个选区', 'workspaceWrite', true]]);
    assert.equal(await page.getAttribute('#chatSelection img', 'src'), nextImage);
    await page.click('#chatClear');
    t.diagnostic('Released and intentionally sent selection once, held button did not stop the writer');
    await page.click('#infoToggle');
    await page.locator('#info').waitFor();
    assert.equal(await page.getByText(/工单/).count(), 0);
    assert.equal(await page.evaluate(() => typeof window.vibeMeet.artifacts.roomFocus), 'undefined');
    await page.click('#chatToggle');
    await page.click('#options');
    const associate = page.getByText('自动关联源码', { exact: true }).locator('input');
    await associate.click();
    await waitFor('association off', async () => !(await associate.isChecked()));
    await native.nextMessageBox({ match: '删除当前讨论', button: '取消' });
    await page.getByText('删除当前讨论', { exact: true }).click();
    await page.locator('#error').waitFor({ state: 'attached' });
    assert.ok(await page.locator('#messages article').count());
    await native.nextMessageBox({ match: '删除当前讨论', button: '删除' });
    await page.getByText('删除当前讨论', { exact: true }).click();
    await page.locator('#chat #empty').waitFor();
    assert.ok(readFileSync(join(cwd, 'index.html'), 'utf8').includes('潮汐'));
    if (process.env.AHA_ROOM_SHOTS)
      await first.electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].hide());
    await quitApp(first);
    await leakCheck(ctx);
  },
);
