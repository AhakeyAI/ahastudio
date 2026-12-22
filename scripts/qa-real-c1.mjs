import {mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync, readdirSync, realpathSync, watch} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID, createHash} from 'node:crypto'
import {fork} from 'node:child_process'
import {RoomAgent} from '../room-a/agent.mjs'
import {fileEvidence} from '../room-a/file-content.mjs'
import {prepareSourceRanges} from '../dist-electron/product-room/source-ranges.js'
import {fingerprint} from '../dist-electron/product-room/versions.js'
import {materialize} from '../dist-electron/product-room/proposal.js'
import {captureProject} from '../dist-electron/product-room/versions.js'

const root=mkdtempSync(join(tmpdir(),'c1-real-'))
const sha=b=>createHash('sha256').update(b).digest('hex')
mkdirSync(join(root,'product','src'),{recursive:true})
const product=realpathSync(join(root,'product'))
writeFileSync(join(product,'index.html'),'<!doctype html>\r\n<html lang="zh"><body><h1 id="price"></h1><script type="module" src="/src/main.ts"></script></body></html>\r\n')
const file='src/main.ts'
writeFileSync(join(product,file),'const price: number = 198\r\ndocument.querySelector<HTMLHeadingElement>("#price")!.textContent = `原价 ¥${price}`\r\n')
const inventory=()=>Object.fromEntries(['index.html',file].map(name=>[name,sha(readFileSync(join(product,name)))]))
const diskBefore=inventory()
const diskEvents=[]
const diskWatch=watch(product,{recursive:true},(event,name)=>diskEvents.push({event,name:String(name??'')}))
const {files,skipped}=captureProject(product)
const before=sha(files.get(file))
const buildId=fingerprint(files), key=randomUUID(), binding={kind:'web',threadId:randomUUID(),focusRef:'qa-focus',buildId}
const entry=fileEvidence(files,{file,start:2,end:2})
const reader=prepareSourceRanges(binding,[entry],{turnKey:key,approvedIds:[entry.id],current:()=>({...binding,turnKey:key,enabled:true,files})})
const calls=[]
const agent=new RoomAgent(root)
const abort=new AbortController()
const timeout=setTimeout(()=>{abort.abort();void agent.close(true)},120000)
agent.instructions='你是只读方案助手。只能用 room_read_evidence 按给定 ID 读取原文。需要返回结构化方案：clarification 为空字符串；risks 与 acceptance 各至少一项；edits 中只包含实际读到范围的完整原文替换。不得执行、写文件或联网。'
const thread={id:randomUUID(),session:{}}
const schema={type:'object',properties:{goal:{type:'string'},risks:{type:'array',items:{type:'string'}},acceptance:{type:'array',items:{type:'string'}},clarification:{type:'string'},edits:{type:'array',items:{type:'object',properties:{op:{type:'string'},rangeId:{type:'string'},replacement:{type:'string'}},required:['op','rangeId','replacement'],additionalProperties:false}}},required:['goal','risks','acceptance','clarification','edits'],additionalProperties:false}
const preflight=files=>new Promise((resolve,reject)=>{
  const child=fork(new URL('../dist-electron/product-room/preflight.js',import.meta.url),[],{execArgv:[]})
  child.once('message',m=>{child.kill();m.error?reject(Error(m.error)):resolve(m)})
  child.once('error',reject)
  child.send([...files].map(([name,bytes])=>[name,Buffer.from(bytes).toString('base64')]))
})
try{
  await agent.open(thread,abort.signal)
  const read=(name,args)=>{
    const rows=reader.read(key,name,args)
    calls.push({name,ids:args.ids,bytes:rows.map(r=>r.endByte-r.startByte),hashes:rows.map(r=>sha(Buffer.from(r.code)))})
    return rows
  }
  const result=await agent.perform(key,{read},()=>agent.pilot.startTurn({turnKey:key,permission:{permissionMode:'ask',readOnly:true},network:false,
    prompt:'请先调用 room_read_evidence 读取给出的范围 ID，再返回结构化方案。仅将页面标题原价 ¥198 改为体验价 ¥198，保持整行其余内容和 CRLF。',effort:'low',
    roomContext:JSON.stringify({kind:'proposal',label:'合成页面标题',focusRef:binding.focusRef,ranges:[{id:entry.id,file,start:2,end:2}],revision:1}),outputSchema:schema,attachments:[]}))
  const parsed=JSON.parse(result.finalText)
  console.log('MODEL_RESULT',JSON.stringify({clarification:parsed.clarification,risks:parsed.risks?.length,acceptance:parsed.acceptance?.length,edits:parsed.edits?.length,calls:calls.length}))
  const scope={projectId:'qa',artifactId:'web',roomId:'web',conversationId:binding.threadId,workstreamId:'ws_qa',runId:randomUUID(),documentId:randomUUID(),viewKey:'qa',buildId,focusRef:binding.focusRef,generation:1,taskId:randomUUID(),taskRevision:1,memberId:'main',sourcePolicyVersion:1}
  const ranges=reader.read(key,'room_read_evidence',{ids:[entry.id]})
  const prepared=materialize({scope,changeId:randomUUID(),revision:1,question:'仅修改标题',files,ranges},parsed)
  const baselineCheck=await preflight(files),candidateCheck=await preflight(prepared.after)
  const diskAfter=inventory()
  const report={cli:'real Codex app-server',fixture:'synthetic disk TypeScript product',disk:{files:readdirSync(product),src:readdirSync(join(product,'src')),before:diskBefore,after:diskAfter,unchanged:JSON.stringify(diskBefore)===JSON.stringify(diskAfter),watchEvents:diskEvents,skipped},calls,range:reader.ranges[0],edits:parsed.edits.map(e=>({op:e.op,rangeId:e.rangeId,replacementHash:sha(Buffer.from(e.replacement))})),before,afterOriginal:sha(files.get(file)),candidate:sha(prepared.after.get(file)),changed:prepared.changes.length,modelTurn:!!result.turnId,preflight:{baseline:!!baselineCheck.html,candidate:!!candidateCheck.html,engine:candidateCheck.engine}}
  writeFileSync(join(root,'report.json'),JSON.stringify(report,null,2))
  console.log(JSON.stringify(report))
}catch(e){console.error('REAL_C1_ERROR',e.message);process.exitCode=1}
finally{clearTimeout(timeout);diskWatch.close();reader.close();await agent.close(true);if(process.env.C1_REPORT){try{writeFileSync(process.env.C1_REPORT,readFileSync(join(root,'report.json')))}catch{}}rmSync(root,{recursive:true,force:true})}
