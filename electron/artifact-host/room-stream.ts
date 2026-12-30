import type { WorkerTimelineItem, WorkerTimelineItemStatus } from '../orchestration/worker-timeline.js';
import type { Assignment, Job, Message } from './room-turn.js';

const labels = {
  reasoning: '分析问题',
  command: '执行命令',
  file_change: '修改文件',
  tool_call: '调用工具',
  plan: '整理计划',
};
export type Activity = {
  id: string;
  kind: keyof typeof labels;
  label: string;
  detail: string;
  status: WorkerTimelineItemStatus;
};

// Only project named scalar fields. Never fall back to the input blob when a
// driver is still streaming JSON, or to a tool's result, error or file body.
const tools = new Map<string, [string, ...string[]]>([
  ['createtask', ['创建任务', 'title']],
  ['updatetask', ['更新任务', 'taskId', 'status']],
  ['listtasks', ['查看任务']],
  ['readtask', ['查看任务']],
  ['spawnagent', ['派发代理', 'handle', 'taskId']],
  ['listagents', ['查看代理进度']],
  ['readagenttranscript', ['查看代理进度']],
  ['inspectagentoutcome', ['查看代理进度']],
  ['sendmessage', ['向代理发消息']],
  ['starttaskswarm', ['协调团队协作']],
  ['swarm', ['协调团队协作']],
  ['post_message', ['协调团队协作']],
  ['read_board', ['协调团队协作']],
  ['spacedoc', ['读写共享文档']],
  ['askuser', ['发起确认']],
  ['requestattention', ['请求关注']],
  ['gitmerge', ['整合代码变更']],
  ['gitmergepreview', ['整合代码变更']],
  ['gitcleanup', ['整合代码变更']],
  ['read', ['读取文件', 'path']],
  ['read_file', ['读取文件', 'path']],
  ['grep', ['检索代码', 'pattern', 'path']],
  ['glob', ['检索代码', 'pattern', 'path']],
  ['find', ['检索代码', 'pattern', 'path']],
  ['ls', ['查看目录', 'path']],
  ['edit', ['修改文件', 'path']],
  ['write', ['修改文件', 'path']],
  ['web_search', ['联网搜索', 'query']],
  ['websearch', ['联网搜索', 'query']],
  ['webfetch', ['抓取网页', 'url']],
]);

