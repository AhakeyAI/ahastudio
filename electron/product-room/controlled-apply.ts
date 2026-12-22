import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { withGitLocks } from '../git/git-lock.js'
import { fingerprint } from './versions.js'

type Files = ReadonlyMap<string, Uint8Array>
type Edit = {file:string;created:boolean;parts:{before:string;after:string}[]}
type Entry = {file:string;before:string|null;after:string}
type Journal = {version:1;roomId:string;mutationId:string;digest:string;base:string;phase:'prepared'|'writing'|'written'|'needs-check'|'accepted'|'reverting'|'reverted';entries:Entry[];createdAt:number}
type SourceJournal = {version:1;roomId:string;mutationId:string;source:string;phase:'prepared'|'writing'|'written'|'needs-check';entries:Entry[];createdAt:number}
const sha=(bytes:Uint8Array|string)=>createHash('sha256').update(bytes).digest('hex')
const safe=(name:string)=>name.length<1024&&!name.startsWith('/')&&!name.split('/').some(x=>!x||x==='.'||x==='..'||x.startsWith('.'))&&!/[\\:\x00-\x1f]/.test(name)
function repoGuard(root:string){
  const gitDir=join(root,'.git'),baseline=join(root,'baseline.json')
  if(realpathSync(root)!==root||!lstatSync(gitDir).isDirectory()||realpathSync(gitDir)!==gitDir||
    !lstatSync(baseline).isFile()||realpathSync(baseline)!==baseline)throw Error('私有 Git 仓库路径已变化')
}
const git=(cwd:string,...args:string[])=>execFileSync('git',['-c','user.name=AhaStudio Room','-c','user.email=room@invalid','-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null',...args],{cwd,encoding:'utf8',timeout:15000,stdio:['ignore','pipe','pipe']}).trim()
function durable(path:string,bytes:Uint8Array|string){
  const tmp=path+'.'+randomUUID()
  const fd=openSync(tmp,'wx',0o600)
  try{writeFileSync(fd,bytes);fsyncSync(fd)}finally{closeSync(fd)}
  renameSync(tmp,path)
  const dir=openSync(dirname(path),'r');try{fsyncSync(dir)}finally{closeSync(dir)}
}
function pathIn(root:string,name:string){
  if(!safe(name))throw Error('文件路径不在副本范围内')
  const path=resolve(root,name)
  if(!path.startsWith(root+'/'))throw Error('文件路径越界')
  let parent=dirname(path)
  while(parent!==root){if(existsSync(parent)&&realpathSync(parent)!==parent)throw Error('文件路径已变化');parent=dirname(parent)}
  if(existsSync(path)&&(!lstatSync(path).isFile()||realpathSync(path)!==path))throw Error('文件路径已变化')
  return path
}
export class ControlledApply {
  private grants=new Map<string,{roomId:string;digest:string;kind:'apply'|'reverse'|'source';expires:number}>()
  constructor(readonly root:string,private readonly record?:(journal:Journal)=>Promise<void>,
    private readonly fault?:(point:string)=>void,private readonly sourceRecord?:(journal:SourceJournal)=>Promise<void>){mkdirSync(root,{recursive:true,mode:0o700});this.root=realpathSync(root)}
  private async phase(j:Journal){durable(this.journal(j.roomId),JSON.stringify(j));this.fault?.('wal:'+j.phase);await this.record?.(j);this.fault?.('receipt:'+j.phase)}
  usage(){
    let bytes=0,files=0
    const visit=(dir:string)=>{for(const item of readdirSync(dir)){
      const path=join(dir,item),stat=lstatSync(path)
      if(stat.isSymbolicLink())throw Error('副本空间出现链接，请人工核对')
      if(stat.isDirectory())visit(path)
      else if(stat.isFile()){bytes+=stat.size;files++}
    }}
    visit(this.root)
    return {bytes,files,limit:1024*1024*1024}
  }
  private room(roomId:string){if(!/^(web|p-[a-f0-9-]{36}|d-web-[a-f0-9-]{36})$/.test(roomId))throw Error('房间身份异常');return join(this.root,roomId)}
  private journal(roomId:string){return join(this.room(roomId),'journal.json')}
  private sourceJournal(roomId:string){return join(this.room(roomId),'source-writeback.json')}
  private readSource(roomId:string):SourceJournal|null{
    const path=this.sourceJournal(roomId)
    if(!existsSync(path))return null
    if(realpathSync(path)!==path||!lstatSync(path).isFile())throw Error('原目录写回日志路径异常')
    const j=JSON.parse(readFileSync(path,'utf8')) as SourceJournal
    if(j.version!==1||j.roomId!==roomId||!['prepared','writing','written','needs-check'].includes(j.phase)||
      !Array.isArray(j.entries)||j.entries.some(e=>!safe(e.file)))throw Error('原目录写回日志损坏')
    return j
  }
  sourceStatus(roomId:string){
    const j=this.readSource(roomId)
    if(!j)return null
    const seen=this.files(j.source,j.entries).map(({bytes})=>bytes===null?null:sha(bytes))
    const before=j.entries.every((e,i)=>seen[i]===e.before)
    const after=j.entries.every((e,i)=>seen[i]===e.after)
    return {state:after?'written':before&&j.phase==='prepared'?'untouched':'needs-check',phase:j.phase,
      source:j.source,entries:j.entries.map((e,i)=>({...e,seen:seen[i]})),mutationId:j.mutationId}
  }
  sourcePlan(roomId:string){
    const j=this.read(roomId),status=this.status(roomId)
    if(!j||status?.state!=='accepted')throw Error('须先验收副本后像')
    if(readdirSync(this.room(roomId)).some(name=>{
      if(/^source-writeback-[0-9a-f-]{36}\.json$/.test(name))return true
      if(!/^journal-[0-9a-f-]{36}\.json$/.test(name))return false
      const archived=JSON.parse(readFileSync(join(this.room(roomId),name),'utf8')) as Journal
      return archived.phase!=='reverted'
    }))
      throw Error('原目录写回仅支持首轮；多轮变更请导出 Patch 人工核对')
    if(this.readSource(roomId))throw Error('本轮已有原目录写回记录，请核对')
    const info=JSON.parse(readFileSync(join(this.room(roomId),'baseline.json'),'utf8'))
    if(!info.source||typeof info.source!=='string')throw Error('本房没有原目录来源')
    const source=realpathSync(info.source)
    if(source!==info.source||source===this.root||source.startsWith(this.root+'/'))throw Error('原目录路径已变化')
    let currentHead:null|string=null
    try{currentHead=git(source,'rev-parse','HEAD')}catch{}
    if(currentHead!==(info.sourceHead??null))throw Error('原目录 HEAD 已变化')
    if(!Array.isArray(info.items)||info.items.some(([name,digest]:[string,string])=>
      !safe(name)||!existsSync(pathIn(source,name))||sha(readFileSync(pathIn(source,name)))!==digest))
      throw Error('原目录基线或文件已变化，拒绝写回')
    for(const e of j.entries){
      const path=pathIn(source,e.file)
      if((existsSync(path)?sha(readFileSync(path)):null)!==e.before)throw Error('原目录目标文件冲突')
    }
    return {source,sourceHead:info.sourceHead as string|null,files:j.entries.map(e=>e.file),mutationId:j.mutationId}
  }
  grantSource(roomId:string){
    const plan=this.sourcePlan(roomId),j=this.read(roomId)!
    const token=randomUUID()
    this.grants.set(token,{roomId,digest:j.digest,kind:'source',expires:Date.now()+60000})
    return {token,plan}
  }
  async writeSource(roomId:string,token:string){
    const grant=this.grants.get(token);this.grants.delete(token)
    const j=this.read(roomId)
    if(!grant||grant.kind!=='source'||grant.roomId!==roomId||grant.digest!==j?.digest||grant.expires<Date.now())throw Error('原目录授权已失效')
    const plan=this.sourcePlan(roomId),source=plan.source,root=this.room(roomId)
    return withGitLocks(existsSync(join(source,'.git'))?join(source,'.git'):null,
      [source,...plan.files.map(file=>join(source,file))],async()=>{
      this.sourcePlan(roomId)
      const info=JSON.parse(readFileSync(join(root,'baseline.json'),'utf8'))
      let currentHead:null|string=null
      try{currentHead=git(source,'rev-parse','HEAD')}catch{}
      if(currentHead!==(info.sourceHead??null))throw Error('原目录 HEAD 已变化')
      if(!Array.isArray(info.items)||info.items.some(([name,digest]:[string,string])=>
        !safe(name)||!existsSync(pathIn(source,name))||sha(readFileSync(pathIn(source,name)))!==digest))
        throw Error('原目录基线或文件已变化，拒绝写回')
      for(const e of j!.entries){
        const path=pathIn(source,e.file)
        if((existsSync(path)?sha(readFileSync(path)):null)!==e.before||
          sha(readFileSync(pathIn(root,e.file)))!==e.after)throw Error('原目录冲突或副本后像已变化')
      }
      const entry:SourceJournal={version:1,roomId,mutationId:j!.mutationId,source,phase:'prepared',entries:j!.entries,createdAt:Date.now()}
      const phase=async(phase:SourceJournal['phase'])=>{
        const next={...entry,phase};durable(this.sourceJournal(roomId),JSON.stringify(next));
        this.fault?.('source-wal:'+phase);await this.sourceRecord?.(next);this.fault?.('source-receipt:'+phase)
      }
      await phase('prepared');await phase('writing')
      try{
        for(const e of entry.entries){
          const dest=pathIn(source,e.file),bytes=readFileSync(pathIn(root,e.file))
          if((existsSync(dest)?sha(readFileSync(dest)):null)!==e.before||sha(bytes)!==e.after)throw Error('原目录文件在写回中变化')
          mkdirSync(dirname(dest),{recursive:true,mode:0o700});durable(dest,bytes)
          this.fault?.('source-file:'+e.file)
        }
        await phase('written')
        return this.sourceStatus(roomId)
      }catch(error){await phase('needs-check').catch(()=>{});throw error}
    })
  }
  private read(roomId:string):Journal|null{
    const file=this.journal(roomId)
    if(!existsSync(file))return null
    if(!lstatSync(file).isFile()||realpathSync(file)!==file)throw Error('执行日志路径异常')
    const j=JSON.parse(readFileSync(file,'utf8')) as Journal
    if(j.version!==1||j.roomId!==roomId||!Array.isArray(j.entries)||j.entries.some(e=>!safe(e.file)))throw Error('执行日志损坏，禁止继续')
    return j
  }
  private files(root:string,entries:Entry[]){return entries.map(e=>({file:e.file,bytes:existsSync(pathIn(root,e.file))?readFileSync(pathIn(root,e.file)):null}))}
  status(roomId:string){
    const j=this.read(roomId);if(!j)return null
    const root=this.room(roomId)
    const seen=this.files(root,j.entries).map(({bytes})=>bytes===null?null:sha(bytes))
    const before=j.entries.every((e,i)=>seen[i]===e.before)
    const after=j.entries.every((e,i)=>seen[i]===e.after)
    const state=j.phase==='needs-check'||j.phase==='reverting'?'needs-check':j.phase==='reverted'&&before?'reverted':after?(j.phase==='accepted'?'accepted':'verify-build'):before&&['prepared','writing'].includes(j.phase)?'untouched':'needs-check'
    if(state==='needs-check'&&j.phase!=='needs-check')durable(this.journal(roomId),JSON.stringify({...j,phase:'needs-check'}))
    return {state,phase:j.phase,entries:j.entries.map((e,i)=>({file:e.file,before:e.before,after:e.after,seen:seen[i]})),base:j.base,digest:j.digest,mutationId:j.mutationId}
  }
  async reconcile(roomId:string){
    const observed=this.status(roomId)
    const journal=this.read(roomId)
    if(observed?.state==='needs-check'&&journal)await this.record?.(journal)
    return observed
  }
  async prepare(roomId:string,base:Files,digest:string,edits:Edit[],images:{fileId:string;before:string|null;after:string}[],origin?:string|null){
    const target=this.room(roomId)
    return withGitLocks(null,[target],async()=>{
      if(existsSync(target))repoGuard(target)
      const prior=this.read(roomId)
      if(prior){
        if(prior.phase==='prepared'&&prior.digest===digest&&prior.base===fingerprint(base)&&this.status(roomId)?.state==='untouched'){
          await this.record?.(prior)
          return {roomId,base:prior.base,digest,files:prior.entries.map(e=>e.file),head:git(target,'rev-parse','HEAD')}
        }
        const settled=prior.phase==='accepted'&&this.status(roomId)?.state==='accepted'||
          prior.phase==='reverted'&&this.status(roomId)?.state==='reverted'
        if(!settled||
          [...base].some(([name,bytes])=>!safe(name)||!existsSync(pathIn(target,name))||sha(readFileSync(pathIn(target,name)))!==sha(bytes)))
          throw Error('本房已有执行日志，请先核对')
        const sourceState=this.sourceStatus(roomId)
        if(sourceState&&sourceState.state!=='written')throw Error('原目录写回结果待核对，不能创建新基线')
        const old=JSON.parse(readFileSync(join(target,'baseline.json'),'utf8'))
        if(git(target,'rev-parse','HEAD')!==old.head)throw Error('副本 HEAD 已变化')
        if(prior.phase==='accepted'){
          git(target,'add','--',...prior.entries.map(e=>e.file))
          git(target,'commit','-qm','room accepted '+prior.mutationId)
          durable(join(target,'baseline.json'),JSON.stringify({...old,id:fingerprint(base),head:git(target,'rev-parse','HEAD'),items:[...base].map(([name,bytes])=>[name,sha(bytes)])}))
        }else if(fingerprint(base)!==prior.base)throw Error('撤销基线已变化')
        renameSync(this.journal(roomId),join(target,'journal-'+prior.mutationId+'.json'))
        if(sourceState)renameSync(this.sourceJournal(roomId),join(target,'source-writeback-'+prior.mutationId+'.json'))
        rmSync(join(target,'.candidate'),{recursive:true,force:true})
      }
      if(!/^[a-f0-9]{64}$/.test(digest)||!edits.length||edits.length>8||new Set(edits.map(e=>e.file)).size!==edits.length||images.length!==edits.length)throw Error('方案摘要或文件清单异常')
      const baseId=fingerprint(base)
      if(this.usage().bytes+[...base.values()].reduce((sum,b)=>sum+b.byteLength,0)*2>1024*1024*1024)throw Error('讨论室副本空间不足，已暂停新变更')
      if(!existsSync(target)){
        mkdirSync(target,{recursive:true,mode:0o700})
        for(const [name,bytes] of base){const path=pathIn(target,name);mkdirSync(dirname(path),{recursive:true,mode:0o700});writeFileSync(path,bytes,{flag:'wx',mode:0o600})}
        git(target,'init','-q');git(target,'add','--',...base.keys());git(target,'commit','-qm','room baseline')
        let sourceHead:null|string=null
        if(origin)try{sourceHead=git(realpathSync(origin),'rev-parse','HEAD')}catch{}
        durable(join(target,'baseline.json'),JSON.stringify({id:baseId,head:git(target,'rev-parse','HEAD'),source:origin?realpathSync(origin):null,sourceHead,items:[...base].map(([name,bytes])=>[name,sha(bytes)])}))
      }
      repoGuard(target)
      const info=JSON.parse(readFileSync(join(target,'baseline.json'),'utf8'))
      if(info.id!==baseId||info.head!==git(target,'rev-parse','HEAD'))throw Error('副本基线已改变')
      if(!Array.isArray(info.items)||info.items.length!==base.size||info.items.some(([name,hash]:[string,string])=>!base.has(name)||hash!==sha(base.get(name)!)))throw Error('副本清单已改变')
      const entries:Entry[]=[]
      for(const edit of edits){
        if(!safe(edit.file)||!edit.parts.length)throw Error('变更路径异常')
        const original=base.get(edit.file)
        if(edit.created!==!original)throw Error('新建状态与基线不符')
        let text=original?Buffer.from(original).toString('utf8'):''
        if(Buffer.from(text).compare(Buffer.from(original??[]))!==0)throw Error('文件编码不受支持')
        for(const part of edit.parts){
          if(edit.created){if(part.before||edit.parts.length!==1)throw Error('新建内容异常');text=part.after;continue}
          if(!part.before)throw Error('空范围不可替换')
          const first=text.indexOf(part.before)
          if(first<0||text.indexOf(part.before,first+1)>=0)throw Error('替换原文不唯一')
          text=text.slice(0,first)+part.after+text.slice(first+part.before.length)
        }
        const entry={file:edit.file,before:original?sha(original):null,after:sha(text)}
        if(!images.some(i=>i.fileId===sha(edit.file)&&i.before===entry.before&&i.after===entry.after))throw Error('候选内容与冻结摘要不一致')
        entries.push(entry)
        const candidateRoot=join(target,'.candidate');mkdirSync(candidateRoot,{recursive:true,mode:0o700})
        const candidate=pathIn(candidateRoot,edit.file)
        mkdirSync(dirname(candidate),{recursive:true,mode:0o700});writeFileSync(candidate,text,{flag:'wx',mode:0o600})
      }
      const j:Journal={version:1,roomId,mutationId:randomUUID(),digest,base:baseId,phase:'prepared',entries,createdAt:Date.now()}
      await this.phase(j)
      return {roomId,base:baseId,digest,files:entries.map(e=>e.file),head:info.head}
    })
  }
  grant(roomId:string,digest:string){const j=this.read(roomId);if(!j||j.phase!=='prepared'||j.digest!==digest)throw Error('方案已失效');const token=randomUUID();this.grants.set(token,{roomId,digest,kind:'apply',expires:Date.now()+60000});return token}
  async publish(roomId:string,token:string,digest:string){
    const grant=this.grants.get(token);this.grants.delete(token)
    if(!grant||grant.kind!=='apply'||grant.roomId!==roomId||grant.digest!==digest||grant.expires<Date.now())throw Error('原生授权已失效')
    const root=this.room(roomId)
    return withGitLocks(join(root,'.git'),[root,...(this.read(roomId)?.entries??[]).map(e=>join(root,e.file))],async()=>{
      repoGuard(root)
      const j=this.read(roomId);if(!j||j.phase!=='prepared'||j.digest!==digest||this.status(roomId)?.state!=='untouched')throw Error('副本或执行日志已改变')
      const info=JSON.parse(readFileSync(join(root,'baseline.json'),'utf8'))
      if(git(root,'rev-parse','HEAD')!==info.head)throw Error('Git HEAD 已变化')
      const changed=new Set(j.entries.map(e=>e.file))
      if(!Array.isArray(info.items)||info.items.some(([name,hash]:[string,string])=>
        !safe(name)||!changed.has(name)&&(!existsSync(pathIn(root,name))||sha(readFileSync(pathIn(root,name)))!==hash)))throw Error('副本其他文件已变化')
      await this.phase({...j,phase:'writing'})
      try{
        for(const e of j.entries){
          const path=pathIn(root,e.file),source=pathIn(join(root,'.candidate'),e.file)
          if((existsSync(path)?sha(readFileSync(path)):null)!==e.before||sha(readFileSync(source))!==e.after)throw Error('发布前像或候选已变化')
          mkdirSync(dirname(path),{recursive:true,mode:0o700});durable(path,readFileSync(source))
          this.fault?.('file:'+e.file)
        }
        if(this.files(root,j.entries).some(({bytes},i)=>sha(bytes!)!==j.entries[i].after))throw Error('发布后像校验失败')
        await this.phase({...j,phase:'written'})
        return {mutationId:j.mutationId,entries:j.entries}
      }catch(error){await this.phase({...j,phase:'needs-check'}).catch(()=>{});throw error}
    })
  }
  async accept(roomId:string){const j=this.read(roomId);if(!j||this.status(roomId)?.state!=='verify-build')throw Error('尚未完成原位验收');await this.phase({...j,phase:'accepted'})}
  grantReverse(roomId:string){
    const j=this.read(roomId)
    if(!j||!['accepted','written'].includes(j.phase)||!['accepted','verify-build'].includes(this.status(roomId)?.state??''))throw Error('本轮后像已变化，不能撤销')
    const token=randomUUID();this.grants.set(token,{roomId,digest:j.digest,kind:'reverse',expires:Date.now()+60000});return token
  }
  async reverse(roomId:string,token:string){
    const grant=this.grants.get(token);this.grants.delete(token)
    const root=this.room(roomId),j=this.read(roomId)
    if(!grant||grant.kind!=='reverse'||grant.roomId!==roomId||grant.digest!==j?.digest||grant.expires<Date.now())throw Error('撤销授权已失效')
    return withGitLocks(join(root,'.git'),[root,...j.entries.map(e=>join(root,e.file))],async()=>{
      repoGuard(root)
      if(!['accepted','verify-build'].includes(this.status(roomId)?.state??''))throw Error('本轮后像已变化，不能撤销')
      await this.phase({...j,phase:'reverting'})
      try{
        for(const e of j.entries){
          const path=pathIn(root,e.file)
          if(sha(readFileSync(path))!==e.after)throw Error('撤销前像已变化')
          if(e.before===null){unlinkSync(path);const fd=openSync(dirname(path),'r');try{fsyncSync(fd)}finally{closeSync(fd)}}
          else{
            const original=execFileSync('git',['show','HEAD:'+e.file],{cwd:root,timeout:15000})
            if(sha(original)!==e.before)throw Error('基线文件已变化')
            durable(path,original)
          }
        }
        await this.phase({...j,phase:'reverted'})
        return {mutationId:j.mutationId,state:'reverted'}
      }catch(error){await this.phase({...j,phase:'needs-check'}).catch(()=>{});throw error}
    })
  }
  output(roomId:string,base:Files){
    const j=this.read(roomId)
    if(!j||j.base!==fingerprint(base)||!['verify-build','accepted'].includes(this.status(roomId)?.state??''))throw Error('副本状态未核对')
    const files=new Map(base)
    for(const e of j.entries)files.set(e.file,readFileSync(pathIn(this.room(roomId),e.file)))
    return files
  }
  patch(roomId:string){
    const j=this.read(roomId)
    if(!j||!['verify-build','accepted'].includes(this.status(roomId)?.state??''))throw Error('副本状态未核对')
    const root=this.room(roomId)
    repoGuard(root)
    const created=j.entries.filter(e=>e.before===null).map(e=>e.file)
    if(created.length)git(root,'add','-N','--',...created)
    return git(root,'diff','--no-ext-diff','--binary','HEAD','--',...j.entries.map(e=>e.file))
  }
}
