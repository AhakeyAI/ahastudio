import { z } from 'zod';
import type { Evidence, FocusItem, LineSelection } from './evidence.js';
import type { DiscussionFocus, DiscussionThread, SourceContextManager } from './source-context.js';
import { evidenceReadArgs, prepareSourceRanges, type RangeGrant } from './source-ranges.js';
import { containsCredential } from './credential-guard.js';

function schema(name: string, description: string, properties: Record<string, unknown> = {}) {
  return { type: 'function', name, description, deferLoading: false,
    inputSchema: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } };
}

export const specs = [
  schema('room_focus', '读取本轮选区的可见控件、相对坐标和项目位置。'),
  schema('room_find_evidence', '按关键词搜索本轮获准查看的代码目录。用空字符串取最相关的条目。', { query: {type:'string'} }),
  schema('room_read_evidence', '按目录中的 id 读取最多 4 段代码。不得传入路径。', { ids: { type: 'array', items: {type:'string'} } }),
];

// Legacy imported conversations have no delivery field or job list. If a
// receipt is present, require a confirmed outcome for every contributing job.
const confirmed = z.object({
  status:z.literal('complete'), stale:z.literal(false).optional(), unknown:z.literal(false).optional(),
  delivery:z.literal('accepted').optional(),
});
const completed = confirmed.extend({jobs:z.array(confirmed).optional()});
function usableAdvice(turn: DiscussionThread['turns'][number]): boolean {
  return !!turn.answer?.trim() && completed.safeParse(turn).success &&
    !containsCredential(turn.question) && !containsCredential(turn.answer);
}

export function briefing(room: DiscussionThread, buildId: string) {
  const relevant = room.turns.filter(t => !t.buildId || t.buildId === buildId);
  const done = relevant.filter(usableAdvice);
  if (!done.length) return;
  return {
    ...(done.some(t => !t.buildId) ? {scope:'包含版本未知的历史讨论，仅供参考，当前实现需重新核实'} : {}),
    goal: done[0].question.slice(0, 160),
    pinned: done.filter(t => t.pin).slice(-6).map(t => [t.question.slice(0, 120), t.answer?.slice(0, 180)]),
    latest: done.slice(-3).map(t => [t.label?.slice(0, 65), t.question.slice(0, 140), t.answer?.slice(0, 250)]),
    unresolved: relevant.filter(t => ['interrupted','failed'].includes(t.status) && !containsCredential(t.question)).slice(-2).map(t => t.question.slice(0, 100)),
  };
}

const compact = (e: Evidence) => ({ id: e.id, file: e.file, code: e.code });
const size = (value: unknown) => JSON.stringify(value).length;
const focusArgs = z.strictObject({});
const queryArgs = z.strictObject({query: z.string()});
type Metadata = {
  focusRef: string;
  scene: string;
  fileRange?: LineSelection;
  fileEvidenceId?: string;
  version?: string;
  candidates?: Pick<FocusItem,'id'|'label'|'x'|'y'|'selected'>[];
  replyTo?: {turnId:string; sourceBuildId:string|null; usage:string; user: string; assistant?: string};
  recovery?: ReturnType<typeof briefing>;
  sourceAccess?: false;
  evidence?: ReturnType<typeof compact>[];
};

