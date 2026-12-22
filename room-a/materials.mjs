// Renderer file inputs supply bytes only. Never accept paths from the
// renderer or add attachment data to the persistent room state.
const textTypes=new Set('txt md markdown csv json yaml yml html css js jsx ts tsx vue py swift java go rs sql xml log'.split(' '))
const imageTypes={
  png:b=>b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')),
  jpg:b=>b[0]===255&&b[1]===216&&b[2]===255,
  webp:b=>b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'
}
export function readMaterials(items=[]){
  if(!Array.isArray(items)||items.length>4)throw Error('每轮最多添加 4 个附件')
  let size=0
  return items.map(({name,bytes})=>{
    if(typeof name!=='string'||!name||name.length>255||/[\\/\x00-\x1f]/.test(name)||
       !(bytes instanceof Uint8Array)||!bytes.length)throw Error('附件为空或文件名无效')
    if(bytes.length>5*1024*1024)throw Error('单个附件不能超过 5 MB')
    const ext=name.split('.').pop().toLowerCase().replace(/^jpeg$/,'jpg')
    const raw=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength)
    if(Object.hasOwn(imageTypes,ext)&&imageTypes[ext](raw))return {name,ext,raw}
    if(!textTypes.has(ext)||raw.includes(0))throw Error('支持 PNG、JPEG、WebP 和 UTF-8 文本、代码文件')
    size+=raw.length
    if(size>32768)throw Error('每轮文本附件合计不能超过 32 KB')
    try{return {name,text:new TextDecoder('utf8',{fatal:true}).decode(raw)}}
    catch{throw Error('请将文本保存为 UTF-8 后重新添加')}
  })
}
