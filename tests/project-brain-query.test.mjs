import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, makeRepo, makeRuntime, startMcp, tmpDir } from './helpers/workstream-harness.mjs'
import { BrainReader } from '../dist-electron/project-brain/query.js'
import { BrainProjects } from '../dist-electron/project-brain/projects.js'
import { MemoryIndex, formatIndex, clipUtf8, QUERY_BYTES } from '../dist-electron/project-brain/retrieval.js'
import { createBrainMcp } from '../dist-electron/project-brain-mcp.js'
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js'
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
  assert.equal(formatIndex(one, { kind: 'rollover', remainingBytes: bytes - 1 }, true), '')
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
