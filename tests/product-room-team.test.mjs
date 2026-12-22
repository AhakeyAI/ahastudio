import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { Catalog } from '../dist-electron/product-room/catalog.js'
import { History } from '../dist-electron/product-room/history.js'
import { ArtifactVersionManager } from '../dist-electron/product-room/versions.js'
import { parseReply, replySchema } from '../dist-electron/product-room/agent.js'
import { route } from '../dist-electron/product-room/routing.js'
import { TeamPool } from '../dist-electron/product-room/team-pool.js'
import { Team } from '../room-a/team.mjs'
import { RoomAgent } from '../room-a/agent.mjs'
import { testPilot, trace } from '../room-a/test-pilot.mjs'

test('project workspace turns serialize across rooms and release after failure',async()=>{
  const team=new Team({})
  const order=[]
  let release
  const held=new Promise(resolve=>{release=resolve})
  const first=team.projectTurn('project',new AbortController().signal,async()=>{
    order.push('first-start');await held;order.push('first-end')
  })
  const second=team.projectTurn('project',new AbortController().signal,async()=>{order.push('second')})
  await wait(10)
  assert.deepEqual(order,['first-start'])
  release()
  await Promise.all([first,second])
  assert.deepEqual(order,['first-start','first-end','second'])
  await assert.rejects(team.projectTurn('project',new AbortController().signal,async()=>{throw Error('synthetic')}),/synthetic/)
  await team.projectTurn('project',new AbortController().signal,async()=>{order.push('after-failure')})
  assert.equal(order.at(-1),'after-failure')
})

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'product-room-team-'))
  const archive = new ArtifactVersionManager(join(root, 'versions'))
  const catalog = await Catalog.open(join(root, 'catalog'), archive)
  const history = new History(join(root, 'topics'),catalog.documents)
  const admin = catalog.product('web')
  const guest = catalog.invite('web', '小满', '测试验收')
  const agent = new RoomAgent(join(root, 'agents'), testPilot)
  const team = new Team({ catalog, history, agent, launch: testPilot, changed() {}, present() {} })
  const topic = history.current(admin.id)
  trace.length = 0
  const submit = (question, options = {}, {p = admin, r = topic, viewKey = 'a', buildId = '1'} = {}) =>
    team.submit(p, r, {
      id: randomUUID(), question, focus: {token: 'unselected', items: [], label: '未选', buildId},
      viewKey, documentId: 'doc', withCode: false,
    }, options)
  t.after(async () => {
    await team.close()
    await agent.close()
    await catalog.close()
    rmSync(root, {recursive: true, force: true})
  })
  return {catalog, history, admin, guest, topic, submit, team}
}

test('real Team path: a new guest is visible to the coordinator, dispatch requires one confirmation', async t => {
  const {guest, topic, submit, admin} =await setup(t)
  await submit('请安排分工')
  const turn = topic.turns[0], job = turn.jobs[0]
  assert.deepEqual(job.assignments.map(a => a.handle), ['design', 'dev', guest.handle])
  assert.equal(job.assignments[2].memberId, guest.id)
  const {context, opts} = trace.at(-1)
  assert.deepEqual(context.team.delegates.at(-1), {handle: guest.handle, name: guest.name, role: guest.role})
  assert.deepEqual(opts.outputSchema.properties.assignments.items.properties.handle.enum,
    ['design', 'dev', guest.handle])
  assert.equal(trace.filter(i => i.opts).length, 1)
  const confirm = {delegate: turn.id}
  assert.throws(() => submit('确认', confirm, {viewKey: 'b'}), /失效/)
  job.revision++
  assert.throws(() => submit('确认', confirm), /失效/)
  job.revision--
  const before = admin.members[guest.handle]
  admin.members[guest.handle] = {...before, id: randomUUID()}
  assert.throws(() => submit('确认', confirm), /变化/)
  admin.members[guest.handle] = before
  assert.equal(topic.turns.length, 1)
  await submit('确认', confirm)
  assert.equal(topic.turns[1].jobs.length, 3)
  assert.equal(topic.turns[1].jobs[2].memberId, guest.id)
  assert.equal(new Set(topic.turns[1].jobs.map(j => j.threadId)).size, 3)
  for (const row of trace.filter(i => i.opts).slice(1)) {
    assert.equal(row.opts.outputSchema.properties.assignments, undefined)
    assert.equal(row.context.team.delegates, undefined)
  }
  assert.throws(() => submit('再次确认', confirm), /失效/)
})

