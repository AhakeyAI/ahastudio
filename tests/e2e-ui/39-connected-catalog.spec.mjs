import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,rmSync,statSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {dialogs,launchApp,leakCheck,quitApp,spec,waitFor} from './support/harness.mjs';
import {installRoomProviders} from './support/room-config-fixture.mjs';
import {initProfile} from './support/profile.mjs';

async function setup(ctx,{guide=false,extra=false,repair=false}={}) {
  const path=name=>join(ctx.root,name);
  const events=installRoomProviders(ctx);
  ctx.env.AHA_E2E_CAPTURE_TERMINAL='1';
  const peer=path('fixture.mjs');
  writeFileSync(peer,readFileSync(peer,'utf8')
    .replace("engine + ' 1.2.3'","engine + ' 0.180.0-alpha.5.1'")
    .replace("if (args.includes('login')) {", "if (args.includes('login')) { log('status'); if(existsSync(join(root,'out'))){console.error('Not logged in');process.exit(1);}")
    .replace("account:{type:'chatgpt'}","account:{type:'chatgpt',email:'cloud'+'@'+'example.invalid',planType:'plus'}"));
  for(const name of ['claude','pi','opencode'])rmSync(path(name));
  if(repair)writeFileSync(peer,readFileSync(peer,'utf8')
    .replace("log('status');","log('status',process.env.CODEX_HOME?.includes('selected profile')?'B':'A');")
    .replace("const cwd = process.cwd();", "const cwd = process.cwd(); const b=existsSync(join(root,'swapped'));")
    .replace("email:'cloud'","email:b?'blue'+'@'+'example.invalid':'cloud'")
    .replace("planType:'plus'","planType:b?'pro':'plus'")
    .replace("id: 'fixture-codex', model: 'fixture-codex'", "id:b?'current-b':'fixture-codex',model:b?'current-b':'fixture-codex'")
    .replaceAll("userId:'fixture'","userId:b?'new':'fixture'")
    .replace("else if (method === 'account/read')", "else if(method==='account/rateLimits/read'){ log('usage',b?'B':'A'); while(!b&&!existsSync(join(root,'release-A')))await new Promise(r=>setTimeout(r,15)); reply({rateLimits:{planType:b?'pro':'plus'}}); } else if (method === 'account/read')"));
  const versions={agy:'1.6.7',qodercli:'1.1.67',dsh:'0.2.0-rc.2',kimi:'2.0.0',zcode:'0.16.9',
    ...extra?{claude:'2.1.90',opencode:'2.7.1'}:{}};
  for(const [name,version] of Object.entries(versions)){
    const script=['#!/bin/sh','root="'+ctx.root+'"','case "$*" in',
      '--version) '+(name==='agy'?'echo version >> "$root/agy-version"; ':'')+'echo "'+name+' '+version+'";;',
      ...name==='agy'?[
        '--help) echo help >> "$root/agy-help"; echo "  models          List available models" >&2;;',
        '"login --status") echo check >> "$root/agy-auth"; if [ -f "$root/out" ]; then echo "Not signed in"; exit 1; fi; echo "Signed in as agent""@""example.invalid (Google OAuth).";;',
        'models) echo "$$" >> "$root/agy-pids"; echo "$PWD" >> "$root/agy-runs"',
        'if [ -f "$root/transient" ]; then exit 2; fi',
        'if [ -f "$root/slow" ]; then sleep 4; fi',
        'if [ -f "$root/out" ] || [ -f "$root/agy-out" ]; then echo "Please sign in" >&2; exit 1; fi',
        'echo "W0102 ... cache.go:303] You are not logged into Antigravity." >&2',
        'i=0; while [ "$i" -lt 17 ]; do echo "gemini-current-$i    Sample"; i=$((i+1)); done;;',
      ]:[],
      ...name==='claude'?['"auth status --json") echo \'{"loggedIn":true,"authMethod":"claude.ai","email":"client\'"@"\'example.invalid","subscriptionType":"pro"}\';;']:[],
      ...name==='opencode'?['"auth list "*) echo \'[{"name":"Provider One","connections":[{"method":"oauth"}]}]\';;']:[],
      '*) echo "'+name+'" >> "$root/unexpected"; exit 13;;','esac'];
    writeFileSync(path(name),script.join('\n'),{mode:0o700});
  }
  if(!guide)await initProfile(ctx.userData);
  const app=await launchApp(ctx,{roomShell:true,firstRun:guide});
  const p=app.page;
  p.setDefaultTimeout(7200);
  const menu=p.locator('.room-config-menu');
  const tools=p.locator('.room-settings-overlay [role=tab][data-state=active]').filter({hasText:'本机工具'});
  const draft=p.locator('#question');
  const initial=p.locator('.rc-initial .room-config-trigger:visible');
  const current=p.locator('#composeBar .room-config-trigger');
  const shot=async name=>{
    if(!process.env.AHA_ROOM_SHOTS)return;
    mkdirSync(process.env.AHA_ROOM_SHOTS,{recursive:true});
    await p.screenshot({path:join(process.env.AHA_ROOM_SHOTS,name+'.png'),scale:'css'});
  };
  const verify=async(trigger,name)=>{
    await trigger.click();
    await menu.locator('[title=fixture-codex]').waitFor();
    await menu.locator('[data-engine=antigravity]').click();
    assert.deepEqual(await menu.locator('[data-engine]').evaluateAll(bs=>bs.map(b=>b.dataset.engine)),['codex','antigravity']);
    assert.equal(await menu.locator('.rc-models button[title]:disabled').count(),17);
    assert.ok(await button(menu,'应用').isDisabled());
    assert.match(await menu.locator('[role=status]').innerText(),/仅可查看模型，讨论室直聊待下批解锁/);
    await shot(name);
    await menu.locator('[data-engine=codex]').click();
    const status=await menu.locator('[role=status]').innerText();
    assert.doesNotMatch(status,/登录状态未知/);
    return status;
  };
  const manage=async(label='管理引擎与登录 →')=>{
    await button(menu,label).click();
    await tools.waitFor();
    await menu.waitFor({state:'detached'});
  };
  const back=async()=>{
    await p.locator('.settings-back').click();
    await tools.waitFor({state:'detached'});
  };
  const folder=async()=>{
    mkdirSync(path('project'));
    await dialogs(app).nextOpenDialog({filePaths:[path('project')]});
    await button(p,'新建项目').click();
    await initial.waitFor();
  };
  const finish=async t=>{
    const reads=await app.electronApp.evaluate(()=>globalThis.__ahaReads);
    assert.ok(reads.length&&reads.every(([,id])=>id==='codex'||id==='antigravity'||(extra&&['opencode','claude'].includes(id))));
    assert.equal(existsSync(path('unexpected')),false);
    assert.equal(events().filter(e=>['thread/start','turn'].includes(e.event)).length,0);
    const dirs=readFileSync(path('agy-runs'),'utf8').trim().split('\n');
    await waitFor('agy directories gone',()=>dirs.every(d=>!existsSync(d)));
    t.diagnostic(JSON.stringify({scopes:[...new Set(reads.map(([k])=>k))],reads:reads.length,hiddenReads:0,unexpectedCommands:0,turns:0,agyClean:dirs.length}));
    await quitApp(app);
    await leakCheck(ctx);
  };
  return {p,app,events,initial,current,draft,menu,verify,folder,manage,back,shot,path,finish};
}
const button=(root,name)=>root.getByRole('button',{name,exact:true});
const row=(page,id)=>page.locator('[data-tool-id='+id+']');

