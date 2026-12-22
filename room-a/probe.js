// Evaluated only in a private Chromium world. All coordinates are CSS pixels.
((sensitiveText,privacyMessage) => {
  if (globalThis.ahaFocus) return
  const selector = '[data-aha-key],button,a[href],input,select,textarea,[role="button"],.wl-title,.wl-subtitle'
  const box = el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return { x, y, width, height }
  }
  const name = el => (el.dataset.ahaKey || el.querySelector('.wl-action-title')?.textContent ||
    el.getAttribute('aria-label') || el.alt || el.placeholder || (el.children.length>4 ? el.tagName : el.innerText) || el.tagName).trim().slice(0, 70)
  const path = el => {
    const indices=[]
    while(el?.parentElement) {
      indices.push(Array.prototype.indexOf.call(el.parentElement.children,el))
      el=el.parentElement
    }
    return indices.reverse()
  }
  const fromPath = steps => steps.reduce((el,i)=>el?.children[i],document.documentElement)
  const semantic = el => [el.tagName, name(el)].join(':')
  const nodes = () => [...document.querySelectorAll(selector)].filter(el => el.getClientRects().length && el.clientWidth)
  const key = el => {
    const id=semantic(el)
    if(el.matches(selector) && nodes().filter(e=>semantic(e)===id).length===1) return id
    return JSON.stringify([path(el),id])
  }
  const find = id => {
    if(id.startsWith('[')) {
      const [indices,expected]=JSON.parse(id)
      const el=fromPath(indices)
      return el && semantic(el)===expected ? el : null
    }
    const hits = nodes().filter(el => semantic(el) === id)
    return hits.length === 1 ? hits[0] : null
  }
  const contains = (r, x, y) => x >= r.x && x <= r.x+r.width && y >= r.y && y <= r.y+r.height
  const rectangle = (a,b) => ({ x: Math.min(a.x,b.x), y: Math.min(a.y,b.y),
    width: Math.abs(b.x-a.x), height: Math.abs(b.y-a.y) })
  const point = e => ({ x:e.clientX, y:e.clientY })
  const hit = p => {
    const el=document.elementFromPoint(p.x,p.y)
    return el?.closest(selector) || el
  }
  // Test the visible paint stack, excluding the page behind a modal or popover.
  function regionTargets(r) {
    const targets=new Set()
    for(const el of document.querySelectorAll('body *')) {
      const control=el.closest(selector)
      if(control && el!==control) continue
      if(!control && !el.matches('img,canvas,svg,video') &&
          ![...el.childNodes].some(n=>n.nodeType===3 && n.textContent.trim())) continue
      const b=box(el)
      const x=b.x+b.width/2, y=b.y+b.height/2
      if(!b.width || !b.height || !contains(r,x,y)) continue
      const top=document.elementFromPoint(x,y)
      if(top && el.contains(top) && el.checkVisibility({opacityProperty:true,visibilityProperty:true})) targets.add(el)
    }
    // Small selections and non-text surfaces (including blank space) still have a DOM owner.
    if(!targets.size) {
      const center=hit({x:r.x+r.width/2,y:r.y+r.height/2})
      if(center) targets.add(center)
    }
    return [...targets].slice(0,24)
  }
  const previousCursor = document.documentElement.style.cursor
  let mode = 'operate', start, result, focus, guardUntil = 0, timer, frame
  const layer = document.createElement('div')
  layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;pointer-events:none'
  const root = layer.attachShadow({mode:'closed'})
  let revision=0
  const mutations=new MutationObserver(changes=>{
    if (changes.some(change=>change.target!==layer)) revision++
  })
  mutations.observe(document,{subtree:true,attributes:true,childList:true,characterData:true})
  // Test overlap, including a sliver of an input or a child of display:contents.
  // Opaque rendering surfaces cannot be inspected, so skip the entire capture.
  const opaque='[data-sensitive],[data-private],input[type=password],iframe,frame,object,embed,canvas,video,img,image'
  const editable='input:not([type=button],[type=checkbox],[type=radio],[type=range],[type=submit],[type=reset]),textarea,select'
  function sensitive(el) {
    if(el.matches(opaque) || el.isContentEditable || el.shadowRoot || el.localName.includes('-') ||
        (el.matches(editable) && el.value)) return true
    const attrs=['id','name','type','placeholder','autocomplete','aria-label','data-aha-key','alt','class','title']
    if(attrs.some(attr=>sensitiveText(el.getAttribute(attr)||'')))return true
    for(const node of el.childNodes) {
      if(node.nodeType===3 && sensitiveText(node.textContent)) return true
    }
    return false
  }
  function safeRegion(r,items=[]) {
    try {
      if(!document.body || !r || r.width<=0 || r.height<=0 || !Number.isFinite(r.x+r.y+r.width+r.height))return false
      const intersects=b=>b.width>0 && b.height>0 && b.x<r.x+r.width+1 && b.x+b.width>r.x-1 &&
        b.y<r.y+r.height+1 && b.y+b.height>r.y-1
      const selected=items.map(i=>find(i.key))
      if(selected.some(el=>!el))return false
      const elements=document.querySelectorAll('html,body,body *')
      if(elements.length>20000)return false
      const tainted=new WeakSet()
      for(const el of elements){
        if(el===layer || el.matches('script,style,template,noscript'))continue
        const unsafe=tainted.has(el.parentElement) || sensitive(el)
        if(unsafe) {
          tainted.add(el)
          // A label can include descendants outside the crop, including hidden text.
          if(selected.some(parent=>parent.contains(el)))return false
        }
        if(!intersects(box(el)))continue
        if(unsafe)return false
        const style=getComputedStyle(el)
        if(/url\(/i.test(style.backgroundImage))return false
        for(const pseudo of ['::before','::after']){
          const content=getComputedStyle(el,pseudo).content
          if(content && content!=='none' && content!=='normal' && content!=='""')return false
        }
      }
      return true
    } catch { return false }
  }
  const mark = document.createElement('div')
  mark.style.cssText = 'position:absolute;border-radius:7px;pointer-events:none'
  const badge=document.createElement('span')
  badge.style.cssText='position:absolute;white-space:nowrap;border-radius:9px;background:#116a56;color:white;font:600 12px sans-serif;padding:4px 8px'
  root.append(mark,badge)
  function clear() {
    cancelAnimationFrame(frame)
    clearTimeout(timer)
    badge.hidden=true
    layer.remove()
  }
  function draw(r, color = '#5261ef') {
    if (!layer.isConnected) document.documentElement.append(layer)
    Object.assign(mark.style, { left:r.x+'px', top:r.y+'px', width:r.width+'px', height:r.height+'px',
      background:color+'20', boxShadow:'0 0 0 2px '+color+',0 0 0 6px '+color+'25' })
  }
  // Keep text inside the isolated world. Only the crop and short labels leave the page.
  const content = f => f.items.map(item => {
    const el=find(item.key)
    if(!el || !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return null
    const b=box(el), x=b.x+b.width/2, y=b.y+b.height/2
    const covered=x>=0 && y>=0 && x<innerWidth && y<innerHeight && !el.contains(document.elementFromPoint(x,y))
    return [el.innerText,el.getAttribute('aria-selected'),el.getAttribute('aria-checked'),
      el.getAttribute('aria-expanded'),el.checked,el.disabled,covered]
  })
  let snapshot
  const unchanged = () => {
    const current=focus && locate(focus)
    return !!current && safeRegion(current.r,focus.items) && JSON.stringify(content(focus))===snapshot
  }
  function locate(f, id) {
    const selected = id && id !== 'selection' ? f.items.find(i => i.id === id) : null
    if (id && id !== 'selection' && !selected) return
    const el = find(selected?.key || f.anchor)
    if (!el) return
    const r = box(el)
    if (selected || !f.offset) return { el, r }
    return { el, r:{...f.offset, x:r.x+f.offset.x, y:r.y+f.offset.y} }
  }
  function highlight(f,id,agent,name) {
    clear()
    const found = locate(f,id)
    if (!found) return false
    const r = found.r
    if (r.y<0 || r.y+r.height>innerHeight || r.x<0 || r.x+r.width>innerWidth)
      found.el.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'})
    const paint = () => {
      const current = locate(f,id)
      if (!current) return clear()
      draw(current.r, agent ? '#009372' : '#5261ef')
      if(agent&&name){
        badge.hidden=false
        badge.textContent='↖ '+name
        badge.style.left=Math.max(0,Math.min(innerWidth-75,current.r.x))+'px'
        badge.style.top=Math.max(0,Math.min(innerHeight-26,current.r.y>26?current.r.y-25:current.r.y+4))+'px'
      }
      frame = requestAnimationFrame(paint)
    }
    paint()
    timer = setTimeout(clear, agent ? 5500 : 3000)
    return true
  }
  function pick(p) {
    const r=rectangle(start,p)
    if (r.width < 10 || r.height < 10) return {error:'请拖出一个更大的选区'}
    if (!safeRegion(r)) return {error:privacyMessage}
    const targets=regionTargets(r)
    const anchor=targets[0]
    if(!anchor) return {error:'请在产品画面内重新选取'}
    const b=box(anchor)
    const items=targets.map((el,i)=>{
      const rect=box(el)
      return {id:'t'+i,key:key(el),label:name(el),path:path(el),role:el.getAttribute('role')||el.tagName,classes:[...el.classList].slice(0,8),
        selected:el.getAttribute('aria-selected'),x:Math.round(rect.x-r.x),y:Math.round(rect.y-r.y)}
    })
    if (!safeRegion(r,items)) return {error:privacyMessage}
    return {kind:mode, label:items.slice(0,5).map(i=>i.label).join(' · ')+(items.length>5?' …':''), items,
      anchor:key(anchor), offset:{...r, x:r.x-b.x, y:r.y-b.y}, r}
  }
  function setMode(next) {
    clear()
    start = null
    mode = next
    document.documentElement.style.cursor = mode==='operate' ? previousCursor : 'crosshair'
  }
  function finish(value) {
    result = value
    if(value.error) {focus=null;snapshot=undefined}
    if (value.items) { focus = value; snapshot = JSON.stringify(content(focus)) }
    setMode('operate')
  }
  function intercept(e) {
    if (mode === 'operate' && (performance.now()>guardUntil || !['click','auxclick','dblclick','mouseup','contextmenu'].includes(e.type))) return
    e.stopImmediatePropagation()
    if (e.cancelable) e.preventDefault()
    if (mode === 'operate') return
    if (e.type === 'pointerdown' && e.button===0) start = point(e)
    if (e.type === 'pointermove' && start)draw(rectangle(start,point(e)))
    if (e.type === 'pointerup' && start && e.button===0) {
      guardUntil = performance.now()+350
      try { finish(pick(point(e))) } catch { finish({error:privacyMessage}) }
    }
  }
  for (const type of ['pointerdown','mousedown','pointermove','mousemove','pointerup','mouseup','click','auxclick','dblclick','dragstart','contextmenu'])
    window.addEventListener(type,intercept,{capture:true,passive:false})
  window.addEventListener('keydown', e => {
    if (mode === 'operate') return
    e.stopImmediatePropagation()
    e.preventDefault()
    if (e.key === 'Escape') finish({cancelled:true})
  },true)
  globalThis.ahaFocus = (op,data) => {
    if (op === 'ready') return document.querySelector('meta[name="aha-run"]')?.content === data.run &&
      (data.project ? !!(document.body?.children.length||document.body?.innerText.trim()) && !document.querySelector('#root:empty,#app:empty') :
        !!document.querySelector(data.web ? '#tickets' : '#root > *')?.getClientRects().length)
    if (op === 'mode') { result=null; setMode(data); return true }
    if (op === 'poll') {
      const value=result
      result=null
      if(value?.items && !unchanged()){focus=null;snapshot=undefined;return {error:privacyMessage}}
      return value??null
    }
    if (op === 'failed') return document.querySelector('#root h1')?.textContent==='Application Error'
    if (op === 'clear') { result=null;focus=null;snapshot=undefined;setMode('operate');return true }
    if (op === 'resolve') {
      const current=locate(data)
      if(!current) return null
      const r=current.r
      if(r.y<0 || r.y+r.height>innerHeight) current.el.scrollIntoView({block:'center',behavior:'instant'})
      const updated=locate(data)
      if(!updated || !safeRegion(updated.r,data.items)) return null
      const items=[]
      for(const item of data.items) {
        const el=find(item.key)
        if(!el || !el.checkVisibility({opacityProperty:true,visibilityProperty:true})) return null
        const b=box(el)
        const x=b.x+b.width/2,y=b.y+b.height/2
        if(!el.contains(document.elementFromPoint(x,y))) return null
        if(data.offset && !contains(updated.r,x,y) && data.items.length>1) return null
        items.push({...item,path:path(el),x:Math.round(b.x-updated.r.x),y:Math.round(b.y-updated.r.y),
          selected:el.getAttribute('aria-selected'),label:name(el),classes:[...el.classList].slice(0,8)})
      }
      const label=items.slice(0,5).map(i=>i.label).join(' · ')+(items.length>5?' …':'')
      focus={...data,items,label,r:updated.r}
      snapshot=JSON.stringify(content(focus))
      return focus
    }
    if (op === 'valid') return unchanged()
    if (op === 'highlight') return unchanged() && highlight(focus,data.id,data.agent,data.name)
    if (op === 'measure') {
      const viewport={width:innerWidth,height:innerHeight}
      const full=data==='viewport'
      if(!full)clear()
      const r=full?{x:0,y:0,...viewport}:focus && locate(focus)?.r
      if (!r) return null
      const visible=r.x>=0 && r.y>=0 && r.x+r.width<=innerWidth && r.y+r.height<=innerHeight
      return {r,viewport,visible,revision,safe:visible && (full?safeRegion(r):unchanged())}
    }
    if (op === 'scroll') return {left:scrollX,top:scrollY}
    if (op === 'scrollTo') { window.scrollTo(data); return true }
  }
})
