/** Provider-only context. The queue may retain the reference, never the quoted body. */
export interface BrainQuote {
  id: string
  revision: number
  projectId: string
  sessionId: string
}

export type BrainTarget = { kind: 'session'; id: string } | { kind: 'agent'; id: string; workstreamId: string }
  | { kind: 'member'; id: string; swarmId: string }

export const BRIEFING_MAX_BYTES = 6144
/** `topic`: a later person message; only unseen entries that match it, in a small allowance. */
export type BrainBudget = { kind: 'first' } | { kind: 'topic' } | { kind: 'rollover'; remainingBytes: number }
export type BrainTurnItem = { id: string; title: string; state?: 'review' | 'unknown'; quoted?: true }
/** What a turn carried, for the person's own view. Never part of a provider prompt or a saved file. */
export type BrainTurnReport = { included: BrainTurnItem[]; withheld: BrainTurnItem[]; withheldTotal: number }
export const BRAIN_REPORT_ROWS = 8
/** Begin only at driver dispatch. An abandoned preparation has no observable effects. */
export type BrainDelivery = { begin?: () => (possiblyDelivered: boolean) => void; report?: BrainTurnReport }
export type BrainPromptLoader = ((request: {
  target: BrainTarget
  text: string
  budget: BrainBudget | null
  hasQuery: boolean
  quote?: BrainQuote
  delivery?: BrainDelivery
  signal?: AbortSignal
}) => Promise<string>) & {
  reset?: (sessionId: string) => void
  correction?: (sessionId: string) => { text: string; accepted(): void } | undefined
}

export const QUOTE_UNAVAILABLE = '引用的项目记忆已变化、不可用或无法核验。请重新引用或移除后再发送。'

/** Fail open for optional hints only. Never silently omit an explicit quotation. */
export async function loadBrainPrompt(load: BrainPromptLoader | undefined, request: Parameters<BrainPromptLoader>[0]) {
  try {
    if (load && !request.signal?.aborted) {
      const context = await load(request)
      if (context) return context
    }
  } catch { /* Never expose stored text or provider errors. */ }
  return request.quote ? null : ''
}
