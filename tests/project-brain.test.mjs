import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, renameSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { BrainStore } from '../dist-electron/project-brain/store.js'
import { BrainProjects } from '../dist-electron/project-brain/projects.js'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aha-brain-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  let now = 100
  const clock = () => now
  const options = { clock, secrets: () => ['runtime-credential'] }
  const projectId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const person = (extra = {}) => ({ origin: 'person', role: 'direct', sessionId: 's', projectId, submittedAt: ++now, ...extra })
  const open = () => new BrainStore(root, projectId, options)
  const file = join(root, projectId, 'brain.json')
  return { root, open, file, person, options, clock, projectId, advance: ms => { now += ms } }
}
const draft = (body = 'private rationale') => ({
  title: 'Decision', body, kind: 'decision', sourceType: 'task', sourceId: 'T1',
  scope: { branch: 'main' }, tags: ['policy'], evidenceRefs: [],
})
const approve = (id, revision = 1) => ({ action: 'approve', id, revision })

test('E4: a legacy platform alias saved before validation still matches the running platform', t => {
  const { open, person } = fixture(t)
  const b = open()
  const id = b.propose({ ...draft(), scope: {} }, 'agent')
  b.change(person(), approve(id))
  b.change(person(), { action: 'scope', id, revision: 2, scope: { platform: 'windows' } })
  assert.equal(b.eligible({ platform: 'win32' }).length, 1)
  assert.equal(b.eligible({ platform: 'linux' }).length, 0)
})

test('E4/E5: only fresh person submissions can confirm; editing invalidates stale revisions', t => {
  const { open, person, clock } = fixture(t)
  const b = open()
  const id = b.propose(draft(), 'agent')
  const at = clock()
  assert.equal(b.propose(draft(), 'agent'), id)
  assert.deepEqual(b.eligible({ branch: 'main' }), [])
  for (const bad of [{ origin: 'system' }, { role: 'member' }, { projectId: 'other' }, { queuedAt: at }, { submittedAt: at }]) {
    assert.throws(() => b.change(person(bad), approve(id)))
  }
  b.change(person(), approve(id))
  assert.throws(() => b.change(person(), approve(id)))
  assert.equal(b.eligible({ branch: 'other' }).length, 0)
  b.change(person(), { action: 'edit', id, revision: 2, body: 'corrected' })
  assert.throws(() => b.change(person(), { action: 'revoke', id, revision: 2 }))
  b.change(person(), { action: 'scope', id, revision: 3, scope: { branch: 'main', platform: 'win32' } })
  assert.equal(b.eligible({ branch: 'main', platform: 'linux' }).length, 0)
  assert.equal(b.eligible({ branch: 'main', platform: 'win32' })[0].body, 'corrected')
  assert.throws(() => b.change(person(), { action: 'scope', id, revision: 4, scope: {} }))
  const preview = b.preview(person(), { action: 'expand', id, revision: 4, scope: {} })
  assert.throws(() => b.confirm(person({ sessionId: 'other' }), preview.code))
  b.confirm(person(), preview.code)
  assert.throws(() => b.confirm(person(), preview.code))
  assert.equal(b.eligible({}).length, 1)
})

test('E1/E5: seed is pending, selected revisions only, no single approval or replay', t => {
  const { open, person, clock } = fixture(t)
  const b = open()
  const items = ['Auto', 'alternative'].map(body => ({ ...draft(body), evidenceRefs: [{ commit: 'a'.repeat(40), path: 'src/a.ts' }] }))
  const { batchId, ids } = b.seed(person(), items)
  assert.throws(() => b.change(person(), approve(ids[0])))
  assert.deepEqual(b.eligible({ branch: 'main' }), [])
  const preview = b.preview(person(), { action: 'batch', batchId, selected: [ids[0]] })
  assert.throws(() => b.confirm(person({ queuedAt: clock() }), preview.code))
  b.confirm(person(), preview.code)
  assert.deepEqual(b.eligible({ branch: 'main' }).map(e => e.body), ['Auto'])
  assert.equal(b.history(ids[1]).at(-1).status, 'rejected')
  assert.throws(() => b.confirm(person(), preview.code))
})

