// Project Brain stage B (active distillation): hints ride turns, replies and notices the host already
// sends. These checks pin that switching it on adds no model turn and no system wake, that each hint
// is given once per round, and that the host caps proposals per round.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { makeRepo, makeRuntime, startMcp, tmpDir, delay, waitFor } from './helpers/workstream-harness.mjs'
import {
  BrainDistillation, BRAIN_CLOSING_NOTE, BRAIN_COORDINATOR_FINDINGS, BRAIN_MEMBER_FINDINGS, BRAIN_PROPOSE_DISTILL_RULES,
  BRAIN_SESSION_INSTRUCTIONS, BRAIN_TASK_DONE_NOTE, BRAIN_TASK_REVIEW_NOTE, DISTILL_ROUND_LIMIT, sessionScope, taskScope,
} from '../dist-electron/project-brain/distillation.js'
import { AgentSessionManager, BRAIN_DISTILL_NOTE } from '../dist-electron/orchestration/agent-session-manager.js'
import { BrainProjects } from '../dist-electron/project-brain/projects.js'
import { brainProposeDefinition, createBrainMcp } from '../dist-electron/project-brain-mcp.js'
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js'
import { AgentTokenTable } from '../dist-electron/agent-runtime/token-table.js'
import { swarmControlMount } from '../dist-electron/swarm/swarm-http.js'
import { workstreamControlMount } from '../dist-electron/workstream/workstream-http.js'
import { buildMemberPreamble } from '../dist-electron/swarm/swarm-prompts.js'
import { buildSwarmCoordinatorInstructions } from '../dist-electron/swarm/swarm-coordinator.js'
import { buildWorkstreamSwarmInstructions } from '../dist-electron/workstream/workstream-swarm-instructions.js'
import { normalizeOrchestrationSettings } from '../dist-electron/orchestration/orchestration-settings.js'

const bytes = s => Buffer.byteLength(s)

test('distillation bookkeeping: one closing check per context, one hint per task round, a bounded proposal round', () => {
  const d = new BrainDistillation({ changes: true })
  assert.equal(d.closingNote('s'), BRAIN_CLOSING_NOTE)
  assert.equal(d.closingNote('s'), BRAIN_CLOSING_NOTE, 'offering is not giving: a turn the provider refused may carry it again')
  d.closingGiven('s')
  assert.equal(d.closingNote('s'), '')
  assert.equal(d.closingNote('other'), BRAIN_CLOSING_NOTE)
  d.resetClosing('s')
  assert.equal(d.closingNote('s'), BRAIN_CLOSING_NOTE, 'a new or summarized context gets the check again')

  // in_review hint once per round; the receipt only for a caller that may propose; every real done closes the round.
  assert.equal(d.taskInReview('ws', 'TASK-1'), BRAIN_TASK_REVIEW_NOTE)
  assert.equal(d.taskInReview('ws', 'TASK-1'), '')
  assert.equal(d.taskDone('ws', 'TASK-1', { hint: false }), '', 'the person closing it gets no receipt')
  assert.equal(d.taskInReview('ws', 'TASK-1'), BRAIN_TASK_REVIEW_NOTE, 'but the round moved on: a reopened task is reviewed in a new round')
  assert.equal(d.taskDone('ws', 'TASK-1', { hint: true }), BRAIN_TASK_DONE_NOTE)
  assert.equal(d.taskDone('ws2', 'TASK-1', { hint: true }), BRAIN_TASK_DONE_NOTE, 'the same task number in another Workstream is its own task')

  const scope = sessionScope('s')
  for (let i = 0; i < DISTILL_ROUND_LIMIT; i++) {
    assert.equal(d.admits(scope, 'p'), true)
    d.spend(scope, 'p')
  }
  assert.equal(d.admits(scope, 'p'), false)
  assert.equal(d.admits(scope, 'q'), true, 'rounds are per proposer')
  const undo = d.personTurn('s')
  assert.equal(d.admits(scope, 'p'), true, 'the next person turn opens a new round')
  undo()
  assert.equal(d.admits(scope, 'p'), false, 'a refused turn gives the round back')
  undo()
  assert.equal(d.admits(scope, 'p'), false, 'undo is idempotent')
  const later = d.personTurn('s')
  d.taskDone('ws', 'TASK-5', { orchestratorSessionId: 's', hint: true })
  later()
  assert.equal(d.admits(scope, 'p'), true, 'undo never takes back a step someone else made')

  // An Orchestrator working through tasks without the person gets a round per completed task.
  const orch = sessionScope('orch')
  for (let i = 0; i < DISTILL_ROUND_LIMIT; i++) d.spend(orch, 'agent:orchestrator:orch')
  assert.equal(d.admits(orch, 'agent:orchestrator:orch'), false)
  d.taskDone('ws', 'TASK-7', { orchestratorSessionId: 'orch', hint: true })
  assert.equal(d.admits(orch, 'agent:orchestrator:orch'), true)

  const task = taskScope('ws', 'TASK-9')
  for (let i = 0; i < DISTILL_ROUND_LIMIT; i++) d.spend(task, 'agent')
  assert.equal(d.admits(task, 'agent'), false)
  d.taskDone('ws', 'TASK-9', { hint: false })
  assert.equal(d.admits(task, 'agent'), true, 'a completion closes the round of the work before it')

  // Bounded memory: the oldest keys go first and nothing grows without limit.
  d.closingGiven('s')
  for (let i = 0; i < 5000; i++) d.closingGiven('bulk-' + i)
  assert.equal(d.closingNote('bulk-4999'), '')
  assert.equal(d.closingNote('s'), BRAIN_CLOSING_NOTE, 'forgotten after many conversations: one repeat at worst')
})

