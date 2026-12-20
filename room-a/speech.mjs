import { spawn } from "node:child_process"
let audio
export function silence() {
  audio?.kill()
  audio = null
}
export function speak(text,output) {
  silence()
  return new Promise((resolve,reject)=>{
    const proc=spawn('/usr/bin/say',['-v','Tingting',...(output?['-o',output]:[])],{stdio:['pipe','ignore','pipe']})
    audio=proc
    proc.on('error',reject)
    proc.stdin.on('error',()=>{})
    proc.on('close',code=>{
      if (proc===audio) {
        audio=null
        if(code) return reject(Error('无法使用系统中文语音 Tingting'))
      }
      resolve()
    })
    proc.stdin.end(text+'\n')
  })
}
