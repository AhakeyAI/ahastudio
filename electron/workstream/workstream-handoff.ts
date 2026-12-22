import { existsSync } from 'node:fs';
import { runGitCommand } from '../git/git-exec.js';
import type { WorkerTimelineSnapshot } from '../orchestration/worker-timeline.js';
import { paginateTranscript } from './workstream-transcript.js';
import type { WorkstreamAgent, WorkstreamTask } from './workstream-types.js';

/** Upper bound of a handoff `reason` (characters). */
export const HANDOFF_REASON_MAX_CHARS = 4_000;
/** UTF-8 budgets of the handoff brief sections. */
export const HANDOFF_TASK_NOTES_MAX_BYTES = 2 * 1024;
export const HANDOFF_GIT_MAX_BYTES = 3 * 1024;
export const HANDOFF_TRANSCRIPT_MAX_BYTES = 6 * 1024;
export const HANDOFF_TRANSCRIPT_TURNS = 3;
const GIT_TIMEOUT_MS = 10_000;

/** Keeps the first `maxBytes` UTF-8 bytes of `text`, never splitting a character. */
export function capUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let used = 0;
  let out = '';
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (used + size > maxBytes) break;
    used += size;
    out += ch;
  }
  return { text: out, truncated: true };
}

function capped(text: string, maxBytes: number): string {
  const result = capUtf8(text, maxBytes);
  return result.truncated ? `${result.text}\n…[truncated]` : result.text;
}

export interface HandoffGitSnapshot {
  /** False when the workspace is not a Git repository or git could not run. */
  available: boolean;
  status: string;
  diffStat: string;
  note?: string;
}

/**
 * Read-only `git status --short` and `git diff --stat HEAD` of the workspace, each capped. Never
 * fails: a missing folder, a non-Git folder or a git error degrades to `available: false`.
 */
export async function readHandoffGitSnapshot(cwd: string, maxBytes = HANDOFF_GIT_MAX_BYTES): Promise<HandoffGitSnapshot> {
  if (!cwd || !existsSync(cwd)) return { available: false, status: '', diffStat: '', note: '工作目录不存在' };
  const git = (args: string[]) => runGitCommand(['-c', 'core.quotepath=false', ...args], { cwd, readOnly: true, timeoutMs: GIT_TIMEOUT_MS, maxBytes: 256 * 1024 })
    .catch(() => null);
  const status = await git(['status', '--short', '--untracked-files=all']);
  if (!status || status.exitCode !== 0) return { available: false, status: '', diffStat: '', note: '不是 Git 工作区或 git 无法运行' };
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const stat = await git(['diff', '--stat', ...(head?.exitCode === 0 ? ['HEAD'] : [])]);
  return {
    available: true,
    status: capped(status.stdout.trimEnd(), maxBytes),
    diffStat: stat && stat.exitCode === 0 ? capped(stat.stdout.trimEnd(), maxBytes) : '',
  };
}

export interface HandoffBriefInput {
  agent: Pick<WorkstreamAgent, 'handle' | 'workspaceMode' | 'cwd' | 'worktreePath' | 'branch' | 'readOnly' | 'taskId'> & { lastTurnText?: string | null };
  fromCli: string;
  toCli: string;
  reason?: string | null;
  task?: Pick<WorkstreamTask, 'id' | 'title' | 'status' | 'notes'> | null;
  git?: HandoffGitSnapshot | null;
  timeline?: WorkerTimelineSnapshot | null;
  /** Messages queued for the old CLI that were never delivered (oldest first). */
  carried?: readonly string[];
}

