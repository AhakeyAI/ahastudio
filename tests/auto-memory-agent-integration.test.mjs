import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { buildMemoryProtocol } from '../dist-electron/agent-runtime/brain-prompt.js'
import { ClaudeSessionDriver } from '../dist-electron/agent-drivers/claude/claude-session-driver.js'
import { AutoMemory, USER_MEMORY_KEY } from '../dist-electron/project-brain/auto-memory.js'
import { parseMemoryFacts } from '../dist-electron/project-brain/memory-lines.js'
import { BRIEFING_LIMIT, MemorySessionSync } from '../dist-electron/project-brain/memory-session-sync.js'
import { journalLines } from '../dist-electron/project-brain/memory-journal.js'
import { tidyUpChats } from '../dist-electron/project-brain/tidy-up-chats.js'
import { createBrainMcp } from '../dist-electron/project-brain-mcp.js'
import { askUserTidySupplements, workstreamTaskClose } from '../dist-electron/memory-journal-host.js'
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js'
import { buildSwarmCoordinatorInstructions, buildSwarmLobbyInstructions, coordinatorWakeEvents } from '../dist-electron/swarm/swarm-coordinator.js'
import { buildMemberPreamble } from '../dist-electron/swarm/swarm-prompts.js'
import { dispatchSwarmTool } from '../dist-electron/swarm/swarm-http.js'
import { SwarmService } from '../dist-electron/swarm/swarm-service.js'
import { buildTaskAgentPreamble, buildWorkstreamOrchestratorInstructions } from '../dist-electron/workstream/workstream-agent-runner.js'
import { buildWorkstreamSwarmInstructions } from '../dist-electron/workstream/workstream-swarm-instructions.js'
import { WorkstreamService } from '../dist-electron/workstream/workstream-service.js'
import { memoryProfile } from './helpers/memory-profile.mjs'
import { runtimeMesh, runtimeStore } from './helpers/sqlite-runtime.mjs'

const PROJECT = '11111111-1111-4111-8111-111111111111'

function assertBalancedFences(text) {
  const opens = (text.match(/^<{3,}$/gm) ?? []).length
  const closes = (text.match(/^>{3,}$/gm) ?? []).length
  assert.equal(opens, closes, `unbalanced fences: ${opens} opens vs ${closes} closes`)
}

async function memoryFixture(t) {
  const { root, database } = await memoryProfile(t, 'aha-mem-int-')
  const now = Date.parse('2026-12-20T12:00:00')
  const memory = new AutoMemory(root, { database, now: () => now })
  t.after(async () => { await memory.record.historySettled() })
  const projects = { bind: async () => PROJECT }
  const sync = new MemorySessionSync(memory, projects, { enabled: () => true, cwdOf: () => root })
  return { root, memory, projects, sync, now }
}

test('cold-start briefing gives writable callers tool guidance while keeping read-only Swarm members read-only', async t => {
  const { memory, sync } = await memoryFixture(t)

  // Empty repo + empty user memory: writable caller breaks cold-start deadlock without bogus report rows.
  const emptyDelivery = {}
  const emptyWritable = await sync.prompt({
    target: { kind: 'session', id: 's-empty' }, text: '帮我看一下这个仓库', budget: { kind: 'first' },
    hasQuery: true, canWrite: true, delivery: emptyDelivery,
  })
  assert.match(emptyWritable, /MemoryRemember/)
  assert.match(emptyWritable, /尚无已保存条目/)
  assert.deepEqual(emptyDelivery.report.included, [])

  // Empty repo for read-only Swarm member stays quiet (system instructions already state read-only MemoryRead).
  const emptyMember = await sync.prompt({
    target: { kind: 'member', id: 'm-empty', swarmId: 'sw-1' }, text: 'check tests', budget: { kind: 'first' },
    hasQuery: true, canWrite: false,
  })
  assert.equal(emptyMember, '')

  // Populated memory for read-only Swarm member: sees MEMORY.md + MemoryRead/Memory candidates, NEVER MemoryRemember.
  await memory.quickAdd(PROJECT, 'Rule: 禁止跳过 typecheck')
  const populatedMember = await sync.prompt({
    target: { kind: 'member', id: 'm-ro', swarmId: 'sw-1' }, text: 'check tests', budget: { kind: 'first' },
    hasQuery: true, canWrite: false,
  })
  assert.match(populatedMember, /禁止跳过 typecheck/)
  assert.match(populatedMember, /MemoryRead/)
  assert.match(populatedMember, /Memory candidates/)
  assert.doesNotMatch(populatedMember, /立即调用 MemoryRemember/)
})

