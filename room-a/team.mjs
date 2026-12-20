import { randomUUID } from 'node:crypto'
import { resetContext,selectBuild } from './history.mjs'
import { route,isStop } from './routing.mjs'
import { RoomAgent } from './agent.mjs'

function threadFor(r,member,build) {
  if(member.handle==='main')return r
  const threads=r.threads??={}
  if(!threads[member.id]){
    const thread=threads[member.id]={id:randomUUID(),kind:r.kind,turns:[],evidence:{}}
    resetContext(thread)
  }
  const thread=threads[member.id]
  selectBuild(thread,build)
  return thread
}
function aggregate(t){
  const jobs=t.jobs
  const replies=jobs.filter(j=>j.answer)
  t.status=jobs.some(j=>j.status==='pending')?'pending':replies.length?'complete':jobs[0].status
  t.answer=replies.map(j=>jobs.length>1?j.name+' · '+j.answer:j.answer).join('\n\n')
  t.refs=[...new Set(replies.flatMap(j=>j.refs))]
  t.say=replies.map(j=>j.say).join('。')
  t.stale=jobs.some(j=>j.stale)
  if(jobs.length===1){
    const j=jobs[0]
    for(const key of ['stats','threadId','generation','delivery','error','targetId','maintenance','evidenceSent','providerTurn','memberId','review','painted'])t[key]=j[key]
  }
}
function brief(r,t,j){
  const other=r.turns.filter(x=>x!==t&&x.buildId===t.buildId)
  // Synchronize just the latest public result per colleague. The explicit name wins
  // even when more recent unrelated work has filled the end of the timeline.
  const latest=new Map()
  const constraints=new Map()
  for(const x of other){
    for(const y of x.jobs||[]){
      if(y.memberId===j.memberId||!y.answer||y.stale)continue
      latest.set(y.memberId,{message:x.id,task:y.taskId,revision:y.revision,member:y.name,
        question:y.question.slice(0,90),answer:y.answer.slice(0,280)})
    }
    if(x.action?.confirmed)constraints.set(x.action.memberId,[x.action.name,x.question.slice(0,140),x.action.receipt,x.action.taskId,x.action.revision])
  }
  const reports=[...latest.values()]
  const changes=[...constraints.values()]
  j.sources=reports.map(({question,answer,...source})=>source)
  const cited=other.find(x=>x.id===t.replyTo)
  return {handle:j.handle,name:j.name,role:j.role,revision:j.revision,
    ...(reports.length?{reports}:{}),...(changes.length?{changes}:{}),
    ...(cited&&j.handle!=='main'?{reference:cited.answer?.slice(0,500)}:{})}
}
const sameScene=(t,scene)=>t.buildId===scene.focus.buildId&&t.viewKey===scene.viewKey&&
  t.documentId===scene.documentId&&t.focusRef===scene.focus.token

