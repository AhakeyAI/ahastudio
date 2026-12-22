import {execFileSync} from 'node:child_process'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,realpathSync,rmSync,mkdirSync,readFileSync,writeFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Catalog} from '../dist-electron/product-room/catalog.js'
import {History,digest} from '../dist-electron/product-room/history.js'
import {RoomDocuments} from '../dist-electron/product-room/documents.js'
import {openProfile} from '../dist-electron/persistence/sqlite/client.js'
import {ArtifactVersionManager,fingerprint} from '../dist-electron/product-room/versions.js'
import {ProductRoomService} from '../dist-electron/product-room/service.js'
import {commands,requests,channels,reads,frameSchema} from '../dist-electron/product-room/commands.js'
import {candidateDigest,freezeChange,reconcileChange,editPlan} from '../dist-electron/product-room/changes.js'
import {registerRoomIpc} from '../dist-electron/product-room/ipc.js'
import {ControlledApply} from '../dist-electron/product-room/controlled-apply.js'
import {ipcMain,dialog} from 'electron'

function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'aha-产品讨论-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const profileRoot=join(root,'profiles','discussion'),previous=join(root,'product-rooms-v2')
  const archive=new ArtifactVersionManager(join(root,'versions'))
  const folder=join(profileRoot,'products')
  const open=()=>Catalog.open(folder,archive,{profileRoot,previous})
  return {folder,archive,open,previous,profileRoot}
}

test('B2 migration imports only room-owned records once, preserves consent and isolates the new SQLite identities',async t=>{
  const {folder,open,previous,profileRoot}=fixture(t)
  mkdirSync(join(previous,'products'),{recursive:true})
  const id=randomUUID(), oldWs='ws_111111111111',asset=Buffer.from('public-sample'),imageKey=digest(asset)
  const turn={id:randomUUID(),seq:1,time:Date.now(),status:'complete',question:'可以保留吗',answer:'保留',focusRef:'focus'}
  const topic={version:2,id,kind:'web',created:1,updated:2,turns:[turn],focuses:{focus:{token:'focus',label:'test',items:[],buildId:'v',saved:Date.now(),imageKey}},
    evidence:{},session:{generation:1,threadId:'expired',delivered:['old'],volume:1}}
  const catalog={version:1,active:'web',projects:[],products:[
    {id:'web',title:'售票页',type:'Web',project:'tickets',ws:oldWs,source:false,
      members:{'guest-1':{id:'wsa_12345678abcd',handle:'guest-1',name:'小雪',role:'测试',aliases:[]}}},
    {id:'desktop',title:'工作台',type:'Electron',project:'studio',lastKey:digest('old')}]}
  const original=JSON.stringify(topic),file=join(previous,id+'.json')
  writeFileSync(file,original)
  writeFileSync(join(previous,'products','catalog.json'),JSON.stringify(catalog))
  writeFileSync(join(previous,'preferences.json'),JSON.stringify({keepDays:30,active:{web:id},sources:{web:false}}))
  mkdirSync(join(previous,'images'))
  writeFileSync(join(previous,'images',imageKey+'.png'),asset)
  const first=await open()
  const history=new History(folder,first.documents)
  const ws=first.product('web').ws
  assert.notEqual(ws,oldWs)
  assert.equal(first.product('web').members['guest-1'].name,'小雪')
  assert.equal(first.product('desktop').lastKey,undefined)
  assert.equal(first.store.getWorkstream(ws).autonomy.memberCeiling.permission.readOnly,true)
  assert.equal(history.current('web').session.threadId,undefined)
  assert.equal(history.settings.sources.web,false)
  assert.equal(history.page(history.current('web')).rows[0].image,'data:image/png;base64,'+asset.toString('base64'))
  assert.equal(readFileSync(file,'utf8'),original)
  await first.close()
  for(const name of ['runtime.db','app-state.db'])assert.ok(existsSync(join(profileRoot,name)))
  writeFileSync(file,'bad content left behind')
  const again=await open()
  try{
    const restored=new History(folder,again.documents)
    assert.equal(again.product('web').ws,ws)
    assert.equal(restored.current('web').turns[0].answer,'保留')
    assert.equal(readFileSync(file,'utf8'),'bad content left behind')
    assert.equal(existsSync(join(folder,id+'.json')),false)
  }finally{await again.close()}
})

