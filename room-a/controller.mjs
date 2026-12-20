import { randomUUID, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

const source = readFileSync(new URL('./probe.js', import.meta.url),'utf8')
export function connect(win, kind, url, send,{index:{locateSources},id:buildId}) {
  const wc = win.webContents
  const web = kind !== 'desktop'
  let documentId
  let epoch = 0, context, polling, scroll, focus, ready = false, mode = 'operate'
  const emit = data => send({kind,documentId,...data})
  const cdp = (name,params) => wc.debugger.sendCommand(name,params)
  async function evaluate(code) {
    if (web && kind!=='web' ? !wc.getURL().startsWith(url) : wc.getURL() !== url) throw Error('目标地址已变化')
    if (web) return wc.executeJavaScriptInIsolatedWorld(1012,[{code}])
    const {result,exceptionDetails} = await cdp('Runtime.evaluate',{expression:code, contextId:context, returnByValue:true})
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text)
    return result.value
  }
  const call = (op,data=null) => evaluate('globalThis.ahaFocus(...' + JSON.stringify([op,data]) + ')')
  const publish = note => emit({ready,mode,focus,note})
  const fail = e => { console.error(kind,e); publish(e.message) }
  // A price or label may change even without navigation. Never answer from an old crop.
  let validating=false
  const monitor=setInterval(async()=>{
    if (!ready || !focus || focus.fileRange || mode!=='operate' || validating || wc.isDestroyed()) return
    const version=epoch
    validating=true
    try {
      if (!await call('valid') && version===epoch && ready) {
        focus=null
        await call('mode','operate')
        publish('选区内容已变化，请重新选取')
      }
    } catch(e) {
      if (version===epoch && !wc.isDestroyed()) { reset(); fail(e) }
    } finally {
      validating=false
    }
  },500)
  function dispose() {
    ++epoch
    ready=false
    clearInterval(monitor)
    clearTimeout(polling)
  }
  wc.once('destroyed',dispose)
  function reset() {
    ++epoch
    clearTimeout(polling)
    mode = 'operate'
    ready = false
    publish('正在接入真实界面…')
  }
  wc.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) reset()
  })
  wc.on('did-fail-load',(_e,code,reason,_url,main)=>{ if(main && code!==-3) publish('加载失败 · '+reason) })
  wc.on('render-process-gone',()=>{ reset(); publish('页面已断开，请重载') })
  wc.on('did-finish-load', async () => {
    reset()
    documentId=randomUUID()
    const version = epoch
    try {
      if (!web) {
        if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
        const {frameTree} = await cdp('Page.getFrameTree')
        const world = await cdp('Page.createIsolatedWorld',{frameId:frameTree.frame.id,worldName:'aha-room'})
        context = world.executionContextId
      }
      await evaluate(source)
      for (let n=0;n<160;n++) {
        if (version !== epoch) return
        if (await call('ready',{run:process.env.ROOM_RUN,web,project:web&&kind!=='web'})) {
          if (scroll) await call('scrollTo',scroll)
          scroll = null
          let restored = false
          if(focus?.fileRange){ready=true;publish('已保留文件选区');return}
          if (focus) {
            for (let i=0;i<24 && !restored;i++) {
              const {image,hash,...target}=focus
              restored = await call('restore',target)
              if (!restored) await sleep(80)
            }
          }
          if (version!==epoch) return
          ready = true
          const missing = focus && !restored
          if (missing) focus = null
          if (restored) {
            const snapshot=await capture().catch(()=>null)
            if(version!==epoch) return
            if (snapshot) {
              const mapped=await enrich(focus)
              if (version!==epoch) return
              focus={...mapped,...snapshot,token:randomUUID()}
              await call('highlight',{id:'selection'})
            } else {
              focus=null
              publish('目标没有完整显示，请重新选取')
              return
            }
          }
          publish(missing ? '未找到原控件，请重新选取' : restored ? '已重新定位 · '+focus.label : '已连接')
          return
        }
        await sleep(100)
      }
      throw Error('未确认应用就绪，请重载')
    } catch(e) { if (version===epoch) fail(e) }
  })
  async function enrich(target) {
    target={...target,runId:process.env.ROOM_RUN,documentId,buildId}
    try {
      const items=await locateSources(wc,kind,target.items)
      return {...target,items}
    } catch(e) {
      console.warn('源码定位失败',e.message)
      return {...target,items:target.items.map(i=>({...i,locations:[]}))}
    }
  }
  async function capture() {
    const measured = await call('measure')
    if (!measured?.visible) throw Error('请将目标完整移入窗口，再重新选取')
    const scale = wc.getZoomFactor()
    const rect = Object.fromEntries(Object.entries(measured.r).map(([k,v]) => [k, Math.max(0, Math.round(v*scale))]))
    await sleep(60)
    const image = await wc.capturePage(rect)
    if (image.isEmpty()) throw Error('没有截到目标，请重新选取')
    const size = image.getSize()
    const ratio = Math.min(1, 800/size.width, 600/size.height)
    const thumbnail = ratio<1 ? image.resize({width:Math.round(size.width*ratio)}) : image
    const png = thumbnail.toPNG()
    return {image:'data:image/png;base64,'+png.toString('base64'),hash:createHash('sha256').update(png).digest('hex')}
  }
  async function poll(version) {
    try {
      const picked = await call('poll')
      if (version!==epoch) return
      if (!picked) { polling=setTimeout(()=>poll(version),60); return }
      mode = 'operate'
      if (picked.cancelled || picked.error) return publish(picked.error || '已取消选取')
      focus = null
      const snapshot = await capture()
      if (version!==epoch) return
      const mapped=await enrich(picked)
      if (version!==epoch) return
      focus = {...mapped,...snapshot,token:randomUUID()}
      await call('highlight',{id:'selection'})
      publish('已选中 · 已切回操作')
    } catch(e) { if (version===epoch) { mode='operate'; fail(e) } }
  }
  async function command({op,value,token}) {
    if (op==='reload') {
      scroll = ready ? await call('scroll').catch(()=>null) : null
      reset()
      wc.reloadIgnoringCache()
      return
    }
    if (!ready) return
    if (op==='validate') return !!focus && focus.token===token && (focus.fileRange ? focus.buildId===buildId : await call('valid'))
    if (op==='file-focus') {
      if(!value.fileRange||value.buildId!==buildId||mode!=='operate')return false
      const version=++epoch
      await call('clear')
      if(version!==epoch)return false
      focus={...value,documentId,token:randomUUID()}
      publish('已选中 · '+focus.label)
      return true
    }
    if (op==='clear'||op==='recall') {
      const version=++epoch
      clearTimeout(polling)
      mode='operate'
      focus=null
      await call('clear')
      if(version!==epoch) return
      if(op==='clear') return publish('请选择要讨论的内容')
      if(value.buildId!==buildId) return publish('产品版本已改变，请切换到对应版本')
      const target=await call('resolve',value)
      if(version!==epoch) return
      if(!target) return publish('未找到当时的界面，请打开对应页面后再定位')
      const shot=await capture().catch(()=>null)
      if(version!==epoch) return
      if(!shot) return publish('选区无法完整显示，请重新选取')
      const mapped=await enrich(target)
      if(version!==epoch) return
      focus={...mapped,...shot,token:randomUUID()}
      await call('highlight',{id:'selection'})
      publish(shot.hash===value.hash?'已定位历史选区':'已重新取图 · 画面与历史快照不同')
      return true
    }
    if (op==='mode' && ['operate','area'].includes(value)) {
      const version = ++epoch
      clearTimeout(polling)
      await call('mode',value)
      if (version!==epoch) return
      mode = value
      if (mode==='area') {wc.focus();poll(version)}
      publish(mode==='area'?'拖动框选 · Esc 取消':'可直接操作产物')
    }
    if (op==='highlight' && focus && mode==='operate' && token===focus.token) {
      const ok = await call('highlight',value)
      if (!ok) { focus=null; publish('目标已失效，请重新选取'); return }
      publish(value.agent?(value.name||'Codex')+' 已标出目标':'已高亮选区')
      return true
    }
  }
  return Object.assign(command,{dispose})
}
