import { WebContentsView } from 'electron'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect } from './controller.mjs'
import { sourceIndex } from './sources.mjs'
import { SourceContextManager } from './source-context.mjs'
import { ArtifactVersionManager,custom,baseKind,demoCopy } from './versions.mjs'
import { readScene } from '../dist-electron/product-room/scene-adapter.js'

const prefs={sandbox:true,contextIsolation:true,nodeIntegration:false}
const run=process.env.ROOM_RUN
const startup={web:process.env.ROOM_WEB,desktop:process.env.ROOM_DESKTOP}

const identity=(kind,key)=>custom(kind)||demoCopy(kind)?kind+':'+key:key
function projectServer(kind,id) {
  const child=fork(join(import.meta.dirname,'web-build.mjs'),[kind,id],{execPath:process.env.ROOM_NODE,execArgv:[],
    env:{PATH:process.env.PATH,ROOM_ARCHIVE:process.env.ROOM_ARCHIVE,ROOM_RUN:run}})
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill();reject(Error('构建超时'))},30000)
    child.once('error',reject)
    child.once('exit',()=>{clearTimeout(timer);reject(Error('无法构建该产物'))})
    child.once('message',msg=>{
      clearTimeout(timer)
      if(msg.error) reject(Error('构建失败 · '+msg.error))
      else resolve({url:msg.url,close:()=>{if(child.connected)child.disconnect()}})
    })
  })
}
function archiveServer(kind,id) {
  const child=fork(join(import.meta.dirname,'renderer-server.mjs'),['archived-renderer',id,kind],
    {execPath:process.env.ROOM_NODE,execArgv:[],env:{...process.env,ELECTRON_RUN_AS_NODE:undefined}})
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{child.kill(); reject(Error('版本服务启动超时'))},20000)
    child.once('message',url=>{clearTimeout(timer);resolve({url,close:()=>{if(child.connected) child.disconnect()}})})
    child.once('exit',()=>{clearTimeout(timer);reject(Error('版本服务未能启动'))})
    child.once('error',err=>{clearTimeout(timer);reject(err)})
  })
}

async function ticketServer(index) {
  const html=index.ticketPage(run)
  const server=createServer((req,res)=>{
    if(req.url!=='/' || req.headers.host!==new URL(url).host) {res.writeHead(404);return res.end()}
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'})
    res.end(html)
  })
  await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve))
  const url='http://127.0.0.1:'+server.address().port+'/'
  return {url,close:()=>server.close()}
}

