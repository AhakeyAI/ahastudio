// `scripts/workstream-eval.mjs --improve <dir>`: the command around improve.mjs. See that file for what it does.
import { resolve } from 'node:path';
import { openSandbox } from '../sandbox.mjs';
import { agentVersion } from '../agent.mjs';
import { buildWorkstreamOrchestratorInstructions } from '../dist.mjs';
import { loadPlaybooks } from '../playbooks.mjs';
import { optimizerVersion, sourceVersion } from '../results.mjs';
import { runThread } from '../thread.mjs';
import { agySessions } from './agy-session.mjs';
import { taskNames } from './playbook-rules.mjs';
import { checkScenarios, improvePlaybook, plannedWork } from './improve.mjs';

/** Any Workstream's rules will do: only the words in them count, as words the tasks do not own. */
const PLAIN_WORKSTREAM = { id: 'ws', title: 'x', goal: 'x', status: 'active', isDefault: false, orchestratorCwd: '.', repos: [], primaryRepoId: null, autonomy: {} };

export async function improveCommand({ dir, scenarios, option, flag, repeated }) {
  const agent = option('agent', 'agy');
  if (agent !== 'agy') throw new Error('--improve works with --agent agy so far');
  const pick = (name) => (option(name, '') ?? '').split(',').map((id) => id.trim()).filter(Boolean).map((id) => {
    const scenario = scenarios.find((entry) => entry.id === id);
    if (!scenario) throw new Error(`unknown scenario: ${id} (see --list)`);
    return scenario;
  });
  const count = (name, fallback) => {
    const value = Number(option(name, String(fallback)));
    if (!Number.isInteger(value) || value < 1) throw new Error(`--${name} needs a whole number above 0`);
    return value;
  };
  const from = option('from', null);
  const [, fromDir, kept] = /^(.+)@(\d+)$/.exec(from ?? '') ?? [];
  if (flag('from') && !fromDir) throw new Error('--from needs <dir>@<rounds to keep>');
  const [train, development] = [pick('train'), pick('dev')];
  checkScenarios(train, development);
  const playbooks = await loadPlaybooks(repeated('playbook'));
  if (playbooks.length !== 1 || playbooks[0].text === null) throw new Error('--improve needs exactly one --playbook to start from');

  const model = option('model', null);
  const settings = {
    agent: { cli: agent, version: agentVersion(agent), model, timeoutMs: count('timeout-min', 6) * 60_000, sandbox: flag('sandbox') },
    optimizerModel: option('optimizer-model', model),
    batch: count('batch', Math.min(3, train.length)), runs: count('runs', 2), devRuns: count('dev-runs', 4), iterations: count('iterations', 3), seed: count('seed', 1),
    confirm: !flag('no-confirm'), source: { ...await sourceVersion(), optimizerSha256: await optimizerVersion() },
  };
  const planned = plannedWork({ ...settings, train: train.length, development: development.length });
  settings.maxThreads = count('max-threads', planned.threads);
  console.error(`[improve] at most ${planned.threads} threads and about ${planned.sessions} optimizer sessions; new rounds stop once ${settings.maxThreads} threads have run`);
  if (flag('plan')) return;

  const sandbox = flag('sandbox') ? openSandbox(agent) : null;
  if (sandbox) for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(130));
  const log = (line) => console.error(`[improve] ${line}`);
  try {
    const { summary, improvedFile, report } = await improvePlaybook({
      dir, playbook: playbooks[0], train, development, settings, log, concurrency: count('concurrency', 3), fork: fromDir ? { from: resolve(fromDir), rounds: Number(kept) } : null,
      forbiddenNames: taskNames(scenarios, buildWorkstreamOrchestratorInstructions(PLAIN_WORKSTREAM, { availableClis: ['codex', 'claude'], tasks: [], memoryEnabled: false })),
      runThread: ({ scenario, playbook }) => runThread({ agent, scenario, model, playbook, sandbox, timeoutMs: settings.agent.timeoutMs }),
      provider: agySessions({ model: settings.optimizerModel, log }),
    });
    const points = (value) => `${Math.round(value * 100)}%`;
    console.log(improvedFile
      ? `found a better playbook: ${improvedFile} (development ${points(summary.original.developmentScore)} -> ${points(summary.selected.developmentScore)})\nIt is a proposal. Compare it on held-out scenarios before using it:\n  --playbook original=${playbooks[0].source.replace(/@\d+$/, '')} --playbook improved=${improvedFile}`
      : `found nothing better than the playbook it started from (development ${points(summary.original.developmentScore)})`);
    console.log(`report ${report}`);
  } catch (error) {
    if (!error.stopsRun) throw error;
    console.error(`[improve] stopped: ${error.message}\n[improve] fix that and run the same command again; it goes on where it stopped`);
    process.exitCode = 1;
  }
}