test('distillation hints mention update by default and never while change proposals are explicitly off', () => {
  for (const on of [new BrainDistillation(), new BrainDistillation({ changes: true })]) {
    assert.equal(on.sessionInstructions, BRAIN_SESSION_INSTRUCTIONS)
    assert.match(on.sessionInstructions, /action "update"/)
    assert.match(on.closingNote('s'), /update 旧条目/)
    assert.match(on.taskDone('ws', 'TASK-1', { hint: true }), /update/)
  }
  const off = new BrainDistillation({ changes: false })
  assert.doesNotMatch(off.sessionInstructions, /"update"/)
  for (const note of [off.closingNote('s'), off.taskDone('ws', 'TASK-1', { hint: true })]) {
    assert.ok(note.length > 0)
    assert.doesNotMatch(note, /update/i)
  }
})

test('settings: Stage A/B default on, store explicit off, and preserve mixed switches', () => {
  assert.deepEqual(normalizeOrchestrationSettings({ brainDistillation: false }), { brainDistillation: false })
  assert.deepEqual(normalizeOrchestrationSettings({ brainDistillation: true }), {})
  assert.deepEqual(normalizeOrchestrationSettings({ brainChangeProposals: false }), { brainChangeProposals: false })
  assert.deepEqual(normalizeOrchestrationSettings({ brainChangeProposals: true }), {})
  assert.deepEqual(normalizeOrchestrationSettings({ brainDistillation: false, brainChangeProposals: true }), { brainDistillation: false })
  assert.deepEqual(normalizeOrchestrationSettings({ brainDistillation: true, brainChangeProposals: false }), { brainChangeProposals: false })
  assert.deepEqual(normalizeOrchestrationSettings({ brainDistillation: false, brainChangeProposals: false }),
    { brainDistillation: false, brainChangeProposals: false })
  assert.deepEqual(normalizeOrchestrationSettings({}), {})
})

test('BrainPropose description gains the decision rules only while distillation is on', () => {
  for (const changes of [false, true]) {
    const off = brainProposeDefinition(changes)
    const on = brainProposeDefinition(changes, true)
    assert.deepEqual(brainProposeDefinition(changes, false), off)
    assert.equal(on.description, off.description + ' ' + BRAIN_PROPOSE_DISTILL_RULES)
    assert.deepEqual(on.inputSchema, off.inputSchema)
    console.log(`BrainPropose description bytes (changes=${changes}): ${bytes(off.description)} -> ${bytes(on.description)} (+${bytes(on.description) - bytes(off.description)})`)
  }
  assert.match(BRAIN_PROPOSE_DISTILL_RULES, /this time, for now/)
  assert.match(BRAIN_PROPOSE_DISTILL_RULES, /committed evidence/)
})

