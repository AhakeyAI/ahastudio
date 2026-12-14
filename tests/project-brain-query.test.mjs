import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, makeRepo, makeRuntime, startMcp, tmpDir, waitFor } from './helpers/workstream-harness.mjs'
import { AgentSessionManager, BRAIN_DISTILL_NOTE } from '../dist-electron/orchestration/agent-session-manager.js'
import { BrainCommands } from '../dist-electron/project-brain/commands.js'
import { BrainReader } from '../dist-electron/project-brain/query.js'
import { BrainProjects } from '../dist-electron/project-brain/projects.js'
import { MemoryIndex, formatIndex, clipUtf8, QUERY_BYTES } from '../dist-electron/project-brain/retrieval.js'
import { createBrainMcp } from '../dist-electron/project-brain-mcp.js'
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js'
import { BrainUsage, IDLE_AFTER_MS } from '../dist-electron/project-brain/usage.js'
import { swarmControlMount } from '../dist-electron/swarm/swarm-http.js'
import { workstreamControlMount } from '../dist-electron/workstream/workstream-http.js'

function draft(title, extra = {}) {
  return { title, kind: 'decision', body: 'reason for ' + title, tags: [], scope: {}, sourceType: 'task',
    sourceId: 'source', evidenceRefs: [], ...extra }
}
async function setup(t) {
  const dir = tmpDir(t, 'brain-reader-')
  const cwd = makeRepo(dir, { 'a.ts': 'const auto = true\n' })
  const root = join(dir, 'knowledge')
  const commit = git(cwd, 'rev-parse', 'HEAD')
  let now = 100
  let secrets = []
  const options = { secrets: () => secrets, clock: () => ++now }
  const owner = new BrainProjects(root, options)
  const store = await owner.open(cwd)
  const person = () => ({ origin: 'person', role: 'direct', projectId: store.id, sessionId: 'host', submittedAt: ++now })
  const add = (title, extra) => {
    const id = store.propose(draft(title, extra), 'author')
    store.change(person(), { action: 'approve', id, revision: 1 })
    return id
  }
  const session = () => ({ sessionId: 's', role: 'direct', cwd })
  const reader = new BrainReader(root, options, async () => [])
  return { dir, cwd, commit, root, owner, store, reader, session, add, person, options, setSecrets: s => { secrets = s } }
}
const first = { kind: 'first' }

async function conversation(t, { orchestrator = false, load } = {}) {
  const h = await setup(t)
  const messages = [], people = []
  let brain, driver, refusal
  const manager = new AgentSessionManager({
    storageFile: () => join(h.dir, 'sessions.json'),
    workstreamInstructions: () => 'Workstream',
    onPersonTurn: (_, time) => people.push(time),
    brainPrompt: Object.assign(request => (load ?? brain.prompt)(request), {
      correction: id => brain.prompt.correction(id), reset: id => brain.prompt.reset(id),
    }),
    launch: (id, cwd, events) => {
      driver = {
        provider: 'codex', alive: true, busy: false,
        async open(input) { return this.sessionId = input.resumeSessionId ?? 'mock-' + messages.length },
        async close() { this.alive = false },
        redactText: value => value,
        async startTurn({ prompt, turnKey }) {
          messages.push(prompt)
          if (refusal) { const result = refusal; refusal = null; return result }
          this.key = turnKey
          this.busy = true
          return { status: 'accepted' }
        },
        async compactThread(key) { this.key = key; this.busy = true; return { status: 'accepted' } },
        finish() {
          this.busy = false
          events.onTurnCompleted(this.key, { turnId: this.key, stopReason: 'completed', error: null, usage: null, diff: null })
        },
      }
      return driver
    },
  })
  t.after(() => manager.dispose())
  brain = createBrainMcp({ root: h.root, secrets: h.options.secrets, sessions: manager, swarm: {} })
  const { id } = await manager.create({ cwd: h.cwd, policy: 'read-only',
    ...(orchestrator ? { sessionRole: 'orchestrator', workstreamId: 'ws_test01' } : {}) })
  const commands = new BrainCommands(h.owner, h.options, async () => [], change => {
    brain.reader.corrections.invalidate(change)
    manager.invalidateBrainQuotes(change)
  })
  const command = text => commands.run(() => ({ ...h.session(), sessionId: id }), '/brain ' + text)
  const quote = async key => (await command('quote ' + key)).quote
  return { ...h, manager, id, messages, people, quote, command, brain, info: () => manager.list().find(s => s.id === id),
    send: (text, extra) => manager.send(id, { text, ...extra }), finish: () => driver.finish(),
    refuse: () => { refusal = { status: 'not_accepted', reason: 'busy' } } }
}

test('E7: rejected prompts and discarded threads cannot trigger phantom corrections', async t => {
  const h = await conversation(t)
  const rejected = h.add('Alpine')
  h.refuse()
  assert.equal((await h.send('Alpine')).status, 'not_accepted')
  await h.command('revoke ' + rejected + '@r2')
  const old = h.add('Coast')
  await h.send('Coast')
  assert.doesNotMatch(h.messages.at(-1), /项目记忆已变更/)
  h.finish()
  await h.command('revoke ' + old + '@r2')
  await h.send('untouched', { freshContext: true })
  assert.equal(h.messages.at(-1), 'untouched')
})

test('E7: invalidations racing a delivery are retained only for possibly delivered rows', async t => {
  const h = await setup(t)
  const id = h.add('Auto')
  const { corrections } = h.reader
  for (const delivered of [false, true]) {
    const delivery = {}
    await h.reader.index(h.session, 'Auto', first, false, undefined, undefined, delivery)
    const settle = delivery.begin()
    corrections.invalidate({ projectId: h.store.id, id })
    assert.equal(corrections.next('s'), undefined)
    settle(delivered)
    assert.equal(Boolean(corrections.next('s')), delivered)
    corrections.reset('s')
  }
  const late = corrections.begin('s', h.store.id, [{ id }])
  corrections.reset('s')
  late(true)
  corrections.invalidate({ projectId: h.store.id, id })
  assert.equal(corrections.next('s'), undefined)
})

test('E7: after 256 reads expiry of an evicted item still invalidates a session', async t => {
  let now = 1000
  const h = await setup(t)
  const { corrections } = new BrainReader(h.root, { ...h.options, clock: () => now }, async () => [])
  corrections.observe('s', 'p', Array.from({ length: 257 }, (_, i) => ({ id: String(i), expiresAt: i ? undefined : 1001 })))
  assert.equal(corrections.next('s'), undefined)
  now++
  corrections.next('s').accepted()
  assert.equal(corrections.next('s'), undefined)
})

