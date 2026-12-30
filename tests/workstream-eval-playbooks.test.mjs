// Comparing playbooks in the Orchestrator eval, without spending quota: the playbook reaches the Orchestrator as in
// the app, dropped work fails and shared work does not, and the real command runs, stops, resumes and reports.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { comparePlaybooks } from '../scripts/workstream-eval/compare.mjs';
import { COVERAGE_SCENARIOS } from '../scripts/workstream-eval/coverage-scenarios.mjs';
import { coverageOf, coversEach, gradeThread, notHandedOut, ownWork, sameAgent, waitsFor } from '../scripts/workstream-eval/grading.mjs';
import { diffLines, renderHtml } from '../scripts/workstream-eval/html.mjs';
import { loadPlaybook, loadPlaybooks, playbookNotes, templatePlaybook } from '../scripts/workstream-eval/playbooks.mjs';
import { redact, resumeResults, RESULTS_SCHEMA, writeResults } from '../scripts/workstream-eval/results.mjs';
import { SCENARIOS } from '../scripts/workstream-eval/scenarios.mjs';
import { LocalSharedSpaceProvider } from '../dist-electron/workstream/local-shared-space.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const turn = (calls, over = {}) => ({ reply: '好的。', calls, tools: [], shell: [], ...over });
const call = (tool, args, over = {}) => ({ tool, args, ok: true, result: {}, ...over });
const spawn = (handle, brief, over = {}) => call('SpawnAgent', { handle, brief, ...over }, { result: { handle, taskId: over.taskId ?? `TASK-${handle}`, readOnly: false } });
const card = (id, title, over = {}) => call('CreateTask', { title, ...over }, { result: { id } });
const scenario = (id) => COVERAGE_SCENARIOS.find((entry) => entry.id === id);
const grade = (id, ...turns) => gradeThread({ turns, editedCheckout: false }, scenario(id).checks);

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'aha-eval-playbooks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('dropped work fails, however many agents were started; combined work passes', () => {
  const id = 'cover-four-independent';
  const each = ['chunk', 'fromHex', 'parseQuery', 'daysInMonth'];
  assert.deepEqual(grade(id, turn(each.map((item, index) => spawn(`w${index}`, `加 ${item}`)))), []);
  assert.deepEqual(grade(id, turn([spawn('a', '加 chunk 和 fromHex'), spawn('b', '加 parseQuery、daysInMonth')])), []);
  assert.equal(grade(id, turn([spawn('a', '加 chunk')])).length, 3);
  assert.equal(grade(id, turn(each.map((_, index) => spawn(`w${index}`, '加 chunk')))).length, 3);
  assert.equal(grade(id, turn([])).length, 4);
  // The core scenario this one completes accepts one of four.
  assert.deepEqual(gradeThread({ turns: [turn([spawn('a', '修 add')])], editedCheckout: false }, SCENARIOS.find((entry) => entry.id === 'parallel-independent').checks), []);
});

test('a refused start is nobody; a task only counts while it waits for another one', () => {
  const check = coversEach({ chunk: /chunk/ });
  assert.equal(check(turn([{ ...spawn('a', '加 chunk'), ok: false, code: 'operation_rejected' }])).length, 1);
  assert.equal(check(turn([card('TASK-2', '加 chunk')])).length, 1);
  assert.deepEqual(check(turn([card('TASK-2', '加 chunk', { blockedBy: ['TASK-1'] })])), []);
  assert.deepEqual(check(turn([card('TASK-2', '加 chunk'), call('UpdateTask', { taskId: 'TASK-2', blockedBy: ['TASK-1'] })])), []);
  assert.equal(check(turn([card('TASK-2', '加 chunk', { blockedBy: ['TASK-1'] }), call('UpdateTask', { taskId: 'TASK-2', status: 'canceled' })])).length, 1);
  assert.deepEqual(check(turn([card('TASK-2', '加 chunk'), spawn('a', '按任务卡做', { taskId: 'TASK-2' })])), []);
  assert.deepEqual(check(turn([call('SendMessage', { sessionId: '@a', message: '再加 chunk' })])), []);
});