function sessions(t, dir, cwd, name, deps) {
  const messages = []
  const starts = []
  const instructions = []
  let driver, sink
  const manager = new AgentSessionManager({
    storageFile: () => join(dir, name + '.json'),
    brainPrompt: async () => '',
    launch: (_id, _cwd, events, options) => {
      instructions.push(options?.developerInstructions)
      sink = events
      const previous = driver
      driver = {
        provider: 'codex', alive: true, busy: false, refuse: previous?.refuse ?? false, unknown: previous?.unknown ?? false, onStart: previous?.onStart,
        async open(input) { return this.sessionId = input.resumeSessionId ?? 'mock-' + starts.length },
        async close() { if (!this.alive) return; this.closing = true; this.alive = false; events.onExit('closed') },
        redactText: value => value,
        async startTurn({ prompt, turnKey }) {
          starts.push(turnKey)
          // What the model can do before the driver reports acceptance (an MCP call from the CLI).
          this.onStart?.(prompt)
          if (this.refuse) return { status: 'not_accepted', reason: 'busy' }
          if (this.unknown) return { status: 'unknown_acceptance', reason: 'pipe closed' }
          messages.push(prompt); this.key = turnKey; this.busy = true; return { status: 'accepted' }
        },
        async compactThread(turnKey) { starts.push(turnKey); this.key = turnKey; this.busy = true; return { status: 'accepted' } },
      }
      return driver
    },
    ...deps,
  })
  t.after(() => manager.dispose())
  return {
    manager, messages, starts, instructions, get driver() { return driver },
    complete() {
      driver.busy = false
      sink.onTurnCompleted(driver.key, { turnId: driver.key, stopReason: 'completed', error: null, usage: null, diff: null })
    },
    async start() { this.id = (await manager.create({ cwd, policy: 'read-only' })).id },
    async turn(text, used, extra) {
      const sent = await manager.send(this.id, { text, ...extra })
      if (sent.status !== 'accepted') return sent
      if (used !== undefined) sink.onContextUsage({ usage: { totalTokens: used }, contextWindow: 1000 })
      driver.busy = false
      sink.onTurnCompleted(driver.key, { turnId: driver.key, stopReason: 'completed', error: null, usage: null, diff: null })
      return sent
    },
  }
}

