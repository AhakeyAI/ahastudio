// Only the user's final words enter here. Never parse page text or model output as commands.
const uncertain=/^(?:阿彻|阿车|阿哲|阿策|阿扯|阿撤|阿成|小雨|小鱼|小宇|小于|小余|小羽|晓宇|晓雨|林下|林霞|林夏儿)/
const mention=/^(?:说的|说得|说过|的|刚|之前|提的|提出|认为|觉得|上次|建议的|那边|好像|是不是|做得|讲的)/
const stop=/^(?:请|你|先|麻烦你)*(?:暂停|停止|停一下|停下|别做了|不用做了|取消)(?:吧|一下|当前|这个|任务|工作|了|执行|回答|处理|计算|分析|。|！|!|\s)*$/
export const isStop=text=>stop.test(text.trim())
const invalid=()=>{throw Error('点名不明确，尚未发送。请核对称呼，或去掉称呼后点头像选择成员。')}
export function route(members,text,selected){
  const list=Object.values(members)
  const chosen=selected&&list.find(m=>m.id===selected)
  if(selected&&!chosen)invalid()
  const names=list.flatMap(member=>[member.name,member.handle,...member.aliases].map(alias=>({alias,member})))
    .sort((a,b)=>b.alias.length-a.alias.length)
  const parts=[]
  // Dictation sometimes joins both clauses without punctuation.
  text=text.replace(/(阿澈|小屿|林夏)([^，,。；;！!\n]{2,}?)(?=(?:阿澈|小屿|林夏)(?:看|核|帮|算|查|分析|负责|验证|检查|设计|处理))/g,'$1$2，')
  for(const raw of text.split(/([，,。；;！!\n]+)/u)){
    let phrase=raw.trim().replace(/^(?:请让|麻烦|请|让|然后让|再请)\s*/,'')
    const explicit=/^[@＠]/.test(phrase)
    if(explicit)phrase=phrase.slice(1).trimStart()
    const hits=names.filter(x=>phrase.toLowerCase().startsWith(x.alias.toLowerCase())&&
      (explicit||!/^[a-z]+$/.test(x.alias)||/[\s,，:：]/.test(phrase[x.alias.length]||' ')))
    const who=hits[0]
    const rest=who&&phrase.slice(who.alias.length)
    if((explicit&&!who)||uncertain.test(phrase)||hits.some(x=>x.alias===who.alias&&x.member!==who.member))invalid()
    if(who&&(explicit||!mention.test(rest))&&(!parts.length||explicit||/^(?:看|核|审|查|评|帮|请|分析|负责|算|来|你|先|再|给|设计|检查|验证|测试|处理|[：:\s]|$)/.test(rest))){
      if(chosen&&chosen.id!==who.member.id)invalid()
      if(/^(?:和|与|、|还有|以及|跟|[@＠])/.test(rest.trim())||/[@＠]/.test(rest))invalid()
      parts.push({member:who.member,question:rest.replace(/^[：:\s]+/,'')})
    }else if(parts.length){
      if(/[@＠]/.test(raw))invalid()
      parts.at(-1).question+=raw
    }else if(/[@＠]/.test(raw)&&!/[“「『"'提到引用]/.test(raw))invalid()
    else if(!chosen&&!who&&/^(?:小.|阿.|老.)$/.test(phrase)&&!['小计','小数'].includes(phrase))invalid()
  }
  if(!parts.length)return [{member:chosen||members.main,question:text}]
  for(const p of parts){
    p.question=p.question.replace(/^[，,。；;！!\s]+|[，,；;\s]+$/g,'')
    if(!p.question||names.some(x=>p.question.includes(x.alias)&&new RegExp(x.alias+'(?:看布局|核算|查一下|负责)').test(p.question)))invalid()
  }
  if(new Set(parts.map(p=>p.member.id)).size!==parts.length)invalid()
  return parts
}
