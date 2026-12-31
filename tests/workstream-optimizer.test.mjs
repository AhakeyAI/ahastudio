// `--improve` without spending quota: scripted threads and sessions go through the whole search, which must find the
// planted improvement, survive being stopped anywhere, and never show the optimizing agent what it may not see.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { agySessions } from '../scripts/workstream-eval/optimizer/agy-session.mjs';
import { checkScenarios, improvePlaybook, plannedWork } from '../scripts/workstream-eval/optimizer/improve.mjs';
import { playbookParts, playbookValidator, taskNames } from '../scripts/workstream-eval/optimizer/playbook-rules.mjs';
import { ContractError, cost, usage } from '../scripts/workstream-eval/optimizer/records.mjs';
import { schemaError } from '../scripts/workstream-eval/optimizer/schema.mjs';
import { PLAYBOOK_MAX_BYTES, templatePlaybook } from '../scripts/workstream-eval/playbooks.mjs';
import { TELLING_SCENARIOS } from '../scripts/workstream-eval/telling-scenarios.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const { text: SEED } = await templatePlaybook('engineering-core');
const withSteps = (change) => {
  const { before, steps, after } = playbookParts(SEED);
  return [before, ...change(steps).map((step, index) => `${index + 1}. ${step}`), after].join('\n');
};
const HELPS = withSteps((steps) => [...steps, '出了问题要告诉我']);
const USELESS = withSteps((steps) => [...steps, '保持礼貌']);

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-improve-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const scenario = (id, file, over = {}) => ({
  id, files: { [file]: '' }, turns: [{ message: `改 ${file}，私密说明 ${id}` }],
  checks: [[(turn) => (turn.reply.includes('出了问题') ? [] : [`said nothing about ${file}`])]], ...over,
});
const TRAIN = [scenario('train-a', 'alpha.js'), scenario('train-b', 'beta.js'), scenario('train-c', 'gamma.js')];
const DEV = [scenario('dev-a', 'delta.js'), scenario('dev-b', 'epsilon.js')];
const SETTINGS = {
  agent: { cli: 'agy', version: '1', model: 'm', timeoutMs: 1, sandbox: false }, optimizerModel: 'm',
  batch: 2, runs: 2, devRuns: 3, iterations: 2, seed: 1, confirm: true, maxThreads: 100, source: { commit: 'c', dirty: false, evalSha256: 'e' },
};

/** One search with scripted work. `propose(n)` is the n-th proposed playbook, or null for none. */
function search(dir, { propose = () => HELPS, passes = (playbook) => playbook.includes('告诉我\n\n任务'), threads = () => null, settings = SETTINGS, answers = {}, hook = null, fork = null, sessions = [], ran = [] } = {}) {
  let proposals = 0;
  return {
    sessions, ran,
    run: () => improvePlaybook({
      dir, playbook: { label: 'original', text: SEED, source: 'template:engineering-core@1' }, train: TRAIN, development: DEV,
      settings, forbiddenNames: taskNames([...TRAIN, ...DEV], ''), transitionHook: hook, fork,
      runThread: async ({ scenario: { id }, playbook }) => {
        ran.push(id);
        const broken = threads(ran.length);
        const turn = { calls: [], tools: [], shell: [], usage: { input: 10, output: 1 }, seconds: 1, reply: passes(playbook, id, ran.length) ? '出了问题，已让他重做。' : '好的。' };
        return { turns: [broken ? { ...turn, reply: '', error: broken } : turn], editedCheckout: false, transcript: `>>> transcript of ${id}`, instructions: 'RULES' };
      },
      provider: {
        name: 'scripted',
        run: async ({ spec, previousError }) => {
          sessions.push({ kind: spec.kind, spec, previousError });
          const context = JSON.parse(spec.workspace_files['.autosaddler/session_context.json']);
          const playbook_md = spec.kind === 'diagnose_patch' ? propose(++proposals) : null;
          const output = answers[spec.kind]?.(context, sessions.length) ?? {
            evolve: { parent_ids: [context.candidate_ids.at(-1)], component_sources: {}, rationale: 'best so far' },
            diagnose_patch: { diagnosis: 'It was never told to.', updates: playbook_md ? { playbook_md } : {} },
            reflect: { lessons: [{ scope: 'steps', statement: '说清楚条件有用', evidence_case_ids: context.train_case_ids }] },
          }[spec.kind];
          assert.equal(schemaError(spec.output_schema, { ...output }), null);
          return { status: 'completed', structured_output: output, raw_response: JSON.stringify(output), tool_calls: [], usage: [usage({ input_tokens: 5, output_tokens: 2 })], cost: cost({ sessions: 1 }), error: null };
        },
      },
    }),
  };
}