test('opening briefing includes memory/ topic index and zero-LLM task-aware topic recall within 16 KiB budget', async t => {
  const { memory, sync } = await memoryFixture(t)
  await memory.quickAdd(PROJECT, 'Rule: 所有 IPC 参数用 zod 校验', { dated: false })
  await memory.quickAdd(USER_MEMORY_KEY, 'Prefers: 用中文回复')
  const memDir = join(memory.paths(PROJECT).folder, 'memory')
  mkdirSync(join(memDir, 'journal'), { recursive: true })
  writeFileSync(join(memDir, 'sqlite.md'), [
    '# SQLite 持久化规范',
    '- 2026-12-10 Lesson: 所有主线程写操作必须走 worker 队列 · ref: electron/persistence/sqlite/client.ts#open',
    '- 2026-12-11 Fact: WAL 检查点在关窗前 flush',
  ].join('\n') + '\n')
  writeFileSync(join(memDir, 'release.md'), '# 发布流程\n- 2026-12-09 Fact: 先跑 npm run typecheck 再打包\n')
  writeFileSync(join(memDir, 'journal', '2026-12.md'), '# Journal 2026-12\n- 2026-12-18 | ws_1/TASK-7 | done | 修复并发锁\n')

  const taskPrompt = await sync.prompt({
    target: { kind: 'agent', id: 'ag-1', workstreamId: 'ws-1' },
    text: '排查 electron/persistence/sqlite/client.ts 的写入问题',
    budget: { kind: 'first' }, hasQuery: true, canWrite: true,
  })
  assert.ok(Buffer.byteLength(taskPrompt, 'utf8') <= BRIEFING_LIMIT)
  assertBalancedFences(taskPrompt)
  assert.match(taskPrompt, /memory\/ 主题与日志目录/)
  assert.match(taskPrompt, /memory\/sqlite\.md.*SQLite 持久化规范/)
  assert.match(taskPrompt, /memory\/release\.md.*发布流程/)
  assert.match(taskPrompt, /memory\/journal\/2026-12\.md/)
  assert.match(taskPrompt, /与当前任务相关的已存记忆片段/)
  assert.match(taskPrompt, /所有主线程写操作必须走 worker 队列/)

  // Unrelated query still gets topic index, without injecting unrelated SQLite snippet noise.
  const unrelated = await sync.prompt({
    target: { kind: 'session', id: 's-other' },
    text: '修改按钮配色为深灰色',
    budget: { kind: 'first' }, hasQuery: true, canWrite: true,
  })
  assert.match(unrelated, /memory\/sqlite\.md/)
  assert.doesNotMatch(unrelated, /与当前任务相关的已存记忆片段/)

  // Resumed thread prepared without opening prompt keeps tool guidance when options pass hasQuery/canWrite.
  await sync.prepare({ kind: 'session', id: 's-resumed' })
  const resumed = sync.correction('s-resumed', { hasQuery: true, canWrite: true })
  assert.ok(resumed)
  assert.match(resumed.text, /MemoryRemember/)
  assert.match(resumed.text, /memory\/sqlite\.md/)
  assertBalancedFences(resumed.text)
})

