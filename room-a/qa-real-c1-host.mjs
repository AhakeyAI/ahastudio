import {app} from 'electron'
import {join} from 'node:path'
import {writeFileSync} from 'node:fs'
import {setTimeout as sleep} from 'node:timers/promises'
import {mountRoom} from './host.mjs'
import {profile} from './profile.mjs'
import {ArtifactVersionManager} from './versions.mjs'
import {Catalog,inspectProject} from './catalog.mjs'
import {appPaths} from '../dist-electron/app-paths.js'
import {mouse} from './verify.mjs'
import {launchCodexPilot} from '../dist-electron/orchestration/codex-app-server-pilot.js'

if(process.env.ROOM_TEST!=='1'||!process.env.ROOM_QA_DIR||!process.env.ROOM_QA_PRODUCT)throw Error('需要隔离 QA 目录')
profile('embedded')
const paths=appPaths(app.getPath('userData'))
const productDir=process.env.ROOM_QA_PRODUCT
const qaCase=process.env.ROOM_QA_CASE||'title'
let productId
{
  const catalog=await Catalog.open(join(paths.profiles,'discussion','products'),new ArtifactVersionManager(process.env.ROOM_ARCHIVE),{profileRoot:join(paths.profiles,'discussion')})
  try{
    let product=catalog.db.products.find(p=>p.folder===productDir)
    if(!product&&!process.argv.includes('--reopen'))product=catalog.prepare(inspectProject(productDir),{name:'QA 合成项目',title:'QA TS 页面',source:true})
    if(!product)throw Error('重启未找到已导入产品')
    productId=product.id
    await catalog.flush()
  }finally{await catalog.close()}
}
const out=join(process.env.ROOM_QA_DIR,process.argv.includes('--reopen')?'desktop-reopen.json':'desktop-first.json')
const report={phase:process.argv.includes('--reopen')?'reopen':'first',productId}
const toolCalls=[]
const timeout=setTimeout(()=>{console.error('REAL_C1_DESKTOP_TIMEOUT');app.exit(1)},165000)
async function wait(fn,label,ms=20000){for(let n=0;n<ms/100;n++){if(await fn())return;await sleep(100)}throw Error('Timeout: '+label)}
process.on('uncaughtException',e=>{console.error(e);app.exit(1)})
await mountRoom({launchPilot:config=>launchCodexPilot({...config,roomTools:{...config.roomTools,read:(key,name,args)=>{
  const result=config.roomTools.read(key,name,args)
  if(name==='room_read_evidence')toolCalls.push({name,ids:args.ids,returned:result.map(r=>({id:r.id,file:r.file,start:r.start,end:r.end,startByte:r.startByte,endByte:r.endByte}))})
  return result
}}}),async verify(ctx){
  const wc=ctx.win.webContents,ui=code=>wc.executeJavaScript(code)
  try{
    await wait(()=>ui('state?.ready===true'),'shell ready')
    await ui('document.getElementById('+JSON.stringify(productId)+').click()')
    await wait(()=>ui('state.active==='+JSON.stringify(productId)+'&&state.ready'),'custom product ready',35000)
    if(process.argv.includes('--reopen')){
      await ui("setSide('chat');$('planOpen').click();$('planHistory').click()")
      await wait(()=>ui("document.querySelectorAll('.planRecord').length===1"),'saved proposal visible')
      await ui("document.querySelector('.planRecord').click()")
      await wait(()=>ui("$('details').innerText.includes('已确认 · 尚未执行')"),'saved review displayed')
      report.history=await ui("$('details').innerText.slice(0,1200)")
      report.sqliteRows=ctx.room().proposals.length
    const marker=qaCase==='ticket'?'第二张':qaCase==='create'?'room-change.css':'体验价'
    if(!report.history.includes(marker)||report.sqliteRows!==1)throw Error('重启回看与确认记录不一致')
    }else{
      await ui("setSide('info')")
      await mouse(wc,'#addTool')
      await mouse(wc,'.toolItem[data-tool=files]')
      await wait(()=>ui("!$('library').hidden"),'Files tool')
      await wait(()=>ui("!!document.querySelector('.pf-branch summary')"),'source folder')
      await mouse(wc,'.pf-branch summary')
      await wait(()=>ui("[...document.querySelectorAll('.pf-leaf')].some(x=>x.title==='src/main.ts')"),'file tree')
      await mouse(wc,'.pf-leaf[title="src/main.ts"]')
      await wait(()=>ui("!!document.querySelector('.pf-line[data-line=\"2\"]')"),'TS line')
      await mouse(ctx.floats.dock.webContents,'#area')
      await wait(()=>ui("!!document.querySelector('.pf-code.pf-selecting')"),'file area armed')
      const point=await ui("(()=>{const r=document.querySelector('.pf-line[data-line=\"2\"]').getBoundingClientRect();return {x:Math.round(r.left+80),y:Math.round(r.y+r.height/2)}})()")
      wc.focus()
      wc.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...point})
      wc.sendInputEvent({type:'mouseMove',x:point.x+2,y:point.y,modifiers:['leftButtonDown']})
      wc.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...point})
      await wait(()=>!!ctx.current().focus?.fileRange,'TS line selected')
      report.selection={file:ctx.current().focus.fileRange.file,start:ctx.current().focus.fileRange.start,end:ctx.current().focus.fileRange.end}
      const question=qaCase==='ticket'?'仅第二张门票半价，每张原价198元，第三张起恢复原价；请修改计算逻辑并让确认提示与合计一致。1/2/3/6张应为198/297/495/1089元。':qaCase==='create'?'请先用 room_read_evidence 核对所选源码原文，再新增 src/room-change.css 样式槽位，内容为 .price { color: teal; }，保持现有页面标题逻辑不变。':'仅将页面标题原价改为体验价，金额和其他内容保持不变'
      await ui("setSide('chat');$('planOpen').click();$('planGoal').value="+JSON.stringify(question)+";"+(qaCase==='create'?"document.querySelectorAll('.proposal input[type=checkbox]')[1].click();":'')+"$('planPreview').click()")
      await wait(()=>ui("!!$('planGenerate')||!!document.querySelector('.proposal .prompt')"),'preview')
      report.preview=await ui("$('details').innerText.slice(0,700)")
      if(!await ui("!!$('planGenerate')"))throw Error('方案预览失败: '+report.preview)
      await ui("$('planGenerate').click()")
      await wait(()=>ui("!!$('planConfirm')||!!document.querySelector('.proposal .prompt')"),'real model and probe',140000)
      report.review=await ui("$('details').innerText.slice(0,2500)")
      report.toolCalls=toolCalls
      if(!await ui("!!$('planConfirm')"))throw Error('真实方案未通过预检: '+report.review)
      if(!toolCalls.some(c=>c.returned.some(r=>c.ids.includes(r.id))))throw Error('未见真实 room_read_evidence 读取')
      if(qaCase==='ticket'){
        if(!report.review.includes('修改 · src/main.ts')||!report.review.includes('¥198 / ¥297 / ¥495 / ¥1089'))throw Error('票务差异或价格探针缺失')
      }else if(qaCase==='create'){
        if(!report.review.includes('新增 · src/room-change.css')||!report.review.includes('页面渲染正常'))throw Error('样式槽位差异或探针缺失')
      }else if(!report.review.includes('体验价')||!report.review.includes('修改 · src/main.ts')||!report.review.includes('页面渲染正常'))throw Error('diff 或探针结果缺失')
      await ui("$('planConfirm').click()")
      await wait(()=>ui("$('details').innerText.includes('已确认 · 尚未执行')"),'confirmation saved')
      report.confirm=await ui("$('details').innerText.slice(0,2500)")
      report.sqliteRows=ctx.room().proposals.length
      if(report.sqliteRows!==1)throw Error('方案未保存到话题')
    }
    report.ok=true
  }catch(e){report.error=e.message;report.dom=await ui("({side,active:state.active,ready:state.ready,libraryHidden:$('library').hidden,leaves:[...document.querySelectorAll('.pf-leaf')].map(x=>x.title),body:document.body.innerText.slice(0,300)})").catch(()=>null);console.error('REAL_C1_DOM',JSON.stringify(report.dom));throw e}
  finally{writeFileSync(out,JSON.stringify(report,null,2));clearTimeout(timeout);app.quit()}
}})
await import('../dist-electron/main.js')