spec('39-entry','V2.29.1 guide and settings defaults share connected-only picker and same-page management',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const {p,initial,manage,verify,back,finish}=await setup(ctx,{guide:true});
  await p.locator('.ro-summary[data-ready=true]').waitFor();
  await verify(initial,'guide');
  await manage();
  await p.getByRole('tab',{name:'协作与调度'}).click();
  await verify(p.locator('.room-settings-overlay .room-config-trigger'),'settings');
  await manage();
  assert.equal(await p.locator('.room-settings-overlay').count(),1);
  await back();
  await p.locator('.ro-summary').waitFor();
  await finish(t);
});

spec('39-room','V2.29.1 cold room, picked folder and new room links preserve original draft',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const {p,app,events,folder,current,initial,draft,verify,back,manage,finish,shot,menu}=await setup(ctx);
  await folder();
  await button(p,'确认创建项目').click();
  await draft.fill('UNSENT_DRAFT');
  assert.equal(events().filter(e=>['model/list','status'].includes(e.event)).length,0);
  assert.match(await verify(current,'room'),/本次返回/);
  assert.equal(events().filter(e=>e.event==='status').length,1);
  await shot('codex');
  await manage();
  await back();
  assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
  await button(p,'新建讨论室').click();
  await verify(initial,'new-room');
  await manage();
  await back();
  assert.equal(await p.locator('.discussion-dialog').count(),0);
  mkdirSync(join(ctx.root,'second'));
  await dialogs(app).nextOpenDialog({filePaths:[join(ctx.root,'second')]});
  await button(p,'新建项目').click();
  await verify(initial,'folder');
  await menu.locator('[title=fixture-codex]').click();
  await button(menu,'应用').click();
  await initial.click();
  await manage();
  await back();
  await button(p,'确认创建项目').waitFor();
  assert.match(await initial.innerText(),/fixture-codex/);
  await button(p,'取消').click();
  assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
  await finish(t);
});

spec('39-center','V2.29.1 settings summaries, captured login plans and manual status',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const {p,app,folder,current,menu,manage,finish,shot}=await setup(ctx,{extra:true});
  await folder();
  await button(p,'确认创建项目').click();
  await current.click();
  await menu.locator('[title=fixture-codex]').waitFor();
  await menu.locator('[data-engine=antigravity]').waitFor();
  for(const id of ['claude','opencode'])await menu.locator('[data-engine='+id+']').waitFor();
  await manage();
  const agy=row(p,'antigravity');
  await button(agy,'检查登录').click();
  await agy.getByText(/a\*\*\*@e\*\*\*\.invalid/).waitFor();
  const codex=row(p,'codex');
  await codex.getByText(/c\*\*\*@e\*\*\*\.invalid/).waitFor();
  assert.match(await codex.innerText(),/plus/);
  assert.match(await row(p,'claude').innerText(),/c\*\*\*@e\*\*\*\.invalid · pro/);
  assert.match(await row(p,'opencode').innerText(),/Provider One/);
  assert.ok(!/@example\.invalid/.test(await p.locator('.cli-agent-panel').innerText()));
  await shot('account-center');
  await codex.scrollIntoViewIfNeeded();
  await shot('accounts');
  await button(codex,'切换账号').click();
  await button(p,'取消').last().click();
  assert.deepEqual(await app.electronApp.evaluate(()=>globalThis.__ahaLaunches),[]);
  await button(row(p,'qoder'),'登录').click();
  await button(row(p,'dsh'),'在终端中打开配置').click();
  await waitFor('captured terminal plans',async()=>app.electronApp.evaluate(()=>globalThis.__ahaLaunches.length===2));
  const plans=await app.electronApp.evaluate(()=>globalThis.__ahaLaunches);
  assert.deepEqual(plans,["'<fixture>/qodercli' login","'<fixture>/dsh'"]);
  t.diagnostic(JSON.stringify({plans,masked:true,switchCancelled:true}));
  await finish(t);
});