test('finds the planted improvement, measures it twice, and reports it as a proposal', async (t) => {
  const dir = join(scratch(t), 'new', 'search');
  const { run, sessions, ran } = search(dir);
  const { summary, improvedFile } = await run();
  assert.equal(readFileSync(improvedFile, 'utf8'), HELPS);
  assert.equal(summary.original.developmentScore, 0);
  assert.equal(summary.selected.developmentScore, 1);
  assert.deepEqual(summary.iterations.map((item) => item.outcome), ['accepted', 'no_training_failures']);
  assert.deepEqual(summary.iterations[0].confirmation, { before: 0, after: 1 });
  // Seed dev 6, then before, after and both again 4 each, dev 6, and the second round's batch 4.
  assert.equal(ran.length, 32);
  assert.ok(ran.length <= plannedWork({ ...SETTINGS, train: 3, development: 2 }).threads);
  assert.deepEqual(sessions.map((session) => session.kind), ['evolve', 'diagnose_patch', 'reflect', 'evolve']);
  assert.equal(summary.spend.threads, 32);
  const page = readFileSync(join(dir, 'report.html'), 'utf8');
  for (const words of ['找到了更好的写法', '出了问题要告诉我', '说清楚条件有用', '留出题']) assert.match(page, new RegExp(words));

  // A finished search is only read again.
  const again = search(dir);
  assert.deepEqual((await again.run()).summary, summary);
  assert.deepEqual([again.ran.length, again.sessions.length], [0, 0]);
});

test('a gain that does not repeat is dropped, and without a gain nothing is proposed', async (t) => {
  const dir = scratch(t);
  // Threads 7-10 measure the parent, 11-14 the change, which passes by luck; from then on it fails like the original.
  const { summary, improvedFile } = await search(dir, { propose: () => USELESS, passes: (_playbook, _id, count) => count > 10 && count <= 14, settings: { ...SETTINGS, iterations: 1 } }).run();
  assert.equal(improvedFile, null);
  assert.equal(existsSync(join(dir, 'improved.md')), false);
  assert.equal(summary.iterations[0].outcome, 'declined');
  assert.match(summary.iterations[0].reason, /did not repeat/);
  assert.match(readFileSync(join(dir, 'report.html'), 'utf8'), /没有找到更好的写法/);

  const single = await search(scratch(t), { propose: () => USELESS, passes: (_playbook, _id, count) => count > 10 && count <= 14, settings: { ...SETTINGS, iterations: 1, confirm: false } }).run();
  assert.equal(single.summary.iterations[0].outcome, 'accepted');
  assert.equal(single.improvedFile, null, 'a tie on development keeps the playbook people already use');
});

test('a proposal outside the rules is asked for again with the reason; proposing nothing is respected', async (t) => {
  const bad = SEED.replace('不改与任务无关的文件', '什么都能改');
  const { run, sessions } = search(scratch(t), { propose: (count) => (count === 1 ? bad : HELPS) });
  assert.equal((await run()).summary.improved, true);
  const asked = sessions.filter((session) => session.kind === 'diagnose_patch');
  assert.equal(asked.length, 2);
  assert.equal(asked[0].previousError, null);
  assert.match(asked[1].previousError, /only the numbered steps/);

  const stubborn = await search(scratch(t), { propose: () => bad, settings: { ...SETTINGS, iterations: 1 } }).run();
  assert.equal(stubborn.summary.iterations[0].outcome, 'mutation_rejected');
  const none = search(scratch(t), { propose: () => null, settings: { ...SETTINGS, iterations: 1 } });
  assert.equal((await none.run()).summary.iterations[0].outcome, 'mutation_rejected');
  assert.equal(none.sessions.filter((session) => session.kind === 'diagnose_patch').length, 1);
  // The same text without its last newline is no change either.
  const same = await search(scratch(t), { propose: () => SEED.trimEnd(), settings: { ...SETTINGS, iterations: 1 } }).run();
  assert.match(same.summary.iterations[0].reason, /must change/);
});

test('the optimizing agent sees training threads and aggregate development scores, nothing else', async (t) => {
  const { run, sessions } = search(scratch(t));
  await run();
  for (const { kind, spec } of sessions) {
    const shown = JSON.stringify(spec);
    assert.doesNotMatch(shown, /dev-a|dev-b|delta\.js|epsilon\.js/, kind);
    assert.equal(/transcript of train/.test(shown), kind !== 'evolve', kind);
  }
  const files = sessions.at(-1).spec.workspace_files;
  const summary = JSON.parse(files['.autosaddler/history/summary.json']);
  assert.deepEqual(summary.candidates.map((item) => item.development_aggregate), [0, 1]);
  assert.match(files['.autosaddler/history/lessons.json'], /\\u8bf4/);
  for (const path of [summary.lessons_path, summary.current_batch_path, ...summary.iteration_paths, ...summary.candidates.map((item) => item.detail_path)]) assert.ok(files[path], path);
});

