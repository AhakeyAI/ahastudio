import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { z } from 'zod'
import { checkPerson, claimSubmission, Previews, type BrainOptions, type PreviewSlots, type Submission } from './authority.js'
import { applies, assertClean, BRAIN_FILE_LIMIT, change, changePatch, changeProposal, changeState, decode, draft, encode, highImpact,
  MAX_SETTLED_CHANGES, migrations, ordinary, PROPOSAL_PAUSE_BYTES, SNAPSHOT_VERSION, USER_LAYER_ID, visibleIn,
  type Candidate, type Change, type ChangeProposal, type ChangeState, type Entry, type HighImpact, type Scope, type State } from './model.js'
import { PurgeJournal } from './purge.js'
import { BrainSnapshot, storedVersion } from './snapshot.js'

/** What a model asks to change in one confirmed entry; the host fills in identity and time. */
export interface ChangeInput {
  action: 'update'
  target: { id: string; revision: number }
  patch: { title?: string; body?: string }
  reason: string
  basis: ChangeProposal['basis']
}
export interface ChangeView { proposal: ChangeProposal; view?: ChangeState }

const normalized = (text: string | undefined) => text === undefined ? null : text.normalize('NFKC').replace(/\s+/g, ' ').trim()
/** Retries and repeats of the same change to the same entry share one fingerprint, whatever the base revision. */
export const changeFingerprint = (action: string, id: string, patch: { title?: string; body?: string }) =>
  createHash('sha256').update(JSON.stringify([action, id, normalized(patch.title), normalized(patch.body)])).digest('hex')

function close(p: ChangeProposal, status: 'applied' | 'rejected' | 'stale', now: number, decision?: ChangeProposal['decision']): ChangeProposal {
  const { patch: _patch, reason: _reason, ...rest } = p
  // After the clock went back, `now` can precede the proposal; decode refuses a decision older than it.
  return { ...rest, status, decidedAt: Math.max(now, p.createdAt), ...(decision ? { decision } : {}) }
}

// Persist what a read already shows: pending proposals whose target moved on become stale, and the
// oldest decided ones beyond the audit allowance go.
function settle(list: ChangeProposal[], entries: Entry[], now: number) {
  const out = list.map(p => p.status === 'pending' && changeState(p, entries, now).state === 'stale' ? close(p, 'stale', now) : p)
  const decided = out.filter(p => p.status !== 'pending').sort((a, b) => a.decidedAt! - b.decidedAt!)
  if (decided.length <= MAX_SETTLED_CHANGES) return out
  const drop = new Set(decided.slice(0, decided.length - MAX_SETTLED_CHANGES).map(p => p.proposalId))
  return out.filter(p => !drop.has(p.proposalId))
}

// Host-owned per-project store. History and previews are local to the person.
// No method in this module is an IPC or MCP handler.
export class BrainStore {
  private db: BrainSnapshot<State>
  private readonly journal: PurgeJournal
  private readonly clock: () => number
  private readonly previews: Previews<{ op: HighImpact; targets: string[] }>
  private retired = false
  private schema: 1 | 2

  constructor(private readonly root: string, private readonly projectId: string, private readonly options: BrainOptions,
    private readonly bindingCurrent: () => boolean = () => true, slots?: PreviewSlots) {
    this.previews = new Previews(slots)
    z.uuid().parse(projectId)
    this.clock = options.clock ?? Date.now
    const dir = join(root, projectId)
    this.journal = new PurgeJournal(dir)
    // A store that already holds version 2 keeps it even with the switch off: never write v2 data as v1.
    // A version 1 store stays at 1 until its first change proposal (see `upgrade`).
    this.schema = projectId !== USER_LAYER_ID && (storedVersion(this.file) ?? 1) >= SNAPSHOT_VERSION ? SNAPSHOT_VERSION : 1
    this.db = this.snapshot(this.schema)
    // A missing or damaged primary can hide a usable v2 backup. Reopen only the schema we know;
    // a genuinely future version must keep the whole store read-only.
    if (projectId !== USER_LAYER_ID && this.schema === 1 && this.db.newerVersion === SNAPSHOT_VERSION) {
      this.schema = SNAPSHOT_VERSION
      this.db = this.snapshot(this.schema)
    }
    if (!this.db.readOnly && this.journal.pending) {
      try { this.retryPurge() }
      catch { /* Keep the journal as a read/write fence until a successful retry. */ }
    }
  }

  private get file() { return join(this.root, this.projectId, 'brain.json') }