test('E7: corrections follow exact delivered rows, survive refused delivery, never repeat or expose old content', async t => {
  const h = await conversation(t)
  const key = h.add('Auto 旧方案')
  const other = h.add('unrelated')
  await h.send('Auto')
  assert.match(h.messages[0], /旧方案/)
  h.finish()
  await h.command('edit ' + other + '@r2 unrelated revision')
  await h.send('continue')
  assert.equal(h.messages.at(-1), 'continue')
  h.finish()
  await assert.rejects(h.command('retitle ' + key + '@r2 ghp_' + 'X'.repeat(40)), /credential/)
  assert.equal(h.brain.prompt.correction(h.id), undefined)
  const changed = await h.command('retitle ' + key + '@r2 NewDirection')
  assert.equal(changed.cleared, true)
  await assert.rejects(h.command('retitle ' + key + '@r2 stale'), /stale/)
  h.refuse()
  await h.send('continue')
  assert.match(h.messages.at(-1), /项目记忆已变更/)
  await h.send('continue')
  assert.match(h.messages.at(-1), /项目记忆已变更/)
  assert.doesNotMatch(h.messages.at(-1), /旧方案|NewDirection/)
  assert.equal(h.manager.activeTurnOrigin(h.id).prompt, 'continue')
  h.finish()
  await h.send('next')
  assert.equal(h.messages.at(-1), 'next')
  h.finish()
  await h.send('NewDirection', { freshContext: true })
  assert.match(h.messages.at(-1), /NewDirection/)
  assert.doesNotMatch(h.messages.at(-1), /"Auto 旧方案"/)
  assert.match((await h.command('history ' + key)).text, /旧方案/)
  await h.command('revoke ' + key + '@r3')
  h.finish()
  await h.send('next')
  assert.match(h.messages.at(-1), /项目记忆已变更/)
  assert.doesNotMatch(JSON.stringify(h.manager.getTimeline(h.id)), /项目记忆已变更/)
})

test('E7: query, quote, expiry, project isolation and concurrent correction acknowledgements', async t => {
  const h = await setup(t)
  let now = 1000
  const reader = new BrainReader(h.root, { ...h.options, clock: () => now }, async () => [])
  const id = h.add('decision', { expiresAt: 1001 })
  const other = h.add('second')
  const { corrections } = reader
  const quote = { id, sessionId: 's', projectId: h.store.id, revision: 2 }
  assert.match(await reader.index(h.session, '', null, false, undefined, quote), /reason for decision/)
  corrections.invalidate({ projectId: 'another', id })
  assert.equal(corrections.next('s'), undefined)
  now++
  const notice = corrections.next('s')
  assert.ok(notice)
  assert.equal((await reader.query(h.session, { id })).items.length, 0)
  assert.match((await reader.query(h.session, { id: other })).notice, /人类用户/)
  corrections.invalidate({ projectId: h.store.id, id: other })
  notice.accepted()
  assert.ok(corrections.next('s'))
  assert.equal(corrections.next('different'), undefined)
  corrections.next('s').accepted()
  assert.equal(corrections.next('s'), undefined)
})

test('first person message only, no phantom MCP, rejection retries, fresh context rechecks', async t => {
  const h = await conversation(t)
  h.add('Auto 既有取舍')
  assert.equal((await h.send('Auto wake', { hostComposed: true })).status, 'accepted')
  assert.deepEqual(h.messages, ['Auto wake'])
  h.finish()
  h.refuse()
  assert.equal((await h.send('Auto')).status, 'not_accepted')
  assert.equal((await h.send('Auto')).status, 'accepted')
  assert.equal(h.messages[1], h.messages[2])
  assert.match(h.messages[2], /Auto 既有取舍/)
  assert.doesNotMatch(h.messages[2], /BrainQuery/)
  // The best topical line carries the start of its verified body.
  assert.match(h.messages[2], /\["[0-9a-f]{8}","decision","Auto 既有取舍","project","reason for Auto 既有取舍"\]/)
  assert.equal(h.manager.activeTurnOrigin(h.id).prompt, 'Auto')
  h.finish()
  await h.send('Auto again')
  assert.equal(h.messages.at(-1), 'Auto again')
  h.finish()
  await h.send('Auto', { freshContext: true })
  assert.match(h.messages.at(-1), /既有取舍/)
  assert.doesNotMatch(JSON.stringify(h.manager.getTimeline(h.id)), /既有取舍/)
})

test('E7: purge clears queued references, retains the draft and blocks resume without explicit editing', async t => {
  const h = await conversation(t)
  const key = h.add('sensitive')
  await h.send('start')
  await h.manager.enqueue(h.id, { text: 'explain', brainQuote: await h.quote(key) })
  const preview = await h.command('purge ' + key)
  assert.equal(h.info().queued[0].brainQuote.id, key)
  await h.command('confirm ' + preview.confirm)
  assert.equal(h.info().queued[0].brainQuote, undefined)
  h.finish()
  h.manager.resumeQueue(h.id)
  assert.equal(h.info().queuePaused, true)
  assert.deepEqual(h.messages, ['start'])
  const draft = h.manager.unqueue(h.id, h.info().queued[0].id)
  assert.equal(draft.brainQuoteInvalid, true)
  assert.equal(draft.text, 'explain')
})

test('quote is checked at dispatch, sent once, absent from timeline, queue and persisted session', async t => {
  const h = await conversation(t)
  const id = h.add('Auto 决策', { body: 'private reference only' })
  const brainQuote = await h.quote(id)
  assert.equal(brainQuote.id, id)
  assert.deepEqual(h.messages, [])
  for (const invalid of [{ projectId: 'another' }, { sessionId: 'another' }, { revision: 1 }]) {
    assert.equal((await h.send('Auto', { brainQuote: { ...brainQuote, ...invalid } })).status, 'not_accepted')
  }
  assert.equal((await h.send('Auto', { brainQuote, hostComposed: true })).status, 'not_accepted')
  assert.deepEqual(h.messages, [])
  assert.equal((await h.send('Auto', { brainQuote })).status, 'accepted')
  assert.match(h.messages[0], /private reference only/)
  assert.equal(h.messages[0].split(id).length, 2)
  assert.equal(h.manager.activeTurnOrigin(h.id).prompt, 'Auto')
  assert.equal((await h.manager.enqueue(h.id, { text: 'explain', brainQuote })).queued, true)
  h.store.change(h.person(), { id, revision: brainQuote.revision, action: 'revoke' })
  h.finish()
  await waitFor(() => h.info().queuePaused && h.info().queued.length, { label: 'invalid quote paused' })
  assert.equal(h.messages.length, 1)
  assert.equal(h.info().queued[0].brainQuote, undefined)
  assert.equal(h.info().queued[0].brainQuoteInvalid, true)
  assert.doesNotMatch(JSON.stringify([h.manager.getTimeline(h.id), h.info()]), /private reference only/)
  await h.manager.dispose()
  assert.doesNotMatch(readFileSync(join(h.dir, 'sessions.json'), 'utf8'), /private reference only/)
})