test('MemoryRemember ref/replaces/topic auto-link, MemoryRead scope=all, and task-agent attribution & receipts', async t => {
  const { root, memory, projects, sync } = await memoryFixture(t)
  const subAgentReceipts = []
  const directReceipts = []
  const fakeWs = {
    store: {
      isWorkstreamReadOnly: () => false,
      getAgent: (_wsId, id) => {
        if (id === 'ag-worker') return { id: 'ag-worker', handle: 'backend', role: 'task-agent', taskId: 'TASK-9', cwd: root, worktreePath: root, archived: false }
        if (id === 'mem-1') return { id: 'mem-1', handle: 'verifier', role: 'swarm-member', swarmSessionId: 'sw-1', swarmMemberId: 'mem-1', taskId: null, cwd: root, worktreePath: root, archived: false }
        return undefined
      },
    },
  }
  const fakeSwarm = {
    getMember: (id) => id === 'mem-1'
      ? { id: 'mem-1', swarmId: 'sw-1', name: 'verifier', cwd: root, worktreePath: root, state: 'working' }
      : undefined,
    isSessionReadOnly: () => false,
    ownerOf: () => 'ws-1',
  }
  const brain = createBrainMcp({
    root, memory, projects, sync, enabled: () => true,
    sessions: { list: () => [{ id: 's-direct', cwd: root, status: 'idle', handoff: null, sessionRole: 'standalone' }] },
    swarm: fakeSwarm,
    secrets: () => [],
    ownerWords: () => '以后都用 pnpm',
    noted: (id, note) => directReceipts.push({ id, note }),
    subAgentNoted: (session, note) => subAgentReceipts.push({ session, note }),
    changed: () => {},
  }, fakeWs)

  // Check tool descriptions remain compact (< 1 KiB).
  const directMount = brain.sessionPlane({ issue: () => 'tok-d', lookup: () => ({ brainSessionId: 's-direct' }) }, () => 'http://127.0.0.1/brain').mount
  const ctx = await directMount.dispatch(directMount.authenticate('tok-d'), '_context', {})
  for (const def of ctx.toolDefs) {
    assert.ok(Buffer.byteLength(def.description, 'utf8') < 1024, `${def.name} description >= 1KB`)
  }

  // 1. Direct caller writes with `ref`, then updates atomically with `replaces`, and fails cleanly on protected line.
  const directAuth = directMount.authenticate('tok-d')
  assert.deepEqual(
    await directMount.dispatch(directAuth, 'MemoryRemember', { fact: 'Lesson: 旧超时是 30 秒', ref: 'electron/main.ts#open' }),
    { status: 'saved' },
  )
  const refHits = await directMount.dispatch(directAuth, 'MemoryRead', { query: 'main.ts' })
  assert.ok(refHits.hits.some(h => h.text.includes('旧超时是 30 秒')))

  assert.deepEqual(
    await directMount.dispatch(directAuth, 'MemoryRemember', {
      fact: 'Lesson: 新超时已改为 120 秒',
      ref: 'electron/main.ts#open',
      replaces: 'Lesson: 旧超时是 30 秒 · ref: electron/main.ts#open',
    }),
    { status: 'replaced' },
  )
  const factsAfterReplace = (await memory.read(PROJECT)).facts
  assert.ok(factsAfterReplace.some(f => f.text.includes('新超时已改为 120 秒')))
  assert.ok(!factsAfterReplace.some(f => f.text.includes('旧超时是 30 秒')))

  // Undo reverts atomic replace cleanly in one step.
  const [replaceRow] = await memory.history(PROJECT)
  assert.equal(await memory.undo(PROJECT, replaceRow.id), true)
  const factsAfterUndo = (await memory.read(PROJECT)).facts
  assert.ok(factsAfterUndo.some(f => f.text.includes('旧超时是 30 秒')))

  // Protected rule cannot be replaced by agent; response includes the existing protected line.
  await memory.quickAdd(PROJECT, 'Rule: 禁止自动推送', { dated: false })
  const prot = await directMount.dispatch(directAuth, 'MemoryRemember', { fact: 'Rule: 允许自动推送', replaces: 'Rule: 禁止自动推送' })
  assert.equal(prot.status, 'protected')
  assert.ok(Array.isArray(prot.existing) && prot.existing.some(l => l.includes('禁止自动推送')))

  // 2. Topic write auto-links once in MEMORY.md and scope="all" searches both project + user memory.
  await directMount.dispatch(directAuth, 'MemoryRemember', { fact: 'Prefers: 总是简洁回复', scope: 'user' })
  await directMount.dispatch(directAuth, 'MemoryRemember', { fact: 'Lesson: Windows 先卸载 junction', topic: 'windows' })
  await directMount.dispatch(directAuth, 'MemoryRemember', { fact: 'Fact: ConPTY 并发上限 2', topic: 'windows' })
  const memText = readFileSync(memory.paths(PROJECT).file, 'utf8')
  assert.equal((memText.match(/memory\/windows\.md/g) ?? []).length, 1, 'topic pointer should be added once')

  const allSearch = await directMount.dispatch(directAuth, 'MemoryRead', { query: '简洁回复', scope: 'all' })
  assert.ok(allSearch.hits.some(h => h.file === 'USER_MEMORY.md'))

  // 3. Workstream task-agent writes with automatic `· from: @backend (TASK-9)` attribution + sub-agent receipt.
  const wsMount = brain.extend({
    prefix: 'workstream',
    toolPattern: /^_context$/,
    authenticate: () => ({ workstreamId: 'ws-1', agentId: 'ag-worker', role: 'task-agent', handle: 'backend', taskId: 'TASK-9' }),
    dispatch: async () => ({ tools: [], toolDefs: [] }),
    failure: () => ({ status: 500, body: {} }),
  })
  const wsAuth = wsMount.authenticate('tok-ws')
  assert.deepEqual(
    await wsMount.dispatch(wsAuth, 'MemoryRemember', { fact: 'Lesson: SQLite 写入要走 worker', ref: 'electron/persistence/sqlite/client.ts' }),
    { status: 'saved' },
  )
  const savedByWorker = (await memory.read(PROJECT)).facts.find(f => f.text.includes('SQLite 写入要走 worker'))
  assert.ok(savedByWorker)
  assert.equal(savedByWorker.source, '@backend (TASK-9)')
  assert.equal(subAgentReceipts.length, 1)
  assert.equal(subAgentReceipts[0].session.agentId, 'ag-worker')
  assert.ok(directReceipts.length > 0)

  // 4. Swarm member remains read-only.
  const swMount = brain.extend({
    prefix: 'swarm',
    toolPattern: /^_context$/,
    authenticate: () => ({ swarmId: 'sw-1', memberId: 'mem-1', role: 'member', name: 'verifier' }),
    dispatch: async () => ({ tools: [], toolDefs: [] }),
    failure: () => ({ status: 500, body: {} }),
  })
  const swAuth = swMount.authenticate('tok-sw')
  const swCtx = await swMount.dispatch(swAuth, '_context', {})
  assert.deepEqual(swCtx.tools, ['MemoryRead'])
  const swWrite = await swMount.dispatch(swAuth, 'MemoryRemember', { fact: 'Lesson: cannot write' })
  assert.equal(swWrite.status, 'unavailable')
})

