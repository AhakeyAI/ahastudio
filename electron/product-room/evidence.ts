import { dirname, relative, resolve } from 'node:path';
import { digest } from './history.js';
import { ticket, includeTicket, includeWorkbenchIPC, sampleBoost } from './evidence-adapters.js';
import { blockedRange, credentialLines } from './credential-guard.js';

export type IndexedFiles = ReadonlyMap<string, readonly string[]>;
export type FocusLocation = { file: string; line: number; column?: number; candidate?: boolean };
export type FocusItem = {
  id: string;
  key?: string;
  label: string;
  x?: number;
  y?: number;
  selected?: string | null;
  classes?: string[];
  locations?: FocusLocation[];
};
export type LineSelection = { file: string; start: number; end: number };
export type Evidence = Readonly<LineSelection & { id: string; line: number; code: string; score: number }>;
type Snippet = LineSelection & { line: number; code: string; boost?: number };
type Group = { file: string; score: number; lines: Set<number> };

export function intentOf(q: string) {
  if(/样式|布局|字号|字重|颜色|间距|高度|宽度|css|排版|圆角|padding/i.test(q)) return 'style'
  if(/源码|代码|实现|逻辑|原理|函数|流程|接口|如何做|调用|怎么做/.test(q)) return 'implementation'
  if(/读出|截图中|多少钱|哪几个字|什么字|几元|念一下|文字内容/.test(q)) return 'visual'
  return 'concept'
}

