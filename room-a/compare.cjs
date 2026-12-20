// Historical renderers have no native project, credential or command capabilities.
const {contextBridge}=require('electron')
contextBridge.exposeInMainWorld('vibeMeet',{
  asrAvailable:async()=>({ok:true,available:false}),
  cancelAsrStream:async()=>{},
  workstream:{snapshot:async()=>({ok:false,disabled:true,error:'历史预览不连接当前工作流'})},
  uiPreferences:{get:async()=>({handheldMode:'auto'}),onChanged:()=>()=>{}},
  voiceInput:{get:async()=>({voicePolishEnabled:false,xfyunAsr:{appId:''}}),onChanged:()=>()=>{}},
  getVoiceConfig:async()=>({enabled:false,voicePrint:null}),
  pickCwd:async()=>null,
  requestMicPermission:async()=>false
})
