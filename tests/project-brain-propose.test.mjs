import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { git, makeRepo, startMcp, tmpDir } from './helpers/workstream-harness.mjs'
import { BrainCommands } from '../dist-electron/project-brain/commands.js'
import { BrainProjects } from '../dist-electron/project-brain/projects.js'
import { createBrainMcp, withBrainApproval } from '../dist-electron/project-brain-mcp.js'
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js'
import { AgentTokenTable } from '../dist-electron/agent-runtime/token-table.js'
import { swarmControlMount } from '../dist-electron/swarm/swarm-http.js'
import { workstreamControlMount } from '../dist-electron/workstream/workstream-http.js'

async function setup(t, { attach = true, changes: enabled = false } = {}) {
  const dir = tmpDir(t, 'brain-propose-')
  const cwd = makeRepo(dir, { 'a.ts': 'export const auto = true\n' })
  const root = join(dir, 'knowledge')
  const head = git(cwd, 'rev-parse', 'HEAD')
  let now = 1000
  const options = { secrets: () => ['hunter2-super-secret-value'], clock: () => ++now, changes: enabled }
  const projects = new BrainProjects(root, options)
  const callers = {
    task: { role: 'task-agent', agentId: 'a', workstreamId: 'ws', taskId: 'TASK-1', handle: 'dev' },
    wsmember: { role: 'swarm-member', agentId: 'm', workstreamId: 'ws', taskId: 'TASK-1', handle: 'mem', swarmSessionId: 'sw', swarmMemberId: 'm' },
  }
  const ws = {
    authenticate: token => callers[token] ?? null,
    context: () => ({ tools: [], toolDefs: [], errorFormat: 'json' }),
    store: {
      isWorkstreamReadOnly: () => false, getWorkstream: () => null,
      getAgent: (_, key) => key === 'm' ? { ...callers.wsmember, id: 'm', cwd } : key === 'a' ? { ...callers.task, id: 'a', cwd } : null,
    },
  }
  const swarm = {
    authenticate: token => token === 'member' ? { role: 'member', swarmId: 'sw', memberId: 'm' } :
      token === 'lobby' ? { role: 'lobby', sessionId: 's' } :
      token === 'lobby2' ? { role: 'lobby', sessionId: 's2' } : null,
    getMember: () => ({ id: 'm', swarmId: 'sw', cwd }), ownerOf: () => 'ws', isSessionReadOnly: () => false,
  }
  const sessions = [{ id: 's', cwd }, { id: 's2', cwd }]
  const brain = createBrainMcp({ root, secrets: options.secrets, sessions: { list: () => sessions }, swarm }, ws)
  const changes = []
  if (attach) brain.attachWriter(projects, id => changes.push(id))
  const server = new AgentControlPlaneServer()
  server.mount(brain.extend(swarmControlMount(swarm)))
  server.mount(brain.extend(workstreamControlMount(ws)))
  const tokens = new AgentTokenTable()
  const plane = brain.sessionPlane(tokens.scope('brain'), () => server.url('brain'))
  server.mount(plane.mount)
  await server.listen()
  t.after(() => server.close())
  const client = (plane, token) => {
    const c = startMcp({ url: server.url(plane), token })
    t.after(() => c.close())
    return c
  }
  const entries = async () => (await projects.open(cwd, false))?.reviewList() ?? []
  const person = async () => ({ origin: 'person', role: 'direct', projectId: (await projects.open(cwd, false)).id, sessionId: 'host', submittedAt: ++now })
  const plain = sessionId => {
    const c = startMcp(plane.credentials(sessionId))
    t.after(() => c.close())
    return c
  }
  return { dir, cwd, root, head, projects, options, brain, client, plain, plane, tokens, server, entries, person, changes, sessions }
}
const idea = (title, extra = {}) => ({ kind: 'decision', title, body: '因为 ' + title, ...extra })