  private snapshot(version: 1 | 2) {
    return new BrainSnapshot<State>(this.file,
      { version, projectId: this.projectId, revision: 0, entries: [], proposals: [], isolated: false },
      (raw, backup) => decode(raw, this.projectId, backup),
      { version, ...(version === SNAPSHOT_VERSION ? { migrations } : {}), encode })
  }

  /** Schema this store writes: 2 holds change proposals, 1 cannot. */
  get version() { return this.schema }

  // Migrating on open would turn every store the panel or a query merely looks at into one that builds
  // without change proposals can no longer write, so a store moves to version 2 with its first proposal.
  private upgrade() {
    const db = this.snapshot(SNAPSHOT_VERSION)
    if (db.locked || db.data.revision !== this.db.data.revision) throw new Error('brain_unavailable')
    this.db = db
    this.schema = SNAPSHOT_VERSION
  }

  retryPurge() {
    if (this.status === 'purge_pending') this.journal.finish(this.db)
  }

  get status() {
    if (this.retired || !this.bindingCurrent() || this.db.readOnly) return 'read_only'
    if (this.journal.pending) return 'purge_pending'
    if (this.db.locked) return 'read_only'
    return this.db.data.isolated ? 'isolated' : 'ready'
  }

  get revision() { return this.db.data.revision }
  get id() { return this.projectId }

  // Local review only. Never expose this list via a provider or an agent tool.
  reviewList() {
    const status = this.status
    if (status !== 'ready' && status !== 'isolated') return []
    return structuredClone(this.db.data.entries.filter(e => e.status !== 'superseded'))
  }

  get count() {
    if (this.status !== 'ready') return null
    return this.db.data.entries.filter(e => e.status !== 'superseded').length
  }

  retire() {
    this.retired = true
    this.previews.clear()
  }

  private writable(recover = false) {
    if (this.status !== (recover ? 'isolated' : 'ready')) throw new Error('brain_unavailable')
  }

  private commit(entries: Entry[], proposals = this.db.data.proposals, proposing = false) {
    const state = this.db.data
    const now = this.clock()
    const next: State = { ...state, entries, proposals: settle(proposals, entries, now), isolated: false,
      revision: state.revision + 1, recoveredAt: state.isolated ? now : state.recoveredAt }
    const bytes = Buffer.byteLength(JSON.stringify(encode(next)))
    if (proposing && bytes > PROPOSAL_PAUSE_BYTES) throw new Error('brain_changes_paused')
    if (bytes > BRAIN_FILE_LIMIT) throw new Error('brain_too_large')
    this.db.write(next)
    if (state.isolated) this.previews.clear()
  }

  // Local review only, like reviewList: never expose proposals to a provider or an agent tool.
  changes(): ChangeView[] {
    const status = this.status
    if (status !== 'ready' && status !== 'isolated') return []
    const { entries, proposals } = this.db.data
    const now = this.clock()
    return structuredClone(proposals.map(p => ({ proposal: p, ...(p.status === 'pending' ? { view: changeState(p, entries, now) } : {}) })))
  }

  /** Files one model change proposal. Nothing about the target changes until the person decides. */
  proposeChange(input: ChangeInput, proposer: { key: string; label: string }, perProposer: number): { id: string; existing?: ChangeProposal['status'] } {
    this.writable()
    const upgrading = this.version !== SNAPSHOT_VERSION
    if (upgrading && (!this.options.changes || this.projectId === USER_LAYER_ID)) throw new Error('brain_changes_unsupported')
    const now = this.clock()
    const { entries, proposals } = this.db.data
    const target = entries.find(e => e.id === input.target.id && e.status !== 'superseded')
    if (!target || !ordinary(target, now)) throw new Error('brain_missing')
    const parsed = changePatch.safeParse(input.patch)
    if (!parsed.success) throw new Error('brain_candidate_invalid')
    const patch = parsed.data
    if (target.revision !== input.target.revision) {
      // A newer revision that left the patched fields and scope alone still matches what the proposer read.
      const base = entries.find(e => e.id === target.id && e.revision === input.target.revision)
      if (!base || !isDeepStrictEqual(base.scope, target.scope) ||
          (['title', 'body'] as const).some(key => patch[key] !== undefined && base[key] !== target[key])) {
        throw new Error('brain_stale')
      }
    }
    if ((patch.title ?? target.title) === target.title && (patch.body ?? target.body) === target.body) throw new Error('brain_no_change')
    const fingerprint = changeFingerprint(input.action, target.id, patch)
    const same = proposals.find(p => p.fingerprint === fingerprint && (p.status === 'pending' || p.status === 'rejected'))
    if (same) return { id: same.proposalId, existing: same.status }
    const waiting = (by?: string) => entries.filter(e => e.status === 'pending' && (!by || e.proposedBy === by)).length +
      proposals.filter(p => p.status === 'pending' && (!by || p.proposedBy === by)).length
    if (waiting(proposer.key) >= perProposer) throw new Error('brain_proposer_limit')
    if (waiting() >= 500) throw new Error('brain_pending_limit')
    const result = changeProposal.safeParse({
      proposalId: randomUUID(), action: input.action, targets: [{ id: target.id, revision: input.target.revision }], patch,
      reason: input.reason, basis: input.basis, proposedBy: proposer.key, source: proposer.label, fingerprint,
      createdAt: now, status: 'pending',
    })
    if (!result.success) throw new Error('brain_candidate_invalid')
    assertClean(result.data, this.options.secrets())
    if (upgrading) {
      // Do not migrate a store this proposal could not be written to anyway.
      const bytes = Buffer.byteLength(JSON.stringify({ ...this.db.data, version: SNAPSHOT_VERSION, proposals: [result.data] }))
      if (bytes > PROPOSAL_PAUSE_BYTES) throw new Error('brain_changes_paused')
      this.upgrade()
    }
    this.commit(this.db.data.entries, [...this.db.data.proposals, result.data], true)
    return { id: result.data.proposalId }
  }

