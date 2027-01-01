import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCtx, dialogs, hygiene, launchApp, leakCheck, quitApp, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

function scenario(name, outer, body) {
  test('R9 ' + name, { timeout:105000 }, async t => {
    if (process.platform === 'win32') return t.skip('POSIX peers');
    const ctx = await createCtx('31-' + name);
    const { root } = ctx;
    const events = installRoomProviders(ctx);
    ctx.env.TEST_PROFILE = outer;
    const codex = join(root,'codex'), project = join(root,'first');
    mkdirSync(project);
    writeFileSync(join(project,'index.html'),'<h1>Fixture</h1>');
    const probes = join(root,'checks');
    const checks = () => existsSync(probes) ? readFileSync(probes,'utf8').trim().split('\n') : [];
    writeFileSync(codex,readFileSync(codex,'utf8').replace('exec ',[
      'if [ "$1" = login ]; then',
      '  echo "$TEST_PROFILE" >> "' + probes + '"',
      '  case "$TEST_PROFILE" in OUT) echo "Not logged in"; exit 1;; UNKNOWN) echo "Error checking login status"; exit 1;; SLOW) /bin/sleep 2; echo "Not logged in"; exit 1;; esac',
      'fi','exec ',
    ].join('\n')));
    const calls = event => events().filter(e=>e.event===event).map(e=>e.detail);
    const wire = () => calls('origin').map(([op,,,label])=>[op,label]);
    const catalog = (id, delay=0, fail=false) => writeFileSync(join(root,'catalog.json'),JSON.stringify({
      rows:id?[{id:'item',model:id,displayName:id==='same-id'?'Account A':'Replacement',isDefault:true,
        defaultReasoningEffort:'low',supportedReasoningEfforts:[{reasoningEffort:'low'}]}]:[],delay,fail,
    }));
    catalog('same-id');
    await initProfile(ctx.userData);
    const app = await launchApp(ctx,{roomShell:true});
    const p = app.page;
    p.setDefaultTimeout(12000);
    const shot = async key => {
      if (process.env.AHA_ROOM_SHOTS)
        await p.screenshot({path:join(process.env.AHA_ROOM_SHOTS,'31-'+name+'-'+key+'.png'),scale:'css'});
    };
    try {
      const btn = text => p.getByRole('button',{name:text,exact:true});
      await p.evaluate(()=>{
        window.vibeMeet.artifacts.onRoom(({instanceId,state})=>{if(state.model)window.r={...state,instanceId};});
        window.vibeMeet.localTools.onChecksChanged(({checks})=>{
          window.auth = checks.find(c=>c.id==='codex')?.auth;
        });
      });
      const set = async tag => assert.ok(await p.evaluate(async value=>(await window.vibeMeet.cliEnv.set({
        codex:{TEST_PROFILE:value},
      })).ok,tag));
      const force = () => p.evaluate(()=>window.vibeMeet.localTools.checks({ids:['codex'],kinds:['auth'],force:true,manual:true}));
      const check = async (action=force) => {
        const n = checks().length;
        await action();
        await waitFor('local status peer',()=>checks().length>n);
        await p.waitForFunction(()=>window.auth?.phase==='done');
        return [checks().at(-1),await p.evaluate(()=>window.auth.finding.state)];
      };
      await set('B');
      await dialogs(app).nextOpenDialog({filePaths:[project]});
      await btn('新建项目').click();await btn('确认创建项目').click();
      await p.waitForFunction(()=>window.r?.instanceId && window.r.model.drivers.every(d=>d.installed));
      const act = (op,value) => p.evaluate(({op,value})=>window.vibeMeet.artifacts.roomAction({
        instanceId:window.r.instanceId,op,value}),{op,value});
      assert.ok((await act('model',{member:'dev',modelConfig:{mode:'custom',cliId:'codex',model:'same-id',effort:'low'}})).ok);
      const read = async (refresh=false) => p.evaluate(async refresh=>{
        const result=await window.vibeMeet.agentSessions.providerModels({
          provider:'codex',scope:{instanceId:window.r.instanceId},refresh,
        });
        return {ids:result.models?.map(m=>m.model),stale:!!result.stale,available:result.available,notice:result.notice};
      },refresh);
      const menu=p.locator('.room-config-menu'), input=p.locator('#question');
      const trigger=p.locator('#composeBar .room-config-trigger[title*="小屿"]');
      const status=menu.locator('[role=status]');
      const open=async()=>{await input.fill('@小屿 ');await trigger.click();await status.waitFor();};
      const cancel=async()=>{await menu.locator('.rc-actions').getByText('取消',{exact:true}).click();await menu.waitFor({state:'hidden'});};
      const reload=btn('刷新模型列表');
      await body({p,root,read,open,menu,status,cancel,reload,trigger,btn,input,calls,wire,set,force,check,checks,shot,act,catalog});
      const selected=await p.evaluate(()=>window.r.memberConfigs.dev.model);
      assert.deepEqual([selected.model,selected.effort],['same-id','low']);
      await quitApp(app);await leakCheck(ctx);
    } catch (error) { await shot('failed').catch(()=>{});await hygiene(ctx);throw error; }
  });
}