test('SQLite revision conflicts fence future writes, even if a second owner has a cached document',async t=>{
  const {profileRoot}=fixture(t)
  const profile=await openProfile(profileRoot)
  try{
    const a=await RoomDocuments.load(profile.appState,async()=>{})
    const b=await RoomDocuments.load(profile.appState,async()=>{})
    a.put('catalog',{version:1})
    await a.flush()
    b.put('catalog',{version:2})
    await assert.rejects(b.flush())
    assert.throws(()=>b.put('catalog',{}))
    assert.equal((await profile.appState.readProductRooms()).entries[0][1].version,1)
  }finally{await profile.close()}
})

test('unknown room format fails before replacing the current catalog or touching its source',async t=>{
  const {open,previous}=fixture(t)
  mkdirSync(join(previous,'products'),{recursive:true})
  const path=join(previous,'products','catalog.json')
  const raw=JSON.stringify({version:99,active:'web',products:[],projects:[]})
  writeFileSync(path,raw)
  await assert.rejects(open())
  assert.equal(readFileSync(path,'utf8'),raw)
})

test('queue releases failures, rejects stale ABA generations and old documents, and lets a different room run',async()=>{
  let state={roomId:'web',conversationId:'1',focusRef:'x',viewKey:'A',documentId:'doc'}
  const traces=[],service=new ProductRoomService(()=>state,e=>traces.push(e))
  const lease=service.capture()
  await assert.rejects(service.run(lease,()=>{throw Error('bad')}))
  assert.equal(await service.run(lease,()=>41),41)
  let unlock
  const blocking=service.run(lease,()=>new Promise(r=>{unlock=r}))
  await new Promise(r=>setImmediate(r))
  const stale=service.run(lease,()=>assert.fail('stale command'))
  service.invalidate()
  state={...state,roomId:'desktop'}
  assert.equal(await service.run(service.capture(),()=>42),42)
  state={...state,roomId:'web'}
  unlock()
  await blocking
  await assert.rejects(stale,/已变化/)
  const latest=service.capture()
  state={...state,documentId:'new'}
  assert.equal(service.valid(latest),false)
  assert.ok(traces.some(e=>e.phase==='stale'&&e.traceId===lease.traceId))
})
test('plan confirmation serializes per product while generation and cancellation stay outside the queue',async()=>{
  const scope='scene',service=new ProductRoomService(()=>({roomId:'web',conversationId:'topic',viewKey:'view',focusRef:'focus'}))
  const entered=[],release=[]
  const unregister=registerRoomIpc({trusted:()=>true,scope:()=>scope,service,
    command:async()=>{},read:()=>{},flush:async()=>{},badFrame:()=>{},frame:()=>{},error:()=>{},
    host:async op=>{entered.push(op);if(op==='plan-confirm')await new Promise(resolve=>release.push(resolve));return op}})
  try{
    const call=(op,value)=>ipcMain.handlers.get('room:host:'+op)({}, {scope,value})
    const confirm={id:randomUUID(),revision:1,hash:'0'.repeat(64)}
    const first=call('plan-confirm',confirm)
    const second=call('plan-confirm',confirm)
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(entered,['plan-confirm'])
    assert.equal(await call('plan-cancel',{id:confirm.id}),'plan-cancel')
    assert.equal(await call('plan-generate',{id:confirm.id,revision:0,feedback:''}),'plan-generate')
    release.shift()()
    await first
    await new Promise(resolve=>setImmediate(resolve))
    assert.deepEqual(entered,['plan-confirm','plan-cancel','plan-generate','plan-confirm'])
    release.shift()()
    await second
  }finally{unregister()}
})

