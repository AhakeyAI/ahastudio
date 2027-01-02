import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {dialogs,launchApp,leakCheck,quitApp,spec,waitFor} from './support/harness.mjs';
import {installRoomProviders} from './support/room-config-fixture.mjs';

const installed=['codex','antigravity','kimi','qoder','dsh','zcode'];
const absent=['claude','opencode','qwen','pi','grok','gemini'];
const gemini=Array.from({length:17},(_,i)=>'gemini-sample-'+i);

function installLatePath(ctx,source,peer){
  const {root,env}=ctx;
  const prefix=join(root,'late-tools');
  mkdirSync(join(prefix,'bin'),{recursive:true});
  env.AHA_E2E_LATE_PATH=source;
  const gate=[
    'echo "$$" > "'+root+'/probe-start"',
    'while [ ! -f "'+root+'/release" ]; do /bin/sleep .02; done',
    'echo done > "'+root+'/probe-done"',
  ];
  if(source==='shell'){
    env.SHELL='/bin/zsh';
    writeFileSync(join(env.HOME,'.zshenv'),'unsetopt GLOBAL_RCS\n');
    writeFileSync(join(env.HOME,'.zshrc'),[
      '[[ -o login && -o interactive && "$AHA_SHELL_HYDRATING" = 1 ]] || return',
      ...gate,'export PATH="$PATH:'+prefix+'/bin"',
    ].join('\n'));
  }else{
    writeFileSync(join(root,'npm'),['#!/bin/sh','# fixture npm',
      '[ "$*" = "config get prefix" ] && [ "$NPM_CONFIG_OFFLINE" = true ] || exit 8',
      ...gate,'echo "'+prefix+'"',
    ].join('\n'),{mode:0o700});
  }
  writeFileSync(peer,readFileSync(peer,'utf8').replace("log('model/list');",`
    const late=process.env.PATH.split(':').includes(join(root,'late-tools/bin'));
    log('model/list',{pid:process.pid,cwd,late});
    if(!late&&!existsSync(join(root,'settled'))){
      await new Promise(r=>setTimeout(r,6000));
      reply({data:[{id:'obsolete',model:'obsolete',displayName:'obsolete'}],nextCursor:null});
      continue;
    }`));
}