scenario('panel','OUT',async ({p,read,open,status,cancel,reload,btn,input,wire,check,shot,act})=>{
  assert.deepEqual((await read(true)).ids,['same-id']);
  assert.ok((await act('ask',{text:'@小屿 COLD'})).ok);
  const received=['model/list','thread/start','turn/start'].map(op=>[op,'B']);
  assert.deepEqual(wire(),received);
  await btn('讨论室设置').click();await btn('管理 CLI 与模型').click();
  const item=p.locator('li[data-tool-id=codex]');
  if(!await item.locator('.cli-mgr-path').isVisible())await item.getByRole('button',{name:'详情',exact:true}).click();
  assert.equal(await p.locator('#cli-env-codex').inputValue(),'TEST_PROFILE=B');
  await p.waitForFunction(()=>window.auth?.phase==='done');
  const checked=await check(()=>p.locator('#cli-mgr-detail-codex .cli-mgr-footer').getByText('重新检测',{exact:true}).click());
  await shot('check');
  await p.keyboard.press('Escape');await p.locator('#drawer').getByRole('button',{name:'返回',exact:true}).click();
  await open();
  // V2.28 opens on missing evidence by joining one automatic query.
  await p.locator('.room-config-menu [title="same-id"]').waitFor();
  assert.deepEqual(wire(), [...received, ['model/list','B']]);
  const disabled=await reload.isDisabled();
  const notice=await status.innerText();
  assert.match(notice, /本次返回|上次缓存/);
  await shot('menu');await cancel();
  await input.fill('@小屿 AFTER');await input.press('Enter');
  await p.waitForFunction(()=>!window.r.dock.busy && (window.r.rows.some(r=>r.text.includes('已完成 AFTER')) ||
    (document.querySelector('#question').value==='@小屿 AFTER' && document.body.innerText.includes('登录状态'))));
  await shot('after');
  console.log('panel',JSON.stringify({checked,disabled,notice,draft:await input.inputValue(),wire:wire()}));
  assert.deepEqual(checked,['B','signed-in']);assert.equal(disabled,false);assert.equal(await input.inputValue(),'');
  assert.deepEqual(wire(),[...received,...received]);
});

scenario('reverse','A',async ({read,set,check,act,wire})=>{
  const results=[];
  for(const tag of ['B','OUT','UNKNOWN']) {
    await set(tag);
    const at=wire().length;
    const checked=await check();
    const view=await read(true);
    const response=await act('ask',{text:'@小屿 SAMPLE'});
    const received=wire().slice(at);
    console.log('reverse',JSON.stringify({tag,checked,view,sent:response.ok,received}));
    results.push([checked,view.available,response.ok,received]);
  }
  assert.deepEqual(results,[
    [['B','signed-in'],true,true,[['model/list','B'],['thread/start','B'],['turn/start','B']]],
    [['OUT','signed-out'],false,false,[]],
    [['UNKNOWN','unknown'],false,false,[]],
  ]);
});