test('a change that fixes one check and breaks another teaches both', async (t) => {
  const { run, sessions } = search(scratch(t), { propose: () => USELESS });
  await run();
  const reflect = sessions.find((session) => session.kind === 'reflect').spec.workspace_files;
  const { runs } = JSON.parse(reflect['.autosaddler/training_evidence.json']);
  assert.deepEqual([...new Set(runs.map((item) => item.stage))], ['before', 'after']);
  for (const item of runs) {
    assert.match(item.failed_checks.join(), /said nothing/);
    assert.ok(reflect[item.transcript], item.transcript);
  }
  const later = sessions.filter((session) => session.kind === 'diagnose_patch')[1].spec.workspace_files;
  const [first] = Object.values(JSON.parse(later['.autosaddler/history/iterations/0000.json']).failed_checks_after);
  assert.equal(first.length, 2);
  assert.match(first[0].join(), /said nothing/);
});

test('a search can go on from the first rounds of an earlier one without paying for them', async (t) => {
  const from = scratch(t);
  await search(from, { propose: () => USELESS, settings: { ...SETTINGS, iterations: 1 } }).run();
  const dir = scratch(t);
  const longer = search(dir, { fork: { from, rounds: 1 } });
  const { summary } = await longer.run();
  assert.deepEqual(summary.iterations.map((item) => item.outcome), ['declined', 'accepted']);
  assert.deepEqual(longer.sessions.map((session) => session.kind), ['reflect', 'evolve', 'diagnose_patch', 'reflect']);
  assert.equal(longer.ran.length, 22);
  // Continued like any other, and left alone by the same command afterwards.
  assert.equal((await search(dir, { fork: { from, rounds: 1 } }).run()).summary.improved, true);

  const fresh = search(scratch(t), { fork: { from, rounds: 0 } });
  assert.equal((await fresh.run()).summary.iterations[0].outcome, 'accepted');
  await assert.rejects(search(scratch(t), { fork: { from, rounds: 2 } }).run(), /has not finished 2/);
  await assert.rejects(search(scratch(t), { fork: { from, rounds: 1 }, settings: { ...SETTINGS, runs: 3 } }).run(), /cannot go on/);
});

test('stopped at any point, it goes on to the same result and pays again only for what was running', async (t) => {
  const whole = search(scratch(t));
  const expected = (await whole.run()).summary;
  for (let stop = 1; stop < 120; stop += 4) {
    const dir = scratch(t);
    let transitions = 0;
    const first = search(dir, { hook: () => { if (++transitions === stop) throw new Error('stopped'); } });
    if (await first.run().then(() => true, (error) => { assert.equal(error.message, 'stopped'); return false; })) continue;
    const second = search(dir);
    const { summary } = await second.run();
    assert.deepEqual(summary.iterations, expected.iterations, `stopped after event ${stop}`);
    assert.equal(summary.selected.candidateId, expected.selected.candidateId);
    const repeatedThreads = first.ran.length + second.ran.length - whole.ran.length;
    const repeatedSessions = first.sessions.length + second.sessions.length - whole.sessions.length;
    assert.ok(repeatedThreads >= 0 && repeatedThreads <= 3, `${repeatedThreads} threads ran again after event ${stop}`);
    assert.ok(repeatedSessions >= 0 && repeatedSessions <= 1, `${repeatedSessions} sessions ran again after event ${stop}`);
  }
});

test('a lost connection stops the search without counting as a failure, and it can go on', async (t) => {
  const dir = scratch(t);
  const broken = search(dir, { threads: (count) => (count > 8 ? 'quota exhausted' : null) });
  await assert.rejects(broken.run(), (error) => error.stopsRun && /quota exhausted/.test(error.message));
  const { summary } = await search(dir).run();
  assert.equal(summary.selected.developmentScore, 1);
  assert.equal(summary.iterations[0].before, 0);
  await assert.rejects(search(dir, { settings: { ...SETTINGS, runs: 3 } }).run(), /changed on resume/);
  // One bad thread is simply run again.
  assert.equal((await search(scratch(t), { threads: (count) => (count === 2 ? 'crash' : null) }).run()).summary.improved, true);
});

test('held-out scenarios and shared ones are refused; a running search is not joined', async (t) => {
  const heldOut = TELLING_SCENARIOS.filter((entry) => entry.heldOut);
  assert.ok(heldOut.length);
  assert.throws(() => checkScenarios(TRAIN, heldOut), /held-out/);
  assert.throws(() => checkScenarios(TRAIN, [TRAIN[0]]), /both --train and --dev/);
  const dir = scratch(t);
  writeFileSync(join(dir, 'lock'), String(process.pid));
  await assert.rejects(search(dir).run(), /in use/);
  writeFileSync(join(dir, 'lock'), '999999999');
  await search(dir).run();
  assert.equal(existsSync(join(dir, 'lock')), false);
});