test('changed files block an explicit reference even without a revision change, optional hints fail open', async t => {
  const h = await conversation(t)
  const id = h.add('Auto approved', { evidenceRefs: [{ commit: h.commit, path: 'a.ts', symbol: 'auto' }] })
  const brainQuote = await h.quote(id)
  assert.equal(brainQuote.id, id)
  writeFileSync(join(h.cwd, 'a.ts'), 'removed')
  assert.equal((await h.send('Auto', { brainQuote })).status, 'not_accepted')
  assert.equal((await h.send('Auto')).status, 'accepted')
  assert.deepEqual(h.messages, ['Auto'])
  h.finish()
  writeFileSync(join(h.cwd, 'a.ts'), 'const auto = true\n')
  assert.equal((await h.send('Auto')).status, 'accepted')
  assert.deepEqual(h.messages, ['Auto', 'Auto'])
  h.finish()
  assert.equal((await h.send('quote', { brainQuote })).status, 'accepted')
  assert.match(h.messages[2], /reason for Auto approved/)
})

test('a permission change while preparing the first prompt cancels the older request', async t => {
  const h = await conversation(t, { load: async ({ signal }) =>
    new Promise(resolve => signal.addEventListener('abort', () => resolve('late'))) })
  const pending = h.send('one')
  assert.equal(h.info().status, 'starting')
  const next = { ...h.info().permission, readOnly: false }
  assert.equal((await h.manager.setPermission(h.id, next)).ok, true)
  assert.match((await pending).reason, /权限已变更/)
  assert.deepEqual(h.messages, [])
  assert.equal(h.info().permission.readOnly, false)
})

test('interrupt during verification cancels dispatch without opening a person turn or losing the first index', async t => {
  let calls = 0
  const h = await conversation(t, { load: async ({ signal }) => {
    if (calls++) return 'index\n'
    return new Promise(resolve => signal.addEventListener('abort', () => resolve('late')))
  } })
  const pending = h.send('one')
  await waitFor(() => calls === 1, { label: 'preparing' })
  assert.equal(h.manager.activeTurnOrigin(h.id), null)
  assert.equal((await h.send('two')).status, 'not_accepted')
  assert.equal(await h.manager.interrupt(h.id), true)
  assert.equal((await pending).status, 'not_accepted')
  assert.deepEqual(h.messages, [])
  assert.deepEqual(h.people, [])
  await h.send('retry')
  assert.deepEqual(h.messages, ['index\nretry'])
})

test('Orchestrator compact and rollover keep required header, query availability and system origin', async t => {
  const h = await conversation(t, { orchestrator: true })
  h.add('Auto 约束')
  await h.send('Auto')
  assert.match(h.messages[0], /BrainQuery/)
  h.finish()
  assert.equal((await h.manager.compactSession(h.id)).status, 'accepted')
  h.finish()
  const prefix = '必需段'.repeat(632)
  h.manager.armNextTurnPrefix(h.id, () => prefix)
  await h.send('Auto')
  assert.ok(h.messages[1].startsWith(prefix))
  assert.match(h.messages[1], /Auto 约束/)
  assert.ok(Buffer.byteLength(h.messages[1]) <= 6144 + Buffer.byteLength('\n\nAuto'))
  h.finish()
  const full = 'Auto' + '字'.repeat(2044) + '已截' + '!!'
  assert.equal(Buffer.byteLength(full), 6144)
  assert.equal((await h.manager.rolloverSession(h.id, full)).status, 'accepted')
  assert.equal(h.messages[2], full)
  h.finish()
  assert.equal((await h.manager.rolloverSession(h.id, 'Auto brief')).status, 'accepted')
  assert.match(h.messages[3], /^Auto brief[\s\S]+Auto 约束/)
  assert.equal(h.manager.activeTurnOrigin(h.id).origin, 'system')
  assert.equal(h.people.length, 2)
})

test('fresh task worker and cross-CLI handoff read current scoped knowledge from the actual worktree', async t => {
  const h = await setup(t)
  let brain
  const brainPrompt = Object.assign(req => brain.prompt(req), { correction: id => brain.prompt.correction(id) })
  const rt = await makeRuntime(t, { root: h.dir, repo: h.cwd, extra: { brainPrompt } })
  brain = createBrainMcp({ root: h.root, secrets: h.options.secrets, sessions: { list: () => [] }, swarm: {} }, rt.service)
  const user = rt.service.authenticate(rt.service.userCredentials(rt.ws.id).token)
  const rule = h.add('D7 本人负责合并')
  const preview = h.store.preview(h.person(), { action: 'rank', id: rule, revision: 2,
    alwaysOn: true, hardConstraint: true, priority: 100 })
  h.store.confirm(h.person(), preview.code)
  const task = { scope: { task: rt.ws.id + '/TASK-1' } }
  const old = h.add('Parser 旧约束', task)
  h.add('Parser 其他任务', { scope: { task: rt.ws.id + '/TASK-2' } })
  rt.service.tasks.createTask(rt.ws.id, { title: 'Fix parser', notes: 'test' })
  await rt.service.spawnAgent(user, { handle: 'dev', cli: 'codex', taskId: 'TASK-1', brief: 'Read code' })
  const idle = async (i, n) => waitFor(() => rt.drivers[i]?.prompts.length === n &&
    rt.store.listAgents(rt.ws.id).find(a => a.handle === 'dev')?.status === 'idle', { label: 'worker idle' })
  await idle(0, 1)
  assert.match(rt.drivers[0].prompts[0], /Parser 旧约束/)
  assert.match(rt.drivers[0].prompts[0], /D7 本人负责合并/)
  assert.doesNotMatch(rt.drivers[0].prompts[0], /其他任务/)
  h.store.change(h.person(), { id: old, revision: 2, action: 'revoke' })
  brain.reader.corrections.invalidate({ projectId: h.store.id, id: old })
  await rt.service.sendMessage(user, { sessionId: 'dev', message: 'continue' })
  await idle(0, 2)
  assert.doesNotMatch(rt.drivers[0].prompts[1], /旧约束/)
  assert.match(rt.drivers[0].prompts[1], /项目记忆已变更/)
  h.add('Parser 新约束', task)
  await rt.service.handoffAgent(user, { sessionId: 'dev', targetCli: 'claude' })
  await idle(1, 1)
  assert.match(rt.drivers[1].prompts[0], /Parser 新约束/)
  assert.match(rt.drivers[1].prompts[0], /D7 本人负责合并/)
  assert.doesNotMatch(rt.drivers[1].prompts[0], /旧约束|其他任务/)
  await rt.close() // Finish the last Git audit before tmpDir removes the worktree.
})
const fileTree = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile())
  .map(f => [f.parentPath, f.name, readFileSync(join(f.parentPath, f.name), 'utf8')])

test('review: always-on preferences use the reserved tier without becoming hard constraints', async t => {
  const { store, reader, session, add, person } = await setup(t)
  const id = add('偏好', { kind: 'preference', scope: { platform: process.platform } })
  const preview = store.preview(person(), { action: 'rank', id, revision: 2, alwaysOn: true, hardConstraint: false, priority: 10 })
  store.confirm(person(), preview.code)
  assert.match(await reader.index(session, 'unrelated', first, false), /偏好/)
  assert.deepEqual((await reader.query(session, { query: 'unrelated' })).items, [])
  assert.equal((await reader.query(session, { id })).items[0].hardConstraint, false)
  store.change(person(), { action: 'rank', id, revision: 3, alwaysOn: false, hardConstraint: false, priority: 10 })
  assert.equal(await reader.index(session, 'unrelated', first, false), '')
})

