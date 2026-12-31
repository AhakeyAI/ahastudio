import type { MergedPullRequest } from '../git/git-merge-proof.js';
import { syncRemote } from '../git/git-remotes.js';
import {
  branchTarget, createPlan, createPullRequest, remoteRepositories, targetRepository, type CreatePlanInput, type CreatePullRequestInput, type PushBranch,
} from './forge-create.js';
import { cleanForgeToken, type ForgeCredentials } from './forge-credentials.js';
import { isSupportedForgeHost } from './forge-remote.js';
import { buildFixPrompt, type FixSelection } from './forge-fix-prompt.js';
import { buildIssuePrompt, type IssueAudience } from './forge-issues.js';
import { pushFixes, readPushState, type FixSource } from './forge-push.js';
import type { ForgeStore } from './forge-store.js';
import type { GitHubAdapter } from './github-adapter.js';
import {
  ForgeError, GITHUB_HOST, type ForgeAccount, type ForgeBranchStatus, type ForgeCreateOutcome, type ForgeCreatePlan, type ForgeCredential, type ForgeFailure,
  type ForgeFilePage, type ForgeHostStatus, type ForgePullRequestDetail, type ForgePullRequestLists, type ForgePullRequestQuery, type ForgePullRequestRef,
  type ForgeFixPrompt, type ForgeFixRequest, type ForgeIssueDetail, type ForgeIssueLists, type ForgeIssueQuery, type ForgeIssueRef, type ForgePullRequestSummary, type ForgePushState,
} from './forge-types.js';

export interface ForgeServicePorts {
  push: PushBranch;
  /** Between two looks at GitHub, which may answer a moment behind a write. */
  wait(ms: number): Promise<void>;
}
const PORTS: ForgeServicePorts = { push: syncRemote, wait: ms => new Promise(resolve => { setTimeout(resolve, ms); }) };

export class ForgeService {
  private readonly flights = new Map<string, Promise<unknown>>();
  private readonly closing = new AbortController();

  constructor(private readonly store: ForgeStore, private readonly credentials: ForgeCredentials, private readonly github: GitHubAdapter,
    private readonly ports: ForgeServicePorts = PORTS) {}

  /** Which credential would be used and whose account it is. */
  async hostStatus(host: string): Promise<ForgeHostStatus> {
    const status: ForgeHostStatus = { host, source: null, saved: false, account: null, failure: null };
    try {
      requireSupported(host);
      status.saved = await this.store.hasToken(host);
      this.credentials.forget(host);
      const credential = await this.credentials.resolve(host);
      if (!credential) return status;
      status.source = credential.source;
      status.account = await this.account(credential);
    } catch (error) {
      status.failure = toFailure(error);
      status.source ??= status.failure.source ?? null;
    }
    return status;
  }

  /** Saves a token only after GitHub accepted it, so a typo never hides a working `gh` sign-in. */
  async saveToken(host: string, input: string): Promise<ForgeAccount> {
    requireSupported(host);
    const token = cleanForgeToken(input);
    this.credentials.protect(token);
    const account = await this.account({ host, token, source: 'app' }).catch(error => {
      if (error instanceof ForgeError && error.code === 'unauthorized') {
        throw new ForgeError('unauthorized', 'GitHub 不接受这个 Token，请检查是否复制完整或已过期');
      }
      throw error;
    });
    await this.store.saveToken(host, token);
    return account;
  }

  async deleteToken(host: string): Promise<void> {
    requireSupported(host);
    await this.store.deleteToken(host);
  }

  /** The pull request of the branch checked out in `cwd`. */
  async branchStatus(cwd: string): Promise<ForgeBranchStatus> {
    try {
      return await this.readBranch(cwd);
    } catch (error) {
      return { kind: 'failed', failure: toFailure(error) };
    }
  }

  pullRequests(query: ForgePullRequestQuery): Promise<ForgePullRequestLists> {
    return this.read(['list', query], call => this.github.list(query, call));
  }

  pullRequest(repo: string, number: number): Promise<ForgePullRequestDetail> {
    return this.read(['detail', repo, number], call => this.github.detail(repo, number, call));
  }

  /** The short state of a known pull request, for watching it. */
  pullRequestSummary(ref: ForgePullRequestRef): Promise<ForgePullRequestSummary> {
    return this.read(['summary', ref.repo.path, ref.number], call => this.github.pullRequest(ref, call));
  }

  pullRequestFiles(repo: string, number: number, page: number): Promise<ForgeFilePage> {
    return this.read(['files', repo, number, page], call => this.github.files(repo, number, page, call));
  }

  /** Reads everything again: what is on screen may be older than what the person wants fixed. */
  async fixPrompt({ repo, number, checks, comments, coordinator }: ForgeFixRequest, redact: (text: string) => string): Promise<ForgeFixPrompt> {
    const detail = await this.pullRequest(repo, number);
    const wanted = new Set([...checks, ...comments]);
    const picked = detail.checkRuns.filter(check => wanted.has(check.id));
    const failures = await Promise.all(picked.map(async ({ id, group }) => {
      const run = /^run:(\d+)$/.exec(id)?.[1];
      return run ? this.read(['check', repo, id], call => this.github.checkFailure(repo, Number(run), group !== null, call)) : null;
    }));
    const selection: FixSelection = {
      coordinator,
      checks: picked.map((check, index) => ({ check, failure: failures[index] })),
      comments: detail.activity.flatMap(item => item.kind !== 'commit' && item.kind !== 'event' && wanted.has(item.id) ? [item] : []),
    };
    if (!selection.checks.length && !selection.comments.length) throw new ForgeError('not_found', '选中的内容已经不在了，请刷新后重新选择');
    return buildFixPrompt(detail, selection, redact);
  }