export class Team {
  live=new Map()
  constructor(options){Object.assign(this,options)}
  members(p,r) {
    return Object.values(p.members).map(m=>{
      const run=this.live.get(m.id)
      const job=run?.job||r.turns.flatMap(t=>t.jobs||[]).reverse().find(j=>j.memberId===m.id)
      return {...m,unknown:!!this.catalog.store.getAgent(p.ws,m.id)?.lastOutcomeUnknown,working:!!run,task:job&&{id:job.taskId,revision:job.revision,question:job.question,
        status:job.status,updated:job.updated,receipt:job.receipt,queued:run?.queue?.turn.question}}
    })
  }
  active(r){return [...this.live.values()].filter(x=>x.r===r)}
  acknowledge(p,id){
    if(!Object.values(p.members).some(m=>m.id===id)||this.live.has(id))throw Error('无法确认此成员')
    const agent=this.catalog.store.getAgent(p.ws,id)
    if(!agent?.lastOutcomeUnknown)return
    if(agent.taskId&&this.catalog.tasks.readTask(p.ws,agent.taskId)?.status==='in_progress')
      this.catalog.tasks.updateTask(p.ws,agent.taskId,{status:'canceled'})
    this.catalog.store.acknowledgeUnknownOutcome(p.ws,id,{via:'person',actor:'person-message'})
    this.catalog.store.updateAgent(p.ws,id,{taskId:null})
    this.catalog.store.flushWorkstreamSync(p.ws)
    this.changed()
  }
  checkMember(p,m){
    const agent=this.catalog.store.getAgent(p.ws,m.id)
    if(!agent||agent.archived||!agent.readOnly||agent.lastOutcomeUnknown||
      (m.handle==='main'?agent.id!==p.main:agent.handle!==m.handle||agent.role!=='task-agent'))
      throw Error('该成员状态待核对，未发送')
    return agent
  }
  resolve(p,r,d,v) {
    if(v.delegate){
      const t=r.turns.find(t=>t.id===v.delegate)
      const j=t?.jobs?.find(j=>j.memberId===p.main)
      if(!t||!sameScene(t,d)||t.withCode!==d.withCode||t.stale||!j?.assignments?.length||j.delegated)throw Error('分工建议已失效，请重新确认')
      return j.assignments.map(a=>({member:p.members[a.handle],question:a.task,proposal:j}))
    }
    if(v.resume){
      const j=r.turns.flatMap(t=>t.jobs||[]).find(j=>j.id===v.resume)
      const member=Object.values(p.members).find(m=>m.id===v.to)
      if(!j||j.status!=='cancelled'||j.resumed||!member||j.buildId!==d.focus.buildId||
        (j.focusRef!=='unselected'&&!d.focus.items.length))throw Error('请切回原版本并选好要继续的区域')
      return [{member,question:[j.question,...(j.updates||[])].join('\n'),prior:j}]
    }
    return route(p.members,d.question,v.to)
  }
  preview(p,r,d,v){
    return this.resolve(p,r,d,v).map(({member,question})=>({member,question,thread:threadFor(r,member,d.focus.buildId)}))
  }
  submit(p,r,d,v) {
    if(r.kind!==p.id||r.turns.some(t=>t.id===d.id))return
    const parts=this.resolve(p,r,d,v)
    if(new Set(parts.map(x=>x.member.id)).size!==parts.length)throw Error('请逐项指定不同成员')
    for(const {member} of parts)this.checkMember(p,member)
    const run=this.live.get(parts[0].member.id)
    const stopping=parts.length===1&&isStop(parts[0].question)
    if(parts.some(x=>this.live.has(x.member.id))&&(parts.length>1||v.delegate||v.resume))throw Error('成员正在工作，请先完成或停止现有任务')
    if(v.taskId&&(!run||run.job.taskId!==v.taskId||run.job.id!==v.jobId))throw Error('任务已变化，未发送干预')
    if(!run&&parts.length+this.live.size>6)throw Error('已有多间房在工作，请稍后再试')
    if(stopping&&!run)throw Error('该成员没有正在进行的任务')
    if(run){
      if(run.r!==r||run.pending||run.stopping)throw Error('该成员正在处理其他请求，请稍后')
      if(run.job.unknown&&!stopping)throw Error('上次送达未知，请先核对回报')
      if(run.queue&&(!stopping||v.drop!==run.queue.turn.id))throw Error('已有排队要求「'+run.queue.turn.question+'」。如需停止，请从任务卡确认丢弃。')
      if(!stopping&&(!sameScene(run.turn,d)||d.withCode!==run.turn.withCode))throw Error('选区或权限已变化，请先停止原任务再发送')
    }
    const turn=this.history.begin(r,d)
    if(!turn)return
    Object.assign(turn,{source:v.source==='voice'?'voice':'text',viewKey:d.viewKey,productId:r.kind,
      documentId:d.documentId,workstreamId:p.ws,withCode:d.withCode})
    if(r.draft?.text===turn.question)delete r.draft
    if(run){
      turn.action={taskId:run.job.taskId,memberId:run.job.memberId,name:run.job.name,revision:run.job.revision,receipt:'正在处理'}
      if(stopping)return this.stop(run,turn)
      if(v.mode==='queue'||run.job.delivery!=='accepted'||!run.runner?.pilot?.currentTurnId){
        run.queue={turn,d,question:parts[0].question}
        turn.action.receipt='本轮结束后处理'
        run.job.queued=turn.question
        run.job.queueId=turn.id
        return this.save(run)
      }
      return this.steer(run,turn,parts[0].question)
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
      turn.status='failed';turn.error=e.message;delete turn.jobs;this.history.save(r);throw e
    }
    for(const {prior,proposal} of parts){
      if(prior){prior.resumed=turn.id;turn.transferredFrom=prior.name}
      if(proposal)proposal.delegated=turn.id
    }
    return Promise.all(turn.jobs.map((job,i)=>this.start({p,r,d,turn,job,member:parts[i].member,review:v.review===true&&parts.length===1&&job.handle==='main'})))
  }
  job(member,question,taskId,turn,revision){
    return {id:randomUUID(),taskId,memberId:member.id,handle:member.handle,name:member.name,role:member.role,
      question,revision,buildId:turn.buildId,focusRef:turn.focusRef,replyTo:turn.replyTo,label:turn.label,
      withCode:turn.withCode,status:'pending',receipt:'准备中',updated:Date.now()}
  }
  save(run){
    run.job.updated=Date.now()
    if(!this.history.rooms.has(run.r.id))return
    aggregate(run.turn)
    this.history.save(run.r)
    this.changed()
  }
  async steer(run,t,question){
    const {job,runner}=run
    const pilot=runner.pilot
    const id=pilot.currentTurnId
    t.action.receipt='正在送达当前任务'
    const delivery=Promise.resolve().then(()=>pilot.steer(id,question)).then(response=>{
      if(response.turnId!==id)throw Error('轮次未确认')
      job.revision++
      this.invalidate(run.r,run.turn)
      ;(job.updates??=[]).push(question)
      Object.assign(t.action,{confirmed:true,revision:job.revision,receipt:'已送达当前任务'})
      job.receipt='按新要求处理中'
      t.status='complete'
    }).catch(e=>{
      const unknown=e.certainty!=='not_sent'
      t.action.receipt=unknown?'送达未知，未自动重发':'未送达，请重新选择任务或排队'
      job.unknown=unknown
      if(unknown){job.stale=true;job.receipt='引导送达未知，等待任务回报'}
      t.status='failed'
    }).finally(()=>{run.pending=null;this.save(run)})
    run.pending=delivery
    this.save(run)
    return delivery
  }
  invalidate(r,turn){
    for(const t of r.turns){
      if(t.buildId!==turn.buildId||t===turn)continue
      for(const j of t.jobs||[])if(j.assignments?.length&&!j.delegated){j.stale=true;t.stale=true}
    }
  }
  stop(run,t){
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
      void pilot.interrupt().then(ok=>{
        if(!ok&&this.live.get(job.memberId)===run&&job.status==='pending'){
          job.receipt=t.action.receipt='停止结果待核对，仍在等待回报'
          this.save(run)
        }
      })
    }else run.controller.abort()
    this.save(run)
  }
  async start(run){
    const {p,r,d,job,member,turn}=run
    const {store,tasks}=this.catalog
    this.live.set(member.id,run)
    run.controller=new AbortController()
    const signal=run.controller.signal
    const thread=threadFor(r,member,turn.buildId)
    if(thread!==r)thread.turns.push(job)
    const runner=run.runner=member.handle==='main'&&!this.agent.running?this.agent:new RoomAgent(this.agent.folder,this.launch)
    job.team=brief(r,turn,job)
    if(turn.continued)job.team.previous=turn.previous
    const notify=()=>{
      if(job.delivery==='accepted'&&!run.stopping)job.receipt='已送达 · 处理中'
      this.save(run)
    }
    try{
      const record=this.checkMember(p,member)
      store.updateAgent(p.ws,member.id,{status:'running',taskId:job.taskId})
      notify()
      const perform=async()=>{
        if(run.review)await this.review(p,r,job,d,signal)
        signal.throwIfAborted()
        return runner.run(thread,job,d.focus,signal,notify,d.manager)
      }
      const reply=member.handle==='main'?await this.catalog.dispatch(p,r,job,perform):await perform()
      if(run.pending)await run.pending
      if(thread!==r){
        Object.assign(r.evidence,thread.evidence)
        store.updateAgent(p.ws,member.id,{turnCount:record.turnCount+1,providerSessionId:job.threadId})
      }
      Object.assign(job,reply,{completedAt:Date.now(),status:'complete',receipt:'已完成',painted:false})
      if(run.queue){job.stale=true;this.invalidate(r,turn)}
    }catch(e){
      if(run.pending)await run.pending
      const cancelled=!!e.interrupted||signal.aborted&&!['unknown','sending','accepted'].includes(job.delivery)
      job.status=cancelled?'cancelled':'failed'
      if(!cancelled&&(job.delivery==='unknown'||run.stopping||/等待超时/.test(e.message)))job.unknown=true
      job.receipt=cancelled?'已停止':job.delivery==='unknown'||run.stopping?'结果待核对，未自动重发':'未完成'
      job.error=cancelled?'已停止':String(e.message||e).slice(0,350)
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
      if(runner!==this.agent)void runner.close()
      const next=run.queue
      try{
        if(job.unknown){
          store.markAgentOutcomeUnknown(p.ws,member.id,'任务 '+job.taskId+' 送达或中断结果待核对')
          resetContext(thread)
        }else store.updateAgent(p.ws,member.id,{status:'idle',taskId:null})
        if(!next||!job.answer)tasks.updateTask(p.ws,job.taskId,{status:job.answer?'done':'canceled'})
        store.flushWorkstreamSync(p.ws)
      }finally{this.save(run)}
      if(next&&!this.closed){
        if(job.answer){
          const t=next.turn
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
    if(!this.closed&&job.answer&&!job.stale&&!run.stopping)await this.present(run)
    this.save(run)
  }
  close(){this.closed=true;for(const run of this.live.values())run.controller.abort()}
}
