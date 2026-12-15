import { useEffect, useRef, useState } from 'react'
import type { BrainPick, BrainTarget } from '../../types'

/**
 * Entry rows for the `/brain` picker, fetched fresh each time the picker opens, and whether the host
 * has maintenance on (`/brain link` / `/brain restore`). `picks` is null until the first answer.
 */
export function useBrainPicks(target: BrainTarget | null, wanted: boolean) {
  const owner = JSON.stringify(target)
  const [state, setState] = useState<{ owner: string; picks: BrainPick[]; maintenance: boolean } | null>(null)
  const [epoch, setEpoch] = useState(0)
  const seq = useRef(0)
  useEffect(() => window.vibeMeet?.onBrainInvalidate?.(() => setEpoch(value => value + 1)), [])
  useEffect(() => {
    const list = window.vibeMeet?.brainEntries
    if (!wanted || !target || !list) return
    const n = ++seq.current
    void list({ target }).then(response => {
      if (n === seq.current) setState({ owner, picks: response.ok ? response.entries : [], maintenance: response.ok && response.maintenance === true })
    }, () => {
      if (n === seq.current) setState({ owner, picks: [], maintenance: false })
    })
    // `target` is keyed by `owner`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, owner, epoch])
  const current = state?.owner === owner ? state : null
  return { picks: current?.picks ?? null, maintenance: current?.maintenance ?? false }
}
