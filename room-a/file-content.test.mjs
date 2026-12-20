import test from 'node:test'
import assert from 'node:assert/strict'
import {fileContent} from './file-content.mjs'

const scope={active:'web',version:'saved-point'}
const surface={kind:'web',key:scope.version,id:'build',files:new Map([
  ['src/首页.js',Buffer.from('export const name = "首页"')],
  ['src/app.css',Buffer.from('html{}')],
  ['a.svg',Buffer.from('<svg><script>alert(1)</script></svg>')],
  ['icons/logo.png',Buffer.from([137,80,78,71])],
  ['blob',Buffer.from([0,42])],
  ['long.txt',Buffer.from('字'.repeat(200000))],
  ['.env',Buffer.from('hidden')], ['a/../b',Buffer.from('blocked')],
  ['a.key',Buffer.from('private')],['/etc/passwd',Buffer.from('outside')]
])}
const read=file=>fileContent(surface,'file',{...scope,file})

test('library lists only visible paths in the active snapshot and matches names exactly',()=>{
  assert.deepEqual(fileContent(surface,'files',scope).files,['src/首页.js','src/app.css','a.svg','icons/logo.png','blob','long.txt'])
  assert.equal(read('src/首页.js').text,'export const name = "首页"')
  for(const file of ['.env','a/../b','a.key','/etc/passwd','src/../app.css','src\\app.css','no-file',false,null,{}])
    assert.throws(()=>read(file),/当前版本/)
})
test('file IPC rejects other products, stale comparison points and unknown operations',()=>{
  for(const value of [null,{...scope,active:'desktop'},{...scope,version:surface.id}]){
    for(const op of ['files','file'])assert.throws(()=>fileContent(surface,op,value),/切换/)
  }
  assert.throws(()=>fileContent(surface,'write',{...scope,file:'src/app.css'}))
})
test('viewer bounds text at valid UTF-8, classifies binary and returns SVG only as source',()=>{
  const long=read('long.txt')
  assert.equal(long.truncated,true)
  assert.ok(Buffer.byteLength(long.text)<=512*1024)
  assert.ok(long.text.endsWith('字'))
  assert.equal(read('blob').binary,true)
  assert.match(read('icons/logo.png').image,/^data:image\/png;base64,/)
  assert.match(read('a.svg').text,/^<svg>/)
})