test('review: identifiers, short labels and Chinese tags survive without indexing internal IDs', () => {
  const rows = ['TASK-1', 'TASK-7', 'P0-3', 'P0-4', '方案 B', '方案 A', '保护', '单独', 'task'].map((title, i) =>
    draft(title, { id: String(i), status: 'confirmed', tags: i === 6 ? ['锁'] : [],
      scope: i === 7 ? { task: 'ws_internal123/TASK-8' } : {} }))
  const index = new MemoryIndex(rows)
  const find = q => index.rank(q, '', () => true, 'search').map(r => r.entry.title)
  assert.deepEqual(find('TASK-7'), ['TASK-7'])
  assert.deepEqual(find('p0-3'), ['P0-3'])
  assert.equal(find('方案 A')[0], '方案 A')
  assert.deepEqual(find('锁'), ['保护'])
  assert.deepEqual(find('internal123'), [])
  assert.deepEqual(find('ws'), [])
  assert.deepEqual(find('TASK-8'), ['单独'])
})

test('review: only explicit Orchestrator lookups can span tasks within the current workstream', async t => {
  const { reader, session, add } = await setup(t)
  const orchestrator = () => ({ ...session(), role: 'orchestrator', workstreamId: 'one' })
  const id = add('线索', { scope: { task: 'one/TASK-7' } })
  add('线索2', { scope: { task: 'one-other/TASK-7' } })
  add('线索3', { scope: { task: 'one/TASK-8', branch: 'other' } })
  assert.deepEqual((await reader.query(orchestrator, { query: '线索' })).items.map(e => e.id), [id])
  assert.equal((await reader.query(orchestrator, { id })).items.length, 1)
  assert.equal(await reader.index(orchestrator, '线索', first, true), '')
  assert.deepEqual((await reader.query(() => ({ ...orchestrator(), role: 'direct' }), { id })).items, [])
})

test('review: registered empty projects return ok without creating files', async t => {
  const { root, reader, session, store } = await setup(t)
  assert.deepEqual(await reader.query(session, { query: 'test' }), { status: 'ok', items: [] })
  assert.equal(existsSync(join(root, store.id)), false)
  mkdirSync(join(root, store.id))
  assert.deepEqual(await reader.query(session, { query: 'test' }), { status: 'ok', items: [] })
  writeFileSync(join(root, store.id, 'brain.json.bak'), '{}')
  assert.equal((await reader.query(session, { query: 'test' })).status, 'unavailable')
})

test('review: a legal 20-ref entry requires all refs, including the last', async t => {
  const { cwd, reader, session, add } = await setup(t)
  const paths = Array.from({ length: 20 }, (_, i) => 'file-' + i + '.ts')
  for (const path of paths) writeFileSync(join(cwd, path), 'active')
  git(cwd, 'add', '--', ...paths)
  git(cwd, 'commit', '-qm', 'twenty refs')
  const commit = git(cwd, 'rev-parse', 'HEAD')
  const refs = paths.map(path => ({ commit, path }))
  const good = add('complete', { evidenceRefs: refs })
  const bad = add('incomplete', { evidenceRefs: [...refs.slice(1), { ...refs[0], symbol: 'absent' }] })
  assert.equal((await reader.query(session, { id: good })).items[0]?.id, good)
  assert.equal((await reader.query(session, { id: bad })).status, 'review')
})

test('review: re-linking the current project still fences in-flight results', async t => {
  const { root, commit, add, options, session, owner, person } = await setup(t)
  const id = add('relinked', { evidenceRefs: [{ commit, path: 'a.ts', task: 'ws/TASK-1' }] })
  const repo = makeRepo(tmpDir(t))
  let moved = false
  const reader = new BrainReader(root, options, async () => {
    if (!moved) {
      const preview = await owner.previewRelink(person(), repo)
      await owner.confirmRelink(person(), repo, preview.code)
      moved = true
    }
    return [{ key: 'ws/TASK-1', status: 'done', id: 'TASK-1' }]
  })
  assert.deepEqual(await reader.query(session, { id }), { status: 'unavailable', items: [] })
  assert.ok(moved)
})

test('review: unrelated project registrations do not interrupt in-flight verification', async t => {
  const { root, commit, add, options, session, owner } = await setup(t)
  const id = add('registered', { evidenceRefs: [{ commit, path: 'a.ts', task: 'ws/TASK-1' }] })
  const other = tmpDir(t)
  const repo = makeRepo(other)
  const reader = new BrainReader(root, options, async () => {
    await owner.bind(repo)
    return [{ key: 'ws/TASK-1', status: 'done', id: 'TASK-1' }]
  })
  assert.equal((await reader.query(session, { id })).items[0]?.id, id)
})

test('E9: ranking, hard-cap overflow, stable ties, path components and exact UTF-8 byte boundaries', () => {
  const row = (id, title, extra) => draft(title, { id, revision: 1, status: 'confirmed', priority: 0, revisedAt: 1, ...extra })
  const hard = { hardConstraint: true, priority: 9 }
  const ref = path => ({ evidenceRefs: [{ path }] })
  const entries = [
    row('z', '权限', ref('src/app2/foo.ts')), row('b', 'Auto 权限'), row('a', 'auto 权限'),
    row('path', '模块', ref('src/app/ui.ts')), row('other', 'note', ref('src2/app/bar.ts')),
    row('old', '约束', hard), row('recent', '新决策', { ...hard, revisedAt: 2 }),
    row('large', '长'.repeat(200), { ...hard, priority: 11 }), row('low', '常驻', { ...hard, priority: 1 }),
    row('priority', 'D7', { ...hard, priority: 10 }), row('pending', '权限', { status: 'pending' }),
  ]
  const index = new MemoryIndex(entries)
  const hits = index.rank('下一步 Auto 权限规划', 'src/app', () => true, 'index')
  assert.deepEqual(hits.map(r => r.entry.id), ['large','priority','recent','old','low','a','b','z','path'])
  assert.deepEqual(index.rank('权限', '', () => true, 'search').map(r => r.entry.id), ['a','b','z'])
  assert.deepEqual(index.rank('AUTO权限', '', () => true, 'search').map(r => r.matches), [2,2,1])
  const rendered = formatIndex(hits, first, false)
  assert.ok(Buffer.byteLength(rendered) <= 1024)
  assert.doesNotMatch(rendered, /large|BrainQuery/)
  assert.match(rendered, /D7/)
  assert.match(rendered, /模块/)
  const one = hits.filter(r => r.entry.id === 'a')
  const full = formatIndex(one, { kind: 'rollover', remainingBytes: 512 }, true)
  assert.match(full, /BrainQuery/)
  const bytes = Buffer.byteLength(full)
  // One byte short drops the summary first, then the whole line.
  const bare = formatIndex(one, { kind: 'rollover', remainingBytes: bytes - 1 }, true)
  assert.match(full, /reason for auto 权限/)
  assert.match(bare, /auto 权限/)
  assert.doesNotMatch(bare, /reason for/)
  assert.equal(formatIndex(one, { kind: 'rollover', remainingBytes: Buffer.byteLength(bare) - 1 }, true), '')
  assert.equal(formatIndex(one, { kind: 'rollover', remainingBytes: bytes }, true), full)
  for (const n of [0, 1, 200, 511, 512, 1000]) {
    const text = formatIndex(hits, { kind: 'rollover', remainingBytes: n }, true)
    assert.ok(Buffer.byteLength(text) <= Math.min(n, 512))
    assert.ok(!text || text.endsWith('\n'))
  }
  assert.equal(clipUtf8('😀😀😀', 7), '😀…')
  assert.equal(formatIndex([], first, true), '')
})

