import type { WorkerTimelineItem, WorkerTimelineItemStatus } from '../orchestration/worker-timeline.js';
import { sensitiveText } from '../artifacts/probe-guard.js';
import type { Job, Message } from './room-turn.js';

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
// Timeline updates are cumulative, but may stop halfway through a shell word.
// Consume adjacent quoted/unquoted pieces and escapes, including an open tail.
function wordEnd(text: string, start: number, quote: string) {
  let i = start;
  for (; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote !== "'") i++;
    else if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (/[\s;&|<>]/.test(c)) break;
  }
  return Math.min(i, text.length);
}

// Group 1, if set, is the opening quote of a whole assignment or header.
function maskWords(text: string, prefix: RegExp, legacy: boolean) {
  let clean = '';
  let offset = 0;
  for (let match; (match = prefix.exec(text)); ) {
    let start = prefix.lastIndex;
    let quote = match[1] ?? '';
    // Quoting just the flag ('--user' value) still leaves the value outside.
    if (quote && text[start] === quote && /[-\w]$/.test(match[0])) {
      start++;
      quote = '';
      if (text[start] === '=') start++;
      while (/\s/.test(text[start] ?? '')) start++;
    }
    // Old rows could flatten one argv value into several words, even
    // retaining the tail after a previous "***". No safe end is known.
    const end = legacy ? text.length : wordEnd(text, start, quote);
    clean += text.slice(offset, start);
    if (end > start) {
      clean += '***';
      if (quote && text.slice(start, end).includes(quote)) clean += quote;
    }
    offset = prefix.lastIndex = end;
  }
  return clean + text.slice(offset);
}

export function redactCommand(raw: string, legacy = false) {
  // Shell continuations disappear before tokenization. In particular, the
  // indentation that follows one is not the end of a credential value.
  const joined = raw.replace(/\\\r?\n/g, '');
  // Until the authority is complete even a numeric suffix can be a password.
  let text = joined.replace(/(https?:\/\/[^\s/:@"']+:)([^\s/]*)/gi, (all, prefix, authority, at) => {
    const separator = authority.lastIndexOf('@');
    if (separator < 0 && /^\d+$/.test(authority) && at + all.length < joined.length) return all;
    return prefix + '***' + (separator < 0 ? '' : authority.slice(separator));
  });
  text = maskWords(text, /(["']?)\b(?:Authorization\s*:\s*(?:Bearer|Basic|Token)|Bearer)\s+/gi, legacy);
  const flag =
    /(?:--?(?:proxy-user|user|auth|token|api-key|apikey|password|passwd|pwd|secret|cookie|credential|u)(?=$|[\s="'])|-u)(?:\s*=\s*|\s+)?/;
  const key =
    /\w*(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PWD|CREDENTIAL|COOKIE|PRIVATE_KEY)["']?\s*[=:]\s*/;
  text = maskWords(
    text,
    new RegExp(String.raw`(?:^|[\s;&|?{,=(])(["']?)(?:${flag.source}|${key.source})`, 'gi'),
    legacy,
  );
  text = text.replace(/\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|eyJ)[\w./+=~-]+/g, '***');
  const clean = text.trim().replace(/\s+/g, ' ');
  // A legacy activity may consist solely of a curl user:password argument.
  if (/^[\w.-]+:[^/\s]+$/.test(clean) && !clean.endsWith(':***')) return '***';
  return clean.length > 110 ? clean.slice(0, 109) + '…' : clean;
}

const hidden = '〔敏感内容已隐藏〕';
export function publicText(value: string) {
  return sensitiveText(value) ||
    /(?:https?:\/\/[^\s/]+:[^\s/]+@|--?(?:auth|pwd|cookie|credential|pass)\b|\b(?:pwd|cookie|credential)\s*[=:])/i.test(
      value,
    )
    ? hidden
    : value;
}

function activity(item: WorkerTimelineItem): Activity | undefined {
  let detail;
  switch (item.kind) {
    case 'reasoning':
      detail = item.summary?.trim().split(/\r?\n/, 1)[0] ?? '';
      break;
    case 'command':
      detail = redactCommand(item.command);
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
  const clean =
    item.kind === 'command'
      ? detail
      : publicText(detail || '')
          .replace(/\s+/g, ' ')
          .trim();
  return {
    id: item.id,
    kind: item.kind,
    status: item.status,
    label: labels[item.kind],
    detail: item.kind !== 'command' && clean.length > 100 ? clean.slice(0, 99) + '…' : clean,
  };
}

// Hold a possible delegation envelope from the very first brace or partial
// Markdown fence, before the assignments field can be recognized.
function envelopeStart(text: string) {
  // Leave ordinary inline code, stylesheets and Markdown streamable.
  return text.search(/\{\s*(?:"|$)|(?:^|\n)\s*`{1,3}(?:j(?:s(?:o(?:n)?)?)?)?\s*$|`{3}json\b/i);
}
export function finalReply(raw: string) {
  const text = publicText(raw);
  const start = envelopeStart(text);
  if (start < 0) return { text };
  const json = text
    .slice(start)
    .trim()
    .replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}\s*$/gi, '');
  try {
    const value = JSON.parse(json);
    if (value && (Object.hasOwn(value, 'assignments') || Object.hasOwn(value, 'answer'))) {
      const answer = typeof value.answer === 'string' ? value.answer.trim() : '';
      return {
        text: answer || '分工方案已整理',
        assignments: Array.isArray(value.assignments) ? value.assignments : undefined,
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
    const text = publicText(start < 0 ? raw : raw.slice(0, start).trimEnd());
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
    if (activities.some((step) => step.kind === 'command')) job.commandFormat = 'quoted-argv';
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
