import { useRef, useState } from 'react'
import type { BrainReceipt, BrainTarget } from '../../types'
import './brain-receipt.css'

// Deliberately separate from the persisted timeline, markdown, and provider messages.
export function useBrainReceipt(target: BrainTarget | null) {
  const owner = JSON.stringify(target)
  const [result, setResult] = useState<{ owner: string; value: BrainReceipt } | null>(null)
  const busy = useRef(false)
  const run = async (text: string) => {
    if (busy.current) return false
    busy.current = true
    const batch = result?.owner === owner && text.startsWith('/brain select ') ? result.value.batch : undefined
    const report = (text: string) => setResult({ owner, value: { text, ...(batch ? { batch } : {}) } })
    report('正在核对本地项目…')
    try {
      const response = target && await window.vibeMeet?.brainCommand?.({ target, text })
      if (response?.ok) {
        setResult({ owner, value: response })
        return true
      }
      report(response?.error ?? '当前会话无法使用项目记忆。')
    } catch {
      report('本地命令失败，请检查宿主连接。')
    } finally {
      busy.current = false
    }
    return false
  }
  const card = result?.owner === owner && <Receipt key={result.value.batch?.id ?? owner} busy={busy.current} value={result.value} run={run} close={() => setResult(null)} />
  return { card, run }
}

function Receipt({ value, busy, run, close }: { value: BrainReceipt; busy: boolean; run: (text: string) => Promise<boolean>; close: () => void }) {
  const [ids, setIds] = useState<string[]>([])
  const batch = value.batch
  return <section className="brain-receipt" aria-label="项目记忆">
    <header><strong>项目记忆</strong>仅本地可见，未发送给模型
      <button type="button" onClick={close}>关闭</button>
    </header>
    <div className="brain-result" role="status">{value.text}</div>
    {batch && batch.items.length > 0 && <>
      {batch.items.map(item => <label key={item.id}>
        <input type="checkbox" disabled={busy} checked={ids.includes(item.id)} onChange={event => {
          const checked = event.currentTarget.checked
          setIds(old => checked ? [...old, item.id] : old.filter(id => id !== item.id))
        }} />
        <span>{item.label}</span>
      </label>)}
      <button type="button" disabled={busy} onClick={() => void run('/brain select ' + batch.id + ' ' + (ids.join(' ') || 'none'))}>
        预览批准 {ids.length} 条，驳回其余 {batch.items.length - ids.length} 条
      </button>
    </>}
    {value.confirm && <p>核对后请亲自输入或复制以下命令确认<br /><code>/brain confirm {value.confirm}</code></p>}
  </section>
}
