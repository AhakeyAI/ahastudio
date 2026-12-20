const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('room',{
  onRange:fn=>ipcRenderer.on('room:range',(_,data)=>fn(data)),
  sendLevel:value=>ipcRenderer.send('float:level',value),
  paint:data=>ipcRenderer.send('float:update',data),
  onFloat:fn=>ipcRenderer.on('float:action',(_,op,value,product)=>fn(op,value,product)),
  call:(op,v)=>ipcRenderer.invoke('room:host',op,v),
  frame:(id,n,pcm)=>ipcRenderer.send('room:frame',id,n,pcm),
  transcript:callback=>ipcRenderer.on('room:transcript',(_,id,data)=>callback(id,data)),
  send:(op,value)=>ipcRenderer.send('room:command',op,value),
  preview:value=>ipcRenderer.invoke('room:preview',value),
  page:(id,q,before)=>ipcRenderer.invoke('room:page',id,q,before),
  listen:callback=>ipcRenderer.on('room:state',(_,data)=>callback(data))
})
