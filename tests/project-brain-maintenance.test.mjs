import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BrainStore, LINKED_REASON } from '../dist-electron/project-brain/store.js'
import { changeState, decode, encode, migrations, USER_LAYER_ID } from '../dist-electron/project-brain/model.js'
import { BrainSnapshot } from '../dist-electron/project-brain/snapshot.js'
import { normalizeOrchestrationSettings } from '../dist-electron/orchestration/orchestration-settings.js'
import { BrainCommands } from '../dist-electron/project-brain/commands.js'
import { BrainProjects } from '../dist-electron/project-brain/projects.js'
import { brainProposeDefinition, createBrainMcp } from '../dist-electron/project-brain-mcp.js'
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js'
import { swarmControlMount } from '../dist-electron/swarm/swarm-http.js'
import { workstreamControlMount } from '../dist-electron/workstream/workstream-http.js'
import { git, makeRepo, startMcp, tmpDir } from './helpers/workstream-harness.mjs'

const projectId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const C = 'c'.repeat(40)
function fixture(t, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'aha-brain-maint-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let now = 100
  const options = { clock: () => now, secrets: () => ['runtime-credential'], changes: true, maintenance: true, ...extra }
  const person = () => ({ origin: 'person', role: 'direct', sessionId: 's', projectId, submittedAt: ++now })
  const open = (opts = options, id = projectId) => new BrainStore(root, id, opts)
  const file = join(root, projectId, 'brain.json')
  return { root, open, file, person, options, advance: ms => { now += ms } }
}
const draft = (title, extra = {}) => ({ title, body: 'Body of ' + title, kind: 'decision', sourceType: 'task', sourceId: title,
  scope: {}, tags: [], evidenceRefs: [], ...extra })
const proposer = { key: 'session:a', label: 'Codex' }
const ref = (path, symbol) => ({ commit: C, path, ...(symbol ? { symbol } : {}) })
const change = (action, id, revision, patch, extra = {}) => ({ action, target: { id, revision }, patch, reason: 'The repo changed', basis: 'code_fact', ...extra })
function confirmed(b, person, title, extra) {
  const id = b.propose(draft(title, extra), 'agent')
  b.change(person(), { action: 'approve', id, revision: 1 })
  return id
}
const disk = file => JSON.parse(readFileSync(file, 'utf8'))
const latest = (b, id) => b.history(id).at(-1)

test('C0: brainMaintenance defaults on and is stored only when explicitly off', () => {
  assert.deepEqual(normalizeOrchestrationSettings({ brainMaintenance: false }), { brainMaintenance: false })
  assert.deepEqual(normalizeOrchestrationSettings({ brainMaintenance: true }), {})
  assert.deepEqual(normalizeOrchestrationSettings({}), {})
  assert.deepEqual(normalizeOrchestrationSettings({ brainMaintenance: 'no' }), {})
})

test('C0: with maintenance off only plain updates are filed; the user layer never takes maintenance', t => {
  const { open, person, options } = fixture(t, { maintenance: false })
  const b = open()
  const id = confirmed(b, person, 'Package manager')
  for (const input of [change('revoke', id, 2, {}), change('rescope', id, 2, { scope: { branch: 'main' } }),
    change('update', id, 2, { addEvidence: [ref('a.ts')] })]) {
    assert.throws(() => b.proposeChange(input, proposer, 5), /brain_maintenance_off/)
  }
  assert.ok(b.proposeChange(change('update', id, 2, { body: 'Use npm' }), proposer, 5).id)
  const user = open({ ...options, maintenance: true }, USER_LAYER_ID)
  assert.throws(() => user.proposeChange(change('revoke', id, 2, {}), proposer, 5), /brain_maintenance_off/)
})

test('C0: maintenance alone upgrades a version 1 store at its first proposal, never on read', t => {
  const { open, file, person, options } = fixture(t, { changes: false })
  const legacy = open({ ...options, maintenance: false })
  const id = confirmed(legacy, person, 'Package manager')
  const b = open()
  assert.deepEqual([b.version, b.changes().length, b.reviewList().length], [1, 0, 1])
  assert.equal(disk(file).version, 1)
  // An invalid proposal does not migrate.
  assert.throws(() => b.proposeChange(change('rescope', id, 2, { scope: {} }), proposer, 5), /brain_no_change/)
  assert.equal(disk(file).version, 1)
  b.proposeChange(change('rescope', id, 2, { scope: { branch: 'main' } }), proposer, 5)
  assert.equal(disk(file).version, 3)
})

// ---- Schema 3: maintenance proposals never land in a file older builds read as their own ----

// Every file under the store folder with its bytes, to prove an open changed nothing.
function tree(dir) {
  const out = {}
  const walk = d => { for (const name of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, name.name)
    if (name.isDirectory()) walk(p)
    else out[p.slice(dir.length)] = readFileSync(p, 'utf8')
  } }
  walk(dir)
  return out
}
// The v2 schema of builds before maintenance: any proposal other than a wording update is invalid.
function preMaintenanceDecode(raw) {
  if (raw.version === 2 && raw.proposals.some(p => p.action !== 'update' || p.patch?.addEvidence)) throw new Error('brain_snapshot_invalid')
  return decode(raw, projectId, false)
}
const preMaintenanceOpen = file => new BrainSnapshot(file,
  { version: 2, projectId, revision: 0, entries: [], proposals: [], isolated: false },
  raw => preMaintenanceDecode(raw), { version: 2, migrations: { 1: migrations[1] } })

test('C0: a build that knows only schema 2 opens a maintenance store read-only and never republishes its backup', t => {
  const { open, file, person, root } = fixture(t)
  const b = open()
  const id = confirmed(b, person, 'Package manager')
  b.proposeChange(change('update', id, 2, { body: 'Use npm' }), proposer, 5)
  assert.equal(disk(file).version, 2)
  const v2 = readFileSync(file, 'utf8')
  b.proposeChange(change('revoke', id, 2, {}), proposer, 5)
  assert.equal(disk(file).version, 3)
  confirmed(b, person, 'Approved after the upgrade')
  writeFileSync(file + '.bak', v2)
  const dir = join(root, projectId)
  const before = tree(dir)
  const old = preMaintenanceOpen(file)
  assert.deepEqual([old.readOnly, old.newerVersion], [true, 3])
  assert.throws(() => old.write({ ...old.data, revision: old.data.revision + 1 }), /brain_read_only/)
  assert.deepEqual(tree(dir), before, 'no quarantine, no republished backup, no migration copy')
  assert.equal(readdirSync(dir).some(name => name.includes('.corrupt-')), false)
  // The same Stage C content labelled version 2 is what the old build would quarantine.
  const mislabelled = join(mkdtempSync(join(tmpdir(), 'aha-brain-mislabel-')), projectId)
  t.after(() => rmSync(join(mislabelled, '..'), { recursive: true, force: true }))
  mkdirSync(mislabelled)
  writeFileSync(join(mislabelled, 'brain.json'), JSON.stringify({ ...disk(file), version: 2 }))
  writeFileSync(join(mislabelled, 'brain.json.bak'), v2)
  const lost = preMaintenanceOpen(join(mislabelled, 'brain.json'))
  assert.equal(lost.readOnly, false)
  assert.ok(readdirSync(mislabelled).some(name => name.includes('.corrupt-')))
})

