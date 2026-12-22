import {app} from 'electron'
import {mountRoom} from './host.mjs'
import {testPilot} from './test-pilot.mjs'
import {verifyShell} from './verify-shell.mjs'
import {verify} from './verify.mjs'
import {verifyB} from './verify-b.mjs'
if(process.env.ROOM_TEST!=='1'||!process.env.ROOM_QA_DIR)throw Error('需要独立验收目录')
app.commandLine.appendSwitch('use-fake-device-for-media-stream')
process.on('uncaughtException',e=>{console.error(e);app.exit(1)})
setTimeout(()=>{console.error('QA timeout');app.exit(1)},180000).unref()
await mountRoom({
  launchPilot:testPilot,
  openAudio(samples){return {start:async()=>{},cancel(){},pushFloat32(){},finish:async()=>({text:samples.shift()||'合计是怎么计算的'})}},
  async verify(context){
    await verifyShell(context)
    if(!process.argv.includes('--b-only'))await verify(context)
    console.log('ROOM A2 PASS')
    await verifyB(context)
    console.log('ROOM B PASS')
    app.quit()
  }
})

await import('../dist-electron/main.js')
