import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCtx, dialogs, hygiene, launchApp, leakCheck, quitApp, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

test('room authorization epochs, source-specific search and restricted draft routing', { timeout: 180000 }, async t => {
  if (process.platform === 'win32') return t.skip('POSIX local peers');
  const ctx = await createCtx('30-room-origin');
  const { root } = ctx;
  const events = installRoomProviders(ctx);
  const calls = name => events().filter(e => e.event === name).map(e => e.detail);
  const origins = () => calls('origin').filter(([op]) => op === 'turn/start').map(item => item[3]);
  const project = join(root, 'first');
  mkdirSync(project);
  writeFileSync(join(project, 'index.html'), '<h1>Fixture</h1>');
  const program = join(root, 'codex');
  // Each peer retains its synthetic label for its entire lifetime.
  writeFileSync(program, readFileSync(program, 'utf8').replace('exec ', [
    'export TEST_PROFILE=$(/bin/cat "' + root + '/label")',
    'if [ "$1" = login ]; then',
    '  case "$TEST_PROFILE" in OUT) echo "Not logged in"; exit 1;; UNKNOWN) echo "Error checking login status"; exit 1;; esac',
    'fi', 'exec ',
  ].join('\n')));
  const label = value => writeFileSync(join(root, 'label'), value);
  label('A');
  const catalog = (name, fail = false, delay = 0) => writeFileSync(join(root, 'catalog.json'), JSON.stringify({
    rows: name ? [{id:'item', model:'same-id', displayName:name, isDefault:true, defaultReasoningEffort:'low',
      supportedReasoningEfforts:[{reasoningEffort:'low'}]}] : [], fail, delay,
  }));
  catalog('Account A');
  await initProfile(ctx.userData);
  let app, p;
  const btn = name => p.getByRole('button', {name, exact:true});
  const act = (op, value) => p.evaluate(({op, value}) => window.vibeMeet.artifacts.roomAction({
    instanceId:window.r.instanceId, op, value,
  }), {op, value});
  const config = async member => {
    const result = await act('model', {member, modelConfig:{mode:'custom',cliId:'codex',model:'same-id',effort:'low'}});
    assert.ok(result.ok, JSON.stringify(result));
    await p.waitForFunction(m => window.r.memberConfigs[m].model.model === 'same-id', member);
  };
  const check = async (value, expected) => {
    label(value);
    const state = await p.evaluate(() => new Promise(resolve => {
      const api = window.vibeMeet.localTools;
      const off = api.onChecksChanged(({checks}) => {
        const auth = checks.find(c => c.id === 'codex')?.auth;
        if (auth?.phase === 'done') { off(); resolve(auth.finding.state); }
      });
      void api.checks({ids:['codex'], kinds:['auth'], force:true, manual:true});
    }));
    assert.equal(state, expected);
    console.log('fixture check', value, state);
  };
  const shot = async name => {
    if (process.env.AHA_ROOM_SHOTS)
      await p.screenshot({path:join(process.env.AHA_ROOM_SHOTS, '30-' + name + '.png'), scale:'css'});
  };
  const begin = async text => {
    await p.fill('#question', text);
    await p.press('#question', 'Enter');
  };
  const ask = async text => {
    const n = calls('turn').length;
    await begin(text);
    await waitFor('new delivery', () => calls('turn').length === n + 1);
    await p.waitForFunction(() => !window.r.dock.busy && window.r.rows.at(-1)?.job?.status === 'completed');
  };
  const launch = async restart => {
    app = await launchApp(ctx, {roomShell:true, label:restart ? 'restart' : 'first'});
    p = app.page;
    p.setDefaultTimeout(15000);
    await p.evaluate(() => window.vibeMeet.artifacts.onRoom(({instanceId,state}) => {
      if (state.model) window.r = {...state, instanceId};
    }));
    if (!restart) {
      await dialogs(app).nextOpenDialog({filePaths:[project]});
      await btn('新建项目').click();
      await btn('确认创建项目').click();
    } else {
      await p.locator('#composeBar .room-config-trigger').waitFor();
      await p.reload();
      await p.evaluate(() => window.vibeMeet.artifacts.onRoom(({instanceId,state}) => {
        if (state.model) window.r = {...state, instanceId};
      }));
    }
    await p.waitForFunction(() => window.r?.instanceId && window.r.model.drivers.every(d => d.installed));
  };
  const queue = async () => {
    const job = await p.evaluate(() => window.r.rows.find(r => r.job?.status === 'running').job);
    const result = await act('queue', {member:job.member,job:job.id,text:'WAITING'});
    assert.ok(result.ok, JSON.stringify(result));
  };
  try {
    await launch(false);
    await check('A','signed-in');
    await config('dev');
    await config('design');
    const menu = p.locator('.room-config-menu'), status = menu.locator('[role=status]');
    const search = menu.locator('.rc-search input'), row = menu.locator('[title="same-id"]');
    const open = async () => {
      await p.fill('#question','@小屿 ');
      await p.locator('#composeBar .room-config-trigger[title*="小屿"]').click();
      await status.waitFor();
    };
    const refresh = async () => {
      await btn('刷新模型列表').click();
      await menu.locator('[aria-busy=false]').waitFor({timeout:42000});
    };
    const hide = async () => { await p.keyboard.press('Escape'); await menu.waitFor({state:'hidden'}); };
    await open(); await refresh(); assert.match(await row.innerText(), /Account A/); await hide();
    await ask('@小屿 A1');
    await check('OUT','signed-out');
    await check('B','signed-in');
    catalog('Account B', false, 900);
    await open(); assert.equal(await row.count(),0);
    await refresh(); assert.match(await row.innerText(), /Account B/); await shot('account'); await hide();
    const start = Date.now();
    await ask('@小屿 B1'); await ask('@小屿 B2'); await ask('@阿澈 B3');
    const wire = origins(), threads = calls('thread/start').length, resumed = calls('thread/resume').length;
    console.log('A → OUT → B', JSON.stringify({wire,threads,resumed,ms:Date.now()-start,
      models:calls('turn').map(r=>[r.model,r.effort])}));
    assert.ok(Date.now()-start < 60000);
    assert.ok(calls('turn').every(r=>r.model==='same-id' && r.effort==='low'));
    const idleSince = Date.now();
    await open();
    catalog('',true); await refresh();
    assert.match(await status.innerText(),/失败.*上次缓存/);
    assert.doesNotMatch(await row.innerText(),/默认/);
    await menu.locator('[data-engine=pi]').click();
    const count = calls('model/list').length;
    await search.fill('Account B');
    const old = await row.allInnerTexts();
    console.log('cross source after failure',JSON.stringify(old));
    await shot('search');
    assert.equal(calls('model/list').length, count);
    await hide();
    assert.match(await p.locator('#composeBar .room-config-trigger').getAttribute('title'),/小屿.*same-id/);
    await open();
    for (const [scenario, timeout] of [['empty',0],['timeout',35000]]) {
      catalog(timeout ? 'late' : '',false,timeout);
      const at = Date.now();
      await refresh();
      const message = await status.innerText();
      assert.match(message,timeout ? /失败.*缓存/ : /未返回.*缓存/);
      assert.doesNotMatch(await row.innerText(),/默认/);
      await menu.locator('[data-engine=pi]').click();
      await search.fill('Account B');
      assert.equal(await row.count(),0);
      console.log('cross source',scenario,message,Date.now()-at);
      await menu.locator('[data-engine=codex]').click();
    }
    catalog('sample');
    await refresh();
    await menu.locator('[data-engine=pi]').click(); await refresh();
    const lists = [calls('model/list').length,calls('probe').length];
    await search.fill('sample');
    await menu.locator('[title="local/sample"]').waitFor();
    assert.match(await row.innerText(),/sample默认.*Codex · same-id.*本次返回/s);
    assert.match(await menu.locator('[title="local/sample"]').innerText(),/Pi · local\/sample/);
    await shot('recovered');
    await search.fill('not-available');
    assert.equal(await row.count(),0);
    assert.deepEqual([calls('model/list').length,calls('probe').length],lists);
    await hide(); await open(); await menu.locator('[data-engine=pi]').click();
    await search.fill('sample');
    assert.match(await row.innerText(),/上次缓存/);
    await hide();
    assert.equal(await p.evaluate(()=>window.r.memberConfigs.dev.model.model),'same-id');
    // Cross the actual idle lease, not a user-data or clock override.
    await delay(Math.max(0,62000-(Date.now()-idleSince)));
    await ask('@小屿 AFTER_IDLE');
    assert.equal(calls('thread/resume').length,1);
    assert.equal(origins().at(-1),'B');
    console.log('same epoch resume after idle',Date.now()-idleSince);
    await begin('@小屿 IN_FLIGHT');
    await waitFor('B already received',()=>calls('turn').at(-1)?.request==='IN_FLIGHT');
    await queue();
    await check('OUT','signed-out');
    const rejected = await act('ask',{text:'@阿澈 REJECT'});
    assert.equal(rejected.ok,false);
    assert.match(JSON.stringify(rejected),/登录状态/);
    writeFileSync(join(root,'finish-in-flight'),'done');
    await btn('取回小屿草稿').waitFor();
    await p.waitForFunction(()=>!window.r.dock.busy);
    assert.equal(await p.evaluate(()=>window.r.rows.find(r=>r.job?.followUp?.draft)?.job.followUp.text),'WAITING');
    await shot('queue');
    await check('UNKNOWN','unknown');
    await begin('@阿澈 UNKNOWN');
    await p.waitForFunction(()=>document.querySelector('#question').value==='@阿澈 UNKNOWN' && document.body.innerText.includes('登录状态'));
    assert.equal(calls('turn').length,6);
    await check('C','signed-in');
    const verify = async message => {
      const prev = origins().length;
      await begin(message);
      assert.equal(await p.locator('#question').inputValue(), message);
      await btn('打开模型选择器核对').click();
      await p.locator('.room-config-menu [title="same-id"]').waitFor();
      await p.keyboard.press('Escape');
      await p.locator('.room-config-menu').waitFor({state:'hidden'});
      assert.equal(origins().length, prev);
    };
    await verify('@阿澈 C1');
    await ask('@阿澈 C1');
    assert.equal(calls('thread/resume').length,1);
    assert.equal(origins().at(-1),'C');
    console.log('queue held, unknown denied, expired scope not resumed',JSON.stringify(origins()));
    writeFileSync(join(root,'hold-handshake'),'hold');
    const priorStarts = calls('thread/start').length;
    await begin('@小屿 DURING_HANDSHAKE');
    await waitFor('new handshake',()=>calls('thread/start').length===priorStarts+1);
    await check('OUT','signed-out');
    writeFileSync(join(root,'release-handshake'),'go');
    await p.waitForFunction(()=>!window.r.dock.busy && document.querySelector('#question').value==='@小屿 DURING_HANDSHAKE');
    assert.equal(calls('turn').length,7);
    console.log('revoked after thread/start, before turn/start: held draft, deliveries unchanged');
    await p.fill('#question','');
    await check('C','signed-in');
    assert.ok((await act('model',{member:'dev',modelConfig:{mode:'global'}})).ok);
    await p.evaluate(() => localStorage.setItem('aha.launcher.prefs',JSON.stringify({
      ...JSON.parse(localStorage.getItem('aha.launcher.prefs') || '{}'),defaultOrchestratorCli:'antigravity',
    })));
    await quitApp(app); app = null;
    label('D');
    await launch(true);
    await check('D','signed-in');
    await p.waitForFunction(() => window.r.memberConfigs.main.model.blockedSource === 'antigravity');
    await app.electronApp.evaluate(({ipcMain}) => {
      const map = ipcMain._invokeHandlers;
      const original = map.get('artifacts:room-action');
      globalThis.askCount = 0;
      map.set('artifacts:room-action', (event, arg) => {
        if (arg.op === 'ask') globalThis.askCount++;
        return original(event, arg);
      });
    });
    const ipc = () => app.electronApp.evaluate(() => globalThis.askCount);
    const draft = p.locator('#question'), send = p.locator('#ask');
    await draft.fill('BLOCKED');
    const disabled = await send.isDisabled(), notice = (await p.locator('body').innerText()).includes('尚不能验证工具限制');
    await shot('restricted');
    if (!disabled) await send.click();
    await draft.press('Enter');
    await act('state');
    console.log('restricted',JSON.stringify({disabled,notice,asks:await ipc(),held:await draft.inputValue(),turns:origins().length}));
    assert.deepEqual({wire,threads,resumed,old,disabled,notice,asks:await ipc()},
      {wire:['A','B','B','B'],threads:3,resumed:0,old:[],disabled:true,notice:true,asks:0});
    assert.equal(await draft.inputValue(),'BLOCKED');
    for (const text of ['@小屿 HOLD','@阿澈 看配色，@小屿 看性能','@林夏 看稿，@阿澈 看配色','阿澈看配色小屿看性能','“@阿澈 看稿”是引用']) {
      await draft.fill(text);
      assert.ok(await send.isDisabled(),text);
      await draft.press('Enter'); await act('state');
      assert.equal(await draft.inputValue(),text);
      assert.equal(await ipc(),0);
    }
    assert.equal(origins().length,7);
    assert.equal((await act('ask',{text:'@阿澈 看配色，@小屿 看性能'})).ok,false);
    assert.equal(await ipc(),1);
    assert.equal(origins().length,7);
    await verify('@阿澈 EXPLICIT');
    assert.equal(await ipc(),1);
    await ask('@阿澈 EXPLICIT');
    assert.equal(await ipc(),2);
    assert.equal(origins().at(-1),'D');
    assert.equal(calls('thread/resume').length,1);
    assert.equal(calls('turn').at(-1).model,'same-id');
    // Already accepted work can finish. A follow-up must honor the new default.
    assert.ok((await act('preferredCli',null)).ok);
    await p.waitForFunction(()=>!window.r.memberConfigs.main.model.blockedSource);
    await begin('ASK_FLIGHT');
    await btn('允许').waitFor();
    await queue();
    assert.ok((await act('preferredCli','antigravity')).ok);
    await p.waitForFunction(()=>window.r.memberConfigs.dev.model.blockedSource==='antigravity');
    assert.equal(await send.getAttribute('aria-label'),'停止林夏');
    assert.ok(await send.isEnabled());
    assert.ok(await p.getByText('停止林夏',{exact:true}).isEnabled());
    await draft.fill('@林夏 停止'); assert.ok(await send.isEnabled());
    await draft.fill('PENDING'); assert.ok(await send.isDisabled());
    await draft.press('Enter'); await act('state');
    assert.equal(await ipc(),3);
    await draft.fill('');
    await btn('允许').click();
    await btn('取回林夏草稿').waitFor();
    assert.equal(calls('response').length,1);
    assert.equal(origins().length,9);
    await draft.fill('RESELECT');
    await p.locator('#composeBar .room-config-trigger').click();
    await p.locator('.room-config-menu [data-engine=codex]').click();
    await p.locator('.rc-id').fill('chosen-again');
    await btn('应用').click();
    await p.locator('.room-config-menu').waitFor({state:'hidden'});
    assert.equal(await draft.inputValue(),'RESELECT');
    assert.ok(await send.isDisabled());
    await draft.press('Enter');
    assert.equal(await ipc(),3);
    assert.equal(await draft.inputValue(),'RESELECT');
    writeFileSync(join(root,'catalog.json'),JSON.stringify({rows:[
      {id:'chosen',model:'chosen-again',displayName:'Recovered',isDefault:true,supportedReasoningEfforts:[]},
    ]}));
    await btn('打开模型选择器核对').click();
    await btn('刷新模型列表').click();
    await p.locator('.room-config-menu [title="chosen-again"]').waitFor();
    await p.keyboard.press('Escape');
    await p.locator('.room-config-menu').waitFor({state:'hidden'});
    assert.equal(await ipc(),3);
    assert.ok(await send.isEnabled()); await send.click();
    await waitFor('manual recovery',()=>calls('turn').at(-1)?.model==='chosen-again');
    await p.waitForFunction(()=>!window.r.dock.busy);
    assert.equal(await ipc(),4);
    assert.deepEqual(calls('turn').slice(7).map(x=>x.request),['EXPLICIT','ASK_FLIGHT','RESELECT']);
    console.log('restricted mixed and keyboard IPC 0, host rejected, explicit peer, approval, queue held, manual recovery', JSON.stringify(origins()));
    await shot('reselected');
    await quitApp(app); app = null; await leakCheck(ctx);
  } catch (error) {
    if (app) { await shot('failure').catch(()=>{}); await hygiene(ctx); }
    throw error;
  }
});
