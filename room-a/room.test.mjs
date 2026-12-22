import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { RoomAgent, parseReply } from './agent.mjs'
import { Catalog } from './catalog.mjs'
import { ArtifactVersionManager } from './versions.mjs'
import { History } from './history.mjs'
import { plan } from './context.mjs'
import { testPilot, trace } from './test-pilot.mjs'

async function fixture(t,launch=testPilot) {
  trace.length=0
  const dir=mkdtempSync(join(tmpdir(),'aha-a2-test-'))
  const catalog=await Catalog.open(join(dir,'products'),new ArtifactVersionManager(join(dir,'versions')))
  const history=new History(dir,catalog.documents)
  const agent=new RoomAgent(join(dir,'agents'),launch)
  t.after(async()=>{await agent.close();await catalog.close();rmSync(dir,{recursive:true,force:true})})
  const room=history.current('web')
  const focus={token:randomUUID(),buildId:'v1',label:'合计',image:'data:image/png;base64,dGVzdA==',
    items:[{id:'a',label:'合计',locations:[{file:'room-a/tickets.html',line:50}],classes:['total']}]}
  const send=async(question,signal=new AbortController().signal,r=room)=>{
    const turn=history.begin(r,{id:randomUUID(),focus,question})
    turn.withCode=true
    try {
      const reply=await agent.run(r,turn,focus,signal,()=>history.save(r))
      Object.assign(turn,reply,{status:'complete'})
      return turn
    } catch(e) { turn.status=signal.aborted?'cancelled':'failed';throw e }
    finally {history.save(r)}
  }
  return {dir,history,agent,room,focus,send}
}

test('raw question, incremental focus, deduplication, pagination and crash recovery',async t=>{
  const {dir,history,room,focus,send}=await fixture(t)
  const first=await send('怎么实现合计？')
  assert.equal(trace.at(-1).opts.prompt,first.question)
  assert.equal(first.stats.images,1)
  assert.ok(first.stats.codeCount)
  assert.equal(history.page(room).rows[0].inline.length,first.stats.codeCount)
  assert.equal(history.begin(room,{id:first.id,focus,question:first.question}),null)
  const next=await send(first.question)
  assert.equal(next.threadId,first.threadId)
  assert.equal(next.stats.images+next.stats.codeCount,0)
  assert.ok(next.stats.chars<=300)
  for(let i=0;i<32;i++) history.begin(room,{id:randomUUID(),focus,question:'测试'+i})
  const restored=new History(dir,history.documents)
  const r=restored.current('web')
  const page=restored.page(r)
  assert.equal(page.rows.length,30)
  assert.ok(page.more)
  assert.equal(restored.page(r,'',page.rows[0].seq).rows.length,4)
  assert.equal(restored.page(r,'本地回归').rows.length,2)
  assert.equal(page.rows.at(-1).status,'interrupted')
  assert.equal(r.session.threadId,undefined)
  assert.equal(trace.filter(i=>i.opts).length,2)
  assert.throws(()=>restored.select('desktop',room.id))
  assert.equal(readdirSync(history.media).length,1)
  assert.equal(page.rows[0].image,focus.image)
  restored.settings.keepDays=0
  restored.prune()
  assert.equal(restored.page(r).rows[0].image,null)
  assert.equal(readdirSync(history.media).length,0)
  restored.remove('web',room.id)
  assert.notEqual(new History(dir,history.documents).current('web').id,room.id)
})

test('native compaction and high-water rollover both restore context and pinned decisions',async t=>{
  let high=false
  const {room,send}=await fixture(t,options=>{
    const pilot=testPilot(options)
    const normal=pilot.compactThread
    pilot.compactThread=async key=>{
      if(!high) return normal(key)
      options.events.onContextUsage({usage:{totalTokens:900},contextWindow:1000})
      options.events.onTurnCompleted(key,{stopReason:'completed'})
      return {status:'accepted'}
    }
    return pilot
  })
  const a=await send('压缩测试')
  a.pin=true
  const b=await send('继续')
  assert.equal(a.threadId,b.threadId)
  assert.equal(b.maintenance,'compact')
  assert.equal(trace.at(-1).context.recovery.goal,a.question)
  assert.equal(b.stats.images,1)
  high=true
  room.session.tokens={ratio:.8}
  const c=await send('接着说')
  assert.equal(c.maintenance,'rollover')
  assert.notEqual(c.threadId,b.threadId)
  assert.equal(c.generation,b.generation+1)
  assert.equal(trace.at(-1).context.recovery.pinned[0][0],a.question)
  assert.equal(room.turns.length,3)
})

