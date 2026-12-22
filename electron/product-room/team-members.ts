import { z } from 'zod';

const identity = z.string().trim().min(1).max(128);
const handle = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);
const label = z.string().trim().min(1).max(64).regex(/^[^\r\n]+$/);
const member = z.strictObject({
  id: identity, handle, name: label, role: label, aliases: z.array(label).max(16),
});
export type Member = z.infer<typeof member>;
export type Roster = Record<string, Member>;

export const roomRoster = z.record(handle, member).refine(members => {
  const list = Object.values(members);
  return list.length <= 6 && Object.hasOwn(members, 'main')
    && list.every(m => members[m.handle] === m)
    && new Set(list.map(m => m.id)).size === list.length;
});

export type MemberRecord = {
  id: string; workstreamId: string; handle: string; role: string; readOnly: boolean;
  archived?: string; lastOutcomeUnknown?: boolean; status: string;
};
export function canAddress(member: Member, record: MemberRecord | undefined, ws: string, main: string): boolean {
  return !!record && record.id === member.id && record.workstreamId === ws && !record.archived
    && record.readOnly === true && !record.lastOutcomeUnknown
    && (member.handle === 'main' ? record.id === main && record.role === 'orchestrator'
      : record.id !== main && record.handle === member.handle && record.role === 'task-agent');
}

// Keep internal member IDs on the host. Only public names, roles and handles go into the model input.
export const delegateList = z.array(member).max(5).refine(list =>
  list.every(m => m.handle !== 'main') &&
  new Set(list.map(m => m.id)).size === list.length &&
  new Set(list.map(m => m.handle)).size === list.length);

export function availableDelegates(
  members: Roster, ws: string, main: string, find: (id: string) => MemberRecord | undefined,
  busy: (id: string) => boolean,
): Member[] {
  return Object.values(roomRoster.parse(members)).filter(m => {
    if (m.handle === 'main' || busy(m.id)) return false;
    const record = find(m.id);
    return record?.status === 'idle' && canAddress(m, record, ws, main);
  });
}

const task = z.string().max(400).trim().min(1);
const suggested = z.strictObject({ handle, task });
export const boundAssignment = suggested.extend({ memberId: identity });
export type BoundAssignment = z.infer<typeof boundAssignment>;
export function bindAssignments(value: unknown, delegates: readonly Member[]): BoundAssignment[] {
  const result = z.array(suggested).max(delegates.length).safeParse(value);
  const ids = new Map(delegates.map(m => [m.handle, m.id]));
  if (!result.success || new Set(result.data.map(a => a.handle)).size !== result.data.length) {
    throw Error('分工内容无效或重复，请重新生成建议');
  }
  return result.data.map(({ handle, task }) => {
    const memberId = ids.get(handle);
    if (!memberId || handle === 'main') throw Error('分工对象不在本轮可选成员中，请重新生成建议');
    return { handle, task, memberId };
  });
}
