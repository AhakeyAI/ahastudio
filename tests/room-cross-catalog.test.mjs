import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { CodexRoomAuth, codexLoginStamp } from '../dist-electron/orchestration/codex-room-auth.js';
import { CodexAppServerPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js';
import { RoomCatalog, catalogRestrictions, inCatalogDirectory } from '../dist-electron/artifact-host/room-catalog.js';
import { resolveRoomModel } from '../dist-electron/artifact-host/room-models.js';
import { roomModelConfig } from '../dist-electron/artifacts/room-config.js';

const cwd = process.cwd();
const project = async () => cwd;
const boot = async () => '';
const row = (model, level = 'high') => ({ model, id:'alias', isDefault:true, efforts: [{value:level}] });
const origin = { programId:'installed-v1', contextId:'slot-A', revision:1, launch:{file:'unused',args:[]}, env:{} };

test('ten sources, denied listings and forced refresh never fork an unsupported program',async () => {
  let n = 0;
  const query = async () => { n++; return {models:[row('unexpected')]}; };
  const c = new RoomCatalog(id => ({...origin,restriction:catalogRestrictions[id]}),query,Date.now,query);
  for (const id of ['antigravity','kimi','qoder','qwen','gemini','grok']) {
    for (const scope of [boot, project]) for (const refresh of [false,true]) {
      const view = await c.read(id,scope,refresh,false,true);
      assert.equal(view.available,false);
      assert.match(view.notice,/未验证|尚未/);
      assert.deepEqual(view.models,[]);
      assert.equal(c.identity(id,await scope()),undefined);
      assert.ok(c.selectionIssue(await scope(),id,'alias',null));
      assert.equal(roomModelConfig.safeParse({ mode:'custom',cliId:id,model:'alias' }).success,false);
    }
  }
  assert.equal(n,0);
  for (const preferred of ['antigravity','grok']) {
    const state = resolveRoomModel(undefined,false,{preferred,installed:['codex']});
    assert.equal(state.blockedSource,preferred);
    assert.equal(state.readOnly,true);
    assert.ok(state.error);
  }
});

test('cold discovery is non-blocking, scope-bound, deduplicated, and revoked before the next send', async () => {
  let now = 50, who = origin;
  const tasks = [];
  const c = new RoomCatalog(()=>who,(dir)=>new Promise(resolve=>tasks.push({dir,resolve})),()=>now);
  const open = scope => c.read('codex',scope,false,false,true);
  const wait = scope => c.read('codex',scope,false,true);
  await c.read('codex',boot); await c.read('codex',project);
  assert.equal(tasks.length,0);
  assert.ok((await open(boot)).pending);
  assert.ok((await open(boot)).pending);
  const ready = wait(boot);
  assert.equal(tasks.length,1);
  tasks[0].resolve({models:[row('wire')]});
  assert.equal((await ready).models[0].model,'wire');
  assert.equal(c.selectionIssue('','codex','wire','high'),undefined);
  assert.ok(c.selectionIssue(cwd,'codex','wire','high'));
  await open(project); await open(project);
  assert.deepEqual(tasks.map(item=>item.dir),['',cwd]);
  tasks[1].resolve({models:[row('wire')]});
  await wait(project);
  await open(project);
  assert.equal(tasks.length,2);
  assert.ok(c.selectionIssue(cwd,'codex','alias','high'));
  assert.ok(c.selectionIssue(cwd,'codex','wire','low'));
  assert.equal(c.selectionIssue(cwd,'codex','wire','high'),undefined);
  now+=600000;
  assert.ok(c.selectionIssue(cwd,'codex','wire','high'));
  assert.equal((await open(project)).stale,true);
  const stale = wait(project);
  who = {...origin,contextId:'slot-B'};
  tasks[2].resolve({models:[row('stale')]});
  assert.deepEqual((await stale).models,[]);
  assert.ok(c.selectionIssue(cwd,'codex','stale',null));
});

test('a matching live capability can confirm an explicit id and level, never another scope or default alias', () => {
  let who = origin;
  const c = new RoomCatalog(()=>who,()=>{throw Error('no queries');});
  for (const id of ['claude','opencode','pi']) {
    assert.equal(c.selectionIssue(cwd,id,null,null),undefined);
    assert.ok(c.selectionIssue(cwd,id,null,'high'));
    assert.ok(c.selectionIssue(cwd,id,'local/x',null));
    const key = c.identity(id,cwd);
    c.observe(id,cwd,key,[row('local/x')]);
    assert.equal(c.selectionIssue(cwd,id,'local/x','high'),undefined);
    assert.ok(c.selectionIssue(cwd,id,'alias','high'));
    assert.ok(c.selectionIssue(cwd,id,'local/x','unknown'));
    assert.ok(c.selectionIssue('',id,'local/x','high'));
    who = {...who,revision:who.revision+1};
    c.observe(id,cwd,key,[row('local/x')]);
    assert.ok(c.selectionIssue(cwd,id,'local/x','high'));
  }
});

test('pre-project queries use a private disposable empty cwd including failure cleanup', async () => {
  for (const fail of [false,true]) {
    let path;
    const call = inCatalogDirectory('',async dir=>{
      path=dir;
      assert.notEqual(dir,cwd);assert.ok(existsSync(dir));
      if (fail) throw Error('test rejection');
      return true;
    });
    if (fail) await assert.rejects(call,/test rejection/);
    else assert.ok(await call);
    assert.ok(path && !existsSync(path));
  }
});

test('an unsupported explicit preference never turns into an engine default', () => {
  for (const coordinator of [{cliId:'opencode',model:null,effort:'high'}, {cliId:'pi',model:'unqualified',effort:null}]) {
    const shown = resolveRoomModel(undefined,false,{coordinator,installed:['codex',coordinator.cliId]});
    assert.deepEqual([shown.provider,shown.model,shown.effort],[coordinator.cliId,coordinator.model,coordinator.effort]);
    assert.match(shown.error,/思考档位/);
    const changed = resolveRoomModel({mode:'custom',cliId:coordinator.cliId},false,{coordinator,installed:[coordinator.cliId]});
    assert.equal(changed.error,null);
  }
});

test('Codex rejects mismatched thread identity before input and fails a completed turn with conflicting receipts', {timeout:18000}, async t => {
  const root = mkdtempSync(join(tmpdir(),'room-catalog-receipt-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  // Instrument the disposable peer only. No real CLI, config or agent is launched.
  const source = readFileSync(new URL('./e2e-ui/support/room-config-cli.mjs',import.meta.url),'utf8');
  const opts = {cwd:root,model:'chosen',effort:'high',policy:'read-only',roomPolicy:'read-only',network:false};
  for (const [phase,model,effort] of [['open','other','high'],['turn','other','high'],['turn','chosen','low'],['turn','chosen','high']]) {
    const entry = join(root,[phase,model,effort].join('-')+'.mjs');
    writeFileSync(entry,source
      .replace('reply({ thread: { id: threadId }', 'reply({ model:"' + (phase==='open' ? model : 'chosen') + '", thread: { id: threadId }')
      .replace('error: null, items: []','model:"' + model + '", reasoningEffort:"' + effort + '",error:null,items:[]'));
    const child = spawn(process.execPath,[entry,'codex'],{cwd:root,stdio:'pipe'});
    let done;
    const result = new Promise(resolve=>{done=resolve;});
    const pilot = new CodexAppServerPilot(child,{
      onTurnStarted(){},onTurnCompleted(key,reply){done(reply);},
      onRequest:async()=>({decision:'decline'}),onExit(){},
    }, 2500, [], null);
    try {
      if (phase==='open') {
        await assert.rejects(pilot.open(opts),/模型与选择不一致/);
        assert.doesNotMatch(readFileSync(join(root,'events'),'utf8'),/"event":"turn"/);
      } else {
        await pilot.open(opts);
        const withheld = await pilot.startTurn({turnKey:'revoked',prompt:'local',dispatchAllowed:()=>false});
        assert.equal(withheld.status,'not_accepted');
        assert.equal((await pilot.startTurn({turnKey:'match',prompt:'local'})).status,'accepted');
        const {stopReason,error} = await result;
        if (model!=='chosen' || effort!=='high') {
          assert.equal(stopReason,'failed');
          assert.match(error,/回执/);
        } else assert.equal(stopReason,'completed');
      }
    } finally {await pilot.close();}
  }
  assert.equal(readFileSync(join(root,'events'),'utf8').match(/"event":"turn"/g)?.length,3);
});

test('Codex room confirmation binds the effective home, managed settings and active login without a dispatch lookup', async t => {
  const root = mkdtempSync(join(tmpdir(),'room-auth-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file = join(root,'auth.json');
  writeFileSync(file,'{}');
  const overlay = {CODEX_HOME:root};
  const source = () => codexLoginStamp(overlay,{CODEX_HOME:'invalid'});
  assert.equal(codexLoginStamp({...overlay,OPENAI_BASE_URL:'synthetic'},{}),undefined);
  const methods = [];
  let owner = 'local', workspace = 'first', login = 'managed';
  let store, requirements = null, endpoint = 'https://chatgpt.com';
  const query = async (method,params) => {
    methods.push(method);
    if (method==='config/read') return {config:{...officialConfig,cli_auth_credentials_store:store,model_provider:'openai'}};
    if (method==='configRequirements/read') return {requirements};
    if (method==='accountSession/list') {
      assert.deepEqual(params,{refreshWorkspaceMetadata:false});
      return {activeSessionId:login,sessions:[{sessionId:login,userId:owner,isActive:true,selectedWorkspaceAccountId:workspace}]};
    }
    assert.equal(method,'account/read');assert.deepEqual(params,{refreshToken:false});
    return {account:{type:'chatgpt'},requiresOpenaiAuth:true,userId:owner,
      workspaceRouting:{chatgptAccountId:workspace,backendOrigin:endpoint}};
  };
  let revision = 0, version = '0.180.0-alpha.5.1';
  const auth = new CodexRoomAuth(()=>{});
  const view = () => auth.context(String(revision),source(),version);
  const current = () => view().id;
  const check = (phase='listed', home=source().home, reader=query) => auth.confirm(current(),root,current,reader,home,phase);
  await check();
  const a = current();
  methods.length=0;
  await check('dispatch');await check('dispatch');
  assert.equal(current(),a);
  assert.deepEqual(methods,['config/read','configRequirements/read','accountSession/list',
    'config/read','configRequirements/read','accountSession/list']);
  for (const change of [()=>{owner='different';},()=>{workspace='other';},()=>{login='another';}]) {
    const prior = current();change();
    await assert.rejects(check('dispatch'),/授权环境发生变化/);
    assert.notEqual(current(),prior);
    assert.match(view().dispatchIssue,/打开模型选择器/);
    await check('directory');
    await assert.rejects(check('dispatch'),/授权环境发生变化/);
    await check();await check('dispatch');
  }
  revision++;
  await assert.rejects(check('listed',join(root,'different')),/无法核实/);
  for(const value of ['keyring','auto','ephemeral']) {
    revision++;store=value;await assert.rejects(check(),/无法核实/);
  }
  store='file';requirements={allowedLoginMethods:[]};revision++;
  await assert.rejects(check(),/无法核实/);
  requirements={allowedLoginMethods:['chatgpt']};revision++;await check();
  const ownerKey=auth.historyOwner(current());
  assert.ok(ownerKey);
  revision++;await check();assert.equal(auth.historyOwner(current()),ownerKey);
  revision++;await assert.rejects(check('listed',source().home,async(name,p)=>{
    const result=await query(name,p);
    if(name==='accountSession/list') result.sessions.push({...result.sessions[0],isActive:false});
    return result;
  }),/无法核实/);
  assert.equal(auth.historyOwner(current()),undefined);
  store='file';requirements={cliAuthCredentialsStore:'keyring'};revision++;
  await assert.rejects(check(),/无法核实/);
  requirements=null;endpoint='https://not-the-provider.invalid';revision++;
  await assert.rejects(check(),/无法核实/);
  endpoint='https://chatgpt.com';revision++;version='untested';store=undefined;
  await assert.rejects(check(),/无法核实/);
  store='file';revision++;
  await check();
  const old=current();
  await assert.rejects(check('dispatch',source().home,async (name,p)=>{
    if(name==='accountSession/list')writeFileSync(file,'{ }');
    return query(name,p);
  }),/授权环境发生变化/);
  assert.notEqual(current(),old);
  await assert.rejects(check('dispatch'),/授权环境发生变化/);
  await check();await check('dispatch');
  assert.doesNotMatch(JSON.stringify(view()),/different|another|other|auth\.json/);
});

test('room events before/after ack bind thread, turn, item and approval to one confirmed receipt', {timeout:15000}, async t=>{
  const root = mkdtempSync(join(tmpdir(),'room-early-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const source = readFileSync(new URL('./e2e-ui/support/room-config-cli.mjs',import.meta.url),'utf8');
  const entry=join(root,'peer.mjs');
  writeFileSync(entry,source.replace('    reply({ turn });',`
    const stray=()=>{
      const item={type:'agentMessage',id:'lost',text:'FOREIGN'};
      notify('item/completed',{turnId:'old',item});
      notify('item/completed',{threadId:'elsewhere',item});
      notify('item/completed',{turnId:undefined,item});
      notify('item/agentMessage/delta',{threadId:undefined,itemId:'lost',delta:item.text});
      notify('item/agentMessage/delta',{turnId:'old',itemId:'lost',delta:item.text});
      notify('item/agentMessage/delta',{delta:item.text});
      notify('item/completed',{item:{...item,id:undefined}});
      notify('item/completed',{item:{...item,turnId:'old'}});
      notify('turn/completed',{turnId:'old',turn:{id:'old',status:'completed',items:[item]}});
      notify('turn/completed',{turn:{status:'completed',items:[item]}});
    };
    const ask=(id,owner)=>send({id,method:'item/commandExecution/requestApproval',params:{threadId,turnId:owner,command:id}});
    stray();ask('wrong-early','old');
    if(request==='present'){
      notify('item/agentMessage/delta',{itemId:'early',delta:'CURRENT'});
      notify('item/completed',{item:{id:'early',type:'agentMessage',text:'CURRENT'}});
      ask('real-early',turnId);
    }
    await new Promise(resolve=>setTimeout(resolve,30));
    reply({turn});
    notify('turn/started',{turn});
    await new Promise(resolve=>setTimeout(resolve,15));
    stray();ask('wrong-late','old');
    if(request==='present')ask('real-late',turnId);
    const items=[{type:'agentMessage',id:'old-item',turnId:'old',text:'FOREIGN'},
      {type:'agentMessage',id:'other-item',threadId:'other',text:'FOREIGN'}];
    if(request==='included')items.push({type:'agentMessage',id:'included-item',text:'INCLUDED'});
    const done = {turn:{id:turnId,status:'completed',items}};
    notify('turn/completed',done); notify('turn/completed',done); continue;
  `));
  const child=spawn(process.execPath,[entry,'codex'],{cwd:root,stdio:'pipe'});
  const timeline=[], replies=[], approvals=[], starts=[];
  let resolve;
  const pilot=new CodexAppServerPilot(child,{
    onTurnStarted(key){starts.push(key);},onTurnCompleted(key,reply){replies.push([key,reply.finalText]);resolve();},
    onRequest:async(key,request)=>{approvals.push([key,request.command]);return {decision:'decline'};},
    onTimeline(key,event){timeline.push([key,event]);},onExit(){},
  },2500,[],null);
  try{
    await pilot.open({cwd:root,model:'chosen',effort:'high',policy:'workspace-write',roomPolicy:'workspace-write',network:true});
    for(const key of ['present','absent','included']){
      const wait=new Promise(r=>{resolve=r;});
      assert.equal((await pilot.startTurn({turnKey:key,prompt:key})).status,'accepted');
      await wait;
      const captured=JSON.stringify([pilot.read(key),timeline.filter(([id])=>id===key)]);
      assert.doesNotMatch(captured,/FOREIGN/);
      if(key==='present') {
        assert.match(JSON.stringify(pilot.read(key)),/CURRENT/);
        assert.match(JSON.stringify(timeline),/CURRENT/);
      } else assert.doesNotMatch(captured,/CURRENT/);
      if(key==='included')assert.match(JSON.stringify(timeline),/INCLUDED/);
    }
    assert.deepEqual(starts,['present','absent','included']);
    assert.deepEqual(replies,[['present','CURRENT'],['absent',''],['included','INCLUDED']]);
    assert.deepEqual(approvals,[['present','real-early'],['present','real-late']]);
  }finally{await pilot.close();}
});

test('Codex room checks the recipient at maintenance and commits only confirmed answer items', {timeout:15000}, async t=>{
  const root=mkdtempSync(join(tmpdir(),'room-final-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const peer=join(root,'peer.mjs');
  const fixture=readFileSync(new URL('./e2e-ui/support/room-config-cli.mjs',import.meta.url),'utf8');
  writeFileSync(peer,fixture.replace("threadId + '-turn-' + Date.now()", "threadId + '-turn-' + data.id").replace("if (method === 'initialize') reply({ userAgent:",`
    if (method === 'configRequirements/read' && Object.hasOwn(data,'params')) throw Error('unexpected params');
    if (method === 'thread/compact/start') {
      log('compact',Object.keys(params));
      reply({});
      notify('turn/completed',{turn:{id:turnId,status:'completed',items:[]}});
      turnId='maintenance';
      notify('turn/started',{turn:{id:turnId}});
      notify('turn/completed',{turn:{id:turnId,status:'completed',items:[]}});
      continue;
    }
    if (method === 'initialize') reply({ userAgent:`).replace('    reply({ turn });',`
      reply({ turn });notify('turn/started',{turn});
      const item={id:'part',type:'agentMessage',phase:request==='progress'?'commentary':'final_answer'};
      const delta=text=>notify('item/agentMessage/delta',{itemId:item.id,delta:text});
      const items=[];
      if(request!=='absent')delta('DRAFT');
      if(!['absent','incomplete'].includes(request)) {
        const text={blank:'   ',clear:'',progress:'PROGRESS',valid:'FINAL',nested:'PREVIOUS',override:''}[request];
        notify('item/completed',{item:{...item,text}});
        await new Promise(r=>setTimeout(r,35));
        delta('LATE');
        if(request==='nested'||request==='override')items.push({...item,text:request==='nested'?'':'SUMMARY'});
        if(request==='different')items.push({...item,id:'replacement',text:'SUMMARY'});
        const seal=value=>notify('item/completed',{item:{...item,text:value}});
        if(request==='replay'){seal('');seal('DRAFT');}
        if(request==='conflict'){seal('first');seal('different');}
        if(request==='same'){seal('FINAL');seal('FINAL');}
        if(request==='clear-first'){seal('');seal('after');}
        if(request==='omitted-second'){seal('FINAL');seal(undefined);}
      }
      const done={turn:{id:turnId,status:'completed',items}};
      notify('turn/completed',done);notify('turn/completed',done);continue;
    `));
  const child=spawn(process.execPath,[peer,'codex'],{cwd:root,stdio:'pipe'});
  const events=[],results=[];
  let resolve, checks=0, authorized=true, eligible=true, invalidate=false;
  const pilot=new CodexAppServerPilot(child,{
    onTurnStarted(){},onExit(){},onTimeline(key,event){events.push({key,event});},
    onTurnCompleted(key,result){results.push(key);resolve(result);},
  },2500,[],null);
  const wait=()=>new Promise((done,reject)=>{
    const timer=setTimeout(()=>reject(Error('missing turn completion')),2000);
    resolve=result=>{clearTimeout(timer);done(result);};
  });
  const log=()=>readFileSync(join(root,'events'),'utf8').trim().split('\n').map(JSON.parse);
  try {
    await pilot.open({cwd:root,model:'chosen',effort:'high',policy:'read-only',roomPolicy:'read-only',network:false,
      roomAccountCheck:async query=>{
        checks++;
        await query('configRequirements/read',{});
        await query('accountSession/list',{refreshWorkspaceMetadata:false});
        if(!authorized)throw Error('changed');
        if(invalidate)eligible=false;
      }});
    const send=key=>pilot.startTurn({turnKey:key,prompt:key,dispatchAllowed:()=>eligible});
    invalidate=true;
    assert.equal((await send('invalidated')).status,'not_accepted');
    assert.equal(log().some(e=>e.event==='turn'),false);
    invalidate=false;eligible=true;
    const cases={valid:'FINAL',absent:'',blank:'',progress:'',incomplete:'',clear:'',omitted:'DRAFT',nested:'',override:'',different:'SUMMARY',replay:'',conflict:'',same:'FINAL','clear-first':'','omitted-second':'FINAL'};
    for(const [key,text] of Object.entries(cases)){
      const result=wait();
      assert.equal((await send(key)).status,'accepted');
      const answer=await result;
      assert.deepEqual([answer.stopReason,answer.finalText],[text?'completed':'failed',text],key);
      const changes=events.filter(e=>e.key===key).map(e=>e.event);
      assert.doesNotMatch(JSON.stringify(changes),/LATE/);
      const last=changes.filter(e=>e.type==='item'&&e.item.kind==='message').at(-1)?.item;
      if(key!=='absent')assert.deepEqual([last.status,last.text],[text?'completed':'failed',text],key);
    }
    authorized=false;
    const before=checks;
    assert.equal((await pilot.compactThread('denied')).status,'not_accepted');
    assert.equal(checks,before+1);
    authorized=true;
    assert.equal((await pilot.compactThread('orphan',()=>false)).status,'not_accepted');
    assert.equal(log().some(e=>e.event==='compact'),false);
    const result=wait();
    assert.equal((await pilot.compactThread('compact')).status,'accepted');
    const maintenance=await result;
    assert.deepEqual([maintenance.turnId,maintenance.stopReason,maintenance.finalText],['maintenance','completed','']);
    assert.deepEqual(log().filter(e=>e.event==='compact').map(e=>e.detail),[['threadId']]);
    assert.deepEqual(results,[...Object.keys(cases),'compact']);
  } finally {await pilot.close();}
});


test('Codex room reserves every confirmed turn across warm calls and a resumed driver', {timeout:15000}, async t=>{
  const root=mkdtempSync(join(tmpdir(),'room-sealed-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const peer=join(root,'peer.mjs');
  const source=readFileSync(new URL('./e2e-ui/support/room-config-cli.mjs',import.meta.url),'utf8');
  writeFileSync(peer,source.replace('    reply({ turn });', `
    turn.id=turnId=request.split('/')[0];
    const root={type:'agentMessage',id:'answer',phase:'final_answer',text:'answer-'+turnId};
    const replyNow=()=>{notify('item/completed',{item:root});notify('turn/completed',{turn:{id:turnId,status:'completed',items:[]}})};
    if(request.endsWith('/early'))replyNow();
    reply({turn});notify('turn/started',{turn});
    if(!request.endsWith('/early'))replyNow();continue;
  `));
  const calls=[],items=[];
  const open=async (roomTurnKeys,resumeSessionId)=>{
    const pilot=new CodexAppServerPilot(spawn(process.execPath,[peer,'codex'],{cwd:root,stdio:'pipe'}),{
      onTurnStarted(){},onTurnCompleted(k,r){calls.push([k,r.finalText]);},
      onTimeline(k,e){items.push([k,e]);},onRequest:async()=>({decision:'decline'}),onExit(){},
    },2500,[],null);
    t.after(()=>pilot.close());
    const id=await pilot.open({cwd:root,policy:'read-only',model:'chosen',roomPolicy:'read-only',roomTurnKeys,resumeSessionId});
    return {pilot,id};
  };
  const keys=[];
  const {pilot,id}=await open(keys);
  for (const [i,prompt] of ['T1/early','T2','T3'].entries()){
    assert.equal((await pilot.startTurn({turnKey:prompt,prompt})).status,'accepted');
    for(let n=0;n<200&&calls.length<=i;n++)await new Promise(resolve=>setTimeout(resolve,5));
    assert.deepEqual(calls[i],[prompt,'answer-T'+(i+1)]);
  }
  assert.equal(keys.length,3);
  assert.ok(keys.every(k=>/^[0-9a-f]{64}$/.test(k)));
  const replay=async (driver,k)=>{
    const delivery=await driver.startTurn({turnKey:k,prompt:'T1/early'});
    assert.equal(delivery.status,'unknown_acceptance');
    assert.match(delivery.reason,/已写出/);
    assert.equal(items.some(([key])=>key===k),false);
    assert.equal(calls.length,3);
    await driver.close();
  };
  await replay(pilot,'warm');
  await replay((await open([...keys],id)).pilot,'resume');
});

const backend='https://chatgpt.com/backend-api';
const officialConfig={
  cli_auth_credentials_store:'file',model_provider:null,profile:null,openai_base_url:null,
  chatgpt_base_url:backend+'/',model_providers:{},
};

test('Mac Codex effective config and managed endpoint must both be official, including later builds',async t=>{
  const root=mkdtempSync(join(tmpdir(),'room-mac-config-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  writeFileSync(join(root,'auth.json'),'{}');
  const file=codexLoginStamp({CODEX_HOME:root},{});
  const verify=async(config={},requirements=null,version='0.180.0-alpha.5.1',origin='https://chatgpt.com',response={requirements})=>{
    const auth=new CodexRoomAuth(()=>{});
    const current=()=>auth.context('test',file,version).id;
    const id=current();
    const calls=[];
    const query=async method=>{
      calls.push(method);
      if(method==='config/read')return {config:{...officialConfig,...config}};
      if(method==='configRequirements/read')return response;
      if(method==='accountSession/list')return {activeSessionId:'s',sessions:[
        {sessionId:'s',isActive:true,userId:'test',selectedWorkspaceAccountId:'w'}]};
      if(method==='account/read')return {requiresOpenaiAuth:true,account:{type:'chatgpt'},userId:'test',
        workspaceRouting:{chatgptAccountId:'w',backendOrigin:origin}};
      throw Error('unexpected request');
    };
    for(const phase of ['directory','listed','dispatch'])await auth.confirm(id,root,current,query,file.home,phase);
    const local=['config/read','configRequirements/read','accountSession/list'];
    assert.deepEqual(calls,[...local,'account/read',...local,'account/read',...local]);
    assert.ok(auth.historyOwner(id));
  };
  await verify();
  await verify({},null,undefined,undefined,null);
  await assert.rejects(verify({},null,undefined,undefined,{}),/无法核实/);
  for(const url of [undefined,null,'',backend,backend+'/']){
    await verify({chatgpt_base_url:url});
    await verify({}, {chatgptBaseUrl:url});
  }
  for(const url of [false,0,{},[],backend+'//',backend+'?x',backend+'#suffix',backend+' ',backend+'/other',
      'http://chatgpt.com/backend-api','https://chatgpt.com.other.invalid/backend-api','https://chatgpt.com@other.invalid/backend-api']){
    await assert.rejects(verify({chatgpt_base_url:url}),/无法核实/);
    await assert.rejects(verify({}, {chatgptBaseUrl:url}),/无法核实/);
  }
  for(const version of ['0.180.0-alpha.5.2','0.181.0']){
    await verify({},null,version);
    await verify({chatgpt_base_url:backend},null,version);
    await verify({chatgpt_base_url:null},{chatgptBaseUrl:backend},version);
    await assert.rejects(verify({chatgpt_base_url:null},null,version),/无法核实/);
    for(const field of ['model_provider','profile','model_providers','openai_base_url'])
      await assert.rejects(verify({[field]:undefined},null,version),/无法核实/);
    await assert.rejects(verify({cli_auth_credentials_store:null},null,version),/无法核实/);
    await assert.rejects(verify({},null,version,'https://else.invalid'),/无法核实/);
  }
  for(const config of [{model_provider:'other'},{profile:'other'},{cli_auth_credentials_store:'keyring'},
    {openai_base_url:backend},{model_providers:{openai:{}}}])await assert.rejects(verify(config),/无法核实/);
  for(const required of [{modelProviders:{openai:{}}},{allowedModelProviders:[]},{modelProvider:'other'},
    {allowedLoginMethods:[]},{cliAuthCredentialsStore:'auto'}])await assert.rejects(verify({},required),/无法核实/);
  await verify({chatgpt_base_url:null,model_provider:'openai'},null,'unknown');
  t.diagnostic('0.180.0-alpha.5.1 + synthetic .5.2 / 0.181.0, both endpoints, provider, storage and routing verified');
});
