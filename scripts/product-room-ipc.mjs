import { readFileSync, writeFileSync } from 'node:fs'
import { channels } from '../dist-electron/product-room/commands.js'
import { specs } from '../dist-electron/product-room/context.js'

const path=new URL('../docs/product-room/ipc.md',import.meta.url)
function fields(schema){
  if(schema.type==='undefined')return '无参数'
  if(schema.type==='object')return Object.entries(schema.shape)
    .map(([k,v])=>k+(v.isOptional()?'?':'')).join(', ')
  if(schema.type==='optional')return fields(schema.unwrap())+'?'
  if(schema.type==='enum')return schema.options.join(' / ')
  if(schema.type==='union')return [...new Set(schema.options.map(fields))].join(' / ')
  return schema.type
}
const rows=Object.entries(channels).flatMap(([family,group])=>Object.entries(group).map(([op,schema])=>
  '| `room:'+family+':'+op+'` | '+fields(schema)+' | '+(family==='read'?'否':'是')+' |'))
const output=[
  '# 讨论室 IPC 与只读工具表','',
  '由 `node scripts/product-room-ipc.mjs` 从编译后的 Zod 注册表生成。修改协议后先执行 `npm run build:electron`。','',
  '主窗口通过隔离 preload 发送 `{scope,value}`。下表列出 value 的顶层字段，问号表示可选。嵌套规则、枚举和长度限制见 [commands.ts](../../electron/product-room/commands.ts)。退出等待表示该调用在退出时等待已接收操作结束，不表示允许修改产品。','',
  '| 通道 | 字段或类型 | 退出等待 |','| --- | --- | --- |',...rows,'',
  '音频流使用单向通道 `room:frame`，按发言 ID、帧序号和 ArrayBuffer 校验。仅接收讨论室主框架的音频。浮层的 `float:*` 只负责界面事件和绘制。','',
  '## 模型工具','',
  ...specs.map(s=>'- `'+s.name+'`'),'',
  '以上工具都不接受授权、任意文件路径或命令。回到[开发框架](README.md)。',''
].join('\n')
if(process.argv.includes('--check')){
  if(readFileSync(path,'utf8')!==output)throw Error('讨论室 IPC 表已过期，请重新生成')
}else writeFileSync(path,output)
