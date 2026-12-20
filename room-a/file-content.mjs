import { digest } from './history.mjs'

// Read only the immutable buffers already approved for the current preview.
// Never resolve a renderer-supplied name on the host filesystem.
const MAX_TEXT=512*1024
const MAX_IMAGE=2*1024*1024
const MAX_LINES=12000
const MAX_SELECTION=6000
const imageTypes=new Map([['png','png'],['jpg','jpeg'],['jpeg','jpeg'],['gif','gif'],['webp','webp']])
function visible(name){
  return typeof name==='string'&&name.length<=1024&&!/[\\:\x00-\x1f\x7f]/.test(name)&&
    name.split('/').every(s=>s&&!s.startsWith('.')&&s!=='node_modules')&&
    !/\.(?:pem|p12|pfx|key|crt|env)$/i.test(name)
}

export function fileContent(surface,op,value){
  if(!surface||!value||surface.kind!==value.active||surface.key!==value.version||!(surface.files instanceof Map))
    throw Error('产物或版本已切换，请重新打开文件')
  const {files,id}=surface
  if(op==='files')return {id,files:[...files.keys()].filter(visible)}
  if(op!=='file')throw Error('当前版本没有此文件')
  return preview(files,value.file,id)
}

function preview(files,file,id){
  if(!(files instanceof Map)||!visible(file)||!files.has(file))throw Error('当前版本没有此文件')
  const bytes=files.get(file)
  const size=bytes.length
  const extension=file.split('.').pop().toLowerCase()
  const imageType=imageTypes.get(extension)
  if(imageType&&size<=MAX_IMAGE)return {id,file,size,image:'data:image/'+imageType+';base64,'+bytes.toString('base64')}
  const head=bytes.subarray(0,MAX_TEXT)
  const truncated=size>MAX_TEXT
  if(!imageType&&!head.includes(0)){
    try{
      const text=new TextDecoder('utf-8',{fatal:true}).decode(head,{stream:truncated})
      return {id,file,size,text,truncated}
    }catch{ /* Treat non-UTF-8 files as binary. */ }
  }
  return {id,file,size,binary:true}
}

// Always reconstruct from the same bounded text as the viewer. The renderer
// supplies coordinates only, never the excerpt to send to a model.
function excerpt(data,start,end){
  const {text,truncated,file}=data
  if(typeof text!=='string')throw Error('只能圈选文本文件中的行')
  if(!Number.isInteger(start)||!Number.isInteger(end)||start<1||end<start||end>MAX_LINES)
    throw Error('所选行号超出文件预览范围，请重新圈选')
  const lines=text.split(/\r?\n/,MAX_LINES+1)
  if(end>lines.length||truncated&&end===lines.length)throw Error('请选择预览中完整显示的行')
  const selected=lines.slice(start-1,end)
  if(selected.join('\n').length>MAX_SELECTION)throw Error('选区超过 6000 个字符，请缩小选区')
  const code=selected.map((line,i)=>(start+i)+' '+line).join('\n')
  if(code.length>2*MAX_SELECTION)throw Error('选区行数过多，请缩小选区')
  const id='f'+digest(JSON.stringify([file,start,end,code])).slice(0,16)
  return {id,file,start,end,line:start,code,score:100}
}

export function fileEvidence(contents,fileRange){
  const {file,start,end}=fileRange||{}
  return excerpt(preview(contents,file),start,end)
}

export function fileSelection(surface,value){
  const data=fileContent(surface,'file',value)
  const {start,end}=value
  const {file,id}=excerpt(data,start,end)
  const label=file+' · 第 '+(start===end?start:start+'–'+end)+' 行'
  const hash=digest(JSON.stringify([surface.kind,surface.key,surface.id,file,start,end,id]))
  return {fileRange:{file,start,end},kind:'file',label,buildId:surface.id,hash,
    items:[{id:'t1',label,key:'file:'+hash,role:'code',x:0,y:0,locations:[{file,line:start}]}]}
}