test('Direct: the closing check rides one person turn per context, and switching it on adds no turn', async t => {
  const dir = tmpDir(t, 'brain-distill-b-')
  const cwd = makeRepo(dir, { 'a.ts': 'export {}\n' })
  const script = async h => {
    await h.start()
    await h.turn('第一条消息内容', 100)
    await h.turn('系统唤醒的内容', 120, { hostComposed: true })
    await h.turn('第二条消息内容', 650)
    await h.turn('第三条消息内容', 700)
    await h.turn('第四条消息内容', 720)
    await h.turn('/compact')
    await h.turn('压缩后第一条', 100)
    await h.turn('压缩后第二条', 120)
    await h.turn('新线程第一条', 100, { freshContext: true })
    await h.turn('新线程第二条', 120)
  }
  const distill = new BrainDistillation({ changes: true })
  const on = sessions(t, dir, cwd, 'on', { brainMcp: () => true, brainDistill: distill })
  const off = sessions(t, dir, cwd, 'off', { brainMcp: () => true })
  await script(on)
  await script(off)
  assert.equal(on.starts.length, off.starts.length, 'no extra model turn')
  assert.equal(on.messages.length, off.messages.length)
  assert.equal(on.instructions[0], BRAIN_SESSION_INSTRUCTIONS)
  assert.equal(off.instructions[0], undefined)
  const expected = off.messages.map((m, i) => [0, 6, 7].includes(i) ? BRAIN_CLOSING_NOTE + m : m)
  assert.deepEqual(on.messages, expected,
    'first message, the first regular turn after the /compact briefing, and the first message of a new thread; nothing else changes')
  assert.equal(on.messages.filter(m => m.includes(BRAIN_DISTILL_NOTE)).length, 1, 'the 60% request is unchanged')
  assert.equal(on.messages[5], off.messages[5], 'never on the compaction briefing turn')
  assert.equal(on.messages[5], '压缩后第一条')
  assert.doesNotMatch(JSON.stringify(on.manager.getTimeline(on.id)), /收尾提醒/, 'the hint never shows as the person\'s words')

  // Person turns open proposal rounds before dispatch; a host-composed wake does not; a refused turn gives it back.
  const scope = sessionScope(on.id)
  for (let i = 0; i < DISTILL_ROUND_LIMIT; i++) distill.spend(scope, 'p')
  await on.turn('系统唤醒的内容', 130, { hostComposed: true })
  assert.equal(distill.admits(scope, 'p'), false)
  const seen = []
  on.driver.onStart = () => seen.push(distill.admits(scope, 'p'))
  on.driver.refuse = true
  assert.notEqual((await on.turn('被拒收的消息')).status, 'accepted')
  assert.deepEqual(seen, [true], 'a BrainPropose before acceptance already counts in the new round')
  assert.equal(distill.admits(scope, 'p'), false, 'the refused turn took its round back')
  on.driver.refuse = false
  await on.turn('第五条消息内容', 140)
  assert.deepEqual(seen, [true, true])
  assert.equal(distill.admits(scope, 'p'), true)
  on.driver.onStart = undefined

  // A stateless rollover replaces the thread: its briefing turn is the host's, the next person turn gets the check.
  const rolled = await on.manager.rolloverSession(on.id, '换脑简报内容')
  assert.equal(rolled.status, 'accepted', rolled.reason)
  on.complete()
  const settled = on.messages.length
  assert.equal(on.messages.at(-1).includes('收尾提醒'), false, 'not on the rollover briefing')
  await on.turn('换脑后第一条', 100)
  assert.equal(on.messages.at(-1), BRAIN_CLOSING_NOTE + '换脑后第一条')
  assert.equal(on.messages.length, settled + 1)

  // A refused first turn keeps the check for the next attempt; unknown acceptance on a rejoined thread does not re-send; without the tool there is nothing to ask.
  const refused = sessions(t, dir, cwd, 'refused', { brainMcp: () => true, brainDistill: new BrainDistillation({ changes: true }) })
  await refused.start()
  refused.driver.refuse = true
  assert.notEqual((await refused.turn('被拒收的消息')).status, 'accepted')
  refused.driver.refuse = false
  await refused.turn('重新发送的消息')
  assert.equal(refused.messages.at(-1), BRAIN_CLOSING_NOTE + '重新发送的消息')
  await refused.turn('/compact')
  await refused.turn('压缩简报轮', 100)
  refused.driver.unknown = true
  assert.equal((await refused.turn('结果未知的收尾提醒')).status, 'unknown_acceptance')
  refused.driver.unknown = false
  assert.equal((await refused.turn('恢复后不重发收尾提醒', 650)).status, 'accepted')
  assert.equal(refused.messages.at(-1), '恢复后不重发收尾提醒')
  refused.driver.unknown = true
  assert.equal((await refused.turn('结果未知的压缩前提示')).status, 'unknown_acceptance')
  refused.driver.unknown = false
  assert.equal((await refused.turn('恢复后不重发压缩前提示', 680)).status, 'accepted')
  assert.equal(refused.messages.at(-1), '恢复后不重发压缩前提示')
  const bare = sessions(t, dir, cwd, 'bare', { brainDistill: new BrainDistillation({ changes: true }) })
  await bare.start()
  assert.equal(bare.instructions[0], undefined, 'no developer distillation instructions when BrainPropose is not mounted')
  await bare.turn('第一条消息内容')
  assert.equal(bare.messages[0], '第一条消息内容')
})

