import { createHash, randomInt } from 'node:crypto'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { durableWriteTempPath, writeFileDurableSync } from '../persistence/durable-file-write.js'
import { z } from 'zod'

// Host-only envelope. Never deserialize identity or timestamps from tool arguments.
const submission = z.strictObject({
  origin: z.literal('person'),
  role: z.enum(['direct', 'orchestrator']),
  projectId: z.uuid(),
  sessionId: z.string().min(1),
  submittedAt: z.int().nonnegative(),
  queuedAt: z.int().nonnegative().optional(),
})
export type Submission = z.infer<typeof submission>
export interface BrainOptions {
  clock?: () => number
  secrets: () => readonly string[]
  /** Host switch: models may propose updates to confirmed entries; a store moves to schema 2 with the first one. */
  changes?: boolean
  /**
   * Host switch: models may also propose maintenance (an update adding evidence, `revoke`, `rescope`),
   * and the person may link review entries and restore revoked ones. A store moves to schema 3 with the first
   * maintenance proposal and stays there.
   */
  maintenance?: boolean
}

export function checkPerson(input: Submission, projectId: string, now: number, after = -1) {
  const parsed = submission.safeParse(input)
  if (!parsed.success || input.projectId !== projectId || input.submittedAt > now ||
      input.submittedAt <= after || (input.queuedAt !== undefined &&
        (input.queuedAt <= after || input.queuedAt > input.submittedAt))) {
    throw new Error('brain_person_required')
  }
}

// One monotonically increasing submission watermark per host session, shared across
// projects and registry operations. Reserve before the effect; failures require a fresh submission.
export function claimSubmission(root: string, person: Submission) {
  const dir = join(root, 'submissions')
  const file = join(dir, createHash('sha256').update(person.sessionId).digest('hex'))
  mkdirSync(dir, { recursive: true })
  try {
    const raw = readFileSync(file, 'utf8')
    if (!/^\d+$/.test(raw) || person.submittedAt <= Number(raw)) throw new Error('brain_submission_used')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  writeFileDurableSync(durableWriteTempPath(file), file, String(person.submittedAt), 0o600)
}

// No 0/O, 1/I/L: the person reads the code off a card and types it.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
/** Six characters to type. The code binds one preview to one session for two minutes; it is not a secret. */
export const previewCode = () => Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('')
/** What the person typed, as the code was issued (case and surrounding space do not matter). */
export const typedCode = (text: string) => text.trim().toUpperCase()

export type PreviewSlots = Map<string, {
  owner: symbol; kind: 'store' | 'registry' | 'relink'; code: string; projectId: string
  role: string; time: number; value: unknown
}>

// A session has one slot across all operations and projects. Only the issuer may consume it.
export class Previews<T> {
  private readonly owner = Symbol()
  constructor(private readonly pending: PreviewSlots = new Map(),
    private readonly kind: 'store' | 'registry' | 'relink' = 'store') {}

  issue(person: Submission, now: number, value: T) {
    const code = previewCode()
    for (const [session, p] of this.pending) if (now - p.time >= 120_000) this.pending.delete(session)
    this.pending.set(person.sessionId, { owner: this.owner, kind: this.kind,
      projectId: person.projectId, role: person.role, time: now, code, value })
    return code
  }

  consume(person: Submission, now: number, code: string): T {
    const value = this.peek(person, now, code)
    this.pending.delete(person.sessionId)
    return value
  }

  /** What a code would confirm, checked like `consume` but left in place for the asynchronous checks before it. */
  peek(person: Submission, now: number, code: string): T {
    const p = this.pending.get(person.sessionId)
    if (!p || p.owner !== this.owner || p.code !== typedCode(code) || p.role !== person.role || now - p.time >= 120_000) {
      throw new Error('brain_preview_invalid')
    }
    checkPerson(person, p.projectId, now, p.time)
    return p.value as T
  }

  clear() {
    for (const [id, p] of this.pending) if (p.owner === this.owner) this.pending.delete(id)
  }

  /**
   * Drops the session's code from this issuer, so a preview that failed its checks cannot be confirmed
   * later. Only the code that was checked: a newer preview issued meanwhile stays.
   */
  drop(person: Pick<Submission, 'sessionId'>, code: string) {
    const p = this.pending.get(person.sessionId)
    if (p?.owner === this.owner && p.code === typedCode(code)) this.pending.delete(person.sessionId)
  }
}
