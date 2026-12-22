import { z } from 'zod';
import { boundAssignment, roomRoster, type Member, type BoundAssignment } from './team-members.js';
import type { Catalog } from './catalog.js';
import type { History } from './history.js';
import type { SourceContextManager } from './source-context.js';
import { route, isStop, type Destination } from './routing.js';

type Scene = { buildId: string; viewKey: string; documentId: string; focusRef: string; withCode: boolean };
export type Submission = Parameters<History['begin']>[1] & {
  viewKey: string; documentId: string; withCode: boolean; manager?: SourceContextManager;
  materials?: { name: string; raw?: Buffer; text?: string; ext?: string }[];
};
type Diagnostics = {
  stats?: unknown; generation?: number; threadId?: string; delivery?: string; error?: string;
  targetId?: string; maintenance?: string; evidenceSent?: {inline: string[]; requested: string[]};
  providerTurn?: string; painted?: boolean; review?: {taskId: string; memberId: string; answer?: string};
};
export type Job = Diagnostics & SceneFields & {
  id: string; traceId?: string; memberId: string; name: string; handle: string; role: string; taskId: string;
  status: string; revision: number; answer?: string; refs?: string[]; say?: string;
  receipt: string; updated: number; queued?: string; queueId?: string;
  unknown?: boolean; delegated?: string; stale?: boolean; resumed?: string; updates?: string[];
  team?: ReturnType<typeof teamBrief>['team'] & {previous?: string[]};
  assignments?: BoundAssignment[]; assignmentRevision?: number;
};
type SceneFields = Pick<Scene, 'focusRef' | 'buildId' | 'withCode'> & {label: string; question: string; replyTo?: string};
type Intervention = { memberId: string; name: string; confirmed?: boolean; receipt: string; taskId: string; revision: number };
export type Turn = Scene & SceneFields & Diagnostics & {
  id: string; seq: number; time: number; workstreamId: string; productId: string; status: string;
  jobs?: Job[]; answer?: string; action?: Intervention; stale?: boolean;
  materials?: {name: string; image: boolean}[]; transferredFrom?: string; continued?: boolean; previous?: string[];
};
export type ControlTurn = Turn & {action: Intervention};
export type Product = ReturnType<Catalog['product']>;
type Saved = ReturnType<History['create']>;
export type Child = Pick<Saved, 'id'|'kind'|'session'|'sessions'|'evidence'> & {turns: Job[]};
export type Topic = Pick<Saved, 'id'|'kind'|'session'|'sessions'|'evidence'|'created'|'updated'|'focuses'|'version'>
  & {turns: Turn[]; threads?: Record<string, Child>; draft?: {id: string; text: string}};
export type Options = {
  to?: string; delegate?: string; resume?: string; jobId?: string; taskId?: string;
  mode?: 'queue' | 'steer'; drop?: string; source?: string; review?: boolean;
};
type Part = Destination & { proposal?: Job; prior?: Job };
type Active = {
  r: Topic; turn: Turn; pending?: unknown; stopping?: boolean; queue?: { turn: Turn };
  job: Job; runner?: { pilot?: { currentTurnId?: string } };
};

function sameScene(turn: Scene, input: Submission): boolean {
  return turn.buildId === input.focus.buildId && turn.viewKey === input.viewKey
    && turn.documentId === input.documentId && turn.focusRef === input.focus.token
    && turn.withCode === input.withCode;
}

export function resolveRecipients(product: Product, topic: Topic, input: Submission, opts: Options): Part[] {
  const roster = roomRoster.parse(product.members);
  if (product.id !== topic.kind || roster.main.id !== product.main) throw Error('讨论室绑定已失效');
  if (opts.delegate) {
    const turn = topic.turns.find(t => t.id === opts.delegate);
    const job = turn?.jobs?.find(j => j.memberId === product.main);
    if (opts.resume || opts.to || !turn || !sameScene(turn, input) || turn.stale || turn.status !== 'complete'
        || turn.workstreamId !== product.ws || turn.productId !== product.id || job?.handle !== 'main'
        || job.status !== 'complete' || job.stale || job.delegated || job.unknown || job.revision !== job.assignmentRevision)
      throw Error('分工建议已失效，请重新确认');
    const parsed = z.array(boundAssignment).min(1).max(5).safeParse(job.assignments);
    if (!parsed.success || new Set(parsed.data.map(a => a.memberId)).size !== parsed.data.length)
      throw Error('分工建议已失效，请重新确认');
    return parsed.data.map(({handle, memberId, task}) => {
      const member = Object.hasOwn(roster, handle) && roster[handle];
      if (!member || handle === 'main' || member.id !== memberId || isStop(task))
        throw Error('分工对象或任务已变化，请重新确认');
      return { member, question: task, proposal: job };
    });
  }
  if (opts.resume) {
    const prior = topic.turns.flatMap(t => t.jobs ?? []).find(j => j.id === opts.resume);
    const member = Object.values(roster).find(m => m.id === opts.to);
    if (!prior || prior.status !== 'cancelled' || prior.resumed || !member || prior.buildId !== input.focus.buildId
        || (prior.focusRef !== 'unselected' && !input.focus.items.length))
      throw Error('请切回原版本并选好要继续的区域');
    return [{ member, question: [prior.question, ...(prior.updates ?? [])].join('\n'), prior }];
  }
  return route(roster, input.question, opts.to);
}

