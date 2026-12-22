import { strict as assert } from 'node:assert'
import { setTimeout as sleep } from 'node:timers/promises'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { dialog } from 'electron'
import { mouse } from './verify.mjs'
import { readFileSync,mkdirSync,writeFileSync } from 'node:fs'
import { inspectProject } from './catalog.mjs'
import { trace } from './test-pilot.mjs'

async function wait(fn,message){
  for(let n=0;n<120;n++){if(await fn())return;await sleep(70)}
  throw Error(message)
}
export async function verifyB({floats,win,room,catalog,input,voiceHost,scene,surfaces,current,activate}){
  const wc=win.webContents
  const ui=code=>wc.executeJavaScript(code)
  await input('voice',false)
  await ui("window.room.call('save-asr',{provider:'local'})")
  for(const product of ['web','desktop']){
    await activate(product)
    const r=room(),n=r.turns.length
    await wait(()=>ui("state.active==="+JSON.stringify(product)+"&&state.ready&&!state.importing&&state.asr.enabled"),'room and microphone ready')
    const dock=floats.dock.webContents
    await ui("setSide('')")
    await wait(async()=>floats.dock.getVisible()&&await dock.executeJavaScript("!document.body.classList.contains('chat')&&state.enabled&&!hold.disabled&&hold.offsetWidth>0"),'floating microphone control')
    await dock.executeJavaScript("new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))")
    await mouse(dock,'#hold')
    await wait(async()=>{
      const [count,reason]=await ui("[press?.count,$('partial').textContent]")
      if(!count&&reason&&!reason.startsWith('正在'))throw Error('Microphone input · '+reason)
      return count>5
    },'no PCM from test device')
    await sleep(600)
    console.log('Recording',await dock.executeJavaScript("[state.recording,state.level,Math.max(...envelope.levels),wave.width]"),voiceHost.stream.live?.peak)
    await wait(()=>dock.executeJavaScript("!document.querySelector('.listening').hidden&&envelope.levels.some(v=>v>0)"),'no voice waveform')
    writeFileSync(join(process.env.ROOM_QA_DIR,'shell-voice.png'),(await dock.capturePage()).toPNG())
    await mouse(dock,'#finish')
    await ui("release('click')")
    await wait(()=>r.turns[n]?.status==='complete','no voice result')
    assert.equal(r.turns.length,n+1)
    assert.equal(r.turns[n].source,'voice')
    assert.equal(r.turns[n].memberId,catalog.product(product).main)
    if(current().focus)await wait(()=>r.turns[n].painted,'voice highlight')
    await mouse(dock,'#hold')
    await wait(()=>ui('press?.count>1'),'no second input')
    await ui("setSide('chat')")
    await wait(()=>ui("!$('chatRecording').hidden&&$('chatWave').width>0"),'active recording in sidebar')
    await ui("setSide('info')")
    await wait(()=>dock.executeJavaScript("state.recording&&!document.body.classList.contains('chat')"),'active recording in product')
    await ui("setSide('chat')")
    await mouse(wc,'#chatCancel')
    await sleep(200)
    assert.equal(voiceHost.stream.live,null)
    assert.equal(r.turns.length,n+1)
  }
  console.log('B1 fake microphone, worklet, release, duplicate, cancel OK')
  await activate('web')
  if(!current().focus){
    await input('mode','area')
    await mouse(surfaces.active.web.panel.webContents,'.total',true)
    await wait(()=>current().focus,'focus')
  }
  if(process.env.ROOM_LOCAL_ASR){
    const file=join(catalog.folder,'sample')
    execFileSync('say',['-v','Tingting','-o',file+'.aiff','合计金额是怎么计算的？'])
    execFileSync('afconvert',['-f','WAVE','-d','LEF32@16000','-c','1',file+'.aiff',file+'.wav'])
    const wav=readFileSync(file+'.wav'),pcm=wav.subarray(wav.indexOf('data')+8)
    const n=room().turns.length,stream=voiceHost.stream
    const id=stream.start(scene(),'qa-local')
    let seq=0
    for(let offset=0;offset<pcm.length;offset+=2560){
      const block=Uint8Array.from(pcm.subarray(offset,offset+2560))
      stream.frame(id,seq++,block.buffer)
    }
    await stream.finish(id,seq)
    await wait(()=>room().turns[n]?.painted,'local ASR result and focus')
    assert.match(room().turns[n].question,/合计.*计算/)
    console.log('Local Mac speech → selected focus → test pilot OK')
  }
  if(current().focus){
    const n=room().turns.length
    await ui("window.room.send('ask',{...submitData(),review:true,question:'如何计算？'})")
    await wait(()=>room().turns[n]?.status==='complete','review')
    assert.ok(room().turns[n].review.answer)
    assert.ok(trace.at(-1).context.reviewEvidence)
  }
  await verifyTeam({catalog,room,voiceHost,scene,ui,activate,current,surfaces,input,wc})
  const fixture=join(catalog.folder,'vite-test')
  mkdirSync(join(fixture,'src'),{recursive:true})
  writeFileSync(join(fixture,'index.html'),'<html><head></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>')
  writeFileSync(join(fixture,'src/main.jsx'),"import {createRoot} from 'react-dom/client';createRoot(document.getElementById('root')).render(<button>测试产物</button>)")
  execFileSync('git',['init','-q'],{cwd:fixture})
  execFileSync('git',['add','index.html','src/main.jsx'],{cwd:fixture})
  const info=inspectProject(fixture)
  const a=catalog.prepare(info,{project:'tickets',title:'测试产物'})
  // Stub the OS directory picker only. Use the actual dialog, confirmation,
  // import token, project creation and navigation code for the other project.
  const picker=dialog.showOpenDialog
  try{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths:[fixture]})
    await ui("$('add').click();document.querySelector('#creation .pickDirectory').click()")
    await wait(()=>ui("!$('creationConfirm').disabled&&!!document.querySelector('#creation .sourceConsent')"),'import preview')
    await ui("document.querySelector('#creation [aria-label=项目名称]').value='另一个项目';document.querySelector('#creation [aria-label=首个产物名称]').value='测试产物';$('creationConfirm').click()")
    await wait(()=>ui("!$('creation').open&&!state.importing"),'new project confirmation')
  }finally{dialog.showOpenDialog=picker}
  const b=catalog.product(catalog.db.active)
  assert.equal(catalog.db.projects.find(g=>g.id===b.project).name,'另一个项目')
  assert.equal(b.source,false)
  const activity=wc.mainFrame.frames.find(f=>f.url.endsWith('/panel.html'))
  await ui("setSide('info')")
  await wait(()=>ui("!!document.querySelector('.toolItem[data-tool=changes]:enabled')"),'Git project tools enabled')
  await ui("document.querySelector('.toolItem[data-tool=changes]').click()")
  await wait(()=>activity.executeJavaScript("!!document.querySelector('.repo section button')"),'staged Git files')
  await activity.executeJavaScript("document.querySelector('.repo section button').click()")
  await wait(()=>activity.executeJavaScript("!!document.querySelector('.repo-diff pre.add')"),'original Git content')
  await ui("document.querySelector('.toolItem[data-tool=worktrees]').click()")
  await wait(()=>activity.executeJavaScript("!!document.querySelector('[data-tool=worktrees] section')"),'worktree list')
  await ui("setSide('')")
  console.log('Project import dialog, Git diff and worktrees OK')
  assert.notEqual(a.ws,b.ws)
  assert.equal(a.latest,b.latest)
  await activate(a.id)
  assert.equal(await surfaces.active[a.id].panel.webContents.executeJavaScript('document.querySelector("button").textContent'),'测试产物')
  await input('mode','area')
  await mouse(surfaces.active[a.id].panel.webContents,'button',true)
  await wait(()=>current().focus,'React component')
  assert.equal(current().focus.items[0].locations[0].file,'src/main.jsx')
  assert.ok(!current().focus.items[0].locations[0].candidate)
  const id=room().id
  await input('version','save')
  await activate(b.id)
  assert.notEqual(room().id,id)
  assert.notEqual(surfaces.active[a.id].panel,surfaces.active[b.id].panel)
  assert.equal(surfaces.rows[b.id].length,1)
  await activate(a.id)
  assert.equal(room().id,id)
  assert.equal(surfaces.rows[a.id].length,2)
  console.log('B2.1 isolated projects and compiled React product OK')
  await verifyComposer({win,ui,room,catalog,voiceHost})

}