test('C0: stores move up one schema step only with a proposal that needs it, and never down', t => {
  const { open, file, person, options, root } = fixture(t)
  const dir = join(root, projectId)
  const legacy = open({ ...options, changes: false, maintenance: false })
  const id = confirmed(legacy, person, 'Package manager')
  // v1 -> v2 with a plain wording update.
  const b = open()
  b.proposeChange(change('update', id, 2, { body: 'Use npm' }), proposer, 5)
  assert.deepEqual([b.version, disk(file).version, existsSync(join(dir, 'brain.v1.json'))], [2, 2, true])
  assert.equal(open().version, 2, 'reads keep version 2')
  assert.equal(disk(file).version, 2)
  // v2 -> v3 with the first maintenance proposal, keeping the v2 original.
  const v2 = readFileSync(file, 'utf8')
  b.proposeChange(change('update', id, 2, { addEvidence: [ref('a.ts')] }), proposer, 5)
  assert.deepEqual([b.version, disk(file).version], [3, 3])
  assert.equal(readFileSync(join(dir, 'brain.v2.json'), 'utf8'), v2)
  // Once at v3 a store stays there with maintenance (or both switches) off.
  for (const opts of [{ ...options, maintenance: false }, { ...options, changes: false, maintenance: false }]) {
    const off = open(opts)
    assert.deepEqual([off.version, off.changes().length], [3, 2])
    confirmed(off, person, 'Written with maintenance off ' + opts.changes)
    assert.equal(disk(file).version, 3)
  }
  open({ ...options, maintenance: false }).proposeChange(change('update', id, 2, { title: 'Package tool' }), proposer, 5)
  assert.equal(disk(file).version, 3)
  // A version 2 file can never be written holding a maintenance proposal.
  const state = disk(file)
  assert.throws(() => encode({ ...state, version: 2 }), /brain_maintenance_unsupported/)
  assert.throws(() => decode({ ...state, version: 2 }, projectId, false))
  assert.equal(decode(state, projectId, false).proposals.length, 3)
  assert.equal(migrations[2](JSON.parse(v2)).version, 3)
})

test('C0: a v2 store goes straight to v3, a v1 store too, and the person layer stays at v1', t => {
  const { open, file, person, options, root } = fixture(t)
  const b = open({ ...options, changes: false })
  const id = confirmed(b, person, 'Package manager')
  assert.equal(disk(file).version, 1)
  b.proposeChange(change('revoke', id, 2, {}), proposer, 5)
  assert.deepEqual([b.version, disk(file).version], [3, 3])
  assert.ok(existsSync(join(root, projectId, 'brain.v1.json')))
  const user = open(options, USER_LAYER_ID)
  user.propose(draft('Answer in Chinese'), 'agent')
  assert.equal(disk(join(root, USER_LAYER_ID, 'brain.json')).version, 1)
})

test('C0: a damaged primary recovers a v3 backup; a future version keeps the store read-only', t => {
  for (const mode of ['missing', 'corrupt']) {
    const { open, file, person } = fixture(t)
    const b = open()
    const id = confirmed(b, person, 'Package manager')
    b.proposeChange(change('rescope', id, 2, { scope: { branch: 'main' } }), proposer, 5)
    b.proposeChange(change('update', id, 2, { addEvidence: [ref('a.ts')] }), proposer, 5)
    writeFileSync(file + '.bak', readFileSync(file, 'utf8'))
    if (mode === 'missing') rmSync(file)
    else writeFileSync(file, 'not json')
    const recovered = open()
    assert.deepEqual([recovered.version, recovered.status, recovered.changes().length, recovered.history(id).length], [3, 'isolated', 2, 2], mode)
    assert.equal(disk(file).version, 3, mode)
  }
  for (const mode of ['primary', 'backup']) {
    const { open, file, person } = fixture(t)
    confirmed(open(), person, 'Package manager')
    const future = JSON.stringify({ ...disk(file), version: 4, proposals: [] })
    if (mode === 'primary') writeFileSync(file, future)
    else { writeFileSync(file, 'not json'); writeFileSync(file + '.bak', future) }
    const before = [readFileSync(file, 'utf8'), existsSync(file + '.bak') ? readFileSync(file + '.bak', 'utf8') : null]
    const b = open()
    assert.equal(b.status, 'read_only', mode)
    assert.throws(() => b.propose(draft('x'), 'agent'), /brain_unavailable/, mode)
    assert.deepEqual([readFileSync(file, 'utf8'), existsSync(file + '.bak') ? readFileSync(file + '.bak', 'utf8') : null], before, mode)
  }
})

test('C2: addEvidence drops refs already present, refuses digests and limits, and applies only after a preview', t => {
  const { open, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person, 'Package manager', { evidenceRefs: [ref('package.json')] })
  assert.throws(() => b.proposeChange(change('update', id, 2, { addEvidence: [{ ...ref('a.ts'), digest: '0'.repeat(64) }] }), proposer, 5), /brain_candidate_invalid/)
  assert.throws(() => b.proposeChange(change('update', id, 2, { addEvidence: [1, 2, 3, 4, 5, 6].map(n => ref(n + '.ts')) }), proposer, 5), /brain_candidate_invalid/)
  assert.throws(() => b.proposeChange(change('update', id, 2, { addEvidence: [ref('package.json')] }), proposer, 5), /brain_no_change/)
  const { id: pid } = b.proposeChange(change('update', id, 2, { addEvidence: [ref('a.ts', 'auto'), ref('a.ts', 'auto'), ref('package.json')] }), proposer, 5)
  assert.deepEqual(b.changes()[0].proposal.patch.addEvidence, [ref('a.ts', 'auto')])
  assert.deepEqual(b.proposeChange(change('update', id, 2, { addEvidence: [ref('a.ts', 'auto')] }), proposer, 5), { id: pid, existing: 'pending' })
  assert.throws(() => b.decideChange(person(), { proposalId: pid, revision: 2, accept: true }), /brain_preview_required/)
  assert.equal(latest(b, id).revision, 2)
  const preview = b.preview(person(), { action: 'change', proposalId: pid, id, revision: 2 })
  assert.match(preview.code, /^[A-Z0-9]{6}$/i)
  b.confirmOperation(person(), preview.code)
  assert.deepEqual([latest(b, id).revision, latest(b, id).evidenceRefs.map(r => r.path)], [3, ['package.json', 'a.ts']])
  assert.equal(b.changes()[0].proposal.status, 'applied')
  // The entry limit counts what it already carries.
  const full = confirmed(b, person, 'Full', { evidenceRefs: Array.from({ length: 18 }, (_, n) => ref('f' + n + '.ts')) })
  assert.throws(() => b.proposeChange(change('update', full, 2, { addEvidence: [ref('x.ts'), ref('y.ts'), ref('z.ts')] }), proposer, 5), /brain_too_many_refs/)
})

