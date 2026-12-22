import {spawn} from 'node:child_process'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,realpathSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,delimiter,basename} from 'node:path'
import {randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import electron from 'electron'
import {buildPanel} from '../room-a/panel-build.mjs'
import {ArtifactVersionManager,root as checkout} from '../room-a/versions.mjs'
import {serveRenderer} from '../room-a/renderer-server.mjs'
const args=process.argv.slice(2),reuse=args.indexOf('--reuse')
const temp=realpathSync(tmpdir())
const qaRoot=reuse>=0?realpathSync(args[reuse+1]):realpathSync(mkdtempSync(join(temp,'room-c2-native-')))
if(!qaRoot.startsWith(temp+'/')||!basename(qaRoot).startsWith('room-c2-native-'))throw Error('仅接受系统临时目录中的 C2 合成验收目录')
const marker=join(qaRoot,'qa-c2-synthetic.json'),product=join(qaRoot,'synthetic-product')
if(reuse>=0){
  if(!existsSync(marker)||JSON.parse(readFileSync(marker,'utf8')).kind!=='C2-SYNTHETIC')throw Error('验收目录标志缺失')
}else{
  mkdirSync(join(product,'src'),{recursive:true})
  writeFileSync(join(product,'index.html'),'<!doctype html><html lang="zh"><body><button id="minus">-</button><input id="count" value="1"><button id="plus">+</button><span id="total"></span><button id="buy">确认</button><p id="hint"></p><script type="module" src="/src/main.js"></script></body></html>')
  writeFileSync(join(product,'src/main.js'),`let n=1
function price(n){return 198*n}
function update(){document.querySelector('#count').value=String(n);document.querySelector('#total').textContent='¥'+price(n)}
document.querySelector('#minus').onclick=()=>{n=Math.max(1,n-1);update()}
document.querySelector('#plus').onclick=()=>{n=Math.min(6,n+1);update()}
document.querySelector('#buy').onclick=()=>{document.querySelector('#hint').textContent=n+' 张 · ¥'+price(n)}
update()
`)
  writeFileSync(marker,JSON.stringify({kind:'C2-SYNTHETIC',createdAt:new Date().toISOString(),id:randomUUID()}))
}
const qaMarker=JSON.parse(readFileSync(marker,'utf8'))
if(!/^[0-9a-f-]{36}$/.test(qaMarker.id))throw Error('合成验收标志异常')
const archive=join(checkout,'.room-a','qa-c2-native-'+qaMarker.id)
const env={...process.env,ROOM_RUN:randomUUID(),ROOM_TEST:'1',ROOM_QA_C2_NATIVE:'1',ROOM_QA_DIR:qaRoot,
  ROOM_QA_PRODUCT:realpathSync(product),ROOM_ARCHIVE:archive,ROOM_NODE:process.execPath,ROOM_QA_C2_SMOKE:args.includes('--smoke')?'1':'0'}
delete env.ELECTRON_RUN_AS_NODE
if(process.platform==='darwin')env.PATH+=delimiter+'/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS'
const versions=new ArtifactVersionManager(archive)
const desktop=versions.capture('desktop'),workspace=versions.capture('desktop',versions.workingFiles('desktop',desktop.files))
env.ROOM_WORKBENCH=workspace.id;env.ROOM_DESKTOP=desktop.id;env.ROOM_WEB=versions.capture('web',versions.workingFiles('web')).id
await buildPanel(checkout)
const server=await serveRenderer(desktop,env.ROOM_RUN,5198)
env.VITE_DEV_SERVER_URL=server.url
console.log('QA-C2-SYNTHETIC root:',qaRoot)
console.log('窗口标志: QA-C2-SYNTHETIC；关闭窗口后保留合成目录供重启核对，运行 --reuse 可再次打开。')
const host=spawn(electron,[fileURLToPath(new URL('../room-a/qa-c2-native-host.mjs',import.meta.url))],{env,stdio:'inherit'})
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>host.kill('SIGTERM'))
host.on('close',async(code)=>{
  await server.close()
  process.exitCode=code??1
})
