import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';
import { initProfile } from './support/profile.mjs';

spec('33-room-live', 'room defaults, scoped handshake metadata and explicit models', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX fixture peers');
  const events = installRoomProviders(ctx);
  const { root } = ctx;
  const project = join(root, 'first');
  mkdirSync(project);
  writeFileSync(join(project, 'index.html'), '<h1>Local project</h1>');
  writeFileSync(join(root, 'catalog-variants'), '');
  await initProfile(ctx.userData);
  const app = await launchApp(ctx, { roomShell: true });
  const p = app.page;
  p.setDefaultTimeout(9000);
  const log = (engine, event) => events().filter(e => e.engine === engine && e.event === event).map(e => e.detail);
  const shot = async name => {
    if (process.env.AHA_ROOM_SHOTS) await p.screenshot({ path: join(process.env.AHA_ROOM_SHOTS, 'live-' + name + '.png'), scale:'css' });
  };
  const btn = name => p.getByRole('button', {name, exact:true});
  const menu = p.locator('.room-config-menu');
  const field = p.locator('#question');
  const gate = btn('打开模型选择器核对');
  const act = (op, value) => p.evaluate(({op, value}) => window.vibeMeet.artifacts.roomAction({
    instanceId: window.r.instanceId, op, value,
  }), { op, value });
  const set = async (cliId, model, effort = null, member = 'main') => {
    const res = await act('model', { member, modelConfig:{ mode:'custom', cliId, model, effort } });
    assert.ok(res.ok, JSON.stringify(res));
    await p.waitForFunction(({cliId,model,member}) => {
      const m = window.r.memberConfigs[member].model;
      return m.provider === cliId && m.model === model;
    }, {cliId,model,member});
  };
  const submit = async text => { await field.fill(text); await field.press('Enter'); };
  const sent = async (engine, event, n) => {
    await waitFor(engine + ' protocol dispatch ' + n, () => log(engine,event).length === n);
    await p.waitForFunction(() => !window.r.dock.busy);
    assert.equal(await field.inputValue(), '');
  };
  await p.evaluate(() => window.vibeMeet.artifacts.onRoom(({instanceId,state}) => {
    if (state.model) window.r = { instanceId, ...state };
  }));
  await dialogs(app).nextOpenDialog({ filePaths:[project] });
  await btn('新建项目').click(); await btn('确认创建项目').click();
  await p.waitForFunction(() => window.r?.model.drivers.every(d => d.installed));
  for (const [id, wire, event] of [['claude','other-claude','prompt'],['opencode','local/other','received']]) {
    await set(id, wire);
    await gate.waitFor();
    await submit('EXPLICIT');
    assert.equal(await field.inputValue(), 'EXPLICIT');
    assert.equal((await act('ask', {text:'EXPLICIT'})).ok, false);
    assert.equal(log(id,event).length, 0);
    await gate.click();
    await menu.locator('[role=status]').filter({hasText:/活动会话/}).waitFor();
    assert.equal(await menu.locator('[title="' + wire + '"]').count(), 0);
    if (id === 'opencode') assert.ok(await menu.locator('.rc-permission').isDisabled());
    await shot(id + '-gate');
    await menu.getByText('引擎默认', {exact:true}).click();
    await btn('应用').click();
    await gate.waitFor({state:'hidden'});
    assert.equal(log(id,event).length, 0);
    await submit('DEFAULT');
    await sent(id,event,1);
    assert.ok(await p.evaluate(name => window.r.rows.some(row => row.text.includes(name + ' 完成')),
      id === 'claude' ? 'Claude' : 'OpenCode'));
    await p.locator('#composeBar .room-config-trigger').click();
    const row = menu.locator('[title="' + wire + '"]');
    await row.waitFor(); await row.click();
    if (id === 'claude') {
      await menu.locator('input[type=range]').press('Home');
      await menu.locator('input[type=range]').press('ArrowRight');
      await menu.locator('input[type=range]').press('ArrowRight');
    }
    await shot(id + '-known');
    await btn('应用').click();
    await menu.waitFor({state:'hidden'});
    await p.waitForFunction(model => window.r.model.model === model, wire);
    await submit('VERIFIED');
    await sent(id,event,2);
    if (id === 'opencode') {
      assert.ok(await p.evaluate(() => window.r.model.readOnly));
      assert.deepEqual(log(id,'acp-model'),[['s1',wire]]);
      assert.deepEqual(log(id,'received'),['s1','s1']);
      assert.deepEqual(log(id,'answer').map(x => x.outcome.optionId), ['no','no']);
    }
    if (id === 'claude') assert.ok(log(id,'claude-model').includes(wire));
    t.diagnostic(id + ': absent 0, default 1, verified 1, wire ' + wire);
  }
  await set('pi','local/variant');
  await submit('PI_GATE_AUTO');
  await btn('拒绝').waitFor();
  assert.deepEqual(log('pi','edit'),[{allow:true}]);
  await p.fill('[aria-label="拒绝原因"]','仅编辑');
  await btn('拒绝').click();
  await sent('pi','prompt',1);
  assert.deepEqual(log('pi','bash'),[{allow:false,reason:'仅编辑'}]);
  await p.locator('#composeBar .room-config-trigger').click();
  await menu.locator('input[type=range]').waitFor();
  await menu.locator('input[type=range]').press('End');
  await menu.locator('input[type=range]').press('ArrowLeft');
  await shot('pi-model');
  await btn('应用').click();
  await p.waitForFunction(() => window.r.model.effort === 'low');
  await set('claude','missing',null,'dev');
  await submit('@林夏 看看，@小屿 看看');
  await gate.waitFor();
  assert.equal(await field.inputValue(),'@林夏 看看，@小屿 看看');
  assert.equal((await act('ask',{text:'@林夏 看看，@小屿 看看'})).ok,false);
  assert.equal(log('pi','prompt').length,1);
  assert.equal(log('claude','prompt').length,2);
  await submit('PI_VERIFIED');
  await sent('pi','prompt',2);
  assert.equal(log('pi','probe').length,1);
  assert.deepEqual(log('pi','pi-model')[0],['local','variant']);
  assert.deepEqual(log('pi','pi-target'),[['variant','medium'],['variant','low']]);
  assert.equal(log('pi','effort').at(-1),'low');
  t.diagnostic('Pi local/variant low, automatic edit, rejected command, blocked mixed recipients and explicit recovery');
  await quitApp(app); await leakCheck(ctx);
});

