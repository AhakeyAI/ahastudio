import {dialog,systemPreferences,WebContentsView} from 'electron'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {fileContent} from './file-content.mjs'
import {readMaterials} from './materials.mjs'
import {createPanelReader} from './panel-data.mjs'
import {inspectProject} from './catalog.mjs'
import {scanProject,fingerprint} from './versions.mjs'
import {checkWeb} from './plan-check.mjs'
import {Utterance,localSession,cloudSession} from './voice.mjs'
import {readXfyunCredentials,reserveRoomMicrophone} from '../dist-electron/ipc/asr.js'
import {updateSettings} from '../dist-electron/store.js'
import {checkPilot} from './capabilities.mjs'


export function roomHost({win,projectMemory,codexStatus,history,catalog,surfaces,scene,mute,submit,activate,render,check,selectRange,openAudio,exitSignal}) {
  const host=win.webContents
  let pending,diagnosing,enabled=false,relocating=false
  let creationShield
  function clearCreationShield(expected=creationShield){
    if(!expected)return
    win.contentView.removeChildView(expected)
    expected.webContents.close()
    if(creationShield===expected)creationShield=null
  }
  const local=process.env.ROOM_LOCAL_ASR
  enabled=!!history.settings.asr && systemPreferences.getMediaAccessStatus('microphone')==='granted'
  const cloud=()=>{try{return readXfyunCredentials()}catch{return null}}
  function status(){
    const provider=history.settings.asr||(local?'local':'cloud')
    return {local:!!local,cloud:!!cloud(),provider,enabled:enabled&&(check||!!(provider==='local'?local:cloud())),
      mic:systemPreferences.getMediaAccessStatus('microphone'),codex:codexStatus()}
  }
  function notify(id,data){
    if(!host.isDestroyed())host.send('room:transcript',id,data)
  }
  const samples=[]
  const stream=new Utterance((source,partial)=>{
    if(openAudio && source!=='qa-local')return openAudio(samples)
    return source!=='cloud'?localSession(local,partial):cloudSession(cloud(),partial)
  },submit,notify,reserveRoomMicrophone)
  const permitted=(wc,permission,d)=>enabled&&wc===host&&permission==='media'&&d.isMainFrame!==false
  host.session.setPermissionRequestHandler((wc,p,cb,d)=>cb(permitted(wc,p,d)&&d.mediaTypes?.length===1&&d.mediaTypes[0]==='audio'))
  host.session.setPermissionCheckHandler((wc,p,_origin,d)=>permitted(wc,p,d)&&d.mediaType==='audio')
  const abort=(source='host-stop')=>{
    if(stream.live&&(process.env.ROOM_TEST==='1'||process.env.ROOM_TRACE==='1'))
      console.info('[room-voice-cancel]',JSON.stringify({source,active:catalog.db.active,
        focused:win.isFocused(),samples:stream.live.samples}))
    stream.cancel(undefined,'已取消录音')
  }
  win.on('blur',()=>abort('window-blur'))
  win.on('close',()=>{abort('window-close');diagnosing?.abort()})
  host.on('render-process-gone',()=>abort('render-process-gone'))
  host.on('did-start-navigation',()=>abort('navigation'))
  const readPanel=createPanelReader({catalog,history,surfaces,projectMemory})
  async function handle(op,v,runShort=task=>task()){
    try {
      if(op==='check-materials'){readMaterials(v);return {ok:true}}
      if(op==='invite'){
        const active=catalog.db.active
        if(!v||history.current(active)?.id!==v.roomId)throw Error('讨论室已切换')
        catalog.invite(active,v.name,v.role)
        render()
        return {ok:true}
      }
      if(op==='panel')return await readPanel(v)
      if(op==='creation'){
        const active=catalog.db.active, view=surfaces.active[active]
        if(!v){
          pending=null
          surfaces.creation=null
          clearCreationShield()
          surfaces.layout(active,surfaces.rect)
          return {}
        }
        const opening=surfaces.creation=randomUUID()
        clearCreationShield()
        // Keep the source display surface alive until capture completes. A
        // native sibling above it consumes input throughout the capture.
        if(view?.panel.getVisible()){
          creationShield=new WebContentsView({webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false}})
          creationShield.setBackgroundColor('#ffffff')
          creationShield.setBounds(view.panel.getBounds())
          win.contentView.addChildView(creationShield)
        }
        const shield=creationShield
        let shot,timer
        try{shot=await Promise.race([view?.command({op:'safe-preview'}).catch(()=>null),
          new Promise(resolve=>{timer=setTimeout(()=>resolve(null),2000)})])}
        finally{
          clearTimeout(timer)
          if(surfaces.creation===opening)surfaces.layout(active,surfaces.rect)
          clearCreationShield(shield)
        }
        if(surfaces.creation!==opening||!shot||shot.isEmpty())return {}
        return {image:'data:image/jpeg;base64,'+shot.toJPEG(85).toString('base64')}
      }
      if(op==='file-range')return await selectRange(v)
      if(op==='files'||op==='file')return fileContent(surfaces.active[catalog.db.active],op,v)
      if(op==='probe'){
        if(diagnosing||check)throw Error('诊断暂不可用')
        diagnosing=new AbortController()
        try {
          return await checkPilot(join(history.folder,'diagnostics'),number=>host.executeJavaScript(
            '(()=>{const c=document.createElement("canvas");c.width=320;c.height=110;const ctx=c.getContext("2d");ctx.fillStyle="white";ctx.fillRect(0,0,320,110);ctx.fillStyle="black";ctx.font="bold 72px monospace";ctx.fillText("'+number+'",45,80);return c.toDataURL()})()'
          ),diagnosing.signal)
        }finally{diagnosing=null}
      }
      if(op==='select-folder'){
        const result=await dialog.showOpenDialog(win,{title:'选择本地项目文件夹',properties:['openDirectory','createDirectory']})
        if(result.canceled)return null
        const inspected=inspectProject(result.filePaths[0],{userData:catalog.userData})
        pending={...inspected,...catalog.folderBinding(inspected.folder),token:randomUUID()}
        return pending
      }
      if(op==='relocate-folder'){
        if(relocating)throw Error('重定位窗口已打开，请先完成当前操作')
        relocating=true
        try{
        const active=catalog.db.active
        const project=catalog.product(active).project
        if(catalog.bindingAvailable(project))throw Error('当前绑定目录正常，不能更换')
        const result=await dialog.showOpenDialog(win,{title:'重定位项目文件夹',properties:['openDirectory','createDirectory']})
        if(result.canceled)return {cancelled:true}
        const info=inspectProject(result.filePaths[0],{userData:catalog.userData})
        const group=catalog.db.projects.find(g=>g.id===project)
        const overlaps=catalog.folderBinding(info.folder).overlaps.filter(g=>g.id!==project)
        const changed=!!group?.bindingHash&&group.bindingHash!==info.hash
        if(changed||overlaps.length){
          const answer=await dialog.showMessageBox(win,{type:'warning',title:'核对重定位风险',
            message:changed?'新目录内容与原绑定基线不同，仍要重定位吗？':'新目录与其他项目作用域重叠，仍要重定位吗？',
            detail:[changed?'原基线与当前目录内容不同；旧 C2 写回基线将失效。':'',...overlaps.map(g=>g.name+' · '+g.folder)].filter(Boolean).join('\n'),
            buttons:['取消','确认重定位'],defaultId:0,cancelId:0,noLink:true})
          if(answer.response!==1)return {cancelled:true}
        }
        await runShort(async()=>{
          if(catalog.db.active!==active)throw Error('项目已切换，请重新重定位')
          catalog.relocate(project,info,changed)
          for(const product of catalog.db.products.filter(p=>p.project===project))product.failed=false
          await catalog.flush()
        })
        render()
        return {ok:true}
        }finally{relocating=false}
      }
      if(op==='create-room'){
        const p=catalog.createFromView(v,surfaces,history.settings.sources)
        await catalog.flush()
        await activate(p.id)
        return {ok:true}
      }
      if(op==='create'){
        if(!pending||pending.token!==v.token) throw Error('请重新选择本地目录')
        if(pending.existing){
          const group=catalog.db.projects.find(g=>g.id===pending.existing.id)
          const target=group?.base??catalog.db.products.find(p=>p.project===group?.id)?.id
          if(!target)throw Error('已有项目没有可打开的产物')
          pending=null
          await activate(target)
          return {opened:true}
        }
        if(pending.candidates.length){
          if(!pending.candidates.includes(v.candidate))throw Error('请先选定初始可视化产物')
        }else if(v.confirmEmpty!==true)throw Error('请确认未识别到有效产物后再创建')
        if(pending.candidates.length){
          const files=scanProject(pending.folder).files
          if(fingerprint(files)!==pending.hash)throw Error('目录已变化，请重新核对扫描清单')
          if(v.candidate!=='index.html')files.set('index.html',files.get(v.candidate))
          await checkWeb(files,'other',AbortSignal.any([AbortSignal.timeout(45000),exitSignal??new AbortController().signal]))
        }
        const p=await runShort(async()=>{
          if(!pending||pending.token!==v.token)throw Error('请重新选择本地目录')
          const created=pending.candidates.length?catalog.prepare(pending,v):catalog.prepareEmpty(pending,v)
          pending=null
          await catalog.flush()
          return created
        })
        await activate(p.id)
        return {ok:true}
      }
      if(op==='save-asr'){
        abort('save-asr')
        if(v.provider==='cloud'&&v.keys) {
          if(!['appId','apiKey','apiSecret'].every(k=>typeof v.keys[k]==='string'&&v.keys[k].trim()&&v.keys[k].length<=256))throw Error('请填写完整的讯飞凭据')
          await updateSettings({xfyunAsr:{appId:v.keys.appId.trim(),apiKey:v.keys.apiKey.trim(),apiSecret:v.keys.apiSecret.trim()}})
        }
        if(!['local','cloud'].includes(v.provider))throw Error('无效语音服务')
        if(!check && !(v.provider==='local'?local:cloud()))throw Error('语音服务未就绪')
        history.settings.asr=v.provider
        history.prefs()
        enabled=check||await systemPreferences.askForMediaAccess('microphone')
        render()
        if(!enabled) throw Error('请到系统设置 → 隐私与安全性 → 麦克风允许 Electron，再重新启动')
        return {ok:true}
      }
      if(op==='start'){
        const current=scene()
        if(!status().enabled||!current.ready||(!check&&!win.isFocused())||current.key!==v.key)throw Error('现场已变，请重新点击录音')
        mute()
        if(v.materials?.length){
          readMaterials(v.materials)
          current.materials=v.materials
        }
        if(typeof v.prefix==='string')current.prefix=v.prefix.slice(0,1200)
        current.to=v.to
        current.mode=v.mode
        current.jobId=v.jobId
        current.taskId=v.taskId
        return {id:stream.start(current,status().provider)}
      }
      if(op==='cancel'){if(typeof v==='string')stream.cancel(v);return}
      if(op==='finish')await stream.finish(v.id,v.count)
    } catch(err){return {error:err.message}}
  }
  return {handle,status,abort,stream,...(check?{samples}:{})}
}
