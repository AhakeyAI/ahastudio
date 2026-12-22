// Runs in a separate Node process. No project plugins, config, scripts or writes.
import { build,transform,version,type Loader } from 'esbuild'
import ts from 'typescript'
import { posix,resolve,sep } from 'node:path'
import { realpathSync } from 'node:fs'
import { root } from './versions.js'
const modules=resolve(root,'node_modules')
const base=resolve(root,'.room-a','virtual-candidate')
function typecheck(files:Map<string,Uint8Array>){
  const options:ts.CompilerOptions={noEmit:true,skipLibCheck:true,types:[],target:ts.ScriptTarget.ES2022,
    jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.ESNext,moduleResolution:ts.ModuleResolutionKind.Bundler,
    baseUrl:base,paths:{'@/*':['src/*']},allowJs:true}
  const host=ts.createCompilerHost(options)
  const entries=new Map([...files].map(([k,v])=>[resolve(base,k),Buffer.from(v).toString()]))
  const allowed=(p:string)=>{
    try{return resolve(p).startsWith(modules+sep)&&realpathSync(p).startsWith(modules+sep)}catch{return false}
  }
  host.fileExists=p=>entries.has(resolve(p))||allowed(p)&&ts.sys.fileExists(p)
  host.readFile=p=>entries.get(resolve(p))??(allowed(p)?ts.sys.readFile(p):undefined)
  host.directoryExists=p=>[...entries.keys()].some(k=>k.startsWith(resolve(p)+sep))||resolve(p)===modules||allowed(p)&&ts.sys.directoryExists(p)
  host.realpath=p=>p
  host.getSourceFile=(file,lang)=>{
    const text=host.readFile(file)
    return text===undefined?undefined:ts.createSourceFile(file,text,lang)
  }
  const program=ts.createProgram([...entries.keys()].filter(k=>/\.tsx?$/.test(k)),options,host)
  const err=ts.getPreEmitDiagnostics(program).find(d=>d.category===ts.DiagnosticCategory.Error)
  if(err)return 'TS'+err.code+' · '+(err.file?.fileName.replace(base+'/','')??'未知文件')+' · 第 '+(err.file&&err.start!=null?err.file.getLineAndCharacterOfPosition(err.start).line+1:1)+' 行 · '+ts.flattenDiagnosticMessageText(err.messageText,' ')
}
async function compile(files:Map<string,Uint8Array>){
  const read=(file:string)=>new TextDecoder('utf-8',{fatal:true}).decode(files.get(file))
  let html=read(files.has('room-a/tickets.html')?'room-a/tickets.html':'index.html')
  if(!html.trim())throw Error('缺少 HTML 入口')
  const loader=(name:string)=>name.endsWith('.mjs')?'js':name.split('.').at(-1) as Loader
  for(const name of files.keys()){
    if(/\.(tsx?|jsx?|mjs|css)$/.test(name)){
      let output
      try{output=await transform(read(name),{loader:loader(name),sourcefile:name,logLevel:'silent'})}
      catch(e){
        const detail=(e as {errors?:{text?:string;location?:{line:number}}[]}).errors?.[0]
        throw Error(detail?name+' · 第 '+(detail.location?.line??1)+' 行 · '+detail.text:name+' · '+(e instanceof Error?e.message:String(e)))
      }
      if(output.warnings.length)throw Error('源码语法警告')
    }
  }
  const typed=[...files.keys()].some(k=>/\.tsx?$/.test(k))
  const warning=typed?typecheck(files):undefined
  const virtual=new Map(files)
  for(const [link,href] of [...html.matchAll(/<link\b(?=[^>]*\brel=["']stylesheet["'])[^>]*\bhref=["']([^"']+)["'][^>]*>/gi)]){
    const file=href.replace(/^\.?\//,'')
    if(!files.has(file)||!file.endsWith('.css'))throw Error('缺少样式依赖')
    html=html.replace(link,()=>'<style>'+read(file)+'</style>')
  }
  let i=0
  for(const match of [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)]){
    if(/type\s*=\s*["']application\//i.test(match[1]))continue
    const src=match[1].match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1]
    const entry=src?.replace(/^\.?\//,'')??'__inline_'+(++i)+'.js'
    if(!src)virtual.set(entry,Buffer.from(match[2]))
    if(!virtual.has(entry))throw Error('缺少入口依赖')
    const out=await build({entryPoints:[entry],write:false,bundle:true,outdir:'virtual-out',format:'iife',platform:'browser',
      logLevel:'silent',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},tsconfigRaw:{},
      plugins:[{name:'snapshot',setup(ctx){
        ctx.onResolve({filter:/.*/},args=>{
          if(args.importer&&args.namespace==='file')return
          const id=args.path
          if(!args.importer)return {path:posix.normalize(id),namespace:'snapshot'}
          if(/^(react|react-dom)(\/(client|jsx-runtime))?$/.test(id))return ctx.resolve(id,{resolveDir:root,kind:args.kind,namespace:'file',importer:resolve(root,'index.html')})
          const rel=id.startsWith('@/')?'src/'+id.slice(2):id.startsWith('/')?id.slice(1):
            posix.join(posix.dirname(args.importer),id)
          const path=['','.tsx','.ts','.jsx','.js','/index.tsx','/index.ts','/index.jsx','/index.js'].map(s=>rel+s).find(f=>virtual.has(f))
          if(!path)throw Error('缺少依赖')
          return {path,namespace:'snapshot'}
        })
        ctx.onLoad({filter:/.*/,namespace:'snapshot'},a=>({contents:virtual.get(a.path),loader:loader(a.path)}))
      }}]})
    const js=out.outputFiles.find(f=>f.path.endsWith('.js'))?.text
    if(js==null||out.warnings.length)throw Error('构建失败')
    const css=out.outputFiles.find(f=>f.path.endsWith('.css'))?.text??''
    html=html.replace(match[0],()=>'<style>'+css+'</style><script>'+js.replace(/<\/script/gi,'<\\/script')+'</script>')
  }
  if(html.length>2_000_000)throw Error('检查页面过大')
  return {html,engine:'esbuild '+version+(typed?' · TypeScript '+ts.version:'')+(warning?' · 类型告警 '+warning:'')}
}
process.once('message',async (data:[string,string][])=>{
  const files=new Map(data.map(([name,bytes])=>[name,Buffer.from(bytes,'base64')]))
  try{process.send?.(await compile(files))}
  catch(e){
    const message=e instanceof Error?e.message:String(e)
    const detail=(e as {errors?:{text?:string;location?:{file?:string;line:number}}[]}).errors?.[0]
    process.send?.({error:detail?[detail.location?.file,detail.location?.line?'第 '+detail.location.line+' 行':null,detail.text].filter(Boolean).join(' · '):message})
  }
})