test('C2: a preview code binds one change: another change, staleness, expiry and the person\'s wording', t => {
  const { open, person, advance } = fixture(t)
  const b = open()
  const id = confirmed(b, person, 'Package manager')
  const evidence = b.proposeChange(change('update', id, 2, { addEvidence: [ref('a.ts')] }), proposer, 5).id
  const wording = b.proposeChange(change('update', id, 2, { body: 'Use npm' }), proposer, 5).id
  // A newer code in the same session replaces the old one.
  const first = b.preview(person(), { action: 'change', proposalId: evidence, id, revision: 2 })
  b.preview(person(), { action: 'change', proposalId: evidence, id, revision: 2, body: 'Use pnpm, see a.ts' })
  assert.throws(() => b.confirmOperation(person(), first.code), /brain_preview_invalid/)
  const late = b.preview(person(), { action: 'change', proposalId: evidence, id, revision: 2 })
  advance(120_000)
  assert.throws(() => b.confirmOperation(person(), late.code), /brain_preview_invalid/)
  // Settling another change on the same target makes the code stale.
  const stale = b.preview(person(), { action: 'change', proposalId: evidence, id, revision: 2 })
  b.decideChange(person(), { proposalId: wording, revision: 2, accept: true })
  assert.throws(() => b.confirmOperation(person(), stale.code), /brain_stale|brain_change_stale/)
  assert.equal(latest(b, id).evidenceRefs.length, 0)
  // The person's own wording is part of what the code confirms.
  const edited = b.preview(person(), { action: 'change', proposalId: evidence, id, revision: 3, body: 'Use npm, see a.ts' })
  b.confirmOperation(person(), edited.code)
  assert.deepEqual([latest(b, id).body, latest(b, id).evidenceRefs.length, latest(b, id).revision], ['Use npm, see a.ts', 1, 4])
  // A model's own submission can never confirm.
  const other = b.proposeChange(change('rescope', id, 4, { scope: { branch: 'dev' } }), proposer, 5).id
  assert.throws(() => b.preview({ origin: 'model', role: 'direct', sessionId: 's', projectId, submittedAt: 1 }, { action: 'change', proposalId: other, id, revision: 4 }), /brain_person_required|brain_invalid/)
})

test('C3: revoke checks its replacement, needs a preview and is undone only by a fresh candidate', t => {
  const { open, person, options } = fixture(t)
  const b = open()
  const id = confirmed(b, person, 'Use pnpm')
  const next = confirmed(b, person, 'Use npm')
  for (const replacementId of [id, '11111111-1111-4111-8111-111111111111']) {
    assert.throws(() => b.proposeChange(change('revoke', id, 2, { replacementId }), proposer, 5), /brain_replacement_invalid/)
  }
  const pid = b.proposeChange(change('revoke', id, 2, { replacementId: next }, { reason: 'The repo moved to npm' }), proposer, 5).id
  assert.throws(() => b.decideChange(person(), { proposalId: pid, revision: 2, accept: true, body: 'x' }), /brain_invalid_change|brain_preview_required/)
  assert.throws(() => b.decideChange(person(), { proposalId: pid, revision: 2, accept: true }), /brain_preview_required/)
  assert.equal(latest(b, id).status, 'confirmed')
  const { code } = b.preview(person(), { action: 'change', proposalId: pid, id, revision: 2 })
  b.confirmOperation(person(), code)
  const revoked = latest(b, id)
  assert.deepEqual([revoked.status, revoked.revision], ['revoked', 3])
  assert.equal(revoked.reason, '由 ' + next.slice(0, 8) + ' 替代 · The repo moved to npm')
  assert.equal(b.eligible({}).some(e => e.id === id), false)
  // Restoring files the last wording as the person's own pending candidate and keeps history.
  assert.throws(() => b.restore(person(), { id: next, revision: 2 }), /brain_revoked_required/)
  const restored = b.restore(person(), { id, revision: 3 })
  const candidate = latest(b, restored)
  assert.deepEqual([candidate.status, candidate.title, candidate.sourceType, candidate.sourceId], ['pending', 'Use pnpm', 'person', 'restore ' + id.slice(0, 8)])
  assert.equal(b.history(id).length, 3)
  assert.equal(b.eligible({}).some(e => e.id === restored), false)
  assert.throws(() => open({ ...options, maintenance: false }).restore(person(), { id, revision: 3 }), /brain_maintenance_off/)
})

test('C4: narrowing a scope applies directly; widening or crossing it needs a preview', t => {
  const { open, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person, 'Package manager')
  assert.throws(() => b.proposeChange(change('rescope', id, 2, { scope: {} }), proposer, 5), /brain_no_change/)
  const narrow = b.proposeChange(change('rescope', id, 2, { scope: { branch: 'main' } }), proposer, 5).id
  b.decideChange(person(), { proposalId: narrow, revision: 2, accept: true })
  assert.deepEqual(latest(b, id).scope, { branch: 'main' })
  for (const scope of [{}, { branch: 'dev' }]) {
    const pid = b.proposeChange(change('rescope', id, 3, { scope }), proposer, 5).id
    assert.throws(() => b.decideChange(person(), { proposalId: pid, revision: 3, accept: true }), /brain_preview_required/)
    b.decideChange(person(), { proposalId: pid, revision: 3, accept: false, reason: 'keep main' })
  }
  assert.deepEqual(latest(b, id).scope, { branch: 'main' })
})

test('C5: linking a candidate revises the entry and settles the candidate in one snapshot', t => {
  const { open, person, options } = fixture(t)
  const b = open()
  const id = confirmed(b, person, 'Export folder', { evidenceRefs: [ref('old.ts', 'oldName')], scope: { branch: 'main' }, tags: ['export'] })
  const candidate = b.propose(draft('Export folder by task', { evidenceRefs: [ref('new.ts', 'newName')], kind: 'experience', tags: ['other'] }), 'agent')
  const bare = b.propose(draft('No evidence'), 'agent')
  assert.throws(() => b.linkCandidate(person(), { id, revision: 2, candidateId: bare, candidateRevision: 1 }), /brain_link_invalid/)
  assert.throws(() => b.linkCandidate(person(), { id, revision: 2, candidateId: id, candidateRevision: 2 }), /brain_link_invalid/)
  assert.throws(() => b.linkCandidate(person(), { id: candidate, revision: 1, candidateId: bare, candidateRevision: 1 }), /brain_confirmed_required/)
  assert.throws(() => open({ ...options, maintenance: false }).linkCandidate(person(), { id, revision: 2, candidateId: candidate, candidateRevision: 1 }), /brain_maintenance_off/)
  const before = b.revision
  assert.equal(b.linkCandidate(person(), { id, revision: 2, candidateId: candidate, candidateRevision: 1 }), 3)
  assert.equal(b.revision, before + 1)
  const entry = latest(b, id)
  assert.deepEqual([entry.status, entry.title, entry.evidenceRefs.map(r => r.path)], ['confirmed', 'Export folder by task', ['new.ts']])
  // Only the wording and evidence come from the candidate; the entry keeps its kind, scope, tags, rank and history.
  assert.deepEqual([entry.kind, entry.scope, entry.tags, entry.hardConstraint, entry.priority, b.history(id).length],
    ['decision', { branch: 'main' }, ['export'], false, 0, 3])
  const settled = latest(b, candidate)
  assert.equal(settled.status, 'rejected')
  assert.ok(settled.reason.startsWith(LINKED_REASON + id.slice(0, 8)))
  assert.throws(() => b.linkCandidate(person(), { id, revision: 2, candidateId: candidate, candidateRevision: 2 }), /brain_stale/)
})

