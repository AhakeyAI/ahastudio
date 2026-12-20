import { createServer } from 'vite'
import react from '@vitejs/plugin-react'
import { join } from 'node:path'
import { root,ArtifactVersionManager } from './versions.mjs'

export async function serveRenderer(version,run,port) {
  const cacheDir=join(root,'.room-a','vite-cache',version.kind,version.id)
  const server=await createServer({
    root:version.path,configFile:false,envFile:false,cacheDir,base:'./',
    server:{host:'127.0.0.1',port,strictPort:false,hmr:false,watch:null,
      fs:{allow:[version.path,join(root,'node_modules'),cacheDir],
        deny:['.env','.env.*','*.{crt,pem,key}','**/.git/**','**/electron/**','**/manifest.json']}},
    plugins:[react(),{name:'room-target',transformIndexHtml:html=>
      html.replace('<head>','<head><meta name="aha-run" content="'+run+'">')}]
  })
  await server.listen()
  return {url:'http://127.0.0.1:'+server.httpServer.address().port+'/',close:()=>server.close()}
}

if(process.send && process.argv[2]==='archived-renderer') {
  const version=new ArtifactVersionManager(process.env.ROOM_ARCHIVE).open(process.argv[4]||'desktop',process.argv[3])
  const server=await serveRenderer(version,process.env.ROOM_RUN,5210)
  process.on('disconnect',async()=>{await server.close();process.exit()})
  process.send(server.url)
}
