import test from 'node:test'
import {execFileSync} from 'node:child_process'
import {createPanelReader} from './panel-data.mjs'
import {LocalSharedSpaceProvider} from '../dist-electron/workstream/local-shared-space.js'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync, renameSync, realpathSync } from 'node:fs'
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
test('project folder stays locked and relocation preserves its identity and snapshots',async t=>{
  const {dir,folder,archive}=fixture(t)
  const catalog=await Catalog.open(dir,archive)
  const product=catalog.prepare(inspectProject(folder),{name:'bound',title:'home'})
  assert.equal(catalog.bindingAvailable(product.project),true)
  const other=join(dir,'other')
  mkdirSync(other)
  writeFileSync(join(other,'index.html'),'<button>Open</button>')
  assert.throws(()=>catalog.prepare(inspectProject(other),{project:product.project,title:'other'}),/已锁定/)
  assert.throws(()=>catalog.relocate(product.project,inspectProject(other)),/正常/)
  renameSync(folder,join(dir,'moved'))
  assert.equal(catalog.bindingAvailable(product.project),false)
  assert.throws(()=>catalog.requireBinding(product.project),/不可用/)
  catalog.relocate(product.project,inspectProject(join(dir,'moved')))
  assert.equal(catalog.bindingAvailable(product.project),true)
  assert.equal(catalog.product(product.id).project,product.project)
  assert.equal(catalog.archive.open(product.id,product.latest).files.get('index.html').toString(),'<button>Open</button>')
  await catalog.close()
})
test('empty project creates Profile metadata without touching its directory or publishing a version',async t=>{
  const {dir,archive}=fixture(t)
  const emptyFolder=join(dir,'empty-project')
  mkdirSync(emptyFolder)
  const catalog=await Catalog.open(dir,archive)
  const before=inspectProject(emptyFolder)
  assert.deepEqual(before.candidates,[])
  const project=catalog.prepareEmpty(before,{name:'空项目',title:'主讨论'})
  assert.equal(project.empty,true)
  assert.equal(project.latest,undefined)
  assert.deepEqual(inspectProject(emptyFolder).names,[])
  assert.deepEqual(catalog.archive.list(project.id),[])
  await catalog.close()
  const reopened=await Catalog.open(dir,archive)
  assert.equal(reopened.product(project.id).empty,true)
  assert.equal(reopened.product(project.id).project,project.project)
  writeFileSync(join(emptyFolder,'preview.html'),'<!doctype html><html><body>已就绪</body></html>')
  const candidate=inspectProject(emptyFolder)
  assert.deepEqual(candidate.candidates,['preview.html'])
  const files=new Map([['index.html',readFileSync(join(emptyFolder,'preview.html'))]])
  const version=reopened.archive.capture(project.id,files)
  reopened.completeEmpty(project.id,candidate.folder,candidate.hash,version.id,'preview.html')
  assert.equal(reopened.product(project.id).latest,version.id)
  assert.equal(reopened.product(project.id).empty,false)
  assert.deepEqual(inspectProject(emptyFolder).names,['preview.html'])
  await reopened.close()
})
test('non-index HTML candidate requires a selected file and opens its private snapshot',async t=>{
  const {dir,archive}=fixture(t)
  const folder=join(dir,'candidate-project')
  mkdirSync(folder)
  writeFileSync(join(folder,'landing.html'),'<!doctype html><html><body>候选页面</body></html>')
  const catalog=await Catalog.open(dir,archive)
  const info=inspectProject(folder)
  assert.deepEqual(info.candidates,['landing.html'])
  const p=catalog.prepare(info,{name:'候选项目',title:'候选页面',candidate:'landing.html'})
  assert.equal(catalog.archive.open(p.id,p.latest).files.get('index.html').toString(),readFileSync(join(folder,'landing.html'),'utf8'))
  assert.deepEqual(inspectProject(folder).names,['landing.html'])
  await catalog.close()
})
test('directory inspection protects configured and Profile roots without rejecting an ordinary folder',t=>{
  const {dir,folder}=fixture(t)
  const savedHome=process.env.HOME,savedArchive=process.env.ROOM_ARCHIVE
  t.after(()=>{if(savedHome===undefined)delete process.env.HOME;else process.env.HOME=savedHome
    if(savedArchive===undefined)delete process.env.ROOM_ARCHIVE;else process.env.ROOM_ARCHIVE=savedArchive})
  delete process.env.HOME;delete process.env.ROOM_ARCHIVE
  assert.equal(inspectProject(folder).folder,realpathSync(folder))
  const profile=join(dir,'profiles','discussion')
  mkdirSync(join(profile,'child'),{recursive:true})
  assert.throws(()=>inspectProject(profile),/不能选择/)
  assert.throws(()=>inspectProject(join(profile,'child')),/不能选择/)
  process.env.HOME=dir
  assert.throws(()=>inspectProject(dir),/不能选择/)
  assert.equal(inspectProject(folder).folder,realpathSync(folder))
  delete process.env.HOME
  process.env.ROOM_ARCHIVE=dir
  assert.throws(()=>inspectProject(folder),/不能选择/)
})
test('approved snapshot excludes credentials and links and detects source changes before creating a room',async t=>{
  const {dir,folder,archive}=fixture(t)
  writeFileSync(join(folder,'.env'),'hidden')
  writeFileSync(join(folder,'tokens.json'),'private')
  symlinkSync(join(folder,'.env'),join(folder,'leak.js'))
  const input=inspectProject(folder)
  assert.deepEqual(input.names,['index.html'])
  writeFileSync(join(folder,'index.html'),'<p>changed</p>')
  const catalog=await Catalog.open(dir,archive)
  assert.throws(()=>catalog.prepare(input,{name:'one',title:'home'}),/已改变/)
  assert.equal(catalog.db.products.length,2)
  await catalog.store.flushDurable()
  await catalog.close()
})
test('project creation is idempotent and workstream, topic, version and consent are isolated after restart',async t=>{
  const {dir,folder,archive}=fixture(t)
  const catalog=await Catalog.open(dir,archive)
  const history=new History(join(dir,'topics'),catalog.documents)
  const info=inspectProject(folder)
  const a=catalog.prepare(info,{name:'one',title:'home',source:true})
  assert.throws(()=>catalog.prepare(info,{name:'two',title:'home',source:false}),/已绑定至项目/)
  const otherFolder=join(dir,'another-site')
  mkdirSync(otherFolder)
  writeFileSync(join(otherFolder,'index.html'),'<button>Open</button>')
  const b=catalog.prepare(inspectProject(otherFolder),{name:'two',title:'home',source:false})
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
  await catalog.close()
  const again=await Catalog.open(dir,archive)
  assert.equal(again.product(a.id).main,a.main)
  assert.equal(again.product(b.id).source,false)
  const restored=new History(join(dir,'topics'),again.documents)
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
  await again.close()
})
test('new discussions clone the displayed Web build and keep their own identity, permissions and update history',async t=>{
  const {dir,folder,archive}=fixture(t)
  const catalog=await Catalog.open(dir,archive)
  t.after(async()=>{await catalog.store.flushDurable();await catalog.close()})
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
  const catalog=await Catalog.open(dir,archive)
  t.after(async()=>{await catalog.store.flushDurable();await catalog.close()})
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
  const catalog=await Catalog.open(dir,archive)
  t.after(async()=>{await catalog.store.flushDurable();await catalog.close()})
  const history=new History(join(dir,'topics'),catalog.documents)
  const topic=history.ensure('web'),p=catalog.product('web')
  const surfaces={active:{web:{kind:'web',key:'v1'}}}
  const reader=createPanelReader({catalog,history,surfaces})
  const scope={active:'web',version:'v1',roomId:topic.id}
  const task=catalog.tasks.createTask(p.ws,{title:'读取计价规则',status:'in_progress',assigneeAgentId:p.members.dev.id,deliveryTarget:'none'})
  topic.turns.push({time:Date.now(),question:'第二张票的价格怎么算',jobs:[
    {handle:'dev',taskId:task.id,answer:'两张票共 396 元',evidence:'not for the board'}
  ]})
  const docs=new LocalSharedSpaceProvider({
    db:catalog.store.db,workstreamsRoot:()=>join(catalog.folder,'coordination'),
    flush:()=>catalog.store.flushDurable(),assertWritable:id=>catalog.store.assertWritable(id)
  })
  const written=await docs.writeDoc({workstreamId:p.ws,path:'pricing.md',content:Buffer.from('价格'),mime:'text/markdown',actor:'dev'})
  assert.equal(written.ok,true)
  await docs.addComment(p.ws,{docPath:'pricing.md',author:'dev',body:'核实票价'})
  const tasks=await reader({...scope,tool:'tasks'})
  assert.equal(tasks.workstream.id,p.ws)
  assert.equal(tasks.tasks[0].id,task.id)
  assert.equal(tasks.agents.length,3)
  assert.equal(tasks.gitAvailable,false)
  const board=await reader({...scope,tool:'board'})
  assert.ok(board.events.some(e=>e.summary==='两张票共 396 元'&&e.taskId===task.id))
  assert.ok(!JSON.stringify(board.events).includes('not for the board'))
  const shared=await reader({...scope,tool:'docs'})
  assert.deepEqual(shared.docs.map(d=>d.path),['pricing.md'])
  assert.deepEqual(shared.comments.map(c=>c.body),['核实票价'])
  assert.equal((await reader({...scope,tool:'docs',path:'pricing.md'})).text,'价格')
  await assert.rejects(reader({...scope,tool:'docs',path:'../test-site/index.html'}))
  for(const other of [{active:'desktop'},{roomId:'other'},{version:'v2'}])
    await assert.rejects(reader({...scope,...other,tool:'agents'}))
  const pendingDoc=reader({...scope,tool:'docs',path:'pricing.md'})
  catalog.db.active='desktop'
  surfaces.active.desktop={kind:'desktop',key:'v1'}
  const desktop={...scope,active:'desktop',roomId:history.ensure('desktop').id}
  await assert.rejects(pendingDoc,/当前讨论室/)
  const separate=await reader({...desktop,tool:'docs'})
  assert.deepEqual(separate.docs,[])
  assert.deepEqual(separate.comments,[])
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
  const catalog=await Catalog.open(dir,archive)
  t.after(async()=>{await catalog.store.flushDurable();await catalog.close()})
  const history=new History(join(dir,'topics'),catalog.documents)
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

test('room invitation persists a local read-only member and keeps existing rooms separate',async t=>{
  const {dir,archive}=fixture(t)
  const catalog=await Catalog.open(dir,archive)
  const p=catalog.product('web')
  const member=catalog.invite('web','小满','测试验收')
  assert.ok(catalog.store.getAgent(p.ws,member.id).readOnly)
  assert.throws(()=>catalog.invite('web','小满','产品'),/重复/)
  assert.throws(()=>catalog.invite('web','阿澈二号','设计'),/重复/)
  assert.throws(()=>catalog.invite('web','@a','产品'),/名称/)
  await catalog.store.flushDurable()
  await catalog.close()
  const next=await Catalog.open(dir,archive)
  assert.equal(next.product('web').members[member.handle].id,member.id)
  assert.equal(next.product('desktop').members[member.handle],undefined)
  await next.store.flushDurable()
  await next.close()
})

test('attachment inputs are bounded bytes, not arbitrary local paths',async()=>{
  const {readMaterials}=await import('./materials.mjs')
  const file={name:'说明.md',bytes:Buffer.from('说明文字')}
  assert.deepEqual(readMaterials([file]),[{name:'说明.md',text:'说明文字'}])
  for(const invalid of [
    {...file,name:'../spec.md'},{...file,name:'broken.png'},{...file,name:'.env'},
    {...file,bytes:Buffer.alloc(0)},{...file,bytes:Buffer.alloc(33000,65)},
    {...file,bytes:Buffer.from([254,255])},{...file,bytes:Buffer.from([1,0])},
    {...file,bytes:Buffer.alloc(5242881,65)}
  ])assert.throws(()=>readMaterials([invalid]))
  assert.throws(()=>readMaterials(Array(5).fill(file)))
})
