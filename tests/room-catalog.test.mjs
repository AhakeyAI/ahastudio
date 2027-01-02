import assert from 'node:assert/strict';
import test from 'node:test';
import { RoomCatalog, geminiRows } from '../dist-electron/artifact-host/room-catalog.js';
import { resolveRoomModel } from '../dist-electron/artifact-host/room-models.js';
import { requireRoomModel } from '../dist-electron/artifact-host/room-engine-error.js';
import { roomModelConfig } from '../dist-electron/artifacts/room-config.js';

const root = async () => process.cwd();
const second = async () => process.cwd() + '/tests';
const model = id => ({ id, model: id, isDefault: true, efforts: [{value:'high'}] });
const origin = { programId:'a', revision:0, env:{}, launch:{file:'unused',args:[]} };
test('catalog generations, user-only requery and TTL do not affect other projects', async () => {
  const pending = [];
  let now = 0, current = origin;
  const catalog = new RoomCatalog(() => current, () => new Promise(resolve => pending.push(resolve)), () => now);
  const ask = (refresh=false, resolve=root) => catalog.read('codex', resolve, refresh);
  assert.deepEqual((await ask()).models, []);
  assert.equal(pending.length,0);
  const earlier = ask(true), later = ask(true);
  await Promise.resolve();
  pending[1]({models:[model('second')]});
  assert.equal((await later).models[0].model,'second');
  pending[0]({models:[model('late')]});
  assert.equal((await earlier).models.length,0);
  assert.equal((await ask()).models[0].model,'second');
  assert.equal((await ask(false,second)).models.length,0);
  now = 599999;
  assert.equal(catalog.validationModels(await root()).length,1);
  now++;
  assert.equal(catalog.validationModels(await root()).length,0);
  assert.match((await ask()).notice,/过期/);
  assert.equal((await ask()).stale,true);
  assert.equal(pending.length,2);
  for (const change of [{revision:1},{programId:'b'},{authVersion:111}]) {
    const request=ask(true);
    await Promise.resolve();
    current={...current,...change};
    pending.at(-1)({models:[model('stale')]});
    assert.equal((await request).models.length,0);
    assert.equal((await ask()).models.length,0);
  }
  current={...current,authVersion:-1};
  const count=pending.length;
  const checking=await ask(true);
  assert.equal(checking.available,false);
  assert.match(checking.notice,/正在核对登录状态/);
  assert.equal(pending.length,count);
  current={...current,authVersion:112};
  const request=ask(true);
  await Promise.resolve();
  current=undefined;
  pending.at(-1)({models:[model('stale')]});
  assert.equal((await request).models.length,0);
  assert.equal((await ask()).available,false);
});

test('remounted readers observe only the latest matching refresh without starting new queries', async () => {
  let current = { ...origin, contextId:'one' };
  const pending = [];
  const catalog = new RoomCatalog(()=>current,()=>new Promise(resolve=>pending.push(resolve)));
  const read = (refresh=false, wait=false, resolve=root) => catalog.read('codex',resolve,refresh,wait);
  const seed = read(true);
  await Promise.resolve();
  pending[0]({models:[model('old')]});
  await seed;
  const query = read(true);
  const snapshot = await read();
  assert.equal(snapshot.pending,true);
  assert.match(snapshot.notice,/正在刷新.*缓存/);
  assert.equal((await read(false,true,second)).pending,false);
  const waiting = read(false,true);
  const replace = read(true);
  assert.equal((await waiting).pending,true);
  const newest = read(false,true);
  pending[2]({models:[model('new')]});
  assert.deepEqual((await newest).models.map(m=>m.model),['new']);
  await replace;
  pending[1]({models:[model('late')]});
  assert.equal((await query).models.length,0);
  assert.equal((await read()).models[0].model,'new');
  const changed = read(true);
  const other = read(false,true);
  await Promise.resolve();
  current = {...current,contextId:'two'};
  const clean = await read(false,true);
  assert.equal(clean.pending,false);
  assert.equal(clean.models.length,0);
  pending[3]({models:[model('wrong')]});
  assert.equal((await changed).models.length,0);
  assert.equal((await other).models.length,0);
  let valid = true;
  const disappearing = read(true,false,async()=>{ if(!valid) throw Error('gone'); return process.cwd(); });
  assert.equal((await read()).pending,true);
  const joined = read(false,true);
  valid=false;
  pending[4]({models:[model('gone')]});
  assert.equal((await disappearing).available,false);
  assert.equal((await joined).pending,false);
  assert.equal(pending.length,5);
});

