import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {checkWeb} from '../room-a/plan-check.mjs'

test('web preflight honors an already aborted shutdown signal',async()=>{
  const exit=new AbortController()
  exit.abort()
  await assert.rejects(checkWeb(new Map([['index.html',Buffer.from('<html></html>')]]),'other',exit.signal),
    error=>error?.name==='AbortError')
})

test('shutdown drains state IPC before closing product surfaces',()=>{
  const main=readFileSync(new URL('../electron/main.ts',import.meta.url),'utf8')
  const host=readFileSync(new URL('../room-a/host.mjs',import.meta.url),'utf8')
  assert.ok(main.indexOf('const accepted = stopStateIpc()')<main.indexOf('await roomLifecycle?.drain()'))
  assert.match(host,/async drain\(\)\s*\{[\s\S]*?surfaces\?\.close\(\)/)
  assert.doesNotMatch(host,/win\.on\('close',\s*\(\)\s*=>\s*surfaces\.close\(\)/)
  assert.match(host,/checkWeb\(files,'other',AbortSignal\.any\(\[AbortSignal\.timeout\(45000\),exitSignal\.signal\]\)\)/)
})
