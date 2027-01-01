// Synthetic protocol peers. No live programs, networks, accounts or tools.
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createInterface} from 'node:readline';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
import test from 'node:test';
import {AcpSessionDriver} from '../dist-electron/agent-drivers/acp/acp-session-driver.js';
import {ACP_LAUNCH_SPECS} from '../dist-electron/agent-drivers/acp/acp-dialects.js';
import {ClaudeSessionDriver} from '../dist-electron/agent-drivers/claude/claude-session-driver.js';
import {PiSessionDriver} from '../dist-electron/agent-drivers/pi/pi-session-driver.js';
import {parsePiListModelsOutput} from '../dist-electron/agent-drivers/pi/pi-models.js';
import {parseClaudeModels} from '../dist-electron/agent-drivers/claude/claude-protocol.js';
import {RoomHost} from '../dist-electron/artifact-host/room-host.js';
import {RoomCatalog} from '../dist-electron/artifact-host/room-catalog.js';
import {AgentSessionManager} from '../dist-electron/orchestration/agent-session-manager.js';
import {resolveRoomModel,roomPreference} from '../dist-electron/artifact-host/room-models.js';

const options={cwd:tmpdir(),policy:'read-only',roomPolicy:'read-only',model:'local/pick',effort:null};
function pair(t,handle){
  const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),exitCode:null,signalCode:null});
  const send=data=>child.stdout.write(JSON.stringify(data)+'\n');
  const finish=()=>{if(child.exitCode===null){child.exitCode=0;child.stdout.end();setImmediate(()=>child.emit('close',0));}return true;};
  child.kill=finish;child.stdin.on('finish',finish);t.after(finish);
  createInterface({input:child.stdin}).on('line',line=>handle(JSON.parse(line),send));
  let complete;
  const done=new Promise(resolve=>{complete=resolve;});
  const notices=[];
  const completions=[];
  const events={onRequest:async()=>({decision:'decline'}),onExit(){},onTurnStarted(){},onTimeline(_,value){if(value.type==='notice') notices.push(value.text);},onTurnCompleted(_,res){completions.push(res);complete(res);}};
  return {child,events,done,send,notices,completions};
}
test('unresolved default is not a Claude model or an effort authority',()=>{
  const alias={value:'default',supportsEffort:true,supportedEffortLevels:['low']};
  assert.deepEqual(parseClaudeModels([alias]),[]);
  assert.deepEqual(parseClaudeModels([alias,{value:'a'}]).map(m=>m.id),['a']);
  assert.equal(parseClaudeModels([{...alias,resolvedModel:'a'}])[0].model,'a');
});
test('Pi table ends at guidance, even when a later line has six columns',()=>{
  const header='provider model context max-out thinking images\n';
  const good='local pick 10k 2k yes no\n';
  for(const tail of ['Please refresh your login before using this client','x z 10k 2k yes maybe','x z 1b 3 no yes','x z 10 0 yes yes','p m 10 20 yes no extra','p m 2.34K 8 yes no','p m 1.2 8 yes no','']){
    assert.deepEqual(parsePiListModelsOutput(header+good+tail+'\nother model 100 20 yes no').map(r=>r.id),['local/pick']);
  }
  assert.equal(parsePiListModelsOutput(header+'x vendor/id:alpha 1M 1.5k no no')[0].id,'x/vendor/id:alpha');
});
test('explicitly disabled engine default never falls through to another installed source',()=>{
  for(const id of ['pi','opencode','claude']){
    const env={installed:['codex'],disabled:[id],preferred:id};
    const m=resolveRoomModel(undefined,false,env);
    assert.equal(m.provider,id);assert.match(m.error,/停用/);
  }
  assert.equal(resolveRoomModel(undefined,false,{installed:['claude']}).provider,'claude');
  assert.equal(resolveRoomModel(undefined,false,{installed:['claude'],preferred:'pi'}).provider,'claude');
});
test('confirmed source survives removal with null model/effort, retained fallback and restart',()=>{
  for(const cliId of ['pi','codex','claude','opencode']){
    const installed=[cliId==='codex'?'claude':'codex'];
    const coordinator={cliId,model:null,effort:null,mode:'fixed'};
    for(const origin of [{coordinator},{preferred:cliId,coordinator},{preferred:cliId,preferredExplicit:true}]){
      const env={installed,...origin};
      const fallback={preference:roomPreference(env),provider:installed[0]};
      for(const previous of [undefined,fallback]){
        const m=resolveRoomModel(undefined,false,env,previous);
        assert.equal(m.provider,cliId);assert.equal(m.model,null);assert.equal(m.effort,null);
        assert.match(m.error,/未安装/);
        assert.equal(resolveRoomModel(undefined,false,{...env,installed:[...installed,cliId]},previous).error,null);
        const chosen={mode:'custom',cliId:installed[0],model:null,effort:null};
        assert.equal(resolveRoomModel(chosen,false,env,previous).provider,installed[0]);
      }
    }
    assert.equal(resolveRoomModel(undefined,false,{installed}).provider,installed[0]);
  }
});
for(const legacy of [false,true])for(const variant of ['normal','build','base','missing','resume','late','default','default-build','mixed','drift','resume-other','resume-build','late-model']){
  test('OpenCode '+(legacy?'legacy ':'option ')+variant,{timeout:5000},async t=>{
    let mode='build',model='local/base',count=0,denied=0;
    const opts=()=>['model','mode'].map(id=>({id,category:id,type:'select',currentValue:id==='mode'?mode:model,
      options:(id==='mode'?['build','plan']:['local/base','local/pick']).map(value=>({name:value,value}))}));
    const session=()=>legacy?{sessionId:'s',models:{currentModelId:model,availableModels:['local/base','local/pick'].map(modelId=>({modelId}))},
      modes:{currentModeId:mode,availableModes:[{id:'build'},{id:'plan'}]}}:{sessionId:'s',configOptions:opts()};
    const {child,send,events,done}=pair(t,({id,method,params,result},out)=>{
      const reply=result=>out({jsonrpc:'2.0',id,result});
      if(method==='initialize')return reply({protocolVersion:1,agentCapabilities:{loadSession:true},authMethods:[]});
      if(method==='session/load'||method==='session/new')return reply({...session(),...(variant==='resume-other'?{sessionId:'other'}:{})});
      if(method==='session/prompt'){
        count++;
        out({jsonrpc:'2.0',method:'session/request_permission',id:'tool',params:{sessionId:'s',toolCall:{toolCallId:'t',kind:'execute'},options:[{optionId:'no',kind:'reject_once'},{optionId:'ok',kind:'allow_once'}]}});
        if(variant==='drift')out({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'current_mode_update',currentModeId:'build'}}});
        setTimeout(()=>reply({stopReason:'end_turn'}),20);return;
      }
      if(id==='tool'){if(result?.outcome?.optionId==='no')denied++;return;}
      if(method==='session/set_model'||params?.configId==='model')model=variant==='base'?'local/base':'local/pick';
      if(method==='session/set_mode'||params?.configId==='mode')mode=variant.endsWith('build')?'build':'plan';
      reply(variant==='missing'?{}:variant==='mixed'?{...session(),currentModelId:'local/base'}:session());
    });
    const d=new AcpSessionDriver(child,ACP_LAUNCH_SPECS.opencode,events,{acceptanceWindowMs:50});
    const ok=['normal','resume','default','drift'].includes(variant);
    const chosen=variant.startsWith('default')?null:'local/pick';
    let result;
    try{
      await d.open({...options,model:chosen,...(variant.startsWith('resume')?{resumeSessionId:'s'}:{})});
      if(variant==='late-model'){
        send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'current_model_update',currentModelId:'local/base'}}});
        await new Promise(r=>setImmediate(r));
      }
      if(variant==='late'){
        mode='build';
        send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'current_mode_update',currentModeId:'build'}}});
        await new Promise(r=>setImmediate(r));
      }
      result=await d.startTurn({turnKey:'1',prompt:'TEST',model:chosen});
    }catch(error){if(ok)throw error;}
    if(result?.status==='accepted')assert.equal((await done).stopReason,variant==='drift'?'failed':'completed');
    t.diagnostic(JSON.stringify({model,mode,count,denied}));
    assert.equal(count,Number(ok));
    if(ok){assert.equal(model,chosen??'local/base');assert.equal(mode,'plan');assert.equal(denied,1);}
  });
}
for(const variant of ['ok','different','missing','provider','low','no-levels','root','child','absent','foreign','session-changed','root-provider','restore','continuation']){
  test('Pi request and receipt '+variant,{timeout:5000},async t=>{
    let id='base',level='medium',count=0;
    const history=[];
    const model=()=>({id,provider:variant==='provider'&&id==='pick'?'other':'local',reasoning:true,...(variant==='no-levels'?{}:{thinkingLevelMap:{low:'low',medium:'medium'}})});
    const {child,events,done,notices,completions,send:emit}=pair(t,(msg,send)=>{
      const reply=data=>send({id:msg.id,type:'response',command:msg.type,success:true,data});
      if(msg.type==='get_state'){
        send({type:'extension_ui_request',id:'s',method:'setStatus',statusKey:'ready',statusText:JSON.stringify({ready:true,gate:true,tools:[]})});
        return reply({sessionFile:'unit',sessionId:'unit',messageCount:history.length,pendingMessageCount:0,isCompacting:false,isStreaming:false,model:id==='pick'&&variant==='missing'?undefined:model(),thinkingLevel:level});
      }
      if(msg.type==='get_messages')return reply({messages:history});
      if(msg.type==='get_available_models')return reply({models:[model(),{...model(),id:'pick'}]});
      if(msg.type==='set_model'){id=variant==='different'?'base':msg.modelId;return reply(model());}
      if(msg.type==='set_thinking_level'){level=variant==='low'?'medium':msg.level;return reply({});}
      if(msg.type==='prompt'){
        count++;reply({disposition:'started'});
        const answer={role:'assistant',responseId:'response-'+count,model:id,provider:'local',content:'SYNTHETIC',stopReason:'stop'};
        if(variant==='child')send({type:'message_end',message:{...answer,model:'base',parent_tool_use_id:'child'}});
        if(variant==='foreign')send({type:'message_end',sessionFile:'other',message:{...answer,model:'base'}});
        const root={...answer,provider:variant==='root-provider'?'other':answer.provider,model:variant==='root'?'base':variant==='absent'?'':id};
        history.push({role:'user'},root);
        send({type:'message_end',message:root});
        send({type:'agent_end'});return;
      }reply({});
    });
    const d=new PiSessionDriver(child,events,{policy:'read-only',executionScope:'direct',bridgeSentinel:'ready'});
    const valid=['ok','root','child','absent','foreign','root-provider','restore','continuation'].includes(variant);
    let delivery;
    try{await d.open({...options,effort:'low',resumeSessionId:variant==='session-changed'?'other':variant==='restore'?'unit':undefined}); delivery=await d.startTurn({turnKey:'1',model:options.model,effort:'low',prompt:'TEST'});}
    catch(e){if(valid)throw e;}
    const outcome=delivery?.status==='accepted'?await done:undefined;
    t.diagnostic(JSON.stringify({id,level,count,status:outcome?.stopReason}));
    assert.equal(count,Number(valid));
    if(valid)assert.equal(outcome?.stopReason,variant.startsWith('root')?'failed':'completed');
    if(variant==='absent')assert.match(notices.join(),/执行型号未验/);
    if(variant==='continuation'){
      emit({type:'message_end',message:{role:'assistant',model:'other'}});
      await new Promise(r=>setImmediate(r));
      assert.equal((await d.startTurn({turnKey:'2',model:options.model,effort:'low',prompt:'SECOND'})).status,'accepted');
      await new Promise(r=>setImmediate(r));
      assert.equal(count,2);assert.deepEqual(completions.map(c=>c.stopReason),['completed','completed']);
    }
  });
}
for(const variant of ['ok','root','child','foreign','absent','alias','setter','absent-setter','continuation','effort','wrong-effort']){
  test('Claude root model '+variant,{timeout:5000},async t=>{
    let count=0,level;
    const {child,events,done,notices,completions,send:emit}=pair(t,(msg,send)=>{
      if(msg.type==='control_request'){
        let response={};
        const req=msg.request;
        if(req.subtype==='initialize')response={current_permission_mode:'default',models:[{value:'local/base'},{value:'pick',resolvedModel:'local/pick',supportsEffort:true,supportedEffortLevels:['low','medium']}]};
        if(req.subtype==='get_settings')response={applied:{model:level?'local/pick':'local/base',effort:level}};
        if(req.subtype==='apply_flag_settings')level=variant==='wrong-effort'?'medium':'low';
        if(req.subtype==='set_model')response=variant==='absent-setter'?{}:{model:variant==='setter'?'local/base':req.model};
        if(req.subtype==='set_permission_mode')response={mode:req.mode};
        return send({type:'control_response',response:{subtype:'success',request_id:msg.request_id,response}});
      }
      if(msg.type!=='user')return;
      count++;
      const say=(model,more={})=>send({type:'assistant',session_id:'s',user_message_uuid:msg.uuid,message:{role:'assistant',model,id:'reply-'+count,content:[{type:'text',text:'SYNTHETIC'}]},...more});
      if(variant==='child')say('local/base',{parent_tool_use_id:'child'});
      if(variant==='foreign')say('local/base',{session_id:'other'});
      say(variant==='root'?'local/base':variant==='absent'?'':variant==='alias'?'pick':'local/pick');
      send({type:'result',session_id:'s',user_message_uuid:msg.uuid,subtype:'success',is_error:false,result:'SYNTHETIC'});
    });
    const d=new ClaudeSessionDriver(child,events,{sessionId:'s',policy:'read-only',executionScope:'direct'});
    const request={...options,...(variant.endsWith('effort')?{effort:'low'}:{})};
    if(['setter','absent-setter','wrong-effort'].includes(variant)){
      await assert.rejects(d.open(request),/未确认/);
      assert.equal(count,0);
      return;
    }
    await d.open(request);
    assert.equal((await d.startTurn({turnKey:'1',prompt:'TEST',model:options.model,effort:request.effort})).status,'accepted');
    const outcome=await done;
    t.diagnostic(JSON.stringify({count,status:outcome.stopReason}));
    assert.equal(count,1);
    assert.equal(outcome.stopReason,variant==='root'?'failed':'completed');
    if(variant==='absent')assert.match(notices.join(),/执行型号未验/);
    if(variant==='continuation'){
      emit({type:'assistant',session_id:'s',message:{role:'assistant',model:'other',content:[]}});
      await new Promise(r=>setImmediate(r));
      assert.equal((await d.startTurn({turnKey:'2',model:options.model,prompt:'SECOND'})).status,'accepted');
      await new Promise(r=>setImmediate(r));
      assert.equal(count,2);assert.deepEqual(completions.map(c=>c.stopReason),['completed','completed']);
    }
  });
}