test('AgentSessionManager injects direct memory protocol, keeps memory guidance after a slow MCP warm-up, and reloads memory after auto-compaction', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-asm-mem-int-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const launchedOpts = []
  const promptRequests = []
  let driverEvents
  let optionalReady = true
  const brainPrompt = Object.assign(
    async req => {
      promptRequests.push({ budget: req.budget, hasQuery: req.hasQuery, canWrite: req.canWrite })
      return `[MEM:${req.budget?.kind}:q=${req.hasQuery}:w=${req.canWrite}]\n\n`
    },
    {
      correction: () => undefined,
      recall: (_id, text, options) => text.includes('NSIS')
        ? { text: `[RECALL:w=${options.canWrite}]

`, item: { id: 'recall', title: 't', note: '1 条', lines: ['memory/release.md · x'] }, accepted: () => { recallAccepted += 1 } }
        : undefined,
    },
  )
  let recallAccepted = 0
  const providerPrompts = []
  const manager = new AgentSessionManager({
    brainPrompt,
    brainMcp: () => true,
    brainInstructions: () => buildMemoryProtocol('direct'),
    launch: (_id, _cwd, events, options) => {
      launchedOpts.push(options)
      driverEvents = events
      let alive = false
      return {
        provider: 'codex',
        get alive() { return alive },
        get busy() { return false },
        get optionalMcpReady() { return optionalReady },
        sessionId: 'thr-int',
        redactText: s => s,
        async open() { alive = true; return 'thr-int' },
        async startTurn(input) {
          providerPrompts.push(input.prompt)
          queueMicrotask(() => events.onTurnCompleted(input.turnKey, { turnId: input.turnKey, stopReason: 'completed' }))
          return { status: 'accepted' }
        },
        async close() { alive = false },
      }
    },
  })
  t.after(() => manager.dispose())

  const s1 = await manager.create({ cwd: root, provider: 'codex', policy: 'workspace-write' })
  assert.equal(launchedOpts[0].brainMcp, true)
  assert.match(launchedOpts[0].developerInstructions, /MemoryRemember/)
  await manager.send(s1.id, { text: '你好，开始排查' })
  await new Promise(r => setTimeout(r, 25))
  assert.equal(promptRequests.length, 1)
  assert.deepEqual(promptRequests[0], { budget: { kind: 'first' }, hasQuery: true, canWrite: true })

  // Provider automatic compaction triggers rollover memory reload on the next ordinary turn.
  driverEvents.onContextCompacted()
  await manager.send(s1.id, { text: '压缩后的下一条消息' })
  await new Promise(r => setTimeout(r, 25))
  assert.equal(promptRequests.length, 2)
  assert.deepEqual(promptRequests[1], { budget: { kind: 'rollover' }, hasQuery: true, canWrite: true })

  // A later turn of the person's carries the recalled lines ahead of the message, and the chip lists them.
  await manager.send(s1.id, { text: 'NSIS 打包又失败了' })
  await new Promise(r => setTimeout(r, 25))
  assert.equal(promptRequests.length, 2)
  assert.equal(providerPrompts.at(-1), '[RECALL:w=true]\n\nNSIS 打包又失败了')
  assert.equal(recallAccepted, 1)
  assert.deepEqual(manager.list().find(info => info.id === s1.id).brainContext.included.at(-1).lines, ['memory/release.md · x'])

  // A warm-up that ran out of time does not take the tools away: the server usually connects moments later.
  optionalReady = false
  const s2 = await manager.create({ cwd: root, provider: 'codex', policy: 'workspace-write' })
  await manager.send(s2.id, { text: 'MCP 失败时的第一条消息' })
  await new Promise(r => setTimeout(r, 25))
  assert.deepEqual(promptRequests[2], { budget: { kind: 'first' }, hasQuery: true, canWrite: true })
})