test('authorization is part of the directory key even when program and check timestamp match', async () => {
  let current = {...origin,authVersion:123,contextId:'first'};
  let release;
  const catalog = new RoomCatalog(()=>current,()=>new Promise(resolve=>{release=resolve;}));
  const read = (refresh=false)=>catalog.read('codex',root,refresh);
  const old=read(true);
  await Promise.resolve();
  current={...current,contextId:'second'};
  release({models:[model('old')]});
  assert.deepEqual((await old).models,[]);
  const next=read(true);
  await Promise.resolve();
  release({models:[model('second')]});
  assert.equal((await next).stale,false);
  assert.equal(catalog.validationModels(await root()).length,1);
  current={...current,authProblem:'尚未确认'};
  assert.deepEqual(catalog.validationModels(await root()),[]);
  const denied=await read(true);
  assert.equal(denied.available,false);
  assert.deepEqual(denied.models,[]);
});

test('only explicit agy Gemini slugs are display rows, never an execution credential', async () => {
  const rows = geminiRows('Other model\nnot-gemini Other\n gemini-test.3-high    Synthetic (High)\ngemini-test.3-high Dup\ngemini-orchestrator-test\tOrchestrator (Test)\n');
  assert.deepEqual(rows.map(x=>[x.model,x.displayName,x.defaultEffort,x.efforts]),[
    ['gemini-test.3-high','Synthetic (High)',null,[]],['gemini-orchestrator-test','Orchestrator (Test)',null,[]],
  ]);
  let calls=0;
  const c=new RoomCatalog(()=>origin,()=>assert.fail('no Codex fallback'),Date.now,
    async()=>{calls++;if(calls===1)return {models:rows};throw Error('private diagnostic');});
  assert.equal((await c.read('antigravity',root)).models.length,0);
  assert.equal(calls,0);
  assert.equal((await c.read('antigravity',root,true)).models.length,2);
  const failed=await c.read('antigravity',root,true);
  assert.equal(failed.models.length,0);
  assert.doesNotMatch(failed.notice,/private/);
  assert.equal(c.validationModels(await root()).length,0);
  for(const model of [null,rows[0].id,'other']){
    assert.throws(()=>roomModelConfig.parse({mode:'custom',cliId:'antigravity',model}));
    const env={installed:['codex','antigravity'],coordinator:{cliId:'antigravity',model}};
    const blocked=resolveRoomModel({mode:'global'},false,env);
    assert.throws(()=>requireRoomModel(blocked),/Antigravity/);
    assert.equal(blocked.network,false);
    assert.equal(blocked.readOnly,true);
    const explicit=resolveRoomModel({mode:'custom',cliId:'codex'},false,env);
    assert.equal(explicit.error,null);
    assert.equal(resolveRoomModel(undefined,true,env).provider,'codex');
  }
});

test('wire ID takes precedence over another model’s alias, including CLI-specific reasoning levels', async () => {
  const special = {...model('wire'),id:'alias',efforts:[{value:'reported_level'}]};
  const source = new RoomCatalog(()=>origin, async()=>({models:[
    {...model('legacy'),id:'wire'}, special, model('not valid'), model('wire'),
  ]}));
  const reply=await source.read('codex',root,true);
  assert.match(reply.notice,/部分/);
  assert.deepEqual(reply.models.map(r=>r.model),['legacy','wire']);
  const env = {installed:['codex'],models:()=>source.validationModels(process.cwd())};
  const resolve = effort => resolveRoomModel({mode:'custom',cliId:'codex',model:'wire',effort},false,env);
  assert.equal(resolve('reported_level').error,null);
  assert.match(resolve('high').error,/不支持/);
});

test('V2.29.1 fast owner delivery differs from TTL hit and rejects withdrawn identity', async()=>{
  let calls=0;
  const catalog=new RoomCatalog(()=>({...origin,authUnknown:true}), async()=>({models:[model('only-'+ ++calls)]}));
  const read=(owner,wait=false)=>catalog.read('codex',root,false,wait,!wait,{owner});
  assert.ok((await read('a')).pending);
  await new Promise(resolve=>setImmediate(resolve));
  const current=await read('a',true);
  assert.match(current.notice,/本次返回/);
  assert.doesNotMatch(current.notice,/登录状态未知|缓存/);
  assert.match((await read('a',true)).notice,/上次缓存/);
  assert.match((await read('b')).notice,/上次缓存/);
  assert.equal(calls,1);
  catalog.invalidate('codex');
  assert.equal((await read('a',true)).models.length,0);
  assert.equal(calls,1);
});

