import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { mkdtempSync,rmSync,readFileSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Catalog } from './catalog.mjs'
import { History } from './history.mjs'
import { ArtifactVersionManager } from './versions.mjs'
import { RoomAgent } from './agent.mjs'
import { Team } from './team.mjs'
import { route } from './routing.mjs'
import { trace,testPilot } from './test-pilot.mjs'

async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'aha-team-'))
  const archive=new ArtifactVersionManager(join(dir,'versions'))
  const catalog=await Catalog.open(join(dir,'products'),archive)
  const p=catalog.product('web'),m=p.members
  const history=new History(join(dir,'topics'),catalog.documents),r=history.current('web')
  const agent=new RoomAgent(join(history.folder,'agents'),testPilot)
  const team=new Team({catalog,agent,history,launch:testPilot,changed(){},present(){}})
  const submit=(question,v={})=>team.submit(p,r,{id:randomUUID(),question,focus:{token:'unselected',items:[],buildId:'1',label:'未选'},viewKey:'1',documentId:'doc',withCode:false},v)
  t.after(async()=>{
    await team.close()
    await agent.close()
    await catalog.close()
    rmSync(dir,{recursive:true,force:true})
  })
  return {catalog,history,archive,team,m,p,r,submit}
}
test('vocatives, split, ordinary mention, quoted history, ambiguous names and conflicting explicit targets',async t=>{
  const {m}=await fixture(t)
  const parse=(text,id)=>route(m,text,id).map(a=>[a.member.handle,a.question])
  assert.deepEqual(parse('阿澈看布局，小屿核算价格'),[['design','看布局'],['dev','核算价格']])
  assert.deepEqual(parse('@小屿，阿澈刚提的文案影响计算吗？'),[['dev','阿澈刚提的文案影响计算吗？']])
  assert.deepEqual(parse('阿澈看布局小屿核算价格'),[['design','看布局'],['dev','核算价格']])
  assert.deepEqual(parse('开发助手，查三张票'),[['dev','查三张票']])
  for(const text of ['我觉得阿澈说得对','不要让小屿操作','阿澈的建议可行吗','我同意阿澈','“@小屿”指谁'])assert.equal(parse(text)[0][0],'main')
  for(const text of ['小雨，查价格','@陌生人 看看','阿澈和小屿看一下','阿澈，小屿，查一下'])assert.throws(()=>parse(text))
  assert.throws(()=>parse('阿澈看布局',m.dev.id))
  assert.throws(()=>parse('查价格',randomUUID()))
})
test('queue keeps task identity and marks prior result, stop with queue requires exact confirmation, then reassign',async t=>{
  const {submit,r,m,team}=await fixture(t)
  const first=submit('小屿，延迟测试')
  await sleep(45)
  await submit('还要算六张',{to:m.dev.id,mode:'queue'})
  assert.equal(r.turns[1].action.receipt,'本轮结束后处理')
  await first
  const [a,b]=r.turns
  assert.ok(a.stale)
  assert.equal(b.jobs[0].taskId,a.jobs[0].taskId)
  assert.equal(b.jobs[0].revision,2)
  assert.equal(a.threadId,b.threadId)
  const next=submit('阿澈，延迟测试')
  await sleep(45)
  await submit('检查按钮',{to:m.design.id,mode:'queue'})
  assert.throws(()=>submit('阿澈，停一下'),/排队/)
  const q=r.turns.at(-1)
  await submit('阿澈，停一下',{drop:q.id})
  await next
  assert.equal(q.status,'cancelled')
  const j=r.turns[2].jobs[0]
  assert.equal(j.status,'cancelled')
  await submit('请接续',{resume:j.id,to:m.dev.id})
  assert.equal(r.turns.at(-1).memberId,m.dev.id)
  assert.throws(()=>submit('重复恢复',{resume:j.id,to:m.dev.id}))
  assert.equal(team.live.size,0)
})
test('ambiguous steer is never resent, blocks new work until explicit acknowledgement',async t=>{
  const {submit,r,m,team,p}=await fixture(t)
  const run=submit('小屿，延迟测试')
  await sleep(35)
  await submit('小屿，未知送达')
  assert.match(r.turns.at(-1).action.receipt,/未知/)
  await run
  assert.throws(()=>submit('小屿，继续'),/待核对/)
  assert.equal(trace.filter(x=>x.steer==='未知送达').length,1)
  await team.acknowledge(p,m.dev.id)
  await submit('小屿，重新核对')
  assert.equal(r.turns.at(-1).status,'complete')
})
test('migration preserves original workstreams, active topic, independent rooms and consent across restart',async t=>{
  const {catalog,archive,history,r,p}=await fixture(t)
  const db=catalog.documents.get('catalog')
  db.projects=[{id:'examples',name:'本地体验'}]
  for(const item of db.products)item.project='examples'
  catalog.documents.put('catalog',db)
  await catalog.close()
  const again=await Catalog.open(catalog.folder,archive)
  assert.equal(again.product('web').ws,p.ws)
  assert.notEqual(again.products()[0].workspace,again.products()[1].workspace)
  const v=archive.capture('web',archive.workingFiles('web'))
  const ticket=join(archive.projectFolder('web'),'room-a/tickets.html')
  writeFileSync(ticket,'changed demo')
  assert.equal(archive.workingFiles('web').get('room-a/tickets.html').toString(),'changed demo')
  assert.notEqual(archive.open('web',v.id).files.get('room-a/tickets.html').toString(),'changed demo')
  const copy=again.createRoom({project:'tickets',title:'测试讨论室'},v.id,false)
  assert.equal(copy.source,false)
  assert.notEqual(copy.ws,p.ws)
  assert.notEqual(copy.members.dev.id,p.members.dev.id)
  const reopened=new History(history.folder,again.documents)
  assert.equal(reopened.current('web').id,r.id)
  const other=reopened.ensure(copy.id)
  assert.notEqual(other.id,r.id)
  assert.equal(new History(history.folder,again.documents).current(copy.id).id,other.id)
  await again.store.flushDurable()
  await again.close()
})
test('interrupted child conversation does not resume or reissue a pending turn on restart',async t=>{
  const {submit,history,m,r,catalog}=await fixture(t)
  const first=submit('小屿，延迟测试')
  await sleep(50)
  const copy=new History(history.folder,catalog.documents).current('web')
  assert.equal(copy.turns[0].jobs[0].status,'interrupted')
  assert.equal(copy.threads[m.dev.id].session.threadId,undefined)
  await first
  assert.equal(r.turns.length,1)
})