scenario('switch','OUT',async ({p,read,open,menu,status,cancel,reload,calls,wire,set,check,checks,shot,act,catalog})=>{
  assert.deepEqual(await check(),['B','signed-in']);
  await set('SLOW');
  await waitFor('delayed local status',()=>checks().at(-1)==='SLOW');
  assert.equal((await read(true)).available,false);
  assert.equal((await act('ask',{text:'@小屿 CHECKING'})).ok,false);
  assert.deepEqual(wire(),[]);
  await set('B');
  await waitFor('new effective environment',()=>checks().at(-1)==='B');
  await p.waitForFunction(()=>window.auth?.phase==='done' && window.auth.finding.state==='signed-in');
  assert.deepEqual((await read(true)).ids,['same-id']);
  await open();
  catalog('late-id',3400);
  await reload.click();
  await waitFor('late directory',()=>calls('model/list').length===2);
  await cancel();await open();
  await menu.locator('[aria-busy=true]').waitFor();
  await set('OUT');
  await p.waitForFunction(()=>window.auth?.finding?.state==='signed-out');
  await p.waitForFunction(()=>document.querySelector('.room-config-menu [role=status]')?.innerText.includes('登录状态'));
  assert.equal(await reload.isDisabled(),true);
  assert.equal(await menu.locator('[title="same-id"]').count(),0);
  await shot('denied');
  await set('C');
  await p.waitForFunction(()=>window.auth?.phase==='done' && window.auth.finding.state==='signed-in');
  await p.waitForFunction(()=>document.querySelector('.room-config-menu [role=status]')?.innerText.includes('尚无可信目录'));
  catalog('current-id');
  await reload.click();
  await menu.locator('[title="current-id"]').waitFor();
  // Cross the delayed result of the old directory without another refresh.
  await p.waitForTimeout(3600);
  assert.equal(await menu.locator('[title="late-id"]').count(),0);
  assert.match(await menu.locator('[title="current-id"]').innerText(),/默认/);
  assert.deepEqual((await read()).ids,['current-id']);
  assert.equal(await menu.locator('.rc-id').inputValue(),'same-id');
  await shot('current');
  await cancel();
  console.log('switched',JSON.stringify({checks:checks(),wire:wire(),status:await read()}));
  assert.deepEqual(wire(),[['model/list','B'],['model/list','B'],['model/list','C']]);
});

scenario('remount','B',async ({p,read,open,menu,status,cancel,reload,calls,shot,catalog})=>{
  const old=menu.locator('[title="same-id"]'), next=menu.locator('[title="new-id"]');
  const search=menu.locator('.rc-search input');
  const select=id=>menu.locator('[data-engine="'+id+'"]').click();
  const rows=async()=>({old:await old.allInnerTexts(),next:await next.allInnerTexts(),status:await status.allInnerTexts()});
  const cases=[];
  for (const [name,id,delay,fail,early] of [
    ['empty','',3400,false,false],['success','new-id',4300,false,true],
    ['failure','',3400,true,true],['timeout','',35000,false,false],
  ]) {
    catalog('same-id');await read(true);await open();await old.waitFor();
    assert.match(await old.innerText(),/默认/);
    const before=calls('model/list').length;
    catalog(id,delay,fail);
    await reload.click();
    await waitFor('one explicit request',()=>calls('model/list').length===before+1);
    await cancel();await open();await old.waitFor();
    const pending={busy:await reload.getAttribute('aria-busy'),disabled:await reload.isDisabled(),...await rows()};
    if(name==='empty') await shot('pending');
    if(early){await select('pi');await search.fill('Account A');}
    const pendingCross=early?await old.count():0;
    let host;
    await waitFor('host refresh resolution',async()=>{
      host=await read();
      return id ? host.ids?.[0]===id : host.stale && /失败|未返回/.test(host.notice);
    },{timeoutMs:43000});
    // Synchronize rendering after an independent host read without another refresh.
    await p.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true)))));
    if(!early){await shot(name+'-source');await select('pi');await search.fill('Account A');}
    const staleCross=await old.count();
    if(id)await search.fill('Replacement');
    const cross=await rows();
    await shot(name+'-cross');
    await select('codex');await status.waitFor();
    const source=await rows();
    console.log(name,JSON.stringify({pending,pendingCross,host,cross,source,requests:calls('model/list').length-before}));
    assert.equal(calls('model/list').length,before+1);
    cases.push({id,pending,pendingCross,staleCross,cross,source});
    await cancel();
  }
  for(const {id,pending,pendingCross,staleCross,cross,source} of cases) {
    assert.equal(pending.busy,'true');assert.equal(pending.disabled,true);
    assert.doesNotMatch(pending.old[0],/默认/);assert.equal(pendingCross,0);
    assert.equal(staleCross,0);
    if(id) {
      assert.equal(cross.next.length,1);assert.equal(source.old.length,0);
      assert.match(source.next[0],/Replacement默认/);
    } else {
      assert.match(source.status[0],/(失败|未返回).*缓存/);
      assert.doesNotMatch(source.old[0],/默认/);assert.match(source.old[0],/same-id/);
    }
  }
});