spec('39-change','V2.29.1 cross-window withdrawal and recovery, empty state, retained binding',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const {p,app,folder,current,initial,draft,menu,verify,manage,back,finish,shot,path,events}=await setup(ctx);
  await folder();
  await verify(initial,'project');
  await menu.locator('[title=fixture-codex]').click();
  await button(menu,'应用').click();
  await button(p,'确认创建项目').click();
  await draft.fill('UNSENT_DRAFT');
  await p.locator('#filePicker').setInputFiles({name:'notes.md',mimeType:'text/plain',buffer:Buffer.from('LOCAL ATTACHMENT')});
  await p.locator('.fileChip').waitFor();
  await verify(current,'bound');
  await app.electronApp.evaluate(({app})=>{app.once('browser-window-created',(_,win)=>{
    win.hide();win.webContents.setBackgroundThrottling(false);
  });});
  const opened=app.electronApp.waitForEvent('window');
  await p.evaluate(()=>window.vibeMeet.settingsWindow.open('appearance'));
  const s=await opened;
  s.setDefaultTimeout(7000);
  await button(s,'CLI 与 Agent').click();
  const agy=row(s,'antigravity'),codex=row(s,'codex');
  await button(codex,'详情').click();
  const recheck=()=>button(codex,'检查登录状态').click();
  writeFileSync(path('out'),'');
  await button(agy,'检查登录').click();
  await agy.locator('.cli-mgr-auth').filter({hasText:'未登录'}).waitFor();
  await menu.locator('[data-engine=antigravity]').waitFor({state:'detached'});
  await recheck();
  await menu.locator('.rc-empty').waitFor();
  const alert=menu.locator('.rc-problem');
  await alert.waitFor();
  await button(p.locator('#error'),'去设置重新登录').waitFor();
  assert.equal(await menu.locator('[data-engine],[title=fixture-codex]').count(),0);
  assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
  assert.ok(await p.locator('#ask').isDisabled());
  assert.match(await p.locator('.fileChip').innerText(),/notes.md/);
  await shot('withdrawn');
  const before=events().filter(e=>e.event==='model/list').length;
  rmSync(path('out'));
  await button(codex.locator('.cli-mgr-row-head'),'登录').click();
  await button(codex,'我已完成，重新检测').click();
  await menu.locator('[title=fixture-codex]').waitFor();
  await button(agy,'检查登录').click();
  await menu.locator('[data-engine=antigravity]').waitFor();
  assert.equal(events().filter(e=>e.event==='model/list').length,before+1);
  assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
  assert.match(await current.innerText(),/fixture-codex/);
  await shot('restored');
  writeFileSync(path('out'),'');
  await recheck();
  await button(agy,'检查登录').click();
  await menu.locator('.rc-empty').waitFor();
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
  await manage('前往设置登录引擎');
  await back();
  await current.click();
  await menu.locator('.rc-empty').waitFor();
  await manage('去设置重新登录');
  await p.locator('[data-tool-id=codex][data-expanded=true]').waitFor();
  await back();
  assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
  assert.match(await current.innerText(),/fixture-codex/);
  assert.equal(events().filter(e=>e.event==='model/list').length,before+1);
  assert.match(await p.locator('.fileChip').innerText(),/notes.md/);
  t.diagnostic('active room + separate settings: revoke, restore once, revoke; empty CTA + focused link; bound model, attachment and draft unchanged');
  await finish(t);
});

spec('39-blocked','V2.29.1 blocked global and failed agy refresh keep the original recipient',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const {p,path,folder,current,initial,draft,menu,manage,back,shot,finish}=await setup(ctx);
  await p.evaluate(()=>localStorage.setItem('aha.launcher.prefs',JSON.stringify({
    ...JSON.parse(localStorage.getItem('aha.launcher.prefs')||'{}'),defaultOrchestratorCli:'antigravity',
  })));
  await p.reload();
  await folder();
  assert.equal(await initial.getAttribute('data-provider'),'antigravity');
  await button(p,'确认创建项目').click();
  await draft.fill('KEEP_ORIGINAL');
  assert.ok(await p.locator('#ask').isDisabled());
  await button(p.locator('#error'),'去设置重新登录').waitFor();
  assert.equal(await current.getAttribute('data-provider'),'antigravity');
  await current.click();
  await menu.locator('[title=gemini-current-16]').waitFor();
  assert.ok(await button(menu,'应用').isDisabled());
  await menu.locator('.rc-problem').filter({hasText:'Antigravity'}).waitFor();
  await shot('blocked-default');
  writeFileSync(path('out'),'');
  await button(menu,'刷新模型列表').click();
  const runs=()=>readFileSync(path('agy-runs'),'utf8').trim().split('\n');
  await waitFor('failed agy refresh reaped',()=>runs().length===2&&runs().every(dir=>!existsSync(dir)));
  assert.equal(await menu.locator('[data-engine=antigravity],[title^=gemini-]').count(),0);
  assert.equal(await menu.locator('[data-engine=codex][aria-pressed=true]').count(),0);
  await manage('去设置重新登录');
  await p.locator('[data-tool-id=antigravity][data-expanded=true]').waitFor();
  await back();
  assert.equal(await draft.inputValue(),'KEEP_ORIGINAL');
  assert.equal(await current.getAttribute('data-provider'),'antigravity');
  assert.ok(await p.locator('#ask').isDisabled());
  await finish(t);
});

async function settingsWindow(app,tool='antigravity') {
  await app.electronApp.evaluate(({app})=>app.once('browser-window-created',(_,win)=>{
    win.hide();win.webContents.setBackgroundThrottling(false);
  }));
  const opened=app.electronApp.waitForEvent('window');
  await app.page.evaluate(()=>window.vibeMeet.settingsWindow.open('appearance'));
  const s=await opened;
  s.setDefaultTimeout(6000);
  await button(s,'CLI 与 Agent').click();
  await row(s,tool).waitFor();
  return s;
}

spec('39-target','R01 guide keeps the saved blocked default until an explicit change',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const {p,initial,menu,manage,back,finish,shot}=await setup(ctx,{guide:true});
  const value=()=>p.evaluate(()=>JSON.parse(localStorage.getItem('aha.launcher.prefs')||'{}').defaultOrchestratorCli);
  await p.locator('.ro-summary[data-ready=true]').waitFor();
  await initial.click();
  await menu.locator('[data-engine=antigravity]').waitFor();
  await manage();
  const agy=row(p,'antigravity');
  await button(agy,'详情').click();
  await button(agy,'设为默认编排 Agent').click();
  assert.equal(await value(),'antigravity');
  await back();
  const returned=await initial.getAttribute('data-provider');
  await initial.click();
  const link=button(menu,'去设置重新登录');
  if(await link.isVisible()){
    await shot('R01');
    await manage('去设置重新登录');
    await p.locator('[data-tool-id=antigravity][data-expanded=true]').waitFor();
    await back();
  }else await p.keyboard.press('Escape');
  await button(p,'下一步').click();
  await button(p,'上一步').click();
  t.diagnostic(JSON.stringify({returned,afterNext:await value()}));
  assert.equal(returned,'antigravity');
  assert.equal(await value(),'antigravity');
  await initial.click();
  await menu.locator('.rc-problem').filter({hasText:'Antigravity'}).waitFor();
  await menu.locator('[data-engine=codex]').click();
  await menu.locator('[title=fixture-codex]').click();
  await button(menu,'应用').click();
  await button(p,'下一步').click();
  await button(p,'上一步').waitFor();
  assert.equal(await value(),'codex');
  await finish(t);
});

