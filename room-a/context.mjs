import { defaultManager } from './source-context.mjs'

const schema=(name,description,properties={})=>({
  type:'function',name,description,deferLoading:false,
  inputSchema:{type:'object',properties,required:Object.keys(properties),additionalProperties:false}
})
export const specs=[
  schema('room_focus','读取本轮选区的可见控件、相对坐标和项目位置。'),
  schema('room_find_evidence','按关键词搜索本轮获准查看的代码目录。用空字符串取最相关的条目。',{query:{type:'string'}}),
  schema('room_read_evidence','按目录中的 id 读取最多 4 段代码。不得传入路径。',{ids:{type:'array',items:{type:'string'}}})
]

export function briefing(room,buildId) {
  const relevant=room.turns.filter(t=>!t.buildId||t.buildId===buildId)
  const done=relevant.filter(t=>t.status==='complete'&&!t.stale&&!!t.answer)
  if(!done.length) return
  return {
    goal:done[0].question.slice(0,160),
    pinned:done.filter(t=>t.pin).slice(-6).map(t=>[t.question.slice(0,120),t.answer.slice(0,180)]),
    latest:done.slice(-3).map(t=>[t.label.slice(0,65),t.question.slice(0,140),t.answer.slice(0,250)]),
    unresolved:relevant.filter(t=>['interrupted','failed'].includes(t.status)).slice(-2).map(t=>t.question.slice(0,100))
  }
}
const compact=e=>({id:e.id,file:e.file,code:e.code})
const size=x=>JSON.stringify(x).length

// This object lives for exactly one turn. A tool can only read its frozen preview.
export function plan(room,focus,question,replyTo,enabled=true,manager=defaultManager) {
  const s=room.session
  const recovering=s.recover || !s.threadId || (s.build && s.build!==focus.buildId) ||
    s.tokens?.ratio>=0.78 || (!s.tokens && s.volume>=50000)
  const {intent,reason,allowed:withCode,entries,same,fingerprint}=manager.decide(room,focus,question,enabled,recovering)
  const candidates=focus.items.map(i=>({id:i.id,label:i.label,x:i.x,y:i.y,selected:i.selected}))
  const deep=intent==='style'||intent==='implementation'
  const sent=new Set(recovering?[]:s.delivered)
  const known=entries.filter(e=>sent.has(e.id))
  const available=entries.filter(e=>!sent.has(e.id))
  const parent=room.turns.find(t=>t.id===replyTo)
  const meta={focusRef:focus.token,scene:room.kind}
  if(intent==='file'){
    const {file,start,end,id}=entries[0]
    meta.fileRange={file,start,end}
    meta.fileEvidenceId=id
  }
  if(manager.buildId) meta.version=manager.buildId.slice(0,8)
  if(!same) meta.candidates=candidates
  if(parent) meta.replyTo={user:parent.question.slice(0,250),assistant:parent.answer?.slice(0,420)}
  if(recovering) meta.recovery=briefing(room,focus.buildId)
  if(!withCode) meta.sourceAccess=false
  const immediate=[]
  const repeated=same && room.turns.some(t=>t.status==='complete' && t.focusRef===focus.token &&
    t.generation===s.generation && t.withCode===enabled && t.question===question)
  const follow=same && !deep && known.length>0
  const budget=deep?4800:2000
  for(const e of available) {
    // An explicit file range was already size-checked by fileSelection.
    // Always send it intact on first use, even for a short follow-up.
    if(intent==='file'){immediate.push(e);break}
    if(repeated || intent==='continuation') break
    if(follow && (e.score<14 || immediate.length>=2)) continue
    if(follow && known.length && /几[个张]|最多|多少/.test(question) && known.some(k=>/\.max\(|Math\.min\(/.test(k.code))) continue
    if(size({...meta,evidence:[...immediate,e].map(compact)})+question.length<=budget) immediate.push(e)
    if(immediate.length>=(deep?10:5)) break
  }
  const delivered=new Map(immediate.map(e=>[e.id,e]))
  if(immediate.length) meta.evidence=immediate.map(compact)
  const context=JSON.stringify(meta)
  let calls=0,chars=0
  const toolBudget=deep?12000:5400
  function read(name,args) {
    if(++calls>8) throw Error('工具次数已用完')
    let value, newRows=[]
    if(name==='room_focus') {
      value={focusRef:focus.token,items:candidates.map((c,i)=>({...c,at:withCode?focus.items[i].locations?.[0]:undefined}))}
      if(meta.fileRange)value.fileRange=meta.fileRange
    } else if(name==='room_find_evidence' && withCode && typeof args.query==='string') {
      const words=args.query.toLowerCase().slice(0,100).split(/\s+/).filter(Boolean)
      value=entries.map(e=>({
        id:e.id,file:e.file,line:e.line,seen:sent.has(e.id)||delivered.has(e.id),
        matches:words.filter(w=>(e.file+' '+e.code).toLowerCase().includes(w)).length
      })).sort((a,b)=>b.matches-a.matches || Number(a.seen)-Number(b.seen)).slice(0,9)
    } else if(name==='room_read_evidence' && withCode && Array.isArray(args.ids) && args.ids.length<=4) {
      value=[...new Set(args.ids)].map(id=>{
        const row=entries.find(e=>e.id===id)
        if(!row) throw Error('无此证据')
        if(delivered.has(id)||sent.has(id)) return {id,alreadyInContext:true}
        newRows.push(row)
        return compact(row)
      })
    } else throw Error('请求不在授权范围内')
    if(chars+size(value)>toolBudget) throw Error('本轮已达到预算')
    chars+=size(value)
    for(const e of newRows) delivered.set(e.id,e)
    return value
  }
  const sendImage=intent!=='file'&&!same&&!!focus.image
  return {context,read,entries,immediate,known,fingerprint,sendImage,delivered,
    stats:()=>({chars:context.length+question.length,images:Number(sendImage),reused:known.length,
      codeCount:delivered.size,calls,toolChars:chars,intent,reason}),
    preview:()=>({context:meta,reason,image:sendImage,stats:{chars:context.length+question.length,reused:known.length},
      initial:immediate,optional:available.filter(e=>!delivered.has(e.id))})}
}