async function macPicker(ctx,{race=false,late,firstCheck=false}={}){
  const {root}=ctx;
  const events=installRoomProviders(ctx);
  const file=name=>join(root,name);
  for(const id of ['claude','pi','opencode'])rmSync(file(id));
  const peer=file('fixture.mjs');
  writeFileSync(peer,readFileSync(peer,'utf8').replace("engine + ' 1.2.3'","engine + ' 0.180.0-alpha.5.1'"));
  if(late)installLatePath(ctx,late,peer);
  if(race)ctx.env.AHA_E2E_DELAY_VERSION='1';
  if(firstCheck)writeFileSync(file('hold-check'),'');
  const versions={agy:'1.6.7',kimi:'2.0.0',qodercli:'1.1.67',dsh:'0.2.0-rc.2',zcode:'0.16.9'};
  const rows=[...gemini,...Array.from({length:6},(_,i)=>'claude-sample-'+i)].map(id=>id+'    Sample '+id);
  for(const [name,version] of Object.entries(versions)){
    writeFileSync(file(name),['#!/bin/sh',
      'cd0="'+root+'"',
      'case "$*" in',
      '--version) if [ "'+name+'" = agy ] && [ -f "$cd0/hold-check" ]; then',
      '  echo checking > "$cd0/check-started"; while [ ! -f "$cd0/check-done" ]; do sleep .02; done',
      '  if [ -f "$cd0/upgrade" ]; then echo "agy 1.6.8"; exit; fi',
      'fi; echo "'+name+' '+version+'";;',
      '--help) if [ "'+name+'" = agy ]; then echo "  models          List available models" >&2; else echo "'+name+'" >> "$cd0/unexpected"; fi;;',
      '--list-models) echo "Not logged in" >&2; exit 1;;',
      'models) echo "$PWD" >> "$cd0/queries"',
      late ? 'case ":$PATH:" in *":$cd0/late-tools/bin:"*) echo "$$ late" >> "$cd0/agy-pids";; *) echo "$$ early" >> "$cd0/agy-pids"; if [ ! -f "$cd0/settled" ]; then sleep 6; echo gemini-obsolete; exit; fi;; esac'
      : race ? 'if [ ! -f "$cd0/first" ]; then echo waiting > "$cd0/first"; sleep 4; echo "gemini-obsolete"; exit; fi; sleep .30'
        : 'echo "W0102 ... cache.go:303] Cache(userInfo): Singleflight refresh failed: error getting token source: You are not logged into Antigravity." >&2',
      'echo "'+rows.join('\n')+'";;',
      '*) echo "'+name+'" >> "$cd0/unexpected"; exit 8;;','esac'].join('\n'),{mode:0o700});
  }
  const queries=()=>existsSync(file('queries'))?readFileSync(file('queries'),'utf8').trim().split('\n'):[];
  const app=await launchApp(ctx,{roomShell:true,firstRun:true});
  const p=app.page;
  p.setDefaultTimeout(6500);
  const menu=p.locator('.room-config-menu');
  const opening=p.locator('.room-onboarding .room-config-trigger');
  await p.locator('.ro-summary[data-ready=true]').waitFor();
  if(!late&&!firstCheck)await p.locator('.ro-status').waitFor({state:'hidden'});
  await waitFor('all six local versions',async()=>p.evaluate(async ids=>{
    const {checks}=await window.vibeMeet.localTools.checks({ids,kinds:['version']});
    return ids.every(id=>checks.find(c=>c.id===id)?.version.phase==='done');
  },firstCheck?['codex']:installed),{timeoutMs:4500});
  assert.equal(queries().length,0);
  assert.equal(events().filter(e=>e.event==='model/list').length,0);
  if(late)await app.electronApp.evaluate(()=>globalThis.__ahaBeginPathProbe());
  await opening.click();
  const engine=id=>menu.locator('[data-engine='+id+']');
  const status=menu.locator('[role=status]');
  const badges=()=>menu.locator('.rc-engines button').evaluateAll(buttons=>buttons.map(b=>[b.dataset.engine,b.querySelector('small').innerText]));
  return {app,p,menu,opening,engine,badges,status,events,queries,file};
}