test('Workstream over the real MCP server: the Orchestrator gets the done receipt, rounds survive the person closing a task, no extra wake', async t => {
  const run = async distill => {
    const root = tmpDir(t)
    const log = []
    const rt = await makeRuntime(t, {
      root, repo: makeRepo(root), extra: distill ? { brainDistill: distill } : {},
      behaviors: {
        dev: async ({ call, turn }) => {
          log.push(await call('UpdateTask', { taskId: 'TASK-1', status: 'in_review', appendNotes: 'round ' + turn }))
          // Task agents cannot close tasks: completion goes through the Orchestrator.
          await assert.rejects(call('UpdateTask', { taskId: 'TASK-1', status: 'done' }), e => e.code === 'permission_denied')
          return 'ready'
        },
      },
    })
    const { service, store, ws, wakes } = rt
    const orch = startMcp(service.orchestratorCredentials(ws.id))
    t.after(() => orch.close())
    await orch.call('CreateTask', { title: 'Export dirs', notes: 'isolate per task' })
    const idle = () => waitFor(() => store.listAgents(ws.id).find(a => a.handle === 'dev')?.status === 'idle', { timeoutMs: 10_000, label: 'dev idle' })
    await orch.call('SpawnAgent', { handle: 'dev', cli: 'codex', taskId: 'TASK-1', readOnly: true, brief: 'Do it, then report.' })
    await waitFor(() => wakes.length === 1, { timeoutMs: 10_000, label: 'first review wake' })
    await idle()
    const person = service.personCaller(ws.id)
    const replies = []
    // The person closes and reopens it; the next review is a new round.
    replies.push(service.updateTaskReply(person, { taskId: 'TASK-1', status: 'done' }))
    replies.push(service.updateTaskReply(person, { taskId: 'TASK-1', status: 'in_progress' }))
    await orch.call('SendMessage', { sessionId: 'dev', message: 'Please review again.' })
    await waitFor(() => wakes.length === 2, { timeoutMs: 10_000, label: 'second review wake' })
    await idle()
    replies.push(await orch.call('UpdateTask', { taskId: 'TASK-1', status: 'done' }))
    replies.push(await orch.call('UpdateTask', { taskId: 'TASK-1', status: 'done', appendNotes: 'again' }))
    replies.push(await orch.call('UpdateTask', { taskId: 'TASK-1', status: 'canceled' }))
    await delay(2_500)
    return { notes: replies.map(r => r.brainNote ?? null), agentNotes: log.map(r => r.brainNote ?? null), wakes: [...wakes], status: replies.map(r => r.task.status) }
  }
  const on = await run(new BrainDistillation({ changes: true }))
  const off = await run(undefined)
  assert.deepEqual(on.status, off.status)
  assert.deepEqual(off.notes, [null, null, null, null, null])
  assert.deepEqual(on.notes, [null, null, BRAIN_TASK_DONE_NOTE, null, null],
    'only the Orchestrator\'s real transition into done gets the receipt; the person, done → done and canceled do not')
  assert.deepEqual(on.agentNotes, [null, null], 'the task agent\'s own replies carry nothing: its findings go through the Orchestrator')
  assert.equal(on.wakes.length, off.wakes.length, 'no extra system wake')
  assert.equal(on.wakes.length, 2)
  for (let i = 0; i < 2; i++) {
    assert.match(on.wakes[i], /\[task-in-review\]/)
    assert.ok(on.wakes[i].includes(BRAIN_TASK_REVIEW_NOTE), 'review #' + i + ' carries the hint, also after the person closed and reopened the task')
    assert.ok(!off.wakes[i].includes('BrainPropose'))
  }
})

test('Swarm: members report findings in their [done] post and coordinators treat them as leads', () => {
  const session = { id: 'sw', title: 'T', objective: 'O', mode: 'swarm', repoRootPath: '/repo', targetBranch: 'main', memberCeiling: { permission: { permissionMode: 'ask' } } }
  const member = { name: 'dev', cliId: 'codex', cwd: '/wt', readOnly: false, channels: [] }
  const plain = buildMemberPreamble(session, member, [member])
  const withFindings = buildMemberPreamble(session, member, [member], false, BRAIN_MEMBER_FINDINGS)
  assert.equal(withFindings.replace(BRAIN_MEMBER_FINDINGS + '\n', ''), plain)
  assert.match(BRAIN_MEMBER_FINDINGS, /up to 3 lines under `Findings:`/)
  assert.match(BRAIN_MEMBER_FINDINGS, /never post only for findings/)
  const coord = buildSwarmCoordinatorInstructions(session, ['codex'])
  assert.equal(buildSwarmCoordinatorInstructions(session, ['codex'], BRAIN_COORDINATOR_FINDINGS).replace(BRAIN_COORDINATOR_FINDINGS + '\n', ''), coord)
  const task = { id: 'TASK-1', title: 't' }
  const nested = buildWorkstreamSwarmInstructions(session, task, ['codex'])
  assert.equal(buildWorkstreamSwarmInstructions(session, task, ['codex'], BRAIN_COORDINATOR_FINDINGS).replace(BRAIN_COORDINATOR_FINDINGS + '\n', ''), nested)
  assert.doesNotMatch(coord + nested + plain, /Findings:/)
})