test('C2 IPC requires a native top-level confirmation and publishes only into the private copy',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'room-c2-ipc-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const original=join(dir,'original');mkdirSync(original);writeFileSync(join(original,'index.html'),'old')
  const base=new Map([['index.html',Buffer.from('old')]]),digestValue='a'.repeat(64)
  const service=new ProductRoomService(()=>({roomId:'web',conversationId:'topic',viewKey:'view',focusRef:'focus'}))
  const context=()=>({roomId:'web',base,digest:digestValue,origin:original,summary:'synthetic change',risks:['check display'],
    edits:[{file:'index.html',created:false,parts:[{before:'old',after:'new'}]}],
    images:[{fileId:digest('index.html'),before:digest('old'),after:digest('new')}]})
  let published,dialogs=0;const preloads=[]
  const oldDialog=dialog.showMessageBox
  const unregister=registerRoomIpc({trusted:()=>true,scope:()=> 'scene',service,
    command:async()=>{},read:()=>{},flush:async()=>{},badFrame:()=>{},frame:()=>{},error:()=>{},host:async()=>{},
    c2:{root:join(dir,'private'),context,roomId:()=> 'web',ready:()=>true,base:()=>base,origin:()=>original,
      record:async()=>{},recordSource:async()=>{},archive:{},protectedVersions:()=>new Set(),viewId:()=>fingerprint(base),check:async()=>{},preloadVersion:async(id,files)=>{preloads.push([id,[...files.keys()]]);return "preview"},published:async (_id,_view,files)=>{published=files},reverted:async()=>{}}})
  try{
    const call=(frame=true)=>ipcMain.handlers.get('room:host:c2-apply')({sender:{mainFrame:{}},senderFrame:frame?null:{}},{scope:'scene',value:{digest:digestValue}})
    dialog.showMessageBox=async()=>{dialogs++;return {response:0}}
    assert.equal((await call()).error,'仅主窗口可发起写入授权')
    const event={sender:{mainFrame:{} }};event.senderFrame=event.sender.mainFrame
    const invoke=()=>ipcMain.handlers.get('room:host:c2-apply')(event,{scope:'scene',value:{digest:digestValue}})
    assert.deepEqual(await invoke(),{cancelled:true})
    assert.equal(readFileSync(join(original,'index.html'),'utf8'),'old')
    dialog.showMessageBox=async()=>{dialogs++;return {response:1}}
    const result=await invoke()
    assert.equal(result.status.state,'verify-build')
    assert.equal(published.get('index.html').toString(),'new')
    assert.equal(readFileSync(join(original,'index.html'),'utf8'),'old')
    assert.equal(dialogs,2)
    const callHost=op=>ipcMain.handlers.get('room:host:'+op)(event,{scope:'scene',value:undefined})
    assert.equal((await callHost('c2-rebuild')).state,'verify-build')
    assert.equal((await callHost('c2-reverse')).state,'reverted')
    assert.deepEqual(preloads.map(([id])=>id),['web','web','web'])
  }finally{dialog.showMessageBox=oldDialog;unregister()}
})

test('C2 file journal and SQLite phase receipt survive a Profile restart',async t=>{
  const {folder,open}=fixture(t),catalog=await open()
  const base=new Map([['index.html',Buffer.from('before')]]),digestValue='b'.repeat(64)
  const c=new ControlledApply(join(folder,'c2'),async journal=>{
    catalog.documents.put('c2-execution:web',journal)
    await catalog.flush()
  })
  try{
    await c.prepare('web',base,digestValue,[{file:'index.html',created:false,parts:[{before:'before',after:'after'}]}],
      [{fileId:digest('index.html'),before:digest('before'),after:digest('after')}])
    await c.publish('web',c.grant('web',digestValue),digestValue)
  }finally{await catalog.close()}
  const reopened=await open()
  try{
    assert.equal(reopened.documents.get('c2-execution:web').phase,'written')
    assert.equal(new ControlledApply(join(folder,'c2')).status('web').state,'verify-build')
  }finally{await reopened.close()}
})

test('room IPC refuses unknown fields, unsafe filenames, role upgrades and oversized voice frames',()=>{
  const id=randomUUID()
  const question={id,roomId:id,version:digest('a'),question:'怎么计算',token:'unselected',scene:'live'}
  assert.ok(commands.ask.safeParse(question).success)
  for(const extra of [{role:'main'},{to:'root'},{jobId:id},{source:'voice'},{authorize:true}])
    assert.ok(!commands.ask.safeParse({...question,...extra}).success)
  for(const file of ['.env','a/../secret','/a','a\\b','x:\\b'])
    assert.ok(!requests.file.safeParse({active:'web',version:id,file}).success)
  assert.ok(!reads.page.safeParse({id,query:'',before:-1}).success)
  assert.ok(!frameSchema.safeParse([id,1,new ArrayBuffer(16388)]).success)
  assert.ok(!Object.values(channels).some(group=>Object.keys(group).some(key=>/execute|grant|patch/.test(key))))
})