test('E7: rejects credentials before persistence and purges revisions, backups and restart residues', t => {
  const { open, person, file, root, projectId } = fixture(t)
  let b = open()
  for (const secret of ['runtime-credential', 'ghp_' + 'a'.repeat(32), 'Bearer exampletoken', '-----BEGIN PRIVATE KEY-----', 'sk-' + 'x'.repeat(30), 'token=abcdef123456']) {
    assert.throws(() => b.propose(draft(secret), 'worker'))
  }
  assert.equal(existsSync(file), false)
  const id = b.propose(draft(), 'worker')
  b.change(person(), approve(id))
  assert.throws(() => b.change(person(), { action: 'edit', id, revision: 2, body: 'runtime-credential' }))
  b.change(person(), { action: 'revoke', id, revision: 2 })
  b = open()
  assert.equal(b.history(id).length, 3)
  assert.deepEqual(b.eligible({ branch: 'main' }), [])
  const copy = readFileSync(file)
  for (const suffix of ['.bak', '.corrupt-42', '.1.2.test.tmp']) writeFileSync(file + suffix, copy)
  const { code } = b.preview(person(), { action: 'purge', id, revision: 3 })
  b.confirm(person(), code)
  assert.equal(open().history(id).length, 0)
  const dir = join(root, projectId)
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) assert.ok(!readFileSync(join(f.parentPath, f.name), 'utf8').includes('private rationale'))
  }
  writeFileSync(file, copy)
  writeFileSync(join(dir, 'purge.json'), JSON.stringify({ id }))
  assert.deepEqual(open().history(id), [])
})

test('E8: future versions stay untouched even with purge marker; recovered backup stays isolated across restart', t => {
  const { open, file, person, root, projectId } = fixture(t)
  const b = open()
  const id = b.propose(draft(), 'worker')
  b.change(person(), approve(id))
  const raw = readFileSync(file)
  writeFileSync(file + '.bak', raw)
  const marker = join(root, projectId, 'purge.json')
  writeFileSync(marker, JSON.stringify({ id }))
  writeFileSync(file, '{"version":99}')
  const future = open()
  assert.throws(() => future.propose(draft(), 'worker'))
  assert.equal(readFileSync(file, 'utf8'), '{"version":99}')
  assert.ok(existsSync(marker))
  rmSync(marker)
  rmSync(file)
  assert.deepEqual(open().eligible({ branch: 'main' }), [])
  assert.deepEqual(open().eligible({ branch: 'main' }), [])
})

