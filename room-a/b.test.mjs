import test from 'node:test'
import {execFileSync} from 'node:child_process'
import {createPanelReader} from './panel-data.mjs'
import {LocalSharedSpaceProvider} from '../dist-electron/workstream/local-shared-space.js'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { Catalog, inspectProject } from './catalog.mjs'
import { History } from './history.mjs'
import { ArtifactVersionManager, custom, captureProject } from './versions.mjs'
import { Utterance } from './voice.mjs'

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'aha-rooms-b-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const folder=join(dir,'test-site')
  mkdirSync(folder)
  writeFileSync(join(folder,'index.html'),'<button>Open</button>')
  const archive=new ArtifactVersionManager(join(dir,'versions'))
  return {dir,folder,archive}
}
test('approved snapshot excludes credentials and links and detects source changes before creating a room',async t=>{
  const {dir,folder,archive}=fixture(t)
  writeFileSync(join(folder,'.env'),'hidden')
  writeFileSync(join(folder,'tokens.json'),'private')
  symlinkSync(join(folder,'.env'),join(folder,'leak.js'))
  const input=inspectProject(folder)
  assert.deepEqual(input.names,['index.html'])
  writeFileSync(join(folder,'index.html'),'<p>changed</p>')
  const catalog=new Catalog(dir,archive)
  assert.throws(()=>catalog.prepare(input,{name:'one',title:'home'}),/已改变/)
  assert.equal(catalog.db.products.length,2)
  await catalog.store.flushDurable()
  catalog.store.close()
})
test('project creation is idempotent and workstream, topic, version and consent are isolated after restart',async t=>{
  const {dir,folder,archive}=fixture(t)
  const catalog=new Catalog(dir,archive)
  const history=new History(join(dir,'topics'))
  const info=inspectProject(folder)
  const a=catalog.prepare(info,{name:'one',title:'home',source:true})
  const b=catalog.prepare(info,{name:'two',title:'home',source:false})
  assert.equal(catalog.prepare(info,{project:a.project,title:'again'}).id,a.id)
  assert.notEqual(a.ws,b.ws)
  assert.equal(a.latest,b.latest)
  const topic=history.ensure(a.id),other=history.ensure(b.id)
  history.begin(topic,{id:randomUUID(),question:'only A',focus:{token:'n',buildId:a.latest}})
  assert.throws(()=>history.select(a.id,other.id))
  assert.equal(history.list(b.id)[0].count,0)
  const second=history.create(a.id)
  archive.savePoint(a.id,a.latest,{y:10})
  assert.equal(archive.points(b.id).length,0)
  assert.equal(readFileSync(join(folder,'index.html'),'utf8'),'<button>Open</button>')
  await catalog.store.flushDurable()
  catalog.store.close()
  const again=new Catalog(dir,archive)
  assert.equal(again.product(a.id).main,a.main)
  assert.equal(again.product(b.id).source,false)
  const restored=new History(join(dir,'topics'))
  assert.equal(restored.ensure(a.id).id,second.id)
  assert.equal(restored.ensure(b.id).id,other.id)
  assert.equal(restored.list(a.id).length,2)
  const turn={id:randomUUID()}
  await assert.rejects(again.dispatch(a,other,turn,async()=>{}))
  await again.dispatch(a,second,turn,()=>again.review(a,turn,async()=>({answer:'checked'})))
  assert.equal(turn.review.answer,'checked')
  assert.equal(again.tasks.readTask(a.ws,turn.review.taskId).status,'done')
  assert.ok(again.store.listAgents(a.ws).every(m=>m.readOnly))
  await again.store.flushDurable()
  again.store.close()
})
test('new discussions clone the displayed Web build and keep their own identity, permissions and update history',async t=>{
  const {dir,folder,archive}=fixture(t)
  const catalog=new Catalog(dir,archive)
  t.after(async()=>{await catalog.store.flushDurable();catalog.store.close()})
  const info=inspectProject(folder)
  const original=catalog.prepare(info,{name:'one',title:'home',source:true})
  const project=original.project
  const displayed=archive.capture(original.id,new Map([['index.html',Buffer.from('<p>previous build</p>')]]))
  const point=archive.savePoint(original.id,displayed.id,{y:60})
  const surfaces={active:{[original.id]:{id:displayed.id,key:point.key}},latest:{[original.id]:original.latest}}
  catalog.db.active=original.id
  const request={project,title:'pricing',base:original.id,version:point.key}
  const copy=catalog.createFromView(request,surfaces,{[original.id]:false})
  assert.ok(custom(copy.id))
  assert.equal(copy.latest,displayed.id)
  assert.equal(copy.source,false)
  assert.equal(copy.folder,info.folder)
  assert.equal(copy.baseline,original.baseline)
  assert.notEqual(copy.ws,original.ws)
  assert.notEqual(copy.main,original.main)
  assert.equal(archive.points(copy.id).length,0)
  assert.equal(archive.open(copy.id,copy.latest).files.get('index.html').toString(),'<p>previous build</p>')
  writeFileSync(join(folder,'index.html'),'<p>updated</p>')
  const updated=archive.capture(copy.id,captureProject(copy.folder).files)
  assert.ok(!archive.list(original.id).some(v=>v.id===updated.id))
  assert.throws(()=>catalog.createFromView(request,surfaces),/同名/)
  assert.throws(()=>catalog.createFromView({...request,project:'studio'},surfaces),/不属于/)
  assert.throws(()=>catalog.createFromView({...request,version:original.latest},surfaces),/版本已变化/)
  const fallback=catalog.createFromView({project,title:'alternate'},{active:{},latest:{}})
  assert.equal(fallback.latest,original.latest)
  assert.equal(fallback.source,true)
  const second=catalog.createFromView({project,title:'fork',base:copy.id,source:true},surfaces)
  assert.equal(second.source,false)
  assert.equal(second.latest,copy.latest)
})
test('a copy of an existing demo discussion preserves its original runtime kind',async t=>{
  const {dir,archive}=fixture(t)
  const catalog=new Catalog(dir,archive)
  t.after(async()=>{await catalog.store.flushDurable();catalog.store.close()})
  const web=archive.capture('web')
  const first=catalog.createRoom({project:'tickets',title:'first'},web.id)
  const second=catalog.createRoom({project:'tickets',title:'second',base:first.id,source:false},first.latest)
  assert.match(second.id,/^d-web-[a-f0-9-]{36}$/)
  assert.equal(first.latest,second.latest)
  assert.equal(second.source,false)
})
function recognizer(){
  const sent=[],events=[]
  const pending=Promise.withResolvers()
  const recorder=new Utterance(()=>({async start(){},pushFloat32(){},finish:()=>pending.promise,cancel(){}}),
    async(a,text)=>sent.push([a.id,text]),(id,d)=>events.push(d))
  return {recorder,sent,events,pending,pcm:new Float32Array(3200).fill(0.12).buffer}
}
test('one utterance sends only once, late frames and duplicate release are ignored',async()=>{
  const {recorder:r,sent,pending,pcm}=recognizer()
  const id=r.start({key:'a'})
  assert.throws(()=>r.start({key:'b'}))
  r.frame('wrong',0,pcm)
  r.frame(id,0,pcm)
  const first=r.finish(id,1)
  r.frame(id,1,pcm)
  await r.finish(id,1)
  pending.resolve({text:'测试'})
  await first
  assert.deepEqual(sent,[[id,'测试']])
  assert.equal(r.live,null)
})
test('silence, missing frames, permission conflict and cancellation during final recognition never invoke a model',async()=>{
  const {recorder:r,sent,events,pending,pcm}=recognizer()
  let id=r.start({})
  r.frame(id,0,new ArrayBuffer(12800))
  await r.finish(id,1)
  id=r.start({})
  r.frame(id,2,pcm)
  assert.equal(events.length,2)
  id=r.start({})
  r.frame(id,0,pcm)
  const p=r.finish(id,1)
  await Promise.resolve()
  r.cancel(id)
  pending.resolve({text:'late'})
  await p
  assert.deepEqual(sent,[])
  r.lock=()=>false
  assert.throws(()=>r.start({}),/使用中/)
})

