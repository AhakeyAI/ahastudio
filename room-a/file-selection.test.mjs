import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fileSelection,fileEvidence} from './file-content.mjs'
import {sourceIndex} from './sources.mjs'
import {SourceContextManager} from './source-context.mjs'
import {plan} from './context.mjs'

const file='public/docs/定价协议.md'
const surface={kind:'desktop',key:'saved-point',id:'build-a',files:new Map([
  [file,Buffer.from('do not send the rest\r\n   退票条款  \r\n\r\n  第二张票半价\r\nprivate note')],
  ['src/rule.ts',Buffer.from('before\n'+ 'x'.repeat(5900)+'\nafter')],
  ['index.html',Buffer.from('homepage')],
  ['img.png',Buffer.from('even if bytes are readable')],
  ['private/.env',Buffer.from('secret')],
  ['blob',Buffer.from([0,42])],
  ['large.txt',Buffer.from('x'.repeat(6001))],
  ['lines.txt',Buffer.from('a\n'.repeat(12001))],
  ['incomplete.md',Buffer.from(('b'.repeat(1023)+'\n').repeat(511)+'x'.repeat(3000))]
])}
const input={active:surface.kind,version:surface.key,file,start:2,end:4}
const pick=(extra={},s=surface)=>fileSelection(s,{...input,...extra})
const manager=new SourceContextManager(sourceIndex('/unused',surface.files),surface.id)
const code='2    退票条款  \n3 \n4   第二张票半价'
const room=()=>({kind:surface.kind,turns:[],session:{delivered:[],threadId:'t',build:surface.id}})
const select=(extra={})=>({token:'ref',...pick(extra)})
const ask=(topic,focus,question='继续')=>plan(topic,focus,question,null,true,manager)

test('file selection is a version-bound locator, and evidence preserves exact lines including whitespace',()=>{
  const focus=pick({code:'ignored',text:'ignored'})
  const fileRange={file,start:2,end:4}
  assert.deepEqual(focus.fileRange,fileRange)
  assert.equal(focus.kind,'file')
  assert.equal(focus.buildId,surface.id)
  assert.deepEqual(focus.items[0].locations,[{file,line:2}])
  assert.doesNotMatch(JSON.stringify(focus),/退票条款|第二张票|ignored|private note/)
  const entry=fileEvidence(surface.files,fileRange)
  assert.equal(entry.code,code)
  assert.equal(entry.line,2)
  assert.deepEqual(entry,fileEvidence(surface.files,fileRange))
  assert.equal(pick().hash,focus.hash)
  assert.notEqual(pick({end:3}).hash,focus.hash)
  assert.notEqual(pick({},{...surface,id:'build-b'}).hash,focus.hash)
  assert.notEqual(pick({version:'new'},{...surface,key:'new'}).hash,focus.hash)
})

test('only valid, visible, complete text lines from this product and version may enter a selection',()=>{
  for(const extra of [{active:'web'},{version:surface.id},{file:'img.png'},{file:'blob'},{file:'private/.env'},
      {file:'../index.html'},{start:'1'},{start:0},{end:1},{end:6},{end:NaN},{start:2.1},{end:Infinity},
      {file:'lines.txt',start:12001,end:12001},{file:'incomplete.md',start:512,end:512}]){
    assert.throws(()=>pick(extra))
  }
  const range={file:'large.txt',start:1,end:1}
  assert.throws(()=>pick(range),/缩小/)
  assert.throws(()=>fileEvidence(surface.files,range),/缩小/)
  assert.throws(()=>fileEvidence(surface.files,{...range,file:'private/.env'}))
  assert.equal(pick({file:'lines.txt',start:12000,end:12000}).fileRange.end,12000)
})

test('explicit ranges bypass snippet heuristics, including visual requests and oversized inline evidence',()=>{
  const focus=select()
  focus.image='data:image/png;base64,should-not-be-sent'
  for(const question of ['读出截图中的文字内容','继续','这里如何实现']){
    const prepared=ask(room(),focus,question)
    const meta=JSON.parse(prepared.context)
    assert.equal(meta.evidence.length,1)
    assert.equal(meta.evidence[0].code,code)
    assert.equal(meta.evidence[0].file,file)
    assert.deepEqual(meta.fileRange,focus.fileRange)
    assert.deepEqual(prepared.read('room_focus',{}).fileRange,meta.fileRange)
    assert.equal(prepared.stats().images,0)
    assert.ok(!prepared.sendImage&&!prepared.preview().image)
    assert.equal(prepared.preview().optional.length,0)
    assert.doesNotMatch(prepared.context,/do not send|private note|should-not-be-sent/)
    assert.throws(()=>prepared.read('room_read_evidence',{ids:['elsewhere']}))
  }
  const big=ask(room(),select({file:'src/rule.ts',start:2,end:2}))
  assert.equal(big.immediate[0].code,'2 '+'x'.repeat(5900))
})

test('evidence is reused only after confirmed delivery, and source-off fails before reading any content',()=>{
  const first=select(),topic=room()
  const p=ask(topic,first)
  topic.session.fingerprint=p.fingerprint
  assert.equal(ask(topic,first).immediate.length,1)
  topic.session.delivered=[...p.delivered.keys()]
  const second=ask(topic,{...first,token:'ref-2'})
  assert.equal(second.immediate.length,0)
  assert.doesNotMatch(second.context,/第二张票/)
  assert.equal(JSON.parse(second.context).fileEvidenceId,p.immediate[0].id)
  assert.equal(ask(room(),first).immediate.length,1)
  assert.equal(ask(topic,select({end:3})).immediate.length,1)
  topic.session.recover=true
  assert.equal(ask(topic,first).immediate.length,1)
  assert.throws(()=>plan(topic,first,'继续',null,false,new SourceContextManager({fileEvidence:()=>assert.fail()})),/启用/)
  assert.throws(()=>ask(topic,{...first,buildId:'b'}),/切换/)
})
