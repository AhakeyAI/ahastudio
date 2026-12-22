import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync,fork } from 'node:child_process'
import { scanProject } from '../dist-electron/product-room/versions.js'
import { RoomAgent } from '../room-a/agent.mjs'

const fixture=t=>{const dir=realpathSync(mkdtempSync(join(tmpdir(),'room-hotfix-')));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir}
test('bound workspace opens with network and controlled temporary files; demo stays offline read only',async t=>{
  const dir=fixture(t),project=join(dir,'project'),records=[]
  mkdirSync(project)
  const agent=new RoomAgent(join(dir,'agent'),options=>{
    records.push(options)
    return {alive:true,sessionId:null,async open(input){records.push(input);this.sessionId='thread';return 'thread'},async close(){}}
  })
  t.after(()=>agent.close())
  const room={id:'room',session:{threadId:null}}
  await agent.open(room,new AbortController().signal,{folder:project,valid:()=>true})
  assert.equal(records[0].cwd,project)
  assert.equal(records[0].env.TMPDIR,project)
  assert.equal(records[0].roomWorkspace,true)
  assert.equal(records[1].network,true)
  assert.equal(records[1].policy,'workspace-write')
  const shell=spawnSync('bash',['-c','cat <<\'EOF\' > "$TMPDIR/heredoc.txt"\nok\nEOF\nmktemp "$TMPDIR/temp.XXXXXX"'],{env:{...process.env,TMPDIR:project},encoding:'utf8'})
  assert.equal(shell.status,0,shell.stderr)
  const node=spawnSync(process.execPath,['-e','const fs=require("fs"),os=require("os");fs.mkdtempSync(os.tmpdir()+"/node-")'],{env:{...process.env,TMPDIR:project},encoding:'utf8'})
  assert.equal(node.status,0,node.stderr)
  const python=spawnSync('python3',['-c','import tempfile; tempfile.NamedTemporaryFile().close()'],{env:{...process.env,TMPDIR:project},encoding:'utf8'})
  assert.equal(python.status,0,python.stderr)
  await agent.open({...room,id:'demo',session:{threadId:null}},new AbortController().signal)
  assert.equal(records[2].visualOnly,true)
  assert.equal(records[3].network,false)
  assert.equal(records[3].permission.readOnly,true)
})
test('scan admits normal nested source and static HTML, excludes credentials and root config',t=>{
  const dir=fixture(t)
  for(const sub of ['src','styles','static','js'])mkdirSync(join(dir,sub))
  for(const name of ['index.htm','src/config.ts','styles/tokens.css','static/page.htm','js/app.js','tokens.json','package.json','manifest.json'])writeFileSync(join(dir,name),'safe')
  const {files}=scanProject(dir)
  assert.deepEqual([...files.keys()].sort(),['index.htm','js/app.js','src/config.ts','static/page.htm','styles/tokens.css'])
})
test('timeline is bound to current turn and hides credential error text',async t=>{
  const dir=fixture(t)
  let events
  const agent=new RoomAgent(join(dir,'agent'),options=>{
    events=options.events
    return {alive:true,sessionId:null,async open(){this.sessionId='thread';return 'thread'},async close(){}}
  })
  t.after(()=>agent.close())
  await agent.open({id:'room',session:{threadId:null}},new AbortController().signal,{folder:dir,valid:()=>true})
  const updates=[]
  agent.waiter={key:'turn-a',onProgress:s=>updates.push(s)}
  events.onTimeline('turn-b',{type:'item',item:{kind:'command'}})
  events.onTimeline('turn-a',{type:'item',item:{kind:'command'}})
  events.onTimeline('turn-a',{type:'notice',level:'error',text:'api_key = "example-private-value"'})
  assert.equal(updates.length,2)
  assert.match(updates[1],/已隐藏/)
  assert.doesNotMatch(updates.join(' '),/example-private-value/)
  agent.waiter=null
})
test('preflight warns on TS types and blocks syntax with source location',async t=>{
  const compile=files=>new Promise((resolve,reject)=>{
    const child=fork(new URL('../dist-electron/product-room/preflight.js',import.meta.url),[],{silent:true})
    child.once('error',reject)
    child.once('message',m=>{child.kill();resolve(m)})
    child.send(Object.entries(files).map(([name,value])=>[name,Buffer.from(value).toString('base64')]))
  })
  const typed=await compile({'index.html':'<script src="src/main.ts"></script>','src/main.ts':'const x: number = "bad"; document.body.textContent = x'})
  assert.match(typed.engine,/TS2322.*src\/main.ts.*第 1 行/)
  const syntax=await compile({'index.html':'<script src="src/main.js"></script>','src/main.js':'let x = ;'})
  assert.match(syntax.error,/src\/main.js.*第 1 行/)
})
