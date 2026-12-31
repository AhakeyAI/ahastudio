// One Orchestrator turn on a real agent CLI: Claude Code (`-p --resume`), Codex (`exec` / `exec resume`) or
// Antigravity (`agy acp`, see agy.mjs),
// with the app's Orchestrator instructions and only the Aha MCP server (the real stdio proxy) mounted.
// Stream parsing adapted from Orca's bot-orchestration-eval-agent-stream.ts (stablyai/orca `9632b2a32d1`, MIT).
import { spawn, spawnSync } from 'node:child_process';
import { runAgyTurn } from './agy.mjs';
import {
  CLAUDE_BUILTIN_MULTI_AGENT_TOOLS, CLAUDE_PARENT_SESSION_ENV_KEYS, WORKSTREAM_TOOL_NAMES,
  agentMcpServerPath, claudeAhaMcpConfig, codexMcpConfigArgs, launchPlanFor, resolveBinaryFromPath,
} from './dist.mjs';

export const EVAL_AGENTS = ['claude', 'codex', 'agy'];

/** CLIs this eval can tell to compact a conversation between turns. */
export const COMPACTING_AGENTS = new Set(['agy']);

/** How to start a CLI without a shell (npm shims run through node), or throws. */
export function cliLaunch(cli) {
  const binary = resolveBinaryFromPath(cli);
  if (!binary) throw new Error(`${cli} is not on PATH`);
  const plan = launchPlanFor(binary, resolveBinaryFromPath('node'));
  if (!plan.ok) throw new Error(`${cli} cannot start (${plan.problem})`);
  return plan.plan;
}

function childEnv() {
  const env = { ...process.env };
  const drop = new Set(CLAUDE_PARENT_SESSION_ENV_KEYS.map((key) => key.toUpperCase()));
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper.startsWith('AHA_') || upper === 'ELECTRON_RUN_AS_NODE' || drop.has(upper)) delete env[key];
  }
  return env;
}

const tomlString = (value) => JSON.stringify(value);

export function turnArgs({ agent, cwd, instructions, mcp, sessionId, model }) {
  const node = resolveBinaryFromPath('node') ?? 'node';
  if (agent === 'claude') {
    return [
      '-p', '--output-format', 'stream-json', '--verbose',
      '--append-system-prompt', instructions,
      '--permission-mode', 'bypassPermissions',
      '--strict-mcp-config', '--mcp-config', claudeAhaMcpConfig({ command: node, args: [agentMcpServerPath], env: mcp }),
      // As in the app: no built-in sub-agents for an Orchestrator; skills may reach real services.
      '--disallowedTools', ['Skill', ...CLAUDE_BUILTIN_MULTI_AGENT_TOOLS].join(','),
      ...(model ? ['--model', model] : []),
      ...(sessionId ? ['--resume', sessionId] : []),
    ];
  }
  const config = [
    '-c', `developer_instructions=${tomlString(instructions)}`,
    // The person's own MCP servers and plugins may reach real services; only the Aha server is mounted.
    '-c', 'mcp_servers={}',
    '-c', 'features.plugins=false',
    // The app's own arguments: they also turn off Codex's built-in multi-agent tools for an Orchestrator.
    ...codexMcpConfigArgs(node, { serverPath: agentMcpServerPath, env: mcp, approvedTools: WORKSTREAM_TOOL_NAMES }),
  ];
  const common = ['--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', ...(model ? ['-m', model] : []), ...config];
  return sessionId ? ['exec', 'resume', ...common, sessionId, '-'] : ['exec', ...common, '-C', cwd, '-'];
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else child.kill('SIGKILL');
}

/** Runs one turn; Claude Code and Codex take the prompt on stdin (no prompt argument / `-`), agy over ACP. */
export function runTurn({ agent, cwd, instructions, message, compact, mcp, sessionId, model, timeoutMs, toolsListed }) {
  if (agent === 'agy') return runAgyTurn({ cwd, instructions, message, compact, mcp, sessionId, model, timeoutMs, toolsListed });
  if (compact) throw new Error(`the eval cannot compact a ${agent} conversation`);
  const plan = cliLaunch(agent);
  const args = [...plan.args, ...turnArgs({ agent, cwd, instructions, mcp, sessionId, model })];
  return new Promise((resolve) => {
    const child = spawn(plan.file, args, { cwd, env: childEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-8_000); });
    child.stdin.on('error', () => {});
    child.stdin.end(message);
    const finish = (code, spawnError) => {
      clearTimeout(timer);
      const parsed = agent === 'claude' ? parseClaude(stdout) : parseCodex(stdout);
      const failed = spawnError ? spawnError.message : code === 0 ? null : `exit ${code}: ${(parsed.error ?? stderr).slice(-400)}`;
      // A failed CLI run (API 402, auth, crash) may print its error as the "reply"; drop it so grading counts
      // the turn as infrastructure instead of a bot that answered badly.
      resolve({ ...parsed, ...(failed ? { error: failed, ...(timedOut ? {} : { reply: '' }) } : {}), ...(timedOut ? { timedOut: true } : {}) });
    };
    child.on('error', (error) => finish(null, error));
    child.on('close', (code) => finish(code, null));
  });
}