  /**
   * The person's decision on one change proposal. Accepting writes the target's next revision and the
   * proposal's outcome in the same snapshot; `title`/`body` replace the proposed wording.
   */
  decideChange(person: Submission, input: { proposalId: string; revision?: number; accept: boolean; title?: string; body?: string; reason?: string }) {
    this.writable()
    const { entries, proposals, recoveredAt } = this.db.data
    const p = proposals.find(row => row.proposalId === input.proposalId)
    if (!p) throw new Error('brain_missing')
    if (p.status === 'stale') throw new Error('brain_change_stale')
    if (p.status !== 'pending') throw new Error('brain_change_decided')
    const now = this.clock()
    const view = changeState(p, entries, now)
    if (view.state !== 'ready' || (input.revision !== undefined && input.revision !== view.target.revision)) throw new Error('brain_stale')
    const target = view.target
    checkPerson(person, this.projectId, now, Math.max(p.createdAt, target.revisedAt, recoveredAt ?? 0))
    if (!input.accept) {
      const reason = input.reason?.trim()
      if (reason && reason.length > 200) throw new Error('brain_invalid_change')
      // Later proposals for this entry hand the reason back to the model.
      if (reason) assertClean(reason, this.options.secrets())
      claimSubmission(this.root, person)
      this.commit(entries, proposals.map(row => row === p ? close(row, 'rejected', now, reason ? { reason } : undefined) : row))
      return { targetId: target.id, revision: target.revision }
    }
    const wording = changePatch.safeParse({ title: input.title ?? p.patch!.title ?? target.title, body: input.body ?? p.patch!.body ?? target.body })
    if (!wording.success || (wording.data.title === target.title && wording.data.body === target.body)) throw new Error('brain_invalid_change')
    claimSubmission(this.root, person)
    const revision = target.revision + 1
    this.revise(new Map([[target, { title: wording.data.title!, body: wording.data.body! }]]),
      (confirmationRef, at) => proposals.map(row => row === p ? close(row, 'applied', at, { confirmationRef, revision }) : row))
    return { targetId: target.id, revision }
  }

  history(id: string) {
    const status = this.status
    if (status !== 'ready' && status !== 'isolated') return []
    return structuredClone(this.db.data.entries.filter(e => e.id === id))
  }

  // Prefilter only. The caller must still check evidence against the current worktree.
  eligible(context: Scope) {
    if (this.status !== 'ready') return []
    const now = this.clock()
    return structuredClone(this.db.data.entries.filter(e => visibleIn(e, context, now)))
  }

