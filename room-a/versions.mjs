import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync, lstatSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const root=resolve(import.meta.dirname,'..')
const ticket='room-a/tickets.html'
const hash=/^[0-9a-f]{64}$/
export const custom=kind=>/^p-[0-9a-f-]{36}$/.test(kind)
export const demoCopy=kind=>/^d-(web|desktop)-[a-f0-9-]{36}$/.test(kind)
export const baseKind=kind=>demoCopy(kind)?kind.split('-')[1]:kind
const allowed=name=>/^(?:(?:src|assets|public)\/.*|[^/]+)\.(?:html|jsx?|mjs|tsx?|css|svg|png|jpe?g|webp|gif|ico|woff2?|json)$/i.test(name) &&
  !name.split('/').some(part=>!part || part.startsWith('.') || /[\\:?#]/.test(part) || /secret|credential|password|private[-_]?key|token|^node_modules$/i.test(part)) &&
  !/^(?:package.*|.*config.*|manifest)\.\w+$/i.test(name)
export function captureProject(folder) {
  const files=new Map(),skipped=[]
  let bytes=0
  function visit(prefix) {
    for(const item of readdirSync(join(folder,prefix),{withFileTypes:true})) {
      const name=prefix+item.name
      if(item.isDirectory() && (prefix||['src','assets','public'].includes(name)) &&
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
  if(!files.has('index.html')) throw Error('请选择包含 index.html 的 Web 项目目录')
  return {files,skipped,bytes}
}
const safe=(kind,name)=>custom(kind)?allowed(name):baseKind(kind)==='web'?name===ticket:
  name==='index.html'||/^(src|electron|public)\/[^\\]+$/.test(name) &&
  !name.split('/').some(p=>!p || p.startsWith('.') || /\.(?:pem|key|crt)$/i.test(p))

// The checkout is read only. Only tracked product files plus the ticket fixture enter the archive.
function tracked(kind,folder){
  return baseKind(kind)==='web'?[ticket]:['index.html',...execFileSync('git',
    ['ls-files','-z','--','src','public','electron'],{cwd:folder,encoding:'utf8'}).split('\0')]
}
export function captureFiles(kind,folder=root) {
  const names=tracked(kind,folder)
  const files=new Map()
  for(const name of names) {
    if(!safe(kind,name)) continue
    const path=join(folder,name)
    if(!existsSync(path) || realpathSync(path)!==path || !lstatSync(path).isFile()) continue
    files.set(name,readFileSync(path))
  }
  return files
}
export function fingerprint(files) {
  const h=createHash('sha256')
  for(const [name,bytes] of [...files].sort(([a],[b])=>a<b?-1:a>b?1:0)) {
    h.update(JSON.stringify([name,bytes.length])).update(bytes)
  }
  return h.digest('hex')
}

// The original demo was seeded with the pre-embedded settings adapter. Only
// upgrade that exact seed in memory. Never execute the workspace as trusted code.
export function desktopSeedUpgrade(files,checkout){
  const name='electron/ipc/settings-window.ts'
  const old=files.get(name),current=checkout.get(name)
  if(!old||!current||old.equals(current)||files.size!==checkout.size)return false
  for(const [path,data] of checkout){
    if(path!==name&&!files.get(path)?.equals(data))return false
  }
  try{
    const seed=execFileSync('git',['show','7ffec774:'+name],{cwd:root,stdio:['ignore','pipe','ignore']})
    return old.equals(seed)
  }catch{return false}
}

export class ArtifactVersionManager {
  constructor(folder) {
    mkdirSync(folder,{recursive:true,mode:0o700})
    this.folder=realpathSync(folder)
  }
  workspace(kind) {
    if(custom(kind)) return this.folder
    const base=baseKind(kind)
    if(!['web','desktop'].includes(base)) throw Error('无效工作区')
    const path=join(this.folder,'workspaces',base)
    mkdirSync(path,{recursive:true,mode:0o700})
    if(realpathSync(path)!==path) throw Error('工作区路径异常')
    return path
  }
  projectFolder(kind) {
    return join(this.workspace(kind),'source')
  }
  // Seed each demo once. Subsequent updates read only its own working files,
  // with the same allowlist as the trusted checkout. Never overwrite local edits.
  workingFiles(kind,initial) {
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
    const files=new Map()
    for(const name of initial?.keys()??tracked(kind,root).filter(n=>safe(kind,n))){
      if(!safe(kind,name))throw Error('工作区文件路径无效')
      const path=join(folder,name)
      if(!existsSync(path))continue
      if(realpathSync(path)!==path||!lstatSync(path).isFile())throw Error('请核对工作区文件 '+name)
      files.set(name,readFileSync(path))
    }
    return files
  }
  directory(kind,id) {
    if((!custom(kind)&&!demoCopy(kind)&&!['web','desktop'].includes(kind))||!hash.test(id)) throw Error('无效产物')
    return join(this.workspace(kind),kind+'-'+id)
  }
  capture(kind,files=captureFiles(kind)) {
    const id=fingerprint(files),path=this.directory(kind,id)
    if(existsSync(path)) return this.open(kind,id)
    if(!files.has(baseKind(kind)==='web'?ticket:'index.html')) throw Error('产物入口缺失')
    const tmp=path+'.'+randomUUID()
    mkdirSync(tmp,{mode:0o700})
    for(const [name,bytes] of files) {
      if(!safe(kind,name)) throw Error('产物路径不在项目范围内')
      const dest=join(tmp,name)
      mkdirSync(resolve(dest,'..'),{recursive:true,mode:0o700})
      writeFileSync(dest,bytes,{mode:0o600,flag:'wx'})
    }
    const entry={id,kind,time:Date.now(),names:[...files.keys()]}
    writeFileSync(join(tmp,'manifest.json'),JSON.stringify(entry),{mode:0o600})
    renameSync(tmp,path)
    return {...entry,path,files}
  }
  manifest(kind,id) {
    let path=this.directory(kind,id)
    if(!existsSync(path)) path=join(this.folder,kind+'-'+id)
    const entry=JSON.parse(readFileSync(join(path,'manifest.json'),'utf8'))
    if(entry.id!==id || entry.kind!==kind || !Array.isArray(entry.names)) throw Error('版本记录异常')
    return {...entry,path}
  }
  open(kind,id) {
    const entry=this.manifest(kind,id)
    const files=new Map()
    for(const name of entry.names) {
      const path=join(entry.path,name)
      if(!safe(kind,name)||realpathSync(path)!==path) throw Error('版本文件异常')
      files.set(name,readFileSync(path))
    }
    if(fingerprint(files)!==id) throw Error('版本内容已变化，无法安全打开')
    return {...entry,files}
  }
  list(kind) {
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
  savePoint(kind,id,scene) {
    this.manifest(kind,id)
    const point={key:randomUUID(),id,time:Date.now(),scene}
    writeFileSync(join(this.workspace(kind),kind+'-'+point.key+'.json'),JSON.stringify(point),{mode:0o600,flag:'wx'})
    return point
  }
  points(kind) {
    const rows=[]
    for(const folder of new Set([this.workspace(kind),this.folder])) for(const file of readdirSync(folder)) {
      if(!file.startsWith(kind+'-')||!file.endsWith('.json')) continue
      try {
        const p=JSON.parse(readFileSync(join(folder,file),'utf8'))
        if(hash.test(p.id)&&file===kind+'-'+p.key+'.json'&&/^[a-f0-9-]{36}$/.test(p.key)) rows.push(p)
      } catch { console.warn('跳过损坏的对比点',file) }
    }
    return rows.sort((a,b)=>b.time-a.time)
  }
}
