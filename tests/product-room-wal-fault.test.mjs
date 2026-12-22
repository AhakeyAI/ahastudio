import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {ControlledApply} from '../dist-electron/product-room/controlled-apply.js'
import {openProfile} from '../dist-electron/persistence/sqlite/client.js'
const child=fileURLToPath(new URL('./fixtures/room-c2-fault-child.mjs',import.meta.url))
const stub=fileURLToPath(new URL('./register-electron-stub.mjs',import.meta.url))
for(const [point,expected,receipt] of [
  ['wal:prepared','untouched',false],['receipt:prepared','untouched',true],
  ['wal:writing','untouched',false],['receipt:writing','untouched',true],
  ['file:index.html','needs-check',true],['file:src/main.js','verify-build',true],
  ['wal:written','verify-build',false],['receipt:written','verify-build',true]
])test('isolated process interruption at '+point,async t=>{
  const root=mkdtempSync(join(tmpdir(),'room-wal-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const run=spawnSync(process.execPath,['--import',stub,child,root,point],{encoding:'utf8'})
  assert.equal(run.status,97,run.stderr)
  const c=new ControlledApply(join(root,'copy'))
  const state=await c.reconcile('web')
  assert.equal(state.state,expected)
  const profile=await openProfile(join(root,'profile'))
  try{
    const saved=(await profile.appState.readProductRooms()).entries.find(([key])=>key==='c2-execution:web')?.[1]
    assert.equal(saved?.phase===(point.startsWith('file:')?'writing':point.split(':')[1]),receipt)
  }finally{await profile.close()}
  assert.equal(readFileSync(join(root,'copy','web','index.html'),'utf8'),point.startsWith('file:')||point.includes('written')?'after':'before')
  if(expected!=='untouched')assert.throws(()=>c.grant('web','a'.repeat(64)))
})
