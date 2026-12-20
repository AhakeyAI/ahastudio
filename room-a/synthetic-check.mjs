// Opt-in live protocol test. No project text, screenshots, or real selections are attached.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { RoomAgent } from './agent.mjs'
import { resetContext } from './history.mjs'

const agent=new RoomAgent(mkdtempSync(join(tmpdir(),'room-synthetic-')))
const room={id:randomUUID(),kind:'web',evidence:{},turns:[]}
resetContext(room)
const focus={token:randomUUID(),items:[{id:'t0',label:'示例计数器 617',x:0,y:0}]}
async function send(question,expected) {
  const turn={id:randomUUID(),withCode:false,question}
  const r=await agent.run(room,turn,focus,new AbortController().signal,()=>{})
  console.log(r.answer,r.stats.chars,r.stats.calls,!!r.stats.window)
  assert.ok(r.answer.includes(expected))
  assert.equal(r.stats.codeCount,0)
  assert.ok(r.stats.window?.usedTokens>0)
  room.turns.push({...turn,...r,status:'complete',label:focus.items[0].label})
}
try {
  await send('只回答当前控件标签中的阿拉伯数字。','617')
  const thread=room.session.threadId
  await send('将刚才的数字加 5，只回答阿拉伯数字。','622')
  await agent.close()
  await send('请调用 room_focus 复核当前标签，再把标签上的原数字加 8，只回答阿拉伯数字。','625')
  assert.equal(thread,room.session.threadId)
  assert.ok(room.turns.at(-1).stats.calls>0)
  console.log('Synthetic multi-turn / resume / tool PASS')
} finally {await agent.close()}
