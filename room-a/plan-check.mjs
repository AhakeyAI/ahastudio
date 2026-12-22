import { BrowserWindow, session } from 'electron'
import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

function compile(files,signal){
  signal.throwIfAborted()
  const child=fork(join(import.meta.dirname,'../dist-electron/product-room/preflight.js'),[],{
    execPath:process.env.ROOM_NODE,execArgv:['--max-old-space-size=640'],
    env:{PATH:process.env.PATH},silent:true})
  child.stdout.resume()
  child.stderr.resume()
  const abort=()=>child.kill()
  signal.addEventListener('abort',abort,{once:true})
  const clock=setTimeout(abort,30000)
  return new Promise((resolve,reject)=>{
    child.once('exit',()=>reject(Error('预检进程中止或超时')))
    child.once('error',()=>reject(Error('预检依赖不可用')))
    child.once('message',m=>m.error?reject(Error(m.error)):resolve(m))
    child.send([...files].map(([name,bytes])=>[name,Buffer.from(bytes).toString('base64')]))
  }).finally(()=>{clearTimeout(clock);signal.removeEventListener('abort',abort);child.kill()})
}

// Plain sandboxed Chromium, ephemeral storage, no preload, no external resources.
// Only this fixed probe runs in an isolated world. Never evaluate code from an answer here.
async function probe(html,ticket,rule,signal){
  signal.throwIfAborted()
  const store=session.fromPartition('c1-'+randomUUID(),{cache:false})
  const url='https://room.invalid/'
  store.setPermissionRequestHandler((_wc,_p,cb)=>cb(false))
  store.setPermissionCheckHandler(()=>false)
  store.on('will-download',e=>e.preventDefault())
  store.webRequest.onBeforeRequest((d,cb)=>cb({cancel:d.url!==url||d.resourceType!=='mainFrame'}))
  store.protocol.handle('https',()=>new Response(html,{headers:{'Content-Type':'text/html; charset=utf-8',
    'Content-Security-Policy':"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-src 'none'; sandbox allow-scripts allow-same-origin"}}))
  const win=new BrowserWindow({show:false,webPreferences:{session:store,sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false,disableDialogs:true}})
  const wc=win.webContents
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('will-navigate',e=>e.preventDefault())
  const stop=()=>{if(!win.isDestroyed())win.destroy()}
  const timer=setTimeout(stop,9000)
  signal.addEventListener('abort',stop,{once:true})
  try{
    await wc.loadURL(url)
    const ok=await wc.executeJavaScriptInIsolatedWorld(1001,[{code:'('+inspect.toString()+')('+JSON.stringify(ticket)+')'}])
    if(!ticket){
      if(ok!==true)throw Error()
      return '页面渲染正常'
    }
    if(!Array.isArray(ok)||ok.length!==4)throw Error()
    for(const [i,n] of [1,2,3,6].entries()){
      const row=ok[i]
      const expected=198*n-(rule==='only'&&n>=2?99:rule==='onward'?(n-1)*99:0)
      if(row.count!==String(n)||!/^¥\d+$/.test(row.total)||!row.hint.includes(n+' 张')||
        !row.hint.includes(row.total)||row.hint.split(row.total)[1]?.match(/^\d/)||
        (rule!=='other'&&row.total!=='¥'+expected))throw Error()
    }
    return '1 / 2 / 3 / 6 张 · 显示与确认一致 · '+ok.map(r=>r.total).join(' / ')
  }catch{throw Error(ticket?'票数、合计或确认提示未通过验收，请核对第 1、2、3、6 张的价格规则':'页面无法正常渲染')}
  finally{clearTimeout(timer);signal.removeEventListener('abort',stop);stop();store.protocol.unhandle('https');store.webRequest.onBeforeRequest(null)}
}
function inspect(ticket){
  if(!ticket)return (!!document.body?.innerText.trim()&&document.body.getBoundingClientRect().width>0)||[...document.body.querySelectorAll('*')].some(el=>{
    const r=el.getBoundingClientRect(),style=getComputedStyle(el)
    if(r.width<=0||r.height<=0||style.display==='none'||style.visibility==='hidden'||Number(style.opacity)===0)return false
    return el.matches('canvas,svg,img')||el.children.length===0&&!!el.textContent?.trim()
  })
  const get=id=>document.getElementById(id)
  for(let i=0;i<6;i++)get('minus').click()
  const rows=[]
  for(let n=1;n<=6;n++){
    if(n>1)get('plus').click()
    if(n===4||n===5)continue
    const total=get('total').innerText.trim()
    get('buy').click()
    rows.push({count:get('count').value,total,hint:get('hint').innerText.slice(0,300)})
  }
  return rows
}
export async function checkWeb(files,rule,signal){
  const {engine,html}=await compile(files,signal)
  const ticket=files.has('room-a/tickets.html')||['count','plus','minus','total','buy','hint'].every(id=>html.includes('id="'+id+'"')||html.includes("id='"+id+"'"))
  const result=await probe(html,ticket,rule,signal)
  return [engine+' · 语法与构建通过',result]
}
