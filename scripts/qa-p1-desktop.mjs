import {mkdtempSync,mkdirSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import electron from 'electron'
import {buildPanel} from '../room-a/panel-build.mjs'
import {ArtifactVersionManager,root} from '../room-a/versions.mjs'
import {serveRenderer} from '../room-a/renderer-server.mjs'

const qa=realpathSync(mkdtempSync(join(tmpdir(),'p1-desktop-')))
const folder=join(qa,'empty-project'),archive=join(root,'.room-a','qa-p1-'+randomUUID())
mkdirSync(folder)
const run=async(mode)=>{
  const race=mode==='exit'||mode==='exit-check'
  const raceFolder=join(qa,'exit-project')
  if(mode==='exit')mkdirSync(raceFolder)
  const env={...process.env,ROOM_TEST:'1',ROOM_QA_DIR:qa,ROOM_QA_PRODUCT:race?raceFolder:folder,
    ROOM_ARCHIVE:archive,ROOM_RUN:randomUUID(),ROOM_NODE:process.execPath}
  delete env.ELECTRON_RUN_AS_NODE
  const versions=new ArtifactVersionManager(archive)
  const desktop=versions.capture('desktop')
  env.ROOM_WORKBENCH=versions.capture('desktop',versions.workingFiles('desktop',desktop.files)).id
  env.ROOM_DESKTOP=desktop.id
  env.ROOM_WEB=versions.capture('web',versions.workingFiles('web')).id
  await buildPanel(root)
  const server=await serveRenderer(desktop,env.ROOM_RUN,5198)
  env.VITE_DEV_SERVER_URL=server.url
  try{
    await new Promise((resolve,reject)=>{
      const child=spawn(electron,[join(root,'room-a','qa-p1-host.mjs'),...(mode==='reopen'?['--reopen']:mode==='exit'?['--exit-during-preload']:mode==='exit-check'?['--exit-check']:[])],{env,stdio:'inherit'})
      const timer=setTimeout(()=>child.kill('SIGTERM'),150000)
      child.once('error',reject)
      child.once('exit',(code,signal)=>{clearTimeout(timer);code===0?resolve():reject(Error('P1 Electron '+code+' '+signal))})
    })
  }finally{await server.close()}
}
try{await run('first');await run('reopen');await run('exit');await run('exit-check');console.log('P1_DESKTOP_PASS')}
finally{rmSync(archive,{recursive:true,force:true});rmSync(qa,{recursive:true,force:true})}
