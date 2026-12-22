// Build only the confirmed snapshot. Ignore project configuration, plugins and lifecycle scripts.
import { build } from 'vite'
import { createServer } from 'node:http'
import ts from 'typescript'
import { extname, join,relative,isAbsolute } from 'node:path'
import { ArtifactVersionManager, root } from './versions.mjs'

// Mark native JSX elements without rewriting line breaks or component props.
function markJSX(code,file) {
  const source=ts.createSourceFile(file,code,ts.ScriptTarget.Latest,true)
  const edits=[]
  function visit(node) {
    if((ts.isJsxOpeningElement(node)||ts.isJsxSelfClosingElement(node))&&/^[a-z]/.test(node.tagName.getText(source))){
      const loc=source.getLineAndCharacterOfPosition(node.getStart(source))
      const stamp=encodeURIComponent(file)+':'+(loc.line+1)+':'+(loc.character+1)
      edits.push([node.tagName.end,' data-room-pos="'+stamp+'"'])
    }
    ts.forEachChild(node,visit)
  }
  visit(source)
  for(const [i,insert] of edits.reverse())code=code.slice(0,i)+insert+code.slice(i)
  return code
}
async function start(){
  const [, ,kind,id]=process.argv
  const {path,files}=new ArtifactVersionManager(process.env.ROOM_ARCHIVE).open(kind,id)
  const marker='<meta name="aha-run" content="'+process.env.ROOM_RUN+'">'
  const result=await build({
    root:path,configFile:false,envFile:false,publicDir:false,logLevel:'error',
    cacheDir:join(root,'.room-a','vite-cache',kind),
    css:{postcss:{plugins:[]}},resolve:{alias:{'@':join(path,'src')}},
    esbuild:{jsx:'automatic'},build:{write:false,minify:false,modulePreload:false},
    plugins:[{name:'room-local',enforce:'pre',
      load(id){
        const file=id.split('?')[0]
        if(isAbsolute(file)&&!files.has(relative(path,file))&&!file.startsWith(join(root,'node_modules')+'/'))
          throw Error('禁止加载快照外的文件')
      },
      transform(code,id){
        const name=relative(path,id)
        if(files.has(name)&&/\.[jt]sx$/.test(name))return markJSX(code,name)
      },
      transformIndexHtml:{order:'pre',handler(html){
      return /<head(?:\s[^>]*)?>/i.test(html)?html.replace(/<head(?:\s[^>]*)?>/i,tag=>tag+marker):
        /<html(?:\s[^>]*)?>/i.test(html)?html.replace(/<html(?:\s[^>]*)?>/i,tag=>tag+'<head>'+marker+'</head>'):
        '<head>'+marker+'</head>'+html
    }}}]
  })
  const resources=new Map([...files].filter(([key])=>key.startsWith('public/')).map(([k,b])=>[k.slice(7),b]))
  for(const output of result.output) resources.set(output.fileName,output.type==='asset'?output.source:output.code)
  let html=String(resources.get('index.html'))
  if(!html.includes(marker)) html=marker+html
  resources.set('index.html',html)
  const mime={html:'text/html; charset=utf-8',js:'text/javascript',css:'text/css',json:'application/json',svg:'image/svg+xml',woff2:'font/woff2'}
  const server=createServer((req,res)=>{
    if(req.headers.host!=='127.0.0.1:'+server.address().port){res.writeHead(403);res.end();return}
    let file
    try {file=decodeURIComponent(new URL(req.url,'http://localhost').pathname.slice(1))}catch{}
    if(!file||(!extname(file)&&!resources.has(file))) file='index.html'
    if(!resources.has(file)){res.writeHead(404);res.end();return}
    const ext=extname(file).slice(1)
    res.writeHead(200,{'Content-Type':mime[ext]||'application/octet-stream','Cache-Control':'no-store',
      'Content-Security-Policy':"default-src 'self' data: blob:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'"})
    res.end(resources.get(file))
  })
  server.listen(0,'127.0.0.1',()=>process.send({url:'http://127.0.0.1:'+server.address().port+'/'}))
}
process.on('disconnect',()=>process.exit())
start().catch(e=>{process.send({error:String(e.message).slice(0,350)},()=>process.exit(1))})
