import {ControlledApply} from '../../dist-electron/product-room/controlled-apply.js'
import {RoomDocuments} from '../../dist-electron/product-room/documents.js'
import {openProfile} from '../../dist-electron/persistence/sqlite/client.js'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
const [root,point]=process.argv.slice(2)
const profile=await openProfile(join(root,'profile'))
const docs=await RoomDocuments.load(profile.appState,async()=>{})
const sha=x=>createHash('sha256').update(x).digest('hex')
const c=new ControlledApply(join(root,'copy'),async journal=>{
  docs.put('catalog',{version:1})
  docs.put('c2-execution:web',journal)
  await docs.flush()
},where=>{if(where===point)process.exit(97)})
const base=new Map([['index.html',Buffer.from('before')],['src/main.js',Buffer.from('old')]])
const digest='a'.repeat(64)
await c.prepare('web',base,digest,[
  {file:'index.html',created:false,parts:[{before:'before',after:'after'}]},
  {file:'src/main.js',created:false,parts:[{before:'old',after:'new'}]}
],[
  {fileId:sha('index.html'),before:sha('before'),after:sha('after')},
  {fileId:sha('src/main.js'),before:sha('old'),after:sha('new')}
])
await c.publish('web',c.grant('web',digest),digest)
await docs.close()
await profile.close()
