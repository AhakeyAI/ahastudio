import { spawn,spawnSync } from 'node:child_process'
import { rmSync,mkdtempSync,mkdirSync,statSync,existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { join, delimiter } from 'node:path'
import electron from 'electron'
import {buildPanel} from './panel-build.mjs'
import { ArtifactVersionManager,root } from './versions.mjs'
import { serveRenderer } from './renderer-server.mjs'

const env = { ...process.env, ROOM_RUN: randomUUID() }
delete env.ELECTRON_RUN_AS_NODE
delete env.ROOM_LOCAL_ASR
env.ROOM_TEST=process.argv.includes("--check")?"1":"0"
if (process.platform === 'darwin') {
  env.PATH += delimiter + '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS'
}
delete env.ROOM_QA_DIR
if(env.ROOM_TEST==='1')env.ROOM_QA_DIR=mkdtempSync(join(tmpdir(),'aha-room-check-'))
// Keep the transient build under the checkout for Vite's dependency lookup.
env.ROOM_ARCHIVE=join(root,'.room-a',env.ROOM_QA_DIR?'qa-versions-'+env.ROOM_RUN:'versions')
env.ROOM_NODE=process.execPath
if(process.platform==='darwin'){
  const exe=join(root,'.room-a','speech-zh'),file=join(root,'room-a/local-asr.swift')
  mkdirSync(join(root,'.room-a'),{recursive:true})
  if(!existsSync(exe)||statSync(exe).mtimeMs<statSync(file).mtimeMs){
    console.log('正在准备本机中文转写…')
    const result=spawnSync('swiftc',['-parse-as-library','-module-cache-path',join(root,'.room-a/swift-cache'),file,'-o',exe],{timeout:120000})
    if(result.status!==0) console.warn('本机转写需要 macOS 26 和 Swift 6.2+，可改用讯飞。')
  }
  if(existsSync(exe)&&spawnSync(exe,['--check'],{timeout:8000}).status===0)env.ROOM_LOCAL_ASR=exe
}
console.log('本机语音',env.ROOM_LOCAL_ASR?'可用':'未就绪')
const versions=new ArtifactVersionManager(env.ROOM_ARCHIVE)
// The privileged desktop preload is reserved for the trusted checkout.
const desktop=versions.capture('desktop')
const workspace=versions.capture('desktop',versions.workingFiles('desktop',desktop.files))
env.ROOM_WORKBENCH=workspace.id
env.ROOM_DESKTOP=desktop.id
env.ROOM_WEB=versions.capture('web',versions.workingFiles('web')).id
await buildPanel(root)
const server=await serveRenderer(desktop,env.ROOM_RUN,5198)
env.VITE_DEV_SERVER_URL=server.url
console.log('AhaStudio 产品讨论室  ·  C1 · cc26eac  /  Electron 服务 ' + env.VITE_DEV_SERVER_URL)
const host = spawn(electron, [join(import.meta.dirname, env.ROOM_TEST==='1'?'qa-host.mjs':'boot.mjs'), ...process.argv.slice(2)], { env, stdio: 'inherit' })
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => host.kill('SIGTERM'))
host.on('error', console.error)
host.on('close', async (code, signal) => {
  await server.close()
  if(env.ROOM_QA_DIR){
    rmSync(env.ROOM_ARCHIVE,{recursive:true,force:true,maxRetries:3})
    if(process.env.ROOM_KEEP_QA==='1')console.log('独立验收目录',env.ROOM_QA_DIR)
    else rmSync(env.ROOM_QA_DIR,{recursive:true,force:true,maxRetries:3})
  }
  process.exitCode = signal === 'SIGTERM' ? 0 : code ?? 1
})
