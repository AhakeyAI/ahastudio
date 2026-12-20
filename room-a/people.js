let recipient={}
function stopMain(){
  return state.members?.[0]?.working&&!recipient.to&&!$('question').value.trim()
}
function choose(m,j,mode,quick=false){
  if(press)return
  recipient=m?{to:m.id,...(j?{jobId:j.id,taskId:j.taskId,mode}:{})}:{}
  $('picker').hidden=true
  closeDrawer()
  if(!quick&&side!=='chat')setSide('chat')
  $('question').value=$('question').value.replace(/^\s*[@＠]\s*/,'')
  paintTeam(state)
  updateSend()
  paintFloats()
  if(!quick)$('question').focus()
}
function showPicker(){
  $('picker').hidden=false
  $('picker').replaceChildren(...state.members.map(m=>button(m.name+' · '+m.role,()=>choose(m),'person '+m.handle)))
}
$('at').onclick=()=>{if($('picker').hidden)showPicker();else $('picker').hidden=true}
$('question').addEventListener('input',()=>{
  if(/^[@＠]$/.test($('question').value.trim()))showPicker()
  else $('picker').hidden=true
})
$('target').onclick=()=>choose()
$('presence').onclick=$('tasks').onclick=()=>showTeam()
function showTeam(focus){
  const root=drawer('成员与任务')
  root.dataset.members=focus||'all'
  listTeam(root)
}
function listTeam(root){
  const wanted=root.dataset.members
  const people=state.members.slice().sort((a,b)=>Number(b.id===wanted)-Number(a.id===wanted))
  root.replaceChildren(node('p','本机 1 人 · 3 个只读 Agent。点头像直接提问，未点名由林夏回答。'))
  for(const m of people){
    const row=node('div',null,'row member')
    row.append(node('strong',m.name+' · '+m.role),node('div',null,'spacer'),button('@ 提问',()=>choose(m)))
    root.append(row)
    if(m.unknown)root.append(button('核对上次结果',()=>{
      if(confirm(m.name+' 上次的送达或中断结果未知。请先核对历史和线程。确认后允许新任务，不重发旧要求。'))send('acknowledge',m.id)
    },'danger'))
    const t=m.task
    if(!t){root.append(node('p','待命'));continue}
    root.append(node('p',t.id+' · R'+t.revision+' · '+t.receipt+' · '+new Date(t.updated).toLocaleTimeString('zh-CN')),node('p',t.question))
    if(m.working){
      const j=state.live.find(j=>j.memberId===m.id)
      if(j)jobButtons(root,j,m)
    }
  }
}
function paintTeam(before){
  const people=state.members, live=people.filter(m=>m.working)
  $('avatars').replaceChildren(portrait('self'))
  for(const m of people){
    const b=button(m.name,()=>choose(m),'person '+m.handle+(m.working?' working':'')+(m.id===recipient.to?' chosen':''))
    b.title='发给'+m.name+' · '+m.role+(m.task?' · '+m.task.receipt:'')
    b.replaceChildren(portrait(m.handle))
    $('avatars').append(b)
  }
  $('presence').textContent=state.speaking?'停止播报':live.length?live.length+' 位处理中':'成员与任务'
  $('presence').onclick=()=>state.speaking?send('audio'):showTeam()
  $('tasks').textContent=live.length?'任务 ('+live.length+')':'任务'
  const target=people.find(m=>m.id===recipient.to)
  $('target').textContent=target?(recipient.mode==='queue'?'排队给':recipient.jobId?'调整':'发给')+target.name+' · '+target.role+' ×':'默认 · 林夏'
  $('target').disabled=!target
  $('target').title=target?'取消点名':''
  if(!$('drawer').hidden&&$('details').dataset.members&&before.revision!==state.revision)listTeam($('details'))
}
function taskMessage(extra){
  const {to,mode,jobId,taskId,...base}=submitData()
  send('ask',{...base,...extra})
}
function jobButtons(root,j,m){
  const row=node('div',null,'row taskButtons')
  if(j.queued)root.append(node('p','排队中 · '+j.queued))
  else row.append(button('补充 / 改向',()=>choose(m,j,'steer')),button('排队',()=>choose(m,j,'queue')))
  row.append(button('停止'+m.name,()=>{
    if(j.queued&&!confirm('停止任务会取消以下排队要求\n'+j.queued+'\n确认停止？'))return
    taskMessage({question:'停止',to:m.id,taskId:j.taskId,jobId:j.id,drop:j.queueId})
    closeDrawer()
  },'danger'))
  root.append(row)
}
function renderJob(article,t,j){
  const m=state.members.find(m=>m.id===j.memberId)
  const card=node('div',null,'job')
  const line=node('div',null,'row agent')
  line.append(node('span',j.name,'person '+j.handle),node('b',j.role),node('small',j.taskId+' · R'+j.revision))
  card.append(line)
  if(t.transferredFrom)card.append(node('p','接续自 '+t.transferredFrom))
  if(t.continued)card.append(node('p','按排队要求继续'))
  if(j.question!==t.question)card.append(node('p',j.question))
  const receipt=node('div',(j.stale?'此前要求 · ':'')+j.receipt,'receipt')
  card.append(receipt)
  if(j.status==='pending'&&m?.working)jobButtons(card,j,m)
  if(j.error)card.append(node('p',j.error))
  if(j.answer){
    card.append(node('div',j.answer,'answer'),button('重播',()=>send('audio',j.id)))
    if(j.sources?.length)card.append(detail('参考的成员回报',node('p',j.sources.map(s=>s.member+' · '+s.task+' · R'+s.revision).join('　'))))
    if(j.review?.answer)card.append(detail('独立核对 · '+j.review.taskId,node('p',j.review.answer)))
    if(j.handle==='main'&&j.assignments?.length&&!j.delegated&&!j.stale){
      for(const a of j.assignments)card.append(node('p',state.members.find(x=>x.handle===a.handle).name+' · '+a.task))
      card.append(button('确认分工并发送本选区',()=>taskMessage({delegate:t.id,question:'按林夏的分工并行评估'})))
    }
    if(t.jobs.length>1&&j.stats)card.append(detail('成员输入与依据',node('pre',JSON.stringify({thread:j.threadId,images:j.stats.images,codeCount:j.stats.codeCount,refs:j.refs},null,2))))
  }
  if(j.status==='cancelled'&&!j.resumed&&m){
    const select=node('select')
    for(const a of state.members)select.add(new Option(a.id===m.id?'恢复给'+m.name:'改派给'+a.name,a.id))
    select.value=m.id
    const row=node('div',null,'row')
    row.append(select,button('用当前选区继续',()=>taskMessage({resume:j.id,to:select.value,question:select.selectedOptions[0].text+' · '+j.question.slice(0,140)})))
    card.append(row)
  }
  article.append(card)
}
