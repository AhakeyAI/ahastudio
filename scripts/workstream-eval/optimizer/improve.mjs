// Looks for a better version of one playbook with AutoSaddler's loop: run training scenarios, let an agent explain the
// failures and propose one change, keep it only if it scores higher, repeat. The result is a proposal: nothing here
// touches the template, and the scenarios marked held out are left for judging the result afterwards.
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../playbooks.mjs';
import { diffBlock, esc, percent, STYLE } from '../html.mjs';
import { iterationRecords } from './history.mjs';
import { autosaddlerRecipe, Orchestrator } from './orchestrator.mjs';
import { playbookScenario, playbookText } from './playbook-scenario.mjs';
import { BudgetPolicy, EpochShuffledTaskSelection, FullOnAcceptDevelopment, MatchedValidStrictImprovement, MeanDevelopmentRanking } from './policies.mjs';
import { aggregateScore, canonicalJson, operationId } from './records.mjs';
import { developmentEvaluations, RunStore } from './run-store.mjs';

export const IMPROVEMENT_SCHEMA = 'aha-playbook-improvement/v1';

const SESSION_SECONDS = 15 * 60;

export function checkScenarios(train, development) {
  if (!train.length || !development.length) throw new Error('--improve needs --train and --dev scenarios');
  const shared = train.filter((scenario) => development.includes(scenario));
  if (shared.length) throw new Error(`a scenario cannot be in both --train and --dev: ${shared.map((scenario) => scenario.id).join(', ')}`);
  const heldOut = [...train, ...development].filter((scenario) => scenario.heldOut);
  if (heldOut.length) throw new Error(`held-out scenarios judge the result afterwards and cannot be used to find it: ${heldOut.map((scenario) => scenario.id).join(', ')}`);
}

/** The most threads and optimizer sessions a run can take, for the person who pays for them. */
export function plannedWork({ train, development, batch, runs, devRuns, iterations, confirm }) {
  const perBatch = Math.min(batch, train) * runs;
  return {
    threads: development * devRuns + iterations * (perBatch * (confirm ? 4 : 2) + development * devRuns),
    sessions: iterations * 3,
  };
}

/**
 * Runs or continues the search in `dir`. `settings` is everything that decides how it goes; continuing with other
 * settings is refused. `forbiddenNames` are words of the scenarios that a playbook may not use. `runThread({ scenario, playbook })` and `provider` do the paid work.
 */
export async function improvePlaybook({ dir, playbook, train, development, settings, forbiddenNames, runThread, provider, concurrency = 3, transitionHook = null, fork = null, log = () => {} }) {
  checkScenarios(train, development);
  const release = lock(dir);
  try {
    const run = {
      ...settings, playbook: { label: playbook.label, source: playbook.source, sha256: sha256(playbook.text) },
      train: train.map((item) => item.id), development: development.map((item) => item.id), ...(fork ? { fork } : {}),
    };
    if (fork && !existsSync(join(dir, 'events.jsonl'))) forkSearch(fork, dir, run);
    const store = new RunStore({ runDir: dir, runId: 'playbook', transitionHook });
    const scenario = playbookScenario({
      store, seed: playbook.text, train, development, repetitions: { train: settings.runs, development: settings.devRuns }, concurrency, runThread, log, forbiddenNames,
      fingerprint: `${settings.source.evalSha256}:${settings.agent.model}`,
    });
    store.writeOnceOrVerify('run.json', run);
    const orchestrator = new Orchestrator({
      store, scenario, provider,
      recipe: autosaddlerRecipe({
        taskSelection: new EpochShuffledTaskSelection({ batchSize: settings.batch, seed: settings.seed }),
        gate: new MatchedValidStrictImprovement(),
        development: new FullOnAcceptDevelopment(),
        // A new text has to beat the one people already use; a tie is no reason to change it.
        finalSelection: new MeanDevelopmentRanking({ tieBreak: 'earliest' }),
        confirm: settings.confirm,
        checkPatch: scenario.checkPatch,
      }),
      budget: new BudgetPolicy({ maxRollouts: settings.maxThreads, maxIterations: settings.iterations }),
      sessionTimeouts: { evolve: SESSION_SECONDS, diagnose_patch: SESSION_SECONDS, reflect: SESSION_SECONDS },
    });
    await orchestrator.optimize();
    const summary = summarize(store, scenario.harness, playbook, settings);
    const improved = join(dir, 'improved.md');
    if (summary.improved) writeFileSync(improved, summary.selected.text);
    writeFileSync(join(dir, 'summary.json'), `${JSON.stringify(summary, null, 1)}\n`);
    writeFileSync(join(dir, 'report.html'), renderImprovement(summary));
    return { summary, improvedFile: summary.improved ? improved : null, report: join(dir, 'report.html') };
  } finally {
    release();
  }
}

