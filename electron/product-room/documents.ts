import type { AppState } from '../persistence/sqlite/client.js'

type Doc = Record<string, unknown>

// A single owner per Profile. Keep the room reducer synchronous, but wait for
// durable receipts before dispatch, IPC success and shutdown. A failed commit
// fences future changes instead of rolling the revision forward in memory.
export class RoomDocuments {
  private readonly cache: Map<string, Doc>
  private readonly pending = new Map<string, Doc | null>()
  private tail: Promise<void> = Promise.resolve()
  private scheduled = false
  private closed = false
  private failure?: Error
  private constructor(private db:AppState, private revision:number, items:readonly (readonly [string,Doc])[],
    private settleRuntime:()=>Promise<void>) {
    this.cache = new Map(items)
  }
  static async load(db:AppState, settleRuntime:()=>Promise<void>) {
    const {revision,entries}=await db.readProductRooms()
    if(revision && !entries.some(([key])=>key==='catalog'))throw Error('讨论室目录缺失，停止恢复')
    return new RoomDocuments(db,revision,entries,settleRuntime)
  }
  keys(){return [...this.cache.keys()]}
  get(key:string){return structuredClone(this.cache.get(key))}
  put(key:string, value:Doc|null){
    this.assertWritable()
    const copy=structuredClone(value)
    if(copy)this.cache.set(key,copy)
    else this.cache.delete(key)
    this.pending.set(key,copy)
    if(!this.scheduled){
      this.scheduled=true
      queueMicrotask(()=>this.submit())
    }
  }
  assertWritable(){
    if(this.closed)throw Error('讨论室存储已关闭')
    if(this.failure)throw this.failure
  }
  async close(){this.closed=true;await this.flush()}
  private submit(){
    if(!this.scheduled)return
    this.scheduled=false
    const batch=[...this.pending]
    this.pending.clear()
    this.tail=this.tail.then(async()=>{
      await this.settleRuntime()
      this.revision=await this.db.saveProductRooms(this.revision,batch)
    })
    void this.tail.catch((error:unknown)=>{
      this.failure??=error instanceof Error?error:Error('讨论记录保存失败')
    })
  }
  async flush(){
    this.submit()
    await this.tail
    await this.settleRuntime()
  }
}
