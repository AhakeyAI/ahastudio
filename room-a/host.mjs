import { existsSync,copyFileSync,readdirSync,mkdirSync,writeFileSync } from 'node:fs'
import { Team } from './team.mjs'
import { Catalog } from './catalog.mjs'
import { openRoomSettings } from './settings.mjs'
import { fileSelection,fileEvidence } from './file-content.mjs'
import { roomHost } from './room-host.mjs'
import { custom,captureProject,demoCopy } from './versions.mjs'
import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, ipcMain,dialog } from 'electron'
import { join } from 'node:path'
import { mountWorkbench } from '../dist-electron/workbench-frame.js'
import { floatingViews } from './floats.mjs'
import { Surfaces } from './surfaces.mjs'
import { profile } from './profile.mjs'
import { RoomAgent,readLegacy } from './agent.mjs'
import { speak,silence } from './speech.mjs'
import { History,selectBuild } from './history.mjs'
import { plan } from './context.mjs'

profile('embedded')
const check=process.argv.includes('--check')
if(check) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream')
  process.on('uncaughtException',e=>{console.error(e);app.exit(1)})
  setTimeout(()=>{console.error('QA timeout');app.exit(1)},180000).unref()
}
const dir=import.meta.dirname
let win, surfaces, floats, rect, team, speaking, quitting=false
let catalog,voiceHost,settingsOpen=false
let active='web', history, agent, revision=0,replyTo=null,importing=false
const panel=()=>surfaces.active[active]
const current=()=>panel().state
const room=()=>history.current(active)
const product=()=>catalog.product(active)
const codeEnabled=()=>history.settings.sources?.[active]??product().source??true
const scene=()=>({roomId:room().id,version:panel().key,token:liveFocus().token,
  ready:!!current().ready&&!importing&&current().mode==='operate',
  key:JSON.stringify([active,room().id,panel().id,panel().key,current().documentId,liveFocus().token,replyTo?.id,codeEnabled()])})
