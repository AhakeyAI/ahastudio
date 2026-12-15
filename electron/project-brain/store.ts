import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import { z } from 'zod'
import { checkPerson, claimSubmission, Previews, type BrainOptions, type PreviewSlots, type Submission } from './authority.js'
import { addedRefs, applies, assertClean, BRAIN_FILE_LIMIT, change, changePatch, changeProposal, changeState, conflict, decode, draft, encode,
  highImpact, linkHighImpact, MAX_ENTRY_REFS, MAX_SETTLED_CHANGES, migrations, narrows, ordinary, patchFits, platformName, PROPOSAL_PAUSE_BYTES,
  isMaintenance, proposalVersion, type SchemaVersion, storedPatch, USER_LAYER_ID, visibleIn,
  type Candidate, type Change, type ChangePatch, type ChangeProposal, type ChangeState, type Entry, type HighImpact, type Scope,
  type State } from './model.js'
import { PurgeJournal } from './purge.js'
import { BrainSnapshot, storedVersion } from './snapshot.js'

/** What a model asks to change in one confirmed entry; the host fills in identity and time. */
export interface ChangeInput {
  action: ChangeProposal['action']
  target: { id: string; revision: number }
  patch: ChangePatch
  reason: string
  basis: ChangeProposal['basis']
}
export interface ChangeView { proposal: ChangeProposal; view?: ChangeState }

/** Whether a proposal needs the maintenance switch: anything beyond rewording one entry. */
export { isMaintenance }
/** The audit reason of a candidate the person linked into an entry; never fed back to models as a rejection. */
export const LINKED_REASON = '已由本人关联到条目 '

const normalized = (text: string | undefined) => text === undefined ? null : text.normalize('NFKC').replace(/\s+/g, ' ').trim()
const scopeKey = (scope: Scope) => Object.entries(scope).filter(([, v]) => v !== undefined)
  .map(([k, v]) => [k, k === 'platform' ? platformName(v!) ?? v : v]).sort()
/**
 * Retries and repeats of the same change to the same entry share one fingerprint, whatever the base
 * revision. Added evidence counts by what it points at (the host fills in the commit); a revocation by
 * its replacement, not its wording.
 */
