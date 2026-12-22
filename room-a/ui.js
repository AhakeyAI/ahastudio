const $=id=>document.getElementById(id)
const {send}=window.room
let state={}, submitted=null, pageVersion=0,firstSeq=Infinity
const node=(tag,text,cls)=>{
  const el=document.createElement(tag)
  if(text!=null) el.textContent=text
  if(cls) el.className=cls
  return el
}
function button(text,fn,cls='link') {
  const el=node('button',text,cls)
  el.onclick=fn
  return el
}
function picture(src) {
  const image=node('img')
  image.src=src
  image.alt='当时选区'
  return image
}
function detail(title,content) {
  const el=node('details')
  el.append(node('summary',title),content)
  return el
}
function sources(title,entries) {
  const list=node('div')
  for(const entry of entries){
    const body=node('div')
    body.append(button('在页签中查看',()=>{closeDrawer();openFile(entry.file,entry.line)}),node('pre',entry.code))
    list.append(detail((entry.label?entry.label+' · ':'')+entry.file+':'+entry.line,body))
  }
  return detail(title+' · '+entries.length+' 处',list)
}
function drawer(title) {
  window.cancelProposal?.()
  if(!side)setSide('chat')
  delete $('details').dataset.members
  $('drawer').hidden=false
  paintFloats()
  $('title').textContent=title
  $('details').replaceChildren()
  $('details').scrollTop=0
  return $('details')
}
function closeDrawer() { window.cancelProposal?.(); $('drawer').hidden=true;$('details').replaceChildren();paintFloats() }
$('back').onclick=closeDrawer
function submitData() {
  const question=messageBody()?$('question').value.trim():''
  const routing=/[,，;；。!！\n]\s*[@＠]/.test(question)&&!recipient.jobId?{}:recipient
  return {...routing,id:crypto.randomUUID(),roomId:state.roomId,token:state.focus?.token||'unselected',
    question,materials:composer.files,version:state.version,scene:state.scene}
}
function updateSend(){
  const stop=stopMain(),ask=$('ask')
  ask.disabled=!!press||composer.loading||(!stop&&(!state.ready||state.importing||state.mode!=='operate'||
    (!state.focus&&!messageBody()&&!composer.files.length)))
  ask.classList.toggle('stop',stop)
  ask.title=stop?'停止林夏':recipient.mode==='queue'?'加入队列':recipient.jobId?'补充要求':'发送'
  ask.setAttribute('aria-label',ask.title)
}
$('unquote').onclick=()=>send('unquote')
$('muteChat').onclick=()=>send('audio')
$('question').oninput=updateSend
$('question').onkeydown=e=>{
  if(e.key==='Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault()
    $('ask').click()
  }
}
$('ask').onclick=()=>{
  if(stopMain()) return send('cancel')
  submitted={...submitData(),draft:$('question').value}
  send('ask',submitted)
}
async function inspectInput(){
  const value=submitData()
  const previews=await window.room.preview(value)
  if(!previews || value.roomId!==state.roomId || value.token!==(state.focus?.token||'unselected')) return
  const root=drawer('本轮输入预览')
  for(const p of previews){
  root.append(node('h4',p.name+' · '+p.question),
    node('p','预计新增 '+p.stats.chars+' 个文本字符 · '+(p.context.fileRange?'按文件行号提供源码':p.image?'附一张选区图':'不重复附图')+' · 复用 '+p.stats.reused+' 段证据'))
  if(state.focus&&p.name==='林夏'&&previews.length===1)root.append(button('邀请只读助手核对选区并发送',()=>{
    if(value.scene!==state.scene)return closeDrawer()
    submitted={...value,draft:$('question').value}
    send('ask',{...value,review:true})
    closeDrawer()
  },''),node('p','选区和必要证据会额外发送给一个独立的只读 Codex 会话，主 Agent 汇总答复。'))
  for(const f of value.materials)root.append(node('p','随本轮附上 '+f.name+' · '+Math.ceil(f.bytes.length/1024)+' KB'))
  if(p.image) root.append(picture(state.focus.image))
  root.append(node('p',p.reason+'。仅允许补读下列范围内的源码。'))
  if(p.initial.length) root.append(sources('随本轮发送',p.initial))
  if(p.optional.length) root.append(sources('允许按需读取',p.optional))
  const {evidence,...meta}=p.context
  root.append(detail('焦点与续聊信息',node('pre',JSON.stringify(meta,null,2))))
  }
  root.append(node('p','已开启的线程可直接续聊。压缩或恢复失败后可能需要重新提供当前画面和摘要。'))
}
function showFocus(){
  const root=drawer('当前选区')
  if(state.focus.image)root.append(picture(state.focus.image))
  root.append(node('h4',state.focus.label))
  if(state.evidence.length) root.append(sources('源码定位',state.evidence))
  else root.append(node('p','没有运行时源码位置，文字匹配仅供参考。'))
}
$('options').onclick=()=>{
  const root=drawer('讨论室设置')
  const voice=node('input')
  voice.type='checkbox'
  voice.checked=state.voice
  voice.onchange=()=>send('voice',voice.checked)
  const voiceLabel=node('label')
  voiceLabel.append(voice,'自动播报回复')
  const toolbar=node('div',null,'row')
  toolbar.append(voiceLabel,node('div',null,'spacer'),button('语音设置',setup))
  const inspect=button('预览本轮输入',inspectInput)
  inspect.id='inspect'
  root.append(toolbar,node('p',state.count+' 轮 · 本地保存'+(state.usage?' · 上下文 '+Math.ceil(state.usage.ratio*100)+'%':'')),inspect)

  const toggle=node('input')
  toggle.type='checkbox'
  toggle.checked=state.codeEnabled
  toggle.onchange=()=>{send('sources',toggle.checked);closeDrawer()}
  const lineSource=node('label')
  lineSource.append(toggle,'自动关联源码')
  root.append(node('h4',state.product),lineSource,
    node('p','根据选区和问题自动提供相关源码。关闭后本产品不再提供新源码，已发送的内容仍可能保留在线程中。'))
  root.append(node('h4','历史选区图片'),node('p','只保存在本机。缩短保留期限会清除到期图片，文字和引用会保留。'))
  const row=node('div',null,'row')
  const select=node('select')
  for(const days of [0,7,30,90]) select.add(new Option(days?days+' 天':'不保存',days))
  select.value=String(state.keepDays)
  row.append(select,button('应用',()=>{
    const n=Number(select.value)
    if(n<state.keepDays && !confirm('确认清除超过新保留期限的本地图片？')) return
    send('keep',n);closeDrawer()
  },''))
  root.append(row)
  if(['web','desktop'].includes(state.active)){
  root.append(node('h4','旧版 A 批次记录'),node('p','输入本机旧讨论的 Codex 会话 ID，读取可识别的原话、答复和引用。会单独创建本地讨论，不会发送消息。'))
  const line=node('div',null,'row'), id=node('input')
  id.id='legacy';id.placeholder='Codex 会话 ID'
  line.append(id,button('导入',()=>{send('import',id.value.trim());closeDrawer()},''))
  root.append(line)
  }
  root.append(node('h4','本地数据'),node('p','删除当前讨论会移除本地历史和不再使用的图片。Codex 端已有的记录会保留。'),
    button('删除当前讨论',()=>{
      if(confirm('确认删除当前讨论的本地消息与相关附件？此操作无法撤销。')) {send('delete',state.roomId);closeDrawer()}
    },'danger'))
  if(state.warning) root.append(node('p',state.warning))
}
function action(op,t) {
  closeDrawer()
  if(op==='recall'&&!t.fileRange)homeTab()
  send(op,t.id)
  if(op==='quote') $('question').focus()
}
function message(t) {
  const article=node('article')
  article.dataset.seq=t.seq
  const top=node('div',null,'meta row')
  top.append(node('span',new Date(t.time).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'})),
    node('div',null,'spacer'),node('span',t.pin?'已固定  ·  你':'你'))
  const origin=state.versions.some(v=>v.key===t.viewKey)?t.viewKey:t.buildId
  if(t.buildId && state.versions.some(v=>v.key===origin)) {
    const v=button(t.buildId.slice(0,7),()=>send('version',origin))
    v.title='打开这条消息对应的产物'
    top.insertBefore(v,top.children[1])
  }
  const q=node('div',null,'question')
  if(t.parent) q.append(node('span','↳ '+t.parent,'previewText'))
  if(t.label && t.focusRef!=='unselected') {
    const snap=button('',()=>{
      const root=drawer('历史选区')
      root.append(node('h4',t.label),t.image?picture(t.image):node('p','当时的截图不可用'))
      if(t.focusRef) root.append(button('定位当前界面',()=>action('recall',t)))
    },'snap')
    if(t.image) snap.append(picture(t.image))
    snap.append(node('span',t.label,'previewText'))
    q.append(snap)
  }
  for(const f of t.materials||[])q.append(node('span','附件 · '+f.name,'fileRef'))
  q.append(document.createTextNode(t.question))
  article.append(top,q)
  const actions=node('div',null,'row actions')
  if(t.action) {
    article.append(node('p',t.action.name+' · '+t.action.taskId+' · R'+t.action.revision+' · '+t.action.receipt,'receipt'))
    return article
  }
  if(t.jobs) {
    for(const j of t.jobs)renderJob(article,t,j)
    if(t.status==='complete'){
      actions.append(button('从这里继续',()=>action('quote',t)))
      if(t.jobs.length===1)actions.append(button('重播',()=>send('audio',t.jobs[0].id)))
      actions.append(button(t.pin?'取消固定':'固定',()=>send('pin',t.id)))
    }
    if(t.refs.length)article.append(sources('回答依据',t.refs))
  } else if(t.status==='complete') {
    const answer=node('div',null,'answer')
    for(const part of t.answer.split(/(\*\*[^*]+\*\*|\x60[^\x60]+\x60)/g)) {
      if(part.startsWith('**') && part.endsWith('**')) answer.append(node('strong',part.slice(2,-2)))
      else if(part.startsWith('\x60')&&part.endsWith('\x60')) answer.append(node('code',part.slice(1,-1)))
      else answer.append(document.createTextNode(part))
    }
    article.append(node('div','✦　Codex','agent'),answer)
    if(t.review?.answer)article.append(detail('独立核对 · '+t.review.taskId,node('p',t.review.answer)))
    if(t.refs.length) article.append(sources('回答依据',t.refs))
    actions.append(button('从这里继续',()=>action('quote',t)),button('重播',()=>send('audio',t.id)),
      button(t.pin?'取消固定':'固定',()=>send('pin',t.id)))
  } else if(t.status==='pending') {
    article.append(node('p',t.delivery==='accepted'?'Codex 已接收，正在回答…':'正在准备本轮问题…'))
  } else {
    article.append(node('p',t.error||'已中断'))
    actions.append(button('重新编辑',()=>{
      action('quote',t);$('question').value=t.question;syncMention();updateSend()
    }))
  }
  if(t.focusRef && t.focusRef!=='unselected') actions.append(button('定位',()=>action('recall',t)))
  article.append(actions)
  if(t.stats) {
    const s=t.stats
    const parts=['新增 '+s.chars+' 字符 · '+s.images+' 张图','新证据 '+s.codeCount+' 段 · 复用 '+s.reused+' 段',
      '工具读取 '+s.calls+' 次 · '+s.toolChars+' 字符']
    if(t.buildId) parts.push('产物版本 '+t.buildId.slice(0,7))
    if(s.reason) parts.push(s.reason)
    if(s.ms) parts.push('用时 '+(s.ms/1000).toFixed(1)+' 秒')
    if(s.usage?.inputTokens!=null) parts.push('输入 '+s.usage.inputTokens+' tokens · 输出 '+(s.usage.outputTokens||0)+' tokens')
    if(s.usage?.cachedInputTokens!=null) parts.push('缓存输入 '+s.usage.cachedInputTokens+' tokens')
    if(t.delivery) parts.push(({accepted:'已送达',unknown:'送达情况不明，未自动重发',rejected:'未接收',sending:'发送中'})[t.delivery])
    if(t.source==='voice') parts.push('语音转写')
    if(t.threadId) parts.push('线程 '+t.threadId)
    parts.push('请求 '+t.id)
    if(s.window) parts.push('上下文 '+s.window.usedTokens+' / '+s.window.contextWindow)
    if(t.maintenance) parts.push(t.maintenance==='compact'?'已压缩上下文':'已用摘要接续新线程')
    if(t.focusRef!=='unselected' && t.status==='complete') parts.push(t.painted?'高亮已确认':'画面变化，未高亮')
    const audit=node('div')
    audit.append(node('pre',parts.join('\n')))
    if(t.inline.length) audit.append(sources('随问题提供的源码',t.inline))
    if(t.requested.length) audit.append(sources('工具补读的源码',t.requested))
    article.append(detail('本轮详情',audit))
  }
  return article
}
async function page(older=false,scrollEnd=false) {
  const version=++pageVersion,scroll=$('scroll'),list=$('messages')
  const result=await window.room.page(state.roomId,'',older?firstSeq:null)
  if(!result || version!==pageVersion || result.id!==state.roomId) return
  const oldHeight=scroll.scrollHeight,oldTop=scroll.scrollTop
  const nodes=result.rows.map(message)
  if(older) list.prepend(...nodes)
  else list.replaceChildren(...nodes)
  firstSeq=result.rows[0]?.seq||Infinity
  $('older').hidden=!result.more
  $('empty').hidden=!!list.childElementCount
  $('guide').textContent='圈选页面或添加附件，和林夏讨论。也可以点头像，邀请其他智能体回答。'
  scroll.scrollTop=older?oldTop+scroll.scrollHeight-oldHeight:scrollEnd?scroll.scrollHeight:oldTop
}
$('older').onclick=()=>page(true)
$('scroll').onscroll=()=>{
  if($('scroll').scrollTop<=2 && !$('older').hidden) page(true)
}
window.room.listen(s=>{
  const changed=s.roomId!==state.roomId
  const refresh=changed || state.revision!==s.revision
  const scrollEnd=changed || state.revision!==s.revision&&$('scroll').scrollHeight-$('scroll').scrollTop-$('scroll').clientHeight<80 || state.count!==s.count || state.busy!==s.busy
  if(changed || state.version!==s.version || state.focus?.token!==s.focus?.token) closeDrawer()
  const accepted=submitted&&s.lastSubmitted===submitted.id
  if(changed||accepted){
    if(changed||submitted?.draft===$('question').value){
      $('question').value=''
      recipient={}
      $('picker').hidden=true
    }
    composer.clear(changed?null:submitted.materials)
    submitted=null
  }
  const before=state
  state=s
  paintControls(before)
  paintShell(before)
  if(refresh)void page(false,scrollEnd)
  $('options').disabled=s.importing
  $('quote').hidden=!s.replyTo
  $('quoted').textContent='↳ '+(s.replyTo?.question||'')
  $('error').hidden=!s.error
  $('error').textContent=s.error||''
  updateSend()
})