for(const overlay of [true,false])spec('39-home-'+overlay,'R02 Mac Codex terminal and check share '+(overlay?'app B':'outer A'),async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const {p,app,path,events}=await setup(ctx,{repair:true});
  const s=await settingsWindow(app);
  const codex=row(s,'codex');
  if(overlay){
    const home=path("selected profile ' $() 中文");
    mkdirSync(home);
    assert.ok((await s.evaluate(home=>window.vibeMeet.cliEnv.set({codex:{CODEX_HOME:home,TEST_PRIVATE:'SYNTHETIC_PRIVATE'}}),home)).ok);
  }
  const checks=()=>events().filter(e=>e.event==='status').map(e=>e.detail);
  const source=overlay?'B':'A';
  await waitFor('effective login check',()=>checks().at(-1)===source);
  await button(codex,'详情').click();
  const head=codex.locator('.cli-mgr-row-head');
  const plans=()=>app.electronApp.evaluate(()=>globalThis.__accountPlans);
  const confirm=s.locator('.cli-mgr-confirm');
  for(const name of ['切换账号','退出登录']){
    await button(name==='切换账号'?head:codex,name).click();
    await button(confirm,'取消').click();
  }
  assert.equal((await plans()).length,0);
  for(const [i,name] of ['切换账号','退出登录','登录'].entries()){
    await button(name==='退出登录'?codex:head,name).click();
    if(name!=='登录')await confirm.locator('.is-primary').click();
    await waitFor('terminal captured',async()=>(await plans()).length===i+1);
    await head.locator('.cli-mgr-auth').filter({hasText:/未检查/}).waitFor();
    if(name==='退出登录')writeFileSync(path('out'),'');
    else rmSync(path('out'),{force:true});
    await button(codex,'我已完成，重新检测').click();
    await head.locator('.cli-mgr-auth').filter({hasText:name==='退出登录'?'未登录':'已登录'}).waitFor();
    assert.equal(checks().at(-1),source);
  }
  const actions=await plans();
  t.diagnostic(JSON.stringify({source,checks:checks().slice(-3),actions}));
  assert.deepEqual(actions.map(a=>a.action),['login','logout','login']);
  assert.ok(actions.every(a=>a.safe&&!a.secret&&a.selected===overlay));
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
  await quitApp(app);
  await leakCheck(ctx);
});

spec('39-late-account','R03 Codex manual usage belongs to its starting authorization',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const {p,path,app,folder,menu,current,events,finish}=await setup(ctx,{repair:true});
  await folder();
  await button(p,'确认创建项目').click();
  await current.click();
  await menu.locator('[title=fixture-codex]').waitFor();
  await menu.locator('[data-engine=antigravity]').waitFor();
  await p.keyboard.press('Escape');
  const s=await settingsWindow(app);
  const codex=row(s,'codex');
  const label=plan=>codex.locator('.cli-mgr-row-meta').filter({hasText:plan});
  await label('plus').waitFor();
  const pair=async key=>s.evaluate(key=>{
    window[key]=Promise.all([window.vibeMeet.localTools.codexAccount(),window.vibeMeet.localTools.codexAccount()]);
  },key);
  const count=id=>events().filter(e=>e.event==='usage'&&e.detail===id).length;
  await pair('prior');
  await waitFor('A held',()=>count('A')===1);
  writeFileSync(path('swapped'),'');
  writeFileSync(path('account-fixture/auth.json'),'{  }');
  await label('plus').waitFor({state:'detached'});
  await current.click();
  await menu.locator('[title=current-b]').waitFor();
  await label('pro').waitFor();
  await pair('next');
  await p.waitForTimeout(350);
  writeFileSync(path('release-A'),'');
  const results=await s.evaluate(async()=>Promise.all([window.prior,window.next].map(async promise=>(await promise).map(r=>r.ok?r.summary.account?.planType:'rejected'))));
  await p.waitForTimeout(150);
  t.diagnostic(JSON.stringify({results,A:count('A'),B:count('B'),pro:await label('pro').count()}));
  assert.deepEqual(results,[['rejected','rejected'],['pro','pro']]);
  assert.equal(count('A'),1);
  assert.equal(count('B'),1);
  assert.equal(await label('pro').count(),1);
  assert.match(await label('pro').innerText(),/b\*\*\*@e\*\*\*\.invalid/);
  assert.equal(await menu.locator('[title=current-b]').count(),1);
  assert.equal(await menu.locator('[title=fixture-codex]').count(),0);
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
  await finish(t);
});

