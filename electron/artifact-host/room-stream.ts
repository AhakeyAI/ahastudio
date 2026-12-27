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

function activity(item: WorkerTimelineItem): Activity | undefined {
  let detail;
  switch (item.kind) {
    case 'reasoning':
      detail = item.summary?.trim().split(/\r?\n/, 1)[0] ?? '';
      break;
    case 'command':
      detail = item.command;
      break;
    case 'file_change':
      detail = item.files.map((file) => file.path).join('、');
      break;
    case 'tool_call':
      detail = [item.tool, item.progress].filter(Boolean).join(' · ');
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
    label: labels[item.kind],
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
  const steps = new Map<string, WorkerTimelineItem>();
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
    const activities = [...steps.values()].flatMap((item) => activity(item) ?? []);
    const last = activities.at(-1);
    const progress =
      start >= 0
        ? '正在整理分工方案'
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
      } else if (Object.hasOwn(labels, item.kind)) {
        steps.delete(item.id);
        steps.set(item.id, item);
        if (steps.size > 10) steps.delete(steps.keys().next().value!);
        answering = false;
      } else return;
      timer ??= setTimeout(flush, 50);
    },
    flush,
  };
}