test('E6: common dir shares worktrees, isolates clones, rejects conflicts and requires relink after move', async t => {
  const { root, person, options } = fixture(t)
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' })
  git('init', 'repo')
  git('-C', 'repo', '-c', 'user.name=test', '-c', 'user.email=x@example.test', 'commit', '--allow-empty', '-m', 'init')
  git('-C', 'repo', 'worktree', 'add', '-b', 'other', '../other')
  git('clone', 'repo', 'clone')
  git('-C', 'repo', '-c', 'protocol.file.allow=always', 'submodule', 'add', '../clone', 'nested')
  const p = new BrainProjects(join(root, 'data'), options)
  const repo = join(root, 'repo')
  const id = await p.bind(repo)
  assert.ok(id)
  assert.equal(await p.bind(join(root, 'other')), id)
  const oldStore = await p.open(repo)
  assert.equal(await p.open(join(root, 'other')), oldStore)
  const entry = oldStore.propose(draft(), 'agent')
  assert.equal(p.list()[0].count, 1)
  assert.equal(await p.bind(root), null)
  assert.notEqual(await p.bind(join(root, 'clone')), id)
  const nested = await p.bind(join(repo, 'nested'))
  assert.ok(nested && nested !== id)
  const user = () => person({ projectId: id })
  const clone = await p.open(join(root, 'clone'))
  clone.propose(draft(), 'agent')
  await assert.rejects(p.previewRelink(user(), join(root, 'clone')))
  const moved = join(root, 'moved')
  renameSync(repo, moved)
  assert.equal(await p.bind(moved), null)
  const { code } = await p.previewRelink(user(), moved)
  oldStore.propose(draft('new before relink'), 'agent')
  const previousRegistry = new BrainProjects(join(root, 'data'), options)
  const previousStore = await previousRegistry.open(join(root, 'clone'))
  await p.confirmRelink(user(), moved, code)
  assert.throws(() => oldStore.change(user(), approve(entry)))
  assert.throws(() => previousStore.propose(draft(), 'agent'))
  assert.deepEqual(previousRegistry.list(), [])
  assert.deepEqual(oldStore.history(entry), [])
  assert.equal((await p.open(moved)).history(entry).length, 1)
  assert.equal(await p.bind(moved), id)
  await assert.rejects(p.confirmRelink(user(), moved, code))
})

test('E5: expiry and reselection invalidate previews, unrelated candidates do not', t => {
  const { open, person, advance } = fixture(t)
  const b = open()
  const { ids, batchId } = b.seed(person(), [
    { ...draft(), evidenceRefs: [{ path: 'a.ts', commit: 'd'.repeat(40) }] },
  ])
  const select = selected => b.preview(person(), { action: 'batch', batchId, selected }).code
  const first = select(ids)
  const second = select([])
  assert.throws(() => b.confirm(person(), first))
  advance(120001)
  assert.throws(() => b.confirm(person(), second))
  const third = select([])
  b.propose(draft('unrelated update'), 'agent')
  b.confirm(person(), third)
  assert.throws(() => b.confirm(person(), third))
  assert.equal(b.history(ids[0]).at(-1).status, 'rejected')
})

test('E7: failed durable write does not publish confirmation', t => {
  const { open, person, file } = fixture(t)
  const b = open()
  const id = b.propose(draft(), 'agent')
  renameSync(file, file + '.saved')
  mkdirSync(file)
  assert.throws(() => b.change(person(), approve(id)))
  assert.equal(b.status, 'read_only')
  assert.deepEqual(b.history(id), [])
  assert.equal(JSON.parse(readFileSync(file + '.saved')).entries.at(-1).status, 'pending')
  assert.deepEqual(b.eligible({ branch: 'main' }), [])
})

test('E7: purge failure fences the project until cleanup succeeds on restart', t => {
  const { open, person, file } = fixture(t)
  const b = open()
  const id = b.propose(draft(), 'agent')
  const keep = b.propose(draft('unrelated'), 'agent')
  const { code } = b.preview(person(), { action: 'purge', id, revision: 1 })
  const blocked = file + '.corrupt-123'
  mkdirSync(blocked)
  assert.throws(() => b.confirm(person(), code))
  assert.equal(b.status, 'purge_pending')
  assert.throws(() => b.propose(draft(), 'agent'))
  assert.deepEqual(open().history(keep), [])
  rmSync(blocked, { recursive: true })
  const resumed = open()
  assert.equal(resumed.status, 'ready')
  assert.deepEqual(resumed.history(id), [])
  assert.equal(resumed.history(keep).length, 1)
})

test('E8: explicit recovery review is required and expiry remains effective', t => {
  const { open, person, file, advance } = fixture(t)
  const b = open()
  const id = b.propose({ ...draft(), expiresAt: 500 }, 'agent')
  b.change(person(), approve(id))
  rmSync(file)
  const restored = open()
  assert.equal(restored.status, 'isolated')
  assert.throws(() => restored.propose(draft(), 'agent'))
  const { code } = restored.preview(person(), { action: 'recover' })
  restored.confirm(person(), code)
  assert.equal(restored.eligible({ branch: 'main' }).length, 1)
  advance(1000)
  assert.deepEqual(restored.eligible({ branch: 'main' }), [])
})

