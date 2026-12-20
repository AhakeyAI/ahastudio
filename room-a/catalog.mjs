import {execFileSync} from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { basename, join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, realpathSync } from 'node:fs'
import { WorkstreamStore } from '../dist-electron/workstream/workstream-store.js'
import { WorkstreamTaskStore } from '../dist-electron/workstream/workstream-tasks.js'
import { captureProject, fingerprint, custom, demoCopy, baseKind } from './versions.mjs'

export function inspectProject(path) {
  const folder=realpathSync(path)
  const {files,skipped,bytes}=captureProject(folder)
  let baseline='本机文件快照'
  try {
    const git=args=>execFileSync('git',['--no-optional-locks','-c','core.fsmonitor=false',...args],{cwd:folder,encoding:'utf8',stdio:['ignore','pipe','ignore'],timeout:2500}).trim()
    baseline='Git '+git(['rev-parse','--short','HEAD'])
    const changes=git(['status','--porcelain','--untracked-files=normal','--','.'])
    baseline+=changes?' · 存在未提交或未跟踪内容':' · 当前目录干净'
  }catch{}
  return {folder,title:basename(folder),baseline,names:[...files.keys()],skipped,bytes,hash:fingerprint(files)}
}
const demos=[
  {id:'web',title:'售票页',project:'tickets',type:'Web'},
  {id:'desktop',title:'创作工作台',project:'studio',type:'Electron'}
]
export class Catalog {
  constructor(folder,archive) {
    this.folder=folder
    this.archive=archive
    this.file=join(folder,'catalog.json')
    mkdirSync(folder,{recursive:true,mode:0o700})
    this.db=existsSync(this.file)?JSON.parse(readFileSync(this.file,'utf8')):
      {version:1,projects:[],products:structuredClone(demos),active:'web'}
    if(this.db.version!==1) throw Error('无法读取新版讨论室目录，原件已保留')
    for(const d of demos){
      const p=this.product(d.id)
      if(p.project==='examples')p.project=d.project
      let group=this.db.projects.find(g=>g.id===d.project)
      if(!group)this.db.projects.push(group={id:d.project,name:d.id==='web'?'WEB 售票页':'工作台'})
      group.base=d.id
      group.workspace=archive.projectFolder(d.id)
    }
    this.db.projects=this.db.projects.filter(g=>g.id!=='examples'||this.db.products.some(p=>p.project===g.id))
    this.store=new WorkstreamStore({rootDir:()=>join(folder,'coordination')})
    this.store.load()
    this.tasks=new WorkstreamTaskStore(this.store)
    for(const product of this.db.products) {
      if(!custom(product.id)&&!demoCopy(product.id)&&!demos.some(d=>d.id===product.id)) throw Error('无效产品标识')
      this.bind(product)
    }
    this.save()
  }
  save() {
    const temp=this.file+'.'+randomUUID()
    writeFileSync(temp,JSON.stringify(this.db),{mode:0o600,flush:true})
    renameSync(temp,this.file)
  }
  bind(product) {
    const cwd=join(this.folder,'rooms',product.id)
    mkdirSync(cwd,{recursive:true,mode:0o700})
    let ws=product.ws?this.store.getWorkstream(product.ws):
      this.store.listWorkstreams().find(w=>w.orchestratorCwd===cwd)
    if(!ws && !product.ws) ws=this.store.createWorkstream({
      title:product.title,goal:'只读产品讨论',orchestratorCwd:cwd,cliId:'codex',
      autonomy:{memberCeiling:{policy:'read-only',network:false},autoTeamForComplexTasks:false}
    })
    if(!ws || ws.orchestratorCwd!==cwd || ws.status!=='active' || ws.autonomy.memberCeiling.policy!=='read-only')
      throw Error('讨论室编排绑定失效，未切换到其他房间')
    product.ws=ws.id
    product.main=ws.orchestratorAgentId
    this.store.updateAgent(ws.id,product.main,{readOnly:true,title:'林夏 · 主 Agent'})
    product.members??={}
    for(const [handle,name,role,aliases] of [
      ['main','林夏','主 Agent',['主助手','主智能体','主代理','主持人','主Agent','主 agent']],
      ['design','阿澈','设计',['设计师','设计助手','设计智能体']],
      ['dev','小屿','开发',['开发者','开发助手','开发智能体','程序员']]
    ]){
      const prior=product.members[handle]
      let agent=prior?this.store.getAgent(ws.id,prior.id):handle==='main'?this.store.getAgent(ws.id,product.main):
        this.store.listAgents(ws.id).find(a=>a.handle===handle)
      if(!agent&&!prior&&handle!=='main')agent=this.store.insertAgent(ws.id,{handle,title:name+' · '+role,role:'task-agent',cliId:'codex',readOnly:true,cwd})
      if(!agent||!agent.readOnly||agent.archived||(handle==='main'?agent.id!==product.main:agent.handle!==handle||agent.role!=='task-agent'))throw Error('房间成员绑定已失效')
      product.members[handle]={id:agent.id,handle,name,role,aliases}
    }
    this.store.flushWorkstreamSync(ws.id)
  }
  product(id) {
    const product=this.db.products.find(p=>p.id===id)
    if(!product) throw Error('产物不存在')
    return product
  }
  products() {
    return this.db.projects.map(({id,name,base,workspace})=>({id,name,base,workspace,items:this.db.products.filter(p=>p.project===id)
      .map(({id,title,type})=>({id,title,type}))}))
  }
  roomBase({project,base}) {
    const g=this.db.projects.find(g=>g.id===project)
    if(!g)throw Error('无效项目')
    const id=base??g.base??this.db.products.find(p=>p.project===project)?.id
    const product=this.product(id)
    if(product.project!==project)throw Error('所选产物不属于当前项目')
    return product
  }
  createFromView(request,surfaces,sources) {
    const base=this.roomBase(request)
    const view=surfaces.active[base.id]
    if(request.version!==undefined && (!view || view.key!==request.version || this.db.active!==base.id))
      throw Error('当前产物或版本已变化，请重新创建讨论室')
    // A comparison point's key is distinct from its snapshot ID.
    return this.createRoom(request,view?.id??surfaces.latest[base.id]??base.latest,sources?.[base.id])
  }
  createRoom(request,buildId,source) {
    const base=this.roomBase(request)
    const project=base.project
    let {title}=request
    if(typeof title!=='string'||!title.trim()||title.length>60)throw Error('请填写讨论室名称')
    title=title.trim()
    if(this.db.products.some(p=>p.project===project&&p.title===title))throw Error('本项目已有同名讨论室')
    const imported=custom(base.id)
    const id=(imported?'p-':'d-'+baseKind(base.id)+'-')+randomUUID()
    const build=this.archive.capture(id,this.archive.open(base.id,buildId).files)
    const share=source??base.source??!imported
    const p={id,project,title,latest:build.id,type:base.type,source:share===true&&request.source!==false,
      ...(imported?{folder:base.folder,baseline:base.baseline}:{})}
    this.db.products.push(p)
    this.save()
    this.bind(p)
    this.save()
    return p
  }
  prepare(info,{project,name,title,source}) {
    const existing=this.db.products.find(p=>p.folder===info.folder && (p.project===project||
      (!project&&this.db.projects.find(g=>g.id===p.project)?.name===name)))
    if(existing) {
      if(existing.failed){
        const {files}=captureProject(info.folder)
        if(fingerprint(files)!==info.hash) throw Error('文件已改变，请重选目录核对清单')
        existing.latest=this.archive.capture(existing.id,files).id
        existing.source=source===true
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
      group={id:randomUUID(),name:name.trim()}
    }
    if(this.db.products.some(p=>p.project===group.id && p.title===title.trim())) throw Error('同项目内请使用不同产物名')
    const {files}=captureProject(info.folder)
    if(fingerprint(files)!==info.hash) throw Error('文件已改变，请重选目录核对清单')
    const id='p-'+randomUUID()
    const build=this.archive.capture(id,files)
    const p={id,project:group.id,title:title.trim(),folder:info.folder,baseline:info.baseline,latest:build.id,type:'Web',source:source===true}
    if(!project) this.db.projects.push(group)
    this.db.products.push(p)
    this.save()
    this.bind(p)
    this.save()
    return p
  }
  // The visual pilot runs as the only coordinator. Never open a second general-purpose CLI.
  async dispatch(product,room,turn,run) {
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
      this.store.flushWorkstreamSync(ws)
    }
  }
  async review(product,turn,run) {
    const {ws,main}=product
    const cwd=this.store.getWorkstream(ws).orchestratorCwd
    let reviewer=this.store.listAgents(ws).find(a=>a.handle==='review')
    if(!reviewer) reviewer=this.store.insertAgent(ws,{handle:'review',title:'选区核对',role:'task-agent',cliId:'codex',readOnly:true,cwd})
    if(!reviewer.readOnly||reviewer.lastOutcomeUnknown) throw Error('核对任务状态异常，请使用普通提问')
    const task=this.tasks.createTask(ws,{title:'只读核对 · '+turn.id,status:'in_progress',assigneeAgentId:reviewer.id,deliveryTarget:'none'})
    turn.review={taskId:task.id,memberId:reviewer.id}
    this.store.updateAgent(ws,reviewer.id,{status:'running',taskId:task.id})
    try {
      const result=await run()
      Object.assign(turn.review,{answer:result.answer,refs:result.refs})
      this.tasks.updateTask(ws,task.id,{status:'done'})
      this.store.appendBoardEvent(ws,{kind:'agent-message',from:'review',to:[this.store.getAgent(ws,main).handle],taskId:task.id,summary:'已核对选区 · '+turn.id,refs:[]})
      return result.answer.slice(0,900)
    } catch(e) {
      this.tasks.updateTask(ws,task.id,{status:'canceled'})
      throw e
    } finally { this.store.updateAgent(ws,reviewer.id,{status:'idle',taskId:null}) }
  }
}
