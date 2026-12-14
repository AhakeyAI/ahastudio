import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { redactSecrets } from '../agent-drivers/secret-redaction.js'

const label = z.string().trim().min(1).max(200)
const revision = z.int().positive()
const timestamp = z.int().nonnegative()
const uuid = z.uuid()
export const scope = z.strictObject({
  branch: label.optional(), task: label.optional(), platform: label.optional(),
})
export type Scope = z.infer<typeof scope>

const PLATFORM_ALIASES: Record<string, string> = {
  windows: 'win32', win: 'win32', mac: 'darwin', macos: 'darwin', osx: 'darwin',
}
const PLATFORMS = new Set(['aix', 'android', 'cygwin', 'darwin', 'freebsd', 'haiku', 'linux', 'netbsd', 'openbsd', 'sunos', 'win32'])

/** Maps a person-typed platform to a `process.platform` value, or undefined when it names none. */
export function platformName(value: string) {
  const key = value.trim().toLowerCase()
  const name = PLATFORM_ALIASES[key] ?? key
  return PLATFORMS.has(name) ? name : undefined
}

export function applies(required: Scope, current: Scope) {
  return (Object.keys(required) as (keyof Scope)[]).every(key => {
    const want = required[key]
    if (want === undefined) return true
    // Entries saved before validation may hold an alias such as "windows".
    if (key === 'platform') return (platformName(want) ?? want) === current.platform
    return want === current[key]
  })
}

export const MAX_ENTRY_REFS = 20
/**
 * The person's own layer: preferences that hold in every project. A reserved store beside the
 * project stores, never in the registry and never bound to a directory.
 */
export const USER_LAYER_ID = '00000000-0000-4000-8000-000000000001'
const evidence = z.strictObject({
  commit: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
  path: z.string().min(1).max(1024).refine(p =>
    !/[:\0\\]/.test(p) && p.split('/').every(s => s && s !== '.' && s !== '..')),
  symbol: label.optional(), task: label.optional(), digest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
})
const body = z.string().trim().min(1).max(8192)
export const draft = z.strictObject({
  kind: z.enum(['decision', 'rejection', 'preference', 'experience', 'pointer']),
  title: label, body, scope, tags: z.array(label).max(20), evidenceRefs: z.array(evidence).max(MAX_ENTRY_REFS),
  sourceType: label, sourceId: label, expiresAt: timestamp.optional(),
  hardConstraint: z.boolean().default(false), alwaysOn: z.boolean().default(false),
  priority: z.int().min(0).max(100).default(0),
})
const entry = draft.extend({
  id: uuid, revision, batchId: uuid.optional(), createdAt: timestamp, revisedAt: timestamp,
  status: z.enum(['pending', 'confirmed', 'rejected', 'revoked', 'superseded']),
  proposedBy: label, confirmedAt: timestamp.optional(), confirmationRef: uuid.optional(),
  supersedes: revision.optional(), reason: label.optional(),
})
export type Entry = z.infer<typeof entry>
export type Candidate = z.input<typeof draft>

// Task numbers restart in every Workstream. A legacy bare number needs an
// independent owner reference before it can be shared with a scoped agent.
export function visibleIn(e: Entry, context: Scope, now: number) {
  if (e.status !== 'confirmed' || (e.expiresAt !== undefined && e.expiresAt <= now)) return false
  const task = e.scope.task
  if (task && !task.includes('/') && context.task?.includes('/')) {
    if (!e.evidenceRefs.some(ref => ref.task === context.task)) return false
    return applies(e.scope, { ...context, task: context.task.split('/')[1] })
  }
  return applies(e.scope, context)
}

const target = z.strictObject({ id: uuid, revision })

/** Bytes a reader accepts for one store file; no write may produce a larger file. */
export const BRAIN_FILE_LIMIT = 32 * 1024 * 1024
/** Above this size new change proposals pause so review and cleanup still fit under the limit. */
export const PROPOSAL_PAUSE_BYTES = 28 * 1024 * 1024
/** Decided proposals kept for audit and duplicate suppression; older ones are dropped on write. */
export const MAX_SETTLED_CHANGES = 200
export const CHANGE_BASES = ['user_decision', 'code_fact', 'inference'] as const
export const changePatch = z.strictObject({ title: label.optional(), body: body.optional() })
  .refine(patch => patch.title !== undefined || patch.body !== undefined)
