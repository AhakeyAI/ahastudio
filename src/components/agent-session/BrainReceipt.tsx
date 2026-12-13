import { useEffect, useRef, useState } from 'react'
import type { BrainAction, BrainInvalidation, BrainQuote, BrainReceipt, BrainTarget } from '../../types'
import './brain-receipt.css'

type ReceiptEntry = { clear: () => void; isBusy: () => boolean; invalidate: (change: BrainInvalidation) => void }
const mountedReceipts = new Set<ReceiptEntry>()
let detachInvalidation: (() => void) | null = null

function clearReceipts(except?: ReceiptEntry) {
  for (const entry of mountedReceipts) {
    if (entry !== except && !entry.isBusy()) entry.clear()
  }
}

function attachReceipt(entry: ReceiptEntry) {
  mountedReceipts.add(entry)
  if (!detachInvalidation && typeof window !== 'undefined' && window.vibeMeet?.onBrainInvalidate) {
    detachInvalidation = window.vibeMeet.onBrainInvalidate((change = {}) => {
      for (const entry of mountedReceipts) entry.invalidate(change)
    })
  }
  return () => {
    mountedReceipts.delete(entry)
    if (!mountedReceipts.size && detachInvalidation) {
      detachInvalidation()
      detachInvalidation = null
    }
  }
}

// Deliberately separate from the persisted timeline, markdown, and provider messages.
export function useBrainReceipt(target: BrainTarget | null, onQuote?: (quote: BrainQuote) => void,
  onChange?: (change: BrainInvalidation) => void) {
  const owner = JSON.stringify(target)
  const [result, setResult] = useState<{ owner: string; value: BrainReceipt } | null>(null)
  const busy = useRef(false)
  const generation = useRef(0)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const entryRef = useRef<ReceiptEntry | null>(null)
  useEffect(() => {
    const entry: ReceiptEntry = { clear: () => setResult(null), isBusy: () => busy.current, invalidate: change => {
      generation.current++
      setResult(null)
      onChangeRef.current?.(change)
    } }
    entryRef.current = entry
    return attachReceipt(entry)
  }, [])
  const run = async (text: string) => {
    if (busy.current) return false
    busy.current = true
    const start = generation.current
    const batch = result?.owner === owner && text.startsWith('/brain select ') ? result.value.batch : undefined
    // Never reattach a purged batch from the closure, including on late errors.
    const report = (text: string) => setResult({ owner, value: { text, ...(batch && start === generation.current ? { batch } : {}) } })
    report('正在核对本地项目…')
    try {
      const response = target && await window.vibeMeet?.brainCommand?.({ target, text })
      if (start !== generation.current && !(response?.ok && response.cleared)) {
        report('项目记忆已更新，请重新查看。')
        return false
      }
      if (response?.ok) {
        if (response.quote) onQuote?.(response.quote)
        if (response.cleared) clearReceipts(entryRef.current ?? undefined)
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
  const dismissQuote = () => setResult(old => old?.value.quote ? null : old)
  return { card, run, dismissQuote, isBusy: () => busy.current }
}

function Receipt({ value, busy, run, close }: { value: BrainReceipt; busy: boolean; run: (text: string) => Promise<boolean>; close: () => void }) {
  const [ids, setIds] = useState<string[]>([])
  const [armed, setArmed] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(null), 5000)
    return () => clearTimeout(timer)
  }, [armed])
  useEffect(() => setCopied(false), [value.confirm])
  const batch = value.batch
  const actions = (list: BrainAction[] | undefined, key: string) => list?.length ? <div className="brain-actions">
    {list.map(action => {
      const id = key + '\0' + action.command
      const isArmed = armed === id
      return <button key={action.command} type="button" disabled={busy} className={isArmed ? 'is-armed' : undefined}
        onClick={() => {
          if (action.confirm && !isArmed) return setArmed(id)
          setArmed(null)
          void run(action.command)
        }}>{isArmed ? action.confirm : action.label}</button>
    })}
  </div> : null
  return <section className="brain-receipt" aria-label="项目记忆">
    <header><strong>项目记忆</strong>仅本地可见，未发送给模型
      <button type="button" onClick={close}>关闭</button>
    </header>
    {value.text && <div className="brain-result" role="status">{value.text}</div>}
    {value.rows?.map((row, index) => <div className="brain-row" key={index}>
      <span>{row.text}</span>
      {actions(row.actions, 'row' + index)}
    </div>)}
    {actions(value.actions, 'receipt')}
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
    {value.confirm && <p>核对后请亲自输入或粘贴以下命令确认<br /><code>/brain confirm {value.confirm}</code>
      {typeof navigator !== 'undefined' && navigator.clipboard && <button type="button" className="brain-copy" onClick={() => {
        void navigator.clipboard.writeText('/brain confirm ' + value.confirm).then(() => setCopied(true), () => setCopied(false))
      }}>{copied ? '已复制' : '复制命令'}</button>}
    </p>}
  </section>
}
