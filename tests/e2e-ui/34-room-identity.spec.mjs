import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dialogs, launchApp, leakCheck, quitApp, spec, waitFor } from './support/harness.mjs';
import { installRoomProviders } from './support/room-config-fixture.mjs';

// Only this disposable peer reads the two synthetic A/B labels. The file
// observed by the application is a separate non-secret, opaque sentinel.
for (const mode of ['first','resume','receipt','pending','queue','unrelated','warm','rotated','defaults','unknown','wrong-home','managed','auto']) {
  spec('34-'+mode,'Codex room continuity and receipts · '+mode,async (t,ctx)=>{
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
      writeFileSync(join(root,'catalog.json'),JSON.stringify({tag,delay,rows:(tag==='B'?['base']:['base','chosen']).map(row)}));
    };
    switchTo('A');
    const peer = join(root,'fixture.mjs');
    const defaults = mode === 'defaults';
    writeFileSync(peer,readFileSync(peer,'utf8')
      .replace("engine + ' 1.2.3'", defaults ? "engine + ' 0.180.0-alpha.5.1'" : "engine + ' 1.2.3'")
      .replace("reply({ thread: { id: threadId }", "reply({ modelProvider:'openai', model, thread: { id: threadId }")
      .replace("status: 'completed', error: null, items: []", "status:'completed',model:threadModel,reasoningEffort:'ultra',error:null,items:[]")
      .replace("appendFileSync, existsSync","writeFileSync, appendFileSync, existsSync")
      .replace("const cwd = process.cwd();", "const cwd = process.cwd(); const label = JSON.parse(readFileSync(join(root,'catalog.json'))).tag;")
      .replace("const reply = result =>", "if (['thread/start','thread/resume','turn/start','model/list'].includes(method)) log('seen',[method,label]); const reply = result =>")
      .replace("codexHome: process.env.CODEX_HOME", "codexHome: " + (mode==='wrong-home' ? "root" : "process.env.CODEX_HOME"))
      .replace("reply({ requirements: null })","reply({requirements:"+(mode==='managed'?"{cliAuthCredentialsStore:'keyring'}":"null")+"})")
      .replace("else if (method === 'model/list') {", "else if (method === 'accountSession/list') { const owner = " +
        (mode==='warm'?"JSON.parse(readFileSync(join(root,'catalog.json'))).tag":"label") +
        "; log('local',params.refreshWorkspaceMetadata); reply({activeSessionId:'local-'+owner,sessions:[{isActive:true,sessionId:'local-'+owner,userId:'synthetic-'+owner,selectedWorkspaceAccountId:'work-'+owner}]}); } else if (method === 'model/list') {")
      .replace("else if (method === 'model/list') {", "else if (method === 'account/read') {log('account',params.refreshToken);reply({account:{type:'chatgpt'},userId:'synthetic-'+label,requiresOpenaiAuth:true,workspaceRouting:{chatgptAccountId:'work-'+label,backendOrigin:'https://chatgpt.com'}});} else if(method === 'model/list') {")
      .replace(/reply\(\{ config: \{\s*cli_auth_credentials_store:[^;]+;/, value => defaults
        ? "reply({config:{model_provider:null}});"
        : value.replace("cli_auth_credentials_store:'file'", "cli_auth_credentials_store:'" + (mode==='unknown'?'keyring':mode==='auto'?'auto':'file') + "'"))
      .replace('reply({ turn });', [
        "if(request==='EMPTY'){ const prior = readFileSync(join(root,'previous'),'utf8');",
        "notify('item/completed',{turnId:prior,item:{id:'old',type:'agentMessage',text:'STALE_AFTER_PREVIOUS'}});",
        "await new Promise(r=>setTimeout(r,30)); reply({ turn }); notify('turn/started',{turn});",
        "notify('turn/completed',{turn:{id:turnId,status:'completed',model:'chosen',reasoningEffort:'ultra',items:[]}});continue; }",
        "writeFileSync(join(root,'previous'),turnId);reply({ turn });",
      ].join('\n')));
    const log = name=>events().filter(e=>e.engine==='codex'&&e.event===name).map(e=>e.detail);
    const app = await launchApp(ctx,{roomShell:true,firstRun:true});
    const p = app.page;
    p.setDefaultTimeout(10000);
    const btn = name=>p.getByRole('button',{name,exact:true});
    const menu = p.locator('.room-config-menu'), wire=menu.locator('[title="chosen"]');
    const field = p.locator('#question');
    const open = ()=>p.locator('#composeBar .room-config-trigger').click();
    const close = async()=>{await btn('取消').last().click();await menu.waitFor({state:'hidden'});};
    const gate = btn('打开模型选择器核对');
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
    if (['unknown','wrong-home','managed','auto'].includes(mode)) {
      await menu.locator('[role=status]').filter({hasText:/授权方式|无法确认|无法核实/}).waitFor();
      assert.equal(await wire.count(),0);
      await shot('denied');
      assert.equal(log('turn').length,0);
      await quitApp(app);await leakCheck(ctx);return;
    }
    await wire.click();await menu.locator('input[type=range]').press('End');
    await btn('应用').click();await btn('下一步').click();
    await dialogs(app).nextOpenDialog({filePaths:[project]});
    await btn('选择或新建本地文件夹').click();await btn('确认创建项目').click();
    await gate.click();await wire.locator('svg').waitFor();await close();
    await gate.waitFor({state:'hidden'});
    const originalLookups = log('account').length;
    if (mode==='warm') {
      const saved = await p.evaluate(()=>window.vibeMeet.artifacts.roomAction({
        instanceId:window.r.instanceId,op:'model',
        value:{member:'dev',modelConfig:{mode:'custom',cliId:'codex',model:'chosen',effort:'ultra'}},
      }));
      assert.ok(saved.ok);
    }
    if (['resume','receipt','warm','rotated'].includes(mode)) {
      await submit(mode==='warm'?'@小屿 FIRST':'FIRST');await done(1);
      assert.equal(log('account').length,originalLookups);
    }
    if (defaults) {
      await submit('FIRST');await done(1);await submit('SECOND');await done(2);
      await shot('delivered');
      assert.deepEqual(log('turn').map(t=>[t.model,t.effort]),[['chosen','ultra'],['chosen','ultra']]);
      assert.equal(log('account').length,originalLookups);
      assert.equal(originalLookups,4);
      assert.deepEqual(log('seen').map(([op])=>op),['model/list','model/list','thread/start','turn/start','thread/resume','turn/start']);
      await quitApp(app);await leakCheck(ctx);
      const lines=readFileSync(join(ctx.userData,'runtime/logs/main.log'),'utf8').split('\n')
        .filter(l=>l.includes('[room-codex] completed')).map(l=>JSON.parse(l.split(' | ')[1]));
      t.diagnostic(JSON.stringify({lines,seen:log('seen'),localChecks:log('local').length}));
      assert.equal(lines.length,2);
      assert.equal(lines[0].thread,lines[1].thread);
      assert.notEqual(lines[0].turn,lines[1].turn);
      assert.ok(lines.every(l=>l.replied&&l.completed&&!l.mismatch&&l.reported==='7be403e3cc822622'&&l.effort==='425ed264c86619b9'));
      return;
    }
    if (mode==='rotated') {
      stamp();
      await submit('HELD');await gate.waitFor();
      assert.equal(await field.inputValue(),'HELD');assert.equal(log('turn').length,1);
      await gate.click();await wire.locator('svg').waitFor();await close();
      await gate.waitFor({state:'hidden'});assert.equal(log('turn').length,1);
      await field.press('Enter');await done(2);
      assert.equal(log('thread/resume').length,0);
      assert.equal(log('thread/start').length,2);
      assert.deepEqual(log('turn').map(x=>[x.model,x.effort]),[['chosen','ultra'],['chosen','ultra']]);
      await quitApp(app);await leakCheck(ctx);return;
    }
    if (mode==='receipt') {
      await submit('EMPTY');await done(2);
      const state = await p.evaluate(()=>({stale:JSON.stringify(window.r.rows).includes('STALE_AFTER_PREVIOUS'),last:window.r.rows.at(-1)?.job?.status}));
      await shot('second');
      await quitApp(app); await leakCheck(ctx);
      const lines = readFileSync(join(ctx.userData,'runtime/logs/main.log'),'utf8').split('\n').filter(l=>l.includes('[room-codex] completed')).map(l=>JSON.parse(l.split(' | ')[1]));
      t.diagnostic(JSON.stringify({state,lines,seen:log('seen')}));
      assert.equal(lines.length,2);assert.equal(lines[0].thread,lines[1].thread);
      assert.notEqual(lines[0].turn,lines[1].turn);
      assert.equal(lines[0].replied,true);assert.equal(lines[1].replied,false);
      assert.deepEqual(state,{stale:false,last:'failed'});return;
    }
    if (mode==='pending') {
      switchTo('A',1100);
      await open();await btn('刷新模型列表').click();
      await waitFor('in flight',()=>log('model/list').length===3);
    }
    if (mode==='queue') {
      await submit('IN_FLIGHT');await waitFor('in flight',()=>log('turn').length===1);
      await p.waitForFunction(()=>window.r.rows.some(r=>r.job?.status==='running'));
      assert.ok(await p.evaluate(async()=>{
        const job=window.r.rows.find(r=>r.job?.status==='running').job;
        return (await window.vibeMeet.artifacts.roomAction({instanceId:window.r.instanceId,op:'queue',value:{member:job.member,job:job.id,text:'WAITING'}})).ok;
      }));
    }
    switchTo('B');
    if (!['unrelated','warm'].includes(mode)) stamp();
    if (mode==='pending') {
      await p.waitForTimeout(1400);assert.equal(await wire.count(),0);await close();
    }
    if (mode==='queue') {
      writeFileSync(join(root,'finish-in-flight'),'1');
      await p.waitForFunction(()=>!!window.r.rows.find(r=>r.job?.followUp?.draft));
      assert.equal(await p.evaluate(()=>window.r.rows.find(r=>r.job?.followUp?.draft).job.followUp.text),'WAITING');
    } else {
      await submit(mode==='warm'?'@小屿 HELD':'HELD');
      await p.waitForFunction(()=>window.r.rows.some(r=>r.text.includes('已完成 HELD')) || (!window.r.dock.busy && document.querySelector('#question').value.endsWith('HELD') && document.querySelector('#ask').disabled));
    }
    await shot('held');
    t.diagnostic(JSON.stringify({seen:log('seen'),held:(await field.inputValue()).endsWith('HELD'),mode}));
    assert.equal(log('seen').some(([op,id])=>id==='B'&&op!=='model/list'),false);
    assert.equal(log('turn').length,['resume','queue','warm'].includes(mode)?1:0);
    assert.equal(log('model/list').length,mode==='pending'?3:2);
    if(mode!=='queue')assert.equal(await field.inputValue(),mode==='warm'?'@小屿 HELD':'HELD');
    if(mode==='warm'){
      assert.equal(log('thread/start').length,1);assert.equal(log('thread/resume').length,0);
      assert.equal(log('turn')[0].sandbox,'readOnly');
      assert.equal(log('turn')[0].network,false);
    }
    assert.ok(log('local').every(v=>v===false));
    if(mode!=='pending')assert.equal(log('account').length,originalLookups);
    await open();
    await menu.locator('[title="base"]:enabled').waitFor();
    assert.equal(await wire.count(),0);
    if(mode==='first'){
      await menu.locator('[title="base"]').click();await btn('应用').click();
      await menu.waitFor({state:'hidden'});await gate.waitFor({state:'hidden'});
      assert.equal(log('turn').length,0);await field.press('Enter');await done(1);
      assert.deepEqual(log('seen').slice(-2),[['thread/start','B'],['turn/start','B']]);
      assert.equal(log('turn')[0].model,'base');
    }
    assert.ok(log('account').every(v=>v===false));
    await quitApp(app);await leakCheck(ctx);
  });
}
