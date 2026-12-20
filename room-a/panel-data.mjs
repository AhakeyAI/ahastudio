import {existsSync} from 'node:fs'
import {join} from 'node:path'
import {LocalSharedSpaceProvider} from '../dist-electron/workstream/local-shared-space.js'
import {getGitStatus,getGitDiff,inspectGitRepo,listGitWorktrees} from '../dist-electron/git/git-service.js'
import {fileContent} from './file-content.mjs'

const gitTools=new Set(['changes','worktrees'])
const dataTools=new Set(['agents','tasks','graph','board','docs'])

// The room and the imported directory are resolved by the host. A demo lives
// under the app checkout, whose Git repository must never appear here.
async function repository(product){
  if(!product.folder||!existsSync(join(product.folder,'.git')))return false
  const info=await inspectGitRepo(product.folder)
  return !!(info.ok&&info.isGitRepo&&info.rootPath===product.folder)
}
function checked(result){
  if(!result.ok)throw Error(result.error)
  return result
}
async function gitPanel(product,surface,v){
  const cwd=product.folder
  if(v.tool==='worktrees')return checked(await listGitWorktrees(cwd))
  const status=checked(await getGitStatus(cwd))
  // Only offer paths included by the product import filter. Git data is
  // always labelled as the original working directory, not the build.
  const approved=new Set(fileContent(surface,'files',v).files)
  const entries=status.entries.filter(e=>approved.has(e.path)&&(!e.origPath||approved.has(e.origPath)))
  if(v.diff){
    const entry=entries.find(e=>e.path===v.diff)
    if(!entry||entry.untracked)throw Error('该文件没有可查看的 Git 差异')
    return checked(await getGitDiff({cwd,path:entry.path,staged:v.staged===true}))
  }
  return {entries,branch:status.branch,head:status.head,omitted:status.entries.length-entries.length}
}
function boardFeed(ws,room,stored){
  // Project actual public discussion turns onto the board without writing
  // them a second time to Workstream storage. Do not include prompt evidence.
  const events=[...stored]
  let seq=stored.reduce((n,event)=>Math.max(n,event.seq),0)
  function push(from,summary,time,taskId,to){
    if(!summary)return
    events.push({seq:++seq,workstreamId:ws,kind:'agent-message',taskId:taskId||null,
      swarmSessionId:null,channel:'discussion',from,to,summary:summary.slice(0,1600),
      refs:taskId?[{type:'task',value:taskId}]:[],createdAt:new Date(time||room.created).toISOString()})
  }
  for(const turn of room.turns.slice(-100)){
    const jobs=turn.jobs||[turn]
    push('user',turn.question,turn.time,jobs.length===1?jobs[0].taskId:null,jobs.map(j=>j.handle||'main'))
    for(const j of jobs)if(!j.stale)push(j.handle||'main',j.answer,j.completedAt||j.updated||turn.time,j.taskId,['user'])
  }
  return events.sort((a,b)=>a.createdAt.localeCompare(b.createdAt))
}
async function documentContent(space,ws,path){
  if(typeof path!=='string'||!(await space.listDocs(ws)).some(d=>d.path===path))throw Error('当前讨论室没有此文档')
  const found=await space.getDoc(ws,path)
  if(!found)throw Error('文档已移除')
  const {doc,content}=found
  if(['text/markdown','text/plain','application/json'].includes(doc.mime))return {ok:true,doc,text:content.toString('utf8')}
  if(doc.mime.startsWith('image/'))return {ok:true,doc,dataUrl:'data:'+doc.mime+';base64,'+content.toString('base64')}
  return {ok:true,doc}
}
export function createPanelReader({catalog,history,surfaces}){
  const space=new LocalSharedSpaceProvider({workstreamsRoot:()=>join(catalog.folder,'coordination')})
  return async function readPanel(v){
    const active=catalog.db.active
    const surface=surfaces.active[active],room=history.current(active)
    if(!surface||v?.active!==active||surface.key!==v.version||room.id!==v.roomId)throw Error('请重新打开当前讨论室的关联信息')
    const p=catalog.product(active),ws=p.ws
    const gitAvailable=await repository(p)
    if(gitTools.has(v.tool)){
      if(!gitAvailable)return {gitAvailable}
      return {gitAvailable,...await gitPanel(p,surface,v)}
    }
    if(v.tool==='files')return {gitAvailable}
    if(!dataTools.has(v.tool))throw Error('未知的关联信息')
    if(v.tool==='docs'&&v.path!=null)return documentContent(space,ws,v.path)
    const {store,tasks}=catalog
    const data={gitAvailable,workstream:store.getWorkstream(ws),tasks:tasks.listTasks(ws),
      agents:store.listAgents(ws).map(({outcomeInspection,providerSessionId,...a})=>({
        ...a,pendingPermissions:[],hasOutcomeInspection:!!outcomeInspection
      }))}
    if(v.tool==='tasks')data.unreadableTasks=tasks.listUnreadable(ws)
    if(v.tool==='board'||v.tool==='graph')data.events=boardFeed(ws,room,store.listBoardEvents(ws,{limit:200}))
    if(v.tool==='docs'){
      data.docs=await space.listDocs(ws)
      data.comments=await space.listComments(ws)
    }
    return data
  }
}
