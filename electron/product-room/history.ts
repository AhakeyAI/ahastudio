import type { RoomDocuments } from './documents.js'
import { z } from 'zod'
import { mkdirSync, readFileSync, writeFileSync, realpathSync, lstatSync, existsSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'

export const digest = (content:string|Uint8Array) => createHash('sha256').update(content).digest('hex')
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
// Persisted B2 records are extensible. Validate fields used for recovery and preserve
// unrelated UI metadata. A future document version cannot enter this recovery path.
const str=z.string()
const sessionSchema=z.looseObject({
  generation:z.int().positive(), build:str.optional(), delivered:z.array(str),
  volume:z.number(), recover:z.boolean().optional(), threadId:str.optional()
})
const job=z.looseObject({id:str,memberId:str,name:str.optional(),status:str,delivery:str.optional()})
const turnSchema=z.looseObject({
  id:str,seq:z.int().positive(),time:z.number(),status:str,question:str,answer:str.optional(),say:str.optional(),
  label:str.optional(),focusRef:str.optional(),replyTo:str.optional(),jobs:z.array(job).optional(),
  action:z.looseObject({name:str.optional()}).optional(),refs:z.array(str).optional(),
  evidenceSent:z.looseObject({inline:z.array(str).optional(),requested:z.array(str).optional()}).optional()
})
const focusSchema=z.looseObject({
  token:str,items:z.array(z.looseObject({label:str})).default([]),label:str.default(""),buildId:str,imageKey:str.regex(/^[0-9a-f]{64}$/).optional(),saved:z.number()
})
const threadSchema=z.looseObject({
  id:str.regex(uuid),session:sessionSchema,sessions:z.record(str,sessionSchema).optional()
})
const hash=z.string().regex(/^[a-f0-9]{64}$/)
const filled=z.string().trim().min(1)
const proposalPart=z.looseObject({id:filled,before:str,after:str,start:z.int().nonnegative().optional(),end:z.int().nonnegative().optional()})
const proposalChange=z.looseObject({file:filled,created:z.boolean(),parts:z.array(proposalPart).nonempty()})
const proposalReview=z.looseObject({
  revision:z.int().positive(),goal:filled,question:filled,build:hash,hash,digest:hash,
  confirmed:z.number().finite().positive(),changes:z.array(proposalChange).nonempty(),
  checks:z.array(filled).nonempty(),risks:z.array(filled).nonempty(),acceptance:z.array(filled).nonempty(),
  feedback:z.array(str).optional()
})
const proposalRecord=z.looseObject({review:proposalReview,snapshot:z.string().trim().min(1)})
export const historySchema=threadSchema.extend({
  version:z.literal(2),kind:str.regex(/^(?:web|desktop|(?:p|d-web|d-desktop)-[a-f0-9-]{36})$/),
  created:z.number(),updated:z.number(),legacy:str.optional(),
  turns:z.array(turnSchema),focuses:z.record(str,focusSchema),evidence:z.record(str,z.unknown()),
  proposals:z.array(proposalRecord).optional(),
  threads:z.record(str,threadSchema.extend({turns:z.array(z.looseObject({id:str}))})).optional()
})
type Topic=z.infer<typeof historySchema>
type SessionOwner=Pick<Topic,'sessions'|'session'>
type Focus=z.infer<typeof focusSchema>
type NewTurn={id:string;question:string;replyTo?:string;focus:Pick<Focus,'label'|'items'|'token'|'buildId'|'imageKey'>&{image?:string}}
const preferences=z.looseObject({
  active:z.record(str,str),keepDays:z.int().refine(d=>[0,7,30,90].includes(d)),voice:z.boolean().optional(),
  sources:z.record(str,z.boolean()).optional(),asr:z.enum(['local','cloud']).optional()
})
export function resetContext(room:Partial<SessionOwner>) {
  room.session={generation:(room.session?.generation||0)+1, delivered:[], tokens:null, volume:0, recover:true}
}
// Park complete thread state by immutable build. Returning to a version can resume its own conversation.
export function selectBuild(room:SessionOwner,id:string) {
  if(!id || room.session.build===id) return
  if(!room.session.build && !room.sessions?.[id]) return
  const sessions=room.sessions??={}
  if(room.session.build) sessions[room.session.build]=room.session
  if(Object.hasOwn(sessions,id)) {
    room.session=sessions[id]
    delete sessions[id]
  } else resetContext(room)
  room.session.build=id
}
function entry(kind:string):Topic {
  return {version:2,id:randomUUID(),kind,created:Date.now(),updated:Date.now(),turns:[],focuses:{},evidence:{},
    session:{generation:1,delivered:[],tokens:null,volume:0,recover:true}}
}
export class History {
  readonly media:string
  readonly rooms=new Map<string,Topic>()
  settings:z.infer<typeof preferences>={keepDays:30,active:{},voice:true}
  readonly warnings:string[]=[]
  constructor(readonly folder:string,readonly documents:RoomDocuments) {
    this.media=join(folder,'images')
    mkdirSync(this.media,{recursive:true,mode:0o700})
    const prefs=documents.get('preferences')
    if(prefs)this.settings=preferences.parse(prefs)
    for(const name of documents.keys()) {
      if(!uuid.test(name))continue
      try {
        const room=historySchema.parse(documents.get(name))
        if(room.id!==name)throw Error('无法安全回读')
        let interrupted=false
        for(const turn of room.turns) {
          if(uuid.test(turn.id)) {
            const temporary=join(folder,'agents',room.id,turn.id+'.png')
            if(existsSync(temporary)) {
              try { unlinkSync(temporary) }
              catch { this.warnings.push('上次运行遗留的临时截图未能清理。') }
            }
          }
          for(const j of turn.jobs||[]){
            const child=room.threads?.[j.memberId]
            const owner=child||room
            if(uuid.test(owner.id)&&uuid.test(j.id)){
              const temporary=join(folder,'agents',owner.id,j.id+'.png')
              if(existsSync(temporary))try{unlinkSync(temporary)}catch{this.warnings.push('未能清理上次的成员临时截图。')}
            }
            if(j.status==='pending'){
              j.status='interrupted'
              j.receipt='上次退出，结果待核对'
              j.error='没有自动重发。请在成员与任务中核对。'
              if(j.delivery==='sending')j.delivery='unknown'
              delete j.team
              delete j.queued
              delete j.queueId
              if(child){
                const saved=child.turns.find(x=>x.id===j.id)
                if(saved)Object.assign(saved,j)
                resetContext(child)
              }
              interrupted=true
            }
          }
          if(turn.status==='pending') {
            if(turn.action)turn.action.receipt='上次退出，未自动重发'
            if(turn.delivery==='sending') turn.delivery='unknown'
            turn.status='interrupted'
            turn.error='上次退出时尚未收到结果，未自动重发。'
            interrupted=true
          }
        }
        if(interrupted) { resetContext(room); this.save(room) }
        this.rooms.set(room.id,room)
      } catch {
        throw Error('无法读取讨论记录，已保留原件。'+name)
      }
    }
    for(const kind of ['web','desktop']) if(this.rooms.get(this.settings.active[kind])?.kind!==kind) {
      const latest=this.list(kind)[0]
      if(latest) this.settings.active[kind]=latest.id
      else this.create(kind)
    }
    this.prefs()
    this.prune()
  }
  prefs() { this.documents.put('preferences',this.settings) }
  save(room:Topic) {
    if(!uuid.test(room.id)) throw Error('未知讨论')
    this.documents.put(room.id,room)
  }
  ensure(kind:string) {
    if(this.current(kind)?.kind===kind) return this.current(kind)
    const top=this.list(kind)[0]
    return top?this.select(kind,top.id):this.create(kind)
  }
  current(kind:string) { return this.rooms.get(this.settings.active[kind]) }
  create(kind:string) {
    const room=entry(kind)
    this.save(room)
    this.rooms.set(room.id,room)
    return this.select(kind,room.id)
  }
  select(kind:string,id:string) {
    const room=this.rooms.get(id)
    if(room?.kind!==kind) throw Error('无法切换到其他产品的讨论')
    this.settings.active[kind]=id
    this.prefs()
    return room
  }
  remove(kind:string,id:string) {
    const room=this.rooms.get(id)
    if(room?.kind!==kind || !uuid.test(id)) throw Error('未知讨论')
    this.documents.put(id,null)
    this.rooms.delete(id)
    if(this.settings.active[kind]===id) {
      const next=this.list(kind)[0]
      if(next) this.select(kind,next.id)
      else this.create(kind)
    }
    this.prune()
  }
  list(kind:string) {
    return [...this.rooms.values()].filter(r=>r.kind===kind).sort((a,b)=>b.updated-a.updated)
      .map(r=>({id:r.id,title:(r.legacy?'旧版 · ':'')+(r.turns[0]?.question.slice(0,36)||'新讨论'),count:r.turns.length,updated:r.updated}))
  }
  prune() {
    const used=new Set()
    const cutoff=Date.now()-this.settings.keepDays*86400000
    for(const room of this.rooms.values()) {
      let changed=false
      for(const f of Object.values(room.focuses)) if(f.imageKey) {
        if(!this.settings.keepDays || f.saved<cutoff) { delete f.imageKey; changed=true }
        else used.add(f.imageKey)
      }
      if(changed) this.save(room)
    }
    if(!this.warnings.length) for(const name of readdirSync(this.media)) {
      if(/^[a-f0-9]{64}\.png$/.test(name) && !used.has(name.slice(0,64))) unlinkSync(join(this.media,name))
    }
  }
  image(f?:Focus) {
    if(!f?.imageKey||!/^[a-f0-9]{64}$/.test(f.imageKey)) return null
    try {return 'data:image/png;base64,'+readFileSync(join(this.media,f.imageKey+'.png')).toString('base64')}
    catch {return null}
  }
  begin(room:Topic,{id,question,focus,replyTo}:NewTurn) {
    if(!uuid.test(id) || room.turns.some(t=>t.id===id)) return null
    const {image,imageKey:previousKey,...base}=focus
    const snap:typeof base & {imageKey?:string}={...base}
    if(this.settings.keepDays && image) {
      const bytes=Buffer.from(image.split(',')[1],'base64')
      const hash=digest(bytes)
      if(!existsSync(join(this.media,hash+'.png'))) writeFileSync(join(this.media,hash+'.png'),bytes,{mode:0o600})
      snap.imageKey=hash
    }
    room.focuses[focus.token]={...snap,saved:Date.now()}
    const turn={id,traceId:id,seq:room.turns.length+1,time:Date.now(),status:'pending',question,replyTo,
      buildId:focus.buildId,focusRef:focus.token,label:focus.label}
    room.updated=turn.time
    room.turns.push(turn)
    this.save(room)
    return turn
  }
  page(room:Topic,query='',before=Infinity) {
    const key=query.trim().toLowerCase()
    const rows=room.turns.filter(t=>t.seq<before && (!key ||
      [t.question,t.answer,t.label,t.action?.name,...(t.jobs||[]).map(j=>j.name),room.kind,room.kind==='web'?'Web 票务页':room.kind==='desktop'?'Electron 工作台':'Web',...(room.focuses[t.focusRef??'']?.items||[]).map(i=>i.label)]
        .some(v=>v?.toLowerCase().includes(key))))
    return {id:room.id,more:rows.length>30,rows:rows.slice(-30).map(t=>({
      ...t,fileRange:room.focuses[t.focusRef??'']?.fileRange,image:this.image(room.focuses[t.focusRef??'']),
      inline:(t.evidenceSent?.inline||[]).map(id=>room.evidence[id]).filter(Boolean),
      requested:(t.evidenceSent?.requested||[]).map(id=>room.evidence[id]).filter(Boolean),
      refs:(t.refs||[]).map(id=>room.evidence[id]).filter(Boolean),
      parent:t.replyTo?room.turns.find(p=>p.id===t.replyTo)?.question:null
    }))}
  }
  // Only accept the exact legacy product-room envelope. Never replay its raw prompt.
  importVisualThread(kind:string,rawThread:unknown) {
    const thread=z.object({id:str,cwd:str,createdAt:z.number().optional(),turns:z.array(z.object({
      startedAt:z.number().optional(),items:z.array(z.object({
        type:str,content:z.unknown().optional(),text:str.optional()
      })).optional()
    })).optional()}).parse(rawThread)
    if(!['desktop','web'].includes(kind)||!uuid.test(thread.id) || !/[/\\]aha-visual-[\w-]+[/\\]?$/.test(thread.cwd)) throw Error('仅支持 A 批次讨论室记录')
    const existing=[...this.rooms.values()].find(r=>r.legacy===thread.id)
    if(existing) return this.select(kind,existing.id)
    const room=entry(kind)
    room.legacy=thread.id
    for(const raw of thread.turns||[]) {
      const items=raw.items||[]
      const blocks=z.array(z.object({type:str,text:str.optional()})).safeParse(items.find(i=>i.type==='userMessage')?.content)
      const text=blocks.data?.find(c=>c.type==='text')?.text
      const agent=items.filter(i=>i.type==='agentMessage').at(-1)?.text
      if(!text || !agent) continue
      const p=JSON.parse(text.split('\n\n[Attached image')[0]), a=JSON.parse(agent)
      if(typeof p.question!=='string'|| !Array.isArray(p.projectSources)||!Array.isArray(p.candidates)||
          typeof a.answer!=='string'||typeof a.say!=='string'||!Array.isArray(a.references)) throw Error('旧记录格式不匹配')
      const refs=[]
      for(const s of p.projectSources) {
        if(typeof s.file!=='string' || typeof s.code!=='string' || s.file.includes('..') ||
           !(kind==='web'?s.file==='room-a/tickets.html':/^(src|electron)\//.test(s.file))) throw Error('请先切换到旧记录对应的产品')
        if(!a.references.includes(s.id)) continue
        const id='old-'+digest(s.file+s.code).slice(0,16)
        room.evidence[id]={id,file:s.file,line:s.line,code:s.code.slice(0,12000)}
        refs.push(id)
      }
      room.turns.push({id:randomUUID(),seq:room.turns.length+1,time:(raw.startedAt||thread.createdAt||0)*1000,
        question:p.question,answer:a.answer,say:a.say,refs,status:'complete',label:p.candidates.map((c:{label:string})=>c.label).join(' · ').slice(0,180)})
    }
    if(!room.turns.length) throw Error('找不到完整的旧版问答')
    this.save(room)
    this.rooms.set(room.id,room)
    return this.select(kind,room.id)
  }
}

// Only the B2 room format is eligible. No recursive copy, no Workstream or
// desktop stores, no previous model sessions, permissions or live task handles.
export function readB2Topics(folder:string, target:string) {
  const safeRead=(path:string)=>{
    if(realpathSync(path)!==path||!lstatSync(path).isFile())throw Error('旧记录路径异常，已停止导入')
    return readFileSync(path)
  }
  const items=new Map<string,Record<string,unknown>>()
  const prefs=join(folder,'preferences.json')
  if(existsSync(prefs))items.set('preferences',preferences.parse(JSON.parse(safeRead(prefs).toString())))
  for(const name of readdirSync(folder)){
    if(!name.endsWith('.json')||!uuid.test(name.slice(0,-5)))continue
    const topic=historySchema.parse(JSON.parse(safeRead(join(folder,name)).toString()))
    if(topic.id+'.json'!==name)throw Error('旧话题身份异常')
    delete topic.sessions
    delete topic.threads
    resetContext(topic)
    for(const t of topic.turns)for(const j of t.jobs??[]){
      delete j.assignments
      delete j.queued
      delete j.queueId
    }
    for(const f of Object.values(topic.focuses)){
      if(!f.imageKey)continue
      const path=join(folder,'images',f.imageKey+'.png')
      if(!existsSync(path)){delete f.imageKey;continue}
      const bytes=safeRead(path)
      if(digest(bytes)!==f.imageKey)throw Error('旧选区图校验失败')
      mkdirSync(join(target,'images'),{recursive:true,mode:0o700})
      const dest=join(target,'images',f.imageKey+'.png')
      if(!existsSync(dest))writeFileSync(dest,bytes,{mode:0o600,flag:'wx'})
      else if(digest(safeRead(dest))!==f.imageKey)throw Error('选区图目标冲突')
    }
    items.set(topic.id,topic)
  }
  return items
}
