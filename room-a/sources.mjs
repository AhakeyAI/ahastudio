import { digest } from './history.mjs'
import { fileEvidence } from './file-content.mjs'
import { captureFiles,root as checkout } from './versions.mjs'
import { dirname, resolve, relative, isAbsolute } from 'node:path'

export function intentOf(q) {
  if(/样式|布局|字号|字重|颜色|间距|高度|宽度|css|排版|圆角|padding/i.test(q)) return 'style'
  if(/源码|代码|实现|逻辑|原理|函数|流程|接口|如何做|调用|怎么做/.test(q)) return 'implementation'
  if(/读出|截图中|多少钱|哪几个字|什么字|几元|念一下|文字内容/.test(q)) return 'visual'
  return 'concept'
}

const ticket='room-a/tickets.html'

export function sourceIndex(root,contents) {
  const project=contents.has('index.html') && ![...contents.keys()].some(f=>f.startsWith('electron/'))
  const files=new Map()
  for(const [file,bytes] of contents) {
    if(project && /\.(?:[jt]sx?|css|html|mjs)$/.test(file)&&bytes.length<=600000) {files.set(file,bytes.toString('utf8').split(/\r?\n/));continue}
    if(file!==ticket && (!/^(src|electron)\/.*\.(tsx?|jsx?|cjs|css)$/.test(file)||bytes.length>600000)) continue
    files.set(file,bytes.toString('utf8').split(/\r?\n/))
  }

  // The HTML fixture has no JSX compiler. Stamp its literal tags with original line and column.
  function ticketPage(run) {
    let literal=true
    return files.get(ticket).map((line,index)=>{
      if (/<(?:style|script)\b/.test(line)) literal=false
      const html=literal ? line.replace(/<([a-z][\w-]*)(?=[\s/>])/gi,
        (tag,_,col)=>tag+' data-room-source="'+(index+1)+':'+(col+1)+'"') : line
      if (/<\/(?:style|script)>/.test(line)) literal=true
      return html
    }).join('\n').replace('RUN_ID',run)
  }

  // The isolated probe cannot read React's private object graph. This fixed, read-only
  // query runs in the application's world and returns only source coordinates.
  function runtimeLocations(paths) {
    return paths.map(path=>{
      const el=path.reduce((node,n)=>node?.children[n],document.documentElement)
      if(!el) return []
      const rows=[]
      const pos=el.closest('[data-room-pos]')?.getAttribute('data-room-pos')
      if(pos){
        const [file,line,column]=pos.split(':')
        rows.push({file:decodeURIComponent(file),line:Number(line),column:Number(column)})
      }
      const stamp=el.closest('[data-room-source]')?.getAttribute('data-room-source')
      if(stamp) {
        const [line,column]=stamp.split(':').map(Number)
        rows.push({file:'room-a/tickets.html',line,column})
      }
      let parent=el
      while(parent && !rows.length) {
        const prop=Object.keys(parent).find(k=>k.startsWith('__reactFiber$'))
        let node=parent[prop]
        for(let n=0;node && n<60 && rows.length<16;n++,node=node.return) {
          const loc=node._debugSource
          if(loc?.fileName) rows.push({file:loc.fileName,line:loc.lineNumber,column:loc.columnNumber})
        }
        parent=parent.parentElement
      }
      return rows
    })
  }

  function snippet(file,line,before=3,after=4) {
    const lines=files.get(file)
    const start=Math.max(line-before,1)
    const end=Math.min(lines.length,line+after)
    return {file,line,start,end,code:lines.slice(start-1,end).map((s,i)=>(start+i)+'  '+s.slice(0,350)).join('\n')}
  }

  async function locateSources(wc,kind,items) {
    const expression='('+runtimeLocations.toString()+')('+JSON.stringify(items.map(i=>i.path))+')'
    const rows=await wc.executeJavaScript(expression)
    return items.map((item,index)=>{
      const seen=new Set(), locations=[]
      for (const row of rows[index] || []) {
        if (typeof row.file!=='string') continue
        const file=project&&row.file===ticket?'index.html':isAbsolute(row.file)?relative(root,row.file):row.file
        if (!files.has(file) || !project && !(kind==='web'?file===ticket:file.startsWith('src/'))) continue
        if (!Number.isInteger(row.line) || !files.get(file)[row.line-1]) continue
        if(seen.has(file)) continue
        seen.add(file)
        locations.push({file,line:row.line,column:row.column || 1})
        if(locations.length>=4) break
      }
      // A library component and its caller have different responsibilities.
      const label=item.label.trim()
      if(project && !locations.length && label.length>=2) {
        const matches=[]
        for(const [file,lines] of files) {
          const line=lines.findIndex(s=>s.includes(label))
          if(line>=0) matches.push({file,line:line+1,column:1})
        }
        if(matches.length===1) locations.push({...matches[0],candidate:true})
      }
      const leaf=locations[0]
      const rank=loc=>Number(files.get(loc.file)[loc.line-1].includes(label))*4+
        Number(loc===leaf)*2+Number(!loc.file.includes('/ui/'))
      locations.sort((a,b)=>rank(b)-rank(a))
      return {...item,locations}
    })
  }

  function localEvidence(items) {
    const evidence=[]
    const seen=new Set()
    for (const item of items) for(const loc of item.locations||[]) {
      const k=loc.file+':'+loc.line
      if(seen.has(k)) continue
      seen.add(k)
      evidence.push({...snippet(loc.file,loc.line),label:(loc.candidate?'文本候选 · ':'')+item.label})
    }
    return evidence
  }

  // Build a bounded set of numbered excerpts. Start at rendered JSX, follow handlers,
  // preload IPC names and declarations across files. No generated command or file read.
  function collect(items,question) {
    const entries=[]
    let budget=34000
    function add(file,line,before=6,after=12) {
      if(!files.has(file) || entries.some(e=>e.file===file && e.start<=line && line+Math.min(after,7)<=e.end)) return
      const entry=snippet(file,line,before,after)
      if (entry.code.length>budget) return
      budget-=entry.code.length
      entries.push({...entry,id:'S'+(entries.length+1)})
    }
    const ranked=[...items].sort((a,b)=>relevance(b)-relevance(a))
    function relevance(item) {
      const names=item.label.match(/[A-Za-z]{3,}|[\u4e00-\u9fff]{2,}/g)||[]
      return names.reduce((v,n)=>v+(question.toLowerCase().includes(n.toLowerCase())?2:0),0)
    }
    const direct=ranked.flatMap(i=>i.locations?.slice(0,2)||[])
    if(direct.some(loc=>loc.file===ticket)) {
      const lines=files.get(ticket)
      for(const loc of direct) add(ticket,loc.line,0,0)
      add(ticket,lines.indexOf('<script>')+2,0,15)
      if(intentOf(question)==='style') add(ticket,8,1,20)
      return entries
    }
    for(const {file,line} of direct.slice(0,10)) add(file,line,6,9)
    const primary=direct[0]
    const related=new Set()
    for(const loc of ranked[0]?.locations||[]) {
      if(loc.file!==primary?.file) add(loc.file,loc.line,6,12)
    }
    if(primary) {
      const lines=files.get(primary.file)
      // Include local control flow even if the action lives far from the selected label.
      const handlers=new Set()
      for (const line of lines) {
        const asyncName=line.match(/const\s+(\w+)\s*=\s*async\b/)
        if(asyncName) handlers.add(asyncName[1])
        for(const m of line.matchAll(/\b(?:on\w+)=\{(?:\(\) => (?:void )?)?(\w+)/g)) handlers.add(m[1])
        for(const m of line.matchAll(/\b\w+\.(\w{4,})\s*\(/g)) related.add(m[1])
      }
      lines.forEach((line,i)=>{
        const name=line.match(/\b(?:const|function)\s+(\w+)\b/)?.[1]
        if(name && handlers.has(name)) add(primary.file,i+1,1,28)
        if(name && /^(can|isEnabled|disabled)[A-Z]/.test(name)) add(primary.file,i+1,3,3)
      })
      if(lines.length<240) {
        for(let i=1;i<=lines.length;i+=25) add(primary.file,i,0,25)
      }
    }
    // Resolve the renderer -> IPC -> host chain by channel, including prefixed routers.
    const preload='electron/preload.cjs'
    const calls=[]
    files.get(preload)?.forEach((line,i)=>{
      const binding=line.match(/^\s*(\w+):.*?invoke\(['"]([^'"]+)['"]/)
      if(binding && related.has(binding[1])) {
        add(preload,i+1,0,1)
        calls.push(binding[1])
        const channel=binding[2], [prefix,action]=channel.split(':')
        for(const [file,lines] of files) {
          if (!file.startsWith('electron/ipc/')) continue
          const pos=lines.findIndex(s=>s.includes("'"+channel+"'") ||
            (file.endsWith('/'+prefix+'.ts') && s.includes("secure('"+action+"'")))
          if(pos>=0) {
            add(file,pos+1,1,17)
            const matches=lines.slice(pos,pos+17).join('\n').matchAll(/\b(?:host|store|service)\.(\w+)\(/g)
            for(const m of matches) calls.push(m[1])
          }
        }
      }
    })
    const symbols=new Set(calls.filter(s=>/[A-Z]/.test(s)))
    const linked=new Set(direct.map(l=>l.file))
    for(const file of [...linked]) {
      for(const line of files.get(file)) {
        const imported=line.match(/from ['"](\.[^'"]+)['"]/)
        if(!imported) continue
        const path=relative(root,resolve(root,dirname(file),imported[1]))
        for(const ext of ['.tsx','.ts','.css']) linked.add(path+ext)
      }
    }
    for(const entry of entries.slice(0,4)) {
      for(const m of entry.code.matchAll(/\b([a-z]\w{4,})\s*\(/g)) if(/[A-Z]/.test(m[1])) symbols.add(m[1])
    }
    for(const [file,lines] of files) {
      if (!file.startsWith('electron/') && !linked.has(file)) continue
      lines.forEach((s,i)=>{
        const name=s.match(/^\s*(?:export\s+)?(?:async\s+)?(?:(?:const|function)\s+(\w+)\b|(\w+)\(.*\)\s*[:{])/)
        if(!name) return
        const symbol=name[1]||name[2]
        if (symbols.has(symbol) && (linked.has(file) || calls.includes(symbol))) add(file,i+1,1,22)
      })
    }
    if(intentOf(question)==='style') {
      const classes=new Set(items.flatMap(item=>item.classes||[]))
      for(const [file,lines] of files) {
        if(!file.endsWith('.css')) continue
        lines.forEach((line,i)=>{
          if([...line.matchAll(/\.([a-zA-Z_-][\w-]*)/g)].some(m=>classes.has(m[1]))) add(file,i+1,0,7)
        })
      }
    }
    // If runtime metadata is absent, surface only unconfirmed text matches.
    if(!direct.length) {
      for(const [file,lines] of files) {
        if(!file.startsWith('src/')) continue
        const idx=lines.findIndex(s=>ranked.some(i=>i.label.length>=3 && s.includes(i.label)))
        if(idx>=0) add(file,idx+1)
        if(entries.length>=5) break
      }
    }
    return entries
  }

  // Build a local allowlist, never a single prompt. Stable chunks keep incremental reads
  // independent of the ordering of candidates or the wording of a follow-up.
  function projectContext(items,question,kind='desktop') {
    const intent=intentOf(question)
    if(intent==='visual') return []
    const scoped=items.map(item=>({...item, locations:(item.locations||[]).filter(loc=>
      files.has(loc.file) && (kind==='web'?loc.file===ticket:loc.file!==ticket))}))
    const pool=collect(scoped,question)
    const words=question.match(/[a-z][a-z0-9_]{3,}|[\u4e00-\u9fff]{2,}/gi)||[]
    const names=new Set(words.filter(w=>/^[a-z]/i.test(w)).map(w=>w.toLowerCase()))
    const phrases=new Set()
    for(const w of words.filter(w=>/^[\u4e00-\u9fff]/.test(w))) {
      for(let n=0;n<=w.length-3;n++) phrases.add(w.slice(n,n+3))
    }
    const related=new Set(scoped.flatMap(i=>i.locations.map(l=>l.file)))
    // Search declarations, doc comments and literals not necessarily in the import chain.
    if((project||kind==='desktop') && (phrases.size || names.size)) {
      const hits=[]
      const terms=[...phrases].filter(t=>!['是什么','怎么实','么实现','为什么','个项目','一个工','项目的','添加项','加项目'].includes(t)).slice(0,26)
      for (const [file,lines] of files) {
        if(file===ticket || file.endsWith('.css')) continue
        lines.forEach((line,i)=>{
          if(!line.trim() || line.length>450) return
          const matches=terms.filter(t=>line.includes(t)).length
          const symbol=line.match(/^\s*(?:export )?(?:async )?(?:function |const )?(\w+)\s*[(=]/)?.[1]
          const exact=symbol && words.includes(symbol) && names.has(symbol.toLowerCase()) && (symbol.includes('_') || /[A-Z]/.test(symbol))
          if(!matches && !exact) return
          const score=matches*3+(exact?8:0)+(related.has(file)?2:0)+
            (/^\s*\/\*\*/.test(line)?5:0)+(file.startsWith('electron/')?1:0)
          hits.push({score,file,line:i+1})
        })
      }
      for(const h of hits.sort((a,b)=>b.score-a.score).slice(0,5)) {
        pool.unshift({...snippet(h.file,h.line,0,18),boost:h.score})
      }
    }
    const anchors=new Map()
    for(const i of scoped) {
      const loc=i.locations[0]
      if(loc) anchors.set(loc.file+':'+loc.line,question.includes(i.label.split('\n')[0])?12:6)
    }
    const groups=new Map()
    for(const e of pool) {
      if((kind==='web')!==(e.file===ticket)) continue
      const lines=files.get(e.file)
      for(let line=e.start;line<=e.end;line++) {
        const text=lines[line-1].trim().slice(0,280)
        if(!text || /^[{}(),;]+$/.test(text)) continue
        const anchor=anchors.get(e.file+':'+line)||0
        const key=e.file+'#'+Math.floor((line-1)/5)
        if(!groups.has(key)) groups.set(key,{file:e.file,score:0,lines:new Set()})
        const group=groups.get(key)
        group.lines.add(line)
        const logic=/\b(?:await|return|function|async|onClick|onChange|on[A-Z]\w+|class|interface)\b/.test(text)
        const domain=/\b(?:goal|repoPaths|repos|effectiveFolder|visibleFolders|filterLineageForFolder|bindRepo|setActive|isDefault|price)\b/.test(text)
        const score=anchor+((e.boost&&line===e.line)?e.boost+6:0)+
          (intent==='style' && e.file.endsWith('.css')?20:0)+
          (intent==='implementation' && logic?5:0)+(domain?4:0)+
          (/\b(?:await |return )?\w+\.\w+\(/.test(text)?1:0)+
          (text.includes('repoPaths: z.')||text.includes('transport.create')||text.includes('ensureOrchestratorSession =')||text.includes('agentSessions.create(')?4:0)
        group.score=Math.max(group.score,score)
      }
    }
    return [...groups.values()].sort((a,b)=>b.score-a.score).slice(0,40).map(g=>{
      const nums=[...g.lines].sort((a,b)=>a-b)
      const code=nums.map(n=>n+' '+files.get(g.file)[n-1].trim().slice(0,280)).join('\n')
      const id='e'+digest(g.file+'\n'+code).slice(0,12)
      return {id,file:g.file,line:nums[0],start:nums[0],end:nums.at(-1),code,score:g.score}
    })
  }
  // File selections can include any approved text format. Never route an
  // explicit range through the ranked JSX snippets or their line truncation.
  return {ticketPage,locateSources,localEvidence,projectContext,
    fileEvidence:range=>fileEvidence(contents,range)}
}

// Standalone retrieval tests run without a room.
let defaults
export function projectContext(...args) {
  defaults??=sourceIndex(checkout,new Map([...captureFiles('web'),...captureFiles('desktop')]))
  return defaults.projectContext(...args)
}
