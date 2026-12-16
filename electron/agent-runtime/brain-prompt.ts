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

/**
 * Hints asking an agent to propose what it learned (Project Brain stage B). Each one rides a turn,
 * reply or notice the host already sends; none of them starts a model turn or a wake of its own.
 * A hint is a lead for the model, never the person's word or an authorization.
 */
export interface BrainDistiller {
  /** The closing check, once per provider context of this conversation; '' once it was given. */
  closingNote(sessionId: string): string
  /** The closing check (or the compaction request that covers it) reached the provider. */
  closingGiven(sessionId: string): void
  /** The conversation's context was replaced or summarized (new thread, rollover, /compact): offer the check again. */
  resetClosing(sessionId: string): void
  /**
   * A person turn of this conversation is about to be dispatched: a new proposal round starts. The
   * returned function takes it back when the provider refused the turn.
   */
  personTurn(sessionId: string): () => void
  /**
   * A task really moved into `done`, by anyone. Closes the task's round and the Orchestrator's, so a
   * reopened task and an Orchestrator working through tasks without the person get fresh rounds.
   * Returns the receipt for the caller when `hint` (it may propose) and this round has not had one.
   */
  taskDone(workstreamId: string, taskId: string, options: { orchestratorSessionId?: string; hint: boolean }): string
  /** Added to the existing in-review notice to the Orchestrator; '' when this round already had one. */
  taskInReview(workstreamId: string, taskId: string): string
  /** Developer-tier session rule for conversations with the memory write tools. */
  readonly sessionInstructions: string
  /** A Swarm member's rule for findings at the end of its `[done]` post. */
  readonly memberFindings: string
  /** A coordinator's rule for the findings members report. */
  readonly coordinatorFindings: string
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
