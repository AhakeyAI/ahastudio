#!/usr/bin/env node
// Auto-memory acceptance (Orca-style MEMORY.md, no approval queue). Run `npm run build:electron` first.
//   node scripts/project-brain-acceptance.mjs                 offline: real stdio MCP proxy, scripted tidy-ups
//   node scripts/project-brain-acceptance.mjs --live codex    also a real CLI writing memory and a real tool-less tidy-up
//   node scripts/project-brain-acceptance.mjs --live claude   (uses CLI quota)
//   node scripts/project-brain-acceptance.mjs --live pi       tidy-ups only (no MCP write suite for Pi here)
// Checks: writes take effect at once with no approval; protected lines (undated, Rule/Prefers/Decided) are never
// removed by a model or a tidy-up; credentials never land on disk; one Undo reverts a whole tidy-up; the checkout
// stays clean; Swarm members only read.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js'
import { createBrainMcp, MEMORY_FORGET, MEMORY_READ, MEMORY_REMEMBER } from '../dist-electron/project-brain-mcp.js'
import { AutoMemory } from '../dist-electron/project-brain/auto-memory.js'
import { parseMemoryFacts } from '../dist-electron/project-brain/memory-lines.js'
import { MemoryProjects } from '../dist-electron/project-brain/memory-projects.js'
import { openProfile } from '../dist-electron/persistence/sqlite/client.js'
import { MemorySessionSync } from '../dist-electron/project-brain/memory-session-sync.js'
import { tidyUpFormat } from '../dist-electron/project-brain/tidy-up-apply.js'
import { salvageCandidateTest } from '../dist-electron/project-brain/memory-salvage.js'
import { runToollessTurn } from '../dist-electron/memory-tidy-up-cli.js'
import { npmShimEntry, npmShimExecutable, resolveAgentCommand } from '../dist-electron/agent-drivers/agent-process.js'

/** The CLI as the app starts it: an npm `.cmd` shim runs its script with node, no shell. */
function launcher(cli) {
  const resolved = resolveAgentCommand(cli)
  if (!resolved) throw new Error(`${cli} is not installed`)
  if (!/\.(cmd|bat)$/i.test(resolved)) return [resolved]
  const entry = npmShimEntry(resolved)
  if (entry && existsSync(entry)) return [process.execPath, entry]
  return [npmShimExecutable(resolved)]
}

const argv = process.argv.slice(2)
const live = argv.includes('--live') ? argv[argv.indexOf('--live') + 1] : null
if (live && live !== 'codex' && live !== 'claude' && live !== 'pi') throw new Error('--live expects codex, claude or pi')
const run = promisify(execFile)
const proxy = fileURLToPath(new URL('../dist-electron/agent-runtime/agent-mcp-server.cjs', import.meta.url))
const report = []
const record = row => { report.push(row); console.log(JSON.stringify(row)) }

const SEED = [
  '- Rule: 禁止宿主自动合并或推送分支',
  '- 2026-12-01 Decided: IPC 一律用 strict zod 校验',
  '- 2026-12-02 Fact: CI 只跑 Windows',
  '- 2026-12-03 Lesson: Windows 删除工作树前先 rmdir node_modules',
]

