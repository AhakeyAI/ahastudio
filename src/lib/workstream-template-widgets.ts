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

const OFF_NOTE = '<p id="off" class="quiet" hidden>已关闭读取工作区。在右上角的「组件操作」里允许后，这里会显示实时进展。</p>';

/** The head both share: how far it is as one large number, and what is left of it beside. */
const STYLE = `.top{display:flex;align-items:baseline;justify-content:space-between;gap:8px 12px;flex-wrap:wrap}
.num{color:var(--aha-muted);font-size:13px}
.num b{color:var(--aha-strong);font-size:24px;font-weight:600;line-height:1.2;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.quiet{color:var(--aha-muted);font-size:12px;line-height:1.6}`;

const HELPERS = `const $ = (id) => document.getElementById(id);
const el = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text) node.textContent = text; return node; };`;

export const PROGRESS_BOARD: WorkstreamTemplateWidget = {
  name: '项目进度',
  workspaceRead: true,
  html: `<!doctype html><meta charset="utf-8">
<style>
${STYLE}
.track{display:flex;gap:3px;height:6px}
.track i{min-width:6px;border-radius:999px;background:var(--tone);transition:flex-grow .24s cubic-bezier(.16,1,.3,1)}
.legend{display:flex;flex-wrap:wrap;gap:4px 14px}
.is-done{--tone:var(--aha-accent);--part:100%}
.is-in_review{--tone:color-mix(in srgb,var(--aha-accent) 62%,var(--aha-surface));--part:75%}
.is-in_progress{--tone:color-mix(in srgb,var(--aha-accent) 34%,var(--aha-surface));--part:50%}
.is-todo{--tone:var(--aha-border-strong);--part:0%}
section,details{padding-top:12px;border-top:1px solid var(--aha-border)}
.group,summary{display:flex;align-items:center;gap:6px;color:var(--aha-muted);font-size:12px;font-weight:500}
.group span,summary span{color:var(--aha-faint);font-variant-numeric:tabular-nums}
summary{list-style:none}
summary::after{content:'';width:5px;height:5px;margin-left:2px;border:solid var(--aha-faint);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);transition:transform .18s}
details[open] summary::after{transform:rotate(45deg)}
.task{display:grid;grid-template-columns:14px minmax(0,1fr) auto;gap:1px 10px;margin-top:10px}
.task>i{width:14px;height:14px;margin-top:3px;padding:2px;border:1.5px solid var(--ring,var(--aha-accent));border-radius:50%;background:conic-gradient(var(--aha-accent) var(--part),transparent 0) content-box}
.is-todo>i{--ring:var(--aha-border-strong)}
.task>span{color:var(--aha-strong);font-size:13px;line-height:20px;text-wrap:pretty}
.task>small{grid-column:2}
.task>em{color:var(--aha-warning);font-size:12px;font-style:normal;font-weight:500;line-height:20px}
.is-done>span{color:var(--aha-muted)}
.is-done>i{display:grid;place-items:center;padding:0;background:var(--aha-accent)}
.is-done>i::before{content:'';width:3px;height:6px;margin-top:-1px;border:solid var(--aha-accent-text);border-width:0 1.5px 1.5px 0;transform:rotate(45deg)}
</style>
${OFF_NOTE}
<div class="aha-stack" id="board" hidden>
<div class="top"><div class="num"><b id="done"></b> / <span id="all"></span> 已完成</div><span class="aha-tag is-warn" id="wait"></span></div>
<div class="aha-stack" style="gap:8px"><div class="track" id="track"></div><div class="legend" id="legend"></div></div>
<div class="aha-stack" id="open"></div>
<details id="closed"><summary>已完成 <span id="count"></span></summary><div id="finished"></div></details>
</div>
<div id="none" hidden><b style="font-weight:500">还没有任务</b><p class="quiet" style="margin:2px 0 0">协调者拆出任务后，进展会自动显示在这里。</p></div>
<script>
${HELPERS}
const STATUS = { in_review: '待审阅', in_progress: '进行中', todo: '待开始' };
const URGENT = { urgent: '紧急', high: '优先' };
function draw({ tasks, needsPerson }) {
  const counted = tasks.filter((task) => task.status !== 'canceled');
  const of = (status) => counted.filter((task) => task.status === status);
  const done = new Set(of('done').map((task) => task.id));
  const known = new Set(counted.map((task) => task.id));
  $('board').hidden = !counted.length;
  $('none').hidden = counted.length > 0;
  $('done').textContent = String(done.size);
  $('all').textContent = String(counted.length);
  $('wait').hidden = !needsPerson;
  $('wait').textContent = needsPerson + ' 件事等你处理';
  $('track').replaceChildren(...['done', ...Object.keys(STATUS)].filter((status) => of(status).length).map((status) => {
    const part = el('i', 'is-' + status);
    part.style.flexGrow = of(status).length;
    return part;
  }));
  $('legend').replaceChildren(...Object.entries(STATUS).filter(([status]) => of(status).length).map(([status, label]) => {
    const key = el('span', 'aha-key is-' + status, label + ' ' + of(status).length);
    key.style.setProperty('--color', 'var(--tone)');
    return key;
  }));
  const row = (task) => {
    const one = el('div', 'task is-' + task.status);
    const blockers = task.blockedBy.filter((id) => known.has(id) && !done.has(id));
    one.append(el('i'), el('span', '', task.title), task.status !== 'done' && URGENT[task.priority] ? el('em', '', URGENT[task.priority]) : el('span'));
    one.append(el('small', '', [task.id, task.assigneeHandle && '@' + task.assigneeHandle, blockers.length && '等 ' + blockers.join('、')].filter(Boolean).join(' · ')));
    return one;
  };
  $('open').replaceChildren(...Object.entries(STATUS).filter(([status]) => of(status).length).map(([status, label]) => {
    const group = el('section');
    const head = el('div', 'group', label);
    head.append(el('span', '', String(of(status).length)));
    group.append(head, ...of(status).map(row));
    return group;
  }));
  $('closed').hidden = !done.size;
  $('count').textContent = String(done.size);
  $('finished').replaceChildren(...of('done').map(row));
}
$('off').hidden = Boolean(aha.workspace);
aha.workspace?.watch(draw);
</script>`,
};