/** The last turns of a conversation as bounded one-line entries. */
export function transcriptExcerpt(timeline: WorkerTimelineSnapshot | null | undefined): string[] {
  const page = paginateTranscript(timeline ?? null, { limitTurns: HANDOFF_TRANSCRIPT_TURNS, includeThinking: false, maxBytes: HANDOFF_TRANSCRIPT_MAX_BYTES });
  if (!page.turns.length) return ['（之前没有可用的回合记录）'];
  const lines: string[] = [];
  for (const turn of page.turns) {
    lines.push(`#### Turn ${turn.index + 1} [${turn.status}]`);
    lines.push(`Prompt: ${turn.prompt.replace(/\s+/g, ' ').slice(0, 600)}`);
    for (const item of turn.items) {
      switch (item.kind) {
        case 'message': lines.push(`- ${String(item.role)}: ${String(item.text).replace(/\s+/g, ' ').slice(0, 800)}`); break;
        case 'command': lines.push(`- command (${String(item.status)}${item.exitCode !== null && item.exitCode !== undefined ? `, exit ${String(item.exitCode)}` : ''}): ${String(item.command).slice(0, 200)}`); break;
        case 'file_change': lines.push(`- file_change: ${(item.files as Array<{ path: string; change: string }>).map((f) => `${f.change} ${f.path}`).join(', ').slice(0, 400)}`); break;
        case 'tool_call': lines.push(`- tool ${String(item.server ?? '')}/${String(item.tool)} (${String(item.status)})`); break;
        case 'notice': lines.push(`- notice: ${String(item.text).slice(0, 200)}`); break;
        default: break;
      }
    }
    if (turn.error) lines.push(`- error: ${turn.error.slice(0, 300)}`);
  }
  const body = capUtf8(lines.join('\n'), HANDOFF_TRANSCRIPT_MAX_BYTES);
  return [body.text, ...(body.truncated || page.truncated ? ['…[excerpt shortened]'] : [])];
}

/**
 * The host-built first brief of the incoming CLI (deterministic and bounded): handoff metadata,
 * task summary, the live Git state of the shared workspace, the last turns of the previous CLI,
 * and any messages that were still queued. `setup-notes/` is not repeated here: the incoming CLI's
 * preamble already carries it.
 */
export function buildHandoffBrief(input: HandoffBriefInput): string {
  const { agent } = input;
  const mode = agent.workspaceMode === 'worktree' ? 'worktree' : 'inherit';
  const lines: string[] = [
    `# CLI handoff for @${agent.handle}`,
    '',
    `You are taking over @${agent.handle}'s work from another CLI (${input.fromCli} → ${input.toCli}). Same agent, same task and same workspace; only the CLI changed and you start a fresh conversation. Continue from where it stopped: check the workspace state below before changing anything, and do not redo finished steps.`,
    '',
    '## Handoff',
    `- Agent: @${agent.handle}`,
    `- CLI: ${input.fromCli} → ${input.toCli}`,
    `- Workspace: ${mode} — ${agent.cwd}${agent.readOnly ? ' (read-only)' : ''}`,
    ...(mode === 'worktree' && agent.branch ? [`- Branch: ${agent.branch}`] : []),
    ...(input.reason ? [`- Reason: ${input.reason.trim()}`] : []),
  ];
  if (input.task || agent.taskId) {
    lines.push('', '## Task');
    if (input.task) {
      lines.push(`- ${input.task.id} [${input.task.status}] ${input.task.title}`);
      const notes = input.task.notes?.trim();
      if (notes) lines.push('', capped(notes, HANDOFF_TASK_NOTES_MAX_BYTES));
    } else {
      lines.push(`- ${agent.taskId} (read it with ReadTask)`);
    }
  }
  lines.push('', '## Workspace state (uncommitted changes are yours to continue)');
  if (input.git?.available) {
    lines.push('git status --short:', '```', input.git.status || '(clean)', '```');
    lines.push('git diff --stat:', '```', input.git.diffStat || '(no tracked changes)', '```');
  } else {
    lines.push(`(no Git snapshot: ${input.git?.note ?? 'not collected'})`);
  }
  const excerpt = transcriptExcerpt(input.timeline);
  lines.push('', `## Last ${HANDOFF_TRANSCRIPT_TURNS} turns of the previous CLI (excerpt)`, ...excerpt);
  const lastReply = agent.lastTurnText?.replace(/\s+/g, ' ').trim();
  // Some drivers record no message items, so the last reply may be missing from the excerpt.
  if (lastReply && !excerpt.some((line) => line.includes(lastReply.slice(0, 200)))) {
    lines.push(`Last reply of the previous CLI: ${capped(lastReply, 1024)}`);
  }
  const carried = input.carried ?? [];
  if (carried.length) {
    lines.push('', `## Queued instructions not yet delivered (${carried.length}, oldest first — handle them after reading the state above)`);
    // Never shortened: the brief is the only remaining copy of these instructions.
    lines.push(carried.map((m, i) => `(${i + 1}) ${m}`).join('\n\n'));
  }
  return lines.join('\n');
}