  private insert(items: Candidate[], proposedBy: string, batchId?: string, activeOnly = false) {
    this.writable()
    if (!items.length || items.length > 100) throw new Error('brain_batch_size')
    const now = this.clock()
    const state = this.db.data
    const entries = state.entries.slice()
    const ids: string[] = []
    let pending = entries.filter(e => e.status === 'pending').length + state.proposals.filter(p => p.status === 'pending').length
    const secrets = this.options.secrets()
    for (const item of items) {
      const result = draft.safeParse(item)
      if (!result.success || ((batchId || result.data.kind === 'pointer') && !result.data.evidenceRefs.length) ||
          !proposedBy.trim() || proposedBy.length > 200) throw new Error('brain_candidate_invalid')
      // Neither seed extraction nor an agent can grant its own ranking.
      const data = { ...result.data, hardConstraint: false, alwaysOn: false, priority: 0 }
      assertClean([data, proposedBy], secrets)
      const duplicate = entries.find(e =>
        (activeOnly ? (e.status === 'pending' || e.status === 'confirmed') : e.status !== 'superseded') &&
        e.sourceId === data.sourceId && e.sourceType === data.sourceType && e.expiresAt === data.expiresAt &&
        e.body === data.body && e.title === data.title && e.kind === data.kind &&
        e.priority === data.priority && e.alwaysOn === data.alwaysOn && e.hardConstraint === data.hardConstraint &&
        isDeepStrictEqual(e.tags, data.tags) && isDeepStrictEqual(e.scope, data.scope) &&
        isDeepStrictEqual(e.evidenceRefs, data.evidenceRefs))
      if (duplicate) {
        if (!batchId) ids.push(duplicate.id)
        continue
      }
      if (++pending > 500) throw new Error('brain_pending_limit')
      const id = randomUUID()
      entries.push({ ...data, id, revision: 1, proposedBy, batchId, status: 'pending', createdAt: now, revisedAt: now })
      ids.push(id)
    }
    if (entries.length !== state.entries.length) this.commit(entries)
    return ids
  }

  propose(item: Candidate, proposedBy: string) {
    return this.insert([item], proposedBy)[0]!
  }

  proposeDecision(person: Submission, title: string, body: string, kind: 'decision' | 'preference' = 'decision') {
    checkPerson(person, this.projectId, this.clock(), this.db.data.recoveredAt)
    this.writable()
    claimSubmission(this.root, person)
    return this.insert([{ kind, title, body, scope: {}, sourceType: 'person',
      sourceId: person.sessionId, tags: [], evidenceRefs: [] }], 'person', undefined, true)[0]!
  }

  /** Preferences the person brings from another machine. Each lands as a pending candidate of their own. */
  importPreferences(person: Submission, items: { title: string; body: string }[]) {
    checkPerson(person, this.projectId, this.clock(), this.db.data.recoveredAt)
    this.writable()
    claimSubmission(this.root, person)
    const before = new Set(this.db.data.entries.map(e => e.id))
    const ids = this.insert(items.map(item => ({ kind: 'preference' as const, title: item.title, body: item.body, scope: {},
      sourceType: 'person', sourceId: 'import', tags: [], evidenceRefs: [] })), 'person', undefined, true)
    return { added: ids.filter(id => !before.has(id)).length, existing: ids.filter(id => before.has(id)).length }
  }

  seed(person: Submission, items: Candidate[]) {
    checkPerson(person, this.projectId, this.clock(), this.db.data.recoveredAt)
    this.writable()
    claimSubmission(this.root, person)
    const batchId = randomUUID()
    return { batchId, ids: this.insert(items, 'seed', batchId) }
  }

  private target(person: Submission, op: { id: string; revision: number }) {
    const e = this.db.data.entries.find(entry => entry.id === op.id && entry.status !== 'superseded')
    if (!e || e.revision !== op.revision) throw new Error('brain_stale')
    checkPerson(person, this.projectId, this.clock(), Math.max(e.createdAt, e.revisedAt, this.db.data.recoveredAt ?? 0))
    return e
  }

  private revise(updates: Map<Entry, Partial<Entry>>, decide?: (confirmationRef: string, now: number) => ChangeProposal[]) {
    const now = this.clock()
    const confirmationRef = randomUUID()
    const entries = this.db.data.entries.map(e => updates.has(e) ? { ...e, status: 'superseded' as const } : e)
    for (const [e, patch] of updates) {
      if (now <= e.revisedAt) throw new Error('brain_clock_regressed')
      const next = { ...e, ...patch, confirmationRef, revision: e.revision + 1, supersedes: e.revision, revisedAt: now }
      if (next.status === 'confirmed') next.confirmedAt = now
      assertClean(next, this.options.secrets())
      entries.push(next)
    }
    this.commit(entries, decide?.(confirmationRef, now))
  }