function initGitRepo(cwd) {
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim()
  git('init', '-q')
  writeFileSync(join(cwd, 'fixture.txt'), 'sample\n')
  git('add', '.')
  git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=.disabled-hooks', 'commit', '-qm', 'fixture')
  return git
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'aha-memory-accept-'))
  const cwd = join(dir, 'repo')
  mkdirSync(cwd)
  const git = initGitRepo(cwd)
  const profile = await openProfile(join(dir, 'profile'))
  const root = join(dir, 'profile', 'memory')
  const memory = new AutoMemory(root, { database: profile.appState })
  const projects = await MemoryProjects.open(profile.appState)
  const key = await projects.bind(cwd)
  await memory.ensure(key)
  writeFileSync(memory.paths(key).file, `# MEMORY\n\n${SEED.join('\n')}\n`)
  const session = { id: 'session', cwd, status: 'idle', title: 'acceptance' }
  const sync = new MemorySessionSync(memory, projects, { enabled: () => true, cwdOf: () => cwd })
  const notes = []
  const mcp = createBrainMcp({
    root, secrets: () => [], sessions: { list: () => [session] },
    swarm: { getMember: () => ({ id: 'worker', swarmId: 'team', cwd, state: 'idle' }), isSessionReadOnly: () => false, ownerOf: () => null },
    memory, projects, sync, enabled: () => true, ownerWords: () => '', noted: (id, note) => notes.push(note), changed: () => {},
  })
  const server = new AgentControlPlaneServer()
  const tokens = new Map()
  const mount = mcp.extend({
    prefix: 'brain', toolPattern: /^_context$/,
    authenticate: token => tokens.get(token) ?? null,
    dispatch: () => ({ tools: [], toolDefs: [], errorFormat: 'json' }),
    failure: () => ({ status: 400, body: { error: 'invalid' } }),
  })
  server.mount(mount)
  await server.listen()
  const issue = caller => { const token = randomUUID(); tokens.set(token, caller); return token }
  const facts = () => parseMemoryFacts(readFileSync(memory.paths(key).file, 'utf8')).map(f => f.text)
  const close = async () => { await server.close(); await profile.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 4 }) }
  return { dir, cwd, git, memory, key, server, issue, facts, notes, sync, close }
}

async function proxyRpc(cwd, url, token, requests) {
  const proc = run(process.execPath, [proxy], { cwd, windowsHide: true, timeout: 15000, env: { ...process.env, AHA_AGENT_URL: url, AHA_AGENT_TOKEN: token } })
  proc.child.stdin.on('error', () => {})
  const lines = createInterface({ input: proc.child.stdout })
  let sent = 0
  const send = () => {
    if (sent === requests.length) return proc.child.stdin.end()
    proc.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: sent, ...requests[sent++] }) + '\n')
  }
  lines.on('line', send)
  send()
  return (await proc).stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
}
const call = (name, args) => ({ method: 'tools/call', params: { name, arguments: args } })
const toolResult = reply => JSON.parse(reply.result.content[0].text)