function events(stdout) {
  return stdout.split('\n').flatMap((line) => {
    try {
      const parsed = JSON.parse(line);
      return parsed && typeof parsed === 'object' && 'type' in parsed ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

const short = (value) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '').slice(0, 300);

/** Claude `stream-json`: the result event carries the reply, session and cost; tool_use blocks the tools. */
export function parseClaude(stdout) {
  const all = events(stdout);
  const result = all.findLast((event) => event.type === 'result');
  const shell = [];
  const tools = [];
  const steps = [];
  for (const event of all) {
    for (const block of event.type === 'assistant' ? (event.message?.content ?? []) : []) {
      if (block.type !== 'tool_use') continue;
      const command = typeof block.input?.command === 'string' ? block.input.command : null;
      if (command) shell.push(command);
      tools.push(block.name === 'Bash' ? 'shell' : (block.name ?? 'tool'));
      steps.push(`  [${block.name}] ${command ?? short(block.input)}`);
    }
  }
  const usage = result?.usage ? { input: result.usage.input_tokens ?? 0, output: result.usage.output_tokens ?? 0 } : undefined;
  return {
    reply: String(result?.result ?? ''), shell, tools, steps,
    sessionId: result?.session_id ?? all.find((event) => event.session_id)?.session_id,
    ...(typeof result?.total_cost_usd === 'number' ? { costUsd: result.total_cost_usd } : {}),
    ...(usage ? { usage } : {}),
    ...(result?.is_error ? { error: String(result.result ?? result.subtype ?? 'error') } : {}),
  };
}

/** Codex `exec --json`: completed items carry the reply, commands and tool calls; Codex reports tokens, not cost. */
export function parseCodex(stdout) {
  const all = events(stdout);
  const items = all.flatMap((event) => (event.type === 'item.completed' && event.item ? [event.item] : []));
  const shell = items.filter((item) => item.type === 'command_execution').map((item) => String(item.command));
  // `error` items are warnings (e.g. about the person's config.toml), not tool calls.
  const tools = items.flatMap((item) => (['agent_message', 'reasoning', 'todo_list', 'error'].includes(item.type) ? []
    : [item.type === 'command_execution' ? 'shell' : item.type === 'mcp_tool_call' ? `mcp__${item.server}__${item.tool}` : String(item.type)]));
  const steps = items.flatMap((item) => (item.type === 'command_execution' ? [`  [shell] ${item.command}`]
    : item.type === 'mcp_tool_call' ? [`  [${item.tool}] ${short(item.arguments)}`]
      : item.type === 'file_change' ? [`  [file_change] ${short(item.changes)}`] : []));
  const usage = all.filter((event) => event.type === 'turn.completed' && event.usage)
    .reduce((sum, event) => ({ input: sum.input + (event.usage.input_tokens ?? 0), output: sum.output + (event.usage.output_tokens ?? 0) }), { input: 0, output: 0 });
  const failure = all.findLast((event) => event.type === 'turn.failed' || event.type === 'error');
  return {
    reply: String(items.findLast((item) => item.type === 'agent_message')?.text ?? ''), shell, tools, steps,
    sessionId: all.find((event) => event.type === 'thread.started')?.thread_id,
    usage,
    ...(failure ? { error: String(failure.error?.message ?? failure.message ?? 'turn failed') } : {}),
  };
}

/** The CLI's own version line, so two reports are compared only on the same build. */
export function agentVersion(cli) {
  try {
    const plan = cliLaunch(cli);
    const result = spawnSync(plan.file, [...plan.args, '--version'], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    return result.stdout.trim().split('\n')[0] || 'version unknown';
  } catch {
    return 'version unknown';
  }
}
