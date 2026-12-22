import { bounded, parseLocationRows } from '../dist-electron/product-room/probe.js'
import { fileEvidence } from './file-content.mjs'
import { captureFiles, root as checkout } from './versions.mjs'
import { relative, isAbsolute } from 'node:path'
import { indexEvidence } from '../dist-electron/product-room/evidence.js'
import { ticket } from '../dist-electron/product-room/evidence-adapters.js'
export { intentOf } from '../dist-electron/product-room/evidence.js'

export function sourceIndex(root,contents) {
  const { files, project, projectContext, localEvidence } = indexEvidence(root,contents)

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

  async function locateSources(wc,kind,items) {
    const expression='('+runtimeLocations.toString()+')('+JSON.stringify(items.map(i=>i.path))+')'
    const rows=parseLocationRows(await bounded(wc.executeJavaScript(expression)),items.length)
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
