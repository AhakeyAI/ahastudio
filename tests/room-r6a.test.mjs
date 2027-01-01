import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { git } from './helpers/workstream-harness.mjs';
import { join } from 'node:path';
import { RoomCoordination, readRoomPlan } from '../dist-electron/artifact-host/room-coordination.js';
import { directoryGuard, roomTurn } from '../dist-electron/artifact-host/room-turn.js';
import { SystemWakeQueue } from '../dist-electron/agent-runtime/wake-queue.js';
import { roomToolAllowed } from '../dist-electron/agent-drivers/room-tools.js';
import { evaluateGitDeliveryAccess } from '../dist-electron/agent-runtime/git-delivery-policy.js';
import { resolveRoomModel } from '../dist-electron/artifact-host/room-models.js';

function plan(writes = true) {
  return readRoomPlan(JSON.stringify({roomPlan:{
    summary:'实现并核对', tasks:[
      {title:'实现',role:'工程师',writes,dependsOn:[]},
      {title:'测试',role:'审核',writes:false,dependsOn:[1]},
    ],
  }}));
}
async function fixture(t) {
  const tmp=realpathSync(mkdtempSync(join(tmpdir(),'r6a-')));
  const root=join(tmp,'workspace');
  mkdirSync(root);
  const state={writable:true,busy:false,oldBusy:false,confirm:true,fenced:false,entry:'index.html'};
  const calls=[],wakes=[],teams=[{id:'team',phase:'executing',coordinatorSessionId:'old'}];
  const writer={id:'worker',role:'task-agent',cwd:root,readOnly:false};
  const id='project';
  const orchestrator={id:'primary',role:'orchestrator',cwd:root};
  const ws={id,repos:[{rootPath:root,gitState:'ready'}],swarmSessionIds:['team'],orchestratorAgentId:orchestrator.id};
  const store={
    getWorkstream:key=>key===id?ws:null,listWorkstreams:()=>[ws],getActiveWorkstreamId:()=>id,
    getAgent:(_,key)=>key==='primary'?orchestrator:writer,listAgents:()=>[orchestrator,writer],
    isWorkstreamReadOnly:()=>false,updateAgent:(_,__,value)=>Object.assign(writer,value),flushDurable:async()=>{},
  };
  const queue=new SystemWakeQueue({windowMs:60000});
  const records=new Map();
  const service={store,wakeQueue:queue,isDeleting:()=>false,
    tasks:{readTask:(_,key)=>records.get(key)},
    resolveAgent:(_,ref)=>ref===writer.id ? writer : null,
    revokeCoordinator:key=>calls.push('revoke '+key),
    restoreOrchestratorSession:(_,session)=>calls.push('bind '+session),
    runner:{hasLiveWriter:()=>false,hasRuntime:key=>key===writer.id,fenced:()=>state.fenced,
      stopForDetached:async(_,key)=>calls.push(['stop',key]),
      resumePendingMessages:()=>calls.push('resume')},
  };
  const swarm={store:{sessionsOwnedBy:()=>teams,listMembers:()=>[],getSession:()=>teams[0]},
    bindCoordinatorSession:(_,session)=>{teams[0].coordinatorSessionId=session;},
    stopForDetached:async key=>calls.push('stop '+key)};
  const agents={roomCoordinator:key=>['direct','dispatch'].includes(key)?key:undefined,
    activeTurnOrigin:()=>({origin:'system'}),suspendCoordinator:async key=>{
      if(state.oldBusy) throw Error('工作台协调者正忙');
      calls.push('suspend '+key);
    }};
  const create=()=>new RoomCoordination(join(tmp,'profile'),service,swarm,agents,()=> 'old',async message=>{
    calls.push(['confirm',message]);
    state.drift?.();
    return state.confirm;
  });
  const control=create(),stop=await control.load();
  const endpoint={root,artifact:()=>state.entry,writable:()=>state.writable,busy:()=>state.busy,
    wake:async prompt=>{wakes.push(['room',prompt]);return {status:'accepted'};},changed:()=>{}};
  const attach=()=>{const binding=control.attach(endpoint,false);binding.update();return binding;};
  const binding=attach();
  queue.addResolver(key=>key!==id?null:{
    title:'project',scope:'Workstream',isBusy:()=>control.busy(id),isSuspended:()=>false,
    deliver:async prompt=>{
      if(control.owns(id)) return control.wake(id,prompt);
      wakes.push(['old',prompt]);return {status:'accepted'};
    },
  });
  t.after(async()=>{stop();queue.close();await control.saving;rmSync(tmp,{force:true,recursive:true});});
  const bindTask=(key,title,deps=[])=>{
    const args={title,blockedBy:deps};
    assert.ok(control.check(id,'dispatch','CreateTask',args));
    const record={id:key,status:'todo',fields:{blockedBy:deps.join(',')}};
    records.set(key,record);
    service.roomGuard.created(id,'dispatch',args,key);
    return record;
  };
  return {control,binding,endpoint,writer,teams,ws,root,tmp,state,id,calls,queue,wakes,create,attach,bindTask,swarm,service};
}