const date=time=>new Date(time).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'})
export class Surfaces {
  constructor(win,preload,onChange) {
    this.win=win
    this.preload=preload
    this.change=onChange
    this.archive=new ArtifactVersionManager(process.env.ROOM_ARCHIVE)
    this.pool=new Map()
    this.servers=new Map([[startup.desktop,{url:process.env.VITE_DEV_SERVER_URL}]])
    this.active={}
    this.latest={...startup,desktop:process.env.ROOM_WORKBENCH||startup.desktop}
    this.rows={}
    for(const kind of ['web','desktop']) this.refresh(kind)
  }
  refresh(kind) {
    const id=this.latest[kind]
    const versions=this.archive.list(kind)
    const current=versions.find(v=>v.id===id)
    if(!current) throw Error('找不到当前产物')
    this.rows[kind]=[
      {...current,key:id,label:'当前版本 · '+id.slice(0,7)},
      ...this.archive.points(kind).map(p=>({...p,scene:readScene(baseKind(kind),p.scene),label:'对比点 · '+date(p.time)})),
      ...versions.filter(v=>v.id!==id).map(v=>({...v,key:v.id,label:'历史版本 · '+date(v.time)+' · '+v.id.slice(0,7)}))
    ]
  }
  empty(kind){
    const files=new Map(),id='empty'
    const index=sourceIndex('',files)
    const panel={setBounds(){},getVisible:()=>false,setVisible(){},webContents:{isDestroyed:()=>true}}
    const surface={kind,id,key:id,empty:true,files,index,manager:new SourceContextManager(index,id),panel,
      path:null,isolated:false,state:{ready:true,mode:'operate',note:'未识别到有效产物，请从主对话开始。'},
      async command(message){return message.op==='validate'?message.token==='unselected':null}}
    this.active[kind]=surface
    this.rows[kind]=[]
    return surface
  }
  showPrepared(kind,versionId){
    const surface=this.pool.get(identity(kind,versionId))
    if(!surface?.state.ready)throw Error('产物尚未就绪')
    this.active[kind]=surface
    this.latest[kind]=versionId
    this.refresh(kind)
    this.layout(kind,this.rect)
    return surface
  }
  releasePrepared(kind,versionId){
    const surface=this.pool.get(identity(kind,versionId))
    if(surface&&surface!==this.active[kind])this.drop(surface)
  }
  async prepare(kind,row,native=false) {
    const serverKey=identity(kind,row.id)
    let created=false
    if(!this.servers.has(serverKey)) {
      const v=this.archive.open(kind,row.id)
      const server=custom(kind)?await projectServer(kind,row.id):baseKind(kind)==='web'?await ticketServer(sourceIndex(v.path,v.files)):await archiveServer(kind,row.id)
      this.servers.set(serverKey,server)
      created=true
    }
    try{return this.create(kind,row,native)}catch(error){
      if(created){this.servers.get(serverKey)?.close?.();this.servers.delete(serverKey)}
      throw error
    }
  }
  async preloadVersion(kind,files){
    if(this.closed)throw Error('产物视图已关闭')
    const version=this.archive.capture(kind,files)
    const key=identity(kind,version.id)
    const prior=this.pool.get(key)
    let surface
    try{
      surface=prior??await this.prepare(kind,{id:version.id,key:version.id})
      if(this.closed)throw Error('产物视图已关闭')
      await this.load(surface)
      if(this.closed)throw Error('产物视图已关闭')
    }catch(error){
      if(surface&&!prior)this.drop(surface)
      throw error
    }
    return version.id
  }
  create(kind,row,native=false) {
    const {id,key}=row
    const v=this.archive.open(kind,id)
    const index=sourceIndex(v.path,v.files)
    const surface={kind,id,key,path:v.path,files:v.files,index,manager:new SourceContextManager(index,id),state:{note:'正在加载产物…'}}
    const privileged=kind==='desktop' && native
    surface.isolated=baseKind(kind)==='desktop' && !privileged
    const panel=surface.panel=new WebContentsView({webPreferences:{
      ...prefs,...(privileged?{preload:this.preload}:{partition:'room-'+randomUUID(),
        ...(surface.isolated?{preload:join(import.meta.dirname,'compare.cjs')}:{})})}})
    panel.setVisible(false)
    this.win.contentView.addChildView(panel,0)
    const wc=panel.webContents
    try {
      surface.url=this.servers.get(identity(kind,id)).url
      if(!privileged) {
        wc.setWindowOpenHandler(()=>({action:'deny'}))
        wc.on('will-navigate',e=>e.preventDefault())
        wc.session.setPermissionRequestHandler((_wc,_p,cb)=>cb(false))
        wc.session.setPermissionCheckHandler(()=>false)
        wc.session.webRequest.onBeforeRequest((d,cb)=>cb({cancel:
          !d.url.startsWith(surface.url) && !d.url.startsWith('data:') && !d.url.startsWith('blob:'+surface.url)}))
      }
      surface.command=connect(panel,baseKind(kind),surface.url,data=>this.change(surface,data),surface)
      this.pool.set(identity(kind,key),surface)
      if(native) this.active[kind]=surface
      return surface
    } catch(e) { wc.close(); throw e }
  }
  layout(kind,rect) {
    if(!rect) return
    this.rect=rect
    for(const s of this.pool.values()) {
      s.panel.setBounds(rect)
      s.panel.setVisible(!this.creation&&!this.fileMode&&s===this.active[kind])
    }
  }
  async load(s) {
    if(s.state.ready) return
    if(!s.loading) s.loading=s.panel.webContents.loadURL(s.url).finally(()=>{s.loading=null})
    await s.loading
    for(let i=0;i<180;i++) {
      if(s.state.ready) return
      await sleep(100)
    }
    throw Error('无法打开此版本，已保留原画面')
  }
  async scene(s) {
    return s.command({op:'scene-read'})
  }
  async restore(s,scene) {
    return scene ? s.command({op:'scene-restore',value:scene}) : null
  }
  async switch(kind,key,files,show=true) {
    const from=this.active[kind]
    if(key==='save') {
      const scene=await this.scene(from)
      if(!scene)throw Error('当前现场无法核验，未保存对比点，请稍后重试')
      this.archive.savePoint(kind,from.id,scene)
      this.refresh(kind)
      from.state.note='对比点已保存 · 可从版本菜单打开'
      return
    }
    const latest=key==='latest'
    if(latest) {
      const version=this.archive.capture(kind,files??this.archive.workingFiles(kind))
      key=version.id
      if(key===from.key) {
        this.latest[kind]=key
        this.refresh(kind)
        from.state.note='当前已是工作区最新版本'
        return
      }
      this.refresh(kind)
    }
    const row=this.rows[kind].find(v=>v.key===key)
    if(!row) throw Error('版本不存在')
    if(from.key===key) return
    let to=this.pool.get(identity(kind,key))
    const fresh=!to
    if(fresh) to=await this.prepare(kind,row)
    try {
      to.panel.setBounds(this.rect)
      await this.load(to)
      this.active[kind]=to
      if(show)this.layout(kind,this.rect)
      if(fresh) {
        await sleep(120)
        const scene=await this.restore(to,Object.hasOwn(row,'scene')?row.scene:await this.scene(from))
        if(to.isolated && await to.command({op:'failed'}))throw Error('此版本无法预览，已保留原画面')
        if(!scene)to.state.note='已打开版本，未能核验原现场，请手动定位'
        else if(scene.target)await to.command({op:'recall',value:{...scene.target,buildId:to.id}})
        else if(scene.adapter==='generic')to.state.note='已恢复页面滚动位置，其他状态请手动定位'
      }
      if(latest) {
        this.latest[kind]=key
        this.refresh(kind)
      }
      if(to.state.focus) await to.command({op:'highlight',token:to.state.focus.token,value:{id:'selection'}})
    } catch(e) {
      this.active[kind]=from
      if(fresh) this.drop(to)
      if(show)this.layout(kind,this.rect)
      throw e
    }
  }
  drop(s) {
    s.command.dispose()
    this.pool.delete(identity(s.kind,s.key))
    if(!s.panel.webContents.isDestroyed()) s.panel.webContents.close()
    if(custom(s.kind)&&![...this.pool.values()].some(v=>v.kind===s.kind&&v.id===s.id)){
      const key=identity(s.kind,s.id)
      this.servers.get(key)?.close()
      this.servers.delete(key)
    }
  }
  close() {
    this.closed=true
    for(const s of this.pool.values()) this.drop(s)
    for(const server of this.servers.values()) server.close?.()
  }
}