async function verifyTeam({catalog,room,voiceHost,scene,ui,activate,current,surfaces,input,wc}){
  const r=room(), start=r.turns.length
  const send=question=>ui("(()=>{$('question').value="+JSON.stringify(question)+";updateSend();$('ask').click()})()")
  const voice=async text=>{
    voiceHost.samples.push(text)
    const s=voiceHost.stream,id=s.start(scene(),'qa')
    s.frame(id,0,new Float32Array(3100).fill(.1).buffer)
    await s.finish(id,1)
  }
  const members=catalog.product('web').members
  await voice('阿澈看布局延迟测试，小屿核算价格延迟测试')
  await wait(()=>r.turns[start]?.jobs?.every(j=>j.delivery==='accepted'),'two visual sessions')
  const [design,dev]=r.turns[start].jobs
  assert.notEqual(design.threadId,dev.threadId)
  assert.equal(design.stats.images,1)
  assert.equal(dev.stats.images,1)
  assert.ok(dev.stats.codeCount&&design.stats.codeCount)
  assert.equal(design.memberId,members.design.id)
  assert.equal(dev.memberId,members.dev.id)
  await voice('小屿，先只查第三张')
  await wait(()=>dev.revision===2,'steer')
  assert.equal(design.revision,1)
  await voice('阿澈，停一下')
  await wait(()=>design.status==='cancelled','targeted cancel')
  await wait(()=>dev.status==='complete','other member finishes')
  assert.equal(catalog.tasks.readTask(catalog.product('web').ws,dev.taskId).status,'done')
  assert.equal(catalog.tasks.readTask(catalog.product('web').ws,design.taskId).status,'canceled')
  await send('我同意阿澈的意见')
  await wait(()=>r.turns.at(-1).jobs?.[0].handle==='main'&&r.turns.at(-1).answer,'default routing')
  assert.ok(trace.at(-1).context.team.changes.some(change=>change[1].includes('第三张')))
  const count=r.turns.length
  await voice('小雨，计算一下')
  await wait(()=>r.draft,'uncertain name')
  assert.equal(r.turns.length,count)
  await input('dismiss-draft',r.draft.id)
  await ui("document.querySelector('#avatars .design').click()")
  await send('核对一下文案')
  await wait(()=>r.turns.length>count&&r.turns.at(-1).answer,'avatar')
  assert.equal(r.turns.at(-1).memberId,members.design.id)
  await wait(()=>ui("!recipient.to"),'recipient reset')
  await send('请安排分工')
  await wait(()=>r.turns.at(-1).jobs?.[0]?.assignments?.length===2,'propose')
  await wait(()=>ui("[...document.querySelectorAll('button')].some(b=>b.textContent==='确认分工并发送本选区')"),'proposal control')
  await ui("[...document.querySelectorAll('button')].find(b=>b.textContent==='确认分工并发送本选区').click()")
  await wait(()=>r.turns.at(-1).jobs?.length===2&&r.turns.at(-1).status==='complete','dispatch')
  const panel=wc.mainFrame.frames.find(f=>f.url.endsWith('/panel.html'))
  await ui("setSide('info');document.querySelector('.toolItem[data-tool=board]').click()")
  // The Board virtualizes rows. Filter using its own search control so a
  // public turn is discoverable even when it has scrolled offscreen.
  await wait(async()=>await ui("!$('toolFrame').hidden")&&
    await panel.executeJavaScript("!!document.querySelector('[data-tool=board] .swarm-search input')"),'board search')
  await panel.executeJavaScript(`(()=>{
    const box=document.querySelector('[data-tool=board] .swarm-search input')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(box,'我同意阿澈的意见')
    box.dispatchEvent(new Event('input',{bubbles:true}))
  })()`)
  await wait(()=>panel.executeJavaScript("document.body.innerText.includes('我同意阿澈的意见')"),'discussion in board')
  await ui("document.querySelector('.toolItem[data-tool=agents]').click()")
  await wait(()=>panel.executeJavaScript("!!document.querySelector('.ws-agent-title')"),'agent panel')
  await panel.executeJavaScript("[...document.querySelectorAll('.ws-agent-title')].find(el=>el.textContent.includes('小屿')).click()")
  await wait(()=>ui("side==='chat'&&recipient.to===state.members.find(m=>m.handle==='dev').id"),'agent from panel')
  await ui('choose()')
  await send('@小屿 延迟测试核对价格')
  await wait(()=>r.turns.at(-1).delivery==='accepted'&&r.turns.at(-1).status==='pending','background run')
  const bg=r.turns.at(-1)
  await activate('desktop')
  await wait(()=>bg.status==='complete','background result')
  assert.ok(!bg.painted)
  assert.ok(!room().turns.some(t=>t.id===bg.id))
  console.log('B2.2/B2.3 multi-recipient, per-member evidence, steer, stop, ambiguity, avatar, coordinator and background OK')
  if(process.env.ROOM_LOCAL_ASR){
    const f=join(catalog.folder,'call-by-role')
    execFileSync('say',['-v','Tingting','-o',f+'.aiff','开发助手，请核算三张门票。'])
    execFileSync('afconvert',['-f','WAVE','-d','LEF32@16000','-c','1',f+'.aiff',f+'.wav'])
    const wav=readFileSync(f+'.wav'),pcm=wav.subarray(wav.indexOf('data')+8)
    const n=room().turns.length,stream=voiceHost.stream
    const id=stream.start(scene(),'qa-local')
    let seq=0
    for(let offset=0;offset<pcm.length;offset+=2560)stream.frame(id,seq++,Uint8Array.from(pcm.subarray(offset,offset+2560)).buffer)
    await stream.finish(id,seq)
    await wait(()=>room().turns[n]?.status==='complete','local voice routing')
    console.log('Local speech role routing',room().turns[n].question,room().turns[n].jobs[0].name)
    assert.equal(room().turns[n].memberId,catalog.product('desktop').members.dev.id)
  }
  const projects=catalog.products()
  assert.notEqual(projects[0].workspace,projects[1].workspace)
  for(const [i,base] of ['web','desktop'].entries()){
    await activate(base)
    await wait(()=>ui("state.active==='"+base+"'&&!state.importing"),'room base ready')
    await ui(`document.querySelector('.newDiscussion[data-project="${projects[i].id}"]').click();document.querySelector('#creationBody input').value='体验讨论室';document.querySelector('#creationConfirm').click()`)
    await wait(()=>room().kind.startsWith('d-'+base+'-'),'new demo '+base)
    const id=room().kind
    await wait(()=>ui("state.active==="+JSON.stringify(id)+"&&!state.importing&&!$('creation').open"),'new room committed')
    assert.equal(room().turns.length,0)
    assert.notEqual(catalog.product(id).ws,catalog.product(base).ws)
    assert.notEqual(surfaces.active[id].path,surfaces.active[base].path)
    assert.equal(surfaces.active[id].isolated,base==='desktop')
    assert.ok(current().ready)
    await input('version','save')
    assert.equal(surfaces.rows[id].length,2)
    await activate(base)
    await wait(()=>ui("state.active==="+JSON.stringify(base)+"&&!state.importing&&!$('creation').open"),'product tree restored')
  }
  // Exercise a non-active project. Opening the dialog must not navigate away.
  const group=projects[0].id
  await ui(`document.querySelector('.newDiscussion[data-project="${group}"]').click()`)
  assert.equal(room().kind,'desktop')
  assert.equal(await ui("document.querySelector('#creationBody select').value"),'web')
  await ui("endCreation()")
  for(let i=1;i<=5;i++)catalog.createFromView({project:group,base:'web',title:'讨论 '+i},surfaces)
  await input('init')
  const list='.roomList[data-project="'+group+'"]'
  await wait(()=>ui(`!!document.querySelector('${list} .showMore')`),'older rooms')
  const visible=()=>ui(`[...document.querySelectorAll('${list} .roomItem:not([hidden])')].map(b=>b.textContent)`)
  assert.deepEqual(await visible(),['讨论 5','讨论 4','讨论 3','讨论 2','讨论 1'])
  await ui(`document.querySelector('${list} .showMore').click()`)
  assert.equal((await visible()).length,7)
  console.log('Independent ticket and desktop project folders, new rooms, latest five, expand and points OK')
}

