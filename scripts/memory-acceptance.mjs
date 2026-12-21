#!/usr/bin/env node
// Manual acceptance with a REAL coding-agent CLI (consumes your CLI quota: two short turns).
//
//   npm run build:electron
//   node --import ./tests/register-electron-stub.mjs scripts/memory-acceptance.mjs --cli codex [--keep] [--timeout-min 5]
//
// A plain conversation in a throwaway repo and Profile, wired like the app (memory MCP, standing
// memory protocol, per-turn recall). It checks what unit tests cannot: that the model
//   1. answers from a stored lesson it was never told about in the message, and
//   2. saves a standing rule the person states, in the same turn.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dist = (p) => pathToFileURL(join(root, 'dist-electron', p)).href;
const { AgentSessionManager } = await import(dist('orchestration/agent-session-manager.js'));
const { launchCodexPilot } = await import(dist('orchestration/codex-app-server-pilot.js'));
const { DriverRegistry, nativeDriverEntries } = await import(dist('agent-drivers/driver-registry.js'));
const { driverCapabilities } = await import(dist('agent-drivers/driver-capabilities.js'));
const { AgentControlPlaneServer } = await import(dist('agent-runtime/control-plane.js'));
const { AgentTokenTable } = await import(dist('agent-runtime/token-table.js'));
const { agentMcpEnv } = await import(dist('agent-runtime/driver-launcher.js'));
const { buildMemoryProtocol } = await import(dist('agent-runtime/brain-prompt.js'));
const { AutoMemory } = await import(dist('project-brain/auto-memory.js'));
const { MemoryProjects } = await import(dist('project-brain/memory-projects.js'));
const { MemorySessionSync } = await import(dist('project-brain/memory-session-sync.js'));
const { MEMORY_READ, MEMORY_WRITE_TOOLS, createBrainMcp } = await import(dist('project-brain-mcp.js'));
const { openProfile } = await import(dist('persistence/sqlite/client.js'));
const { resolveBinaryFromPath } = await import(dist('bin-resolve.js'));

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};
const cli = option('cli', 'codex');
const keep = args.includes('--keep');
const timeoutMs = Number(option('timeout-min', '5')) * 60_000;

const node = resolveBinaryFromPath('node');
if (!node) throw new Error('node is not on PATH');
const mcpServerPath = join(root, 'dist-electron', 'agent-runtime', 'agent-mcp-server.cjs');

const parent = mkdtempSync(join(tmpdir(), 'aha-memory-acceptance-'));
const repo = join(parent, 'repo');
mkdirSync(repo);
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', windowsHide: true }).trim();
git('init', '-q', '-b', 'main');
git('config', 'user.email', 'memory@acceptance.local');
git('config', 'user.name', 'Memory Acceptance');
writeFileSync(join(repo, 'README.md'), '# demo\n');
git('add', '-A');
git('commit', '-q', '-m', 'init');
console.log(`[acceptance] throwaway repo: ${repo}`);

const profile = await openProfile(join(parent, 'profile'));
const tokens = new AgentTokenTable();
const memory = new AutoMemory(join(parent, 'profile', 'memory'), { database: profile.appState, secrets: () => tokens.redactionSecrets() });
const projects = await MemoryProjects.open(profile.appState);
let manager;
const sync = new MemorySessionSync(memory, projects, { enabled: () => true, cwdOf: () => repo });
const brain = createBrainMcp({
  root: join(parent, 'profile', 'memory'), sessions: { list: () => manager.list() }, swarm: { getMember: () => undefined },
  secrets: () => tokens.redactionSecrets(), memory, projects, sync, enabled: () => true,
  ownerWords: (sessionId) => {
    const turn = manager.activeTurnOrigin(sessionId);
    return turn?.origin === 'person' ? turn.prompt : undefined;
  },
  noted: (sessionId, note) => manager.noteMemoryUpdate(sessionId, note),
  changed: () => {},
});
const controlPlane = new AgentControlPlaneServer();
const plane = brain.sessionPlane(tokens.scope('brain'), () => controlPlane.url('brain'));
controlPlane.mount(plane.mount);
await controlPlane.listen();
const brainOnlyMcp = (sessionId) => {
  const credentials = plane.credentials(sessionId);
  return {
    serverPath: mcpServerPath, command: node, args: [mcpServerPath], env: agentMcpEnv(credentials),
    requiredTool: null, warmTool: MEMORY_READ, approvedTools: [MEMORY_READ, ...MEMORY_WRITE_TOOLS], secrets: [credentials.token],
  };
};
const registry = new DriverRegistry([
  {
    id: 'codex', label: 'Codex', command: 'codex', capabilities: driverCapabilities('codex'),
    launch: (sessionId, cwd, events) => {
      const { serverPath, env, requiredTool, warmTool, approvedTools, secrets } = brainOnlyMcp(sessionId);
      return launchCodexPilot({ cwd, events, mcp: { serverPath, env, requiredTool, warmTool, approvedTools, secrets, optional: true } });
    },
  },
  ...nativeDriverEntries({ coordinatorMcp: (sessionId) => brainOnlyMcp(sessionId) }),
]);
manager = new AgentSessionManager({
  brainPrompt: brain.prompt,
  brainMcp: () => true,
  brainInstructions: () => buildMemoryProtocol('direct'),
  launch: (sessionId, cwd, events, options) => registry.launch(sessionId, cwd, events, options),
});

