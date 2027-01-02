// Production admission gates, exercised with local synthetic peers only.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec } from './support/harness.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';
import { initProfile } from './support/profile.mjs';
import { openRoomInfo } from './support/room-info.mjs';

async function setup(ctx, disabled = false) {
  ctx.env.OPENAI_API_KEY = 'isolated-fixture';
  const events = installRoomProviders(ctx);
  const fixture = join(ctx.root,'fixture.mjs');
  writeFileSync(fixture,readFileSync(fixture,'utf8').replace('local variant 1000', 'openai variant 1000').replace('const cwd = process.cwd();',
    "if (args.includes('--bare') || args[0] === 'models') log('directory-only'); else if (engine !== 'codex') log('driver-start'); const cwd = process.cwd();"));
  writeFileSync(fixture,readFileSync(fixture,'utf8').replace("log('initialize',", "log(args.includes('--bare') ? 'directory-init' : 'initialize',"));
  const cwd=join(ctx.root,'first');
  mkdirSync(cwd);
  writeFileSync(join(cwd,'index.html'),'<h1>Local project</h1>');
  writeFileSync(join(ctx.root,'catalog-variants'),'');
  await initProfile(ctx.userData);
  const app=await launchApp(ctx,{roomShell:true});
  const p=app.page;
  p.setDefaultTimeout(12000);
  const btn=name=>p.getByRole('button',{name,exact:true});
  if(disabled) {
    await p.evaluate(()=>localStorage.setItem('aha.launcher.prefs', JSON.stringify({
      ...JSON.parse(localStorage.getItem('aha.launcher.prefs')||'{}'),
      defaultOrchestratorCli:'pi',disabledClis:['pi'],
    })));
    await p.reload();
    await btn('新建项目').waitFor();
  }
  await p.evaluate(()=>window.vibeMeet.artifacts.onRoom(({instanceId,state})=>{
    if(state.model) window.r={instanceId,...state};
  }));
  const act=(op,value)=>p.evaluate(({op,value})=>window.vibeMeet.artifacts.roomAction({
    op,value,instanceId:window.r.instanceId,
  }),{op,value});
  await dialogs(app).nextOpenDialog({filePaths:[cwd]});
  await btn('新建项目').click();
  await p.locator('.rc-initial .room-config-trigger').waitFor();
  if(disabled) assert.match(await p.locator('.rc-initial .room-config-trigger').innerText(),/Pi/);
  await btn('确认创建项目').click();
  await p.waitForFunction(()=>window.r?.model.drivers.filter(d=>d.installed).length>=3);
  const field=p.locator('#question');
  const shot=async label=>{
    if(process.env.AHA_ROOM_SHOTS) await p.screenshot({path:join(process.env.AHA_ROOM_SHOTS,label+'.png'),scale:'css'});
  };
  const refused=async (label,reason,text='LOCAL')=>{
    await field.fill(text);
    await p.waitForFunction(()=>document.querySelector('#ask').disabled);
    assert.match(await p.locator('body').innerText(),reason);
    await field.press('Enter');
    const res=await act('ask',{text});
    assert.equal(res.ok,false);
    assert.match(JSON.stringify(res),reason);
    assert.equal(await field.inputValue(),text);
    assert.deepEqual(await p.evaluate(()=>[window.r.dock.busy,window.r.rows.some(r=>r.job)]),[false,false]);
    assert.deepEqual(events().filter(e=>['driver-start','prompt','turn','received','initialize'].includes(e.event)),[]);
    console.log(label,'disabled + Enter + host denied, draft kept, starts=0 deliveries=0');
    await shot(label);
  };
  return {p,app,cwd,btn,act,refused,events,shot};
}
spec('36-room-bind','Unbound recipients keep the model and draft, including engine defaults',async(t,ctx)=>{
  if(process.platform==='win32') return t.skip('POSIX fixture peers');
  const {p,app,act,refused,events,shot}=await setup(ctx);
  await p.waitForFunction(()=>window.r.model.drivers.every(d=>d.installed));
  for(const cliId of ['claude','opencode','pi']){
    for(const model of [null,'local/variant']){
      const res=await act('model',{member:'main',modelConfig:{mode:'custom',cliId,model,effort:null}});
      assert.ok(res.ok,JSON.stringify(res));
      await p.waitForFunction(({cliId,model})=>window.r.model.provider===cliId && window.r.model.model===model,{cliId,model});
      if(cliId==='opencode') assert.ok(await p.evaluate(()=>window.r.memberConfigs.main.readOnly));
      await refused(cliId+(model?'-manual':'-default'),/核实收件账号/);
    }
    const trigger=p.locator('#composeBar .room-config-trigger');
    await trigger.click();
    const menu=p.locator('.room-config-menu');
    await menu.locator('[role=status]').filter({hasText:'核实收件账号'}).waitFor();
    if(cliId==='pi'){
      await menu.locator('[title="openai/variant"]').waitFor();
      assert.equal(await menu.locator('input[type=range]').count(),0);
      assert.equal(events().filter(e=>e.engine==='pi' && e.event==='probe').length,1);
    }
    await shot(cliId+'-notice');
    await p.keyboard.press('Escape');
    await menu.waitFor({state:'hidden'});
  }
  await refused('mixed',/核实收件账号/,'@林夏 LOCAL，@小屿 CHECK');
  await quitApp(app);await leakCheck(ctx);
});
spec('36-room-disabled','Disabled explicit Pi default survives first, quick new and reopening',async(t,ctx)=>{
  if(process.platform==='win32') return t.skip('POSIX fixture peers');
  const {app,p,cwd,refused}=await setup(ctx,true);
  const check=async label=>{
    if(!await p.locator('#question').isVisible()) await p.click('#chatToggle');
    const state=await p.evaluate(()=>Object.values(window.r.memberConfigs).map(s=>[s.model.provider,s.model.model,s.model.disabled]));
    assert.equal(state.length,3);
    for(const row of state) assert.deepEqual(row,['pi',null,true]);
    await refused(label,/已停用/);
  };
  await check('first');
  writeFileSync(join(cwd,'notes.md'),'# Local reference');
  const info=p.locator('#info');
  if(!await info.isVisible()) await p.click('#infoToggle');
  await openRoomInfo(info,'文件');
  await info.locator('.wrp-tree-row[title="notes.md"]').click();
  await p.locator('[title="以此文件新开讨论室"]').click();
  await p.locator('.room-primary').getByText('notes.md',{exact:true}).waitFor();
  await check('quick');
  await p.locator('.roomItem',{hasText:'项目讨论室'}).click();
  await p.locator('.room-primary').getByText('index.html',{exact:true}).waitFor();
  await check('reopen');
  await quitApp(app);await leakCheck(ctx);
});