// Build an index only from host-provided snapshot bytes. Runtime positions
// are hints, never filesystem paths. Keep condensed display text out of edits.
export function indexEvidence(root: string, contents: ReadonlyMap<string, Buffer>) {
  const project=contents.has('index.html') && ![...contents.keys()].some(f=>f.startsWith('electron/'))
  const files = new Map<string, string[]>()
  const credentials = new Map<string, ReadonlySet<number>>()
  function blocked(file: string, start: number, end: number) {
    const lines=files.get(file)
    if(!lines) return true
    let rows=credentials.get(file)
    if(!rows) { rows=credentialLines(lines); credentials.set(file,rows) }
    return blockedRange(rows,start,end)
  }
  for(const [file,bytes] of contents) {
    if(project && /\.(?:[jt]sx?|css|html|mjs)$/.test(file)&&bytes.length<=600000) {files.set(file,bytes.toString('utf8').split(/\r?\n/));continue}
    if(file!==ticket && (!/^(src|electron)\/.*\.(tsx?|jsx?|cjs|css)$/.test(file)||bytes.length>600000)) continue
    files.set(file,bytes.toString('utf8').split(/\r?\n/))
  }

  function snippet(file: string, line: number, before=3, after=4): Snippet {
    const lines=files.get(file)
    if (!lines) throw Error("文件不在当前版本索引中")
    const start=Math.max(line-before,1)
    const end=Math.min(lines.length,line+after)
    return {file,line,start,end,code:lines.slice(start-1,end).map((s,i)=>(start+i)+'  '+s.slice(0,350)).join('\n')}
  }

  function localEvidence(items: readonly FocusItem[]) {
    const evidence=[]
    const seen=new Set<string>()
    for (const item of items) for(const loc of item.locations||[]) {
      const k=loc.file+':'+loc.line
      if(seen.has(k)) continue
      seen.add(k)
      const entry=snippet(loc.file,loc.line)
      if(!blocked(entry.file,entry.start,entry.end))
        evidence.push({...entry,label:(loc.candidate?'文本候选 · ':'')+item.label})
    }
    return evidence
  }

  // Build a bounded set of numbered excerpts. Start at rendered JSX, follow handlers,
  // preload IPC names and declarations across files. No generated command or file read.
  function collect(items: FocusItem[], question: string, workbench: boolean) {
    const entries: Snippet[]=[]
    let budget=34000
    function add(file: string, line: number, before=6, after=12) {
      if(!Number.isSafeInteger(line) || line<1 || line>(files.get(file)?.length ?? 0) || entries.some(e=>e.file===file && e.start<=line && line+Math.min(after,7)<=e.end)) return
      const entry=snippet(file,line,before,after)
      if (entry.code.length>budget) return
      budget-=entry.code.length
      entries.push(entry)
    }
    const ranked=[...items].sort((a,b)=>relevance(b)-relevance(a))
    function relevance(item: FocusItem) {
      const names=item.label.match(/[A-Za-z]{3,}|[\u4e00-\u9fff]{2,}/g)||[]
      return names.reduce((v,n)=>v+(question.toLowerCase().includes(n.toLowerCase())?2:0),0)
    }
    const direct=ranked.flatMap(i=>i.locations?.slice(0,2)||[])
    if(direct.some(loc=>loc.file===ticket)) {
      includeTicket(files, direct, intentOf(question)==='style', add)
      return entries
    }
    for(const {file,line} of direct.slice(0,10)) add(file,line,6,9)
    const primary=direct[0]
    const related=new Set<string>()
    for(const loc of ranked[0]?.locations||[]) {
      if(loc.file!==primary?.file) add(loc.file,loc.line,6,12)
    }
    if(primary) {
      const lines=files.get(primary.file) ?? []
      // Include local control flow even if the action lives far from the selected label.
      const handlers=new Set<string>()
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
    const calls=workbench ? includeWorkbenchIPC(files, related, add) : []
    const symbols=new Set(calls.filter(s=>/[A-Z]/.test(s)))
    const linked=new Set(direct.map(l=>l.file))
    for(const file of [...linked]) {
      for(const line of files.get(file) ?? []) {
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
  function projectContext(items: readonly FocusItem[], question: string, kind='desktop'): Evidence[] {
    const intent=intentOf(question)
    if(intent==='visual') return []
    const scoped=items.map(item=>({...item, locations:(item.locations||[]).filter(loc=>
      files.has(loc.file) && (kind==='web'?loc.file===ticket:loc.file!==ticket))}))
    const pool=collect(scoped, question, kind==='desktop')
    const words: string[] = question.match(/[a-z][a-z0-9_]{3,}|[\u4e00-\u9fff]{2,}/gi) ?? []
    const names=new Set(words.filter(w=>/^[a-z]/i.test(w)).map(w=>w.toLowerCase()))
    const phrases=new Set<string>()
    for(const w of words.filter(w=>/^[\u4e00-\u9fff]/.test(w))) {
      for(let n=0;n<=w.length-3;n++) phrases.add(w.slice(n,n+3))
    }
    const related=new Set(scoped.flatMap(i=>i.locations.map(l=>l.file)))
    // Search declarations, doc comments and literals not necessarily in the import chain.
    if((project||kind==='desktop') && (phrases.size || names.size)) {
      const hits: Array<{score:number;file:string;line:number}>=[]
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
    const anchors=new Map<string,number>()
    for(const i of scoped) {
      const loc=i.locations[0]
      if(loc) anchors.set(loc.file+':'+loc.line,question.includes(i.label.split('\n')[0])?12:6)
    }
    const groups=new Map<string,Group>()
    for(const e of pool) {
      if((kind==='web')!==(e.file===ticket)) continue
      const lines=files.get(e.file)
      if (!lines) continue
      for(let line=e.start;line<=e.end;line++) {
        const text=lines[line-1].trim().slice(0,280)
        if(!text || /^[{}(),;]+$/.test(text)) continue
        const anchor=anchors.get(e.file+':'+line)||0
        const key=e.file+'#'+Math.floor((line-1)/5)
        const group=groups.get(key) ?? {file:e.file,score:0,lines:new Set<number>()}
        groups.set(key,group)
        group.lines.add(line)
        const logic=/\b(?:await|return|function|async|onClick|onChange|on[A-Z]\w+|class|interface)\b/.test(text)
        const score=anchor+((e.boost&&line===e.line)?e.boost+6:0)+
          (intent==='style' && e.file.endsWith('.css')?20:0)+
          (intent==='implementation' && logic?5:0)+(!project?sampleBoost(text):0)+
          (/\b(?:await |return )?\w+\.\w+\(/.test(text)?1:0)
        group.score=Math.max(group.score,score)
      }
    }
    return [...groups.values()].sort((a,b)=>b.score-a.score)
      .filter(g=>!blocked(g.file,Math.min(...g.lines),Math.max(...g.lines))).slice(0,40).map(g=>{
      const nums=[...g.lines].sort((a,b)=>a-b)
      const lines=files.get(g.file)
      if(!lines) throw Error('文件不在当前版本索引中')
      const code=numberedSummary(lines,nums)
      const id=summaryId(g.file,code)
      return {id,file:g.file,line:nums[0],start:nums[0],end:nums[nums.length-1],code,score:g.score}
    })
  }
  return { files, project, projectContext, localEvidence };
}

export function numberedSummary(lines: readonly string[], numbers: number[]) {
  return numbers.map(n => n + ' ' + lines[n - 1].trim().slice(0, 280)).join('\n');
}

export function summaryId(file: string, code: string) {
  return 'e' + digest(file + '\n' + code).slice(0, 12);
}
