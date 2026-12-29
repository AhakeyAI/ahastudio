import { rateLimited, type ForgeHttp } from './forge-http.js';
import {
  DETAIL, FILES_PER_PAGE, listQuery, stateOf, toDetail, toFile, toList, type DetailNode, type FileRow, type ListPage,
} from './github-reviews.js';
import {
  ForgeError, GITHUB_HOST,
  type ForgeChecksSummary, type ForgeCreatedPullRequest, type ForgeCredential, type ForgeFilePage, type ForgePullRequestDetail, type ForgePullRequestLists,
  type ForgePullRequestQuery, type ForgePullRequestRef, type ForgePullRequestSummary, type ForgeRepoBranch, type ForgeRepoRef, type ForgeReviewSection,
} from './forge-types.js';

const API = 'https://api.github.com';

export interface GraphqlError { type?: string; message?: string; path?: (string | number)[]; extensions?: { saml_failure?: boolean } }
interface Call { credential: ForgeCredential; signal?: AbortSignal }

const CANDIDATES = `
  open: pullRequests(first: 50, states: OPEN, headRefName: $branch, orderBy: {field: CREATED_AT, direction: DESC}) { ...Candidates }
  done: pullRequests(first: 20, states: [CLOSED, MERGED], headRefName: $branch, orderBy: {field: CREATED_AT, direction: DESC}) { ...Candidates }`;

const FIND = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner defaultBranchRef { name } ${CANDIDATES}
    parent { nameWithOwner ${CANDIDATES} }
  }
}
fragment Candidates on PullRequestConnection {
  nodes { number headRefOid headRepository { nameWithOwner } }
}`;

const SUMMARY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      title url state isDraft headRefOid baseRefName reviewDecision
      reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { isResolved } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state contexts {
        totalCount
        checkRunCountsByState { state count }
        statusContextCountsByState { state count }
      } } } } }
    }
  }
}`;

const HEAD = `query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner defaultBranchRef { name } parent { nameWithOwner defaultBranchRef { name } } ref(qualifiedName: $ref) { target { oid } }
  }
}`;

const BASE = `query($owner: String!, $name: String!, $ref: String!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { oid } }
    refs(refPrefix: "refs/heads/", first: 100) { nodes { name } }
    pullRequestTemplates { filename body }
  }
}`;

interface NamedRepo { nameWithOwner: string; defaultBranchRef: { name: string } | null }
interface Target { target: { oid: string } | null }
interface PullRow { number: number; title: string; html_url: string; draft?: boolean; head: { ref: string; repo: { full_name: string } | null }; base: { ref: string } }

export interface GitHubHead {
  repo: string;
  defaultBranch: string | null;
  parent: { repo: string; defaultBranch: string | null } | null;
  /** The commit the branch is at on GitHub; null when it is not there. */
  oid: string | null;
}
export interface GitHubBase { oid: string | null; branches: string[]; templates: { name: string; body: string }[] }

interface Candidate { number: number; headRefOid: string; headRepository: { nameWithOwner: string } | null }
interface CandidateRepo { nameWithOwner: string; open: { nodes: (Candidate | null)[] } | null; done: { nodes: (Candidate | null)[] } | null }
interface StateCount { state: string; count: number }
export interface Rollup {
  state: string;
  contexts: { totalCount: number; checkRunCountsByState: StateCount[] | null; statusContextCountsByState: StateCount[] | null } | null;
}
export interface PullRequestNode {
  title: string; url: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean; headRefOid: string; baseRefName: string;
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null;
  reviewThreads: { pageInfo: { hasNextPage: boolean }; nodes: ({ isResolved: boolean } | null)[] } | null;
  commits: { nodes: ({ commit: { statusCheckRollup: Rollup | null } | null } | null)[] } | null;
}

export class GitHubAdapter {
  constructor(private readonly http: ForgeHttp) {}

