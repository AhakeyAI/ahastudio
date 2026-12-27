/**
 * Panels a template brings along. Each is one whole widget document (docs/html-widgets.md): the classes and colours the
 * frame already has, live facts from `aha.workspace`, and only what the person ticked in `aha.state`. Titles come from
 * agents, so they are written with `textContent`.
 */
export interface WorkstreamTemplateWidget {
  name: string;
  html: string;
  /** Lets it read the Workstream's tasks, agents and documents; the person can switch that off. */
  workspaceRead?: boolean;
}

const OFF_NOTE = '<p id="off" hidden><small>已关闭读取工作区。在右上角的「组件操作」里允许后，这里会显示实时进展。</small></p>';

const HELPERS = `const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text) node.textContent = text; return node; };`;

export const PROGRESS_BOARD: WorkstreamTemplateWidget = {
  name: '项目进度',
  workspaceRead: true,
  html: `<!doctype html><meta charset="utf-8">
<style>
.task{display:grid;gap:4px;padding:10px 0;border-top:1px solid var(--aha-border)}
.task .aha-row{gap:4px 8px}
#counts{--min:64px}
</style>
${OFF_NOTE}
<div class="aha-stack" id="board" hidden>
<div class="aha-stack" style="gap:6px"><div class="aha-stat"><small>已完成</small><b id="done"></b></div><span class="aha-bar" id="bar"></span></div>
<div class="aha-grid" id="counts"></div>
<div id="tasks"></div>
</div>
<script>
${HELPERS}
const STATUS = { in_review: ['待验收', 'is-accent'], in_progress: ['进行中', 'is-good'], todo: ['待开始', ''] };
const URGENT = { urgent: '紧急', high: '优先' };
function draw({ tasks, agents }) {
  const counted = tasks.filter((task) => task.status !== 'canceled');
  const done = new Set(counted.filter((task) => task.status === 'done').map((task) => task.id));
  const known = new Set(counted.map((task) => task.id));
  $('done').textContent = counted.length ? done.size + ' / ' + counted.length : '还没有任务';
  $('bar').style.setProperty('--value', counted.length ? Math.round(done.size / counted.length * 100) : 0);
  const waiting = agents.filter((agent) => agent.waitingOn).length;
  $('counts').replaceChildren(...[
    ['进行中', counted.filter((task) => task.status === 'in_progress').length],
    ['待验收', counted.filter((task) => task.status === 'in_review').length],
    ['等你处理', waiting],
  ].map(([label, count]) => { const box = el('div', 'aha-stat'); box.append(el('small', '', label), el('b', '', String(count))); return box; }));
  $('tasks').replaceChildren(...Object.keys(STATUS).flatMap((status) => counted.filter((task) => task.status === status)).map((task) => {
    const row = el('div', 'task');
    const facts = el('div', 'aha-row');
    const blockers = task.blockedBy.filter((id) => known.has(id) && !done.has(id));
    facts.append(el('span', 'aha-tag ' + STATUS[task.status][1], STATUS[task.status][0]));
    if (URGENT[task.priority]) facts.append(el('span', 'aha-tag is-warn', URGENT[task.priority]));
    facts.append(el('small', '', [task.id, task.assigneeHandle && '@' + task.assigneeHandle, blockers.length && '等 ' + blockers.join('、')].filter(Boolean).join(' · ')));
    row.append(el('b', '', task.title), facts);
    return row;
  }));
}
$('board').hidden = !aha.workspace;
$('off').hidden = Boolean(aha.workspace);
aha.workspace?.watch(draw);
</script>`,
};

export const LAUNCH_CHECKLIST: WorkstreamTemplateWidget = {
  name: '发布检查',
  workspaceRead: true,
  html: `<!doctype html><meta charset="utf-8">
<style>
#items{display:grid;gap:2px}
#items label{display:flex;align-items:flex-start;gap:8px;padding:6px 0;cursor:pointer}
#items input{margin-top:4px}
#items label:has(:checked) span{color:var(--aha-muted)}
</style>
<div class="aha-stack">
<div class="aha-stack" style="gap:6px"><div class="aha-stat"><small>已检查</small><b id="count"></b></div><span class="aha-bar" id="bar"></span></div>
<div id="items"></div>
<p id="open"></p>
${OFF_NOTE}
<button id="send" class="aha-primary">把未完成项发给协调者</button>
</div>
<script>
${HELPERS}
const ITEMS = [
  ['accept', '验收标准逐条有证据'], ['tests', '测试和类型检查通过'], ['docs', '文档和发布说明已更新'],
  ['rollback', '写清回退方法'], ['metrics', '定好发布后要看的指标'],
];
const boxes = new Map();
$('items').append(...ITEMS.map(([id, text]) => {
  const label = el('label');
  const box = el('input');
  box.type = 'checkbox';
  box.onchange = () => aha.state.change((draft) => { draft['done:' + id] = box.checked; });
  boxes.set(id, box);
  label.append(box, el('span', '', text));
  return label;
}));
const missing = () => ITEMS.filter(([id]) => !boxes.get(id).checked).map(([, text]) => text);
let openTasks = [];
aha.state.watch((state) => {
  for (const [id, box] of boxes) box.checked = state['done:' + id] === true;
  const done = ITEMS.length - missing().length;
  $('count').textContent = done + ' / ' + ITEMS.length;
  $('bar').style.setProperty('--value', done / ITEMS.length * 100);
  $('send').disabled = !missing().length;
});
$('off').hidden = Boolean(aha.workspace);
$('open').hidden = !aha.workspace;
aha.workspace?.watch(({ tasks }) => {
  openTasks = tasks.filter((task) => task.status !== 'done' && task.status !== 'canceled').map((task) => task.id);
  $('open').textContent = openTasks.length ? '还有 ' + openTasks.length + ' 个任务没有完成：' + openTasks.join('、') : '没有未完成的任务';
});
$('send').onclick = () => aha.send({ '未完成的检查项': missing(), ...(openTasks.length ? { '未完成的任务': openTasks } : {}) }).catch(() => {});
</script>`,
};
