const $=id=>document.getElementById(id)
const {send,listen}=window.floatUI
const dock=$('dock'),hold=$('hold'),version=$('version'),wave=$('wave')
const state={versions:[]}
const bar=dock.querySelector('.tools'),recorder=dock.querySelector('.listening')
let versionKey='',frame=0

// Store a short rolling envelope of the actual microphone signal.
const levels=new Float32Array(72)
let advance=0,lastSample=0,peak=0
function draw(time){
  const ctx=wave.getContext('2d')
  const width=wave.clientWidth,height=wave.clientHeight,dpr=devicePixelRatio
  if(wave.width!==Math.round(width*dpr)||wave.height!==Math.round(height*dpr)){
    wave.width=Math.round(width*dpr)
    wave.height=Math.round(height*dpr)
  }
  ctx.setTransform(dpr,0,0,dpr,0,0)
  ctx.clearRect(0,0,width,height)
  // Interpolate between the worklet's 40 ms audio frames.
  if(time-advance>=40){
    levels.copyWithin(0,1)
    levels[levels.length-1]=time-lastSample<120?peak:0
    peak=0
    advance=time-advance>=80?time:advance+40
  }
  const step=width/(levels.length-1)
  const gradient=ctx.createLinearGradient(0,0,width,0)
  gradient.addColorStop(0,'#43aa87')
  gradient.addColorStop(.53,'#0c987f')
  gradient.addColorStop(1,'#17a4b1')
  ctx.strokeStyle=gradient
  ctx.lineWidth=2.4
  ctx.lineCap='round'
  for(let i=0;i<levels.length;i++){
    const x=(i+1-(time-advance)/40)*step
    const amplitude=Math.sqrt(levels[i])
    const half=(height-4)*amplitude/2+.05
    ctx.globalAlpha=Math.max(0,Math.min(1,x/16,(width-x)/16))*(.4+.6*amplitude)
    ctx.beginPath()
    ctx.moveTo(x,height/2-half)
    ctx.lineTo(x,height/2+half)
    ctx.stroke()
  }
  frame=requestAnimationFrame(draw)
}
function render(){
  const listening=!!state.recording
  const blocked=!state.ready||state.importing
  dock.hidden=!!state.mini
  $('expand').hidden=!state.mini
  $('area').disabled=blocked||!!listening
  $('shrink').disabled=!!listening
  version.disabled=blocked||state.busy||!!listening
  hold.disabled=!!blocked
  hold.title=state.enabled?'点击开始说话，再次点击结束并发送':'启用语音输入'
  $('prompt').textContent=!state.enabled?'启用语音':state.target?'发给'+state.target:'语音输入'
  const key=JSON.stringify(state.versions)
  if(versionKey!==key){
    versionKey=key
    version.replaceChildren(...state.versions.map(v=>new Option(v.label,v.key)),
      new Option('＋ 保存对比点','save'),new Option('检查并加载工作区更新','latest'))
  }
  version.value=state.version
  const label=version.selectedOptions[0]?.textContent||'当前版本'
  version.title=label
  $('versionLabel').textContent=label.split(' · ')[0]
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
    if(!frame)frame=requestAnimationFrame(draw)
  }else if(frame){
    cancelAnimationFrame(frame)
    frame=advance=peak=0
    levels.fill(0)
  }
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
listen(({dock:settings,level,selection,chat=false})=>{
  if(Number.isFinite(level)){
    peak=Math.max(peak,Math.min(1,level))
    lastSample=performance.now()
  }
  if(!settings)return
  Object.assign(state,settings,{mini:!chat&&settings.mini})
  document.body.classList.toggle('chat',chat)
  $('card').hidden=chat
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