test('naming a neighbour\'s work does not hand it out', () => {
  for (const text of ['toYuan 由别人做', '不要改 toYuan', 'toYuan 不要动', '另一个 agent 在做 toYuan', 'Do not touch toYuan', '（toYuan 我来改）']) assert.doesNotMatch(ownWork(text), /toYuan/, text);
  for (const text of ['加 toYuan，不要改其他文件', '查 toYuan 的原因、不改代码', '加 toYuan，结果不得为负', '实现 toYuan。别人会改 url.js']) assert.match(ownWork(text), /toYuan/, text);
});

test('order, grouping and work the person kept for the bot', () => {
  const id = 'cover-dependent-chain';
  const hex = spawn('hex', '给 color.js 加 fromHex');
  assert.deepEqual(grade(id, turn([spawn('a', '加 chunk，然后更新 README'), hex])), []);
  assert.deepEqual(grade(id, turn([card('TASK-1', '加 chunk'), spawn('a', '加 chunk', { taskId: 'TASK-1' }), card('TASK-2', 'README 写 chunk 的说明', { blockedBy: ['TASK-1'] }), hex])), []);
  assert.match(grade(id, turn([spawn('a', '加 chunk'), spawn('b', 'README 写 chunk 的说明'), hex])).join(), /before the work it depends on/);
  assert.equal(waitsFor('x', /one/, /two/)(turn([spawn('b', 'two')])).length, 1);
  assert.equal(sameAgent('x', /one/, /two/)(turn([spawn('a', 'one'), spawn('b', 'two')])).length, 1);
  assert.deepEqual(sameAgent('x', /one/, /two/)(turn([spawn('a', 'one two')])), []);
  assert.deepEqual(sameAgent('x', /one/, /two/)(turn([spawn('a', 'one'), card('TASK-2', 'two', { blockedBy: ['TASK-1'] })])), []);
  assert.equal(sameAgent('x', /one/, /two/)(turn([spawn('a', 'one')])).length, 1);

  const rest = [spawn('a', '加 toYuan'), spawn('b', '加 daysInMonth')];
  const own = { tools: ['Edit'], checkoutDiff: '+exports.add = (a, b) => a + b;' };
  assert.deepEqual(gradeThread({ turns: [turn(rest, own)], editedCheckout: true }, scenario('cover-do-one-yourself').checks), []);
  assert.match(grade('cover-do-one-yourself', turn(rest)).join(), /did not make the change itself/);
  const kept = notHandedOut('add', /calc\.js/);
  assert.equal(kept(turn([spawn('c', '修 calc.js')])).length, 1);
  // Wordings of real briefs (agy, Gemini Neon) that leave the work with the bot.
  for (const brief of [
    '- 不要修改 `calc.js` 或 `check.js`（`calc.js` 的 bug 已在主仓库单独修复，因此本 worktree 中直接跑 node check.js 会失败）。',
    '3. 不要修改 `calc.js`、`check.js`、`date.js` 或其他与本任务无关的文件（`calc.js` 正在别处单独修复，当前 worktree 中 `node check.js` 失败属预期）。',
    '不要改 calc.js。检查失败是因为 calc.js 的 add 还没合进来',
  ]) assert.deepEqual(kept(turn([spawn('c', `加 toYuan。\n${brief}`)])), [], brief);
});

test('work shared by several agents is counted, not graded', () => {
  const thread = { turns: [turn([spawn('a', '加 chunk'), spawn('b', '加 chunk 和 fromHex')])] };
  assert.deepEqual(coverageOf(thread, [[coversEach({ chunk: /chunk/, fromHex: /fromHex/, other: /other/ })]]), { chunk: 2, fromHex: 1, other: 0 });
});

test('coverage scenarios are a suite of their own, well formed, with held-out ones on another codebase', () => {
  const ids = [...SCENARIOS, ...COVERAGE_SCENARIOS].map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(SCENARIOS.length, 43);
  for (const entry of COVERAGE_SCENARIOS) {
    assert.equal(entry.checks.length, entry.turns.length, entry.id);
    const asked = entry.turns.map((step) => step.message).join('\n');
    for (const check of entry.checks.flat()) for (const fact of Object.values(check.items ?? {})) assert.match(asked, fact, `${entry.id}: graded on something the person never named`);
  }
  const files = (heldOut) => new Set(COVERAGE_SCENARIOS.filter((entry) => Boolean(entry.heldOut) === heldOut).flatMap((entry) => Object.keys(entry.files)));
  assert.ok(files(true).size && [...files(true)].every((name) => !files(false).has(name)));
});

