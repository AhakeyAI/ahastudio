// One visible draft. Leaving the drawer revokes the current proposal.
;(()=>{
  let active
  window.cancelProposal=()=>{
    const old=active
    active=null
    if(old?.id)void ipc('plan-cancel',{id:old.id}).catch(()=>{})
  }
  $('planOpen').onclick=()=>{
    const body=drawer('修改方案')
    const root=node('div',null,'proposal')
    body.append(root)
    const draft=active={question:$('question').value.trim(),inline:false,create:false}
    const reset=(...children)=>{root.replaceChildren(...children);body.scrollTop=0}
    const action=(id,title,fn,cls='primary')=>{
      const el=button(title,fn,cls);el.id=id;return el
    }
    async function run(op,value,next){
      if(active!==draft)return
      reset(node('h4',op==='generate'?'林夏正在拟定方案并检查页面…':'正在核对方案…'),
        node('p','仅在隔离环境中验证，当前产物不会改变。'))
      if(op==='generate')root.append(button('停止并返回',closeDrawer))
      let data
      try{data=await window.room.call('plan-'+op,value)}
      catch{data={error:'当前讨论状态已变化，请重新开始'}}
      if(active!==draft){
        if(data?.changeId)void ipc('plan-cancel',{id:data.changeId}).catch(()=>{})
        return
      }
      if(!data||data.error||data.ok===false){
        const msg=data?.error||'请在当前页面重新操作'
        if(data?.attempt&&!msg.includes('停止或超时'))return revise(data.attempt,msg)
        form(msg)
      }else next(data)
    }
    function toggle(key,label){
      const box=node('input');box.type='checkbox';box.checked=draft[key]
      box.onchange=()=>draft[key]=box.checked
      const row=node('label');row.append(box,node('span',label));return row
    }
    function form(error){
      const q=node('textarea');q.rows=4;q.className='field';q.maxLength=1200;q.value=draft.question
      q.id='planGoal';q.placeholder='例如，仅第二张票半价，其他票原价'
      q.oninput=()=>draft.question=q.value
      reset(node('span','林夏 · 主 Agent · 只读','planTag'),node('h4','想怎么改？'),q)
      if(error)root.append(node('p',error,'prompt'))
      const reason=!state.codeEnabled?'本产物未开启自动关联源码，请在讨论设置开启或继续聊天。':
        !state.focus?'请先圈选界面或选择源码行。':state.busy?'请等待当前任务完成。':''
      if(reason)root.append(node('p',reason))
      else{
        const options=node('div')
        options.append(toggle('inline','直接附上核对过的原文，适用于工具读取不可用时'),
          toggle('create','允许提议新增一个同目录样式文件（支持时）'))
        root.append(node('p','当前选区 · '+state.focus.label),detail('高级选项',options),
          action('planPreview','查看发送范围',()=>run('preview',{scene:state.scene,question:q.value.trim(),inline:draft.inline,create:draft.create},preview)))
      }
      root.append(node('p','此入口只向林夏发送方案请求，不附加聊天附件。确认方案不会执行修改。'),
        action('planHistory','本话题已确认方案',()=>run('history',undefined,history),'link'))
    }
    function history(rows){
      reset(button('返回新方案',()=>form()))
      if(!rows.length)root.append(node('p','本话题还没有已确认方案。'))
      for(const item of rows.slice().reverse())root.append(button(new Date(item.confirmed).toLocaleString()+' · '+item.goal,()=>review(item),'planRecord'))
    }
    function preview(p){
      draft.question=p.question
      draft.id=p.changeId
      reset(node('span','发送前核对 · 林夏','planTag'),node('h4',p.question),
        node('p',p.label+(p.image?' · 附选区截图':'')))
      if(p.image&&state.focus?.image)root.append(picture(state.focus.image))
      if(p.prior)root.append(detail('关联的同版本建议',node('p',p.prior.question+'\n'+p.prior.answer)))
      root.append(node('p',(p.inline?'随本轮发送':'允许按需读取')+' · '+p.ranges.length+' 段原文 · '+p.bytes+' 字节'))
      for(const r of p.ranges)root.append(detail(r.file+' · '+r.start+'–'+r.end+' · '+r.id,node('pre',r.code)))
      if(p.slot)root.append(node('p','允许提议新增 '+p.slot.file))
      root.append(action('planGenerate','发送给林夏并预检',()=>generate(0,'')),button('重新填写',()=>form()))
    }
    function generate(revision,feedback){
      run('generate',{id:draft.id,revision,feedback},data=>data.clarification?revise(data.revision,data.clarification):review(data))
    }
    function revise(revision,message){
      if(message)reset(node('h4','未确认 · 第 '+revision+' 版'),node('p',message,'prompt'))
      if(revision<3){
        const note=node('textarea');note.className='field';note.rows=2;note.maxLength=480
        note.placeholder='补充要求或澄清，保持原目标与选区'
        root.append(note,button('请林夏修订 · 还可 '+(3-revision)+' 次',()=>generate(revision,note.value.trim())))
      }
      root.append(button('重新填写目标',()=>form()))
    }
    function review(r){
      reset(node('span',r.confirmed?'已确认 · 尚未执行':'预检通过 · 待确认','planTag'),
        node('h4',r.goal),node('p','第 '+r.revision+' 版 · 基线 '+r.build.slice(0,8)+' · '+r.changes.length+' 个文件'),
        node('p','原始目标 · '+r.question))
      for(const text of r.feedback??[])root.append(node('p','补充要求 · '+text))
      for(const change of r.changes){
        root.append(node('h4',(change.created?'新增 · ':'修改 · ')+change.file))
        for(const part of change.parts){
          if(!change.created)root.append(node('small','原文 · 第 '+part.start+'–'+part.end+' 行'),node('pre',part.before,'planBefore'))
          root.append(node('small','候选内容'),node('pre',part.after||'（移除此范围）','planAfter'),
            detail('精确字符与换行',node('pre',JSON.stringify([part.before,part.after],null,2))))
        }
      }
      for(const [title,rows] of [['隔离预检',r.checks],['风险',r.risks],['验收步骤',r.acceptance]]){
        root.append(node('h4',title))
        rows.forEach(t=>root.append(node('p',t)))
      }
      if(r.confirmed){
        root.append(node('p','确认时间 · '+new Date(r.confirmed).toLocaleString()),
          node('p','方案摘要 · '+r.digest),
          button('在隔离副本申请本次写入',async()=>{
            reset(node('h4','正在准备隔离副本…'))
            try{
              const result=await window.room.call('c2-apply',{digest:r.digest})
              if(result?.error)throw Error(result.error)
              if(result?.cancelled)return review(r)
              showExecution(result.status)
            }catch(e){reset(node('h4','未发布'),node('p',e.message,'prompt'),button('返回方案',()=>review(r)))}
          },'primary'),button('查看本房执行状态',async()=>{
            const result=await window.room.call('c2-status')
            if(result?.error)reset(node('p',result.error,'prompt'))
            else showExecution(result)
          }),button('返回',closeDrawer))
      }else{
        root.append(action('planConfirm','确认方案，不执行修改',()=>run('confirm',{id:draft.id,revision:r.revision,hash:r.hash},review)))
        revise(r.revision)
      }
    }
    function showExecution(status){
      if(!status){reset(node('p','本房尚无受控执行记录'));return}
      reset(node('h4','本房隔离副本 · '+status.state),node('p','变更编号 · '+status.mutationId),
        node('p','基线 · '+status.base.slice(0,16)),node('p','文件 · '+status.entries.map(e=>e.file).join('、')))
      if(status.space)root.append(node('p','副本空间 · '+(status.space.bytes/1048576).toFixed(1)+' / '+(status.space.limit/1048576).toFixed(0)+' MB'))
      root.append(button('预览版本空间回收',async()=>{
        const preview=await window.room.call('c2-space-preview')
        if(preview?.error){root.append(node('p',preview.error,'prompt'));return}
        const box=node('div')
        box.append(node('h4','版本空间回收预览'),
          node('p','对象空间 · '+(preview.space.bytes/1048576).toFixed(1)+' / '+(preview.space.limit/1048576).toFixed(0)+' MB'),
          node('p','宽限期 · '+Math.round(preview.graceMs/86400000)+' 天；可回收 '+preview.candidates.length+' 个版本；等待中 '+preview.waiting.length+' 个；受保护 '+preview.protected.length+' 个。'))
        if(preview.candidates.length)box.append(button('回收预览中的版本',async()=>{
          const result=await window.room.call('c2-space-reclaim',{token:preview.token})
          box.append(node('p',result?.error||('已回收 '+result.versions+' 个版本、'+result.objects+' 个对象。')))
        }))
        root.append(box)
      }))
      if(status.state==='verify-build'||status.state==='accepted'){
        root.append(node('p','请先在新版本亲手检查显示、操作与确认提示。'))
        root.append(button('重建并打开待验收版本',async()=>{
          const next=await window.room.call('c2-rebuild')
          if(next?.error)root.append(node('p',next.error,'prompt'));else showExecution(next)
        }))
        if(status.state==='verify-build')root.append(button('验收通过',async()=>{
          const next=await window.room.call('c2-accept')
          if(next?.error)root.append(node('p',next.error,'prompt'));else showExecution(next)
        }))
        root.append(button('导出 Patch',async()=>{
          const result=await window.room.call('c2-export')
          root.append(node('p',result?.error|| (result?.saved?'Patch 已导出':'已取消')))
        }),button('申请撤销本轮',async()=>{
          const result=await window.room.call('c2-reverse')
          if(result?.error)root.append(node('p',result.error,'prompt'))
          else if(!result?.cancelled)showExecution(await window.room.call('c2-status'))
        }))
        if(status.state==='accepted')root.append(node('p','原目录写回仅支持首轮；多轮变更请导出 Patch 人工核对。'),button('申请写回原目录',async()=>{
          const result=await window.room.call('c2-source-write')
          root.append(node('p',result?.error||(result?.cancelled?'已取消':'原目录写回状态 · '+result.state),result?.error?'prompt':undefined))
        }),button('查看原目录写回状态',async()=>{
          const result=await window.room.call('c2-source-status')
          root.append(node('p',result?.error||(!result?'尚未写回':result.state+' · '+result.entries.map(e=>e.file).join('、')),result?.error?'prompt':undefined))
        }))
      }
      if(status.state==='needs-check')root.append(node('p','文件前后像不一致，已停止自动写入与撤销，请人工核对。','prompt'))
      root.append(button('关闭',closeDrawer))
    }
    form()
  }
})()
