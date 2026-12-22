// The embedded product is a native sibling of the shell. Freeze it while a
// modal is open so it cannot cover the form or consume keyboard input.
const creation=$('creation')
const confirmCreation=$('creationConfirm')
let creating=false, currentForm, opening=0
function creationBusy(busy){
  creating=busy
  for(const id of ['creationClose','creationCancel','creationConfirm'])$(id).disabled=busy
  $('creationBody').inert=busy
  $('creationAlternate').inert=busy
}
function endCreation(){
  if(creating||!creation.open)return
  currentForm=null
  creation.close()
  $('creationBody').replaceChildren()
  $('modalPreview').hidden=true
  $('modalPreview').removeAttribute('src')
  void ipc('creation',false)
  paintFloats()
}
function creationForm(title,action,submit){
  const form=currentForm=node('div',null,'creationForm')
  $('creationTitle').textContent=title
  $('creationBody').replaceChildren(form)
  $('creationAlternate').replaceChildren()
  confirmCreation.textContent=action
  creationBusy(false)
  confirmCreation.onclick=async()=>{
    if(creating||!form.isConnected)return
    creationBusy(true)
    form.querySelector('.prompt')?.remove()
    try{
      const done=await submit()
      if(done&&form===currentForm){
        creationBusy(false)
        endCreation()
        setSide('')
      }
    }catch(e){if(form===currentForm)feedback(form,e.message)}
    finally{if(form===currentForm)creationBusy(false)}
  }
  if(!creation.open){
    if(press)cancelVoice()
    const id=++opening
    creation.showModal()
    paintFloats()
    ipc('creation',true).then(({image})=>{
      if(id===opening&&image&&creation.open){
        $('modalPreview').src=image
        $('modalPreview').hidden=false
      }
    }).catch(e=>feedback(form,e.message))
  }
  return form
}
function formField(root,text,control){
  const label=node('label',null,'formField')
  control.setAttribute('aria-label',text)
  label.append(node('span',text),control)
  root.append(label)
}
function addProduct(project=''){
  if(state.importing)return
  const group=state.projects.find(g=>g.id===project)
  const root=creationForm(group?'添加 Web 产物':'新建项目',group?'添加并运行':'创建项目',async()=>{
    if(!info)return
    if(info.existing){
      await ipc('create',{token:info.token,project:'',name:'',title:'打开已有项目',source:consent.checked})
      return true
    }
    if(!group&&!name.value.trim()){name.focus();throw Error('请填写项目名称')}
    if(!title.value.trim())throw Error('请填写产物名称')
    await ipc('create',{token:info.token,project,name:name.value.trim(),title:title.value.trim(),source:consent.checked,
      candidate:selectedCandidate,confirmEmpty:emptyConfirmed})
    return true
  })
  let info,selectedCandidate,emptyConfirmed=false
  const name=field(root,'项目名称'),title=field(root,'如 售票页')
  name.maxLength=title.maxLength=60
  if(group)root.append(node('p',group.name,'projectBadge'))
  const picker=button('',pickDirectory,'pickDirectory')
  confirmCreation.disabled=true
  const path=node('span','选择本地 Web 工程')
  const change=node('span','选择目录')
  picker.append(glyph('folder'),path,change)
  const hint=node('p','支持含 index.html 的静态网页和标准 Vite / React 工程。请选择可信的本地目录。')
  const data=node('div',null,'importDetails')
  const consent=node('input')
  consent.type='checkbox'
  root.append(picker,hint)
  if(!group)formField(root,'项目名称',name)
  else name.remove()
  formField(root,'首个产物名称',title)
  if(group){title.parentElement.firstChild.textContent='产物名称';title.setAttribute('aria-label','产物名称')}
  root.append(data)
  async function pickDirectory(){
    creationBusy(true)
    try{
      const next=await ipc('select-folder')
      if(!next||!root.isConnected)return
      if(!name.value||name.value===info?.title)name.value=next.title
      if(!title.value||title.value===info?.title)title.value=next.title
      info=next
      selectedCandidate=undefined
      emptyConfirmed=false
      root.querySelector('.prompt')?.remove()
      path.textContent=info.folder
      path.title=info.folder
      change.textContent='更换'
      hint.textContent=info.baseline+' · '+info.hash.slice(0,12)
      confirmCreation.textContent=info.existing?'打开已有项目':group?'添加并运行':'创建项目'
      const label=node('label',null,'sourceConsent')
      consent.checked=true
      label.append(consent,'提问时允许自动关联相关源码给 Codex')
      data.replaceChildren(
        ...(info.existing?[node('p','该文件夹已绑定至项目 '+info.existing.name+'；请直接打开已有项目。','prompt')]:[]),
        ...(info.overlaps?.length?[node('p','作用域重叠：'+info.overlaps.map(g=>g.name+'（'+g.folder+'）').join('、')+'。请确认项目边界。','prompt')]:[]),
        detail('将复制 '+info.names.length+' 个文件 · '+(info.bytes/1048576).toFixed(2)+' MB',node('pre',info.names.join('\n'))),
        detail('跳过 '+info.skipped.length+' 项',node('pre',info.skipped.join('\n'))),
        node('p','包含本地未提交和未跟踪的文件。快照仅在本机预览，不执行项目启动脚本。'),label)
      if(!info.existing){
        if(info.candidates.length){
          const list=node('fieldset')
          list.append(node('legend','请选择初始可视化产物'))
          for(const candidate of info.candidates){
            const option=node('label')
            const radio=node('input')
            radio.type='radio';radio.name='initialArtifact';radio.value=candidate
            radio.onchange=()=>{selectedCandidate=candidate;confirmCreation.disabled=false}
            option.append(radio,candidate)
            list.append(option)
          }
          data.prepend(list)
        }else{
          const notice=node('label',null,'sourceConsent')
          const accept=node('input')
          accept.type='checkbox'
          accept.onchange=()=>{emptyConfirmed=accept.checked;confirmCreation.disabled=!emptyConfirmed}
          notice.append(accept,'未识别到有效产物；确认以空项目开始，目录不会被自动写入。')
          data.prepend(notice)
        }
      }
    }catch(e){feedback(root,e.message)}
    finally{if(root===currentForm){creationBusy(false);confirmCreation.disabled=!info||!info.existing&&!(selectedCandidate||emptyConfirmed);if(info)(group?title:name).focus()}}
  }
  picker.focus()
}
function createRoom(group){
  if(!group||state.importing)return
  const {active,version}=state
  const initial=group.items.find(p=>p.id===active)??group.items.find(p=>p.id===group.base)??group.items[0]
  if(!initial)return addProduct(group.id)
  const root=creationForm('新建讨论室','创建并进入',async()=>{
    if(!title.value.trim())throw Error('请填写讨论室名称')
    const request={project:group.id,title:title.value.trim(),base:source.value}
    if(source.value===active)request.version=version
    await ipc('create-room',request)
    return true
  })
  const label=node('div',null,'projectBadge')
  label.append(glyph('folder'),node('span',group.name))
  root.append(label)
  const title=field(root,'如 计价方案 B')
  title.maxLength=60
  formField(root,'讨论室名称',title)
  const source=node('select',null,'field')
  for(const item of group.items)source.add(new Option(item.title+' · '+item.type,item.id))
  source.value=initial.id
  formField(root,'来源产物',source)
  const help=node('p')
  source.onchange=()=>{
    const item=group.items.find(p=>p.id===source.value)
    const versionName=item.id===active?state.versions.find(v=>v.key===version)?.label:''
    help.textContent=(versionName||'已载入的版本，未打开时使用当前快照')+'。新讨论室独立保存话题、任务和版本。'+(item.type==='Electron'?'工作台副本使用隔离预览。':'')
  }
  source.onchange()
  root.append(help)
  title.focus()
}
$('add').onclick=()=>addProduct()
$('creationClose').onclick=$('creationCancel').onclick=endCreation
creation.oncancel=e=>{e.preventDefault();endCreation()}
creation.onkeydown=e=>{
  if(e.key==='Enter'&&!e.isComposing&&e.target.matches('input:not([type=checkbox])')){
    e.preventDefault()
    confirmCreation.click()
  }
}
