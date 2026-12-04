import type { WorkerTimelineItem, WorkerTimelineSnapshot } from './worker-timeline.js';

/**
 * Host-curated digest of a Worker's process timeline for a handoff brief: the files it changed
 * recently, the commands that failed and the errors it hit. External tool arguments and bulky
 * output never enter it; every entry is redacted and size-capped, and the newest entries win the
 * character budget.
 */
export interface HandoffTimelineDigestOptions {
  redact: (text: string) => string;
  /** Only turns of these dispatches (the source lineage); absent keeps every turn. */
  dispatchIds?: ReadonlySet<string>;
  /** Working directory the paths are made relative to. */
  cwd?: string | null;
  maxChars?: number;
}

export const HANDOFF_TIMELINE_DIGEST_MAX_CHARS = 3_000;
const MAX_FILES = 20;
const COMMAND_HEAD = 200;
const OUTPUT_TAIL = 400;
const ERROR_TAIL = 300;
const OUTPUT_TAIL_LINES = 8;

function posixRelative(path: string, cwd: string | null | undefined): string {
  const slashed = path.replace(/\\/g, '/');
  const base = cwd?.replace(/\\/g, '/').replace(/\/+$/, '');
  if (base && slashed.toLowerCase().startsWith(`${base.toLowerCase()}/`)) return slashed.slice(base.length + 1);
  return slashed;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function head(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

function tail(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `…${trimmed.slice(trimmed.length - limit + 1)}`;
}

/** The last lines of a command's output, where the error usually is. */
function outputTail(text: string): string {
  const lines = tail(text, OUTPUT_TAIL).split(/\r?\n/).filter((line) => line.trim());
  return (lines.length > OUTPUT_TAIL_LINES ? ['…', ...lines.slice(-OUTPUT_TAIL_LINES)] : lines).join('\n');
}

function itemEntry(item: WorkerTimelineItem, redact: (text: string) => string): string | null {
  if (item.kind === 'command') {
    const failed = item.status === 'failed' || (item.exitCode !== null && item.exitCode !== 0);
    if (!failed) return null;
    const output = item.output.trim() ? `\n  ${outputTail(redact(item.output)).replace(/\n/g, '\n  ')}` : '';
    return `- Failed: \`${head(oneLine(redact(item.command)), COMMAND_HEAD)}\`${item.exitCode !== null ? ` (exit ${item.exitCode})` : ''}${output}`;
  }
  if (item.kind === 'tool_call') {
    // Only the tool's name and its error: arguments of external tools can be large or sensitive.
    if (item.status !== 'failed' && !item.error) return null;
    const name = [item.server, item.tool].filter(Boolean).join('.');
    return `- Tool ${head(oneLine(redact(name)), 80)} failed${item.error ? `: ${oneLine(tail(redact(item.error), ERROR_TAIL))}` : ''}`;
  }
  if (item.kind === 'notice' && item.level === 'error') {
    return `- Error: ${oneLine(tail(redact(item.text), ERROR_TAIL))}`;
  }
  return null;
}

export function curateHandoffTimeline(snapshot: WorkerTimelineSnapshot | null | undefined, options: HandoffTimelineDigestOptions): string {
  if (!snapshot) return '';
  const budget = options.maxChars ?? HANDOFF_TIMELINE_DIGEST_MAX_CHARS;
  const turns = snapshot.turns.filter((turn) => !options.dispatchIds || options.dispatchIds.has(turn.dispatchId));
  const files: string[] = [];
  const entries: string[] = [];
  for (const turn of turns) {
    for (const item of turn.items) {
      if (item.kind === 'file_change') {
        for (const file of item.files) {
          const path = posixRelative(options.redact(file.movePath ?? file.path), options.cwd);
          const at = files.indexOf(path);
          if (at >= 0) files.splice(at, 1);
          files.push(path);
        }
        continue;
      }
      const entry = itemEntry(item, options.redact);
      if (entry) entries.push(entry);
    }
    if (turn.error) entries.push(`- Turn error: ${oneLine(tail(options.redact(turn.error), ERROR_TAIL))}`);
  }
  const fileLine = files.length
    ? `Recently changed files: ${files.slice(-MAX_FILES).reverse().map((path) => head(path, 160)).join(', ')}`
    : '';
  let used = fileLine.length;
  // Newest entries first until the budget is spent, then back into chronological order.
  const kept: string[] = [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (used + entry.length + 1 > budget) break;
    kept.push(entry);
    used += entry.length + 1;
  }
  kept.reverse();
  const omitted = entries.length - kept.length;
  const lines = [
    ...(fileLine ? [fileLine] : []),
    ...(omitted > 0 ? [`- (${omitted} earlier failure${omitted === 1 ? '' : 's'} omitted)`] : []),
    ...kept,
  ];
  return lines.join('\n').slice(0, budget + 80);
}
