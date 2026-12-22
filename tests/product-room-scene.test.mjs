import test from 'node:test'
import assert from 'node:assert/strict'
import { createContext, runInContext } from 'node:vm'
import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { captureRect, confirmCapture, parseLocationRows, parseReply, privacyMessage, recallTarget, sensitiveText } from '../dist-electron/product-room/probe.js'
import { captureState, readScene, restoreState } from '../dist-electron/product-room/scene-adapter.js'
import { connect } from '../room-a/controller.mjs'

const item={id:'t0',key:'BUTTON:确认',role:'BUTTON'}
const target={anchor:item.key,items:[item],label:'确认',kind:'area',offset:{x:2,y:2,width:50,height:20}}
const pick={...target,r:{x:22,y:22,width:50,height:20},items:[{...item,x:-2,y:-2,label:'确认',path:[1,0],selected:null,classes:[]}]}
const viewport={width:100,height:100}
const measure={r:pick.r,visible:true,safe:true,viewport,revision:1}

test('isolated replies whitelist bounds, labels, keys, IDs and error codes',()=>{
  assert.deepEqual(parseReply('poll',pick),pick)
  assert.deepEqual(recallTarget({...pick,image:'not-for-page',hash:'ignored'}),target)
  for(const invalid of [
    {...pick,label:'Bearer secret-data'}, {...pick,image:'data:...'}, {...pick,anchor:'BUTTON:other'},
    {...pick,items:[{...pick.items[0],path:[-1]}]}, {...pick,items:Array(25).fill(pick.items[0])},
    {...pick,items:[{...pick.items[0],classes:['api-key']}]},
    {error:'secret'}, {cancelled:'yes'}, {kind:'area',items:[]}
  ])assert.throws(()=>parseReply('poll',invalid),e=>e.message===privacyMessage)
  for(const invalid of ['false',{},null,1])assert.throws(()=>parseReply('valid',invalid))
  assert.throws(()=>parseReply('__proto__',true))
  assert.equal(parseReply('poll',null),null)
  for(const text of ['apiKey','passWORD','to\u200bken','ＡＰＩ＿ＫＥＹ','私钥','ghp_123456789','eyJabcde.a.b','验证码'])assert.equal(sensitiveText(text),true,text)
  assert.equal(sensitiveText('新建单 Agent 对话'),false)
})

test('React coordinates must be bounded and match the complete target list',()=>{
  const row={file:'/app/src/page.tsx',line:102,column:3}
  assert.deepEqual(parseLocationRows([[row],[]],2),[[row],[]])
  for(const invalid of [
    [[row],[]], [[{...row,line:0}]], [[{...row,column:'2'}]], [[{...row,code:'x'}]],
    [[{...row,file:'bad\0.ts'}]], [Array(17).fill(row)], {0:[row]}
  ])assert.throws(()=>parseLocationRows(invalid,1))
})

test('capture must stay inside the checked CSS area and match both measurements',()=>{
  assert.deepEqual(captureRect(measure,1.25),{x:28,y:28,width:62,height:24})
  confirmCapture(measure,structuredClone(measure),1,1)
  for(const changed of [
    null,{...measure,revision:2},{...measure,safe:false},{...measure,visible:false},
    {...measure,r:{...pick.r,x:-1}}, {...measure,r:{...pick.r,x:80}},
    {...measure,r:{...pick.r,x:23}}, {...measure,r:{...pick.r,width:NaN}}
  ])assert.throws(()=>confirmCapture(measure,changed,1,1))
  assert.throws(()=>confirmCapture(measure,measure,1,1.5))
})

