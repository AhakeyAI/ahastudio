import { projectContext } from './sources.mjs'
import { BrowserWindow } from 'electron'
import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import { writeFileSync,statSync } from 'node:fs'
import { join } from 'node:path'
import { speak } from './speech.mjs'
import { parseReply } from './agent.mjs'
import { trace } from './test-pilot.mjs'
import { History } from './history.mjs'
const out=name=>join(process.env.ROOM_QA_DIR,name)
const screenshot=async(wc,name)=>writeFileSync(out(name+'.png'),(await wc.capturePage()).toPNG())
async function wait(check,label,timeout=18000) {
  for (let i=0;i<timeout/100;i++) {
    if (await check()) return
    await sleep(100)
  }
  throw Error('Timeout: '+label)
}
export async function mouse(wc,selector,area=false) {
  const rect=await wc.executeJavaScript('document.querySelector('+JSON.stringify(selector)+')?.getBoundingClientRect().toJSON()')
  assert.ok(rect,'Missing '+selector)
  const at=f=>({x:Math.round(rect.x+rect.width*f),y:Math.round(rect.y+rect.height*f)})
  const start=at(area ? .04 : .5),end=at(area ? .96 : .5)
  wc.focus()
  wc.sendInputEvent({type:'mouseMove',...start})
  wc.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...start})
  if(area) wc.sendInputEvent({type:'mouseMove',modifiers:['leftButtonDown'],...end})
  wc.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...end})
  await sleep(420)
}
export async function desktopTest(win,action) {
  const wc=win.webContents
  if (action==='snap') {await screenshot(wc,'desktop');return true}
  if (action==='escape') {
    wc.sendInputEvent({type:'keyDown',keyCode:'Escape'})
    wc.sendInputEvent({type:'keyUp',keyCode:'Escape'})
    return true
  }
  await mouse(wc,'.wl-action:nth-child(2)',action==='area')
  await screenshot(wc,'desktop-'+action)
  return wc.executeJavaScript('!!document.querySelector(\'[role="dialog"],dialog[open],[data-radix-portal]\')')
}
export async function verify({surfaces,floats,win,view,current,desktop:panel,input,history,room,agent}) {
  const wc=view.webContents
  const ui=code=>win.webContents.executeJavaScript(code)
  const dock=code=>floats.dock.webContents.executeJavaScript(code)
  const choose=async key=>{
    if(await ui("side==='chat'")){
      const target=JSON.stringify(key)
      await wait(()=>ui("!$('chatVersion').disabled&&[...$('chatVersion').options].some(v=>v.value==="+target+")"),'sidebar versions available')
      await ui("$('chatVersion').value="+target+";$('chatVersion').dispatchEvent(new Event('change'))")
      return wait(()=>ui("!$('chatVersion').disabled&&$('chatVersion').value==="+target),'sidebar version switch',37000)
    }
    await wait(()=>dock('Array.from(document.getElementById("version").options).some(o=>o.value==='+JSON.stringify(key)+') && !document.getElementById("version").disabled'),'version menu hydrated')
    await dock('document.getElementById("version").value='+JSON.stringify(key)+';document.getElementById("version").dispatchEvent(new Event("change"))')
    await wait(async()=>{if(current().error) throw Error(current().error);return dock('!document.getElementById("version").disabled && document.getElementById("version").value==='+JSON.stringify(key))},'switch '+key,37000)
  }
  const ask=async question=>{
    const count=room().turns.length
    await ui('document.getElementById("question").value='+JSON.stringify(question)+';document.getElementById("question").dispatchEvent(new Event("input"))')
    await button('ask')
    await wait(()=>room().turns.length>count && room().turns.at(-1).status!=='pending','answer')
    assert.equal(room().turns.at(-1).status,'complete',room().turns.at(-1).error)
    return room().turns.at(-1)
  }
  const state=()=>({note:current().note,label:current().focus?.label,error:current().error})
  const ready=async()=>{await wait(()=>current().ready,'ready');console.log(state())}
  const button=async id=>{
    if(id==='area'&&await ui("side==='chat'"))id='chatArea'
    await (id==='area'?floats.dock.webContents:win.webContents).executeJavaScript('document.getElementById("'+id+'").click()');await sleep(150)}
  const value=()=>wc.executeJavaScript('document.getElementById("total").textContent')
  const pick=async(id,selector)=>{
    await button(id)
    assert.equal(current().mode,id)
    await mouse(wc,selector,id==='area')
    await wait(()=>current().mode==='operate','selection')
    console.log(state())
    assert.ok(current().focus)
  }
  const reload=async()=>{
    await (current()===surfaces.active.web.state?surfaces.active.web:surfaces.active.desktop).command({op:'reload'})
    await wait(()=>current().ready && current().note.includes('已重新定位'),'restore')
    console.log(state())
  }
  await ready()
  await sleep(250)
  await screenshot(win.webContents,'host')
  await screenshot(wc,'web')
  await pick('area','header span')
  assert.equal(current().focus.items[0].locations[0].file,'room-a/tickets.html')
  await pick('area','#plus')
  assert.equal(await value(),'¥396')
  assert.equal(current().focus.label,'增加票数')
  await mouse(wc,'#plus')
  assert.equal(await value(),'¥594')
  await pick('area','footer')
  assert.equal(current().focus.kind,'area')
  assert.ok(current().focus.items.length>=2)
  await input('locate')
  await reload()
  assert.equal(await value(),'¥594')
  await screenshot(wc,'web-restored')
  await mouse(wc,'#minus')
  await pick('area','.total')
  assert.equal(await value(),'¥396')
  await screenshot(win.webContents,'selected')
  await ui("setSide('chat');$('planOpen').click();$('planGoal').value='仅第二张票半价，其余原价';$('planPreview').click()")
  async function planWait(id){
    await wait(async()=>{
      const result=await ui("[$('"+id+"')!=null,$('details').querySelector('.prompt')?.textContent,$('details').innerText.slice(0,120)]")
      if(result[1])throw Error('C1 '+result[1])
      return result[0]
    },id,35000)
  }
  await planWait('planGenerate')
  await ui("$('planGenerate').click()")
  await planWait('planConfirm')
  assert.ok(await ui("$('details').innerText.includes('¥495')"))
  await screenshot(win.webContents,'c1-review')
  await ui("document.querySelector('.proposal textarea').value='再核对三张价格'; [...document.querySelectorAll('.proposal button')].find(b=>b.textContent.includes('请林夏修订')).click()")
  await planWait('planConfirm')
  assert.ok(await ui("$('details').innerText.includes('第 2 版')"))
  await ui("$('planConfirm').click()")
  await wait(()=>ui("$('details').innerText.includes('已确认 · 尚未执行')"),'C1 receipt')
  assert.equal(room().proposals.length,1)
  assert.equal(await value(),'¥396')
  await ui("closeDrawer();$('planOpen').click();$('planHistory').click()")
  await wait(()=>ui("!!document.querySelector('.planRecord')"),'C1 history')
  await ui("closeDrawer();setSide('')")
  const request=(op,payload)=>ui('window.room.call('+JSON.stringify('plan-'+op)+','+JSON.stringify(payload)+')')
  const prepare=question=>request('preview',{scene:awaitScene,question,create:false,inline:true})
  let awaitScene=await ui('state.scene')
  assert.match((await prepare('第二张半价')).error,/第二张起/)
  const inline=await prepare('错误计价测试，仅第二张半价')
  const invalid=await request('generate',{revision:0,id:inline.changeId,feedback:''})
  assert.match(invalid.error,/候选.*验收/)
  assert.ok((await request('confirm',{id:inline.changeId,revision:1,hash:'0'.repeat(64)})).error)
  assert.equal(room().proposals.length,1)
  await input('sources',false)
  await wait(()=>ui('!state.codeEnabled'),'C1 source disabled')
  awaitScene=await ui('state.scene')
  assert.match((await prepare('仅第二张半价')).error,/未授权/)
  await input('sources',true)
  await wait(()=>ui('state.codeEnabled'),'C1 source enabled')
  assert.ok((await request('generate',{revision:1,id:inline.changeId,feedback:''})).error)
  console.log('ROOM C1 PASS · pricing, revision, confirmation, history, inline, failure and source revocation')
  writeFileSync(out('crop.png'),Buffer.from(current().focus.image.split(',')[1],'base64'))
  assert.throws(()=>parseReply('{"targetId":"other","say":"这里"}',current().focus.items))
  await input('voice',false)
  const v=surfaces.active.web
  const files=surfaces.archive.open('web',v.id).files
  const ticket='room-a/tickets.html'
  files.set(ticket,Buffer.from(files.get(ticket).toString().replaceAll('198','150')))
  const other=surfaces.archive.capture('web',files)
  surfaces.refresh('web')
  await input('voice',false)
  await choose(other.id)
  const older=surfaces.active.web
  assert.equal(await older.panel.webContents.executeJavaScript('document.querySelector("#total").textContent'),'¥300')
  assert.equal(current().focus?.buildId,other.id,current().note)
  assert.ok(older.index.projectContext(current().focus.items,'合计怎么实现','web').some(e=>e.code.includes('150*n')))
  await mouse(older.panel.webContents,'#plus')
  await choose(v.id)
  assert.equal(await value(),'¥396')
  assert.equal(current().focus.label,'合计')
  await dock("document.getElementById('version').value='save';document.getElementById('version').dispatchEvent(new Event('change'))")
  await wait(()=>surfaces.rows.web.some(row=>row.scene),'saved point')
  const point=surfaces.rows.web.find(row=>row.scene)
  await choose(point.key)
  assert.equal(current().focus.label,'合计')
  await mouse(surfaces.active.web.panel.webContents,'#plus')
  await choose(v.id)
  assert.equal(await value(),'¥396')
  assert.equal(await ui('!!document.getElementById("code")'),false)
  await input('sources',false)
  await button('options')
  await button('inspect')
  await wait(()=>ui("document.getElementById('details').innerText.includes('关闭源码访问')"),'sources off')
  await button('back')
  await input('sources',true)
  console.log('Web version switch and source isolation OK')
  const first=await ask('合计是怎么计算的？')
  const follow=await ask('那两张呢？')
  assert.equal(first.threadId,follow.threadId)
  await wait(async()=>await floats.dock.webContents.executeJavaScript("document.getElementById('text').textContent")===follow.answer,'latest reply only')
  assert.equal(first.stats.images,1)
  assert.equal(follow.stats.images,0)
  assert.equal(follow.stats.codeCount,0)
  assert.ok(follow.stats.chars<300)
  await history.documents.flush()
  const saved=new History(history.folder,history.documents)
  assert.equal(saved.page(saved.current('web')).rows.length,2)
  assert.equal(saved.page(saved.current('web'),'两张').rows.length,1)
  assert.ok(saved.page(saved.current('web')).rows[0].image)
  await agent.close()
  const resumed=await ask('再次确认')
  assert.equal(first.threadId,resumed.threadId)
  assert.ok(trace.some(t=>t.resumed))
  await input('clear')
  assert.ok(!current().focus)
  await input('quote',first.id)
  assert.ok(current().focus)
  const cited=await ask('从这里继续')
  assert.equal(cited.replyTo,first.id)
  await wait(()=>cited.painted,'quoted selection highlight')
  await screenshot(win.webContents,'discussion')
  console.log('History, reuse, recall and resume OK',first.stats.chars,follow.stats.chars)
  await mouse(wc,'#plus')
  await wait(()=>!current().focus,'stale price cleared')
  await mouse(wc,'#minus')
  await pick('area','.total')
  await button('desktop')
  await wait(()=>panel.getVisible(),'desktop product active',36000)
  const desktop=action=>desktopTest(panel,action)
  const isEmbedded=()=>{
    assert.equal(BrowserWindow.getAllWindows().length,1)
    assert.ok(win.contentView.children.includes(panel))
    assert.equal(panel.getVisible(),true)
    assert.equal(view.getVisible(),false)
    assert.deepEqual(view.getBounds(),panel.getBounds())
  }
  await ready()
  await sleep(750)
  isEmbedded()
  await ui("setSide('chat')")
  await sleep(300)
  await mouse(win.webContents,'#question')
  isEmbedded()
  await desktop('snap')
  {
    const action='area'
    await button(action)
    await wait(()=>current().mode===action,'mode')
    assert.equal(await desktop(action),false,'unexpected dialog')
    await wait(()=>current().focus?.kind===action,'desktop '+action)
    assert.match(current().focus.label,/新建单 Agent 对话/)
    await input('locate')
    await reload()
  }
  const contents=panel.webContents
  async function selectRegion(selector) {
    const previous=current().focus?.token
    await button('area')
    await mouse(contents,selector,true)
    await wait(()=>current().focus && current().focus.token!==previous,'area '+selector)
    const {items}=current().focus
    console.log('Mapped',items.map(i=>[i.label,i.locations.map(l=>l.file.split('/').pop()+':'+l.line)]))
    assert.ok(items[0].locations.length)
    return items
  }
  const text=await selectRegion('.wl-subtitle')
  assert.match(text[0].locations[0].file,/WorkspaceLanding/)
  assert.ok(projectContext(text,'这行字的字号和颜色？').some(e=>e.file.endsWith('launcher.css') && e.code.includes('.wl-subtitle')))
  assert.equal(await desktop('normal'),true,'expected normal dialog')
  const tabs=await selectRegion('.ncm-tabs [role=tablist]')
  const left=tabs.find(t=>t.label.includes('编排'))
  assert.equal(tabs.length,2)
  assert.ok(left.locations.some(l=>l.file.endsWith('NewConversationModal.tsx')))
  assert.ok(left.locations.some(l=>l.file.endsWith('Tabs.tsx')))
  assert.equal(left.selected,'false')
  const question='左侧编排是什么功能，是怎么实现的'
  const excerpts=projectContext(tabs,question)
  for (const symbol of ['transport.createWorkstream','transport.ensureOrchestrator','ensureOrchestratorSession','agentSessions.create']) {
    assert.ok(excerpts.some(e=>e.code.includes(symbol)),symbol)
  }
  await ui("setSide('chat')")
  await sleep(300)
  await mouse(win.webContents,'#question')
  isEmbedded()
  assert.equal(await contents.executeJavaScript("!!document.querySelector('[role=dialog]')"),true)
  assert.equal(await win.webContents.executeJavaScript('document.activeElement.id'),'question')
  await win.webContents.executeJavaScript('document.getElementById("question").value='+JSON.stringify(question))
  await button('options')
  await button('inspect')
  await wait(()=>ui("document.querySelectorAll('#details pre').length>1"),'source preview')
  await button('back')
  await input('voice',false)
  const reply=await ask(question)
  assert.equal(reply.targetId,left.id)
  assert.notEqual(reply.threadId,first.threadId)
  assert.ok(reply.refs.length)
  await wait(()=>reply.painted,'desktop agent highlight')
  await wait(()=>ui("document.querySelectorAll('#messages pre').length>1"),'citations')
  await desktop('snap')
  await screenshot(win.webContents,'desktop-history')
  const originalPanel=surfaces.active.desktop
  const snapshot=surfaces.archive.open('desktop',originalPanel.id).files
  const landing='src/components/launcher/WorkspaceLanding.tsx'
  snapshot.set(landing,Buffer.from(snapshot.get(landing).toString().replace('新建单 Agent 对话','历史单 Agent 对话')))
  const past=surfaces.archive.capture('desktop',snapshot)
  surfaces.refresh('desktop')
  await input('voice',false)
  await choose(past.id)
  const archived=surfaces.active.desktop
  console.log('Archived view',current().note)
  await screenshot(archived.panel.webContents,'archived')
  assert.ok(await archived.panel.webContents.executeJavaScript('document.body.textContent.includes("历史单 Agent 对话")'))
  assert.ok(archived.isolated)
  assert.equal(current().focus?.buildId,past.id,current().note)
  await choose(originalPanel.id)
  assert.equal(await contents.executeJavaScript("!!document.querySelector('[role=dialog]')"),true)
  assert.equal(current().focus.token,reply.focusRef)
  console.log('Electron version switch and original dialog OK')
  console.log('Local reply contract and green highlight OK (no model)')
  await desktop('escape')
  await button('web')
  assert.equal(current().focus.label,'合计')
  assert.equal(room().turns.length,4)
  const original=room().id
  await ui("setSide('chat')")
  await input('new')
  assert.notEqual(room().id,original)
  assert.equal(room().turns.length,0)
  await input('switch',original)
  assert.equal(room().turns.length,4)
  await input('recall',first.id)
  assert.equal(current().focus.label,'合计')
  await input('pin',first.id)
  const n=trace.length
  assert.equal(history.page(room(),'两张').rows.length,1)
  assert.ok(await ui("!$('search')&&!$('filter')&&!$('new')"))
  assert.equal(trace.length,n)
  const compact=await ask('压缩测试')
  const after=await ask('继续')
  assert.equal(after.threadId,compact.threadId)
  assert.equal(after.maintenance,'compact')
  assert.equal(after.delivery,'accepted')
  assert.equal(trace.at(-1).context.recovery.pinned[0][0],first.question)
  await ui('document.getElementById("question").value="延迟测试";document.getElementById("question").dispatchEvent(new Event("input"))')
  await button('ask')
  await button('ask')
  await wait(()=>room().turns.at(-2).status==='cancelled'&&room().turns.at(-1).action?.receipt==='已停止','cancel')
  await sleep(1350)
  assert.equal(room().turns.at(-2).status,'cancelled')
  assert.equal(trace.filter(i=>i.opts?.prompt==='延迟测试').length,1)
  console.log('Search, pin, compaction and cancel OK')
  console.log('Web + Electron OK')
  await speak('您好，您选中的是合计金额。',out('verify.aiff'))
  assert.ok(statSync(out('verify.aiff')).size>2000)
  console.log('Chinese speech OK')
}
