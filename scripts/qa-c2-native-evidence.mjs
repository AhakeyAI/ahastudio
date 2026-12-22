import {readFileSync,existsSync,readdirSync} from 'node:fs'
import {realpathSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,basename} from 'node:path'
import {createHash} from 'node:crypto'
import {openProfile} from '../dist-electron/persistence/sqlite/client.js'
const supplied=process.argv[2]
if(!supplied)throw Error('用法：node scripts/qa-c2-native-evidence.mjs <合成目录>')
const root=realpathSync(supplied),temp=realpathSync(tmpdir())
if(!root.startsWith(temp+'/')||!basename(root).startsWith('room-c2-native-')||
  JSON.parse(readFileSync(join(root,'qa-c2-synthetic.json'),'utf8')).kind!=='C2-SYNTHETIC')
  throw Error('仅接受 C2 合成目录')
const sha=path=>existsSync(path)?createHash('sha256').update(readFileSync(path)).digest('hex'):null
const product=join(root,'synthetic-product')
const sourceHashes=Object.fromEntries(['index.html','src/main.js'].map(file=>[file,sha(join(product,file))]))
const profileRoot=join(root,'qa-profile','embedded','profiles','discussion')
const profile=await openProfile(profileRoot)
try{
  const docs=(await profile.appState.readProductRooms()).entries
  const catalog=docs.find(([key])=>key==='catalog')?.[1]
  const productId=catalog?.products?.find(p=>p.title==='C2 合成页面')?.id
  const c2Root=productId&&join(profileRoot,'products','c2',productId)
  const readJson=file=>file&&existsSync(file)?JSON.parse(readFileSync(file,'utf8')):null
  const apply=readJson(c2Root&&join(c2Root,'journal.json'))
  const writeback=readJson(c2Root&&join(c2Root,'source-writeback.json'))
  const receipts=Object.fromEntries(docs.filter(([key])=>key===`c2-execution:${productId}`||key===`c2-source-writeback:${productId}`)
    .map(([key,value])=>[key.split(':')[0],{phase:value.phase,mutationId:value.mutationId,entryCount:value.entries?.length}]))
  const report={fixture:'C2-SYNTHETIC',productId,sourceHashes,
    apply:apply&&{phase:apply.phase,mutationId:apply.mutationId,entries:apply.entries},
    writeback:writeback&&{phase:writeback.phase,mutationId:writeback.mutationId,entries:writeback.entries},receipts,
    evidenceLimit:'Hash snapshots and durable receipts do not prove the person clicked; pair with native window recording and operator notes.'}
  process.stdout.write(JSON.stringify(report,null,2)+'\n')
}finally{await profile.close()}