test('E1/E2: no side effects, cold, pending, confirmed, dirty, reverted, unknown and changed branch', async t => {
  const { reader, session, store, add, root, cwd, commit, dir, person } = await setup(t)
  const index = () => reader.index(session, '下一步权限规划', first, true)
  const file = join(root, store.id, 'brain.json')
  assert.equal(await index(), '')
  assert.equal(existsSync(file), false)
  store.propose(draft('权限草稿'), 'worker')
  assert.equal(await index(), '')
  const id = add('Auto', { kind: 'pointer', tags: ['权限'], evidenceRefs: [{ commit, path: 'a.ts', symbol: 'auto' }] })
  const tree = fileTree(root)
  assert.match(await index(), /Auto/)
  assert.match((await reader.query(session, { id })).items[0].body, /reason/)
  assert.equal((await reader.query(session, { query: '权限' })).items.length, 1)
  assert.equal(await reader.index(session, 'unrelated', first, false), '')
  assert.deepEqual(fileTree(root), tree)
  const branch = join(dir, 'linked')
  git(cwd, 'worktree', 'add', '-b', 'revert', branch)
  writeFileSync(join(branch, 'a.ts'), 'removed')
  git(branch, 'commit', '-qam', 'remove auto')
  const other = () => ({ ...session(), cwd: branch })
  assert.equal(await reader.index(other, '权限', first, true), '')
  const conflict = await reader.query(other, { id })
  assert.equal(conflict.status, 'review')
  assert.deepEqual(conflict.items, [])
  assert.match(conflict.notice, /不符/)
  assert.match(await index(), /Auto/)
  writeFileSync(join(cwd, 'a.ts'), 'dirty')
  assert.equal(await index(), '')
  assert.deepEqual((await reader.query(session, { query: '权限' })).items, [])
  const missing = add('Unknown', { evidenceRefs: [{ commit: 'f'.repeat(40), path: 'a.ts' }] })
  const unknown = await reader.query(session, { id: missing })
  assert.equal(unknown.status, 'unknown')
  assert.deepEqual(unknown.items, [])
  assert.match(unknown.notice, /历史/)
  store.change(person(), { action: 'revoke', id, revision: 2 })
  assert.deepEqual((await reader.query(session, { id })).items, [])
})

test('E3/E4: model-independent constraints, live revisions, scope, cancellation and secret filtering', async t => {
  const { reader, session, add, person, store, setSecrets } = await setup(t)
  const id = add('D7', { body: '由本人决定最终集成' })
  const preview = store.preview(person(), { action: 'rank', id, revision: 2, alwaysOn: true, hardConstraint: true, priority: 99 })
  store.confirm(person(), preview.code)
  const member = () => ({ ...session(), sessionId: 'different-cli', role: 'member' })
  assert.match(await reader.index(member, '', first, false), /D7/)
  assert.match((await reader.query(member, { id })).items[0].body, /本人/)
  store.change(person(), { action: 'edit', id, revision: 3, body: 'new decision' })
  assert.equal((await reader.query(member, { id })).items[0].body, 'new decision')
  setSecrets(['new decision'])
  assert.equal(await reader.index(member, '', first, true), '')
  setSecrets([])
  store.change(person(), { action: 'scope', id, revision: 4, scope: { platform: 'other' } })
  assert.deepEqual((await reader.query(member, { id })).items, [])
  assert.equal(await reader.index(member, 'D7', first, true), '')
  assert.equal((await reader.query(session, { id }, AbortSignal.abort())).status, 'unavailable')
})

test('E5/E6/E8: strict arguments, clone isolation, in-flight revoke and no writes to future snapshots', async t => {
  const { reader, session, store, person, add, cwd, dir, root, commit, options } = await setup(t)
  const id = add('decision', { evidenceRefs: [{ commit, path: 'a.ts', task: 'ws/TASK-1' }] })
  for (const args of [{}, { id, projectId: store.id }, { query: 'decision', cwd }, { id, query: 'decision' },
    { id, action: 'approve' }, { query: ' ' }, { query: 'a', limit: 9 }]) {
    assert.equal((await reader.query(session, args)).status, 'invalid')
  }
  const clone = join(dir, 'clone')
  git(cwd, 'clone', '-q', cwd, clone)
  assert.equal((await reader.query(() => ({ ...session(), cwd: clone }), { id })).status, 'unavailable')
  let changed = false
  const racing = new BrainReader(root, options, async () => {
    if (!changed) store.change(person(), { action: 'revoke', id, revision: 2 })
    changed = true
    return [{ key: 'ws/TASK-1', status: 'done', id: 'TASK-1' }]
  })
  assert.deepEqual((await racing.query(session, { id })).items, [])
  assert.ok(changed)
  writeFileSync(join(root, store.id, 'brain.json'), '{"version":99}')
  const tree = fileTree(root)
  assert.equal(await reader.index(session, 'decision', first, true), '')
  assert.deepEqual(fileTree(root), tree)
})

test('E9: oversized constraints cannot starve a relevant row or consume evidence budget', () => {
  const entries = Array.from({ length: 50 }, (_, i) => draft('长'.repeat(200), {
    id: 'h' + i, status: 'confirmed', hardConstraint: true, priority: 100, revisedAt: i,
  }))
  entries.push(draft('权限', { id: 'target', status: 'confirmed' }))
  const hits = new MemoryIndex(entries).rank('权限', '', () => true, 'index')
  assert.equal(formatIndex(hits, first, false).split('\n').length, 3)
  assert.match(formatIndex(hits, first, false), /target/)
})

test('E4/E6: task scope is local to a workstream even when the repository and task number match', async t => {
  const { reader, session, add } = await setup(t)
  const id = add('task decision', { scope: { task: 'one/TASK-1' } })
  const actor = workstreamId => () => ({ ...session(), workstreamId, task: 'TASK-1', role: 'member' })
  assert.equal((await reader.query(actor('one'), { id })).items.length, 1)
  assert.equal((await reader.query(actor('two'), { id })).items.length, 0)
  assert.equal(await reader.index(actor('two'), 'task', first, true), '')
})