test('review: purging a reviewed seed invalidates that batch but leaves unrelated selections intact', t => {
  const { open, person } = fixture(t)
  const b = open()
  const seed = name => b.seed(person(), [{ ...draft(name), evidenceRefs: [{ commit: 'c'.repeat(40), path: 'src/a.ts' }] }])
  const a = seed('keep')
  const other = seed('remove')
  const review = (batch, sessionId) => b.preview(person({ sessionId }), {
    action: 'batch', batchId: batch.batchId, selected: batch.ids,
  }).code
  const keep = review(a, 's1')
  const stale = review(other, 's2')
  const { code } = b.preview(person(), { action: 'purge', id: other.ids[0], revision: 1 })
  b.confirm(person(), code)
  assert.throws(() => b.confirm(person({ sessionId: 's2' }), stale))
  b.confirm(person({ sessionId: 's1' }), keep)
  assert.deepEqual(b.eligible({ branch: 'main' }).map(e => e.body), ['keep'])
})

test('review: purge while isolated, preserve unrelated generations and cover migration copies', t => {
  const { open, person, file, root, projectId } = fixture(t)
  const b = open()
  b.propose(draft('retain'), 'worker')
  const unrelated = readFileSync(file)
  const id = b.propose(draft('purge me'), 'worker')
  const sample = readFileSync(file)
  rmSync(file)
  const isolated = open()
  const dir = join(root, projectId)
  writeFileSync(join(dir, 'brain.v1-123.json'), sample)
  writeFileSync(join(dir, 'brain.v1.json'), sample)
  writeFileSync(file + '.corrupt-99', unrelated)
  const generations = join(dir, 'brain-backups')
  const before = join(generations, 'brain-before.json')
  const after = join(generations, 'brain-after.json')
  writeFileSync(before, unrelated)
  writeFileSync(after, sample)
  const { code } = isolated.preview(person(), { action: 'purge', id, revision: 1 })
  isolated.confirm(person(), code)
  assert.deepEqual(readFileSync(before), unrelated)
  assert.ok(!existsSync(after))
  assert.equal(open().status, 'isolated')
  assert.deepEqual(readFileSync(file + '.corrupt-99'), unrelated)
  assert.ok(!existsSync(join(dir, 'brain.v1.json')))
  assert.ok(!existsSync(join(dir, 'brain.v1-123.json')))
})

test('review: orphaned journal without any snapshots completes and interrupted cleanup retries in process', t => {
  const { open, root, projectId } = fixture(t)
  const dir = join(root, projectId)
  mkdirSync(dir)
  const marker = join(dir, 'purge.json')
  writeFileSync(marker, JSON.stringify({ id: projectId }))
  const blocked = join(dir, 'brain.json.corrupt-88')
  mkdirSync(blocked)
  const b = open()
  assert.equal(b.status, 'purge_pending')
  rmSync(blocked, { recursive: true })
  b.retryPurge()
  assert.equal(b.status, 'ready')
  assert.ok(!existsSync(marker))
})

test('review: credential detector allows documentation but rejects high confidence patterns', t => {
  const b = fixture(t).open()
  for (const text of ['Use Bearer auth on the loopback control plane', 'token: string', 'sk-learn-pipeline', 'password = prompt each time']) {
    b.propose(draft(text), 'agent')
  }
  for (const text of ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signature1234', 'AKIA' + 'B'.repeat(16), 'glpat-' + 'c'.repeat(20)]) {
    assert.throws(() => b.propose(draft(text), 'agent'), /brain_credential_rejected/)
  }
})

