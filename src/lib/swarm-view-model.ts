// Pure derivations behind the Swarm panel (overview, board, members, graph, Landing Gate).
// Everything here reads the Swarm snapshot only; nothing depends on the v1 orchestration state.
import type {
  OrchestrationReviewFinding,
  OrchestrationVerificationRecord,
  SwarmMemberView,
  SwarmPost,
  SwarmSessionView,
} from '../types';

export const COORDINATOR = 'coordinator';

/** Stable hue per member name, so avatars, badges and graph nodes share one color. */
export function memberHue(name: string): number {
  let hash = 2166136261;
  for (let i = 0; i < name.length; i += 1) {
    hash ^= name.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % 360;
}

/** Team members the person tracks: blind reviewers are a host gate, not part of the team. */
export const teamMembers = (members: readonly SwarmMemberView[]) => members.filter((m) => m.roleKind === 'member');

export type MemberActivity = 'working' | 'waiting' | 'stopped' | 'attention' | 'retired';

export function memberActivity(member: SwarmMemberView): MemberActivity {
  if (member.state === 'killed') return 'retired';
  if (member.lastOutcomeUnknown || member.pendingConflicts.length > 0) return 'attention';
  if (member.state === 'working') return 'working';
  if (member.lastError && member.state === 'stopped') return 'attention';
  return member.state === 'stopped' ? 'stopped' : 'waiting';
}

export const ACTIVITY_LABELS: Record<MemberActivity, string> = {
  working: '工作中',
  waiting: '待命',
  stopped: '休眠',
  attention: '待确认',
  retired: '已退场',
};

/** First meaningful line of a post: leading `@mentions` and `[done]` stripped. */
export function postHeadline(text: string, max = 160): string {
  const line = text
    .replace(/^\s*(?:@#?[a-z][a-z0-9-]*[\s,:，：]*)*/i, '')
    .replace(/^\[done\]\s*/i, '')
    .split(/\r?\n/u).map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function latestPostBy(posts: readonly SwarmPost[], name: string): SwarmPost | null {
  for (let i = posts.length - 1; i >= 0; i -= 1) if (posts[i]!.from === name) return posts[i]!;
  return null;
}

export interface SwarmTaskRow {
  member: SwarmMemberView;
  done: boolean;
  title: string;
  summary: string;
  lastSeq: number | null;
}

/** One progress row per team member: its brief, newest board summary, and whether it posted `[done]`. */
export function deriveTasks(members: readonly SwarmMemberView[], posts: readonly SwarmPost[]): SwarmTaskRow[] {
  return teamMembers(members).map((member) => {
    const latest = latestPostBy(posts, member.name);
    const done = posts.some((p) => p.from === member.name && p.isDone);
    return {
      member, done,
      title: postHeadline(member.brief, 120) || `@${member.name}`,
      summary: latest ? postHeadline(latest.text) : member.state === 'killed' ? '已退场' : '尚未在看板发言',
      lastSeq: latest?.seq ?? null,
    };
  });
}

export interface SwarmThreadGroup {
  key: string;
  title: string;
  rows: SwarmTaskRow[];
  done: number;
}

/**
 * Threads by deliverable: the plan's work groups when there is a plan, otherwise each member's
 * first non-main channel, otherwise a single group. Members the plan does not name land in "其他".
 */
export function deriveThreads(session: SwarmSessionView, tasks: readonly SwarmTaskRow[]): SwarmThreadGroup[] {
  const group = (key: string, title: string, rows: SwarmTaskRow[]): SwarmThreadGroup =>
    ({ key, title, rows, done: rows.filter((r) => r.done).length });
  const threads = session.plan?.threads ?? [];
  if (threads.length > 0) {
    const claimed = new Set<string>();
    const groups = threads.map((thread, index) => {
      const rows = tasks.filter((t) => thread.members.includes(t.member.name));
      rows.forEach((r) => claimed.add(r.member.name));
      return group(`plan-${index}`, thread.title, rows);
    });
    const rest = tasks.filter((t) => !claimed.has(t.member.name));
    return rest.length > 0 ? [...groups, group('rest', '其他', rest)] : groups;
  }
  const byChannel = new Map<string, SwarmTaskRow[]>();
  for (const task of tasks) {
    const channel = task.member.channels.find((c) => c !== 'main') ?? '';
    byChannel.set(channel, [...(byChannel.get(channel) ?? []), task]);
  }
  if (byChannel.size <= 1) return tasks.length > 0 ? [group('all', '任务', [...tasks])] : [];
  return [...byChannel.entries()].map(([channel, rows]) => group(channel || 'main', channel ? `#${channel}` : '#main', rows));
}

// Board -------------------------------------------------------------------------------------------

const HOST_EVENT = /^\s*(?:@#?[a-z][a-z0-9-]*[\s,:，：]*)*\[([a-z][a-z -]*?)(?:\s+(PASS|REJECT|unknown|failed))?\]/i;

export type HostEventKind = 'landed' | 'sync' | 'verify' | 'blind' | 'gate' | 'published' | 'blueprint' | 'alert' | 'notice';

/** Classifies host notices (`[landed]`, `[sync conflict]`, `[verify]`, `[blind review …]`, …). */
export function hostEvent(post: SwarmPost): { kind: HostEventKind; label: string; tone: 'ok' | 'warn' | 'bad' | 'info' } | null {
  const match = HOST_EVENT.exec(post.text);
  if (!match || (post.from !== 'host' && !post.blindScopeMemberId)) return null;
  const tag = match[1]!.toLowerCase();
  const verdict = match[2]?.toUpperCase();
  const label = `[${match[1]}${match[2] ? ` ${match[2]}` : ''}]`;
  if (tag === 'landed') return { kind: 'landed', label, tone: 'ok' };
  if (tag === 'sync conflict') return { kind: 'sync', label, tone: 'warn' };
  if (tag === 'verify') return { kind: 'verify', label, tone: /未通过|无法执行|被中断/.test(post.text) ? 'bad' : 'ok' };
  if (tag === 'blind review') return { kind: 'blind', label, tone: verdict === 'PASS' ? 'ok' : 'bad' };
  if (tag === 'published') return { kind: 'published', label, tone: 'ok' };
  if (tag === 'gate') return { kind: 'gate', label, tone: 'info' };
  if (tag.startsWith('blueprint')) return { kind: 'blueprint', label, tone: 'info' };
  if (/silent|exited|delivery|launch failed|ping-pong|publish failed/.test(tag)) return { kind: 'alert', label, tone: 'warn' };
  return { kind: 'notice', label, tone: 'info' };
}

export interface BoardFilter {
  query: string;
  channel: string | null;
  member: string | null;
  /** Only blind-review posts (`blindScopeMemberId`), or `exclude` to hide them. */
  blind: 'all' | 'only' | 'exclude';
}

export function filterPosts(posts: readonly SwarmPost[], filter: BoardFilter): SwarmPost[] {
  const q = filter.query.trim().toLowerCase();
  return posts.filter((p) =>
    (!filter.channel || p.channel === filter.channel) &&
    (!filter.member || p.from === filter.member || p.mentions.includes(filter.member)) &&
    (filter.blind === 'all' || (filter.blind === 'only') === Boolean(p.blindScopeMemberId)) &&
    (!q || p.text.toLowerCase().includes(q) || p.from.includes(q) || `#${p.seq}` === q));
}

export type PostSegment =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'ref'; seq: number }
  | { kind: 'mention'; name: string };

export type PostBlock = { kind: 'para'; segments: PostSegment[] } | { kind: 'fence'; text: string };

function inlineSegments(text: string): PostSegment[] {
  const out: PostSegment[] = [];
  const pattern = /`([^`\n]+)`|(?<![\w&#/])#(\d{1,9})\b|(?<![\w@#/.-])@([a-z][a-z0-9-]{0,31})(?![\w-])/gi;
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > last) out.push({ kind: 'text', text: text.slice(last, index) });
    if (match[1] !== undefined) out.push({ kind: 'code', text: match[1] });
    else if (match[2] !== undefined) out.push({ kind: 'ref', seq: Number(match[2]) });
    else out.push({ kind: 'mention', name: match[3]!.toLowerCase() });
    last = index + match[0].length;
  }
  if (last < text.length) out.push({ kind: 'text', text: text.slice(last) });
  return out;
}

/** Splits a post into paragraphs with inline code, `#seq` refs and `@mentions`, plus fenced code blocks. */
export function parsePostBlocks(text: string): PostBlock[] {
  const blocks: PostBlock[] = [];
  const parts = text.split(/```[^\n]*\n?/);
  parts.forEach((part, index) => {
    if (index % 2 === 1) {
      blocks.push({ kind: 'fence', text: part.replace(/\n$/, '') });
      return;
    }
    for (const para of part.split(/\n{2,}/)) {
      if (para.trim()) blocks.push({ kind: 'para', segments: inlineSegments(para.replace(/^\n+|\n+$/g, '')) });
    }
  });
  return blocks;
}

// Graph -------------------------------------------------------------------------------------------

export interface MentionEdge {
  from: string;
  to: string;
  count: number;
  viaAll: boolean;
}

/**
 * Directed `@` counts among the posts up to `cursor` (exclusive end index). `@all` posts count as
 * dashed edges to every member only with `expandAll`; mentions of unknown names are ignored.
 */
export function mentionEdges(posts: readonly SwarmPost[], cursor: number, names: ReadonlySet<string>, expandAll: boolean): {
  edges: MentionEdge[]; allPosts: number; silent: Set<string>; posted: Set<string>;
} {
  const edges = new Map<string, MentionEdge>();
  const posted = new Set<string>();
  const mentioned = new Set<string>();
  let allPosts = 0;
  const bump = (from: string, to: string, viaAll: boolean) => {
    if (from === to || !names.has(from) || !names.has(to)) return;
    const key = `${from}->${to}${viaAll ? '*' : ''}`;
    const edge = edges.get(key) ?? { from, to, count: 0, viaAll };
    edge.count += 1;
    edges.set(key, edge);
  };
  for (const post of posts.slice(0, Math.max(0, cursor))) {
    if (!names.has(post.from)) continue;
    posted.add(post.from);
    const direct = post.mentions.filter((m) => m !== 'all');
    direct.forEach((m) => { mentioned.add(m); bump(post.from, m, false); });
    if (post.mentions.includes('all')) {
      allPosts += 1;
      if (expandAll) names.forEach((n) => bump(post.from, n, true));
    }
  }
  const silent = new Set([...posted].filter((name) => ![...edges.values()].some((e) => e.from === name)));
  return { edges: [...edges.values()], allPosts, silent, posted: new Set([...posted, ...mentioned]) };
}

export interface GraphPoint { x: number; y: number }

/** Fixed ring layout: the coordinator on top, everyone else clockwise in a stable order. */
export function ringLayout(names: readonly string[], width: number, height: number): Map<string, GraphPoint> {
  const cx = width / 2;
  const cy = height / 2;
  const r = Math.max(40, Math.min(width, height) / 2 - 46);
  const ordered = [...names.filter((n) => n === COORDINATOR), ...names.filter((n) => n !== COORDINATOR)];
  const out = new Map<string, GraphPoint>();
  ordered.forEach((name, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, ordered.length);
    out.set(name, { x: cx + r * Math.cos(angle), y: cy + r * Math.sin(angle) });
  });
  return out;
}

/** Axial hex coordinates of ring `k` around the center, in a stable clockwise order. */
export function hexRing(k: number): Array<{ q: number; r: number }> {
  if (k === 0) return [{ q: 0, r: 0 }];
  const dirs = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]] as const;
  const out: Array<{ q: number; r: number }> = [];
  let q = -k;
  let r = k;
  for (const [dq, dr] of dirs) {
    for (let i = 0; i < k; i += 1) {
      out.push({ q, r });
      q += dq;
      r += dr;
    }
  }
  return out;
}

export interface HiveCell {
  name: string;
  thread: string;
  x: number;
  y: number;
}

export interface HiveLabel {
  title: string;
  x: number;
  y: number;
  anchor: 'start' | 'middle' | 'end';
}

const hexDistance = (q: number, r: number) => (Math.abs(q) + Math.abs(r) + Math.abs(q + r)) / 2;
const angleGap = (a: number, b: number) => {
  const d = Math.abs(a - b) % (2 * Math.PI);
  return d > Math.PI ? 2 * Math.PI - d : d;
};

/**
 * Hive layout: the coordinator in the center cell and each Thread as one contiguous cluster in
 * its own sector around it (fixed geometry, no force simulation), with its label outside.
 */
export function hiveLayout(
  groups: ReadonlyArray<{ title: string; names: string[] }>, size: number, cx: number, cy: number,
): HiveCell[] & { labels?: HiveLabel[] } {
  const cells: HiveCell[] & { labels?: HiveLabel[] } = [{ name: COORDINATOR, thread: '', x: cx, y: cy }];
  const filled = groups.filter((g) => g.names.length > 0);
  const total = filled.reduce((sum, g) => sum + g.names.length, 0);
  const slots: Array<{ q: number; r: number; angle: number; ring: number }> = [];
  // Enough rings that every sector has room to stay contiguous.
  for (let k = 1; slots.length < total * 3 + 6; k += 1) {
    for (const { q, r } of hexRing(k)) {
      const x = Math.sqrt(3) * (q + r / 2);
      const y = 1.5 * r;
      slots.push({ q, r, angle: Math.atan2(y, x), ring: hexDistance(q, r) });
    }
  }
  const used = new Set<string>();
  const labels: HiveLabel[] = [];
  filled.forEach((group, g) => {
    const sector = -Math.PI / 2 + (2 * Math.PI * g) / Math.max(1, filled.length);
    let far = 0;
    for (const name of group.names) {
      let best: (typeof slots)[number] | null = null;
      let bestScore = Infinity;
      for (const slot of slots) {
        const key = `${slot.q},${slot.r}`;
        if (used.has(key)) continue;
        const score = slot.ring + angleGap(slot.angle, sector) * 2.2;
        if (score < bestScore) {
          bestScore = score;
          best = slot;
        }
      }
      used.add(`${best!.q},${best!.r}`);
      const x = cx + size * Math.sqrt(3) * (best!.q + best!.r / 2);
      const y = cy + size * 1.5 * best!.r;
      far = Math.max(far, Math.hypot(x - cx, y - cy));
      cells.push({ name, thread: group.title, x, y });
    }
    const radius = far + size * 1.35;
    const cos = Math.cos(sector);
    labels.push({
      title: group.title, x: cx + radius * cos, y: cy + radius * Math.sin(sector) + 4,
      anchor: Math.abs(cos) < 0.3 ? 'middle' : cos > 0 ? 'start' : 'end',
    });
  });
  cells.labels = labels;
  return cells;
}

export function hexPoints(x: number, y: number, size: number): string {
  return Array.from({ length: 6 }, (_, i) => {
    const angle = (Math.PI / 180) * (60 * i - 30);
    return `${(x + size * Math.cos(angle)).toFixed(1)},${(y + size * Math.sin(angle)).toFixed(1)}`;
  }).join(' ');
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${s % 60}s`;
}

// Landing Gate ------------------------------------------------------------------------------------

export interface GateView {
  integration: { branch: string | null; head: string | null; landed: number };
  verification: { status: 'none' | OrchestrationVerificationRecord['status']; record: OrchestrationVerificationRecord | null };
  blind: { status: SwarmSessionView['landingGate']['blindReviewStatus']; cli: string | null; blocking: OrchestrationReviewFinding[]; advisory: OrchestrationReviewFinding[] };
  canConfirm: boolean;
  stage: string;
}

const GATE_STAGES: Record<SwarmSessionView['landingGate']['status'], string> = {
  idle: '待发布请求',
  verifying: '宿主验证中',
  blind_reviewing: '出口盲审中',
  ready: '就绪',
  awaiting_confirmation: '等待确认合入',
  published: '已合入主线',
};

export function deriveGate(session: SwarmSessionView, verifications: readonly OrchestrationVerificationRecord[], posts: readonly SwarmPost[]): GateView {
  const gate = session.landingGate;
  const head = gate.headCommit;
  const record = (gate.verificationId ? verifications.find((v) => v.id === gate.verificationId) : undefined)
    ?? [...verifications].reverse().find((v) => v.scope === 'run' && (!head || v.snapshotOid === head)) ?? null;
  const findings = gate.blindReviewFindings ?? [];
  return {
    integration: {
      branch: session.integrationBranch,
      head,
      landed: posts.filter((p) => p.from === 'host' && /^\s*\[landed\]/.test(p.text)).length,
    },
    verification: { status: record?.status ?? 'none', record },
    blind: {
      status: gate.blindReviewStatus, cli: gate.blindReviewCliId,
      blocking: findings.filter((f) => f.severity === 'P0' || f.severity === 'P1'),
      advisory: findings.filter((f) => f.severity !== 'P0' && f.severity !== 'P1'),
    },
    canConfirm: gate.status === 'awaiting_confirmation' && Boolean(head),
    stage: GATE_STAGES[gate.status],
  };
}
