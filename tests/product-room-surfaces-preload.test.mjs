import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ArtifactVersionManager} from '../dist-electron/product-room/versions.js'

test('real Surfaces instance keeps Electron preload path while preloading a new version',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'room-surfaces-preload-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const archive=new ArtifactVersionManager(root)
  process.env.ROOM_ARCHIVE=root
  process.env.ROOM_WEB=archive.capture('web',new Map([['room-a/tickets.html',Buffer.from('<html>old</html>')]])).id
  process.env.ROOM_DESKTOP=archive.capture('desktop',new Map([['index.html',Buffer.from('<html>desk</html>')]])).id
  process.env.ROOM_WORKBENCH=process.env.ROOM_DESKTOP
  const {Surfaces}=await import('../room-a/surfaces.mjs')
  const script=join(root,'synthetic-preload.cjs')
  const surfaces=new Surfaces({contentView:{addChildView(){}}},script,()=>{})
  assert.equal(surfaces.preload,script)
  let prepared=0,loaded=0
  surfaces.prepare=async(kind,row)=>{prepared++;return {kind,id:row.id,key:row.key}}
  surfaces.load=async()=>{loaded++}
  const id=await surfaces.preloadVersion('web',new Map([['room-a/tickets.html',Buffer.from('<html>new</html>')]]))
  assert.equal(archive.open('web',id).files.get('room-a/tickets.html').toString(),'<html>new</html>')
  assert.equal(prepared,1)
  assert.equal(loaded,1)
  assert.equal(surfaces.preload,script)
})
test('failed preloading drops a newly prepared surface',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'room-surfaces-failed-preload-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const archive=new ArtifactVersionManager(root)
  process.env.ROOM_ARCHIVE=root
  process.env.ROOM_WEB=archive.capture('web',new Map([['room-a/tickets.html',Buffer.from('<html>old</html>')]])).id
  process.env.ROOM_DESKTOP=archive.capture('desktop',new Map([['index.html',Buffer.from('<html>desk</html>')]])).id
  process.env.ROOM_WORKBENCH=process.env.ROOM_DESKTOP
  const {Surfaces}=await import('../room-a/surfaces.mjs')
  const surfaces=new Surfaces({contentView:{addChildView(){}}},join(root,'preload.cjs'),()=>{})
  let dropped
  surfaces.prepare=async()=>({kind:'web',id:'new'})
  surfaces.load=async()=>{throw Error('synthetic load failure')}
  surfaces.drop=surface=>{dropped=surface}
  await assert.rejects(surfaces.preloadVersion('web',new Map([['room-a/tickets.html',Buffer.from('<html>new</html>')]])),/synthetic/)
  assert.equal(dropped.id,'new')
})
test('closing during delayed preloading rejects and releases the unadopted surface',async t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'room-surfaces-exit-preload-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const archive=new ArtifactVersionManager(root)
  process.env.ROOM_ARCHIVE=root
  process.env.ROOM_WEB=archive.capture('web',new Map([['room-a/tickets.html',Buffer.from('<html>old</html>')]])).id
  process.env.ROOM_DESKTOP=archive.capture('desktop',new Map([['index.html',Buffer.from('<html>desk</html>')]])).id
  process.env.ROOM_WORKBENCH=process.env.ROOM_DESKTOP
  const {Surfaces}=await import('../room-a/surfaces.mjs')
  const surfaces=new Surfaces({contentView:{addChildView(){}}},join(root,'preload.cjs'),()=>{})
  let release,entered,dropped
  const gate=new Promise(resolve=>release=resolve)
  const started=new Promise(resolve=>entered=resolve)
  surfaces.prepare=async()=>{entered();await gate;return {id:'late',kind:'web'}}
  surfaces.drop=surface=>{dropped=surface}
  const pending=surfaces.preloadVersion('web',new Map([['room-a/tickets.html',Buffer.from('<html>new</html>')]]))
  await started
  surfaces.close()
  release()
  await assert.rejects(pending,/已关闭/)
  assert.equal(dropped.id,'late')
})