for (const provider of ['claude','opencode','pi']) {
  test(provider+' disclosure, catalog and process boundaries are independent',async t=>{
    const cwd=tmpdir();
    let origin={programId:'fixture',contextId:'same',revision:1,authUnknown:false};
    const rows=parseClaudeModels([{value:'local/pick',supportsEffort:true,supportedEffortLevels:['low']}]);
    const catalog=new RoomCatalog(()=>origin,()=>assert.fail('lookup on send'));
    const key=catalog.identity(provider,cwd);
    const candidates=provider==='claude' ? [{...rows[0],model:'default'},...rows] : rows;
    catalog.observe(provider,cwd,key,candidates);
    assert.deepEqual(catalog.validationModels(cwd,provider).map(row=>row.model),['local/pick']);
    assert.equal(catalog.selectionIssue(cwd,provider,'local/pick','low'),undefined);
    if(provider==='claude') assert.ok(catalog.selectionIssue(cwd,provider,'default',null));
    let starts=0;
    const manager=new AgentSessionManager({launch:()=>{starts++;throw Error('unexpected start');}});
    t.after(()=>manager.dispose());
    for(const revision of [1,2]) {
      origin={...origin,revision};
      if(revision===2)assert.deepEqual(catalog.validationModels(cwd,provider),[]);
      for(const [model,effort] of [[null,null],['local/pick','low'],[null,'low']]) {
        assert.match(catalog.dispatchIssue(cwd,provider,model,effort),/核实收件账号/);
        for(const roomThread of [undefined,'synthetic-prior']) {
          await assert.rejects(manager.createReady({provider,cwd,policy:'read-only',roomPolicy:'read-only',
            model,effort,roomThread}),/核实收件账号/);
        }
      }
    }
    // Simulate an idle process left by a previous admission policy. No factory,
    // warm lease or queued body may be released on the strength of local flags.
    const sent=[];
    const warm={info:{provider,id:'warm',status:'idle',queued:[],pendingQuestions:[],capabilities:{compact:true}},
      roomPolicy:'read-only',hasTurns:true,requests:new Map(),timeline:{activeTurn:{turnId:'one'}},
      driver:{alive:true,startTurn:x=>sent.push(x),compactThread:x=>sent.push(x),steer:x=>sent.push(x)}};
    manager.sessions.set('warm',warm);
    try {
      assert.equal(manager.roomReady('warm'),false);
      assert.equal(manager.maintenanceState('warm'),null);
      const maintenance=await manager.compactSession('warm');
      assert.equal(maintenance.status,'not_accepted');assert.match(maintenance.reason,/核实收件账号/);
      const wake=await manager.startTurn(warm,'WAKE',{},'system');
      assert.equal(wake.status,'not_accepted');assert.match(wake.reason,/核实收件账号/);
      warm.info.status='running';
      await assert.rejects(manager.steer('warm','one','STEER'),/核实收件账号/);
      warm.info.status='idle';
      warm.info.queued.push({id:'pending',text:'LOCAL'});
      assert.equal(manager.drainQueue(warm),false);
      assert.equal(warm.info.queuePaused,true);
      assert.equal(warm.info.queued[0].text,'LOCAL');
      assert.match(warm.info.error,/核实收件账号/);
      for(const queued of [false,true]){
        const delivery=await manager.send('warm',{text:'LOCAL',queued});
        assert.equal(delivery.status,'not_accepted');
        assert.match(delivery.reason,/核实收件账号/);
      }
      assert.deepEqual(sent,[]);
    } finally {manager.sessions.delete('warm');}
    assert.equal(starts,0);
    t.diagnostic('stable and changed generations, default/explicit/effort-only, cold/resume/warm/maintenance/steer/system/queue: starts=0 bodies=0');
  });
}