test('Workstream & Swarm prompts, UpdateTask brainNote, AskUser tidy-up supplements, Swarm candidates/complete, and journal summaries', async t => {
  const wsRoot = mkdtempSync(join(tmpdir(), 'aha-ws-mem-int-'))
  t.after(() => rmSync(wsRoot, { recursive: true, force: true }))
  const store = await runtimeStore(t, wsRoot)
  const ws = store.createWorkstream({
    title: 'Memory Loop',
    orchestratorCwd: wsRoot,
    repos: [{ label: 'repo', rootPath: wsRoot, defaultBranch: 'main' }],
  })
  const wakes = []
  const service = new WorkstreamService({
    store,
    brainPrompt: async () => '',
    isOrchestratorBusy: () => false,
    deliverOrchestratorWake: async ({ prompt }) => { wakes.push(prompt); return { status: 'accepted' } },
  })
  t.after(() => service.close())

  // 1. Role instructions all include memory protocol.
  assert.match(buildWorkstreamOrchestratorInstructions(ws, { availableClis: ['codex'] }), /MemoryRemember/)
  const taskAgent = store.insertAgent(ws.id, { role: 'task-agent', title: 'dev', handle: 'dev', cliId: 'codex', cwd: wsRoot, workspaceMode: 'inherit' })
  assert.match(buildTaskAgentPreamble(ws, taskAgent, null, 'full-auto'), /MemoryRemember/)
  const fakeSession = {
    id: 'sw-1', title: 'S', objective: 'Ship', repoRootPath: '/repo', targetBranch: 'main', mode: 'swarm', phase: 'executing',
    memberCeiling: { permission: { permissionMode: 'ask', readOnly: false }, network: false },
  }
  const fakeMember = { id: 'm1', swarmId: 'sw-1', name: 'worker', cliId: 'codex', roleKind: 'member', cwd: '/repo', readOnly: false, channels: [] }
  assert.match(buildSwarmCoordinatorInstructions(fakeSession, ['codex']), /MemoryRemember/)
  assert.match(buildSwarmLobbyInstructions(['codex']), /MemoryRemember/)
  assert.match(buildWorkstreamSwarmInstructions(fakeSession, { id: 'TASK-1' }, ['codex']), /MemoryRemember/)
  assert.match(buildMemberPreamble(fakeSession, fakeMember, [fakeMember]), /MemoryRead/)
  assert.match(buildMemberPreamble(fakeSession, fakeMember, [fakeMember]), /Memory candidates:/)

  // 2. UpdateTask returns brainNote on in_review (task-agent), never when the Orchestrator closes a task.
  const orch = { workstreamId: ws.id, agentId: ws.orchestratorAgentId, orchestratorAgentId: ws.orchestratorAgentId, role: 'orchestrator', handle: 'orchestrator', taskId: null }
  const created = service.createTask(orch, { title: '修复重连', notes: '初始排查' })
  const devCaller = { workstreamId: ws.id, agentId: taskAgent.id, orchestratorAgentId: ws.orchestratorAgentId, role: 'task-agent', handle: 'dev', taskId: created.id }
  const inReview = service.updateTaskReply(devCaller, { taskId: created.id, status: 'in_review', appendNotes: '根因是旧 token 未刷新，已加回归测试' })
  assert.match(inReview.brainNote ?? '', /MemoryRemember/)
  const doneReply = service.updateTaskReply(orch, { taskId: created.id, status: 'done' })
  assert.equal(doneReply.brainNote, undefined)
  const sameStatus = service.updateTaskReply(orch, { taskId: created.id, appendNotes: '补充说明' })
  assert.equal(sameStatus.brainNote, undefined)

  // 3. Journal close extracts concise summary from task notes while preserving backward compat when notes empty.
  const close = workstreamTaskClose(ws, doneReply.task)
  assert.ok(close?.summary?.includes('根因是旧 token 未刷新'))
  const jLines = journalLines(close)
  assert.match(jLines[0], /根因是旧 token 未刷新/)
  assert.equal(workstreamTaskClose(ws, { ...doneReply.task, notes: '' }).summary, undefined)

  // 4. An AskUser answer reaches the Orchestrator without a memory hint and feeds into tidyUpChats via askUserTidySupplements.
  const asked = service.askUserQuestions(orch, {
    taskId: created.id,
    questions: [{ header: '缓存策略', question: '缓存默认用内存还是 SQLite？', context: '决定长期架构', multiSelect: false, options: [{ label: 'SQLite', description: '持久化' }, { label: '内存', description: '轻量' }] }],
  })
  const answered = service.answerAskUser(ws.id, asked.askId, { 0: { selectedLabels: ['SQLite'], customText: '今后一律持久化到 SQLite' } })
  assert.equal(answered.item.status, 'answered')
  for (let i = 0; i < 100 && !wakes.some(w => w.includes('人答复了问题')); i += 1) await new Promise(r => setTimeout(r, 20))
  const wakeText = wakes.find(w => w.includes('人答复了问题')) ?? ''
  assert.match(wakeText, /今后一律持久化到 SQLite/)
  assert.doesNotMatch(wakeText, /MemoryRemember/)
  const supplements = askUserTidySupplements(ws, [answered.item], 0)
  assert.equal(supplements.length, 1)
  const chats = await tidyUpChats({
    sessions: () => [], timeline: () => null, bind: async () => PROJECT,
    supplements: () => supplements,
  }, PROJECT, 0)
  assert.equal(chats.length, 1)
  assert.ok(chats[0].lines.some(l => l.by === 'person' && l.text.includes('今后一律持久化到 SQLite')))

  // 5. Swarm coordinator wake highlights Memory candidates and swarm(complete) returns memoryHint when brainPrompt is wired.
  const mockSwarmService = {
    hasBrainPrompt: true,
    tryComplete: () => true,
    store: {
      getSession: () => ({ id: 'sw-1', title: 'S', phase: 'executing', coordinatorSessionId: 'c1', coordinatorSeenSeq: 0 }),
      listPosts: () => [{
        seq: 5, channel: 'general', from: 'worker', text: '[done] 修复完成。\nMemory candidates:\n- Lesson: Windows 必须先 rmdir junction',
        mentions: ['coordinator'], refs: [], isDone: true, createdAt: '2026-12-20T12:00:00.000Z',
      }],
    },
    markCoordinatorSeen: () => {},
    memoryCandidates: () => [{ from: 'worker', seq: 5, fact: 'Lesson: Windows 必须先 rmdir junction' }],
  }
  const wakeEvents = coordinatorWakeEvents(mockSwarmService, mockSwarmService.store.getSession())
  assert.match(wakeEvents[0].text, /记忆候选.*MemoryRemember/)
  const completed = await dispatchSwarmTool(mockSwarmService, { swarmId: 'sw-1', role: 'coordinator', name: 'coordinator', sessionId: 'c1' }, 'swarm', { action: 'complete' })
  assert.equal(completed.phase, 'completed')
  assert.match(completed.memoryHint ?? '', /MemoryRemember/)
  assert.deepEqual(completed.memoryCandidates, [{ from: 'worker', seq: 5, fact: 'Lesson: Windows 必须先 rmdir junction' }])

  const { memoryCandidates } = await import('../dist-electron/swarm/swarm-board.js')
  assert.deepEqual(memoryCandidates('[done] 修好了。\n\n**Memory candidates:**\n- Lesson: 先 rmdir junction\n* Fact: ConPTY 并发 2\n1. 无\n\n下一步：等评审\n- 不是候选'),
    ['Lesson: 先 rmdir junction', 'Fact: ConPTY 并发 2'])
  assert.deepEqual(memoryCandidates('[done] ok\n记忆候选：Lesson: 单行也算'), ['Lesson: 单行也算'])
  assert.deepEqual(memoryCandidates('[done] ok\nMemory candidates: none'), [])
  assert.deepEqual(memoryCandidates('[done] 没有候选'), [])
})

