const composer=(()=>{
  const version=$('chatVersion'),policy=$('approval'),picker=$('filePicker')
  const wave=audioEnvelope($('chatWave'))
  let versionKey='',files=[],loading=false,loadId=0
  const limit=5*1024*1024
  const types='.png,.jpg,.jpeg,.webp,.txt,.md,.markdown,.csv,.json,.yaml,.yml,.html,.css,.js,.jsx,.ts,.tsx,.vue,.py,.swift,.java,.go,.rs,.sql,.xml,.log'
  picker.accept=types
  $('attach').title='添加图片、文本或代码 · 最多 4 个，图片每个 5 MB，文本合计 32 KB'
  $('attach').onclick=()=>picker.click()
  function drawFiles(){
    const holder=$('materials')
    holder.hidden=!files.length
    holder.replaceChildren()
    for(const f of files){
      const chip=node('div',null,'fileChip')
      chip.title=f.name+' · '+Math.ceil(f.bytes.length/1024)+' KB'
      if(f.preview){
        const img=picture(f.preview)
        img.alt=f.name
        chip.append(img)
      }
      const remove=button('×',()=>clear([f]),'')
      remove.setAttribute('aria-label','移除 '+f.name)
      chip.append(node('span',f.name),remove)
      holder.append(chip)
    }
    updateSend()
  }
  function clear(sent){
    if(!sent){loadId++;loading=false}
    files=sent?files.filter(f=>!sent.includes(f)):[]
    drawFiles()
  }
  async function add(list){
    if(loading||press||!list.length)return
    const id=++loadId
    loading=true
    paintFloats()
    try{
      if(files.length+list.length>4)throw Error('每轮最多添加 4 个附件')
      const next=[]
      for(const f of list){
        if(f.size>limit)throw Error('单个附件不能超过 5 MB')
        const item={name:f.name,bytes:new Uint8Array(await f.arrayBuffer())}
        if(/\.(png|jpe?g|webp)$/i.test(f.name)){
          const thumb=await createImageBitmap(f,{resizeWidth:72,resizeHeight:72})
          const canvas=node('canvas')
          canvas.width=canvas.height=72
          canvas.getContext('2d').drawImage(thumb,0,0)
          thumb.close()
          Object.defineProperty(item,'preview',{value:canvas.toDataURL()})
        }
        next.push(item)
      }
      if(id!==loadId)return
      await ipc('check-materials',[...files,...next])
      if(id!==loadId)return
      files=files.concat(next)
      note()
      drawFiles()
      $('question').focus()
    }catch(e){if(id===loadId)note(e.message)}
    finally{if(id===loadId){loading=false;paintFloats()}}
  }
  picker.onchange=()=>{void add(Array.from(picker.files));picker.value=''}
  $('question').onpaste=e=>{
    if(e.clipboardData.files.length){
      e.preventDefault()
      void add(Array.from(e.clipboardData.files))
    }
  }
  $('inputBox').ondragover=e=>{if(e.dataTransfer.types.includes('Files'))e.preventDefault()}
  $('inputBox').ondrop=e=>{
    if(e.dataTransfer.files.length){e.preventDefault();void add(Array.from(e.dataTransfer.files))}
  }
  policy.onchange=()=>send('approval',{roomId:state.roomId,mode:policy.value})
  version.onchange=()=>{
    const key=version.value
    version.value=state.version
    productAction('version',key)
  }
  $('chatArea').onclick=()=>productAction('area')
  $('chatLocate').onclick=()=>productAction('locate')
  $('chatClear').onclick=()=>productAction('clear')
  $('chatMic').onclick=()=>{if(!loading)productAction(state.asr.enabled?'start':'setup','click')}
  $('chatCancel').onclick=()=>cancelVoice()
  $('chatFinish').onclick=()=>release('click')
  function paint(visible){
    const listening=!!press
    wave.show(visible&&listening)
    if(!visible)return
    const disabled=!state.ready||state.importing||state.mode!=='operate'
    const key=JSON.stringify([state.versions,state.emptyProject])
    if(key!==versionKey){
      versionKey=key
      version.replaceChildren(...state.versions.map(v=>new Option(v.label,v.key)),
        ...(state.emptyProject?[]:[new Option('＋ 保存对比点','save'),new Option('检查并加载工作区更新','latest')]))
    }
    version.value=state.version
    version.disabled=disabled||state.busy||state.emptyProject||!state.versions.length
    version.title=version.selectedOptions[0]?.textContent||'当前版本'
    $('versionMenu').firstElementChild.textContent=version.title.split(' · ')[0]
    policy.value=state.approval||'auto'
    policy.title=policy.value==='auto'?'只自动批准已授权的只读讨论请求，不允许修改项目':'每次发送给智能体前确认内容与接收人'
    $('policyLabel').firstElementChild.textContent=policy.selectedOptions[0].textContent
    $('chatArea').disabled=disabled||state.emptyProject
    $('chatMic').disabled=disabled||loading
    $('chatMic').title=state.asr.enabled?'点击开始，再点发送':'启用语音输入'
    $('composeText').hidden=listening
    $('chatRecording').hidden=!listening
    $('chatFinish').disabled=!!press?.ending
    $('chatClear').disabled=$('chatLocate').disabled=listening||state.importing
    $('invite').disabled=listening||state.importing
    $('materials').inert=$('avatars').inert=$('quote').inert=listening
    if(listening){
      const caption=$('chatTranscript')
      caption.textContent=$('partial').textContent||'正在聆听…'
      caption.scrollTop=caption.scrollHeight
    }
    const focus=state.focus
    $('chatSelection').hidden=!focus
    if(focus){
      const img=$('chatCrop')
      img.hidden=!focus.image
      if(focus.image&&img.getAttribute('src')!==focus.image)img.src=focus.image
      const label=focus.label||'圈选区域'
      $('chatLocate').querySelector('span').textContent='已选 · '+label
      $('chatLocate').title='定位选区 · '+label
    }else $('chatCrop').removeAttribute('src')
    updateSend()
  }
  return {paint,clear,sample:wave.sample,get files(){return files},get loading(){return loading},
    voiceDraft:()=>({materials:files,prefix:messageBody()})}
})()

$('invite').onclick=()=>{
  const roomId=state.roomId
  const root=drawer('邀请智能体')
  root.append(node('p','为当前讨论室添加一位只读 Codex 助手。点击头像或输入 @名字 给它分配工作，首次收到问题时才会启动。'))
  const name=field(root,'名字，如 小满'),role=field(root,'职责，如 测试验收')
  name.maxLength=12
  role.maxLength=32
  const invite=button('加入讨论室',async()=>{
    invite.disabled=true
    root.querySelector('.prompt')?.remove()
    try{
      await ipc('invite',{roomId,name:name.value.trim(),role:role.value.trim()})
      if(root.contains(invite))closeDrawer()
    }catch(e){if(root.contains(invite))feedback(root,e.message)}
    finally{invite.disabled=false}
  },'primary')
  root.append(invite)
  name.focus()
}
