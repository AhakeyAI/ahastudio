import { proposalHost } from './plans.mjs'
import { protectedVersions } from './protected-versions.mjs'
import { publishC2Version,revertC2Version } from './c2-version-publication.mjs'
import { checkWeb } from './plan-check.mjs'
import { freezeChange, candidateDigest } from '../dist-electron/product-room/changes.js'
import { appPaths } from '../dist-electron/app-paths.js'
import { readMaterials } from './materials.mjs'
import { Team } from './team.mjs'
import { Catalog, inspectProject } from './catalog.mjs'
import { openRoomSettings } from './settings.mjs'
import { fileSelection,fileEvidence } from './file-content.mjs'
import { roomHost } from './room-host.mjs'
import { ArtifactVersionManager,custom,captureProject,scanProject,demoCopy,fingerprint } from './versions.mjs'
import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ProductRoomService } from '../dist-electron/product-room/service.js'
import { registerRoomIpc } from '../dist-electron/product-room/ipc.js'
import { mountWorkbench } from '../dist-electron/workbench-frame.js'
import { floatingViews } from './floats.mjs'
import { Surfaces } from './surfaces.mjs'
import { profile } from './profile.mjs'
import { RoomAgent,readLegacy } from './agent.mjs'
import { speak,silence } from './speech.mjs'
import { History,selectBuild } from './history.mjs'
import { plan } from './context.mjs'

