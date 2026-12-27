import {spawn,execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createServer} from 'node:net';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {adb,type Source} from '../artifacts/adapters/native-surface.js';
import {streamTools} from '../artifacts/native-diagnostics.js';

export function readOnlyArgs(source:Source,pipe:string){
 if(source.platform!=='android'||!/^emulator-\d{4,5}$/.test(source.id)||!/^\d+$/.test(source.transport??''))throw Error('不是本机模拟器');
 return ['--serial',source.id,'--no-control','--no-audio','--no-playback','--no-clipboard-autosync','--max-size=1600','--max-fps=15','--record-format=mkv','--record='+pipe];
}

// Pull one decoded frame at a time. Keep the private video pipe outside the project.
// One failed attempt retires this engine for the entire authorization.
export async function openMobileStream(source:Source,signal:AbortSignal,verify:()=>Promise<void>){
 const tools=await streamTools(AbortSignal.any([signal,AbortSignal.timeout(2000)]));
 if(!tools)throw Error('使用 adb');
 const args=readOnlyArgs(source,'');
 const dir=await mkdtemp(join(tmpdir(),'aha-video-'));
 const win=process.platform==='win32',pipe=win?'\\\\.\\pipe\\aha-'+randomUUID():join(dir,'video');
 const lifecycle=new AbortController();
 const close=()=>{if(!lifecycle.signal.aborted){lifecycle.abort();void rm(dir,{recursive:true,force:true}).catch(()=>{})}};
 signal.addEventListener('abort',close,{once:true});
 try{
  signal.throwIfAborted();
  const env={...process.env,ADB:adb,ADB_SERVER_SOCKET:'tcp:127.0.0.1:5037'};
  for(const k of ['ANDROID_ADB_SERVER_ADDRESS','ANDROID_ADB_SERVER_PORT','SCRCPY_SERVER_PATH','ANDROID_SERIAL','FFREPORT'])delete (env as NodeJS.ProcessEnv)[k];
  const options={cwd:dir,windowsHide:true,env,signal:lifecycle.signal,killSignal:'SIGKILL' as const};
  if(!win)await promisify(execFile)('/usr/bin/mkfifo',['-m','600',pipe],{...options,timeout:1000});
  const decoder=spawn(tools.ffmpeg,['-nostdin','-loglevel','error','-protocol_whitelist',win?'pipe':'file','-f','matroska','-i',win?'pipe:0':pipe,'-an','-vf','fps=15','-vcodec','png','-f','image2pipe','pipe:1'],{...options,stdio:['pipe','pipe','ignore']});
  decoder.on('error',close);decoder.once('exit',close);decoder.stdin.on('error',close);decoder.stdout.on('error',close);
  if(win){
    const server=createServer(socket=>{
      server.close();socket.on('error',close);socket.pipe(decoder.stdin);
      lifecycle.signal.addEventListener('abort',()=>socket.destroy(),{once:true});
    });
    server.on('error',close);
    server.listen({path:pipe,signal:lifecycle.signal});
    await once(server,'listening',{signal:AbortSignal.any([signal,AbortSignal.timeout(1200)])});
  }
  await verify();signal.throwIfAborted();
  args[args.length-1]+=pipe;
  const producer=spawn(tools.scrcpy,args,{...options,stdio:'ignore'});
  producer.on('error',close);producer.once('exit',close);
  const chunks=decoder.stdout[Symbol.asyncIterator]();
  let buffer:Buffer=Buffer.alloc(0);
  const end=Buffer.from('0000000049454e44ae426082','hex');
  return {close,async frame(){
    const timeout=setTimeout(close,2400);
    try{
      while(true){
        lifecycle.signal.throwIfAborted();
        const i=buffer.indexOf(end);
        if(i>=0){
          const result=buffer.subarray(0,i+end.length);buffer=buffer.subarray(result.length);
          if(result.length<24||result.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')throw Error();
          return result;
        }
        const chunk=await chunks.next();
        if(chunk.done||buffer.length>9000000)throw Error();
        buffer=Buffer.concat([buffer,chunk.value]);
      }
    }finally{clearTimeout(timeout)}
  }};
 }catch(e){close();throw e}
}
