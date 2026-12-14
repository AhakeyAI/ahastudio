import { useEffect, useRef, useState } from 'react'
import type { BrainAction, BrainCard, BrainInvalidation, BrainQuote, BrainReceipt, BrainTarget } from '../../types'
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
// `onFill` lets buttons put a prefilled command into the composer instead of running it.
export interface BrainReceiptOptions {
  /** Ask the person to type the preview code into the receipt instead of the composer. */
  confirmInput?: boolean;
  /** Called after every command the receipt ran, whatever the outcome. */
  onRan?: () => void;
}
export function useBrainReceipt(target: BrainTarget | null, onQuote?: (quote: BrainQuote) => void,
  onChange?: (change: BrainInvalidation) => void, onFill?: (text: string) => void, options: BrainReceiptOptions = {}) {
  const owner = JSON.stringify(target)
  const [result, setResult] = useState<{ owner: string; value: BrainReceipt } | null>(null)
  const busy = useRef(false)
  const generation = useRef(0)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const onRanRef = useRef(options.onRan)
  onRanRef.current = options.onRan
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
    const report = (text: string, fill?: string) => setResult({ owner, value: { text, ...(fill ? { fill } : {}),
      ...(batch && start === generation.current ? { batch } : {}) } })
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
      report(response?.error ?? '当前会话无法使用项目记忆。', response && !response.ok ? response.fill : undefined)
    } catch {
      report('本地命令失败，请检查宿主连接。')
    } finally {
      busy.current = false
      onRanRef.current?.()
    }
    return false
  }
  const card = result?.owner === owner && <Receipt key={result.value.batch?.id ?? owner} busy={busy.current} value={result.value}
    run={run} close={() => setResult(null)} {...(onFill ? { fill: onFill } : {})} confirmInput={options.confirmInput === true} />
  const dismissQuote = () => setResult(old => old?.value.quote ? null : old)
  return { card, run, dismissQuote, isBusy: () => busy.current }
}