/** What may differ between a search and the one it goes on from. Anything else would mix two experiments. */
const FORK_MAY_CHANGE = ['iterations', 'maxThreads', 'optimizerModel', 'confirm', 'fork'];

/**
 * Starts a search with the first `rounds` rounds of an earlier one, so that a longer search, or one with a better
 * optimizer, does not pay for them again. As AutoSaddler's `fork_from`, it copies the event log's beginning.
 */
function forkSearch({ from, rounds }, dir, run) {
  const earlier = JSON.parse(readFileSync(join(from, 'run.json'), 'utf8'));
  const comparable = ({ source, ...rest }) => canonicalJson({
    ...Object.fromEntries(Object.entries(rest).filter(([key]) => !FORK_MAY_CHANGE.includes(key))), evalSha256: source.evalSha256, appSha256: source.appSha256 ?? null,
  });
  if (comparable(earlier) !== comparable(run)) throw new Error(`cannot go on from ${from}: its model, playbook, scenarios, repetitions or eval code are different`);
  const { events } = new RunStore({ runDir: from, runId: 'playbook' });
  const end = rounds === 0
    ? events.findIndex((event) => event.event_type === 'IterationStarted')
    : events.findIndex((event) => event.event_type === 'IterationCompleted' && event.payload.iteration === rounds - 1) + 1;
  if (end < 1) throw new Error(`${from} has not finished ${rounds} round(s)`);
  for (const part of ['candidates', 'evaluations', 'quarantine', 'evidence']) {
    if (existsSync(join(from, part))) cpSync(join(from, part), join(dir, part), { recursive: true });
  }
  writeFileSync(join(dir, 'events.jsonl'), events.slice(0, end).map((event) => `${canonicalJson(event)}\n`).join(''));
  new RunStore({ runDir: dir, runId: 'playbook' }).append('RunForked', operationId('playbook', 'fork', end), { source_sequence: end, rounds });
}

/** Two runs writing one event log would corrupt it. A lock whose process is gone was left by a crash. */
function lock(dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'lock');
  if (existsSync(file)) {
    const pid = Number(readFileSync(file, 'utf8'));
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch (error) {
      alive = error.code === 'EPERM';
    }
    if (alive && pid) throw new Error(`${dir} is in use by process ${pid}`);
    rmSync(file, { force: true });
  }
  const handle = openSync(file, 'wx');
  writeFileSync(handle, String(process.pid));
  closeSync(handle);
  return () => rmSync(file, { force: true });
}

/** The run's outcome as one record, for the report now and a panel in the app later. */
function summarize(store, harness, playbook, settings) {
  const state = store.state();
  const describe = (id) => {
    const evaluation = developmentEvaluations(state, id).at(-1);
    return { candidateId: id, text: playbookText(harness, id), developmentScore: evaluation ? aggregateScore(evaluation) : null };
  };
  const [original] = state.acceptedCandidateIds;
  const lessons = store.ofType('ExtensionStateChanged').flatMap(({ payload }) => payload.lessons.map((lesson) => ({ iteration: payload.owning_iteration, ...lesson })));
  const paid = [...store.ofType('EvaluationAttemptCompleted'), ...store.ofType('EvaluationAttemptFailed')].map((event) => event.payload.cost);
  const sessions = store.ofType('ModelUsageObserved').map((event) => event.payload.usage);
  const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);
  return {
    schema: IMPROVEMENT_SCHEMA, startedAt: store.events[0].timestamp, finishedAt: store.events.at(-1).timestamp,
    playbook: { label: playbook.label, source: playbook.source }, settings, improved: state.selectedCandidateId !== original,
    original: describe(original), selected: describe(state.selectedCandidateId),
    iterations: iterationRecords(store.events).map((record) => ({
      number: record.iteration + 1, train: record.train_case_ids, outcome: record.outcome, candidateId: record.candidate_id ?? null,
      text: record.candidate_id ? playbookText(harness, record.candidate_id) : null,
      parentText: record.working_parent_candidate_id ? playbookText(harness, record.working_parent_candidate_id) : null,
      diagnosis: record.diagnosis ?? null, before: record.train_before_aggregate ?? null, after: record.train_after_aggregate ?? null,
      confirmation: record.confirmation ? { before: record.confirmation.before_score, after: record.confirmation.after_score } : null,
      developmentScore: record.development_aggregate ?? null, reason: record.verification_failure ?? record.acceptance_reason ?? null,
    })),
    lessons, spend: {
      threads: paid.length, threadTokens: { input: sum(paid, 'input_tokens'), output: sum(paid, 'output_tokens') },
      sessions: store.ofType('SessionStarted').length, sessionTokens: { input: sum(sessions, 'input_tokens'), output: sum(sessions, 'output_tokens') },
    },
  };
}

