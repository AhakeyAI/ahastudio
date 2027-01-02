import assert from 'node:assert/strict';
import { rmSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'esbuild';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { initProfile } from './support/profile.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

// Mount the production controls in the isolated Electron renderer. Keep the real
// preload, main IPC, account fixture, shell-less launch, model cache and selection handler.
async function controls(page) {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import {createRoot} from 'react-dom/client';
      import {SessionComposer} from './src/components/agent-session/SessionComposer';
      import {ModelFields} from './src/components/AgentModelEditor';
      const host=document.createElement('div');
      host.id='repair';
      host.style.cssText='position:fixed;z-index:1000;top:0;left:0;width:800px;background:white';
      document.body.appendChild(host);
      const view=createRoot(host);
      window.hideControls=()=>view.render(null);
      window.draw=(sessionId='one', running=false, fields=false, second=false)=>view.render(<>
        <SessionComposer alive={true} running={running} sending={false} approvals={[]} interrupting={false}
          toolbar={{sessionId,provider:'codex',sessionStatus:running?'running':'idle',modelId:'fixture',
            onModelChange:m=>window.selected=m.model,onEffortChange:()=>{}}} />
        {second && <SessionComposer alive={true} running={false} sending={false} approvals={[]} interrupting={false}
          toolbar={{sessionId:'two',provider:'codex',sessionStatus:'idle',modelId:'another',
            onModelChange:()=>{},onEffortChange:()=>{}}} />}
        {fields && <ModelFields role="coordinator" value={{cliId:'codex',model:'',effort:null}}
           harnesses={[]} disabled={false} onChange={()=>{}}/>}
      </>);
      window.draw();
    ` },
    plugins: [{name:'export-real-fields',setup(builder) {
      builder.onLoad({filter:/AgentModelEditor\.tsx$/}, args=>({
        contents:readFileSync(args.path,'utf8')+'\nexport {ModelFields};',loader:'tsx',
      }));
    }}],
    define:{'import.meta.url':'location.href','process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false'},
    bundle:true,jsx:'automatic',write:false,format:'iife',loader:{'.css':'empty'},logLevel:'silent',
  });
  await page.evaluate(bundle.outputFiles[0].text);
}

spec('37-catalog-repair','B05 B06 B15 real workbench buttons, passive editor, invalidation and late replies', async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip('Mac pre-initialize fixture');
  const events=installRoomProviders(ctx);
  const root=ctx.root;
  const set=(model,delay=0,fail=false)=>writeFileSync(join(root,'catalog.json'),JSON.stringify({
    rows:[{model,id:model,displayName:model,isDefault:true,supportedReasoningEfforts:[]}],delay,fail,
  }));
  const project=join(root,'test-project');
  mkdirSync(project);
  const other=join(root,'unrelated-project');
  mkdirSync(other);
  set('first-choice');
  const app=await launchApp(ctx,{roomShell:true,firstRun:true});
  const p=app.page;
  p.setDefaultTimeout(8000);
  await p.locator('.ro-summary[data-ready=true]').waitFor();
  await p.getByRole('button',{name:'稍后再说',exact:true}).click();
  await p.locator('.room-onboarding').waitFor({state:'detached'});
  await app.electronApp.evaluate((_,path)=>{process.env.PATH=path+':'+process.env.PATH;},project);
  const register=async cwd=>{
    const result=await p.evaluate(path=>window.vibeMeet.workstream.createWorkstream({
      title:'临时项目',goal:'目录撤回验证',repoPaths:[path],
    }),cwd);
    assert.ok(result.ok,result.error);
  };
  await register(other);
  await controls(p);
  const calls=()=>events().filter(e=>e.event==='model/list').length;
  const draw=(id,running,fields=false)=>p.evaluate(args=>window.draw(...args),[id,running,fields]);
  const button=p.locator('#repair .asv-tool-btn[aria-haspopup=dialog]').filter({hasText:'fixture'});
  const row=name=>p.locator('#repair .asv-model-pop [role=option]').filter({hasText:name});
  const fields=p.locator('#repair button[aria-label=模型]');
  const item=name=>p.getByRole('menuitemradio',{name,exact:true});
  await button.waitFor();
  assert.equal(calls(),0);
  await button.click();
  await row('first-choice').click();
  assert.equal(await p.evaluate(()=>window.selected),'first-choice');
  await p.keyboard.press('Escape');
  assert.equal(calls(),1);
  assert.deepEqual(events().filter(e=>['account-check','model/list'].includes(e.event)).map(e=>e.event),
    ['account-check','model/list','account-check']);
  assert.equal(existsSync(join(ctx.env.CODEX_HOME,'installation_id')),false);
  writeFileSync(join(ctx.env.CODEX_HOME,'installation_id'),'98995128-7970-41c7-90a3-d188f2b1fe25');
  set('failure',0,true);
  await button.click();
  await waitFor('failed query',()=>calls()===2);
  await waitFor('failed probe reaped',()=>events().filter(e=>e.event==='pre-initialize').every(e=>!existsSync(e.detail)));
  await p.keyboard.press('Escape');
  set('retried');
  await button.click();
  await row('retried').waitFor();
  await p.keyboard.press('Escape');
  await draw('one',true);
  await waitFor('disabled while running',()=>button.isDisabled());
  await draw('one',false);
  set('second-choice');
  await button.click();
  await row('second-choice').waitFor();
  await p.keyboard.press('Escape');
  await draw('two',false,true);
  await fields.click();
  await item('second-choice').waitFor();
  await p.keyboard.press('Escape');
  set('late-choice',1000);
  await button.click();
  await waitFor('second session',()=>calls()===5);
  await app.electronApp.evaluate(({app})=>{app.once('browser-window-created',(_,win)=>{win.hide();win.webContents.setBackgroundThrottling(false);});});
  const opened=app.electronApp.waitForEvent('window');
  await p.evaluate(()=>window.vibeMeet.settingsWindow.open('appearance'));
  const settings=await opened;
  await settings.waitForFunction(()=>!!window.vibeMeet?.cliEnv);
  await settings.evaluate(()=>window.vibeMeet.cliEnv.set({codex:{TEST_ACCOUNT:'B'}}));
  await waitFor('stale probe completed',()=>events().filter(e=>e.event==='pre-initialize').every(e=>!existsSync(e.detail)));
  assert.equal(await row('late-choice').count(),0);
  await fields.click();
  assert.equal(await item('second-choice').count(),0);
  await p.keyboard.press('Escape');
  assert.equal(calls(),5,'passive invalidation must not start a query');
  set('new-program');
  await button.click();
  await row('new-program').waitFor();
  await p.keyboard.press('Escape');
  await draw('two',false);
  await fields.waitFor({state:'detached'});
  await draw('two',false,true);
  await fields.click();
  await item('new-program').waitFor();
  const chosen=join(root,'new-codex');
  writeFileSync(chosen,readFileSync(join(root,'codex'),'utf8').replace('#!/bin/sh',
    '#!/bin/sh\nif [ "$1" = --version ]; then echo "codex 0.180.0-alpha.5.1";exit;fi'),{mode:0o755});
  await dialogs(app).nextOpenDialog({filePaths:[chosen]});
  const replacement=await settings.evaluate(()=>window.vibeMeet.localTools.choose('codex'));
  assert.equal(replacement.tools.find(t=>t.id==='codex').chosenPath,chosen);
  await waitFor('verified replacement version',async()=>{
    const {checks}=await settings.evaluate(()=>window.vibeMeet.localTools.checks({ids:['codex'],kinds:['version']}));
    return checks.find(c=>c.id==='codex')?.version.version==='0.180.0-alpha.5.1';
  });
  await item('new-program').waitFor({state:'detached'});
  await p.keyboard.press('Escape');
  assert.equal(calls(),6);
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
  set('project-bin');
  await button.click();
  await row('project-bin').waitFor();
  await p.keyboard.press('Escape');
  await draw('two',false);
  await fields.waitFor({state:'detached'});
  await draw('two',false,true);
  await fields.click();
  await item('project-bin').waitFor();
  await register(project);
  await item('project-bin').waitFor({state:'detached'});
  await p.keyboard.press('Escape');
  assert.equal(calls(),7);
  assert.equal(readFileSync(join(ctx.env.CODEX_HOME,'installation_id'),'utf8'),'98995128-7970-41c7-90a3-d188f2b1fe25');
  assert.equal(events().filter(e=>e.event==='thread/start'||e.event==='turn/start').length,0);
  await quitApp(app);
  await leakCheck(ctx);
});

spec('37-provider-auth','B10 B12 effective environment from settings through auth and isolated discovery',async(t,ctx)=>{
  if (process.platform==='win32')return t.skip('POSIX program fixtures');
  const {root}=ctx;
  installRoomProviders(ctx);
  ctx.env.ANTHROPIC_API_KEY='system';
  ctx.env.OPENAI_API_KEY='system';
  const peer=join(root,'provider.cjs');
  writeFileSync(peer,String.raw`
    const fs=require('node:fs'),path=require('node:path');
    const [id,...args]=process.argv.slice(2);
    const env=process.env, claude=id==='claude';
    const key=claude?env.ANTHROPIC_API_KEY:env.OPENAI_API_KEY;
    const out=x=>console.log(JSON.stringify(x));
    if(args[0]==='--version'){ console.log(claude?'2.1.286':'2.7.0');process.exit(); }
    if(args[0]==='auth'){
      if(claude)out({loggedIn:!!key,authMethod:key==='subscription'?'claude.ai':'api_key',apiProvider:'firstParty'});
      else {
        if(env.OPENCODE_DB!==':memory:')process.exit(11);
        out(key?[{id:'openai',connections:[...(key==='subscription'?[{type:'credential',method:'oauth'}]:[]),{type:'env',name:'OPENAI_API_KEY'}]}]:[]);
      }
      process.exit(!key&&claude?1:0);
    }
    if (env.HOME!==process.cwd() || !key)process.exit(12);
    fs.appendFileSync(path.join(__dirname,'probes'),id+' '+args[0]+'\n');
    if(claude && args.includes('--bare')) {
      require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
        const {request_id,request}=JSON.parse(line);
        if(request.subtype!=='initialize')process.exit(20);
        out({type:'control_response',response:{subtype:'success',request_id,response:{models:[{value:'claude-'+key}]}}});
      });
    } else if(args[0]==='serve'&&env.OPENCODE_PASSWORD){
      out({url:'http://127.0.0.1:41234'});process.stdin.resume();
    } else if(args[0]==='models'&&args[1]==='--server') console.log('openai/'+key);
    else process.exit(13);
  `);
  const ids=['claude','opencode'];
  for(const id of ids)writeFileSync(join(root,id),'#!/bin/sh\nexec "'+process.execPath+'" "'+peer+'" '+id+' "$@"\n');
  const app=await launchApp(ctx,{roomShell:true,firstRun:true});
  const p=app.page;
  const count=()=>existsSync(join(root,'probes'))?readFileSync(join(root,'probes'),'utf8').trim().split('\n').length:0;
  const set=async value=>assert.ok((await p.evaluate(env=>window.vibeMeet.cliEnv.set(env),value)).ok);
  const check=async signed=>{
    await waitFor('same auth source in both checks',async()=>{
      const result=await p.evaluate(ids=>window.vibeMeet.localTools.checks({ids,kinds:['auth']}),ids);
      return ids.every(id=>{
        const auth=result.checks.find(x=>x.id===id)?.auth;
        return auth?.phase==='done'&&(signed?['signed-in','other-auth']:['signed-out']).includes(auth.finding?.state);
      });
    });
  };
  const list=(id,refresh=true)=>p.evaluate(async({provider,refresh})=>{
    const read=arg=>window.vibeMeet.agentSessions.providerModels({provider,scope:{onboarding:true},...arg});
    let r=await read({refresh});
    if(r.pending)r=await read({waitForRefresh:true});
    return r;
  },{provider:id,refresh});
  const verify=async label=>{
    await check(true);
    for(const id of ids){
      const result=await list(id);
      assert.deepEqual(result.models.map(r=>r.model),[id==='claude'?'claude-'+label:'openai/'+label],JSON.stringify(result));
    }
  };
  await verify('system');
  await app.electronApp.evaluate(()=>{delete process.env.ANTHROPIC_API_KEY;delete process.env.OPENAI_API_KEY;});
  await set({claude:{ANTHROPIC_API_KEY:'app'},opencode:{OPENAI_API_KEY:'app'}});
  for(const id of ids)assert.deepEqual((await list(id,false)).models,[]);
  await verify('app');
  await set({});
  await check(false);
  const before=count();
  for(const id of ids)assert.deepEqual((await list(id)).models,[]);
  await set({claude:{ANTHROPIC_API_KEY:'subscription'},opencode:{OPENAI_API_KEY:'subscription'}});
  await check(true);
  for(const id of ids){
    const result=await list(id);
    assert.deepEqual(result.models,[]);
    assert.match(result.notice,id==='claude'?/订阅/:/文件登录/);
  }
  await set({claude:{ANTHROPIC_API_KEY:'app',ANTHROPIC_AUTH_TOKEN:'fixture'},opencode:{OPENAI_API_KEY:'app',OPENAI_BASE_URL:'https://fixture.invalid'}});
  await check(true);
  for(const id of ids)assert.deepEqual((await list(id)).models,[]);
  assert.equal(count(),before);
  await quitApp(app);
  await leakCheck(ctx);
});

for (const mode of ['success','failure','timeout','choose','skip']) spec('37-scan-'+mode,
  'B01 last pending dsh-tui remains visible · '+mode,async(t,ctx)=>{
    if (process.platform==='win32')return t.skip('POSIX program fixtures');
    const root=ctx.root, held=join(root,'held'), go=join(root,'release');
    // Publish the late install after Electron has loaded. Its 3.5s probe budget
    // must cover only the CLI, not startup time before the test can release it.
    const app=await launchApp(ctx,{roomShell:true,firstRun:true});
    const p=app.page;
    p.setDefaultTimeout(9000);
    const guide=p.locator('.room-onboarding');
    await guide.getByText(/未检测到引擎/).waitFor();
    writeFileSync(join(root,'dsh'),'#!/bin/sh\necho "dsh 0.2.0-rc.2"\n',{mode:0o700});
    writeFileSync(join(root,'dsh-tui'),['#!/bin/sh','[ "$1" = --version ] || exit 13',
      'echo held > "'+held+'"','while [ ! -f "'+go+'" ]; do sleep .04; done',
      mode==='failure'?'exit 8':'echo "dsh-tui 0.21.0 (launcher)"'].join('\n'),{mode:0o700});
    await p.evaluate(()=>window.vibeMeet.localTools.refresh(['dsh']));
    await waitFor('TUI version started',()=>existsSync(held));
    await waitFor('other CLI scans finished',async()=>{
      const {tools}=await p.evaluate(()=>window.vibeMeet.localTools.list());
      return tools.filter(c=>c.kind==='cli'&&c.problem==='checking').map(c=>c.id).join()==='dsh';
    });
    await guide.locator('.ro-status').waitFor();
    assert.doesNotMatch(await guide.innerText(),/未检测到引擎|暂无可选/);
    const skip=guide.getByRole('button',{name:'稍后再说'});
    assert.ok(await skip.isEnabled());
    await guide.locator('.ro-extra-repairs summary').click();
    const pick=guide.getByRole('button',{name:'DeepSeek Harness 选择程序路径'});
    assert.ok(await pick.isEnabled());
    if(mode==='choose'){
      await dialogs(app).nextOpenDialog({filePaths:[join(root,'dsh')]});
      await pick.click();
    }
    if(mode==='skip')await skip.click();
    if(mode!=='timeout')writeFileSync(go,'ok');
    if(mode==='skip')await guide.waitFor({state:'hidden'});
    else {
      await guide.locator('.ro-status').waitFor({state:'hidden'});
      if(mode==='timeout'||mode==='failure')
        await guide.locator('[data-repair=dsh]').getByText(mode==='timeout'?/超时/:/无法核对/).waitFor();
      else await guide.locator('[data-engine=dsh]').waitFor();
    }
    await quitApp(app);
    await leakCheck(ctx);
  });

for (const kind of ['cold','keyring','keyring-with-file','cancel','reload']) spec('37-'+kind,'B15 '+kind+' existing profile, two pages and cache delivery',async(t,ctx)=>{
  if (process.platform!=='darwin') return t.skip('Mac catalog sandbox');
  await initProfile(ctx.userData);
  const events=installRoomProviders(ctx);
  ctx.env.AHA_E2E_CATALOG_AUDIT='1';
  const root=ctx.root, auth=join(ctx.env.CODEX_HOME,'auth.json');
  const mode=value=>writeFileSync(join(root,'mode'),value);
  if(kind==='keyring')rmSync(auth);
  if(kind==='reload')ctx.env.AHA_E2E_TOOL_RELOAD='1';
  mode(kind==='reload'?'cancel':kind);
  writeFileSync(join(root,'fixture.mjs'),String.raw`
    import fs from 'node:fs';
    import {join,dirname} from 'node:path';
    import {fileURLToPath} from 'node:url';
    import {createInterface} from 'node:readline';
    const root=dirname(fileURLToPath(import.meta.url));
    const [engine,...argv]=process.argv.slice(2);
    let child;
    const log=event=>fs.appendFileSync(join(root,'events'),JSON.stringify({event,pid:process.pid,cwd:process.cwd(),child})+'\n');
    if (argv.includes('--version')) { console.log(engine+' 0.180.0-alpha.5.1');process.exit(); }
    if (engine!=='codex')process.exit(3);
    if (argv.includes('login')) {
      log('login');
      if(fs.readFileSync(join(root,'mode'),'utf8')==='signed-out'){console.log('Not logged in');process.exit(1);}
      console.log('Logged in using ChatGPT');process.exit();
    }
    if(!argv.includes('features.plugins=false') || process.env.CODEX_SQLITE_HOME!==process.cwd())process.exit(9);
    const file=join(process.env.CODEX_HOME,'installation_id');
    fs.closeSync(fs.openSync(file,fs.constants.O_RDWR|fs.constants.O_CREAT,0o600));
    const mode=fs.readFileSync(join(root,'mode'),'utf8');
    if(mode==='cancel'){
      const {spawn}=await import('node:child_process');
      child=spawn(process.execPath,['-e','setTimeout(()=>{},8000)'],{stdio:'ignore'}).pid;
    }
    log('opened');
    let page=0;
    for await(const line of createInterface({input:process.stdin})){
      const {id,method,params}=JSON.parse(line);
      if(id==null)continue;
      log(method);
      const reply=result=>console.log(JSON.stringify({id,result}));
      const workspace=mode==='switched'&&page===2?'B':'A';
      if(method==='initialize')reply({codexHome:process.env.CODEX_HOME});
      else if(method==='config/read')reply({config:{cli_auth_credentials_store:mode.startsWith('keyring')?'keyring':'file',
        model_provider:null,profile:null,openai_base_url:null,chatgpt_base_url:'https://chatgpt.com/backend-api/',model_providers:{}}});
      else if(method==='configRequirements/read')reply({requirements:null});
      else if(method==='accountSession/list'&&params.refreshWorkspaceMetadata===false)reply({
        activeSessionId:'s',sessions:[{sessionId:'s',isActive:true,userId:'user',selectedWorkspaceAccountId:workspace}]});
      else if(method==='account/read'&&params.refreshToken===false)reply({
        requiresOpenaiAuth:true,account:{type:'chatgpt'},userId:'user',
        workspaceRouting:{chatgptAccountId:workspace,backendOrigin:'https://chatgpt.com'}});
      else if(method==='model/list'){
        page++;
        if(page>2||(page===2&&params.cursor!=='next'))process.exit(12);
        if(mode==='cancel'&&page===1)await new Promise(resolve=>setTimeout(resolve,1400));
        const name=mode.startsWith('keyring')?'fallback':'row-'+page;
        reply({data:[{id:name,model:name},{id:'hidden',hidden:true}],nextCursor:page===1&&!mode.startsWith('keyring')?'next':null});
      }else process.exit(13);
    }
  `);
  let app=await launchApp(ctx,{roomShell:true});
  const setup=async()=>{
    const p=app.page;
    p.setDefaultTimeout(7000);
    await waitFor('version-only startup',async()=>{
      const result=await p.evaluate(()=>window.vibeMeet.localTools.checks({ids:['codex'],kinds:['version']}));
      const check=result.checks.find(c=>c.id==='codex');
      return check?.version.version==='0.180.0-alpha.5.1' && check.auth.phase==='idle';
    });
    if(kind==='reload')await sessionView(p,root);
    else await controls(p);
    return p.locator('#repair .asv-tool-btn[aria-haspopup=dialog]').filter({hasText:'fixture'});
  };
  const writes=()=>app.electronApp.evaluate(()=>globalThis.__ahaCodexWrites);
  const saved=()=>{
    const db=new DatabaseSync(join(ctx.userData,'profiles/default/caches/model-catalog.db'),{readOnly:true});
    try {
      const row=db.prepare("SELECT payload FROM models WHERE provider='codex'").get();
      return row?JSON.parse(row.payload).map(m=>m.id):[];
    } finally { db.close(); }
  };
  const external=async(state,force=false)=>{
    if(force)await app.page.evaluate(()=>window.vibeMeet.localTools.checks({ids:['codex'],kinds:['auth'],force:true}));
    await waitFor('external '+state,async()=>{
      const r=await app.page.evaluate(()=>window.vibeMeet.localTools.checks({ids:['codex'],kinds:['auth']}));
      const auth=r.checks[0].auth;
      return auth.phase==='done'&&(auth.finding?.method===state||auth.finding?.state===state);
    });
  };
  const passive=async()=>app.page.evaluate(async()=>{
    const r=await window.vibeMeet.agentSessions.providerModels({provider:'codex'});
    if(!r.ok)throw Error(r.error);
    return r.models.map(m=>m.id);
  });
  const flow=()=>events().map(e=>e.event);
  const verify=['config/read','configRequirements/read','accountSession/list','account/read'];
  const expected=['opened','initialize',...verify,'model/list','model/list',...verify];
  const button=await setup();
  assert.deepEqual(flow(),[]);
  assert.deepEqual(await passive(),[]);
  if(kind.startsWith('keyring')){
    // Simulate an external subscription check with an absent or unrelated file. The
    // isolated process would offer a fallback row if we let it reach model/list.
    await external('subscription');
  }
  const reloadWindow=kind==='reload'?await openToolReload(app):null;
  const pop=app.page.locator('#repair .asv-model-pop');
  await button.click();
  if(kind==='cancel'||kind==='reload'){
    const p=app.page;
    const prefix=expected.slice(0,7);
    const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    const request=async n=>{
      await waitFor('first slow page '+n,()=>events().filter(e=>e.event==='opened').length>=n &&
        events().at(-1)?.event==='model/list');
      return events().filter(e=>e.event==='opened')[n-1];
    };
    const exists=pid=>{try{process.kill(pid,0);return true;}catch(e){assert.equal(e.code,'ESRCH');return false;}};
    const state=({pid,child,cwd})=>({pid:exists(pid),group:exists(-pid),child:exists(child),dir:existsSync(cwd)});
    const gone=peer=>!Object.values(state(peer)).some(Boolean);
    const trace=peer=>events().filter(e=>e.pid===peer.pid).map(e=>e.event);
    const stopped=async(peer,label)=>{
      await waitFor(label+' cleanup',()=>gone(peer),3000);
      assert.deepEqual(trace(peer),prefix);
      t.diagnostic(JSON.stringify({label,state:state(peer),trace:trace(peer)}));
    };
    const first=await request(1);
    assert.ok(Object.values(state(first)).every(Boolean));
    if(reloadWindow){
      await checkReload({t,app,settings:reloadWindow,button,pop,first,request,trace,state,stopped,writes,passive,expected,events});
      await quitApp(app);
      await leakCheck(ctx);
      return;
    }
    await p.keyboard.press('Escape');
    await pop.waitFor({state:'detached'});
    await sleep(450);
    const after=state(first);
    await sleep(1150);
    t.diagnostic(JSON.stringify({after450ms:after,trace:trace(first),writes:await writes(),passive:await passive()}));
    await stopped(first,'Escape');
    assert.deepEqual(await writes(),[]);
    assert.deepEqual(await passive(),[]);

    await button.click();
    const unmounted=await request(2);
    await p.evaluate(()=>window.hideControls());
    await pop.waitFor({state:'detached'});
    await stopped(unmounted,'unmounted');
    await p.evaluate(()=>window.draw());
    await button.click();
    const switched=await request(3);
    await p.evaluate(()=>window.draw('other'));
    await pop.waitFor({state:'detached'});
    await stopped(switched,'session changed');
    await button.click();
    const old=await request(4);
    await p.keyboard.press('Escape');
    await button.click();
    const reopened=await request(5);
    await stopped(old,'immediate reopen');
    assert.notEqual(old.pid,reopened.pid);
    await pop.getByText('row-2',{exact:true}).waitFor();
    assert.deepEqual(trace(reopened),expected);
    assert.deepEqual(await writes(),[['row-1','row-2']]);
    await p.keyboard.press('Escape');

    await p.evaluate(()=>window.draw('other',false,false,true));
    const other=p.locator('#repair .asv-tool-btn[aria-haspopup=dialog]').filter({hasText:'another'});
    await button.click();
    const shared=await request(6);
    // Use keyboard activation. A pointer outside a popover closes it immediately.
    await other.press('Enter');
    await waitFor('two readers',async()=>await pop.count()===2);
    await button.press('Enter');
    await waitFor('one reader',async()=>await pop.count()===1);
    await pop.getByText('row-2',{exact:true}).waitFor();
    assert.deepEqual(trace(shared),expected);
    assert.equal(events().filter(e=>e.event==='opened').length,6);
    assert.equal((await writes()).length,2);
    await p.keyboard.press('Escape');
    await button.click();
    const last=await request(7);
    await p.evaluate(()=>window.draw('other',true));
    await stopped(last,'running');
    assert.deepEqual(await passive(),['row-1','row-2'],'cancel must not delete a prior verified result');
    await p.evaluate(()=>window.draw());

    // A second renderer has its own IPC reader. Its explicit workbench refresh
    // can outlive the composer's menu, but must stop when its own window closes.
    await app.electronApp.evaluate(({app})=>{app.once('browser-window-created',(_,win)=>{
      win.hide();win.webContents.setBackgroundThrottling(false);
    });});
    const opened=app.electronApp.waitForEvent('window');
    await p.evaluate(()=>window.vibeMeet.settingsWindow.open('appearance'));
    const settings=await opened;
    await settings.waitForFunction(()=>!!window.vibeMeet?.agentSessions);
    const startSettings=()=>settings.evaluate(()=>{
      window.workbenchRead=window.vibeMeet.agentSessions.providerModels({
        provider:'codex',owner:crypto.randomUUID(),refresh:true,
      });
    });
    await startSettings();
    const crossWindow=await request(8);
    await button.click();
    await pop.waitFor();
    await passive(); // IPC barrier after the button request
    await p.keyboard.press('Escape');
    const result=await settings.evaluate(()=>window.workbenchRead);
    assert.deepEqual(result.models.map(m=>m.id),['row-1','row-2']);
    assert.deepEqual(trace(crossWindow),expected);
    assert.equal(events().filter(e=>e.event==='opened').length,8);
    assert.equal((await writes()).length,3);
    t.diagnostic('shared across windows: one pilot, remaining reader received two pages');
    await startSettings();
    const detached=await request(9);
    await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
    await stopped(detached,'window destroyed');
    await button.click();
    const reloaded=await request(10);
    await p.reload();
    await stopped(reloaded,'renderer navigation');
    assert.equal((await writes()).length,3);
    assert.deepEqual(await passive(),['row-1','row-2']);
    const room=await p.evaluate(()=>window.vibeMeet.agentSessions.providerModels({provider:'codex',scope:{onboarding:true}}));
    assert.ok(room.ok);
    assert.deepEqual(room.models,[]);
    assert.deepEqual(room.suggestions,[]);
    t.diagnostic(JSON.stringify({reopen:trace(reopened),shared:trace(shared),writes:await writes(),room:room.models}));
    for(const peer of events().filter(e=>e.event==='opened'))assert.ok(gone(peer));
  }else if(kind.startsWith('keyring')){
    await pop.getByText(/文件授权|fallback/).waitFor();
    t.diagnostic(JSON.stringify({kind,events:flow(),writes:await writes(),passive:await passive()}));
    assert.deepEqual(await writes(),[]);
    assert.deepEqual(await passive(),[]);
    assert.deepEqual(flow(),kind==='keyring'?['login']:['login','opened','initialize','config/read','configRequirements/read']);
    assert.equal(await pop.getByRole('option').count(),0);
  }else{
    await pop.getByText('row-2',{exact:true}).waitFor();
    t.diagnostic(JSON.stringify({kind,events:flow(),writes:await writes(),passive:await passive()}));
    assert.deepEqual(flow(),expected);
    assert.equal(new Set(events().map(e=>e.pid)).size,1);
    assert.deepEqual(await writes(),[['row-1','row-2']]);
    assert.deepEqual(await passive(),['row-1','row-2']);
    assert.equal(await pop.getByRole('option').count(),2);
    await app.page.keyboard.press('Escape');
    await quitApp(app);
    await leakCheck(ctx);
    assert.deepEqual(saved(),['row-1','row-2']);
    t.diagnostic('SQLite after first quit: row-1, row-2');
    app=await launchApp(ctx,{roomShell:true});
    const again=await setup();
    assert.deepEqual(await passive(),[],'previous process is not proof of identity');
    assert.deepEqual(flow(),expected);
    await external('subscription');
    assert.deepEqual(await passive(),[]);
    await again.click();
    const menu=app.page.locator('#repair .asv-model-pop');
    await menu.getByText('row-2',{exact:true}).waitFor();
    assert.deepEqual(await passive(),['row-1','row-2']);
    await app.page.keyboard.press('Escape');
    assert.deepEqual(flow().slice(expected.length),['login',...expected]);
    const draft=app.page.locator('#repair textarea').first();
    await draft.fill('UNSENT_DRAFT');
    mode('switched');
    await again.click();
    await waitFor('second page post-check',()=>flow().filter(x=>x==='account/read').length===6);
    await menu.getByText(/账号|授权/).waitFor();
    assert.deepEqual(await passive(),[]);
    assert.deepEqual(await writes(),[['row-1','row-2']]);
    assert.equal(await menu.getByRole('option').count(),0);
    assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
    assert.deepEqual(flow().slice(expected.length),['login',...expected,...expected]);
    t.diagnostic(JSON.stringify({restart:true,switched:true,draftKept:true,events:flow().slice(expected.length),writes:await writes(),passive:await passive()}));
    await app.page.keyboard.press('Escape');
    mode('signed-out');
    await external('signed-out',true);
    const previous=flow();
    await again.click();
    await menu.getByText(/账号|授权/).waitFor();
    assert.deepEqual(await passive(),[]);
    assert.deepEqual(await writes(),[['row-1','row-2']]);
    assert.deepEqual(flow(),previous,'authProblem must stop before starting the app-server');
    assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
  }
  await quitApp(app);
  if(kind==='cold')assert.deepEqual(saved(),[]);
  await leakCheck(ctx);
});

spec('37-recover','B03 recover dsh-TUI on the same settings detail without installing',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip('Mac program fixture');
  await initProfile(ctx.userData);
  ctx.env.AHA_E2E_FIXTURE_ONLY='1';
  const {root}=ctx;
  const profile=join(root,'home/.dsh/profiles/dsh-tui/node_modules/@deepseek-harness-tui/dsh-tui');
  const manifest=join(profile,'package.json');
  mkdirSync(profile,{recursive:true});
  writeFileSync(manifest,'{"version":"0.22.2"}');
  const empty=join(root,'empty');
  mkdirSync(empty);
  const tui=join(root,'dsh-tui');
  writeFileSync(join(root,'dsh'),'#!/bin/sh\n[ "$*" = "--version" ] || exit 11\necho 0.2.0-rc.2\n',{mode:0o700});
  writeFileSync(tui,['#!/bin/sh',
    '[ "$*" = "--version" ] && [ "$MISE_OFFLINE" = "1" ] && [ "$AQUA_DISABLE_LAZY_INSTALL" = "true" ] || { echo unexpected > "'+root+'/bad"; exit 12; }',
    'if [ "$DSH_HOME" = "'+root+'/delayed" ]; then',
    '  echo holding > "'+root+'/held"',
    '  while [ ! -f "'+root+'/go" ]; do sleep .03; done',
    '  echo done > "'+root+'/late"',
    'fi',
    'echo "dsh-tui 0.22.2 (launcher)"'].join('\n'),{mode:0o700});
  const app=await launchApp(ctx,{roomShell:true});
  const p=app.page;
  p.setDefaultTimeout(7000);
  const button=(scope,name)=>scope.getByRole('button',{name,exact:true});
  await button(p,'设置').click();
  await button(p,'CLI 与 Agent').click();
  const row=p.locator('[data-tool-id=dsh]');
  const editor=row.locator('#cli-env-dsh');
  const clear=button(row,'清空');
  const start=button(row,'在终端打开');
  const status=()=>p.evaluate(async()=>(await window.vibeMeet.localTools.list()).tools.find(t=>t.id==='dsh'));
  const ready=async label=>{
    await start.waitFor();
    assert.ok(await start.isEnabled());
    assert.equal((await status()).path,tui);
    assert.equal(await row.getAttribute('data-expanded'),'true');
    t.diagnostic(label+' original launcher ready, start enabled');
  };
  const blocked=async label=>{
    await row.locator('.cli-mgr-problem').filter({hasText:'pnpm 10'}).first().waitFor();
    const current=await status();
    assert.equal(current.path,null);
    assert.equal(current.attemptedPath,tui);
    assert.equal(await start.count(),0);
    const view={label,path:current.path,reason:current.problemText,start:await start.count(),editor:await editor.count(),clear:await clear.count()};
    t.diagnostic(JSON.stringify(view));
    assert.equal(view.editor,1);
    assert.equal(view.clear,1);
    assert.ok(await editor.isEditable());
  };
  const save=async text=>{
    await editor.fill(text);
    await editor.press('Meta+Enter');
    await waitFor('saved via original editor',async()=>await clear.isVisible()&&await editor.inputValue()===text);
  };
  await button(row,'详情').click();
  await ready('initial');
  await editor.fill('DSH_HOME='+empty);
  await button(row,'保存').click();
  await blocked('app-empty');
  assert.equal(await editor.inputValue(),'DSH_HOME='+empty);
  await clear.click();
  await ready('clear');
  assert.equal(await editor.inputValue(),'');
  writeFileSync(manifest,'{}');
  await save('DSH_TUI_NO_DELEGATE=1');
  await blocked('no-delegate');
  await save('DSH_TUI_NO_DELEGATE=0');
  await ready('delegation restored');
  await save('DSH_HOME='+join(root,'delayed'));
  await waitFor('old probe started',()=>existsSync(join(root,'held')));
  await clear.click();
  await ready('clear during old probe');
  writeFileSync(join(root,'go'),'');
  await waitFor('old probe exited',()=>existsSync(join(root,'late')));
  await p.waitForTimeout(250);
  await ready('late result ignored');
  assert.equal(await editor.inputValue(),'');
  assert.equal(existsSync(join(root,'bad')),false);
  await quitApp(app);
  await leakCheck(ctx);
});

async function sessionView(page,root){
  const session=await page.evaluate(async cwd=>{
    const api=window.vibeMeet.agentSessions;
    const result=await api.create({cwd,provider:'codex',policy:'read-only',model:'fixture'});
    if(!result.ok)throw Error(result.error);
    return result.session;
  },root);
  assert.equal(session.status,'idle');
  const bundle=await build({
    stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
      import {createRoot} from 'react-dom/client';
      import {AgentSessionView} from './src/components/AgentSessionView';
      const host=document.createElement('div');
      host.id='repair';
      host.style.cssText='position:fixed;z-index:1000;inset:0;background:white';
      document.body.appendChild(host);
      createRoot(host).render(<AgentSessionView win={{id:'reload',workerId:${JSON.stringify(session.id)},title:'Reload'}}/>);
    `},
    define:{'import.meta.url':'location.href','process.env.NODE_ENV':'"production"','import.meta.env.DEV':'false'},
    bundle:true,jsx:'automatic',write:false,format:'iife',loader:{'.css':'empty'},logLevel:'silent',
  });
  await page.evaluate(bundle.outputFiles[0].text);
  await page.locator('#repair textarea').first().fill('UNSENT_DRAFT');
}