spec('38-six','Mac six installed engines, Codex official config and agy glog through the real picker',async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip('Mac only');
  const {app,p,menu,opening,engine,badges,status,events,queries,file}=await macPicker(ctx);
  await waitFor('catalog snapshots',async()=>{
    const view=await badges();
    return view.length===2&&view.every(([,s])=>!s.includes('查询中')&&!s.includes('检测中'));
  });
  const view=await badges();
  const codex=await status.innerText();
  const button=name=>p.getByRole('button',{name,exact:true});
  await engine('antigravity').click();
  const agy=await status.innerText();
  const rows=menu.locator('.rc-models button[title]');
  const listed=await rows.evaluateAll(bs=>bs.map(b=>b.title));
  t.diagnostic(JSON.stringify({view,codex,agy,listed}));
  assert.deepEqual(view.map(([id])=>id),['codex','antigravity']);
  const labels=Object.fromEntries(view);
  assert.match(codex,/本次返回/);
  assert.doesNotMatch(codex,/登录状态未知/);
  assert.equal(labels.codex,'1 个模型');
  assert.equal(labels.antigravity,'17 个模型');
  assert.deepEqual(listed,gemini);
  assert.match(agy,/仅可查看模型，讨论室直聊待下批解锁/);
  await engine('antigravity').click();
  assert.equal(await menu.locator('.rc-models button:enabled').count(),0);
  assert.ok(await button('应用').isDisabled());
  await engine('codex').click();
  await menu.locator('[title="fixture-codex"]').click();
  await button('应用').click();
  assert.equal(await opening.getAttribute('data-provider'),'codex');
  await button('下一步').click();
  mkdirSync(file('project'));
  await dialogs(app).nextOpenDialog({filePaths:[file('project')]});
  await button('选择或新建本地文件夹').click();
  await button('确认创建项目').click();
  const check=button('打开模型选择器核对');
  await check.waitFor();
  const draft=p.locator('#question');
  await draft.fill('UNSENT_DRAFT');
  assert.equal(events().filter(e=>e.event==='model/list').length,1);
  await check.click();
  await menu.locator('[title="fixture-codex"]').waitFor();
  await engine('antigravity').click();
  await menu.locator('[title="gemini-sample-16"]').waitFor();
  assert.equal(await rows.count(),17);
  assert.equal(await menu.locator('.rc-models button:enabled').count(),0);
  await button('取消').last().click();
  assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
  assert.equal(events().filter(e=>e.event==='model/list').length,2);
  assert.equal(events().filter(e=>['thread/start','turn'].includes(e.event)).length,0);
  assert.equal(existsSync(file('unexpected')),false);
  assert.ok(queries().every(dir=>!existsSync(dir)));
  t.diagnostic('onboarding and room separately verified, 17 read-only Gemini models, original Codex and draft retained, zero turns');
  // An installed launcher without pnpm has attemptedPath, but no launchable path.
  const tui=file('dsh-tui');
  writeFileSync(tui,'#!/bin/sh\n[ "$*" = "--version" ] || exit 13\necho "dsh-tui 0.22.2 (launcher)"\n',{mode:0o700});
  await dialogs(app).nextOpenDialog({filePaths:[tui]});
  const choice=await p.evaluate(()=>window.vibeMeet.localTools.choose('dsh'));
  assert.ok(choice.ok);
  await p.locator('#composeBar .room-config-trigger').click();
  await engine('codex').waitFor();
  assert.equal(await engine('dsh').count(),0);
  assert.ok((await badges()).every(([id])=>['codex','antigravity'].includes(id)));
  t.diagnostic('unverified DSH with missing dependency remains absent');
  await button('取消').last().click();
  assert.equal(await draft.inputValue(),'UNSENT_DRAFT');
  await quitApp(app);
  await leakCheck(ctx);
});

for(const close of [false,true])spec('38-'+(close?'escape':'continue'),'Mac pending version interruption '+(close?'Escape':'continue'),async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip('Mac only');
  const {app,p,menu,engine,status,queries,file}=await macPicker(ctx,{race:true});
  await waitFor('first page in flight',()=>existsSync(file('first')),{timeoutMs:4000});
  await menu.locator('.rc-checking').waitFor();
  assert.equal(await engine('antigravity').count(),0);
  // Checking an already valid version must not cancel the first page.
  // The changed version at completion must supersede it.
  await p.evaluate(()=>{
    window.versions=[];
    window.vibeMeet.localTools.onChecksChanged(({checks,revision})=>{
      const v=checks.find(c=>c.id==='antigravity')?.version;
      if(v)window.versions.push([Date.now(),v.phase,v.version,v.issue,revision]);
    });
    window.vibeMeet.agentSessions.onRoomCatalogInvalidated((id,why)=>{if(id==='antigravity')window.versions.push([Date.now(),'invalidate',why?.checksRevision]);});
  });
  writeFileSync(file('upgrade'),'');
  writeFileSync(file('hold-check'),'');
  await p.evaluate(()=>window.vibeMeet.localTools.checks({ids:['antigravity'],kinds:['version'],force:true}));
  await waitFor('version check in flight',()=>existsSync(file('check-started')),{timeoutMs:4000});
  await p.waitForTimeout(140);
  assert.ok(existsSync(queries()[0]));
  assert.equal(queries().length,1);
  if(close){
    await p.keyboard.press('Escape');
    await menu.waitFor({state:'detached'});
  }
  writeFileSync(file('check-done'),'');
  await p.waitForFunction(async()=> (await window.vibeMeet.localTools.checks({ids:['antigravity'],kinds:['version']})).checks.find(c=>c.id==='antigravity').version.phase==='done');
  await waitFor('changed version or close reaps the original owner',()=>!existsSync(queries()[0]),{timeoutMs:3000});
  await p.waitForTimeout(450);
  const versions=await p.evaluate(()=>window.versions);
  t.diagnostic(JSON.stringify({versions,close,launches:queries().length,cleanup:queries().map(dir=>!existsSync(dir)),status:close?'closed':await status.innerText()}));
  if(!close){
    await engine('antigravity').click();
    await menu.locator('[title="gemini-sample-16"]').waitFor({timeout:3000});
    assert.equal(await menu.locator('[title="gemini-obsolete"]').count(),0);
    await p.keyboard.press('Escape');
    await menu.waitFor({state:'detached'});
  }
  const changed=versions.find(([,phase,version])=>phase==='done'&&version==='1.6.8');
  const paired=versions.find(([,phase])=>phase==='invalidate');
  assert.ok(changed&&paired&&Number.isInteger(changed[4])&&paired[2]===changed[4]);
  assert.equal(queries().length,close?1:2);
  assert.ok(queries().every(dir=>!existsSync(dir)));
  await quitApp(app);
  await leakCheck(ctx);
});

