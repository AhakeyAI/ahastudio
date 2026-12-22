import { randomUUID } from 'node:crypto'

export interface RoomScope {
  roomId:string
  conversationId:string
  viewKey:string
  documentId?:string
  focusRef:string
}
export type RoomLease = Readonly<RoomScope & {generation:number;traceId:string}>
export type RoomTrace = {
  traceId:string;phase:'start'|'finish'|'stale'|'failed';generation:number;elapsedMs:number
}

// Serialize short commands, never an entire agent turn or an audio stream.
// The old turn can still be saved to its topic but cannot update the foreground.
export class ProductRoomService {
  private readonly tails = new Map<string,Promise<void>>()
  private generation=0
  constructor(private readonly read:()=>RoomScope,private readonly trace:(event:RoomTrace)=>void=()=>{}){}
  invalidate(){this.generation++}
  capture(traceId:string=randomUUID()):RoomLease {
    return Object.freeze({...this.read(),generation:this.generation,traceId})
  }
  valid(l:RoomLease):boolean{
    if(l.generation!==this.generation)return false
    const now=this.read()
    return l.roomId===now.roomId && l.conversationId===now.conversationId && l.viewKey===now.viewKey &&
      l.documentId===now.documentId && l.focusRef===now.focusRef
  }
  run<T>(lease:RoomLease,task:()=>T|Promise<T>):Promise<T>{
    const start=performance.now()
    const record=(phase:RoomTrace['phase'])=>this.trace({phase,traceId:lease.traceId,generation:lease.generation,elapsedMs:Math.round(performance.now()-start)})
    const previous=this.tails.get(lease.roomId)??Promise.resolve()
    const pending=previous.then(async()=>{
      if(!this.valid(lease)){record('stale');throw Error('讨论现场已变化，请重新操作')}
      record('start')
      try{
        const result=await task()
        record('finish')
        return result
      }catch(err){record('failed');throw err}
    })
    const tail=pending.then(()=>{},()=>{})
    this.tails.set(lease.roomId,tail)
    void tail.then(()=>{if(this.tails.get(lease.roomId)===tail)this.tails.delete(lease.roomId)})
    return pending
  }
  runPinned<T>(roomId:string,task:()=>T|Promise<T>):Promise<T>{
    const previous=this.tails.get(roomId)??Promise.resolve()
    const pending=previous.then(task)
    const tail=pending.then(()=>{},()=>{})
    this.tails.set(roomId,tail)
    void tail.then(()=>{if(this.tails.get(roomId)===tail)this.tails.delete(roomId)})
    return pending
  }
}