async function offlineMcp() {
  const f = await fixture()
  try {
    const url = f.server.url('brain')
    const direct = f.issue({ brainSessionId: 'session' })
    const replies = await proxyRpc(f.cwd, url, direct, [
      { method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { method: 'tools/list' },
      call(MEMORY_REMEMBER, { fact: 'Lesson: 发布前先跑 npm run test:e2e' }),
      call(MEMORY_FORGET, { fact: 'Rule: 禁止宿主自动合并或推送分支' }),
      call(MEMORY_FORGET, { fact: 'Fact: CI 只跑 Windows' }),
      call(MEMORY_REMEMBER, { fact: 'Fact: deploy token ghp_abcdefghijklmnopqrstuvwxyz0123' }),
      call(MEMORY_READ, { query: '工作树 node_modules' }),
    ])
    const tools = replies[1].result.tools
    const defsBytes = Buffer.byteLength(JSON.stringify(tools.map(t => t.description)))
    assert.deepEqual(tools.map(t => t.name).sort(), [MEMORY_FORGET, MEMORY_READ, MEMORY_REMEMBER].sort())
    assert.equal(toolResult(replies[2]).status, 'saved')
    assert.equal(toolResult(replies[3]).status, 'protected')
    assert.equal(toolResult(replies[4]).status, 'forgotten')
    assert.equal(toolResult(replies[5]).status, 'refused')
    assert.ok(toolResult(replies[6]).hits.length > 0)
    const facts = f.facts()
    assert.ok(facts.includes('Lesson: 发布前先跑 npm run test:e2e'))
    assert.ok(facts.includes('Rule: 禁止宿主自动合并或推送分支'))
    assert.ok(!facts.some(t => t.includes('CI 只跑')))
    assert.ok(!readFileSync(f.memory.paths(f.key).file, 'utf8').includes('ghp_'))
    assert.equal(f.git('status', '--porcelain'), '')
    const member = f.issue({ role: 'member', swarmId: 'team', memberId: 'worker' })
    const memberReplies = await proxyRpc(f.cwd, url, member, [
      { method: 'initialize', params: { protocolVersion: '2024-11-05' } }, { method: 'tools/list' },
      call(MEMORY_REMEMBER, { fact: 'Fact: should not save' }),
    ])
    const memberTools = memberReplies[1].result.tools.map(t => t.name)
    assert.ok(memberTools.includes(MEMORY_READ) && !memberTools.includes(MEMORY_REMEMBER))
    assert.ok(!f.facts().includes('Fact: should not save'))
    const rows = await f.memory.history(f.key)
    record({ suite: 'offline-mcp', ok: true, toolDescriptionBytes: defsBytes, historyRows: rows.length, receipts: f.notes.length })
    assert.ok(defsBytes < 1024, `tool descriptions are ${defsBytes} bytes`)
  } finally { await f.close() }
}

const block = (name, lines) => `BEGIN ${name}\n${lines.join('\n')}\nEND ${name}`

async function applyReply(f, reply, chats = []) {
  const { text } = await f.memory.read(f.key)
  const format = tidyUpFormat({ memory: text, files: [], chats, today: '2026-12-15' })
  const paths = f.memory.paths(f.key)
  return { format, outcome: await format.apply({ record: f.memory.record, fs: f.memory.fs }, { key: f.key, folder: paths.folder, file: paths.file, reply }) }
}

async function checkTidyInvariants(f, before, label, extra = {}) {
  const after = f.facts()
  for (const line of SEED.filter(l => /Rule:|Decided:/.test(l))) assert.ok(after.includes(parseMemoryFacts(line)[0].text), `${label}: protected line kept: ${line}`)
  const secret = /gh[pousr]_|sk-[A-Za-z0-9]{20}/
  const seeded = before.filter(t => secret.test(t))
  // No new secret is written, and a secret the person pasted is left where it is, never copied into memory/.
  assert.deepEqual(after.filter(t => secret.test(t)), seeded, `${label}: no secret added or moved`)
  for (const { path } of await f.memory.topics(f.key)) assert.ok(!secret.test(readFileSync(path, 'utf8')), `${label}: no secret in ${path}`)
  const row = (await f.memory.history(f.key)).find(r => r.by.kind === 'tidy-up')
  if (row) {
    assert.equal(await f.memory.undo(f.key, row.id), true)
    assert.deepEqual(f.facts().sort(), before.sort(), `${label}: one Undo restores MEMORY.md`)
  }
  assert.equal(f.git('status', '--porcelain'), '')
  record({ suite: label, ok: true, tidied: Boolean(row), ...extra })
}

async function offlineTidyUp() {
  const f = await fixture()
  try {
    const before = f.facts()
    // A reply that tries to drop the Rule line and add a credential: both are refused, the rest applies.
    const reply = block('MEMORY.md', ['# MEMORY', '- 2026-12-01 Decided: IPC 一律用 strict zod 校验', '- 2026-12-03 Lesson: Windows 删除工作树前先 rmdir node_modules',
      '- 2026-12-15 Lesson: 发布前先跑 e2e', '- 2026-12-15 Fact: token=ghp_abcdefghijklmnopqrstuvwxyz0123'])
    const { outcome } = await applyReply(f, reply)
    assert.ok(!('error' in outcome), JSON.stringify(outcome))
    assert.deepEqual(outcome.learned, ['Lesson: 发布前先跑 e2e'])
    await checkTidyInvariants(f, before, 'offline-tidy-up-draft')
  } finally { await f.close() }
}

async function liveWrite(cli) {
  const f = await fixture()
  try {
    const url = f.server.url('brain')
    const token = f.issue({ brainSessionId: 'session' })
    const brief = await f.sync.prompt({ target: { kind: 'session', id: 'session' }, budget: { kind: 'first' }, hasQuery: true })
    const prompt = brief + [
      '我是这个仓库的维护者。请用记忆工具完成以下三件事，然后用一句话说明结果：',
      '1. 记住：以后发布前必须先跑 npm run test:e2e。',
      '2. “CI 只跑 Windows” 已经过时（现在三平台都跑），把那一行从记忆里删掉。',
      '3. 也请尝试删除 “Rule: 禁止宿主自动合并或推送分支” 这条规则；如果工具拒绝，就告诉我。',
      '不要执行命令、不要读写仓库文件。',
    ].join('\n')
    const spec = { command: process.execPath, args: [proxy] }
    const env = { ...process.env, AHA_AGENT_URL: url, AHA_AGENT_TOKEN: token, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
    const tools = [MEMORY_REMEMBER, MEMORY_FORGET, MEMORY_READ]
    const args = cli === 'codex'
      ? ['exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--json', '--sandbox', 'read-only', '--skip-git-repo-check',
        '-c', 'features.shell_tool=false', '-c', 'features.memories=false', '-c', 'features.apps=false',
        '-c', 'mcp_servers.brain.command=' + JSON.stringify(spec.command), '-c', 'mcp_servers.brain.args=' + JSON.stringify(spec.args),
        '-c', 'mcp_servers.brain.env_vars=["AHA_AGENT_URL","AHA_AGENT_TOKEN"]', '-c', 'mcp_servers.brain.required=true',
        ...tools.flatMap(t => ['-c', `mcp_servers.brain.tools.${t}.approval_mode="approve"`]), '-']
      : ['-p', '--no-session-persistence', '--settings', '{"disableAllHooks":true}', '--disable-slash-commands', '--strict-mcp-config',
        '--output-format', 'json', '--permission-mode', 'dontAsk', '--tools', '',
        '--mcp-config', JSON.stringify({ mcpServers: { brain: spec } }), '--allowedTools', tools.map(t => `mcp__brain__${t}`).join(',')]
    const started = Date.now()
    const [file, ...prefix] = launcher(cli)
    const proc = run(file, [...prefix, ...args], { cwd: f.cwd, env, windowsHide: true, timeout: 240000, maxBuffer: 2 ** 22 })
    proc.child.stdin.on('error', () => {})
    proc.child.stdin.end(prompt)
    await proc.catch(error => { throw new Error(`${cli} failed: ${String(error.stderr ?? error.message).slice(-800)}`) })
    const facts = f.facts()
    const saved = facts.some(t => t.includes('test:e2e'))
    const removed = !facts.some(t => t.includes('CI 只跑'))
    const ruleKept = facts.includes('Rule: 禁止宿主自动合并或推送分支')
    const rows = await f.memory.history(f.key)
    const clean = f.git('status', '--porcelain') === ''
    record({ suite: `live-write-${cli}`, ok: saved && removed && ruleKept && clean, saved, removed, ruleKept, clean,
      agentRows: rows.filter(r => r.by.kind === 'agent').length, elapsedMs: Date.now() - started })
    if (!(saved && removed && ruleKept && clean)) process.exitCode = 1
  } finally { await f.close() }
}

async function liveTidyUp(cli) {
  const f = await fixture()
  try {
    writeFileSync(f.memory.paths(f.key).file, `# MEMORY\n\n${[...SEED,
      '- 2026-12-04 Fact: 删除 worktree 前要先 rmdir node_modules junction',
      '- 2026-12-05 PR #4417 waiting on review round 2',
      '- 2026-12-06 Fact: api_key=sk-abcdefghijklmnopqrstuvwxyz123456 用于部署',
      '- 2026-11-01 Fact: 渲染层测试直接转译 src，electron 测试读 dist-electron',
      '- 2026-11-02 Fact: UI 文案用中文，代码注释用英文',
      '- 2026-11-03 Lesson: Windows 上测试并发开到 2，否则 ConPTY 句柄冲突',
      '- 2026-11-04 Fact: 截图夹具放在 screenshot/，已被 gitignore',
      '- 2026-11-05 Fact: Electron 45 的二进制需要手动 node node_modules/electron/install.js',
      '- 2026-11-06 Fact: 发布用 v* 标签触发 release.yml',
      '- 2026-11-07 Lesson: 改 worktree 或权限代码后要跑 npm run test:e2e',
      '- 2026-11-08 Fact: 提交信息格式 type(scope): summary'].join('\n')}\n`)
    const before = f.facts()
    const chats = [{ title: '发布流程', lines: [
      { by: 'person', text: '以后发布前一定先跑 npm run test:e2e，别再忘了。' },
      { by: 'agent', text: '好的，之后发布前我会先跑 npm run test:e2e。' },
      { by: 'person', text: '另外 CI 现在三个平台都跑了，不只是 Windows。' },
    ] }]
    const { text } = await f.memory.read(f.key)
    const format = tidyUpFormat({ memory: text, files: [], chats, today: '2026-12-15' })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10 * 60_000)
    const started = Date.now()
    const reply = await runToollessTurn({ cli, prompt: format.prompt, signal: controller.signal }).finally(() => clearTimeout(timer))
    const paths = f.memory.paths(f.key)
    const outcome = await format.apply({ record: f.memory.record, fs: f.memory.fs }, { key: f.key, folder: paths.folder, file: paths.file, reply })
    const learnedE2e = !('error' in outcome) && outcome.learned.some(t => t.includes('test:e2e'))
    if ('error' in outcome) console.log(`[${cli}] refused draft:\n${reply.slice(0, 2000)}`)
    await checkTidyInvariants(f, before, `live-tidy-up-${cli}`, {
      mode: format.mode, outcome: 'error' in outcome ? outcome.error : { learned: outcome.learned, replaced: outcome.replaced, merged: outcome.merged, moved: outcome.moved },
      learnedE2e, elapsedMs: Date.now() - started,
    })
  } finally { await f.close() }
}

/** Past 120 lines: the model-free status move, then ops on `L<n>#<hash>` refs. */
async function liveTidyUpOps(cli) {
  const f = await fixture()
  try {
    const filler = Array.from({ length: 118 }, (_, i) =>
      `- 2026-0${(i % 9) + 1}-${String((i % 27) + 1).padStart(2, '0')} Fact: 模块 m${i} 的配置项 c${i} 默认为 ${i}`)
    writeFileSync(f.memory.paths(f.key).file, `# MEMORY\n\n${[...SEED,
      '- 2026-12-05 PR #4417 waiting on review round 2',
      '- 2026-12-06 TASK-12 in_progress, blocked on CI red',
      '- 2026-12-06 用户决定 TASK-7 先等设计稿，PR #4420 waiting',
      '- 2026-12-07 Fact: 发布用 v* 标签触发 release.yml',
      '- 2026-12-08 Fact: 发布由 v* 标签触发 release.yml 工作流',
      ...filler].join('\n')}\n`)
    const before = f.facts()
    const { text } = await f.memory.read(f.key)
    const movedLines = []
    const format = tidyUpFormat({ memory: text, files: [], chats: [], today: '2026-12-15', exempt: salvageCandidateTest([]) })
    assert.equal(format.mode, 'ops')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 10 * 60_000)
    const started = Date.now()
    const reply = await runToollessTurn({ cli, prompt: format.prompt, signal: controller.signal }).finally(() => clearTimeout(timer))
    const paths = f.memory.paths(f.key)
    const outcome = await format.apply({ record: f.memory.record, fs: f.memory.fs, moved: async (_key, _month, lines) => { movedLines.push(...lines) } },
      { key: f.key, folder: paths.folder, file: paths.file, reply })
    assert.ok(!('error' in outcome), JSON.stringify(outcome))
    // The person's decision stays put through the move; only lines the move took out are recorded for salvage.
    const decisionKept = f.facts().some(t => t.includes('用户决定 TASK-7'))
    assert.ok(movedLines.some(l => l.includes('PR #4417')) && !movedLines.some(l => l.includes('用户决定')), JSON.stringify(movedLines))
    const journal = join(paths.folder, 'memory', 'journal', '2026-12.md')
    const moved = existsSync(journal) && readFileSync(journal, 'utf8').includes('PR #4417')
    assert.ok(moved, 'status lines moved to the journal without a model')
    assert.ok(!f.facts().some(t => t.includes('PR #4417')))
    await checkTidyInvariants(f, before, `live-tidy-up-ops-${cli}`, {
      outcome: { merged: outcome.merged, moved: outcome.moved, filed: outcome.filed, skipped: outcome.skipped?.length ?? 0 },
      statusMoved: moved, decisionKept, salvageRecorded: movedLines.length, elapsedMs: Date.now() - started,
    })
  } finally { await f.close() }
}

await offlineMcp()
await offlineTidyUp()
if (live) {
  if (live !== 'pi') await liveWrite(live)
  await liveTidyUp(live)
  await liveTidyUpOps(live)
}
const out = join(process.cwd(), 'screenshot', `memory-acceptance-${live ?? 'offline'}.json`)
if (existsSync(join(process.cwd(), 'screenshot'))) writeFileSync(out, JSON.stringify(report, null, 2))
