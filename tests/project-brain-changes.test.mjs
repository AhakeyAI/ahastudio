import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { BrainStore } from '../dist-electron/project-brain/store.js'
import { decode, USER_LAYER_ID } from '../dist-electron/project-brain/model.js'

const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
function fixture(t, changes = true) {
  const root = mkdtempSync(join(tmpdir(), 'aha-brain-changes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let now = 100
  const clock = () => now
  const options = { clock, secrets: () => ['runtime-credential'], changes }
  const person = (extra = {}) => ({ origin: 'person', role: 'direct', sessionId: 's', projectId, submittedAt: ++now, ...extra })
  const open = (opts = options, id = projectId) => new BrainStore(root, id, opts)
  const file = join(root, projectId, 'brain.json')
  return { root, open, file, person, options, advance: ms => { now += ms } }
}
const draft = (body = 'Use pnpm for installs') => ({
  title: 'Package manager', body, kind: 'decision', sourceType: 'task', sourceId: 'T1',
  scope: {}, tags: [], evidenceRefs: [],
})
const proposer = { key: 'session:a', label: 'Codex' }
const update = (id, revision, patch, extra = {}) => ({
  action: 'update', target: { id, revision }, patch, reason: 'The repo moved to npm', basis: 'code_fact', ...extra,
})
function confirmed(b, person, body) {
  const id = b.propose(draft(body), 'agent')
  b.change(person(), { action: 'approve', id, revision: 1 })
  return id
}
const disk = file => JSON.parse(readFileSync(file, 'utf8'))

test('A1: with the switch off stores stay at version 1 and refuse change proposals', t => {
  const { open, file, person } = fixture(t, false)
  const b = open()
  const id = confirmed(b, person)
  assert.equal(b.version, 1)
  assert.equal(disk(file).version, 1)
  assert.equal('proposals' in disk(file), false)
  assert.throws(() => b.proposeChange(update(id, 2, { body: 'Use npm' }), proposer, 5), /brain_changes_unsupported/)
})

test('A1: the switch migrates a version 1 store on open and keeps the original copy', t => {
  const { open, file, person, options, root } = fixture(t)
  const legacy = open({ ...options, changes: false })
  const id = confirmed(legacy, person)
  const before = readFileSync(file, 'utf8')
  const b = open()
  assert.equal(b.version, 2)
  assert.equal(disk(file).version, 2)
  assert.deepEqual(disk(file).proposals, [])
  assert.equal(readFileSync(join(root, projectId, 'brain.v1.json'), 'utf8'), before)
  assert.equal(b.history(id).length, 2)
  // Turning the switch off later never writes version 2 data back as version 1.
  const off = open({ ...options, changes: false })
  assert.equal(off.version, 2)
  off.proposeChange(update(id, 2, { body: 'Use npm' }), proposer, 5)
  assert.equal(disk(file).version, 2)
  assert.equal(disk(file).proposals.length, 1)
})

test('A1: the person layer stays at version 1 with the switch on', t => {
  const { open, root, options } = fixture(t)
  const user = open(options, USER_LAYER_ID)
  user.propose(draft(), 'agent')
  assert.equal(user.version, 1)
  assert.equal(disk(join(root, USER_LAYER_ID, 'brain.json')).version, 1)
})

test('A1: decode reads both schema versions', t => {
  const { open, file, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person)
  b.proposeChange(update(id, 2, { body: 'Use npm' }), proposer, 5)
  const v2 = decode(disk(file), projectId, false)
  assert.equal(v2.proposals.length, 1)
  const { proposals: _p, ...v1 } = disk(file)
  const read = decode({ ...v1, version: 1 }, projectId, false)
  assert.deepEqual(read.proposals, [])
  assert.throws(() => decode({ ...v1, version: 1, proposals: [] }, projectId, false))
})

test('A1: a migration that would exceed the file limit leaves the original untouched', t => {
  const { open, file } = fixture(t)
  mkdirSync(join(file, '..'), { recursive: true })
  const raw = JSON.stringify({ version: 1, projectId, revision: 0, isolated: false, entries: [], pad: 'x'.repeat(32 * 1024 * 1024) })
  writeFileSync(file, raw)
  const b = open()
  assert.equal(b.status, 'read_only')
  assert.equal(readFileSync(file, 'utf8'), raw)
})

test('A1: accepting writes the next revision and the outcome in one snapshot', t => {
  const { open, file, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person)
  const { id: proposalId } = b.proposeChange(update(id, 2, { body: 'Use npm' }), proposer, 5)
  assert.equal(b.eligible({})[0].body, 'Use pnpm for installs')
  const revision = disk(file).revision
  assert.deepEqual(b.decideChange(person(), { proposalId, accept: true }), { targetId: id, revision: 3 })
  const saved = disk(file)
  assert.equal(saved.revision, revision + 1)
  const applied = saved.proposals[0]
  assert.equal(applied.status, 'applied')
  assert.equal(applied.patch, undefined)
  assert.equal(applied.reason, undefined)
  assert.equal(applied.decision.revision, 3)
  assert.equal(applied.decision.confirmationRef, saved.entries.at(-1).confirmationRef)
  assert.equal(b.eligible({})[0].body, 'Use npm')
  assert.throws(() => b.decideChange(person(), { proposalId, accept: true }), /brain_change_decided/)
})

test('A1: only fresh person submissions decide, and the person may reword', t => {
  const { open, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person)
  const { id: proposalId } = b.proposeChange(update(id, 2, { body: 'Use npm' }), proposer, 5)
  assert.throws(() => b.decideChange(person({ origin: 'system' }), { proposalId, accept: true }))
  assert.throws(() => b.decideChange(person({ role: 'member' }), { proposalId, accept: true }))
  b.decideChange(person(), { proposalId, accept: true, body: 'Use npm 10' })
  assert.equal(b.eligible({})[0].body, 'Use npm 10')
})

test('A1: rejected and pending repeats share one fingerprint across base revisions', t => {
  const { open, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person)
  const first = b.proposeChange(update(id, 2, { body: 'Use  npm ' }), proposer, 5)
  assert.deepEqual(b.proposeChange(update(id, 2, { body: 'Use npm' }), { key: 'other', label: 'Claude' }, 5),
    { id: first.id, existing: 'pending' })
  b.decideChange(person(), { proposalId: first.id, accept: false, reason: 'Still on pnpm' })
  b.change(person(), { action: 'scope', id, revision: 2, scope: { branch: 'main' } })
  assert.deepEqual(b.proposeChange(update(id, 3, { body: 'Use npm' }), proposer, 5), { id: first.id, existing: 'rejected' })
  assert.throws(() => b.proposeChange(update(id, 3, { body: 'Use pnpm for installs' }), proposer, 5), /brain_no_change/)
  // The scope change left the body alone, so a proposal against revision 2 still applies.
  const rebased = b.proposeChange(update(id, 2, { body: 'Use yarn' }), proposer, 5)
  assert.equal(b.changes().find(c => c.proposal.proposalId === rebased.id).view.target.revision, 3)
  b.change(person(), { action: 'edit', id, revision: 3, body: 'Use pnpm 9' })
  assert.throws(() => b.proposeChange(update(id, 3, { body: 'Use bun' }), proposer, 5), /brain_stale/)
})

test('A1: an unrelated revision rebases the proposal; a wording change makes it stale', t => {
  const { open, file, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person)
  const { id: proposalId } = b.proposeChange(update(id, 2, { body: 'Use npm' }), proposer, 5)
  b.change(person(), { action: 'scope', id, revision: 2, scope: { branch: 'main' } })
  assert.equal(b.changes()[0].view.state, 'ready')
  assert.equal(b.changes()[0].view.target.revision, 3)
  b.change(person(), { action: 'retitle', id, revision: 3, title: 'Installs' })
  assert.equal(b.changes()[0].view.state, 'ready')
  b.change(person(), { action: 'edit', id, revision: 4, body: 'Use bun' })
  assert.equal(disk(file).proposals[0].status, 'stale')
  assert.equal(b.changes()[0].proposal.status, 'stale')
  assert.throws(() => b.decideChange(person(), { proposalId, accept: true }), /brain_change_decided/)
})

test('A1: a ranked or revoked target makes the proposal stale', t => {
  const { open, file, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person)
  b.proposeChange(update(id, 2, { body: 'Use npm' }), proposer, 5)
  b.change(person(), { action: 'revoke', id, revision: 2 })
  assert.equal(disk(file).proposals[0].status, 'stale')
  const ranked = confirmed(b, person, 'Ranked')
  const { code } = b.preview(person(), { action: 'rank', id: ranked, revision: 2, hardConstraint: true, alwaysOn: false, priority: 0 })
  b.confirm(person(), code)
  assert.throws(() => b.proposeChange(update(ranked, 3, { body: 'Other' }), proposer, 5), /brain_missing/)
})

test('A1: proposer and pending limits count new entries and change proposals together', t => {
  const { open, person } = fixture(t)
  const b = open()
  const ids = [1, 2, 3].map(i => confirmed(b, person, 'Body ' + i))
  b.propose(draft('waiting'), proposer.key)
  b.proposeChange(update(ids[0], 2, { body: 'A' }), proposer, 2)
  assert.throws(() => b.proposeChange(update(ids[1], 2, { body: 'B' }), proposer, 2), /brain_proposer_limit/)
  b.proposeChange(update(ids[1], 2, { body: 'B' }), { key: 'other', label: 'Claude' }, 2)
})

test('A1: credentials in a change proposal never reach disk', t => {
  const { open, file, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person)
  assert.throws(() => b.proposeChange(update(id, 2, { body: 'runtime-credential' }), proposer, 5))
  assert.ok(!readFileSync(file, 'utf8').includes('runtime-credential'))
})

test('A1: purging the target removes its proposals from every copy', t => {
  const { open, file, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person)
  const keep = confirmed(b, person, 'Keep me')
  b.proposeChange(update(id, 2, { body: 'Secret plan' }), proposer, 5)
  b.proposeChange(update(keep, 2, { body: 'Kept plan' }), proposer, 5)
  const { code } = b.preview(person(), { action: 'purge', id, revision: 2 })
  b.confirm(person(), code)
  const saved = disk(file)
  assert.deepEqual(saved.proposals.map(p => p.targets[0].id), [keep])
  assert.ok(!readFileSync(file, 'utf8').includes(id))
  assert.ok(!existsSync(file + '.bak') || !readFileSync(file + '.bak', 'utf8').includes(id))
  assert.equal(open().changes().length, 1)
})

test('A1: decided proposals beyond the audit allowance are dropped oldest first', t => {
  const { open, file, person } = fixture(t)
  const b = open()
  const id = confirmed(b, person)
  for (let i = 0; i < 202; i++) {
    const { id: proposalId } = b.proposeChange(update(id, 2, { body: 'Variant ' + i }), proposer, 5)
    b.decideChange(person(), { proposalId, accept: false })
  }
  const saved = disk(file).proposals
  assert.equal(saved.length, 200)
  assert.ok(saved.every(p => p.status === 'rejected'))
  assert.equal(b.proposeChange(update(id, 2, { body: 'Variant 0' }), proposer, 5).existing, undefined)
})
