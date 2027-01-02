import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createCtx, dialogs, hygiene, launchApp, leakCheck, quitApp, waitFor } from './support/harness.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

test('pre-project discovery, explicit project verification and single active send', { timeout: 110000 }, async t => {
  if (process.platform === 'win32') return t.skip('POSIX fixture peers');
  const ctx = await createCtx('32-room-picker');
  const { root } = ctx;
  ctx.env.OPENAI_API_KEY = 'isolated-fixture';
  const events = installRoomProviders(ctx);
  const peer = join(root, 'fixture.mjs');
  writeFileSync(peer, readFileSync(peer, 'utf8').replace('local sample 1000', 'openai sample 1000'));
  const calls = name => events().filter(e => e.event === name).map(e => e.detail);
  const first = join(root, 'first');
  mkdirSync(first);
  const unexpected = join(root, 'restricted-launch');
  const lookups = join(root, 'lookups');
  const programs = { agy: ['1.6.1', 'models', 'gemini-synthetic    Local Gemini'],
    qodercli: ['1.1.67', '--list-models', 'team-qoder'], grok: ['1.3.0', 'models', 'grok-fixture'] };
  for (const [name,[version,command,data]] of Object.entries(programs)) {
    writeFileSync(join(root,name), ['#!/bin/sh',
      'case "$*" in', '--version) echo ' + version + ';;',
      '--help) echo "  ' + command + '  List available models";;',
      command + ') echo "' + name + ' $PWD" >> "' + lookups + '"; ' +
        (name === 'agy' ? 'if [ -f "' + join(root,'new-account') + '" ]; then echo "gemini-second    Second"; exit; fi; ' : '') +
        'echo "' + data + '";;',
      '*) echo unexpected >> "' + unexpected + '"; exit 8;;', 'esac'].join('\n'), {mode:0o700});
  }
  for (const id of ['kimi', 'gemini', 'qwen']) {
    writeFileSync(join(root, id), '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.2.3;exit;fi\n' +
      (id === 'qwen' ? 'if [ "$1" = --help ]; then echo "No catalog";exit;fi\n' : '') + 'echo ' + id +
      ' >> "' + unexpected + '"\nexit 9\n', { mode: 0o700 });
  }
  const row = model => ({ id: 'label-' + model, model, displayName: 'Aster', isDefault: model === 'base',
    defaultReasoningEffort: 'low', supportedReasoningEfforts: ['low','high','ultra'].map(reasoningEffort => ({ reasoningEffort })) });
  const set = (rows, delay = 0, fail = false) => writeFileSync(join(root, 'catalog.json'), JSON.stringify({ rows, delay, fail }));
  const rows = [row('base'), row('chosen')];
  set(rows, 1500);
  const shots = process.env.AHA_ROOM_SHOTS;
  let app;
  try {
    app = await launchApp(ctx, { roomShell: true, firstRun: true });
    const p = app.page;
    p.setDefaultTimeout(9000);
    const shot = async name => { if (shots) await p.screenshot({ path: join(shots, 'picker-' + name + '.png'), scale: 'css' }); };
    const btn = name => p.getByRole('button', { name, exact: true });
    const menu = p.locator('.room-config-menu');
    const opening = p.locator('.room-onboarding .room-config-trigger');
    const wire = menu.locator('[title="chosen"]');
    const status = menu.locator('[role=status]');
    const close = async () => { await btn('取消').last().click(); await menu.waitFor({ state: 'hidden' }); };
    await p.evaluate(() => window.vibeMeet.artifacts.onRoom(({instanceId, state}) => {
      if (state.model) window.r = { ...state, instanceId };
    }));
    await p.locator('.ro-summary[data-ready=true]').waitFor();
    await opening.waitFor();
    assert.equal(calls('model/list').length + calls('probe').length, 0);
    await shot('first');
    assert.equal(existsSync(lookups), false);
    await opening.click();
    await waitFor('independent offline Pi lookup', () => calls('probe').length === 1);
    await menu.locator('.rc-search input').fill('sample');
    await menu.locator('[title="openai/sample"]').waitFor();
    await shot('fast');
    await menu.locator('.rc-search input').fill('');
    await wire.waitFor();
    await close(); await opening.click();
    await wire.waitFor();
    assert.equal(calls('model/list').length, 1);
    assert.equal(calls('probe').length, 1);
    assert.equal(calls('thread/start').length + calls('turn').length, 0);
    assert.equal(await menu.locator('[data-engine]').count(), 12);
    for (const id of ['antigravity', 'kimi', 'qoder', 'gemini', 'qwen', 'grok']) {
      await menu.locator('[data-engine=' + id + ']').click();
      assert.equal(await btn('应用').isDisabled(), true);
      const expected = { antigravity:'gemini-synthetic', qoder:'team-qoder', grok:'grok-fixture' }[id];
      if (expected) {
        const result = menu.locator('[title="' + expected + '"]');
        await result.waitFor();
        assert.ok(await result.isDisabled());
        assert.ok(await btn('刷新模型列表').isEnabled());
        if (id === 'antigravity') assert.match(await status.innerText(),/仅可查看模型，讨论室直聊待只读保障验证/);
      } else if (id !== 'qwen') assert.ok(await btn('刷新模型列表').isDisabled());
      assert.ok((await status.innerText()).length > 5);
      if (id === 'antigravity') {
        await shot('restricted');
        writeFileSync(join(root, 'new-account'), 'B');
        await app.electronApp.evaluate(({ app }) => {
          app.once('browser-window-created', (_event, win) => {
            win.hide();
            win.webContents.setBackgroundThrottling(false);
          });
        });
        const opened = app.electronApp.waitForEvent('window', { timeout: 9000 });
        await p.evaluate(() => window.vibeMeet.settingsWindow.open('appearance'));
        const settings = await opened;
        await settings.waitForFunction(() => !!window.vibeMeet?.localTools);
        await settings.evaluate(() => {
          window.withdrawn = [];
          window.vibeMeet.agentSessions.onRoomCatalogInvalidated(id => window.withdrawn.push(id));
          return window.vibeMeet.localTools.checks({ ids: ['antigravity'], kinds: ['version'], force: true });
        });
        await settings.waitForFunction(() => window.withdrawn.includes('antigravity'));
        await p.evaluate(() => window.vibeMeet.settingsWindow.close());
        await menu.locator('[title="gemini-synthetic"]').waitFor({ state: 'detached' });
        assert.equal(await menu.locator('[title="gemini-second"]').count(), 0);
        await btn('刷新模型列表').click();
        const nextAccount = menu.locator('[title="gemini-second"]');
        await nextAccount.waitFor();
        assert.ok(await nextAccount.isDisabled());
        assert.ok(await btn('应用').isDisabled());
      }
    }
    assert.equal(existsSync(unexpected), false);
    await menu.locator('[data-engine=codex]').click();
    await menu.locator('.rc-search input').fill('Aster');
    assert.equal(await menu.locator('.rc-models button').count(), 2);
    await wire.click();
    await menu.locator('input[type=range]').press('End');
    await shot('preselected');
    await btn('应用').click();
    await btn('下一步').click();
    await btn('选择或新建本地文件夹').waitFor();
    const saved = await p.evaluate(async () => (await window.vibeMeet.orchestrationSettings.get()).agentModels.coordinator);
    assert.equal(saved.cliId, 'codex'); assert.equal(saved.model, 'chosen'); assert.equal(saved.effort, 'ultra');
    await dialogs(app).nextOpenDialog({ filePaths: [first] });
    await btn('选择或新建本地文件夹').click();
    await btn('确认创建项目').click();
    await p.waitForFunction(() => window.r?.model.model === 'chosen');
    const field = p.locator('#question');
    const gate = btn('打开模型选择器核对');
    await gate.waitFor();
    await field.fill('FIRST_PICK');
    assert.ok(await p.locator('#ask').isDisabled());
    await field.press('Enter');
    assert.equal(await field.inputValue(), 'FIRST_PICK');
    assert.equal(calls('model/list').length, 1);
    assert.equal(calls('turn').length, 0);
    await shot('gate');
    set(rows);
    await gate.click(); await wire.waitFor();
    await wire.locator('svg').waitFor();
    await shot('verified');
    await close();
    await gate.waitFor({ state: 'hidden' });
    assert.equal(calls('turn').length, 0);
    assert.equal(await field.inputValue(), 'FIRST_PICK');
    await field.press('Enter');
    await p.waitForFunction(() => !window.r.dock.busy && window.r.rows.some(r => r.text.includes('已完成 FIRST_PICK')));
    assert.equal(calls('turn').length, 1);
    assert.equal(calls('turn')[0].model, 'chosen'); assert.equal(calls('turn')[0].effort, 'ultra');
    assert.equal(calls('model/list').length, 2);
    assert.equal(calls('origin').find(item => item[0] === 'turn/start')[1], 'A');
    await shot('reply');
    await p.locator('#composeBar .room-config-trigger').click();
    await wire.waitFor();
    assert.match(await status.innerText(), /缓存/);
    assert.equal(calls('model/list').length, 2);
    set([], 600, true);
    await btn('刷新模型列表').click();
    await menu.getByText(/获取失败/).first().waitFor();
    assert.equal(await wire.count(), 0);
    await shot('failure');
    await close();
    await field.fill('NOT_SENT');
    await field.press('Enter');
    await gate.waitFor();
    assert.equal(await field.inputValue(), 'NOT_SENT');
    assert.equal(calls('turn').length, 1);
    assert.equal(calls('model/list').length, 3);
    assert.equal(existsSync(unexpected), false);
    t.diagnostic(JSON.stringify({ origin: calls('origin'), turn: calls('turn').map(({model, effort, sandbox}) => ({model, effort, sandbox})) }));
    for (const log of readFileSync(lookups,'utf8').trim().split('\n')) {
      const path = log.slice(log.indexOf(' ')+1);
      assert.match(path, /aha-models-/);
      assert.equal(existsSync(path), false);
    }
    await quitApp(app);
    const receipts = readFileSync(join(ctx.userData, 'runtime/logs/main.log'), 'utf8').split('\n').filter(l => l.includes('room-codex'));
    assert.ok(receipts.some(l => l.includes('accepted')));
    assert.ok(receipts.some(l => l.includes('completed')));
    assert.ok(receipts.every(l => !l.includes('FIRST_PICK') && !l.includes('NOT_SENT')));
    const facts = receipts.map(line => JSON.parse(line.split(' | ')[1]));
    const sent = facts.find(e => e.turn && e.requested);
    const received = facts.find(e => e.completed && e.replied);
    assert.ok(sent?.turn && sent.effort && sent.requested);
    assert.equal(received?.turn, sent.turn);
    assert.equal(received.thread, sent.thread);
    assert.equal(received.reported, null); // This peer doesn't attest the executing server model.
    t.diagnostic(receipts.join('\n'));
    await leakCheck(ctx); app = undefined;
  } catch (e) {
    if (app) {
      if (shots) await app.page.screenshot({ path: join(shots, 'picker-failed.png'), scale: 'css' }).catch(() => {});
      await hygiene(ctx);
    }
    throw e;
  }
});