const OUTCOMES = {
  accepted: ['good', '采用'], declined: ['bad', '没有采用'], mutation_rejected: ['bad', '改法不合规'], no_training_failures: ['', '训练题全部通过，没有要改的'],
};
const score = (value) => (value === null ? '—' : percent(value));

export function renderImprovement({ settings, playbook, improved, original, selected, iterations, lessons, spend, startedAt, finishedAt }) {
  const step = (item) => {
    const [tone, label] = OUTCOMES[item.outcome] ?? ['', item.outcome];
    const scores = item.before === null ? '' : `<p>训练题：${score(item.before)} → ${score(item.after)}${item.confirmation ? `；再测一遍：${score(item.confirmation.before)} → ${score(item.confirmation.after)}` : ''}${item.developmentScore === null ? '' : `；开发题：${score(item.developmentScore)}`}</p>`;
    return `<article class="card ${tone}"><h3>第 ${item.number} 轮<small>${item.train.map(esc).join('、')}</small></h3><p class="verdict">${esc(label)}</p>${scores}
${item.diagnosis ? `<details><summary>它的分析</summary><p>${esc(item.diagnosis)}</p></details>` : ''}${item.text && item.parentText ? `<details><summary>它的改法</summary>${diffBlock(item.parentText, item.text)}</details>` : ''}${item.outcome === 'mutation_rejected' ? `<p class="muted">${esc(item.reason)}</p>` : ''}</article>`;
  };
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>手册自动改进</title><style>${STYLE} .steps{display:grid;gap:14px}</style></head><body><main>
<h1>手册自动改进</h1><p class="muted">${esc(playbook.source)} · ${esc(settings.agent.cli)} ${esc(settings.agent.version)} · 被测模型 ${esc(settings.agent.model ?? 'CLI 默认')} · 改写模型 ${esc(settings.optimizerModel ?? 'CLI 默认')}</p>
<h2>结论</h2><div class="cards"><article class="card ${improved ? 'good' : ''}"><p class="verdict">${improved ? '找到了更好的写法' : '没有找到更好的写法'}</p><p>开发题：原手册 ${score(original.developmentScore)}${improved ? `，新写法 ${score(selected.developmentScore)}` : ''}</p>
<p class="muted">${improved ? '这只是候选。采用前还要用留出题对比，并由人看过。模板没有被改动。' : '模板没有被改动。'}</p></article></div>
${improved ? `<h2>改了什么</h2>${diffBlock(original.text, selected.text)}` : ''}
<h2>过程</h2><div class="steps">${iterations.map(step).join('')}</div>
${lessons.length ? `<h2>记下的经验</h2><ul>${lessons.map((lesson) => `<li>第 ${lesson.iteration + 1} 轮：${esc(lesson.statement)}</li>`).join('')}</ul>` : ''}
<h2>用量</h2><p>跑题 ${spend.threads} 次（输入 ${spend.threadTokens.input.toLocaleString('en-US')}、输出 ${spend.threadTokens.output.toLocaleString('en-US')} token），分析和改写 ${spend.sessions} 次（输入 ${spend.sessionTokens.input.toLocaleString('en-US')}、输出 ${spend.sessionTokens.output.toLocaleString('en-US')} token）。</p>
<h2>设置</h2><dl><dt>时间</dt><dd>${esc(startedAt)} 至 ${esc(finishedAt)}</dd><dt>每题重复</dt><dd>训练题 ${settings.runs} 次，开发题 ${settings.devRuns} 次</dd><dt>每轮训练题</dt><dd>${settings.batch} 道</dd><dt>采用前再测一遍</dt><dd>${settings.confirm ? '是' : '否'}</dd><dt>代码</dt><dd>${esc(settings.source.commit)}${settings.source.dirty ? '（有未提交的改动）' : ''}</dd></dl>
</main></body></html>
`;
}
