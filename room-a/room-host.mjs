import {ipcMain,dialog,systemPreferences} from 'electron'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {fileContent} from './file-content.mjs'
import {createPanelReader} from './panel-data.mjs'
import {inspectProject} from './catalog.mjs'
import {Utterance,localSession,cloudSession} from './voice.mjs'
import {readXfyunCredentials,reserveRoomMicrophone} from '../dist-electron/ipc/asr.js'
import {updateSettings} from '../dist-electron/store.js'
import {checkPilot} from './capabilities.mjs'


export function roomHost({win,trusted,history,catalog,surfaces,scene,mute,submit,activate,render,check,selectRange}) {
  const host=win.webContents
  let pending,diagnosing,enabled=false
  const local=process.env.ROOM_LOCAL_ASR
  enabled=!!history.settings.asr && systemPreferences.getMediaAccessStatus('microphone')==='granted'
  const cloud=()=>{try{return readXfyunCredentials()}catch{return null}}
  function status(){
    const provider=history.settings.asr||(local?'local':'cloud')
    return {local:!!local,cloud:!!cloud(),provider,enabled:enabled&&(check||!!(provider==='local'?local:cloud())),
      mic:systemPreferences.getMediaAccessStatus('microphone'),codex:process.env.ROOM_CODEX}
  }
  function notify(id,data){
    if(!host.isDestroyed())host.send('room:transcript',id,data)
  }
  const samples=[]
  const stream=new Utterance((source,partial)=>{
    if(check && source!=='qa-local')return {start:async()=>{},cancel(){},pushFloat32(){},finish:async()=>({text:samples.shift()||'合计是怎么计算的'})}
    return source!=='cloud'?localSession(local,partial):cloudSession(cloud(),partial)
  },submit,notify,reserveRoomMicrophone)
  const permitted=(wc,permission,d)=>enabled&&wc===host&&permission==='media'&&d.isMainFrame!==false
  host.session.setPermissionRequestHandler((wc,p,cb,d)=>cb(permitted(wc,p,d)&&d.mediaTypes?.length===1&&d.mediaTypes[0]==='audio'))
  host.session.setPermissionCheckHandler((wc,p,_origin,d)=>permitted(wc,p,d)&&d.mediaType==='audio')
  const abort=()=>stream.cancel(undefined,'已取消录音')
  win.on('blur',abort)
  win.on('close',()=>{abort();diagnosing?.abort()})
  host.on('render-process-gone',abort)
  host.on('did-start-navigation',abort)
  ipcMain.on('room:frame',(e,id,n,buf)=>{if(trusted(e)) stream.frame(id,n,buf)})
  const readPanel=createPanelReader({catalog,history,surfaces})
  ipcMain.handle('room:host',async(e,op,v)=>{
    if(!trusted(e))return
    try {
      if(op==='panel')return await readPanel(v)
      if(op==='creation'){
        const active=catalog.db.active, view=surfaces.active[active]
        if(!v){
          pending=null
          surfaces.creation=null
          surfaces.layout(active,surfaces.rect)
          return {}
        }
        const opening=surfaces.creation=randomUUID()
        const preview=view?.panel.getVisible()?view.panel.webContents.capturePage().catch(()=>null):null
        // Native views must stop intercepting clicks immediately, even if
        // the renderer is slow or cannot return a backdrop.
        surfaces.layout(active,surfaces.rect)
        const shot=await preview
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
        const result=await dialog.showOpenDialog(win,{title:'选择含 index.html 的本地 Web 目录',properties:['openDirectory']})
        if(result.canceled)return null
        pending={...inspectProject(result.filePaths[0]),token:randomUUID()}
        return pending
      }
      if(op==='create-room'){
        const p=catalog.createFromView(v,surfaces,history.settings.sources)
        await activate(p.id)
        return {ok:true}
      }
      if(op==='create'){
        if(!pending||pending.token!==v.token) throw Error('请重新选择本地目录')
        const p=catalog.prepare(pending,v)
        pending=null
        await activate(p.id)
        return {ok:true}
      }
      if(op==='save-asr'){
        abort()
        if(v.provider==='cloud'&&v.keys) {
          if(!['appId','apiKey','apiSecret'].every(k=>typeof v.keys[k]==='string'&&v.keys[k].trim()&&v.keys[k].length<=256))throw Error('请填写完整的讯飞凭据')
          updateSettings({xfyunAsr:{appId:v.keys.appId.trim(),apiKey:v.keys.apiKey.trim(),apiSecret:v.keys.apiSecret.trim()}})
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
        current.to=v.to
        current.mode=v.mode
        current.jobId=v.jobId
        current.taskId=v.taskId
        return {id:stream.start(current,status().provider)}
      }
      if(op==='cancel'){if(typeof v==='string')stream.cancel(v);return}
      if(op==='finish')await stream.finish(v.id,v.count)
    } catch(err){return {error:err.message}}
  })
  return {status,abort,stream,...(check?{samples}:{})}
}
