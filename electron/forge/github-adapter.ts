import { rateLimited, type ForgeHttp } from './forge-http.js';
import {
  ForgeError, GITHUB_HOST,
  type ForgeChecksSummary, type ForgeCredential, type ForgePullRequestRef, type ForgePullRequestSummary, type ForgeRepoRef,
} from './forge-types.js';

const GRAPHQL = 'https://api.github.com/graphql';

interface GraphqlError { type?: string; message?: string; path?: (string | number)[]; extensions?: { saml_failure?: boolean } }
interface Call { credential: ForgeCredential; signal?: AbortSignal }

const CANDIDATES = `
  open: pullRequests(first: 50, states: OPEN, headRefName: $branch, orderBy: {field: CREATED_AT, direction: DESC}) { ...Candidates }
  done: pullRequests(first: 20, states: [CLOSED, MERGED], headRefName: $branch, orderBy: {field: CREATED_AT, direction: DESC}) { ...Candidates }`;

const FIND = `query($owner: String!, $name: String!, $branch: String!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner ${CANDIDATES}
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

interface Candidate { number: number; headRefOid: string; headRepository: { nameWithOwner: string } | null }
interface CandidateRepo { nameWithOwner: string; open: { nodes: (Candidate | null)[] } | null; done: { nodes: (Candidate | null)[] } | null }
interface StateCount { state: string; count: number }
interface Rollup {
  state: string;
  contexts: { totalCount: number; checkRunCountsByState: StateCount[] | null; statusContextCountsByState: StateCount[] | null } | null;
}
interface PullRequestNode {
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
  async findPullRequest(head: ForgeRepoRef, branch: string, localHead: string | null, call: Call): Promise<ForgePullRequestRef | null> {
    const { data, errors } = await this.graphql<{ repository: (CandidateRepo & { parent: CandidateRepo | null }) | null }>(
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
    return pick('open', () => true) ?? pick('done', node => !!localHead && node.headRefOid === localHead);
  }

  async pullRequest(ref: ForgePullRequestRef, call: Call): Promise<ForgePullRequestSummary> {
    const { data, errors } = await this.graphql<{ repository: { pullRequest: PullRequestNode | null } | null }>(
      SUMMARY, { ...ownerAndName(ref.repo.path), number: ref.number }, call);
    const pr = data?.repository?.pullRequest;
    if (!pr) throw graphqlFailure(errors, call.credential);
    // A token may read the pull request but not its checks: GitHub then nulls that part and adds an error for it.
    const refused = (field: string) => errors.some(error => error.path?.includes(field));
    const threads = refused('reviewThreads') ? null : pr.reviewThreads;
    return {
      ...ref,
      title: pr.title,
      url: pr.url,
      state: pr.state === 'MERGED' ? 'merged' : pr.state === 'CLOSED' ? 'closed' : 'open',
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

  private async graphql<T>(query: string, variables: Record<string, unknown>, call: Call): Promise<{ data: T | null; errors: GraphqlError[] }> {
    if (call.credential.host !== GITHUB_HOST) throw new ForgeError('unsupported_host', '暂不支持该托管平台');
    const reply = await this.http.json<{ data?: T | null; errors?: GraphqlError[] } | null>(
      { url: GRAPHQL, method: 'POST', body: { query, variables }, ...call });
    const errors = Array.isArray(reply?.errors) ? reply.errors : [];
    if (errors.some(error => error.type === 'RATE_LIMITED')) throw rateLimited();
    return { data: reply?.data ?? null, errors };
  }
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
