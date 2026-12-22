import { randomUUID } from 'node:crypto'
import { resetContext, selectBuild, type History } from './history.js'
import { resolveRecipients, decideSubmission, teamBrief, aggregateReplies } from './team.js'
import { canAddress, availableDelegates } from './team-members.js'
import { TeamPool } from './team-pool.js'
import type { parseReply } from './agent.js'
import type { Catalog } from './catalog.js'
import type { Topic, Turn, Child, Submission, Job, Product, Options, ControlTurn } from './team.js'
import type { Member } from './team-members.js'

// The desktop bridge supplies transport and presentation. All scheduling decisions,
// transitions and task ownership remain here, including the send/steer/stop fences.
interface Runner {
  running?: boolean
  renew?: () => void
  pilot?: {
    alive: boolean; currentTurnId?: string
    steer(id:string, question:string):Promise<{turnId:string}>
    interrupt():Promise<boolean>
  }
  close(): Promise<void>
  run(thread: Child|Topic, job: Job, focus: Submission['focus'], signal: AbortSignal,
    notify: () => void, manager: Submission['manager'], materials: Submission['materials'],
    candidates: Member[],workspace?:{folder:string;valid:()=>boolean}): Promise<ReturnType<typeof parseReply>>
}
type Request = {p: Product; r: Topic; d: Submission; job: Job; member: Member; turn: Turn; review?: boolean}
type Run = Request & {
  controller: AbortController; runner: Runner; pending?: Promise<void>; stopping?: boolean;
  queue?: {turn: ControlTurn; d: Submission; question: string}; stopTurn?: ControlTurn
}
type Drivers = {
  catalog: Catalog; history: History; agent: Runner; createRunner(): Runner
  changed(): void
  review(p: Product, r: Topic, job: Job, input: Submission, signal: AbortSignal): Promise<void>
  present(run: Run): Promise<void>
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error)