// A lesson the message never mentions by its key word, in a topic file (not in the loaded MEMORY.md).
const projectKey = await projects.bind(repo);
await memory.ensure(projectKey);
mkdirSync(join(memory.paths(projectKey).folder, 'memory'), { recursive: true });
writeFileSync(join(memory.paths(projectKey).folder, 'memory', 'release.md'),
  '# 发布流程\n- 2026-01-05 Lesson: 发布前必须先运行 npm run zeta-check，否则安装包缺少签名\n');

const turnsOf = async (id) => (await manager.timeline(id))?.turns ?? [];
const itemsOf = async (id) => (await turnsOf(id)).flatMap((turn) => turn.items);
const toolCalls = async (id, name) => (await itemsOf(id)).filter((item) => item.kind === 'tool_call' && item.tool.replace(/^mcp__aha__/, '') === name).length;
async function turn(id, text) {
  console.log(`\n[you] ${text}`);
  const before = (await turnsOf(id)).length;
  await manager.send(id, { text });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = manager.list().find((entry) => entry.id === id);
    const turns = await turnsOf(id);
    if (turns.length > before && info && info.status !== 'running' && info.status !== 'starting') {
      if (info.error) throw new Error(`turn failed: ${info.error}`);
      const reply = turns.at(-1).items.filter((item) => item.kind === 'message').map((item) => item.text ?? '').join('\n');
      console.log(`[${cli}] ${reply.slice(0, 600)}`);
      return reply;
    }
    if (Date.now() > deadline) throw new Error('timed out waiting for the turn to end');
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`); };
let exitCode = 1;
try {
  const session = await manager.create({ cwd: repo, provider: cli, policy: 'workspace-write' });
  const first = await turn(session.id, '这个仓库发布安装包之前要做什么？只回答，不要改文件。');
  check('answers from a stored lesson (recall)', /zeta-check/.test(first), `MemoryRead calls so far: ${await toolCalls(session.id, MEMORY_READ)}`);

  await turn(session.id, '以后这个项目的提交信息一律用英文写。');
  const saved = readFileSync(memory.paths(projectKey).file, 'utf8');
  const remembered = await toolCalls(session.id, 'MemoryRemember');
  check('saves a standing rule in the same turn', remembered > 0 && /英文|English/i.test(saved), `MemoryRemember calls: ${remembered}`);

  console.log(`\n[acceptance] memory tool calls — read: ${await toolCalls(session.id, MEMORY_READ)}, remember: ${remembered}, forget: ${await toolCalls(session.id, 'MemoryForget')}`);
  console.log(`[acceptance] MEMORY.md:\n${saved.trim()}`);
  exitCode = results.every(Boolean) ? 0 : 1;
} catch (error) {
  console.error(`[acceptance] ${error instanceof Error ? error.stack : error}`);
} finally {
  await manager.dispose().catch(() => {});
  await controlPlane.close?.().catch(() => {});
  await memory.record.historySettled().catch(() => {});
  await profile.close().catch(() => {});
  if (keep) console.log(`[acceptance] kept: ${parent}`);
  else rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(exitCode);
