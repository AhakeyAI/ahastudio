import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,readdirSync,rmSync,watch,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash,randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'

const root=realpathSync(mkdtempSync(join(tmpdir(),'c1-desktop-')))
const qaCase=process.env.ROOM_QA_CASE||'title'
if(!['title','ticket','create'].includes(qaCase))throw Error('未知合成用例')
const product=join(root,'product'),archive=join(process.cwd(),'.room-a','qa-real-'+randomUUID())
mkdirSync(join(product,'src'),{recursive:true})
if(qaCase==='ticket'){
  writeFileSync(join(product,'index.html'),'<!doctype html><html lang="zh"><body><button id="minus">-</button><input id="count" value="1"><button id="plus">+</button><span id="total"></span><button id="buy">确认</button><p id="hint"></p><script type="module" src="/src/main.ts"></script></body></html>')
  writeFileSync(join(product,'src/main.ts'),`let count=1
function update(){const total=198*count; (document.getElementById('count') as HTMLInputElement).value=String(count);document.getElementById('total')!.textContent='¥'+total};document.getElementById('buy')!.onclick=()=>{document.getElementById('hint')!.textContent=count+' 张 · '+document.getElementById('total')!.textContent}
document.getElementById('minus')!.onclick=()=>{count=Math.max(1,count-1);update()}
document.getElementById('plus')!.onclick=()=>{count=Math.min(6,count+1);update()}
update()
`)
}else{
  writeFileSync(join(product,'index.html'),'<!doctype html>\r\n<html lang="zh"><body><h1 id="price"></h1><script type="module" src="/src/main.ts"></script></body></html>\r\n')
  writeFileSync(join(product,'src/main.ts'),'const price: number = 198\r\ndocument.querySelector<HTMLHeadingElement>("#price")!.textContent = `原价 ¥${price}`\r\n')
}
const hash=b=>createHash('sha256').update(b).digest('hex')
const inventory=()=>({files:readdirSync(product),src:readdirSync(join(product,'src')),sha256:Object.fromEntries(['index.html','src/main.ts'].map(name=>[name,hash(readFileSync(join(product,name)))]))})
const baseline=inventory(),events=[]
const monitoring={baselineAt:new Date().toISOString(),observer:'node:fs.watch recursive',eventOrigin:'unknown; notifications do not identify the writer'}
let phase='prepare'
const watcher=watch(product,{recursive:true},(type,name)=>events.push({phase,time:new Date().toISOString(),type,name:String(name??''),sample:inventory().sha256}))
const run=arg=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,['scripts/qa-desktop-c1-launch.mjs',...(arg?[arg]:[])],{cwd:process.cwd(),stdio:'inherit',env:{...process.env,ROOM_QA_DIR:root,ROOM_QA_PRODUCT:product,ROOM_QA_ARCHIVE:archive,ROOM_QA_CASE:qaCase}})
  const timer=setTimeout(()=>child.kill('SIGTERM'),210000)
  child.once('error',reject)
  child.once('exit',(code,signal)=>{clearTimeout(timer);code===0?resolve():reject(Error('Electron '+(arg||'first')+' exit '+code+' '+signal))})
})
try{
  phase='first';monitoring.firstLaunchAt=new Date().toISOString();await run('')
  phase='reopen';monitoring.reopenAt=new Date().toISOString();await run('--reopen')
  const after=inventory()
  const report={fixture:'synthetic disk TypeScript product',case:qaCase,monitoring,baseline,after,unchanged:JSON.stringify(baseline)===JSON.stringify(after),watchEvents:events,first:JSON.parse(readFileSync(join(root,'desktop-first.json'))),reopen:JSON.parse(readFileSync(join(root,'desktop-reopen.json')))}
  if(!report.unchanged||!report.first.ok||!report.reopen.ok)throw Error('C1 桌面验收失败')
  writeFileSync('docs/product-room/c1-real-desktop-'+qaCase+'-qa.json',JSON.stringify(report,null,2))
  console.log('REAL_C1_DESKTOP_PASS')
}finally{watcher.close();rmSync(archive,{recursive:true,force:true,maxRetries:10,retryDelay:200});rmSync(root,{recursive:true,force:true,maxRetries:10,retryDelay:200})}