async function agyCounts({app,path,events}) {
  const count=name=>existsSync(path(name))?readFileSync(path(name),'utf8').trim().split('\n').length:0;
  return {
    ipc:await app.electronApp.evaluate(()=>globalThis.__ahaReads.filter(([,id])=>id==='antigravity').length),
    help:count('agy-help'),models:count('agy-runs'),auth:count('agy-auth'),
    codex:events().filter(e=>e.event==='model/list').length,
    codexAuth:events().filter(e=>e.event==='status').length,
  };
}
for(const refresh of [false,true,'repeat'])spec('39-denied-'+refresh,'R04 agy shared sign-out on '+(refresh==='repeat'?'successive refreshes':refresh?'refresh':'first probe'),async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const env=await setup(ctx,{guide:true});
  const {app,menu,initial,p,path,finish}=env;
  await p.locator('.ro-summary[data-ready=true]').waitFor();
  const s=await settingsWindow(app);
  const agy=menu.locator('[data-engine=antigravity]');
  // The separate settings window gets the default preview only, not room actions.
  const refused=await s.evaluate(()=>window.vibeMeet.artifacts.roomAction({op:'preferredCli',value:'codex'}).then(r=>!r.ok,()=>true));
  assert.ok(refused);
  if(refresh){
    await initial.click();
    await agy.click();
    await menu.locator('.rc-models button:disabled').nth(16).waitFor();
    await s.getByRole('tab',{name:'协作与调度'}).click();
    await s.locator('.room-config-trigger').click();
    await s.locator('[data-engine=antigravity]').waitFor();
  }
  const repeat=refresh==='repeat';
  const rowCounts=()=>Promise.all([p,s].map(page=>page.locator('.rc-models [title^=gemini-]:disabled').count()));
  if(repeat){
    await s.locator('[data-engine=antigravity]').click();
    await s.locator('[title=gemini-current-16]').waitFor();
    assert.deepEqual(await rowCounts(),[17,17]);
    await button(menu,'刷新模型列表').click();
    await waitFor('intervening success',async()=>(await agyCounts(env)).models===2&&await button(menu,'刷新模型列表').isEnabled());
    assert.deepEqual(await rowCounts(),[17,17]);
  }
  writeFileSync(path('agy-out'),'');
  if(refresh)await button(menu,'刷新模型列表').click();
  else await initial.click();
  await waitFor('signed out',async()=>(await agyCounts(env)).models===(repeat?3:refresh?2:1));
  await agy.waitFor({state:'detached'});
  if(repeat){
    const at=Date.now();
    await p.waitForTimeout(200);
    const rows=await rowCounts();
    const denied=await agyCounts(env);
    await p.keyboard.press('Escape');
    await menu.waitFor({state:'detached'});
    const closed=await agyCounts(env);
    await initial.click();
    await menu.locator('[title=fixture-codex]').waitFor();
    await p.waitForTimeout(220);
    const reopened=await agyCounts(env);
    t.diagnostic(JSON.stringify({success:[17,17],rows,denied,closed,reopened,afterReopen:await rowCounts(),elapsed:Date.now()-at}));
    assert.deepEqual(rows,[0,0]);
    assert.deepEqual(await rowCounts(),[0,0]);
    for(const key of ['ipc','help','models','auth'])assert.equal(reopened[key],closed[key]);
  }
  if(refresh){
    await s.locator('[data-engine=antigravity]').waitFor({state:'detached'});
    await s.keyboard.press('Escape');
    await s.getByRole('tab',{name:'本机工具'}).click();
  }
  await menu.locator('[data-engine=codex]').click();
  await menu.locator('[title=fixture-codex]').waitFor();
  await p.waitForTimeout(250);
  await p.keyboard.press('Escape');
  await menu.waitFor({state:'detached'});
  const before=await agyCounts(env);
  await button(s.locator('.cli-mgr-head-actions'),'重新检测').click();
  await p.waitForTimeout(360);
  await initial.click();
  await menu.locator('[title=fixture-codex]').waitFor();
  await p.waitForTimeout(300);
  const reopened=await agyCounts(env);
  t.diagnostic(JSON.stringify({before,reopened}));
  await s.getByRole('tab',{name:'协作与调度'}).click();
  await s.locator('.room-config-trigger').click();
  await s.locator('[title=fixture-codex]').waitFor();
  await s.waitForTimeout(300);
  const other=await agyCounts(env);
  t.diagnostic(JSON.stringify({other}));
  for(const key of ['ipc','help','models','auth']){
    assert.equal(reopened[key],before[key],key);
    assert.equal(other[key],before[key],key);
  }
  await s.keyboard.press('Escape');
  await s.getByRole('tab',{name:'本机工具'}).click();
  rmSync(path('agy-out'));
  await button(row(s,'antigravity'),'检查登录').click();
  await agy.click();
  await menu.locator('.rc-models button:disabled').nth(16).waitFor();
  if(repeat){
    await s.getByRole('tab',{name:'协作与调度'}).click();
    await s.locator('.room-config-trigger').click();
    await s.locator('[data-engine=antigravity]').click();
    await s.locator('[title=gemini-current-16]').waitFor();
    assert.deepEqual(await rowCounts(),[17,17]);
  }
  const recovered=await agyCounts(env);
  t.diagnostic(JSON.stringify({recovered}));
  assert.equal(recovered.help,before.help+1);
  assert.equal(recovered.models,before.models+1);
  assert.equal(recovered.auth,before.auth+1);
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
  await finish(t);
});

for(const single of [true,false])spec('39-preserve-'+single,'R05 agy unchanged during general rescan '+(single?'alone':'with Codex'),async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const env=await setup(ctx);
  const {app,menu,p,folder,current,finish,path}=env;
  await folder();
  await button(p,'确认创建项目').click();
  await current.click();
  const agy=menu.locator('[data-engine=antigravity]');
  await agy.waitFor();
  await menu.locator('[data-engine=codex]').waitFor();
  const s=await settingsWindow(app);
  const check=()=>button(row(s,'antigravity'),'检查登录').click();
  await check();
  await waitFor('manual check',async()=>(await agyCounts(env)).models===2);
  if(single){
    await row(s,'codex').getByLabel('在启动菜单中启用 Codex').click();
    await menu.locator('[data-engine=codex]').waitFor({state:'detached'});
  }
  await agy.click();
  const model=menu.locator('.rc-models button:disabled').nth(16);
  await model.waitFor();
  const before=await agyCounts(env);
  const versionReads=()=>readFileSync(path('agy-version'),'utf8').trim().split('\n').length;
  const priorVersion=versionReads();
  await menu.evaluate(el=>{
    window.dropped=false;
    window.watchRows=new MutationObserver(()=>{
      if(!el.querySelector('[data-engine=antigravity]')||el.querySelectorAll('.rc-models button:disabled').length<17)window.dropped=true;
    });
    window.watchRows.observe(el,{childList:true,subtree:true});
  });
  await button(s.locator('.cli-mgr-head-actions'),'重新检测').click();
  await waitFor('agy version rescanned',()=>versionReads()>priorVersion);
  await s.waitForTimeout(4000);
  await row(s,'antigravity').locator('.cli-mgr-auth').filter({hasText:'已登录'}).waitFor();
  const after=await agyCounts(env);
  const engines=await menu.locator('[data-engine]').evaluateAll(bs=>bs.map(b=>b.dataset.engine));
  const dropped=await p.evaluate(()=>{window.watchRows.disconnect();return window.dropped;});
  t.diagnostic(JSON.stringify({before,after,engines,dropped,rescans:versionReads()-priorVersion}));
  assert.equal(dropped,false);
  assert.deepEqual(engines,single?['antigravity']:['codex','antigravity']);
  assert.ok(await model.isVisible());
  assert.deepEqual(after,before);
  writeFileSync(path('slow'),'');
  await button(menu,'刷新模型列表').click();
  await waitFor('in progress',async()=>(await agyCounts(env)).models===after.models+1);
  writeFileSync(path('out'),'');
  await check();
  await agy.waitFor({state:'detached'});
  await row(s,'antigravity').locator('.cli-mgr-auth').filter({hasText:'未登录'}).waitFor();
  await p.keyboard.press('Escape');
  await menu.waitFor({state:'detached'});
  rmSync(path('out'));
  await check();
  await row(s,'antigravity').locator('.cli-mgr-auth').filter({hasText:'已登录'}).waitFor();
  await s.waitForTimeout(250);
  assert.equal((await agyCounts(env)).models,after.models+1);
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
  await finish(t);
});

