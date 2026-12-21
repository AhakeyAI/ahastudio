// Memory UX pack A regressions: nested Swarm board "记住", ACP memory tool names, first / post-compaction
// recall and save nudge, one memory read per turn, follow-up recall for sub-agents and Swarm members.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js'
import { MemorySessionSync } from '../dist-electron/project-brain/memory-session-sync.js'
import { AgentSessionManager } from '../dist-electron/orchestration/agent-session-manager.js'
import { parseAhaMcpToolName } from '../dist-electron/orchestration/headless-workers.js'
import { SwarmService } from '../dist-electron/swarm/swarm-service.js'
import { WorkstreamService } from '../dist-electron/workstream/workstream-service.js'
import { memoryProfile } from './helpers/memory-profile.mjs'
import { runtimeMesh } from './helpers/sqlite-runtime.mjs'

const PROJECT = '22222222-2222-4222-8222-222222222222'
const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const bundleDir = mkdtempSync(join(tmpdir(), 'aha-mem-pack-a-'))
test.after(() => rmSync(bundleDir, { recursive: true, force: true }))

async function bundle(name, contents) {
  const outfile = join(bundleDir, `${name}.cjs`)
  await build({ stdin: { contents, resolveDir: repoRoot, loader: 'tsx' }, outfile, bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', logLevel: 'silent' })
  const mod = await import(pathToFileURL(outfile).href)
  return mod.default ?? mod
}

const ui = await bundle('ui', `
  import { createElement } from 'react';
  import { renderToStaticMarkup } from 'react-dom/server';
  import { UnifiedBoardItem } from './src/components/swarm/SwarmBoard.tsx';
  import { mergeUnifiedBoardEntries } from './src/lib/workstream-panel-model.ts';
  export * from './src/lib/memory-candidate-state.ts';
  export { memoryToolKey, memoryToolUse, classifyWorkItem } from './src/lib/session-work-log-model.ts';
  export const renderNestedPost = (post, memoryTarget) => {
    const [entry] = mergeUnifiedBoardEntries({ events: [], swarmPosts: [post], swarmSessionId: 'sw-1', swarmTaskId: 'TASK-1' });
    return renderToStaticMarkup(createElement(UnifiedBoardItem, { entry, highlighted: false, onRef: () => {}, knownSeqs: new Set(), memoryTarget }));
  };
`)

async function memoryFixture(t) {
  const { root, database } = await memoryProfile(t, 'aha-mem-pack-a-')
  const memory = new AutoMemory(root, { database, now: () => Date.parse('2026-12-21T10:00:00') })
  t.after(async () => { await memory.record.historySettled() })
  await memory.ensure(PROJECT)
  const sync = new MemorySessionSync(memory, { bind: async () => PROJECT }, { enabled: () => true, cwdOf: () => root })
  return { root, memory, sync }
}

const pause = ms => new Promise(r => setTimeout(r, ms))
async function until(check, label, ms = 3_000) {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out: ${label}`)
    await pause(10)
  }
}

// --- 1. Nested Swarm board ---------------------------------------------------------------------

const DONE_POST = {
  seq: 7, from: 'auditor', text: '@coordinator [done] 审查完毕\n\nMemory candidates:\n- 打包前先运行 electron install.js\n- 发布用 v* tag 触发',
  mentions: ['coordinator'], channel: 'main', isDone: true, refs: [], createdAt: '2026-12-21T10:00:00.000Z',
}

test('the Workstream board offers "记住" on a nested Swarm [done] post, with state kept across remounts', () => {
  ui.memoryCandidateStore.reset()
  // A nested Swarm is coordinated by the Orchestrator conversation, whose repository owns the memory.
  const target = ui.swarmMemoryTarget({ id: 'sw-1', coordinatorSessionId: 'orch-session' })
  assert.deepEqual(target, { kind: 'session', id: 'orch-session' })
  const html = ui.renderNestedPost(DONE_POST, target)
  assert.match(html, /记忆候选/)
  assert.equal((html.match(/>记住</g) ?? []).length, 2)
  // Not a [done] post: no candidates.
  assert.doesNotMatch(ui.renderNestedPost({ ...DONE_POST, isDone: false, text: DONE_POST.text.replace('[done] ', '') }, target), /记忆候选/)

  // Saved state lives outside the component: a fresh render (tab switch / remount) still shows it.
  ui.memoryCandidateStore.set(target, '打包前先运行 electron install.js', 'saved')
  ui.memoryCandidateStore.set(target, '发布用 v* tag 触发', 'stated')
  const again = ui.renderNestedPost(DONE_POST, { kind: 'session', id: 'orch-session' })
  assert.match(again, /已记住/)
  assert.match(again, /已在记忆中/)
  assert.doesNotMatch(again, />记住</)
})

test('a nested Swarm without a coordinator conversation offers no memory target', () => {
  ui.memoryCandidateStore.reset()
  assert.equal(ui.swarmMemoryTarget({ id: 'sw-1', coordinatorSessionId: null }), null)
  assert.equal(ui.swarmMemoryTarget(null), null)
  assert.doesNotMatch(ui.renderNestedPost(DONE_POST, null), /记忆候选/)
})

test('candidate store: stated quick adds, facts already in MEMORY.md, and removed lines', async () => {
  const store = new ui.MemoryCandidateStore()
  const target = { kind: 'session', id: 's' }
  const calls = []
  const quickAdd = async opts => { calls.push(opts); return opts.fact.includes('已有') ? { ok: true, stated: true } : { ok: true, stated: false } }
  assert.equal(await ui.keepMemoryCandidate(target, '新的事实', quickAdd, store), null)
  assert.equal(store.get(target, '新的事实'), 'saved')
  assert.equal(await ui.keepMemoryCandidate(target, '已有事实', quickAdd, store), null)
  assert.equal(store.get(target, '已有事实'), 'stated')
  // A second click on a kept candidate never writes again.
  await ui.keepMemoryCandidate(target, '新的事实', quickAdd, store)
  assert.equal(calls.length, 2)
  // A failure goes back to idle with the error.
  assert.equal(await ui.keepMemoryCandidate(target, '失败的', async () => ({ ok: false, error: 'boom' }), store), 'boom')
  assert.equal(store.get(target, '失败的'), 'idle')

  // MEMORY.md already holds a candidate (dated, kind-prefixed): it reads as kept without a click.
  store.noteFacts(target, [{ text: 'Fact: 打包前先运行 electron install.js' }, { text: 'Fact: 新的事实' }])
  assert.equal(store.get(target, '打包前先运行 electron install.js'), 'stated')
  assert.equal(store.get({ kind: 'session', id: 'other' }, '打包前先运行 electron install.js'), 'idle')
  // The person removed a kept line in the memory panel: offered again.
  store.noteFacts(target, [])
  assert.equal(store.get(target, '新的事实'), 'idle')
  assert.equal(ui.normalizeCandidateFact('- 2026-12-21 Lesson: Foo  bar。'), 'foo bar')
})

// --- 2. ACP memory tool names ------------------------------------------------------------------

test('memory tool names from every Aha MCP prefix count as memory, matching parseAhaMcpToolName', () => {
  const names = [
    'MemoryRead', 'mcp__aha__MemoryRead', 'mcp__aha_orchestration__MemoryRemember', 'aha_orchestration__MemoryForget',
    'aha/MemoryRead', 'aha: MemoryRemember', 'aha.MemoryRead', 'mcp_aha_orchestration_MemoryRead', 'aha__MemoryRemember',
  ]
  for (const tool of names) {
    const key = ui.memoryToolKey(tool)
    assert.match(key, /^memory(read|remember|forget)$/, tool)
    if (tool !== 'MemoryRead') assert.equal(parseAhaMcpToolName(tool), key, tool)
    assert.equal(ui.classifyWorkItem({ kind: 'tool_call', tool, args: '{}', output: '', status: 'completed' }), 'memory', tool)
  }
  const items = names.map(tool => ({ kind: 'tool_call', tool, args: '{}', output: '', status: 'completed' }))
  assert.deepEqual(ui.memoryToolUse(items), { reads: 5, writes: 4 })
  assert.equal(ui.memoryToolKey('other__MemoryRead'), 'other__memoryread')
})

// --- 3. First-turn recall and save nudge ---------------------------------------------------------

test('the opening briefing recalls MEMORY.md lines past the 200-line cap even with no memory/ topics', async t => {
  const { memory, sync } = await memoryFixture(t)
  const filler = Array.from({ length: 205 }, (_, i) => `- 2026-10-01 Fact: 占位条目 ${i}`)
  writeFileSync(memory.paths(PROJECT).file, [...filler, '- 2026-10-02 Lesson: ConPTY 句柄不够时把 test-concurrency 降到 2'].join('\n') + '\n')
  const delivery = {}
  const text = await sync.prompt({ target: { kind: 'session', id: 's1' }, text: 'ConPTY 又报句柄错误了', budget: { kind: 'first' }, hasQuery: true, canWrite: true, delivery })
  assert.match(text, /与当前任务相关的主题记忆片段[\s\S]*test-concurrency 降到 2/)
  assert.ok(delivery.report.included.some(item => item.id === 'recall'))
  assert.ok(!delivery.report.included.some(item => item.id === 'memory/'), 'no topic index without topic files')
  // The briefing's recall counts as carried: the same turn's hint-only call adds no lines.
  assert.equal(sync.recall('s1', 'ConPTY 又报句柄错误了', { canWrite: true, hintOnly: true }), undefined)
  const hint = sync.recall('s1', '以后提交信息都用英文', { canWrite: true, hintOnly: true })
  assert.match(hint.text, /MemoryRemember/)
  assert.equal(hint.item, undefined)
})

function sessionManager(brainPrompt, prompts) {
  return new AgentSessionManager({
    brainPrompt,
    brainMcp: () => true,
    launch: (_id, _cwd, events) => {
      let alive = false
      return {
        provider: 'codex',
        capabilities: { orchestration: true },
        get alive() { return alive }, get busy() { return false }, sessionId: 'thr', redactText: s => s,
        async open() { alive = true; return 'thr' },
        async startTurn(input) {
          prompts.push(input.prompt)
          queueMicrotask(() => events.onTurnCompleted(input.turnKey, { turnId: input.turnKey, stopReason: 'completed' }))
          return { status: 'accepted' }
        },
        async close() { alive = false },
      }
    },
  })
}

test('a first person turn that reads as a lasting rule gets the save nudge after its briefing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-mem-pack-a-asm-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const prompts = []
  const recalls = []
  const brainPrompt = Object.assign(async () => '[MEMORY]\n\n', {
    correction: () => undefined,
    recall: (_id, text, options) => {
      recalls.push({ text, ...options })
      return options?.hintOnly ? { text: '[HINT]\n\n', accepted() {} } : undefined
    },
  })
  const manager = sessionManager(brainPrompt, prompts)
  t.after(() => manager.dispose())
  const info = await manager.create({ cwd: root, provider: 'codex', policy: 'workspace-write' })
  if (!info.capabilities?.orchestration) return t.skip('provider capabilities without orchestration in this build')
  await manager.send(info.id, { text: '以后提交信息都用英文' })
  await until(() => prompts.length === 1, 'first turn')
  assert.deepEqual(recalls[0], { text: '以后提交信息都用英文', canWrite: true, hintOnly: true })
  assert.equal(prompts[0], '[MEMORY]\n\n[HINT]\n\n以后提交信息都用英文')
  // A later turn goes back to full recall.
  await pause(20)
  await manager.send(info.id, { text: '继续看一下 ConPTY' })
  await until(() => prompts.length === 2, 'second turn')
  assert.deepEqual(recalls[1], { text: '继续看一下 ConPTY', canWrite: true })
})

// --- 4. One read of the memory files per turn ----------------------------------------------------

test('recall reuses the memory files correction just read, and never across turns', async t => {
  const { memory, sync } = await memoryFixture(t)
  writeFileSync(memory.paths(PROJECT).file, '# MEMORY\n\n- 2026-10-01 Fact: 占位\n')
  const dir = join(memory.paths(PROJECT).folder, 'memory')
  mkdirSync(dir, { recursive: true })
  const topic = join(dir, 'release.md')
  writeFileSync(topic, '# 发布流程\n- 2026-11-02 Lesson: NSIS 打包前要先运行 electron install.js\n')
  await sync.prompt({ target: { kind: 'session', id: 's' }, text: '你好', budget: { kind: 'first' }, hasQuery: true, canWrite: true })
  sync.recall('s', '你好', { canWrite: true, hintOnly: true })

  sync.correction('s', { hasQuery: true, canWrite: true })?.accepted()
  // The topic file vanishes between correction and recall: the same turn still recalls from the read it made.
  unlinkSync(topic)
  const same = sync.recall('s', '打包 NSIS 安装包失败了', { canWrite: true })
  assert.match(same?.text ?? '', /NSIS 打包前要先运行/)
  // The snapshot was consumed: the next recall reads the disk afresh and finds nothing.
  assert.equal(sync.recall('s', 'NSIS 打包又失败了', { canWrite: false }), undefined)
})

// --- 5. Follow-up recall for sub-agents and Swarm members ---------------------------------------

function fakeDriverFactory(prompts, events) {
  return (spec) => {
    events?.push(spec.events)
    let alive = false
    let exited = false
    let exit
    const exitConfirmed = new Promise(r => { exit = () => { exited = true; alive = false; r() } })
    return {
      provider: 'codex', capabilities: { resume: true, steer: true, policies: ['read-only', 'workspace-write', 'full-auto'] },
      get alive() { return alive }, get busy() { return false }, get closing() { return false },
      get processExited() { return exited }, exitConfirmed, sessionId: `thr-${prompts.length}`, latestTurnKey: null,
      redactText: s => s,
      async open() { alive = true; return 'thr' },
      async startTurn(input) {
        prompts.push(input.prompt)
        queueMicrotask(() => spec.events.onTurnCompleted(input.turnKey, { turnId: input.turnKey, stopReason: 'completed', finalText: 'ok', diff: null, usage: null, error: null }))
        return { status: 'accepted' }
      },
      async interrupt() { return true }, async waitForIdle() { return true }, read() { return null },
      async close() { exit() },
    }
  }
}

function recallingBrain() {
  const recalls = []
  let accepted = 0
  const brainPrompt = Object.assign(async () => '', {
    correction: () => undefined,
    prepare: async () => {},
    reset: () => {},
    recall: (id, text, options) => {
      recalls.push({ id, text, ...options })
      return { text: `[RECALL:${id}]\n\n`, accepted() { accepted += 1 } }
    },
  })
  return { brainPrompt, recalls, accepted: () => accepted }
}

test('a sub-agent follow-up SendMessage recalls for its new instructions without the save nudge', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-mem-pack-a-ws-'))
  const { store } = await runtimeMesh(t, root)
  const ws = store.createWorkstream({ title: 'Recall', orchestratorCwd: root, repos: [{ label: 'repo', rootPath: root, defaultBranch: 'main' }] })
  const { brainPrompt, recalls, accepted } = recallingBrain()
  const prompts = []
  const service = new WorkstreamService({
    store, brainPrompt,
    endpointUrl: () => 'http://127.0.0.1:1/workstream', availableClis: () => ['codex'],
    isOrchestratorBusy: () => false, deliverOrchestratorWake: async () => ({ status: 'accepted' }),
    launchDriver: fakeDriverFactory(prompts),
    createWorktree: async () => ({ cwd: root, worktreePath: root, branch: 'feat/x', baseCommit: null, ownsBranch: false }),
  })
  t.after(() => service.close())
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const orch = { workstreamId: ws.id, agentId: ws.orchestratorAgentId, orchestratorAgentId: ws.orchestratorAgentId, role: 'orchestrator', handle: 'orchestrator', taskId: null }
  const task = service.createTask(orch, { title: 'T1' })
  const spawned = await service.spawnAgent(orch, { taskId: task.id, handle: 'coder', cli: 'codex', brief: 'first job' })
  const agentId = spawned.agentId ?? store.listAgents(ws.id).find(a => a.handle === 'coder').id
  await until(() => prompts.length === 1, 'first turn')
  assert.equal(recalls.length, 0, 'the opening briefing covers the first turn')
  await pause(30)
  await service.sendMessage(orch, { sessionId: agentId, message: '再检查一下 NSIS 打包脚本' })
  await until(() => prompts.length === 2, 'follow-up turn')
  assert.equal(recalls.length, 1)
  assert.equal(recalls[0].id, agentId)
  assert.match(recalls[0].text, /NSIS 打包脚本/)
  assert.equal(recalls[0].canWrite, false)
  assert.ok(prompts[1].startsWith(`[RECALL:${agentId}]`))
  assert.match(prompts[1], /NSIS 打包脚本/)
  assert.equal(accepted(), 1)
})

test('a Swarm member woken again by @mention recalls for the waking post, read-only', async t => {
  const root = mkdtempSync(join(tmpdir(), 'aha-mem-pack-a-sw-'))
  const { mesh } = await runtimeMesh(t, root)
  const { brainPrompt, recalls, accepted } = recallingBrain()
  const prompts = []
  const service = new SwarmService({
    store: mesh, brainPrompt, availableClis: () => ['codex'], endpointUrl: () => 'http://127.0.0.1:1/swarm',
    launchDriver: fakeDriverFactory(prompts),
    createWorktree: async () => ({ cwd: root, worktreePath: root, branch: 'sw/x', baseCommit: null, ownsBranch: false }),
  })
  t.after(() => service.dispose())
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const session = await service.createSwarm({ title: 'SwRecall', objective: 'Check', repoPath: process.cwd(), targetBranch: 'main', mode: 'swarm' })
  const coordinator = { swarmId: session.id, role: 'coordinator', name: 'coordinator' }
  await service.addMember(coordinator, { name: 'auditor', cli: 'codex', brief: 'inspect code', readOnly: true, workspace: 'inherit' })
  await until(() => prompts.length === 1, 'first member turn')
  assert.equal(recalls.length, 0)
  const member = mesh.listMembers(session.id).find(m => m.name === 'auditor')
  await until(() => mesh.getMember(member.id).state === 'waiting', 'member idle')
  service.postMessage(coordinator, { text: '@auditor 再看看 ConPTY 句柄问题' })
  await until(() => prompts.length === 2, 'follow-up member turn')
  assert.equal(recalls.length, 1)
  assert.equal(recalls[0].id, member.id)
  assert.match(recalls[0].text, /ConPTY 句柄问题/)
  assert.equal(recalls[0].canWrite, false)
  assert.ok(prompts[1].startsWith(`[RECALL:${member.id}]`))
  assert.equal(accepted(), 1)
})
