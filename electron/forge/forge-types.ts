export const GITHUB_HOST = 'github.com';

export type ForgeCredentialSource = 'app' | 'GH_TOKEN' | 'GITHUB_TOKEN' | 'gh';

export interface ForgeCredential {
  host: string;
  token: string;
  source: ForgeCredentialSource;
}

export interface ForgeRepoRef {
  host: string;
  /** `owner/name`; may hold more segments on hosts with nested groups. */
  path: string;
}

export type ForgeErrorCode =
  | 'signed_out' | 'unauthorized' | 'credential_unreadable' | 'encryption_unavailable' | 'invalid_token'
  | 'forbidden' | 'sso_required' | 'not_found' | 'rate_limited' | 'offline' | 'timeout' | 'cancelled'
  | 'unsupported_host' | 'bad_response' | 'server_error' | 'git_error' | 'rejected';

export interface ForgeFailure {
  code: ForgeErrorCode;
  message: string;
  /** Epoch ms after which the host accepts requests again. */
  retryAt?: number;
  /** A github.com page where the person can solve the problem (SAML authorization). */
  url?: string;
  source?: ForgeCredentialSource;
}

export class ForgeError extends Error {
  constructor(readonly code: ForgeErrorCode, message: string, readonly details: Omit<ForgeFailure, 'code' | 'message'> = {}) {
    super(message);
    this.name = 'ForgeError';
  }

  toFailure(): ForgeFailure {
    return { code: this.code, message: this.message, ...this.details };
  }
}

export interface ForgeAccount {
  host: string;
  login: string;
  source: ForgeCredentialSource;
}

export interface ForgeHostStatus {
  host: string;
  /** Where the credential in use comes from, or null when there is none. */
  source: ForgeCredentialSource | null;
  /** A token is saved in the app, readable or not. */
  saved: boolean;
  account: ForgeAccount | null;
  failure: ForgeFailure | null;
}

export type ForgeChecksState = 'none' | 'pending' | 'passing' | 'failing' | 'unavailable';

export interface ForgeChecksSummary {
  state: ForgeChecksState;
  total: number;
  failed: number;
  pending: number;
}

export interface ForgePullRequestRef {
  repo: ForgeRepoRef;
  number: number;
  headRepo: string;
  headBranch: string;
}

export interface ForgePullRequestSummary extends ForgePullRequestRef {
  title: string;
  url: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  headOid: string;
  baseBranch: string;
  checks: ForgeChecksSummary;
  reviewDecision: 'approved' | 'changes_requested' | 'review_required' | null;
  /** Null when the credential may not read review threads. */
  unresolvedThreads: number | null;
  /** The pull request has more threads than were read, so the count is a lower bound. */
  unresolvedIncomplete: boolean;
  /** Names of the checks that failed; null when the credential may not read checks. */
  failedChecks: string[] | null;
  /** Unresolved threads somebody else started; null when the credential may not read them. */
  openThreads: string[] | null;
}

/** What went wrong with a linked pull request since the person last knew. */
export interface ForgeAlert {
  at: number;
  checks: string[];
  threads: number;
  changesRequested: boolean;
}

/** `session:<id>` or `workstream:<id>`. */
export type ForgeLinkOwner = `session:${string}` | `workstream:${string}`;

export interface ForgeLinkedPullRequest {
  /** `owner/name`. */
  repo: string;
  number: number;
  /** Linked by the person or by creating it here, rather than read from the branch. */
  explicit: boolean;
  /** What GitHub last said; null before the first answer. */
  pullRequest: ForgePullRequestSummary | null;
  /** Why the last read failed. */
  failure: ForgeFailure | null;
  alert: ForgeAlert | null;
}

export type ForgeLinks = Record<ForgeLinkOwner, ForgeLinkedPullRequest>;

/** A conversation or Workstream working in a checkout of a repository. */
export interface ForgePlace {
  owner: ForgeLinkOwner;
  /** Its working folder, or the root of the Workstream's repository. */
  cwd: string;
  /** Null while no branch is checked out. */
  branch: string | null;
}

export type ForgeReviewSection = 'mine' | 'requested' | 'team';