async function verifyComposer({win,ui,room,catalog,voiceHost}){
  const wc=win.webContents
  const original=win.getContentSize()
  await wait(()=>ui("state.roomId==="+JSON.stringify(room().id)+"&&!state.importing&&state.ready&&state.mode==='operate'"),'composer room mounted')
  await ui("setSide('chat')")
  await mouse(wc,'#invite')
  await wait(()=>ui("document.querySelectorAll('#details .field').length===2"),'invitation form')
  await ui("(()=>{const [name,role]=document.querySelectorAll('#details .field');name.value='小满';role.value='测试验收';document.querySelector('#details .primary').click()})()")
  await wait(()=>ui("state.members.some(m=>m.name==='小满')"),'invite member')
  const member=Object.values(catalog.product(room().kind).members).find(m=>m.name==='小满')
  assert.ok(member)
  await ui("document.querySelector('#avatars .guest-1').click();$('question').value+='看一下附件';$('question').dispatchEvent(new Event('input'))")
  assert.equal(await ui("$('question').value"),'@小满 看一下附件')
  await ui(`(async()=>{
    const files=new DataTransfer()
    files.items.add(new File(['本轮的测试文本'],'需求.md'))
    const blob=await new Promise(resolve=>document.createElement('canvas').toBlob(resolve))
    files.items.add(new File([blob],'样图.png',{type:'image/png'}))
    $('filePicker').files=files.files
    $('filePicker').dispatchEvent(new Event('change'))
  })()`)
  await wait(()=>ui("!composer.loading"),'read attachments')
  assert.equal(await ui("composer.files.length"),2,await ui("$('partial').textContent"))
  await ui("$('approval').value='confirm';$('approval').dispatchEvent(new Event('change'))")
  await wait(()=>room().approval==='confirm','set approval')
  win.setContentSize(1024,680)
  await sleep(350)
  assert.ok(await ui("$('composeBar').scrollWidth<=$('composeBar').clientWidth&&$('ask').getBoundingClientRect().right<$('inputBox').getBoundingClientRect().right"))
  writeFileSync(join(process.env.ROOM_QA_DIR,'shell-compact.png'),(await wc.capturePage()).resize({scaleFactor:1,width:win.getContentSize()[0]}).toPNG())
  win.setContentSize(...original)
  const originalDialog=dialog.showMessageBox
  const n=room().turns.length
  const confirmations=[]
  try{
    dialog.showMessageBox=async(_win,options)=>{
      confirmations.push(options)
      return {response:confirmations.length===1?0:1}
    }
    await ui("$('ask').click()")
    await wait(()=>confirmations.length===1,'confirm dialog')
    assert.equal(room().turns.length,n)
    assert.match(confirmations[0].message,/小满/)
    assert.match(confirmations[0].detail,/需求.md/)
    assert.equal(await ui("composer.files.length"),2)
    await ui("$('ask').click()")
    await wait(()=>room().turns[n]?.status==='complete','attachment sent')
    assert.equal(confirmations.length,2)
    const t=room().turns[n]
    assert.equal(t.memberId,member.id)
    assert.equal(trace.at(-1).context.materials[0].text,'本轮的测试文本')
    assert.equal(trace.at(-1).opts.attachments.at(-1).name,'样图.png')
    assert.equal(t.materials.length,2)
    assert.ok(!JSON.stringify(t).includes('本轮的测试文本'))
    await wait(()=>ui("!composer.files.length&&!$('question').value"),'clean after submission')
    await ui("$('approval').value='auto';$('approval').dispatchEvent(new Event('change'))")
    await wait(()=>room().approval==='auto','reset approval')
    await ui("document.querySelector('#avatars .design').click();$('chatMic').click()")
    await wait(async()=>voiceHost.stream.live?.peak>0.001&&await ui("press?.count>8&&!$('chatRecording').hidden"),'chat microphone signal')
    await sleep(280)
    await mouse(wc,'#chatFinish')
    await wait(()=>room().turns[n+1]?.status==='complete','chat recording sent')
    assert.equal(room().turns[n+1].jobs[0].handle,'design')
    assert.equal(confirmations.length,2)
  }finally{dialog.showMessageBox=originalDialog}
  console.log('COMPOSER PASS · narrow width, invitations, approval, image, text and voice')
}
