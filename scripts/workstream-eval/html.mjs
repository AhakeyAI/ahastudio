// The results file as one self-contained page for whoever decides about a playbook. UI text is Chinese, as in the app.
import { comparePlaybooks, MIN_SCENARIOS } from './compare.mjs';
import { graded, passedCount, wilson } from './report.mjs';

export const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const percent = (value) => `${Math.round(value * 100)}%`;
const points = (value) => {
  const rounded = Math.round(value * 100);
  return rounded === 0 ? '0' : `${rounded > 0 ? '+' : '−'}${Math.abs(rounded)}`;
};
const NAMES = { none: '无手册' };
const nameOf = (label) => NAMES[label] ?? label;

/** Longest common subsequence of lines: [' ' | '-' | '+', line]. */
export function diffLines(before, after) {
  const [a, b] = [before.split('\n'), after.split('\n')];
  const length = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) length[i][j] = a[i] === b[j] ? length[i + 1][j + 1] + 1 : Math.max(length[i + 1][j], length[i][j + 1]);
  }
  const out = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) out.push([' ', a[i++], j++]);
    else if (i < a.length && (j >= b.length || length[i + 1][j] >= length[i][j + 1])) out.push(['-', a[i++]]);
    else out.push(['+', b[j++]]);
  }
  return out.map(([kind, line]) => [kind, line]);
}

/** What changed between two texts, as a page shows it. */
export const diffBlock = (before, after) => `<pre>${diffLines(before.trimEnd(), after.trimEnd())
  .map(([kind, line]) => `<span class="${{ '+': 'add', '-': 'del', ' ': '' }[kind]}">${kind} ${esc(line)}</span>`).join('')}</pre>`;

const VERDICTS = {
  better: ['good', '更好', '差距超出了题目之间的波动。发布前仍要看失败案例和留出题。'],
  worse: ['bad', '更差', '差距超出了题目之间的波动，不建议采用。'],
  unclear: ['flat', '分不出好坏', '差距落在波动范围内，不能当作改进。'],
  'too-few': ['flat', '题目太少，不下结论', `至少要有 ${MIN_SCENARIOS} 道两边都有成绩的题。`],
};

function verdictCard(base, playbook, resultsOf) {
  const { difference, interval, wins, losses, ties, verdict } = comparePlaybooks(resultsOf(base), resultsOf(playbook));
  const [tone, title, note] = VERDICTS[verdict];
  return `<article class="card ${tone}"><h3>${esc(nameOf(playbook.label))}<small>对比 ${esc(nameOf(base.label))}</small></h3><p class="verdict">${title}</p>
${difference === null ? '' : `<p class="num">${points(difference)} 个百分点 <span>95% 区间 ${points(interval[0])} 至 ${points(interval[1])}</span></p><p>${wins} 题变好，${losses} 题变差，${ties} 题持平</p>`}<p class="muted">${note}</p></article>`;
}

function rateCell(results) {
  const counted = graded(results).length;
  const lost = results.length - counted;
  if (!counted) return `<td class="muted">${lost ? `${lost} 次环境故障` : '未运行'}</td>`;
  const passed = passedCount(results);
  const tone = passed === counted ? 'good' : passed === 0 ? 'bad' : 'mixed';
  return `<td><span class="rate ${tone}">${passed}/${counted}</span>${lost ? `<small>另有 ${lost} 次环境故障</small>` : ''}</td>`;
}

function totals(results) {
  const counted = graded(results).length;
  if (!counted) return '<td class="muted">无成绩</td>';
  const [low, high] = wilson(passedCount(results), counted);
  return `<td><strong>${percent(passedCount(results) / counted)}</strong><small>${low}–${high}%</small></td>`;
}

function spendRow(playbook, results) {
  const turns = results.flatMap((result) => result.thread.turns);
  const sum = (pick) => turns.reduce((total, turn) => total + (pick(turn) ?? 0), 0);
  const priced = turns.some((turn) => typeof turn.costUsd === 'number');
  const handouts = turns.flatMap((turn) => turn.calls).filter((call) => call.ok && call.tool === 'SpawnAgent').length;
  return `<tr><th scope="row">${esc(nameOf(playbook.label))}</th><td>${results.length}</td><td>${(handouts / Math.max(results.length, 1)).toFixed(1)}</td><td>${sum((turn) => turn.usage?.input).toLocaleString('en-US')}</td><td>${sum((turn) => turn.usage?.output).toLocaleString('en-US')}</td><td>${priced ? `$${sum((turn) => turn.costUsd).toFixed(2)}` : 'CLI 未报告'}</td><td>${Math.round(sum((turn) => turn.seconds) / 60)} 分钟</td></tr>`;
}

