import { z } from 'zod';
import { bindAssignments, delegateList, type Member } from './team-members.js';

type Focus = { token: string; items: ReadonlyArray<{ id: string }> };
type Evidence = { has(id: string): boolean };
const targets = (focus: Focus) => ['selection', ...focus.items.map(item => item.id)];
const reply = z.strictObject({
  focusRef: z.string().min(1), targetId: z.string().min(1),
  answer: z.string().max(6000).trim().min(1), say: z.string().max(500).trim().min(1),
  references: z.array(z.string().min(1).max(256)).max(256),
  assignments: z.unknown().optional(),
});

// Use only the JSON Schema subset accepted by the provider. Length, uniqueness and
// binding checks are host-side and apply even when a provider ignores outputSchema.
export function replySchema(focus: Focus, candidates: Member[] = []) {
  const handles = delegateList.parse(candidates).map(m => m.handle);
  const properties = {
    focusRef: { type: 'string', enum: [focus.token] },
    targetId: { type: 'string', enum: targets(focus) },
    answer: { type: 'string' }, say: { type: 'string' },
    references: { type: 'array', items: { type: 'string' } },
    ...(handles.length ? {
      assignments: {
        type: 'array', items: {
          type: 'object', additionalProperties: false, required: ['handle', 'task'],
          properties: { handle: { type: 'string', enum: handles }, task: { type: 'string' } },
        },
      },
    } : {}),
  };
  return { type: 'object', additionalProperties: false, required: Object.keys(properties), properties };
}

export function parseReply(text: string, focus: Focus, allowed: Evidence, candidates: Member[] = []) {
  const delegates = delegateList.parse(candidates);
  let payload: unknown;
  try { payload = JSON.parse(text); }
  catch { throw Error('只读助手未返回有效的结构化结果，请重试'); }
  const parsed = reply.safeParse(payload);
  if (!parsed.success || parsed.data.focusRef !== focus.token || !targets(focus).includes(parsed.data.targetId))
    throw Error('返回结果与当前选区不匹配，请重试');
  const { targetId, answer, say, references } = parsed.data;
  const refs = [...new Set(references)].filter(id => allowed.has(id));
  const assignments = bindAssignments(parsed.data.assignments ?? [], delegates);
  return { targetId, answer, say, refs, ...(assignments.length ? { assignments } : {}) };
}