test('review: registry backup requires explicit review before any project becomes available', async t => {
  const { root, options, person } = fixture(t)
  execFileSync('git', ['init', '-q', 'repo'], { cwd: root })
  const data = join(root, 'data')
  const cwd = join(root, 'repo')
  const projectId = await new BrainProjects(data, options).bind(cwd)
  rmSync(join(data, 'projects.json'))
  assert.equal(new BrainProjects(data, options).status, 'isolated')
  const registry = new BrainProjects(data, options)
  assert.equal(registry.status, 'isolated')
  assert.equal(await registry.bind(cwd), null)
  const user = () => person({ projectId })
  const preview = registry.previewRecovery(user())
  assert.equal(preview.projects[0].projectId, projectId)
  assert.throws(() => registry.confirmRecovery(person({ projectId, role: 'member' }), preview.code))
  registry.confirmRecovery(user(), preview.code)
  assert.equal(await new BrainProjects(data, options).bind(cwd), projectId)
})

test('review: empty clone can be retired, target writes block relink, unrelated activity does not', async t => {
  const { root, options, person, advance } = fixture(t)
  for (const name of ['original', 'copy', 'other']) execFileSync('git', ['init', '-q', name], { cwd: root })
  const registry = new BrainProjects(join(root, 'data'), options)
  const original = join(root, 'original')
  const target = join(root, 'copy')
  const projectId = await registry.bind(original)
  const submit = () => person({ projectId })
  const old = await registry.open(target)
  const preview = await registry.previewRelink(submit(), target)
  assert.ok(preview.warning)
  advance(61_000)
  await registry.bind(original)
  await registry.bind(join(root, 'other'))
  await registry.confirmRelink(submit(), target, preview.code)
  assert.equal(await registry.bind(target), projectId)
  assert.throws(() => old.propose(draft(), 'agent'))
  const next = await registry.previewRelink(submit(), join(root, 'other'))
  const busy = await registry.open(join(root, 'other'))
  busy.propose(draft(), 'agent')
  await assert.rejects(registry.confirmRelink(submit(), join(root, 'other'), next.code))
})

test('review: candidate flags are inert, only reviewed promotion can raise rank, submissions are single use', t => {
  const { open, person } = fixture(t)
  const b = open()
  const rank = { hardConstraint: true, alwaysOn: true, priority: 100 }
  const id = b.propose({ ...draft(), ...rank, scope: {} }, 'agent')
  const other = b.propose(draft('other'), 'agent')
  const submission = person()
  b.change(submission, approve(id))
  assert.throws(() => open().change(submission, approve(other)), /brain_submission_used/)
  const low = { hardConstraint: false, alwaysOn: false, priority: 0 }
  assert.deepEqual(b.eligible({})[0], { ...b.eligible({})[0], ...low })
  const op = { action: 'rank', id, revision: 2, ...rank }
  assert.throws(() => b.change(person(), op))
  assert.throws(() => b.preview(person({ role: 'member' }), op))
  assert.throws(() => b.preview(person(), { ...op, priority: 110 }), /brain_invalid_preview/)
  const preview = b.preview(person(), op)
  b.confirm(person(), preview.code)
  assert.equal(b.eligible({})[0].priority, 100)
  b.change(person(), { action: 'rank', id, revision: 3, ...low })
  assert.equal(b.eligible({})[0].alwaysOn, false)
})

test('E8: a broken revision chain cannot silently reactivate a superseded decision', t => {
  const { open, file, person } = fixture(t)
  const b = open()
  const id = b.propose(draft(), 'agent')
  b.change(person(), approve(id))
  b.change(person(), { action: 'edit', id, revision: 2, body: 'revised' })
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(open().eligible({ branch: 'main' })[0].body, 'revised')
  raw.entries.at(-1).supersedes = 1
  writeFileSync(file, JSON.stringify(raw))
  const recovered = open()
  assert.equal(recovered.status, 'isolated')
  assert.deepEqual(recovered.eligible({ branch: 'main' }), [])
})

