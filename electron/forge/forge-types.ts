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
  | 'unsupported_host' | 'bad_response' | 'server_error' | 'git_error';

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
}

export type ForgeBranchStatus =
  | { kind: 'not-git' | 'no-branch' | 'no-remote' }
  | { kind: 'unsupported-host'; host: string }
  | { kind: 'no-pull-request'; repo: ForgeRepoRef; branch: string }
  | { kind: 'pull-request'; repo: ForgeRepoRef; branch: string; localHead: string | null; pullRequest: ForgePullRequestSummary }
  | { kind: 'failed'; failure: ForgeFailure };