test('C5: a link that widens the reach or inherits a ranking applies only after a preview code bound to both entries', t => {
  const { open, person } = fixture(t)
  const b = open()
  const wide = confirmed(b, person, 'Export folder', { evidenceRefs: [ref('old.ts', 'oldName')] })
  const narrow = b.propose(draft('Main only', { evidenceRefs: [ref('new.ts', 'newName')], scope: { branch: 'main' } }), 'agent')
  // The entry keeps its project-wide scope, so wording proposed for main alone would reach every branch.
  assert.throws(() => b.linkCandidate(person(), { id: wide, revision: 2, candidateId: narrow, candidateRevision: 1 }), /brain_preview_required/)
  assert.deepEqual([latest(b, wide).revision, latest(b, narrow).status], [2, 'pending'])
  const { code, before } = b.preview(person(), { action: 'link', id: wide, revision: 2, candidateId: narrow, candidateRevision: 1 })
  assert.deepEqual(before.map(e => e.id).sort(), [wide, narrow].sort())
  assert.equal(latest(b, wide).revision, 2)
  b.confirmOperation(person(), code)
  assert.deepEqual([latest(b, wide).revision, latest(b, wide).title, latest(b, wide).scope], [3, 'Main only', {}])
  assert.equal(latest(b, narrow).status, 'rejected')
  assert.throws(() => b.confirmOperation(person(), code), /brain_preview_invalid/)

  // Same scope, but the entry is a hard constraint: the candidate would inherit it.
  const ranked = confirmed(b, person, 'Ranked rule', { evidenceRefs: [ref('old.ts', 'rule')], scope: { branch: 'main' } })
  const rank = b.preview(person(), { action: 'rank', id: ranked, revision: 2, hardConstraint: true, alwaysOn: false, priority: 0 })
  b.confirmOperation(person(), rank.code)
  const next = b.propose(draft('Ranked rule, new wording', { evidenceRefs: [ref('new.ts', 'rule')], scope: { branch: 'main' } }), 'agent')
  assert.throws(() => b.linkCandidate(person(), { id: ranked, revision: 3, candidateId: next, candidateRevision: 1 }), /brain_preview_required/)
  assert.throws(() => b.preview(person(), { action: 'link', id: ranked, revision: 3, candidateId: next, candidateRevision: 2 }), /brain_stale/)
  // Dropping a code that failed its checks never drops a newer one issued meanwhile.
  const first = b.preview(person(), { action: 'link', id: ranked, revision: 3, candidateId: next, candidateRevision: 1 })
  const second = b.preview(person(), { action: 'link', id: ranked, revision: 3, candidateId: next, candidateRevision: 1 })
  b.dropPreview(person(), first.code)
  // The candidate changes after the preview: the code no longer applies.
  b.change(person(), { action: 'reject', id: next, revision: 1 })
  assert.throws(() => b.confirmOperation(person(), second.code), /brain_stale/)
  assert.deepEqual([latest(b, ranked).revision, latest(b, ranked).title], [3, 'Ranked rule'])
  const last = b.propose(draft('Ranked rule, final wording', { evidenceRefs: [ref('new.ts', 'final')], scope: { branch: 'main' } }), 'agent')
  const a = b.preview(person(), { action: 'link', id: ranked, revision: 3, candidateId: last, candidateRevision: 1 })
  const c = b.preview(person(), { action: 'link', id: ranked, revision: 3, candidateId: last, candidateRevision: 1 })
  b.dropPreview(person(), a.code)
  b.confirmOperation(person(), c.code)
  assert.deepEqual([latest(b, ranked).revision, latest(b, ranked).title, latest(b, ranked).hardConstraint], [4, 'Ranked rule, final wording', true])
})

test('C3: a revocation records the replacement revision it read and goes stale when the replacement moves', t => {
  const { open, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person, 'Use pnpm')
  const next = confirmed(b, person, 'Use npm')
  const pending = b.propose(draft('Use yarn'), 'agent')
  assert.throws(() => b.proposeChange(change('revoke', id, 2, { replacementId: pending }), proposer, 5), /brain_replacement_invalid/)
  assert.throws(() => b.proposeChange(change('revoke', id, 2, { replacementRevision: 2 }), proposer, 5), /brain_candidate_invalid/)
  assert.throws(() => b.proposeChange(change('revoke', id, 2, { replacementId: next, replacementRevision: 1 }), proposer, 5), /brain_replacement_stale/)
  const pid = b.proposeChange(change('revoke', id, 2, { replacementId: next }), proposer, 5).id
  const filed = () => b.changes().find(c => c.proposal.proposalId === pid)
  assert.deepEqual(filed().proposal.patch, { replacementId: next, replacementRevision: 2 })
  assert.equal(b.proposeChange(change('revoke', id, 2, { replacementId: next }), proposer, 5).id, pid)
  const { code } = b.preview(person(), { action: 'change', proposalId: pid, id, revision: 2 })
  const proposal = filed().proposal
  b.change(person(), { action: 'edit', id: next, revision: 2, body: 'Use npm, version 10' })
  const view = changeState(proposal, [...b.history(id), ...b.history(next)], 1e6)
  assert.deepEqual([view.state, view.why], ['stale', '替代条目已更新，请重新核对'])
  assert.equal(filed().proposal.status, 'stale')
  assert.throws(() => b.confirmOperation(person(), code), /brain_change_stale/)
  assert.equal(latest(b, id).status, 'confirmed')
  // The proposer can file again against the replacement's new revision.
  const again = b.proposeChange(change('revoke', id, 2, { replacementId: next }), proposer, 5).id
  assert.notEqual(again, pid)
  assert.equal(b.changes().find(c => c.proposal.proposalId === again).proposal.patch.replacementRevision, 3)
})

test('C3: purging an entry whose ID other entries quote in free text completes and leaves the store ready', t => {
  const { open, person, file } = fixture(t)
  const b = open()
  const a = confirmed(b, person, 'Use pnpm')
  const other = confirmed(b, person, 'Lockfile rule')
  const quoting = b.propose(draft('Duplicate note', { body: 'Duplicates entry ' + a }), 'agent')
  b.proposeChange(change('update', other, 2, { title: 'Lockfile rule v2' }, { reason: 'Same idea as ' + a }), proposer, 5)
  b.proposeChange(change('revoke', other, 2, { replacementId: a }), proposer, 5)
  const { code } = b.preview(person(), { action: 'purge', id: a, revision: 2 })
  b.confirmOperation(person(), code)
  assert.equal(b.status, 'ready')
  for (const path of [file, file + '.bak']) {
    const state = disk(path)
    assert.equal(state.entries.some(e => e.id === a || e.sourceId === 'restore ' + a), false, path)
    assert.equal(state.proposals.some(p => p.targets.some(t => t.id === a) || p.patch?.replacementId === a), false, path)
    // Other entries' own words stay as the person or model wrote them.
    assert.ok(state.entries.some(e => e.id === quoting && e.body.includes(a)), path)
    assert.ok(state.proposals.some(p => p.reason?.includes(a)), path)
  }
  assert.equal(existsSync(join(file, '..', 'purge.json')), false)
  assert.equal(open().status, 'ready')
})

test('C5: linking a candidate that expires onto a longer-lived entry needs a preview', t => {
  const { open, person } = fixture(t)
  const b = open()
  const forever = confirmed(b, person, 'Build flag', { evidenceRefs: [ref('old.ts', 'flag')] })
  const brief = b.propose(draft('Build flag for now', { evidenceRefs: [ref('new.ts', 'flag')], expiresAt: 1e9 }), 'agent')
  assert.throws(() => b.linkCandidate(person(), { id: forever, revision: 2, candidateId: brief, candidateRevision: 1 }), /brain_preview_required/)
  const dated = confirmed(b, person, 'Release flag', { evidenceRefs: [ref('old.ts', 'release')], expiresAt: 1e9 })
  const longer = b.propose(draft('Release flag renamed', { evidenceRefs: [ref('new.ts', 'release')], expiresAt: 2e9 }), 'agent')
  assert.equal(b.linkCandidate(person(), { id: dated, revision: 2, candidateId: longer, candidateRevision: 1 }), 3)
})