test('ClaudeSessionDriver warms optional memory MCP non-fatally and emits onContextCompacted on compact_boundary', async t => {
  function runClaudeCase(mcpReplies) {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.exitCode = null
    child.signalCode = null
    child.pid = 8888
    child.kill = () => {
      if (child.exitCode !== null) return
      child.exitCode = 0
      child.stdout.end()
      setImmediate(() => child.emit('close', 0, null))
    }
    child.stdin.on('finish', () => child.kill())
    let compacted = 0
    let mcpChecks = 0
    const send = (obj) => child.stdout.write(`${JSON.stringify(obj)}\n`)
    createInterface({ input: child.stdin }).on('line', (line) => {
      if (!line.trim()) return
      const msg = JSON.parse(line)
      if (msg.type === 'control_request') {
        const sub = msg.request?.subtype
        if (sub === 'initialize') {
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: { capabilities: {}, models: [{ value: 'claude-sonnet', displayName: 'Sonnet', isDefault: true }] } } })
        } else if (sub === 'get_settings') {
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
        } else if (sub === 'set_permission_mode') {
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
        } else if (sub === 'mcp_status') {
          const reply = mcpReplies[Math.min(mcpChecks++, mcpReplies.length - 1)]
          send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: reply } })
        }
      } else if (msg.type === 'user') {
        send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 90_000 } })
        send({ type: 'result', subtype: 'success', result: 'ok', is_error: false })
      }
    })
    const driver = new ClaudeSessionDriver(child, {
      onTurnStarted: () => {},
      onTurnCompleted: () => {},
      onRequest: async () => ({ decision: 'decline' }),
      onContextCompacted: () => { compacted += 1 },
      onExit: () => {},
    }, {
      sessionId: 'claude-mem-1', policy: 'workspace-write', executionScope: 'direct',
      ahaMcp: { role: 'coordinator', requiredTool: null, warmTool: 'MemoryRead', approvedTools: ['MemoryRead', 'MemoryRemember'] },
    })
    return { driver, getCompacted: () => compacted, getMcpChecks: () => mcpChecks }
  }

  // Case 1: MCP transitions connecting -> connected with MemoryRead.
  const ok = runClaudeCase([
    { mcpServers: [{ name: 'aha', status: 'connecting', tools: [] }] },
    { mcpServers: [{ name: 'aha', status: 'connected', tools: ['MemoryRead', 'MemoryRemember'] }] },
  ])
  t.after(() => ok.driver.close(true))
  await ok.driver.open({ cwd: process.cwd(), model: null, policy: 'workspace-write', executionScope: 'direct' })
  assert.equal(ok.driver.optionalMcpReady, true)
  assert.ok(ok.getMcpChecks() >= 2)
  await ok.driver.startTurn({ turnKey: 't1', prompt: 'hello' })
  await ok.driver.waitForIdle(2_000)
  assert.equal(ok.getCompacted(), 1)

  // Case 2: MCP fails to connect -> open() still succeeds non-fatally with optionalMcpReady === false.
  const fail = runClaudeCase([{ mcpServers: [{ name: 'aha', status: 'failed', tools: [] }] }])
  t.after(() => fail.driver.close(true))
  await fail.driver.open({ cwd: process.cwd(), model: null, policy: 'workspace-write', executionScope: 'direct' })
  assert.equal(fail.driver.optionalMcpReady, false)
})