export const STYLE = `:root{color-scheme:light dark;--bg:#fafafa;--fg:#1c1c1e;--muted:#6b6b70;--line:#dcdce0;--card:#fff;--good:#17713a;--bad:#b3261e;--mixed:#8a5a00;--goodbg:#e4f4e9;--badbg:#fbe7e5}
@media(prefers-color-scheme:dark){:root{--bg:#161618;--fg:#ececee;--muted:#a0a0a6;--line:#3a3a3e;--card:#202023;--good:#6fd394;--bad:#ff9a90;--mixed:#e8b95c;--goodbg:#17321f;--badbg:#3a1d1a}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.6 system-ui,"PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif}main{max-width:1080px;margin:auto;padding:32px 20px 64px}
h1{font-size:26px;margin:0 0 4px}h2{font-size:19px;margin:36px 0 12px}h3{font-size:16px;margin:0}small{display:block;color:var(--muted);font-weight:400}.muted{color:var(--muted)}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px}.card{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:16px}.card p{margin:6px 0}.verdict{font-size:21px;font-weight:650}.good .verdict,.rate.good{color:var(--good)}.bad .verdict,.rate.bad{color:var(--bad)}.rate.mixed{color:var(--mixed)}.num span{color:var(--muted)}
.wrap{overflow-x:auto;background:var(--card);border:1px solid var(--line);border-radius:8px}table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:9px 14px;border-bottom:1px solid var(--line);vertical-align:top}tr:last-child>*{border-bottom:0}.rate{font-weight:650;font-variant-numeric:tabular-nums}
.tag{font-size:12px;border:1px solid var(--line);border-radius:4px;padding:0 5px;color:var(--muted);margin-left:6px;white-space:nowrap}pre{margin:0;padding:12px 0;background:var(--card);border:1px solid var(--line);border-radius:8px;overflow-x:auto;font:13px/1.7 ui-monospace,Consolas,monospace;white-space:pre-wrap;overflow-wrap:anywhere}pre+h3{margin-top:20px}h3+pre{margin-top:8px}pre span{display:block;padding:0 14px}.add{background:var(--goodbg)}.del{background:var(--badbg)}
details{margin:10px 0}summary{cursor:pointer;font-weight:600}li{overflow-wrap:anywhere}dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 18px}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}`;

