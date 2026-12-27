import test from 'node:test';
import assert from 'node:assert/strict';
import {diagnostics,settingsURL,supported} from '../dist-electron/artifacts/native-diagnostics.js';
import {readOnlyArgs} from '../dist-electron/artifact-host/mobile-stream-bridge.js';
import {readFileSync} from 'node:fs';

for(const [os,version,allowed] of [['darwin','23.6',false],['darwin','24.0',true],['win32','10.0.19040',false],['win32','10.0.19041',true],['linux','6.8',false]]){
 test('desktop diagnostics '+os+' '+version,async()=>{
  let checks=0;
  const result=await diagnostics('desktop',{os,version,picker:async()=>{checks++},permission:()=>'denied'});
  assert.equal(result.osSupported,allowed);
  assert.equal(checks,Number(allowed));
  if(!allowed)assert.equal(result.status,'unsupported-platform');
  if(os==='darwin'&&allowed)assert.equal(result.status,'permission-denied');
  if(os==='darwin'&&!allowed)assert.match(result.hints.join(''),/macOS 15/);
 });
}
test('settings allowlist and iOS platform boundary',async()=>{
 assert.throws(()=>settingsURL('https://invalid.example','darwin'));
 assert.equal(settingsURL('screen-recording','win32'),'ms-settings:privacy');
 assert.match(settingsURL('screen-recording','darwin'),/Privacy_ScreenCapture$/);
 assert.equal(supported('ios','win32'),false);
 const fail=async()=>{throw Error()};
 for(const os of ['win32','darwin']){
  const result=await diagnostics('ios',{os,picker:fail,exec:fail});
  assert.equal(result.status,os==='win32'?'unsupported-platform':'missing-tool');
 }
});
test('Android diagnostics, optional isolated video stream and adb fallback',async()=>{
 for(const os of ['win32','darwin'])for(const tool of ['none','adb','scrcpy']){
  const d=await diagnostics('android',{os,picker:async()=>{},exec:async(_,args)=>{if(args.at(-1)==='-l')return Buffer.from('emulator-5554 device transport_id:17');if(args.at(-1)==='name')return Buffer.from('test\nOK');assert.deepEqual(args,['version']);if(tool==='none')throw Error();return Buffer.alloc(0)},stream:async()=>tool==='scrcpy'?{scrcpy:'fixture',ffmpeg:'fixture'}:undefined});
  assert.equal(d.streamEngine,tool==='none'?'':tool==='adb'?'adb-screencap':tool);
  assert.equal(d.status,tool==='none'?'missing-tool':'ready');
 }
 const empty=await diagnostics('android',{os:'darwin',picker:async()=>{},exec:async()=>Buffer.alloc(0),stream:async()=>undefined});
 assert.equal(empty.status,'no-booted-device');
 const s={id:'emulator-5554',transport:'17',platform:'android'};
 const args=readOnlyArgs(s,'pipe');
 for(const flag of ['--no-control','--no-audio','--no-playback','--no-clipboard-autosync'])assert.ok(args.includes(flag));
 for(const id of ['usb','192.168.1.1:5555','emulator-5554 --foo'])assert.throws(()=>readOnlyArgs({...s,id},'pipe'));
 const swift=readFileSync(new URL('../electron/artifact-host/capture/single-window.swift',import.meta.url),'utf8');
 assert.match(swift,/SCContentSharingPicker.shared/);assert.doesNotMatch(swift,/SCShareableContent|AXUIElement/);
});
