// Whether the person's own message asks for a pull request. The agent writes it and nobody confirms it, so naming one
// is not enough: a refusal, a question or somebody else's words must not count. When in doubt the answer is no, and the
// person is told to reply 「提交 PR」.

import { withoutGitHubContent } from './forge-fix-prompt.js';

const NOUN = String.raw`(?:(?<![a-z0-9])prs?(?![a-z0-9])|pull[\s-]*request|合并请求|拉取请求)`;
// The look-arounds leave out words that only contain a verb (提到, 发现, 开关, 建议) and nouns (我的提交).
const VERB = String.raw`(?:(?<!的)提交|提(?![交到示醒出及供前的过])|发起|发(?![起现生布给我他她])|开(?![始发头启关放源])|创建|新建|(?<![创新])建(?![议设立])|做(?![了的过])|弄|搞|生成|更新|` +
  String.raw`(?<![a-z])(?:submit|open|create|raise|send|file|put\s+up|update|make(?!\s+sure))(?![a-z]))`;
// Between the verb and what it orders, and words that make it something else than the pull request itself.
const GAP = String.raw`(?:(?!看|查|告诉|review|评审)[\s\S]){0,16}?`;
const ABOUT_ONE = String.raw`(?!\s*(?:链接|地址|号|编号|评审|审查|评论|里|中|上的|的|review|comment|link))`;
const BEFORE = String.raw`\s*(?:(?:就|先|也|现在|直接|帮我|给我|给|再)\s*)*`;
const forms = (done: string) => `(?:${VERB}${done}${GAP}${NOUN}${ABOUT_ONE}|${NOUN}${BEFORE}${VERB}${done})`;
// 「提了」 and 「提的」 speak of one that already is there, unless the sentence orders it: 「把 PR 提了」.
const ASKED = new RegExp(forms(String.raw`(?!(?:过|的|了(?!吧)))`), 'i');
const ORDERED = new RegExp(`(?:把|帮我|帮忙|请|麻烦).*?${forms('(?!过|的)')}`, 'i');
const BARE = new RegExp(String.raw`(?:直接|然后|再|并|顺便|最后|帮我|来)\s*(?:个|一个)?\s*${NOUN}\s*(?:$|吧|一下)|(?:^|就|那)\s*${NOUN}\s*(?:吧|一下)|(?<![a-z])pr\s+(?:it|this|that)(?![a-z])`, 'i');

const NOT = String.raw`(?:不要|不用|不必|不能|不可以|不许|无需|暂不|先不|禁止|别|勿|不|没)`;
const FILLER = String.raw`(?:\s*(?:要|必|能|再|直接|急着|着急|先|想|可以|需要|给我|帮我|马上|现在|进行|去))*\s*(?:个|一个|任何)?\s*`;
const REFUSED = new RegExp([
  `${NOT}${FILLER}${VERB}(?!成)`,
  `${NOT}${FILLER}${NOUN}`,
  String.raw`(?:don['’]?t|do\s+not|never|no\s+need\s+to|not(?:\s+yet)?|without|instead\s+of)\s+(?:\w+\s+){0,2}?(?:open|creat|rais|send|submit|fil|put|updat|mak)\w*\s+(?:(?:up|a|an|the|another|new|this|that|any)\s+)*(?:${NOUN}|(?:it|one)(?![a-z]))`,
  String.raw`(?<![a-z])no\s+(?:new\s+)?${NOUN}`,
].join('|'), 'i');

const QUESTION = /为什么|为何|怎么|如何|有没有|是否|是不是|什么|(?<![a-z])(?:why|how)(?![a-z])/i;
const ASKING = /[?？]\s*$|吗\s*[?？。.!！]?\s*$|^\s*(?:should|is|are|do|does|did|has|have)(?![a-z])/i;
const POLITE = /帮我|帮忙|请|麻烦|(?<![a-z])(?:can|could|would)\s+you(?![a-z])|(?<![a-z])please(?![a-z])/i;

const QUOTED = /“([^”]*)”|「([^」]*)」|『([^』]*)』|‘([^’]*)’|"([^"\n]*)"|`([^`\n]*)`/g;
const ONLY_NOUN = new RegExp(String.raw`^\s*${NOUN}\s*$`, 'i');

/** Without what the person quotes from elsewhere; a message that is one quotation as a whole is their own words. */
function ownWords(message: string): string {
  let text = withoutGitHubContent(message).replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/^\s*>.*$/gm, ' ').trim();
  const whole = /^(?:“([^“”]*)”|「([^「」]*)」|『([^『』]*)』|"([^"]*)"|`([^`]*)`)$/.exec(text);
  if (whole) text = whole.slice(1).find((part) => part !== undefined) ?? '';
  return text.replace(QUOTED, (...match) => {
    const inner = (match.slice(1, 7) as (string | undefined)[]).find((part) => part !== undefined) ?? '';
    return ONLY_NOUN.test(inner) ? inner : ' ';
  });
}

export function asksForPullRequest(message: string): boolean {
  const noun = new RegExp(NOUN, 'i');
  const clauses = ownWords(message).match(/[^，,。；;！!？?\n]+?(?:[？?]+|[，,。；;！!\n]+|\.(?=\s|$)|$)/g) ?? [];
  const about = clauses.filter((clause) => noun.test(clause));
  // One refusal outweighs a request elsewhere in the message.
  if (about.some((clause) => REFUSED.test(clause))) return false;
  return about.some((clause) => {
    const said = clause.replace(/[，,。；;！!\n.]+$/, '');
    if (QUESTION.test(said) || (ASKING.test(said) && !POLITE.test(said))) return false;
    return ASKED.test(said) || ORDERED.test(said) || BARE.test(said);
  });
}
