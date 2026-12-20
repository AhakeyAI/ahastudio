import {WebContentsView,ipcMain} from 'electron'
import {join} from 'node:path'

// A single trusted surface moves with the discussion. The product and file tabs
// never receive access to the controls, microphone, or selection preview.
export function floatingViews(win,trusted){
  const host=win.webContents
  const dock=new WebContentsView({webPreferences:{
    partition:'room-controls',sandbox:true,contextIsolation:true,nodeIntegration:false,
    preload:join(import.meta.dirname,'float.cjs')
  }})
  const wc=dock.webContents
  dock.setVisible(false)
  dock.setBackgroundColor('#00000000')
  win.contentView.addChildView(dock)
  if(process.env.ROOM_TEST==='1')wc.on('console-message',e=>{if(e.level==='error')console.error('Controls',e.message,e.lineNumber)})
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',e=>e.preventDefault())
  wc.session.setPermissionRequestHandler((_wc,_permission,cb)=>cb(false))
  wc.session.setPermissionCheckHandler(()=>false)
  let bounds,model,drag
  const positions=new Map()
  function layout(rect=bounds){
    bounds=rect
    if(!bounds||!model)return
    const chat=model.chat, mini=!chat&&model.dock.mini
    const {x,y,width,height}=chat?model.slot:bounds
    const visible=!model.hidden&&width>=290&&height>0
    if(!visible){
      drag=null
      if(dock.getVisible())dock.setVisible(false)
      return
    }
    const w=mini?62:Math.min(350,width)
    const h=mini?58:(chat?70:182)+(model.selection?48:0)
    const at=positions.get(model.product)||{x:1,y:0}
    const next={x:x+Math.round((width-w)*(chat ? .5 : at.x)),y:y+(chat?0:Math.round(Math.max(0,height-h)*at.y)),width:w,height:h}
    const old=dock.getBounds()
    if(Object.keys(next).some(k=>next[k]!==old[k]))dock.setBounds(next)
    if(!dock.getVisible())dock.setVisible(true)
  }
  const update=(e,next)=>{
    if(!trusted(e)||!next?.dock||!next?.reply||!next.slot)return
    if(next.product!==model?.product||next.chat||next.dock.mini)drag=null
    model=next
    layout()
    wc.send('float:paint',next)
  }
  const actions=new Set(['chat','choose','silence','area','version','shrink','expand','start','release','cancel','setup','locate','clear'])
  function receive(e,op,value){
    if(e.sender!==wc||e.senderFrame!==wc.mainFrame||!model||!bounds||win.isDestroyed()||!dock.getVisible())return
    if(op==='dragEnd'){drag=null;return}
    if(op==='dragStart'||op==='drag'){
      if(model.chat||!Number.isFinite(value?.x)||!Number.isFinite(value?.y))return
      const r=dock.getBounds()
      if(op==='dragStart'){drag={...value,left:r.x,top:r.y};return}
      if(!drag)return
      const fraction=(p,max)=>Math.max(0,Math.min(1,p/Math.max(1,max)))
      positions.set(model.product,{
        x:fraction(drag.left-bounds.x+value.x-drag.x,bounds.width-r.width),
        y:fraction(drag.top-bounds.y+value.y-drag.y,bounds.height-r.height)})
      layout()
      return
    }
    if(actions.has(op))host.send('float:action',op,value,model.product)
  }
  const level=(e,value)=>{
    if(trusted(e)&&model?.dock.recording&&Number.isFinite(value))wc.send('float:paint',{level:value})
  }
  ipcMain.on('float:level',level)
  ipcMain.on('float:update',update)
  ipcMain.on('float:event',receive)
  win.once('closed',()=>{
    ipcMain.off('float:level',level)
    ipcMain.off('float:update',update)
    ipcMain.off('float:event',receive)
    if(!wc.isDestroyed())wc.close()
  })
  return {dock,ready:wc.loadFile(join(import.meta.dirname,'dock.html')),layout}
}