export interface ForgePullRequestQuery {
  sections: ForgeReviewSection[];
  text: string;
  state: 'open' | 'closed';
  /** Continues one section after the rows already shown. */
  cursor?: string;
}

export interface ForgePullRequestItem {
  repo: ForgeRepoRef;
  number: number;
  title: string;
  url: string;
  author: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  createdAt: string;
  updatedAt: string;
  checks: ForgeChecksState;
}

export interface ForgePullRequestList {
  items: ForgePullRequestItem[];
  total: number;
  /** Null once every row was read. */
  cursor: string | null;
}

export interface ForgePullRequestLists {
  sections: Partial<Record<ForgeReviewSection, ForgePullRequestList>>;
  /** GitHub left something out, usually an organization this credential is not authorized for. */
  incomplete: boolean;
}

export interface ForgeReviewer {
  name: string;
  state: 'requested' | 'approved' | 'changes_requested' | 'commented' | 'dismissed';
}

export interface ForgeCheck {
  /** `run:<check run id>`, or `status:<name>` for a service that only reports a state. */
  id: string;
  name: string;
  /** The workflow it belongs to. */
  group: string | null;
  state: 'passed' | 'failed' | 'cancelled' | 'pending' | 'skipped';
  url: string | null;
}

/** How the author of a comment relates to the repository; `outside` is everyone who may not write to it. */
export type ForgeRelation = 'self' | 'owner' | 'member' | 'collaborator' | 'outside';

export interface ForgeComment {
  id: string;
  author: string;
  relation: ForgeRelation;
  /** Untrusted Markdown. */
  body: string;
  at: string;
  url: string;
}

export type ForgeActivity =
  | ({ kind: 'comment' } & ForgeComment)
  | ({ kind: 'review'; state: Exclude<ForgeReviewer['state'], 'requested'> } & ForgeComment)
  | {
    kind: 'thread'; id: string; at: string; path: string; line: number | null; resolved: boolean; outdated: boolean;
    comments: ForgeComment[]; omitted: number;
  }
  | { kind: 'commit'; id: string; oid: string; title: string; author: string; at: string }
  | {
    kind: 'event'; id: string; author: string; at: string;
    event: 'opened' | 'merged' | 'closed' | 'reopened' | 'ready' | 'drafted' | 'force_pushed';
  };

export interface ForgePullRequestDetail {
  summary: ForgePullRequestSummary;
  /** Untrusted Markdown. */
  body: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  conflicting: boolean;
  labels: { name: string; color: string | null }[];
  reviewers: ForgeReviewer[];
  checkRuns: ForgeCheck[];
  checkRunsOmitted: number;
  /** Oldest first. */
  activity: ForgeActivity[];
  activityIncomplete: boolean;
}

/** What the person picked to have fixed, by the ids of the pull request's checks, threads, comments and reviews. */
export interface ForgeFixRequest {
  repo: string;
  number: number;
  checks: string[];
  comments: string[];
  /** For an Orchestrator, which hands the work out and has no checkout of its own. */
  coordinator?: boolean | undefined;
}

export interface ForgeFixPrompt {
  text: string;
  included: number;
  total: number;
  /** What could not be read, such as an expired log. */
  notes: string[];
}

export interface ForgeIssueRef {
  /** `owner/name`. */
  repo: string;
  number: number;
}

/** `repos`: every issue of the repositories in the query. */
export type ForgeIssueSection = 'assigned' | 'repos' | 'mine';

export interface ForgeIssueQuery {
  sections: ForgeIssueSection[];
  text: string;
  state: 'open' | 'closed';
  repos: string[];
  /** Continues one section after the rows already shown. */
  cursor?: string | undefined;
}

export interface ForgeIssueItem extends ForgeIssueRef {
  title: string;
  url: string;
  author: string;
  state: 'open' | 'completed' | 'not_planned';
  createdAt: string;
  updatedAt: string;
  comments: number;
  labels: { name: string; color: string | null }[];
}

export interface ForgeIssueList {
  items: ForgeIssueItem[];
  total: number;
  /** Null once every row was read. */
  cursor: string | null;
}

