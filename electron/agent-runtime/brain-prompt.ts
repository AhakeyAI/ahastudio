export type BrainTarget = { kind: 'session'; id: string } | { kind: 'agent'; id: string; workstreamId: string }
  | { kind: 'member'; id: string; swarmId: string }

/** Hard UTF-8 budget of the Workstream rollover briefing header (6 KiB). */
export const BRIEFING_MAX_BYTES = 6144
export type BrainBudget = { kind: 'first' } | { kind: 'rollover' }
export type BrainTurnItem = { id: string; title: string; note?: string }
/** What a turn carried, for the person's own view. Never part of a provider prompt or a saved file. */
export type BrainTurnReport = { included: BrainTurnItem[] }
/** Begin only at driver dispatch. An abandoned preparation has no observable effects. */
export type BrainDelivery = { begin?: () => (possiblyDelivered: boolean) => void; report?: BrainTurnReport }
export type BrainPromptLoader = ((request: {
  target: BrainTarget
  text: string
  budget: BrainBudget | null
  hasQuery: boolean
  delivery?: BrainDelivery
  signal?: AbortSignal
}) => Promise<string>) & {
  reset?: (sessionId: string) => void
  correction?: (sessionId: string) => { text: string; accepted(): void } | undefined
  /** Readies `correction` for a thread rejoined without an opening briefing (e.g. after a restart). */
  prepare?: (target: BrainTarget) => Promise<void>
}

/** Fail open: a thread that cannot be readied just hears no memory changes. */
export async function prepareBrainPrompt(load: BrainPromptLoader | undefined, target: BrainTarget) {
  try { await load?.prepare?.(target) } catch { /* Never block a turn on memory. */ }
}

/** Fail open so memory loading never blocks a turn or exposes stored text. */
export async function loadBrainPrompt(load: BrainPromptLoader | undefined, request: Parameters<BrainPromptLoader>[0]) {
  try {
    if (load && !request.signal?.aborted) {
      const context = await load(request)
      if (context) return context
    }
  } catch { /* Never expose stored text or provider errors. */ }
  return ''
}
