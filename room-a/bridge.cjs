const { contextBridge, ipcRenderer } = require('electron')
let scope=''
ipcRenderer.on('room:state',(_,state)=>{scope=state.scene})
const call=(family,op,value)=>ipcRenderer.invoke('room:'+family+':'+op,{value,scope})
const read=async(op,value)=>{
  const data=await call('read',op,value)
  return data?.ok===false?null:data
}
contextBridge.exposeInMainWorld('room',{
  onRange:fn=>ipcRenderer.on('room:range',(_,data)=>fn(data)),
  sendLevel:value=>ipcRenderer.send('float:level',value),
  paint:data=>ipcRenderer.send('float:update',data),
  onFloat:fn=>ipcRenderer.on('float:action',(_,op,value,product)=>fn(op,value,product)),
  call:(op,v)=>call('host',op,v),
  frame:(id,n,pcm)=>ipcRenderer.send('room:frame',id,n,pcm),
  transcript:callback=>ipcRenderer.on('room:transcript',(_,id,data)=>callback(id,data)),
  send:(op,value)=>void call('command',op,value).then(result=>{if(result?.error)console.warn(result.error,op)}),
  preview:value=>read('preview',value),
  page:(id,q,before)=>read('page',{id,query:q??'',before}),
  listen:callback=>ipcRenderer.on('room:state',(_,data)=>callback(data))
})
