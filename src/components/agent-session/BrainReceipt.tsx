import { useRef, useState } from 'react'
import type { BrainTarget } from '../../types'
import { openBrainPanel } from '../../lib/brain-panel-events'
import './brain-receipt.css'

// The result of a local /memory (or /brain) command: never part of the timeline, a provider
// message or a saved file. `onFill` lets a failed command put its usage back into the composer.
export function useBrainReceipt(target: BrainTarget | null, onFill?: (text: string) => void) {
  const owner = JSON.stringify(target)
  const [result, setResult] = useState<{ owner: string; text: string } | null>(null)
  const busy = useRef(false)
  const run = async (text: string) => {
    if (busy.current) return false
    busy.current = true
    try {
      const response = target && await window.vibeMeet?.memory?.command({ target, text })
      if (!response) { setResult({ owner, text: '当前会话不能使用记忆。' }); return false }
      if (!response.ok) {
        setResult({ owner, text: response.error })
        if (onFill && /^\s*\/(?:memory|brain)\s*$/iu.test(text)) onFill('/memory 记住 ')
        return false
      }
      if (response.openPanel && openBrainPanel()) { setResult(null); return true }
      setResult({ owner, text: response.text })
      return true
    } catch {
      setResult({ owner, text: '本地命令失败，请检查宿主连接。' })
      return false
    } finally {
      busy.current = false
    }
  }
  const card = result?.owner === owner && (
    <section className="brain-receipt" aria-label="记忆">
      <header><strong>记忆</strong>仅本地可见，未发送给模型
        <button type="button" onClick={() => openBrainPanel()}>打开记忆</button>
        <button type="button" onClick={() => setResult(null)}>关闭</button>
      </header>
      <div className="brain-result" role="status">{result.text}</div>
    </section>
  )
  return { card, run, dismissQuote: () => {}, clear: () => { if (!busy.current) setResult(null) }, isBusy: () => busy.current }
}
