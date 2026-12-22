import {build} from 'esbuild'
import {readFile,writeFile} from 'node:fs/promises'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {createElement} from 'react'
import {renderToStaticMarkup} from 'react-dom/server'
import {Bot,Brain,ClipboardList,Network,MessagesSquare,FileText,GitBranch,FolderTree,GitFork,
  Maximize2,Minimize2,PanelRightClose,Plus,X} from 'lucide-react'

export async function buildPanel(root){
  const icons={agents:Bot,tasks:ClipboardList,graph:Network,board:MessagesSquare,docs:FileText,memory:Brain,
    changes:GitBranch,files:FolderTree,worktrees:GitFork,max:Maximize2,min:Minimize2,close:PanelRightClose,plus:Plus,x:X}
  const markup=Object.fromEntries(Object.entries(icons).map(([id,icon])=>[id,renderToStaticMarkup(
    createElement(icon,{size:16,strokeWidth:1.8,'aria-hidden':true}))]))
  const options={absWorkingDir:root,platform:'browser',bundle:true,format:'iife',minify:true,outdir:join(root,'.room-a/panel')}
  const [,app]=await Promise.all([
    build({...options,entryPoints:{model:'src/lib/right-panel-tabs-model.ts'},globalName:'RoomTools',
      footer:{js:'globalThis.roomIcons='+JSON.stringify(markup)+';'}}),
    build({...options,write:false,entryPoints:['room-a/activities.jsx'],jsx:'automatic',loader:{'.woff2':'dataurl'},
      define:{localStorage:'undefined','import.meta.url':'location.href','process.env.NODE_ENV':'"production"'}})
  ])
  // A sandboxed file: document cannot read sibling files. Embed its static
  // assets and only authorize the exact script produced by this build.
  const js=app.outputFiles.find(f=>f.path.endsWith('.js')).text
  const css=app.outputFiles.find(f=>f.path.endsWith('.css')).text
  const digest=createHash('sha256').update(js).digest('base64')
  const template=await readFile(join(root,'room-a/panel.html'),'utf8')
  await writeFile(join(options.outdir,'panel.html'),template.replace('{{digest}}',digest)
    .replace('{{css}}',()=>css).replace('{{js}}',()=>js))
}