test('propose: a person-driven conversation files a pending candidate that never takes effect by itself', async t => {
  const h = await setup(t)
  const lobby = h.client('swarm', 'lobby')
  assert.ok((await lobby.tools()).includes('BrainPropose'))
  const result = await lobby.call('BrainPropose', idea('Auto 模式需本人确认'))
  assert.equal(result.status, 'pending')
  assert.match(result.notice, /等待本人/)
  const [entry] = await h.entries()
  assert.equal(entry.id, result.id)
  assert.equal(entry.status, 'pending')
  assert.equal(entry.proposedBy, 'agent:session:s')
  assert.equal(entry.sourceType, 'agent')
  assert.deepEqual([entry.hardConstraint, entry.alwaysOn, entry.priority], [false, false, 0])
  assert.equal(h.changes.length, 1)
  // Pending rows are invisible to every reader until the person approves.
  assert.deepEqual((await lobby.call('BrainQuery', { id: entry.id })).items, [])
  const commands = new BrainCommands(h.projects, h.options, async () => [])
  const overview = await commands.overview(() => ({ sessionId: 's', role: 'direct', cwd: h.cwd }))
  assert.equal(overview.items[0].proposedBy, '对话模型')
  assert.match(overview.items[0].card.source, /模型提议 · 对话模型/)
  const store = await h.projects.open(h.cwd, false)
  store.change(await h.person(), { action: 'approve', id: entry.id, revision: 1 })
  assert.equal((await lobby.call('BrainQuery', { id: entry.id })).items.length, 1)
})

test('propose: Swarm members and Workstream swarm-member callers stay read-only', async t => {
  const h = await setup(t)
  for (const [plane, token] of [['swarm', 'member'], ['workstream', 'wsmember']]) {
    const c = h.client(plane, token)
    const tools = await c.tools()
    assert.ok(tools.includes('BrainQuery'), token)
    assert.ok(!tools.includes('BrainPropose'), token)
    assert.equal((await c.call('BrainPropose', idea('成员想写入'))).status, 'unavailable', token)
  }
  assert.deepEqual(await h.entries(), [])
  assert.equal(h.changes.length, 0)
})

test('propose: Workstream task agents propose under their own identity', async t => {
  const h = await setup(t)
  const task = h.client('workstream', 'task')
  assert.ok((await task.tools()).includes('BrainPropose'))
  const result = await task.call('BrainPropose', idea('Parser 用流式解析'))
  assert.equal(result.status, 'pending')
  const [entry] = await h.entries()
  assert.equal(entry.proposedBy, 'agent:task:ws/a')
  assert.equal(entry.sourceId, '子代理 @dev · TASK-1')
})

test('propose: unattached hosts do not list or accept proposals', async t => {
  const h = await setup(t, { attach: false })
  const lobby = h.client('swarm', 'lobby')
  assert.ok(!(await lobby.tools()).includes('BrainPropose'))
  assert.equal((await lobby.call('BrainPropose', idea('x'))).status, 'unavailable')
})

test('propose: duplicates, rejected titles and the per-proposer limit', async t => {
  const h = await setup(t)
  const lobby = h.client('swarm', 'lobby')
  const first = await lobby.call('BrainPropose', idea('Use pnpm'))
  const again = await lobby.call('BrainPropose', idea(' use  PNPM! ', { body: 'different' }))
  assert.equal(again.status, 'duplicate')
  assert.equal(again.id, first.id)
  const store = await h.projects.open(h.cwd, false)
  store.change(await h.person(), { action: 'reject', id: first.id, revision: 1 })
  const rejected = await lobby.call('BrainPropose', idea('Use pnpm'))
  assert.equal(rejected.status, 'duplicate')
  assert.match(rejected.notice, /驳回/)
  for (let i = 0; i < 5; i++) assert.equal((await lobby.call('BrainPropose', idea('规则 ' + i))).status, 'pending')
  const limited = await lobby.call('BrainPropose', idea('规则 6'))
  assert.equal(limited.status, 'limit')
  // Another proposer has its own allowance.
  assert.equal((await h.client('swarm', 'lobby2').call('BrainPropose', idea('规则 6'))).status, 'pending')
  assert.equal((await h.entries()).filter(e => e.status === 'pending').length, 6)
})

