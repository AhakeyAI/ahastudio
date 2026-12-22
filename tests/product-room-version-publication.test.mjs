import {test} from 'node:test'
import assert from 'node:assert/strict'
import {publishC2Version,revertC2Version} from '../room-a/c2-version-publication.mjs'
function harness(){
  let front='one'
  const products={one:{latest:'base-one',lastKey:'base-one'},two:{latest:'base-two',lastKey:'base-two'}}
  const sequence=[]
  const surfaces={active:{one:{id:'base-one'},two:{id:'base-two'}},latest:{one:'base-one',two:'base-two'},
    archive:{capture:()=>({id:'after-one'}),open:(id,base)=>({files:new Map([['index.html',Buffer.from(id+base)]])})},
    refresh:id=>sequence.push('refresh:'+id),
    async switch(id){sequence.push('switch:'+id);this.latest[id]=id==='one'?'after-one':'after-two';this.active[id]={id:this.latest[id]}}}
  const catalog={product:id=>products[id],save:()=>sequence.push('save'),flush:async()=>{sequence.push('flush');assert.equal(sequence.at(-2),'save')}}
  const changed=()=>sequence.push('changed')
  return {products,surfaces,catalog,changed,sequence,foreground:()=>front==='one',setFront:id=>front=id}
}
test('foreground publication pins product and saves catalog before flush',async()=>{
  const h=harness()
  await publishC2Version(h,'one','base-one',new Map())
  assert.equal(h.products.one.latest,'after-one')
  assert.equal(h.products.one.lastKey,'after-one')
  assert.equal(h.products.two.latest,'base-two')
  assert.deepEqual(h.sequence,['switch:one','save','flush','changed'])
})
test('background publication archives without taking foreground layout',async()=>{
  const h=harness();h.setFront('two')
  await publishC2Version(h,'one','base-one',new Map())
  assert.equal(h.products.one.latest,'after-one')
  assert.equal(h.surfaces.active.one.id,'base-one')
  assert.deepEqual(h.sequence,['refresh:one','save','flush','changed'])
})
test('background reverse pins product and persists restored latest',async()=>{
  const h=harness();h.setFront('two')
  await revertC2Version(h,'one','base-one','original-one')
  assert.equal(h.products.one.latest,'original-one')
  assert.equal(h.products.one.lastKey,'original-one')
  assert.equal(h.products.two.latest,'base-two')
  assert.deepEqual(h.sequence,['refresh:one','save','flush','changed'])
})
test('real Surfaces.layout keeps the selected foreground visible',async()=>{
  const {Surfaces}=await import('../room-a/surfaces.mjs')
  const visible=[]
  const one={panel:{setBounds(){},setVisible(value){visible.push(['one',value])}}}
  const two={panel:{setBounds(){},setVisible(value){visible.push(['two',value])}}}
  const state={pool:new Map([['one',one],['two',two]]),active:{one,two},creation:false,fileMode:false}
  Surfaces.prototype.layout.call(state,'two',{x:0,y:0,width:20,height:20})
  assert.deepEqual(visible,[['one',false],['two',true]])
})
test('background publication persists latest and lastKey across a real Profile restart',async t=>{
  const {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync}=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const {Catalog,inspectProject}=await import('../dist-electron/product-room/catalog.js')
  const {ArtifactVersionManager}=await import('../dist-electron/product-room/versions.js')
  const root=realpathSync(mkdtempSync(join(tmpdir(),'room-publish-restart-')))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const source=join(root,'synthetic');mkdirSync(source)
  writeFileSync(join(source,'index.html'),'original')
  const archive=new ArtifactVersionManager(join(root,'archive'))
  const folder=join(root,'profile','products'),profileRoot=join(root,'profile')
  const catalog=await Catalog.open(folder,archive,{profileRoot})
  let id
  try{
    const product=catalog.prepare(inspectProject(source),{name:'synthetic',title:'page',source:true})
    id=product.id
    await catalog.flush()
    const files=new Map([['index.html',Buffer.from('after')]])
    const surfaces={active:{[id]:{id:product.latest}},latest:{[id]:product.latest},archive,
      refresh(){},async switch(){throw Error('background must not switch')}}
    await publishC2Version({surfaces,catalog,changed(){},foreground:()=>false},id,product.latest,files)
    assert.equal(product.latest,archive.capture(id,files).id)
  }finally{await catalog.close()}
  const reopened=await Catalog.open(folder,archive,{profileRoot})
  try{assert.equal(reopened.product(id).latest,reopened.product(id).lastKey)}finally{await reopened.close()}
})