spec('39-new-default','R01 no saved default keeps first-run recommendation',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const {p,app,initial,events}=await setup(ctx,{guide:true});
  const value=()=>p.evaluate(()=>JSON.parse(localStorage.getItem('aha.launcher.prefs')||'{}').defaultOrchestratorCli);
  await p.locator('.ro-summary[data-ready=true]').waitFor();
  assert.ok(!await value());
  assert.equal(await initial.getAttribute('data-provider'),'codex');
  await button(p,'下一步').click();
  await button(p,'上一步').click();
  assert.equal(await value(),'codex');
  assert.equal(events().filter(e=>e.event==='model/list').length,0);
  assert.equal(await app.electronApp.evaluate(()=>globalThis.__ahaReads.length),0);
  await quitApp(app);
  await leakCheck(ctx);
});

spec('39-transient','R04 agy transient failure may retry only on a new opening',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const env=await setup(ctx,{guide:true});
  const {p,menu,initial,path,finish}=env;
  writeFileSync(path('transient'),'');
  await p.locator('.ro-summary[data-ready=true]').waitFor();
  await initial.click();
  await menu.locator('[title=fixture-codex]').waitFor();
  await waitFor('transient exit',async()=>(await agyCounts(env)).models===1);
  await p.waitForTimeout(300);
  assert.equal(await menu.locator('[data-engine=antigravity]').count(),0);
  await p.keyboard.press('Escape');
  await menu.waitFor({state:'detached'});
  rmSync(path('transient'));
  assert.equal((await agyCounts(env)).models,1);
  await initial.click();
  await menu.locator('[data-engine=antigravity]').click();
  await menu.locator('.rc-models button:disabled').nth(16).waitFor();
  assert.equal((await agyCounts(env)).models,2);
  await finish(t);
});

const agyLines=(env,name)=>existsSync(env.path(name))?readFileSync(env.path(name),'utf8').trim().split('\n'):[];
function processAlive(pid){
  try{ process.kill(pid,0);return true; }catch(error){assert.equal(error.code,'ESRCH');return false;}
}
for(const single of [true,false])for(const refresh of [false,true])for(const rescan of [false,true]){
  const scenario=[single?'single':'dual',refresh?'refresh':'first',rescan?'rescan':'control'].join('-');
  spec('39-slow-'+scenario,'R05 slow '+scenario,async(t,ctx)=>{
    if(process.platform!=='darwin')return t.skip();
    const env=await setup(ctx);
    const {p,app,folder,current,menu,path,finish}=env;
    await folder();
    await button(p,'确认创建项目').click();
    const s=await settingsWindow(app);
    const tool=row(s,'antigravity');
    await button(tool,'检查登录').click();
    await tool.locator('.cli-mgr-auth').filter({hasText:'已登录'}).waitFor();
    await tool.locator('.cli-mgr-row-meta').filter({hasText:'1.6.7'}).waitFor();
    if(single)await row(s,'codex').getByLabel('在启动菜单中启用 Codex').click();
    const agy=menu.locator('[data-engine=antigravity]');
    const models=menu.locator('.rc-models [title^=gemini-]:disabled');
    const counts=async()=>({...await agyCounts(env),codexIPC:await app.electronApp.evaluate(()=>globalThis.__ahaReads.filter(([,id])=>id==='codex').length)});
    const versions=()=>agyLines(env,'agy-version').length;
    const runs=()=>agyLines(env,'agy-runs');
    if(refresh){
      await current.click();
      await agy.click();
      await models.nth(16).waitFor();
    }
    const index=runs().length;
    assert.equal(index,refresh?1:0);
    writeFileSync(path('slow'),'');
    if(refresh)await button(menu,'刷新模型列表').click();
    else await current.click();
    await waitFor('slow models',()=>runs().length===index+1,{intervalMs:20,timeoutMs:4800});
    const at=Date.now(),pid=Number(agyLines(env,'agy-pids')[index]),dir=runs()[index];
    if(!single&&!refresh)await menu.locator('[title=fixture-codex]').waitFor();
    await menu.evaluate(el=>{
      window.changes=[];
      const start=performance.now();
      const snapshot=()=>{
        const present=!!el.querySelector('[data-engine=antigravity]');
        const rows=el.querySelectorAll('.rc-models [title^=gemini-]:disabled').length;
        const prev=window.changes.at(-1);
        if(!prev||prev.present!==present||prev.rows!==rows)window.changes.push({ms:Math.round(performance.now()-start),present,rows});
      };
      snapshot();
      window.watchRows=new MutationObserver(snapshot);
      window.watchRows.observe(el,{childList:true,subtree:true,attributes:true});
    });
    const before=await counts(),prior=versions();
    if(rescan)await button(s.locator('.cli-mgr-head-actions'),'重新检测').click();
    const samples=[];
    for(const ms of [600,2000,3350]){
      await p.waitForTimeout(Math.max(0,ms-Date.now()+at));
      samples.push({ms:Date.now()-at,alive:processAlive(pid),group:processAlive(-pid),dir:existsSync(dir),rows:await models.count(),counts:await counts()});
    }
    await waitFor('last process gone',()=>runs().every(d=>!existsSync(d)),{timeoutMs:7000});
    await agy.click();
    await models.nth(16).waitFor();
    const after=await counts();
    const changes=await p.evaluate(()=>{window.watchRows.disconnect();return window.changes;});
    const rescans=versions()-prior;
    const final={ms:Date.now()-at,alive:processAlive(pid),group:processAlive(-pid),dir:existsSync(dir),rows:await models.count()};
    t.diagnostic(JSON.stringify({scenario,pid,before,samples,changes,rescans,after,final}));
    assert.equal(rescans,Number(rescan));
    assert.equal(before.help,index+1);
    assert.equal(before.auth,1);
    assert.equal(before.codex,single?0:1);
    assert.equal(before.models,index+1);
    assert.ok(samples.every(sample=>sample.alive&&sample.group&&sample.dir),'original process and cwd must survive');
    for(const sample of samples)assert.deepEqual(sample.counts,before);
    assert.deepEqual(after,before);
    if(refresh)assert.ok(changes.every(x=>x.present&&x.rows===17));
    assert.ok(!final.alive&&!final.group&&!final.dir&&final.rows===17);
    if(single&&!refresh&&rescan){
      // The disabled CLI may reuse a local check only for an unchanged file.
      writeFileSync(path('account-fixture/auth.json'),'{   }');
      await button(s.locator('.cli-mgr-head-actions'),'重新检测').click();
      await waitFor('changed login file',async()=>(await counts()).codexAuth===after.codexAuth+1,{timeoutMs:5000});
      const changed=await counts();
      assert.equal(changed.models,after.models);
      assert.equal(changed.codex,0);
      t.diagnostic(JSON.stringify({changedLoginFile:changed}));
    }
    await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
    await finish(t);
  });
}