test('only compatible scenes are restored and legacy points migrate without raw page data',async()=>{
  const legacy={x:0,y:20,quantity:3,tab:-1,target}
  const ticket=readScene('web',legacy)
  assert.deepEqual(ticket,{x:0,y:20,quantity:3,adapter:'ticket',version:1,target})
  const restored=[]
  assert.deepEqual(await restoreState('web',async code=>{restored.push(code);return true},ticket,false),ticket)
  assert.equal(restored.length,2)
  assert.equal(restored.some(code=>code.includes(item.key)),false)
  const generic=await captureState('p-project',async()=>({x:1,y:30}),pick)
  assert.deepEqual(generic,{x:1,y:30,adapter:'generic',version:1,target})
  let count=0
  await restoreState('p-project',async code=>{count++;assert.doesNotMatch(code,/click|sessionStorage/);return true},generic,true)
  assert.equal(count,1)
  for(const scene of [
    ticket, {...generic,version:2},{...generic,x:'0);document.body.remove()'}, {...generic,password:'ignored'},
    {...generic,target:{...target,label:'token'}}, {...generic,tab:1}
  ])assert.equal(await restoreState('p-project',async()=>{count++;return true},scene,true),null)
  assert.equal(count,1)
  assert.equal(await captureState('web',async()=>({...legacy,quantity:7})),null)
  assert.equal(await captureState('p-project',async()=>({x:1,y:2,extra:'private'})),null)
  assert.equal(readScene('web',{...ticket,quantity:NaN}),null)
  assert.equal(readScene('desktop',{x:0,y:0,tab:-1,target:false}).adapter,'workbench')
})

test('workbench replay requires a capability-free preview, times out and stops issuing actions',async()=>{
  const point={x:0,y:0,adapter:'workbench',version:1,tab:1}
  let commands=0
  const evaluator=async()=>{commands++;return true}
  assert.equal(await restoreState('desktop',evaluator,point,false),null)
  assert.equal(commands,0)
  const execute=async code=>{commands++;return code.startsWith('[...') ? 1 : true}
  assert.deepEqual(await restoreState('desktop',execute,point,true),point)
  assert.equal(commands,3)
  assert.equal(await captureState('desktop',()=>new Promise(()=>{}),undefined,10),null)
  assert.equal(await restoreState('desktop',execute,point,true,10),null)
  await sleep(290)
  assert.equal(commands,4)
})