export interface ForgeIssueLists {
  sections: Partial<Record<ForgeIssueSection, ForgeIssueList>>;
  /** GitHub left something out, usually an organization this credential is not authorized for. */
  incomplete: boolean;
}

export interface ForgeIssueDetail extends ForgeIssueItem {
  /** Untrusted Markdown. */
  body: string;
  relation: ForgeRelation;
  defaultBranch: string | null;
  assignees: string[];
  /** Pull requests that close it, merged or not. */
  pullRequests: { repo: string; number: number; title: string; state: 'open' | 'closed' | 'merged' }[];
  /** Oldest first; `omitted` earlier ones are left out. */
  discussion: ForgeComment[];
  omitted: number;
}

export interface ForgeIssueRequest extends ForgeIssueRef {
  /** Ids of the comments to include. */
  comments: string[];
  /** For an Orchestrator, which hands the work out and has no checkout of its own. */
  coordinator?: boolean | undefined;
}

export type ForgeImportResult = ForgeIssueRef & (
  | { status: 'created' | 'exists'; taskId: string; note: string | null }
  | { status: 'failed'; message: string }
);

/** Commits of a checkout compared with the pull request on GitHub, read now. */
export type ForgePushState =
  | { kind: 'ready'; head: string; ahead: number; uncommitted: number }
  | { kind: 'up-to-date'; uncommitted: number }
  | { kind: 'behind' | 'diverged' }
  | { kind: 'blocked'; reason: string };

export interface ForgeFileChange {
  path: string;
  previousPath: string | null;
  status: 'added' | 'removed' | 'renamed' | 'modified';
  additions: number;
  deletions: number;
  /** Null when GitHub sends none: a binary or very large file. */
  patch: string | null;
}

export interface ForgeFilePage {
  files: ForgeFileChange[];
  more: boolean;
}

export interface ForgeRepoBranch {
  /** `owner/name`. */
  repo: string;
  branch: string;
}

export interface ForgeCreatedPullRequest {
  repo: string;
  number: number;
  title: string;
  url: string;
  draft: boolean;
}

/** What creating a pull request from the checked-out branch would do. */
export interface ForgeCreatePlan {
  /** The checkout this was read from; every later step refuses another branch or commit. */
  identity: string;
  /** The push configuration this was read from. */
  stamp: string;
  remote: string;
  remotes: string[];
  head: ForgeRepoBranch & { oid: string };
  base: ForgeRepoBranch;
  /** Of the repository in `base`; only a merge into it closes issues. */
  defaultBranch: string | null;
  /** Of the repository the branch is pushed to; a submission never pushes it. */
  headDefaultBranch: string | null;
  /** Where the pull request may be opened: the repository it was forked from first, then the branch's own. */
  baseRepos: string[];
  push: 'none' | 'needed' | 'diverged';
  /** Why the branch cannot be pushed from here; empty when it can. */
  pushIssue: string;
  /** Files with uncommitted changes, which stay out of the pull request. */
  uncommitted: number;
  /** Where the branch left the base; null when the base is not known locally. */
  forkPoint: string | null;
  commits: number | null;
  /** The base was read from an older fetch, so `commits` may be too high. */
  commitsStale: boolean;
  templates: { name: string; body: string }[];
  existing: ForgeCreatedPullRequest | null;
}

export type ForgeCreateOutcome =
  /** `warning`: the push needs attention although GitHub has the commit. */
  | { kind: 'created' | 'existing'; pullRequest: ForgeCreatedPullRequest; warning?: string }
  | { kind: 'push-failed'; message: string }
  /** The branch is on GitHub and there certainly is no pull request: trying again is safe. */
  | { kind: 'not-created'; failure: ForgeFailure }
  /** GitHub could not be asked whether the request went through. */
  | { kind: 'unknown'; failure: ForgeFailure };

export type ForgeBranchStatus =
  | { kind: 'not-git' | 'no-branch' | 'no-remote' }
  | { kind: 'unsupported-host'; host: string }
  | { kind: 'no-pull-request'; repo: ForgeRepoRef; branch: string }
  | { kind: 'pull-request'; repo: ForgeRepoRef; branch: string; localHead: string | null; pullRequest: ForgePullRequestSummary }
  | { kind: 'failed'; failure: ForgeFailure };
