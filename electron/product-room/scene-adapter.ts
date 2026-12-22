import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import { bounded, recallTarget, sceneTarget } from './probe.js'

// Only host-owned adapters may provide scripts. Project data never contains scripts,
// selectors, arbitrary paths or interaction sequences.
type Evaluate = (expression:string) => Promise<unknown>
const scroll = z.strictObject({
  x:z.number().min(-10_000_000).max(10_000_000), y:z.number().min(-10_000_000).max(10_000_000)
})
const quantity = z.number().int().min(1).max(6)
const tab = z.literal([-1,0,1])
const state = scroll.extend({quantity:quantity.optional(),tab:tab.optional()})
type State = z.infer<typeof state>
interface SceneAdapter {
  id:'generic'|'ticket'|'workbench'
  version:1
  captureState: (evaluate:Evaluate) => Promise<State>
  restoreState: (evaluate:Evaluate, value: State, isolated:boolean) => Promise<boolean>
}
const fallback: SceneAdapter = {
  id:'generic', version:1,
  async captureState(evaluate) {
    return scroll.parse(await evaluate('({x:scrollX,y:scrollY})'))
  },
  async restoreState(evaluate,{x,y}) {
    return await evaluate('(()=>{scrollTo({left:'+x+',top:'+y+',behavior:"instant"});return Math.abs(scrollX-('+x+'))<=1&&Math.abs(scrollY-('+y+'))<=1})()')===true
  }
}
const ticket: SceneAdapter = {
  id:'ticket', version:1,
  async captureState(evaluate) {
    const expression='({x:scrollX,y:scrollY,quantity:Number(document.querySelector("#tickets output#count")?.value)})'
    return scroll.extend({quantity}).parse(await evaluate(expression))
  },
  async restoreState(evaluate, value, isolated) {
    if (value.quantity === undefined) return false
    const expected=quantity.parse(value.quantity)
    const changed=await evaluate('(()=>{'+
      'const count=document.querySelector("#tickets output#count"), target='+expected+';'+
      'const current=Number(count?.value);if(!Number.isInteger(current)||current<1||current>6)return false;'+
      'const button=document.querySelector(current<target?"#tickets .step button#plus":"#tickets .step button#minus");'+
      'for(let i=0;i<Math.abs(current-target);i++)button?.click();return Number(count?.value)===target})()')
    return changed===true && fallback.restoreState(evaluate,value,isolated)
  }
}
const tabQuery='[...document.querySelectorAll(".ncm-tabs [role=tab]")].findIndex(el=>el.getAttribute("aria-selected")==="true")'
const workbench: SceneAdapter = {
  id:'workbench', version:1,
  async captureState(evaluate) {
    return scroll.extend({tab}).parse(await evaluate('({x:scrollX,y:scrollY,tab:'+tabQuery+'})'))
  },
  async restoreState(evaluate, value, isolated) {
    if (value.tab===0 || value.tab===1) {
      if (!isolated) return false
      // Never replay a click in the live workstation with access to privileged IPC.
      const title = value.tab===0 ? 'Workstream 编排' : '单 Agent 对话'
      const opened=await evaluate('(()=>{const buttons=[...document.querySelectorAll(".wl-actions button.wl-action")].filter('+
        'button=>button.querySelector(".wl-action-title")?.textContent.trim().endsWith('+JSON.stringify(title)+'));'+
        'if(buttons.length!==1||buttons[0].disabled)return false;buttons[0].click();return true})()')
      if (opened!==true) return false
      await sleep(260)
      for (let attempt=0;attempt<8;attempt++) {
        if (await evaluate(tabQuery)===value.tab) return fallback.restoreState(evaluate,value,isolated)
        await sleep(80)
      }
      return false
    }
    return fallback.restoreState(evaluate,value,isolated)
  }
}
function adapterFor(kind:string): SceneAdapter {
  return kind==='web' ? ticket : kind==='desktop' ? workbench : fallback
}

const base = scroll.extend({version:z.literal(1),target:sceneTarget.optional()})
const scene = z.discriminatedUnion('adapter',[
  base.extend({adapter:z.literal('generic')}),
  base.extend({adapter:z.literal('ticket'),quantity}),
  base.extend({adapter:z.literal('workbench'),tab})
])
type Scene = z.infer<typeof scene>
const legacy = state.extend({target:sceneTarget.nullish().or(z.literal(false))})

export function readScene(kind:string, input:unknown): Scene|null {
  const adapter=adapterFor(kind)
  const old=legacy.safeParse(input)
  if (old.success) {
    const {x,y,quantity,tab,target}=old.data
    input={adapter:adapter.id,version:adapter.version,x,y,target:target||undefined,
      ...(adapter===ticket ? {quantity} : adapter===workbench ? {tab} : {})}
  }
  const parsed=scene.safeParse(input)
  return parsed.success && (parsed.data.adapter===adapter.id || parsed.data.adapter==='generic') ? parsed.data : null
}

// Once cancelled, a timed-out adapter may finish awaiting a response but may
// never queue a second action. The caller also binds evaluate to the document.
async function run<T>(evaluate:Evaluate, action:(run:Evaluate)=>Promise<T>, ms:number):Promise<T> {
  let active=true
  try {
    return await bounded(action(code=>active ? evaluate(code) : Promise.reject(new Error('现场已失效'))),ms)
  } finally { active=false }
}

export async function captureState(kind:string,evaluate:Evaluate,focus?:unknown,ms=1600): Promise<Scene|null> {
  const adapter=adapterFor(kind)
  try {
    const data=await run(evaluate, adapter.captureState, ms)
    return readScene(kind,{...data,adapter:adapter.id,version:adapter.version,target:focus ? recallTarget(focus) : undefined})
  } catch { return null }
}

export async function restoreState(kind:string,evaluate:Evaluate,input:unknown,isolated:boolean,ms=2000):Promise<Scene|null> {
  const data=readScene(kind,input)
  if (!data) return null
  const adapter=data.adapter==='generic' ? fallback : adapterFor(kind)
  try {
    const ok=await run(evaluate, step=>adapter.restoreState(step,data,isolated),ms)
    return ok ? data : null
  } catch { return null }
}
