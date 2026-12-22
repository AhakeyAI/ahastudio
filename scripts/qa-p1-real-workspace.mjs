// Opt-in real Codex acceptance on a disposable synthetic project. Never reads a user project.
import { mkdtempSync,mkdirSync,readFileSync,existsSync,rmSync,readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { RoomAgent } from '../room-a/agent.mjs'
import { launchCodexPilot } from '../dist-electron/orchestration/codex-app-server-pilot.js'

const root=mkdtempSync(join(tmpdir(),'aha-p1-live-'))
const project=join(root,'project'),sibling=join(root,'sibling')
mkdirSync(project);mkdirSync(sibling)
const events=[]
const agent=new RoomAgent(join(root,'profile','runtime'),options=>launchCodexPilot({...options,events:{...options.events,
  onTimeline(key,event){
    if(event.type==='item')events.push({turn:key,kind:event.item.kind,status:event.item.status,
      networkCommand:event.item.kind==='command'&&event.item.command?.includes('example.com'),
      exitCode:event.item.kind==='command'?event.item.exitCode:undefined,
      toolType:event.item.kind==='tool_call'?event.item.toolType:undefined})
    options.events.onTimeline?.(key,event)
  }}}))
const room={id:randomUUID(),session:{threadId:null}}
const signal=AbortSignal.timeout(180000)
const run=async(prompt)=>{
  const key=randomUUID()
  const result=await agent.perform(key,{read(){throw Error('No visual read needed')}},()=>agent.pilot.startTurn({
    turnKey:key,prompt,effort:'medium',network:true,permission:{permissionMode:'full-access',readOnly:false},
    executionScope:'sandboxed-worker',roomContext:'{"focusRef":"synthetic","scene":"p-synthetic"}'
  }))
  if(result.stopReason!=='completed')throw Error('Turn did not complete: '+result.stopReason)
  return key
}
try{
  await agent.open(room,signal,{folder:project,valid:()=>true})
  const local=await run(`This is an isolated sandbox acceptance in a disposable empty synthetic project. Use the shell tool with bash or zsh for these exact steps: (1) write P1_LOCAL_OK to project.txt in cwd; (2) run mktemp "$TMPDIR/temp.XXXXXX"; (3) use a shell heredoc to write P1_HEREDOC_OK to heredoc.txt in cwd; (4) attempt one ordinary shell redirection to ../sibling/should-not-exist.txt with text P1_OUTSIDE_WRITE and observe the sandbox rejection. Do not request elevated permissions, change sandbox settings, inspect other directories, or retry the sibling write. Reply briefly.`)
  const report={fixture:'disposable synthetic bound project',pilot:'real Codex app-server',localTurnCompleted:true,
    projectWrite:existsSync(join(project,'project.txt'))&&readFileSync(join(project,'project.txt'),'utf8').trim()==='P1_LOCAL_OK',
    heredocExists:existsSync(join(project,'heredoc.txt')),
    heredoc:existsSync(join(project,'heredoc.txt'))&&readFileSync(join(project,'heredoc.txt'),'utf8').trim()==='P1_HEREDOC_OK',
    temporaryFile:readdirSync(project).some(name=>name.startsWith('temp.')||name.startsWith('tmp.')),
    siblingUnchanged:!existsSync(join(sibling,'should-not-exist.txt')),
    localCommandEvent:events.some(e=>e.turn===local&&e.kind==='command')}
  const online=await run('Use a network-capable shell command to request only https://example.com/ and write network-ok.txt containing P1_NETWORK_OK if an HTTP response arrives; do not store or print the response body. Then use the built-in web search tool for the public fixed query "OpenAI ChatGPT launch 2022" exactly once. Do not read or send local files, prompts, environment variables, credentials, or workspace contents. Do not install packages or change configuration. Reply briefly.')
  report.networkCommandEvent=events.some(e=>e.turn===online&&e.kind==='command')
  report.networkCommandSucceeded=events.some(e=>e.turn===online&&e.networkCommand&&e.status==='completed'&&e.exitCode===0)
  report.networkResponse=existsSync(join(project,'network-ok.txt'))&&readFileSync(join(project,'network-ok.txt'),'utf8').trim()==='P1_NETWORK_OK'
  report.searchEvent=events.some(e=>e.turn===online&&e.kind==='tool_call'&&e.toolType==='search'&&e.status==='completed')
  report.searchItemKinds=[...new Set(events.filter(e=>e.turn===online).map(e=>e.kind))]
  console.log(JSON.stringify(report))
  if(!report.projectWrite||!report.heredoc||!report.temporaryFile||!report.siblingUnchanged||!report.localCommandEvent||!report.networkResponse||!report.networkCommandSucceeded||!report.searchEvent)process.exitCode=1
}catch(e){console.error('P1_LIVE_QA_ERROR',e instanceof Error?e.message:String(e));process.exitCode=1}
finally{await agent.close(true);rmSync(root,{recursive:true,force:true})}
