export type BrainTarget = { kind: 'session'; id: string } | { kind: 'agent'; id: string; workstreamId: string }
  | { kind: 'member'; id: string; swarmId: string }

/** Role-specific memory protocol injected into system/developer instructions. */
export type BrainMemoryRole =
  | 'direct'
  | 'orchestrator'
  | 'swarm-coordinator'
  | 'swarm-lobby'
  | 'task-agent'
  | 'swarm-member'

/** Hard UTF-8 budget of the Workstream rollover briefing header (6 KiB). */
export const BRIEFING_MAX_BYTES = 6144
export type BrainBudget = { kind: 'first' } | { kind: 'rollover' }
export type BrainTurnItem = { id: string; title: string; note?: string; lines?: string[] }
/** What a turn carried, for the person's own view. Never part of a provider prompt or a saved file. */
export type BrainTurnReport = { included: BrainTurnItem[] }
/** Begin only at driver dispatch. An abandoned preparation has no observable effects. */
export type BrainDelivery = { begin?: () => (possiblyDelivered: boolean) => void; report?: BrainTurnReport }
export type BrainCorrectionOptions = { hasQuery?: boolean; canWrite?: boolean }
export type BrainPromptLoader = ((request: {
  target: BrainTarget
  text: string
  budget: BrainBudget | null
  hasQuery: boolean
  /** Whether this caller may write memory (`MemoryRemember` / `MemoryForget`). Defaults to `hasQuery`. */
  canWrite?: boolean
  delivery?: BrainDelivery
  signal?: AbortSignal
}) => Promise<string>) & {
  reset?: (sessionId: string) => void
  correction?: (sessionId: string, options?: BrainCorrectionOptions) => { text: string; accepted(): void } | undefined
  /** A later turn's message: stored lines it is about, and (with `canWrite`) a nudge to save a correction or
   *  decision. `hintOnly` gives just the nudge, for a turn whose opening briefing already recalled. */
  recall?: (sessionId: string, text: string, options?: { canWrite?: boolean; hintOnly?: boolean }) => { text: string; item?: BrainTurnItem; accepted(): void } | undefined
  /** Readies `correction` for a thread rejoined without an opening briefing (e.g. after a restart). */
  prepare?: (target: BrainTarget) => Promise<void>
}

/**
 * Standing system-level memory rules for an agent role. Keeps the protocol concise so models
 * actually read before guessing and capture lasting facts in the same turn instead of treating
 * AhaStudio memory as an optional afterthought or writing into CLI-local memory directories.
 */
export function buildMemoryProtocol(role: BrainMemoryRole): string {
  if (role === 'swarm-member') {
    return [
      'Project memory (read-only):',
      '- You have `MemoryRead` to consult this repository\'s `MEMORY.md`, `memory/<topic>.md`, and `memory/journal/YYYY-MM` (plus `USER_MEMORY.md`). Check it before guessing past decisions or module conventions; current code and your brief take precedence if they conflict.',
      '- You cannot write memory directly. If you discover a lasting repository gotcha, architectural constraint, or an outdated memory line, add a short `Memory candidates:` bullet list in your `[done]` post for `@coordinator` (verified facts only, no progress chatter or secrets).',
    ].join('\n')
  }
  if (role === 'task-agent') {
    return [
      'Project memory (`MemoryRead`, `MemoryRemember`, `MemoryForget`):',
      '- Shared cross-session memory for this repository lives in AhaStudio (`MEMORY.md`, `memory/<topic>.md`, `memory/journal/YYYY-MM`), not in any CLI-local memory directory. Check `MemoryRead` when a listed topic or past decision matters to your task; verify against current code.',
      '- When you uncover a non-obvious, costly repository gotcha or lasting technical lesson verified by code/tests, save one concise line with `MemoryRemember` (in the person\'s language, prefix `Lesson:` or `Fact:`, add `ref="path#symbol"` when tied to code, `topic` for multi-line module details, or `replaces` to update an outdated non-protected fact). Never save progress updates, guesses, unapproved policy rules, or secrets.',
    ].join('\n')
  }
  const shared = [
    'Project & user memory (`MemoryRead`, `MemoryRemember`, `MemoryForget`):',
    '- AhaStudio memory is the single authoritative cross-session memory here (`MEMORY.md`, `memory/<topic>.md`, `USER_MEMORY.md`). Use these tools instead of any CLI-local auto-memory folder.',
    '- Recall before guessing: when the person references past decisions, conventions, or work on a module listed under `memory/`, call `MemoryRead` (by `topic` or `query`) first. If a stored note conflicts with current code or what the person says now, follow current code/person and point out the conflict.',
    '- Capture in the same turn without asking permission: call `MemoryRemember` right away when the person corrects you, states a lasting rule/preference (`Rule:`/`Prefers:`/`Decided:`, use `scope="user"` for cross-project preferences), rejects an approach with a reason, or when you hit a costly non-obvious gotcha (`Lesson:`, add `ref="path#symbol"` when tied to code). Use `replaces` to update an outdated non-protected fact, or `MemoryForget` to remove one. Never save transient progress, guesses, or secrets.',
  ]
  if (role === 'direct') return shared.join('\n')
  return [
    ...shared,
    '- Coordination loop: check relevant memory/topics before scoping tasks or writing sub-agent briefs so workers inherit known constraints. When the person answers an `AskUser` card with a lasting rule/decision, or when a task/Swarm finishes with verified lessons or `Memory candidates` from members, distill the lasting facts with `MemoryRemember`.',
  ].join('\n')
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
