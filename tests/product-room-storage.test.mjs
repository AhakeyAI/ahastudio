import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,truncateSync,rmSync,statSync,utimesSync,existsSync,readFileSync,writeFileSync,symlinkSync,unlinkSync,readdirSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {protectedVersions} from '../room-a/protected-versions.mjs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {ArtifactVersionManager} from '../dist-electron/product-room/versions.js'

const sha=x=>createHash('sha256').update(x).digest('hex')
test('content objects deduplicate, protected references survive reclaim and preview consumes once',t=>{
  const root=mkdtempSync(join(tmpdir(),'room-store-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=new ArtifactVersionManager(root)
  const content=Buffer.from('<html>synthetic</html>')
  const files=new Map([['index.html',content]])
  const kept=store.capture('p-11111111-1111-1111-1111-111111111111',files)
  const old=store.capture('p-22222222-2222-2222-2222-222222222222',files)
  const object=join(root,'objects','sha256',sha(content).slice(0,2),sha(content))
  assert.equal(statSync(object).ino,statSync(join(kept.path,'index.html')).ino)
  assert.equal(statSync(object).ino,statSync(join(old.path,'index.html')).ino)
  const stale=new Date(Date.now()-9*86400000)
  utimesSync(join(kept.path,'manifest.json'),stale,stale)
  utimesSync(join(old.path,'manifest.json'),stale,stale)
  // The manifest time governs grace, so simulate an old immutable version manifest.
  for(const row of [kept,old]){
    const manifest=join(row.path,'manifest.json')
    const entry=JSON.parse(readFileSync(manifest,'utf8'))
    entry.time=stale.getTime()
    // This test changes metadata only, never the immutable object.
    writeFileSync(manifest,JSON.stringify(entry))
  }
  const preview=store.previewReclaim('p-22222222-2222-2222-2222-222222222222',new Set(),86400000)
  assert.equal(preview.candidates.length,1)
  const result=store.reclaimPreview(preview.token,'p-22222222-2222-2222-2222-222222222222',new Set(),86400000)
  assert.equal(result.versions,1)
  assert.equal(existsSync(object),true)
  assert.equal(store.open('p-11111111-1111-1111-1111-111111111111',kept.id).files.get('index.html').toString(),content.toString())
  assert.throws(()=>store.reclaimPreview(preview.token,'p-22222222-2222-2222-2222-222222222222',new Set(),86400000))
})
test('reclaim preview preserves an explicitly referenced version',t=>{
  const root=mkdtempSync(join(tmpdir(),'room-store-ref-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=new ArtifactVersionManager(root),kind='p-33333333-3333-3333-3333-333333333333'
  const kept=store.capture(kind,new Map([['index.html',Buffer.from('current')]]))
  const old=store.capture(kind,new Map([['index.html',Buffer.from('old')]]))
  for(const row of [kept,old]){
    const path=join(row.path,'manifest.json'),entry=JSON.parse(readFileSync(path,'utf8'))
    entry.time=Date.now()-9*86400000;writeFileSync(path,JSON.stringify(entry))
  }
  const preview=store.previewReclaim(kind,new Set([kept.id]),86400000)
  assert.deepEqual(preview.protected.map(v=>v.id),[kept.id])
  assert.deepEqual(preview.candidates.map(v=>v.id),[old.id])
  assert.throws(()=>store.reclaimPreview(preview.token,kind,new Set([kept.id,old.id]),86400000),/引用已变化/)
  assert.equal(store.open(kind,old.id).files.get('index.html').toString(),'old')
})

test('object quota pauses a new capture before creating a version',t=>{
  const root=mkdtempSync(join(tmpdir(),'room-store-quota-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=new ArtifactVersionManager(root)
  const id='f'.repeat(64),dir=join(root,'objects','sha256','ff')
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(dir,id),'')
  truncateSync(join(dir,id),1024*1024*1024)
  assert.throws(()=>store.capture('p-44444444-4444-4444-4444-444444444444',new Map([['index.html',Buffer.from('new')]])),/空间不足/)
  assert.equal(store.list('p-44444444-4444-4444-4444-444444444444').length,0)
})
test('orphan object grace starts when first observed and reclaim tokens are isolated by kind',t=>{
  const root=mkdtempSync(join(tmpdir(),'room-orphan-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=new ArtifactVersionManager(root)
  const kinds=['p-55555555-5555-5555-5555-555555555555','p-66666666-6666-6666-6666-666666666666']
  const content=Buffer.from('<html>orphan</html>')
  for(const kind of kinds){
    const version=store.capture(kind,new Map([['index.html',content]]))
    const manifest=join(version.path,'manifest.json')
    const record=JSON.parse(readFileSync(manifest,'utf8'))
    record.time=Date.now()-9*86400000
    writeFileSync(manifest,JSON.stringify(record))
  }
  const object=join(root,'objects','sha256',sha(content).slice(0,2),sha(content))
  const stale=new Date(Date.now()-10*86400000)
  utimesSync(object,stale,stale)
  const previews=kinds.map(kind=>store.previewReclaim(kind,new Set(),86400000))
  for(let i=0;i<kinds.length;i++)assert.equal(store.reclaimPreview(previews[i].token,kinds[i],new Set(),86400000).versions,1)
  assert.equal(existsSync(object),true)
  const ledger=join(root,'objects','orphans.json')
  const times=JSON.parse(readFileSync(ledger,'utf8'))
  assert.equal(typeof times[sha(content)],'number')
  times[sha(content)]=Date.now()+9*86400000
  writeFileSync(ledger,JSON.stringify(times))
  const future=store.previewReclaim(kinds[0],new Set(),86400000)
  assert.equal(store.reclaimPreview(future.token,kinds[0],new Set(),86400000).objects,0)
  assert.ok(JSON.parse(readFileSync(ledger,'utf8'))[sha(content)]<=Date.now())
  times[sha(content)]=Date.now()-8*86400000
  writeFileSync(ledger,JSON.stringify(times))
  const final=store.previewReclaim(kinds[0],new Set(),86400000)
  assert.equal(store.reclaimPreview(final.token,kinds[0],new Set(),86400000).objects,1)
  assert.equal(existsSync(object),false)
})
test('malformed orphan ledger is backed up and restarts grace, while linked ledger blocks reclaim',t=>{
  const root=mkdtempSync(join(tmpdir(),'room-orphan-invalid-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const store=new ArtifactVersionManager(root),kind='p-77777777-7777-7777-7777-777777777777'
  const bytes=Buffer.from('<html>keep</html>'),version=store.capture(kind,new Map([['index.html',bytes]]))
  const manifest=join(version.path,'manifest.json'),entry=JSON.parse(readFileSync(manifest,'utf8'))
  entry.time=Date.now()-9*86400000;writeFileSync(manifest,JSON.stringify(entry))
  const object=join(root,'objects','sha256',sha(bytes).slice(0,2),sha(bytes))
  const ledger=join(root,'objects','orphans.json')
  for(const invalid of ['{broken','[]',JSON.stringify({[sha(bytes)]:-1})]){
    writeFileSync(ledger,invalid)
    const preview=store.previewReclaim(kind,new Set(),86400000)
    assert.equal(store.reclaimPreview(preview.token,kind,new Set(),86400000).objects,0)
    assert.equal(existsSync(object),true)
    assert.ok(readdirSync(join(root,'objects')).some(name=>name.startsWith('orphans-corrupt-')))
    assert.equal(typeof JSON.parse(readFileSync(ledger,'utf8'))[sha(bytes)],'number')
  }
  unlinkSync(ledger)
  const target=join(root,'linked-ledger.json')
  writeFileSync(target,'{}')
  symlinkSync(target,ledger)
  const preview=store.previewReclaim(kind,new Set(),86400000)
  assert.throws(()=>store.reclaimPreview(preview.token,kind,new Set(),86400000),/路径异常/)
  assert.equal(existsSync(object),true)
})
test('failed atomic orphan replacement keeps the prior ledger readable and object intact',t=>{
  const root=mkdtempSync(join(tmpdir(),'room-orphan-atomic-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const kind='p-88888888-8888-8888-8888-888888888888'
  const store=new ArtifactVersionManager(root),bytes=Buffer.from('<html>atomic</html>')
  const version=store.capture(kind,new Map([['index.html',bytes]]))
  const manifest=join(version.path,'manifest.json'),entry=JSON.parse(readFileSync(manifest,'utf8'))
  entry.time=Date.now()-9*86400000;writeFileSync(manifest,JSON.stringify(entry))
  const initial=store.previewReclaim(kind,new Set(),86400000)
  store.reclaimPreview(initial.token,kind,new Set(),86400000)
  const ledger=join(root,'objects','orphans.json'),before=readFileSync(ledger,'utf8')
  const object=join(root,'objects','sha256',sha(bytes).slice(0,2),sha(bytes))
  const faulty=new ArtifactVersionManager(root,stage=>{if(stage==='before-orphan-rename')throw Error('injected replacement failure')})
  const preview=faulty.previewReclaim(kind,new Set(),86400000)
  assert.throws(()=>faulty.reclaimPreview(preview.token,kind,new Set(),86400000),/injected replacement failure/)
  assert.equal(readFileSync(ledger,'utf8'),before)
  assert.equal(existsSync(object),true)
})
test('disk C2 WAL and baseline protect referenced versions after UI state is gone',t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'room-disk-wal-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const room=join(root,'c2','web');mkdirSync(room,{recursive:true})
  const wal='a'.repeat(64),baseline='b'.repeat(64)
  writeFileSync(join(room,'journal.json'),JSON.stringify({version:wal}))
  writeFileSync(join(room,'baseline.json'),JSON.stringify({version:baseline}))
  const catalog={db:{},documents:{keys:()=>[],get:()=>null}}
  const surfaces={latest:{},pool:new Map()}
  const ids=protectedVersions(catalog,surfaces,{folder:root})
  assert.equal(ids.has(wal),true)
  assert.equal(ids.has(baseline),true)
})
