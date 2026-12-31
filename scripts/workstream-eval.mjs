#!/usr/bin/env node
// Opt-in benchmark of the Workstream Orchestrator with a REAL agent CLI (spends CLI quota; never part of
// `npm test`): does it handle small things itself, delegate code work through tasks, check a report before
// relaying it, resume an unknown outcome only after inspecting it, leave queued agents alone, and start a
// Swarm only when its members must talk to each other?
//
//   npm run eval:workstream -- [--agent claude|codex|agy] [--runs 2] [--concurrency 3] [--only id,id]
//                              [--model <id>] [--timeout-min 6] [--out report.txt] [--min-pass-rate 0.8]
//                              [--keep] [--list] [--suite core|coverage|hard|telling|migration|vulnerability|all]
//                              [--playbook none|<label>=template:<id>|<label>=<file>]... [--results out.json] [--resume]
//                              [--sandbox] [--regrade]
//
// `--playbook` may repeat: every scenario then runs with each playbook in turn, and the later ones are compared with
// the first. `--results` keeps what ran and how it went after every run and writes an HTML report beside it; with
// `--resume` the same command goes on where it stopped (or adds runs, scenarios or playbooks to what is there).
// `--sandbox` (agy, Linux) keeps the CLI, which runs with every permission granted, away from this machine's files,
// environment and network. `--regrade --results out.json` grades the threads of an earlier run with the checks as
// they are now, without starting a CLI.
//
// `--improve <dir> --playbook <label>=template:<id> --train id,id --dev id,id` searches for a better version of that
// playbook (agy). It runs the training scenarios, lets an agent explain the failures and propose one change to the
// steps, and keeps it only when it scores strictly higher, twice. `--plan` prints the most it can cost and stops; the
// same command continues an interrupted search. Also: [--batch 3] [--runs 2] [--dev-runs 4] [--iterations 3] [--max-threads n]
// [--optimizer-model <id>] [--no-confirm]
// [--from <dir>@<n>], which starts with the first n rounds of an earlier search instead of paying for them again. The result is a proposal in <dir>/improved.md; no template is changed.
//
// A model may carry a reasoning effort for agy: `--model gemini-4-neon@medium`.
//
// The CLI talks to a stand-in host through the real Aha MCP server, with the app's Orchestrator
// instructions, tool definitions and wake text (from dist-electron). Adapted from Orca's
// `pnpm eval:bot-orchestration` (stablyai/orca `9632b2a32d1`, MIT).
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { agentVersion, COMPACTING_AGENTS, EVAL_AGENTS } from './workstream-eval/agent.mjs';
import { formatComparison } from './workstream-eval/compare.mjs';
import { COVERAGE_SCENARIOS } from './workstream-eval/coverage-scenarios.mjs';
import { coverageOf, gradeThread, infrastructureFailure } from './workstream-eval/grading.mjs';
import { HARD_SCENARIOS } from './workstream-eval/hard-scenarios.mjs';
import { renderHtml } from './workstream-eval/html.mjs';
import { MIGRATION_SCENARIOS } from './workstream-eval/migration-scenarios.mjs';
import { loadPlaybooks } from './workstream-eval/playbooks.mjs';
import { formatReport, graded, passedCount } from './workstream-eval/report.mjs';
import { resultEntry, resultKey, RESULTS_SCHEMA, resumeResults, sourceVersion, threadFile, writeResults } from './workstream-eval/results.mjs';
import { openSandbox } from './workstream-eval/sandbox.mjs';
import { SCENARIOS } from './workstream-eval/scenarios.mjs';
import { TELLING_SCENARIOS } from './workstream-eval/telling-scenarios.mjs';
import { VULNERABILITY_SCENARIOS } from './workstream-eval/vulnerability-scenarios.mjs';
import { runThread } from './workstream-eval/thread.mjs';
import { improveCommand } from './workstream-eval/optimizer/command.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : fallback;
};
const repeated = (name) => args.flatMap((arg, index) => (arg === `--${name}` && args[index + 1] ? [args[index + 1]] : []));
const flag = (name) => args.includes(`--${name}`);

const SUITES = { core: SCENARIOS, coverage: COVERAGE_SCENARIOS, hard: HARD_SCENARIOS, telling: TELLING_SCENARIOS, migration: MIGRATION_SCENARIOS, vulnerability: VULNERABILITY_SCENARIOS, all: [...SCENARIOS, ...COVERAGE_SCENARIOS, ...HARD_SCENARIOS, ...TELLING_SCENARIOS, ...MIGRATION_SCENARIOS, ...VULNERABILITY_SCENARIOS] };
const suite = option('suite', 'core');
if (!Object.hasOwn(SUITES, suite)) throw new Error(`--suite must be one of ${Object.keys(SUITES).join(', ')}`);

