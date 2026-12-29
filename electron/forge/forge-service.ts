import { syncRemote } from '../git/git-remotes.js';
import { runToollessTurn } from '../shared/toolless-cli.js';
import {
  branchTarget, createPlan, createPullRequest, type CreatePlanInput, type CreatePullRequestInput, type PushBranch,
} from './forge-create.js';
import { cleanForgeToken, type ForgeCredentials } from './forge-credentials.js';
import { draftPullRequest, type DraftInput } from './forge-pr-draft.js';
import { isSupportedForgeHost } from './forge-remote.js';
import type { ForgeStore } from './forge-store.js';
import type { GitHubAdapter } from './github-adapter.js';
import {
  ForgeError, GITHUB_HOST, type ForgeAccount, type ForgeBranchStatus, type ForgeCreateOutcome, type ForgeCreatePlan, type ForgeCredential, type ForgeFailure,
  type ForgeFilePage, type ForgeHostStatus, type ForgePullRequestDetail, type ForgePullRequestDraft, type ForgePullRequestLists, type ForgePullRequestQuery,
} from './forge-types.js';

const DRAFT_TIMEOUT_MS = 120_000;

export interface ForgeServicePorts {
  push: PushBranch;
  draft: typeof runToollessTurn;
  /** Between two looks at GitHub, which may answer a moment behind a write. */
  wait(ms: number): Promise<void>;
}
const PORTS: ForgeServicePorts = { push: syncRemote, draft: runToollessTurn, wait: ms => new Promise(resolve => { setTimeout(resolve, ms); }) };

export class ForgeService {
  private readonly drafts = new Map<string, AbortController>();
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

  pullRequestFiles(repo: string, number: number, page: number): Promise<ForgeFilePage> {
    return this.read(['files', repo, number, page], call => this.github.files(repo, number, page, call));
  }

  async createPlan(input: CreatePlanInput): Promise<ForgeCreatePlan> {
    const credential = await this.signedIn(GITHUB_HOST);
    return this.watched(credential, () => createPlan(this.github, input, { credential, signal: this.closing.signal }));
  }

  /** Two clicks for one branch and target share one request. */
  createPullRequest(input: CreatePullRequestInput): Promise<ForgeCreateOutcome> {
    return this.read(['create', input.head.repo, input.head.branch, input.base.repo, input.base.branch], call =>
      createPullRequest(this.github, input, call, this.ports));
  }

  /** Only writes a proposal; it needs no credential and sends nothing to GitHub. */
  async draftPullRequest({ requestId, ...input }: DraftInput & { requestId: string }): Promise<ForgePullRequestDraft> {
    if (this.drafts.has(requestId)) throw new ForgeError('draft_failed', '正在起草');
    const controller = new AbortController();
    this.drafts.set(requestId, controller);
    const timeout = AbortSignal.timeout(DRAFT_TIMEOUT_MS);
    try {
      return await draftPullRequest(input, AbortSignal.any([controller.signal, this.closing.signal, timeout]), this.ports.draft, this.credentials.secrets());
    } catch (error) {
      if (controller.signal.aborted || this.closing.signal.aborted) throw new ForgeError('cancelled', '已取消起草');
      if (timeout.aborted) throw new ForgeError('timeout', '起草超时，请重试或自己填写');
      throw error;
    } finally {
      this.drafts.delete(requestId);
    }
  }

  cancelDraft(requestId: string): void {
    this.drafts.get(requestId)?.abort();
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
      const { found, isDefault } = await this.github.findPullRequest(remote, branch, head, { credential, signal });
      if (!found) return { kind: 'no-pull-request', repo: remote, branch, isDefault };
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
