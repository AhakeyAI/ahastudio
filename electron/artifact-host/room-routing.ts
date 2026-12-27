// Adapted from room-a electron/product-room/routing.ts. Only the fixed trusted roster is accepted.
type Member = { id: string; handle: string; name: string; role: string; aliases: string[] };
type Roster = Record<string, Member>;
// Only user-authored final text crosses this boundary. Keep quoted material opaque
// and never dispatch based on the contents of a page, an attachment or a reply.
const stop =
  /^(?:请|你|先|麻烦你)*(?:暂停|停止|停一下|停下|别做了|不用做了|取消)(?:吧|一下|当前|这个|任务|工作|了|执行|回答|处理|计算|分析|。|！|!|\s)*$/;
const reference =
  /^(?:说的|说得|说过|的|刚|之前|提的|提出|认为|觉得|上次|建议的|那边|好像|是不是|做得|讲的|和我的|建议是|有没有|已经|会不会)/;
const request =
  /^(?:看|核|审|查|评|帮|请|分析|负责|算|来|你|先|再|给|设计|检查|验证|测试|处理|确认|继续|停止|暂停|停一下|取消|整理|解释|对比|做|改)/;
const group = /^(?:和|与|、|还有|以及|跟|[@＠])/;
const prefix = /^(?:请让|麻烦|请|让|然后让|再请)\s*/;
const punctuation = /[，,。；;！!\n]/u;
const normalize = (text: string) => text.normalize('NFKC').toLowerCase();
type Name = { alias: string; member: Member };
export type Destination = { member: Member; question: string };

export const isStop = (text: string) => stop.test(text.trim());
function invalid(): never {
  throw Error('点名不明确，尚未发送。请核对称呼，或去掉称呼后点头像选择成员。');
}

function match(names: Name[], phrase: string, explicit = false): Name | undefined {
  const value = normalize(phrase);
  const hits = names.filter(
    ({ alias }) =>
      value.startsWith(alias) &&
      (!/^[a-z0-9-]+$/.test(alias) || !/^[a-z0-9-]/.test(value.slice(alias.length))),
  );
  const first = hits[0];
  if (!first) {
    if (explicit) invalid();
    return;
  }
  if (hits.some((x) => x.alias === first.alias && x.member.id !== first.member.id)) invalid();
  return first;
}

// Possible dictation mistakes never select a member. Ask for explicit selection
// when a vocative differs by one character, without maintaining a homophone list.
function uncertain(phrase: string, members: Member[]): boolean {
  if (!phrase || /^(?:小计|小数)/.test(phrase)) return false;
  const chars = Array.from(normalize(phrase));
  return members
    .flatMap((m) => [m.name, ...m.aliases])
    .some((alias) => {
      const name = Array.from(normalize(alias));
      if (chars.length < name.length) return false;
      const rest = chars.slice(name.length).join('');
      if (rest && !/^[\s:：]/.test(rest) && !request.test(rest)) return false;
      return name.filter((char, i) => char !== chars[i]).length === 1;
    });
}

// Split parallel requests without punctuation only when BOTH clauses have a
// known addressee and an imperative. Ambiguous joins require confirmation.
function joinedClauses(text: string, names: Name[]): string[] {
  const first = match(names, text);
  if (!first || !request.test(text.slice(first.alias.length))) return [text];
  const cuts = [0];
  for (let i = first.alias.length + 1; i < text.length; i++) {
    const who = match(names, text.slice(i));
    if (!who || !request.test(text.slice(i + who.alias.length))) continue;
    if (/(?:别让|不要|不让|不用|无需|不要让|让|和|与|跟|、|请|@|＠)$/.test(text.slice(0, i))) invalid();
    cuts.push(i);
    i += who.alias.length;
  }
  return cuts.map((start, index) => text.slice(start, cuts[index + 1]));
}

function clauses(text: string): string[] {
  const close = new Map([
    ['“', '”'],
    ['「', '」'],
    ['『', '』'],
    ['"', '"'],
    ["'", "'"],
  ]);
  const list: string[] = [];
  let start = 0,
    end: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (end) {
      if (char === end) end = undefined;
      continue;
    }
    end = close.get(char);
    if (!punctuation.test(char)) continue;
    list.push(text.slice(start, i), char);
    start = i + 1;
  }
  list.push(text.slice(start));
  return list;
}

export function route(members: Roster, text: string, selected?: string): Destination[] {
  const roster = members;
  const list = Object.values(roster);
  const chosen = list.find((m) => m.id === selected);
  if ((selected && !chosen) || !text.trim() || text.length > 1200) invalid();
  const names = list
    .flatMap((member) =>
      [
        member.name,
        member.handle,
        ...(['main', 'design', 'dev'].includes(member.id) ? [member.role] : []),
        ...member.aliases,
      ].map((alias) => ({ alias: normalize(alias), member })),
    )
    .sort((a, b) => b.alias.length - a.alias.length);
  const parts: Destination[] = [];
  let preamble = false;
  for (const raw of clauses(text)) {
    const clean = raw.trim();
    const last = parts.at(-1);
    if (!clean || punctuation.test(clean[0])) {
      if (last) last.question += raw;
      continue;
    }
    const vocative = clean.replace(prefix, '');
    const explicit = /^[@＠]/.test(vocative);
    const phrase = explicit ? vocative.slice(1).trimStart() : vocative;
    const who = match(names, phrase, explicit);
    const rest = who && phrase.slice(who.alias.length);
    if (
      who &&
      rest !== undefined &&
      (explicit || !reference.test(rest)) &&
      (explicit || !rest || request.test(rest) || /^[\s:：]/.test(rest) || group.test(rest))
    ) {
      if (preamble || group.test(rest.trim()) || /[@＠]/.test(rest)) invalid();
      for (const command of joinedClauses(phrase, names)) {
        const addressed = match(names, command)?.member;
        if (!addressed || (chosen && chosen.id !== addressed.id)) invalid();
        const address = match(names, command);
        parts.push({
          member: addressed,
          question: command.slice(address?.alias.length).replace(/^[：:\s]+/, ''),
        });
      }
    } else {
      if (/[@＠]/.test(raw) && !/[“「『"'提到引用]/.test(raw)) invalid();
      if (!chosen && !who && uncertain(phrase, list)) invalid();
      if (last) last.question += raw;
      else preamble = true;
    }
  }
  if (!parts.length) return [{ member: chosen ?? roster.main, question: text }];
  for (const part of parts) {
    part.question = part.question.replace(/^[，,。；;！!\s]+|[，,；;\s]+$/g, '');
    if (!part.question) invalid();
  }
  if (new Set(parts.map((p) => p.member.id)).size !== parts.length) invalid();
  return parts;
}
