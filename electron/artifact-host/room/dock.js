const $=id=>document.getElementById(id)
const {send,listen}=window.floatUI
const dock=$('dock'),hold=$('hold'),version=$('version'),wave=$('wave')
const state={versions:[]}
const bar=dock.querySelector('.tools'),recorder=dock.querySelector('.listening')
let versionKey=''

const envelope=audioEnvelope(wave)
function render(){
  const listening=!!state.recording
  const blocked=!state.ready||state.importing
  dock.hidden=!!state.mini
  $('expand').hidden=!state.mini
  $('area').disabled=state.centered||blocked||!!listening
  $('shrink').disabled=!!listening
  version.disabled=state.fixed||blocked||state.busy||!!listening
  hold.disabled=!!blocked||state.busy
  hold.title=state.enabled?'点击开始说话，再次点击结束并发送':'启用语音输入'
  $('prompt').textContent=!state.enabled?'启用语音':state.target?'发给'+state.target:'语音输入'
  const key=JSON.stringify(state.versions)
  if(versionKey!==key){
    versionKey=key
    version.replaceChildren(...state.versions.map(v=>new Option(v.label,v.key)),
      ...(state.buildPreview?[]:[new Option('＋ 保存对比点','save')]),new Option('检查并加载工作区更新','latest'))
  }
  version.value=state.version
  const label=version.selectedOptions[0]?.textContent||'当前版本'
  version.title=state.buildPreview?label+' · 构建目录不随历史快照回滚':label
  $('versionLabel').textContent=state.buildPreview?'未冻结构建':label.split(' · ')[0]
  const moving=recorder.hidden===listening
  const hadFocus=bar.contains(document.activeElement)||recorder.contains(document.activeElement)
  dock.classList.toggle('recording',listening)
  bar.hidden=listening
  recorder.hidden=!listening
  $('finish').disabled=!!state.ending
  if(moving&&hadFocus)(listening?$('finish'):hold).focus()
  if(listening){
    const text=state.transcript||(state.ending?'正在转写…':'正在聆听 · 点击发送')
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
window.addEventListener('keydown',e=>{if(e.key==='Escape'&&!e.repeat)cancel()})
version.onchange=()=>{
  const key=version.value
  version.value=state.version
  send('version',key)
}
for(const op of ['area','shrink','expand'])$(op).onclick=()=>send(op)
$('focusTop').onclick=()=>send('locate')
$('dismissFocus').onclick=()=>send('clear')
let previousSelection
listen(({dock:settings,level,selection,chat=false})=>{
  if(selection===undefined)selection=previousSelection
  else previousSelection=selection
  if(Number.isFinite(level))envelope.sample(level)
  if(!settings)return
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
