import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {digest,historySchema,History} from '../dist-electron/product-room/history.js'
import {fingerprint} from '../dist-electron/product-room/versions.js'
import {prepareSourceRanges} from '../dist-electron/product-room/source-ranges.js'
import {materialize,discount,slotFor,startReview} from '../dist-electron/product-room/proposal.js'
import {requests} from '../dist-electron/product-room/commands.js'
import {fileEvidence} from '../room-a/file-content.mjs'
import {priorAnswer} from '../room-a/prior.mjs'
import {saveReview,proposalHost} from '../room-a/plans.mjs'

test('C2a history accepts old topics and preserves confirmed proposal extensions',()=>{
  const topic={version:2,id:randomUUID(),kind:'web',created:1,updated:1,
    session:{generation:1,delivered:[],volume:0},turns:[],focuses:{},evidence:{},futureTopic:'kept'}
  assert.equal(historySchema.parse(topic).proposals,undefined)
  const review={revision:1,goal:'调整票价',question:'第二张半价',build:digest('build'),hash:digest('candidate'),
    digest:digest('receipt'),confirmed:Date.now(),changes:[{file:'src/ticket.ts',created:false,
      parts:[{id:'e123456789abc',before:'1',after:'2',start:1,end:1,extra:'kept'}]}],
    checks:['构建通过'],risks:['价格回归'],acceptance:['核对两张票'],futureReview:'kept'}
  const saved=historySchema.parse({...topic,proposals:[{review,snapshot:'{"candidate":{},"proof":{}}',futureRecord:'kept'}]})
  assert.equal(saved.proposals[0].review.futureReview,'kept')
  assert.equal(saved.proposals[0].review.changes[0].parts[0].extra,'kept')
  assert.equal(saved.futureTopic,'kept')
  for(const broken of [{hash:'bad'},{digest:'bad'},{revision:0},{changes:[]},{checks:[]},{risks:[]},{acceptance:[]}])
    assert.equal(historySchema.safeParse({...topic,proposals:[{review:{...review,...broken},snapshot:'x'}]}).success,false)
  assert.equal(historySchema.safeParse({...topic,proposals:[{review,snapshot:'  '}]}).success,false)
})

test('C2a proposal close is idempotent and fences new operations',async()=>{
  const host=proposalHost({current:()=>({topic:{proposals:[]}})})
  assert.deepEqual(await host.handle('plan-history',{}),[])
  const first=host.close()
  assert.equal(host.close(),first)
  await first
  assert.match((await host.handle('plan-history',{})).error,/退出/)
})

test('C2a proposal close waits for an accepted in-flight operation',async()=>{
  let release
  const held=new Promise(resolve=>{release=resolve})
  const host=proposalHost({current:()=>({topic:{proposals:{map:()=>held}}})})
  const operation=host.handle('plan-history',{})
  let finished=false
  const closing=host.close().then(()=>{finished=true})
  await Promise.resolve()
  assert.equal(finished,false)
  release(['saved'])
  assert.deepEqual(await operation,['saved'])
  await closing
  assert.equal(finished,true)
})

test('C2a damaged confirmed proposal refuses recovery without overwriting its topic',()=>{
  const topic={version:2,id:randomUUID(),kind:'web',created:1,updated:1,
    session:{generation:1,delivered:[],volume:0},turns:[],focuses:{},evidence:{},
    proposals:[{review:{revision:1},snapshot:'x'}]}
  let writes=0
  const documents={get:key=>key===topic.id?topic:null,keys:()=>[topic.id],put:()=>{writes++}}
  assert.throws(()=>new History('/tmp/product-room-damaged-'+randomUUID(),documents),/无法读取讨论记录/)
  assert.equal(writes,0)
  assert.equal(topic.proposals.length,1)
})

