import { randomInt, randomUUID } from 'node:crypto'
import { RoomAgent } from './agent.mjs'
import { resetContext } from './history.mjs'

// A single synthetic, opt-in image test. No project context or discussion history.
export async function checkPilot(folder,renderImage,signal) {
  const probe=new RoomAgent(folder)
  const room={id:randomUUID(),kind:'web',evidence:{},turns:[]}
  resetContext(room)
  const number=String(randomInt(10000,100000))
  const image=await renderImage(number)
  const focus={token:randomUUID(),buildId:'diagnostic',image,
    items:[{id:'t0',label:'诊断图',x:0,y:0}]}
  const turn={id:randomUUID(),question:'请先调用 room_focus 核实当前选区，随后只回答图中五位数字。',withCode:false}
  try{
    const r=await probe.run(room,turn,focus,signal,()=>{})
    return {image:r.answer.includes(number),tool:r.stats.calls>0}
  }finally{await probe.close()}
}
