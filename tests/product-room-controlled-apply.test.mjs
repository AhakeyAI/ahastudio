import {test} from 'node:test'
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync,symlinkSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {ControlledApply} from '../dist-electron/product-room/controlled-apply.js'
const sha=x=>createHash('sha256').update(x).digest('hex')

test('C2 private Git copy publishes multiple files once and exports new-file patch',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'room-c2-'))
  try{
    const c=new ControlledApply(dir)
    const base=new Map([['index.html',Buffer.from('<h1>Original</h1>')],['src/main.js',Buffer.from('const price=198;')]])
    const edits=[{file:'index.html',created:false,parts:[{before:'Original',after:'Candidate'}]},
      {file:'src/room-change.css',created:true,parts:[{before:'',after:'.price{color:teal}'}]}]
    const digest='a'.repeat(64)
    const prepared=await c.prepare('web',base,digest,edits,[{fileId:sha('index.html'),before:sha(base.get('index.html')),after:sha('<h1>Candidate</h1>')},
      {fileId:sha('src/room-change.css'),before:null,after:sha('.price{color:teal}')}])
    assert.equal(prepared.files.length,2)
    assert.equal(c.status('web').state,'untouched')
    assert.equal(readFileSync(join(dir,'web','index.html'),'utf8'),'<h1>Original</h1>')
    const grant=c.grant('web',digest)
    const applied=await c.publish('web',grant,digest)
    assert.equal(applied.entries.length,2)
    assert.equal(c.status('web').state,'verify-build')
    assert.equal(c.output('web',base).get('src/room-change.css').toString(),'.price{color:teal}')
    assert.match(c.patch('web'),/room-change\.css/)
    await assert.rejects(c.publish('web',grant,digest),/授权已失效/)
    await c.accept('web')
    assert.equal(new ControlledApply(dir).status('web').state,'accepted')
    await c.reverse('web',c.grantReverse('web'))
    assert.equal(c.status('web').state,'reverted')
    assert.equal(readFileSync(join(dir,'web','index.html'),'utf8'),'<h1>Original</h1>')
    await c.prepare('web',base,'2'.repeat(64),[{file:'index.html',created:false,parts:[{before:'Original',after:'Next'}]}],
      [{fileId:sha('index.html'),before:sha(base.get('index.html')),after:sha('<h1>Next</h1>')}])
    assert.equal(c.status('web').state,'untouched')
  }finally{rmSync(dir,{recursive:true,force:true})}
})

test('C2 recovery refuses mixed afterimages and never replays a consumed grant',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'room-c2-'))
  try{
    const c=new ControlledApply(dir),base=new Map([['index.html',Buffer.from('before')],['src/main.js',Buffer.from('old')]])
    const digest='b'.repeat(64)
    await c.prepare('web',base,digest,[{file:'index.html',created:false,parts:[{before:'before',after:'after'}]},
      {file:'src/main.js',created:false,parts:[{before:'old',after:'new'}]}],[{fileId:sha('index.html'),before:sha('before'),after:sha('after')},
      {fileId:sha('src/main.js'),before:sha('old'),after:sha('new')}])
    writeFileSync(join(dir,'web','index.html'),'after')
    assert.equal(new ControlledApply(dir).status('web').state,'needs-check')
    assert.throws(()=>c.grant('web',digest),/方案已失效/)
    assert.equal(readFileSync(join(dir,'web','src/main.js'),'utf8'),'old')
  }finally{rmSync(dir,{recursive:true,force:true})}
})

test('C2 accepted revision becomes the next private Git baseline',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'room-c2-'))
  try{
    const c=new ControlledApply(dir),first=new Map([['index.html',Buffer.from('one')]])
    await c.prepare('web',first,'c'.repeat(64),[{file:'index.html',created:false,parts:[{before:'one',after:'two'}]}],
      [{fileId:sha('index.html'),before:sha('one'),after:sha('two')}])
    await c.publish('web',c.grant('web','c'.repeat(64)),'c'.repeat(64))
    await c.accept('web')
    const second=c.output('web',first)
    await c.prepare('web',second,'d'.repeat(64),[{file:'index.html',created:false,parts:[{before:'two',after:'three'}]}],
      [{fileId:sha('index.html'),before:sha('two'),after:sha('three')}])
    assert.equal(c.status('web').state,'untouched')
    assert.equal(readFileSync(join(dir,'web','index.html'),'utf8'),'two')
  }finally{rmSync(dir,{recursive:true,force:true})}
})

test('C2 concurrent grants serialize and recovery verifies a complete afterimage',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'room-c2-'))
  try{
    const c=new ControlledApply(dir),base=new Map([['index.html',Buffer.from('old')]])
    const digest='e'.repeat(64)
    await c.prepare('web',base,digest,[{file:'index.html',created:false,parts:[{before:'old',after:'new'}]}],
      [{fileId:sha('index.html'),before:sha('old'),after:sha('new')}])
    const [a,b]=await Promise.allSettled([c.publish('web',c.grant('web',digest),digest),c.publish('web',c.grant('web',digest),digest)])
    assert.equal([a,b].filter(x=>x.status==='fulfilled').length,1)
    const journal=join(dir,'web','journal.json'),data=JSON.parse(readFileSync(journal,'utf8'))
    writeFileSync(journal,JSON.stringify({...data,phase:'writing'}))
    assert.equal(new ControlledApply(dir).status('web').state,'verify-build')
    assert.equal(readFileSync(join(dir,'web','index.html'),'utf8'),'new')
  }finally{rmSync(dir,{recursive:true,force:true})}
})

test('C2 refuses a symlink in the private copy and leaves the source untouched',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'room-c2-'))
  try{
    const source=join(dir,'source'),c=new ControlledApply(join(dir,'private'))
    mkdirSync(source)
    writeFileSync(join(source,'index.html'),'original')
    const base=new Map([['index.html',Buffer.from('original')]])
    const digest='f'.repeat(64)
    await c.prepare('web',base,digest,[{file:'index.html',created:false,parts:[{before:'original',after:'candidate'}]}],
      [{fileId:sha('index.html'),before:sha('original'),after:sha('candidate')}],source)
    rmSync(join(dir,'private','web','index.html'))
    symlinkSync(join(source,'index.html'),join(dir,'private','web','index.html'))
    await assert.rejects(c.publish('web',c.grant('web',digest),digest),/路径已变化/)
    assert.equal(readFileSync(join(source,'index.html'),'utf8'),'original')
  }finally{rmSync(dir,{recursive:true,force:true})}
})

test('C2 persists the writing receipt before the first file side effect',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'room-c2-'))
  try{
    const phases=[]
    const c=new ControlledApply(dir,async j=>{phases.push(j.phase);if(j.phase==='writing')throw Error('SQLite unavailable')})
    const base=new Map([['index.html',Buffer.from('before')]]),digest='1'.repeat(64)
    await c.prepare('web',base,digest,[{file:'index.html',created:false,parts:[{before:'before',after:'after'}]}],
      [{fileId:sha('index.html'),before:sha('before'),after:sha('after')}])
    await assert.rejects(c.publish('web',c.grant('web',digest),digest),/SQLite unavailable/)
    assert.deepEqual(phases,['prepared','writing'])
    assert.equal(readFileSync(join(dir,'web','index.html'),'utf8'),'before')
    assert.equal(c.status('web').state,'untouched')
  }finally{rmSync(dir,{recursive:true,force:true})}
})