async function openToolReload(app){
  await app.electronApp.evaluate(({app})=>{app.once('browser-window-created',(_,win)=>{
    win.hide();win.webContents.setBackgroundThrottling(false);
  });});
  const opened=app.electronApp.waitForEvent('window');
  await app.page.evaluate(()=>window.vibeMeet.settingsWindow.open('appearance'));
  const settings=await opened;
  settings.setDefaultTimeout(7000);
  await settings.getByRole('button',{name:'CLI 与 Agent',exact:true}).click();
  const row=settings.locator('[data-tool-id=codex]');
  await row.getByRole('button',{name:'详情',exact:true}).click();
  await row.locator('summary').filter({hasText:'Codex 工具与启动检查'}).click();
  await settings.getByRole('button',{name:'本轮结束后重载工具'}).waitFor();
  await waitFor('settings checks settled',async()=>{
    const {checks}=await settings.evaluate(()=>window.vibeMeet.localTools.checks({ids:['codex'],kinds:['auth']}));
    return checks[0].auth.phase==='done';
  });
  return settings;
}

async function checkReload({t,app,settings,button,pop,first,request,trace,state,stopped,writes,passive,expected,events}){
  const p=app.page;
  const reload=settings.getByRole('button',{name:'本轮结束后重载工具'});
  const dock=await p.locator('#repair .asv-dock-inner').elementHandle();
  const draft=p.locator('#repair textarea').first();
  const launches=()=>events().filter(e=>e.event==='opened').length;
  const stage=()=>p.evaluate(async()=>{
    const api=window.vibeMeet.agentSessions;
    const {sessions:[s]}=await api.list();
    const {timeline}=await api.timeline({id:s.id});
    return {id:s.id,status:s.status,policy:s.policy,model:s.model,turns:timeline.turns.length};
  });
  const initial=await stage();
  assert.deepEqual(initial,{id:initial.id,status:'idle',policy:'read-only',model:'fixture',turns:0});
  const sameDock=()=>dock.evaluate(node=>node===document.querySelector('#repair .asv-dock-inner'));
  const begin=async()=>{
    await pop.waitFor();
    await reload.click();
    await p.locator('#repair .asv-composer.is-ended').waitFor();
    assert.equal(await button.count(),0);
    assert.equal(await pop.count(),0);
    assert.ok(await sameDock());
    const during=await stage();
    assert.deepEqual(during,{...initial,status:'starting'});
    return during;
  };
  const finish=async()=>{
    await app.electronApp.evaluate(()=>globalThis.__finishToolReload());
    await button.waitFor();
    await p.waitForTimeout(250);
    assert.ok(await sameDock());
    assert.deepEqual(await stage(),initial);
    assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
    return {autoOpen:await pop.count(),options:await pop.getByRole('option').count(),launches:launches()};
  };

  const during=await begin();
  await p.waitForTimeout(450);
  const after450ms=state(first);
  await p.waitForTimeout(1150);
  const hiddenTrace=trace(first);
  const restored=await finish();
  t.diagnostic(JSON.stringify({initial,during,after450ms,hiddenTrace,restored,sameDock:true,draftKept:true,
    writes:await writes(),passive:await passive()}));
  await stopped(first,'tool reload');
  assert.deepEqual(restored,{autoOpen:0,options:0,launches:1});
  assert.deepEqual(await writes(),[]);
  assert.deepEqual(await passive(),[]);

  // A second window still owns this request when the workbench picker disappears.
  await button.click();
  const shared=await request(2);
  await settings.evaluate(()=>{
    window.secondRead=window.vibeMeet.agentSessions.providerModels({provider:'codex',owner:crypto.randomUUID(),refresh:true});
  });
  await begin();
  const result=await settings.evaluate(()=>window.secondRead);
  assert.deepEqual(result.models.map(row=>row.id),['row-1','row-2']);
  assert.deepEqual(trace(shared),expected);
  assert.deepEqual(await writes(),[['row-1','row-2']]);
  assert.deepEqual(await finish(),{autoOpen:0,options:0,launches:2});
  t.diagnostic(JSON.stringify({remainingReader:trace(shared),writes:await writes(),pickerClosed:true}));

  await button.click();
  const reopened=await request(3);
  await pop.getByText('row-2',{exact:true}).waitFor();
  assert.notEqual(first.pid,reopened.pid);
  assert.equal(launches(),3);
  assert.deepEqual(trace(reopened),expected);
  assert.deepEqual(await writes(),[['row-1','row-2'],['row-1','row-2']]);
  assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
  assert.deepEqual(await stage(),initial);
  const room=await p.evaluate(()=>window.vibeMeet.agentSessions.providerModels({provider:'codex',scope:{onboarding:true}}));
  assert.ok(room.ok);
  assert.deepEqual(room.models,[]);
  assert.deepEqual(room.suggestions,[]);
  for(const peer of [first,shared,reopened])assert.deepEqual(state(peer),{pid:false,group:false,child:false,dir:false});
  t.diagnostic(JSON.stringify({explicitReopen:trace(reopened),writes:await writes(),room:room.models,allReaped:true}));
  await p.evaluate(()=>window.vibeMeet.settingsWindow.close());
}
