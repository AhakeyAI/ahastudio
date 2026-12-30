const $=id=>document.getElementById(id)
const {send,listen}=window.floatUI
const dock=$('dock'),hold=$('hold'),version=$('version'),wave=$('wave')
const state={versions:[]}
const bar=dock.querySelector('.tools'),recorder=dock.querySelector('.listening')
const envelope=audioEnvelope(wave)
const menu=$('versionPopover'),historyList=$('versionHistory'),more=$('versionMore')
const refresh=$('versionRefresh'),liveRow=$('versionLive'),freeze=$('versionFreeze')
let menuId=0,expanded=false,checking=false,versionKey='',notice='',noticeTimer
let focusRow

function versionTime(createdAt,year){
  if(!Number.isFinite(createdAt))return
  const date=new Date(createdAt)
  if(Number.isNaN(date.getTime()))return
  const pad=value=>String(value).padStart(2,'0')
  const short=pad(date.getMonth()+1)+'-'+pad(date.getDate())+' '+pad(date.getHours())+':'+pad(date.getMinutes())
  const full=String(date.getFullYear()).padStart(4,'0')+'-'+short
  return {text:date.getFullYear()===year?short:full,full}
}
function closeMenu(notify=true){
  if(menu.hidden)return
  menu.hidden=true
  delete menu.dataset.side
  version.dataset.state='closed'
  version.setAttribute('aria-expanded','false')
  checking=false
  notice=''
  clearTimeout(noticeTimer)
  if(notify)send('versionPopover',{id:menuId,close:true})
  renderVersions()
}
function fitMenu(open){
  // Measure intrinsic content before constraining just the history scroller.
  menu.classList.add('measuring')
  const height=menu.offsetHeight
  const step=historyList.firstElementChild?.offsetHeight||1
  const minimum=height-Math.max(0,historyList.clientHeight-step)
  menu.classList.remove('measuring')
  const anchor=version.getBoundingClientRect()
  const base=dock.getBoundingClientRect().top-10
  send('versionPopover',{id:menuId,open,height,minimum,step,
    top:Math.floor(anchor.top-base-8),bottom:Math.ceil(anchor.bottom-base+8)})
}
function placeMenu(p){
  if(menu.hidden||p.id!==menuId)return
  // Keep the last alignment while the native view shrinks back after closing.
  document.body.dataset.anchor=p.side==='top'?'bottom':'top'
  menu.dataset.side=p.side
  // CSSOM property writes work under style-src 'self' without injecting style text.
  menu.style.top=p.offset+'px'
  menu.style.maxHeight=p.maxHeight+'px'
  if(focusRow){
    const row=focusRow==='next'?historyList.children[state.versionPageSize]
      :menu.querySelector('[aria-pressed=true]')||refresh
    row?.focus({preventScroll:true})
    if(historyList.contains(row))row.scrollIntoView({block:focusRow==='next'?'start':'nearest'})
    focusRow=undefined
  }
}
function historyRow(item,year,selected){
  const row=document.createElement('button')
  row.type='button'
  row.dataset.version=item.key
  row.setAttribute('aria-pressed',String(selected))
  const time=versionTime(item.createdAt,year)
  const title=[time?.full,item.label].filter(Boolean).join(' · ')
  if(title)row.title=title
  const name=document.createElement('span')
  name.textContent=(item.pinned?'★ ':'')+item.key.slice(0,7)
  row.append(liveRow.firstElementChild.cloneNode(true),name)
  if(time){
    const stamp=document.createElement('time')
    stamp.textContent=time.text
    row.append(stamp)
  }
  if(selected){
    const tag=document.createElement('small')
    tag.textContent='只读'
    row.append(tag)
  }
  return row
}
function renderVersions(){
  const live=state.buildPreview?'未冻结构建':state.terminal?'实时画面':state.working?.slice(0,7)
  const label=state.fixed?'当前画面':state.historical?state.version.slice(0,7)+' 只读':live
  version.title=state.buildPreview?label+' · 构建目录不随历史快照回滚':label
  version.setAttribute('aria-label','切换版本 · '+label)
  version.dataset.historical=String(state.historical)
  $('versionLabel').textContent=label
  version.disabled=state.fixed||state.centered||state.importing||state.busy||state.versionBusy||state.recording||checking
  if(menu.hidden)return
  const selected=state.historical?state.version:'working'
  const index=state.versions.findIndex(v=>v.key===selected)
  const count=state.versionPageSize
  const showMore=!expanded&&index<count&&state.versions.length>count
  const year=new Date().getFullYear()
  const key=JSON.stringify([year,live,selected,state.versions,state.terminal,showMore])
  if(versionKey!==key){
    const open=!versionKey
    versionKey=key
    liveRow.setAttribute('aria-pressed',String(!state.historical))
    liveRow.querySelector('span').textContent=live
    liveRow.querySelector('small').textContent=state.buildPreview?'实时':'最新'
    const rows=showMore?state.versions.slice(0,count):state.versions
    historyList.hidden=!rows.length
    // The pending list can arrive after More or a later keyboard move.
    const active=historyList.contains(document.activeElement)?document.activeElement:null
    const scroll=historyList.scrollTop,top=active?.offsetTop
    const buttons=rows.map(v=>historyRow(v,year,v.key===selected))
    historyList.replaceChildren(...buttons)
    more.hidden=!showMore
    freeze.hidden=!state.terminal
    fitMenu(open)
    // Measuring removes the scroll limit. Restore the same key and viewport
    // position now, without queuing a focus change for a later placement.
    const target=active&&buttons.find(row=>row.dataset.version===active.dataset.version)
    historyList.scrollTop=scroll+(target?target.offsetTop-top:0)
    target?.focus({preventScroll:true})
  }
  $('versionStatus').textContent=state.historical&&index<0?'当前只读'
    :!state.historical&&notice===state.version?'已是最新':''
  refresh.setAttribute('aria-busy',String(checking))
  for(const button of menu.querySelectorAll('button'))
    button.disabled=version.disabled||(state.historical&&freeze.contains(button))
}
version.onclick=()=>{
  if(!menu.hidden)return closeMenu()
  menuId++
  expanded=false
  versionKey=''
  focusRow='selected'
  menu.hidden=false
  historyList.scrollTop=0
  version.dataset.state='open'
  version.setAttribute('aria-expanded','true')
  renderVersions()
  send('version','list')
}
more.onclick=()=>{
  expanded=true
  focusRow='next'
  renderVersions()
}
refresh.onclick=()=>{
  if(checking)return
  checking=true
  notice=''
  clearTimeout(noticeTimer)
  renderVersions()
  send('version','latest')
}
menu.addEventListener('click',e=>{
  const row=e.target.closest('button')
  if(!row||row.disabled)return
  const key=freeze.contains(row)?'save':row.dataset.version
  if(!key)return
  closeMenu()
  version.focus()
  if(key!==(state.historical?state.version:'working'))send('version',key)
})
document.addEventListener('pointerdown',e=>{
  if(!menu.contains(e.target)&&!version.contains(e.target))closeMenu()
})
window.addEventListener('keydown',e=>{
  if(e.key!=='Escape'||e.repeat)return
  if(menu.hidden)return cancel()
  closeMenu()
  version.focus()
})
function render(){
  const listening=!!state.recording
  const blocked=!state.ready||state.importing
  dock.hidden=!!state.mini
  $('expand').hidden=!state.mini
  $('area').disabled=state.centered||blocked||!!listening
  $('shrink').disabled=!!listening
  renderVersions()
  hold.disabled=!!blocked||state.busy
  hold.title=state.dictation?(state.enabled?'开始本机听写，停止后核对草稿':'准备本机中文模型'):state.enabled?'点击开始说话，再次点击结束并发送':'启用语音输入'
  $('prompt').textContent=state.dictation?(state.enabled?'本机听写':'准备模型'):!state.enabled?'启用语音':state.target?'发给'+state.target:'语音输入'
  const moving=recorder.hidden===listening
  const hadFocus=bar.contains(document.activeElement)||recorder.contains(document.activeElement)
  dock.classList.toggle('recording',listening)
  bar.hidden=listening
  recorder.hidden=!listening
  $('finish').disabled=!!state.ending
  const finishLabel=state.dictation?'停止并转写到草稿':'结束录音并发送'
  $('finish').title=finishLabel
  $('finish').setAttribute('aria-label',finishLabel)
  $('finish').querySelector('path').setAttribute('d',state.dictation?'M6 6h12v12H6z':'M12 20V4m-7 7 7-7 7 7')
  if(moving&&hadFocus)(listening?$('finish'):hold).focus()
  if(listening){
    const text=state.transcript||(state.ending?'正在转写…':state.dictation?'正在聆听 · 点击停止':'正在聆听 · 点击发送')
    const caption=$('transcript')
    if(caption.textContent!==text){
      caption.textContent=text
      caption.scrollLeft=caption.scrollWidth
    }
  }
  envelope.show(listening)
}
hold.onclick=()=>{
  if(state.recording)return
  if(!state.enabled)return send('setup')
  send('start','click')
}
$('finish').onclick=()=>{if(state.recording&&!state.ending)send('release','click')}
function cancel(){if(state.recording)send('cancel')}
$('cancel').onclick=cancel
for(const op of ['area','shrink','expand'])$(op).onclick=()=>send(op)
$('focusTop').onclick=()=>send('locate')
$('dismissFocus').onclick=()=>send('clear')
let previousSelection
listen(({dock:settings,level,selection,chat=false,versionClosed,versionPlacement,versionRefresh})=>{
  if(versionClosed===menuId)closeMenu(false)
  if(versionPlacement)placeMenu(versionPlacement)
  if(!menu.hidden&&versionRefresh?.id===menuId){
    checking=false
    if(versionRefresh.unchanged){
      notice=state.version
      noticeTimer=setTimeout(()=>{notice='';renderVersions()},2200)
    }
    renderVersions()
  }
  if(selection===undefined)selection=previousSelection
  else previousSelection=selection
  if(Number.isFinite(level))envelope.sample(level)
  if(!settings)return
  if(chat||settings.recording||settings.mini||settings.fixed)closeMenu()
  if(state.version!==settings.version||state.historical!==settings.historical){
    expanded=false
    notice=''
    historyList.scrollTop=0
  }
  Object.assign(state,settings)
  $('selection').hidden=!!state.mini||!selection
  const image=selection?.image||''
  if(!image)$('crop').removeAttribute('src')
  else if($('crop').getAttribute('src')!==image)$('crop').src=image
  $('crop').hidden=!image
  const range=selection?.fileRange
  if(range){
    const file=range.file.split('/').at(-1)
    const lines=range.start===range.end?range.start:range.start+'–'+range.end
    $('chosenLabel').textContent='已选 · '+(file.length>17?file.slice(0,7)+'…'+file.slice(-8):file)+' · '+lines+' 行'
  }else $('chosenLabel').textContent='已选 · '+(selection?.label||'圈选区域')
  $('focusTop').title='定位选区 · '+(selection?.label||'圈选区域')
  $('dismissFocus').disabled=!!state.recording
  render()
})
