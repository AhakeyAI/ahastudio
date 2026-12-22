// Shell state belongs to the trusted host. No project page receives access to it.
const symbols={
  rail:'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm5 0v16',
  right:'M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Zm10 0v16',
  compose:'M12 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7M17 3a2.5 2.5 0 0 1 3.5 3.5l-9 9-4.5 1 1-4.5Z',
  folder:'M3 9V6a2 2 0 0 1 2-2h5l2.3 2.5H19a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm0 .5h18',
  chat:'M8 19.5 3 22l1-5a8 8 0 0 1-1.5-5c0-5 4-8.5 9.5-8.5s9.5 3.5 9.5 8.5-4 8.5-9.5 8.5a11 11 0 0 1-4-1ZM8 10h8m-8 4h5',
  settings:'M9.6 3 10 1.9h4L14.8 4a9 9 0 0 1 2.4 1.4l2.2-.4 2 3.5-1.4 1.8a8 8 0 0 1 0 3.4l1.4 1.8-2 3.5-2.2-.4a9 9 0 0 1-2.4 1.4l-.8 2.1h-4L9.2 20a9 9 0 0 1-2.4-1.4l-2.2.4-2-3.5L4 13.7a8 8 0 0 1 0-3.4L2.6 8.5l2-3.5 2.2.4A9 9 0 0 1 9.2 4ZM15.4 12a3.4 3.4 0 1 1-6.8 0 3.4 3.4 0 1 1 6.8 0',
  sliders:'M3 7h10m4 0h4M3 17h4m4 0h10M17 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm-6 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  close:'m6 6 12 12M6 18 18 6', down:'m6 9 6 6 6-6', plus:'M12 5v14M5 12h14',
  screen:'M4 4h16v12H4ZM12 16v4m-4 0h8',mic:'M9 5a3 3 0 1 1 6 0v6a3 3 0 1 1-6 0ZM5 10a7 7 0 1 0 14 0m-7 7v5m-4 0h8',
  wave:'M4 10v4m4-8v12m4-15v18m4-14v10m4-7v4'
}
symbols.folderPlus=symbols.folder+'M12 12v5m-2.5-2.5h5'
function glyph(symbol){
  const el=document.createElementNS('http://www.w3.org/2000/svg','svg')
  const path=document.createElementNS(el.namespaceURI,'path')
  el.setAttribute('class','symbol')
  el.setAttribute('viewBox','0 0 24 24')
  el.setAttribute('aria-hidden','true')
  path.setAttribute('d',symbols[symbol])
  el.append(path)
  return el
}
for(const b of document.querySelectorAll('[data-icon]')){
  b.prepend(glyph(b.dataset.icon))
  if(b.ariaLabel)b.title=b.ariaLabel
}
let side='', fileMode=false, fileSelecting=false, restoreSide='', capturing=false, meter=0
const minimized=new Set()
const activeGroup=()=>state.projects.find(g=>g.items.some(p=>p.id===state.active))
function bounds(){
  const r=$('surface').getBoundingClientRect()
  send('bounds',{x:Math.round(r.x),y:Math.round(r.y),width:Math.round(r.right)-Math.round(r.x),
    height:Math.round(r.bottom)-Math.round(r.y),file:fileMode})
}
function setFileMode(value){
  fileMode=value
  bounds()
  paintFloats()
}
function setSide(next){
  if(state.emptyProject&&next==='')next='chat'
  if(!state.active||state.mode==='area'||fileSelecting)return
  closeDrawer()
  if(side==='info'&&next!=='info')infoPanel.hide()
  side=next
  document.body.dataset.side=side
  $('chat').hidden=side!=='chat'
  $('info').hidden=side!=='info'
  document.querySelector('aside').hidden=state.emptyProject||!side
  for(const id of ['chat','info'])$(id+'Toggle').setAttribute('aria-pressed',String(id===side))
  if(side==='chat')requestAnimationFrame(()=>{$('scroll').scrollTop=$('scroll').scrollHeight})
  if(side==='info'){paintInfo();paintFiles(state)}
  bounds()
  paintFloats()
}
function paintInfo(){
  const g=activeGroup()
  const info=$('projectInfo')
  info.replaceChildren(node('small',g.name),node('strong',state.product))
  info.title=state.origin||state.workspace
  if(state.bindingUnavailable){
    const warning=node('p','绑定目录不可用；历史快照仍可只读回看。','prompt')
    const relocate=button('重定位文件夹',async()=>{
      try{await ipc('relocate-folder')}catch(e){feedback(info,e.message)}
    })
    info.append(warning,relocate)
  }
  infoPanel.paint()
  const devices=$('devices')
  devices.replaceChildren()
  const a=state.asr
  for(const [icon,key,value] of [
    ['screen','本机',state.isolated?'Electron 隔离预览':state.active==='desktop'?'Electron 工作台':'Web 预览'],
    ['mic','麦克风',a.enabled?'已启用':a.mic==='denied'?'未获授权':'未启用'],
    ['wave','语音转写',a.provider==='cloud'?a.cloud?'讯飞':'讯飞未配置':a.local?'本机普通话':'本机模型未就绪']
  ]){
    const row=node('div',null,'device')
    row.append(glyph(icon),node('span',key),node('small',value))
    devices.append(row)
  }
}
function paintFloats(){
  if(!state.active)return
  const chat=side==='chat'
  composer.paint(chat)
  const members=state.members.map(({id,name,handle,working,role})=>({id,name,handle,working,role}))
  const target=members.find(m=>m.id===recipient.to)
  document.body.classList.toggle('recording',!!press)
  window.room.paint({
    product:state.active,chat,
    hidden:chat||$('creation').open||state.mode==='area'||fileSelecting||capturing||state.importing||state.settingsOpen,
    selection:state.focus?{label:state.focus.label,image:state.focus.image,fileRange:state.focus.fileRange}:null,
    dock:{mini:!chat&&!press&&minimized.has(state.active),ready:state.ready&&state.mode==='operate',busy:state.busy,importing:state.importing,
      versions:state.versions,version:state.version,enabled:!!state.asr?.enabled,recording:!!press,
      ending:!!press?.ending,level:meter,target:target?.name,transcript:press?$('partial').textContent:''},
    reply:{members,last:state.latestReply,target:target?.id,speaking:state.speaking,draft:!!state.draft,error:state.error}
  })
}
function selectionMode(area){
  document.body.classList.toggle('selecting',area)
  $('tree').inert=area
  $('tabs').inert=area
  $('cancelSelection').hidden=!area
  $('cancelSelection').lastChild.textContent=fileSelecting?'拖动选择代码行 · Esc 取消':'拖动圈选 · Esc 取消'
}
function restoreSidebar(){
  if(!restoreSide)return
  const previous=restoreSide
  restoreSide=''
  setSide(previous)
}
function setFileSelecting(value){
  fileSelecting=value
  selectionMode(value)
  paintFloats()
  if(value)send('focus-file')
  else queueMicrotask(()=>{if(!capturing)restoreSidebar()})
}
async function selectFileLines({file,start,end,rect}){
  capturing=true
  paintFloats()
  try{
    // Capture at the original width before bringing the sidebar back.
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))
    if(getActiveFile()!==file)throw Error('文件已切换，请重新选择')
    await ipc('file-range',{active:state.active,version:state.version,scene:state.scene,file,start,end,rect})
  }finally{
    capturing=false
    restoreSidebar()
    paintFloats()
  }
}
function paintShell(before){
  const chat=$('chat'),info=$('info'),drawerPanel=$('drawer'),aside=document.querySelector('aside'),stage=$('stage')
  if(state.emptyProject){
    for(const panel of [chat,info,drawerPanel])if(panel.parentElement!==stage)stage.append(panel)
    if(before.active!==state.active||!before.emptyProject)side=document.body.dataset.side='chat'
    chat.hidden=side!=='chat'
    info.hidden=side!=='info'
    aside.hidden=true
  }else if(chat.parentElement!==aside||info.parentElement!==aside||drawerPanel.parentElement!==aside){
    aside.append(info,chat,drawerPanel)
    side=document.body.dataset.side='chat'
    aside.hidden=false
    chat.hidden=false
    info.hidden=true
  }
  document.body.classList.toggle('emptyProject',!!state.emptyProject)
  const area=state.mode==='area'
  if(area&&side){
    if(side==='info')infoPanel.hide()
    side=document.body.dataset.side=''
    document.querySelector('aside').hidden=true
    closeDrawer()
  }
  $('settingsBar').hidden=!state.settingsOpen
  document.querySelector('main').inert=!!state.settingsOpen
  selectionMode(area||fileSelecting)
  if(before.mode==='area'&&!area&&!state.importing)restoreSidebar()
  if(before.active!==state.active)restoreSide=''
  if(side==='info')paintInfo()
  paintFiles(before)
  paintFloats()
}
$('settings').onclick=()=>{
  if(press)cancelVoice()
  send('settings')
}
$('cancelSelection').onclick=()=>fileSelecting?cancelFileArea():send('mode','operate')
for(const name of ['chat','info'])$(name+'Toggle').onclick=()=>setSide(side===name?'':name)
for(const close of document.querySelectorAll('.closeSide'))close.onclick=()=>setSide('')
$('restoreTree').onclick=()=>$('treeToggle').click()
window.room.onRange(({token,agent})=>{
  const range=state.focus?.fileRange
  if(!range||token!==state.focus.token||fileSelecting||state.importing)return
  if(!agent||getActiveFile()===range.file)void focusFileLines(range,agent)
})
function productAction(op,value,product){
  if($('creation').open||product&&product!==state.active)return
  if(op==='cancel')return cancelVoice()
  if(op==='release')return release(value)
  if(op==='silence')return send('audio')
  if(op==='chat')return setSide('chat')
  if(press||state.importing||state.mode==='area'||fileSelecting||capturing||state.settingsOpen)return
  if(op==='choose'){
    const m=state.members.find(m=>m.id===value)
    if(m)choose(recipient.to===value?null:m,null,null,true)
  }
  if(op==='start')return startVoice(value)
  if(op==='setup')return setup()
  if(op==='area'){
    if(state.emptyProject)return
    if(fileMode&&!state.codeEnabled){
      $('options').click()
      $('details').prepend(node('p','讨论代码行需要发送所选源码和截图。请先开启「自动关联源码」。','prompt'))
      return
    }
    restoreSide=side
    setSide('')
    if(fileMode){
      if(!startFileArea())restoreSidebar()
    }else send('mode','area')
  }
  if(op==='locate'&&state.focus){
    if(!state.focus.fileRange)homeTab()
    send('locate')
    showFocus()
  }
  if(op==='clear')send('clear')
  if(op==='version')send('version',value)
  if(op==='shrink'||op==='expand'){
    if(op==='shrink')minimized.add(state.active)
    else minimized.delete(state.active)
    paintFloats()
  }
}
window.room.onFloat(productAction)
new ResizeObserver(bounds).observe($('surface'))