test('review binds candidate, exact scope, images and run proof; recovery never reapplies an edit',()=>{
  const slotId=randomUUID(),changeId=randomUUID(),rangeId='e111111111111'
  const scope={projectId:'tickets',artifactId:'web',roomId:'web',conversationId:randomUUID(),workstreamId:'ws_1',
    runId:randomUUID(),documentId:randomUUID(),viewKey:'view',buildId:digest('before'),focusRef:'focus',generation:1,
    taskId:'TASK-1',taskRevision:1,memberId:'wsa_1',sourcePolicyVersion:1}
  const plan={goal:'第二张半价',edits:[{op:'replace',rangeId,replacement:'new'},{op:'create',slotId,content:'test'}]}
  const images=[{fileId:'a',before:digest('old'),after:digest('new'),editIds:[rangeId]},
    {fileId:'b',before:null,after:digest('test'),editIds:[slotId]}]
  const profile={kind:'builtin-web',configDigest:digest('profile')}
  const c={version:1,changeId,revision:1,scope,plan,profile,images,usesTypescript:true,acceptance:['三张 495 元']}
  const proof={candidateDigest:candidateDigest(c),baseBuildId:scope.buildId,configDigest:profile.configDigest,
    syntax:'pass',build:'pass',typecheck:'pass',candidateBuildId:digest('after'),reportDigest:digest('report')}
  const frozen=freezeChange(c,proof,scope)
  assert.equal(frozen.digest,freezeChange(c,proof,{...scope}).digest)
  assert.throws(()=>freezeChange({...c,revision:2},proof,scope))
  assert.throws(()=>freezeChange(c,proof,{...scope,taskRevision:2}))
  assert.throws(()=>freezeChange(c,{...proof,typecheck:'not-applicable'},scope))
  assert.throws(()=>freezeChange(c,{...proof,build:'error'},scope))
  assert.throws(()=>freezeChange(c,{...proof,configDigest:digest('other')},scope))
  assert.throws(()=>editPlan.parse({...plan,edits:[{...plan.edits[0],path:'source.ts'}]}))
  assert.throws(()=>candidateDigest({...c,images:images.slice(0,1)}))
  const wal={version:1,executionId:randomUUID(),mutationId:randomUUID(),phase:'writing',scope,images,changeId,revision:1,frozenDigest:frozen.digest}
  const seen=new Map([['a',images[0].before],['b',null]])
  assert.equal(reconcileChange(wal,seen),'untouched')
  seen.set('a',images[0].after)
  assert.equal(reconcileChange(wal,seen),'needs-check')
  seen.set('b',images[1].after)
  assert.equal(reconcileChange(wal,seen),'verify-build')
  assert.equal(reconcileChange({...wal,phase:'accepted'},seen),'accepted')
  seen.delete('a')
  assert.equal(reconcileChange(wal,seen),'needs-check')
})

test('published IPC table and offline guide match the compiled schemas and source text',()=>{
  execFileSync(process.execPath,['scripts/product-room-ipc.mjs','--check'])
  execFileSync(process.execPath,['scripts/product-room-guide.mjs','--check'])
})

test('C2 reclaim waits behind same-product work and rejects a switched lease',async t=>{
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'room-c2-queue-')))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  let roomId='web',scene='web',calls=0,release
  const service=new ProductRoomService(()=>({roomId,conversationId:'topic',viewKey:scene,focusRef:'focus'}))
  const hold=new Promise(resolve=>release=resolve)
  const unregister=registerRoomIpc({trusted:()=>true,scope:()=>scene,service,
    command:async()=>{},read:()=>{},flush:async()=>{},badFrame:()=>{},frame:()=>{},error:()=>{},host:async()=>{},
    c2:{root:join(dir,'private'),context:()=>{throw Error('unused')},roomId:()=>roomId,viewId:()=>'',ready:()=>false,
      base:()=>new Map(),origin:()=>null,record:async()=>{},recordSource:async()=>{},check:async()=>{},preloadVersion:async()=>"preview",published:async()=>{},reverted:async()=>{},
      archive:{reclaimPreview:()=>{calls++;return {versions:0,objects:0}}},protectedVersions:()=>new Set()}})
  try{
    const blocker=service.run(service.capture(),()=>hold)
    const event={sender:{mainFrame:{}}};event.senderFrame=event.sender.mainFrame
    const invoke=()=>ipcMain.handlers.get('room:host:c2-space-reclaim')(event,{scope:scene,value:{token:randomUUID()}})
    const queued=invoke()
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(calls,0)
    release();await blocker;await queued
    assert.equal(calls,1)
    let releaseAgain
    const holdAgain=new Promise(resolve=>releaseAgain=resolve)
    const blockerAgain=service.run(service.capture(),()=>holdAgain)
    await new Promise(resolve=>setImmediate(resolve))
    const stale=invoke()
    roomId='p-'+randomUUID();scene='next';service.invalidate()
    releaseAgain();await blockerAgain
    assert.match((await stale).error,/讨论现场已变化/)
    assert.equal(calls,1)
  }finally{unregister()}
})