test('abort detaches late events, changing the build rotates the thread',async t=>{
  const {room,focus,send}=await fixture(t)
  const abort=new AbortController()
  const pending=send('延迟测试',abort.signal)
  await sleep(20)
  abort.abort()
  await assert.rejects(pending,/已取消/)
  const a=await send('压缩测试')
  await sleep(520)
  assert.equal(room.session.tokens.ratio,.805)
  assert.equal(room.turns[0].status,'cancelled')
  assert.equal(trace.filter(x=>x.opts?.prompt==='延迟测试').length,1)
  focus.buildId='v2'
  const b=await send('继续')
  assert.notEqual(a.threadId,b.threadId)
  assert.equal(b.stats.images,1)
  assert.equal(trace.at(-1).context.recovery,undefined)
})

test('resume failure recovers once before delivery, ambiguous submissions are never replayed',async t=>{
  const {room,agent,send}=await fixture(t,options=>{
    const pilot=testPilot(options)
    const open=pilot.open.bind(pilot)
    pilot.open=opts=>opts.resumeSessionId?Promise.reject(Error('thread not found')):open(opts)
    const start=pilot.startTurn.bind(pilot)
    pilot.startTurn=opts=>opts.prompt==='中断'?{status:'unknown'}:start(opts)
    return pilot
  })
  const a=await send('开始')
  await agent.close()
  const b=await send('继续')
  assert.notEqual(a.threadId,b.threadId)
  assert.equal(trace.at(-1).context.recovery.goal,'开始')
  await assert.rejects(send('中断'),/未自动重发/)
  assert.equal(room.turns.at(-1).delivery,'unknown')
  assert.equal(room.turns.length,3)
  assert.equal(room.turns.at(-1).status,'failed')
  assert.equal(room.session.threadId,undefined)
})

test('scoped tools, evidence IDs and local quote validation',async t=>{
  const {room,focus}=await fixture(t)
  const off=plan(room,focus,'实现',null,false)
  assert.equal(off.entries.length,0)
  assert.equal(off.read('room_focus',{}).items[0].at,undefined)
  assert.throws(()=>off.read('room_find_evidence',{query:''}))
  assert.equal(plan(room,focus,'读出金额').entries.length,0)
  const p=plan(room,focus,'合计的样式')
  assert.ok(p.entries.some(e=>e.code.includes('font-size')))
  assert.ok(p.entries.every(e=>e.file==='room-a/tickets.html'))
  assert.throws(()=>p.read('room_read_evidence',{ids:['../../unknown']}))
  const id=p.immediate[0].id
  assert.equal(p.read('room_read_evidence',{ids:[id]})[0].alreadyInContext,true)
  const msg={focusRef:focus.token,targetId:'a',say:'好',answer:'好',references:[id,'fake',id]}
  assert.deepEqual(parseReply(JSON.stringify(msg),focus,p.delivered).refs,[id])
  assert.throws(()=>parseReply(JSON.stringify({...msg,focusRef:'old'}),focus,p.delivered))
  assert.throws(()=>parseReply(JSON.stringify({...msg,targetId:'other'}),focus,p.delivered))
  for(let i=0;i<6;i++) p.read('room_focus',{})
  assert.throws(()=>p.read('room_focus',{}))
})

test('old room import is scoped, idempotent and resumes via summary without replaying its JSON',async t=>{
  const {history,send}=await fixture(t)
  const original={question:'原始问题',candidates:[{label:'合计'}],projectSources:[
    {id:'s',file:'room-a/tickets.html',line:1,code:'sample'}]}
  const thread={id:randomUUID(),cwd:'/tmp/aha-visual-abc',createdAt:100,turns:[{items:[
    {type:'userMessage',content:[{type:'text',text:JSON.stringify(original)+'\n\n[Attached image 1]'}]},
    {type:'agentMessage',text:JSON.stringify({answer:'回答',say:'语音',references:['s']})}
  ]}]}
  assert.throws(()=>history.importVisualThread('web',{...thread,cwd:'/tmp/another'}))
  assert.throws(()=>history.importVisualThread('desktop',thread))
  const r=history.importVisualThread('web',thread)
  assert.equal(r.id,history.importVisualThread('web',thread).id)
  const page=history.page(r).rows
  assert.equal(page.length,1)
  assert.equal(page[0].image,null)
  assert.equal(page[0].refs.length,1)
  await send('接着说',undefined,r)
  assert.equal(trace.at(-1).context.recovery.goal,original.question)
  assert.doesNotMatch(trace.at(-1).opts.roomContext,/projectSources/)
})