function toolActivity(item: Extract<WorkerTimelineItem, { kind: 'tool_call' }>) {
  const name = item.tool.toLowerCase().replace(/^mcp__[^/]+?__/, '');
  const spec = name.startsWith('memory') ? ['读写项目记忆'] : tools.get(name);
  if (!spec) return { label: labels.tool_call, detail: [item.tool, item.progress].filter(Boolean).join(' · ') };
  const [label, ...fields] = spec;
  if (!fields.length || !item.args) return { label, detail: '' };
  const raw = item.args.trim();
  // Codex webSearch publishes a plain query, while other drivers publish JSON.
  if (name === 'web_search' && item.toolType === 'search' && !/^[{\["]/.test(raw))
    return { label, detail: raw.split(/[\r\n]/, 1)[0] };
  try {
    const args = JSON.parse(raw);
    const values = fields.map((key) => {
      const value = key === 'path' ? args.path ?? args.file_path ?? args.filePath : args[key];
      return typeof value === 'string' ? value.trim().split(/[\r\n]/, 1)[0] : '';
    });
    return { label, detail: values.filter(Boolean).join(' · ') };
  } catch {
    return { label, detail: '' };
  }
}

function activity(item: WorkerTimelineItem): Activity | undefined {
  let label: string | undefined;
  let detail;
  switch (item.kind) {
    case 'reasoning':
      detail = (item.summary?.trim() || item.text?.trim() || '').split(/[\r\n]/, 1)[0].trim()
        .replace(/^(?:(?:#{1,6}|[-+*]|\d+[.)])\s+|>\s*|\*\*|__)+/, '')
        .replace(/(?:\*\*|__|\s+#+)+$/, '');
      break;
    case 'command':
      detail = item.command.trim().replace(/^(?:\/[\w./-]+\/)?(?:ba|z|da)?sh\s+-[il]*c\s+(['"])([\s\S]*)\1$/, '$2')
        .replace(/\\\r?\n/g, '\\ ').split(/[\r\n]/, 1)[0];
      break;
    case 'file_change':
      detail = item.files.map((file) => file.path).join('、');
      break;
    case 'tool_call':
      ({ label, detail } = toolActivity(item));
      break;
    case 'plan':
      detail = item.steps?.find((step) => step.status === 'in_progress')?.step ?? item.text ?? '';
      break;
    default:
      return;
  }
  const clean = detail.replace(/\s+/g, ' ').trim();
  const limit = item.kind === 'command' ? 110 : 100;
  return {
    id: item.id,
    kind: item.kind,
    status: item.status,
    label: label ?? labels[item.kind],
    detail: clean.length > limit ? clean.slice(0, limit - 1) + '…' : clean,
  };
}

// Hold a possible delegation envelope from the very first brace or partial
// Markdown fence, before the assignments field can be recognized.
function envelopeStart(text: string) {
  // Leave ordinary inline code, stylesheets and Markdown streamable.
  return text.search(/\{\s*(?:"|$)|(?:^|\n)\s*`{1,3}(?:j(?:s(?:o(?:n)?)?)?)?\s*$|`{3}json\b/i);
}
export function parseReply(text: string): { text: string; assignments?: Assignment[] } {
  const start = envelopeStart(text);
  if (start < 0) return { text };
  const json = text
    .slice(start)
    .trim()
    .replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}\s*$/gi, '');
  try {
    const value = JSON.parse(json);
    if (value && (Object.hasOwn(value, 'assignments') || Object.hasOwn(value, 'answer'))) {
      const answer = typeof value.answer === 'string' && value.answer.trim() ? value.answer : '';
      return {
        text: answer || '分工方案已整理',
        assignments: Array.isArray(value.assignments)
          ? value.assignments.map((a: Record<string, unknown> | null) => {
              const member = a?.member ?? a?.handle;
              const question = a?.question ?? a?.task;
              return {
                member: typeof member === 'string' ? member : '',
                question: typeof question === 'string' ? question : '',
              };
            })
          : undefined,
      };
    }
  } catch {
    if (/"assignments"\s*:|^\s*\{\s*"(?:answer|assignments)"/.test(json))
      return { text: '分工方案格式不完整，请重试' };
  }
  return { text };
}

type Stream = { rowId: string; text: string; progress: string; activities: Activity[] };

// Timeline items are live cumulative snapshots. Read them once per batch and
// send only the affected row so simultaneous members never overwrite each other.
export function roomStream(job: Job, response: Message, emit: (data: Stream) => void) {
  const messages = new Map<string, Extract<WorkerTimelineItem, { kind: 'message' }>>();
  const steps: { ids: Set<string>; step: Activity }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let previous = '';
  let answering = false;
  const flush = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    const raw = [...messages.values()]
      .map((item) => item.text)
      .join('\n')
      .slice(0, 16000);
    const start = envelopeStart(raw);
    const text = start < 0 ? raw : raw.slice(0, start).trimEnd();
    const activities = steps.map(({ step }) => step);
    const last = activities.filter((step) => step.status === 'running').at(-1) ?? activities.at(-1);
    const progress =
      start >= 0
        ? /"roomPlan"\s*(?::|$)/.test(raw.slice(start)) ? '正在整理编排计划' : '正在整理分工方案'
        : answering
          ? '正在回复'
          : last
            ? [
                last.status === 'running'
                  ? '正在' + last.label
                  : last.label + (last.status === 'completed' ? '完成' : '未完成'),
                last.detail,
              ]
                .filter(Boolean)
                .join(' · ')
            : '处理中';
    const data = { rowId: response.id, text, progress, activities };
    const key = JSON.stringify(data);
    if (key === previous) return;
    previous = key;
    response.text = text;
    job.progress = progress;
    job.activities = activities;
    emit(data);
  };
  return {
    push(item: WorkerTimelineItem) {
      if (item.kind === 'message') {
        if (item.role !== 'assistant') return;
        messages.set(item.id, item);
        answering = true;
      } else {
        const next = activity(item);
        if (!next) return;
        const tail = steps.at(-1);
        const group = steps.find(({ ids }) => ids.has(item.id)) ??
          (next.kind === 'reasoning' && tail?.step.kind === 'reasoning' ? tail : undefined);
        if (group) {
          group.ids.add(next.id);
          if (next.kind === 'reasoning' && !next.detail) next.detail = group.step.detail;
          group.step = { ...next, id: group.step.id };
        } else {
          steps.push({ ids: new Set([next.id]), step: next });
          if (steps.length > 10) steps.shift();
        }
        answering = false;
      }
      timer ??= setTimeout(flush, 50);
    },
    flush,
  };
}