test('invalid or forged model assignments cannot cause even a partial dispatch', async t => {
  const {guest, admin} =await setup(t)
  const focus = {token: 'active', items: [{id: 't1'}]}
  const parse = (assignments, roster = [guest]) => parseReply(JSON.stringify({
    focusRef: 'active', targetId: 't1', answer: '建议', say: '建议', references: ['r', 'r', 'unknown'],
    assignments,
  }), focus, new Set(['r']), roster)
  const good = {handle: guest.handle, task: '核对票价'}
  assert.deepEqual(parse([good]).refs, ['r'])
  for (const handle of ['main','dev','guest-5','constructor','__proto__']) {
    assert.throws(() => parse([{...good, handle}]))
  }
  assert.throws(() => parse([good, good], [guest, admin.members.dev]))
  assert.throws(() => parse([good, {...good, handle: 'main'}], [guest, admin.members.dev]))
  assert.throws(() => parse([good], []))
  assert.throws(() => parse([{...good, memberId: guest.id}]))
  assert.throws(() => parse([{...good, task: '  '}]))
  assert.throws(() => parse([{...good, task: 'x'.repeat(401)}]))
  assert.throws(() => replySchema(focus, [admin.members.main]))
  assert.equal(replySchema(focus).properties.assignments, undefined)
})

test('unknown outcomes are excluded on a new turn and block old delegation without creating tasks', async t => {
  const {catalog, admin, topic, guest, submit} =await setup(t)
  await submit('请安排分工')
  catalog.store.markAgentOutcomeUnknown(admin.ws, guest.id, '需要核对')
  assert.throws(() => submit('确认', {delegate: topic.turns[0].id}), /待核对/)
  assert.equal(topic.turns.length, 1)
  await submit('请安排分工')
  assert.deepEqual(topic.turns.at(-1).jobs[0].assignments.map(a => a.handle), ['design', 'dev'])
})

test('custom names work in speech and explicit text; uncertain or conflicting mentions fail closed', async t => {
  const {catalog, admin, guest} =await setup(t)
  const other = catalog.invite('web', '小雨', '复核')
  const english = catalog.invite('web', 'Robin', '测试')
  const send = (text, to) => route(admin.members, text, to).map(x => [x.member.id, x.question])
  assert.deepEqual(send('小满核对票价小雨检查文案'), [[guest.id,'核对票价'], [other.id,'检查文案']])
  assert.deepEqual(send('＠ROBIN 验证价格'), [[english.id,'验证价格']])
  assert.deepEqual(send('小雨，检查票价'), [[other.id,'检查票价']])
  assert.deepEqual(send('不要让小满检查'), [[admin.main,'不要让小满检查']])
  assert.deepEqual(send('小满的建议是什么？'), [[admin.main,'小满的建议是什么？']])
  assert.deepEqual(send('“小满，检查文案”是什么意思'), [[admin.main,'“小满，检查文案”是什么意思']])
  for (const text of ['小曼，检查票价', '小满和小雨检查', '小满，小雨，检查', '小满检查不要让小雨检查', '@陌生成员 验证']) {
    assert.throws(() => send(text), /点名不明确/)
  }
  assert.throws(() => send('小满，检查票价', other.id))
})

test('same child reuses the pilot; topic, version and room switches cannot share model threads', async t => {
  const {submit, catalog, history, topic} =await setup(t)
  await submit('小满，核对')
  const first = trace.at(-1).thread
  await submit('小满，继续')
  assert.equal(trace.at(-1).thread, first)
  assert.equal(trace.filter(i => i.open).length, 1)
  await submit('小满，检查', {}, {buildId:'2'})
  const second = trace.at(-1).thread
  await submit('小满，检查', {}, {r:history.create(topic.kind)})
  const third = trace.at(-1).thread
  catalog.invite('desktop', '小满', '复核')
  await submit('小满，检查', {}, {p:catalog.product('desktop'), r:history.current('desktop')})
  assert.equal(new Set([first,second,third,trace.at(-1).thread]).size, 4)
  await submit('小满，继续')
  assert.equal(trace.at(-1).thread, first)
})

test('idle cache evicts oldest, never closes a checked-out runner, expires and drains on shutdown', async () => {
  const closed = []
  const scope = {workstream:'w',product:'p',topic:'t',member:'a',thread:'h',build:'v',withCode:false}
  const second = {...scope, member:'b'}
  const owner = value => ({async close() {closed.push(value)}})
  const pool = new TeamPool(1, 25)
  pool.release(scope,owner(1))
  pool.release(second,owner(2))
  assert.deepEqual(closed,[1])
  assert.equal(pool.take(scope),undefined)
  const lease = pool.take(second)
  await wait(50)
  assert.deepEqual(closed,[1])
  pool.release(second, lease)
  await wait(50)
  assert.deepEqual(closed,[1,2])
  pool.release(scope,owner(3))
  pool.close()
  pool.release(scope,owner(4))
  assert.deepEqual(closed,[1,2,3,4])
})