test('propose: evidence must verify in the current checkout and arguments stay strict', async t => {
  const h = await setup(t)
  const lobby = h.client('swarm', 'lobby')
  const ok = await lobby.call('BrainPropose', idea('auto 标志位置', { kind: 'pointer', evidence: [{ path: 'a.ts', symbol: 'auto' }] }))
  assert.equal(ok.status, 'pending')
  const entry = (await h.entries()).find(e => e.id === ok.id)
  assert.deepEqual(entry.evidenceRefs, [{ commit: h.head, path: 'a.ts', symbol: 'auto' }])
  const cases = [
    [idea('缺文件', { evidence: [{ path: 'missing.ts' }] }), 'evidence'],
    [idea('缺符号', { evidence: [{ path: 'a.ts', symbol: 'nothere' }] }), 'evidence'],
    [idea('坏路径', { evidence: [{ path: '../a.ts' }] }), 'invalid'],
    [idea('无依据指针', { kind: 'pointer' }), 'invalid'],
    [idea('自评优先级', { priority: 100 }), 'invalid'],
    [idea('自我批准', { status: 'confirmed' }), 'invalid'],
    [idea('任务范围', { scope: 'task' }), 'invalid'],
    [idea('含凭据', { body: 'token = hunter2-super-secret-value' }), 'rejected'],
  ]
  for (const [args, status] of cases) assert.equal((await lobby.call('BrainPropose', args)).status, status, args.title)
  writeFileSync(join(h.cwd, 'a.ts'), 'export const other = 1\n')
  assert.equal((await lobby.call('BrainPropose', idea('已改文件', { evidence: [{ path: 'a.ts' }] }))).status, 'evidence')
  const branch = await lobby.call('BrainPropose', idea('分支规则', { scope: 'branch' }))
  assert.equal(branch.status, 'pending')
  assert.ok((await h.entries()).find(e => e.id === branch.id).scope.branch)
  assert.equal((await h.entries()).length, 2)
})

test('propose: a closed conversation cannot propose', async t => {
  const h = await setup(t)
  const lobby = h.client('swarm', 'lobby')
  h.sessions[0].status = 'closed'
  assert.ok(!(await lobby.tools()).includes('BrainPropose'))
  assert.equal((await lobby.call('BrainPropose', idea('关闭后'))).status, 'unavailable')
  assert.deepEqual(await h.entries(), [])
})

test('propose: only proposing launchers pre-approve BrainPropose', () => {
  const read = withBrainApproval(spec => spec.approvedTools)({ approvedTools: ['x'] })
  const write = withBrainApproval(spec => spec.approvedTools, { propose: true })({ approvedTools: ['x'] })
  assert.deepEqual(read, ['x', 'BrainQuery'])
  assert.deepEqual(write, ['x', 'BrainQuery', 'BrainPropose'])
})

test('brain plane: a plain conversation reads and proposes without any coordination tools', async t => {
  const h = await setup(t)
  const plain = h.plain('s')
  assert.deepEqual((await plain.tools()).sort(), ['BrainPropose', 'BrainQuery'])
  // Reading never registers a project; the first proposal does.
  assert.equal((await plain.call('BrainQuery', { query: 'Auto' })).status, 'unavailable')
  const result = await plain.call('BrainPropose', idea('Auto 模式需本人确认'))
  assert.equal(result.status, 'pending')
  const [entry] = await h.entries()
  assert.deepEqual([entry.status, entry.proposedBy, entry.sourceId], ['pending', 'agent:session:s', '对话模型'])
  assert.deepEqual((await plain.call('BrainQuery', { id: entry.id })).items, [])
  const store = await h.projects.open(h.cwd, false)
  store.change(await h.person(), { action: 'approve', id: entry.id, revision: 1 })
  const read = await plain.call('BrainQuery', { id: entry.id })
  assert.equal(read.items[0].body, '因为 Auto 模式需本人确认')
  // Coordination tools do not exist on this plane, whatever the client asks for.
  const refused = await plain.rpc('tools/call', { name: 'start_swarm', arguments: { objective: 'x' } })
  assert.equal(refused.result.isError, true)
  assert.equal(h.plane.credentials('s').token, h.plane.credentials('s').token)
})