test('R9 a disabled coordinator loses its grant, defers new dispatch and retains the completion wake',async t=>{
  const {control,binding,state,id,queue,wakes,calls,writer}=await fixture(t);
  await control.claim(id);
  control.bind(id,'direct');
  assert.ok(control.check(id,'direct','AskUser',{}));
  writer.status='running';
  state.writable=false;
  binding.update();
  assert.equal(binding.state().enabled,false);
  assert.ok(control.paused(id));
  assert.equal(control.check(id,'direct','AskUser',{}),false);
  assert.match(control.workerIssue(id,writer.id),/暂停/);
  assert.equal(calls.at(-1),'revoke project');
  assert.equal(calls.some(c=>String(c).includes('stop')),false);
  writer.status='idle';
  let consumed=0;
  queue.enqueue(id,{kind:'task-in-review',priority:'P1',text:'complete',consume:()=>consumed++});
  assert.equal((await queue.flush(id)).status,'busy');
  assert.equal(queue.pending(id).length,1);
  assert.equal(wakes.length,0);
  state.writable=true;
  binding.update();
  assert.equal(binding.state().enabled,true);
  assert.equal(control.check(id,'direct','AskUser',{}),false);
  await queue.flush(id);
  assert.equal(consumed,1);
  assert.equal(queue.pending(id).length,0);
  assert.deepEqual(wakes.map(w=>w[0]),['room']);
  assert.equal(calls.at(-1),'resume');
});

