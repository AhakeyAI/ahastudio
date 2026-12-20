class RoomPCM extends AudioWorkletProcessor {
  constructor() {
    super()
    this.frame=new Float32Array(640)
    this.i=0
    this.port.onmessage=()=>{
      if(this.i)this.port.postMessage(this.frame.slice(0,this.i).buffer)
      this.ended=true
      this.port.postMessage('end')
    }
  }
  process(inputs) {
    if(this.ended)return false
    for(const value of inputs[0]?.[0]||[]){
      this.frame[this.i++]=value
      if(this.i===this.frame.length){this.port.postMessage(this.frame.buffer);this.i=0}
    }
    return true
  }
}
registerProcessor('room-pcm',RoomPCM)
