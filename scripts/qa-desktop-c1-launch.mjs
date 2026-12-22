import {spawn} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {join,delimiter} from 'node:path'
import {fileURLToPath} from 'node:url'
import electron from 'electron'
import {buildPanel} from '../room-a/panel-build.mjs'
import {ArtifactVersionManager,root} from '../room-a/versions.mjs'
import {serveRenderer} from '../room-a/renderer-server.mjs'

if(!process.env.ROOM_QA_DIR||!process.env.ROOM_QA_ARCHIVE||!process.env.ROOM_QA_PRODUCT)throw Error('QA 目录不完整')
const env={...process.env,ROOM_RUN:randomUUID(),ROOM_TEST:'1',ROOM_ARCHIVE:process.env.ROOM_QA_ARCHIVE,ROOM_NODE:process.execPath}
delete env.ELECTRON_RUN_AS_NODE
if(process.platform==='darwin')env.PATH+=delimiter+'/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS'
const versions=new ArtifactVersionManager(env.ROOM_ARCHIVE)
const desktop=versions.capture('desktop')
const workspace=versions.capture('desktop',versions.workingFiles('desktop',desktop.files))
env.ROOM_WORKBENCH=workspace.id
env.ROOM_DESKTOP=desktop.id
env.ROOM_WEB=versions.capture('web',versions.workingFiles('web')).id
await buildPanel(root)
const server=await serveRenderer(desktop,env.ROOM_RUN,5198)
env.VITE_DEV_SERVER_URL=server.url
const host=spawn(electron,[fileURLToPath(new URL('../room-a/qa-real-c1-host.mjs',import.meta.url)),...process.argv.slice(2)],{env,stdio:'inherit'})
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>host.kill('SIGTERM'))
host.on('error',console.error)
host.on('close',async(code,signal)=>{await server.close();process.exitCode=signal==='SIGTERM'?1:code??1})
