import { BrowserWindow, dialog, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { handleSecure } from '../ipc/validators.js'
import { channels, envelope, frameSchema, type RoomCommand, type RoomRequest } from './commands.js'
import type { ProductRoomService } from './service.js'
import { ControlledApply } from './controlled-apply.js'
import { realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fingerprint } from './versions.js'
import type { ArtifactVersionManager } from './versions.js'

interface Dependencies {
  trusted:(e:IpcMainInvokeEvent|IpcMainEvent)=>boolean
  scope:()=>string
  service:ProductRoomService
  command:(op:RoomCommand,value:unknown)=>Promise<unknown>
  host:(op:RoomRequest,value:unknown,runShort?:(task:()=>Promise<unknown>)=>Promise<unknown>)=>Promise<unknown>
  read:(op:'preview'|'page',value:unknown)=>unknown
  flush:()=>Promise<void>
  badFrame:(id:string)=>void
  frame:(id:string,seq:number,bytes:ArrayBuffer)=>void
  error:(e:unknown)=>void
  c2?:{
    root:string
    context:(digest:string)=>{roomId:string;base:ReadonlyMap<string,Uint8Array>;digest:string;edits:{file:string;created:boolean;parts:{before:string;after:string}[]}[];images:{fileId:string;before:string|null;after:string}[];summary:string;risks:string[];origin?:string|null}
    published:(roomId:string,expectedViewId:string,files:ReadonlyMap<string,Uint8Array>,foreground:boolean)=>Promise<void>
    check:(files:ReadonlyMap<string,Uint8Array>)=>Promise<void>
    preloadVersion:(roomId:string,files:ReadonlyMap<string,Uint8Array>)=>Promise<string>
    roomId:()=>string
    ready:(buildId:string)=>boolean
    base:(roomId:string,baseId:string)=>ReadonlyMap<string,Uint8Array>
    origin:(roomId:string)=>string|null
    record:(journal:unknown)=>Promise<void>
    reverted:(roomId:string,expectedViewId:string,baseId:string,foreground:boolean)=>Promise<void>
    viewId:()=>string
    archive:ArtifactVersionManager
    protectedVersions:()=>ReadonlySet<string>
    recordSource:(journal:unknown)=>Promise<void>
  }
}
const changes=new Set(['create-room','file-range','invite','plan-confirm'])
export function registerRoomIpc(deps:Dependencies){
  const registered:string[]=[]
  const c2=deps.c2?new ControlledApply(deps.c2.root,deps.c2.record,undefined,deps.c2.recordSource):null
  const nativeDialogs=new Set<string>()
  const askNative=async(roomId:string,run:()=>Promise<{response:number}>)=>{
    if(nativeDialogs.has(roomId))throw Error('本房已有原生授权窗口')
    nativeDialogs.add(roomId)
    try{return await run()}finally{nativeDialogs.delete(roomId)}
  }
  for(const [family,ops] of Object.entries(channels)){
    for(const [op,payload] of Object.entries(ops)){
      const channel='room:'+family+':'+op
      registered.push(channel)
      handleSecure(channel,{stateWrite:family!=='read',authorize:deps.trusted,schema:envelope(payload),handler:async({scope,value},event)=>{
        if(family==='command'&&(op==='init'||op==='bounds'))return deps.command(op,value)
        if(scope!==deps.scope())throw Error('讨论已切换，请在当前画面重试')
        const lease=deps.service.capture(family==='command'&&op==='ask'?(value as {id:string}).id:undefined)
        if(family==='read')return deps.read(op as 'preview'|'page',value)
        if(family==='host'){
          const task=async()=>{
            if(op.startsWith('c2-')&&op!=='c2-apply'){
              if(!c2||!deps.c2)throw Error('受控执行尚不可用')
              const roomId=deps.c2.roomId(),status=await c2.reconcile(roomId)
              if(op==='c2-space-preview')return deps.c2.archive.previewReclaim(roomId,deps.c2.protectedVersions())
              if(op==='c2-space-reclaim')return deps.c2.archive.reclaimPreview((value as {token:string}).token,roomId,deps.c2.protectedVersions())
              if(op==='c2-source-status')return c2.sourceStatus(roomId)
              if(op==='c2-status')return status?{...status,space:c2.usage()}:null
              if(op==='c2-rebuild'){
                if(!status||!['verify-build','accepted'].includes(status.state))throw Error('磁盘后像未完整，不能重建')
                const expected=deps.c2.viewId(),files=c2.output(roomId,deps.c2.base(roomId,status.base))
                await deps.c2.check(files)
                await deps.c2.preloadVersion(roomId,files)
                await deps.service.runPinned(roomId,()=>deps.c2!.published(roomId,expected,files,deps.service.valid(lease)))
                return c2.status(roomId)
              }
              if(!status||!['verify-build','accepted'].includes(status.state)||
                !deps.c2.ready(fingerprint(c2.output(roomId,deps.c2.base(roomId,status.base)))))throw Error('请在本房待验收版本完成检查')
              if(op==='c2-accept'){await c2.accept(roomId);return c2.status(roomId)}
              const window=BrowserWindow.fromWebContents(event.sender)
              if(!window||event.senderFrame!==event.sender.mainFrame)throw Error('仅主窗口可请求此操作')
              if(op==='c2-source-write'){
                const plan=c2.sourcePlan(roomId)
                const decision=await askNative(roomId,()=>dialog.showMessageBox(window,{type:'warning',title:'确认写回原目录',
                  message:'将本轮已验收文件写回原目录？',
                  detail:['原目录：'+plan.source,'文件：'+plan.files.join('、'),'原始 HEAD：'+(plan.sourceHead||'无 Git HEAD'),
                    '逐文件重新核对基线和冲突；中断后只允许人工核对，不会自动重放。'].join('\n'),
                  buttons:['取消','授权本次原目录写回'],defaultId:0,cancelId:0,noLink:true}))
                if(decision.response!==1)return {cancelled:true}
                const authorizedAt=Date.now()
                if(!deps.service.valid(lease)||deps.c2.roomId()!==roomId)throw Error('讨论已切换')
                return deps.service.run(lease,async()=>{
                  if(Date.now()-authorizedAt>60000)throw Error('原生授权已过期')
                  const fresh=await c2.reconcile(roomId)
                  if(fresh?.state!=='accepted'||!deps.c2!.ready(fingerprint(c2.output(roomId,deps.c2!.base(roomId,fresh.base)))))throw Error('待验收版本已变化')
                  return c2.writeSource(roomId,c2.grantSource(roomId).token)
                })
              }
              if(op==='c2-reverse'){
                const decision=await askNative(roomId,()=>dialog.showMessageBox(window,{type:'warning',title:'撤销本轮副本变更',message:'撤销本轮受控写入？',
                  detail:'仅在本房隔离副本生成反向变更；若文件后像已变化将拒绝。',buttons:['取消','授权本次撤销'],defaultId:0,cancelId:0,noLink:true}))
                if(decision.response!==1)return {cancelled:true}
                const authorizedAt=Date.now()
                if(!deps.service.valid(lease)||deps.c2.roomId()!==roomId)throw Error('讨论已切换')
                const written=await deps.service.run(lease,async()=>{
                  if(Date.now()-authorizedAt>60000)throw Error('原生授权已过期')
                  const fresh=await c2.reconcile(roomId)
                  if(!fresh||!['verify-build','accepted'].includes(fresh.state)||
                    !deps.c2!.ready(fingerprint(c2.output(roomId,deps.c2!.base(roomId,fresh.base)))))throw Error('待验收版本已变化')
                  const expected=deps.c2!.viewId()
                  const result=await c2.reverse(roomId,c2.grantReverse(roomId))
                  return {result,expected,base:fresh.base}
                })
                await deps.c2.preloadVersion(roomId,deps.c2.base(roomId,written.base))
                await deps.service.runPinned(roomId,()=>deps.c2!.reverted(roomId,written.expected,written.base,deps.service.valid(lease)))
                return written.result
              }
              if(op==='c2-export'){
                const result=await dialog.showSaveDialog(window,{title:'导出本轮 Patch',defaultPath:'room-change.patch',filters:[{name:'Git Patch',extensions:['patch']}]})
                if(result.canceled||!result.filePath)return {cancelled:true}
                if(!deps.service.valid(lease)||deps.c2.roomId()!==roomId)throw Error('讨论已切换')
                const origin=deps.c2.origin(roomId)
                const destination=join(realpathSync(dirname(result.filePath)),basename(result.filePath))
                if(origin){const source=realpathSync(origin);if(destination===source||destination.startsWith(source+'/'))throw Error('不能向原产品目录导出 Patch')}
                const patch=c2.patch(roomId)
                writeFileSync(destination,patch,{flag:'wx',mode:0o600})
                return {saved:true}
              }
            }
            if(op==='c2-apply'){
              if(!c2||!deps.c2)throw Error('受控执行尚不可用')
              const digest=(value as {digest:string}).digest
              const context=deps.c2.context(digest)
              const prepared=await c2.prepare(context.roomId,context.base,digest,context.edits,context.images,context.origin)
              if(!deps.service.valid(lease))throw Error('讨论已切换')
              const window=BrowserWindow.fromWebContents(event.sender)
              if(!window||!event.senderFrame||event.senderFrame!==event.sender.mainFrame)throw Error('仅主窗口可发起写入授权')
              const decision=await askNative(context.roomId,()=>dialog.showMessageBox(window,{type:'warning',title:'确认隔离副本写入',message:'只在本房临时副本执行已确认方案？',
                detail:[context.summary,'原目录：'+(context.origin||'内置样例'),'副本：'+c2.root+'/'+context.roomId,'文件：'+prepared.files.length,
                  '基线：'+prepared.base.slice(0,16),'方案：'+digest.slice(0,16),...context.risks.slice(0,6)].join('\n'),
                buttons:['取消','授权本次写入'],defaultId:0,cancelId:0,noLink:true}))
              if(decision.response!==1)return {cancelled:true}
              const authorizedAt=Date.now()
              if(!deps.service.valid(lease)||fingerprint(deps.c2.context(digest).base)!==prepared.base)throw Error('方案或讨论已切换')
              const result=await deps.service.run(lease,async()=>{
                if(Date.now()-authorizedAt>60000)throw Error('原生授权已过期')
                const fresh=deps.c2!.context(digest)
                if(fresh.roomId!==context.roomId||fingerprint(fresh.base)!==prepared.base||deps.c2!.viewId()!==prepared.base)
                  throw Error('方案或版本已变化')
                const token=c2.grant(context.roomId,digest)
                return c2.publish(context.roomId,token,digest)
              })
              const files=c2.output(context.roomId,context.base)
              try{await deps.c2.check(files)}catch{throw Error('副本已写入；预检未完成，请从执行状态使用 c2-rebuild 继续核对')}
              try{await deps.c2.preloadVersion(context.roomId,files)}catch{throw Error('副本已写入；预览未就绪，请从执行状态使用 c2-rebuild 继续核对')}
              await deps.service.runPinned(context.roomId,()=>deps.c2!.published(context.roomId,prepared.base,files,deps.service.valid(lease)))
              return {...result,status:c2.status(context.roomId)}
            }
            const data=await deps.host(op as RoomRequest,value,task=>deps.service.run(lease,task))
            if(changes.has(op)||op==='save-asr')await deps.flush()
            return data
          }
          // A dialog, panel read or ASR stream must not block cancellation or navigation.
          return changes.has(op)||['c2-accept','c2-space-reclaim'].includes(op)?deps.service.run(lease,task):task()
        }
        try{
          await deps.service.run(lease,()=>deps.command(op as RoomCommand,value))
          await deps.flush()
          return {ok:true}
        }catch(error){
          if(deps.service.valid(lease))deps.error(error)
          return {ok:false}
        }
      }})
    }
  }
  const frame=(event:IpcMainEvent,...args:unknown[])=>{
    if(!deps.trusted(event))return
    const parsed=frameSchema.safeParse(args)
    if(parsed.success)deps.frame(...parsed.data)
    else if(typeof args[0]==='string')deps.badFrame(args[0])
  }
  ipcMain.on('room:frame',frame)
  return ()=>{for(const channel of registered)ipcMain.removeHandler(channel);ipcMain.off('room:frame',frame)}
}