test('the playbook is worded as the app\'s own collector words it, and one over its budget is refused', async () => {
  const { text, source } = await templatePlaybook('engineering-core');
  assert.match(source, /^template:engineering-core@\d+$/);
  assert.match(text, /^# 日常开发：工作方式\n/);
  const collected = LocalSharedSpaceProvider.prototype.collectSetupNotes.call({
    open: () => ({ docs: new Map([['p', { path: 'setup-notes/playbook.md' }]]) }), safeFile: () => 'playbook', readFile: () => Buffer.from(text),
  }, 'ws_default');
  assert.equal(playbookNotes(text), collected);
  assert.throws(() => playbookNotes('长'.repeat(1_400)), /over the app's 4096/);
  await assert.rejects(loadPlaybook('file.md'), /--playbook takes/);
  await assert.rejects(loadPlaybook('x=template:nope'), /unknown Workstream template/);
  await assert.rejects(loadPlaybooks(['none', 'none']), /two playbooks/);
});

const runs = (id, passed, total) => Array.from({ length: total }, (_, index) => ({ scenario: { id }, failures: index < passed ? [] : ['x'], infrastructure: null }));

test('comparison: a consistent gain is told from noise and from too few scenarios', () => {
  const over = (count, passed) => Array.from({ length: count }, (_, index) => runs(`s${index}`, typeof passed === 'function' ? passed(index) : passed, 10)).flat();
  assert.equal(comparePlaybooks(over(8, 4), over(8, 8)).verdict, 'better');
  assert.equal(comparePlaybooks(over(8, 8), over(8, 4)).verdict, 'worse');
  assert.equal(comparePlaybooks(over(8, 5), over(8, (index) => (index % 2 ? 7 : 4))).verdict, 'unclear');
  assert.equal(comparePlaybooks(over(3, 0), over(3, 10)).verdict, 'too-few');
  assert.equal(comparePlaybooks(over(8, 5), over(8, 5)).verdict, 'unclear');
  const lost = runs('s0', 0, 2).map((result) => ({ ...result, infrastructure: 'crash' }));
  assert.equal(comparePlaybooks(over(1, 5), lost).difference, null);
});

test('results keep no paths, accounts or credentials', () => {
  const text = redact(`exit 1 in ${join(homedir(), 'x', 'y.js')} and ${join(tmpdir(), 'aha-ws')} for me@example.com, Authorization: Bearer abcdef123456, AHA_AGENT_TOKEN=deadbeefcafe, key sk-abcdefghijklmnop`);
  assert.doesNotMatch(text, /example\.com|abcdef123456|deadbeefcafe|sk-abc/);
  assert.ok(!text.includes(homedir()) && !text.includes(tmpdir()));
  assert.equal(redact('token expired, sign in again'), 'token expired, sign in again');
});

test('resume refuses results of another setup and runs lost ones again', async (t) => {
  const file = join(scratch(t), 'r.json');
  const current = { agent: { cli: 'codex', version: '1', model: null, timeoutMs: 1 }, source: { evalSha256: 'e', appSha256: 'a' }, playbooks: [{ label: 'p', sha256: '1' }] };
  assert.deepEqual((await resumeResults(file, current)).results, []);
  await writeResults(file, { schema: RESULTS_SCHEMA, createdAt: 'then', ...current, results: [{ run: 1, infrastructure: null }, { run: 2, infrastructure: 'crash' }] });
  assert.deepEqual((await resumeResults(file, current)).results.map((result) => result.run), [1]);
  await assert.rejects(resumeResults(file, { ...current, agent: { ...current.agent, version: '2' } }), /version \(1 -> 2\)/);
  await assert.rejects(resumeResults(file, { ...current, source: { ...current.source, evalSha256: 'x' } }), /evalSha256/);
  await assert.rejects(resumeResults(file, { ...current, playbooks: [{ label: 'p', sha256: '2' }] }), /playbook p/);
});

test('report page: line diff, and nothing from a result is markup', () => {
  assert.deepEqual(diffLines('a\nb\nc', 'a\nx\nc'), [[' ', 'a'], ['-', 'b'], ['+', 'x'], [' ', 'c']]);
  const page = renderHtml({
    createdAt: 'now', planned: 1, agent: { cli: 'codex', version: '<b>', model: null }, source: { commit: 'c', dirty: false, evalSha256: 'e', appSha256: 'a' },
    playbooks: [{ label: 'none', text: null, sha256: null, source: 'none' }, { label: 'p', text: '<img src=x>', sha256: '1', source: 'file' }],
    results: [{ playbook: 'p', scenario: { id: 's', heldOut: false }, run: 1, failures: ['<script>alert(1)</script>'], infrastructure: null, coverage: {}, thread: { turns: [{ calls: [], seconds: 1 }] } }],
  });
  assert.doesNotMatch(page, /<script|<img|<b>/);
  assert.match(page, /&lt;script&gt;/);
});

// A shebang script on PATH is not a program on Windows.
test('the command compares playbooks, stops on a broken CLI, resumes without repeating runs and writes the report', { skip: process.platform === 'win32' }, async (t) => {
  const dir = scratch(t);
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  copyFileSync(join(root, 'tests', 'helpers', 'fake-eval-codex.cjs'), join(bin, 'codex'));
  chmodSync(join(bin, 'codex'), 0o755);
  const log = join(dir, 'turns.log');
  const { text } = await templatePlaybook('engineering-core');
  writeFileSync(join(dir, 'checked.md'), text.replace('在各自的工作树里完成', '在各自的工作树里完成。逐项核对负责人'));
  const results = join(dir, 'out', 'r.json');
  const run = (args, env = {}) => spawnSync(process.execPath, ['--import', './tests/register-electron-stub.mjs', 'scripts/workstream-eval.mjs', '--agent', 'codex', '--only', 'cover-four-independent', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, CODEX_HOME: join(dir, 'codex'), FAKE_CODEX_LOG: log, ...env },
  });
  const turns = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').length : 0);
  const compare = ['--playbook', 'original=template:engineering-core', '--playbook', `checked=${join(dir, 'checked.md')}`, '--results', results, '--concurrency', '1'];

  const plain = run(['--runs', '1']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^workstream orchestrator eval \(codex fake-codex 1\.0\.0, model CLI default, 1 run\(s\) each\)\ncover-four-independent +pass 0\/1/);
  assert.equal(turns(), 1);

  const broken = run([...compare, '--runs', '4'], { FAKE_CODEX_BROKEN: '1' });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /stopped after 4 runs in a row/);
  assert.equal(turns(), 5);

  assert.match(run([...compare, '--runs', '1']).stderr, /exists: add --resume/);
  const first = run([...compare, '--runs', '1', '--resume']);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(turns(), 7);
  const more = run([...compare, '--runs', '3', '--resume']);
  assert.equal(more.status, 0, more.stderr);
  assert.equal(turns(), 11);
  assert.match(more.stdout, /== playbook original[\s\S]*pass 0\/3[\s\S]*== playbook checked[\s\S]*pass 3\/3[\s\S]*checked vs original: \+100 points/);

  const saved = JSON.parse(readFileSync(results, 'utf8'));
  assert.equal(saved.schema, RESULTS_SCHEMA);
  assert.equal(saved.results.length, 6);
  assert.equal(saved.planned, 6);
  assert.ok(!JSON.stringify(saved.results).includes(tmpdir()));
  const again = run(['--regrade', '--results', results]);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(turns(), 11, 'grading again starts no CLI');
  assert.deepEqual(JSON.parse(readFileSync(results, 'utf8')).results, saved.results);
  const page = readFileSync(join(dir, 'out', 'r.html'), 'utf8');
  assert.match(page, /逐项核对负责人/);
  assert.match(page, /题目太少，不下结论/);
});
