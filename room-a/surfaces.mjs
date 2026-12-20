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
      ...this.archive.points(kind).map(p=>({...p,label:'对比点 · '+date(p.time)})),
      ...versions.filter(v=>v.id!==id).map(v=>({...v,key:v.id,label:'历史版本 · '+date(v.time)+' · '+v.id.slice(0,7)}))
    ]
  }
  async prepare(kind,row,native=false) {
    const serverKey=identity(kind,row.id)
    if(!this.servers.has(serverKey)) {
      const v=this.archive.open(kind,row.id)
      const server=custom(kind)?await projectServer(kind,row.id):baseKind(kind)==='web'?await ticketServer(sourceIndex(v.path,v.files)):await archiveServer(kind,row.id)
      this.servers.set(serverKey,server)
    }
    return this.create(kind,row,native)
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
    const data=await s.panel.webContents.executeJavaScript('({x:scrollX,y:scrollY,quantity:Number(sessionStorage.getItem("quantity")),tab:[...document.querySelectorAll(".ncm-tabs [role=tab]")].findIndex(el=>el.getAttribute("aria-selected")==="true")})')
    const f=s.state.focus
    const target=f && !f.fileRange && {kind:f.kind,label:f.label,anchor:f.anchor,offset:f.offset,
      items:f.items.map(({id,key,role})=>({id,key,role}))}
    return {x:data.x,y:data.y,quantity:baseKind(s.kind)==='web'?data.quantity:undefined,tab:data.tab,target}
  }
  async restore(s,scene) {
    if(!scene) return
    const wc=s.panel.webContents
    if(baseKind(s.kind)==='web' && Number.isInteger(scene.quantity) && scene.quantity>0 && scene.quantity<=6) {
      await wc.executeJavaScript('if(typeof change==="function" && typeof quantity==="number") change('+scene.quantity+'-quantity)')
    }
    if(s.isolated && [0,1].includes(scene.tab)) {
      // Only open the known landing dialog in the capability-free preview.
      await wc.executeJavaScript('document.querySelectorAll(".wl-actions .wl-action")['+scene.tab+']?.click()')
      await sleep(260)
    }
    await wc.executeJavaScript('scrollTo('+(Number(scene.x)||0)+','+(Number(scene.y)||0)+')')
  }
  async switch(kind,key,files) {
    const from=this.active[kind]
    if(key==='save') {
      this.archive.savePoint(kind,from.id,await this.scene(from))
      this.refresh(kind)
      from.state.note='对比点已保存 · 可从版本菜单打开'
      return
    }
    const latest=key==='latest'
    if(latest) {
      const version=this.archive.capture(kind,files??this.archive.workingFiles(kind))
      key=kind==='desktop'&&version.id===process.env.ROOM_PREVIOUS_DESKTOP?startup.desktop:version.id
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
      this.layout(kind,this.rect)
      if(fresh) {
        await sleep(120)
        const scene=row.scene||await this.scene(from)
        await this.restore(to,scene)
        if(to.isolated) {
          const failure=await to.panel.webContents.executeJavaScript('document.querySelector("#root h1")?.textContent==="Application Error" && document.querySelector("#root p")?.textContent')
          if(failure) throw Error('此版本无法预览，已保留原画面。'+failure)
        }
        if(scene.target) await to.command({op:'recall',value:{...scene.target,buildId:to.id}})
      }
      if(latest) {
        this.latest[kind]=key
        this.refresh(kind)
      }
      if(to.state.focus) await to.command({op:'highlight',token:to.state.focus.token,value:{id:'selection'}})
    } catch(e) {
      this.active[kind]=from
      if(fresh) this.drop(to)
      this.layout(kind,this.rect)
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
    for(const s of this.pool.values()) this.drop(s)
    for(const server of this.servers.values()) server.close?.()
  }
}