// The plan and its read budget are local to one member turn. Raw source is not
// a tool parameter. Ordinary reads only return numbered excerpts.
export function plan(room: DiscussionThread, focus: DiscussionFocus, question: string, replyTo: string | null | undefined,
  enabled: boolean, manager: SourceContextManager, writable = false) {
  const s = room.session;
  const recovering = !!s.recover || !s.threadId || (!!s.build && s.build !== focus.buildId) ||
    (s.tokens?.ratio ?? 0) >= 0.78 || (!s.tokens && s.volume >= 50_000);
  const decision = manager.decide(room, focus, question, enabled, recovering);
  const {intent, reason, allowed: withCode, same, fingerprint} = decision;
  // Explicit file selections and alternate evidence providers may bypass the
  // index. Filter before any preview, ranking, deduplication or tool lookup.
  const entries = Object.freeze(decision.entries
    .filter(e => !containsCredential(e.code.replace(/^\d+ /gm,'')))
    .map(e => Object.freeze({...e})));
  if (intent==='file' && entries.length!==1) throw Error('所选源码包含疑似凭据，请重新选择安全的行');
  const candidates = focus.items.map(({id, label, x, y, selected}) => ({id, label, x, y, selected}));
  const locations = focus.items.map(item => withCode ? item.locations?.[0] : undefined);
  const deep = intent === 'style' || intent === 'implementation';
  const sent = new Set(recovering ? [] : s.delivered);
  const known = entries.filter(e => sent.has(e.id));
  const available = entries.filter(e => !sent.has(e.id));
  const parent = room.turns.find(t => t.id === replyTo);
  const meta: Metadata = {focusRef: focus.token, scene: room.kind};
  if (intent === 'file') {
    const {file, start, end, id} = entries[0];
    meta.fileRange = {file, start, end};
    meta.fileEvidenceId = id;
  }
  if (manager.buildId) meta.version = manager.buildId.slice(0, 8);
  if (!same) meta.candidates = candidates;
  if (parent && usableAdvice(parent)) meta.replyTo = {
    turnId:parent.id, sourceBuildId:parent.buildId || null,
    usage:parent.buildId && parent.buildId===focus.buildId ? '当前版本的历史讨论' :
      '其他版本或版本未知的历史意见，仅供参考，当前版本需重新取证',
    user:parent.question.slice(0,250), assistant:parent.answer?.slice(0,420),
  };
  if (recovering) meta.recovery = briefing(room, focus.buildId);
  if (!withCode && !writable) meta.sourceAccess = false;
  const immediate: Evidence[] = [];
  const repeated = same && room.turns.some(t => t.focusRef === focus.token &&
    t.generation === s.generation && t.withCode === enabled && t.question === question && usableAdvice(t));
  const follow = same && !deep && known.length > 0;
  const budget = deep ? 4800 : 2000;
  for (const e of available) {
    // Explicit file selections were already size-checked. Preserve complete lines.
    if (intent === 'file') { immediate.push(e); break; }
    if (repeated || intent === 'continuation') break;
    if (follow && (e.score < 14 || immediate.length >= 2)) continue;
    if (follow && /几[个张]|最多|多少/.test(question) && known.some(k => /\.max\(|Math\.min\(/.test(k.code))) continue;
    if (size({...meta, evidence: [...immediate,e].map(compact)}) + question.length <= budget) immediate.push(e);
    if (immediate.length >= (deep ? 10 : 5)) break;
  }
  const delivered = new Map(immediate.map(e => [e.id, e]));
  if (immediate.length) meta.evidence = immediate.map(compact);
  const context = JSON.stringify(meta);
  let calls = 0, chars = 0;
  const toolBudget = deep ? 12000 : 5400;
  function read(name: string, args: unknown) {
    if (++calls > 8) throw Error('工具次数已用完');
    let value: unknown;
    const newRows: Evidence[] = [];
    if (name === 'room_focus' && focusArgs.safeParse(args).success) {
      value = {focusRef: meta.focusRef, items: candidates.map((c,i) => ({...c, at: locations[i]})),
        ...(meta.fileRange ? {fileRange: meta.fileRange} : {})};
    } else if (name === 'room_find_evidence' && withCode) {
      const result = queryArgs.safeParse(args);
      if (!result.success) throw Error('请求不在授权范围内');
      const words = result.data.query.toLowerCase().slice(0, 100).split(/\s+/).filter(Boolean);
      value = entries.map(e => ({
        id: e.id, file: e.file, line: e.line, seen: sent.has(e.id) || delivered.has(e.id),
        matches: words.filter(w => (e.file + ' ' + e.code).toLowerCase().includes(w)).length,
      })).sort((a,b) => b.matches - a.matches || Number(a.seen) - Number(b.seen)).slice(0, 9);
    } else if (name === 'room_read_evidence' && withCode) {
      const result = evidenceReadArgs.safeParse(args);
      if (!result.success) throw Error('请求不在授权范围内');
      value = [...new Set(result.data.ids)].map(id => {
        const row = entries.find(e => e.id === id);
        if (!row) throw Error('无此证据');
        if (delivered.has(id) || sent.has(id)) return {id, alreadyInContext: true};
        newRows.push(row);
        return compact(row);
      });
    } else throw Error('请求不在授权范围内');
    const length = size(value);
    if (chars + length > toolBudget) throw Error('本轮已达到预算');
    chars += length;
    for (const e of newRows) delivered.set(e.id, e);
    return value;
  }
  const sendImage = intent !== 'file' && !same && !!focus.image;
  const binding = {kind: room.kind, threadId: room.id, buildId: manager.buildId, focusRef: focus.token};
  return {
    context, read, entries, immediate, known, fingerprint, sendImage, delivered,
    stats: () => ({chars: context.length + question.length, images: Number(sendImage), reused: known.length,
      codeCount: delivered.size, calls, toolChars: chars, intent, reason}),
    preview: () => ({context: meta, reason, image: sendImage, stats: {chars: context.length + question.length, reused: known.length},
      initial: immediate, optional: available.filter(e => !delivered.has(e.id))}),
    // C1 proposal host only. Neither the prompt nor the B2 tool dispatcher has
    // access to this branch. The caller must supply fresh, explicit approval.
    prepareRangeRead(grant: RangeGrant) {
      if (!withCode || !binding.buildId) throw Error('本轮未开放原文读取');
      const reader = prepareSourceRanges({...binding, buildId: binding.buildId}, entries, grant);
      return {...reader, specs};
    },
  };
}