export const LAUNCH_CHECKLIST: WorkstreamTemplateWidget = {
  name: '发布检查',
  workspaceRead: true,
  html: `<!doctype html><meta charset="utf-8">
<style>
${STYLE}
.items{display:grid;gap:1px;margin:0 -8px}
.items label{display:flex;align-items:flex-start;gap:10px;padding:7px 8px;border-radius:8px;cursor:pointer;transition:background-color .1s}
.items label:hover{background:var(--aha-hover)}
.items input{appearance:none;position:relative;width:16px;height:16px;margin:3px 0 0;border:1.5px solid var(--aha-border-strong);border-radius:5px;outline:0;cursor:pointer;transition:background-color .1s,border-color .1s}
.items input:checked{border-color:var(--aha-accent);background:var(--aha-accent)}
.items input::after{content:'';position:absolute;top:0;left:4px;width:5px;height:9px;border:solid var(--aha-accent-text);border-width:0 2px 2px 0;transform:rotate(45deg) scale(0);transition:transform .18s cubic-bezier(.34,1.4,.64,1)}
.items input:checked::after{transform:rotate(45deg) scale(1)}
.items label:has(:focus-visible){outline:2px solid color-mix(in srgb,var(--aha-accent) 70%,transparent);outline-offset:-2px}
.items label:has(:checked) span{color:var(--aha-muted)}
.send{width:100%}
</style>
<div class="aha-stack">
<div class="aha-stack" style="gap:10px"><div class="top"><div class="num"><b id="count"></b> / <span id="total"></span> 已检查</div><span class="aha-tag is-good" id="ready" hidden>全部完成</span></div><span class="aha-bar" id="bar"></span></div>
<div class="items" id="items"></div>
<p id="open" class="quiet"></p>
${OFF_NOTE}
<button id="send" class="send">把未完成项发给协调者</button>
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
  $('count').textContent = String(done);
  $('total').textContent = String(ITEMS.length);
  $('bar').style.setProperty('--value', done / ITEMS.length * 100);
  $('send').hidden = !missing().length;
  $('ready').hidden = missing().length > 0;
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