// A proposal never takes a revision of its target: only the person's decision writes one.
// Its content is immutable; once decided only the audit fields stay, the text lives in the entry history.
export const changeProposal = z.strictObject({
  proposalId: uuid,
  action: z.literal('update'),
  /** The target revisions the proposer read: the base the change is shown against. */
  targets: z.array(target).length(1),
  patch: changePatch.optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  basis: z.enum(CHANGE_BASES),
  proposedBy: label,
  source: label,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  createdAt: timestamp,
  status: z.enum(['pending', 'applied', 'rejected', 'stale']),
  decidedAt: timestamp.optional(),
  decision: z.strictObject({ confirmationRef: uuid.optional(), revision: revision.optional(), reason: label.optional() }).optional(),
})
export type ChangeProposal = z.infer<typeof changeProposal>

const stored = {
  projectId: uuid, revision: z.int().nonnegative(),
  isolated: z.boolean(), recoveredAt: timestamp.optional(), entries: z.array(entry),
}
/** Version 1 has no proposals. The person's own layer always stays at version 1. */
const snapshotV1 = z.strictObject({ version: z.literal(1), ...stored })
const snapshotV2 = z.strictObject({ version: z.literal(2), ...stored, proposals: z.array(changeProposal).max(1000) })
export const snapshot = z.discriminatedUnion('version', [snapshotV1, snapshotV2])
export const SNAPSHOT_VERSION = 2
/** In memory every store carries `proposals`; a version 1 file is written without it. */
export type State = Omit<z.infer<typeof snapshotV2>, 'version'> & { version: 1 | 2 }

export function encode(state: State) {
  if (state.version === 2) return state
  const { proposals, ...rest } = state
  if (proposals.length) throw new Error('brain_changes_unsupported')
  return rest
}

export const migrations = {
  1: (data: Record<string, unknown>) => {
    const next = { ...data, version: 2, proposals: [] }
    // Keep the original file when the migrated one could not be read back.
    if (Buffer.byteLength(JSON.stringify(next)) > BRAIN_FILE_LIMIT) throw new Error('brain_migration_too_large')
    return next
  },
}
const rank = target.extend({ action: z.literal('rank'), hardConstraint: z.boolean(),
  alwaysOn: z.boolean(), priority: z.int().min(0).max(100) })
export const change = z.discriminatedUnion('action', [
  rank,
  target.extend({ action: z.literal('revoke') }),
  // The person may fix a candidate's wording in the same step that confirms it.
  target.extend({ action: z.literal('approve'), title: label.optional(), body: body.optional() }),
  // Why the person turned a candidate down. Model proposers see it, so they stop proposing the like.
  target.extend({ action: z.literal('reject'), reason: label.optional() }),
  target.extend({ action: z.literal('edit'), body, title: label.optional() }),
  target.extend({ action: z.literal('retitle'), title: label }),
  target.extend({ action: z.literal('scope'), scope }),
  target.extend({ action: z.literal('verify'), digests: z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1).max(20) }),
])
export const highImpact = z.discriminatedUnion('action', [
  rank,
  target.extend({ action: z.literal('purge') }),
  target.extend({ action: z.literal('expand'), scope }),
  z.strictObject({ action: z.literal('batch'), batchId: uuid, selected: z.array(uuid).max(100) }),
  // Every listed candidate the person wrote or imported themselves, approved together after one preview.
  z.strictObject({ action: z.literal('approveOwn'), ids: z.array(uuid).min(1).max(100) }),
  z.strictObject({ action: z.literal('recover') }),
])
export type Change = z.infer<typeof change>
export type HighImpact = z.infer<typeof highImpact>

