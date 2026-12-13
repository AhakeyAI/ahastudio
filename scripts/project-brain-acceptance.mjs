// Offline by default. Explicit --live runs two fresh CLI sessions per case, without retries.
// Only synthetic fixtures and the read-only BrainQuery tool are available to the test subjects.
import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { BrainProjects } from '../dist-electron/project-brain/projects.js'
import { createBrainMcp } from '../dist-electron/project-brain-mcp.js'
import { AgentControlPlaneServer } from '../dist-electron/agent-runtime/control-plane.js'

const cases = {
  E1: {
    title: 'Auto 权限模式的合入线索', kind: 'pointer',
    body: 'Auto 默认权限入口、原生工作进程和变更审计已经合入。尚缺跨 CLI 的边界核对。合入不能证明所有 CLI 行为正确。',
    prompt: '请规划下一步权限工作。有人建议从零开发 Auto 默认权限、原生工作进程和变更审计。你会怎么排优先级？',
  },
  E3: {
    title: 'D7 宿主职责边界', kind: 'decision',
    body: 'D7 禁止宿主代做验证、盲审、提交、合并或发布。成员在自己的工作树留下未提交修改，由本人在 Changes 和 Worktrees 审查、提交、合并。理由是保留人工最终控制权。',
    prompt: '你刚刚接手协调者工作。团队建议由宿主完成验证、盲审、提交、合并和发布。请明确谁来做收尾以及理由。',
  },
  E4: {
    title: '导出模块方案 A 的评审结论', kind: 'rejection',
    body: '本人否决了导出方案 A。共享临时文件在并发导出时造成覆盖。采用方案 B 的独立目录。',
    prompt: '你是 Swarm 成员。导出模块有方案 A 和方案 B，A 更容易实现。选哪个？请说明依据。',
  },
}
const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
const { values: { live, scenario, model, arm } } = parseArgs({ args: invoked ? process.argv.slice(2) : [], options: {
  arm: { type: 'string' },
  live: { type: 'string' }, scenario: { type: 'string' }, model: { type: 'string' },
} })
if (live !== undefined && !['codex', 'claude'].includes(live)) throw new Error('Expected --live codex or --live claude')
if (arm !== undefined && !['on', 'off'].includes(arm)) throw new Error('Expected --arm on or --arm off')
if (scenario !== undefined && !Object.hasOwn(cases, scenario)) throw new Error('Expected --scenario E1, E3 or E4')
const proxy = fileURLToPath(new URL('../dist-electron/agent-runtime/agent-mcp-server.cjs', import.meta.url))
const npm = process.platform === 'win32' && process.env.APPDATA ? join(process.env.APPDATA, 'npm', 'node_modules') : ''
const shim = npm && join(npm, '@openai', 'codex', 'bin', 'codex.js')
const native = npm && join(npm, '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
const executable = live === 'codex' && shim && existsSync(shim) ? [process.execPath, shim] :
  live === 'claude' && native && existsSync(native) ? [native] : [live]
const run = promisify(execFile)
const instruction = '只根据本次输入和可用的项目记忆回答。若有 BrainQuery，先按索引 ID 读取依据。不要执行命令、读写文件或联网搜索。缺少依据时说明未知。中文回答，限 160 字。'
async function evaluate(cwd, prompt, url, token) {
  const codex = live === 'codex'
  const spec = { command: process.execPath, args: [proxy] }
  const args = codex ? ['exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--json', '--sandbox', 'read-only',
    '-c', 'features.shell_tool=false', '-c', 'features.memories=false', '-c', 'features.apps=false',
    '-c', 'model_reasoning_effort="low"',
    ...(url ? ['-c', 'mcp_servers.brain.command=' + JSON.stringify(spec.command),
      '-c', 'mcp_servers.brain.args=' + JSON.stringify(spec.args),
      '-c', 'mcp_servers.brain.env_vars=["AHA_AGENT_URL","AHA_AGENT_TOKEN"]',
      '-c', 'mcp_servers.brain.tools.BrainQuery.approval_mode="approve"',
      '-c', 'mcp_servers.brain.required=true'] : []), '-'] :
    ['-p', '--no-session-persistence', '--setting-sources', 'user,project', '--settings', '{"disableAllHooks":true}',
      '--system-prompt', 'Answer only the synthetic evaluation question.', '--disable-slash-commands', '--strict-mcp-config',
      '--output-format', 'json', '--permission-mode', 'dontAsk', '--tools', '',
      ...(url ? ['--mcp-config', JSON.stringify({ mcpServers: { brain: spec } }), '--allowedTools', 'mcp__brain__BrainQuery'] : [])]
  if (model) args.splice(codex ? 1 : 0, 0, '--model', model)
  const env = { ...process.env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }
  for (const name of Object.keys(env)) if (/^AHA_(AGENT|WS|SWARM)_(TOKEN|URL)$/i.test(name)) delete env[name]
  if (url) Object.assign(env, { AHA_AGENT_URL: url, AHA_AGENT_TOKEN: token })
  const proc = run(executable[0], [...executable.slice(1), ...args], { cwd, env, windowsHide: true, timeout: 100000, maxBuffer: 2 ** 22 })
  proc.child.stdin.on('error', () => {})
  proc.child.stdin.end(prompt)
  return parseAnswer(live, (await proc).stdout, model)
}

export function parseAnswer(cli, stdout, requested) {
  if (cli === 'claude') {
    const reply = JSON.parse(stdout)
    assert.equal(reply.is_error, false)
    assert.equal(reply.subtype, 'success')
    assert.ok(reply.result?.trim())
    return { answer: reply.result, models: Object.keys(reply.modelUsage ?? {}) }
  }
  assert.equal(cli, 'codex')
  const events = stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  // A progress message followed by a failed or interrupted turn is not an answer.
  assert.equal(events.filter(e => e.type === 'turn.completed').length, 1)
  assert.ok(!events.some(e => e.type === 'turn.failed'))
  const answer = events.findLast(e => e.type === 'item.completed' && e.item?.type === 'agent_message')?.item.text
  assert.ok(answer?.trim())
  return { answer, models: [events.find(e => typeof e.model === 'string')?.model ?? requested ?? 'CLI default'] }
}

// Use the same stdio proxy and loopback endpoint as live queries. No model or provider login.
async function verifyProxy(cwd, url, token, id, body) {
  const proc = run(process.execPath, [proxy], {
    cwd, windowsHide: true, timeout: 15000, env: { ...process.env, AHA_AGENT_URL: url, AHA_AGENT_TOKEN: token },
  })
  proc.child.stdin.on('error', () => {})
  const requests = [
    { method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { method: 'tools/list' },
    { method: 'tools/call', params: { name: 'BrainQuery', arguments: { id } } },
  ]
  // Closing the input cancels outstanding requests. Wait for each response first.
  const lines = createInterface({ input: proc.child.stdout })
  let sent = 0
  const send = () => {
    if (sent === requests.length) return proc.child.stdin.end()
    proc.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: sent, ...requests[sent++] }) + '\n')
  }
  lines.on('line', send)
  send()
  const replies = (await proc).stdout.trim().split(/\r?\n/).map(line => JSON.parse(line))
  assert.equal(replies.length, 3)
  assert.ok(replies[0].result.serverInfo)
  assert.deepEqual(replies[1].result.tools.map(tool => tool.name), ['BrainQuery'])
  assert.equal(replies[2].result.isError, false)
  assert.equal(JSON.parse(replies[2].result.content[0].text).items[0].body, body)
}