  async login(call: Call): Promise<string> {
    const { data, errors } = await this.graphql<{ viewer: { login: string } | null }>('query { viewer { login } }', {}, call);
    if (!data?.viewer?.login) throw graphqlFailure(errors, call.credential);
    return data.viewer.login;
  }

  /**
   * The pull request whose head is `branch` of `head`, opened in that repository or in the one it was forked from.
   * A closed one only counts while the branch still is what was reviewed: a reused branch name is new work.
   */
  async findPullRequest(head: ForgeRepoRef, branch: string, localHead: string | null, call: Call): Promise<{ found: ForgePullRequestRef | null; isDefault: boolean }> {
    const { data, errors } = await this.graphql<{ repository: (CandidateRepo & Partial<NamedRepo> & { parent: CandidateRepo | null }) | null }>(
      FIND, { ...ownerAndName(head.path), branch }, call);
    const repository = data?.repository;
    if (!repository?.open || !repository.done) throw graphqlFailure(errors, call.credential);
    const bases = repository.parent ? [repository, repository.parent] : [repository];
    const pick = (key: 'open' | 'done', accepts: (candidate: Candidate) => boolean): ForgePullRequestRef | null => {
      for (const base of bases) {
        // Other forks use the same branch names; canonical names also survive a renamed repository.
        const found = base[key]?.nodes.find(node => node?.headRepository?.nameWithOwner === repository.nameWithOwner && accepts(node));
        if (found) {
          return {
            repo: { host: GITHUB_HOST, path: base.nameWithOwner }, number: found.number,
            headRepo: repository.nameWithOwner, headBranch: branch,
          };
        }
      }
      return null;
    };
    const found = pick('open', () => true) ?? pick('done', node => !!localHead && node.headRefOid === localHead);
    return { found, isDefault: repository.defaultBranchRef?.name === branch };
  }

  /** The repository a branch lives in and where that branch is on GitHub. */
  async head(repo: string, branch: string, call: Call): Promise<GitHubHead> {
    const { data, errors } = await this.graphql<{ repository: (NamedRepo & { parent: NamedRepo | null; ref: Target | null }) | null }>(
      HEAD, { ...ownerAndName(repo), ref: `refs/heads/${branch}` }, call);
    const found = data?.repository;
    if (!found) throw graphqlFailure(errors, call.credential);
    return {
      repo: found.nameWithOwner,
      defaultBranch: found.defaultBranchRef?.name ?? null,
      parent: found.parent && { repo: found.parent.nameWithOwner, defaultBranch: found.parent.defaultBranchRef?.name ?? null },
      oid: found.ref?.target?.oid ?? null,
    };
  }

  async base(repo: string, branch: string, call: Call): Promise<GitHubBase> {
    const { data, errors } = await this.graphql<{ repository: {
      ref: Target | null; refs: { nodes: ({ name: string } | null)[] } | null; pullRequestTemplates: { filename: string | null; body: string | null }[] | null;
    } | null }>(BASE, { ...ownerAndName(repo), ref: `refs/heads/${branch}` }, call);
    const found = data?.repository;
    if (!found) throw graphqlFailure(errors, call.credential);
    return {
      oid: found.ref?.target?.oid ?? null,
      branches: (found.refs?.nodes ?? []).flatMap(node => node?.name ?? []),
      templates: (found.pullRequestTemplates ?? []).flatMap(({ filename, body }) => body?.trim() ? [{ name: filename || '默认模板', body }] : []),
    };
  }

  /** The open pull request from `head` into `base`; GitHub allows one. */
  async openPullRequest(head: ForgeRepoBranch, base: ForgeRepoBranch, call: Call): Promise<ForgeCreatedPullRequest | null> {
    const query = new URLSearchParams({ state: 'open', head: `${ownerAndName(head.repo).owner}:${head.branch}`, base: base.branch, per_page: '100' });
    const rows = await this.http.json<PullRow[]>({ url: `${pullsUrl(base.repo)}?${query}`, ...call });
    if (!Array.isArray(rows)) throw new ForgeError('bad_response', 'GitHub 没有返回所需的数据');
    // The filter names an owner only, who may have several forks of one repository. An unknown filter is ignored by GitHub.
    const row = rows.find(item => item.head.repo?.full_name === head.repo && item.head.ref === head.branch && item.base.ref === base.branch);
    return row ? toCreated(base.repo, row) : null;
  }