test('associated tools use the bound workstream and reject stale views and unrelated docs',async t=>{
  const {dir,archive}=fixture(t)
  const catalog=new Catalog(dir,archive)
  t.after(async()=>{await catalog.store.flushDurable();catalog.store.close()})
  const history=new History(join(dir,'topics'))
  const topic=history.ensure('web'),p=catalog.product('web')
  const surfaces={active:{web:{kind:'web',key:'v1'}}}
  const reader=createPanelReader({catalog,history,surfaces})
  const scope={active:'web',version:'v1',roomId:topic.id}
  const task=catalog.tasks.createTask(p.ws,{title:'读取计价规则',status:'in_progress',assigneeAgentId:p.members.dev.id,deliveryTarget:'none'})
  topic.turns.push({time:Date.now(),question:'第二张票的价格怎么算',jobs:[
    {handle:'dev',taskId:task.id,answer:'两张票共 396 元',evidence:'not for the board'}
  ]})
  const docs=new LocalSharedSpaceProvider({workstreamsRoot:()=>join(dir,'coordination')})
  await docs.writeDoc({workstreamId:p.ws,path:'pricing.md',content:Buffer.from('价格'),mime:'text/markdown',actor:'dev'})
  const tasks=await reader({...scope,tool:'tasks'})
  assert.equal(tasks.workstream.id,p.ws)
  assert.equal(tasks.tasks[0].id,task.id)
  assert.equal(tasks.agents.length,3)
  assert.equal(tasks.gitAvailable,false)
  const board=await reader({...scope,tool:'board'})
  assert.ok(board.events.some(e=>e.summary==='两张票共 396 元'&&e.taskId===task.id))
  assert.ok(!JSON.stringify(board.events).includes('not for the board'))
  assert.equal((await reader({...scope,tool:'docs'})).docs.length,1)
  assert.equal((await reader({...scope,tool:'docs',path:'pricing.md'})).text,'价格')
  await assert.rejects(reader({...scope,tool:'docs',path:'../test-site/index.html'}))
  for(const other of [{active:'desktop'},{roomId:'other'},{version:'v2'}])
    await assert.rejects(reader({...scope,...other,tool:'agents'}))
  catalog.db.active='desktop'
  surfaces.active.desktop={kind:'desktop',key:'v1'}
  const desktop={...scope,active:'desktop',roomId:history.ensure('desktop').id}
  assert.equal((await reader({...desktop,tool:'tasks'})).tasks.length,0)
  await assert.rejects(reader({...desktop,tool:'docs',path:'pricing.md'}))
  await assert.rejects(reader({...scope,tool:'docs',path:'pricing.md'}))
})

