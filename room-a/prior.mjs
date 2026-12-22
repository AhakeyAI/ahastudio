export function priorAnswer(topic,reply,buildId,main){
  const answer=turn=>{
    if(!turn||turn.action||turn.buildId!==buildId||turn.stale||turn.status!=='complete')return
    if(turn.jobs)return turn.jobs.find(j=>j.memberId===main&&j.status==='complete'&&!j.stale&&j.delivery!=='unknown'&&j.answer)?.answer
    return turn.delivery==='unknown'?undefined:turn.answer
  }
  if(reply){
    const parent=topic.turns.find(t=>t.id===reply)
    return {parent,previous:answer(parent)}
  }
  const parent=topic.turns.findLast(t=>answer(t))
  return {parent,previous:answer(parent)}
}