if (flag('list')) {
  for (const scenario of SUITES[suite]) console.log(`${scenario.id}${scenario.heldOut ? ' (held out)' : ''}`);
  process.exit(0);
}

if (flag('improve')) {
  const dir = option('improve', null);
  if (!dir) throw new Error('--improve needs a directory');
  await improveCommand({ dir, scenarios: SUITES.all, option, flag, repeated });
  process.exit();
}

if (flag('regrade')) {
  const file = option('results', null);
  if (!file) throw new Error('--regrade needs --results');
  const record = JSON.parse(await readFile(file, 'utf8'));
  record.results = await Promise.all(record.results.map(async (old) => {
    const thread = JSON.parse(await readFile(threadFile(file, old), 'utf8'));
    const scenario = SUITES.all.find((entry) => entry.id === old.scenario.id);
    if (!scenario) throw new Error(`the scenario ${old.scenario.id} no longer exists`);
    return resultEntry({ ...old, scenario, thread, failures: gradeThread(thread, scenario.checks), infrastructure: infrastructureFailure(thread), coverage: coverageOf(thread, scenario.checks) });
  }));
  // The runs keep the version they were made with, so --resume does not mix them with new ones.
  record.regraded = { at: new Date().toISOString(), evalSha256: (await sourceVersion()).evalSha256 };
  await writeResults(file, record);
  await writeFile(`${file.replace(/\.json$/i, '')}.html`, renderHtml(record));
  for (const playbook of record.playbooks) {
    const own = record.results.filter((result) => result.playbook === playbook.label);
    console.log(`== playbook ${playbook.label}\n${formatReport(own, { agent: record.agent.cli, version: record.agent.version, model: record.agent.model, runs: Math.max(...own.map((result) => result.run)) })}\n`);
  }
  if (record.playbooks.length > 1) console.log(`== comparison\n${formatComparison(record.playbooks, record.results)}`);
  process.exit(0);
}

const agent = option('agent', 'claude');
if (!EVAL_AGENTS.includes(agent)) throw new Error(`--agent must be one of ${EVAL_AGENTS.join(', ')}`);
const runs = Math.max(1, Number(option('runs', '2')));
const concurrency = Math.max(1, Number(option('concurrency', '3')));
const model = option('model', null);
const timeoutMs = Number(option('timeout-min', '6')) * 60_000;
const out = option('out', null);
const minPassRate = Number(option('min-pass-rate', '0'));
const only = option('only', '')?.split(',').map((id) => id.trim()).filter(Boolean) ?? [];
const unknown = only.filter((id) => !SUITES.all.some((scenario) => scenario.id === id));
if (unknown.length) throw new Error(`unknown scenario(s): ${unknown.join(', ')} (see --list)`);
const wanted = only.length ? SUITES.all.filter((scenario) => only.includes(scenario.id)) : SUITES[suite];
const chosen = wanted.filter((scenario) => COMPACTING_AGENTS.has(agent) || !scenario.turns.some((turn) => turn.compact));
const left = wanted.filter((scenario) => !chosen.includes(scenario));
if (left.length) console.error(`[eval] not run, they need a CLI that can compact (${[...COMPACTING_AGENTS].join(', ')}): ${left.map((scenario) => scenario.id).join(', ')}`);

async function pool(jobs, size) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await jobs[index]();
    }
  }));
  return results;
}

const playbooks = await loadPlaybooks(flag('playbook') ? repeated('playbook') : ['none']);
const resultsFile = option('results', null);
const resume = flag('resume');
if (flag('results') && !resultsFile) throw new Error('--results needs a file');
if (resume && !resultsFile) throw new Error('--resume needs --results');
if (resultsFile && !resume && existsSync(resultsFile)) throw new Error(`${resultsFile} exists: add --resume to go on with it, or name another file`);

const sandbox = flag('sandbox') ? openSandbox(agent) : null;
if (sandbox) for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => process.exit(130));
const version = agentVersion(agent);
const record = { schema: RESULTS_SCHEMA, createdAt: new Date().toISOString(), agent: { cli: agent, version, model, timeoutMs, sandbox: sandbox !== null }, source: null, playbooks, planned: 0, results: [] };
if (resultsFile) {
  record.source = await sourceVersion();
  if (resume) {
    const earlier = await resumeResults(resultsFile, record);
    record.results = earlier.results;
    record.createdAt = earlier.createdAt ?? record.createdAt;
    // The playbook the earlier part compared against stays the first one.
    record.playbooks = [...earlier.playbooks, ...playbooks.filter((playbook) => !earlier.playbooks.some((other) => other.label === playbook.label))];
  }
}
const done = new Set(record.results.map(resultKey));

