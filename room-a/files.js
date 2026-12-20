// Per-product navigation. Only tab paths and scroll positions survive a switch.
// Reads always go back to the currently selected, verified snapshot.
const productFiles=(()=>{
  const products=new Map()
  let product,version,page,library,reading=0
  const paths={
    home:'M3 10 12 3l9 7v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1Z',
    close:'m6 6 12 12M18 6 6 18',
    folder:'M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm0 3h18',
    code:'M14 3H6a1.5 1.5 0 0 0-1.5 1.5v15A1.5 1.5 0 0 0 6 21h12a1.5 1.5 0 0 0 1.5-1.5V8ZM14 3v5h5.5M10 12l-2 2 2 2m4-4 2 2-2 2',
    search:'M17 10.5A6.5 6.5 0 1 1 4 10.5a6.5 6.5 0 0 1 13 0ZM15.5 15.5 21 21',
    arrow:'m9 6 6 6-6 6'
  }
  function icon(name){
    const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
    const p=document.createElementNS(svg.namespaceURI,'path')
    p.setAttribute('d',paths[name])
    svg.setAttribute('viewBox','0 0 24 24')
    svg.setAttribute('class','pf-icon pf-'+(name==='code'?'document':name))
    svg.setAttribute('aria-hidden','true')
    svg.append(p)
    return svg
  }
  const filename=path=>path.split('/').at(-1)
  const scope=()=>({active:product,version})
  function remember(){
    const viewport=$('fileView').querySelector('.pf-code')
    if(viewport&&page?.file)page.scroll.set(page.file,[viewport.scrollLeft,viewport.scrollTop])
  }
  function drawTabs(){
    const bar=$('tabs')
    bar.replaceChildren()
    for(const path of ['',...page.tabs]){
      const active=path===page.file
      const title=path?filename(path):'首页'
      const tab=node('div',null,'pf-tab'+(active?' pf-active':''))
      const pick=button('',()=>select(path),'pf-pick')
      pick.title=path||'返回产物首页'
      pick.setAttribute('aria-pressed',String(active))
      pick.append(icon(path?'code':'home'),node('span',title))
      tab.append(pick)
      if(path){
        const close=button('',()=>{
          const idx=page.tabs.indexOf(path)
          page.tabs.splice(idx,1)
          if(active)select(page.tabs[idx]||page.tabs[idx-1]||'')
          else drawTabs()
          page.scroll.delete(path)
        },'pf-closeTab')
        close.title='关闭 '+title
        close.setAttribute('aria-label',close.title)
        close.append(icon('close'))
        tab.append(close)
      }
      bar.append(tab)
    }
    bar.querySelector('.pf-active')?.scrollIntoView({block:'nearest',inline:'nearest'})
    for(const row of $('library').querySelectorAll('.pf-leaf'))row.classList.toggle('pf-selected',row.title===page.file)
  }
  function select(path,line){
    if(!page||product!==state.active||version!==state.version||state.importing)return
    cancelFileArea()
    remember()
    const seq=++reading
    if(path&&!page.tabs.includes(path))page.tabs.push(path)
    page.file=path
    drawTabs()
    const view=$('fileView')
    view.hidden=!path
    view.replaceChildren()
    setFileMode(!!path)
    if(!path)return
    const title=node('div',null,'pf-path')
    const label=node('span',path)
    label.title=path
    title.append(icon('code'),label,node('small','只读'))
    const status=node('div','正在读取…','pf-status')
    view.append(title,status)
    return ipc('file',{...scope(),file:path}).then(data=>{
      if(seq!==reading||state.active!==product||version!==state.version)return
      title.lastChild.textContent='只读 · '+data.id.slice(0,7)
      if(data.image){
        const img=node('img',null,'pf-image')
        img.alt=path
        img.src=data.image
        status.replaceWith(img)
        return
      }
      if(data.binary){
        status.textContent='文件为二进制、非 UTF-8 或图片过大，无法预览'
        return
      }
      const lines=data.text.split(/\r?\n/,12001)
      if(data.truncated||lines.length>12000)title.after(node('div','文件较大，仅预览前 512 KB 和最多 12,000 行。','pf-warning'))
      const code=node('div',null,'pf-code')
      code.tabIndex=0
      code.setAttribute('aria-label',path)
      const table=node('div',null,'pf-lines')
      code.append(table)
      for(let i=0;i<Math.min(lines.length,12000);i++){
        const row=node('div',lines[i],i+1===line?'pf-line pf-hit':'pf-line')
        row.dataset.line=i+1
        table.append(row)
      }
      code.dataset.file=path
      if(!data.text)code.dataset.empty='true'
      status.replaceWith(code)
      const hit=table.querySelector('.pf-hit')
      const range=state.focus?.fileRange
      if(range?.file===path)fileArea.highlight(range)
      if(hit)hit.scrollIntoView({block:'center',inline:'nearest'})
      else if(page.scroll.has(path))code.scrollTo(...page.scroll.get(path))
    }).catch(e=>{if(seq===reading)status.textContent=e.message})
  }
  function drawTree(tree,files,query){
    tree.replaceChildren()
    const match=query.trim().toLowerCase()
    const root=new Map()
    for(const path of files){
      if(!path.toLowerCase().includes(match))continue
      const parts=path.split('/')
      let branch=root
      for(const key of parts.slice(0,-1)){
        if(!branch.has(key))branch.set(key,new Map())
        branch=branch.get(key)
      }
      branch.set(parts.at(-1),path)
    }
    function render(parent,branch){
      const order=([k,a],[l,b])=>Number(b instanceof Map)-Number(a instanceof Map)||k.localeCompare(l,'zh-CN',{numeric:true})
      for(const [key,item] of [...branch].sort(order)){
        if(item instanceof Map){
          const group=node('details',null,'pf-branch')
          const summary=node('summary')
          summary.append(icon('arrow'),icon('folder'),node('span',key))
          const children=node('div',null,'pf-children')
          const expand=()=>{if(group.open&&!children.childElementCount)render(children,item)}
          group.append(summary,children)
          group.open=!!match||branch.size===1
          group.ontoggle=expand
          expand()
          parent.append(group)
        }else{
          const b=button('',()=>select(item),'pf-leaf'+(item===page.file?' pf-selected':''))
          b.title=item
          b.append(icon('code'),node('span',key))
          parent.append(b)
        }
      }
    }
    if(root.size)render(tree,root)
    else tree.append(node('div',match?'没有匹配的文件':'此版本没有可预览的文件','pf-status'))
  }
  function loadLibrary(){
    const host=$('library')
    const holder=library=node('div',null,'pf-library')
    const search=node('div',null,'pf-searchBox')
    const input=node('input')
    input.type='search'
    input.placeholder='搜索文件名或路径'
    input.setAttribute('aria-label','搜索文件库')
    const count=node('small')
    search.append(icon('search'),input,count)
    const tree=node('div','正在读取文件…','pf-tree')
    holder.append(search,tree)
    host.replaceChildren(holder)
    ipc('files',scope()).then(({files})=>{
      if(holder!==library||product!==state.active||version!==state.version)return
      count.textContent=files.length+' 项'
      input.oninput=()=>drawTree(tree,files,input.value)
      input.oninput()
    }).catch(e=>{tree.textContent=e.message})
  }
  function paint(before){
    if(state.importing||product!==state.active||version!==state.version||before&&before.roomId!==state.roomId)cancelFileArea()
    if(!state.active||!state.version||state.importing)return
    if(product!==state.active||version!==state.version){
      remember()
      product=state.active
      version=state.version
      if(!products.has(product))products.set(product,{tabs:[],file:'',scroll:new Map()})
      page=products.get(product)
      library=null
      $('library').replaceChildren()
      $('fileView').replaceChildren()
      select(page.file)
    }else if(before&&before.focus?.token!==state.focus?.token){
      clearFileHighlight()
      if(state.focus?.fileRange?.file===page.file)fileArea.highlight(state.focus.fileRange)
    }
    if(document.body.dataset.side==='info'&&!library?.isConnected)loadLibrary()
  }
  return {paint,select,active:()=>page?.file||''}
})()
function paintFiles(before){productFiles.paint(before)}
function openFile(file,line){return productFiles.select(file,Number(line))}
function homeTab(){return productFiles.select('')}
function getActiveFile(){return productFiles.active()}