test('V2.29.1 Antigravity withdrawal shows only the failure, no cached rows or cache suffix',async()=>{
  let failed=false;
  const cat=new RoomCatalog(()=>({...origin,authUnknown:true}),null,Date.now,async()=>{
    if(failed)throw Error('尚未登录，请在程序中自行登录后刷新。');
    return {models:[model('gemini-real')]};
  });
  const run=()=>cat.read('antigravity',root,true);
  const success=await run();
  assert.equal(success.models.length,1);
  assert.doesNotMatch(success.notice,/登录状态未知/);
  failed=true;
  const failure=await run();
  assert.ok(failure.loginRequired);
  assert.match(failure.notice,/尚未登录/);
  assert.doesNotMatch(failure.notice,/缓存|登录状态未知/);
  assert.deepEqual(failure.models,[]);
  assert.ok(cat.dispatchIssue(await root(),'antigravity','gemini-real',null));
});

test('R04 agy sign-out belongs to the scope, program and login, unlike transient failure',async()=>{
  let identity={...origin,authVersion:1}, calls=0;
  const cat=new RoomCatalog(()=>identity,null,Date.now,async()=>{
    calls++;
    if(calls===1)throw Error('timeout');
    if(calls===2)throw Error('尚未登录，请在程序中自行登录后刷新。');
    return {models:[model('gemini-current')]};
  });
  const query=(cwd=root)=>cat.read('antigravity',cwd,true);
  assert.match((await query()).notice,/超时/);
  assert.equal(cat.agySignedOut(await root()),false);
  assert.ok((await query()).loginRequired);
  assert.equal(cat.agySignedOut(await root()),true);
  assert.equal(cat.agySignedOut(await second()),false);
  for(const [refresh,discover] of [[false,false],[false,true],[true,false]]){
    const denied=await cat.read('antigravity',root,refresh,false,discover);
    assert.ok(denied.loginRequired);
    assert.deepEqual(denied.models,[]);
  }
  assert.equal(calls,2);
  assert.equal((await query(second)).models.length,1);
  identity={...identity,programId:'b'};
  assert.equal(cat.agySignedOut(await root()),false);
  identity={...origin,authVersion:2};
  assert.equal(cat.agySignedOut(await root()),false);
  assert.equal((await query()).models.length,1);
  assert.equal(calls,4);
});

test('R04 agy revocation spans successive results, not projects or later authorization',async()=>{
  let current={...origin,version:'1.6.7',authVersion:1,inputStamp:'env-1'};
  let failure=false,hold;
  const withdrawn=[];
  const cat=new RoomCatalog(()=>current,null,Date.now,async()=>{
    if(hold)await hold;
    if(failure)throw Error('尚未登录，请在程序中自行登录后刷新。');
    return {models:[model('gemini-current')]};
  },key=>{if(key)withdrawn.push(key);});
  const read=(resolve=root)=>cat.read('antigravity',resolve,true);
  const a=await read(),other=await read(second),b=await read();
  assert.ok(a.withdrawalKey&&a.scopeKey);
  assert.notEqual(a.scopeKey,b.scopeKey);
  assert.equal(a.withdrawalKey,b.withdrawalKey);
  assert.notEqual(a.withdrawalKey,other.withdrawalKey);
  failure=true;
  assert.ok((await read()).loginRequired);
  assert.deepEqual(withdrawn,[a.withdrawalKey]);
  const passive=await cat.read('antigravity',second);
  assert.equal(passive.scopeKey,other.scopeKey);
  assert.equal(passive.models.length,1);
  failure=false;
  for(const patch of [{authVersion:2},{programId:'b'},{version:'1.6.8'},{inputStamp:'env-2'}]){
    const prior=await read(second);
    let release;
    hold=new Promise(resolve=>{release=resolve;});
    const pending=read(second);
    await new Promise(resolve=>setImmediate(resolve));
    current={...current,...patch};
    hold=undefined;
    const next=await read(second);
    assert.notEqual(prior.withdrawalKey,next.withdrawalKey);
    assert.ok(!withdrawn.includes(next.withdrawalKey));
    failure=true;
    release();
    assert.deepEqual((await pending).models,[]);
    assert.deepEqual(withdrawn,[a.withdrawalKey]);
    assert.equal((await cat.read('antigravity',second)).scopeKey,next.scopeKey);
    failure=false;
  }
  await cat.dispose();
});