// Exercise the production controller and injected script with a small, deterministic
// DOM. It also verifies that unsafe data never reaches capturePage or the host.
async function fixture(t) {
  const listeners={}, emissions=[], captures=[]
  let mutation, onCapture
  const element=(tag,properties={})=>({
    tagName:tag.toUpperCase(),localName:tag,classList:[],dataset:{},style:{},childNodes:[],children:[],attributes:{},
    matches(selector){
      if(selector.startsWith('[data-sensitive]'))return 'data-sensitive' in this.attributes || this.attributes.type==='password' || tag==='iframe'
      if(selector.startsWith('input:not('))return tag==='input'
      return selector.startsWith('[data-aha-key]') && tag==='button'
    },
    closest(selector){return this.matches(selector)?this:null},
    getAttribute(name){return this.attributes[name]??null},
    getBoundingClientRect(){return this.rect??{x:0,y:0,width:100,height:100}},
    getClientRects(){return [this.getBoundingClientRect()]},
    get clientWidth(){return this.getBoundingClientRect().width},
    contains(el){return this===el || this.children.some(child=>child.contains(el))},
    checkVisibility:()=>true,querySelector:()=>null, append(){},remove(){},attachShadow(){return {append(){}}},
    ...properties
  })
  const button=element('button',{innerText:'确认',rect:{x:20,y:20,width:54,height:24}})
  const neighbor=element('input',{rect:{x:88,y:25,width:10,height:18}})
  const body=element('body',{children:[button,neighbor]})
  const html=element('html',{children:[body]})
  body.parentElement=html
  button.parentElement=neighbor.parentElement=body
  const document={
    body,documentElement:html,createElement:element,elementFromPoint:()=>button,
    querySelector:selector=>selector.includes('aha-run')?{content:process.env.ROOM_RUN}:selector==='#tickets'?button:null,
    querySelectorAll:selector=>selector==='html,body,body *'?[html,body,button,neighbor]:selector==='body *'?[button,neighbor]:[button]
  }
  const context=createContext({
    window:{addEventListener(type,callback){listeners[type]=callback}},document,innerWidth:100,innerHeight:100,
    getComputedStyle:()=>({content:'none',backgroundImage:'none'}),requestAnimationFrame(){},cancelAnimationFrame(){},
    setTimeout(){},clearTimeout(){},performance:{now:()=>1000},MutationObserver:class {constructor(fn){mutation=fn} observe(){}}
  })
  const wc=new EventEmitter()
  const url='http://127.0.0.1:10000/'
  Object.assign(wc,{
    isDestroyed:()=>false,focus(){}, getURL:()=>url,getZoomFactor:()=>1,
    executeJavaScriptInIsolatedWorld:async(world,[{code}])=>{
      assert.equal(world,1012)
      return structuredClone(runInContext(code,context))
    },
    capturePage:async rect=>{
      captures.push(rect)
      onCapture?.()
      return {isEmpty:()=>false,getSize:()=>rect,toPNG:()=>Buffer.from('safe')}
    }
  })
  const command=connect({webContents:wc},'web',url,d=>emissions.push(d),{id:'build',index:{locateSources:async(_wc,_kind,items)=>items}})
  t.after(()=>command.dispose())
  await wc.listeners('did-finish-load')[0]()
  assert.equal(emissions.at(-1).ready,true,emissions.at(-1).note)
  const select=async()=>{
    await command({op:'mode',value:'area'})
    for(const [type,x,y] of [['pointerdown',22,22],['pointerup',72,42]])listeners[type]({type,clientX:x,clientY:y,button:0,stopImmediatePropagation(){}})
    for(let i=0;i<100&&emissions.at(-1).mode==='area';i++)await sleep(10)
    return emissions.at(-1)
  }
  return {command,button,neighbor,select,captures,emissions,changeDuringCapture(fn){onCapture=()=>{fn();mutation([{target:button}])}}}
}

test('a password just outside the crop blocks the overview but not a public control',async t=>{
  const {neighbor,command,select,captures,emissions}=await fixture(t)
  neighbor.attributes.type='password'
  assert.equal(await command({op:'safe-preview'}),null)
  assert.equal(captures.length,0)
  const {focus,note}=await select()
  assert.equal(focus?.label,'确认',note)
  assert.deepEqual(captures,[pick.r])
  neighbor.rect.x=71
  assert.equal(await command({op:'validate',token:focus.token}),false)
  assert.equal(emissions.at(-1).focus,null)
  assert.equal((await select()).note,privacyMessage)
  assert.equal(captures.length,1)
})

test('private labels and raw token text never leave the page even with a public control name',async t=>{
  const {select,button,captures,emissions}=await fixture(t)
  button.dataset.ahaKey='确认'
  button.attributes['data-sensitive']=''
  assert.equal((await select()).note,privacyMessage)
  delete button.attributes['data-sensitive']
  button.childNodes=[{nodeType:3,textContent:'api_key=raw-private-value'}]
  assert.equal((await select()).note,privacyMessage)
  assert.equal(captures.length,0)
  assert.doesNotMatch(JSON.stringify(emissions),/raw-private-value/)
})

test('a mutation during capture discards all pixels and labels, including the overview',async t=>{
  const {select,button,command,captures,emissions,changeDuringCapture}=await fixture(t)
  changeDuringCapture(()=>{})
  assert.equal((await select()).note,privacyMessage)
  changeDuringCapture(()=>{button.attributes['data-sensitive']=''})
  assert.equal(await command({op:'safe-preview'}),null)
  assert.equal(captures.length,2)
  assert.ok(emissions.every(event=>!event.focus))
})