// This host-level test starts from an already accepted synthetic request.
// No real driver is admitted. At dequeue use the production catalog check.
for(const provider of ['claude','pi','opencode']) test(provider+' queued text never follows a lost recipient',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'queue-synthetic-')));
  const desc={kind:'markdown',entry:'a.md',workspaceRoot:root,artifactId:'a',snapshotId:'working',capabilities:{snapshotSwitchable:true}};
  const sent=[];
  let state,held=true;
  const wc=Object.assign(new EventEmitter(),{
    ipc:new EventEmitter(),session:{setPermissionRequestHandler(){},setPermissionCheckHandler(){}},
    isDestroyed:()=>false,send(_,value){if(value.dock)state=structuredClone(value);},
  });
  const host={
    ownsRoom:()=>true,descriptor:()=>desc,versions:async()=>({snapshots:[]}),
    evidenceService:{getActivePacket(){},onSelectionChange:()=>()=>{}},
    workspaceBinding:{switchVersion:async()=>{}},
    layers:{registerFloatingOverlay:()=>({
      view:{webContents:wc,getVisible:()=>true},ready:Promise.resolve(),resize(){},dispose(){wc.emit('destroyed');},
    })},
  };
  const env={preferred:provider,installed:[provider]};
  const agents={
    createReady:async({policy})=>({id:provider,provider,policy,permission:{readOnly:policy==='read-only'}}),
    send:async(_,input)=>{sent.push(input.text);return {status:'accepted'};},
    getTimeline:()=>({turns:[{turnId:'t',status:'completed',items:[{kind:'message',role:'assistant',text:'ok'}]}]}),
    sessionBusy:()=>held,close:async()=>{},interrupt:async()=>{},
  };
  const room=new RoomHost(agents,join(root,'history'),()=>null,new Set(),()=>false,
    undefined,undefined,undefined,undefined,()=>env);
  t.after(async()=>{held=false;await room.closeAll();rmSync(root,{recursive:true,force:true});});
  await room.toggle(host,'r',true);
  const until=async ok=>{for(let n=0;n<180&&!ok();n++)await delay(10);assert.ok(ok());};
  const first=room.action('r','ask','FIRST');
  await until(()=>sent.length===1);
  await room.action('r','queue',{job:state.rows.at(-1).job.id,member:'main',text:'SECOND'});
  const catalog=new RoomCatalog(()=>({programId:'fixture',revision:1,authUnknown:false}),()=>assert.fail('discovery'));
  env.dispatchIssue=(id,model,effort)=>catalog.dispatchIssue(root,id,model,effort);
  room.refreshPermissions();
  held=false;
  await first;
  await until(()=>state.rows.some(row=>row.job?.followUp?.draft));
  const job=state.rows.find(row=>row.job?.followUp).job;
  assert.equal(job.queued,false);
  assert.equal(job.followUp.text,'SECOND');
  assert.equal(sent.length,1);
  assert.ok(!sent[0].includes('SECOND'));
  assert.match(state.memberConfigs.main.dispatchBlock,/核实收件账号/);
  t.diagnostic('one synthetic in-flight, queued draft retained, redelivery=0');
});