test('E5: an unrelated update preserves a preview but a change to its target invalidates it', t => {
  const { open, person } = fixture(t)
  const b = open()
  const id = b.propose(draft(), 'agent')
  b.change(person(), approve(id))
  const { code } = b.preview(person(), { action: 'purge', id, revision: 2 })
  b.change(person(), { action: 'edit', id, revision: 2, body: 'keep' })
  assert.throws(() => b.confirm(person(), code), /brain_stale/)
  assert.equal(b.history(id).at(-1).body, 'keep')
})

test('E7: a stale handle cannot resurrect a purged record or overwrite a newer schema', t => {
  const { open, person, file } = fixture(t)
  const first = open()
  const id = first.propose(draft(), 'agent')
  first.change(person(), approve(id))
  const stale = open()
  const { code } = first.preview(person(), { action: 'purge', id, revision: 2 })
  first.confirm(person(), code)
  assert.deepEqual(stale.eligible({ branch: 'main' }), [])
  assert.deepEqual(stale.history(id), [])
  assert.throws(() => stale.propose(draft('new'), 'agent'))
  assert.deepEqual(open().history(id), [])
  writeFileSync(file, '{"version":99}')
  assert.throws(() => first.propose(draft('new'), 'agent'))
  assert.equal(readFileSync(file, 'utf8'), '{"version":99}')
})

test('E5/E8: a queued approval cannot be replayed after restoring an older pending candidate', t => {
  const { open, person, file } = fixture(t)
  const b = open()
  const id = b.propose(draft(), 'agent')
  const copy = readFileSync(file)
  const old = person()
  b.change(old, approve(id))
  b.change(person(), { action: 'revoke', id, revision: 2 })
  writeFileSync(file + '.bak', copy)
  rmSync(file)
  const recovered = open()
  const { code } = recovered.preview(person(), { action: 'recover' })
  recovered.confirm(person(), code)
  const restarted = open()
  assert.throws(() => restarted.change(old, approve(id)))
  assert.equal(restarted.history(id).at(-1).status, 'pending')
})

test('E5: deduplication distinguishes scope and evidence; unrelated proposals do not cancel a review', t => {
  const { open, person } = fixture(t)
  const b = open()
  const id = b.propose(draft(), 'agent')
  const other = b.propose({ ...draft(), scope: { branch: 'dev' } }, 'agent')
  assert.notEqual(other, id)
  assert.notEqual(b.propose({ ...draft(), evidenceRefs: [{ commit: 'a'.repeat(40), path: 'x' }] }, 'agent'), id)
  assert.throws(() => b.propose({ ...draft(), kind: 'pointer' }, 'agent'))
  assert.notEqual(b.propose({ ...draft(), expiresAt: 500 }, 'agent'), id)
  b.change(person(), approve(id))
  const { code } = b.preview(person(), { action: 'expand', id, revision: 2, scope: {} })
  b.propose(draft('another independent item'), 'worker')
  b.confirm(person(), code)
  assert.equal(b.eligible({}).length, 1)
})

test('E7: credential assignments in title, tags and source metadata are rejected without echo', t => {
  const { open, file } = fixture(t)
  const b = open()
  for (const patch of [{ title: 'OPENAI_API_KEY=private-value' }, { tags: ['GITHUB_TOKEN=private-value'] },
    { sourceId: 'client_secret: private-value' }]) {
    assert.throws(() => b.propose({ ...draft(), ...patch }, 'worker'), /^Error: brain_credential_rejected$/)
  }
  assert.ok(!existsSync(file))
})

