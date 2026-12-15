import { useEffect, useMemo, useRef, useState } from 'react'
import type { BrainAction, BrainCard, BrainChangeCard, BrainInvalidation, BrainQuote, BrainReceipt, BrainTarget } from '../../types'
import { brainChangeRows, changeHeading, evidenceOnly } from '../../lib/brain-panel-model'
import { UnifiedDiffView } from '../diff/UnifiedDiffView'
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
  // A preview shown for wording the person has since edited must not be confirmed.
  const clear = () => { if (!busy.current) setResult(null) }
  return { card, run, dismissQuote, clear, isBusy: () => busy.current }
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

// Memory text has no file path, so the diff is never syntax-highlighted and the theme is unused. Reading the
// app appearance here would pull the terminal store into every composer bundle, which reads localStorage at load.
const PLAIN_TEXT = 'light' as const
const changeBadge: Record<BrainChangeCard['status'], string> = { pending: 'pending', applied: 'confirmed', rejected: 'rejected', stale: 'rejected' }

/** One change proposal: its target's wording before and after, added evidence, a revocation or a scope move, with why and on what basis. */
export function BrainChangeView({ change, onOpenEntry }: { change: BrainChangeCard; onOpenEntry?: (id: string) => void }) {
  const { before, after } = change
  const words = change.action === 'update' && !evidenceOnly(change)
  const rows = useMemo(() => words && before && after ? brainChangeRows(before, after) : null, [words, before, after])
  const pending = change.status === 'pending'
  return <article className={'brain-card brain-change is-' + change.status + ' is-' + change.action}>
    <div className="brain-card-head">
      <strong className="brain-card-title">{changeHeading(change)} · {change.target.title}</strong>
      <span className={'brain-badge is-' + changeBadge[change.status]}>{change.statusLabel}</span>
      {change.evidence && <span className={'brain-badge is-ev-' + change.evidence.state}>原条目{change.evidence.label}</span>}
    </div>
    {words && (rows
      ? <UnifiedDiffView rows={rows} layout="inline" appearance={PLAIN_TEXT} className="brain-change-diff" ariaLabel="修改前后对比" />
      : <p className="brain-card-note">原条目的这一版已不可用，无法对比。</p>)}
    {!words && before && change.action !== 'rescope' && <blockquote className="brain-change-current" aria-label="原条目当前内容">
      <strong>{before.title}</strong>
      <span>{before.body}</span>
    </blockquote>}
    {change.added && change.added.length > 0 && <div className="brain-change-added">
      <span className="brain-change-label">{pending ? '采纳后新增依据' : '新增依据'} · {change.added.length} 条</span>
      <ul aria-label="新增依据">{change.added.map((ref, index) => <li key={index}>+ {ref}</li>)}</ul>
    </div>}
    {change.scope && <div className={'brain-change-scope' + (change.scope.widens ? ' is-widens' : ' is-narrows')}>
      <div className="brain-change-scope-row"><span className="brain-change-label">原范围</span><span>{change.scope.before}</span></div>
      <div className="brain-change-scope-row"><span className="brain-change-label">新范围</span><span>{change.scope.after}</span>
        <span className={'brain-badge ' + (change.scope.widens ? 'is-pending' : 'is-confirmed')}>{change.scope.widens ? '放宽或改变' : '只缩小'}</span></div>
      {change.scope.gained.length > 0 && <p className="brain-change-gain">+ 新增覆盖：{change.scope.gained.join('、')}</p>}
      {change.scope.lost.length > 0 && <p className="brain-change-loss">− 不再覆盖：{change.scope.lost.join('、')}</p>}
    </div>}
    {change.action === 'revoke' && pending && <p className="brain-change-effect">采纳后撤销这条记忆，之后不再提供给模型。修订历史保留，可在条目详情里恢复为待审候选。</p>}
    {change.replacement && <p className="brain-change-replacement">替代条目：{onOpenEntry
      ? <button type="button" className="brain-link" onClick={() => onOpenEntry(change.replacement!.id)}>{change.replacement.short} · {change.replacement.title}</button>
      : <span>{change.replacement.short} · {change.replacement.title}</span>}</p>}
    {change.reason && <p className="brain-change-reason">理由：{change.reason}</p>}
    <div className="brain-card-meta">
      <span>{change.basis}</span>
      <span>{change.source}</span>
      <span>{change.target.kind}</span>
      {change.action !== 'rescope' && <span>{change.target.scope}</span>}
      {change.target.flags.map(flag => <span key={flag} className="brain-flag">{flag}</span>)}
      <span className="brain-card-id" title={change.id + ' · 针对原条目第 ' + change.revision + ' 版'}>{change.short} → {change.target.short}@r{change.revision}</span>
    </div>
    {change.target.refs.length > 0 && <ul className="brain-card-refs" aria-label="原条目的依据">
      {change.target.refs.map((ref, index) => <li key={index}>{ref}</li>)}
    </ul>}
    {change.evidence && change.evidence.notes.length > 0 && <ul className="brain-card-notes">
      {change.evidence.notes.map((note, index) => <li key={index}>{note}</li>)}
    </ul>}
    {pending && change.preview && <p className="brain-change-preview">采纳前会先显示预览码，需你亲自输入确认（2 分钟内有效）。</p>}
    {change.note && <p className="brain-card-note">{change.note}</p>}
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
  const structured = Boolean(value.copy || value.card || value.change || value.rows?.some(row => row.card) || batch?.items.some(item => item.card))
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
    {value.change && <BrainChangeView change={value.change} />}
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