test('C3: purging a replacement removes the revocations naming it, and restored candidates keep only a short source', t => {
  const { open, person, file } = fixture(t)
  const b = open()
  const id = confirmed(b, person, 'Use pnpm')
  const next = confirmed(b, person, 'Use npm')
  b.proposeChange(change('revoke', id, 2, { replacementId: next }), proposer, 5)
  const gone = confirmed(b, person, 'Old rule')
  b.change(person(), { action: 'revoke', id: gone, revision: 2 })
  const restored = b.restore(person(), { id: gone, revision: 3 })
  assert.equal(latest(b, restored).sourceId, 'restore ' + gone.slice(0, 8))
  for (const purged of [next, gone]) {
    const { code } = b.preview(person(), { action: 'purge', id: purged, revision: latest(b, purged).revision })
    b.confirmOperation(person(), code)
    assert.equal(b.status, 'ready')
    for (const path of [file, file + '.bak']) assert.equal(readFileSync(path, 'utf8').includes(purged), false, path)
  }
  assert.deepEqual(b.changes(), [])
  assert.equal(latest(b, restored).status, 'pending')
})

test('C6: with maintenance turned off stored maintenance proposals stay visible and rejectable, never applied', t => {
  const { open, person, options } = fixture(t)
  const on = open()
  const id = confirmed(on, person, 'Package manager')
  const rescope = on.proposeChange(change('rescope', id, 2, { scope: { branch: 'main' } }), proposer, 5).id
  const revoke = on.proposeChange(change('revoke', id, 2, {}), proposer, 5).id
  const words = on.proposeChange(change('update', id, 2, { title: 'Package tool' }), proposer, 5).id
  const off = open({ ...options, maintenance: false })
  assert.equal(off.changes().length, 3)
  assert.throws(() => off.decideChange(person(), { proposalId: rescope, revision: 2, accept: true }), /brain_maintenance_off/)
  assert.throws(() => off.preview(person(), { action: 'change', proposalId: revoke, id, revision: 2 }), /brain_maintenance_off/)
  off.decideChange(person(), { proposalId: revoke, revision: 2, accept: false })
  off.decideChange(person(), { proposalId: words, revision: 2, accept: true })
  assert.deepEqual([latest(off, id).title, latest(off, id).status], ['Package tool', 'confirmed'])
  assert.deepEqual(off.changes().map(c => c.proposal.status).sort(), ['applied', 'pending', 'rejected'])
})

// ---- Person commands ----

async function commandSetup(t, { maintenance = true } = {}) {
  const dir = tmpDir(t, 'brain-maint-cmd-')
  const cwd = makeRepo(dir, { 'a.ts': 'export const auto = true\n', 'b.ts': 'export function oldName() {}\n' })
  const root = join(dir, 'knowledge')
  const head = git(cwd, 'rev-parse', 'HEAD')
  let now = 5000
  const options = { secrets: () => [], clock: () => ++now, changes: true, maintenance }
  const tasks = [{ key: 'ws/TASK-7', id: 'TASK-7', title: 'auto', status: 'done' }]
  const invalidations = []
  const commands = (opts = options) => {
    const projects = new BrainProjects(root, opts)
    const service = new BrainCommands(projects, opts, async () => tasks, change => invalidations.push(change))
    return { projects, run: text => service.run(() => ({ sessionId: 's', role: 'direct', cwd }), '/brain ' + text),
      overview: (role = 'direct') => service.overview(() => ({ sessionId: 's', role, cwd })) }
  }
  const main = commands()
  const store = await main.projects.open(cwd)
  const host = () => ({ origin: 'person', role: 'direct', sessionId: 'host', projectId: store.id, submittedAt: ++now })
  const add = (title, extra) => {
    const id = store.propose(draft(title, extra), 'agent:session:m')
    store.change(host(), { action: 'approve', id, revision: 1 })
    return id
  }
  const file = (action, id, patch, extra = {}) => store.proposeChange({ action, target: { id, revision: latest(store, id).revision }, patch,
    reason: '代码已经变了', basis: 'code_fact', ...extra }, { key: 'agent:session:m', label: '对话模型' }, 5).id
  return { dir, cwd, root, head, store, host, add, file, run: main.run, overview: main.overview, commands, options, invalidations }
}

test('C2: /brain approve of added evidence shows a preview; confirm checks the evidence again', async t => {
  const h = await commandSetup(t)
  const id = h.add('自动模式')
  const pid = h.file('update', id, { addEvidence: [{ commit: h.head, path: 'a.ts', symbol: 'auto' }] })
  const shown = await h.run('show ' + pid)
  assert.deepEqual([shown.change.action, shown.change.added.length, shown.change.preview], ['update', 1, true])
  assert.match(shown.text, /新增依据/)
  assert.ok(shown.actions.some(a => a.label === '预览后采纳'))
  const preview = await h.run('approve ' + pid)
  assert.match(preview.confirm, /^[A-Z0-9]{6}$/i)
  assert.match(preview.text, /预览码/)
  assert.equal(latest(h.store, id).revision, 2)
  // The file lost the symbol after the preview: the code does not apply it and is used up.
  writeFileSync(join(h.cwd, 'a.ts'), 'export const manual = true\n')
  await assert.rejects(h.run('confirm ' + preview.confirm), /brain_change_evidence/)
  assert.equal(latest(h.store, id).revision, 2)
  writeFileSync(join(h.cwd, 'a.ts'), 'export const auto = true\n')
  await assert.rejects(h.run('confirm ' + preview.confirm), /brain_preview_invalid/)
  assert.equal(latest(h.store, id).revision, 2)
  const again = await h.run('approve ' + pid)
  const done = await h.run('confirm ' + again.confirm)
  assert.match(done.notice, /已采纳/)
  assert.deepEqual([latest(h.store, id).revision, latest(h.store, id).evidenceRefs.map(r => r.path)], [3, ['a.ts']])
  assert.ok(h.invalidations.some(change => change.id === id))
  await assert.rejects(h.run('confirm ' + again.confirm), /brain_preview_invalid/)
})

test('C3: /brain revoke proposals confirm by preview, and /brain restore files a fresh candidate', async t => {
  const h = await commandSetup(t)
  const id = h.add('用 pnpm 安装')
  const next = h.add('用 npm 安装')
  const pid = h.file('revoke', id, { replacementId: next })
  const shown = await h.run('show ' + pid)
  assert.deepEqual([shown.change.action, shown.change.replacement.id], ['revoke', next])
  assert.match(shown.text, /替代条目/)
  await assert.rejects(h.run('approve ' + pid + ' 新标题 | 新正文'), /brain_usage/)
  const preview = await h.run('approve ' + pid)
  assert.ok(preview.confirm)
  assert.equal(latest(h.store, id).status, 'confirmed')
  const done = await h.run('confirm ' + preview.confirm)
  assert.match(done.notice, /已撤销/)
  assert.equal(latest(h.store, id).status, 'revoked')
  // Quotes of the revoked entry are invalidated like any other revision.
  assert.ok(h.invalidations.some(change => change.id === id))
  const card = await h.run('show ' + id)
  assert.ok(card.actions.some(a => a.label === '恢复为待审候选'))
  // The panel gets the same restore button, and only while maintenance is on.
  const panel = await h.overview()
  assert.equal(panel.maintenance, true)
  assert.deepEqual(panel.items.find(row => row.card.id === id).actions.map(a => a.command), ['/brain restore ' + id + '@r3'])
  const off = await h.commands({ ...h.options, maintenance: false }).overview()
  assert.equal(off.maintenance, undefined)
  assert.deepEqual(off.items.find(row => row.card.id === id).actions, [])
  await assert.rejects(h.overview('member'), /brain_member_read_only/)
  const restored = await h.run('restore ' + id)
  assert.match(restored.notice, /已恢复为待审候选/)
  assert.equal(restored.card.status, 'pending')
  assert.equal(h.store.history(id).length, 3)
  await assert.rejects(h.run('restore ' + next), /brain_revoked_required/)
})