// Reproduce 193 R06 using explicit wire identities. No timing threshold, token
// similarity or user content is used as evidence of ownership.
for (const provider of ['claude','pi']) {
  for (const variant of ['normal','same-text','idle','replay','foreign','child','bare-end','anonymous','missing-next',
      'new-old-end','unbound-late','new-late-end',
      ...(provider==='claude'?['owner','merged','mixed','bound-result','contradiction']:['settled','response-id','conflicting-end','aliased','wrong-session','wrong-prefix','extra-pair','named-old'])]) {
    test(provider+' room reply ownership '+variant,{timeout:5000},async t=>{
      const pi=provider==='pi';
      const model={provider:'local',id:'pick',thinkingLevelMap:{low:'low'}};
      const prompts=[], timeline=[], history=[];
      const {child,events,completions,send}=pair(t,(msg,out)=>{
        if(msg.type==='control_request'){
          const q=msg.request;
          const response=q.subtype==='initialize'?{current_permission_mode:'default',models:[{value:'local/pick'}]}:
            q.subtype==='get_settings'?{applied:{model:'local/pick'}}:q.subtype==='set_model'?{model:q.model}:{mode:q.mode};
          return out({type:'control_response',response:{subtype:'success',request_id:msg.request_id,response}});
        }
        if(pi){
          if(msg.type==='get_state')out({type:'extension_ui_request',id:'meta',method:'setStatus',statusKey:'ready',statusText:JSON.stringify({ready:true,gate:true,tools:[]})});
          const data=msg.type==='get_state'?{
            sessionFile:'s',sessionId:variant==='wrong-session'&&prompts.length===2?'changed':'s',model,
            isStreaming:false,isCompacting:false,pendingMessageCount:0,messageCount:history.length
          }:msg.type==='get_messages'?{messages:history}:msg.type==='get_available_models'?{models:[model]}:{disposition:'started'};
          out({type:'response',command:msg.type,success:true,id:msg.id,data});
        }
        if(msg.type==='prompt'||msg.type==='user')prompts.push(msg);
      });
      events.onTimeline=(key,event)=>timeline.push([key,event]);
      const opts={policy:'read-only',sessionId:'s',executionScope:'direct',bridgeSentinel:'ready'};
      const d=pi?new PiSessionDriver(child,events,opts):new ClaudeSessionDriver(child,events,opts);
      const tick=()=>new Promise(r=>setImmediate(r));
      const link=()=>pi?{}:{user_message_uuid:prompts.at(-1)?.uuid};
      const root=(id,text,extra={},append=false)=>{
        const message={role:'assistant',model:pi?'pick':'local/pick',provider:'local',stopReason:'stop',
          content:[{type:'text',text}],...(pi && variant!=='aliased'?{responseId:id}:{id})};
        if(pi && append)history.push({role:'user'},message);
        send(pi?{type:'message_end',sessionFile:'s',message,...extra}:{type:'assistant',session_id:'s',message,...extra});
      };
      const end=(text,extra={})=>send(pi?{type:'agent_end',sessionFile:'s',...extra}:
        {type:'result',session_id:'s',subtype:'success',is_error:false,result:text,...extra});
      const turn=n=>d.startTurn({turnKey:String(n),prompt:'question'+n,model:options.model});
      const received=async n=>{
        for(let k=0;k<100 && prompts.length<n;k++)await tick();
        assert.equal(prompts.length,n);
      };
      try{
        await d.open({...options,resumeSessionId:'s'});
        const a=turn(1);
        await received(1);
        const initial=variant==='anonymous'?{}:link();
        root(variant==='anonymous'?undefined:'a','FIRST',initial,true);end('FIRST',initial);
        assert.equal((await a).status,'accepted');await tick();
        assert.equal(completions.length,1);
        if(variant==='anonymous'){
          assert.equal(completions[0].stopReason,'failed');
          assert.match(completions[0].error,/无法确认/);
          assert.equal(completions[0].finalText,'');
          assert.equal((await turn(2)).status,'not_accepted');
          assert.equal((await d.compactThread('m')).status,'not_accepted');
          assert.equal(prompts.length,1);
          return;
        }
        assert.equal(completions[0].finalText,'FIRST');
        if(variant==='idle'){root('idle','DELAYED');end('DELAYED');await tick();}
        const b=turn(2);
        await received(2);
        if(variant==='idle'){root('idle','DELAYED');end('DELAYED');}
        if(variant==='foreign'){
          const other=pi?{sessionFile:'elsewhere'}:{session_id:'elsewhere'};
          root('other','DELAYED',other);end('DELAYED',other);
        }
        if(variant==='child'){root('child','DELAYED',{parent_tool_use_id:'child'});end('DELAYED',{parent_tool_use_id:'child'});}
        if(variant==='replay'||variant==='settled'){
          root('a','DELAYED');end('DELAYED');
          if(pi)send({type:'agent_settled',sessionFile:'s'});
        }
        if(variant==='owner'||variant==='merged'){
          const stale={user_message_uuid:prompts[0].uuid};
          root('bogus','DELAYED',stale);end('DELAYED',stale);
        }
        if(variant==='bare-end')end('DELAYED');
        if(variant==='response-id')end('DELAYED',{messages:[{role:'assistant',responseId:'a'}]});
        await tick();await tick();
        assert.equal(completions.length,1);
        const text=variant==='same-text'?'FIRST':'SECOND';
        const owner=variant==='merged'?{user_message_uuids:[prompts[1].uuid]}:
          variant==='mixed'?{user_message_uuid:prompts[0].uuid,user_message_uuids:prompts.map(p=>p.uuid)}:
          variant==='contradiction'?{...link(),user_message_uuids:[prompts[0].uuid]}:
          variant==='missing-next'?{}:link();
        if(variant==='unbound-late'||variant==='bound-result')root('x','DELAYED');
        if(variant==='unbound-late')end('DELAYED');
        if(variant==='aliased'){
          send({type:'message_end',message:{role:'assistant',id:'a',responseId:'fresh',content:'DELAYED'}});
          end('DELAYED');
        }
        if(variant!=='bound-result'&&variant!=='unbound-late')root(variant==='missing-next'?undefined:'b',text,owner,true);
        if(variant==='wrong-prefix')history[1].responseId='changed';
        if(variant==='extra-pair')history.push({role:'user'},history[3]);
        if(variant==='named-old'){
          root('a','DELAYED');
          end('DELAYED',{messages:[history[1]]});
        }
        if(variant==='new-old-end'||variant==='new-late-end'){
          root(variant==='new-old-end'?'a':'x','DELAYED');end('DELAYED');
        }
        if(variant!=='unbound-late')end(text,variant==='conflicting-end'?{messages:[{role:'assistant',responseId:'not-this-one'}]}:
          pi&&variant.startsWith('new-')?{messages:[history[3]]}:owner);
        assert.equal((await b).status,'accepted');await tick();await tick();
        assert.equal(completions.length,2);
        const rejected=['missing-next','conflicting-end','mixed','contradiction','unbound-late','wrong-session','wrong-prefix','extra-pair'].includes(variant);
        assert.equal(completions[1].finalText,rejected?'':text);
        assert.equal(completions[1].stopReason,rejected?'failed':'completed');
        assert.doesNotMatch(JSON.stringify(timeline.filter(([key])=>key==='2')),/DELAYED/);
        if(rejected)assert.equal((await turn(3)).status,'not_accepted');
        assert.equal(prompts.length,2);
      } finally {await d.close();}
    });
  }
}
