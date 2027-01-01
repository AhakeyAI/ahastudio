import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { members, invite } from '../dist-electron/artifact-host/room-members.js';
import { route } from '../dist-electron/artifact-host/room-routing.js';
import { RoomDirectory } from '../dist-electron/artifact-host/room-directory.js';
import { roomSelection } from '../dist-electron/artifacts/room-directory.js';
import { memberUpdate } from '../dist-electron/artifacts/room-config.js';
import { roomPermission, codexPermissionPolicy, claudePermissionPlan } from '../dist-electron/orchestration/agent-permissions.js';
import { WorkstreamSessionSync } from '../dist-electron/workstream/workstream-session-sync.js';
import { RoomHistory } from '../dist-electron/artifact-host/room-turn.js';
import { RoomWatch } from '../dist-electron/artifact-host/room-watch.js';
import { CodexCatalog } from '../dist-electron/orchestration/codex-catalog.js';
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js';
import { resolveRoomModel } from '../dist-electron/artifact-host/room-models.js';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'r9-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  return dir;
}
test('R9 three tiers, four engines, hard caps and sandboxed child ceiling', () => {
  const ro = { permissionMode:'ask', readOnly:true };
  for (const [tier, claude, reviewer] of [['ask','default','user'],['auto','auto','auto_review'],['full-access','bypassPermissions',undefined]]) {
    for (const provider of ['codex', 'claude', 'pi', 'opencode']) {
      const effective = roomPermission(provider, 'main', tier);
      assert.deepEqual(effective, provider === 'opencode' ? ro : {
        permissionMode: provider === 'pi' && tier === 'auto' ? 'accept-edits' : tier, readOnly:false,
      });
      for (const id of ['design','dev','guest-1']) assert.deepEqual(roomPermission(provider,id,tier),ro);
      assert.deepEqual(roomPermission(provider,'main',tier,true),ro);
      if (provider === 'claude') assert.equal(claudePermissionPlan(effective,'direct').mode,claude);
      if (provider === 'codex') {
        const p = codexPermissionPolicy(effective,'direct');
        assert.equal(p.approvalsReviewer,reviewer);
        assert.equal(p.sandbox,reviewer ? 'workspace-write':'danger-full-access');
        assert.equal(p.approvalPolicy,reviewer ? 'on-request':'never');
        assert.equal(codexPermissionPolicy(effective,'sandboxed-worker').sandbox,'workspace-write');
      }
    }
  }
  assert.equal(resolveRoomModel(undefined,false,{ installed:['opencode'] }).provider,'opencode');
  assert.equal(resolveRoomModel(undefined,true,{ installed:['claude'] }).provider,'codex');
  assert.ok(!memberUpdate.safeParse({ member:'dev',permission:'full-access' }).success);
  assert.ok(!memberUpdate.safeParse({ member:'main',permission:'own' }).success);
});

