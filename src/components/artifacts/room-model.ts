import type { RoomPermissionTier } from '../../../electron/artifacts/room-config';
import type { AgentSessionInfo, WorkerTimelineItem } from '../../types';
import type { RoomEngineIssue } from '../../../electron/artifacts/room-model-state';

export type Member = { id: string; name: string; role: string; handle: string; aliases: string[]; working: boolean };
// Keep the grammar in step with room-routing.ts. Only the host can validate or dispatch.
// Preserve raw offsets for the caret. Normalize names, never the words after an alias.
const reference =
  /^(?:说的|说得|说过|的|刚|之前|提的|提出|认为|觉得|上次|建议的|那边|好像|是不是|做得|讲的|和我的|建议是|有没有|已经|会不会)/;
const request =
  /^(?:看|核|审|查|评|帮|请|分析|负责|算|来|你|先|再|给|设计|检查|验证|测试|处理|确认|继续|停止|暂停|停一下|取消|整理|解释|对比|做|改)/;
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
export function draftRecipients(list: Omit<Member, 'working'>[], text: string, target?: string) {
  const names = list.flatMap(m => [m.name, m.handle, ...m.aliases,
    ...(['main','design','dev'].includes(m.id) ? [m.role] : [])]
    .map(name => ({ id: m.id, alias: normalize(name) }))).sort((a,b) => b.alias.length - a.alias.length);
  const match = (phrase: string) => {
    const value = normalize(phrase);
    const hit = names.find(({alias}) => value.startsWith(alias)
      && (!/^[a-z0-9-]+$/.test(alias) || !/^[a-z0-9-]/.test(value.slice(alias.length))));
    return hit && !names.some(m => m.alias === hit.alias && m.id !== hit.id) ? hit : undefined;
  };
  const quotes: Record<string,string> = { '“':'”', '「':'」', '『':'』', '"':'"', "'":"'" };
  const recipients: { id: string; start: number; end: number; body: number }[] = [];
  let quote: string | undefined, start = 0;
  for (let end = 0; end <= text.length; end++) {
    const ch = text[end];
    if (quote && ch) { if (ch === quote) quote = undefined; continue; }
    quote = quotes[ch];
    if (ch && !/[，,。；;！!\n]/u.test(ch)) continue;
    const raw = text.slice(start, end).trimEnd();
    const vocative = raw.trimStart().replace(/^(?:请让|麻烦|请|让|然后让|再请)\s*/, '');
    const explicit = /^[@＠]/.test(vocative);
    const phrase = explicit ? vocative.slice(1).trimStart() : vocative;
    const who = match(phrase);
    if (who) {
      const rest = phrase.slice(who.alias.length);
      if (explicit || (!reference.test(rest) && (!rest || request.test(rest) || /^[\s:：]/.test(rest)))) {
        recipients.push({ id: who.id, start, end, body: start + raw.length - rest.length });
        // Include parallel imperatives even when the caret is in the first one.
        const offset = start + raw.length - phrase.length;
        if (request.test(rest)) for (let i = who.alias.length + 1; i < phrase.length; i++) {
          const next = match(phrase.slice(i));
          if (next && request.test(phrase.slice(i + next.alias.length))) {
            recipients[recipients.length - 1].end = offset + i - 1;
            recipients.push({ id: next.id, start: offset + i, end, body: offset + i + next.alias.length });
            i += next.alias.length;
          }
        }
      }
    }
    start = end + 1;
  }
  if (recipients.length) return recipients;
  const id = !/[@＠]/.test(text) && target && list.some(m => m.id === target) ? target : 'main';
  return [{ id, start: 0, end: text.length, body: 0 }];
}

// Only an unambiguous stop of an active job bypasses the new-dispatch
// notice. The host still parses the full text and makes the final decision.
export function draftStop(text: string, all: ReturnType<typeof draftRecipients>) {
  if (all.length !== 1) return false;
  const body = all[0].body ? text.slice(all[0].body).replace(/^[：:，,。；;！!\s]+|[，,；;\s]+$/g, '') : text.trim();
  return /^(?:请|你|先|麻烦你)*(?:暂停|停止|停一下|停下|别做了|不用做了|取消)(?:吧|一下|当前|这个|任务|工作|了|执行|回答|处理|计算|分析|。|！|!|\s)*$/.test(body);
}

