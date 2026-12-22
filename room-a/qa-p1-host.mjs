import {app,dialog} from 'electron'
import {join} from 'node:path'
import {existsSync,readFileSync,readdirSync,writeFileSync,mkdirSync} from 'node:fs'
import {setTimeout as sleep} from 'node:timers/promises'
import {mountRoom} from './host.mjs'
import {profile} from './profile.mjs'
import {ArtifactVersionManager} from './versions.mjs'
import {Catalog,inspectProject} from './catalog.mjs'
import {appPaths} from '../dist-electron/app-paths.js'

if(process.env.ROOM_TEST!=='1'||!process.env.ROOM_QA_DIR||!process.env.ROOM_QA_PRODUCT)throw Error('需要隔离 QA 目录')
profile('embedded')
const folder=process.env.ROOM_QA_PRODUCT
const reopened=process.argv.includes('--reopen')
const raceExit=process.argv.includes('--exit-during-preload')
const raceCheck=process.argv.includes('--exit-check')
const paths=appPaths(app.getPath('userData'))
let id
{
  const catalog=await Catalog.open(join(paths.profiles,'discussion','products'),new ArtifactVersionManager(process.env.ROOM_ARCHIVE),{profileRoot:join(paths.profiles,'discussion')})
  try{
    if(!catalog.product('web').latest){catalog.product('web').latest=process.env.ROOM_WEB;catalog.save()}
    let product=catalog.db.products.find(p=>p.folder===folder)
    if(raceExit&&!product)product=catalog.prepareEmpty(inspectProject(folder),{name:'退出竞态',title:'主讨论'})
    if((reopened||raceCheck)&&!product)throw Error('缺少空项目')
    if(raceCheck){
      if(!product.empty||product.latest||!existsSync(join(folder,'preview.html')))throw Error('退出期间错误持久化了预加载产物')
      console.log('P1_DESKTOP_EXIT_RACE_PASS')
    }
    id=product?.id
    await catalog.flush()
  }finally{await catalog.close()}
}
if(raceCheck)process.exit(0)
const timeout=setTimeout(()=>app.exit(1),120000)
const wait=async(fn,label,cycles=700)=>{for(let i=0;i<cycles;i++){if(await fn())return;await sleep(100)}throw Error('等待超时：'+label)}
let selectedFolder=folder
if(!reopened)dialog.showOpenDialog=async()=>({canceled:false,filePaths:[selectedFolder]})
await mountRoom({launchPilot:()=>{throw Error('QA 不应启动模型')},async verify(ctx){
  const ui=code=>ctx.win.webContents.executeJavaScript(code)
  try{
    if(ctx.surfaces.latest.web!==ctx.catalog.product('web').latest)throw Error('内置 Web 重启后 latest 未同步')
    if(raceExit){
      await ctx.activate(id)
      await wait(()=>ui('state.active==='+JSON.stringify(id)+'&&state.emptyProject'),'进入退出竞态项目')
      const real=ctx.surfaces.preloadVersion.bind(ctx.surfaces)
      let loaded,release
      const started=new Promise(resolve=>loaded=resolve)
      const gate=new Promise(resolve=>release=resolve)
      ctx.surfaces.preloadVersion=async(...args)=>{const version=await real(...args);loaded(version);await gate;return version}
      writeFileSync(join(folder,'preview.html'),'<!doctype html><html><body><h1>退出竞态</h1></body></html>')
      await Promise.race([started,sleep(40000).then(()=>{throw Error('退出竞态预加载未开始')})])
      app.quit()
      await sleep(300)
      release()
      await sleep(300)
      if(!ctx.catalog.product(id).empty)throw Error('退出后仍完成了空项目发布')
      console.log('P1_DESKTOP_EXIT_PENDING_PASS')
      return
    }
    if(!reopened){
      await ui("addProduct();document.querySelector('.pickDirectory').click()")
      await wait(()=>ui("!!document.querySelector('#creationBody input[type=checkbox]')"),'完成目录扫描')
      if(await ui("!$('creationConfirm').disabled"))throw Error('空目录未经确认即可创建')
      await ui("document.querySelector('#creationBody input[type=checkbox]').click();$('creationConfirm').click()")
      await wait(()=>ui('state.emptyProject&&state.ready'),'进入空项目')
      id=ctx.catalog.db.active
      if(readdirSync(folder).length)throw Error('创建空项目自动写入了原目录')
      if(!await ui("state.emptyProject&&document.body.classList.contains('emptyProject')&&$('chat').parentElement===$('stage')"))throw Error('主对话没有居中')
      await ui("$('options').click()")
      if(!await ui("!$('drawer').hidden&&$('drawer').parentElement===$('stage')&&$('chatVersion').disabled&&$('chatArea').disabled"))throw Error('空项目设置抽屉或无效版本操作不可用')
      await ui("closeDrawer();setSide('info')")
      if(!await ui("!$('info').hidden&&$('info').parentElement===$('stage')&&$('chat').hidden"))throw Error('空项目关联信息不可用')
      await ui("setSide('chat');$('invite').click()")
      if(!await ui("!$('drawer').hidden&&$('title').textContent.includes('邀请')"))throw Error('空项目邀请不可用')
      await ui("closeDrawer()")
      const realPreload=ctx.surfaces.preloadVersion.bind(ctx.surfaces)
      let loaded,release
      const loadedView=new Promise(resolve=>loaded=resolve)
      const gate=new Promise(resolve=>release=resolve)
      ctx.surfaces.preloadVersion=async(...args)=>{const version=await realPreload(...args);loaded(version);await gate;return version}
      writeFileSync(join(folder,'preview.html'),'<!doctype html><html><body><h1>P1 合成产物</h1></body></html>')
      const staleVersion=await Promise.race([loadedView,sleep(40000).then(()=>{throw Error('预加载未开始')})])
      await ctx.activate('web')
      release()
      await wait(()=>!ctx.surfaces.pool.has(id+':'+staleVersion),'切项目释放预加载视图')
      if(ctx.catalog.product(id).empty||ctx.catalog.product(id).latest!==staleVersion)throw Error('切项目后未在后台持久化首个产物')
      ctx.surfaces.preloadVersion=realPreload
      await ctx.activate(id)
      await wait(()=>ui('!state.emptyProject&&state.ready&&$(\'chat\').parentElement===document.querySelector(\'aside\')'),'首个产物自动切屏')
      if(readdirSync(folder).join(',')!=='preview.html')throw Error('系统写入了额外文件')
      const candidates=join(process.env.ROOM_QA_DIR,'candidate-project')
      mkdirSync(candidates)
      writeFileSync(join(candidates,'first.html'),'<!doctype html><html><body>第一个候选</body></html>')
      writeFileSync(join(candidates,'second.html'),'<!doctype html><html><body>第二个候选</body></html>')
      selectedFolder=candidates
      await ui("addProduct();document.querySelector('.pickDirectory').click()")
      await wait(()=>ui("document.querySelectorAll('#creationBody input[name=initialArtifact]').length===2"),'候选列表')
      if(await ui("!$('creationConfirm').disabled"))throw Error('未选候选即可创建')
      await ui("document.querySelectorAll('#creationBody input[name=initialArtifact]')[1].click();$('creationConfirm').click()")
      try{await wait(()=>ui('state.active!=='+JSON.stringify(id)+'&&!state.emptyProject&&state.ready'),'选定候选首屏',500)}
      catch(error){console.error('P1 CANDIDATE EXPECTED',id,ctx.catalog.db.active,ctx.catalog.db.projects.map(g=>[g.name,g.folder]));console.error('P1 CANDIDATE SURFACES',[...ctx.surfaces.pool.values()].map(s=>({kind:s.kind,note:s.state.note,ready:s.state.ready,url:s.url})));console.error('P1 CANDIDATE DOM',await ui("({active:state.active,empty:state.emptyProject,ready:state.ready,importing:state.importing,open:$('creation').open,text:$('creationBody').innerText,error:$('error').innerText})"));throw error}
      const chosen=ctx.surfaces.active[ctx.catalog.db.active]
      if(!chosen.files.get('index.html').toString().includes('第二个候选'))throw Error('首屏未展示所选候选')
      if(ctx.catalog.product(ctx.catalog.db.active).entry!=='second.html')throw Error('初始产物路径未持久化')
      if(readdirSync(candidates).sort().join(',')!=='first.html,second.html')throw Error('候选目录被自动写入')
      writeFileSync(join(candidates,'second.html'),'<!doctype html><html><body>第二个候选更新</body></html>')
      await wait(()=>ctx.catalog.product(ctx.catalog.db.active).latest!==chosen.id,'非 index 产物自动刷新')
      if(!ctx.surfaces.active[ctx.catalog.db.active].files.get('index.html').toString().includes('第二个候选更新'))throw Error('刷新后未展示所选产物')
    }else{
      await ctx.activate(id)
      await wait(()=>ui('state.active==='+JSON.stringify(id)+'&&state.ready'),'重启进入项目')
      if(await ui('state.emptyProject'))throw Error('重启丢失产物状态')
      if(!existsSync(join(folder,'preview.html'))||readFileSync(join(folder,'preview.html'),'utf8').includes('index.html'))throw Error('原目录被改动')
    }
    console.log(reopened?'P1_DESKTOP_REOPEN_PASS':'P1_DESKTOP_EMPTY_PASS')
  }finally{clearTimeout(timeout);app.quit()}
}})
await import('../dist-electron/main.js')