for(const late of ['shell','npm'])for(const action of ['continue','escape','settled']){
  const close=action==='escape',settled=action==='settled';
  spec('38-'+late+'-'+action,'Mac late PATH '+late+' '+action,async(t,ctx)=>{
    if(process.platform!=='darwin')return t.skip('Mac only');
    if(settled)writeFileSync(join(ctx.root,'settled'),'');
    const {app,p,menu,engine,status,file,queries,events}=await macPicker(ctx,{late});
    const codex=()=>events().filter(e=>e.event==='model/list').map(e=>e.detail);
    const agy=()=>!existsSync(file('agy-pids'))?[]:readFileSync(file('agy-pids'),'utf8').trim().split('\n').map((line,i)=>{
      const [pid,stage]=line.split(' ');
      return {pid:Number(pid),late:stage==='late',cwd:queries()[i]};
    });
    const gone=pid=>{try{process.kill(pid,0);return false;}catch(e){assert.equal(e.code,'ESRCH');return true;}};
    const reaped=run=>gone(run.pid)&&gone(-run.pid)&&!existsSync(run.cwd);
    const ids=()=>p.evaluate(async()=>{
      const {tools}=await window.vibeMeet.localTools.list();
      return ['codex','antigravity'].map(id=>tools.find(t=>t.id===id).programId);
    });
    await waitFor('both first lookups launched',()=>codex().length&&agy().length,{timeoutMs:2200,intervalMs:20});
    await waitFor('real path probe running',()=>existsSync(file('probe-start')),{timeoutMs:1000,intervalMs:20});
    assert.equal(existsSync(file('probe-done')),false);
    const before=await ids();
    assert.ok(before.every(Boolean));
    for(const run of [codex()[0],agy()[0]]){
      assert.equal(run.late,false);
      if(!settled)assert.ok(!gone(run.pid)&&existsSync(run.cwd));
    }
    if(settled){
      await menu.locator('[title="fixture-codex"]').waitFor();
      await engine('antigravity').click();
      await menu.locator('[title="gemini-sample-16"]').waitFor();
    }
    await p.evaluate(()=>{
      const trace=window.pathTrace={changes:[],checks:0};
      window.vibeMeet.agentSessions.onRoomCatalogInvalidated((id,reason)=>trace.changes.push([id,reason]));
      window.vibeMeet.localTools.onChecksChanged(()=>trace.checks++);
    });
    if(close){
      await p.keyboard.press('Escape');
      await menu.waitFor({state:'detached'});
    }
    writeFileSync(file('release'),'');
    await p.waitForFunction(()=>window.pathTrace.changes.length>=12,null,{timeout:3000});
    assert.ok(existsSync(file('probe-done')));
    await waitFor('old catalog processes and directories removed',()=>[codex()[0],agy()[0]].every(reaped),
      {timeoutMs:2000,intervalMs:30});
    if(action==='continue'){
      await menu.locator('[title="fixture-codex"]').waitFor({timeout:4350}).catch(()=>{});
    }
    await p.waitForTimeout(450);
    const trace=await p.evaluate(()=>window.pathTrace);
    const sameIds=JSON.stringify(await ids())===JSON.stringify(before);
    const states=[];
    if(!close)for(const id of settled?['codex']:['codex','antigravity']){
      await engine(id).click();
      states.push(await status.innerText());
    }
    const shape=runs=>runs.map(run=>({pid:run.pid,late:run.late,reaped:reaped(run)}));
    t.diagnostic(JSON.stringify({late,action,sameIds,trace,states,codex:shape(codex()),agy:shape(agy())}));
    assert.equal(sameIds,true);
    assert.equal(trace.checks,0);
    assert.equal(new Set(trace.changes.map(([id])=>id)).size,12);
    for(const runs of [codex(),agy()]){
      assert.deepEqual(runs.map(run=>run.late),action==='continue'?[false,true]:[false]);
      assert.ok(runs.every(reaped));
    }
    if(close)assert.equal(await menu.count(),0);
    else if(settled){
      assert.equal(await engine('antigravity').count(),0);
      assert.ok(states.every(state=>state.includes('尚无可信目录')));
      assert.equal(await menu.locator('.rc-models button[title]').count(),0);
      await p.keyboard.press('Escape');
    }else{
      const models=()=>menu.locator('.rc-models button[title]').evaluateAll(bs=>bs.map(b=>b.title));
      assert.deepEqual(await models(),gemini);
      assert.match(states[1],/仅可查看模型，讨论室直聊待下批解锁/);
      assert.equal(await menu.locator('.rc-models button:enabled').count(),0);
      await engine('codex').click();
      assert.deepEqual(await models(),['fixture-codex']);
      await p.keyboard.press('Escape');
    }
    assert.equal(events().filter(e=>['thread/start','turn'].includes(e.event)).length,0);
    await quitApp(app);
    await leakCheck(ctx);
  });
}

