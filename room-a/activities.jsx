import {useState,useEffect} from 'react'
import {createRoot} from 'react-dom/client'
import {TooltipProvider} from '../src/components/ui/Tooltip'
import {SwarmMembers} from '../src/components/swarm/SwarmMembers'
import {SwarmOverview} from '../src/components/swarm/SwarmOverview'
import {SwarmGraph} from '../src/components/swarm/SwarmGraph'
import {SwarmBoard} from '../src/components/swarm/SwarmBoard'
import {WorkstreamDocsTab} from '../src/components/workstream/WorkstreamDocsTab'
import {mergeUnifiedBoardEntries} from '../src/lib/workstream-panel-model'
import {setWorkstreamTransport} from '../src/lib/workstream-transport'
import {parseUnifiedDiff} from '../src/lib/git-panel-model'
import {viewForTool} from '../src/lib/right-panel-tabs-model'
import '../src/styles/tokens.css'
import '../src/components/ui/ui.css'
import '../src/components/swarm/swarm-panel.css'
import '../src/components/workstream/workstream.css'
import './activities.css'

// There is no desktop preload in this frame. Only the host can resolve a
// room, serve its shared docs, or send an explicit action to its chat.
let port,scope,seq=0
const pending=new Map()
const send=(type,payload={})=>port.postMessage({type,scope,...payload})
function request(type,payload){
  return new Promise(resolve=>{
    const id=++seq
    pending.set(id,resolve)
    send(type,{id,...payload})
  })
}
setWorkstreamTransport({readDoc:({path})=>request('readDoc',{path})})
const root=createRoot(document.getElementById('root'))
window.addEventListener('message',e=>{
  if(port||e.source!==parent||!e.ports[0])return
  port=e.ports[0]
  port.onmessage=({data})=>{
    if(data.type==='response'){
      pending.get(data.id)?.(data.result)
      pending.delete(data.id)
      return
    }
    if(scope!==data.scope){
      for(const finish of pending.values())finish({ok:false,error:'已切换视图'})
      pending.clear()
      scope=data.scope
    }
    root.render(data.tool==='files'||!data.tool?null:
      <TooltipProvider><Panel key={scope} data={data}/></TooltipProvider>)
  }
  send('ready')
})
document.addEventListener('pointerdown',()=>send('dismiss'))
document.addEventListener('keydown',e=>{if(e.key==='Escape')send('dismiss')})

function Panel({data}){
  const [taskId,setTaskId]=useState(null)
  const [notice,notify]=useState('')
  useEffect(()=>{
    if(!notice)return
    const timer=setTimeout(()=>notify(''),4000)
    return ()=>clearTimeout(timer)
  },[notice])
  const {tool,agents,tasks,workstream,events,docs,comments,unreadableTasks}=data
  if(tool==='memory')return <div className="repo" data-tool="memory">
    <div className="repo-title"><strong>当前话题 · 已固定</strong><button onClick={()=>send('refresh')}>刷新</button></div>
    {!data.pinned.length&&<p>在消息中点击「固定」，可在这里回看决定。</p>}
    {data.pinned.map(item=><section key={item.id}><strong>{item.question}</strong>
      {item.build&&<small> · 版本 {item.build}</small>}<p>{item.answer}</p></section>)}
    <h3>项目记忆</h3>
    <p>只读展示工作台中该仓库已有的记忆。不会自动加入讨论。</p>
    {!data.facts.length&&<p>{data.gitAvailable?'当前仓库暂无可显示的记忆。':'从 Git 仓库导入项目后可查看关联记忆。'}</p>}
    {data.facts.map((text,i)=><section key={i}>{text}</section>)}
  </div>
  if(!workstream)return <Repo data={data}/>
  const task=tasks.find(t=>t.id===taskId)
  const ctx={agents,tasks,workstreamId:workstream.id,readOnly:true,
    onOpenTask:id=>setTaskId(id),onOpenWorkstreamAgent:a=>send('agent',{agent:a.id}),
    onOpenDoc:path=>send('openDoc',{path})}
  const sub=viewForTool(tool).sub
  return <div className="swarm-panel ws-fused-panel" data-tool={tool}>
    {notice&&<div className="room-notice" role="status">{notice}</div>}
    {task&&<section className="room-task">
      <button aria-label="关闭任务详情" onClick={()=>setTaskId(null)}>×</button>
      <strong>{task.title}</strong>
      {task.description&&<p>{task.description}</p>}
      <button onClick={()=>send('team',{agent:task.assigneeAgentId})}>成员与任务 · 查看进度</button>
    </section>}
    <div className={'swarm-body is-'+sub}>
      {tool==='agents'&&<SwarmMembers detail={null} onNotify={notify}
        workstreamContext={{...ctx,availableClis:[]}}/>}
      {tool==='tasks'&&<SwarmOverview detail={null}
        workstreamContext={{...ctx,workstream,unreadableTasks,selectedTaskId:taskId,onSelectTask:setTaskId}}/>}
      {tool==='graph'&&<SwarmGraph detail={null}
        workstreamContext={{...ctx,entries:mergeUnifiedBoardEntries({events})}}/>}
      {tool==='board'&&<SwarmBoard detail={null} onNotify={notify} workstreamContext={{...ctx,events}}/>}
      {tool==='docs'&&<WorkstreamDocsTab {...ctx} docs={docs} comments={comments}
        requestedDoc={data.requestedDoc} onNotify={notify}/>}
    </div>
  </div>
}
function Repo({data}){
  const [diff,setDiff]=useState(null)
  useEffect(()=>{setDiff(null)},[data])
  async function open(entry,staged){
    const result=await request('diff',{file:entry.path,staged})
    setDiff(result)
  }
  return <div className="repo" data-tool={data.tool}>
    <div className="repo-title">
      <strong>{data.branch||data.head?.slice(0,8)||'工作树'}</strong>
      <button onClick={()=>send('refresh')}>刷新</button>
    </div>
    <p>原项目目录 · 只读</p>
    {data.worktrees?.map(w=><section key={w.path}>
      <strong>{w.branch||'分离的 HEAD'} · {w.head?.slice(0,8)}</strong>
      {w.isMainWorktree&&' · 主工作树'}{w.locked&&' · 已锁定'}<p>{w.path}</p>
    </section>)}
    {data.entries?.length===0&&<p>当前产物文件没有可查看的变更</p>}
    {data.omitted>0&&<p>已略过快照范围外的 {data.omitted} 个文件</p>}
    {data.entries?.map(e=><section key={e.path}>
      <strong>{e.path}</strong>
      {e.untracked?<button onClick={()=>send('file',{file:e.path})}>未跟踪 · 打开快照</button>:
        <>{e.staged&&<button onClick={()=>open(e,true)}>已暂存</button>}
          {e.unstaged&&<button onClick={()=>open(e,false)}>未暂存</button>}</>}
    </section>)}
    {diff&&<div className="repo-diff">
      <strong>{diff.path} {diff.staged?'已暂存':'未暂存'}</strong>
      {diff.error||(!diff.diff?'没有文本差异':parseUnifiedDiff(diff.diff).map((l,i)=>
        <pre className={l.kind} key={i}>{l.text}</pre>))}
      {diff.truncated&&<p>差异过长，仅显示部分内容</p>}
    </div>}
  </div>
}