spec('33-room-first-pi', 'a hidden engine selected before the project reaches both new rooms and survives switching back', async (t, ctx) => {
  if (process.platform === 'win32') return t.skip('POSIX fixture peers');
  const events = installRoomProviders(ctx);
  const log = event => events().filter(e => e.engine === 'pi' && e.event === event).map(e => e.detail);
  const project = join(ctx.root, 'first');
  mkdirSync(project);
  writeFileSync(join(ctx.root, 'catalog-variants'), '');
  for (const id of ['agy','kimi','qodercli','qwen','gemini','grok']) {
    writeFileSync(join(ctx.root,id),'#!/bin/sh\nif [ "$1" = --version ];then echo 1.2.3;exit;fi\nexit 9\n',{mode:0o700});
  }
  const app = await launchApp(ctx, { roomShell:true, firstRun:true });
  const p = app.page;
  p.setDefaultTimeout(10000);
  const btn = name => p.getByRole('button',{name,exact:true});
  const menu = p.locator('.room-config-menu');
  const field = p.locator('#question');
  const gate = btn('打开模型选择器核对');
  const entry = p.locator('.room-onboarding .room-config-trigger');
  const shot = async name => {
    if (process.env.AHA_ROOM_SHOTS) await p.screenshot({path:join(process.env.AHA_ROOM_SHOTS,'pi-' + name + '.png'),scale:'css'});
  };
  await p.evaluate(() => window.vibeMeet.artifacts.onRoom(({instanceId,state}) => {
    if (state.model) window.r = {instanceId, ...state};
  }));
  await p.locator('.ro-summary[data-ready=true]').waitFor();
  assert.equal(log('probe').length,0);
  await entry.click();
  await menu.locator('[data-engine=pi]').click();
  await menu.locator('[title="local/variant"]').click();
  assert.equal(await menu.locator('input[type=range]').count(),0);
  await btn('应用').click();
  assert.match(await entry.innerText(),/Pi.*local\/variant/);
  await shot('chosen');
  await entry.click();
  await menu.locator('[title="local/variant"] svg').waitFor();
  await btn('刷新模型列表').click();
  await waitFor('one manual refresh',()=>log('probe').length===2);
  await menu.locator('[title="local/variant"]:enabled').waitFor();
  await btn('取消').last().click();
  assert.match(await entry.innerText(),/Pi.*local\/variant/);
  await btn('下一步').click();
  await dialogs(app).nextOpenDialog({filePaths:[project]});
  await btn('选择或新建本地文件夹').click();
  await btn('确认创建项目').click();
  await gate.waitFor();
  assert.equal(log('probe').length,2);
  const verify = () => p.waitForFunction(() => window.r?.model.provider === 'pi' && window.r.model.model === 'local/variant');
  await verify();
  await field.fill('FIRST_PI');
  await field.press('Enter');
  assert.equal(await field.inputValue(),'FIRST_PI');
  assert.equal(log('prompt').length,0);
  await gate.click();
  await menu.locator('[title="local/variant"] svg').waitFor();
  await btn('取消').last().click();
  await gate.waitFor({state:'hidden'});
  assert.equal(log('prompt').length,0);
  assert.equal(log('probe').length,3);
  await field.press('Enter');
  await p.waitForFunction(()=> !window.r.dock.busy && window.r.rows.some(row=>row.text.includes('Pi 完成 FIRST_PI')));
  await shot('first');
  const first = await p.evaluate(()=>window.r.instanceId);
  await btn('新建讨论室').click();
  await btn('先开始讨论').click();
  await p.waitForFunction(id=>window.r.instanceId !== id,first);
  await verify();
  assert.equal(await gate.count(),0);
  await field.fill('SECOND_PI');
  await field.press('Enter');
  await p.waitForFunction(()=> !window.r.dock.busy && window.r.rows.some(row=>row.text.includes('Pi 完成 SECOND_PI')));
  await shot('second');
  await p.locator('.roomItem:not(.on)').first().click();
  await p.waitForFunction(()=>window.r.rows.some(row=>row.text.includes('Pi 完成 FIRST_PI')));
  await verify();
  await field.fill('@小屿 看看，@林夏 检查');
  await field.press('Home');
  await field.press('End');
  assert.equal(log('probe').length,3);
  for (const args of log('probe')) assert.deepEqual(args,['--offline','--no-mcp','--no-extensions','--no-skills','--no-prompt-templates','--no-themes','--list-models']);
  assert.deepEqual(log('pi-target'),[['variant','medium'],['variant','medium']]);
  assert.deepEqual(log('pi-model'),[['local','variant'],['local','variant']]);
  assert.equal(events().filter(e=>e.event==='turn').length,0);
  t.diagnostic('Pi local/variant · no advertised levels before handshake · 2 pre-project, 1 project query · 2 active sends');
  await quitApp(app); await leakCheck(ctx);
});
