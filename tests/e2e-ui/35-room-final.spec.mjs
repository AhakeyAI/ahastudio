import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

// Only this disposable peer reads the two synthetic A/B labels. The file
// observed by the application is a separate non-secret, opaque sentinel.
for (const mode of ['blank','withdraw','progress','only-comment','nested','omitted','delta','same','switch','stamp','refresh','restart','fragment','summary','conflict']) {
  spec('35-'+mode,'Codex confirmed final and context · '+mode,async (t,ctx)=>{
    if (process.platform==='win32') return t.skip('POSIX fixture');
    const { root } = ctx;
    const project = join(root,'first');
    mkdirSync(project);
    const events = installRoomProviders(ctx);
    const home = join(root,'scope');
    mkdirSync(home);
    ctx.env.CODEX_HOME = home;
    const stamp = () => writeFileSync(join(home,'auth.json'),'{}');
    stamp();
    const row = model => ({id:'name-'+model,model,displayName:'Same',isDefault:model==='base',
      supportedReasoningEfforts:[{reasoningEffort:'ultra'}]});
    const switchTo = (tag,delay=0) => {
      writeFileSync(join(root,'catalog.json'),JSON.stringify({tag,delay,rows:['base','chosen'].map(row)}));
    };
    switchTo('A');
    const peer = join(root,'fixture.mjs');
    writeFileSync(peer,readFileSync(peer,'utf8')
      .replace("reply({ thread: { id: threadId }", "reply({ modelProvider:'openai', model, thread: { id: threadId }")
      .replace("status: 'completed', error: null, items: []", "status:'completed',model:threadModel,reasoningEffort:'ultra',error:null,items:[]")
      .replace("appendFileSync, existsSync","writeFileSync, appendFileSync, existsSync")
      .replace("const cwd = process.cwd();", "const cwd = process.cwd(); const label = JSON.parse(readFileSync(join(root,'catalog.json'))).tag;")
      .replace("const reply = result =>", "if (['thread/start','thread/resume','turn/start','model/list'].includes(method)) log('seen',[method,label]); const reply = result =>")
      .replace("else if (method === 'model/list') {", "else if (method === 'accountSession/list') { const owner = " +
        "existsSync(join(root,'conflict')) ? 'B' : label" +
        "; log('local',params.refreshWorkspaceMetadata); reply({activeSessionId:'local-'+owner,sessions:[{isActive:true,sessionId:'local-'+owner,userId:'synthetic-'+owner,selectedWorkspaceAccountId:'work-'+owner}]}); } else if (method === 'model/list') {")
      .replace("else if (method === 'model/list') {", "else if (method === 'account/read') {log('account',params.refreshToken);reply({account:{type:'chatgpt'},userId:'synthetic-'+label,requiresOpenaiAuth:true,workspaceRouting:{chatgptAccountId:'work-'+label,backendOrigin:'https://chatgpt.com'}});} else if(method === 'model/list') {")
      .replace("'已完成 ' + request","request==='OLD_QUESTION'?'OLD_REPLY FRAGMENT_OK':'ANSWER_OK'")
      .replace('reply({ turn });', [
        "const raw=JSON.stringify(params); log('wire',{owner:label,question:raw.includes('OLD_QUESTION'),answer:raw.includes('OLD_REPLY'),summary:raw.includes('previousSummary'),fragment:raw.includes('FRAGMENT_OK'),current:raw.includes('CHECK2')});",
        "const variant="+JSON.stringify(mode)+";",
        "if(request==='CHECK2' && ['blank','withdraw','progress','only-comment','nested','omitted','delta'].includes(variant)){",
        "reply({turn}); notify('turn/started',{turn});",
        "const answer={type:'agentMessage',id:'final',phase:'final_answer'};",
        "if(['progress','only-comment'].includes(variant))notify('item/completed',{item:{...answer,id:'comment',phase:'commentary',text:'PROGRESS_ONLY'}});",
        "if(['withdraw','nested','omitted','delta'].includes(variant))notify('item/agentMessage/delta',{itemId:'final',delta:'PARTIAL'});",
        "if(!['only-comment','nested','delta'].includes(variant)) notify('item/completed',{item:{...answer,...(variant==='omitted'?{}:{text:variant==='blank'?'   ':''})}});",
        "notify('turn/completed',{turn:{id:turnId,status:'completed',model:'chosen',reasoningEffort:'ultra',items:variant==='nested'?[{...answer,text:''}]:[]}});continue;}",
        "reply({ turn }); if(variant==='summary'&&request==='CHECK2') notify('thread/tokenUsage/updated',{tokenUsage:{last:{inputTokens:9900,totalTokens:9900},modelContextWindow:10000}});",
      ].join('\n')));
    const log = name=>events().filter(e=>e.engine==='codex'&&e.event===name).map(e=>e.detail);
    let app = await launchApp(ctx,{roomShell:true,firstRun:true});
    let p = app.page;
    p.setDefaultTimeout(10000);
    const btn = name=>p.getByRole('button',{name,exact:true});
    let menu = p.locator('.room-config-menu'), wire=menu.locator('[title="chosen"]');
    let field = p.locator('#question');
    const open = ()=>p.locator('#composeBar .room-config-trigger').click();
    const close = async()=>{await btn('取消').last().click();await menu.waitFor({state:'hidden'});};
    let gate = btn('打开模型选择器核对');
    const shot = async name=>{if(process.env.AHA_ROOM_SHOTS) await p.screenshot({path:join(process.env.AHA_ROOM_SHOTS,mode+'-'+name+'.png'),scale:'css'});};
    const submit = async value=>{await field.fill(value);await field.press('Enter');};
    const done = async n=>{
      await waitFor('received '+n,()=>log('turn').length===n);
      await p.waitForFunction(()=>!window.r.dock.busy);
    };
    await p.evaluate(()=>window.vibeMeet.artifacts.onRoom(({instanceId,state})=>{if(state.model) window.r={instanceId,...state};}));
    await p.locator('.ro-summary[data-ready=true]').waitFor();
    const selected = join(root,'SEL');
    writeFileSync(selected,readFileSync(join(root,'codex')),{mode:0o755});
    await dialogs(app).nextOpenDialog({filePaths:[selected]});
    const chosen = await p.evaluate(()=>window.vibeMeet.localTools.choose('codex'));
    assert.ok(chosen.ok && !chosen.canceled);
    assert.equal(chosen.tools.find(t=>t.id==='codex').chosenPath,selected);
    await p.locator('.ro-summary[data-ready=true]').waitFor();
    await p.locator('.room-onboarding .room-config-trigger').click();
    await wire.click();await menu.locator('input[type=range]').press('End');
    await btn('应用').click();await btn('下一步').click();
    await dialogs(app).nextOpenDialog({filePaths:[project]});
    await btn('选择或新建本地文件夹').click();await btn('确认创建项目').click();
    await gate.click();await wire.locator('svg').waitFor();await close();
    await gate.waitFor({state:'hidden'});

    await submit('OLD_QUESTION');await done(1);
    await p.waitForFunction(()=>window.r.rows.some(r=>r.text.includes('OLD_REPLY')));
    const switched=['switch','stamp','fragment','summary','conflict','restart'].includes(mode);
    if (mode==='conflict') {
      writeFileSync(join(root,'conflict'),'1');
      await open();await btn('刷新模型列表').click();
      await menu.getByText(/请到设置中重新检测/).first().waitFor();
      await shot('recoverable');
      await close();
      await field.fill('CHECK2');await field.press('Enter');
      assert.equal(await field.inputValue(),'CHECK2');
      assert.equal(log('turn').length,1);
      assert.equal(await gate.count(),0);
      switchTo('B');
      await p.evaluate(()=>new Promise(resolve=>{
        const api=window.vibeMeet.localTools;
        const off=api.onChecksChanged(({checks})=>{
          const auth=checks.find(c=>c.id==='codex')?.auth;
          if(auth?.phase==='done'){off();resolve();}
        });
        void api.checks({ids:['codex'],kinds:['auth'],force:true,manual:true});
      }));
    }
    if(mode==='restart'){
      await quitApp(app);
      switchTo('B');
      app=await launchApp(ctx,{roomShell:true,label:'restart'});
      p=app.page;p.setDefaultTimeout(12000);
      await p.locator('#composeBar .room-config-trigger').waitFor();
      await p.reload();
      await p.evaluate(()=>window.vibeMeet.artifacts.onRoom(({instanceId,state})=>{if(state.model) window.r={instanceId,...state};}));
      await p.waitForFunction(()=>window.r?.rows.some(r=>r.text.includes('OLD_REPLY')));
      menu=p.locator('.room-config-menu');wire=menu.locator('[title="chosen"]');
      field=p.locator('#question');gate=btn('打开模型选择器核对');
    }
    if (switched || mode==='refresh') {
      switchTo(switched?'B':'A');
      if(['stamp','refresh'].includes(mode)) stamp();
      await open();
      const refresh=btn('刷新模型列表');
      await refresh.waitFor();
      await p.waitForTimeout(500);
      if(await refresh.isEnabled())await refresh.click();
      await p.waitForTimeout(650);
      if(!(await wire.count())){await refresh.click();await wire.waitFor();}
      await close();
      await gate.waitFor({state:'hidden'});
    }
    assert.equal(log('turn').length,1);
    await submit(mode==='fragment'?'CHECK2 FRAGMENT_OK':'CHECK2');await done(2);
    if(switched){await submit('FOLLOWUP');await done(3);}
    const state=await p.evaluate(()=>({
      local:window.r.rows.some(r=>r.text.includes('OLD_REPLY')),
      last:window.r.rows.at(-1)?.job?.status,
      partial:window.r.rows.some(r=>r.text.includes('PARTIAL')),
      progress:window.r.rows.some(r=>r.text.includes('PROGRESS_ONLY')),
    }));
    await shot('final');
    await quitApp(app);await leakCheck(ctx);
    const receipts=readFileSync(join(ctx.userData,'runtime/logs/main.log'),'utf8').split('\n')
      .filter(l=>l.includes('[room-codex] completed')).map(l=>JSON.parse(l.split(' | ')[1]));
    const wireData=log('wire');
    t.diagnostic(JSON.stringify({mode,state,receipts,wireData,seen:log('seen')}));
    assert.ok(state.local && receipts[0].replied);
    const valid=switched||['same','refresh','omitted'].includes(mode);
    assert.equal(receipts[1].replied,valid);
    assert.equal(state.last,valid?'completed':'failed');
    assert.equal(state.partial,mode==='omitted');
    assert.equal(state.progress,false);
    assert.ok(wireData[1].current);
    if(switched){
      assert.notEqual(receipts[0].thread,receipts[1].thread);
      assert.equal(wireData.length,3);
      assert.equal(wireData[1].fragment,mode==='fragment');
      if(mode==='summary')assert.ok(wireData[2].summary);
      assert.ok(wireData.slice(1).every(e=>e.owner==='B'&&!e.question&&!e.answer));
    }else{
      assert.ok(wireData[1].question&&wireData[1].answer);
      if(mode!=='refresh')assert.equal(receipts[0].thread,receipts[1].thread);
    }
  });
}