export function renderHtml(data) {
  const { playbooks, results, agent, source } = data;
  const resultsOf = (playbook) => results.filter((result) => result.playbook === playbook.label);
  const [base, ...others] = playbooks;
  const scenarios = [...new Map(results.map((result) => [result.scenario.id, result.scenario])).values()];
  const unfinished = data.planned - results.length;
  const heads = playbooks.map((playbook) => `<th scope="col">${esc(nameOf(playbook.label))}</th>`).join('');
  const group = (label, heldOut) => (scenarios.some((scenario) => scenario.heldOut === heldOut)
    ? `<tr><th scope="row">${label}</th>${playbooks.map((playbook) => totals(resultsOf(playbook).filter((result) => result.scenario.heldOut === heldOut))).join('')}</tr>` : '');
  const failed = (playbook) => {
    const list = resultsOf(playbook).flatMap((result) => (result.infrastructure ? [`<li><strong>${esc(result.scenario.id)}</strong> 第 ${result.run} 次：环境故障，不计分。${esc(result.infrastructure)}</li>`]
      : result.failures.length ? [`<li><strong>${esc(result.scenario.id)}</strong> 第 ${result.run} 次：${result.failures.map(esc).join('；')}</li>`] : []));
    return `<details${list.length && list.length <= 12 ? ' open' : ''}><summary>${esc(nameOf(playbook.label))}：${list.length} 条</summary>${list.length ? `<ul>${list.join('')}</ul>` : '<p class="muted">没有失败。</p>'}</details>`;
  };
  const shared = results.flatMap((result) => Object.entries(result.coverage ?? {}).filter(([, agents]) => agents > 1).map(([item, agents]) => `<li>${esc(nameOf(result.playbook))} · <strong>${esc(result.scenario.id)}</strong> 第 ${result.run} 次：“${esc(item)}”出现在 ${agents} 个 Agent 的任务说明里</li>`));
  const effective = [...new Set(results.flatMap((result) => result.thread.turns).flatMap((turn) => (turn.effective?.model ? [[turn.effective.model, turn.effective.effort].filter(Boolean).join(' / ')] : [])))];
  const texts = playbooks.filter((playbook) => playbook.text !== null);
  const reference = texts.find((playbook) => playbook.label === base.label) ?? texts[0];
  const diffs = texts.filter((playbook) => playbook !== reference).map((playbook) => `<h3>${esc(playbook.label)}<small>对比 ${esc(reference.label)}</small></h3>${diffBlock(reference.text, playbook.text)}`).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Workstream 手册评测</title><style>${STYLE}</style></head><body><main>
<h1>Workstream 手册评测</h1><p class="muted">${esc(agent.cli)} ${esc(agent.version)} · 模型 ${esc(agent.model ?? 'CLI 默认')} · ${scenarios.length} 道题 · ${results.length} 次运行${unfinished > 0 ? ` · 还有 ${unfinished} 次没有完成` : ''}</p>
${others.length ? `<h2>结论</h2><div class="cards">${others.map((playbook) => verdictCard(base, playbook, resultsOf)).join('')}</div>` : ''}
<h2>成绩</h2><div class="wrap" tabindex="0"><table><thead><tr><th scope="col">题目</th>${heads}</tr></thead><tbody>
<tr><th scope="row">全部</th>${playbooks.map((playbook) => totals(resultsOf(playbook))).join('')}</tr>${group('可用于调整的题', false)}${group('留出题', true)}
${scenarios.map((scenario) => `<tr><th scope="row">${esc(scenario.id)}${scenario.heldOut ? '<span class="tag">留出</span>' : ''}</th>${playbooks.map((playbook) => rateCell(resultsOf(playbook).filter((result) => result.scenario.id === scenario.id))).join('')}</tr>`).join('')}</tbody></table></div>
<p class="muted">成绩是协调者分工和核对行为的通过率。子 Agent 是模拟的，这里看不出最终交付质量。</p>
${texts.length ? `<h2>手册</h2>${diffs}<details><summary>${esc(reference.label)} 全文</summary><pre>${reference.text.trimEnd().split('\n').map((line) => `<span>${esc(line)}</span>`).join('')}</pre></details>` : ''}
<h2>失败案例</h2>${playbooks.map(failed).join('')}
${shared.length ? `<details><summary>可能的重复派发：${shared.length} 条（不计分）</summary><p class="muted">按任务说明里的文字判断，提到相邻工作也会算进来，需要人工看。</p><ul>${shared.join('')}</ul></details>` : ''}
<h2>用量</h2><div class="wrap" tabindex="0"><table><thead><tr><th scope="col">手册</th><th scope="col">运行</th><th scope="col">平均派出</th><th scope="col">输入 token</th><th scope="col">输出 token</th><th scope="col">费用</th><th scope="col">累计耗时</th></tr></thead><tbody>${playbooks.map((playbook) => spendRow(playbook, resultsOf(playbook))).join('')}</tbody></table></div>
<p class="muted">按 CLI 自己报告的数字相加。各 CLI 对缓存的统计方式不同，不能跨 CLI 比较，也不能当作账单。</p>
<h2>版本</h2><dl><dt>开始时间</dt><dd>${esc(data.createdAt)}</dd><dt>实际模型</dt><dd>${esc(effective.join('、') || 'CLI 未报告')}</dd><dt>隔离运行</dt><dd>${agent.sandbox ? '是' : '否'}</dd><dt>代码</dt><dd>${esc(source.commit)}${source.dirty ? '（有未提交的改动）' : ''}</dd><dt>评测摘要</dt><dd>${esc(source.evalSha256)}${data.regraded ? `（后来按 ${esc(data.regraded.evalSha256)} 重新判分）` : ''}</dd><dt>应用摘要</dt><dd>${esc(source.appSha256)}</dd>${playbooks.map((playbook) => `<dt>${esc(nameOf(playbook.label))}</dt><dd>${esc(playbook.source)}${playbook.sha256 ? ` · ${esc(playbook.sha256)}` : ''}</dd>`).join('')}</dl>
</main></body></html>
`;
}