  /** Sent once and never repeated here: after an unclear answer the caller looks for the pull request. */
  async createPullRequest(head: ForgeRepoBranch, base: ForgeRepoBranch, text: { title: string; body: string; draft: boolean }, call: Call): Promise<ForgeCreatedPullRequest> {
    const { owner, name } = ownerAndName(head.repo);
    const body = {
      ...text, base: base.branch, head: head.repo === base.repo ? head.branch : `${owner}:${head.branch}`,
      ...(head.repo === base.repo ? {} : { head_repo: name }),
    };
    try {
      return toCreated(base.repo, await this.http.json<PullRow>({ url: pullsUrl(base.repo), method: 'POST', body, ...call }));
    } catch (error) {
      if (error instanceof ForgeError && (error.code === 'forbidden' || error.code === 'not_found')) {
        throw new ForgeError(error.code, `当前凭据没有在 ${base.repo} 创建 PR 的权限`, error.details);
      }
      throw error;
    }
  }

  async pullRequest(ref: ForgePullRequestRef, call: Call): Promise<ForgePullRequestSummary> {
    const { data, errors } = await this.graphql<{ repository: { pullRequest: PullRequestNode | null } | null }>(
      SUMMARY, { ...ownerAndName(ref.repo.path), number: ref.number }, call);
    const pr = data?.repository?.pullRequest;
    if (!pr) throw graphqlFailure(errors, call.credential);
    return summarize(ref, pr, errors);
  }

  async list(query: ForgePullRequestQuery, call: Call): Promise<ForgePullRequestLists> {
    const request = listQuery(query);
    const { data, errors } = await this.graphql<Partial<Record<ForgeReviewSection, ListPage | null>>>(request.query, request.variables, call);
    if (!data || query.sections.every(section => !data[section])) throw graphqlFailure(errors, call.credential);
    return { sections: Object.fromEntries(query.sections.map(section => [section, toList(data[section])])), incomplete: errors.length > 0 };
  }

  async detail(path: string, number: number, call: Call): Promise<ForgePullRequestDetail> {
    const { data, errors } = await this.graphql<{ repository: { nameWithOwner: string; pullRequest: DetailNode | null } | null }>(
      DETAIL, { ...ownerAndName(path), number }, call);
    const pr = data?.repository?.pullRequest;
    if (!pr) throw graphqlFailure(errors, call.credential);
    const repo = data.repository!.nameWithOwner;
    const ref = { repo: { host: GITHUB_HOST, path: repo }, number, headRepo: pr.headRepository?.nameWithOwner ?? repo, headBranch: pr.headRefName };
    return { summary: summarize(ref, pr, errors), ...toDetail(pr, errors) };
  }

  async files(path: string, number: number, page: number, call: Call): Promise<ForgeFilePage> {
    const url = `${pullsUrl(path)}/${number}/files?per_page=${FILES_PER_PAGE}&page=${page}`;
    const rows = await this.http.json<FileRow[]>({ url, ...call });
    if (!Array.isArray(rows)) throw new ForgeError('bad_response', 'GitHub 没有返回所需的数据');
    return { files: rows.map(toFile), more: rows.length === FILES_PER_PAGE };
  }