/** Playbooks take turns, each first equally often, so a slow hour or a CLI change does not hit only one of them. */
const plan = playbooks.length === 1
  ? chosen.flatMap((scenario) => Array.from({ length: runs }, (_, index) => ({ scenario, run: index + 1, playbook: playbooks[0] })))
  : Array.from({ length: runs }, (_, index) => chosen.flatMap((scenario, at) => playbooks.map((_playbook, turn) => ({
    scenario, run: index + 1, playbook: playbooks[(turn + index + at) % playbooks.length],
  })))).flat();
const todo = plan.filter(({ playbook, scenario, run }) => !done.has(resultKey({ playbook: playbook.label, scenario, run })));
record.planned = record.results.length + todo.length;
console.error(`[eval] ${agent} ${version}: ${chosen.length} scenario(s) x ${runs} run(s)${playbooks.length > 1 ? ` x ${playbooks.length} playbooks` : ''}, concurrency ${concurrency}${done.size ? `, ${plan.length - todo.length} already done` : ''}`);

/** This many runs lost in a row mean a sign-in, quota or setup problem that the next run will meet too. */
const LOST_IN_A_ROW = 4;
let lost = 0;
let saving = Promise.resolve();
const save = () => { saving = saving.then(() => writeResults(resultsFile, record)); return saving; };

const jobs = todo.map(({ scenario, run, playbook }) => async () => {
  if (resultsFile && lost >= LOST_IN_A_ROW) return null;
  const startedAt = new Date().toISOString();
  const thread = await runThread({ agent, scenario, model, timeoutMs, keep: flag('keep'), playbook: playbook.text, sandbox }).catch((error) => ({
    turns: [{ reply: '', calls: [], tools: [], shell: [], error: `harness: ${error instanceof Error ? error.message : String(error)}` }],
    editedCheckout: false, transcript: '',
  }));
  const result = { playbook: playbook.label, scenario, run, thread, failures: gradeThread(thread, scenario.checks), infrastructure: infrastructureFailure(thread) };
  lost = result.infrastructure ? lost + 1 : 0;
  const name = `${playbooks.length > 1 ? `${playbook.label} ` : ''}${scenario.id} #${run}`;
  console.error(`[eval] ${name}: ${result.infrastructure ? `infra (${result.infrastructure})` : result.failures.length ? `FAIL ${result.failures.length}` : 'pass'}${thread.kept ? ` kept ${thread.kept}` : ''}`);
  if (resultsFile) {
    record.results.push(resultEntry({ ...result, startedAt, coverage: coverageOf(thread, scenario.checks) }));
    const { transcript: _transcript, instructions: _instructions, kept: _kept, ...whole } = thread;
    await writeResults(threadFile(resultsFile, result), whole);
    await save();
  }
  return result;
});
const results = (await pool(jobs, concurrency)).filter(Boolean);
if (sandbox && existsSync(sandbox.refused)) console.error(`[eval] the sandbox refused connections to: ${[...new Set(readFileSync(sandbox.refused, 'utf8').trim().split('\n'))].join(', ')}`);
if (results.length < jobs.length) console.error(`[eval] stopped after ${LOST_IN_A_ROW} runs in a row were lost to the infrastructure; fix that and add --resume`);

const all = resultsFile ? record.results : results;
const shown = resultsFile ? record.playbooks : playbooks;
const reports = shown.map((playbook) => {
  const own = all.filter((result) => result.playbook === playbook.label);
  const text = formatReport(own, { agent, version, model, runs });
  return shown.length > 1 ? `== playbook ${playbook.label}\n${text}` : text;
});
const text = [...reports, ...(shown.length > 1 ? [`== comparison\n${formatComparison(shown, all)}`] : [])].join('\n\n');
process.stdout.write(`${text}\n`);
if (resultsFile) {
  // Runs finish in any order; a stable one makes two files comparable.
  const order = new Map(SUITES.all.map((scenario, index) => [scenario.id, index]));
  const label = new Map(record.playbooks.map((playbook, index) => [playbook.label, index]));
  record.results.sort((a, b) => order.get(a.scenario.id) - order.get(b.scenario.id) || a.run - b.run || label.get(a.playbook) - label.get(b.playbook));
  await save();
  const page = resultsFile.replace(/\.json$/i, '') + '.html';
  await writeFile(page, renderHtml(record));
  console.error(`[eval] results ${resultsFile}, report ${page}`);
}
if (out) {
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${text}\n`);
  await mkdir(`${out}.transcripts`, { recursive: true });
  for (const result of results) await writeFile(join(`${out}.transcripts`, `${playbooks.length > 1 ? `${result.playbook}-` : ''}${result.scenario.id}-${result.run}.txt`), result.thread.transcript);
}
const counted = graded(all).length;
if (passedCount(all) / Math.max(counted, 1) < minPassRate) process.exitCode = 1;
if (results.length < jobs.length) process.exitCode = 1;
