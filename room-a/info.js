const infoPanel=(()=>{
  const {RIGHT_PANEL_TOOL_META:meta,openTool,closeTool,launcherItems,normalizeOpenTools,isPinnedTool}=RoomTools
  const tabs=$('toolTabs'),menu=$('toolLauncher'),plus=$('addTool'),wide=$('maximizeInfo')
  const frame=$('toolFrame'),status=$('panelStatus')
  const views=new Map()
  let view,loaded='',sequence=0,channel,ready=false,current,scope,requestedDoc
  const icon=name=>{
    // Static Lucide SVGs generated from the desktop dependencies at build time.
    const template=node('template')
    template.innerHTML=roomIcons[name]
    return template.content.firstElementChild
  }
  function label(el,key,title){
    el.replaceChildren(icon(key))
    el.title=title
    el.setAttribute('aria-label',title)
  }
  label(plus,'plus','打开关联工具')
  label(wide,'max','展开关联信息')
  label($('info').querySelector('.closeSide'),'close','关闭关联信息')
  function expand(value){
    document.body.classList.toggle('infoWide',value)
    label(wide,value?'min':'max',value?'还原关联信息':'展开关联信息')
    wide.setAttribute('aria-pressed',String(value))
    bounds()
  }
  wide.onclick=()=>expand(!document.body.classList.contains('infoWide'))
  $('panelTeam').onclick=()=>showTeam()
  $('openDevices').onclick=()=>{
    $('deviceBox').hidden=!$('deviceBox').hidden
    $('openDevices').setAttribute('aria-expanded',String(!$('deviceBox').hidden))
  }
  function toggleMenu(show){
    menu.hidden=!show
    plus.setAttribute('aria-expanded',String(show))
  }
  function renderTabs(){
    tabs.replaceChildren()
    menu.replaceChildren()
    const items=launcherItems(view.open,view)
    for(const id of view.open){
      const active=id===view.tool
      const wrap=node('div',null,'toolTab')
      const pick=button('',()=>select(id),'toolPick')
      label(pick,id,meta[id].label)
      pick.dataset.tab=id
      pick.setAttribute('role','tab')
      pick.setAttribute('aria-selected',String(active))
      if(active)pick.append(node('span',meta[id].label))
      wrap.append(pick)
      if(!isPinnedTool(id)){
        const close=button('',()=>{
          const next=closeTool(view.open,id,view.tool)
          view.open=next.open
          select(next.active||view.tool)
        },'toolClose')
        label(close,'x','关闭 '+meta[id].label)
        wrap.append(close)
      }
      tabs.append(wrap)
    }
    for(const {id,label:title,open,disabled,description} of items){
      const item=button('',()=>select(id),'toolItem')
      item.dataset.tool=id
      item.disabled=disabled
      const text=node('span')
      text.append(node('strong',title),node('small',disabled?'Open a Git repository to use this':id==='memory'?'当前话题固定消息与只读项目记忆':description))
      item.append(icon(id),text)
      if(open)item.append(node('span','OPEN','toolOpen'))
      menu.append(item)
    }
    tabs.querySelector('[aria-selected=true]')?.parentElement.scrollIntoView({inline:'nearest',block:'nearest'})
  }
  function select(id,path){
    toggleMenu(false)
    view.open=openTool(view.open,id)
    view.tool=id
    requestedDoc=path?{path,heading:null,nonce:Date.now()}:null
    paint(true)
  }
  plus.onclick=()=>toggleMenu(menu.hidden)
  tabs.onwheel=e=>{
    if(Math.abs(e.deltaY)>Math.abs(e.deltaX))tabs.scrollLeft+=e.deltaY
  }
  document.addEventListener('pointerdown',e=>{
    if(!menu.hidden&&!menu.contains(e.target)&&!plus.contains(e.target))toggleMenu(false)
  },true)
  document.addEventListener('keydown',e=>{
    if(menu.hidden)return
    if(e.key==='Escape'){
      e.preventDefault()
      e.stopImmediatePropagation()
      toggleMenu(false)
      plus.focus()
    }else if(['ArrowDown','ArrowUp'].includes(e.key)){
      const choices=Array.from(menu.querySelectorAll('button:enabled'))
      const pos=choices.indexOf(document.activeElement)
      e.preventDefault()
      choices[(pos+(e.key==='ArrowDown'?1:-1)+choices.length)%choices.length].focus()
    }
  },true)

  function publish(data){
    current=data
    if(ready)channel.postMessage(data)
  }
  function hide(){
    toggleMenu(false)
    if(document.body.classList.contains('infoWide'))expand(false)
    loaded=''
    sequence++
    scope=null
    publish({scope})
  }
  function requestScope(){
    return {active:state.active,roomId:state.roomId,version:state.version,tool:view.tool}
  }
  async function paint(force=false){
    if(side!=='info'||state.importing)return
    if(view!==views.get(state.active)||!view){
      if(!views.has(state.active))views.set(state.active,{open:normalizeOpenTools(),tool:'tasks',gitAvailable:false})
      view=views.get(state.active)
      requestedDoc=null
      toggleMenu(false)
    }
    const req=requestScope()
    const key=JSON.stringify(req)
    const update=JSON.stringify([key,state.revision,state.busy,state.latestReply?.id,state.members.map(m=>[m.working,m.task?.status])])
    if(!force&&update===loaded)return
    loaded=update
    const token=++sequence
    const changed=scope!==key
    if(changed||force)renderTabs()
    if(changed){
      scope=key
      publish({scope})
      frame.hidden=true
      $('library').hidden=req.tool!=='files'
      status.hidden=req.tool==='files'
      status.textContent='正在读取…'
    }
    try{
      const data=await ipc('panel',req)
      if(token!==sequence||side!=='info')return
      if(view.gitAvailable!==data.gitAvailable){
        view.gitAvailable=data.gitAvailable
        if(!data.gitAvailable)view.open=view.open.filter(t=>t!=='worktrees'&&t!=='changes')
        renderTabs()
      }
      if(!view.open.includes(req.tool))return select('tasks')
      status.hidden=true
      frame.hidden=req.tool==='files'
      publish({...data,tool:req.tool,scope,requestedDoc})
      requestedDoc=null
    }catch(error){
      if(token!==sequence)return
      frame.hidden=true
      status.hidden=false
      status.replaceChildren(node('p',error.message),button('重试',()=>paint(true)))
    }
  }
  frame.onload=()=>{
    channel?.close()
    const {port1,port2}=new MessageChannel()
    channel=port1
    ready=false
    port1.onmessage=async({data:m})=>{
      if(m.type==='ready'){
        ready=true
        if(current)port1.postMessage(current)
        return
      }
      if(side!=='info'||m.scope!==scope||!scope||state.importing||$('creation').open)return
      if(m.type==='dismiss')return toggleMenu(false)
      if(m.type==='refresh')return paint(true)
      if(m.type==='openDoc')return select('docs',m.path)
      if(m.type==='team')return showTeam(m.agent)
      if(m.type==='agent'){
        const person=state.members.find(a=>a.id===m.agent)
        return person?choose(person):showTeam()
      }
      if(m.type==='file'&&view.tool==='changes')return openFile(m.file)
      if((m.type==='readDoc'&&view.tool==='docs')||(m.type==='diff'&&view.tool==='changes')){
        const extra=m.type==='readDoc'?{path:m.path}:{diff:m.file,staged:m.staged}
        const result=await ipc('panel',{...requestScope(),...extra}).catch(e=>({ok:false,error:e.message}))
        if(scope===m.scope)port1.postMessage({type:'response',id:m.id,result})
      }
    }
    frame.contentWindow.postMessage('connect','*',[port2])
  }
  frame.src='../.room-a/panel/panel.html'
  return {paint,hide}
})()