  private async graphql<T>(query: string, variables: Record<string, unknown>, call: Call): Promise<{ data: T | null; errors: GraphqlError[] }> {
    if (call.credential.host !== GITHUB_HOST) throw new ForgeError('unsupported_host', '暂不支持该托管平台');
    const reply = await this.http.json<{ data?: T | null; errors?: GraphqlError[] } | null>(
      { url: `${API}/graphql`, method: 'POST', body: { query, variables }, ...call });
    const errors = Array.isArray(reply?.errors) ? reply.errors : [];
    if (errors.some(error => error.type === 'RATE_LIMITED')) throw rateLimited();
    return { data: reply?.data ?? null, errors };
  }
}

function summarize(ref: ForgePullRequestRef, pr: PullRequestNode, errors: readonly GraphqlError[]): ForgePullRequestSummary {
  // A token may read the pull request but not its checks: GitHub then nulls that part and adds an error for it.
  const refused = (field: string) => errors.some(error => error.path?.includes(field));
  const threads = refused('reviewThreads') ? null : pr.reviewThreads;
  return {
    ...ref,
    title: pr.title,
    url: pr.url,
    state: stateOf(pr.state),
    draft: pr.isDraft,
    headOid: pr.headRefOid,
    baseBranch: pr.baseRefName,
    checks: refused('commits') ? { state: 'unavailable', total: 0, failed: 0, pending: 0 }
      : summarizeChecks(pr.commits?.nodes[0]?.commit?.statusCheckRollup ?? null),
    reviewDecision: pr.reviewDecision ? pr.reviewDecision.toLowerCase() as ForgePullRequestSummary['reviewDecision'] : null,
    unresolvedThreads: threads ? threads.nodes.filter(node => node && !node.isResolved).length : null,
    unresolvedIncomplete: threads?.pageInfo.hasNextPage ?? false,
  };
}

function toCreated(repo: string, row: PullRow | null): ForgeCreatedPullRequest {
  if (!Number.isInteger(row?.number) || typeof row?.html_url !== 'string') throw new ForgeError('bad_response', 'GitHub 没有返回所需的数据');
  return { repo, number: row.number, title: row.title, url: row.html_url, draft: !!row.draft };
}

function pullsUrl(path: string): string {
  const { owner, name } = ownerAndName(path);
  return `${API}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/pulls`;
}

function ownerAndName(path: string): { owner: string; name: string } {
  const [owner, name] = path.split('/');
  return { owner, name };
}

const PASSED = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED', 'COMPLETED']);
const FAILED = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);

export function summarizeChecks(rollup: Rollup | null): ForgeChecksSummary {
  if (!rollup) return { state: 'none', total: 0, failed: 0, pending: 0 };
  const counts = [...rollup.contexts?.checkRunCountsByState ?? [], ...rollup.contexts?.statusContextCountsByState ?? []];
  const sum = (accepts: (state: string) => boolean) => counts.reduce((total, row) => total + (accepts(row.state) ? row.count : 0), 0);
  const failed = sum(state => FAILED.has(state));
  // A state GitHub adds later counts as unfinished rather than as passed.
  const pending = sum(state => !FAILED.has(state) && !PASSED.has(state));
  const state = failed || FAILED.has(rollup.state) ? 'failing' : pending || !PASSED.has(rollup.state) ? 'pending' : 'passing';
  return { state, total: rollup.contexts?.totalCount ?? 0, failed, pending };
}

function graphqlFailure(errors: GraphqlError[], { source }: ForgeCredential): ForgeError {
  if (errors.some(error => error.extensions?.saml_failure || /\bSAML\b/.test(error.message ?? ''))) {
    return new ForgeError('sso_required', '该组织要求先为这个凭据授权 SAML 单点登录', { source });
  }
  if (errors.some(error => error.type === 'NOT_FOUND')) return new ForgeError('not_found', '仓库不存在，或当前凭据无权访问', { source });
  if (errors.some(error => error.type === 'FORBIDDEN' || error.type === 'INSUFFICIENT_SCOPES')) {
    return new ForgeError('forbidden', '当前凭据没有读取该内容的权限', { source });
  }
  return new ForgeError('bad_response', 'GitHub 没有返回所需的数据');
}