// The host owns the selection; the viewer provides only the current path, line
// numbers and clipped bounds in host CSS pixels, never renderer-supplied source.
const fileArea=(()=>{
  let session
  const viewport=()=>$('fileView').querySelector('.pf-code')
  function report(message){
    note(message)
    const title=$('fileView').querySelector('.pf-path')
    if(!title)return
    title.querySelector('.pf-message')?.remove()
    const hint=node('strong',message,'pf-message')
    hint.setAttribute('role','status')
    title.insertBefore(hint,title.lastChild)
    setTimeout(()=>hint.remove(),5000)
  }
  function clear(){
    for(const row of $('fileView').querySelectorAll('.pf-range,.pf-agent,.pf-hit'))
      row.classList.remove('pf-range','pf-agent','pf-hit')
  }
  function highlight({file,start,end},agent=false,scroll=false){
    const code=viewport()
    if(!code||code.dataset.file!==file||!Number.isInteger(start)||!Number.isInteger(end))return false
    const rows=code.firstElementChild.children
    if(start<1||end<start||end>rows.length)return false
    clear()
    for(let i=start-1;i<end;i++)rows[i].classList.add(agent?'pf-agent':'pf-range')
    if(scroll){
      const first=rows[start-1].getBoundingClientRect()
      const last=rows[end-1].getBoundingClientRect()
      const box=code.getBoundingClientRect()
      const height=last.bottom-first.top
      code.scrollTop+=first.top-box.top-Math.max(0,(code.clientHeight-height)/2)
    }
    return true
  }
  function finish(restore=true){
    if(!session)return
    const {controller,code,drag,label}=session
    session=null
    controller.abort()
    if(drag&&code.hasPointerCapture(drag.id))code.releasePointerCapture(drag.id)
    code.classList.remove('pf-selecting')
    label.remove()
    if(restore&&drag){
      clear()
      if(state.focus?.fileRange)highlight(state.focus.fileRange)
    }
    setFileSelecting(false)
  }
  function bounds(code,start,end){
    const rows=code.firstElementChild.children
    const box=code.getBoundingClientRect()
    const first=rows[start-1].getBoundingClientRect()
    const last=rows[end-1].getBoundingClientRect()
    const x=Math.ceil(Math.max(0,box.left,first.left))
    const y=Math.ceil(Math.max(0,box.top,first.top))
    const right=Math.floor(Math.min(innerWidth,box.left+code.clientWidth,first.right))
    const bottom=Math.floor(Math.min(innerHeight,box.top+code.clientHeight,last.bottom))
    return {x,y,width:right-x,height:bottom-y}
  }
  function begin(){
    if(session)return true
    const code=viewport()
    if(!code||code.dataset.empty||state.importing){
      report('请在已加载的文本文件中圈选代码')
      return false
    }
    const file=code.dataset.file
    const label=node('strong','拖动选择代码行 · Esc 取消','pf-message')
    const title=$('fileView').querySelector('.pf-path')
    title.querySelector('.pf-message')?.remove()
    title.insertBefore(label,title.lastChild)
    const controller=new AbortController()
    const opts={signal:controller.signal}
    const active=session={controller,code,label}
    const rows=code.firstElementChild.children
    const update=y=>{
      const drag=active.drag
      if(!drag)return
      drag.y=y
      // Resolve the pointer against current row geometry, including scroll
      // offsets and lines with taller fallback glyphs. Clamp at either edge.
      const box=code.getBoundingClientRect()
      const at=Math.min(box.top+code.clientHeight-1,Math.max(box.top,y))
      let low=0,high=rows.length-1
      while(low<high){
        const mid=(low+high)>>1
        if(rows[mid].getBoundingClientRect().bottom<=at)low=mid+1
        else high=mid
      }
      const line=low+1
      if(line===drag.line)return
      drag.line=line
      drag.start=Math.min(drag.origin,line)
      drag.end=Math.max(drag.origin,line)
      highlight({file,start:drag.start,end:drag.end})
      label.textContent=drag.start===drag.end?'第 '+line+' 行':'第 '+drag.start+' – '+drag.end+' 行'
    }
    code.addEventListener('pointerdown',e=>{
      if(e.button!==0||active.drag)return
      const row=e.target.closest('.pf-line')
      if(!row)return
      e.preventDefault()
      code.setPointerCapture(e.pointerId)
      active.drag={id:e.pointerId,origin:Number(row.dataset.line)}
      update(e.clientY)
    },opts)
    code.addEventListener('pointermove',e=>{
      if(e.pointerId===active.drag?.id)update(e.clientY)
    },opts)
    code.addEventListener('scroll',()=>{if(active.drag)update(active.drag.y)},opts)
    code.addEventListener('pointerup',async e=>{
      if(active.drag?.id!==e.pointerId)return
      update(e.clientY)
      const {start,end}=active.drag
      const rect=bounds(code,start,end)
      if(rect.width<1||rect.height<1){
        finish()
        report('所选行已离开视区，请重新圈选')
        return
      }
      finish(false)
      try{
        await selectFileLines({file,start,end,rect})
      }catch(err){
        if(viewport()!==code||session)return
        clear()
        if(state.focus?.fileRange)highlight(state.focus.fileRange)
        report(err.message||'圈选失败，请重试')
      }
    },opts)
    for(const event of ['pointercancel','lostpointercapture'])code.addEventListener(event,e=>{
      if(active.drag?.id===e.pointerId)finish()
    },opts)
    window.addEventListener('keydown',e=>{
      if(e.key!=='Escape')return
      e.preventDefault()
      e.stopPropagation()
      finish()
    },{...opts,capture:true})
    window.addEventListener('blur',()=>finish(),opts)
    code.classList.add('pf-selecting')
    window.getSelection()?.removeAllRanges()
    setFileSelecting(true)
    code.focus({preventScroll:true})
    return true
  }
  async function locate(range,agent){
    if(!range?.file||state.importing)return false
    const {active,version,roomId}=state
    finish()
    if(viewport()?.dataset.file!==range.file)await openFile(range.file)
    if(active!==state.active||version!==state.version||roomId!==state.roomId||getActiveFile()!==range.file)return false
    if(highlight(range,agent,true))return true
    report('当前版本未能定位这些代码行')
    return false
  }
  return {clear,begin,finish,highlight,locate}
})()
function startFileArea(){return fileArea.begin()}
function cancelFileArea(){fileArea.finish()}
function focusFileLines(range,agent=false){return fileArea.locate(range,agent)}
function clearFileHighlight(){fileArea.clear()}