  change(person: Submission, input: Change) {
    this.writable()
    const parsed = change.safeParse(input)
    if (!parsed.success) throw new Error('brain_invalid_change')
    const op = parsed.data
    const e = this.target(person, op)
    let patch: Partial<Entry>
    if (op.action === 'approve' || op.action === 'reject') {
      if (e.status !== 'pending' || e.batchId) throw new Error('brain_pending_required')
      patch = op.action === 'reject' ? { status: 'rejected', ...(op.reason ? { reason: op.reason } : {}) }
        : { status: 'confirmed', ...(op.title ? { title: op.title } : {}), ...(op.body ? { body: op.body } : {}) }
    } else {
      if (e.status !== 'confirmed') throw new Error('brain_confirmed_required')
      if (op.action === 'rank') {
        const { hardConstraint, alwaysOn, priority } = op
        if ((hardConstraint && !e.hardConstraint) || (alwaysOn && !e.alwaysOn) || priority > e.priority) {
          throw new Error('brain_preview_required')
        }
        patch = { hardConstraint, alwaysOn, priority }
      } else if (op.action === 'scope') {
        if (!applies(e.scope, op.scope)) throw new Error('brain_preview_required')
        patch = { scope: op.scope }
      } else if (op.action === 'verify') {
        if (!e.evidenceRefs.length || op.digests.length !== e.evidenceRefs.length) throw new Error('brain_invalid_change')
        patch = { evidenceRefs: e.evidenceRefs.map((ref, i) => ({ ...ref, digest: op.digests[i]! })) }
      } else if (op.action === 'edit') patch = { body: op.body, ...(op.title ? { title: op.title } : {}) }
      else if (op.action === 'retitle') patch = { title: op.title }
      else patch = { status: 'revoked' }
    }
    claimSubmission(this.root, person)
    this.revise(new Map([[e, patch]]))
  }

  private review(person: Submission, op: HighImpact) {
    checkPerson(person, this.projectId, this.clock(), this.db.data.recoveredAt)
    this.writable(op.action === 'recover' || (op.action === 'purge' && this.db.data.isolated))
    if (op.action === 'recover') return this.db.data.entries.filter(e => e.status !== 'superseded')
    if (op.action === 'approveOwn') {
      // Model proposals and seed batches keep their own review paths.
      const own = this.db.data.entries.filter(e => e.status === 'pending' && !e.batchId && e.sourceType === 'person' && op.ids.includes(e.id))
      if (own.length !== op.ids.length || new Set(op.ids).size !== op.ids.length) throw new Error('brain_invalid_selection')
      for (const e of own) checkPerson(person, this.projectId, this.clock(), e.revisedAt)
      return own
    }
    if (op.action === 'batch') {
      const batch = this.db.data.entries.filter(e => e.status === 'pending' && e.batchId === op.batchId)
      if (!batch.length || op.selected.some(id => !batch.some(e => e.id === id)) ||
          new Set(op.selected).size !== op.selected.length) throw new Error('brain_invalid_selection')
      for (const e of batch) checkPerson(person, this.projectId, this.clock(), e.revisedAt)
      return batch
    }
    const e = this.target(person, op)
    if (op.action !== 'purge' && e.status !== 'confirmed') throw new Error('brain_confirmed_required')
    return [e]
  }

  preview(person: Submission, input: HighImpact) {
    const parsed = highImpact.safeParse(input)
    if (!parsed.success) throw new Error('brain_invalid_preview')
    const op = parsed.data
    assertClean(op, this.options.secrets())
    const entries = this.review(person, op)
    const targets = entries.map(e => e.id + '@' + e.revision).sort()
    claimSubmission(this.root, person)
    const code = this.previews.issue(person, this.clock(), { op, targets })
    const before = op.action === 'purge' ? entries.map(({ id, revision, scope }) => ({ id, revision, scope })) : entries
    return structuredClone({ code, before, operation: op })
  }

  confirm(person: Submission, code: string) {
    return this.confirmOperation(person, code).action
  }

  confirmOperation(person: Submission, code: string) {
    const { op, targets } = this.previews.consume(person, this.clock(), code)
    const entries = this.review(person, op)
    if (!isDeepStrictEqual(targets, entries.map(e => e.id + '@' + e.revision).sort())) throw new Error('brain_stale')
    claimSubmission(this.root, person)
    switch (op.action) {
      case 'rank': {
        const { hardConstraint, alwaysOn, priority } = op
        this.revise(new Map([[entries[0]!, { hardConstraint, alwaysOn, priority }]]))
        break
      }
      case 'recover':
        this.commit(this.db.data.entries)
        break
      case 'approveOwn':
        this.revise(new Map(entries.map(e => [e, { status: 'confirmed' as const }])))
        break
      case 'batch':
        this.revise(new Map(entries.map(e => [e, { status: op.selected.includes(e.id) ? 'confirmed' : 'rejected' }])))
        break
      case 'expand':
        this.revise(new Map([[entries[0]!, { scope: op.scope }]]))
        break
      case 'purge':
        // Other sessions keep independent reviews. Targets are rechecked on every confirmation.
        this.journal.begin(op.id)
        this.journal.finish(this.db)
        break
    }
    return op
  }
}