test('E7: purge removes torn replicas that hold the body before the id', t => {
  const { open, person, file, root, projectId } = fixture(t)
  const b = open()
  const id = b.propose(draft('torn rationale'), 'agent')
  const raw = readFileSync(file, 'utf8')
  const torn = raw.slice(0, raw.indexOf('"id"'))
  assert.ok(torn.includes('torn rationale') && !torn.includes(id))
  const dir = join(root, projectId)
  mkdirSync(join(dir, 'brain-backups'), { recursive: true })
  for (const name of ['brain.json.1.2.torn.tmp', 'brain.json.corrupt-7', join('brain-backups', 'brain-2026-01-01T00-00-00-000Z-0009.json')]) {
    writeFileSync(join(dir, name), torn)
  }
  const unrelated = join(dir, 'brain.json.corrupt-8')
  writeFileSync(unrelated, JSON.stringify({ version: 1, projectId, revision: 0, isolated: false, entries: [] }))
  const { code } = b.preview(person(), { action: 'purge', id, revision: 1 })
  b.confirm(person(), code)
  assert.equal(b.status, 'ready')
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (f.isFile()) assert.ok(!readFileSync(join(f.parentPath, f.name), 'utf8').includes('torn rationale'), f.name)
  }
  assert.ok(existsSync(unrelated))
})

test('E7: credential detection rejects special-character values and keeps code-like prose', t => {
  const { open } = fixture(t)
  const b = open()
  for (const body of ['password=P@ssw0rd#2024!xyz', 'DB_PASSWORD: "Tr0ub4dor&3horse"', 'api_key=$ecretValue123456',
    'sk_live_' + 'a'.repeat(24), 'token=abcdef123456']) {
    assert.throws(() => b.propose(draft(body), 'worker'), /^Error: brain_credential_rejected$/, body)
  }
  for (const body of ['password = prompt each time', 'Use Bearer auth on the loopback control plane',
    'Rejected: pass token: string through the MCP args', 'token: Promise<string>', 'password: z.string()',
    'max_token=4096', 'Adopt sk-learn-pipeline for eval']) {
    assert.ok(b.propose(draft(body), 'worker'), body)
  }
})

test('review: person can re-propose after reject or revoke while keeping agent dedupe', t => {
  const { open, person } = fixture(t)
  const b = open()
  const first = b.proposeDecision(person(), 'No Tailwind', 'Keep plain CSS')
  assert.equal(b.proposeDecision(person(), 'No Tailwind', 'Keep plain CSS'), first)
  b.change(person(), { action: 'reject', id: first, revision: 1 })
  const second = b.proposeDecision(person(), 'No Tailwind', 'Keep plain CSS')
  assert.notEqual(second, first)
  b.change(person(), { action: 'approve', id: second, revision: 1 })
  b.change(person(), { action: 'revoke', id: second, revision: 2 })
  const third = b.proposeDecision(person(), 'No Tailwind', 'Keep plain CSS')
  assert.notEqual(third, second)
  assert.equal(b.history(third).at(-1).status, 'pending')
  const agentId = b.propose(draft('agent idea'), 'worker')
  b.change(person(), { action: 'reject', id: agentId, revision: 1 })
  assert.equal(b.propose(draft('agent idea'), 'worker'), agentId)
})

test('review: transient primary write failure during purge stays purge_pending and recovers via retryPurge', t => {
  const { open, person, file } = fixture(t)
  const b = open()
  const id = b.propose(draft('sensitive rationale'), 'worker')
  const keep = b.propose(draft('keep me'), 'worker')
  const { code } = b.preview(person(), { action: 'purge', id, revision: 1 })
  const origFlush = b.db.repo.flushSync.bind(b.db.repo)
  let failOnce = true
  b.db.repo.flushSync = () => {
    if (failOnce) {
      failOnce = false
      throw new Error('EBUSY')
    }
    return origFlush()
  }
  assert.throws(() => b.confirm(person(), code), /EBUSY/)
  assert.equal(b.status, 'purge_pending')
  assert.deepEqual(b.history(keep), [])
  b.retryPurge()
  assert.equal(b.status, 'ready')
  assert.deepEqual(b.history(id), [])
  assert.equal(b.history(keep).length, 1)
  assert.ok(!readFileSync(file, 'utf8').includes('sensitive rationale'))
})
