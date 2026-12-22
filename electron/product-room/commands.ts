import { z } from 'zod'

// Public room shell requests can open a native review, but never carry an
// authorization credential, filesystem target, patch body or executable edit.
const text = (max: number) => z.string().min(1).max(max)
const id = z.string().regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
const product = z.string().regex(/^(web|desktop|(?:p|d-web|d-desktop)-[a-f0-9-]{36})$/)
const project = z.union([z.enum(['studio','tickets']),id])
const version = z.union([id,z.string().regex(/^[0-9a-f]{64}$/),z.literal('empty')])
const member = z.string().regex(/^wsa_[a-z0-9-]{4,100}$/)
const coord = z.int().min(0).lt(16000)
const box = { x:coord, y:coord, width:coord, height:coord }
const file = text(1024).refine(p => !/[\\:\x00-\x1f]/.test(p) && p.split('/').every(s=>s&&!s.startsWith('.')))
const scope = { active: product, version }
const materials = z.array(z.strictObject({
  name:text(255), bytes:z.instanceof(Uint8Array).refine(b=>b.byteLength>0 && b.byteLength<=5*1024*1024)
})).max(4)
const recipient = {
  to:member.optional(),mode:z.enum(['steer','queue']).optional(),
  jobId:id.optional(),taskId:z.string().regex(/^TASK-[0-9]+$/).optional(),materials:materials.optional()
}
const submission = z.strictObject({
  ...recipient,id,roomId:id,version,scene:text(4096),token:z.union([id,z.literal('unselected')]),
  question:z.string().max(1200),draft:z.string().max(1200).optional(),review:z.boolean().optional(),
  drop:id.optional(),delegate:id.optional(),resume:id.optional()
}).refine(v => !(v.resume && v.delegate) && Boolean(v.jobId)===Boolean(v.taskId))
const none=z.undefined()
export const commands = {
  init:none, bounds:z.strictObject({...box,file:z.boolean().optional()}),
  settings:none,'focus-file':none,acknowledge:member,
  approval:z.strictObject({roomId:id,mode:z.enum(['auto','confirm'])}),
  ask:submission,tab:product,'dismiss-draft':id,version:z.union([version,z.enum(['latest','save'])]),
  mode:z.enum(['operate','area']), locate:none,voice:z.boolean(),audio:id.optional(),
  cancel:none,new:none,switch:id,delete:id,import:id,sources:z.boolean(),
  keep:z.union([z.literal(0),z.literal(7),z.literal(30),z.literal(90)]),
  unquote:none,clear:none,pin:id,recall:id,quote:id
} as const
export const requests = {
  'plan-preview':z.strictObject({question:text(1200),scene:text(4096),inline:z.boolean(),create:z.boolean()}),
  'plan-generate':z.strictObject({id,revision:z.int().min(0).max(2),feedback:z.string().max(480)}),
  'plan-confirm':z.strictObject({id,revision:z.int().min(1).max(3),hash:z.string().regex(/^[a-f0-9]{64}$/)}),
  'plan-cancel':z.strictObject({id}),
  'plan-history':none,
  'c2-apply':z.strictObject({digest:z.string().regex(/^[a-f0-9]{64}$/)}),
  'c2-status':none,'c2-rebuild':none,'c2-accept':none,'c2-reverse':none,'c2-export':none,
  'c2-space-preview':none,'c2-space-reclaim':z.strictObject({token:id}),
  'c2-source-status':none,'c2-source-write':none,
  'check-materials':materials,
  invite:z.strictObject({roomId:id,name:text(12),role:text(32)}),
  panel:z.strictObject({...scope, roomId:id,tool:z.enum(['agents','tasks','graph','board','docs','memory','files','changes','worktrees']),
    path:file.optional(),diff:file.optional(),staged:z.boolean().optional()}),
  creation:z.boolean(),
  'file-range':z.strictObject({...scope,scene:text(4096),file,start:z.int().min(1).max(12000),
    end:z.int().min(1).max(12000),rect:z.strictObject(box)}).refine(v=>v.start<=v.end),
  files:z.strictObject(scope),file:z.strictObject({...scope,file}),probe:none,'select-folder':none,'relocate-folder':none,
  'create-room':z.strictObject({project,base:product,title:text(60),version:version.optional()}),
  create:z.strictObject({project:z.union([project,z.literal('')]),token:id,name:z.string().max(60),title:text(60),source:z.boolean(),candidate:z.string().max(1024).optional(),confirmEmpty:z.boolean().optional()}),
  'save-asr':z.strictObject({provider:z.enum(['local','cloud']),keys:z.strictObject({
    appId:text(256),apiKey:text(256),apiSecret:text(256)
  }).nullish()}),
  start:z.strictObject({key:text(4096),...recipient,prefix:z.string().max(1200).optional()}),
  cancel:id,finish:z.strictObject({id,count:z.int().min(0).max(880000)})
} as const
export const reads = {
  preview:submission,
  page:z.strictObject({id,query:z.string().max(120),before:z.int().nonnegative().nullish()})
} as const
export const frameSchema=z.tuple([id,z.int().min(0).max(880000),z.instanceof(ArrayBuffer).refine(b=>b.byteLength>0&&b.byteLength<=16384&&b.byteLength%4===0)])
export const channels = {command:commands,host:requests,read:reads} as const
export type RoomCommand = keyof typeof commands
export type RoomRequest = keyof typeof requests
export const envelope = (schema:z.ZodType) => z.strictObject({
  // Captured by the isolated preload, never reconstructed at the end of an async task.
  scope:z.string().max(4096),value:schema
})
