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
      if(context.kind==='proposal'){
        const rows=context.inline??context.ranges.flatMap(r=>roomTools.read(opts.turnKey,'room_read_evidence',{ids:[r.id]}))
        const price=rows.find(r=>r.code.includes('return 198*n'))
        const response={goal:'仅第二张半价，合计和确认提示共用 price',risks:['核对原价'],acceptance:['三张合计 495 元'],clarification:'',
          edits:price?[{op:'replace',rangeId:price.id,replacement:price.code.replace('return 198*n',opts.prompt.includes('错误计价测试')?'return 198*n-99':'return 198*n-(n>=2?99:0)')}]:[]}
        events.onTurnCompleted(opts.turnKey,{stopReason:'completed',finalText:JSON.stringify(response)})
        return {status:'accepted'}
      }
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
      if(opts.outputSchema.properties.assignments){
        const names=opts.outputSchema.properties.assignments.items.properties.handle.enum
        if(JSON.stringify(names)!==JSON.stringify(context.team.delegates.map(m=>m.handle)))throw Error('分工清单与输出约束不一致')
        response.assignments=opts.prompt==='请安排分工'?names.map(handle=>({handle,task:
          handle==='design'?'看布局':handle==='dev'?'核算价格':'核对验收标准'})):[]
      }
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