test('C3: /brain restore works on the person layer and is refused everywhere with maintenance off', async t => {
  const h = await commandSetup(t)
  const id = h.add('用 pnpm 安装')
  await h.run('revoke ' + id)
  assert.equal(latest(h.store, id).status, 'revoked')
  const mine = await h.run('me 记住：回答用中文')
  await h.run('me approve ' + mine.card.id)
  await h.run('me revoke ' + mine.card.id)
  const off = h.commands({ ...h.options, maintenance: false })
  // Off: no restore button on either layer, and both commands are refused without writing.
  const panel = await off.overview()
  for (const key of [id, mine.card.id]) {
    assert.deepEqual(panel.items.find(row => row.card.id === key).actions, [], key)
    assert.equal((await off.run((key === id ? '' : 'me ') + 'show ' + key)).actions.some(a => a.label === '恢复为待审候选'), false)
  }
  const revision = h.store.revision
  await assert.rejects(off.run('restore ' + id), /brain_maintenance_off/)
  await assert.rejects(off.run('me restore ' + mine.card.id), /brain_maintenance_off/)
  assert.equal((await off.projects.open(h.cwd, false)).revision, revision)
  // On: the person layer restores into its own pending candidate, history untouched.
  const shown = await h.run('me show ' + mine.card.id)
  assert.ok(shown.actions.some(a => a.label === '恢复为待审候选' && a.command.startsWith('/brain me restore ')))
  const restored = await h.run('me restore ' + mine.card.id)
  assert.match(restored.notice, /已恢复为待审候选/)
  assert.deepEqual([restored.card.status, restored.card.title], ['pending', '回答用中文'])
  assert.notEqual(restored.card.id, mine.card.id)
  const user = h.commands().projects.user()
  assert.deepEqual(user.history(mine.card.id).map(e => e.status), ['superseded', 'superseded', 'revoked'])
  assert.equal(user.version, 1)
  await assert.rejects(h.run('me link ' + mine.card.id + ' ' + restored.card.id), /brain_user_layer_action/)
})

test('C4: /brain approve applies a narrowing scope directly', async t => {
  const h = await commandSetup(t)
  const id = h.add('只在主分支')
  const pid = h.file('rescope', id, { scope: { branch: 'main' } })
  const shown = await h.run('show ' + pid)
  assert.ok(!shown.change.preview)
  assert.match(shown.text, /范围：/)
  assert.ok(shown.actions.some(a => a.label === '采纳'))
  const done = await h.run('approve ' + pid)
  assert.equal(done.confirm, undefined)
  assert.deepEqual(latest(h.store, id).scope, { branch: 'main' })
})

test('C5: /brain link replaces only an entry whose evidence says review; unknown changes nothing', async t => {
  const h = await commandSetup(t)
  const stale = h.add('导出函数', { evidenceRefs: [{ commit: h.head, path: 'b.ts', symbol: 'oldName' }] })
  const unknown = h.add('任务依据', { evidenceRefs: [{ commit: h.head, path: 'a.ts', task: 'ws/TASK-404' }] })
  const fine = h.add('自动模式', { evidenceRefs: [{ commit: h.head, path: 'a.ts', symbol: 'auto' }] })
  writeFileSync(join(h.cwd, 'b.ts'), 'export function newName() {}\n')
  git(h.cwd, 'commit', '-qam', 'rename')
  const head = git(h.cwd, 'rev-parse', 'HEAD')
  const candidate = h.store.propose(draft('导出函数改名', { evidenceRefs: [{ commit: head, path: 'b.ts', symbol: 'newName' }] }), 'agent:session:m')
  const bad = h.store.propose(draft('错误候选', { evidenceRefs: [{ commit: head, path: 'b.ts', symbol: 'oldName' }] }), 'agent:session:m')
  const shown = await h.run('show ' + stale)
  assert.ok(shown.actions.some(a => a.label === '用新候选更新…' && a.fill))
  assert.equal((await h.run('show ' + fine)).actions.some(a => a.label === '用新候选更新…'), false)
  await assert.rejects(h.run(`link ${unknown} ${candidate}`), /brain_link_unknown/)
  await assert.rejects(h.run(`link ${fine} ${candidate}`), /brain_link_not_review/)
  await assert.rejects(h.run(`link ${stale} ${bad}`), /brain_link_evidence/)
  await assert.rejects(h.run(`link ${stale}`), /brain_usage/)
  assert.deepEqual([h.store.history(unknown).length, latest(h.store, candidate).status], [2, 'pending'])
  const linked = await h.run(`link ${stale} ${candidate}`)
  assert.match(linked.notice, /已更新需复核/)
  const entry = latest(h.store, stale)
  assert.deepEqual([entry.revision, entry.title, entry.status, entry.evidenceRefs[0].symbol], [3, '导出函数改名', 'confirmed', 'newName'])
  assert.equal(latest(h.store, candidate).status, 'rejected')
  assert.ok(h.invalidations.some(change => change.id === stale))
})

test('C5: /brain link previews a wider reach, and confirm checks both entries again', async t => {
  const h = await commandSetup(t)
  const stale = h.add('导出函数', { evidenceRefs: [{ commit: h.head, path: 'b.ts', symbol: 'oldName' }] })
  writeFileSync(join(h.cwd, 'b.ts'), 'export function newName() {}\n')
  git(h.cwd, 'commit', '-qam', 'rename')
  const head = git(h.cwd, 'rev-parse', 'HEAD')
  const candidate = h.store.propose(draft('导出函数改名', { evidenceRefs: [{ commit: head, path: 'b.ts', symbol: 'newName' }], scope: { branch: 'main' } }), 'agent:session:m')
  const panel = await h.overview()
  assert.match(panel.items.find(row => row.card.id === stale).linkRisks[candidate], /范围变宽/)
  const shown = await h.run(`link ${stale} ${candidate}`)
  assert.match(shown.confirm, /^[A-Z0-9]{6}$/)
  assert.match(shown.text, /范围变宽[\s\S]*新增覆盖/)
  assert.match(shown.notice, /预览/)
  assert.equal(latest(h.store, stale).revision, 2)
  // The old symbol is back: the entry no longer needs review, so the code is refused and used up.
  writeFileSync(join(h.cwd, 'b.ts'), 'export function oldName() {}\nexport function newName() {}\n')
  await assert.rejects(h.run('confirm ' + shown.confirm), /brain_link_not_review/)
  writeFileSync(join(h.cwd, 'b.ts'), 'export function newName() {}\n')
  await assert.rejects(h.run('confirm ' + shown.confirm), /brain_preview_invalid/)
  assert.deepEqual([latest(h.store, stale).revision, latest(h.store, candidate).status], [2, 'pending'])
  const again = await h.run(`link ${stale} ${candidate}`)
  const done = await h.run('confirm ' + again.confirm)
  assert.match(done.notice, /已更新需复核/)
  const entry = latest(h.store, stale)
  assert.deepEqual([entry.revision, entry.title, entry.scope], [3, '导出函数改名', {}])
  assert.equal(latest(h.store, candidate).status, 'rejected')
  assert.ok(h.invalidations.some(change => change.id === stale))
})