test('BrainPropose: with distillation on the host caps proposals per round and per proposer', async t => {
  const dir = tmpDir(t, 'brain-distill-cap-')
  const cwd = makeRepo(dir, { 'a.ts': 'export const auto = true\n' })
  const root = join(dir, 'knowledge')
  let now = 1000
  const options = { secrets: () => ['hunter2-super-secret-value'], clock: () => ++now }
  const callers = { task: { role: 'task-agent', agentId: 'a', workstreamId: 'ws', taskId: 'TASK-1', handle: 'dev' } }
  const ws = {
    authenticate: token => callers[token] ?? null,
    context: () => ({ tools: [], toolDefs: [], errorFormat: 'json' }),
    store: { isWorkstreamReadOnly: () => false, getWorkstream: () => null, getAgent: (_, key) => key === 'a' ? { ...callers.task, id: 'a', cwd } : null },
  }
  const swarm = {
    authenticate: token => token === 'lobby' ? { role: 'lobby', sessionId: 's' } : null,
    getMember: () => null, ownerOf: () => 'ws', isSessionReadOnly: () => false,
  }
  const server = new AgentControlPlaneServer()
  const make = distill => {
    const brain = createBrainMcp({ root, secrets: options.secrets, sessions: { list: () => [{ id: 's', cwd }] }, swarm }, ws, distill)
    brain.attachWriter(new BrainProjects(root, options))
    return brain
  }
  const distill = new BrainDistillation({ changes: true })
  const brain = make(distill)
  server.mount(brain.extend(swarmControlMount(swarm)))
  server.mount(brain.extend(workstreamControlMount(ws)))
  const tokens = new AgentTokenTable()
  server.mount(brain.sessionPlane(tokens.scope('brain'), () => server.url('brain')).mount)
  await server.listen()
  t.after(() => server.close())
  const client = (plane, token) => { const c = startMcp({ url: server.url(plane), token }); t.after(() => c.close()); return c }
  const lobby = client('swarm', 'lobby')
  await lobby.tools()
  const listed = (await lobby.rpc('tools/list')).result.tools.find(d => d.name === 'BrainPropose')
  assert.ok(listed.description.endsWith(BRAIN_PROPOSE_DISTILL_RULES))
  const idea = title => ({ kind: 'decision', title, body: '因为 ' + title })
  for (let i = 1; i <= DISTILL_ROUND_LIMIT; i++) assert.equal((await lobby.call('BrainPropose', idea('决定 ' + i))).status, 'pending')
  const capped = await lobby.call('BrainPropose', idea('决定 4'))
  assert.equal(capped.status, 'limit')
  assert.match(capped.notice, /这一轮你已提交 3 条/)
  assert.equal((await lobby.call('BrainPropose', idea('决定 1'))).status, 'duplicate', 'a duplicate never spends or hits the cap first')
  distill.personTurn('s')
  assert.equal((await lobby.call('BrainPropose', idea('决定 4'))).status, 'pending')
  // A task agent's round is its task's completion round, separate from the conversation's.
  const task = client('workstream', 'task')
  for (let i = 1; i <= DISTILL_ROUND_LIMIT; i++) assert.equal((await task.call('BrainPropose', idea('经验 ' + i))).status, 'pending')
  assert.equal((await task.call('BrainPropose', idea('经验 4'))).status, 'limit')
  distill.taskDone('ws', 'TASK-1', { hint: false })
  assert.equal((await task.call('BrainPropose', idea('经验 4'))).status, 'pending')
  // The existing pending quota (5 per proposer) still applies on top.
  distill.taskDone('ws', 'TASK-1', { hint: false })
  assert.equal((await task.call('BrainPropose', idea('经验 5'))).status, 'pending')
  assert.equal((await task.call('BrainPropose', idea('经验 6'))).status, 'limit')
})
