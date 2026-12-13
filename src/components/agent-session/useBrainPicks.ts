import { useEffect, useRef, useState } from 'react'
import type { BrainPick, BrainTarget } from '../../types'

/** Entry rows for the `/brain` picker, fetched fresh each time the picker opens. */
export function useBrainPicks(target: BrainTarget | null, wanted: boolean) {
  const owner = JSON.stringify(target)
  const [state, setState] = useState<{ owner: string; picks: BrainPick[] } | null>(null)
  const [epoch, setEpoch] = useState(0)
  const seq = useRef(0)
  useEffect(() => window.vibeMeet?.onBrainInvalidate?.(() => setEpoch(value => value + 1)), [])
  useEffect(() => {
    const list = window.vibeMeet?.brainEntries
    if (!wanted || !target || !list) return
    const n = ++seq.current
    void list({ target }).then(response => {
      if (n === seq.current) setState({ owner, picks: response.ok ? response.entries : [] })
    }, () => {
      if (n === seq.current) setState({ owner, picks: [] })
    })
    // `target` is keyed by `owner`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wanted, owner, epoch])
  return state?.owner === owner ? state.picks : null
}