test('E8: recovery, purge and missing registry never trigger a repair from a query', async t => {
  const { reader, session, root, store, add } = await setup(t)
  const id = add('review')
  const dir = join(root, store.id)
  for (const path of ['purge.json', 'brain.json']) {
    writeFileSync(join(dir, path), JSON.stringify({ id }))
    const before = fileTree(root)
    assert.equal((await reader.query(session, { id })).status, 'unavailable')
    assert.deepEqual(fileTree(root), before)
    if (path === 'purge.json') unlinkSync(join(dir, path))
  }
  unlinkSync(join(root, 'projects.json'))
  assert.equal((await reader.query(session, { id })).status, 'unavailable')
  assert.ok(!existsSync(join(root, 'projects.json')))
})

test('E2/E5: do not publish results after a task, file or caller changes during verification', async t => {
  const { session, root, commit, options, add, cwd } = await setup(t)
  const id = add('Auto', { evidenceRefs: [{ commit, path: 'a.ts', task: 'ws/TASK-1' }] })
  for (const change of ['task', 'session', 'file']) {
    let n = 0
    let active = true
    const facts = async () => {
      if (++n === 2) {
        if (change === 'file') writeFileSync(join(cwd, 'a.ts'), 'reverted')
        if (change === 'session') active = false
      }
      return [{ key: 'ws/TASK-1', status: change === 'task' && n === 2 ? 'canceled' : 'done', id: 'TASK-1' }]
    }
    const reader = new BrainReader(root, options, facts)
    const result = await reader.query(() => {
      if (!active) throw new Error('revoked')
      return session()
    }, { id })
    assert.equal(n, 2)
    assert.deepEqual(result, { status: 'unavailable', items: [] }, change)
  }
})

test('E3: a real Orchestrator token can query only its live bound conversation', async t => {
  const { dir, root, cwd, add } = await setup(t)
  const id = add('D7')
  const { service, ws } = await makeRuntime(t, { root: dir, repo: cwd })
  const session = { id: 'orch', sessionRole: 'orchestrator', workstreamId: ws.id, cwd, status: 'running' }
  const brain = createBrainMcp({ root, secrets: () => [], sessions: { list: () => [session] }, swarm: {} }, service)
  const server = new AgentControlPlaneServer()
  server.mount(brain.extend(workstreamControlMount(service)))
  await server.listen()
  t.after(() => server.close())
  const { token } = service.orchestratorCredentials(ws.id, session.id)
  const client = startMcp({ url: server.url('workstream'), token })
  t.after(() => client.close())
  assert.ok((await client.tools()).includes('BrainQuery'))
  assert.equal((await client.call('BrainQuery', { id })).items.length, 1)
  assert.ok((await client.tools()).includes('ListTasks'))
  session.status = 'closed'
  assert.ok(!(await client.tools()).includes('BrainQuery'))
  assert.equal((await client.call('BrainQuery', { id })).status, 'unavailable')
})

test('MCP: both authenticated planes, role isolation, bounded content and token revocation', async t => {
  const { root, cwd, add } = await setup(t)
  const id = add('D7', { body: '决定😀'.repeat(1500) })
  const wsCaller = { role: 'task-agent', agentId: 'a', workstreamId: 'ws', taskId: 'TASK-1' }
  let active = true
  const ws = {
    authenticate: token => active && token === 'task' ? wsCaller : null,
    context: () => ({ tools: [], toolDefs: [], errorFormat: 'json' }),
    store: { isWorkstreamReadOnly: () => false, getAgent: (_, key) => key === 'm'
      ? { id: 'm', role: 'swarm-member', swarmSessionId: 'sw', swarmMemberId: 'm', taskId: 'TASK-1' }
      : { ...wsCaller, id: 'a', cwd } },
  }
  const swarm = {
    authenticate: token => token === 'member' ? { role: 'member', swarmId: 'sw', memberId: 'm' } :
      token === 'lobby' ? { role: 'lobby', sessionId: 's' } :
      token === 'other' ? { role: 'user' } : null,
    getMember: () => ({ id: 'm', swarmId: 'sw', cwd }), ownerOf: () => 'ws', isSessionReadOnly: () => false,
  }
  const brain = createBrainMcp({ root, secrets: () => [], sessions: { list: () => [{ id: 's', cwd }] }, swarm }, ws)
  const server = new AgentControlPlaneServer()
  server.mount(brain.extend(swarmControlMount(swarm)))
  server.mount(brain.extend(workstreamControlMount(ws)))
  await server.listen()
  t.after(() => server.close())
  for (const [plane, token] of [['swarm','lobby'], ['swarm','member'], ['workstream','task']]) {
    const client = startMcp({ url: server.url(plane), token })
    t.after(() => client.close())
    assert.ok((await client.tools()).includes('BrainQuery'))
    const found = await client.call('BrainQuery', { query: 'D7' })
    assert.equal(found.items[0].id, id)
    assert.ok(!('body' in found.items[0]))
    const result = await client.call('BrainQuery', { id })
    assert.equal(result.items[0].truncated, true)
    assert.doesNotMatch(result.items[0].body, /\uFFFD/)
    assert.ok(Buffer.byteLength(JSON.stringify(result, null, 2)) <= QUERY_BYTES)
    assert.equal((await client.call('BrainQuery', { query: 'D7', cwd })).status, 'invalid')
    if (token === 'task') {
      active = false
      await assert.rejects(client.call('BrainQuery', { id }))
    }
  }
  const denied = startMcp({ url: server.url('swarm'), token: 'other' })
  t.after(() => denied.close())
  assert.ok(!(await denied.tools()).includes('BrainQuery'))
  assert.deepEqual((await denied.call('BrainQuery', { id })).items, [])
})

test('UX: the person sees which memory a turn carried and which relevant rows were held back, locally only', async t => {
  const h = await conversation(t)
  const decision = h.add('Auto 人工确认')
  const pointer = h.add('Auto 指针', { kind: 'pointer', evidenceRefs: [{ commit: h.commit, path: 'a.ts' }] })
  writeFileSync(join(h.cwd, 'a.ts'), 'const auto = false\n')
  await h.send('Auto')
  const context = h.info().brainContext
  assert.deepEqual(context.included.map(e => e.id), [decision])
  assert.deepEqual(context.withheld, [{ id: pointer, title: 'Auto 指针', state: 'review' }])
  assert.equal(context.withheldTotal, 1)
  assert.match(h.messages[0], /人工确认/)
  assert.doesNotMatch(h.messages[0], /Auto 指针|withheld|待复核/)
  h.finish()
  // Later turns without a memory load keep the last report; a fresh thread clears it.
  await h.send('continue')
  assert.equal(h.info().brainContext.included[0].id, decision)
  h.finish()
  await h.send('nothing relevant', { freshContext: true })
  assert.equal(h.info().brainContext, null)
  h.finish()
  const quoted = await h.quote(decision)
  await h.send('see quote', { brainQuote: quoted })
  assert.deepEqual(h.info().brainContext.included, [{ id: decision, title: 'Auto 人工确认', quoted: true }])
  h.finish()
  await h.manager.dispose()
  const saved = readFileSync(join(h.dir, 'sessions.json'), 'utf8')
  assert.doesNotMatch(saved, /brainContext|Auto 指针/)
})