// All session state belongs to this mount. Real and test boots have separate entry points.
export async function mountRoom({launchPilot,verify,openAudio}={}){
profile('embedded')
const check=!!verify
const dir=import.meta.dirname
let win, surfaces, floats, rect, team, speaking, quitting=false, draining
const exitSignal=new AbortController()
let catalog,projectMemory,codexStatus,voiceHost,settingsOpen=false
let active='web', history, agent, revision=0,replyTo=null,importing=false
let emptyPoll,promoting=false
let refreshing=false
const promotionFailures=new Map(),refreshFailures=new Map()
let promotionEpoch=0
let lastBindingAvailable=true
const panel=()=>surfaces.active[active]
const current=()=>panel().state
const room=()=>history.current(active)
const product=()=>catalog.product(active)
const codeEnabled=()=>history.settings.sources?.[active]??product().source??true
const service=new ProductRoomService(()=>({
  roomId:active,conversationId:room().id,viewKey:panel().key,documentId:current().documentId,focusRef:liveFocus().token
}),event=>{if(process.env.ROOM_TRACE==='1')console.info(JSON.stringify(event))})
const scene=()=>({roomId:room().id,version:panel().key,token:liveFocus().token,
  ready:!!current().ready&&!importing&&current().mode==='operate',
  key:JSON.stringify([service.capture().generation,active,room().id,panel().id,panel().key,current().documentId,liveFocus().token,replyTo?.id,codeEnabled()])})
const liveFocus=()=>current().focus || {token:'unselected',items:[],label:'未选区 · 文字讨论',buildId:panel().id}
let policy=0
const proposals=proposalHost({
  catalog:()=>catalog,folder:()=>agent.folder,launch:launchPilot,
  current:()=>({topic:room(),product:product(),surface:panel(),focus:current().focus,
    enabled:codeEnabled(),busy:quitting||settingsOpen||product().empty||!scene().ready||team.active(room()).length>0,
    generation:service.capture().generation,policy,reply:replyTo?.id,scene:scene().key}),
  stamp:()=>JSON.stringify([scene().key,revision,policy,product().ws,product().main,product().members,room().session.threadId,
    room().turns.length,room().turns.at(-1)?.jobs?.map(j=>[j.id,j.revision,j.status])]),
  async validate(focus){
    if(!await command({op:'validate',token:focus.token}))throw Error('选区已变化，请重新选取')
  },
  async save(topic){
    if(room()!==topic)throw Error('讨论话题已切换')
    history.save(topic)
    await catalog.flush()
    changed()
  }
})
function changed() { revision++;render() }
// A public answer can finish much later than the question which started it.
function latestReply(r){
  let last
  for(const t of r.turns){
    if(t.action)continue
    for(const j of t.jobs||[t]){
      if(!j.answer||j.stale)continue
      const time=j.completedAt||j.updated||t.time
      if(!last||last.time<=time)last={time,id:j.id,name:j.name||'林夏',role:j.role||'主 Agent',text:j.answer.slice(0,300)}
    }
  }
  return last
}
function render() {
  if (!win || win.isDestroyed() || quitting) return
  const r=room()
  if(!team.active(r).length && !importing) selectBuild(r,panel().id)
  win.webContents.send('room:state',{
    ...current(),settingsOpen,latestReply:latestReply(r),active,projects:catalog.products(),product:product().title,emptyProject:!!product().empty,
    scene:scene().key,asr:voiceHost?.status(),binding:product().ws,bindingUnavailable:!catalog.bindingAvailable(product().project),
    draft:r.draft,workspace:panel().path,origin:product().folder||catalog.db.projects.find(g=>g.id===product().project)?.workspace,revision,replyTo,roomId:r.id,
    approval:r.approval||'auto',voice:history.settings.voice,keepDays:history.settings.keepDays,warning:history.warnings[0],
    versions:surfaces.rows[active].map(({key,label})=>({key,label})),
    version:panel().key,isolated:panel().isolated,codeEnabled:codeEnabled(),
    evidence:current().focus?.fileRange?[fileEvidence(panel().files,current().focus.fileRange)]:current().focus?panel().index.localEvidence(current().focus.items):[],
    live:team.active(r).map(({job})=>job),members:team.members(product(),r),speaker:narrator,busy:team.active(r).length>0,importing,speaking:!!speaking,usage:r.session.tokens,
    count:r.turns.length,generation:r.session.generation
  })
}
function error(e) {
  if(!check)console.error(e)
  current().error=String(e.message||e).slice(0,450)
  render()
}
let playId=0, playback=Promise.resolve(), narrator=null
function mute(){
  playId++
  silence()
  speaking=narrator=null
  playback=Promise.resolve()
}
function stop(){
  proposals.cancel()
  service.invalidate()
  voiceHost?.abort()
  mute()
}
async function play(text,who=product().members.main){
  const token=Symbol()
  speaking=token
  narrator=who.id
  render()
  try { await speak(text) }
  catch(e) { if(token===speaking)error(e) }
  finally { if(token===speaking){speaking=narrator=null;render()} }
}
function present({r,d,job,member}){
  const queue=playId
  const valid=()=>queue===playId&&!quitting&&!importing&&room()===r&&service.valid(d.lease)&&!voiceHost.stream.live
  if(!valid())return
  playback=playback.then(async()=>{
    if(!valid())return
    if(d.focus.items.length){
      job.painted=!!await command({op:'highlight',token:d.focus.token,value:{agent:true,id:job.targetId,name:member.name}})
      if(!job.painted||!valid())return
    }
    current().answer=job.answer
    current().targetId=job.targetId
    current().lastMember=member.id
    if(history.settings.voice)await play(job.say,member)
  }).catch(e=>{if(valid())error(e)})
  return playback
}
function update(surface,data) {
  if(quitting || data.confirmed) return
  const state=surface.state
  if(!state) return
  if(data.ready && !state.ready) console.log(data.kind==='desktop'?'Electron 工作台已就绪':'Web 产物已就绪')
  if(!data.ready || data.mode!=='operate' || data.focus?.token!==state.focus?.token) {
    if(surface===panel()){
      if(voiceHost?.stream.live?.ending){service.invalidate();mute()}
      else stop()
    }
    state.answer=null
    state.targetId=null
  }
  Object.assign(state,data,{error:null})
  if(surface===panel()) render()
}
function layout() {
  if(rect && !win.isDestroyed()){surfaces.layout(active,rect);floats?.layout(rect)}
}
function highlightRange(agent=false) {
  const f=current().focus
  if(!f?.fileRange)return false
  win.webContents.send('room:range',{token:f.token,agent})
  return true
}
async function command(msg) {
  if(msg.op==='highlight'&&current().focus?.fileRange)
    return msg.token===current().focus.token&&highlightRange(!!msg.value?.agent)
  return panel().command(msg)
}
async function selectRange(value){
  const surface=panel()
  const live=()=>surface===panel()&&surfaces.fileMode&&value.scene===scene().key&&scene().ready&&codeEnabled()&&!settingsOpen
  if(!codeEnabled())throw Error('请先在讨论设置中开启自动关联源码')
  if(!live())throw Error('文件或版本已变化，请重新圈选')
  const target=fileSelection(surface,value)
  const r=value.rect
  if(!rect||![r?.x,r?.y,r?.width,r?.height].every(Number.isInteger)||r.width<1||r.height<1||
    r.x<rect.x-1||r.y<rect.y-1||r.x+r.width>rect.x+rect.width+1||r.y+r.height>rect.y+rect.height+1)
    throw Error('选区已移出文件视图，请重新选择')
  // The thumbnail is local only. Model input is reconstructed from the snapshot.
  const shot=await win.webContents.capturePage(r)
  if(!live())throw Error('文件或版本已变化，请重新圈选')
  if(!shot.isEmpty()){
    const size=shot.getSize()
    const ratio=Math.min(1,800/size.width,600/size.height)
    const thumb=ratio<1?shot.resize({width:Math.max(1,Math.round(size.width*ratio))}):shot
    target.image='data:image/png;base64,'+thumb.toPNG().toString('base64')
  }
  if(!await command({op:'file-focus',value:target}))throw Error('未能定位选择的行')
  return {ok:true}
}
async function showSettings(){
  if(settingsOpen||importing||current().mode!=='operate')return
  stop()
  settingsOpen=true
  render()
  const restore=()=>{settingsOpen=false;render();layout()}
  try {
    const wc=await openRoomSettings(win)
    if(!wc||wc.isDestroyed())restore()
    else wc.once('destroyed',restore)
  }catch(e){restore();throw e}
}
function submission(value) {
  if(!value || (value.scene&&value.scene!==scene().key) || (value.source==='voice'&&!value.question?.trim()) || value.version!==panel().key || value.roomId!==room().id || value.token!==liveFocus().token ||
    current().mode!=='operate' || !current().ready || importing) return null
  if(current().focus?.fileRange&&!codeEnabled())throw Error('请先在讨论设置中开启自动关联源码')
  const materials=readMaterials(value.materials)
  const question=String(value.question||'').trim().slice(0,1200) || (materials.length?'请结合本轮附件分析并简要说明。':'这里是什么？请指出并简短解释。')
  return {id:value.id,roomId:room().id,viewKey:panel().key,documentId:current().documentId,materials,focus:liveFocus(),replyTo:replyTo?.id,question,withCode:codeEnabled()}
}
async function ask(value,validated=false) {
  const lease=service.capture(value.id)
  const data=submission(value)
  if(!data) return
  const r=room(), state=current(), focus=data.focus
  function saveVoiceDraft(){
    if(value.source!=='voice')return
    r.draft={id:value.id,text:data.question}
    history.save(r)
  }
  if(r.approval==='confirm'&&!(value.taskId&&value.question==='停止')){
    let names
    try{names=team.resolve(product(),r,data,value).map(p=>p.member.name)}
    catch(e){saveVoiceDraft();error(e);return}
    const detail=[data.question,focus.items.length?'选区 · '+focus.label:'',
      data.materials.length?'附件 · '+data.materials.map(m=>m.name).join('、'):'',
      data.withCode?'可按需读取已授权的关联源码':'不提供新源码',
      value.review?'额外邀请一名只读助手核对选区':''].filter(Boolean).join('\n')
    const answer=await dialog.showMessageBox(win,{type:'question',message:'发送给 '+names.join('、')+'？',
      detail,buttons:['取消','确认发送'],defaultId:1,cancelId:0})
    if(!answer.response){
      saveVoiceDraft()
      render()
      return
    }
    if(room()!==r||state!==current()||!submission(value))return
    validated=false
  }
  if(!validated && !(value.taskId&&value.question==='停止') && focus.items.length && !await command({op:'validate',token:focus.token})) {
    if(state===current()) error('选区已变化，请重新选取')
    return
  }
  if(!service.valid(lease)||r!==room() || !submission(value)) return
  Object.assign(data,{manager:panel().manager,viewKey:panel().key,documentId:state.documentId,lease})
  const count=r.turns.length
  let result
  try {
    result=team.submit(product(),r,data,value)
  }catch(e){
    saveVoiceDraft()
    error(e)
    return
  }
  // The synchronous dispatch registered jobs before returning. Do not hold the
  // room queue across a model turn: stop, steer and switch must stay responsive.
  void Promise.resolve(result).catch(e=>{if(!quitting&&service.valid(lease))error(e)})
  if(r.turns.length===count)return
  if(speaking)mute()
  replyTo=null
  state.error=null
  state.answer=null
  state.lastSubmitted=data.id
  changed()
}
async function review(p,r,job,d,signal){
  await catalog.review(p,job,async()=>{
    const reviewer=new RoomAgent(agent.folder,launchPilot)
    const thread={id:randomUUID(),kind:r.kind,turns:[],session:{generation:1,delivered:[],volume:0,recover:true},evidence:{}}
    const work={id:randomUUID(),question:'独立核对当前选区，列出可验证事实与不确定处。用户问题：'+job.question,withCode:job.withCode}
    try{
      const answer=await reviewer.run(thread,work,d.focus,signal,()=>{},d.manager)
      Object.assign(r.evidence,thread.evidence)
      return answer
    }finally{await reviewer.close()}
  })
}
async function submitVoice(a,question) {
  const r=history.rooms.get(a.scene.roomId)
  if(!r)return
  if(voiceHost.stream.live===a && a.scene.key===scene().key&&question.length<=1200&&scene().ready){
    const combined=[a.scene.prefix,question].filter(Boolean).join('\n')
    if(combined.length>1200){
      r.draft={id:a.id,text:question}
      history.save(r)
      render()
      return
    }
    const value={...a.scene,id:a.id,source:'voice',question:combined,scene:a.scene.key}
    if(!current().focus||await command({op:'validate',token:a.scene.token})){
      if(voiceHost.stream.live===a && submission(value)){
        const lease=service.capture(value.id)
        await service.run(lease,()=>ask(value,true)).catch(e=>{if(service.valid(lease))error(e)})
        return
      }
    }
  }
  if(voiceHost.stream.live===a){
    r.draft={id:a.id,text:question}
    history.save(r)
    render()
  }
}
async function activate(id) {
  promotionEpoch++
  const p=catalog.product(id)
  if(importing) throw Error('正在切换，请稍后')
  if(active===id)return
  importing=true
  stop()
  render()
  try{
    if(current().ready)await command({op:'mode',value:'operate'})
    if(p.empty&&!surfaces.active[id])surfaces.empty(id)
    else if((custom(id)||demoCopy(id))&&!surfaces.active[id]){
      surfaces.latest[id]=p.latest
      surfaces.refresh(id)
      await surfaces.prepare(id,surfaces.rows[id][0],true)
    }
    const destination=surfaces.active[id]
    if(rect)destination.panel.setBounds(rect)
    if(!destination.state.ready)await surfaces.load(destination)
    const key=p.lastKey||surfaces.latest[id]
    if(key && destination.key!==key && surfaces.rows[id].some(row=>row.key===key)) {
      await surfaces.switch(id,key,undefined,false)
    }
    surfaces.active[id].restored=true
    history.ensure(id)
    active=id
    replyTo=null
    p.failed=!catalog.bindingAvailable(p.project)
    catalog.db.active=id
    catalog.save()
    layout()
    revision++
  } catch(e) {
    if((custom(id)||demoCopy(id))&&active!==id){
      p.failed=true
      const failed=surfaces.active[id]
      if(failed&&!failed.state.ready) {surfaces.drop(failed);delete surfaces.active[id]}
      catalog.save()
      layout()
    }
    throw e
  } finally {importing=false;render()}
}
async function promoteFirstArtifact(){
  if(quitting||importing||!catalog||!surfaces)return
  const available=catalog.bindingAvailable(catalog.product(active).project)
  if(available!==lastBindingAvailable){lastBindingAvailable=available;render()}
  if(!catalog.product(active).empty){void refreshActiveArtifact();return}
  if(promoting)return
  const id=active,product=catalog.product(id)
  const epoch=promotionEpoch
  const eligible=()=>!quitting&&!exitSignal.signal.aborted&&!importing&&active===id&&
    promotionEpoch===epoch&&catalog.product(id).empty
  if(!available)return
  promoting=true
  let attemptedHash
  try{
    const info=inspectProject(product.folder,{userData:catalog.userData})
    attemptedHash=info.hash
    if(promotionFailures.get(id)===attemptedHash)return
    if(!eligible())return
    if(!info.candidates.length)return
    const original=scanProject(info.folder).files
    if(!eligible())return
    if(fingerprint(original)!==info.hash)throw Error('目录在检查期间发生变化，请稍后重试')
    for(const candidate of info.candidates){
      const files=new Map(original)
      if(candidate!=='index.html')files.set('index.html',files.get(candidate))
      let versionId
      try{
        await checkWeb(files,'other',AbortSignal.any([AbortSignal.timeout(45000),exitSignal.signal]))
        if(!eligible())return
        versionId=await surfaces.preloadVersion(id,files)
        if(quitting||exitSignal.signal.aborted){surfaces.releasePrepared(id,versionId);return}
        await service.runPinned(id,async()=>{
          if(quitting||exitSignal.signal.aborted||!catalog.product(id).empty)throw Error('空项目状态已变化')
          catalog.completeEmpty(id,info.folder,info.hash,versionId,candidate)
          surfaces.latest[id]=versionId
          surfaces.refresh(id)
          catalog.save()
          await catalog.flush()
        })
        if(!quitting&&active===id&&!importing&&promotionEpoch===epoch){
          stop()
          if(surfaces.active[id]?.empty)delete surfaces.active[id]
          surfaces.showPrepared(id,versionId)
          revision++
          render()
          layout()
        }else{
          if(surfaces.active[id]?.empty)delete surfaces.active[id]
          surfaces.releasePrepared(id,versionId)
        }
        return
      }catch(e){
        if(versionId)surfaces.releasePrepared(id,versionId)
        if(promotionFailures.get(id)!==attemptedHash)error(e)
        promotionFailures.set(id,attemptedHash)
        if(process.env.ROOM_TRACE==='1')console.warn('空项目候选尚未就绪',candidate,e)
      }
    }
  }catch(e){if(process.env.ROOM_TRACE==='1')console.warn('空项目扫描失败',e);if(promotionFailures.get(id)!==attemptedHash)error(e);promotionFailures.set(id,attemptedHash)}
  finally{promoting=false}
}
async function refreshActiveArtifact(){
  if(refreshing||quitting||importing)return
  const id=active,product=catalog.product(id)
  if(!custom(id)||product.empty||!product.folder||!catalog.bindingAvailable(product.project))return
  const entry=product.entry??'index.html',group=catalog.db.projects.find(g=>g.id===product.project)
  if(!group)return
  refreshing=true
  let attemptedHash
  let versionId
  try{
    const info=inspectProject(product.folder,{userData:catalog.userData})
    attemptedHash=info.hash
    if(refreshFailures.get(id)===attemptedHash)return
    if(info.hash===group.bindingHash)return
    if(!info.candidates.includes(entry))throw Error('当前可视化入口已不存在：'+entry)
    const original=scanProject(info.folder).files
    if(fingerprint(original)!==info.hash)throw Error('目录在检查期间发生变化，请稍后重试')
    const files=new Map(original)
    if(entry!=='index.html')files.set('index.html',files.get(entry))
    await checkWeb(files,'other',AbortSignal.any([AbortSignal.timeout(45000),exitSignal.signal]))
    if(quitting||!catalog.bindingAvailable(product.project))return
    versionId=await surfaces.preloadVersion(id,files)
    if(quitting||!catalog.bindingAvailable(product.project)||inspectProject(info.folder,{userData:catalog.userData}).hash!==info.hash){
      surfaces.releasePrepared(id,versionId);return
    }
    const prior=product.latest
    await service.runPinned(id,async()=>{
      if(quitting||!catalog.bindingAvailable(product.project))throw Error('工作区已失效，停止刷新')
      product.latest=versionId
      product.lastKey=versionId
      group.bindingHash=info.hash
      surfaces.latest[id]=versionId
      surfaces.refresh(id)
      catalog.save()
      await catalog.flush()
    })
    if(!quitting&&active===id&&!importing&&surfaces.active[id]?.id===prior){
      stop()
      surfaces.showPrepared(id,versionId)
      changed()
      layout()
    }else surfaces.releasePrepared(id,versionId)
  }catch(e){
    if(versionId)surfaces.releasePrepared(id,versionId)
    if(refreshFailures.get(id)!==attemptedHash)error(e)
    refreshFailures.set(id,attemptedHash)
    if(process.env.ROOM_TRACE==='1')console.warn('工作区自动刷新待核对',e)
  }finally{refreshing=false}
}
async function input(op,value) {
  if(op==='bounds') {
    if(!['x','y','width','height'].every(k=>Number.isInteger(value[k]) && value[k]>=0 && value[k]<16000)) return
    if(value.width===0||value.height===0)return
    rect={x:value.x,y:value.y,width:value.width,height:value.height}
    surfaces.fileMode=value.file===true
    return layout()
  }
  if(op==='settings')return showSettings()
  if(settingsOpen)return
  if(op==='focus-file'&&surfaces.fileMode)return win.webContents.focus()
  const state=current()
  state.error=null
  const r=room()
  if(op==='acknowledge')return team.acknowledge(product(),value)
  if(op==='approval'&&value?.roomId===r.id&&['auto','confirm'].includes(value.mode)){
    r.approval=value.mode
    history.save(r)
    return render()
  }
  if(op==='ask') return ask(value)
  if(op==='tab') return activate(value)
  if(op==='dismiss-draft' && r.draft?.id===value){
    delete r.draft
    history.save(r)
  } else if(op==='version' && !team.active(r).length && !importing) {
    importing=true
    stop()
    render()
    try {
      if(state.ready) await command({op:'mode',value:'operate'})
      let files
      if(value==='latest'&&custom(active)){
        catalog.requireBinding(product().project)
        const info=scanProject(product().folder)
        const entry=product().entry??'index.html'
        if(!info.files.has(entry))throw Error('当前可视化入口已失效，请核对 '+entry)
        const sourceHash=fingerprint(info.files)
        if(entry!=='index.html')info.files.set('index.html',info.files.get(entry))
        const result=await dialog.showMessageBox(win,{type:'question',message:'从原目录创建新的只读快照？',detail:product().folder+' · '+info.files.size+' 个文件。新源码沿用本产物的分享设置。',buttons:['取消','加载更新'],cancelId:0})
        if(!result.response)return
        files=info.files
        const group=catalog.db.projects.find(g=>g.id===product().project)
        if(group)group.bindingHash=sourceHash
      }
      await surfaces.switch(active,value,files)
      if((custom(active)||demoCopy(active))&&value==='latest') product().latest=surfaces.latest[active]
      product().lastKey=panel().key
      panel().restored=true
      catalog.save()
      if(current()!==state) {replyTo=null;revision++}
    } finally { importing=false;render() }
  } else if(op==='mode' && !importing) {
    stop()
    await command({op,value})
  } else if(op==='locate' && state.focus) {
    await command({op:'highlight',token:state.focus.token,value:{id:'selection',agent:false}})
  } else if(op==='voice') {
    history.settings.voice=!!value
    history.prefs()
    if(!value) mute()
  } else if(op==='audio') {
    const t=r.turns.find(t=>t.id===value)
    const j=r.turns.flatMap(t=>t.jobs||[]).find(j=>j.id===value&&j.answer)
    if(speaking)mute()
    else if(j)void play(j.say,product().members[j.handle])
    else if(t?.say)void play(t.say)
  } else if(op==='cancel'){
    const run=team.active(r).find(x=>x.member.handle==='main')
    if(run)return ask({...scene(),id:randomUUID(),question:'停止',to:run.member.id,taskId:run.job.taskId,jobId:run.job.id})
  }
  else if(op==='init') render()
  else if(!team.active(r).length && !importing) {
    if(['new','switch','delete','import'].includes(op)) {
      if(op==='delete' && value!==r.id) return
      importing=true
      stop()
      render()
      try {
        if(!agent.running)await agent.close()
        if(op==='new') history.create(active)
        if(op==='switch') history.select(active,value)
        if(op==='delete') history.remove(active,value)
        if(op==='import') history.importVisualThread(active,await readLegacy(agent.folder,value))
        replyTo=null
        for(const s of surfaces.pool.values()) if(s.kind===active) await s.command({op:'clear'})
        revision++
      } finally { importing=false;render() }
    } else if(op==='sources' && typeof value==='boolean') {
      proposals.cancel()
      policy++
      history.settings.sources??={}
      if(!value)for(const s of surfaces.pool.values())if(s.kind===active&&s.state.focus?.fileRange)await s.command({op:'clear'})
      history.settings.sources[active]=value
      history.prefs()
    } else if(op==='keep' && [0,7,30,90].includes(value)) {
      history.settings.keepDays=value
      history.prefs()
      history.prune()
      revision++
    } else if(op==='unquote') replyTo=null
    else if(op==='clear') { replyTo=null; await command({op:'clear'}) }
    else {
      const t=r.turns.find(t=>t.id===value)
      if(!t) return
      if(op==='pin' && t.status==='complete') {
        t.pin=!t.pin
        history.save(r)
        revision++
      }
      if(op==='recall'||op==='quote') {
        const saved=r.focuses[t.focusRef]
        if(saved?.fileRange){
          if(!codeEnabled())throw Error('请先在讨论设置中开启自动关联源码')
          if(saved.buildId!==panel().id)throw Error('请先切换至消息所用的产物版本')
          const selection=fileSelection(panel(),{...saved.fileRange,active,version:panel().key})
          selection.image=history.image(saved)
          if(saved.token!==state.focus?.token)await command({op:'file-focus',value:selection})
          if(op==='quote')replyTo={id:t.id,question:t.question}
          render()
          highlightRange()
          return
        }
        if(op==='quote') replyTo={id:t.id,question:t.question}
        if(saved?.items.length && saved.token!==state.focus?.token) {
          await command({op:'recall',value:saved})
        } else if(saved?.items.length) {
          await command({op:'highlight',token:saved.token,value:{id:'selection',agent:false}})
        } else if(op==='quote') {
          await command({op:'clear'})
          state.note='已引用历史消息，可重新选取界面'
        }
      }
    }
  }
  render()
}
mountWorkbench(preload=>{
  const prefs={sandbox:true,contextIsolation:true,nodeIntegration:false}
  win=new BrowserWindow({title:'AhaStudio · 产品讨论室',width:1340,height:850,minWidth:1024,minHeight:670,
    ...(process.platform==='darwin'?{titleBarStyle:'hiddenInset',trafficLightPosition:{x:17,y:18}}:{}),
    backgroundColor:'#f8f8f8',webPreferences:{...prefs,partition:'room-host',preload:join(dir,'bridge.cjs')}})
  surfaces=new Surfaces(win,preload,update)
  if(catalog.product('web').latest){
    surfaces.latest.web=catalog.product('web').latest
    surfaces.refresh('web')
  }
  team=new Team({catalog,history,agent,launch:launchPilot,changed,review,present})
  const desktop=surfaces.create('desktop',surfaces.rows.desktop.find(row=>row.key===process.env.ROOM_DESKTOP),true).panel
  const host=win.webContents
  if(check)host.on('console-message',details=>{if(['error','warning'].includes(details.level))console.error('Shell',details.message,details.sourceId,details.lineNumber)})
  host.setWindowOpenHandler(()=>({action:'deny'}))
  host.on('will-navigate',e=>e.preventDefault())

  host.on('before-input-event',(_e,key)=>{
    if(key.type==='keyDown' && key.key==='Escape'&&current().mode!=='operate') void input('mode','operate').catch(error)
  })
  const trustedUrl=pathToFileURL(join(dir,'index.html')).href
  const trusted=e=>!win.isDestroyed()&&e.sender===host&&e.senderFrame===host.mainFrame&&e.senderFrame?.url===trustedUrl
  floats=floatingViews(win,trusted)
  voiceHost=roomHost({win,projectMemory,codexStatus,history,catalog,surfaces,scene,mute,submit:submitVoice,activate,render,check,selectRange,openAudio,exitSignal:exitSignal.signal})
  function read(op,value){
    if(op==='page'){
      if(room().id!==value.id)return null
      return history.page(room(),value.query,value.before??Infinity)
    }
    try{
      const d=submission(value)
      if(!d) return null
      return team.preview(product(),room(),d,value).map(({member,question,thread})=>({
        name:member.name,question,...plan(thread,d.focus,question,d.replyTo,d.withCode,panel().manager).preview()
      }))
    }catch(e){error(e);return null}
  }
  const unregister=registerRoomIpc({
    trusted,service,scope:()=>scene().key,command:input,host:(op,value,runShort)=>op.startsWith('plan-')?proposals.handle(op,value):voiceHost.handle(op,value,runShort),read,error,
    c2:{root:join(history.folder,'c2'),archive:surfaces.archive,protectedVersions:()=>protectedVersions(catalog,surfaces,history),context:digest=>{
      if(!scene().ready||!codeEnabled()||settingsOpen||quitting||team.active(room()).length||active==='desktop')throw Error('当前房间不能执行方案')
      if(product().empty)throw Error('尚无有效可视化产物，不能执行方案')
      catalog.requireBinding(product().project)
      const item=(room().proposals??[]).find(x=>x.review.digest===digest)
      if(!item||item.review.build!==panel().id||item.review.confirmed===undefined)throw Error('已确认方案不属于当前版本')
      const {candidate,proof}=JSON.parse(item.snapshot)
      if(candidateDigest(candidate)!==item.review.hash||freezeChange(candidate,proof,candidate.scope).digest!==digest||
        proof.baseBuildId!==panel().id)throw Error('冻结方案或预检摘要不一致')
      return {roomId:active,base:panel().files,digest,edits:item.review.changes,images:candidate.images,
        summary:item.review.goal,risks:item.review.risks,origin:product().folder??null}
    },check:files=>checkWeb(files,'other',AbortSignal.any([AbortSignal.timeout(45000),exitSignal.signal])),preloadVersion:(id,files)=>surfaces.preloadVersion(id,files),async published(id,expectedViewId,files,foreground){
      return publishC2Version({surfaces,catalog,changed,foreground:()=>foreground&&active===id},id,expectedViewId,files)
    },roomId:()=>active,viewId:()=>panel().id,ready:buildId=>scene().ready&&active!=='desktop'&&panel().id===buildId&&panel().id===surfaces.latest[active],
    base:(roomId,baseId)=>surfaces.archive.open(roomId,baseId).files,
    origin:roomId=>catalog.product(roomId).folder??null,
    async record(journal){
      catalog.documents.put('c2-execution:'+journal.roomId,journal)
      await catalog.flush()
    },
    async recordSource(journal){
      catalog.documents.put('c2-source-writeback:'+journal.roomId,journal)
      if(journal.phase==='written')try{
        const entry=catalog.product(journal.roomId)
        const group=catalog.db.projects.find(g=>g.id===entry.project)
        if(group&&entry.folder&&catalog.bindingAvailable(entry.project))group.bindingHash=inspectProject(entry.folder,{userData:catalog.userData}).hash
      }catch{}
      await catalog.flush()
    },
    async reverted(id,expectedViewId,baseId,foreground){
      return revertC2Version({surfaces,catalog,changed,foreground:()=>foreground&&active===id},id,expectedViewId,baseId)
    }},
    flush:()=>catalog.flush(),badFrame:id=>voiceHost.stream.cancel(id,'音频帧异常，已取消'),
    frame:(...args)=>voiceHost.stream.frame(...args)
  })
  win.once('closed',unregister)
  for(const event of ['move','resize','focus','restore','minimize']) win.on(event,layout)
  win.on('closed',()=>app.quit())
  app.once('before-quit',()=>{
    quitting=true
    stop()
  })
  process.on('SIGTERM',()=>app.quit())
  launch(desktop).catch(e=>{console.error(e);if(check)app.exit(1);else app.quit()})
  return {window:win,view:desktop}
},{
  async prepare(ports){
    projectMemory=ports.projectMemory
    codexStatus=ports.codexStatus
    const paths=appPaths(app.getPath('userData'))
    const profileRoot=join(paths.profiles,'discussion')
    const storage=join(profileRoot,'products')
    const archive=new ArtifactVersionManager(process.env.ROOM_ARCHIVE)
    catalog=await Catalog.open(storage,archive,{profileRoot,previous:join(paths.userData,'product-rooms-v2'),userData:paths.userData})
    history=new History(storage,catalog.documents)
    agent=new RoomAgent(join(paths.runtime,'room-agents'),launchPilot)
    await catalog.flush()
  },
  async drain(){
    if(draining)return draining
    quitting=true
    promotionEpoch++
    clearInterval(emptyPoll)
    exitSignal.abort()
    draining=(async()=>{
      const results=await Promise.allSettled([proposals.close(),team?.close(),agent?.close(true)])
      surfaces?.close()
      await catalog?.close()
      const failed=results.find(result=>result.status==='rejected')
      if(failed)throw failed.reason
    })()
    return draining
  }
})

async function launch(desktop) {
  const start=await surfaces.prepare('web',surfaces.rows.web[0],true)
  await floats.ready
  await win.loadFile(join(dir,'index.html'))
  console.log("讨论室已启动")
  await surfaces.load(start)
  if(!check){
    if(catalog.db.active!=='web') await activate(catalog.db.active).catch(error)
    else if(product().lastKey&&surfaces.rows.web.some(v=>v.key===product().lastKey))
      await input('version',product().lastKey).catch(error)
  }
  emptyPoll=setInterval(()=>void promoteFirstArtifact(),2500)
  emptyPoll.unref?.()
  if(verify)await verify({surfaces,floats,win,view:start.panel,current,desktop,input,ask,history,room,agent,activate,catalog,voiceHost,scene})
}
}
