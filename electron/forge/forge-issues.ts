// Working on an issue: the text made from it, its branch, how a pull request names it, and which conversation took it.

import { randomBytes } from 'node:crypto';
import { byline, cleanFor, PROMPT_BYTES, TAG, UNTRUSTED } from './forge-fix-prompt.js';
import { headBytes } from './forge-log-extractor.js';
import type { ForgeComment, ForgeFixPrompt, ForgeIssueDetail, ForgeIssueRef, ForgeLinkOwner } from './forge-types.js';

const BODY_BYTES = 14 * 1024;
const MAX_ISSUES = 20;

/** `task`: the notes of a Workstream task, read by whoever gets it later. */
export type IssueAudience = 'agent' | 'coordinator' | 'task';

const INTRO: Record<IssueAudience, string[]> = {
  agent: [
    '请处理下面这个 Issue。',
    UNTRUSTED,
    '先弄清楚原因再动手；如果信息不够，或者你认为不该这样改，先告诉我。',
    '改好后在本地提交，不要推送。最后说明改了什么、怎么验证的。',
  ],
  coordinator: [
    '请安排处理下面这个 Issue。',
    UNTRUSTED,
    '需要改代码时派给子 Agent，把 Issue 内容连同标记一起转给它；信息不够时先问我。',
    '做好后用 GitMerge 整合，不要推送，也不要合入目标分支。',
  ],
  task: ['从 GitHub Issue 导入。', UNTRUSTED],
};

/** As in `buildFixPrompt`, no sentence outside the block may name a pull request. */
export function buildIssuePrompt(
  issue: ForgeIssueDetail, comments: readonly ForgeComment[], redact: (text: string) => string, audience: IssueAudience, fence = randomBytes(8).toString('hex'),
): ForgeFixPrompt {
  const clean = cleanFor(redact);
  const intro = INTRO[audience].join('\n');
  const head = clean([
    `Issue：${issue.repo}#${issue.number}`,
    issue.url,
    `标题：${headBytes(issue.title, 400)}`,
    ...issue.labels.length ? [`标签：${headBytes(issue.labels.map(({ name }) => name).join('、'), 400)}`] : [],
  ].join('\n'));
  const body = byline({ id: '', author: issue.author, relation: issue.relation, body: issue.body.trim() || '（没有正文）', at: issue.createdAt, url: '' }, clean, BODY_BYTES);
  const items = [`## 正文，${body}`];
  let room = PROMPT_BYTES - Buffer.byteLength(`${intro}\n${head}\n${items[0]}`) - 400;
  for (const comment of comments) {
    const item = `## 评论，${byline(comment, clean)}`;
    room -= Buffer.byteLength(item) + 2;
    if (room < 0) break;
    items.push(item);
  }
  const total = comments.length + 1;
  const count = items.length < total ? `\n（内容较多，这里只包含选中的 ${items.length - 1} / ${comments.length} 条评论。）` : '';
  return {
    text: `${intro}${count}\n\n<${TAG} id="${fence}">\n${head}\n\n${items.join('\n\n')}\n</${TAG} id="${fence}">\n`,
    included: items.length, total, notes: Buffer.byteLength(clean(issue.body.trim())) > BODY_BYTES ? ['Issue 正文较长，已截断'] : [],
  };
}

/** A readable branch for an issue; a title without Latin words leaves only the number. */
export function issueBranch({ number, title }: Pick<ForgeIssueDetail, 'number' | 'title'>): string {
  const slug = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '');
  return `fix/issue-${number}${slug ? `-${slug}` : ''}`;
}

export const isIssueBranch = (branch: string, number: number): boolean => new RegExp(`^fix/issue-${number}(?:-|$)`).test(branch);

/** `#12` within the repository, `owner/repo#12` from another one. */
export const issueReference = ({ repo, number }: ForgeIssueRef, from: string): string => `${sameRepo(repo, from) ? '' : repo}#${number}`;

export function mentionsIssue(text: string, { repo, number }: ForgeIssueRef, from: string): boolean {
  const path = repo.replace(/\./g, '\\.');
  const forms = [`(?<![\\w/.-])${path}#${number}`, `github\\.com/${path}/issues/${number}`, ...sameRepo(repo, from) ? [`(?<![\\w/.-])#${number}`] : []];
  return new RegExp(`(?:${forms.join('|')})(?!\\d)`, 'i').test(text);
}

export const issueUrl = ({ repo, number }: ForgeIssueRef): string => `https://github.com/${repo}/issues/${number}`;

export function parseIssueUrl(url: string): ForgeIssueRef | null {
  const match = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+)\/issues\/(\d{1,9})$/i.exec(url);
  return match ? { repo: match[1], number: Number(match[2]) } : null;
}

export interface ForgeIssueStorage {
  readForgeIssues(): Promise<Record<string, unknown> | null>;
  saveForgeIssues(document: Record<string, unknown>): Promise<unknown>;
}

/** The issues sent to a conversation or an Orchestrator and not yet named by a pull request of it; the references only. */
export class ForgeIssueLinks {
  private readonly owners = new Map<string, ForgeIssueRef[]>();
  private saving: Promise<unknown> = Promise.resolve();

  constructor(private readonly storage: ForgeIssueStorage, private readonly exists: (owner: ForgeLinkOwner) => boolean) {}

  async load(): Promise<void> {
    const owners = (await this.storage.readForgeIssues())?.owners;
    if (!owners || typeof owners !== 'object') return;
    for (const [owner, list] of Object.entries(owners)) {
      const refs = Array.isArray(list) ? list.filter(isRef) : [];
      if (refs.length && this.exists(owner as ForgeLinkOwner)) this.owners.set(owner, unique([...refs, ...this.of(owner as ForgeLinkOwner)]));
    }
  }

  of(owner: ForgeLinkOwner): readonly ForgeIssueRef[] {
    return this.owners.get(owner) ?? [];
  }

  ownersOf(issue: ForgeIssueRef): ForgeLinkOwner[] {
    return [...this.owners].flatMap(([owner, refs]) => (refs.some(ref => sameIssue(ref, issue)) ? [owner as ForgeLinkOwner] : []));
  }

  async add(owner: ForgeLinkOwner, { repo, number }: ForgeIssueRef): Promise<void> {
    await this.set(owner, unique([...this.of(owner), { repo, number }]).slice(-MAX_ISSUES));
  }

  /** The conversation is gone, or without it a pull request took these over. */
  async forget(owner: ForgeLinkOwner, issues?: readonly ForgeIssueRef[]): Promise<void> {
    const left = issues ? this.of(owner).filter(ref => !issues.some(issue => sameIssue(ref, issue))) : [];
    if (left.length !== this.of(owner).length) await this.set(owner, left);
  }

  private set(owner: ForgeLinkOwner, refs: ForgeIssueRef[]): Promise<unknown> {
    if (refs.length) this.owners.set(owner, refs);
    else this.owners.delete(owner);
    this.saving = this.saving.catch(() => undefined).then(() => this.storage.saveForgeIssues({ owners: Object.fromEntries(this.owners) }));
    return this.saving;
  }
}

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sameIssue = (a: ForgeIssueRef, b: ForgeIssueRef) => a.number === b.number && sameRepo(a.repo, b.repo);
export const unique = (refs: readonly ForgeIssueRef[]): ForgeIssueRef[] => refs.filter((ref, index) => refs.findIndex(other => sameIssue(ref, other)) === index);
const isRef = (value: unknown): value is ForgeIssueRef => {
  const { repo, number } = (value ?? {}) as Partial<ForgeIssueRef>;
  return typeof repo === 'string' && Number.isInteger(number);
};
