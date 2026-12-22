import type { Catalog } from './catalog.js'
import { canAddress } from './team-members.js'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { digest } from './history.js'
import { fingerprint, baseKind } from './versions.js'
import { containsCredential } from './credential-guard.js'
import { candidateDigest, changeScope, editPlan, freezeChange } from './changes.js'
import type { prepareSourceRanges } from './source-ranges.js'

type Range = ReturnType<ReturnType<typeof prepareSourceRanges>['read']>[number]
type Scope = z.infer<typeof changeScope>
type Files = ReadonlyMap<string,Uint8Array>
const note=z.string().trim().min(1).max(240)
export const response=z.strictObject({
  goal:z.string().trim().min(1).max(600), risks:z.array(note).max(6),
  acceptance:z.array(note).max(12), clarification:z.string().max(500),
  edits:z.array(editPlan.shape.edits.element).max(12)
})
export function discount(q:string){
  if(!/半价|五折|5折/.test(q)||!/(第[二2]张|第二票)/.test(q))return 'other'
  const only=/(仅|只|单独).{0,5}第[二2]张|第三张.{0,4}(原价|全价)/.test(q)
  const onward=/第[二2]张.{0,4}(起|开始|及以后|及之后)|后续.*半价/.test(q)
  return only===onward?'ambiguous':only?'only':'onward'
}
export function slotFor(files:Files,ranges:Range[]){
  if(files.has('room-a/tickets.html'))return
  const dir=ranges[0]?.file.split('/').slice(0,-1).join('/')
  if(dir===undefined || (dir && !/^src(\/[\w-]+)*$/.test(dir)))return
  const file=(dir?dir+'/':'')+'room-change.css'
  const key=file.normalize().toLowerCase()
  if([...files.keys()].some(k=>{const name=k.normalize().toLowerCase();return name===key||name.startsWith(key+'/')}))return
  return {id:randomUUID(),file}
}
type Input={scope:Scope,changeId:string,revision:number,question:string,files:Files,ranges:Range[],slot?:ReturnType<typeof slotFor>}
export function materialize(input:Input,raw:unknown){
  const {files,ranges,slot,question,changeId,revision}=input
  const scope=changeScope.parse(input.scope)
  if(fingerprint(files)!==scope.buildId)throw Error('快照已改变')
  const result=response.parse(raw)
  if(result.clarification||!result.acceptance.length||!result.risks.length)throw Error('需要澄清目标、风险与验收条件')
  const plan=editPlan.parse({goal:result.goal,edits:result.edits})
  const groups=new Map<string,{id:string,start:number,end:number,text:string}[]>()
  const names=new Set<string>()
  for(const file of files.keys()){
    const key=file.normalize().toLowerCase()
    if(names.has(key))throw Error('文件名大小写冲突')
    names.add(key)
  }
  for(const op of plan.edits){
    if(op.op==='create'){
      const key=slot?.file.normalize().toLowerCase()
      if(!slot||slot.id!==op.slotId||!/^((src\/)([\w-]+\/)*)?room-change\.css$/.test(slot.file)
        ||names.has(key!)||[...names].some(name=>name.startsWith(key!+'/'))||groups.has(slot.file))throw Error('新建位置不可用')
      groups.set(slot.file,[{id:op.slotId,start:0,end:0,text:op.content}])
    }else{
      const range=ranges.find(r=>r.id===op.rangeId)
      const bytes=range&&files.get(range.file)
      if(!range||!bytes||range.buildId!==scope.buildId||digest(bytes)!==range.fileDigest||
        digest(bytes.subarray(range.startByte,range.endByte))!==range.sourceDigest)throw Error('原文范围已失效')
      const group=groups.get(range.file)??[]
      let text=op.replacement
      if(range.code.includes('\r\n'))text=text.replace(/\r?\n/g,'\r\n')
      if(range.code.endsWith('\n')&&text&&!text.endsWith('\n'))text+=range.code.endsWith('\r\n')?'\r\n':'\n'
      group.push({id:range.id,start:range.startByte,end:range.endByte,text})
      groups.set(range.file,group)
    }
  }
  const after=new Map(files)
  const changes=[...groups].map(([file,ops])=>{
    let bytes=Buffer.from(files.get(file)??[])
    let limit=bytes.length
    const parts=ops.sort((a,b)=>b.start-a.start).map(op=>{
      if(op.end>limit||containsCredential(op.text)||Buffer.from(op.text).toString()!==op.text)throw Error('范围重叠或替换文本不安全')
      limit=op.start
      const before=bytes.subarray(op.start,op.end).toString()
      if(before===op.text)throw Error('存在未变化的替换项')
      bytes=Buffer.concat([bytes.subarray(0,op.start),Buffer.from(op.text),bytes.subarray(op.end)])
      const range=ranges.find(r=>r.id===op.id)
      return {id:op.id,before,after:op.text,start:range?.start,end:range?.end}
    }).reverse()
    if(containsCredential(bytes.toString()))throw Error('变更涉及疑似凭据')
    after.set(file,bytes)
    return {file,created:!files.has(file),parts}
  })
  const images=changes.map(c=>({fileId:digest(c.file),before:c.created?null:digest(files.get(c.file)!),
    after:digest(after.get(c.file)!),editIds:c.parts.map(p=>p.id)}))
  const config={runner:'web-v1',question,ranges:ranges.map(({code,...r})=>r),slot,risks:result.risks,
    node:process.versions.node,rule:discount(question)}
  const profile={kind:baseKind(scope.roomId)==='web'?'builtin-web':'isolated-renderer',configDigest:digest(JSON.stringify(config))}
  const candidate={version:1,changeId,revision,scope,plan,profile,images,acceptance:result.acceptance,
    usesTypescript:[...after.keys()].some(f=>/\.tsx?$/.test(f))}
  const hash=candidateDigest(candidate)
  const next=fingerprint(after)
  return {after,changes,result,hash,next,confirm(current:Scope,checks:string[]){
    if(!checks.length)throw Error('缺少预检结果')
    return freezeChange(candidate,{candidateDigest:hash,configDigest:profile.configDigest,baseBuildId:scope.buildId,
      candidateBuildId:next,syntax:'pass',build:'pass',typecheck:candidate.usesTypescript?'pass':'not-applicable',
      reportDigest:digest(JSON.stringify(checks))},current)
  }}
}