export function changeFingerprint(action: string, id: string, patch: ChangePatch) {
  const parts: unknown[] = [action, id]
  if (action === 'update') {
    parts.push(normalized(patch.title), normalized(patch.body))
    if (patch.addEvidence?.length) {
      parts.push([...new Set(patch.addEvidence.map(ref => JSON.stringify([ref.path, ref.symbol ?? null, ref.task ?? null])))].sort())
    }
  } else if (action === 'rescope') parts.push(scopeKey(patch.scope ?? {}))
  // Proposals filed before replacement revisions were recorded keep their original fingerprint.
  else parts.push(patch.replacementRevision === undefined ? patch.replacementId ?? null : [patch.replacementId, patch.replacementRevision])
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}
/** What accepting a proposal writes, and whether the person must see a preview first. */
interface Plan { patch: Partial<Entry>; preview: boolean; digest: string }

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
  private readonly previews: Previews<{ op: HighImpact; targets: string[]; plan?: string }>
  private retired = false
  private schema: SchemaVersion

  constructor(private readonly root: string, private readonly projectId: string, private readonly options: BrainOptions,
    private readonly bindingCurrent: () => boolean = () => true, slots?: PreviewSlots) {
    this.previews = new Previews(slots)
    z.uuid().parse(projectId)
    this.clock = options.clock ?? Date.now
    const dir = join(root, projectId)
    this.journal = new PurgeJournal(dir)
    // Open a store at the schema it already holds and never write it back older, even with a switch
    // off. A store moves up only with the first proposal that needs it (see `upgrade`). A version this
    // build does not know opens at 3 and stays read-only.
    const stored = projectId === USER_LAYER_ID ? 1 : storedVersion(this.file) ?? 1
    this.schema = stored >= 3 ? 3 : stored === 2 ? 2 : 1
    this.db = this.snapshot(this.schema)
    // A missing or damaged primary can hide a usable v2 or v3 backup. Reopen only schemas we know;
    // a genuinely future version must keep the whole store read-only.
    for (let newer = this.db.newerVersion; projectId !== USER_LAYER_ID && (newer === 2 || newer === 3) && newer > this.schema;
      newer = this.db.newerVersion) {
      this.schema = newer
      this.db = this.snapshot(this.schema)
    }
    if (!this.db.readOnly && this.journal.pending) {
      try { this.retryPurge() }
      catch { /* Keep the journal as a read/write fence until a successful retry. */ }
    }
  }

  private get file() { return join(this.root, this.projectId, 'brain.json') }

  private snapshot(version: SchemaVersion) {
    return new BrainSnapshot<State>(this.file,
      { version, projectId: this.projectId, revision: 0, entries: [], proposals: [], isolated: false },
      (raw, backup) => decode(raw, this.projectId, backup),
      { version, ...(version > 1 ? { migrations } : {}), encode })
  }

  /** Schema this store writes: 1 has no proposals, 2 holds wording updates, 3 also holds maintenance. */
  get version() { return this.schema }

  // Migrating on open would turn every store the panel or a query merely looks at into one that older
  // builds can no longer write, so a store moves up only with the first proposal that needs it.
  private upgrade(to: SchemaVersion) {
    const db = this.snapshot(to)
    if (db.locked || db.data.revision !== this.db.data.revision) throw new Error('brain_unavailable')
    this.db = db
    this.schema = to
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
    const parsed = storedPatch.safeParse(input.patch)
    if (!parsed.success || !patchFits(input.action, parsed.data)) throw new Error('brain_candidate_invalid')
    let patch = parsed.data
    const maintenance = isMaintenance({ action: input.action, patch })
    if (maintenance && (!this.options.maintenance || this.projectId === USER_LAYER_ID)) throw new Error('brain_maintenance_off')
    const needed = proposalVersion({ action: input.action, patch })
    const upgrading = this.schema < needed
    if (upgrading && (!(this.options.changes || this.options.maintenance) || this.projectId === USER_LAYER_ID)) {
      throw new Error('brain_changes_unsupported')
    }
    const now = this.clock()
    const { entries, proposals } = this.db.data
    const target = entries.find(e => e.id === input.target.id && e.status !== 'superseded')
    if (!target || !ordinary(target, now)) throw new Error('brain_missing')
    if (patch.addEvidence) {
      // References the entry already carries are no change: keep only the new ones.
      const { addEvidence: _all, ...wording } = patch
      const added = addedRefs(patch, target)
      patch = added.length ? { ...wording, addEvidence: added } : wording
      if (!Object.keys(patch).length) throw new Error('brain_no_change')
    }
    if (target.revision !== input.target.revision) {
      // A newer revision that left the changed fields and scope alone still matches what the proposer read.
      const base = entries.find(e => e.id === target.id && e.revision === input.target.revision)
      if (!base || conflict(input.action, patch, base, target)) throw new Error('brain_stale')
    }
    if (input.action === 'update') {
      if (target.evidenceRefs.length + (patch.addEvidence?.length ?? 0) > MAX_ENTRY_REFS) throw new Error('brain_too_many_refs')
      if (!patch.addEvidence && (patch.title ?? target.title) === target.title && (patch.body ?? target.body) === target.body) {
        throw new Error('brain_no_change')
      }
    } else if (input.action === 'rescope') {
      if (isDeepStrictEqual(scopeKey(patch.scope!), scopeKey(target.scope))) throw new Error('brain_no_change')
    } else if (patch.replacementId) {
      const replacement = entries.find(e => e.id === patch.replacementId && e.status !== 'superseded')
      if (!replacement || replacement.id === target.id || replacement.status !== 'confirmed' || !visibleIn(replacement, replacement.scope, now)) {
        throw new Error('brain_replacement_invalid')
      }
      if (patch.replacementRevision !== undefined && patch.replacementRevision !== replacement.revision) throw new Error('brain_replacement_stale')
      patch = { ...patch, replacementRevision: replacement.revision }
    }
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
      const bytes = Buffer.byteLength(JSON.stringify({ ...this.db.data, version: needed, proposals: [...this.db.data.proposals, result.data] }))
      if (bytes > PROPOSAL_PAUSE_BYTES) throw new Error('brain_changes_paused')
      this.upgrade(needed)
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
    const plan = this.plan(p, target, input)
    // Added evidence, a revocation and a widening scope are confirmed with a preview code instead.
    if (plan.preview) throw new Error('brain_preview_required')
    claimSubmission(this.root, person)
    return { targetId: target.id, revision: this.apply(p, target, plan) }
  }

  // Everything accepting `p` would write to `target`. `wording` is the person's own title/body of an update.
  private plan(p: ChangeProposal, target: Entry, wording: { title?: string; body?: string }): Plan {
    if (isMaintenance(p) && !this.options.maintenance) throw new Error('brain_maintenance_off')
    const patch = p.patch!
    let next: Partial<Entry>
    let preview: boolean
    let replacementRef: string | null | undefined
    if (p.action === 'update') {
      const words = changePatch.safeParse({ title: wording.title ?? patch.title ?? target.title, body: wording.body ?? patch.body ?? target.body })
      const added = addedRefs(patch, target)
      if (!words.success || target.evidenceRefs.length + added.length > MAX_ENTRY_REFS ||
          (words.data.title === target.title && words.data.body === target.body && !added.length)) throw new Error('brain_invalid_change')
      next = { title: words.data.title!, body: words.data.body!, ...(added.length ? { evidenceRefs: [...target.evidenceRefs, ...added] } : {}) }
      preview = added.length > 0
    } else {
      if (wording.title !== undefined || wording.body !== undefined) throw new Error('brain_invalid_change')
      if (p.action === 'rescope') {
        next = { scope: patch.scope! }
        preview = !narrows(target.scope, patch.scope!)
      } else {
        const why = (patch.replacementId ? '由 ' + patch.replacementId.slice(0, 8) + ' 替代 · ' : '') + p.reason!
        next = { status: 'revoked', reason: why.slice(0, 200).trim() }
        preview = true
        if (patch.replacementId) {
          const replacement = this.db.data.entries.find(e => e.id === patch.replacementId && e.status !== 'superseded')
          replacementRef = replacement ? replacement.id + '@' + replacement.revision : null
        }
      }
    }
    // The replacement a revocation names is part of what the person confirms: a newer revision of it voids the code.
    const digest = createHash('sha256').update(JSON.stringify([p.proposalId, target.id, target.revision, next,
      ...(replacementRef !== undefined ? [replacementRef] : [])])).digest('hex')
    return { patch: next, preview, digest }
  }

  private apply(p: ChangeProposal, target: Entry, plan: Plan) {
    const revision = target.revision + 1
    this.revise(new Map([[target, plan.patch]]), (confirmationRef, at) =>
      this.db.data.proposals.map(row => row.proposalId === p.proposalId ? close(row, 'applied', at, { confirmationRef, revision }) : row))
    return revision
  }

  // A pending proposal ready to apply at the revision the person saw.
  private readyChange(person: Submission, op: { proposalId: string; id: string; revision: number }) {
    const { entries, proposals, recoveredAt } = this.db.data
    const p = proposals.find(row => row.proposalId === op.proposalId)
    if (!p || p.targets[0]!.id !== op.id) throw new Error('brain_missing')
    if (p.status === 'stale') throw new Error('brain_change_stale')
    if (p.status !== 'pending') throw new Error('brain_change_decided')
    const now = this.clock()
    const view = changeState(p, entries, now)
    if (view.state !== 'ready') throw new Error('brain_change_stale')
    if (view.target.revision !== op.revision) throw new Error('brain_stale')
    checkPerson(person, this.projectId, now, Math.max(p.createdAt, view.target.revisedAt, recoveredAt ?? 0))
    return { p, target: view.target }
  }

  /**
   * The person adopts a pending candidate as the next revision of a confirmed entry whose evidence needs
   * review. The caller has verified the candidate's evidence against the live checkout. One snapshot
   * holds the entry's new revision and the candidate's settled one; models never reach this.
   */
  linkCandidate(person: Submission, link: { id: string; revision: number; candidateId: string; candidateRevision: number }) {
    this.writable()
    const { target, candidate } = this.linkPair(person, link)
    // A wider reach or an inherited ranking is confirmed with a preview code instead.
    if (linkHighImpact(target, candidate).required) throw new Error('brain_preview_required')
    claimSubmission(this.root, person)
    this.link(target, candidate)
    return target.revision + 1
  }

  // The confirmed target and pending candidate a link names, at the revisions the person saw.
  private linkPair(person: Submission, link: { id: string; revision: number; candidateId: string; candidateRevision: number }) {
    if (!this.options.maintenance) throw new Error('brain_maintenance_off')
    if (link.id === link.candidateId) throw new Error('brain_link_invalid')
    const target = this.target(person, { id: link.id, revision: link.revision })
    if (target.status !== 'confirmed') throw new Error('brain_confirmed_required')
    const candidate = this.target(person, { id: link.candidateId, revision: link.candidateRevision })
    if (candidate.status !== 'pending' || candidate.batchId) throw new Error('brain_pending_required')
    if (!candidate.evidenceRefs.length) throw new Error('brain_link_invalid')
    return { target, candidate }
  }

  private link(target: Entry, candidate: Entry) {
    this.revise(new Map<Entry, Partial<Entry>>([
      [target, { title: candidate.title, body: candidate.body, evidenceRefs: candidate.evidenceRefs }],
      [candidate, { status: 'rejected', reason: LINKED_REASON + target.id.slice(0, 8) + ' · 内容已并入其新修订' }],
    ]))
  }

  /** A revoked entry's last wording comes back as the person's own pending candidate; its history stays as it is. */
  restore(person: Submission, ref: { id: string; revision: number }) {
    this.writable()
    if (!this.options.maintenance) throw new Error('brain_maintenance_off')
    const e = this.target(person, ref)
    if (e.status !== 'revoked') throw new Error('brain_revoked_required')
    claimSubmission(this.root, person)
    const live = e.expiresAt !== undefined && e.expiresAt > this.clock()
    return this.insert([{ kind: e.kind, title: e.title, body: e.body, scope: e.scope, tags: e.tags, evidenceRefs: e.evidenceRefs,
      ...(live ? { expiresAt: e.expiresAt } : {}), sourceType: 'person', sourceId: 'restore ' + e.id.slice(0, 8) }], 'person', undefined, true)[0]!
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
    if (op.action === 'change') return [this.readyChange(person, op).target]
    if (op.action === 'link') {
      const { target, candidate } = this.linkPair(person, op)
      return [target, candidate]
    }
    const e = this.target(person, op)
    if (op.action !== 'purge' && e.status !== 'confirmed') throw new Error('brain_confirmed_required')
    return [e]
  }

  // The plan a change preview binds: proposal, target revision and the final wording, scope and evidence.
  private changePlan(person: Submission, op: HighImpact) {
    if (op.action !== 'change') return undefined
    const { p, target } = this.readyChange(person, op)
    return { p, target, plan: this.plan(p, target, op) }
  }

  preview(person: Submission, input: HighImpact) {
    const parsed = highImpact.safeParse(input)
    if (!parsed.success) throw new Error('brain_invalid_preview')
    const op = parsed.data
    assertClean(op, this.options.secrets())
    const entries = this.review(person, op)
    const targets = entries.map(e => e.id + '@' + e.revision).sort()
    const planned = this.changePlan(person, op)
    claimSubmission(this.root, person)
    const code = this.previews.issue(person, this.clock(), { op, targets, ...(planned ? { plan: planned.plan.digest } : {}) })
    const before = op.action === 'purge' ? entries.map(({ id, revision, scope }) => ({ id, revision, scope })) : entries
    return structuredClone({ code, before, operation: op })
  }

  confirm(person: Submission, code: string) {
    return this.confirmOperation(person, code).action
  }

  /** Discards this session's pending preview, for one whose checks before confirmation failed. */
  dropPreview(person: Submission, code: string) {
    this.previews.drop(person, code)
  }

  /** The operation a preview code would confirm, without using it up. Lets callers recheck evidence first. */
  previewed(person: Submission, code: string) {
    return structuredClone(this.previews.peek(person, this.clock(), code).op)
  }

  confirmOperation(person: Submission, code: string) {
    const { op, targets, plan } = this.previews.consume(person, this.clock(), code)
    const entries = this.review(person, op)
    if (!isDeepStrictEqual(targets, entries.map(e => e.id + '@' + e.revision).sort())) throw new Error('brain_stale')
    const planned = this.changePlan(person, op)
    if (planned && planned.plan.digest !== plan) throw new Error('brain_stale')
    claimSubmission(this.root, person)
    switch (op.action) {
      case 'change':
        this.apply(planned!.p, planned!.target, planned!.plan)
        break
      case 'link':
        this.link(entries[0]!, entries[1]!)
        break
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