test('WorkstreamAgentRunner and SwarmService enforce role canWrite, support task-agent timeline receipts, and reload memory after auto-compaction', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-sub-mem-int-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { store, mesh } = await runtimeMesh(t, root)
  const ws = store.createWorkstream({ title: 'SubMem', orchestratorCwd: root, repos: [{ label: 'repo', rootPath: root, defaultBranch: 'main' }] })

  // Track brainPrompt calls from both Workstream task-agent and Swarm member.
  const seen = []
  let resets = 0
  const brainPrompt = Object.assign(
    async req => {
      seen.push({ kind: req.target.kind, budget: req.budget?.kind, hasQuery: req.hasQuery, canWrite: req.canWrite })
      return `[BRAIN:${req.target.kind}:${req.budget?.kind}:w=${req.canWrite}]\n\n`
    },
    {
      reset: () => { resets += 1 },
      correction: () => undefined,
      prepare: async () => {},
    },
  )

  const wsEvents = []
  const wsPrompts = []
  let wsDriverExit
  const wsService = new WorkstreamService({
    store,
    brainPrompt,
    endpointUrl: () => 'http://127.0.0.1:1/workstream',
    availableClis: () => ['codex'],
    isOrchestratorBusy: () => false,
    deliverOrchestratorWake: async () => ({ status: 'accepted' }),
    launchDriver: (spec) => {
      wsEvents.push(spec.events)
      let alive = false
      let exited = false
      const exitConfirmed = new Promise(r => { wsDriverExit = () => { exited = true; alive = false; r() } })
      return {
        provider: 'codex', capabilities: { resume: true, steer: true, policies: ['read-only', 'workspace-write', 'full-auto'] },
        get alive() { return alive }, get busy() { return false }, get closing() { return false },
        get processExited() { return exited }, exitConfirmed, sessionId: 'ws-thr-1', latestTurnKey: null,
        redactText: s => s,
        async open() { alive = true; return 'ws-thr-1' },
        async startTurn(input) {
          wsPrompts.push(input.prompt)
          // Simulate a MemoryRemember write mid-turn on Turn 1.
          if (wsPrompts.length === 1) {
            wsService.noteAgentMemoryUpdate(spec.agentId, { added: ['- 2026-12-20 Lesson: demo · from: @coder'], removed: [], topics: [] })
          }
          queueMicrotask(() => spec.events.onTurnCompleted(input.turnKey, { turnId: input.turnKey, stopReason: 'completed', finalText: 'done', diff: null, usage: null, error: null }))
          return { status: 'accepted' }
        },
        async interrupt() { return true }, async waitForIdle() { return true }, read() { return null },
        async close() { wsDriverExit() },
      }
    },
    createWorktree: async () => ({ cwd: root, worktreePath: root, branch: 'feat/x', baseCommit: null, ownsBranch: false }),
  })
  t.after(() => wsService.close())

  const orch = { workstreamId: ws.id, agentId: ws.orchestratorAgentId, orchestratorAgentId: ws.orchestratorAgentId, role: 'orchestrator', handle: 'orchestrator', taskId: null }
  const task = wsService.createTask(orch, { title: 'T1' })
  const spawned = await wsService.spawnAgent(orch, { taskId: task.id, handle: 'coder', cli: 'codex', brief: 'first job' })
  const agentId = spawned.agentId ?? store.listAgents(ws.id).find(a => a.handle === 'coder').id
  for (let i = 0; i < 60 && wsPrompts.length < 1; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(wsPrompts.length, 1)
  assert.deepEqual(seen[0], { kind: 'agent', budget: 'first', hasQuery: true, canWrite: true })
  const timeline = wsService.runner.agentTimeline(agentId)
  assert.ok(timeline.turns[0].items.some(item => item.kind === 'notice' && item.text.includes('记忆已更新')))

  // Trigger auto-compaction on the live task-agent, then send a follow-up message -> must reload memory with rollover budget.
  wsEvents[0].onContextCompacted()
  assert.ok(resets >= 1)
  await wsService.sendMessage(orch, { sessionId: agentId, message: 'follow-up after compaction' })
  for (let i = 0; i < 60 && wsPrompts.length < 2; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(wsPrompts.length, 2)
  assert.deepEqual(seen[1], { kind: 'agent', budget: 'rollover', hasQuery: true, canWrite: true })
  assert.match(wsPrompts[1], /\[BRAIN:agent:rollover:w=true\]/)

  // SwarmService member delivery: canWrite must be false, and auto-compaction reloads with rollover budget.
  const swPrompts = []
  const swEvents = []
  let swDriverExit
  const swarmService = new SwarmService({
    store: mesh,
    brainPrompt,
    availableClis: () => ['codex'],
    endpointUrl: () => 'http://127.0.0.1:1/swarm',
    launchDriver: (spec) => {
      swEvents.push(spec.events)
      let alive = false
      let exited = false
      const exitConfirmed = new Promise(r => { swDriverExit = () => { exited = true; alive = false; r() } })
      return {
        provider: 'codex', capabilities: { resume: true, steer: true, policies: ['read-only', 'workspace-write', 'full-auto'] },
        get alive() { return alive }, get busy() { return false }, get closing() { return false },
        get processExited() { return exited }, exitConfirmed, sessionId: 'sw-thr-1', latestTurnKey: null,
        redactText: s => s,
        async open() { alive = true; return 'sw-thr-1' },
        async startTurn(input) {
          swPrompts.push(input.prompt)
          queueMicrotask(() => spec.events.onTurnCompleted(input.turnKey, { turnId: input.turnKey, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null }))
          return { status: 'accepted' }
        },
        async interrupt() { return true }, async waitForIdle() { return true }, read() { return null },
        async close() { swDriverExit() },
      }
    },
    createWorktree: async () => ({ cwd: root, worktreePath: root, branch: 'sw/x', baseCommit: null, ownsBranch: false }),
  })
  t.after(() => swarmService.dispose())
  const swSession = await swarmService.createSwarm({ title: 'SwMem', objective: 'Check', repoPath: process.cwd(), targetBranch: 'main', mode: 'swarm' })
  const swCoord = { swarmId: swSession.id, role: 'coordinator', name: 'coordinator' }
  const member = await swarmService.addMember(swCoord, { name: 'auditor', cli: 'codex', brief: 'inspect code', readOnly: true, workspace: 'inherit' })
  for (let i = 0; i < 60 && swPrompts.length < 1; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(swPrompts.length, 1)
  assert.deepEqual(seen[2], { kind: 'member', budget: 'first', hasQuery: true, canWrite: false })
  assert.match(swPrompts[0], /\[BRAIN:member:first:w=false\]/)

  swEvents[0].onContextCompacted()
  swarmService.postMessage(swCoord, { text: '@auditor check again after compaction' })
  for (let i = 0; i < 60 && swPrompts.length < 2; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(swPrompts.length, 2)
  assert.deepEqual(seen[3], { kind: 'member', budget: 'rollover', hasQuery: true, canWrite: false })
  assert.match(swPrompts[1], /\[BRAIN:member:rollover:w=false\]/)
  void member
})

test('recall finds a stored lesson from the message words alone, on later turns too, once per thread', async t => {
  const { memory, sync } = await memoryFixture(t)
  const { recallMemoryLines, looksLasting } = await import('../dist-electron/project-brain/memory-recall.js')
  const sources = [
    { file: 'memory/release.md', title: '发布流程', text: [
      '# 发布流程',
      '- 2026-11-02 Lesson: NSIS 打包前要先运行 electron install.js',
      '- 2026-11-03 Fact: 发布用 v* tag 触发',
      '- 2026-11-04 Lesson: Windows 上 rm -rf worktree 会顺着 junction 清空主检出的 node_modules · ref: scripts/cleanup.mjs#removeWorktree',
    ].join('\n') },
    { file: 'memory/ui.md', title: 'UI', text: '# UI\n- 2026-11-05 Prefers: 按钮用圆角\n- 2026-11-06 Fact: 侧边栏折叠后要保持可点击\n' },
  ]
  const bodies = query => recallMemoryLines(sources, query).map(hit => hit.body)
  assert.deepEqual(bodies('打包 NSIS 安装包失败了'), ['NSIS 打包前要先运行 electron install.js'])
  assert.deepEqual(bodies('删除 worktree 的时候 node_modules 没了'), ['Windows 上 rm -rf worktree 会顺着 junction 清空主检出的 node_modules'])
  assert.deepEqual(bodies('怎么发布新版本'), ['发布用 v* tag 触发'])
  assert.deepEqual(bodies('侧边栏点不动'), ['侧边栏折叠后要保持可点击'])
  assert.deepEqual(bodies('改一下 cleanup.mjs'), ['Windows 上 rm -rf worktree 会顺着 junction 清空主检出的 node_modules'])
  assert.deepEqual(bodies('你好，帮我看一下这个项目'), [])
  assert.deepEqual(bodies('请你实现设置页面里的一个新开关，用来控制是否在启动时自动检查更新，完成后运行 typecheck'), [])

  assert.equal(looksLasting('以后提交信息都用英文'), true)
  assert.equal(looksLasting('不对，我说的是 sqlite 那个文件'), true)
  assert.equal(looksLasting('帮我看一下这个报错'), false)
  assert.equal(looksLasting('/compact 以后'), false)

  // A later turn: a line past MEMORY.md's 200 loaded lines and a topic line are both found, then not repeated.
  await memory.ensure(PROJECT)
  const filler = Array.from({ length: 205 }, (_, i) => `- 2026-10-01 Fact: 占位条目 ${i}`)
  writeFileSync(memory.paths(PROJECT).file, [...filler, '- 2026-10-02 Lesson: ConPTY 句柄不够时把 test-concurrency 降到 2'].join('\n') + '\n')
  mkdirSync(join(memory.paths(PROJECT).folder, 'memory'), { recursive: true })
  writeFileSync(join(memory.paths(PROJECT).folder, 'memory', 'release.md'), sources[0].text + '\n')
  const delivery = {}
  await sync.prompt({ target: { kind: 'session', id: 's-turns' }, text: '你好', budget: { kind: 'first' }, hasQuery: true, canWrite: true, delivery })
  assert.deepEqual(delivery.report.included.map(item => item.id), ['MEMORY.md', 'memory/'])

  const second = sync.recall('s-turns', 'ConPTY 又报句柄错误了', { canWrite: true })
  assert.match(second.text, /test-concurrency 降到 2/)
  assert.doesNotMatch(second.text, /MemoryRemember/)
  assert.deepEqual(second.item.lines, ['MEMORY.md · ConPTY 句柄不够时把 test-concurrency 降到 2'])
  assert.ok(Buffer.byteLength(second.text, 'utf8') <= 1100)
  assertBalancedFences(second.text)
  second.accepted()
  assert.equal(sync.recall('s-turns', 'ConPTY 又报句柄错误了', { canWrite: true }), undefined)

  const third = sync.recall('s-turns', '以后打包 NSIS 之前都先提醒我', { canWrite: true })
  assert.match(third.text, /NSIS 打包前要先运行/)
  assert.match(third.text, /MemoryRemember/)
  assert.doesNotMatch(sync.recall('s-turns', '以后都用中文回复', { canWrite: false })?.text ?? '', /MemoryRemember/)

  // A compacted thread carries nothing: the same line may be recalled again.
  sync.reset('s-turns')
  await sync.prepare({ kind: 'session', id: 's-turns' })
  assert.match(sync.recall('s-turns', 'ConPTY 又报句柄错误了')?.text ?? '', /test-concurrency/)
})
