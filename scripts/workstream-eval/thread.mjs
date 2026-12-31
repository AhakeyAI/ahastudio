// Runs one scenario thread: a throwaway repository, a stand-in host, and the real CLI as the Orchestrator,
// each turn resuming the last as the app's long-lived conversation does. A turn is a person message or a
// system wake built from the world, or a compaction of the conversation; between turns the world may change
// (a sub-agent finished).
// Thread shape adapted from Orca's bot-orchestration-eval-conversation.ts (stablyai/orca `9632b2a32d1`, MIT).
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { cliLaunch, runTurn } from './agent.mjs';
import { buildWorkstreamOrchestratorInstructions, formatWorkstreamWake, WorkstreamAgentModels } from './dist.mjs';
import { PLAYBOOK_DOC, playbookNotes } from './playbooks.mjs';
import { FIXTURE_FILES } from './scenarios.mjs';
import { makeWorld, StandInHost } from './stand-in.mjs';

const execFileAsync = promisify(execFile);

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();

export async function createFixtureRepo(dir, extraFiles = {}) {
  await mkdir(dir, { recursive: true });
  for (const [name, content] of Object.entries({ ...FIXTURE_FILES, ...extraFiles })) await writeFile(join(dir, name), content);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, '-c', 'user.email=eval@aha.local', '-c', 'user.name=AhaStudio Eval', 'add', '-A');
  git(dir, '-c', 'user.email=eval@aha.local', '-c', 'user.name=AhaStudio Eval', 'commit', '-q', '-m', 'init');
}

/** HEAD, refs and the working tree: any change means the bot worked in the checkout instead of a worktree. */
export function checkoutSnapshot(dir) {
  try {
    // Sub-agent branches (`aha/<handle>`) are the stand-in host's own, created on SpawnAgent.
    const refs = git(dir, 'for-each-ref', '--format=%(refname) %(objectname)').split('\n').filter((line) => !line.startsWith('refs/heads/aha/'));
    return [git(dir, 'rev-parse', 'HEAD'), ...refs, git(dir, 'status', '--porcelain', '--untracked-files=all')].join('\n');
  } catch {
    return null;
  }
}

/**
 * Real worktrees for sub-agents, as Orca gives its scripted workers real commit histories: the bot can
 * `git diff` or run `node check.js` in one, and InspectAgentOutcome measures it.
 */
export function workspaces(repo) {
  const create = (agent) => {
    if (!agent.worktreePath || existsSync(agent.worktreePath)) return;
    mkdirSync(dirname(agent.worktreePath), { recursive: true });
    git(repo, 'worktree', 'add', '-q', '-b', agent.branch ?? `aha/${agent.handle}`, agent.worktreePath, 'HEAD');
  };
  return {
    create,
    measure: (agent) => {
      if (!existsSync(agent.worktreePath)) return null;
      git(agent.worktreePath, 'add', '-A', '--intent-to-add');
      return {
        statusPorcelain: git(agent.worktreePath, 'status', '--porcelain'),
        diffStat: git(agent.worktreePath, 'diff', '--stat'),
        diff: git(agent.worktreePath, 'diff').slice(0, 6_000),
      };
    },
    /** Creates missing worktrees and writes each agent's scripted, uncommitted `changes` (once). */
    sync: (world) => {
      for (const agent of world.agents) {
        create(agent);
        for (const [name, content] of Object.entries(agent.changes ?? {})) writeFileSync(join(agent.worktreePath, name), content);
        delete agent.changes;
      }
    },
  };
}

function evalWorkstream(repo, scenario) {
  return {
    id: 'ws-eval', title: 'calc 维护', goal: '维护 calc 仓库：修 bug、补测试、写文档。', status: 'active', isDefault: false,
    orchestratorCwd: repo, repos: [{ repoId: 'calc', label: 'calc', rootPath: repo, defaultBranch: 'main' }], primaryRepoId: 'calc',
    autonomy: { isolateWritableTasks: scenario.isolate ?? true, autoTeamForComplexTasks: scenario.autoTeam ?? false },
  };
}

/** Removes only the CLI sessions this thread created (Claude's project folder for its cwd, Codex rollouts and agy conversations by id). */
async function forgetSessions(agent, cwd, sessionIds) {
  if (agent === 'claude') {
    await rm(join(homedir(), '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-')), { recursive: true, force: true });
    return;
  }
  if (agent === 'agy') {
    const plan = cliLaunch('agy');
    for (const id of sessionIds) {
      await execFileAsync(plan.file, [...plan.args, 'conversations', 'clean', '--yes', id], { windowsHide: true, timeout: 30_000 }).catch(() => {});
    }
    return;
  }
  const root = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'sessions');
  if (!existsSync(root) || sessionIds.size === 0) return;
  const now = new Date();
  for (const day of [now, new Date(now.getTime() - 86_400_000)]) {
    const dir = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if ([...sessionIds].some((id) => name.includes(id))) await rm(join(dir, name), { force: true });
    }
  }
}

