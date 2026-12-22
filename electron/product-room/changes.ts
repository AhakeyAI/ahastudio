import { z } from 'zod'
import { mutationDigest } from '../agent-runtime/mutation-guard.js'

// Pure change contract. No renderer method, tool, file system or process access.
// Only a main-process resolver can turn an approved range/new-file slot into
// an actual file. Never use a path, command or role supplied by the model.
const hash=z.string().regex(/^[a-f0-9]{64}$/)
const key=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const uuid=z.uuid()
const content=z.string().max(16000).refine(s=>!s.includes('\0')&&Buffer.byteLength(s)<=16000)
export const editPlan=z.strictObject({
  goal:z.string().trim().min(1).max(600),
  edits:z.array(z.discriminatedUnion('op',[
    z.strictObject({op:z.literal('replace'),rangeId:z.string().regex(/^(e[a-f0-9]{12}|f[a-f0-9]{16})$/),replacement:content}),
    z.strictObject({op:z.literal('create'),slotId:uuid,content:content.refine(s=>!!s.trim())})
  ])).min(1).max(12)
})
export const changeScope=z.strictObject({
  projectId:key,artifactId:key,roomId:key,conversationId:uuid,workstreamId:key,
  runId:uuid,documentId:uuid,viewKey:key,buildId:hash,focusRef:key,generation:z.int().nonnegative(),
  taskId:key,taskRevision:z.int().positive(),memberId:key,sourcePolicyVersion:z.int().nonnegative()
}).refine(s=>s.roomId===s.artifactId)
const image=z.strictObject({
  fileId:key,before:hash.nullable(),after:hash,editIds:z.array(key).nonempty()
}).refine(f=>f.before!==f.after)
const runProfile=z.discriminatedUnion('kind',[
  z.strictObject({kind:z.literal('builtin-web'),configDigest:hash}),
  z.strictObject({kind:z.literal('trusted-web'),configDigest:hash,trustReceipt:uuid}),
  z.strictObject({kind:z.literal('isolated-renderer'),configDigest:hash})
])
const candidate=z.strictObject({
  version:z.literal(1),changeId:uuid,revision:z.int().positive(),scope:changeScope,
  plan:editPlan,profile:runProfile,usesTypescript:z.boolean(),images:z.array(image).min(1).max(8),
  acceptance:z.array(z.string().trim().min(1).max(240)).min(1).max(12),
}).superRefine((c,ctx)=>{
  const edits=c.plan.edits.map(e=>e.op==='create'?e.slotId:e.rangeId)
  const ids=c.images.flatMap(f=>f.editIds)
  const creates=new Set(c.plan.edits.flatMap(e=>e.op==='create'?[e.slotId]:[]))
  if(new Set(c.images.map(f=>f.fileId)).size!==c.images.length ||
    new Set(edits).size!==edits.length || new Set(ids).size!==ids.length ||
    ids.length!==edits.length || ids.some(id=>!edits.includes(id)) ||
    c.images.some(f=>f.before===null?f.editIds.length!==1||!creates.has(f.editIds[0]):f.editIds.some(id=>creates.has(id))))
    ctx.addIssue({code:'custom',message:'变更与文件前后像不匹配'})
})
const report=z.strictObject({
  candidateDigest:hash,baseBuildId:hash,configDigest:hash,syntax:z.literal('pass'),build:z.literal('pass'),
  typecheck:z.enum(['pass','not-applicable']),candidateBuildId:hash,reportDigest:hash
})
export function candidateDigest(input:unknown){
  return mutationDigest('product-room.candidate.v1',candidate.parse(input))
}
// A fingerprint is a comparison value. It never grants write permission.
export function freezeChange(input:unknown,preflight:unknown,currentScope:unknown){
  const c=candidate.parse(input)
  const proof=report.parse(preflight)
  if(mutationDigest('scope',c.scope)!==mutationDigest('scope',changeScope.parse(currentScope))||
    proof.baseBuildId!==c.scope.buildId||proof.candidateBuildId===c.scope.buildId||
    proof.configDigest!==c.profile.configDigest||proof.candidateDigest!==candidateDigest(c)||
    (c.usesTypescript&&proof.typecheck!=='pass'))throw Error('方案已过期或预检未通过')
  // Canonical inputs are schema-ordered, cloned by parse and serialized before publication.
  return Object.freeze({digest:mutationDigest('product-room.freeze.v1',{candidate:c,proof}),
    snapshot:JSON.stringify({candidate:c,proof})})
}
export const executionJournal=z.strictObject({
  version:z.literal(1),executionId:uuid,mutationId:uuid,changeId:uuid,revision:z.int().positive(),
  scope:changeScope,frozenDigest:hash,images:z.array(image).min(1).max(8),
  phase:z.enum(['prepared','writing','written','building','locating','review','accepted','needs-check'])
})
// Missing observations differ from an observed absence (null). No replay or rollback.
export function reconcileChange(journal:unknown,seen:ReadonlyMap<string,string|null>){
  const {images,phase}=executionJournal.parse(journal)
  if(new Set(images.map(f=>f.fileId)).size!==images.length||phase==='needs-check')return 'needs-check'
  if(images.every(f=>seen.get(f.fileId)===f.before))return ['prepared','writing'].includes(phase)?'untouched':'needs-check'
  if(images.every(f=>seen.get(f.fileId)===f.after))return phase==='accepted'?'accepted':'verify-build'
  return 'needs-check'
}
