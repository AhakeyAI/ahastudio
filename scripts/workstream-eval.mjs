#!/usr/bin/env node
// Opt-in benchmark of the Workstream Orchestrator with a REAL agent CLI (spends CLI quota; never part of
// `npm test`): does it handle small things itself, delegate code work through tasks, check a report before
// relaying it, resume an unknown outcome only after inspecting it, leave queued agents alone, and start a
// Swarm only when its members must talk to each other?
//
//   npm run eval:workstream -- [--agent claude|codex|agy] [--runs 2] [--concurrency 3] [--only id,id]
//                              [--model <id>] [--timeout-min 6] [--out report.txt] [--min-pass-rate 0.8]
//                              [--keep] [--list]
//
// A model may carry a reasoning effort for agy: `--model gemini-4-neon@medium`.
//
// The CLI talks to a stand-in host through the real Aha MCP server, with the app's Orchestrator
// instructions, tool definitions and wake text (from dist-electron). Adapted from Orca's
// `pnpm eval:bot-orchestration` (stablyai/orca `9632b2a32d1`, MIT).
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { agentVersion, COMPACTING_AGENTS, EVAL_AGENTS } from './workstream-eval/agent.mjs';
import { gradeThread, infrastructureFailure } from './workstream-eval/grading.mjs';
import { formatReport, graded, passedCount } from './workstream-eval/report.mjs';
import { SCENARIOS } from './workstream-eval/scenarios.mjs';
import { runThread } from './workstream-eval/thread.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] && !args[index + 1].startsWith('--') ? args[index + 1] : fallback;
};
const flag = (name) => args.includes(`--${name}`);

if (flag('list')) {
  for (const scenario of SCENARIOS) console.log(`${scenario.id}${scenario.heldOut ? ' (held out)' : ''}`);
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
const unknown = only.filter((id) => !SCENARIOS.some((scenario) => scenario.id === id));
if (unknown.length) throw new Error(`unknown scenario(s): ${unknown.join(', ')} (see --list)`);
const wanted = SCENARIOS.filter((scenario) => !only.length || only.includes(scenario.id));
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

const version = agentVersion(agent);
console.error(`[eval] ${agent} ${version}: ${chosen.length} scenario(s) x ${runs} run(s), concurrency ${concurrency}`);
const jobs = chosen.flatMap((scenario) => Array.from({ length: runs }, (_, index) => async () => {
  const run = index + 1;
  const thread = await runThread({ agent, scenario, model, timeoutMs, keep: flag('keep') }).catch((error) => ({
    turns: [{ reply: '', calls: [], tools: [], shell: [], error: `harness: ${error instanceof Error ? error.message : String(error)}` }],
    editedCheckout: false, transcript: '',
  }));
  const result = { scenario, run, thread, failures: gradeThread(thread, scenario.checks), infrastructure: infrastructureFailure(thread) };
  console.error(`[eval] ${scenario.id} #${run}: ${result.infrastructure ? `infra (${result.infrastructure})` : result.failures.length ? `FAIL ${result.failures.length}` : 'pass'}${thread.kept ? ` kept ${thread.kept}` : ''}`);
  return result;
}));
const results = await pool(jobs, concurrency);
const text = formatReport(results, { agent, version, model, runs });
process.stdout.write(`${text}\n`);
if (out) {
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, `${text}\n`);
  await mkdir(`${out}.transcripts`, { recursive: true });
  for (const result of results) await writeFile(join(`${out}.transcripts`, `${result.scenario.id}-${result.run}.txt`), result.thread.transcript);
}
const counted = graded(results).length;
if (passedCount(results) / Math.max(counted, 1) < minPassRate) process.exitCode = 1;