test('R6a structured proposals, phase/role gate, native room tool allowlist and nested team binding',async t=>{
  assert.equal(readRoomPlan('直接答复'),undefined);
  const invalid=plan();delete invalid.id;invalid.tasks[0].dependsOn=[2];
  assert.throws(()=>readRoomPlan(JSON.stringify({roomPlan:invalid})),/依赖/);
  const {control,calls,state,id,teams,root,bindTask,writer}=await fixture(t);
  state.oldBusy=true;
  await assert.rejects(control.claim(id),/正忙/);
  assert.equal(control.owns(id),false);
  state.oldBusy=false;
  await control.claim(id);
  assert.deepEqual(calls.slice(0,2),['suspend old','revoke project']);
  control.bind(id,'direct');
  assert.equal(control.check(id,'direct','CreateTask',{}),false);
  assert.equal(control.check(id,'direct','AskUser',{}),true);
  assert.equal(control.check(id,'old','ListAgents',{}),false);
  control.finish(id,'direct');
  assert.equal(control.check(id,'direct','AskUser',{}),false);
  await control.claim(id,plan(false));control.bind(id,'dispatch');
  assert.equal(teams[0].coordinatorSessionId,'dispatch');
  assert.equal(control.check(id,'dispatch','SpawnAgent',{}),false);
  const allowedTool=(tool,args)=>control.check(id,'dispatch',tool,args);
  bindTask('TASK-1','实现');
  assert.ok(allowedTool('SpawnAgent',{taskId:'TASK-1',readOnly:true}));
  assert.ok(!allowedTool('SpawnAgent',{taskId:'TASK-1'}));
  await control.claim(id,plan());control.bind(id,'dispatch');
  assert.ok(!allowedTool('SpawnAgent',{taskId:'TASK-1',readOnly:true}));
  const first=bindTask('TASK-2','实现');
  assert.ok(!allowedTool('CreateTask',{title:'实现'}));
  assert.ok(!allowedTool('CreateTask',{title:'测试'}));
  bindTask('TASK-3','测试',['TASK-2']);
  for (const tool of ['SpawnAgent','StartTaskSwarm','AskUser']) assert.ok(allowedTool(tool,{taskId:first.id}),tool);
  first.assigneeAgentId=writer.id;writer.taskId=first.id;
  for (const tool of ['SendMessage','InterruptAgent','HandoffAgent']) assert.ok(allowedTool(tool,{sessionId:writer.id}),tool);
  assert.ok(!allowedTool('SendMessage',{sessionId:writer.id,taskId:'TASK-3'}));
  assert.ok(!allowedTool('SpawnAgent',{taskId:'TASK-3',readOnly:true}));
  control.finish(id,'dispatch');
  await control.wake(id,'TASK-2 untrusted text',[{dedupeKey:'ask:one'}]);control.bind(id,'dispatch');
  assert.ok(!allowedTool('SendMessage',{sessionId:writer.id}));
  control.finish(id,'dispatch');
  // An intervening proposal turn has no mutation grant. Only A's actual
  // receipt may resume A, and its continuation cannot create B's tasks.
  await control.claim(id);control.bind(id,'direct');
  assert.ok(!control.check(id,'direct','UpdateTask',{taskId:first.id,status:'done'}));
  control.finish(id,'direct');
  await control.wake(id,'review',[{dedupeKey:'task:TASK-2:host'}]);control.bind(id,'dispatch');
  assert.ok(allowedTool('UpdateTask',{taskId:first.id,status:'done'}));
  assert.ok(!allowedTool('CreateTask',{title:'新计划'}));
  control.finish(id,'dispatch');
  first.status='done';control.closed(id,first.id);
  await control.wake(id,'ready',[{dedupeKey:'task:TASK-3:host'}]);control.bind(id,'dispatch');
  assert.ok(!allowedTool('CreateTask',{title:'实现'}));
  assert.ok(!allowedTool('SendMessage',{sessionId:writer.id}));
  assert.ok(!allowedTool('StartTaskSwarm',{taskId:'TASK-3'}));
  assert.ok(!allowedTool('SpawnAgent',{taskId:'TASK-3'}));
  assert.ok(allowedTool('SpawnAgent',{taskId:'TASK-3',readOnly:true}));
  state.entry='other';assert.ok(!allowedTool('SpawnAgent',{taskId:'TASK-3',readOnly:true}));
  state.entry='index.html';
  await control.retirePlan(id);
  assert.ok(!allowedTool('SpawnAgent',{taskId:'TASK-3',readOnly:true}));
  const {roomRoot}=await directoryGuard(root);
  for(const provider of ['claude','pi']){
    const allowed=(name,approved)=>roomToolAllowed(provider,'read-only',root,root,name,{},roomRoot,approved);
    assert.equal(allowed('mcp__aha__ListTasks',['ListTasks']),true);
    assert.equal(allowed('mcp__aha__ListTasks',undefined),false);
    assert.equal(allowed('mcp__aha__Shell',['ListTasks']),false);
    assert.equal(allowed('Bash',['Bash']),false);
  }
});
test('R6a only leaving lets queued work drain. Explicit read-only suspends without killing. Wakes wait for the original artifact',async t=>{
  const {control,binding,state,id,calls,queue,wakes,attach}=await fixture(t);
  await control.claim(id,plan());control.bind(id,'dispatch');
  binding.release();
  assert.equal(control.paused(id),false);
  assert.equal(control.check(id,'dispatch','SpawnAgent',{}),false);
  let consumed=0;
  queue.enqueue(id,{kind:'task-in-review',priority:'P1',text:'report',consume:()=>consumed++});
  assert.equal((await queue.flush(id)).status,'busy');
  state.writable=false;
  const returned=attach();
  assert.equal(control.paused(id),true);
  assert.equal(control.canControl(id),false);
  assert.equal((await queue.flush(id)).status,'busy');
  returned.release(); assert.ok(control.paused(id));
  state.writable=true;state.entry='other';
  const current=attach();
  assert.ok(!control.paused(id));
  assert.equal((await queue.flush(id)).status,'busy');
  await assert.rejects(control.claim(id),/原产物/);
  state.entry='index.html';current.update();
  await queue.flush(id);
  assert.equal(consumed,1);assert.deepEqual(wakes.map(w=>w[0]),['room']);
  assert.ok(calls.includes('resume'));
  assert.ok(!calls.some(c=>Array.isArray(c)&&c[0]==='stop'));
});
test('R6a busy and cancelled handover retain ownership. Explicit workbench takeover consumes pending wake once',async t=>{
  const {control,binding,state,id,queue,wakes,attach}=await fixture(t);
  await control.claim(id,plan());state.busy=true;
  queue.enqueue(id,{kind:'agent-message',priority:'P1',text:'complete'});
  await assert.rejects(control.workbench(id,true),/空闲/);
  state.busy=false;binding.release();
  await assert.rejects(control.workbench(id,false),/空闲/);
  state.confirm=false;
  await assert.rejects(control.workbench(id,true),/取消/);
  assert.equal(queue.pending(id).length,1);
  state.confirm=true;
  await control.workbench(id,true);control.rebindTeams(id,'old');
  assert.equal(control.owns(id),false);
  assert.equal((await queue.flush(id)).status,'accepted');
  attach();await control.claim(id);
  assert.equal((await queue.flush(id)).status,'empty');
  assert.deepEqual(wakes.map(w=>w[0]),['old']);
  assert.match(wakes[0][1],/complete/);
});
test('R6a directory replacement fences in-flight writers, stops teams, retains queue through rejected relocation',async t=>{
  const {control,binding,state,id,root,tmp,calls,endpoint,ws,writer,attach}=await fixture(t);
  await control.claim(id,plan());control.bind(id,'dispatch');
  writer.pendingMessageCount=1;
  const moved=join(tmp,'moved');
  renameSync(root,moved);mkdirSync(root);
  assert.equal(control.check(id,'dispatch','CreateTask',{}),false);
  assert.equal(control.paused(id),true);
  assert.ok(binding.state().needsRelocation);
  assert.deepEqual(calls.find(c=>Array.isArray(c)&&c[0]==='stop'),['stop','worker']);
  assert.ok(calls.includes('stop team'));
  binding.release();
  endpoint.root=moved;ws.repos[0].rootPath=moved;
  state.confirm=false;
  await control.relocated(id,moved);
  assert.equal(control.paused(id),true);
  state.confirm=true;
  await control.relocated(id,moved);
  const restored=attach();
  assert.equal(writer.cwd,moved);
  assert.equal(control.paused(id),false);
  assert.equal(restored.state().enabled,true);
});
test('R6a unknown and writer fence are shared across the two hosts and persist through restart',async t=>{
  const {control,id,root,writer,state,create}=await fixture(t);
  await control.claim(id);
  state.fenced=true;assert.ok(control.writerBlocked(root));assert.ok(control.swarmPaused(id));
  state.fenced=false;writer.lastOutcomeUnknown=true;assert.ok(control.writerBlocked(root));
  writer.lastOutcomeUnknown=false;assert.ok(!control.writerBlocked(root));
  control.unknown(id,true);
  await control.saving;
  const reopened=create(),stop=await reopened.load();
  try {assert.ok(reopened.paused(id));assert.ok(reopened.writerBlocked(root));}
  finally {stop();}
  await assert.rejects(control.workbench(id,true),/核查/);
  control.unknown(id,false);assert.ok(!control.paused(id));
});
test('R6a local checkout consent is single-use, pinned to root, branch, policy and both OIDs, no push permission',async t=>{
  const {control,id,root,ws,state,calls,bindTask}=await fixture(t);
  const head='a'.repeat(40),base='b'.repeat(40);
  ws.gitIntegration={id:'i',repoRootPath:root,headOid:head,targetOid:base,targetRef:'refs/heads/preview'};
  ws.gitDeliveryGoal='deliver-target';
  ws.gitDeliveryConfig={ceiling:'deliver-target',allowedTargetBranches:['preview'],allowedRemotes:[],allowedRepos:[],protectedBranches:['preview']};
  await control.claim(id,plan());control.bind(id,'dispatch');
  bindTask('TASK-1','实现');
  const ask=()=>control.confirmFinalize(id,'dispatch',{action:'finalize',verifiedOid:head});
  await assert.rejects(ask(),/未受保护/);
  assert.ok(!calls.some(Array.isArray));
  ws.gitDeliveryConfig.protectedBranches=['main'];
  state.writable=false;await assert.rejects(ask());
  state.writable=true;state.confirm=false;await assert.rejects(ask(),/已取消/);
  state.confirm=true;state.drift=()=>{ws.gitIntegration.targetOid='c'.repeat(40);};
  await assert.rejects(ask(),/变化/);
  ws.gitIntegration.targetOid=base;state.drift=undefined;
  for(const bad of [[root,'main',head,base],[root,'preview',base,base],[root,'preview',head,head],['/', 'preview',head,base]]){
    const {consume}=await ask();assert.ok(!consume(...bad));assert.ok(!consume(root,'preview',head,base));
  }
  const {consume}=await ask();
  assert.ok(consume(root,'preview',head,base));assert.ok(!consume(root,'preview',head,base));
  const stale=await ask();
  control.finish(id,'dispatch');
  assert.equal(stale.consume(root,'preview',head,base),false);
  const access=evaluateGitDeliveryAccess({config:ws.gitDeliveryConfig,role:'orchestrator',repoIdentity:head,
    projectRepoIdentity:head,requests:[{source:'person',level:'deliver-target'}],parentCeiling:{policy:'workspace-write',network:false}});
  assert.equal(access.can.finalizeTarget,false);assert.equal(access.can.pushTarget,false);assert.equal(access.can.pushBranch,false);
});
test('R6a demo, OpenCode, historical and detached turns reject coordinator launches before creating any process',async t=>{
  const {root}=await fixture(t);
  for(const mode of ['demo','opencode','historical','detached']) {
    const guard=await directoryGuard(root);
    const model=resolveRoomModel({mode:'custom',cliId:mode==='opencode'?'opencode':'codex'},mode==='demo',{installed:['codex','opencode']});
    let launches=0;
    await assert.rejects(roomTurn({createReady(){launches++;}},root,'main',[{text:'question'}],guard,
      new AbortController().signal,new Set(),()=>mode==='historical'||mode==='detached',async()=>true,undefined,
      ()=>true,undefined,{model,demo:mode==='demo',coordinator:{id:'project',dispatch:true}}),/只读/);
    assert.equal(launches,0);
  }
});

