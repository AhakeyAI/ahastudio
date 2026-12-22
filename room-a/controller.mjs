import { randomUUID, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { bounded, captureRect, confirmCapture, parseReply, privacyMessage, ProbeError, recallTarget, sensitiveText } from '../dist-electron/product-room/probe.js'
import { captureState, restoreState } from '../dist-electron/product-room/scene-adapter.js'

const source = readFileSync(new URL('./probe.js', import.meta.url),'utf8')+
  '('+sensitiveText.toString()+','+JSON.stringify(privacyMessage)+')'
export function connect(win, kind, url, send,{index:{locateSources},id:buildId,isolated=false}) {
  const wc = win.webContents
  const web = kind !== 'desktop'
  let documentId, pendingRestore
  let epoch = 0, context, polling, scroll, focus, ready = false, mode = 'operate'
  const emit = data => send({kind,documentId,...data})
  const cdp = (name,params) => wc.debugger.sendCommand(name,params)
  async function run(code) {
    if (web && kind!=='web' ? new URL(wc.getURL()).origin!==new URL(url).origin : wc.getURL() !== url) throw new ProbeError('目标地址已变化')
    if (web) return wc.executeJavaScriptInIsolatedWorld(1012,[{code}])
    const {result,exceptionDetails} = await cdp('Runtime.evaluate',{expression:code, contextId:context, returnByValue:true})
    if (exceptionDetails) throw new ProbeError('无法核验目标页面')
    return result.value
  }
  async function evaluate(code) {
    try { return await bounded(run(code)) }
    catch(e) { throw e instanceof ProbeError ? e : new ProbeError('无法核验目标页面') }
  }
  const call = async (op,data=null) => parseReply(op,await evaluate('globalThis.ahaFocus(...' + JSON.stringify([op,data]) + ')'))
  const publish = note => emit({ready,mode,focus,note})
  const fail = e => {
    focus=null
    pendingRestore=null
    if(ready) void call('clear').catch(()=>{})
    publish(e instanceof ProbeError ? e.message : '无法核验目标页面，请重新选取')
  }
  // A price or label may change even without navigation. Never answer from an old crop.
  let validating=false
  const monitor=setInterval(async()=>{
    if (!ready || !focus || focus.fileRange || mode!=='operate' || validating || wc.isDestroyed()) return
    const version=epoch
    validating=true
    try {
      if (!await call('valid') && version===epoch && ready) {
        focus=null
        await call('clear')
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
    focus=pendingRestore=null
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
    if(focus)pendingRestore=focus.fileRange?focus:recallTarget(focus)
    focus=null
    publish('正在接入真实界面…')
  }
  wc.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) reset()
  })
  wc.on('did-fail-load',(_e,code,_reason,_url,main)=>{ if(main && code!==-3) publish('页面加载失败，请重试') })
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
          if(version!==epoch)return
          let restored
          const previous=pendingRestore
          pendingRestore=null
          if(previous?.fileRange){focus=previous;ready=true;publish('已保留文件选区');return}
          if (previous) {
            for (let i=0;i<24 && !restored && version===epoch;i++) {
              restored = await call('resolve',previous)
              if (!restored) await sleep(80)
            }
          }
          if (version!==epoch) return
          ready = true
          const missing = previous && !restored
          if (missing) focus = null
          if (restored) {
            const mapped=await enrich(restored)
            if(version!==epoch) return
            if(!await accept(mapped,version))return
          }
          publish(missing ? '未找到原控件，请重新选取' : restored ? '已重新定位 · '+focus.label : '已连接')
          return
        }
        await sleep(100)
      }
      throw new ProbeError('未确认应用就绪，请重载')
    } catch(e) { if (version===epoch) fail(e) }
  })
  async function enrich(target) {
    target={...target,runId:process.env.ROOM_RUN,documentId,buildId}
    try {
      const items=await locateSources(wc,kind,target.items)
      return {...target,items}
    } catch {
      console.warn('未能验证源码坐标')
      return {...target,items:target.items.map(i=>({...i,locations:[]}))}
    }
  }
  async function guardedImage(version,viewport=false) {
    const measure=()=>call('measure',viewport?'viewport':'selection')
    if(!viewport){
      captureRect(await measure(),wc.getZoomFactor())
      await sleep(60)
    }
    const before=await measure()
    const scale=wc.getZoomFactor()
    const rect=captureRect(before,scale)
    if(version!==epoch)throw new ProbeError(privacyMessage)
    const image=await bounded(wc.capturePage(rect))
    confirmCapture(before,await measure(),scale,wc.getZoomFactor())
    if(version!==epoch || image.isEmpty())throw new ProbeError(privacyMessage)
    return image
  }
  async function accept(mapped,version) {
    const image=await guardedImage(version)
    const size = image.getSize()
    const ratio = Math.min(1, 800/size.width, 600/size.height)
    const thumbnail = ratio<1 ? image.resize({width:Math.max(1,Math.round(size.width*ratio))}) : image
    const png = thumbnail.toPNG()
    if(!await call('highlight',{id:'selection'}))throw new ProbeError(privacyMessage)
    if(version!==epoch)return false
    focus={...mapped,token:randomUUID(),image:'data:image/png;base64,'+png.toString('base64'),
      hash:createHash('sha256').update(png).digest('hex')}
    return true
  }
  async function poll(version) {
    try {
      const picked = await call('poll')
      if (version!==epoch) return
      if (!picked) { polling=setTimeout(()=>poll(version),60); return }
      mode = 'operate'
      if (picked.error) return fail(new ProbeError(picked.error))
      if (picked.cancelled) return publish('已取消选取')
      focus = null
      const mapped=await enrich(picked)
      if (version!==epoch) return
      if(!await accept(mapped,version))return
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
    if(op==='safe-preview')return ready && mode==='operate' ? guardedImage(epoch,true).catch(()=>null) : null
    if (!ready) return
    if (op==='failed') return call('failed')
    if (op==='scene-read' || op==='scene-restore') {
      const version=epoch
      const execute=code=>version===epoch ? evaluate(code) : Promise.reject(new ProbeError('现场已变化'))
      const target=focus && !focus.fileRange && await command({op:'validate',token:focus.token}) ? focus : null
      const scene=op==='scene-read'?await captureState(kind,execute,target):await restoreState(kind,execute,value,isolated)
      return version===epoch ? scene : null
    }
    if (op==='validate') {
      if(!focus||focus.token!==token||mode!=='operate')return false
      if(focus.fileRange)return focus.buildId===buildId
      const version=epoch
      const valid=await call('valid').catch(()=>false)
      if(version!==epoch || token!==focus?.token)return false
      if(!valid)fail(new ProbeError('选区内容已变化或无法核验，请重新选取'))
      return valid
    }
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
      try {
        const target=await call('resolve',recallTarget(value))
        if(version!==epoch) return
        if(!target) return publish('未找到当时的界面或无法核验选区，请重新选取')
        const mapped=await enrich(target)
        if(version!==epoch || !await accept(mapped,version)) return
        publish(focus.hash===value.hash?'已定位历史选区':'已重新取图 · 画面与历史快照不同')
        return true
      } catch(e) { if(version===epoch)fail(e);return false }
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
      const ok = await call('highlight',value).catch(()=>false)
      if(token!==focus?.token)return
      if (!ok) { fail(new ProbeError('目标已失效，请重新选取')); return }
      publish(value.agent?(value.name||'Codex')+' 已标出目标':'已高亮选区')
      return true
    }
  }
  return Object.assign(command,{dispose})
}