test('Git tools show the imported repository only and refuse out-of-snapshot diff requests',async t=>{
  const {dir,folder,archive}=fixture(t)
  const git=(...args)=>execFileSync('git',args,{cwd:folder,encoding:'utf8'})
  git('init','-q')
  git('add','index.html')
  git('-c','user.name=QA','-c','user.email=qa@example.invalid','-c','commit.gpgsign=false','commit','-qm','initial')
  writeFileSync(join(folder,'index.html'),'<button>Submit</button>')
  writeFileSync(join(folder,'.env'),'not approved')
  const catalog=new Catalog(dir,archive)
  t.after(async()=>{await catalog.store.flushDurable();catalog.store.close()})
  const history=new History(join(dir,'topics'))
  const project=catalog.prepare(inspectProject(folder),{name:'Git 项目',title:'表单'})
  const active=catalog.db.active=project.id
  const scope={active,roomId:history.ensure(active).id,version:'live'}
  const surfaces={active:{[active]:{kind:active,key:'live',files:new Map([['index.html',Buffer.from('ok')]])}}}
  const read=createPanelReader({catalog,history,surfaces})
  const status=await read({...scope,tool:'changes'})
  assert.equal(status.gitAvailable,true)
  assert.deepEqual(status.entries.map(e=>e.path),['index.html'])
  assert.match((await read({...scope,tool:'changes',diff:'index.html'})).diff,/Submit/)
  await assert.rejects(read({...scope,tool:'changes',diff:'.env'}))
  assert.equal((await read({...scope,tool:'worktrees'})).worktrees.length,1)
  assert.match(git('diff','--','index.html'),/Submit/)
})