for(const delayed of [true,false])spec('39-revoke-'+delayed,'R04 '+(delayed?'reject late IPC':'keep another scope'),async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const env=await setup(ctx,{guide:delayed});
  const {p,app,initial,menu,path,folder,finish}=env;
  if(delayed)await p.locator('.ro-summary[data-ready=true]').waitFor();
  else await folder();
  await initial.click();
  await menu.locator('[data-engine=antigravity]').click();
  await menu.locator('[title=gemini-current-16]').waitFor();
  const s=await settingsWindow(app);
  await s.getByRole('tab',{name:'协作与调度'}).click();
  if(delayed)await app.electronApp.evaluate(()=>{globalThis.__holdAgy=true;});
  await s.locator('.room-config-trigger').click();
  const remote=s.locator('[data-engine=antigravity]');
  if(delayed){
    await waitFor('17 real rows held before renderer receives them',async()=>app.electronApp.evaluate(()=>globalThis.__heldRows===17),{timeoutMs:4000});
  }else{
    await remote.click();
    await s.locator('[title=gemini-current-16]').waitFor();
  }
  writeFileSync(path('agy-out'),'');
  await button(menu,'刷新模型列表').click();
  await menu.locator('[data-engine=antigravity]').waitFor({state:'detached'});
  const before=await agyCounts(env);
  if(delayed)await app.electronApp.evaluate(()=>globalThis.__releaseAgy());
  await s.waitForTimeout(400);
  const after=await agyCounts(env);
  const rows=await s.locator('.rc-models [title^=gemini-]:disabled').count();
  t.diagnostic(JSON.stringify({delayed,rows,before,after}));
  assert.equal(rows,delayed?0:17);
  assert.equal(await remote.count(),delayed?0:1);
  assert.equal(after.help,before.help);
  assert.equal(after.models,before.models);
  if(!delayed)assert.equal(after.ipc,before.ipc);
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
  await finish(t);
});

spec('39-slow-env','R05 real environment change revokes a slow refresh without passive rediscovery',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const env=await setup(ctx);
  const {p,app,current,folder,path,menu,finish}=env;
  await folder();
  await button(p,'确认创建项目').click();
  await current.click();
  const agy=menu.locator('[data-engine=antigravity]');
  await agy.click();
  await menu.locator('[title=gemini-current-16]').waitFor();
  writeFileSync(path('slow'),'');
  await button(menu,'刷新模型列表').click();
  await waitFor('second models',()=>agyLines(env,'agy-runs').length===2,{timeoutMs:3000});
  const pid=Number(agyLines(env,'agy-pids')[1]),dir=agyLines(env,'agy-runs')[1];
  assert.ok(processAlive(pid)&&existsSync(dir));
  const s=await settingsWindow(app);
  assert.ok((await s.evaluate(()=>window.vibeMeet.cliEnv.set({antigravity:{TEST_SELECTOR:'changed'}}))).ok);
  await agy.waitFor({state:'detached'});
  await waitFor('withdraw and reap',()=>!processAlive(pid)&&!processAlive(-pid)&&!existsSync(dir),{timeoutMs:2000});
  await p.waitForTimeout(4200);
  const after=await agyCounts(env);
  assert.equal(after.models,2);
  assert.equal(after.help,2);
  assert.equal(await menu.locator('[data-engine=antigravity],[title^=gemini-]').count(),0);
  t.diagnostic(JSON.stringify({reaped:true,after,rows:0}));
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
  await finish(t);
});