for(const close of [false,true])spec('38-first-version-'+close,'Mac first version late '+(close?'Escape':'continue'),async(t,ctx)=>{
  if(process.platform!=='darwin')return t.skip('Mac only');
  const {app,p,menu,engine,queries,file}=await macPicker(ctx,{firstCheck:true});
  await waitFor('first version held',()=>existsSync(file('check-started')),{timeoutMs:2000});
  await menu.locator('[title=fixture-codex]').waitFor();
  const checking=await p.evaluate(async()=> (await window.vibeMeet.localTools.checks({ids:['antigravity'],kinds:['version']})).checks.find(c=>c.id==='antigravity').version);
  assert.equal(checking.phase,'checking');
  assert.ok(!checking.version);
  assert.equal(queries().length,0);
  if(close){
    await p.keyboard.press('Escape');
    await menu.waitFor({state:'detached'});
  }
  writeFileSync(file('check-done'),'');
  await p.waitForFunction(async()=> (await window.vibeMeet.localTools.checks({ids:['antigravity'],kinds:['version']})).checks.find(c=>c.id==='antigravity').version.phase==='done');
  if(!close){
    await engine('antigravity').click();
    await menu.locator('[title="gemini-sample-16"]').waitFor();
  }
  await p.waitForTimeout(400);
  t.diagnostic(JSON.stringify({close,launches:queries().length,cleanup:queries().map(dir=>!existsSync(dir))}));
  assert.equal(queries().length,close?0:1);
  assert.ok(queries().every(dir=>!existsSync(dir)));
  await quitApp(app);
  await leakCheck(ctx);
});
