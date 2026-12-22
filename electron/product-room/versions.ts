import { z } from 'zod'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync, lstatSync, openSync, fsyncSync, closeSync, linkSync, unlinkSync, chmodSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const root=resolve(import.meta.dirname,'../..')
type Files = ReadonlyMap<string, Buffer>
const manifestSchema = z.strictObject({
  id:z.string().regex(/^[a-f0-9]{64}$/),kind:z.string(),time:z.number().int().nonnegative(),
  names:z.array(z.string().min(1)).min(1),objects:z.record(z.string(),z.string().regex(/^[a-f0-9]{64}$/)).optional()
})
const ticket='room-a/tickets.html'
const hash=/^[0-9a-f]{64}$/
function syncDirectory(path:string){const fd=openSync(path,'r');try{fsyncSync(fd)}finally{closeSync(fd)}}
export const custom=(kind:string)=>/^p-[0-9a-f-]{36}$/.test(kind)
export const demoCopy=(kind:string)=>/^d-(web|desktop)-[a-f0-9-]{36}$/.test(kind)
export const baseKind=(kind:string)=>demoCopy(kind)?kind.split('-')[1]:kind
const allowed=(name:string)=>/^(?:(?:src|assets|public|js|css|styles|components|pages|static)\/.*|[^/]+)\.(?:html?|jsx?|mjs|tsx?|css|svg|png|jpe?g|webp|gif|ico|woff2?|json)$/i.test(name) &&
  !/(?:^|\/)[^/]*token[^/]*\.json$/i.test(name) &&
  !name.split('/').some(part=>!part || part.startsWith('.') || /[\\:?#]/.test(part) || /secret|credential|password|private[-_]?key|^node_modules$/i.test(part)) &&
  (name.includes('/')||!/^(?:package.*|.*config.*|manifest)\.\w+$/i.test(name))
export function scanProject(folder:string) {
  const files=new Map<string,Buffer>(),skipped:string[]=[]
  let bytes=0
  function visit(prefix:string) {
    for(const item of readdirSync(join(folder,prefix),{withFileTypes:true})) {
      const name=prefix+item.name
      if(item.isDirectory() && (prefix||['src','assets','public','js','css','styles','components','pages','static'].includes(name)) &&
        !item.name.startsWith('.')&&item.name!=='node_modules') {visit(name+'/'); continue}
      if(!item.isFile()||!allowed(name)){skipped.push(name);continue}
      const src=join(folder,name)
      if(realpathSync(src)!==src) throw Error('文件路径已变化，请重试')
      const stat=lstatSync(src)
      bytes+=stat.size
      if(!stat.isFile()||stat.size>16*1024*1024||bytes>80*1024*1024||files.size>=3000) throw Error('目录超出首版预览范围（单文件 16MB，共 80MB 或 3000 个文件）')
      files.set(name,readFileSync(src))
    }
  }
  visit('')
  return {files,skipped,bytes}
}
export function captureProject(folder:string) {
  const snapshot=scanProject(folder)
  if(!snapshot.files.has('index.html'))throw Error('请选择包含 index.html 的 Web 项目目录')
  return snapshot
}
const safe=(kind:string,name:string)=>custom(kind)?allowed(name):baseKind(kind)==='web'?name===ticket:
  name==='index.html'||/^(src|electron|public)\/[^\\]+$/.test(name) &&
  !name.split('/').some(p=>!p || p.startsWith('.') || /\.(?:pem|key|crt)$/i.test(p))

// The checkout is read only. Only tracked product files plus the ticket fixture enter the archive.
function tracked(kind:string,folder:string){
  return baseKind(kind)==='web'?[ticket]:['index.html',...execFileSync('git',
    ['ls-files','-z','--','src','public','electron'],{cwd:folder,encoding:'utf8'}).split('\0')]
}
export function captureFiles(kind:string,folder=root) {
  const names=tracked(kind,folder)
  const files=new Map<string,Buffer>()
  for(const name of names) {
    if(!safe(kind,name)) continue
    const path=join(folder,name)
    if(!existsSync(path) || realpathSync(path)!==path || !lstatSync(path).isFile()) continue
    files.set(name,readFileSync(path))
  }
  return files
}
export function fingerprint(files:ReadonlyMap<string,Uint8Array>) {
  const h=createHash('sha256')
  for(const [name,bytes] of [...files].sort(([a],[b])=>a<b?-1:a>b?1:0)) {
    h.update(JSON.stringify([name,bytes.length])).update(bytes)
  }
  return h.digest('hex')
}

export class ArtifactVersionManager {
  readonly folder: string
  private reclaim=new Map<string,{token:string;kind:string;ids:string[];protected:string[];expires:number}>()
  constructor(folder:string,private readonly storageFault?:(stage:string)=>void) {
    mkdirSync(folder,{recursive:true,mode:0o700})
    this.folder=realpathSync(folder)
  }
  workspace(kind:string) {
    if(custom(kind)) return this.folder
    const base=baseKind(kind)
    if(!['web','desktop'].includes(base)) throw Error('无效工作区')
    const path=join(this.folder,'workspaces',base)
    mkdirSync(path,{recursive:true,mode:0o700})
    if(realpathSync(path)!==path) throw Error('工作区路径异常')
    return path
  }
  projectFolder(kind:string) {
    // Keep the B2 working files intact. An older checkout cannot seed this renderer.
    return join(this.workspace(kind),baseKind(kind)==='desktop'?'source-cc26eac':'source')
  }
  // Seed each demo once. Subsequent updates read only its own working files,
  // with the same allowlist as the trusted checkout. Never overwrite local edits.
  workingFiles(kind:string,initial?:Files) {
    const folder=this.projectFolder(kind)
    if(!existsSync(folder)){
      initial??=captureFiles(baseKind(kind))
      const tmp=folder+'.'+randomUUID()
      mkdirSync(tmp,{mode:0o700})
      for(const [name,bytes] of initial){
        if(!safe(kind,name))throw Error('工作区文件路径无效')
        const path=join(tmp,name)
        mkdirSync(resolve(path,'..'),{recursive:true,mode:0o700})
        writeFileSync(path,bytes,{mode:0o600,flag:'wx'})
      }
      renameSync(tmp,folder)
    }
    if(realpathSync(folder)!==folder)throw Error('工作区目录已变化')
    const files=new Map<string,Buffer>()
    for(const name of initial?.keys()??tracked(kind,root).filter(n=>safe(kind,n))){
      if(!safe(kind,name))throw Error('工作区文件路径无效')
      const path=join(folder,name)
      if(!existsSync(path))continue
      if(realpathSync(path)!==path||!lstatSync(path).isFile())throw Error('请核对工作区文件 '+name)
      files.set(name,readFileSync(path))
    }
    return files
  }
  directory(kind:string,id:string) {
    if((!custom(kind)&&!demoCopy(kind)&&!['web','desktop'].includes(kind))||!hash.test(id)) throw Error('无效产物')
    return join(this.workspace(kind),kind+'-'+id)
  }
  private objectPath(id:string){
    if(!hash.test(id))throw Error('对象摘要异常')
    return join(this.folder,'objects','sha256',id.slice(0,2),id)
  }
  private orphanPath(){return join(this.folder,'objects','orphans.json')}
  private readOrphans():{times:Record<string,number>;recovered:boolean}{
    const path=this.orphanPath(),dir=resolve(path,'..')
    if(!existsSync(dir))return {times:{},recovered:false}
    if(!lstatSync(dir).isDirectory()||realpathSync(dir)!==dir)throw Error('对象目录路径异常，未回收对象')
    const stat=lstatSync(path,{throwIfNoEntry:false})
    if(!stat)return {times:{},recovered:false}
    if(!stat.isFile()||realpathSync(path)!==path||stat.size>5*1024*1024)
      throw Error('孤立对象记录路径异常，未回收对象')
    try{
      const raw=JSON.parse(readFileSync(path,'utf8'))
      const parsed=z.record(z.string().regex(hash),z.number().int().nonnegative()).parse(raw)
      const now=Date.now()
      return {times:Object.fromEntries(Object.entries(parsed).map(([id,time])=>[id,Math.min(time,now)])),recovered:false}
    }catch{
      const backup=join(dir,'orphans-corrupt-'+Date.now()+'-'+randomUUID()+'.json')
      renameSync(path,backup)
      syncDirectory(dir)
      return {times:{},recovered:true}
    }
  }
  private writeOrphans(value:Record<string,number>){
    const path=this.orphanPath(),dir=resolve(path,'..')
    if(!existsSync(dir))mkdirSync(dir,{recursive:true,mode:0o700})
    if(!lstatSync(dir).isDirectory()||realpathSync(dir)!==dir)throw Error('对象目录异常')
    const old=lstatSync(path,{throwIfNoEntry:false})
    if(old&&(!old.isFile()||realpathSync(path)!==path))throw Error('孤立对象记录路径异常，未回收对象')
    const tmp=path+'.'+randomUUID()
    try{
      const fd=openSync(tmp,'wx',0o600)
      try{writeFileSync(fd,JSON.stringify(value));fsyncSync(fd)}finally{closeSync(fd)}
      this.storageFault?.('before-orphan-rename')
      renameSync(tmp,path)
      syncDirectory(dir)
    }finally{rmSync(tmp,{force:true})}
  }
  objectUsage(){
    let bytes=0,objects=0
    const top=join(this.folder,'objects','sha256')
    if(!existsSync(top))return {bytes,objects,limit:1024*1024*1024}
    for(const prefix of readdirSync(top)){
      const dir=join(top,prefix)
      if(!/^[a-f0-9]{2}$/.test(prefix)||!lstatSync(dir).isDirectory()||realpathSync(dir)!==dir)throw Error('对象目录异常')
      for(const id of readdirSync(dir)){
        const path=this.objectPath(id),stat=lstatSync(path)
        if(!stat.isFile()||realpathSync(path)!==path)throw Error('对象路径异常')
        bytes+=stat.size;objects++
      }
    }
    return {bytes,objects,limit:1024*1024*1024}
  }
  private storeObject(bytes:Uint8Array){
    const id=createHash('sha256').update(bytes).digest('hex'),path=this.objectPath(id),dir=resolve(path,'..')
    mkdirSync(dir,{recursive:true,mode:0o700})
    if(!existsSync(path)){
      const tmp=path+'.'+randomUUID(),fd=openSync(tmp,'wx',0o600)
      try{writeFileSync(fd,bytes);fsyncSync(fd)}finally{closeSync(fd)}
      chmodSync(tmp,0o400)
      try{linkSync(tmp,path)}catch(e){if((e as NodeJS.ErrnoException).code!=='EEXIST')throw e}
      finally{unlinkSync(tmp)}
      const parent=openSync(dir,'r');try{fsyncSync(parent)}finally{closeSync(parent)}
    }
    if(!lstatSync(path).isFile()||realpathSync(path)!==path||
      createHash('sha256').update(readFileSync(path)).digest('hex')!==id)throw Error('对象内容已变化')
    return {id,path}
  }
  capture(kind:string,files:Files=captureFiles(kind)) {
    const id=fingerprint(files),path=this.directory(kind,id)
    if(existsSync(path)) return this.open(kind,id)
    if(!files.has(baseKind(kind)==='web'?ticket:'index.html')) throw Error('产物入口缺失')
    const missing=new Map<string,number>()
    for(const bytes of files.values()){
      const objectId=createHash('sha256').update(bytes).digest('hex')
      if(!existsSync(this.objectPath(objectId)))missing.set(objectId,bytes.length)
    }
    if(this.objectUsage().bytes+[...missing.values()].reduce((sum,n)=>sum+n,0)>1024*1024*1024)
      throw Error('版本对象空间不足，已暂停新增版本')
    const tmp=path+'.'+randomUUID()
    mkdirSync(tmp,{mode:0o700})
    const objects:Record<string,string>={}
    for(const [name,bytes] of files) {
      if(!safe(kind,name)) throw Error('产物路径不在项目范围内')
      const dest=join(tmp,name)
      mkdirSync(resolve(dest,'..'),{recursive:true,mode:0o700})
      const object=this.storeObject(bytes)
      linkSync(object.path,dest)
      objects[name]=object.id
    }
    const entry={id,kind,time:Date.now(),names:[...files.keys()],objects}
    const manifest=join(tmp,'manifest.json'),fd=openSync(manifest,'wx',0o600)
    try{writeFileSync(fd,JSON.stringify(entry));fsyncSync(fd)}finally{closeSync(fd)}
    syncDirectory(tmp)
    renameSync(tmp,path)
    syncDirectory(resolve(path,'..'))
    return {...entry,path,files}
  }
  manifest(kind:string,id:string) {
    let path=this.directory(kind,id)
    if(!existsSync(path)) path=join(this.folder,kind+'-'+id)
    const manifest=join(path,'manifest.json')
    if(realpathSync(manifest)!==manifest || !lstatSync(manifest).isFile())throw Error('版本清单路径异常')
    const entry=manifestSchema.parse(JSON.parse(readFileSync(manifest,'utf8')))
    if(entry.id!==id || entry.kind!==kind || new Set(entry.names).size!==entry.names.length) throw Error('版本记录异常')
    return {...entry,path}
  }
  open(kind:string,id:string) {
    const entry=this.manifest(kind,id)
    const files=new Map<string,Buffer>()
    for(const name of entry.names) {
      const path=join(entry.path,name)
      if(!safe(kind,name)||realpathSync(path)!==path||!lstatSync(path).isFile()) throw Error('版本文件异常')
      const bytes=readFileSync(path)
      if(entry.objects){
        const objectId=entry.objects[name],objectPath=objectId&&this.objectPath(objectId)
        if(!objectId||!objectPath||!existsSync(objectPath)||realpathSync(objectPath)!==objectPath||
          createHash('sha256').update(bytes).digest('hex')!==objectId||
          statSync(objectPath).ino!==statSync(path).ino||statSync(objectPath).dev!==statSync(path).dev)
          throw Error('版本对象已变化，无法安全打开')
      }
      files.set(name,bytes)
    }
    if(fingerprint(files)!==id) throw Error('版本内容已变化，无法安全打开')
    return {...entry,files}
  }
  list(kind:string) {
    const rows=[]
    for(const name of new Set([...readdirSync(this.workspace(kind)),...readdirSync(this.folder)])) {
      const id=name.slice(kind.length+1)
      if(!name.startsWith(kind+'-')||!hash.test(id)) continue
      try {
        const {time}=this.manifest(kind,id)
        rows.push({id,time})
      } catch { console.warn('跳过损坏的版本记录',id) }
    }
    return rows.sort((a,b)=>b.time-a.time)
  }
  // A comparison point references immutable code, and only whitelisted UI state.
  savePoint(kind:string,id:string,scene:unknown) {
    this.manifest(kind,id)
    const point={key:randomUUID(),id,time:Date.now(),scene}
    writeFileSync(join(this.workspace(kind),kind+'-'+point.key+'.json'),JSON.stringify(point),{mode:0o600,flag:'wx'})
    return point
  }
  points(kind:string) {
    const rows=[]
    for(const folder of new Set([this.workspace(kind),this.folder])) for(const file of readdirSync(folder)) {
      if(!file.startsWith(kind+'-')||!file.endsWith('.json')) continue
      try {
        const path=join(folder,file)
        if(realpathSync(path)!==path || !lstatSync(path).isFile())throw Error('对比点路径异常')
        const p=z.strictObject({key:z.string(),id:z.string(),time:z.number(),scene:z.unknown()}).parse(JSON.parse(readFileSync(path,'utf8')))
        if(hash.test(p.id)&&file===kind+'-'+p.key+'.json'&&/^[a-f0-9-]{36}$/.test(p.key)) rows.push(p)
      } catch { console.warn('跳过损坏的对比点',file) }
    }
    return rows.sort((a,b)=>b.time-a.time)
  }
  previewReclaim(kind:string,protectedIds:ReadonlySet<string>,graceMs=7*24*60*60*1000){
    if(graceMs<24*60*60*1000)throw Error('回收宽限期至少一天')
    const protectedAll=new Set([...protectedIds,...this.points(kind).map(p=>p.id)])
    const now=Date.now(),versions=this.list(kind)
    const candidates=versions.filter(v=>!protectedAll.has(v.id)&&now-v.time>=graceMs)
    const waiting=versions.filter(v=>!protectedAll.has(v.id)&&now-v.time<graceMs)
    const ids=candidates.map(v=>v.id).sort(),protectedList=[...protectedAll].sort()
    const token=randomUUID()
    this.reclaim.set(kind,{token,kind,ids,protected:protectedList,expires:now+120000})
    return {token,candidates,waiting,protected:versions.filter(v=>protectedAll.has(v.id)),graceMs,expires:now+120000,space:this.objectUsage()}
  }
  reclaimPreview(token:string,kind:string,protectedIds:ReadonlySet<string>,graceMs=7*24*60*60*1000){
    const saved=this.reclaim.get(kind)
    this.reclaim.delete(kind)
    if(!saved||saved.token!==token||saved.kind!==kind||saved.expires<Date.now())throw Error('空间预览已过期，请重新查看')
    const fresh=this.previewReclaim(kind,protectedIds,graceMs)
    this.reclaim.delete(kind)
    if(JSON.stringify(fresh.candidates.map(v=>v.id).sort())!==JSON.stringify(saved.ids)||
      JSON.stringify(fresh.protected.map(v=>v.id).sort())!==JSON.stringify(saved.protected.filter(id=>this.list(kind).some(v=>v.id===id)).sort()))
      throw Error('空间引用已变化，请重新查看')
    const {times:orphanTimes,recovered}=this.readOrphans()
    for(const id of saved.ids){
      const path=this.directory(kind,id),entry=this.manifest(kind,id)
      if(path!==entry.path||realpathSync(path)!==path||protectedIds.has(id)||this.points(kind).some(p=>p.id===id))throw Error('版本引用已变化')
      for(const name of entry.names){const file=join(path,name);if(!safe(kind,name)||!lstatSync(file).isFile()||realpathSync(file)!==file)throw Error('版本路径异常')}
      rmSync(path,{recursive:true})
    }
    let objects=0
    const stillOrphaned:Record<string,number>={}
    const remove:string[]=[]
    const top=join(this.folder,'objects','sha256')
    if(existsSync(top))for(const prefix of readdirSync(top)){
      const dir=join(top,prefix)
      if(!/^[a-f0-9]{2}$/.test(prefix)||!lstatSync(dir).isDirectory()||realpathSync(dir)!==dir)throw Error('对象目录异常')
      for(const id of readdirSync(dir)){
        const path=this.objectPath(id),stat=lstatSync(path)
        if(!stat.isFile()||realpathSync(path)!==path)throw Error('对象路径异常')
        if(stat.nlink===1){
          const first=Number.isFinite(orphanTimes[id])?orphanTimes[id]:Date.now()
          if(!recovered&&Date.now()-first>=graceMs)remove.push(path)
          else stillOrphaned[id]=first
        }
      }
    }
    this.writeOrphans(stillOrphaned)
    for(const path of remove){
      if(lstatSync(path).nlink!==1||realpathSync(path)!==path)throw Error('对象路径已变化，未删除')
      unlinkSync(path);objects++
    }
    return {versions:saved.ids.length,objects}
  }
}