test('C3: /brain approve and confirm of a revocation check the replacement again', async t => {
  const h = await commandSetup(t)
  const id = h.add('用 pnpm 安装')
  const next = h.add('用 npm 安装', { evidenceRefs: [{ commit: h.head, path: 'a.ts', symbol: 'auto' }] })
  const pid = h.file('revoke', id, { replacementId: next })
  writeFileSync(join(h.cwd, 'a.ts'), 'export const manual = true\n')
  await assert.rejects(h.run('approve ' + pid), /brain_replacement_evidence/)
  writeFileSync(join(h.cwd, 'a.ts'), 'export const auto = true\n')
  const preview = await h.run('approve ' + pid)
  assert.ok(preview.confirm)
  // The replacement's evidence fails after the preview: the code is refused and used up.
  writeFileSync(join(h.cwd, 'a.ts'), 'export const manual = true\n')
  await assert.rejects(h.run('confirm ' + preview.confirm), /brain_replacement_evidence/)
  writeFileSync(join(h.cwd, 'a.ts'), 'export const auto = true\n')
  await assert.rejects(h.run('confirm ' + preview.confirm), /brain_preview_invalid/)
  assert.equal(latest(h.store, id).status, 'confirmed')
  // The replacement gets a new revision after the preview: confirming no longer revokes anything.
  const again = await h.run('approve ' + pid)
  h.store.change(h.host(), { action: 'edit', id: next, revision: 2, body: '用 npm 10 安装' })
  await assert.rejects(h.run('confirm ' + again.confirm), /brain_replacement_evidence|brain_change_stale/)
  await assert.rejects(h.run('confirm ' + again.confirm), /brain_preview_invalid/)
  assert.equal(latest(h.store, id).status, 'confirmed')
})

test('C6: with maintenance off the panel shows stored maintenance proposals as view or reject only', async t => {
  const h = await commandSetup(t)
  const id = h.add('导出目录')
  const rescope = h.file('rescope', id, { scope: { branch: 'main' } })
  const words = h.file('update', id, { title: '导出路径' })
  const off = h.commands({ ...h.options, maintenance: false })
  const shown = await off.run('show ' + rescope)
  assert.match(shown.change.note, /维护功能已关闭/)
  assert.deepEqual(shown.actions.map(a => a.label), ['驳回', '查看原条目'])
  await assert.rejects(off.run('approve ' + rescope), /brain_maintenance_off/)
  await assert.rejects(off.run('restore ' + id), /brain_maintenance_off/)
  await assert.rejects(off.run(`link ${id} ${id}`), /brain_maintenance_off/)
  assert.ok((await off.run('show ' + words)).actions.some(a => a.label === '采纳'))
  await off.run('reject ' + rescope + ' 不需要')
  const fresh = await off.projects.open(h.cwd, false)
  assert.equal(fresh.changes().find(c => c.proposal.proposalId === rescope).proposal.status, 'rejected')
})

// ---- BrainPropose ----

async function mcpSetup(t, { changes = true, maintenance = true } = {}) {
  const dir = tmpDir(t, 'brain-maint-mcp-')
  const cwd = makeRepo(dir, { 'a.ts': 'export const auto = true\n' })
  const root = join(dir, 'knowledge')
  const head = git(cwd, 'rev-parse', 'HEAD')
  let now = 1000
  const options = { secrets: () => ['hunter2-super-secret-value'], clock: () => ++now, changes, maintenance }
  const projects = new BrainProjects(root, options)
  const callers = { task: { role: 'task-agent', agentId: 'a', workstreamId: 'ws', taskId: 'TASK-1', handle: 'dev' } }
  const ws = {
    authenticate: token => callers[token] ?? null,
    context: () => ({ tools: [], toolDefs: [], errorFormat: 'json' }),
    store: { isWorkstreamReadOnly: () => false, getWorkstream: () => null,
      getAgent: (_, key) => key === 'a' ? { ...callers.task, id: 'a', cwd } : null },
  }
  const swarm = {
    authenticate: token => token === 'lobby' ? { role: 'lobby', sessionId: 's' } : null,
    getMember: () => null, ownerOf: () => 'ws', isSessionReadOnly: () => false,
  }
  const brain = createBrainMcp({ root, secrets: options.secrets, sessions: { list: () => [{ id: 's', cwd }] }, swarm }, ws)
  brain.attachWriter(projects, () => {})
  const server = new AgentControlPlaneServer()
  server.mount(brain.extend(swarmControlMount(swarm)))
  server.mount(brain.extend(workstreamControlMount(ws)))
  await server.listen()
  t.after(() => server.close())
  const client = (plane, token) => {
    const c = startMcp({ url: server.url(plane), token })
    t.after(() => c.close())
    return c
  }
  const store = await projects.open(cwd)
  const host = () => ({ origin: 'person', role: 'direct', projectId: store.id, sessionId: 'host', submittedAt: ++now })
  const add = (title, body, extra = {}) => {
    const id = store.propose({ kind: 'decision', title, body, scope: {}, tags: [], evidenceRefs: [], sourceType: 'task', sourceId: title, ...extra }, 'agent:x')
    store.change(host(), { action: 'approve', id, revision: 1 })
    return id
  }
  return { cwd, head, store, host, add, client, lobby: client('swarm', 'lobby') }
}
const idea = (title, body, extra = {}) => ({ kind: 'decision', title, body, ...extra })

test('C1: BrainPropose lists maintenance actions only with the switch on, at a bounded size', async t => {
  const h = await mcpSetup(t)
  const def = (await h.lobby.rpc('tools/list', {})).result.tools.find(tool => tool.name === 'BrainPropose')
  assert.deepEqual(def.inputSchema.properties.action.enum, ['create', 'update', 'revoke', 'rescope'])
  assert.ok(def.inputSchema.properties.patch.properties.addEvidence)
  const bytes = (...args) => Buffer.byteLength(JSON.stringify(brainProposeDefinition(...args)))
  t.diagnostic(`BrainPropose bytes: create ${bytes(false)}, update ${bytes(true)}, maintenance ${bytes(true, false, true)}`)
  assert.ok(bytes(true, false, true) - bytes(true) < 1100)
  const off = await mcpSetup(t, { maintenance: false })
  const plain = (await off.lobby.rpc('tools/list', {})).result.tools.find(tool => tool.name === 'BrainPropose')
  assert.deepEqual(plain.inputSchema.properties.action.enum, ['create', 'update'])
  const id = off.add('导出目录', '按项目分目录')
  const target = { id, revision: 2 }
  const revoke = await off.lobby.call('BrainPropose', { action: 'revoke', target, reason: '过时', basis: 'inference' })
  assert.equal(revoke.status, 'invalid')
  const evidence = await off.lobby.call('BrainPropose', { action: 'update', target, patch: { addEvidence: [{ path: 'a.ts' }] }, reason: '补充', basis: 'code_fact' })
  assert.equal(evidence.status, 'invalid')
  assert.deepEqual(off.store.changes(), [])
})