function threadFor(r:Topic,member:Member,build:string):Topic|Child {
  if(member.handle==='main')return r
  const threads=r.threads??={}
  if(!threads[member.id]){
    threads[member.id]={id:randomUUID(),kind:r.kind,turns:[],evidence:{},
      session:{generation:1,delivered:[],volume:0,recover:true,tokens:null}}
  }
  const thread=threads[member.id]
  selectBuild(thread,build)
  return thread
}
function aggregate(t:Turn){
  const jobs=t.jobs
  if(!jobs?.length)return
  Object.assign(t,aggregateReplies(jobs))
  if(jobs.length===1){
    const j=jobs[0]
    Object.assign(t,{stats:j.stats,threadId:j.threadId,generation:j.generation,delivery:j.delivery,
      error:j.error,targetId:j.targetId,maintenance:j.maintenance,evidenceSent:j.evidenceSent,
      providerTurn:j.providerTurn,memberId:j.memberId,review:j.review,painted:j.painted})
  }
}
export class Team {
  readonly live=new Map<string,Run>()
  private readonly pool=new TeamPool<Runner>()
  private readonly workspaceQueue=new Map<string,Promise<void>>()
  private closed=false
  constructor(private readonly drivers:Drivers){}
  private get catalog(){return this.drivers.catalog}
  private get agent(){return this.drivers.agent}
  private get history(){return this.drivers.history}
  members(p:Product,r:Topic) {
    return Object.values(p.members).map(m=>{
      const run=this.live.get(m.id)
      const job=run?.job||r.turns.flatMap(t=>t.jobs||[]).reverse().find(j=>j.memberId===m.id)
      return {...m,unknown:!!this.catalog.store.getAgent(p.ws,m.id)?.lastOutcomeUnknown,working:!!run,task:job&&{id:job.taskId,revision:job.revision,question:job.question,
        status:job.status,updated:job.updated,receipt:job.receipt,queued:run?.queue?.turn.question}}
    })
  }
  active(r:Topic){return [...this.live.values()].filter(x=>x.r===r)}
  async acknowledge(p:Product,id:string){
    if(!Object.values(p.members).some(m=>m.id===id)||this.live.has(id))throw Error('无法确认此成员')
    const agent=this.catalog.store.getAgent(p.ws,id)
    if(!agent?.lastOutcomeUnknown)return
    if(agent.taskId&&this.catalog.tasks.readTask(p.ws,agent.taskId)?.status==='in_progress')
      this.catalog.tasks.updateTask(p.ws,agent.taskId,{status:'canceled'})
    this.catalog.store.acknowledgeUnknownOutcome(p.ws,id,{via:'person',actor:'person-message'})
    this.catalog.store.updateAgent(p.ws,id,{taskId:null})
    await this.catalog.store.flushWorkstreamDurable(p.ws)
    this.drivers.changed()
  }
  private checkMember(p:Product,m:Member){
    const agent=this.catalog.store.getAgent(p.ws,m.id)
    if(!agent||!canAddress(m,agent,p.ws,p.main))throw Error('该成员状态待核对，未发送')
    return agent
  }
  resolve(p:Product,r:Topic,d:Submission,v:Options) {
    return resolveRecipients(p,r,d,v)
  }
  preview(p:Product,r:Topic,d:Submission,v:Options){
    return this.resolve(p,r,d,v).map(({member,question})=>({member,question,thread:threadFor(r,member,d.focus.buildId)}))
  }
  submit(p:Product,r:Topic,d:Submission,v:Options) {
    if(this.closed)throw Error('讨论室已关闭')
    if(r.kind!==p.id||r.turns.some(t=>t.id===d.id))return
    const parts=this.resolve(p,r,d,v)
    for(const {member} of parts)this.checkMember(p,member)
    const decision=decideSubmission(parts,this.live,r,d,v)
    const run=this.live.get(parts[0].member.id)
    const entry=this.history.begin(r,d)
    if(!entry)return
    const turn:Turn=Object.assign(entry,{source:v.source==='voice'?'voice':'text',viewKey:d.viewKey,productId:r.kind,
      documentId:d.documentId,workstreamId:p.ws,withCode:d.withCode})
    if(d.materials?.length)turn.materials=d.materials.map(({name,raw})=>({name,image:!!raw}))
    if(r.draft?.text===turn.question)delete r.draft
    if(run){
      const control:ControlTurn=Object.assign(turn,{action:{taskId:run.job.taskId,memberId:run.job.memberId,
        name:run.job.name,revision:run.job.revision,receipt:'正在处理'}})
      if(decision==='stop')return this.stop(run,control)
      if(decision==='queue'){
        run.queue={turn:control,d,question:parts[0].question}
        control.action.receipt='本轮结束后处理'
        run.job.queued=turn.question
        run.job.queueId=turn.id
        return this.save(run)
      }
      return this.steer(run,control,parts[0].question)
    }
    turn.jobs=[]
    try{
      for(const part of parts){
        const info=this.catalog.tasks.createTask(p.ws,{title:part.member.name+' · '+part.question.slice(0,130),
          status:'in_progress',assigneeAgentId:part.member.id,deliveryTarget:'none'})
        turn.jobs.push(this.job(part.member,part.question,info.id,turn,part.prior?part.prior.revision+1:1))
      }
    }catch(e){
      for(const j of turn.jobs)this.catalog.tasks.updateTask(p.ws,j.taskId,{status:'canceled'})
      turn.status='failed';turn.error=message(e);delete turn.jobs;this.history.save(r);throw e
    }
    for(const {prior,proposal} of parts){
      if(prior){prior.resumed=turn.id;turn.transferredFrom=prior.name}
      if(proposal)proposal.delegated=turn.id
    }
    return Promise.all(turn.jobs.map((job,i)=>this.start({p,r,d,turn,job,member:parts[i].member,review:v.review===true&&parts.length===1&&job.handle==='main'})))
  }
  private job(member:Member,question:string,taskId:string,turn:Turn,revision:number):Job{
    return {id:randomUUID(),traceId:turn.id,taskId,memberId:member.id,handle:member.handle,name:member.name,role:member.role,
      question,revision,buildId:turn.buildId,focusRef:turn.focusRef,replyTo:turn.replyTo,label:turn.label,
      withCode:turn.withCode,status:'pending',receipt:'准备中',updated:Date.now()}
  }
  private save(run:Run){
    run.job.updated=Date.now()
    if(!this.history.rooms.has(run.r.id))return
    aggregate(run.turn)
    this.history.save(run.r)
    this.drivers.changed()
  }
  private async steer(run:Run,t:ControlTurn,question:string){
    const {job,runner}=run
    const pilot=runner.pilot
    const id=pilot?.currentTurnId
    if(!pilot||!id)throw Error('任务已变化，未发送干预')
    t.action.receipt='正在送达当前任务'
    const delivery=Promise.resolve().then(()=>pilot.steer(id,question)).then(response=>{
      if(response.turnId!==id)throw Error('轮次未确认')
      job.revision++
      this.invalidate(run.r,run.turn)
      ;(job.updates??=[]).push(question)
      Object.assign(t.action,{confirmed:true,revision:job.revision,receipt:'已送达当前任务'})
      job.receipt='按新要求处理中'
      runner.renew?.()
      t.status='complete'
    }).catch((e:unknown)=>{
      const unknown=!(e instanceof Error&&'certainty' in e&&e.certainty==='not_sent')
      t.action.receipt=unknown?'送达未知，未自动重发':'未送达，请重新选择任务或排队'
      job.unknown=unknown
      if(unknown){job.stale=true;job.receipt='引导送达未知，等待任务回报'}
      t.status='failed'
    }).finally(()=>{delete run.pending;this.save(run)})
    run.pending=delivery
    this.save(run)
    return delivery
  }
  private invalidate(r:Topic,turn:Turn){
    for(const t of r.turns){
      if(t.buildId!==turn.buildId||t===turn)continue
      for(const j of t.jobs||[])if(j.assignments?.length&&!j.delegated){j.stale=true;t.stale=true}
    }
  }
  private stop(run:Run,t:ControlTurn){
    const {job,runner,queue}=run
    if(queue){
      queue.turn.action.receipt='已按确认取消排队'
      queue.turn.status='cancelled'
      delete run.queue
      delete job.queueId
      delete job.queued
    }
    run.stopTurn=t
    run.stopping=true
    job.receipt=t.action.receipt='正在停止'
    const pilot=runner?.pilot
    if(pilot?.currentTurnId&&job.delivery==='accepted'){
      void pilot.interrupt().catch(()=>false).then(ok=>{
        if(!ok&&this.live.get(job.memberId)===run&&job.status==='pending'){
          job.receipt=t.action.receipt='停止结果待核对，仍在等待回报'
          this.save(run)
        }
      })
    }else run.controller.abort()
    this.save(run)
  }
  private readonly pending=new Set<Promise<void>>()
  private async projectTurn<T>(project:string,signal:AbortSignal,run:()=>Promise<T>):Promise<T>{
    const previous=this.workspaceQueue.get(project)??Promise.resolve()
    let release!:()=>void
    const held=new Promise<void>(resolve=>{release=resolve})
    const tail=previous.catch(()=>{}).then(()=>held)
    this.workspaceQueue.set(project,tail)
    try{
      await previous.catch(()=>{})
      signal.throwIfAborted()
      return await run()
    }finally{
      release()
      if(this.workspaceQueue.get(project)===tail)this.workspaceQueue.delete(project)
    }
  }
  private start(request:Request){
    const work=this.runJob(request)
    this.pending.add(work)
    const done=()=>this.pending.delete(work)
    void work.then(done,done)
    return work
  }
  private async runJob(request:Request):Promise<void>{
    const {p,r,d,job,member,turn}=request
    const {store,tasks}=this.catalog
    const thread=threadFor(r,member,turn.buildId)
    if(!('version' in thread))thread.turns.push(job)
    const scope={workstream:p.ws,product:p.id,topic:r.id,member:member.id,thread:thread.id,
      build:turn.buildId,withCode:turn.withCode}
    const runner=member.handle==='main'&&!this.agent.running?this.agent:
      this.pool.take(scope)??this.drivers.createRunner()
    const run:Run={...request,runner,controller:new AbortController()}
    this.live.set(member.id,run)
    const signal=run.controller.signal
    const notify=()=>{
      if(job.delivery==='accepted'&&!run.stopping)job.receipt=job.receipt||'已送达 · 处理中'
      this.save(run)
    }
    try{
      const record=this.checkMember(p,member)
      store.updateAgent(p.ws,member.id,{status:'running',taskId:job.taskId})
      notify()
      const perform=async()=>{
        await this.catalog.flush()
        signal.throwIfAborted()
        if(run.review)await this.drivers.review(p,r,job,d,signal)
        signal.throwIfAborted()
        const candidates=member.handle==='main'?
          availableDelegates(p.members,p.ws,p.main,id=>store.getAgent(p.ws,id),id=>this.live.has(id)):[]
        Object.assign(job,teamBrief(r,turn,job,candidates))
        if(turn.continued&&job.team)job.team.previous=turn.previous
        const workspace=member.handle==='main'&&p.id.startsWith('p-')&&p.folder&&this.catalog.bindingAvailable(p.project)
          ?{folder:p.folder,valid:()=>this.catalog.bindingAvailable(p.project)&&this.catalog.product(p.id).folder===p.folder}:undefined
        return runner.run(thread,job,d.focus,signal,notify,d.manager,d.materials,candidates,workspace)
      }
      const reply=member.handle==='main'
        ?await this.projectTurn(p.project,signal,()=>this.catalog.dispatch(p,r,job,perform))
        :await perform()
      if(run.pending)await run.pending
      if(thread!==r){
        Object.assign(r.evidence,thread.evidence)
        store.updateAgent(p.ws,member.id,{turnCount:record.turnCount+1,providerSessionId:job.threadId})
      }
      Object.assign(job,reply,{completedAt:Date.now(),status:'complete',receipt:'已完成',painted:false})
      if(job.assignments?.length)job.assignmentRevision=job.revision
      if(run.queue){job.stale=true;this.invalidate(r,turn)}
    }catch(e){
      if(run.pending)await run.pending
      const cancelled=(e instanceof Error&&'interrupted' in e&&e.interrupted===true)||signal.aborted&&!['unknown','sending','accepted'].includes(job.delivery??'')
      job.status=cancelled?'cancelled':'failed'
      if(!cancelled&&(job.delivery==='unknown'||run.stopping||/等待超时/.test(message(e))))job.unknown=true
      job.receipt=cancelled?'已停止':job.delivery==='unknown'||run.stopping?'结果待核对，未自动重发':'未完成'
      job.error=cancelled?'已停止':message(e).slice(0,350)
    }finally{
      if(run.stopTurn){
        const stopped=job.status==='cancelled'
        if(stopped)this.invalidate(r,turn)
        run.stopTurn.status=stopped?'complete':'failed'
        Object.assign(run.stopTurn.action,{confirmed:stopped,receipt:stopped?'已停止':job.answer?'已完成，未能中断':'停止结果待核对'})
      }
      delete job.team
      delete job.queueId
      delete job.queued
      this.live.delete(member.id)
      if(runner!==this.agent){
        if(job.status==='complete'&&!job.unknown&&!run.stopping&&runner.pilot?.alive)this.pool.release(scope,runner)
        else void runner.close()
      }
      const next=run.queue
      try{
        if(job.unknown){
          store.markAgentOutcomeUnknown(p.ws,member.id,'任务 '+job.taskId+' 送达或中断结果待核对')
          resetContext(thread)
        }else store.updateAgent(p.ws,member.id,{status:'idle',taskId:null})
        if(!next||!job.answer)tasks.updateTask(p.ws,job.taskId,{status:job.answer?'done':'canceled'})
        await store.flushWorkstreamDurable(p.ws)
      }finally{this.save(run)}
      if(next&&!this.closed){
        if(job.answer){
          const t:Turn=next.turn
          delete t.action
          const j=this.job(member,next.question,job.taskId,t,job.revision+1)
          t.jobs=[j]
          t.continued=true
          t.previous=[job.question.slice(0,240),...(job.updates||[]).slice(-2),job.answer.slice(0,200)]
          return this.start({p,r,d:next.d,job:j,turn:t,member})
        }
        next.turn.action.receipt='原任务未完成，未自动发送'
        next.turn.status='failed'
        this.save(run)
      }
    }
    if(!this.closed&&job.answer&&!job.stale&&!run.stopping)await this.drivers.present(run)
    this.save(run)
  }
  async close(){this.closed=true;this.pool.close();for(const run of this.live.values())run.controller.abort();await Promise.allSettled(this.pending)}
}