test('sidebar concept, quantity follow-up and default workstream lookup',async t=>{
  const {history,focus}=await fixture(t)
  const r=history.current('desktop')
  const project='src/components/workspace/WorkspaceSidebar.tsx'
  const streams='src/components/workstream/WorkstreamSidebarSwitcher.tsx'
  focus.items=[['Workstreams',streams,182],['新建 Workstream',streams,183],['未分类 Workstream',streams,201],
    ['项目',project,279],['添加项目目录',project,280],['添加项目目录，或把文件夹拖到这里。',project,443]]
    .map(([label,file,line],i)=>({id:'t'+i,label,locations:[{file,line},{file:project,line:260}]}))
  const next=question=>{
    const p=plan(r,focus,question)
    Object.assign(r.session,{recover:false,threadId:'local',focus:focus.token,delivered:[...r.session.delivered,...p.delivered.keys()]})
    return p
  }
  const first=next('这个Workstreams和项目的关系是什么？')
  assert.ok(first.stats().chars<=2000)
  assert.ok(first.immediate.some(e=>e.code.includes('repoPaths')))
  const follow=next('那一个 Workstream 可以关联几个仓库？')
  assert.ok(follow.stats().chars<=300)
  assert.equal(follow.stats().images+follow.stats().codeCount,0)
  const last=next('为什么还没添加项目就有未分类 Workstream？')
  assert.ok(last.immediate.some(e=>e.code.includes('ensureUncategorizedWorkstream')))
  assert.equal(last.stats().images,0)
  const hits=last.read('room_find_evidence',{query:''})
  const hit=hits.find(x=>!x.seen)
  assert.ok(last.read('room_read_evidence',{ids:[hit.id]})[0].code)
})

test('automatic evidence uses the selected build, handles follow-ups and honors the product switch',async t=>{
  const {room,focus,send}=await fixture(t)
  const {SourceContextManager}=await import('./source-context.mjs')
  focus.hash='same-image'
  const a=await send('合计怎么计算')
  focus.token=randomUUID()
  const b=await send('按你的建议修改')
  assert.equal(b.stats.intent,'continuation')
  assert.equal(b.stats.images+b.stats.codeCount,0)
  const visual=plan(room,focus,'读出金额')
  assert.equal(visual.entries.length,0)
  assert.equal(visual.read('room_focus',{}).items[0].at,undefined)
  const denied=plan(room,focus,'实现',null,false)
  assert.equal(denied.entries.length,0)
  assert.throws(()=>denied.read('room_read_evidence',{ids:[a.refs[0]]}))
  const wrong=new SourceContextManager({},'old-build')
  assert.throws(()=>plan(room,focus,'实现',null,true,wrong),/产物已切换/)
  focus.buildId='new-build'
  const c=await send('合计怎么算')
  assert.notEqual(c.threadId,a.threadId)
  assert.equal(c.stats.images,1)
  focus.buildId='v1'
  const back=await send('继续')
  assert.equal(back.threadId,a.threadId)
  assert.equal(back.stats.images,0)
})

test('immutable versions persist, verify content and restore comparison points',async t=>{
  const {dir}=await fixture(t)
  const {ArtifactVersionManager}=await import('./versions.mjs')
  const {writeFileSync,unlinkSync}=await import('node:fs')
  const versions=new ArtifactVersionManager(dir)
  const make=text=>versions.capture('web',new Map([['room-a/tickets.html',Buffer.from(text)]]))
  const a=make('first')
  assert.equal(a.id,make('first').id)
  const b=make('second')
  assert.notEqual(a.id,b.id)
  versions.savePoint('web',a.id,{x:0,y:25,quantity:3})
  const restarted=new ArtifactVersionManager(dir)
  assert.equal(restarted.list('web').length,2)
  assert.equal(restarted.list('desktop').length,0)
  assert.equal(restarted.points('web')[0].scene.quantity,3)
  assert.equal(restarted.open('web',a.id).files.get('room-a/tickets.html').toString(),'first')
  assert.throws(()=>restarted.open('web','../invalid'))
  unlinkSync(join(a.path,'room-a/tickets.html'))
  writeFileSync(join(a.path,'room-a/tickets.html'),'edited')
  assert.throws(()=>restarted.open('web',a.id),/版本对象已变化|版本内容已变化/)
})
