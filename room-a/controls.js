let press=null
const ipc=async(op,value)=>{
  const result=await window.room.call(op,value)
  if(result?.error)throw Error(result.error)
  return result
}
function note(text=''){
  $('partial').hidden=!text
  $('partial').textContent=text
  paintFloats()
}
function paintControls(before){
  if(before.scene!==state.scene){
    if(press&&!press.ending)cancelVoice()
    if(before.roomId!==state.roomId)note()
  }
  const projects=$('projects'), data=JSON.stringify(state.projects)
  const rebuilt=projects.dataset.key!==data
  if(rebuilt){
    const expanded=new Set([...projects.querySelectorAll('.roomList[data-expanded]')].map(el=>el.dataset.project))
    projects.dataset.key=data
    projects.replaceChildren()
    for(const group of state.projects){
      const heading=node('div',null,'projectName')
      heading.title=group.workspace||group.name
      const add=button('',()=>createRoom(group),'iconBtn addAction newDiscussion')
      add.dataset.project=group.id
      add.title='在「'+group.name+'」下新建讨论室'
      add.setAttribute('aria-label',add.title)
      add.append(glyph('plus'))
      heading.append(glyph('folder'),node('span',group.name),add)
      const list=node('div',null,'roomList')
      list.dataset.project=group.id
      list.setAttribute('role','group')
      list.setAttribute('aria-label',group.name)
      if(expanded.has(group.id))list.dataset.expanded='true'
      // The catalog appends products in creation order. Conversation activity never reorders them.
      for(const item of [...group.items].reverse()){
        const btn=button(item.title,()=>send('tab',item.id),'roomItem')
        btn.id=item.id
        btn.title=item.title+' · '+item.type
        btn.hidden=list.childElementCount>=5&&!list.dataset.expanded
        list.append(btn)
      }
      if(list.querySelector('[hidden]')){
        const more=button('展开显示',e=>{
          const first=list.querySelector('.roomItem[hidden]')
          list.dataset.expanded='true'
          for(const btn of list.children)btn.hidden=false
          more.remove()
          if(e.isTrusted)first?.focus()
        },'showMore')
        more.setAttribute('aria-label','展开显示「'+group.name+'」的全部讨论室')
        list.append(more)
      }
      projects.append(heading,list)
    }
  }
  for(const b of projects.querySelectorAll('.newDiscussion'))b.disabled=state.importing
  for(const group of state.projects)for(const item of group.items){
    const selected=item.id===state.active
    const btn=$(item.id)
    btn.classList.toggle('on',selected)
    btn.setAttribute('aria-current',String(selected))
    btn.disabled=state.importing
    if(selected&&(rebuilt||before.active!==state.active)){
      if(btn.hidden)btn.parentElement.querySelector('.showMore')?.click()
      btn.scrollIntoView({block:'nearest'})
    }
  }
  paintTeam(before)
  $('add').disabled=state.importing
  $('draft').hidden=!state.draft
}
$('treeToggle').onclick=()=>document.querySelector('main').classList.toggle('folded')
$('dismiss').onclick=()=>send('dismiss-draft',state.draft.id)
$('useDraft').onclick=()=>{
  if($('question').value.trim())return note('请先处理输入框中的文字')
  $('question').value=state.draft.text
  syncMention()
  updateSend()
  $('question').focus()
  updateSend()
  $('dismiss').click()
}
function field(root,placeholder,value='',type='text'){
  const input=node('input',null,'field')
  Object.assign(input,{type,value,placeholder,maxLength:256,autocomplete:'off'})
  root.append(input)
  return input
}
function feedback(root,text){
  const msg=node('p',text,'prompt')
  root.append(msg)
  msg.scrollIntoView({block:'nearest'})
}
$('diagnose').onclick=()=>{
  const root=drawer('设备与环境')
  const a=state.asr
  for(const [title,body] of [
    ['主 Agent',a.codex||'未找到 Codex CLI'],['模型能力','使用本机登录。首次成功问答验证模型连接，图片与工具以对应回合的实际调用为准。'],
    ['中文转写','macOS 本机 '+(a.local?'可用':'未就绪')+' · 讯飞 '+(a.cloud?'已配置':'未配置')],
    ['麦克风',a.mic+' · '+(a.enabled?'已启用':'待启用')],
    ['产物快照',state.workspace],['当前绑定',state.binding],
    ['源目录',state.origin||'独立副本 · 本地体验']
  ])root.append(node('h4',title),node('p',body))
  const probe=button('测试 Codex 图片与工具',async()=>{
    probe.disabled=true
    probe.textContent='正在测试…'
    try{
      const result=await ipc('probe')
      root.append(node('p','模型已回应 · 图片'+(result.image?'识别正确':'未识别')+' · 选区工具'+(result.tool?'已调用':'未调用')))
    }catch(e){feedback(root,e.message)}
    finally{probe.disabled=false;probe.textContent='重新测试'}
  },'primary')
  root.append(probe,node('p','使用一次真实 Codex 请求，仅发送随机数字图和诊断问题，不发送项目或讨论内容。'),button('语音设置',setup,'primary'))
}
function setup(){
  const root=drawer('语音输入')
  const a=state.asr
  const select=node('select',null,'field')
  select.add(new Option('macOS · 本机普通话'+(a.local?'':'（未就绪）'),'local'))
  select.add(new Option('讯飞 · 中文转写'+(a.cloud?'（已配置）':''),'cloud'))
  select.value=a.provider
  const cloud=node('div')
  cloud.append(node('p','录音时将音频实时发送至讯飞。凭据保存在此副本的加密设置中。'+(a.cloud?'留空使用已保存配置。':'')))
  const appId=field(cloud,'APPID'),apiKey=field(cloud,'APIKey','','password'),apiSecret=field(cloud,'APISecret','','password')
  const local=node('p','音频仅在本机转写，不保存录音。需要 macOS 26 和本机中文语音模型。')
  select.onchange=()=>{cloud.hidden=select.value!=='cloud';local.hidden=!cloud.hidden}
  select.onchange()
  root.append(node('h4','语音识别方式'),select,cloud,local,node('h4','点击开始，再次点击发送'),node('p','终稿会和当前选区、允许的证据一起发给 Codex。点击取消、按 Esc 或切到其他窗口可放弃本次录音。'))
  const save=button('启用麦克风',async()=>{
    const keys={appId:appId.value,apiKey:apiKey.value,apiSecret:apiSecret.value}
    save.disabled=true
    try{
      await ipc('save-asr',{provider:select.value,keys:Object.values(keys).some(Boolean)?keys:null})
      closeDrawer()
      note()
    }catch(e){feedback(root,e.message)}
    finally{save.disabled=false}
  },'primary')
  root.append(save)
}
$('setup').onclick=setup
function cleanup(a) {
  clearTimeout(a.timeout)
  a.mic?.getTracks().forEach(track=>track.stop())
  if(a.ctx&&a.ctx.state!=='closed')void a.ctx.close()
  if(a===press){
    press=null
    meter=0
    paintFloats()
  }
}
function cancelVoice(message='已取消录音'){
  const a=press
  if(!a)return
  cleanup(a)
  if(a.id)void ipc('cancel',a.id)
  note(message)
  if(message!=='已取消录音'&&!side)setSide('chat')
}
window.room.transcript((id,data)=>{
  if(!press||id!==press.id)return
  if(data.done||data.error)cleanup(press)
  if(data.error&&!side)setSide('chat')
  note(data.error||data.text||'')
})
async function startVoice(pointer) {
  if(press||!state.ready||state.mode!=='operate'||state.importing)return
  if(!state.asr?.enabled)return setup()
  const a=press={pointer,count:0,key:state.scene,text:$('question').value,recipient:{...recipient},draft:side==='chat'?composer.voiceDraft():{}}
  note('正在打开麦克风…')
  try{
    a.ctx=new AudioContext({sampleRate:16000})
    await a.ctx.resume()
    if(press!==a)return
    const result=await ipc('start',{key:a.key,...a.recipient,...a.draft})
    a.id=result.id
    submitted={id:a.id,draft:a.draft.materials||!messageBody()?a.text:null,materials:a.draft.materials||[]}
    if(press!==a)return ipc('cancel',a.id)
    await a.ctx.audioWorklet.addModule('microphone.js')
    if(press!==a)return
    a.mic=await navigator.mediaDevices.getUserMedia({audio:{channelCount:1,echoCancellation:true,noiseSuppression:true},video:false})
    if(press!==a)return cleanup(a)
    const work=a.work=new AudioWorkletNode(a.ctx,'room-pcm')
    work.port.onmessage=({data})=>{
      if(press!==a)return
      if(data==='end'){
        a.mic.getTracks().forEach(track=>track.stop())
        void a.ctx.close()
        void ipc('finish',{id:a.id,count:a.count}).catch(e=>cancelVoice(e.message))
      }else{
        const frame=new Float32Array(data)
        let sum=0
        for(const sample of frame)sum+=sample*sample
        meter=Math.min(1,Math.sqrt(sum/frame.length)*5)
        if(side==='chat')composer.sample(meter)
        else window.room.sendLevel(meter)
        window.room.frame(a.id,a.count++,data)
      }
    }
    a.ctx.createMediaStreamSource(a.mic).connect(work).connect(a.ctx.destination)
    note('正在聆听 · 点击发送')
  }catch(e){if(press===a)cancelVoice(e.message)}
}
function release(pointer) {
  const a=press
  if(!a||a.pointer!==pointer||a.ending)return
  if(!a.work)return cancelVoice('录音尚未开始，未发送')
  a.ending=true
  note('正在转写…')
  a.work.port.postMessage('flush')
  a.timeout=setTimeout(()=>{if(press===a)cancelVoice('语音连接超时')},22000)
}
window.addEventListener('keydown',e=>{
  if(e.key!=='Escape'||$('creation').open)return
  if(press)cancelVoice()
  else if(!$('drawer').hidden)closeDrawer()
  else if(side)setSide('')
})
send('init')