// Decide and validate the entire batch before creating a turn, task or pilot.
export function decideSubmission(
  parts: Part[], live: ReadonlyMap<string, Active>, topic: Topic, input: Submission, opts: Options,
): 'start' | 'stop' | 'queue' | 'steer' {
  if (!parts.length || new Set(parts.map(p => p.member.id)).size !== parts.length)
    throw Error('请逐项指定不同成员');
  const run = live.get(parts[0].member.id);
  const stopping = parts.length === 1 && isStop(parts[0].question);
  if (parts.length > 1 && parts.some(part => isStop(part.question))) throw Error('请单独指定要停止的任务');
  if (parts.some(p => live.has(p.member.id)) && (parts.length > 1 || opts.delegate || opts.resume))
    throw Error('成员正在工作，请先完成或停止现有任务');
  if ((opts.taskId || opts.jobId) && (!run || run.job.taskId !== opts.taskId || run.job.id !== opts.jobId))
    throw Error('任务已变化，未发送干预');
  if (!run) {
    if (parts.length + live.size > 6) throw Error('已有多间房在工作，请稍后再试');
    if (stopping) throw Error('该成员没有正在进行的任务');
    return 'start';
  }
  if (input.materials?.length && (stopping || opts.mode !== 'queue')) throw Error('发送附件请等待该成员完成，或选择排队');
  if (run.r !== topic || run.pending || run.stopping) throw Error('该成员正在处理其他请求，请稍后');
  if (run.job.unknown && !stopping) throw Error('上次送达未知，请先核对回报');
  if (run.queue && (!stopping || opts.drop !== run.queue.turn.id))
    throw Error('已有排队要求「' + run.queue.turn.question + '」。如需停止，请从任务卡确认丢弃。');
  if (stopping) return 'stop';
  if (!sameScene(run.turn, input)) throw Error('选区或权限已变化，请先停止原任务再发送');
  return opts.mode === 'queue' || run.job.delivery !== 'accepted' || !run.runner?.pilot?.currentTurnId ? 'queue' : 'steer';
}

// Share only the latest public, completed answer per colleague from this build.
// A newer pending/unknown update supersedes an older answer even before completion.
export function teamBrief(topic: Topic, turn: Turn, job: Job, candidates: Member[]) {
  const other = topic.turns.filter(t => t !== turn && t.buildId === turn.buildId);
  const latest = new Map<string, { message: string; job: Job }>();
  const constraints = new Map<string, (string | number)[]>();
  for (const item of other) {
    for (const j of item.jobs ?? []) {
      if (j.memberId !== job.memberId) latest.set(j.memberId, { message: item.id, job: j });
    }
    const a = item.action;
    if (a?.confirmed) constraints.set(a.memberId, [a.name, item.question.slice(0, 140), a.receipt, a.taskId, a.revision]);
  }
  const reports = [...latest.values()].flatMap(({ message, job: j }) =>
    !j.answer || j.status !== 'complete' || j.stale || j.unknown ? [] : [{
      message, task: j.taskId, revision: j.revision, member: j.name,
      question: j.question.slice(0, 90), answer: j.answer.slice(0, 280),
    }]);
  const changes = [...constraints.values()];
  const cited = other.find(t => t.id === turn.replyTo && t.status === 'complete' && !t.stale && !t.jobs?.some(j => j.stale || j.unknown));
  return {
    sources: reports.map(({ message, task, revision, member }) => ({ message, task, revision, member })),
    team: {
      handle: job.handle, name: job.name, role: job.role, revision: job.revision,
      ...(job.handle === 'main' ? { delegates: candidates.map(({ handle, name, role }) => ({ handle, name, role })) } : {}),
      ...(reports.length ? { reports } : {}), ...(changes.length ? { changes } : {}),
      ...(cited && job.handle !== 'main' ? { reference: cited.answer?.slice(0, 500) } : {}),
    },
  };
}

export function aggregateReplies(jobs: Job[]) {
  const replies = jobs.filter(j => j.answer);
  return {
    status: jobs.some(j => j.status === 'pending') ? 'pending' : replies.length ? 'complete' : jobs[0].status,
    answer: replies.map(j => jobs.length > 1 ? j.name + ' · ' + j.answer : j.answer).join('\n\n'),
    refs: [...new Set(replies.flatMap(j => j.refs ?? []))],
    say: replies.map(j => j.say).join('。'),
    stale: jobs.some(j => j.stale),
  };
}