test('R6a nested merge and inherited review share the approved writer identity and physical branch',async t=>{
  const {control,service,swarm,teams,tmp,root,id,writer,bindTask}=await fixture(t);
  git(root,'init','-q','-b','main');
  git(root,'-c','user.name=fixture','-c','user.email=fixture@example.invalid','commit','-qm','base','--allow-empty');
  const tree=join(tmp,'writer');
  git(root,'worktree','add','-q','-b','draft',tree);
  const oid=git(tree,'rev-parse','HEAD');
  await control.claim(id,plan());control.bind(id,'dispatch');
  const task=bindTask('TASK-1','实现');
  const team=teams[0];
  team.repoRootPath=root;
  Object.assign(task,{workstreamId:id,swarmSessionId:team.id,assigneeAgentId:null});
  const shared={role:'swarm-member',workstreamId:id,taskId:task.id,swarmSessionId:team.id,cwd:tree};
  Object.assign(writer,shared,{swarmMemberId:writer.id,workspaceMode:'worktree',worktreePath:tree,branch:'draft',ownsBranch:true});
  const reader={...shared,id:'reader',swarmMemberId:'reader',workspaceMode:'inherit',readOnly:true,mesh:{inheritedFromId:writer.id}};
  const members=[{...writer,swarmId:team.id},{...reader,swarmId:team.id,inheritedFromId:writer.id}];
  swarm.store.ownerOf=key=>key===team.id?id:null;
  swarm.store.getMember=key=>members.find(m=>m.id===key);
  const lookup=service.store.getAgent;
  service.store.getAgent=(ws,key)=>key===reader.id?reader:lookup(ws,key);
  service.resolveAgent=(_,key)=>key===reader.id?reader:writer;
  const merge=source=>control.check(id,'dispatch','GitMerge',{action:'merge',source,expectedSourceOid:oid});
  const blocked=()=>control.teamBlocked(id,team.id,root,reader.id);
  assert.ok(merge(writer.id));assert.ok(!merge(reader.id));assert.ok(!blocked());
  members[0].swarmId='other';
  assert.ok(!merge(writer.id));assert.ok(blocked());
  members[0].swarmId=team.id;
  members[1].inheritedFromId='other';
  assert.ok(blocked());
  // A legacy record without a source ID may use a unique, already pinned team tree.
  delete members[1].inheritedFromId;
  delete reader.mesh.inheritedFromId;
  swarm.store.listMembers=()=>members;
  assert.ok(!blocked());
  reader.mesh.inheritedFromId=members[1].inheritedFromId=writer.id;
  git(tree,'switch','-qc','other');
  assert.ok(!merge(writer.id));assert.ok(blocked());
  git(tree,'switch','-q','draft');
  assert.ok(merge(writer.id));assert.ok(!blocked());
  task.status='canceled';
  assert.ok(!merge(writer.id));assert.ok(blocked());
});
