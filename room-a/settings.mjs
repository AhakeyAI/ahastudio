import {app,WebContentsView,nativeTheme} from 'electron'
import {join} from 'node:path'
import {attachEmbeddedSettingsWindow,getSettingsWindow} from '../dist-electron/ipc/settings-window.js'
import {themeBackgroundColor} from '../dist-electron/renderer-security.js'

// Use the trusted workbench renderer and its existing session policy. The room
// shell and all product views retain their own identity and stay mounted.
export async function openRoomSettings(win){
  const existing=getSettingsWindow()
  if(existing){
    existing.focus()
    return existing.webContents
  }
  const url=new URL(!app.isPackaged&&process.env.VITE_DEV_SERVER_URL||'app://bundle/index.html')
  url.searchParams.set('view','settings')
  const view=new WebContentsView({webPreferences:{
    preload:join(import.meta.dirname,'../dist-electron/preload.cjs'),
    contextIsolation:true,sandbox:true,nodeIntegration:false
  }})
  const wc=view.webContents
  const resize=()=>{
    if(win.isDestroyed()||wc.isDestroyed())return
    const [width,height]=win.getContentSize()
    view.setBounds({x:0,y:50,width,height:Math.max(1,height-50)})
  }
  const close=()=>{if(!wc.isDestroyed())wc.close()}
  const focus=()=>{if(!win.isDestroyed()&&!wc.isDestroyed()){win.focus();wc.focus()}}
  const updateTheme=()=>view.setBackgroundColor(themeBackgroundColor(nativeTheme.shouldUseDarkColors))
  wc.once('destroyed',()=>{
    win.off('resize',resize)
    win.off('closed',close)
    nativeTheme.off('updated',updateTheme)
    if(!win.isDestroyed()){
      if(win.contentView.children.includes(view))win.contentView.removeChildView(view)
      if(!win.webContents.isDestroyed())win.webContents.focus()
    }
  })
  win.on('resize',resize)
  win.once('closed',close)
  wc.on('will-navigate',event=>event.preventDefault())
  wc.on('will-redirect',event=>event.preventDefault())
  wc.on('before-input-event',(event,input)=>{
    if(input.type==='keyDown'&&input.key==='Escape'&&!input.isComposing){
      event.preventDefault()
      close()
    }
  })
  wc.once('render-process-gone',close)
  try{
    attachEmbeddedSettingsWindow({webContents:wc,focus,close,isDestroyed:()=>wc.isDestroyed()||win.isDestroyed()})
    nativeTheme.on('updated',updateTheme)
    updateTheme()
    win.contentView.addChildView(view)
    resize()
    wc.focus()
    await wc.loadURL(url.href)
    if(!wc.isDestroyed())wc.focus()
    return wc
  }catch(error){
    close()
    throw error
  }
}