function fixture(){
  const file='src/ticket.ts'
  const files=new Map([[file,Buffer.from('\ufeff// 价格\r\nlet amount=1\r\n// 价格\r\n')]])
  const buildId=fingerprint(files)
  const scope={projectId:'tickets',artifactId:'web',roomId:'web',conversationId:randomUUID(),workstreamId:'ws_test',
    runId:randomUUID(),documentId:randomUUID(),viewKey:'view',buildId,focusRef:'focus',generation:4,
    taskId:randomUUID(),taskRevision:1,memberId:'main',sourcePolicyVersion:3}
  const binding={kind:'web',threadId:scope.conversationId,buildId,focusRef:'focus'}
  const entries=[1,2,3].map(n=>fileEvidence(files,{file,start:n,end:n}))
  const ids=entries.map(e=>e.id)
  const reader=prepareSourceRanges(binding,entries,{approvedIds:ids,turnKey:'t',current:()=>({...binding,files,enabled:true,turnKey:'t'})})
  const ranges=reader.read('t','room_read_evidence',{ids})
  const input={scope,files,ranges,changeId:scope.taskId,revision:1,question:'调整',slot:slotFor(files,ranges)}
  const raw={goal:'调整',risks:['检查'],acceptance:['核对'],clarification:'',edits:[
    {op:'replace',rangeId:ids[2],replacement:'// 新价格'},
    {op:'replace',rangeId:ids[1],replacement:'let amount=200\n'}]}
  return {file,files,input,raw}
}
test('C1 only the second vs all later tickets requires an explicit choice',()=>{
  assert.equal(discount('第二张半价'),'ambiguous')
  assert.equal(discount('仅第二张票半价'),'only')
  assert.equal(discount('第2张起半价'),'onward')
})
test('C1 descending byte edits preserve repeated lines, UTF-8 BOM, CRLF and baseline',()=>{
  const {file,files,input,raw}=fixture()
  const p=materialize(input,raw)
  assert.equal(p.after.get(file).toString(),'\ufeff// 价格\r\nlet amount=200\r\n// 新价格\r\n')
  assert.equal(fingerprint(files),input.scope.buildId)
  const receipt=p.confirm(input.scope,['ok'])
  assert.notEqual(receipt.digest,p.confirm(input.scope,['other']).digest)
  for(const diff of [{taskRevision:2},{focusRef:'other'},{sourcePolicyVersion:4},{buildId:digest('stale')},{documentId:randomUUID()}])
    assert.throws(()=>p.confirm({...input.scope,...diff},['ok']))
})
test('C1 rejects injected IPC fields, duplicate edits, missing grants and unallocated slots',()=>{
  const {input,raw}=fixture()
  assert.equal(requests['plan-confirm'].safeParse({id:randomUUID(),revision:1,hash:digest('ok'),execute:true}).success,false)
  for(const edit of [raw.edits[0],{op:'replace',rangeId:'e111111111111',replacement:'a'},
    {op:'create',slotId:randomUUID(),content:'a{}'},{...raw.edits[0],file:'../a'}])
    assert.throws(()=>materialize(input,{...raw,edits:[...raw.edits,edit]}))
  raw.edits.push({op:'create',slotId:input.slot.id,content:'body {color: red}'})
  assert.ok(materialize(input,raw).after.has('src/room-change.css'))
  input.files.set('src/ROOM-change.css',Buffer.from(''))
  assert.equal(slotFor(input.files,input.ranges),undefined)
  assert.throws(()=>materialize(input,raw))
})
test('C1 new slot rejects normalized name and descendant collisions at allocation and freeze',()=>{
  for(const name of ['SRC/ROOM-CHANGE.CSS','src/ROOM-change.css/child','src/room-change.css/child']){
    const {input,raw}=fixture()
    const slot=input.slot
    input.files.set(name,Buffer.from(''))
    input.scope.buildId=fingerprint(input.files)
    assert.equal(slotFor(input.files,input.ranges),undefined,name)
    assert.throws(()=>materialize({...input,slot}, {...raw,edits:[{op:'create',slotId:slot.id,content:'body{}'}]}),undefined,name)
  }
})
test('C1 prior uses only current build valid main answer and skips control records',()=>{
  const turns=[
    {id:'old',buildId:'old',status:'complete',question:'old',answer:'old'},
    {id:'legacy',buildId:'new',status:'complete',question:'legacy',answer:'legacy'},
    {id:'child',buildId:'new',status:'complete',question:'child',answer:'wrong',jobs:[{memberId:'child',status:'complete',answer:'child'}]},
    {id:'unknown',buildId:'new',status:'complete',question:'unknown',answer:'wrong',jobs:[{memberId:'main',status:'complete',delivery:'unknown',answer:'unknown'}]},
    {id:'main',buildId:'new',status:'complete',question:'main',jobs:[{memberId:'main',status:'complete',answer:'main'}]},
    {id:'control',buildId:'new',status:'complete',question:'control',answer:'control',action:{name:'pin'}}]
  assert.equal(priorAnswer({turns},undefined,'new','main').previous,'main')
  assert.equal(priorAnswer({turns},'legacy','new','main').previous,'legacy')
  assert.equal(priorAnswer({turns},'child','new','main').previous,undefined)
  assert.equal(priorAnswer({turns},'unknown','new','main').previous,undefined)
  assert.equal(priorAnswer({turns},'control','new','main').previous,undefined)
})
test('C1 failed review cancels only a running task and flushes despite identity drift',async()=>{
  const member={id:'main',handle:'main'}
  const agent={id:'main',workstreamId:'ws',readOnly:true,role:'orchestrator'}
  let task,flushed=0,valid=true
  const catalog={product:()=>({ws:'ws',main:'main',members:{main:member}}),
    store:{getAgent:()=>valid?agent:undefined,flushWorkstreamDurable:async()=>{flushed++}},
    tasks:{createTask:()=>task={id:'task',status:'in_progress'},readTask:()=>task,
      updateTask:(_ws,_id,patch)=>Object.assign(task,patch)}}
  const first=startReview(catalog,'web',1)
  valid=false
  await first.finish(false)
  assert.equal(task.status,'canceled')
  assert.equal(flushed,1)
  valid=true
  const second=startReview(catalog,'web',2)
  task.status='done'
  await second.finish(false)
  assert.equal(task.status,'done')
  assert.equal(flushed,2)
  const third=startReview(catalog,'web',3)
  valid=false
  await assert.rejects(third.finish(true))
  assert.equal(task.status,'in_progress')
})
test('C1 confirmation keeps its draft on save failure and never clears a newer draft',async()=>{
  const topic={proposals:[{review:{id:'old'}}]},s={topic},record={id:'new'}
  let canceled=0,pending=s
  const cancel=()=>{canceled++;pending=null}
  await assert.rejects(saveReview(s,record,{},async()=>{throw Error('disk')},()=>pending,cancel),/保存确认结果失败/)
  assert.deepEqual(topic.proposals,[{review:{id:'old'}}])
  assert.equal(pending,s)
  pending={id:'newer'}
  await saveReview(s,record,{},async()=>{},()=>pending,cancel)
  assert.equal(canceled,0)
  assert.equal(pending.id,'newer')
  pending=s
  await saveReview(s,record,{},async()=>{},()=>pending,cancel)
  assert.equal(canceled,1)
})
function compile(rows){
  return new Promise((resolve,reject)=>{
    const proc=fork(new URL('../dist-electron/product-room/preflight.js',import.meta.url),[],{execArgv:[]})
    proc.once('message',m=>{resolve(m);proc.kill()})
    proc.once('error',reject)
    proc.once('exit',()=>reject(Error('unexpected preflight exit')))
    proc.send(Object.entries(rows).map(([file,text])=>[file,Buffer.from(text).toString('base64')]))
  })
}
test('C1 isolated compiler checks TypeScript, syntax and missing dependencies without executing page code',async()=>{
  const html='<div id="root"></div><script type="module" src="/src/main.tsx"></script>'
  const sample=src=>compile({'index.html':html,'src/main.tsx':src})
  const good=await sample("import React from 'react';import {createRoot} from 'react-dom/client';createRoot(document.getElementById('root')!).render(<h1>ok</h1>)")
  assert.ok(good.html?.includes('ok'),good.error)
  assert.match((await sample('const a:number="a"')).engine,/TS2322/)
  assert.ok((await compile({'index.html':'<script>let a=;</script>'})).error)
  const bad=await compile({'index.html':'<script type="module">import "not-installed";</script>'})
  assert.ok(bad.error)
  assert.ok(!bad.error.includes('not-installed'))
})
