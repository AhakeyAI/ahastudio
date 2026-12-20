import {randomUUID} from 'node:crypto'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {XfyunIatSession} from '../dist-electron/asr/xfyun-iat.js'
import {createWsWebSocketFactory} from '../dist-electron/asr/ws-transport.js'

export function localSession(path,partial) {
  const proc=spawn(path,[],{stdio:['pipe','pipe','pipe']})
  let text='',error=''
  createInterface({input:proc.stdout}).on('line',line=>{
    try {text=JSON.parse(line);partial(text)} catch {}
  })
  proc.stderr.on('data',b=>{error=(error+b).slice(-200)})
  proc.stdin.on('error',()=>{})
  const done=new Promise((resolve,reject)=>{
    proc.once('error',reject)
    proc.once('close',code=>code===0?resolve({text}):reject(Error(error||'本机语音识别中断')))
  })
  done.catch(()=>{})
  return {start:async()=>{},pushFloat32:s=>proc.stdin.write(Buffer.from(s.buffer,s.byteOffset,s.byteLength)),
    finish(){proc.stdin.end();return done},cancel(){proc.kill()}}
}
export function cloudSession(credentials,partial){
  if(!credentials) throw Error('请在讨论设置中配置讯飞语音')
  return new XfyunIatSession(credentials,'zh',createWsWebSocketFactory(),partial)
}
export class Utterance {
  constructor(open,submit,notify,lock=()=>true) {
    Object.assign(this,{open,submit,notify,lock})
  }
  start(scene,source) {
    if(this.live||!this.lock(true)) throw Error('麦克风正在使用中')
    const id=randomUUID()
    const a=this.live={id,scene,source,seq:0,samples:0,peak:0}
    try {
      a.asr=this.open(source,text=>{if(this.live===a)this.notify(id,{text})})
      a.ready=a.asr.start()
      a.ready.catch(e=>{if(this.live===a)this.cancel(id,e.message)})
      a.limit=setTimeout(()=>this.cancel(id,'录音超时，请分段说话'),55000)
      this.arm(a,8000)
      return id
    }catch(e){this.cancel(id);throw e}
  }
  arm(a,ms) {
    clearTimeout(a.timer)
    a.timer=setTimeout(()=>this.cancel(a.id,'语音连接超时，请重试'),ms)
  }
  frame(id,seq,buf) {
    const a=this.live
    if(!a||a.id!==id||a.ending) return
    if(seq!==a.seq||!(buf instanceof ArrayBuffer)||!buf.byteLength||buf.byteLength%4||buf.byteLength>16384)
      return this.cancel(id,'音频帧不连续，已取消')
    const samples=new Float32Array(buf)
    a.samples+=samples.length
    if(a.samples>16000*55) return this.cancel(id,'单次发言请控制在 55 秒内')
    a.seq++
    for(const n of samples) {
      if(!Number.isFinite(n)||Math.abs(n)>2) return this.cancel(id,'音频异常')
      a.peak=Math.max(a.peak,Math.abs(n))
    }
    try {
      if(a.asr.canAcceptAudio===false) throw Error('语音服务已断开')
      a.asr.pushFloat32(samples)
      this.arm(a,4000)
    }catch(e){this.cancel(id,e.message)}
  }
  async finish(id,count) {
    const a=this.live
    if(!a||id!==a.id||a.ending)return
    a.ending=true
    clearTimeout(a.limit)
    this.arm(a,20000)
    try {
      if(count!==a.seq||a.samples<2000||a.peak<0.001) throw Error('未听到有效声音，未发送')
      await a.ready
      if(a!==this.live)return
      const result=await a.asr.finish()
      if(a!==this.live)return
      const text=result.text?.trim()
      if(!text||!/[\p{L}\p{N}]/u.test(text)) throw Error('未识别到内容，未发送')
      await this.submit(a,text)
      if(this.live===a)this.notify(id,{done:true})
    } catch(e) {
      if(this.live===a)this.notify(id,{error:e.message})
    } finally {this.cancel(id)}
  }
  cancel(id=this.live?.id,error) {
    const a=this.live
    if(!a||id!==a.id)return
    this.live=null
    clearTimeout(a.limit);clearTimeout(a.timer)
    this.lock(false)
    a.asr?.cancel()
    if(error)this.notify(id,{error})
  }
}