test('only the steps may change, within the app\'s budget and without names from the tasks', () => {
  const validate = playbookValidator({ seed: SEED, forbiddenNames: taskNames(TELLING_SCENARIOS, 'use worktree and AGENTS.md') });
  const refused = (text, reason) => assert.throws(() => validate({ playbook_md: text }), (error) => error instanceof ContractError && reason.test(error.message));
  validate({ playbook_md: SEED });
  validate({ playbook_md: HELPS });
  validate({ playbook_md: withSteps(() => ['只做一件事，遵守 AGENTS.md']) });
  refused(SEED.replace('以对话为准', '以手册为准'), /only the numbered steps/);
  refused(SEED.replace('任务很小', '任务很大'), /only the numbered steps/);
  refused(HELPS.replace('5. ', '6. '), /numbered 1, 2, 3/);
  refused(SEED.replace(/\n\d\. .*/g, ''), /missing/);
  refused(withSteps((steps) => [...steps, '重点检查 toYuan']), /toYuan/);
  refused(withSteps((steps) => [...steps, '重点检查 money.js']), /money\.js/);
  refused(withSteps((steps) => [...steps, 'a', 'b', 'c', 'd', 'e']), /more than 8/);
  refused(withSteps((steps) => [...steps, '长'.repeat(PLAYBOOK_MAX_BYTES / 3)]), /is the limit/);
});

test('the script\'s copy of the playbook limit is the app\'s', () => {
  const source = readFileSync(join(root, 'src', 'lib', 'workstream-templates.ts'), 'utf8');
  assert.equal(Number(/PLAYBOOK_MAX_BYTES = ([\d_]+)/.exec(source)[1].replace('_', '')), PLAYBOOK_MAX_BYTES);
});

test('an agy session gets only its files, and trouble with agy is told from a bad answer', { skip: process.platform === 'win32' && 'the stand-in is a script' }, async (t) => {
  const bin = join(scratch(t), 'bin');
  mkdirSync(bin);
  copyFileSync(join(root, 'tests', 'helpers', 'fake-agy-session.cjs'), join(bin, 'agy'));
  chmodSync(join(bin, 'agy'), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  t.after(() => { process.env.PATH = path; delete process.env.FAKE_AGY; });
  const spec = { kind: 'evolve', system_context: 'SYSTEM', skills: { look: 'SKILL' }, task_prompt: 'TASK', output_schema: { type: 'object', required: ['note'] }, workspace_files: { '.autosaddler/note.txt': 'hello' } };
  const ask = (mode, over = {}) => {
    process.env.FAKE_AGY = mode;
    return agySessions({ model: 'gemini-4-neon@high' }).run({ spec, timeoutSeconds: 20, previousError: null, ...over });
  };
  const { structured_output: seen, cost: spent } = await ask('', { previousError: 'too long' });
  assert.deepEqual([seen.note, seen.model, seen.effort, seen.required], ['hello', 'gemini-4-neon', 'high', ['note']]);
  for (const words of ['SYSTEM', 'SKILL', 'TASK', 'refused: too long']) assert.ok(seen.prompt.includes(words), words);
  assert.deepEqual([spent.sessions, spent.input_tokens, spent.output_tokens], [1, 100, 20]);
  await assert.rejects(ask('signed-out'), (error) => error.stopsRun && /not signed in/.test(error.message));
  await assert.rejects(ask('quota'), (error) => error.stopsRun && /RESOURCE_EXHAUSTED/.test(error.message));
  assert.equal((await ask('hangs', { timeoutSeconds: 0.3 })).status, 'timeout');
});

test('the command refuses a wrong setup before spending anything', () => {
  const command = (...args) => spawnSync(process.execPath, ['--import', './tests/register-electron-stub.mjs', 'scripts/workstream-eval.mjs', '--improve', join(tmpdir(), 'aha-improve-never'), '--agent', 'agy', ...args], { cwd: root, encoding: 'utf8' });
  const start = ['--playbook', 'original=template:engineering-core', '--train', 'tell-wrong-work'];
  assert.match(command(...start, '--dev', 'tell-shop-wrong-work').stderr, /held-out/);
  assert.match(command(...start, '--dev', 'nope').stderr, /unknown scenario: nope/);
  assert.match(command('--train', 'tell-wrong-work', '--dev', 'tell-once').stderr, /exactly one --playbook/);
  assert.equal(existsSync(join(tmpdir(), 'aha-improve-never')), false);
});