  issues(query: ForgeIssueQuery): Promise<ForgeIssueLists> {
    return this.read(['issues', query], call => this.github.issues(query, call));
  }

  issue({ repo, number }: ForgeIssueRef): Promise<ForgeIssueDetail> {
    return this.read(['issue', repo, number], call => this.github.issue({ repo, number }, call));
  }

  /** Read again, as for `fixPrompt`. */
  async issuePrompt(ref: ForgeIssueRef, comments: readonly string[], audience: IssueAudience, redact: (text: string) => string): Promise<{ issue: ForgeIssueDetail; prompt: ForgeFixPrompt }> {
    const issue = await this.issue(ref);
    const wanted = new Set(comments);
    return { issue, prompt: buildIssuePrompt(issue, issue.discussion.filter(({ id }) => wanted.has(id)), redact, audience) };
  }

  async pushState(source: FixSource, repo: string, number: number): Promise<ForgePushState> {
    return readPushState(source, (await this.pullRequest(repo, number)).summary);
  }

  /** The person's click. Pushes exactly the commit they saw, and only on top of what GitHub has right now. */
  async pushFixes(source: FixSource, repo: string, number: number, head: string): Promise<void> {
    await pushFixes(source, (await this.pullRequest(repo, number)).summary, head, this.ports.push);
  }

  async createPlan(input: CreatePlanInput): Promise<ForgeCreatePlan> {
    const credential = await this.signedIn(GITHUB_HOST);
    return this.watched(credential, () => createPlan(this.github, input, { credential, signal: this.closing.signal }));
  }

  /** Two calls at once for one branch and target share one request. A caller that goes away does not stop it. */
  createPullRequest(input: CreatePullRequestInput): Promise<ForgeCreateOutcome> {
    return this.read(['create', input.head.repo, input.head.branch, input.base.repo, input.base.branch], call =>
      createPullRequest(this.github, input, call, this.ports));
  }

  /**
   * The pull request as proof that its branch was delivered: read now, never from memory, and only when it went from
   * a repository this checkout pushes to into the one its target branch stands for, or the one that was forked from.
   * A merge into some other remote of the checkout delivers nothing.
   */
  async mergedPullRequest(ref: ForgePullRequestRef, cwd: string): Promise<MergedPullRequest | null> {
    const pr = await this.pullRequestSummary(ref);
    if (pr.state !== 'merged') return null;
    const own = await remoteRepositories(cwd);
    const [head, base] = [pr.headRepo.toLowerCase(), pr.repo.path.toLowerCase()];
    if (!own.has(head)) return null;
    const target = await targetRepository(cwd, pr.baseBranch);
    if (!target) return null;
    if (base !== target) {
      const { parent } = await this.read(['parent', target], call => this.github.head(target, pr.baseBranch, call));
      if (parent?.repo.toLowerCase() !== base) return null;
    }
    return { url: pr.url, number: pr.number, baseBranch: pr.baseBranch, headOid: pr.headOid };
  }

  /** Every credential used so far, to keep them out of text that leaves the app. */
  secrets(): string[] {
    return this.credentials.secrets();
  }

  dispose(): void {
    this.closing.abort();
    this.credentials.dispose();
  }

  private async read<T>(key: unknown[], work: (call: { credential: ForgeCredential; signal: AbortSignal }) => Promise<T>): Promise<T> {
    const credential = await this.signedIn(GITHUB_HOST);
    return this.once(JSON.stringify([credential.token, ...key]), () => this.watched(credential, () => work({ credential, signal: this.closing.signal })));
  }

  private async signedIn(host: string): Promise<ForgeCredential> {
    const credential = await this.credentials.resolve(host);
    if (!credential) throw new ForgeError('signed_out', '尚未登录 GitHub');
    return credential;
  }

  private async readBranch(cwd: string): Promise<ForgeBranchStatus> {
    const target = await branchTarget(cwd);
    if (target.kind !== 'ready') return target;
    const { repo: remote, branch, head } = target;
    const credential = await this.signedIn(remote.host);
    const signal = this.closing.signal;
    // Keyed by what is asked rather than by folder, so a branch switched meanwhile never gets the old answer.
    return this.once(JSON.stringify([credential.token, remote.path, branch, head]), () => this.watched(credential, async () => {
      const found = await this.github.findPullRequest(remote, branch, head, { credential, signal });
      if (!found) return { kind: 'no-pull-request', repo: remote, branch };
      const pullRequest = await this.github.pullRequest(found, { credential, signal });
      return { kind: 'pull-request', repo: remote, branch, localHead: head, pullRequest };
    }));
  }

  private account(credential: ForgeCredential): Promise<ForgeAccount> {
    return this.watched(credential, async () => ({
      host: credential.host,
      source: credential.source,
      login: await this.github.login({ credential, signal: this.closing.signal }),
    }));
  }

  /** After a rejected token the next attempt reads gh again: the person may have signed in anew. */
  private async watched<T>(credential: ForgeCredential, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ForgeError && error.code === 'unauthorized') this.credentials.forget(credential.host);
      throw error;
    }
  }

  private once<T>(key: string, work: () => Promise<T>): Promise<T> {
    const running = this.flights.get(key) as Promise<T> | undefined;
    if (running) return running;
    const flight = work().finally(() => this.flights.delete(key));
    this.flights.set(key, flight);
    return flight;
  }
}

function requireSupported(host: string): void {
  if (!isSupportedForgeHost(host)) throw new ForgeError('unsupported_host', '暂不支持该托管平台');
}

export function toFailure(error: unknown): ForgeFailure {
  if (error instanceof ForgeError) return error.toFailure();
  // The message of an unexpected error may hold paths or response text.
  return { code: 'bad_response', message: '读取 GitHub 状态失败' };
}