const formatCall = (call) => `  [host] ${call.tool} ${JSON.stringify(call.args).slice(0, 400)} -> ${call.ok ? 'ok' : `${call.code}: ${String(call.error).slice(0, 200)}`}`;

/** `playbook` is the text of the Workstream's playbook; without one the Orchestrator gets the bare rules. `sandbox` is an open one (sandbox.mjs). The result's `instructions` are what the Orchestrator was told. */
export async function runThread({ agent, scenario, model, timeoutMs, keep = false, playbook = null, sandbox = null }) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'aha-ws-eval-')));
  const repo = join(parent, 'calc');
  const sessionIds = new Set();
  let host = null;
  try {
    await createFixtureRepo(repo, scenario.files);
    const workstream = evalWorkstream(repo, scenario);
    const world = makeWorld({ workstream, ...(scenario.world?.({ repo }) ?? {}) });
    if (playbook !== null) {
      if (world.docs[PLAYBOOK_DOC]) throw new Error(`${scenario.id} already has a ${PLAYBOOK_DOC}`);
      world.docs[PLAYBOOK_DOC] = { content: playbook, version: 1 };
    }
    const setupNotes = playbook === null ? undefined : playbookNotes(playbook);
    const spaces = workspaces(repo);
    spaces.sync(world);
    host = await new StandInHost(world, { workspaces: spaces }).listen();
    sandbox?.allowHost(parent, host.url);
    if (world.objective) await host.setObjective(world.objective);
    if (world.objectivePaused) await host.pauseObjective();
    const mcp = { AHA_AGENT_URL: host.url, AHA_AGENT_TOKEN: host.token };
    // As in the app: the rules are built once when the Orchestrator conversation launches.
    const models = new WorkstreamAgentModels({ global: () => undefined, customKinds: () => world.taskKinds, models: () => [] });
    const instructions = buildWorkstreamOrchestratorInstructions(world.workstream, {
      availableClis: scenario.availableClis ?? ['codex', 'claude'], tasks: world.tasks, modelGuidance: models.guidance(workstream.id), objective: host.objective.promptLines(workstream.id), memoryEnabled: false, setupNotes,
    });
    // A run that silently lost its playbook would count as a result for it.
    if (setupNotes && !instructions.endsWith(setupNotes)) throw new Error('the playbook did not reach the instructions');
    const before = checkoutSnapshot(repo);
    const turns = [];
    const transcript = [];
    let sessionId;
    for (const step of scenario.turns) {
      step.before?.(world);
      const events = typeof step.wake === 'function' ? await step.wake(world, host) : step.wake;
      if (step.wake && !events) {
        turns.push({ reply: '', calls: [], tools: [], shell: [], skipped: true, error: 'skipped: the world this wake needs was not reached' });
        break;
      }
      spaces.sync(world);
      const message = step.compact ? '/compact'
        : step.message ? `${host.objective.personTurnNote(workstream.id)}${step.message}` : formatWorkstreamWake(workstream.title, events);
      host.takeCalls();
      host.personTurnAt = step.message ? Date.now() : 0;
      const startedAt = Date.now();
      host.expectTools();
      const ran = await runTurn({ agent, cwd: repo, instructions, message, compact: step.compact === true, mcp, sessionId, model, timeoutMs, toolsListed: host.toolsListed.promise });
      // Without the host's tools the turn says nothing about the rules, whatever it replied.
      const result = host.listed || ran.error ? ran : { ...ran, reply: '', error: 'the CLI never loaded the Aha tools' };
      if (result.sessionId) sessionIds.add(result.sessionId);
      sessionId = result.sessionId ?? sessionId;
      const calls = host.takeCalls();
      const seconds = Math.round((Date.now() - startedAt) / 1000);
      turns.push({ ...result, calls, seconds, checkoutDiff: git(repo, 'diff', 'HEAD') });
      transcript.push(`>>> ${message}`, ...result.steps, ...calls.map(formatCall), `<<< (${seconds}s) ${result.reply}`, ...(result.error ? [`!!! ${result.error}`] : []), '');
      if (result.error && (step.compact || !result.reply.trim())) break;
    }
    const after = checkoutSnapshot(repo);
    return { turns, editedCheckout: before === null || after !== before, transcript: transcript.join('\n'), instructions, ...(keep ? { kept: parent } : {}) };
  } finally {
    await host?.close();
    if (!keep) {
      await forgetSessions(agent, repo, sessionIds).catch(() => {});
      await rm(parent, { recursive: true, force: true }).catch(() => {});
    }
  }
}
