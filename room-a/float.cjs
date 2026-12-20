const {contextBridge,ipcRenderer}=require('electron')
contextBridge.exposeInMainWorld('floatUI',{
  send:(op,value)=>ipcRenderer.send('float:event',op,value),
  listen:fn=>ipcRenderer.on('float:paint',(_,data)=>fn(data))
})