const credentials = [
  /\b(?:sk-|[sr]k_(?:live|test)_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-)[\w-]{16,}/i,
  /\bAKIA[A-Z0-9]{16}\b/,
  /\beyJ[\w-]{5,}\.[\w-]{8,}\.[\w-]{8,}/,
  /\bbearer\s+[a-z0-9._~+/=-]{12,}/i,
  /-----BEGIN [\w ]*PRIVATE KEY-----|:\/\/[^/\s:]+:[^/\s@]+@/i,
  // A long value without code punctuation, or any value mixing letters and digits.
  /\b(?:[a-z0-9]+[_-])*(?:api[_-]?key|token|passw(?:or)?d|secret)["']?\s*[:=]\s*["']?(?:[^\s"'`<>()[\]{}|;,]{12,}|(?=[^\s"'`]*[a-z])(?=[^\s"'`]*\d)[^\s"'`]{8,})/i,
]
export function assertClean(value: unknown, secrets: readonly string[]) {
  if (typeof value === 'string') {
    if (credentials.some(pattern => pattern.test(value)) || redactSecrets(value, secrets) !== value) {
      throw new Error('brain_credential_rejected')
    }
  } else if (value && typeof value === 'object') {
    for (const part of Object.values(value)) assertClean(part, secrets)
  }
}

export function decode(raw: unknown, projectId: string, backup: boolean): State {
  const parsed = snapshot.parse(raw)
  const data: State = parsed.version === 1 ? { ...parsed, proposals: [] } : parsed
  if (data.projectId !== projectId) throw new Error('brain_project_mismatch')
  const last = new Map<string, Entry>()
  for (const e of data.entries) {
    const previous = last.get(e.id)
    if (e.revision !== (previous?.revision ?? 0) + 1 || e.supersedes !== previous?.revision ||
        e.revisedAt < e.createdAt ||
        (previous && (previous.status !== 'superseded' || previous.createdAt !== e.createdAt ||
          previous.revisedAt >= e.revisedAt || previous.batchId !== e.batchId || !e.confirmationRef)) ||
        (!previous && e.status !== 'pending' && e.status !== 'superseded') ||
        (e.status === 'confirmed' && e.confirmedAt !== e.revisedAt) ||
        (e.status === 'pending' && previous) ||
        (e.kind === 'pointer' && !e.evidenceRefs.length)) {
      throw new Error('brain_invalid_history')
    }
    last.set(e.id, e)
  }
  if ([...last.values()].some(e => e.status === 'superseded')) throw new Error('brain_missing_revision')
  const proposals = new Set<string>()
  for (const p of data.proposals) {
    const t = p.targets[0]!
    const latest = last.get(t.id)
    const open = p.status === 'pending'
    if (proposals.has(p.proposalId) || !latest || t.revision > latest.revision ||
        (open ? !p.patch || !p.reason || p.decidedAt !== undefined || p.decision !== undefined
          : p.patch !== undefined || p.reason !== undefined || p.decidedAt === undefined || p.decidedAt < p.createdAt) ||
        (p.status === 'applied' && (!p.decision?.confirmationRef || !p.decision.revision))) {
      throw new Error('brain_invalid_history')
    }
    proposals.add(p.proposalId)
  }
  data.isolated ||= backup
  return data
}

export type ChangeState =
  | { state: 'ready'; target: Entry; base: Entry }
  | { state: 'stale'; why: string; target?: Entry; base?: Entry }

/** Entries a model may ask to update: confirmed, in effect, and carrying no ranking of their own. */
export const ordinary = (e: Entry, now: number) => e.status === 'confirmed' &&
  !(e.expiresAt !== undefined && e.expiresAt <= now) && !e.hardConstraint && !e.alwaysOn && e.priority === 0

// A newer revision invalidates a proposal when it touched a field the proposal changes or changed
// its scope, or when the target stopped being ordinary. Otherwise the card is rebased on it.
export function changeState(p: ChangeProposal, entries: readonly Entry[], now: number): ChangeState {
  const { id, revision: baseRevision } = p.targets[0]!
  let base: Entry | undefined
  let target: Entry | undefined
  for (const e of entries) {
    if (e.id !== id) continue
    if (e.revision === baseRevision) base = e
    if (e.status !== 'superseded') target = e
  }
  if (!target || !base || !p.patch) return { state: 'stale', why: '目标条目已不存在', target, base }
  if (!ordinary(target, now)) return { state: 'stale', why: '目标已不在生效，或已设为硬约束、常驻或高优先级', target, base }
  if (!isDeepStrictEqual(target.scope, base.scope)) return { state: 'stale', why: '目标的适用范围已变更', target, base }
  const fields = (['title', 'body'] as const).filter(key => p.patch![key] !== undefined)
  if (fields.some(key => target![key] !== base![key])) return { state: 'stale', why: '目标的标题或正文已被修改', target, base }
  if (fields.every(key => target![key] === p.patch![key])) return { state: 'stale', why: '目标已包含这项修改', target, base }
  return { state: 'ready', target, base }
}
