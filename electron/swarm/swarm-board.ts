import {
  SWARM_MAIN_CHANNEL,
  type SwarmCaller,
  type SwarmMember,
  type SwarmPost,
  type SwarmSession,
} from './swarm-types.js';

/** Consecutive member-to-member wakes of one pair before the host hands the loop to the coordinator. */
export const DEFAULT_PEER_WAKE_LIMIT = 6;

export const SWARM_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export interface ParsedPostText {
  mentions: string[];
  channelMentions: string[];
  refs: number[];
  isDone: boolean;
}

function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

/** Extracts `@name`, `@#channel`, `#seq` and a leading `[done]` (after optional mentions). */
export function parsePostText(text: string): ParsedPostText {
  const mentions = unique([...text.matchAll(/(?:^|[^\w@#/.-])@([a-z][a-z0-9-]{0,31})(?![\w-])/gi)].map((m) => m[1]!.toLowerCase()));
  const channelMentions = unique([...text.matchAll(/(?:^|[^\w@#/.-])@#([a-z][a-z0-9-]{0,31})(?![\w-])/gi)].map((m) => m[1]!.toLowerCase()));
  const refs = unique([...text.matchAll(/(?:^|[^\w&#/])#(\d{1,9})\b/g)].map((m) => Number(m[1]))).filter((n) => n > 0);
  const isDone = /^\s*(?:@#?[a-z][a-z0-9-]*[\s,:，：]*)*\[done\]/i.test(text);
  return { mentions, channelMentions, refs, isDone };
}

/** The lasting facts a member's post offers under `Memory candidates:` (or 记忆候选), one per bullet. */
export function memoryCandidates(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const at = lines.findIndex(line => /^\s*(?:[-*#>]+\s*)?\**\s*(?:memory\s+candidates|记忆候选)\**\s*[:：]?/i.test(line))
  if (at < 0) return []
  const found: string[] = []
  const keep = (raw: string) => {
    const fact = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').replace(/\s+/g, ' ').trim()
    if (fact && !/^(?:none|n\/a|无|没有)[.。]?$/i.test(fact)) found.push(fact.slice(0, 500))
  }
  keep(lines[at]!.replace(/^.*?(?:memory\s+candidates|记忆候选)\**\s*[:：]?\**/i, ''))
  for (const line of lines.slice(at + 1)) {
    if (found.length >= 8) break
    if (/^\s*(?:[-*•]|\d+[.)])\s+\S/.test(line)) keep(line)
    else if (line.trim() !== '') break
  }
  return found
}

/** Whether `viewer` may read `post` (main + subscribed channels; legacy blind posts stay hidden from members). */
export function canSeePost(post: SwarmPost, viewer: SwarmCaller, member: SwarmMember | null): boolean {
  if (viewer.role === 'coordinator' || viewer.role === 'user') return true;
  if (post.blindScopeMemberId) return false;
  return post.channel === SWARM_MAIN_CHANNEL || Boolean(member?.channels.includes(post.channel));
}

export interface WakeResolution {
  /** Member names to wake, author excluded. */
  members: string[];
  coordinator: boolean;
  /** Mentions that were recorded but woke nobody, with the reason (for the author's receipt). */
  skipped: Array<{ target: string; reason: string }>;
}

/**
 * Who a post wakes (§5.2): `@name`, `@group` (`audit` -> `audit-1..k`), `@#channel` subscribers,
 * and `@all` only from the coordinator or person.
 */
export function resolveWakeTargets(input: {
  author: SwarmCaller;
  parsed: Pick<ParsedPostText, 'mentions' | 'channelMentions'>;
  members: readonly SwarmMember[];
}): WakeResolution {
  const { author, parsed } = input;
  const live = input.members.filter((m) => m.state !== 'killed');
  const privileged = author.role === 'coordinator' || author.role === 'user';
  const wake = new Set<string>();
  const skipped: WakeResolution['skipped'] = [];
  let coordinator = false;
  const add = (member: SwarmMember, target: string) => {
    if (member.name === author.name) return;
    if (member.lastOutcomeUnknown && !privileged) {
      // I4: after a lost turn the coordinator checks the evidence before anyone resumes it.
      skipped.push({ target, reason: `@${member.name}'s last turn has an unknown outcome; only the coordinator or the person can resume it` });
      return;
    }
    wake.add(member.name);
  };
  for (const mention of parsed.mentions) {
    if (mention === 'coordinator') {
      if (author.role !== 'coordinator') coordinator = true;
      continue;
    }
    if (mention === 'user') continue;
    if (mention === 'all') {
      if (!privileged) {
        skipped.push({ target: '@all', reason: 'only the coordinator or the person can wake everyone' });
        continue;
      }
      for (const member of live) if (member.roleKind === 'member') add(member, '@all');
      continue;
    }
    const exact = live.find((m) => m.name === mention);
    if (exact) {
      add(exact, `@${mention}`);
      continue;
    }
    const group = live.filter((m) => m.name.startsWith(`${mention}-`) && /^\d+$/.test(m.name.slice(mention.length + 1)));
    if (group.length > 0) {
      for (const member of group) add(member, `@${mention}`);
      continue;
    }
    skipped.push({ target: `@${mention}`, reason: 'no live member or group with this name' });
  }
  for (const channel of parsed.channelMentions) {
    const subscribers = live.filter((m) => m.roleKind === 'member' && (channel === SWARM_MAIN_CHANNEL || m.channels.includes(channel)));
    if (subscribers.length === 0) skipped.push({ target: `@#${channel}`, reason: 'no live subscribers' });
    for (const member of subscribers) add(member, `@#${channel}`);
  }
  return { members: [...wake], coordinator, skipped };
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Ring breaker (§5.2 guard 2). Member-to-member wakes count per unordered pair; the coordinator
 * or person speaking resets every count. A pair over `limit` is not woken and is reported instead.
 * Mutates `session.peerWakeCounts`.
 */
export function applyPeerWakeLimit(
  session: SwarmSession,
  author: SwarmCaller,
  targets: readonly string[],
  limit = DEFAULT_PEER_WAKE_LIMIT,
): { allowed: string[]; tripped: string[] } {
  if (author.role === 'coordinator' || author.role === 'user') {
    session.peerWakeCounts = {};
    return { allowed: [...targets], tripped: [] };
  }
  const allowed: string[] = [];
  const tripped: string[] = [];
  for (const target of targets) {
    const key = pairKey(author.name, target);
    const next = (session.peerWakeCounts[key] ?? 0) + 1;
    if (next > limit) {
      tripped.push(target);
      continue;
    }
    session.peerWakeCounts[key] = next;
    allowed.push(target);
  }
  return { allowed, tripped };
}