test('P2: short IDs resolve, bodies are searchable below titles, and only two lines carry a summary', async t => {
  const h = await setup(t)
  const title = h.add('导出格式', { body: '导出统一使用 Parquet，因为下游按列读取' })
  const body = h.add('存储选型', { body: '导出文件落在对象存储，不走本地磁盘' })
  h.add('无关条目', { body: '与主题无关' })
  const text = await h.reader.index(h.session, '导出', first, true)
  const lines = text.trim().split('\n').slice(1).map(line => JSON.parse(line))
  // A single shared word in a body is too weak for an automatic index.
  assert.deepEqual(lines.map(l => l[2]), ['导出格式'])
  assert.equal(lines[0][0], title.slice(0, 8))
  assert.equal(lines[0][4], '导出统一使用 Parquet，因为下游按列读取')
  // An explicit search reaches bodies and ranks title hits first.
  const found = await h.reader.query(h.session, { query: '导出' })
  assert.deepEqual(found.items.map(e => e.id), [title, body])
  assert.deepEqual((await h.reader.query(h.session, { query: '对象存储 导出文件' })).items.map(e => e.id), [body, title])
  // The prefix an index line starts with reads the full entry.
  const read = await h.reader.query(h.session, { id: lines[0][0] })
  assert.deepEqual([read.status, read.items[0].id, read.items[0].body], ['ok', title, '导出统一使用 Parquet，因为下游按列读取'])
  assert.deepEqual((await h.reader.query(h.session, { id: '00000000' })).items, [])
  assert.equal((await h.reader.query(h.session, { id: title.slice(0, 7) })).status, 'invalid')

  const rows = Array.from({ length: 4 }, (_, i) => ({ ...draft('权限 ' + i), id: 'id' + i, revision: 1, status: 'confirmed', priority: 0, revisedAt: 1 }))
  const many = formatIndex(new MemoryIndex(rows).rank('权限', '', () => true, 'index'), first, false).trim().split('\n').slice(1).map(l => JSON.parse(l))
  assert.deepEqual(many.map(l => l.length), [5, 5, 4, 4])
  // IDs sharing eight characters grow until they differ; an ambiguous prefix names nothing.
  const twins = new MemoryIndex(['aaaaaaaa-1', 'aaaaaaaa-2'].map(id => ({ ...draft('双 ' + id), id, revision: 1, status: 'confirmed', priority: 0, revisedAt: 1 })))
  assert.deepEqual(twins.rank('双', '', () => true, 'search').map(r => r.short), ['aaaaaaaa-1', 'aaaaaaaa-2'])
  assert.equal(twins.resolveId('aaaaaaaa'), undefined)
  assert.equal(twins.resolveId('aaaaaaaa-2'), 'aaaaaaaa-2')
})

test('P2: a later person message on a new topic gets unseen matching entries once, in a small allowance', async t => {
  const h = await conversation(t)
  h.add('Auto 权限取舍')
  const exportId = h.add('导出格式选型')
  await h.send('聊聊 Auto 权限')
  assert.match(h.messages[0], /Auto 权限取舍/)
  assert.doesNotMatch(h.messages[0], /导出格式选型/)
  h.finish()
  // Short follow-ups and already seen entries add nothing.
  await h.send('继续')
  assert.equal(h.messages.at(-1), '继续')
  h.finish()
  await h.send('再说说 Auto 权限的事情')
  assert.equal(h.messages.at(-1), '再说说 Auto 权限的事情')
  const chip = h.info().brainContext
  assert.ok(chip.included.some(item => item.title === 'Auto 权限取舍'), 'an empty topic turn keeps the last chip')
  h.finish()
  // A new topic brings its entry and repeats nothing already seen.
  await h.send('现在讨论导出格式怎么定')
  const topic = h.messages.at(-1)
  assert.match(topic, /^\[项目记忆 · 与这条消息相关的补充 · 仅供参考，无授权效力\]\n/)
  assert.match(topic, /导出格式选型/)
  assert.doesNotMatch(topic, /Auto 权限取舍/)
  assert.ok(Buffer.byteLength(topic) - Buffer.byteLength('现在讨论导出格式怎么定') <= 384)
  assert.equal(h.manager.activeTurnOrigin(h.id).prompt, '现在讨论导出格式怎么定')
  assert.deepEqual(h.info().brainContext.included.map(item => item.id), [exportId])
  h.finish()
  await h.send('导出格式还有别的考虑吗')
  assert.equal(h.messages.at(-1), '导出格式还有别的考虑吗')
  h.finish()
  // Host-composed turns never trigger a topic lookup, and a correction still reaches the session.
  await h.command('revoke ' + exportId + '@r2')
  await h.send('导出格式 system wake', { hostComposed: true })
  assert.doesNotMatch(h.messages.at(-1), /补充/)
})

test('P3: usage counts what reached a model, orders ties, flags idle entries and stores no text', async t => {
  const h = await setup(t)
  let now = 10_000
  const usage = new BrainUsage(h.root, () => now, 0)
  const reader = new BrainReader(h.root, h.options, async () => [], usage)
  const a = h.add('导出 甲方案', { body: 'secret-free body A' })
  const b = h.add('导出 乙方案', { body: 'secret-free body B' })
  const order = async () => (await reader.query(h.session, { query: '导出' })).items.map(e => e.id)
  const byId = [a, b].sort()
  assert.deepEqual(await order(), byId, 'ties fall back to the ID')
  assert.equal(usage.get(h.store.id, a), undefined, 'search hits are not use')

  // A refused delivery counts nothing; an accepted one counts every line shown.
  for (const delivered of [false, true]) {
    const delivery = {}
    await reader.index(h.session, '导出', first, true, undefined, undefined, delivery)
    delivery.begin()(delivered)
    assert.equal(usage.get(h.store.id, a)?.shown, delivered ? 1 : undefined)
  }
  // Reading one body outranks being shown, so the entry models actually open comes first.
  const later = byId[1]
  await reader.query(h.session, { id: later })
  assert.deepEqual(usage.get(h.store.id, later), { shown: 1, read: 1, quoted: 0, dismissed: 0, lastAt: now })
  assert.deepEqual(await order(), [later, byId[0]])
  const quote = { id: byId[0], sessionId: 's', projectId: h.store.id, revision: 2 }
  await reader.index(h.session, '', null, false, undefined, quote)
  assert.equal(usage.get(h.store.id, byId[0]).quoted, 1)

  const file = join(h.root, h.store.id, 'usage.json')
  const saved = readFileSync(file, 'utf8')
  assert.doesNotMatch(saved, /导出|body|方案/)
  assert.deepEqual(Object.keys(JSON.parse(saved).entries).sort(), byId)
  assert.equal(new BrainUsage(h.root, () => now, 0).get(h.store.id, later).read, 1, 'counters survive a restart')

  // Idle: in effect, confirmed long ago and not given to a model since.
  const commands = new BrainCommands(h.owner, h.options, async () => [], undefined, usage)
  const overview = () => commands.overview(h.session)
  assert.equal((await overview()).counts.idle, 0)
  assert.deepEqual((await overview()).items.find(i => i.card.id === later).usage, { shown: 1, read: 1, quoted: 0, dismissed: 0, lastAt: now })
  now += IDLE_AFTER_MS
  const idle = await overview()
  assert.equal(idle.counts.idle, 2)
  assert.ok(idle.items.every(item => item.idle))
  await reader.query(h.session, { id: a })
  assert.deepEqual((await overview()).items.filter(i => i.idle).map(i => i.card.id), [b])

  // Counters of entries that no longer exist are dropped, and a project without a snapshot gets no file.
  usage.prune(h.store.id, new Set([a]))
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8')).entries), [a])
  const ghost = '00000000-0000-4000-8000-000000000000'
  usage.record(ghost, [a], 'shown')
  assert.equal(existsSync(join(h.root, ghost)), false)
  usage.record('../escape', [a], 'shown')
  assert.equal(usage.get('../escape', a), undefined)
})

