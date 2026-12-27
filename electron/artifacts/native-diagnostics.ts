import {release} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {lstat,realpath} from 'node:fs/promises';
import {adb,run,simulators,type Source} from './adapters/native-surface.js';

export function settingsURL(target:string,os:NodeJS.Platform=process.platform){
 if(target==='screen-recording'){
 if(os==='darwin')return 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
 if(os==='win32')return 'ms-settings:privacy';
 }
 throw Error('不支持该设置项');
}
export function supported(platform:Source['platform'],os:NodeJS.Platform=process.platform,version=release()){
 const [major,,build]=version.split('.').map(Number);
 if(platform==='ios')return os==='darwin';
 if(platform==='android')return os==='darwin'||os==='win32';
 return os==='darwin'?major>=24:os==='win32'&&major===10&&build>=19041;
}
export async function streamTools(signal:AbortSignal){
 const win=process.platform==='win32';
 const dirs=win?[join(process.env.ProgramFiles||'C:\\Program Files','scrcpy')]:['/opt/homebrew/bin','/usr/local/bin'];
 for(const dir of dirs){
  const file=(name:string)=>join(dir,name+(win?'.exe':''));
  try{
    const scrcpy=await realpath(file('scrcpy')),ffmpeg=await realpath(file('ffmpeg'));
    if(![scrcpy,ffmpeg].every(p=>p.startsWith(dir+ (win?'\\':'/'))||(!win&&p.startsWith(join(dir,'..','Cellar')+'/'))))continue;
    if(!isAbsolute(dir)||!(await lstat(scrcpy)).isFile()||!(await lstat(ffmpeg)).isFile())continue;
    const version=(await run(scrcpy,['--version'],signal)).toString();
    if(Number(/^scrcpy (\d+)\./.exec(version)?.[1])>=2)return {scrcpy,ffmpeg};
  }catch{signal.throwIfAborted()}
 }
}
export async function diagnostics(platform:Source['platform'],deps:{
 os?:NodeJS.Platform;version?:string;permission?:()=>string;picker:()=>Promise<void>;exec?:typeof run;stream?:typeof streamTools;
}){
 const os=deps.os??process.platform;
 const osSupported=supported(platform,os,deps.version);
 const result={osSupported,status:'ready',permissions:{} as {screenRecording?:string},tools:{} as Record<string,boolean>,streamEngine:'',hints:[] as string[],settingsTargets:[] as string[]};
 if(!osSupported){
 result.status='unsupported-platform';
 result.hints.push(platform==='ios'?'此平台不支持 iOS 模拟器，请使用 macOS 与 Xcode':platform==='desktop'&&os==='darwin'?'单窗口选择需要升级至 macOS 15 或更高版本':os==='win32'?'需要 Windows 10 2004 或更高版本':'此平台不支持画面预览');return result;
 }
 const signal=AbortSignal.timeout(3000);
 if(platform==='desktop'){
 result.settingsTargets.push('screen-recording');
 try{await deps.picker();result.tools.picker=true}catch(e){result.tools.picker=false;result.status='missing-tool';result.hints.push(String(e))}
 if(os==='darwin'){
 let p='unknown';try{p=deps.permission?.()??'unknown'}catch{}
 result.permissions.screenRecording=p;
 if(p!=='granted'){result.hints.push('屏幕录制权限未确认，请检查系统设置。仅通过系统单窗口选择器授权。');if(result.tools.picker)result.status='permission-denied'}
 }else result.hints.push('仅授权一个窗口。受保护、最小化或高权限窗口可能无法显示，请先恢复窗口。');
 return result;
 }
 const ios=platform==='ios',key=ios?'simctl':'adb';
 try{
 if(!ios&&!isAbsolute(adb))throw Error();
 await (deps.exec??run)(ios?'/usr/bin/xcrun':adb,ios?['--find','simctl']:['version'],signal);
 result.tools[key]=true;result.streamEngine=ios?key:'adb-screencap';
 const devices=await simulators(platform,deps.exec??run,signal);
 if(!devices.length){result.status='no-booted-device';result.hints.push(ios?'请先启动 Simulator。':'请先启动 Android AVD。')}
 if(!ios){
 result.tools.scrcpy=!!await (deps.stream??streamTools)(signal).catch(()=>undefined);
 if(result.tools.scrcpy)result.streamEngine='scrcpy';
 else result.hints.push('标准画面使用 adb。流畅档需安装 scrcpy 2+ 和 FFmpeg。');
 }
 result.hints.push('仅显示已启动的本机模拟器，不连接真机。');
 }catch{result.status='missing-tool';result.tools[key]=false;result.hints.push(ios?'请安装 Xcode 并选择开发工具目录，启动 Simulator。':'请在 Android Studio 安装 SDK Platform-Tools，设置 ANDROID_SDK_ROOT 并启动 AVD。')}
 return result;
}