export function BrainEntryCard({ card, expandable = false }: { card: BrainCard; expandable?: boolean }) {
  const [open, setOpen] = useState(!expandable)
  const long = Boolean(card.body && (card.body.length > 160 || card.body.includes('\n')))
  return <article className={'brain-card is-' + card.status}>
    <div className="brain-card-head">
      <strong className="brain-card-title">{card.title}</strong>
      <span className={'brain-badge is-' + card.status}>{card.statusLabel}</span>
      {card.evidence && <span className={'brain-badge is-ev-' + card.evidence.state}>{card.evidence.label}</span>}
    </div>
    {card.body && <div className={'brain-card-body' + (open || !long ? '' : ' is-clamped')}>{card.body}</div>}
    {expandable && long && <button type="button" className="brain-link" onClick={() => setOpen(v => !v)}>{open ? '收起' : '展开全文'}</button>}
    <div className="brain-card-meta">
      <span>{card.kind}</span>
      <span>{card.scope}</span>
      {card.flags.map(flag => <span key={flag} className="brain-flag">{flag}</span>)}
      {card.tags.map(tag => <span key={'#' + tag}>#{tag}</span>)}
      <span>{card.source}</span>
      <span className="brain-card-id" title={card.id + ' · 第 ' + card.revision + ' 版'}>{card.short} · r{card.revision}</span>
    </div>
    {open && card.refs.length > 0 && <ul className="brain-card-refs" aria-label="依据">
      {card.refs.map((ref, index) => <li key={index}>{ref}</li>)}
    </ul>}
    {card.evidence && card.evidence.notes.length > 0 && <ul className="brain-card-notes">
      {card.evidence.notes.map((note, index) => <li key={index}>{note}</li>)}
    </ul>}
    {card.note && <p className="brain-card-note">{card.note}</p>}
  </article>
}

function Receipt({ value, busy, run, close, fill, confirmInput }: { value: BrainReceipt; busy: boolean; run: (text: string) => Promise<boolean>;
  close: () => void; fill?: (text: string) => void; confirmInput: boolean }) {
  const [ids, setIds] = useState<string[]>([])
  const [typed, setTyped] = useState('')
  const [armed, setArmed] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(null), 5000)
    return () => clearTimeout(timer)
  }, [armed])
  useEffect(() => { setCopied(false); setTyped('') }, [value.confirm, value.copy])
  const batch = value.batch
  const structured = Boolean(value.copy || value.card || value.rows?.some(row => row.card) || batch?.items.some(item => item.card))
  const message = structured ? value.notice : value.text
  const actions = (list: BrainAction[] | undefined, key: string, secondary = false) => {
    const shown = list?.filter(action => !action.fill || fill) ?? []
    return shown.length ? <div className={'brain-actions' + (secondary ? ' is-secondary' : '')}>
      {shown.map(action => {
        const id = key + '\0' + action.command
        const isArmed = armed === id
        return <button key={action.command} type="button" disabled={busy} className={isArmed ? 'is-armed' : undefined}
          title={action.fill ? '填入输入框，确认后按 Enter 执行' : undefined}
          onClick={() => {
            if (action.fill) return fill?.(action.command)
            if (action.confirm && !isArmed) return setArmed(id)
            setArmed(null)
            void run(action.command)
          }}>{isArmed ? action.confirm : action.label}</button>
      })}
    </div> : null
  }
  return <section className="brain-receipt" aria-label="项目记忆">
    <header><strong>项目记忆</strong>仅本地可见，未发送给模型
      <button type="button" onClick={close}>关闭</button>
    </header>
    {message && <div className="brain-result" role="status">{message}</div>}
    {value.copy && typeof navigator !== 'undefined' && navigator.clipboard && <div className="brain-actions">
      <button type="button" onClick={() => { void navigator.clipboard.writeText(value.copy!).then(() => setCopied(true), () => setCopied(false)) }}>
        {copied ? '已复制' : '复制到剪贴板'}
      </button>
    </div>}
    {value.fill && fill && <div className="brain-actions">
      <button type="button" onClick={() => fill(value.fill!)}>填入正确写法</button>
    </div>}
    {value.card && <BrainEntryCard card={value.card} />}
    {value.rows?.map((row, index) => <div className="brain-row" key={row.card ? row.card.id + '@' + row.card.revision : index}>
      {row.card ? <BrainEntryCard card={row.card} expandable /> : <span>{row.text}</span>}
      {actions(row.actions, 'row' + index)}
    </div>)}
    {actions(value.actions, 'receipt')}
    {actions(value.edits, 'edits', true)}
    {batch && batch.items.length > 0 && <>
      {batch.items.map(item => <label key={item.id} className="brain-batch-item">
        <input type="checkbox" disabled={busy} checked={ids.includes(item.id)} onChange={event => {
          const checked = event.currentTarget.checked
          setIds(old => checked ? [...old, item.id] : old.filter(id => id !== item.id))
        }} />
        {item.card ? <BrainEntryCard card={item.card} expandable /> : <span>{item.label}</span>}
      </label>)}
      <div className="brain-actions">
        <button type="button" disabled={busy} onClick={() => setIds(ids.length === batch.items.length ? [] : batch.items.map(item => item.id))}>
          {ids.length === batch.items.length ? '全部取消' : '全选'}
        </button>
        <button type="button" disabled={busy} onClick={() => void run('/brain select ' + batch.id + ' ' + (ids.join(' ') || 'none'))}>
          预览：批准 {ids.length} 条，驳回其余 {batch.items.length - ids.length} 条
        </button>
      </div>
    </>}
    {value.confirm && confirmInput && <form className="brain-confirm" onSubmit={event => {
      event.preventDefault()
      if (typed.trim().toUpperCase() === value.confirm) void run('/brain confirm ' + value.confirm)
    }}>
      <span>核对以上内容后，输入预览码 <code>{value.confirm}</code> 确认（不分大小写，2 分钟内有效）</span>
      <input value={typed} disabled={busy} aria-label="预览码" spellCheck={false} autoComplete="off" maxLength={6} autoFocus
        onChange={event => setTyped(event.currentTarget.value)} />
      <button type="submit" disabled={busy || typed.trim().toUpperCase() !== value.confirm}>确认</button>
    </form>}
    {value.confirm && !confirmInput && <p>核对后请亲自输入或粘贴以下命令确认<br /><code>/brain confirm {value.confirm}</code>
      {typeof navigator !== 'undefined' && navigator.clipboard && <button type="button" className="brain-copy" onClick={() => {
        void navigator.clipboard.writeText('/brain confirm ' + value.confirm).then(() => setCopied(true), () => setCopied(false))
      }}>{copied ? '已复制' : '复制命令'}</button>}
    </p>}
  </section>
}