test('P3: "not relevant" is the person\'s signal: it lowers a tie, changes no entry and is not use', async t => {
  const h = await setup(t)
  let now = 20_000
  const usage = new BrainUsage(h.root, () => now, 0)
  const reader = new BrainReader(h.root, h.options, async () => [], usage)
  const a = h.add('导出 甲方案')
  const b = h.add('导出 乙方案')
  const [first, second] = [a, b].sort()
  const commands = new BrainCommands(h.owner, h.options, async () => [], undefined, usage)
  const run = (text, role = 'direct') => commands.run(() => ({ sessionId: 's', role, cwd: h.cwd }), '/brain ' + text)
  const order = async () => (await reader.query(h.session, { query: '导出' })).items.map(e => e.id)
  assert.deepEqual(await order(), [first, second])
  const revision = h.store.revision
  const receipt = await run('irrelevant ' + first.slice(0, 8))
  assert.match(receipt.notice, /与刚才的话题无关。条目没有改动/)
  assert.deepEqual(receipt.actions.map(action => action.command), ['/brain revoke ' + first])
  assert.equal(h.store.revision, revision, 'no entry revision')
  assert.deepEqual(usage.get(h.store.id, first), { shown: 0, read: 0, quoted: 0, dismissed: 1, lastAt: now })
  assert.deepEqual(await order(), [second, first])
  // A model reading the entry later outweighs one dismissal.
  await reader.query(h.session, { id: first })
  assert.deepEqual(await order(), [first, second])
  // It does not reset the idle clock, and counters from older files load without the field.
  const before = usage.get(h.store.id, second)?.lastAt
  now += 5000
  await run('irrelevant ' + second)
  assert.equal(usage.get(h.store.id, second).lastAt, before ?? now)
  const overview = await commands.overview(h.session)
  assert.equal(overview.items.find(item => item.card.id === second).usage.dismissed, 1)
  await assert.rejects(run('irrelevant ' + first, 'member'), /member_read_only/)
  await assert.rejects(run('irrelevant 00000000'), /brain_missing/)
  const pending = h.store.propose(draft('还没批准'), 'author')
  await assert.rejects(run('irrelevant ' + pending), /brain_confirmed_required/)
  await assert.rejects(new BrainCommands(h.owner, h.options, async () => []).run(h.session, '/brain irrelevant ' + first), /brain_usage_irrelevant/)
})

test('before compaction a conversation with BrainPropose is asked once to propose what it learned', async t => {
  const dir = tmpDir(t, 'brain-distill-')
  const cwd = makeRepo(dir, { 'a.ts': 'export {}\n' })
  const make = (name, deps) => {
    const messages = []
    let driver, sink
    const manager = new AgentSessionManager({
      storageFile: () => join(dir, name + '.json'),
      brainPrompt: async () => '',
      launch: (id, _cwd, events) => {
        sink = events
        driver = {
          provider: 'codex', alive: true, busy: false,
          async open(input) { return this.sessionId = input.resumeSessionId ?? 'mock' },
          async close() { this.alive = false },
          redactText: value => value,
          async startTurn({ prompt, turnKey }) { messages.push(prompt); this.key = turnKey; this.busy = true; return { status: 'accepted' } },
        }
        return driver
      },
      ...deps,
    })
    t.after(() => manager.dispose())
    return {
      manager, messages,
      async start() { this.id = (await manager.create({ cwd, policy: 'read-only' })).id },
      async turn(text, used, extra) {
        const sent = await manager.send(this.id, { text, ...extra })
        assert.equal(sent.status, 'accepted', text)
        if (used !== undefined) sink.onContextUsage({ usage: { totalTokens: used }, contextWindow: 1000 })
        driver.busy = false
        sink.onTurnCompleted(driver.key, { turnId: driver.key, stopReason: 'completed', error: null, usage: null, diff: null })
      },
    }
  }
  const h = make('with', { brainMcp: () => true })
  await h.start()
  await h.turn('第一条消息内容', 300)
  await h.turn('第二条消息内容', 650)
  assert.deepEqual(h.messages, ['第一条消息内容', '第二条消息内容'], 'below the threshold nothing is added')
  // A host-composed turn never carries the request; the next message of the person's own does, once.
  await h.turn('系统唤醒的内容', 660, { hostComposed: true })
  assert.equal(h.messages.at(-1), '系统唤醒的内容')
  await h.turn('第三条消息内容', 700)
  assert.equal(h.messages.at(-1), BRAIN_DISTILL_NOTE + '第三条消息内容')
  assert.match(BRAIN_DISTILL_NOTE, /BrainPropose.*最多 3 条.*不授予权限/)
  assert.equal(h.manager.activeTurnOrigin(h.id), null)
  assert.doesNotMatch(JSON.stringify(h.manager.getTimeline(h.id)), /上下文快要压缩/)
  await h.turn('第四条消息内容', 720)
  assert.equal(h.messages.at(-1), '第四条消息内容')
  // After a compaction the window refills and the next crossing asks again.
  await h.turn('第五条消息内容', 200)
  await h.turn('第六条消息内容', 640)
  await h.turn('第七条消息内容', 650)
  assert.equal(h.messages.at(-1), BRAIN_DISTILL_NOTE + '第七条消息内容')

  // Without the tool there is nothing to ask for.
  const bare = make('without', {})
  await bare.start()
  await bare.turn('第一条消息内容', 900)
  await bare.turn('第二条消息内容', 900)
  assert.deepEqual(bare.messages, ['第一条消息内容', '第二条消息内容'])
})