export function draftMember(list: Omit<Member, 'working'>[], text: string, caret?: number, target?: string,
  all = draftRecipients(list, text, target)) {
  return (caret === undefined ? undefined : all.find(m => caret >= m.start && caret <= m.end))?.id ?? all[0].id;
}

export type Activity = {
  id: string;
  kind: 'reasoning' | 'command' | 'file_change' | 'tool_call' | 'plan';
  label: string;
  detail: string;
  status: 'running' | 'completed' | 'failed' | 'declined';
};
export type Job = {
  engineIssue?: RoomEngineIssue;
  id: string;
  member: string;
  progress?: string;
  activities?: Activity[];
  queued?: boolean;
  followUp?: { id: string; text: string; draft?: boolean };
  status: string;
  source?: string;
  review?: string;
  assignments?: { member: string; question: string }[];
};
export type Row = {
  id: string;
  name: string;
  member?: string;
  text: string;
  created?: number;
  snapshot?: string;
  external?: boolean;
  image?: boolean;
  thumbnail?: string;
  web?: boolean;
  label?: string;
  currentSelection?: boolean;
  savedSelection?: boolean;
  files?: { name: string }[];
  job?: Job;
};
export type RoomState = {
  choosePrimary?: Pick<import('../../types').ArtifactOpen, 'kind' | 'entry'>;
  coordination?: {
    roomId?: string;
    workstreamId: string; enabled: boolean; pending: number; needsRelocation: boolean;
    runMode: 'auto' | 'confirm';
    plan?: { id: string; summary: string; tasks: { title: string; role: string; writes: boolean; dependsOn: number[] }[] };
  };
  model:import('../../../electron/artifacts/room-model-state').RoomModel;
  demo: boolean;
  readOnly: boolean;
  detached: boolean;
  associate: boolean;
  unknown: boolean;
  centered: boolean;
  engine: string;
  speak: boolean;
  roomLock: string;
  locked: string[];
  memberConfigs: Record<string, {
    model: RoomState['model']; permission: RoomPermissionTier; readOnly: boolean; readOnlyReason: string;
    effectivePermission: { permissionMode: string; readOnly: boolean };
    effectiveNetwork: boolean;
    permissionConfirmed?: boolean;
    dispatchBlock?: string | null;
  }>;
  approvals?: {
    pending: Extract<WorkerTimelineItem, { kind: 'approval' }>[];
    denial?: AgentSessionInfo['autoReviewDenial'];
    permission: { permissionMode: string; readOnly: boolean };
  } | null;
  rows: Row[];
  project: string;
  usage?: string;
  selection?: { image?: string; label: string } | null;
  dock: {
    ready: boolean;
    busy: boolean;
    fixed: boolean;
    recording: boolean;
    dictation?: boolean;
    enabled: boolean;
    ending: boolean;
    transcript: string;
    buildPreview?: string;
    version: string;
    versionBusy: boolean;
    versionPageSize: number;
    historical: boolean;
    terminal: boolean;
    working: string;
    versions: { key: string; label: string; pinned: boolean; createdAt?: number }[];
  };
  reply: { speaking: boolean; target: string; members: Member[]; error: string; engineIssue?: RoomEngineIssue };
};
export type RoomEvent = Partial<RoomState> & {
  stream?: { rowId: string; text: string; progress: string; activities: Activity[] };
  confirming?: boolean;
  open?: boolean;
  setup?: boolean;
  recovery?: { text: string; intent: { op: string; job: Job } };
  draft?: string;
  dictation?: { turn: string; text: string };
  audio?: string;
  captureId?: string;
  microphoneError?: string;
  level?: number;
  crop?: { id: string; image: string };
  deleted?: boolean;
  sent?: boolean;
};

export function roomError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /[\u4e00-\u9fff]/.test(message) && !/Error:|[\r\n]/i.test(message)
    ? message
    : '操作未完成，请重试或重新打开讨论室';
}

// A crop must keep its native pixel geometry until saved or canceled.
export function hideRoomAside(kind: string | undefined, side: string, selecting: boolean) {
  if (!selecting) return !side;
  return !(side === '画面' && (kind === 'native-window' || kind === 'mobile-simulator'));
}
