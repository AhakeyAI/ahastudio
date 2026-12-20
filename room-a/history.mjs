import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID, createHash } from 'node:crypto'

export const digest = content => createHash('sha256').update(content).digest('hex')
const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const atomic = (file, value) => {
  const tmp=file+'.'+randomUUID()+'.tmp'
  writeFileSync(tmp,JSON.stringify(value),{mode:0o600,flush:true})
  renameSync(tmp,file)
}
export function resetContext(room) {
  room.session={generation:(room.session?.generation||0)+1, delivered:[], tokens:null, volume:0, recover:true}
}
// Park complete thread state by immutable build. Returning to a version can resume its own conversation.
export function selectBuild(room,id) {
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
function entry(kind) {
  const room={version:2,id:randomUUID(),kind,created:Date.now(),updated:Date.now(),turns:[],focuses:{},evidence:{}}
  resetContext(room)
  return room
}
export class History {
  constructor(folder) {
    this.folder=folder
    this.media=join(folder,'images')
    mkdirSync(this.media,{recursive:true,mode:0o700})
    this.rooms=new Map()
    this.settings={keepDays:30,active:{},voice:true}
    const prefs=join(folder,'preferences.json')
    this.warnings=[]
    if(existsSync(prefs)) {
      try {
        const data=JSON.parse(readFileSync(prefs,'utf8'))
        if(!data.active || typeof data.active!=='object' || ![0,7,30,90].includes(data.keepDays)) throw Error()
        this.settings=data
      } catch {
        renameSync(prefs,prefs+'.'+randomUUID()+'.invalid')
        this.settings.keepDays=90
        this.warnings.push('设置文件损坏，已备份并恢复默认配置。')
      }
    }
    for(const name of readdirSync(folder)) {
      if(!name.endsWith('.json') || !uuid.test(name.slice(0,-5))) continue
      try {
        const room=JSON.parse(readFileSync(join(folder,name),'utf8'))
        if(room.version!==2 || room.id+'.json'!==name || (!['web','desktop'].includes(room.kind)&&!/^(?:p|d-web|d-desktop)-[a-f0-9-]{36}$/.test(room.kind)) ||
            !Array.isArray(room.turns) || !room.session) throw Error('无法安全回读')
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
        this.warnings.push(name+' 格式异常，已保留原件。')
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
  prefs() { atomic(join(this.folder,'preferences.json'),this.settings) }
  save(room) {
    if(!uuid.test(room.id)) throw Error('未知讨论')
    atomic(join(this.folder,room.id+'.json'),room)
  }
  ensure(kind) {
    if(this.current(kind)?.kind===kind) return this.current(kind)
    const top=this.list(kind)[0]
    return top?this.select(kind,top.id):this.create(kind)
  }
  current(kind) { return this.rooms.get(this.settings.active[kind]) }
  create(kind) {
    const room=entry(kind)
    this.save(room)
    this.rooms.set(room.id,room)
    return this.select(kind,room.id)
  }
  select(kind,id) {
    const room=this.rooms.get(id)
    if(room?.kind!==kind) throw Error('无法切换到其他产品的讨论')
    this.settings.active[kind]=id
    this.prefs()
    return room
  }
  remove(kind,id) {
    const room=this.rooms.get(id)
    if(room?.kind!==kind || !uuid.test(id)) throw Error('未知讨论')
    unlinkSync(join(this.folder,id+'.json'))
    this.rooms.delete(id)
    if(this.settings.active[kind]===id) {
      const next=this.list(kind)[0]
      if(next) this.select(kind,next.id)
      else this.create(kind)
    }
    this.prune()
  }
  list(kind) {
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
  image(f) {
    if(!/^[a-f0-9]{64}$/.test(f?.imageKey)) return null
    try {return 'data:image/png;base64,'+readFileSync(join(this.media,f.imageKey+'.png')).toString('base64')}
    catch {return null}
  }
  begin(room,{id,question,focus,replyTo}) {
    if(!uuid.test(id) || room.turns.some(t=>t.id===id)) return null
    const {image,imageKey:previousKey,...snap}=focus
    if(this.settings.keepDays && image) {
      const bytes=Buffer.from(image.split(',')[1],'base64')
      const hash=digest(bytes)
      if(!existsSync(join(this.media,hash+'.png'))) writeFileSync(join(this.media,hash+'.png'),bytes,{mode:0o600})
      snap.imageKey=hash
    }
    room.focuses[focus.token]={...snap,saved:Date.now()}
    const turn={id,seq:room.turns.length+1,time:Date.now(),status:'pending',question,replyTo,
      buildId:focus.buildId,focusRef:focus.token,label:focus.label}
    room.updated=turn.time
    room.turns.push(turn)
    this.save(room)
    return turn
  }
  page(room,query='',before=Infinity) {
    const key=query.trim().toLowerCase()
    const rows=room.turns.filter(t=>t.seq<before && (!key ||
      [t.question,t.answer,t.label,t.action?.name,...(t.jobs||[]).map(j=>j.name),room.kind,room.kind==='web'?'Web 票务页':room.kind==='desktop'?'Electron 工作台':'Web',...(room.focuses[t.focusRef]?.items||[]).map(i=>i.label)]
        .some(v=>v?.toLowerCase().includes(key))))
    return {id:room.id,more:rows.length>30,rows:rows.slice(-30).map(t=>({
      ...t,fileRange:room.focuses[t.focusRef]?.fileRange,image:this.image(room.focuses[t.focusRef]),
      inline:(t.evidenceSent?.inline||[]).map(id=>room.evidence[id]).filter(Boolean),
      requested:(t.evidenceSent?.requested||[]).map(id=>room.evidence[id]).filter(Boolean),
      refs:(t.refs||[]).map(id=>room.evidence[id]).filter(Boolean),
      parent:t.replyTo?room.turns.find(p=>p.id===t.replyTo)?.question:null
    }))}
  }
  // Only accept the exact legacy product-room envelope. Never replay its raw prompt.
  importLegacy(kind,thread) {
    if(!['desktop','web'].includes(kind)||!uuid.test(thread.id) || !/[/\\]aha-visual-[\w-]+[/\\]?$/.test(thread.cwd)) throw Error('仅支持 A 批次讨论室记录')
    const existing=[...this.rooms.values()].find(r=>r.legacy===thread.id)
    if(existing) return this.select(kind,existing.id)
    const room=entry(kind)
    room.legacy=thread.id
    for(const raw of thread.turns||[]) {
      const items=raw.items||[]
      const text=items.find(i=>i.type==='userMessage')?.content?.find(c=>c.type==='text')?.text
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
      room.turns.push({id:randomUUID(),seq:room.turns.length+1,time:(raw.startedAt||thread.createdAt)*1000,
        question:p.question,answer:a.answer,say:a.say,refs,status:'complete',label:p.candidates.map(c=>c.label).join(' · ').slice(0,180)})
    }
    if(!room.turns.length) throw Error('找不到完整的旧版问答')
    this.save(room)
    this.rooms.set(room.id,room)
    return this.select(kind,room.id)
  }
}