test('brain plane: tokens stay on their plane and follow the live session', async t => {
  const h = await setup(t)
  const { url, token } = h.plane.credentials('s')
  const post = (target, bearer, tool, body = {}) => fetch(target + '/' + tool, {
    method: 'POST', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  assert.equal((await post(url, token, '_context')).status, 200)
  for (const other of ['swarm', 'workstream']) assert.equal((await post(h.server.url(other), token, '_context')).status, 401, other)
  assert.equal((await post(url, 'lobby', '_context')).status, 401)
  assert.equal((await post(url, token, 'start_swarm')).status, 404)

  // An Orchestrator, a handed-off or a closed conversation loses the tools on its next call.
  const plain = h.plain('s')
  for (const patch of [{ sessionRole: 'orchestrator', workstreamId: 'ws' }, { handoff: { ptyId: 'p' } }, { status: 'closed' }]) {
    h.sessions[0] = { id: 's', cwd: h.cwd, ...patch }
    assert.deepEqual(await plain.tools(), [], JSON.stringify(patch))
    assert.equal((await plain.call('BrainQuery', { query: 'Auto' })).status, 'unavailable')
    assert.equal((await plain.call('BrainPropose', idea('不该写入'))).status, 'unavailable')
  }
  assert.deepEqual(await h.entries(), [])
  // An unknown session id has a token but no conversation behind it.
  const ghost = h.plain('missing')
  assert.deepEqual(await ghost.tools(), [])
  assert.equal((await ghost.call('BrainPropose', idea('幽灵'))).status, 'unavailable')
})

test('P3: a rejection reason is stored, shown to the person and returned to later model proposals', async t => {
  const h = await setup(t)
  const lobby = h.client('swarm', 'lobby')
  const first = await lobby.call('BrainPropose', idea('记录每次构建耗时'))
  assert.equal(first.rejections, undefined)
  const second = await lobby.call('BrainPropose', idea('没有原因的候选'))
  const projectId = (await h.projects.open(h.cwd, false)).id
  const commands = new BrainCommands(h.projects, h.options, async () => [])
  const run = text => commands.run(() => ({ sessionId: 's', role: 'direct', cwd: h.cwd }), '/brain ' + text)
  const receipt = await run('reject ' + first.id.slice(0, 8) + ' 这是任务进度，不是长期知识')
  assert.match(receipt.notice, /已驳回 · 原因会在模型之后提议时提供给它/)
  await run('reject ' + second.id.slice(0, 8))
  const rejected = (await h.entries()).find(e => e.id === first.id)
  assert.deepEqual([rejected.status, rejected.reason], ['rejected', '这是任务进度，不是长期知识'])
  assert.equal((await h.entries()).find(e => e.id === second.id).reason, undefined)
  const overview = await commands.overview(() => ({ sessionId: 's', role: 'direct', cwd: h.cwd }))
  assert.equal(overview.items.find(i => i.card.id === first.id).card.note, '驳回原因：这是任务进度，不是长期知识')
  await assert.rejects(run('reject ' + first.id.slice(0, 8) + ' 再驳回一次'), /brain_pending_required/)

  // Every later proposal in the project hears why, whoever proposes; plain rejections teach nothing.
  for (const client of [lobby, h.client('workstream', 'task'), h.plain('s2')]) {
    const next = await client.call('BrainPropose', idea('新候选 ' + Math.random()))
    assert.equal(next.status, 'pending')
    assert.deepEqual(next.rejections, [{ title: '记录每次构建耗时', reason: '这是任务进度，不是长期知识' }])
  }
  const again = await lobby.call('BrainPropose', idea('记录每次构建耗时'))
  assert.deepEqual([again.status, again.rejections.length], ['duplicate', 1])
  assert.equal(projectId.length, 36)
})

test('P3: a model may propose a cross-project preference, which waits in the person\'s own layer', async t => {
  const h = await setup(t)
  const plain = h.plain('s')
  for (const bad of [{ kind: 'decision' }, { kind: 'preference', evidence: [{ path: 'a.ts' }] }]) {
    assert.equal((await plain.call('BrainPropose', { ...idea('跨项目'), ...bad, scope: 'user' })).status, 'invalid')
  }
  const result = await plain.call('BrainPropose', { ...idea('提交信息用英文'), kind: 'preference', scope: 'user' })
  assert.equal(result.status, 'pending')
  assert.match(result.notice, /全局偏好候选/)
  assert.deepEqual(await h.entries(), [], 'nothing lands in the project store')
  const [entry] = h.projects.user().reviewList()
  assert.deepEqual([entry.id, entry.status, entry.kind, entry.proposedBy, entry.alwaysOn], [result.id, 'pending', 'preference', 'agent:session:s', false])
  assert.equal(h.changes.length, 1)
  const commands = new BrainCommands(h.projects, h.options, async () => [])
  const session = () => ({ sessionId: 's', role: 'direct', cwd: h.cwd })
  const overview = await commands.overview(session)
  assert.deepEqual([overview.status, overview.items[0].global, overview.items[0].proposedBy, overview.counts.pending], ['new', true, '对话模型', 1])
  assert.deepEqual((await plain.call('BrainQuery', { id: entry.id })).items ?? [], [])
  await commands.run(session, '/brain me approve ' + entry.id)
  await commands.run(session, '/brain 记住：占位')
  const read = await plain.call('BrainQuery', { id: entry.id.slice(0, 8) })
  assert.equal(read.items[0].title, '提交信息用英文')
  assert.equal((await plain.call('BrainPropose', { ...idea('提交信息用英文'), kind: 'preference', scope: 'user' })).status, 'duplicate')
})

async function updateSetup(t) {
  const h = await setup(t, { changes: true })
  const lobby = h.client('swarm', 'lobby')
  const created = await lobby.call('BrainPropose', idea('导出目录按项目区分'))
  const store = await h.projects.open(h.cwd, false)
  store.change(await h.person(), { action: 'approve', id: created.id, revision: 1 })
  const [read] = (await lobby.call('BrainQuery', { id: created.id.slice(0, 8) })).items
  const update = (patch, extra = {}) => ({ action: 'update', target: { id: read.id, revision: read.revision }, patch,
    reason: '本人要求同一项目内的任务也要隔离', basis: 'user_decision', ...extra })
  return { ...h, lobby, store, read, update }
}

test('A2: with the switch off BrainPropose lists and accepts only new entries', async t => {
  const h = await setup(t)
  const lobby = h.client('swarm', 'lobby')
  const def = (await lobby.rpc('tools/list', {})).result.tools.find(tool => tool.name === 'BrainPropose')
  assert.equal(def.inputSchema.properties.action, undefined)
  assert.deepEqual(def.inputSchema.required, ['kind', 'title', 'body'])
  const created = await lobby.call('BrainPropose', idea('导出目录'))
  const store = await h.projects.open(h.cwd, false)
  store.change(await h.person(), { action: 'approve', id: created.id, revision: 1 })
  const update = { action: 'update', target: { id: created.id, revision: 2 }, patch: { body: '新正文' }, reason: '更正', basis: 'user_decision' }
  assert.equal((await lobby.call('BrainPropose', update)).status, 'invalid')
  // An unknown action never falls back to creating an entry.
  assert.equal((await lobby.call('BrainPropose', { ...idea('合并'), action: 'merge' })).status, 'invalid')
  assert.equal((await lobby.call('BrainPropose', { ...idea('显式新增'), action: 'create' })).status, 'pending')
  assert.equal((await h.entries()).length, 2)
  assert.equal(store.version, 1)
  assert.deepEqual(store.changes(), [])
})

test('A2: with the switch on an update waits for the person and readers keep the confirmed text', async t => {
  const h = await updateSetup(t)
  const def = (await h.lobby.rpc('tools/list', {})).result.tools.find(tool => tool.name === 'BrainPropose')
  assert.deepEqual(def.inputSchema.properties.action.enum, ['create', 'update'])
  assert.equal(def.inputSchema.required, undefined)
  const { brainProposeDefinition } = await import('../dist-electron/project-brain-mcp.js')
  const bytes = changes => Buffer.byteLength(JSON.stringify(brainProposeDefinition(changes)))
  t.diagnostic(`BrainPropose definition bytes: create-only ${bytes(false)}, with update ${bytes(true)}`)
  assert.ok(bytes(true) - bytes(false) < 1200)
  const before = h.changes.length
  const result = await h.lobby.call('BrainPropose', h.update({ body: '并发导出按项目和任务分目录。' }))
  assert.equal(result.status, 'pending')
  assert.match(result.notice, /修改建议/)
  assert.equal(h.changes.length, before + 1)
  const [change] = h.store.changes()
  assert.equal(change.proposal.proposalId, result.id)
  assert.deepEqual(change.proposal.targets, [{ id: h.read.id, revision: 2 }])
  assert.equal(change.proposal.proposedBy, 'agent:session:s')
  assert.equal(change.proposal.source, '对话模型')
  assert.equal(change.proposal.basis, 'user_decision')
  assert.equal((await h.lobby.call('BrainQuery', { id: h.read.id })).items[0].body, '因为 导出目录按项目区分')
  // The same title as the target is not a name duplicate; the same patch is.
  const again = await h.lobby.call('BrainPropose', h.update({ body: ' 并发导出按项目和任务分目录。 ' }))
  assert.deepEqual([again.status, again.id], ['duplicate', result.id])
  const other = await h.lobby.call('BrainPropose', h.update({ title: '导出目录按项目和任务区分' }))
  assert.equal(other.status, 'pending')
  assert.equal(h.store.changes().length, 2)
  assert.equal((await h.lobby.call('BrainPropose', h.update({ body: '因为 导出目录按项目区分' }))).status, 'duplicate')
})

test('A2: a newer revision rebases untouched fields and reports stale ones', async t => {
  const h = await updateSetup(t)
  h.store.change(await h.person(), { action: 'edit', id: h.read.id, revision: 2, body: '本人改过的正文' })
  const stale = await h.lobby.call('BrainPropose', h.update({ body: '模型的正文' }))
  assert.equal(stale.status, 'stale')
  assert.match(stale.notice, /第 3 版/)
  const title = await h.lobby.call('BrainPropose', h.update({ title: '新的标题' }))
  assert.equal(title.status, 'pending')
  assert.equal(h.store.changes()[0].view.state, 'ready')
  assert.equal(h.store.changes()[0].view.target.revision, 3)
})

test('A2: hidden, missing, ranked and unverifiable targets cannot be rewritten', async t => {
  const h = await updateSetup(t)
  const missing = await h.lobby.call('BrainPropose', { ...h.update({ body: 'x' }), target: { id: '11111111-1111-4111-8111-111111111111', revision: 1 } })
  assert.equal(missing.status, 'unavailable')
  // An entry scoped elsewhere reads exactly like a missing one.
  const hidden = h.store.propose({ kind: 'decision', title: '别的分支', body: 'b', scope: { branch: 'elsewhere' }, tags: [], evidenceRefs: [],
    sourceType: 'agent', sourceId: 'x' }, 'agent')
  h.store.change(await h.person(), { action: 'approve', id: hidden, revision: 1 })
  const hiddenReply = await h.lobby.call('BrainPropose', { ...h.update({ body: 'x' }), target: { id: hidden, revision: 2 } })
  assert.deepEqual(hiddenReply, missing)
  const pinned = await h.lobby.call('BrainPropose', idea('硬约束'))
  h.store.change(await h.person(), { action: 'approve', id: pinned.id, revision: 1 })
  const { code } = h.store.preview(await h.person(), { action: 'rank', id: pinned.id, revision: 2, hardConstraint: true, alwaysOn: false, priority: 0 })
  h.store.confirm(await h.person(), code)
  assert.equal((await h.lobby.call('BrainPropose', { ...h.update({ body: 'x' }), target: { id: pinned.id, revision: 3 } })).status, 'invalid')
  const pointer = await h.lobby.call('BrainPropose', idea('auto 标志位置', { kind: 'pointer', evidence: [{ path: 'a.ts', symbol: 'auto' }] }))
  h.store.change(await h.person(), { action: 'approve', id: pointer.id, revision: 1 })
  writeFileSync(join(h.cwd, 'a.ts'), 'export const other = 1\n')
  git(h.cwd, 'commit', '-qam', 'drop auto')
  assert.equal((await h.lobby.call('BrainPropose', { ...h.update({ body: 'x' }), target: { id: pointer.id, revision: 2 } })).status, 'evidence')
  for (const token of ['member']) {
    assert.equal((await h.client('swarm', token).call('BrainPropose', h.update({ body: 'x' }))).status, 'unavailable')
  }
  assert.deepEqual(h.store.changes(), [])
})

test('A2: an entry BrainQuery returns truncated cannot be rewritten, including a clipped evidence path', async t => {
  const h = await updateSetup(t)
  const long = h.store.propose({ kind: 'decision', title: '长条目', body: '很长的正文。'.repeat(300), scope: {}, tags: [], evidenceRefs: [],
    sourceType: 'agent', sourceId: 'x' }, 'agent')
  h.store.change(await h.person(), { action: 'approve', id: long, revision: 1 })
  const [read] = (await h.lobby.call('BrainQuery', { id: long })).items
  assert.equal(read.truncated, true)
  for (const patch of [{ body: '短正文' }, { title: '新标题' }]) {
    const reply = await h.lobby.call('BrainPropose', { ...h.update(patch), target: { id: long, revision: 2 } })
    assert.equal(reply.status, 'invalid')
    assert.match(reply.notice, /完整正文/)
  }
  const parts = ['a'.repeat(90), 'b'.repeat(90), 'c'.repeat(80) + '.ts']
  const longPath = parts.join('/')
  mkdirSync(join(h.cwd, parts[0], parts[1]), { recursive: true })
  writeFileSync(join(h.cwd, longPath), 'export const longPath = true\n')
  git(h.cwd, '-c', 'core.longpaths=true', 'add', '--', longPath)
  git(h.cwd, 'commit', '-qm', 'add long path evidence')
  const commit = git(h.cwd, 'rev-parse', 'HEAD')
  const pointer = h.store.propose({ kind: 'pointer', title: '长路径', body: '完整依据路径', scope: {}, tags: [],
    evidenceRefs: [{ commit, path: longPath, symbol: 'longPath' }], sourceType: 'agent', sourceId: 'x' }, 'agent')
  h.store.change(await h.person(), { action: 'approve', id: pointer, revision: 1 })
  const [pathRead] = (await h.lobby.call('BrainQuery', { id: pointer })).items
  assert.equal(pathRead.truncated, true)
  assert.ok(!pathRead.evidence[0].includes(longPath))
  const reply = await h.lobby.call('BrainPropose', { ...h.update({ body: '替换稿' }), target: { id: pointer, revision: 2 } })
  assert.equal(reply.status, 'invalid')
  assert.match(reply.notice, /完整正文和全部依据/)
  assert.deepEqual(h.store.changes(), [])
})
test('A2: update arguments stay strict and credentials are refused', async t => {
  const h = await updateSetup(t)
  const cases = [
    [h.update({}), 'invalid'],
    [h.update({ body: 'x' }, { reason: '' }), 'invalid'],
    [h.update({ body: 'x' }, { basis: 'guess' }), 'invalid'],
    [h.update({ body: 'x' }, { target: { id: h.read.id.slice(0, 8), revision: 2 } }), 'invalid'],
    [h.update({ body: 'x', kind: 'rejection' }), 'invalid'],
    [h.update({ body: 'x' }, { scope: 'user' }), 'invalid'],
    [h.update({ body: 'token = hunter2-super-secret-value' }), 'rejected'],
  ]
  for (const [args, status] of cases) assert.equal((await h.lobby.call('BrainPropose', args)).status, status, JSON.stringify(args))
  const createExtra = await h.lobby.call('BrainPropose', { ...idea('带多余字段'), reason: '只属于 update', basis: 'user_decision' })
  assert.equal(createExtra.status, 'invalid')
  assert.match(createExtra.notice, /reason.*basis|basis.*reason/)
  const updateExtra = await h.lobby.call('BrainPropose', h.update({ body: 'x' }, { kind: 'decision' }))
  assert.equal(updateExtra.status, 'invalid')
  assert.match(updateExtra.notice, /kind/)
  assert.deepEqual(h.store.changes(), [])
})

test('A2: updates share the per-proposer allowance and return the person\'s reasons for that entry', async t => {
  const h = await updateSetup(t)
  const first = await h.lobby.call('BrainPropose', h.update({ body: '第一版改法' }))
  h.store.decideChange(await h.person(), { proposalId: first.id, accept: false, reason: '目录结构不改' })
  const next = await h.lobby.call('BrainPropose', h.update({ body: '第二版改法' }))
  assert.equal(next.status, 'pending')
  assert.deepEqual(next.rejections, [{ title: '导出目录按项目区分', reason: '目录结构不改' }])
  assert.equal((await h.lobby.call('BrainPropose', h.update({ body: '第一版改法' }))).status, 'duplicate')
  for (let i = 0; i < 5; i++) assert.equal((await h.lobby.call('BrainPropose', h.update({ body: '改法 ' + i }))).status, i < 4 ? 'pending' : 'limit')
  assert.equal((await h.lobby.call('BrainPropose', idea('再来一条'))).status, 'limit')
})
