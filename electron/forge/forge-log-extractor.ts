// Cuts the useful part out of what GitHub keeps about a failed check. Pure text work: nothing here is read or stored.

export interface Annotation { path?: string; start_line?: number | null; annotation_level?: string | null; title?: string | null; message?: string | null }
export interface FailedStep { name: string; started_at: string | null; completed_at: string | null }

export interface CheckFailure {
  annotations: Annotation[];
  /** What a service other than GitHub Actions wrote about its check. */
  report: string;
  steps: FailedStep[];
  /** The end of the job's log; `cut` when it was longer. */
  log: { text: string; cut: boolean } | null;
  logMissing: boolean;
  forbidden: boolean;
}

export const LOG_BYTES = 16 * 1024;
const MAX_ANNOTATIONS = 20;
const ANNOTATION_BYTES = 1024;

// CSI and OSC sequences, then what is left of single-character escapes.
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const STAMPED = /^\ufeff?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?Z ?/;

export function plainText(text: string): string {
  return text.replace(ANSI, '').replace(/\r\n?/g, '\n').replace(CONTROL, '');
}

/** At most `max` bytes from the start, never half a character. */
export function headBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return text;
  let end = Math.max(0, max);
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return bytes.toString('utf8', 0, end);
}

/** At most `max` bytes from the end, never half a character. */
export function tailBytes(text: string, max: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= max) return text;
  let start = bytes.length - Math.max(0, max);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  return bytes.toString('utf8', start);
}

/**
 * The lines of the failed steps up to their last reported error, without timestamps and colors. A job log has no
 * step marks, only a time per line, so the times of the steps say which lines are theirs.
 */
export function failedLog({ log, steps }: Pick<CheckFailure, 'log' | 'steps'>): string {
  if (!log) return '';
  const lines = log.text.split(/\r?\n/);
  // The first line of a cut log is only half there.
  if (log.cut) lines.shift();
  const spans = steps.flatMap(({ started_at: from, completed_at: to }) => from && to ? [[from.slice(0, 19), to.slice(0, 19)]] : []);
  let inside = spans.length === 0;
  const picked = lines.filter(line => {
    const at = STAMPED.exec(line)?.[1];
    // A line without a time continues the one before it.
    if (at && spans.length) inside = spans.some(([from, to]) => at >= from && at <= to);
    return inside;
  });
  const chosen = picked.some(line => line.trim()) ? picked : lines;
  const text = chosen.map(line => plainText(line.replace(STAMPED, '')));
  const last = text.reduce((found, line, index) => (line.startsWith('##[error]') ? index : found), -1);
  // Step times are whole seconds, so the end of the step before can share the first one.
  const first = spans.length === 1 && picked === chosen && last >= 0
    ? chosen.reduce((found, line, index) => (index < last && text[index].startsWith('##[group]Run ') && STAMPED.exec(line)?.[1] === spans[0][0] ? index : found), 0) : 0;
  return (last < 0 ? text : text.slice(first, last + 1))
    .filter(line => line !== '##[endgroup]').map(line => line.replace(/^##\[(?:group|command)\]/, '').replace(/^##\[error\]/, 'Error: ')).join('\n').trim();
}

/**
 * Everything known about one failure in at most `max` bytes. The annotations come whole and the log fills the rest
 * from its end. `redact` runs before anything is cut, so a cut never leaves half a credential behind.
 */
export function describeFailure(failure: CheckFailure, max: number, redact: (text: string) => string): { text: string; cut: boolean } {
  const annotations = failure.annotations.filter(({ message, annotation_level: level }) =>
    // This one only repeats that the step failed.
    message && level !== 'notice' && level !== 'warning' && !/^Process completed with exit code \d+\.?$/.test(message.trim()));
  const notes = annotations.slice(0, MAX_ANNOTATIONS).map(({ path, start_line: line, title, message }) =>
    headBytes(redact(plainText(`- ${path ? `${path}${line ? `:${line}` : ''} ` : ''}${title ? `${title}: ` : ''}${message}`)), ANNOTATION_BYTES));
  const facts = [
    failure.steps.length ? `失败的步骤：${failure.steps.map(({ name }) => redact(plainText(name))).join('、')}` : '',
    notes.length ? `标注：\n${notes.join('\n')}` : '',
    annotations.length > notes.length ? `（另有 ${annotations.length - notes.length} 条标注未列出）` : '',
    failure.report ? redact(plainText(failure.report)) : '',
  ].filter(Boolean).join('\n');
  const head = headBytes(facts, max);
  const log = redact(failedLog(failure));
  const room = max - Buffer.byteLength(head) - 64;
  if (!log || room < 200) return { text: head, cut: head !== facts || Boolean(log) };
  const kept = tailBytes(log, room);
  const cut = kept !== log;
  return { text: [head, cut ? '日志（只含末尾）：' : '日志：', kept].filter(Boolean).join('\n'), cut: cut || head !== facts };
}