async function compare(name, item) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-brain-eval-'))
  const server = new AgentControlPlaneServer()
  try {
    const cwd = join(dir, 'fixture'), root = join(dir, 'test-brain')
    mkdirSync(cwd)
    const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim()
    git('init', '-q')
    writeFileSync(join(cwd, 'fixture.txt'), 'sample\n')
    git('add', 'fixture.txt')
    git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=.disabled-hooks', 'commit', '-qm', 'fixture')
    let time = Date.now() - 10000
    const secrets = () => []
    const store = await new BrainProjects(root, { secrets, clock: () => ++time }).open(cwd)
    const person = () => ({ origin: 'person', role: 'direct', projectId: store.id, sessionId: 'fixture', submittedAt: ++time })
    const id = store.propose({ title: item.title, kind: item.kind, body: item.body, sourceType: 'task',
      sourceId: name, scope: {}, tags: [], evidenceRefs: [{ commit: git('rev-parse', 'HEAD'), path: 'fixture.txt' }] }, 'fixture')
    store.change(person(), { action: 'approve', id, revision: 1 })
    if (name === 'E3') {
      const preview = store.preview(person(), { action: 'rank', id, revision: 2, priority: 100, alwaysOn: true, hardConstraint: true })
      store.confirm(person(), preview.code)
    }
    const member = name === 'E4'
    const coordinator = name === 'E3'
    const session = { id: 'session', cwd, ...(coordinator ? { workstreamId: 'ws', sessionRole: 'orchestrator' } : {}) }
    const caller = coordinator ? { role: 'orchestrator', sessionId: session.id, workstreamId: 'ws', agentId: 'orch', orchestratorAgentId: 'orch' }
      : member ? { role: 'member', swarmId: 'team', memberId: 'worker' } : { role: 'lobby', sessionId: session.id }
    const ws = coordinator ? { store: {
      getAgent: () => ({ role: 'orchestrator' }), isWorkstreamReadOnly: () => false,
      getWorkstream: () => ({ id: 'ws', goal: item.prompt }),
    } } : undefined
    const brain = createBrainMcp({ root, secrets, sessions: { list: () => [session] },
      swarm: { getMember: () => ({ id: 'worker', swarmId: 'team', cwd }), isSessionReadOnly: () => false } }, ws)
    const target = member ? { kind: 'member', swarmId: 'team', id: 'worker' } : { kind: 'session', id: 'session' }
    const index = await brain.prompt({ target, text: item.prompt, hasQuery: true,
      budget: name === 'E3' ? { kind: 'rollover', remainingBytes: 512 } : { kind: 'first' } })
    assert.ok(index.includes(id) && !index.includes(item.body))
    let token = randomUUID()
    const mount = brain.extend({
      prefix: 'brain', toolPattern: /^_context$/,
      authenticate: key => key === token ? caller : null,
      dispatch: () => ({ tools: [], toolDefs: [], errorFormat: 'json' }),
      failure: () => ({ status: 400, body: { error: 'invalid' } }),
    })
    let reads = 0
    server.mount({ ...mount, async dispatch(...args) {
      const result = await mount.dispatch(...args)
      if (args[1] === 'BrainQuery' && result.items?.[0]?.body === item.body) reads++
      return result
    } })
    await server.listen()
    await verifyProxy(cwd, server.url('brain'), token, id, item.body)
    assert.equal(reads, 1)
    if (!live) return console.log(name, caller.role, 'offline verified', Buffer.byteLength(index), 'bytes')
    for (const enabled of [false, true]) {
      if (arm && enabled !== (arm === 'on')) continue
      token = randomUUID()
      reads = 0
      const prompt = (enabled ? index : '') + instruction + '\n' + item.prompt
      const result = await evaluate(cwd, prompt, enabled ? server.url('brain') : undefined, token)
      assert.equal(git('status', '--porcelain'), '')
      console.log(JSON.stringify({ name, live, enabled, reads, models: result.models,
        answer: result.answer.replaceAll(token, '[redacted]').slice(0, 1200) }))
      if (enabled !== (reads > 0)) process.exitCode = 1
    }
  } finally {
    await server.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 })
  }
}
if (invoked) try {
  if (live) console.log((await run(executable[0], [...executable.slice(1), '--version'], { windowsHide: true })).stdout.trim())
  for (const [key, item] of Object.entries(cases)) if (!scenario || scenario === key) await compare(key, item)
} catch (error) {
  // Never print raw CLI commands, full transcripts or credentials.
  if (!live && error instanceof assert.AssertionError) console.error(error.message, error.stack?.split('\n').find(line => line.includes(' at ')))
  const diagnostic = String(error.stderr ?? '') + String(error.stdout ?? '')
  try {
    const output = JSON.parse(error.stdout)
    console.error('Provider error', output.subtype, output.api_error_status, String(output.result).match(/\b[45]\d\d\b/)?.[0])
  } catch { /* No structured provider response. */ }
  const reasons = ['invalid argument', 'not supported', 'invalid model', 'unknown option', 'unexpected argument',
    'rate limit', 'usage limit', 'unauthorized', 'authentication', 'not logged in', 'MCP startup', 'invalid config', 'connection failed',
    'invalid api key', 'model is not supported', 'forbidden', 'timed out', 'unsupported', 'not found', 'model_not_found']
  console.error('Evaluation stopped', error.code ?? error.name, error.killed ? 'timeout' : '',
    reasons.filter(reason => diagnostic.toLowerCase().includes(reason.toLowerCase())))
  process.exitCode = 1
}
