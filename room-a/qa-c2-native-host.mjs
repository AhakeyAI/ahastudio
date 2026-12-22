import {app} from 'electron'
import {join} from 'node:path'
import {mountRoom} from './host.mjs'
import {profile} from './profile.mjs'
import {ArtifactVersionManager} from './versions.mjs'
import {Catalog,inspectProject} from './catalog.mjs'
import {testPilot} from './test-pilot.mjs'
import {appPaths} from '../dist-electron/app-paths.js'

if(process.env.ROOM_TEST!=='1'||!process.env.ROOM_QA_DIR||!process.env.ROOM_QA_PRODUCT||!process.env.ROOM_QA_C2_NATIVE)
  throw Error('需要独立 C2 合成目录')
profile('embedded')
const paths=appPaths(app.getPath('userData'))
const catalog=await Catalog.open(join(paths.profiles,'discussion','products'),
  new ArtifactVersionManager(process.env.ROOM_ARCHIVE),{profileRoot:join(paths.profiles,'discussion')})
try{
  if(!catalog.db.products.some(p=>p.folder===process.env.ROOM_QA_PRODUCT))
    catalog.prepare(inspectProject(process.env.ROOM_QA_PRODUCT),{name:'C2 合成项目',title:'C2 合成页面',source:true})
  await catalog.flush()
}finally{await catalog.close()}
await mountRoom({launchPilot:testPilot,async verify({win}){
  win.setTitle('C2 合成目录原生授权验收 · QA-C2-SYNTHETIC')
  console.log('QA-C2-SYNTHETIC READY: 仅合成目录，等待本人在 UI 操作；未自动打开授权窗口。')
  if(process.env.ROOM_QA_C2_SMOKE==='1')setTimeout(()=>app.quit(),1000)
}})
await import('../dist-electron/main.js')
