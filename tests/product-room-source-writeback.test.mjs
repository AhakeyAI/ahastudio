import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {ControlledApply} from '../dist-electron/product-room/controlled-apply.js'
const sha=x=>createHash('sha256').update(x).digest('hex')
async function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'room-source-synthetic-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const source=join(root,'synthetic-original'),copy=join(root,'private-copy')
  mkdirSync(join(source,'src'),{recursive:true})
  writeFileSync(join(source,'index.html'),'before')
  writeFileSync(join(source,'src/main.js'),'old')
  const base=new Map([['index.html',Buffer.from('before')],['src/main.js',Buffer.from('old')]])
  const c=new ControlledApply(copy),digest='a'.repeat(64)
  await c.prepare('web',base,digest,[
    {file:'index.html',created:false,parts:[{before:'before',after:'after'}]},
    {file:'src/main.js',created:false,parts:[{before:'old',after:'new'}]}
  ],[
    {fileId:sha('index.html'),before:sha('before'),after:sha('after')},
    {fileId:sha('src/main.js'),before:sha('old'),after:sha('new')}
  ],source)
  await c.publish('web',c.grant('web',digest),digest)
  await c.accept('web')
  return {c,source,copy}
}
test('synthetic original writeback has separate one-time grant and survives restart',async t=>{
  const {c,source,copy}=await fixture(t)
  assert.equal(readFileSync(join(source,'index.html'),'utf8'),'before')
  const {token,plan}=c.grantSource('web')
  assert.equal(plan.source,source)
  assert.equal((await c.writeSource('web',token)).state,'written')
  assert.equal(readFileSync(join(source,'index.html'),'utf8'),'after')
  assert.equal(new ControlledApply(copy).sourceStatus('web').state,'written')
  await assert.rejects(c.writeSource('web',token),/授权已失效/)
  assert.throws(()=>c.grantSource('web'),/已有原目录写回记录/)
})
test('changed synthetic original rejects writeback without changing other files',async t=>{
  const {c,source}=await fixture(t)
  writeFileSync(join(source,'src/main.js'),'user edit')
  assert.throws(()=>c.grantSource('web'),/原目录基线或文件已变化/)
  assert.equal(readFileSync(join(source,'index.html'),'utf8'),'before')
  assert.equal(c.sourceStatus('web'),null)
})
test('interrupted synthetic writeback preserves mixed files and refuses replay',async t=>{
  const {c,source,copy}=await fixture(t)
  const faulted=new ControlledApply(copy,undefined,point=>{if(point==='source-file:index.html')throw Error('injected stop')})
  const {token}=faulted.grantSource('web')
  await assert.rejects(faulted.writeSource('web',token),/injected stop/)
  assert.equal(readFileSync(join(source,'index.html'),'utf8'),'after')
  assert.equal(readFileSync(join(source,'src/main.js'),'utf8'),'old')
  assert.equal(new ControlledApply(copy).sourceStatus('web').state,'needs-check')
  await assert.rejects(faulted.writeSource('web',token),/授权已失效/)
  assert.throws(()=>faulted.grantSource('web'),/已有原目录写回记录/)
})

test('real Profile accepts source writeback receipt and later writes, rejects invalid keys',async t=>{
  const {c,copy}=await fixture(t)
  const {openProfile}=await import('../dist-electron/persistence/sqlite/client.js')
  const {RoomDocuments}=await import('../dist-electron/product-room/documents.js')
  const profileRoot=join(copy,'profile')
  const profile=await openProfile(profileRoot)
  const docs=await RoomDocuments.load(profile.appState,async()=>{})
  try{
    docs.put('catalog',{version:1})
    const source=new ControlledApply(copy,undefined,undefined,async journal=>{
      docs.put('c2-source-writeback:'+journal.roomId,journal)
      await docs.flush()
    })
    await source.writeSource('web',source.grantSource('web').token)
    assert.equal(docs.get('c2-source-writeback:web').phase,'written')
    docs.put('preferences',{afterWriteback:true})
    await docs.flush()
    assert.equal(docs.get('preferences').afterWriteback,true)
    const before=await profile.appState.readProductRooms()
    await assert.rejects(profile.appState.saveProductRooms(before.revision,[['c2-source-writeback:../bad',{}]]),/Invalid discussion key/)
    assert.equal((await profile.appState.readProductRooms()).revision,before.revision)
  }finally{await docs.close();await profile.close()}
  const reopened=await openProfile(profileRoot)
  try{
    const restored=await RoomDocuments.load(reopened.appState,async()=>{})
    assert.equal(restored.get('c2-source-writeback:web').phase,'written')
    assert.equal(restored.get('preferences').afterWriteback,true)
    await restored.close()
  }finally{await reopened.close()}
})
test('source initially without HEAD refuses a newly initialized Git HEAD',async t=>{
  const {c,source}=await fixture(t)
  const {execFileSync}=await import('node:child_process')
  execFileSync('git',['init','-q'],{cwd:source})
  execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@invalid','add','.'],{cwd:source})
  execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@invalid','commit','-qm','new head'],{cwd:source})
  assert.throws(()=>c.grantSource('web'),/HEAD 已变化/)
  assert.equal(readFileSync(join(source,'index.html'),'utf8'),'before')
})
test('second accepted round directs source delivery to Patch',async t=>{
  const {c}=await fixture(t)
  const first=new Map([['index.html',Buffer.from('before')],['src/main.js',Buffer.from('old')]])
  const next=c.output('web',first),digest='b'.repeat(64)
  await c.prepare('web',next,digest,[{file:'index.html',created:false,parts:[{before:'after',after:'newer'}]}],
    [{fileId:sha('index.html'),before:sha('after'),after:sha('newer')}])
  await c.publish('web',c.grant('web',digest),digest)
  await c.accept('web')
  assert.throws(()=>c.sourcePlan('web'),/多轮变更请导出 Patch/)
  assert.match(c.patch('web'),/index.html/)
})
test('pure reverted archive does not count as a prior source writeback round',async t=>{
  const {c}=await fixture(t)
  await c.reverse('web',c.grantReverse('web'))
  const base=new Map([['index.html',Buffer.from('before')],['src/main.js',Buffer.from('old')]])
  const digest='c'.repeat(64)
  await c.prepare('web',base,digest,[{file:'index.html',created:false,parts:[{before:'before',after:'second'}]}],
    [{fileId:sha('index.html'),before:sha('before'),after:sha('second')}])
  await c.publish('web',c.grant('web',digest),digest)
  await c.accept('web')
  assert.deepEqual(c.sourcePlan('web').files,['index.html'])
})