const liveFocus=()=>current().focus || {token:'unselected',items:[],label:'未选区 · 文字讨论',buildId:panel().id}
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
    ...current(),settingsOpen,latestReply:latestReply(r),active,projects:catalog.products(),product:product().title,
    scene:scene().key,asr:voiceHost?.status(),binding:product().ws,
    draft:r.draft,workspace:panel().path,origin:product().folder||catalog.db.projects.find(g=>g.id===product().project)?.workspace,revision,replyTo,roomId:r.id,rooms:history.list(active),
    voice:history.settings.voice,keepDays:history.settings.keepDays,warning:history.warnings[0],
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
let epoch=0, playId=0, playback=Promise.resolve(), narrator=null
function mute(){
  playId++
  silence()
  speaking=narrator=null
  playback=Promise.resolve()
}
function stop(){
  epoch++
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
  const valid=()=>queue===playId&&!quitting&&!importing&&room()===r&&d.epoch===epoch&&panel().key===d.viewKey&&
    current().documentId===d.documentId&&liveFocus().token===d.focus.token&&!voiceHost.stream.live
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
      if(voiceHost?.stream.live?.ending){epoch++;mute()}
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
  const question=String(value.question||'').trim().slice(0,1200) || '这里是什么？请指出并简短解释。'
  return {id:value.id,roomId:room().id,focus:liveFocus(),replyTo:replyTo?.id,question,withCode:codeEnabled()}
}
async function ask(value,validated=false) {
  const data=submission(value)
  if(!data) return
  const r=room(), state=current(), focus=data.focus
  if(!validated && !(value.taskId&&value.question==='停止') && focus.items.length && !await command({op:'validate',token:focus.token})) {
    if(state===current()) error('选区已变化，请重新选取')
    return
  }
  if(r!==room() || !submission(value)) return
  Object.assign(data,{manager:panel().manager,viewKey:panel().key,documentId:state.documentId,epoch})
  const count=r.turns.length
  let result
  try {
    result=team.submit(product(),r,data,value)
  }catch(e){
    if(value.source==='voice'){
      r.draft={id:value.id,text:data.question}
      history.save(r)
    }
    error(e)
    return
  }
  if(r.turns.length===count)return
  if(speaking)mute()
  replyTo=null
  state.error=null
  state.answer=null
  state.lastSubmitted=data.id
  changed()
  return result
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
    const value={...a.scene,id:a.id,source:'voice',question,scene:a.scene.key}
    if(!current().focus||await command({op:'validate',token:a.scene.token})){
      if(voiceHost.stream.live===a && submission(value)){
        void ask(value,true).catch(error)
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
  const p=catalog.product(id)
  if(importing) throw Error('正在切换，请稍后')
  if(active===id)return
  importing=true
  stop()
  render()
  try{
    if(current().ready)await command({op:'mode',value:'operate'})
    if((custom(id)||demoCopy(id))&&!surfaces.active[id]){
      surfaces.latest[id]=p.latest
      surfaces.refresh(id)
      await surfaces.prepare(id,surfaces.rows[id][0],true)
    }
    const destination=surfaces.active[id]
    if(rect)destination.panel.setBounds(rect)
    if(!destination.state.ready)await surfaces.load(destination)
    const previousSeed=id==='desktop'&&p.lastKey===process.env.ROOM_PREVIOUS_DESKTOP
    const key=previousSeed?surfaces.latest[id]:p.lastKey||surfaces.latest[id]
    if(!destination.restored && key && surfaces.rows[id].some(row=>row.key===key)) {
      await surfaces.switch(id,key)
    }
    destination.restored=true
    history.ensure(id)
    active=id
    replyTo=null
    p.failed=false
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
        const info=captureProject(product().folder)
        const result=await dialog.showMessageBox(win,{type:'question',message:'从原目录创建新的只读快照？',detail:product().folder+' · '+info.files.size+' 个文件。新源码沿用本产物的分享设置。',buttons:['取消','加载更新'],cancelId:0})
        if(!result.response)return
        files=info.files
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
    else if(j)return play(j.say,product().members[j.handle])
    else if(t?.say)return play(t.say)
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
        if(op==='import') history.importLegacy(active,await readLegacy(agent.folder,value))
        replyTo=null
        for(const s of surfaces.pool.values()) if(s.kind===active) await s.command({op:'clear'})
        revision++
      } finally { importing=false;render() }
    } else if(op==='sources' && typeof value==='boolean') {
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
const launchPilot=check?(await import('./test-pilot.mjs')).testPilot:undefined
mountWorkbench(preload=>{
  const storage=join(app.getPath('userData'),'product-rooms-v2')
  const backup=join(storage,'before-b')
  if(existsSync(storage)&&!existsSync(join(backup,'complete'))){
    mkdirSync(backup,{recursive:true,mode:0o700})
    for(const name of readdirSync(storage)){
      if(name==='preferences.json'||/^[a-f0-9-]{36}\.json$/.test(name))copyFileSync(join(storage,name),join(backup,name))
    }
    writeFileSync(join(backup,'complete'),'B0')
  }
  history=new History(storage)
  agent=new RoomAgent(join(storage,'agents'),launchPilot)
  const prefs={sandbox:true,contextIsolation:true,nodeIntegration:false}
  win=new BrowserWindow({title:'AhaStudio · 产品讨论室',width:1340,height:850,minWidth:1024,minHeight:670,
    ...(process.platform==='darwin'?{titleBarStyle:'hiddenInset',trafficLightPosition:{x:17,y:18}}:{}),
    backgroundColor:'#f8f8f8',webPreferences:{...prefs,partition:'room-host',preload:join(dir,'bridge.cjs')}})
  surfaces=new Surfaces(win,preload,update)
  catalog=new Catalog(join(storage,'products'),surfaces.archive)
  team=new Team({catalog,history,agent,launch:launchPilot,changed,review,present})
  const desktop=surfaces.create('desktop',surfaces.rows.desktop.find(row=>row.key===process.env.ROOM_DESKTOP),true).panel
  const host=win.webContents
  if(check)host.on('console-message',details=>{if(details.level==='error')console.error('Shell',details.message,details.sourceId,details.lineNumber)})
  host.setWindowOpenHandler(()=>({action:'deny'}))
  host.on('will-navigate',e=>e.preventDefault())

  host.on('before-input-event',(_e,key)=>{
    if(key.type==='keyDown' && key.key==='Escape'&&current().mode!=='operate') void input('mode','operate').catch(error)
  })
  const trusted=e=>!win.isDestroyed()&&e.sender===win.webContents && e.senderFrame===win.webContents.mainFrame
  floats=floatingViews(win,trusted)
  voiceHost=roomHost({win,trusted,history,catalog,surfaces,scene,mute,submit:submitVoice,activate,render,check,selectRange})
  ipcMain.handle('room:preview',(e,value)=>{
    if(!trusted(e)) return null
    const d=submission(value)
    if(!d) return null
    try{
      return team.preview(product(),room(),d,value).map(({member,question,thread})=>({
        name:member.name,question,...plan(thread,d.focus,question,d.replyTo,d.withCode,panel().manager).preview()
      }))
    }catch(e){error(e);return null}
  })
  ipcMain.handle('room:page',(e,id,query,before)=>{
    if(!trusted(e)||room().id!==id) return null
    return history.page(room(),String(query||'').slice(0,120),Number.isSafeInteger(before)?before:Infinity)
  })
  ipcMain.on('room:command',(e,op,value)=>{
    if (e.sender===win.webContents && e.senderFrame===win.webContents.mainFrame) void input(op,value).catch(error)
  })
  for(const event of ['move','resize','focus','restore','minimize']) win.on(event,layout)
  win.on('close',()=>surfaces.close())
  win.on('closed',()=>app.quit())
  app.once('before-quit',()=>{
    quitting=true
    team.close()
    stop()
    void agent.close()
    catalog.store.close()
  })
  process.on('SIGTERM',()=>app.quit())
  launch(desktop).catch(e=>{console.error(e);app.exit(1)})
  return {window:win,view:desktop}
})

async function launch(desktop) {
  const start=await surfaces.prepare('web',surfaces.rows.web[0],true)
  const view=start.panel
  await floats.ready
  await win.loadFile(join(dir,'index.html'))
  console.log("讨论室已启动")
  await surfaces.load(start)
  if(!check){
    if(catalog.db.active!=='web') await activate(catalog.db.active).catch(error)
    else if(product().lastKey&&surfaces.rows.web.some(v=>v.key===product().lastKey))
      await input('version',product().lastKey).catch(error)
  }
  if (check) {
    try {
      const {verifyShell}=await import('./verify-shell.mjs')
      await verifyShell({surfaces,floats,win,current,activate,input,room})
      const {verify}=await import('./verify.mjs')
      if(!process.argv.includes('--b-only'))await verify({surfaces,floats,win,view,current,desktop,input,ask,history,room,agent})
      console.log('ROOM A2 PASS')
      const {verifyB}=await import('./verify-b.mjs')
      await verifyB({floats,win,room,catalog,input,voiceHost,scene,surfaces,current,activate})
      console.log('ROOM B PASS')
    } catch(e) { console.error(e); app.exit(1); return }
    app.quit()
  }
}
await import('../dist-electron/main.js')
