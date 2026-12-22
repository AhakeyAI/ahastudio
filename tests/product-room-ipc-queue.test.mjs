import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {ipcMain,dialog} from 'electron'
import {registerRoomIpc} from '../dist-electron/product-room/ipc.js'
import {ProductRoomService} from '../dist-electron/product-room/service.js'
import {fingerprint} from '../dist-electron/product-room/versions.js'
const sha=x=>createHash('sha256').update(x).digest('hex')
const tick=()=>new Promise(resolve=>setImmediate(resolve))
function fixture(t){
  const root=realpathSync(mkdtempSync(join(tmpdir(),'room-ipc-queue-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const base=new Map([['index.html',Buffer.from('old')]]),digest='a'.repeat(64)
  const service=new ProductRoomService(()=>({roomId:'web',conversationId:'topic',viewKey:'base',focusRef:'focus'}))
  let published=0
  const unregister=registerRoomIpc({trusted:()=>true,scope:()=> 'scope',service,command:async()=>{},read:()=>{},
    flush:async()=>{},badFrame:()=>{},frame:()=>{},error:()=>{},host:async()=>{},
    c2:{root:join(root,'copy'),roomId:()=> 'web',viewId:()=>fingerprint(base),ready:()=>true,base:()=>base,origin:()=>null,
      context:()=>({roomId:'web',base,digest,origin:null,summary:'synthetic',risks:[],
        edits:[{file:'index.html',created:false,parts:[{before:'old',after:'new'}]}],
        images:[{fileId:sha('index.html'),before:sha('old'),after:sha('new')}]}),
      check:async()=>{},preloadVersion:async()=>"preview",published:async()=>{published++},reverted:async()=>{},record:async()=>{},recordSource:async()=>{},
      archive:{},protectedVersions:()=>new Set()}})
  t.after(unregister)
  const event={sender:{mainFrame:{}}};event.senderFrame=event.sender.mainFrame
  const invoke=()=>ipcMain.handlers.get('room:host:c2-apply')(event,{scope:'scope',value:{digest}})
  return {root,service,invoke,published:()=>published}
}
test('native cancel leaves prepared copy untouched and a later grant waits for same-product work',async t=>{
  const f=fixture(t),old=dialog.showMessageBox
  t.after(()=>dialog.showMessageBox=old)
  dialog.showMessageBox=async()=>({response:0})
  assert.deepEqual(await f.invoke(),{cancelled:true})
  assert.equal(readFileSync(join(f.root,'copy','web','index.html'),'utf8'),'old')
  let release
  const held=new Promise(resolve=>release=resolve)
  const blocker=f.service.run(f.service.capture(),()=>held)
  let dialogSeen=false
  dialog.showMessageBox=async()=>{dialogSeen=true;return {response:1}}
  const pending=f.invoke()
  for(let i=0;i<100&&!dialogSeen;i++)await tick()
  assert.equal(dialogSeen,true)
  assert.equal(f.published(),0)
  assert.equal(readFileSync(join(f.root,'copy','web','index.html'),'utf8'),'old')
  release();await blocker
  assert.equal((await pending).status.state,'verify-build')
  assert.equal(f.published(),1)
})
test('native grant expires while same-product queue is held, without publication',async t=>{
  const f=fixture(t),oldDialog=dialog.showMessageBox,oldNow=Date.now
  t.after(()=>{dialog.showMessageBox=oldDialog;Date.now=oldNow})
  let release
  const held=new Promise(resolve=>release=resolve)
  const blocker=f.service.run(f.service.capture(),()=>held)
  let dialogSeen=false
  dialog.showMessageBox=async()=>{dialogSeen=true;return {response:1}}
  const pending=f.invoke()
  for(let i=0;i<100&&!dialogSeen;i++)await tick()
  assert.equal(dialogSeen,true)
  await tick()
  Date.now=()=>oldNow()+61000
  release();await blocker
  assert.match((await pending).error,/授权已过期/)
  assert.equal(f.published(),0)
  assert.equal(readFileSync(join(f.root,'copy','web','index.html'),'utf8'),'old')
})
test('same room refuses a second native authorization dialog',async t=>{
  const f=fixture(t),old=dialog.showMessageBox
  t.after(()=>dialog.showMessageBox=old)
  let release,shown=0
  dialog.showMessageBox=()=>{shown++;return new Promise(resolve=>release=()=>resolve({response:0}))}
  const first=f.invoke()
  for(let i=0;i<100&&!shown;i++)await tick()
  assert.equal(shown,1)
  const second=await f.invoke()
  assert.match(second.error,/已有原生授权窗口/)
  assert.equal(shown,1)
  release()
  assert.deepEqual(await first,{cancelled:true})
})