test('R9 workstream and nested swarm inherit landed access, dispatch does not lift the ceiling', () => {
  let enforced = 0, nested;
  const ws = { id:'w', autonomy:{ memberCeiling:{ policy:'read-only', network:false } }, swarmSessionIds:['s'] };
  const sync = new WorkstreamSessionSync({
    store:{ getWorkstream:() => ws, isWorkstreamReadOnly:()=>false, getAgent:()=>null,
      updateWorkstream:(_, patch) => Object.assign(ws,patch) },
    runner:{ enforceCeiling:()=> enforced++ },
    bridge:{ swarm:{ store:{ getSession:()=>({phase:'running'}) }, setMemberCeiling:(_,p)=>{nested=p;} } },
  },()=>null);
  const session = { workstreamId:'w', policy:'full-auto', status:'running', permission:roomPermission('codex','main','full-access'), network:true };
  sync.onRoomTurn({ ...session, effectivePermission:{ requested:session.permission, effective:session.permission } });
  assert.equal(ws.autonomy.memberCeiling.permission.permissionMode,'full-access');
  assert.deepEqual(nested,ws.autonomy.memberCeiling);
  sync.onRoomTurn({ ...session, effectivePermission:{ requested:session.permission, effective:roomPermission('claude','main','ask') } });
  assert.equal(nested.permission.permissionMode,'ask');
  sync.onRoomTurn({ ...session, policy:'read-only', permission:roomPermission('codex','dev') });
  assert.equal(enforced,2);
  assert.equal(nested.permission.permissionMode,'ask');
  for (const effectivePermission of [null, {requested:session.permission,effective:session.permission,pendingNextTurn:true}]) {
    sync.onRoomTurn({...session,effectivePermission});
    assert.deepEqual(nested.permission,{permissionMode:'ask',readOnly:false});
    assert.equal(nested.network,false);
  }
  assert.equal(enforced,3);
});
test('R9 legacy metadata migration, untrusted approval ignored and disk round trip', async t => {
  const dir = temp(t), history = new RoomHistory(dir,'test');
  const config = { mode:'custom', cliId:'pi', model:'fixture/model', effort:'high' };
  await history.persist({ modelConfig:config, approval:'confirm', threads:{main:{id:'old'}}, guests:[], memberConfigs:{dev:{permission:'full-access'}} });
  const next = await history.metadata();
  assert.deepEqual(next.memberConfigs, {main:{modelConfig:config,permission:'auto'},dev:{}});
  assert.equal(next.approval,undefined);
  assert.equal(next.modelConfig,undefined);
  assert.equal(next.threads.main.id,'old');
  await history.persist(next);
  assert.deepEqual(JSON.parse(readFileSync(join(dir,readdirSync(dir)[0]))),next);
});
test('R9 only first open or new room may consume initialMain', async t => {
  const dir = temp(t), ws = { id:'ws', status:'active', repos:[{rootPath:dir}] };
  const d = new RoomDirectory(dir, {listWorkstreams:()=>[ws],getWorkstream:()=>ws,getActiveWorkstreamId:()=>ws.id},async()=>dir);
  const first = (await d.command({op:'list'})).projects[0].selected;
  const enter = (roomId, initialMain) => d.select(roomSelection.parse({ workstreamId:ws.id,roomId,initialMain }),
    {workspaceRoot:dir,kind:'room-centered',entry:'room'},()=>true);
  for (const id of [first,'new']) {
    const config = {permission:'ask',modelConfig:{mode:'custom',cliId:'claude',model:'local'}};
    const {address} = await enter(id, config);
    await enter(address.roomId,{permission:'full-access'});
    assert.deepEqual((await d.history(address).metadata()).memberConfigs.main,config);
  }
  assert.throws(()=>roomSelection.parse({workstreamId:'ws',roomId:'new',initialMain:{permission:'auto',network:true}}));
});
test('R9 renderer draft names and caret agree with actual room routing', async () => {
  const result = await build({entryPoints:['src/components/artifacts/room-model.ts'],bundle:true,write:false,format:'esm'});
  const {draftMember,draftRecipients} = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
  const list = [...members,invite(members,{name:'小满',role:'运营'})];
  const roster = Object.fromEntries(list.map(m=>[m.id,m]));
  const text = '@阿澈 看配色，@小屿 看性能';
  assert.deepEqual(route(roster,text).map(d=>d.member.id),['design','dev']);
  for (const [raw,caret,target,answer] of [[text,undefined,undefined,'design'],[text,2,'dev','design'],[text,14,'design','dev'],
    ['@小满 ',3,undefined,'guest-1'],['＠设计师 帮我看',4,undefined,'design'],['',0,undefined,'main'],
    ['检查',1,'dev','dev'],['“@小屿 看性能”',2,undefined,'main']])
    assert.equal(draftMember(list,raw,caret,target),answer);
  for (const raw of ['小屿做得怎么样？','开发分支怎么命名？','@林夏 看这段，开发分支怎么命名？',
    '引用“@小屿 看性能，@阿澈 看颜色”', '开发者的意见呢？','小屿之前说的是什么？',
    '请让开发者分析性能','小屿，检查这里','＠ＤＥＶ 看性能','@小满 负责核对','麻烦程序员做一下',
    ...list.flatMap(m => [m.name,m.handle,...m.aliases].flatMap(n => [n+'做得如何', n+'负责检查', '@'+n+' 帮忙']))]) {
    const jobs = route(roster,raw);
    assert.equal(jobs.length,1,raw);
    assert.deepEqual(draftRecipients(list,raw).map(m=>m.id),jobs.map(d=>d.member.id),raw);
    for (let i=0;i<=raw.length;i++) assert.equal(draftMember(list,raw,i),jobs[0].member.id,raw);
  }
  for (const raw of ['@小满 核对，@小屿 看性能','阿澈看配色小屿看性能',' 请让设计师看配色小屿看性能']) {
    const ids = route(roster,raw).map(d => d.member.id);
    assert.equal(ids.length,2);
    assert.deepEqual(draftRecipients(list,raw).map(m=>m.id),ids,raw);
    assert.equal(draftMember(list,raw),ids[0]);
    assert.equal(draftMember(list,raw,1),ids[0]);
    assert.equal(draftMember(list,raw,raw.length),ids[1]);
  }
  assert.equal(draftMember(list,'引用“@小屿 看一下”',4,'dev'),'main');
});
test('R9 waiting for the person pauses both deadlines and resumes on response', t => {
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1});
  let expired = 0;
  const watch = new RoomWatch(()=>expired++,100,200);
  watch.renew();
  t.mock.timers.tick(75);
  watch.waiting(true);
  t.mock.timers.tick(900);
  watch.renew();
  t.mock.timers.tick(900);
  assert.equal(expired,0);
  watch.waiting(false);
  t.mock.timers.tick(99);
  assert.equal(expired,0);
  t.mock.timers.tick(1);
  assert.equal(expired,1);
});
test('R9 explicit reload bypasses ten minute catalog TTL, live refresh keeps offline cache', async () => {
  let calls = 0;
  const catalog = new CodexCatalog(()=>({alive:true,query:async method=>{
    assert.equal(method,'model/list');
    return {data:[{id:'model-'+ ++calls}]};
  },close:async()=>{}}));
  try {
    assert.equal((await catalog.listModels())[0].id,'model-1');
    assert.equal((await catalog.listModels())[0].id,'model-1');
    assert.equal((await catalog.listModels(true))[0].id,'model-2');
    const manager = new AgentSessionManager({launch:()=>assert.fail('no CLI launch')});
    for (const provider of ['claude','opencode']) {
      manager.rememberModels(provider,await catalog.listModels());
      assert.equal(manager.refreshLiveModels(provider),false);
      assert.equal(manager.providerModelList(provider)[0].id,'model-2');
    }
    await manager.dispose();
  } finally { await catalog.dispose(); }
});
