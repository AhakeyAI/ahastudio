// One tool-less, single-turn model run for an isolated text request: Codex with a read-only sandbox and no
// shell tool, or Claude Code with no tools at all. The prompt goes in on stdin and the reply is the
// model's last message; nothing it says can run a command or touch a file.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgentProcessHandle, resolveAgentCommand, spawnAgentProcess } from '../agent-drivers/agent-process.js'

export type ToollessCli = 'codex' | 'claude'
const OUTPUT_LIMIT = 512 * 1024

/** Prefer the requested provider, falling back when unavailable. */
export function availableToollessCli(preferred?: ToollessCli): ToollessCli | null {
  const order: ToollessCli[] = preferred === 'claude' ? ['claude', 'codex'] : ['codex', 'claude']
  return order.find(cli => resolveAgentCommand(cli) !== null) ?? null
}

export async function runToollessTurn(input: { cli: ToollessCli; prompt: string; signal: AbortSignal }): Promise<string> {
  input.signal.throwIfAborted()
  const scratch = await mkdtemp(join(tmpdir(), 'aha-tool-less-'))
  const out = join(scratch, 'reply.txt')
  // No user config (its MCP servers), no rules, no hooks: the run has nothing it could call.
  const args = input.cli === 'codex'
    ? ['exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--sandbox', 'read-only', '--skip-git-repo-check', '--color', 'never',
      '-c', 'features.shell_tool=false', '-c', 'features.memories=false', '-c', 'features.apps=false', '-c', 'approval_policy="never"',
      '-o', out, '-']
    : ['-p', '--tools', '', '--permission-mode', 'dontAsk', '--output-format', 'text', '--no-session-persistence',
      '--strict-mcp-config', '--disable-slash-commands', '--settings', '{"disableAllHooks":true}']
  try {
    input.signal.throwIfAborted()
    const child = spawnAgentProcess({ command: input.cli, args, cwd: scratch, env: input.cli === 'claude' ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } : {} })
    const handle = new AgentProcessHandle(child)
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout = (stdout + chunk).slice(-OUTPUT_LIMIT) })
    const abort = () => { void handle.kill() }
    input.signal.addEventListener('abort', abort, { once: true })
    child.stdin.end(input.prompt)
    const { code } = await handle.closed
    input.signal.removeEventListener('abort', abort)
    input.signal.throwIfAborted()
    if (code !== 0) throw new Error(handle.withStderr(`${input.cli} 退出码 ${code}`))
    const reply = input.cli === 'codex' ? await readFile(out, 'utf8').catch(() => stdout) : stdout
    if (!reply.trim()) throw new Error(handle.withStderr(`${input.cli} 没有回复`))
    return reply
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
}