test('C2-C4: BrainPropose maintenance arguments are checked by the host and never change what readers get', async t => {
  const h = await mcpSetup(t)
  const id = h.add('导出目录', '按项目分目录')
  const base = { target: { id, revision: 2 }, reason: '代码已改', basis: 'code_fact' }
  const call = input => h.lobby.call('BrainPropose', input)
  assert.equal((await call({ ...base, action: 'update', patch: { addEvidence: [{ path: 'a.ts', digest: '0'.repeat(64) }] } })).status, 'invalid')
  assert.equal((await call({ ...base, action: 'update', patch: { addEvidence: [{ path: 'missing.ts' }] } })).status, 'evidence')
  assert.equal((await call({ ...base, action: 'update', patch: { addEvidence: [{ path: 'a.ts', symbol: 'nowhere' }] } })).status, 'evidence')
  const added = await call({ ...base, action: 'update', patch: { addEvidence: [{ path: 'a.ts', symbol: 'auto' }] } })
  assert.equal(added.status, 'pending')
  assert.deepEqual(h.store.changes().at(-1).proposal.patch.addEvidence, [{ commit: h.head, path: 'a.ts', symbol: 'auto' }])
  assert.equal((await call({ ...base, action: 'rescope', scope: 'user' })).status, 'invalid')
  assert.equal((await call({ ...base, action: 'rescope', scope: 'task' })).status, 'invalid')
  assert.equal((await call({ ...base, action: 'rescope', scope: 'project' })).status, 'duplicate')
  const narrowed = await call({ ...base, action: 'rescope', scope: 'branch' })
  assert.equal(narrowed.status, 'pending')
  assert.deepEqual(h.store.changes().at(-1).proposal.patch.scope, { branch: 'main' })
  assert.equal((await call({ ...base, action: 'revoke', replacementId: id })).status, 'invalid')
  assert.equal((await call({ ...base, action: 'revoke', replacementId: '11111111-1111-4111-8111-111111111111' })).status, 'invalid')
  const revoked = await call({ ...base, action: 'revoke' })
  assert.deepEqual([revoked.status, /撤销建议/.test(revoked.notice)], ['pending', true])
  assert.equal(h.store.changes().length, 3)
  // Nothing pending reaches a reader.
  const [read] = (await h.lobby.call('BrainQuery', { id })).items
  assert.deepEqual([read.revision, read.body, read.evidence ?? []].slice(0, 2), [2, '按项目分目录'])
  assert.doesNotMatch(JSON.stringify(read), /撤销|auto|branch/)
})

test('C1: a create reply lists related confirmed entries the proposer may read, nothing pending or unverified', async t => {
  const h = await mcpSetup(t)
  const other = process.platform === 'win32' ? 'linux' : 'win32'
  const near = h.add('依赖安装用 pnpm', '安装依赖一律用 pnpm 不要用 npm')
  const platform = h.add('pnpm 缓存目录', '安装依赖时 pnpm 缓存放在家目录', { scope: { platform: other } })
  const foreign = h.add('pnpm 任务专用', '安装依赖 pnpm 只用于这个任务', { scope: { task: 'ws2/TASK-1' } })
  const mine = h.add('pnpm 本任务', '安装依赖 pnpm 用于本任务', { scope: { task: 'ws/TASK-1' } })
  const unverified = h.add('pnpm 锁文件', '安装依赖 pnpm 锁文件', { evidenceRefs: [{ commit: h.head, path: 'a.ts', symbol: 'missingSymbol' }] })
  const draftId = h.store.propose({ kind: 'decision', title: 'pnpm 草稿', body: '安装依赖 pnpm 草稿', scope: {}, tags: [], evidenceRefs: [],
    sourceType: 'task', sourceId: 'draft' }, 'agent:x')
  h.add('日志格式', '日志使用 JSON 行')
  // A negation of a confirmed rule still lists it, so the model compares meaning instead of filing a contradiction.
  const reply = await h.lobby.call('BrainPropose', idea('不要用 pnpm 安装依赖', '安装依赖改用 npm 不再用 pnpm'))
  assert.equal(reply.status, 'pending')
  const ids = reply.related.map(r => r.id)
  assert.ok(ids.includes(near))
  for (const hidden of [platform, foreign, mine, unverified, draftId]) assert.equal(ids.includes(hidden), false)
  assert.match(reply.notice, /可能相关/)
  assert.deepEqual(Object.keys(reply.related[0]).sort(), ['id', 'kind', 'revision', 'title'])
  assert.doesNotMatch(JSON.stringify(reply), /草稿/)
  // A task agent sees its own task's entries, never another Workstream's.
  const task = h.client('workstream', 'task')
  const scoped = await task.call('BrainPropose', idea('pnpm 安装依赖要锁版本', '安装依赖时 pnpm 版本固定'))
  const taskIds = scoped.related.map(r => r.id)
  assert.ok(taskIds.includes(mine) && taskIds.includes(near))
  assert.equal(taskIds.includes(foreign), false)
  assert.ok(scoped.related.length <= 5)
  // Off by default.
  const off = await mcpSetup(t, { maintenance: false })
  off.add('依赖安装用 pnpm', '安装依赖一律用 pnpm 不要用 npm')
  assert.equal((await off.lobby.call('BrainPropose', idea('不要用 pnpm 安装依赖', '安装依赖改用 npm 不再用 pnpm'))).related, undefined)
})

test('C3: BrainPropose revoke records the replacement revision and refuses a replacement it cannot verify', async t => {
  const h = await mcpSetup(t)
  const id = h.add('导出目录', '按项目分目录')
  const good = h.add('导出目录按任务', '按任务分目录', { evidenceRefs: [{ commit: h.head, path: 'a.ts', symbol: 'auto' }] })
  const broken = h.add('导出目录旧规则', '旧的目录规则', { evidenceRefs: [{ commit: h.head, path: 'a.ts', symbol: 'missingSymbol' }] })
  const pending = h.store.propose({ kind: 'decision', title: '导出目录草稿', body: '草稿', scope: {}, tags: [], evidenceRefs: [], sourceType: 'task', sourceId: 'draft' }, 'agent:x')
  const call = replacementId => h.lobby.call('BrainPropose', { action: 'revoke', target: { id, revision: 2 }, reason: '已被替代', basis: 'code_fact', replacementId })
  assert.equal((await call(broken)).status, 'evidence')
  assert.equal((await call(pending)).status, 'invalid')
  assert.deepEqual(h.store.changes(), [])
  assert.equal((await call(good)).status, 'pending')
  assert.deepEqual(h.store.changes().at(-1).proposal.patch, { replacementId: good, replacementRevision: 2 })
})

test('C1: related entries are read again after the evidence checks; one revoked meanwhile is left out', async t => {
  const h = await mcpSetup(t)
  const near = h.add('依赖安装用 pnpm', '安装依赖一律用 pnpm 不要用 npm', { evidenceRefs: [{ commit: h.head, path: 'a.ts', symbol: 'auto' }] })
  const propose = h.store.propose.bind(h.store)
  let revoked = false
  // Revoke the related entry while the reply is still checking evidence.
  h.store.propose = (...args) => {
    const id = propose(...args)
    setImmediate(() => { h.store.change(h.host(), { action: 'revoke', id: near, revision: 2 }); revoked = true })
    return id
  }
  const reply = await h.lobby.call('BrainPropose', idea('不要用 pnpm 安装依赖', '安装依赖改用 npm 不再用 pnpm'))
  assert.equal(reply.status, 'pending')
  assert.ok(revoked)
  assert.equal(latest(h.store, near).status, 'revoked')
  assert.equal((reply.related ?? []).some(row => row.id === near), false)
})
