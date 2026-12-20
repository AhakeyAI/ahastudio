// Deterministic transport for --check and node:test only. No network, no provider process.
import { randomUUID } from 'node:crypto'

export const trace=[]
export function testPilot({events,roomTools}) {
  let alive=true
  return {
    get alive(){return alive},
    async open(options) {
      if(!options.permission.readOnly || options.network) throw Error('Unsafe pilot')
      this.sessionId=options.resumeSessionId||randomUUID()
      trace.push({open:this.sessionId,resumed:!!options.resumeSessionId})
      return this.sessionId
    },
    async interrupt(){
      if(!this.currentTurnId)return false
      events.onTurnCompleted(this.key,{stopReason:'interrupted'})
      return true
    },
    async steer(turnId,text){
      trace.push({turnId,steer:text})
      if(text.includes('未知送达'))throw Object.assign(Error(),{certainty:'unknown'})
      return {turnId}
    },
    async close(){alive=false},
    async compactThread(key) {
      trace.push({compact:key})
      events.onContextUsage({usage:{totalTokens:35},contextWindow:1000})
      events.onTurnCompleted(key,{stopReason:'completed'})
      return {status:'accepted'}
    },
    async startTurn(opts) {
      this.key=opts.turnKey
      this.currentTurnId=randomUUID()
      events.onTurnStarted(opts.turnKey)
      const context=JSON.parse(opts.roomContext)
      trace.push({opts,context,thread:this.sessionId})
      const target=roomTools.read(opts.turnKey,'room_focus',{}).items
      const refs=context.evidence?.map(e=>e.id)||[]
      if(opts.prompt.includes('补读')) {
        const hits=roomTools.read(opts.turnKey,'room_find_evidence',{query:''})
        const hit=hits.find(i=>!i.seen)
        if(hit) {
          roomTools.read(opts.turnKey,'room_read_evidence',{ids:[hit.id]})
          refs.push(hit.id)
        }
      }
      const response={focusRef:context.focusRef,targetId:target.find(i=>i.label.includes('编排'))?.id||'selection',
        answer:'本地回归测试 · '+opts.prompt,say:'本地回归测试',references:refs}
      if(opts.prompt==='请安排分工')response.assignments=[{handle:'design',task:'看布局'},{handle:'dev',task:'核算价格'}]
      const complete=()=>{
        events.onContextUsage({usage:{totalTokens:opts.prompt==='压缩测试'?805:85},contextWindow:1000})
        events.onTurnCompleted(opts.turnKey,{turnId:randomUUID(),stopReason:'completed',finalText:JSON.stringify(response)})
      }
      if(opts.prompt.includes('延迟测试')) setTimeout(complete,1250)
      else queueMicrotask(complete)
      return {status:'accepted'}
    }
  }
}
