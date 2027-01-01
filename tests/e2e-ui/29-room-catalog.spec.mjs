import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createCtx, dialogs, hygiene, launchApp, leakCheck, quitApp, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

test('R9 project catalog, nested permissions, directory-only agy and exact Codex dispatch', { timeout:110000 }, async t => {
  if (process.platform === 'win32') return t.skip('POSIX local peers');
  const ctx = await createCtx('29-room-catalog');
  const { root } = ctx;
  const events = installRoomProviders(ctx);
  const calls = name => events().filter(e => e.event === name).map(e => e.detail);
  const first = join(root, 'first'), second = join(root, 'second');
  const manual = join(root, 'replacement', 'codex');
  for (const dir of [first, second, join(root,'replacement')]) mkdirSync(dir);
  for (const dir of [first, second]) writeFileSync(join(dir,'index.html'),'<h1>Fixture</h1>');
  const change = label => writeFileSync(manual, readFileSync(join(root, 'codex'),'utf8')
    .replace('exec ', 'export TEST_SOURCE=' + label + '\nexec '), { mode:0o700 });
  change('chosen');
  const agy = join(root,'agy-log');
  const counts = () => existsSync(agy) ? readFileSync(agy,'utf8').trim().split('\n') : [];
  writeFileSync(join(root,'agy'), [
    '#!/bin/sh', 'if [ "$1" = "--version" ];then echo 1.6.1;exit;fi',
    'echo "$* \${PWD##*/}" >> "' + agy + '"',
    'test "$*" = models || exit 9', 'if read -r line;then exit 10;fi',
    'case "$(cat "' + root + '/agy-data")" in',
    'auth) echo "Please sign in to view available models." >&2; exit 1;;',
    'error) echo synthetic-private-error >&2; exit 2;;',
    '*) cat "' + root + '/agy-data";; esac',
  ].join('\n'), {mode:0o700});
  const row = model => ({id:'menu-key', model, displayName:'Fixture Astra',isDefault:true,
    defaultReasoningEffort:'low',supportedReasoningEfforts:['low','high','ultra'].map(reasoningEffort=>({reasoningEffort}))});
  const data=(rows,delay=0,fail=false)=>writeFileSync(join(root,'catalog.json'),JSON.stringify({ rows, delay, fail }));
  data([row('wire-v1')]);
  const shots=process.env.AHA_ROOM_SHOTS;
  if(shots)mkdirSync(shots,{recursive:true});
  await initProfile(ctx.userData);
  let app;
  try {
    app=await launchApp(ctx,{roomShell:true});
    const p=app.page;
    p.setDefaultTimeout(11000);
    const shot=async (name)=>{if(shots) await p.screenshot({path:join(shots,'catalog-'+name+'.png'),scale:'css'});};
    const btn=name=>p.getByRole('button',{name,exact:true});
    const trigger=p.locator('#composeBar .room-config-trigger'), menu=p.locator('.room-config-menu');
    const tiers=p.locator('.rc-tiers'), permission=menu.locator('.rc-permission');
    const search=menu.locator('.rc-search input'), status=menu.locator('[role=status]');
    const select=id=>menu.locator('[data-engine="'+id+'"]').click();
    const refresh=async()=>{await btn('刷新模型列表').click();await menu.locator('[aria-busy=false]').waitFor();};
    const hide=async()=>{await p.keyboard.press('Escape');await menu.waitFor({state:'hidden'});};
    const apply=async()=>{await btn('应用').click();await menu.waitFor({state:'hidden'});};
    const project=async path=>{
      const prev=await p.evaluate(()=>window.r?.instanceId);
      await dialogs(app).nextOpenDialog({filePaths:[path]});
      await btn('新建项目').click();
      if (path===first) {
        await p.locator('.rc-initial .room-config-trigger[data-provider=codex]').click();
        await status.waitFor();
        assert.match(await status.innerText(),/尚无可信目录/);
        await permission.click();await tiers.waitFor();await shot('create');
        await p.keyboard.press('Escape');await menu.locator('.rc-permission:focus').waitFor();await hide();
      }
      await btn('确认创建项目').click();
      await p.waitForFunction(id=>window.r?.instanceId && window.r.instanceId!==id &&
        window.r.model.drivers.every(d=>d.installed),prev);
    };
    const ask=async text=>{
      await p.fill('#question',text);await p.press('#question','Enter');
      await p.waitForFunction(s=>!window.r.dock.busy&&window.r.rows.some(r=>r.text.includes('已完成 '+s)),text);
    };
    const settings=async()=>{
      await btn('讨论室设置').click();await btn('管理 CLI 与模型').click();
      const item=p.locator('li[data-tool-id=codex]');
      if (!await item.locator('.cli-mgr-path').isVisible()) await item.getByRole('button',{name:'详情',exact:true}).click();
      return item;
    };
    const back=async()=>{await p.keyboard.press('Escape');await p.locator('#drawer').getByRole('button',{name:'返回',exact:true}).click();};
    const scoped=()=>p.evaluate(()=>window.vibeMeet.agentSessions.providerModels({
      provider:'codex',scope:{instanceId:window.r.instanceId}}));
    await p.evaluate(()=>window.vibeMeet.artifacts.onRoom(({instanceId,state})=>{if(state.model)window.r={...state,instanceId};}));
    await project(first);
    const act=(op,value)=>p.evaluate(({op,value})=>window.vibeMeet.artifacts.roomAction({
      instanceId:window.r.instanceId,op,value}),{op,value});
    const invalid=await p.evaluate(()=>window.vibeMeet.agentSessions.providerModels({
      provider:'antigravity',refresh:true,scope:{pickedFolder:'/not-a-picked-project'}}));
    assert.ok(!invalid.ok || invalid.available===false);
    assert.ok((await act('preferredCli','antigravity')).ok);
    await p.waitForFunction(()=>window.r.model.blockedSource==='antigravity');
    const flags=await p.evaluate(()=>[window.r.coordination.enabled,...Object.values(window.r.memberConfigs)
      .map(c=>[c.model.blockedSource,c.readOnly,c.effectiveNetwork])]);
    assert.deepEqual(flags,[false,...Array(3).fill(['antigravity',true,false])]);
    for(const [op,value] of [['model',{member:'main',modelConfig:{mode:'global'}}],['ask',{text:'BLOCK'}],
        ['ask',{text:'@小屿 BLOCK'}]]) {
      const denied=await act(op,value);
      assert.equal(denied.ok,false);assert.match(JSON.stringify(denied),/Antigravity/);
    }
    assert.deepEqual(calls('turn'),[]);assert.deepEqual(counts(),[]);
    console.log('blocked global',JSON.stringify(flags),'receipts 0');
    assert.ok((await act('preferredCli',null)).ok);
    await p.waitForFunction(()=>!window.r.model.blockedSource);
    const item=await settings();
    await p.fill('#cli-env-codex','TEST_PROFILE=fixture');await p.locator('#cli-env-codex').press('Tab');
    await item.locator('.cli-mgr-env-editor .settings-save-success').waitFor();await back();
    await trigger.click();await status.waitFor();
    assert.equal(await menu.locator('.rc-models button').count(),1);
    assert.equal(await tiers.count(),0);
    assert.equal(await permission.innerText(),'替我批准');
    await search.fill('Astra');
    assert.equal(await menu.locator('.rc-models button').count(),0);
    await search.fill('');await shot('cold');
    assert.equal(calls('model/list').length,0);
    await permission.press('Enter');
    await tiers.waitFor();
    await p.locator('[data-tier=ask]:focus').waitFor();
    await p.keyboard.press('ArrowDown');
    await p.locator('[data-tier=auto]:focus').waitFor();
    await p.keyboard.press('ArrowDown');
    await p.locator('[data-tier=full-access]:focus').waitFor();
    assert.equal(await tiers.locator('[aria-checked=true]').innerText(),'替我批准');
    await shot('keyboard');
    await p.keyboard.press('Enter');await tiers.waitFor({state:'hidden'});
    assert.equal(await permission.innerText(),'完全访问');
    await permission.press('Space');await tiers.waitFor();await p.keyboard.press('Escape');
    await menu.locator('.rc-permission:focus').waitFor();
    await permission.click();await tiers.waitFor();
    await menu.locator('.rc-id').click();
    await tiers.waitFor({state:'hidden'});await menu.locator('.rc-id:focus').waitFor();
    await p.mouse.click(40,90);await menu.waitFor({state:'hidden'});
    assert.equal(await trigger.getAttribute('data-permission'),'auto');
    await trigger.click();await refresh();
    const wire=menu.locator('[title="wire-v1"]');
    await wire.waitFor();assert.match(await wire.innerText(),/Fixture Astra.*默认/);
    assert.equal((await scoped()).models[0].defaultEffort,'low');
    await wire.click();await menu.locator('input[type=range]').press('End');await shot('fresh');
    await apply();await trigger.click();await menu.locator('[title="wire-v1"] svg').waitFor();
    await hide();await ask('FIRST');
    assert.deepEqual(calls('origin'),['model/list','thread/start','turn/start'].map(m=>[m,'A','auto','fixture']));
    assert.equal(calls('turn')[0].model,'wire-v1');assert.equal(calls('turn')[0].effort,'ultra');
    for(const fail of [true,false]) {
      data([],0,fail);await trigger.click();await refresh();await wire.waitFor();
      assert.match(await status.innerText(),fail?/失败.*缓存/:/未返回.*缓存/);
      await hide();await trigger.click();await wire.waitFor();assert.match(await status.innerText(),/缓存/);await hide();
    }
    await trigger.click();await search.fill('Gemini');
    await menu.getByText(/查看 Gemini/).click();
    assert.deepEqual(counts(),[]);
    for(const [reply,expected] of [['auth',/未登录/],['error',/获取失败/],['other-model  Other',/没有可识别/],
      ['gemini-synthetic-high  Gemini Synthetic (High)\nother-model  Other',/本次返回/]]) {
      writeFileSync(join(root,'agy-data'),reply);
      await refresh();
      assert.match(await status.innerText(),expected);
      assert.doesNotMatch(await menu.innerText(),/synthetic-private-error/);
    }
    assert.equal(await menu.locator('.rc-models button').count(),1);
    assert.ok(await menu.locator('[title="gemini-synthetic-high"]').isDisabled());
    assert.ok(await btn('应用').isDisabled());assert.ok(await permission.isDisabled());
    assert.match(await menu.innerText(),/仅工作台可用/);
    await shot('restricted');await hide();
    assert.deepEqual((await scoped()).models.map(x=>x.model),['wire-v1']);
    for(const member of ['main','dev']) {
      const rejected=await p.evaluate(member=>window.vibeMeet.artifacts.roomAction({
        instanceId:window.r.instanceId,op:'model',value:{member,modelConfig:{mode:'custom',cliId:'antigravity',model:'gemini-synthetic-high'}},
      }),member);
      assert.equal(rejected.ok,false);
    }
    assert.deepEqual(counts(),Array(4).fill('models first'));
    assert.equal(await trigger.getAttribute('data-provider'),'codex');
    await app.electronApp.evaluate(({BrowserWindow})=>{
      const w=BrowserWindow.getAllWindows()[0];w.setMinimumSize(860,520);w.setContentSize(898,600);
    });
    await p.waitForFunction(()=>innerWidth===898&&innerHeight===600);
    assert.equal((await p.locator('#chat').boundingBox()).width,322);
    await trigger.click();await permission.click();await tiers.waitFor();
    const bounds=await tiers.evaluate(el=>{const r=el.getBoundingClientRect();return [r.left,r.top,r.right,r.bottom,el.clientHeight,el.scrollHeight];});
    console.log('narrow 322',JSON.stringify(bounds));
    assert.ok(bounds[0]>=0 && bounds[1]>=0 && bounds[2]<=898 && bounds[3]<=600 && bounds[4]===bounds[5]);
    await shot('narrow');await p.keyboard.press('Escape');await menu.locator('.rc-permission:focus').waitFor();await hide();
    await app.electronApp.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setContentSize(1280,800));
    await btn('新建讨论室').click();await p.locator('.rc-initial .room-config-trigger').click();
    await wire.waitFor();await permission.click();await tiers.waitFor();await shot('room');
    await p.keyboard.press('Escape');await menu.locator('.rc-permission:focus').waitFor();await hide();
    await p.locator('.discussion-dialog').getByRole('button',{name:'取消',exact:true}).click();
    await trigger.click();
    data([row('late-A')],3200);
    const prior=calls('model/list').length;
    await btn('刷新模型列表').click();
    await waitFor('A receives',()=>calls('model/list').length===prior+1);
    await hide();await project(second);
    await p.fill('#question','@小屿 看性能');
    await p.waitForFunction(()=>document.querySelector('#composeBar .room-config-trigger').title.includes('小屿'));
    await trigger.click();await menu.locator('.rc-lock').waitFor();
    await new Promise(r=>setTimeout(r,3300));
    assert.deepEqual((await scoped()).models,[]);assert.equal(await menu.locator('.rc-models button').count(),1);
    await shot('member');await hide();await p.fill('#question','');
    data([row('late-program')],4600);await trigger.click();await btn('刷新模型列表').click();
    await waitFor('B receives',()=>calls('model/list').length===prior+2);
    await select('claude');await hide();
    const rowEl=await settings();
    await dialogs(app).nextOpenDialog({filePaths:[manual]});
    await rowEl.getByRole('button',{name:'选择程序',exact:true}).click();
    await rowEl.locator('.cli-mgr-path').filter({hasText:manual}).waitFor();
    await back();
    assert.deepEqual((await scoped()).models,[]);
    data([row('selected-wire')]);await trigger.click();await refresh();
    await menu.locator('[title="selected-wire"]').click();await menu.locator('input[type=range]').press('End');
    await apply();await ask('SECOND');
    await new Promise(r=>setTimeout(r,4700));
    assert.equal((await scoped()).models[0].model,'selected-wire');
    assert.equal(calls('turn').at(-1).model,'selected-wire');
    assert.deepEqual(calls('origin').slice(-3),['model/list','thread/start','turn/start'].map(m=>[m,'B','chosen','fixture']));
    const editor=await settings();
    await p.fill('#cli-env-codex','TEST_PROFILE=changed');await p.locator('#cli-env-codex').press('Tab');
    await editor.locator('.cli-mgr-env-editor .settings-save-success').waitFor();await back();
    assert.deepEqual((await scoped()).models,[]);
    data([row('selected-wire')]);await trigger.click();await refresh();
    await menu.locator('[title="selected-wire"]').waitFor();await hide();await ask('CHANGED');
    assert.deepEqual(calls('origin').slice(-3),['model/list','thread/start','turn/start'].map(m=>[m,'B','chosen','changed']));
    const key=()=>p.evaluate(async()=>(await window.vibeMeet.localTools.list()).tools.find(t=>t.id==='codex').programId);
    const original=await key();change('updated');
    await settings();
    await p.locator('#cli-mgr-detail-codex .cli-mgr-footer').getByRole('button',{name:'重新检测',exact:true}).click();
    await waitFor('program identity changed',async()=>{const after=await key();return !!after&&original!==after;});
    await back();assert.deepEqual((await scoped()).models,[]);
    data([row('new-version')]);await trigger.click();await refresh();
    console.log('upgrade',await status.innerText(), calls('origin').at(-1), (await scoped()).models.map(x=>x.model));
    await menu.locator('[title="new-version"]').waitFor();
    assert.equal(await menu.locator('.rc-id').inputValue(),'selected-wire');
    const invalidEffort=await act('model',{member:'main',modelConfig:{mode:'custom',cliId:'codex',model:'new-version',effort:'unsupported'}});
    assert.equal(invalidEffort.ok,false);
    assert.match(JSON.stringify(invalidEffort),/不支持思考等级/);
    assert.deepEqual(calls('origin').at(-1),['model/list','B','updated','changed']);
    console.log('catalog contexts',JSON.stringify(calls('origin')), 'agy',JSON.stringify(counts()));
    await hide();await quitApp(app);app=null;
    app=await launchApp(ctx,{roomShell:true,label:'restart'});
    const q=app.page;
    const reopened=q.locator('#composeBar .room-config-trigger');
    await reopened.waitFor();
    assert.match(await reopened.getAttribute('title'),/selected-wire/);
    const before=calls('model/list').length;
    await reopened.click();
    await q.locator('.room-config-menu [role=status]').waitFor();
    assert.equal(await q.locator('.rc-id').inputValue(),'selected-wire');
    assert.equal(calls('model/list').length,before);
    await q.keyboard.press('Escape');
    await q.fill('#question','SECOND_AGAIN');await q.press('#question','Enter');
    await waitFor('saved turn',()=>calls('turn').at(-1)?.request==='SECOND_AGAIN');
    const saved=calls('turn').at(-1);
    assert.equal(saved.model,'selected-wire');assert.equal(saved.effort,'ultra');
    assert.deepEqual(calls('origin').at(-1),['turn/start','B','updated','changed']);
    console.log('restart',saved.model,saved.effort,calls('origin').at(-1));
    await quitApp(app);await leakCheck(ctx);app=null;
  } catch (error) {
    if (app) {
      if (shots) await app.page.screenshot({path:join(shots,'failed-29.png'),scale:'css'}).catch(()=>{});
      await hygiene(ctx);
    }
    throw error;
  }
});