for(const replaceVersion of [true,false])spec('39-codex-source-'+replaceVersion,
  'R05 disabled Codex status follows '+(replaceVersion?'discovered backend version':'unchanged source and file changes'),async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip();
  const file=name=>join(ctx.root,name);
  const events=installRoomProviders(ctx);
  for(const name of ['claude','pi','opencode'])rmSync(file(name));
  ctx.env.AHA_E2E_CAPTURE_TERMINAL='1';
  ctx.env.AHA_E2E_CODEX_VERSION='1';
  const original='0.180.0-alpha.5.1',upgrade='0.181.0';
  const entry='#!/usr/bin/env node\nrequire("./backend.cjs");\n';
  writeFileSync(file('codex'),entry);
  const backend=version=>writeFileSync(file('backend.cjs'),[
    'const fs=require("node:fs"), version='+JSON.stringify(version)+';',
    'const cmd=process.argv.slice(2).join(" ");',
    'const env=require("node:crypto").createHash("sha256").update(JSON.stringify([process.env.HOME,process.env.CODEX_HOME,process.env.PATH])).digest("hex");',
    'const log=event=>fs.appendFileSync(__dirname+"/events",JSON.stringify({event,version,env})+"\\n");',
    'if(cmd==="--version"){log("version");console.log("codex-cli "+version);process.exit(0);}',
    'if(cmd==="login status"){',
    '  if(process.env.CODEX_HOME!==__dirname+"/account-fixture"){log("wrong-home");process.exit(9);}',
    '  log("status");',
    '  if(version!=="0.180.0-alpha.5.1"||!fs.existsSync(process.env.CODEX_HOME+"/auth.json")){console.error("Not logged in");process.exit(1);}',
    '  console.log("Logged in using ChatGPT");process.exit(0);',
    '}',
    'log(process.argv.includes("app-server")?"app-server":"unexpected");process.exit(12);',
  ].join('\n'));
  backend(original);
  await initProfile(ctx.userData);
  const app=await launchApp(ctx,{roomShell:true});
  const p=app.page;
  p.setDefaultTimeout(6500);
  mkdirSync(file('project'));
  await dialogs(app).nextOpenDialog({filePaths:[file('project')]});
  await button(p,'新建项目').click();
  const open=p.locator('.rc-initial .room-config-trigger:visible');
  await open.waitFor();
  const s=await settingsWindow(app,'codex');
  const codex=row(s,'codex'),toggle=codex.getByLabel('在启动菜单中启用 Codex');
  await codex.locator('.cli-mgr-auth').filter({hasText:'已登录'}).waitFor();
  const toggleTo=async enabled=>{
    await toggle.click();
    await waitFor('shared launcher preference',()=>p.evaluate(wanted=>
      !(JSON.parse(localStorage.getItem('aha.launcher.prefs')||'{}').disabledClis||[]).includes('codex')===wanted,enabled));
  };
  await toggleTo(false);
  const trace=[];
  const read=()=>app.electronApp.evaluate(()=>({
    current:globalThis.__codexSnapshot(),calls:globalThis.__codexChecks,ipc:globalThis.__ahaReads.filter(([,id])=>id==='codex').length,
  }));
  const record=async label=>{
    const {current,calls,ipc}=await read();
    const counts=event=>events().filter(e=>e.event===event).length;
    const sample={label,...current,initial:calls.at(-1),ipc,versions:counts('version'),logins:counts('status'),server:counts('app-server'),
      badge:await codex.locator('.cli-mgr-auth').innerText()};
    trace.push(sample);
    return sample;
  };
  const scan=async label=>{
    const prior=(await read()).calls.length;
    await button(s.locator('.cli-mgr-head-actions'),'重新检测').click();
    await waitFor('discovery then automatic checks',async()=>{
      const {calls,current}=await read();
      return calls.length>prior&&current.phase==='done';
    });
    await codex.locator('.cli-mgr-auth').filter({hasText:/^(已登录|未登录)$/}).waitFor();
    return record(label);
  };
  const fileStamp=()=>{
    const {ino,mtimeNs,ctimeNs,size}=statSync(file('account-fixture/auth.json'),{bigint:true});
    return [ino,mtimeNs,ctimeNs,size];
  };
  const stamp=fileStamp();
  const before=await record('disabled');
  if(replaceVersion)backend(upgrade);
  const first=await scan('first-rescan');
  if(replaceVersion){
    assert.equal(readFileSync(file('account-fixture/auth.json'),'utf8'),'{}');
    await toggleTo(true);
    const prior=(await read()).calls.length;
    await open.click();
    await waitFor('on-demand login check',async()=>(await read()).calls.length>prior);
    const menu=p.locator('.room-config-menu');
    await menu.locator('.rc-empty, [data-engine=codex]').first().waitFor();
    await p.waitForTimeout(400);
    const picker=await record('enabled-picker');
    picker.empty=await menu.locator('.rc-empty').isVisible();
    picker.visible=await menu.locator('[data-engine=codex]').isVisible();
    await p.keyboard.press('Escape');
    await menu.waitFor({state:'detached'});
    const second=await scan('second-rescan');
    t.diagnostic(JSON.stringify({trace,events:events()}));
    assert.deepEqual(fileStamp(),stamp);
    assert.equal(first.version,upgrade);
    assert.equal(first.initial.discovered,upgrade);
    assert.equal(first.initial.phase,'checking');
    assert.ok(!first.initial.state&&!first.initial.checkedAt);
    assert.equal(first.state,'signed-out');
    assert.equal(first.badge,'未登录');
    assert.equal(first.logins,2);
    assert.equal(first.generation,before.generation+1);
    assert.ok(first.checkedAt>before.checkedAt);
    assert.ok(picker.empty&&!picker.visible);
    assert.equal(picker.state,'signed-out');
    assert.equal(picker.generation,first.generation);
    assert.equal(picker.logins,2);
    assert.equal(second.state,'signed-out');
  }else{
    writeFileSync(file('account-fixture/auth.json'),'{  }');
    const changed=await scan('file-replaced');
    rmSync(file('account-fixture/auth.json'));
    const missing=await scan('file-missing');
    t.diagnostic(JSON.stringify({trace,events:events()}));
    assert.equal(first.checkedAt,before.checkedAt);
    assert.equal(first.generation,before.generation);
    assert.equal(first.logins,1);
    assert.equal(first.state,'signed-in');
    assert.equal(changed.generation,first.generation+1);
    assert.equal(changed.logins,2);
    assert.equal(changed.state,'signed-in');
    assert.equal(missing.logins,3);
    assert.equal(missing.state,'signed-out');
  }
  assert.equal(before.version,original);
  assert.equal(before.state,'signed-in');
  assert.equal(before.logins,1);
  assert.ok(before.programId&&first.versions>before.versions);
  assert.ok(trace.every(e=>e.programId===before.programId&&e.ipc===0&&e.server===0));
  assert.ok(events().every(e=>['version','status'].includes(e.event)));
  assert.equal(new Set(events().filter(e=>e.event==='status').map(e=>e.env)).size,1);
  assert.equal(readFileSync(file('codex'),'utf8'),entry);
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
  await quitApp(app);
  await leakCheck(ctx);
});
