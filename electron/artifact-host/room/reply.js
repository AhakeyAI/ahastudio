(()=>{
  const get=id=>document.getElementById(id)
  const {send,listen}=window.floatUI
  const grip=get('grip')
  const xy=e=>({x:e.screenX,y:e.screenY})
  grip.onpointerdown=e=>{
    if(e.button!==0||e.target.closest('button'))return
    grip.setPointerCapture(e.pointerId)
    send('dragStart',xy(e))
  }
  grip.onpointermove=e=>{if(grip.hasPointerCapture(e.pointerId))send('drag',xy(e))}
  grip.onlostpointercapture=()=>send('dragEnd')
  get('latest').onclick=get('openChat').onclick=()=>send('chat')
  get('mute').onclick=()=>send('silence')
  let previous
  let jobs = new Map()
  listen(({reply,stream,rows})=>{
    if(rows)jobs=new Map(rows.filter(r=>r.job?.status==='running').map(r=>[r.id,r.name]))
    if(stream && jobs.has(stream.rowId) && !get('latest').classList.contains('warning')){
      get('who').textContent=jobs.get(stream.rowId)+' · '+stream.progress.split(' · ')[0]
      get('text').textContent=stream.progress==='正在回复' && stream.text ? stream.text.slice(-90) : stream.progress
    }
    if(!reply)return
    const {members=[],target,last,speaking,draft,error}=reply
    const key=JSON.stringify([members,target])
    if(previous!==key){
      previous=key
      const row=get('avatars')
      row.replaceChildren(portrait('self'))
      for(const m of members){
        const btn=document.createElement('button')
        btn.className=m.handle+(m.working?' live':'')+(m.id===target?' chosen':'')
        btn.title=(target===m.id?'取消点名 ':'点名 ')+m.name+' · '+m.role
        btn.setAttribute('aria-label',btn.title)
        btn.setAttribute('aria-pressed',String(m.id===target))
        btn.append(portrait(m.handle))
        btn.onclick=()=>send('choose',m.id)
        row.append(btn)
      }
    }
    const live=members.filter(m=>m.working)
    get('work').textContent=speaking?'播报中':live.length?live.length+' 位处理':''
    get('mute').hidden=!speaking
    const selected=members.find(m=>m.id===target)
    get('who').textContent=error?'发送提示':draft?'语音草稿未发送':last?last.name+' · '+last.role:selected?'发给 '+selected.name:'讨论室'
    get('latest').classList.toggle('warning',!!error)
    get('text').textContent=error||(draft?'点击查看并编辑草稿':last?.text||last?.job?.progress|| (live.length?live.map(m=>m.name).join('、')+' 正在处理…':'点头像指定成员，或展开查看讨论'))
  })
})()
