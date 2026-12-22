import { openProfile } from '../persistence/sqlite/client.js'
import { RoomDocuments } from './documents.js'
import { readB2Topics } from './history.js'
import { z } from 'zod'
import type { ArtifactVersionManager } from './versions.js'
import {execFileSync} from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { basename, join, parse, resolve, sep } from 'node:path'
import { existsSync, mkdirSync, readFileSync, realpathSync, lstatSync, accessSync, constants } from 'node:fs'
import { WorkstreamStore } from '../workstream/workstream-store.js'
import { WorkstreamTaskStore } from '../workstream/workstream-tasks.js'
import { captureProject, scanProject, fingerprint, custom, demoCopy, baseKind } from './versions.js'

export function inspectProject(path:string,options?:{userData?:string}) {
  let folder:string
  try{folder=realpathSync(path)}catch{throw Error('所选文件夹不存在或无法访问，请重新选择')}
  if(lstatSync(path).isSymbolicLink() || !lstatSync(folder).isDirectory())throw Error('请选择真实可读的目录，不能使用符号链接')
  const restricted=(configured:string|undefined,includeChildren:boolean)=>{
    if(!configured?.trim())return false
    const root=existsSync(configured)?realpathSync(configured):resolve(configured)
    return folder===root||(includeChildren&&folder.startsWith(root+sep))
  }
  const parts=folder.split(sep)
  if(folder===parse(folder).root||restricted(process.env.HOME,false)||restricted(process.env.ROOM_ARCHIVE,true)||
    restricted(options?.userData,true)||parts.includes('.room-a')||
    parts.some((part,i)=>part==='profiles'&&['default','discussion'].includes(parts[i+1])))
    throw Error('不能选择系统根目录、家目录或应用数据目录')
  try{accessSync(folder,constants.R_OK)}catch{throw Error('所选文件夹没有读取权限，请重新选择')}
  const {files,skipped,bytes}=scanProject(folder)
  let baseline='本机文件快照'
  try {
    const git=(args:string[])=>execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false',...args],{cwd:folder,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:2500}).trim()
    baseline='Git '+git(['rev-parse','--short','HEAD'])
    const changes=git(['status','--porcelain','--untracked-files=normal','--','.'])
    baseline+=changes?' · 存在未提交或未跟踪内容':' · 当前目录干净'
  }catch{}
  const candidates=[...files].filter(([name,body])=>/\.html$/i.test(name)&&
    (name==='index.html'||/<(?:!doctype\s+html|html[\s>])/i.test(body.toString('utf8',0,Math.min(body.length,4096)))))
    .map(([name])=>name).sort()
  return {folder,title:basename(folder),baseline,names:[...files.keys()],skipped,bytes,candidates,hash:fingerprint(files)}
}
const memberSchema=z.strictObject({
  id:z.string(),handle:z.string(),name:z.string(),role:z.string(),aliases:z.array(z.string())
})
const productSchema=z.strictObject({
  id:z.string(),project:z.string(),title:z.string(),type:z.enum(['Web','Electron']),
  latest:z.string().optional(),lastKey:z.string().optional(),folder:z.string().optional(),
  entry:z.string().optional(),
  baseline:z.string().optional(),source:z.boolean().optional(),failed:z.boolean().optional(),
  empty:z.boolean().optional(),
  ws:z.string().optional(),main:z.string().optional(),members:z.record(z.string(),memberSchema).optional()
})
export const catalogSchema=z.strictObject({
  version:z.literal(1),active:z.string(),products:z.array(productSchema),
  projects:z.array(z.strictObject({id:z.string(),name:z.string(),base:z.string().optional(),workspace:z.string().optional(),folder:z.string().optional(),bindingHash:z.string().optional()}))
})
type Product=z.infer<typeof productSchema>
type BoundProduct=Required<Pick<Product,'ws'|'members'|'main'>> & Product
type RoomSpec={title:string;project:string;base?:string;version?:string;source?:boolean}
type RequestTurn={id:string;workstreamId?:string;memberId?:string;threadId?:string;review?:{taskId:string;memberId:string}}
const demos:Product[]=[
  {id:'web',title:'售票页',project:'tickets',type:'Web'},
  {id:'desktop',title:'创作工作台',project:'studio',type:'Electron'}
]
export class Catalog {
  private closing?:Promise<void>
  readonly db:z.infer<typeof catalogSchema>
  readonly store:WorkstreamStore
  readonly tasks:WorkstreamTaskStore
  static async open(folder:string,archive:ArtifactVersionManager,options?:{profileRoot:string; previous?:string;userData?:string}) {
    const profile=await openProfile(options?.profileRoot??join(folder,'sqlite'))
    try {
      if(profile.readOnly)throw Error('讨论室数据来自更新版本，请升级后打开')
      const store=new WorkstreamStore({db:profile.orchestration,rootDir:()=>join(folder,'coordination')})
      const documents=await RoomDocuments.load(profile.appState,()=>store.flushDurable())
      const previous=options?.previous
      const file=previous&&join(previous,'products','catalog.json')
      const importing=!documents.get('catalog')&&!!file&&existsSync(file)
      if(importing&&realpathSync(file)!==file)throw Error('旧目录路径异常')
      const raw=documents.get('catalog')??(importing?JSON.parse(readFileSync(file,'utf8')):
        {version:1,projects:[],products:structuredClone(demos),active:'web'})
      const data=catalogSchema.parse(raw)
      const topics=importing?readB2Topics(previous,folder):null
      await store.load({orchestratorCwd:folder,cliId:'codex'})
      const catalog=new Catalog(folder,archive,profile,store,documents,data,importing,options?.userData)
      if(topics)for(const [id,doc] of topics)documents.put(id,doc)
      catalog.save()
      await catalog.flush()
      return catalog
    }catch(error){await profile.close();throw error}
  }
  private constructor(readonly folder:string,readonly archive:ArtifactVersionManager,
    private profile:Awaited<ReturnType<typeof openProfile>>,store:WorkstreamStore,
    readonly documents:RoomDocuments,data:z.infer<typeof catalogSchema>,importing:boolean,readonly userData?:string) {
    mkdirSync(folder,{recursive:true,mode:0o700})
    this.db=data
    const ids=new Set(this.db.products.map(p=>p.id))
    if(ids.size!==this.db.products.length || !ids.has(this.db.active))throw Error('讨论室身份异常')
    for(const d of demos){
      const p=this.db.products.find(x=>x.id===d.id)
      if(!p)throw Error('内置产物缺失')
      if(p.project==='examples')p.project=d.project
      let group=this.db.projects.find(g=>g.id===d.project)
      if(!group)this.db.projects.push(group={id:d.project,name:d.id==='web'?'WEB 售票页':'工作台'})
      group.base=d.id
      group.workspace=archive.projectFolder(d.id)
    }
    this.db.projects=this.db.projects.filter(g=>g.id!=='examples'||this.db.products.some(p=>p.project===g.id))
    // Legacy catalogs carried the directory only on their product. Preserve
    // mixed legacy projects, and promote unambiguous bindings in place.
    for(const group of this.db.projects){
      if(group.folder)continue
      const folders=[...new Set(this.db.products.filter(p=>p.project===group.id).map(p=>p.folder).filter((p):p is string=>!!p))]
      if(folders.length===1)group.folder=folders[0]
    }
    this.store=store
    this.tasks=new WorkstreamTaskStore(this.store)
    for(const product of this.db.products) {
      if(!custom(product.id)&&!demoCopy(product.id)&&!demos.some(d=>d.id===product.id)) throw Error('无效产品标识')
      const guests=importing?Object.values(product.members??{}).filter(m=>/^guest-[1-3]$/.test(m.handle)):[]
      if(importing){
        delete product.ws
        delete product.main
        delete product.members
        if(product.id==='desktop')delete product.lastKey
      }
      this.bind(product)
      for(const guest of guests)this.invite(product.id,guest.name,guest.role,false)
    }
  }
  save(){this.documents.put('catalog',this.db)}
  flush(){return this.documents.flush()}
  close(){
    return this.closing??=(async()=>{
      try{await this.documents.close()}finally{this.store.close();await this.profile.close()}
    })()
  }
  bind(product:Product) {
    const cwd=join(this.folder,'rooms',product.id)
    mkdirSync(cwd,{recursive:true,mode:0o700})
    let ws=product.ws?this.store.getWorkstream(product.ws):
      this.store.listWorkstreams().find(w=>w.orchestratorCwd===cwd)
    if(!ws && !product.ws) ws=this.store.createWorkstream({
      title:product.title,goal:'只读产品讨论',orchestratorCwd:cwd,cliId:'codex',
      autonomy:{memberCeiling:{policy:'read-only',network:false,permission:{permissionMode:'ask',readOnly:true}},autoTeamForComplexTasks:false}
    })
    if(!ws || ws.orchestratorCwd!==cwd || ws.status!=='active' || ws.autonomy.memberCeiling.policy!=='read-only'||ws.autonomy.memberCeiling.network||!ws.autonomy.memberCeiling.permission?.readOnly)
      throw Error('讨论室编排绑定失效，未切换到其他房间')
    product.ws=ws.id
    product.main=ws.orchestratorAgentId
    this.store.updateAgent(ws.id,product.main,{readOnly:true,title:'林夏 · 主 Agent'})
    product.members??={}
    for(const [handle,name,role,aliases] of [
      ['main','林夏','主 Agent',['主助手','主智能体','主代理','主持人','主Agent','主 agent']],
      ['design','阿澈','设计',['设计师','设计助手','设计智能体']],
      ['dev','小屿','开发',['开发者','开发助手','开发智能体','程序员']]
    ] as [string,string,string,string[]][]){
      const prior=product.members[handle]
      let agent=prior?this.store.getAgent(ws.id,prior.id):handle==='main'?this.store.getAgent(ws.id,product.main):
        this.store.listAgents(ws.id).find(a=>a.handle===handle)
      if(!agent&&!prior&&handle!=='main')agent=this.store.insertAgent(ws.id,{handle,title:name+' · '+role,role:'task-agent',cliId:'codex',readOnly:true,cwd})
      if(!agent||!agent.readOnly||agent.archived||(handle==='main'?agent.id!==product.main:agent.handle!==handle||agent.role!=='task-agent'))throw Error('房间成员绑定已失效')
      product.members[handle]={id:agent.id,handle,name,role,aliases}
    }
    const members=Object.entries(product.members)
    if(members.length>6 || new Set(members.map(([,m])=>m.id)).size!==members.length)throw Error('讨论室成员数量或身份异常')
    for(const [key,m] of members){
      if(['main','design','dev'].includes(key))continue
      const agent=this.store.getAgent(ws.id,m.id)
      if(!/^guest-[1-3]$/.test(key)||m.handle!==key||agent?.handle!==key||agent.archived||
         agent.role!=='task-agent'||!agent.readOnly||m.aliases.length||!/^([\p{L}\p{N}]){2,12}$/u.test(m.name))
        throw Error('受邀成员绑定已失效')
    }
  }
  product(id:string):BoundProduct {
    const product=this.db.products.find(p=>p.id===id)
    if(!product) throw Error('产物不存在')
    const {ws,main,members}=product
    if(!ws||!main||!members)throw Error('讨论室尚未绑定')
    return Object.assign(product,{ws,main,members})
  }
  invite(active:string,name:string,role:string,persist=true){
    const p=this.product(active)
    const members=Object.values(p.members)
    if(members.length>=6)throw Error('当前讨论室最多支持 6 位智能体')
    if(typeof name!=='string'||!/^([\p{L}\p{N}]){2,12}$/u.test(name))throw Error('名称需为 2 至 12 个汉字、字母或数字')
    if(typeof role!=='string'||!role.trim()||role.length>32||/[\r\n]/.test(role))throw Error('请填写不超过 32 个字的职责')
    const key=name.toLowerCase()
    const names=members.flatMap(m=>[m.name,m.handle,...m.aliases]).map(s=>s.toLowerCase())
    if(names.some(n=>n.startsWith(key)||key.startsWith(n)))throw Error('与已有成员称呼重复，请换个名字')
    const handle='guest-'+(members.length-2)
    const cwd=this.store.getWorkstream(p.ws)?.orchestratorCwd
    if(!cwd)throw Error("编排绑定不存在")
    const agent=this.store.listAgents(p.ws).find(m=>m.handle===handle)??this.store.insertAgent(p.ws,{handle,title:name+' · '+role,role:'task-agent',cliId:'codex',readOnly:true,cwd})
    if(!agent.readOnly||agent.archived||agent.role!=='task-agent'||agent.title!==name+' · '+role)throw Error('请先核对受邀成员身份')
    p.members[handle]={id:agent.id,handle,name,role,aliases:[]}
    if(persist)this.save()
    return p.members[handle]
  }
  products() {
    return this.db.projects.map(({id,name,base,workspace})=>({id,name,base,workspace,items:this.db.products.filter(p=>p.project===id)
      .map(({id,title,type})=>({id,title,type}))}))
  }
  folderBinding(folder:string){
    const canonical=realpathSync(folder)
    const existing=this.db.projects.find(g=>g.folder===canonical)
    const overlaps=this.db.projects.filter(g=>g.folder&&g.folder!==canonical&&
      (canonical.startsWith(g.folder+sep)||g.folder.startsWith(canonical+sep)))
    return {existing:existing?{id:existing.id,name:existing.name}:null,
      overlaps:overlaps.map(g=>({id:g.id,name:g.name,folder:g.folder}))}
  }
  bindingAvailable(projectId:string){
    const group=this.db.projects.find(g=>g.id===projectId)
    if(!group?.folder)return true
    try{
      return realpathSync(group.folder)===group.folder&&lstatSync(group.folder).isDirectory()&&
        (accessSync(group.folder,constants.R_OK),true)
    }catch{return false}
  }
  requireBinding(projectId:string){
    if(!this.bindingAvailable(projectId))throw Error('绑定目录不可用；历史快照可只读回看，请先重定位文件夹')
  }
  relocate(projectId:string,info:ReturnType<typeof inspectProject>,allowChanged=false){
    const verified=inspectProject(info.folder,{userData:this.userData})
    if(verified.hash!==info.hash)throw Error('目录已变化，请重新扫描后核对')
    info=verified
    const group=this.db.projects.find(g=>g.id===projectId)
    if(!group?.folder||this.bindingAvailable(projectId))throw Error('当前绑定目录正常，不能更换')
    if(this.db.projects.some(g=>g.id!==projectId&&g.folder===info.folder))throw Error('该目录已绑定其他项目')
    if(group.bindingHash&&group.bindingHash!==info.hash&&!allowChanged)throw Error('重定位目录与原始基线不同，请核对后重试')
    group.folder=info.folder
    group.bindingHash=info.hash
    for(const product of this.db.products.filter(p=>p.project===projectId&&p.folder))product.folder=info.folder
    this.save()
  }
  roomBase({project,base}:RoomSpec) {
    const g=this.db.projects.find(g=>g.id===project)
    if(!g)throw Error('无效项目')
    const id=base??g.base??this.db.products.find(p=>p.project===project)?.id
    if(!id)throw Error('所选产物不存在')
    const product=this.product(id)
    if(product.project!==project)throw Error('所选产物不属于当前项目')
    return product
  }
  createFromView(request:RoomSpec,surfaces:{active:Record<string,{key:string;id:string}>;latest:Record<string,string>},sources?:Record<string,boolean>) {
    const base=this.roomBase(request)
    const view=surfaces.active[base.id]
    if(request.version!==undefined && (!view || view.key!==request.version || this.db.active!==base.id))
      throw Error('当前产物或版本已变化，请重新创建讨论室')
    // A comparison point's key is distinct from its snapshot ID.
    return this.createRoom(request,view?.id??surfaces.latest[base.id]??base.latest,sources?.[base.id])
  }
  createRoom(request:RoomSpec,buildId?:string,source?:boolean) {
    const base=this.roomBase(request)
    const project=base.project
    let {title}=request
    if(typeof title!=='string'||!title.trim()||title.length>60)throw Error('请填写讨论室名称')
    title=title.trim()
    if(this.db.products.some(p=>p.project===project&&p.title===title))throw Error('本项目已有同名讨论室')
    if(!buildId)throw Error('产物基线已失效')
    const imported=custom(base.id)
    const id=(imported?'p-':'d-'+baseKind(base.id)+'-')+randomUUID()
    const build=this.archive.capture(id,this.archive.open(base.id,buildId).files)
    const share=source??base.source??true
    const p:Product={id,project,title,latest:build.id,type:base.type,source:share===true&&request.source!==false,
      ...(imported?{folder:base.folder,entry:base.entry,baseline:base.baseline}:{})}
    this.db.products.push(p)
    this.bind(p)
    this.save()
    return p
  }
  prepare(info:ReturnType<typeof inspectProject>,{project,name,title,source,candidate}:{project?:string;name?:string;title:string;source?:boolean;candidate?:string}) {
    const folder=inspectProject(info.folder,{userData:this.userData}).folder
    if(folder!==info.folder)throw Error('目录路径已变化，请重新选择')
    const bound=this.db.projects.find(g=>g.folder===folder)
    if(bound && bound.id!==project)throw Error(`该文件夹已绑定至项目 ${bound.name}，请直接打开已有项目`)
    const existing=this.db.products.find(p=>p.folder===info.folder && (p.project===project||
      (!project&&this.db.projects.find(g=>g.id===p.project)?.name===name)))
    if(existing) {
      if(existing.failed){
        const {files}=captureProject(info.folder)
        if(fingerprint(files)!==info.hash) throw Error('文件已改变，请重选目录核对清单')
        existing.latest=this.archive.capture(existing.id,files).id
        existing.source=source!==false
        existing.failed=false
        this.save()
      }
      return existing
    }
    if(typeof title!=='string'||!title.trim()||title.length>60) throw Error('请填写产物名称')
    let group=this.db.projects.find(g=>g.id===project)
    if(!group) {
      if(project||typeof name!=='string'||!name.trim()||name.length>60) throw Error('请填写项目名称')
      if(this.db.projects.some(g=>g.name===name.trim())) throw Error('项目重名，请选择已有项目')
      group={id:randomUUID(),name:name.trim(),folder,bindingHash:info.hash}
    }
    if(this.db.products.some(p=>p.project===group?.id && p.title===title.trim())) throw Error('同项目内请使用不同产物名')
    if(group.folder&&group.folder!==folder)throw Error('项目绑定目录已锁定')
    const {files}=scanProject(info.folder)
    if(fingerprint(files)!==info.hash) throw Error('文件已改变，请重选目录核对清单')
    const chosen=candidate??(info.candidates.length===1?info.candidates[0]:undefined)
    if(!chosen||!info.candidates.includes(chosen)||!files.has(chosen))throw Error('请先选择可视化产物')
    if(chosen!=='index.html')files.set('index.html',files.get(chosen)!)
    const id='p-'+randomUUID()
    const build=this.archive.capture(id,files)
    const p:Product={id,project:group.id,title:title.trim(),folder:info.folder,entry:chosen,baseline:info.baseline,latest:build.id,type:'Web',source:source!==false}
    if(!project) this.db.projects.push(group)
    else {group.folder??=folder;group.bindingHash??=info.hash}
    this.db.products.push(p)
    this.bind(p)
    this.save()
    return p
  }
  prepareEmpty(info:ReturnType<typeof inspectProject>,options:{name:string;title:string;source?:boolean}){
    if(info.candidates.length)throw Error('已识别到可视化产物，请先选择')
    const fresh=inspectProject(info.folder,{userData:this.userData})
    if(fresh.hash!==info.hash||fresh.candidates.length)throw Error('目录已变化，请重新核对扫描清单')
    if(this.folderBinding(info.folder).existing)throw Error('该目录已有绑定项目，请直接打开')
    const name=options.name.trim(),title=options.title.trim()
    if(!name||name.length>60||!title||title.length>60)throw Error('请填写项目与讨论室名称')
    if(this.db.projects.some(g=>g.name===name))throw Error('项目重名，请选择已有项目')
    const group={id:randomUUID(),name,folder:info.folder,bindingHash:info.hash}
    const product:Product={id:'p-'+randomUUID(),project:group.id,title,type:'Web',folder:info.folder,
      source:options.source!==false,empty:true}
    this.db.projects.push(group)
    this.db.products.push(product)
    this.bind(product)
    this.save()
    return product
  }
  completeEmpty(id:string,folder:string,hash:string,versionId:string,entry:string){
    const product=this.product(id)
    if(!product.empty||!product.folder||product.folder!==folder)throw Error('空项目身份已变化')
    this.requireBinding(product.project)
    const info=inspectProject(folder,{userData:this.userData})
    if(info.hash!==hash||!info.candidates.includes(entry))throw Error('产物目录已变化，请等待重新扫描')
    product.latest=versionId
    product.lastKey=versionId
    product.entry=entry
    product.empty=false
    const group=this.db.projects.find(g=>g.id===product.project)
    if(group)group.bindingHash=hash
    this.save()
  }
  // The visual pilot runs as the only coordinator. Never open a second general-purpose CLI.
  async dispatch<T>(product:BoundProduct,room:{kind:string},turn:RequestTurn,run:()=>Promise<T>) {
    const {ws,main,id}=product
    const agent=this.store.getAgent(ws,main)
    if(room.kind!==id||agent?.role!=='orchestrator'||!agent.readOnly||agent.archived) throw Error('主 Agent 身份不匹配')
    if(agent.lastOutcomeUnknown)throw Error('请先在成员与任务中核对上次结果')
    turn.workstreamId=ws
    turn.memberId=main
    this.store.updateAgent(ws,main,{status:'running'})
    try {
      const reply=await run()
      this.store.updateAgent(ws,main,{turnCount:agent.turnCount+1,providerSessionId:turn.threadId})
      return reply
    } finally {
      this.store.updateAgent(ws,main,{status:'idle'})
      await this.store.flushWorkstreamDurable(ws)
    }
  }
  async review(product:BoundProduct,turn:RequestTurn,run:()=>Promise<{answer:string;refs:string[]}>) {
    const {ws,main}=product
    const cwd=this.store.getWorkstream(ws)?.orchestratorCwd
    if(!cwd)throw Error("编排绑定不存在")
    let reviewer=this.store.listAgents(ws).find(a=>a.handle==='review')
    if(!reviewer) reviewer=this.store.insertAgent(ws,{handle:'review',title:'选区核对',role:'task-agent',cliId:'codex',readOnly:true,cwd})
    if(!reviewer.readOnly||reviewer.lastOutcomeUnknown) throw Error('核对任务状态异常，请使用普通提问')
    const task=this.tasks.createTask(ws,{title:'只读核对 · '+turn.id,status:'in_progress',assigneeAgentId:reviewer.id,deliveryTarget:'none'})
    turn.review={taskId:task.id,memberId:reviewer.id}
    this.store.updateAgent(ws,reviewer.id,{status:'running',taskId:task.id})
    try {
      await this.flush()
      const result=await run()
      Object.assign(turn.review,{answer:result.answer,refs:result.refs})
      this.tasks.updateTask(ws,task.id,{status:'done'})
      this.store.appendBoardEvent(ws,{kind:'agent-message',from:'review',to:[this.store.getAgent(ws,main)?.handle??"orchestrator"],taskId:task.id,summary:'已核对选区 · '+turn.id,refs:[]})
      return result.answer.slice(0,900)
    } catch(e) {
      this.tasks.updateTask(ws,task.id,{status:'canceled'})
      throw e
    } finally { this.store.updateAgent(ws,reviewer.id,{status:'idle',taskId:null}) }
  }
}