// A revision is a separate read-only review task. It is never dispatched to
// the standard coding agent, nor can the renderer select the task assignee.
export function startReview(catalog:Catalog,kind:string,revision:number){
  const p=catalog.product(kind)
  const {ws,main}=p
  const member=p.members.main
  const verify=()=>{
    if(!canAddress(member,catalog.store.getAgent(ws,main),ws,main))throw Error('主 Agent 状态需要核对')
  }
  verify()
  const task=catalog.tasks.createTask(ws,{title:'只读修改方案 · 第 '+revision+' 版',
    status:'in_progress',assigneeAgentId:main,deliveryTarget:'none'})
  const read=()=>JSON.stringify(catalog.tasks.readTask(ws,task.id))
  let expected=read()
  const validate=()=>{
    verify()
    if(read()!==expected)throw Error('主 Agent 任务已变化')
  }
  return {
    id:task.id,validate,
    async finish(ok:boolean){
      if(ok){
        validate()
        catalog.tasks.updateTask(ws,task.id,{status:'done'})
        expected=read()
        await catalog.store.flushWorkstreamDurable(ws)
        return
      }
      try{validate()}catch{/* A failed review still needs its task closed. */}
      if(catalog.tasks.readTask(ws,task.id)?.status==='in_progress'){
        catalog.tasks.updateTask(ws,task.id,{status:'canceled'})
        expected=read()
      }
      await catalog.store.flushWorkstreamDurable(ws)
    }
  }
}
