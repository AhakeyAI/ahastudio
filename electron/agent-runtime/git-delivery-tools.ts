import { randomUUID } from 'node:crypto';
import type { PermissionCeiling } from '../orchestration/agent-permissions.js';
import { FULL_GIT_OID, resolveBranchRefOid, runGitCommand, validateRepoRelativePath } from '../git/git-exec.js';
import { bindRepository, compareBranches, overlapHints, resolveCommitOid, resolveRemoteDefaultBranch } from '../git/git-compare.js';
import {
  commitContentFingerprint,
  controlledGitCommit,
  precheckControlledCommit,
  type CommitContentFingerprint,
  type WorktreeBaseline,
} from '../git/git-controlled-commit.js';
import {
  abortIntegrationMerge,
  continueIntegrationMerge,
  finalizeIntegrationTarget,
  integrationBranchName,
  mergeIntoIntegration,
  prepareIntegrationWorktree,
  previewGitMerge,
  unmergedPaths,
  type MergeStrategy,
} from '../git/git-merge.js';
import { pushPinnedCommit, readRemoteIdentity, remoteBranchOid, type PinnedPushResult, type RemoteIdentity } from '../git/git-push.js';
import {
  evaluateGitDeliveryAccess,
  isGitDeliveryCeiling,
  readGitDeliveryConfig,
  shortBranchName,
  validatePushDestination,
  type DriverIsolationCapability,
  type GitDeliveryAccess,
  type GitDeliveryCeiling,
  type GitDeliveryRole,
  type GitDeliveryTargetConfig,
} from './git-delivery-policy.js';
import { canonicalHash, type GitDeliveryApprovalView } from './git-delivery-approvals.js';
import { noteHostCommit } from '../git/worker-git.js';
import { activeGitHooks, type ActiveGitHooks } from '../git/git-hooks.js';
import { hookTrustScope, personTrust } from '../shared/person-trust.js';
import type { AgentToolDef } from './tool-defs.js';
import { cleanupAgentWorktree, type MergedPullRequest } from './worktree.js';

/**
 * D7.1 managed Git delivery tools shared by the Workstream and Swarm planes (docs/adr-d7-1-managed-git-delivery.md):
 * `GitCommit`, `GitPush`, `GitMergePreview`, `GitMerge`, `GitCleanup`. Stateless: the host resolves
 * who is calling from its own records (never from tool arguments), persists every write-ahead record
 * through the ports before the Git side effect, and recomputes `evaluateGitDeliveryAccess` on every
 * call, so no earlier result is ever a grant.
 */

export const GIT_DELIVERY_TOOL_NAMES = ['GitCommit', 'GitPush', 'GitMergePreview', 'GitMerge', 'GitCleanup'] as const;
export type GitDeliveryToolName = (typeof GIT_DELIVERY_TOOL_NAMES)[number];
export const GIT_MERGE_ACTIONS = ['prepare', 'merge', 'continue', 'abort', 'finalize'] as const;
export type GitMergeAction = (typeof GIT_MERGE_ACTIONS)[number];
/** Tools a writer sub-agent (own worktree) may call; the rest are coordinator-only. */
export const GIT_WRITER_TOOLS: readonly GitDeliveryToolName[] = ['GitCommit', 'GitPush'];

export function isGitDeliveryToolName(tool: string): tool is GitDeliveryToolName {
  return (GIT_DELIVERY_TOOL_NAMES as readonly string[]).includes(tool);
}

const OID_SCHEMA = { type: 'string', description: 'Full 40/64-character commit OID.' };

export const GIT_DELIVERY_TOOL_DEFS: Record<GitDeliveryToolName, AgentToolDef> = {
  GitCommit: {
    description: 'Commit your own reviewed changes on your own branch (writer sub-agents in their own worktree only). Pass the exact paths, a message, the HEAD you reviewed (expectedHeadOid) and optionally expectedBlobs {path: blob|null}. Hooks always run; no amend, no --no-verify, no extra Git arguments. Refused when the person\'s delivery ceiling is keep-changes.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Repo-relative paths to commit; nothing else is staged.' },
        message: { type: 'string' },
        expectedHeadOid: OID_SCHEMA,
        expectedBlobs: { type: 'object', additionalProperties: { type: ['string', 'null'] } },
      },
      required: ['paths', 'message', 'expectedHeadOid'],
    },
  },
  GitPush: {
    description: 'Push one pinned commit to an authorized remote. Sub-agents push only their own branch; the coordinator pushes the integration branch or, with deliver-target, the delivery target after GitMerge finalize. Never forces or deletes. An unknown outcome is checked once with ls-remote and never retried automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        sourceOid: OID_SCHEMA,
        remote: { type: 'string', description: 'Remote name, e.g. "origin" (must be in the person\'s allowed remotes).' },
        targetRef: { type: 'string', description: 'Destination branch (`name` or `refs/heads/name`).' },
      },
      required: ['sourceOid', 'remote', 'targetRef'],
    },
  },
  GitMergePreview: {
    description: 'Coordinator only, read-only: compare agents\' branches with the target (unique commits, changed files, uncommitted files) and simulate each merge (fast-forward / mergeable / conflict with exact files / already merged). Never writes the repository.',
    inputSchema: {
      type: 'object',
      properties: {
        sources: { type: 'array', items: { type: 'string' }, description: 'Agents (@handle / member name / id) whose branches to preview.' },
        targetRef: { type: 'string', description: 'Default: the delivery target branch.' },
      },
      required: ['sources'],
    },
  },
  GitMerge: {
    description: 'Coordinator only. Integrates agents\' branches in a host-owned `aha/integration/<id>` worktree, never in the main checkout. action: prepare (targetRef?) | merge (source, expectedSourceOid = the sourceOid GitMergePreview reported, strategy?) | continue (resolvedFiles) | abort | finalize (verifiedOid, expectedTargetOid?; only under deliver-target; otherwise stop once the integration is checked and tell the person it is ready: they merge it themselves from the Activity Center). On conflict, spawn a temporary integration agent in the integration worktree to resolve it (SpawnAgent integration=true), stop it (ArchiveAgent), then continue or abort. Merge one source at a time; finalize with the integration HEAD you checked. A paused or person-taken-over integration waits for the person.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: [...GIT_MERGE_ACTIONS] },
        targetRef: { type: 'string' },
        source: { type: 'string', description: 'merge: agent (@handle / member name / id) whose branch to merge, or the target branch name to bring in commits it gained since prepare (no expectedSourceOid needed; check the result again afterwards).' },
        expectedSourceOid: OID_SCHEMA,
        strategy: { type: 'string', enum: ['auto', 'no-ff', 'ff-only'] },
        resolvedFiles: { type: 'array', items: { type: 'string' } },
        verifiedOid: OID_SCHEMA,
        expectedTargetOid: OID_SCHEMA,
      },
      required: ['action'],
    },
  },
  GitCleanup: {
    description: 'Coordinator only. Removes a finished agent\'s worktree and branch only when proven safe (no live writer or terminal, clean tree, branch contained by the delivery target or without unique commits); anything unproven is kept with reasons. target "integration" cleans the integration worktree after finalize. Never forces.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: { type: 'string', description: 'Agent (@handle / member name / id) whose worktree to clean up.' },
        target: { type: 'string', enum: ['agent', 'integration'] },
      },
    },
  },
};

// ---------------------------------------------------------------- persisted records

export type GitIntegrationSourceStatus = 'pending' | 'in_integration' | 'merged_target' | 'pushed';
export type GitPendingActionKind = 'commit' | 'push' | 'merge' | 'continue' | 'abort' | 'finalize';

export interface GitIntegrationSource {
  /** Workstream agent id or Swarm member id. */
  agentId: string;
  label: string;
  branch: string;
  expectedCommitOid: string;
  status: GitIntegrationSourceStatus;
  updatedAt: string;
}

/** Write-ahead record of one managed Git step, persisted before the side effect (I4). */
export interface GitPendingAction {
  operationId: string;
  kind: GitPendingActionKind;
  expectedSourceOid: string | null;
  expectedTargetOid: string | null;
  headOid: string | null;
  mergeHeadOid: string | null;
  startedAt: string;
  /** Commit-only: the explicit path list used to prove a recovered commit's exact scope. */
  paths?: string[];
  sourceAgentId?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
  remote?: string | null;
  destinationRef?: string | null;
  /** Push-only: the credential-free push URL pinned when the WAL was written; recovery refuses a redirected remote. */
  remoteUrl?: string | null;
}

export interface GitIntegrationRecord {
  id: string;
  repoIdentity: string;
  repoRootPath: string;
  integrationBranch: string;
  worktreePath: string | null;
  targetRef: string;
  /** Target OID the integration was prepared from (moves with finalize). */
  targetOid: string;
  remoteIdentity: RemoteIdentity | null;
  sources: GitIntegrationSource[];
  ceilingSnapshot: GitDeliveryCeiling;
  headOid: string | null;
  conflictFiles: string[];
  verifiedIntegrationOid: string | null;
  finalizedOid: string | null;
  /** The branch name on the remote a pull request was submitted from. */
  remoteBranch?: string;
  /** Merged on the host through a pull request. Never a finalized OID: the target holds other commits after a squash. */
  deliveredByPr?: { url: string; number: number; headOid: string; at: string };
  paused: boolean;
  takenOverByPerson: boolean;
  pauseReason: string | null;
  pendingAction: GitPendingAction | null;
  createdAt: string;
  updatedAt: string;
  /** The last startup recovery of this scope threw; kept until a resume, settle or completed reconcile. */
  recoveryError?: { message: string; operationId: string | null; at: string } | null;
}

const PENDING_KINDS = new Set<string>(['commit', 'push', 'merge', 'continue', 'abort', 'finalize']);
const SOURCE_STATUSES = new Set<string>(['pending', 'in_integration', 'merged_target', 'pushed']);

function str(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function oid(value: unknown): string | null {
  return typeof value === 'string' && FULL_GIT_OID.test(value) ? value.toLowerCase() : null;
}

export function readGitPendingAction(raw: unknown): GitPendingAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!str(r.operationId) || !PENDING_KINDS.has(String(r.kind))) return null;
  return {
    operationId: str(r.operationId)!,
    kind: r.kind as GitPendingActionKind,
    expectedSourceOid: oid(r.expectedSourceOid),
    expectedTargetOid: oid(r.expectedTargetOid),
    headOid: oid(r.headOid),
    mergeHeadOid: oid(r.mergeHeadOid),
    startedAt: str(r.startedAt) ?? new Date(0).toISOString(),
    // Malformed paths become an empty list: a moved branch then stays pending instead of failing open.
    ...(r.paths !== undefined ? { paths: Array.isArray(r.paths) ? r.paths.filter((p): p is string => typeof p === 'string') : [] } : {}),
    ...(str(r.sourceAgentId) ? { sourceAgentId: str(r.sourceAgentId) } : {}),
    ...(str(r.branch) ? { branch: str(r.branch) } : {}),
    ...(str(r.worktreePath) ? { worktreePath: str(r.worktreePath) } : {}),
    ...(str(r.remote) ? { remote: str(r.remote) } : {}),
    ...(str(r.destinationRef) ? { destinationRef: str(r.destinationRef) } : {}),
    ...(str(r.remoteUrl) ? { remoteUrl: str(r.remoteUrl) } : {}),
  };
}

/** Normalizes a persisted integration record; null for anything that does not describe one. */
export function readGitIntegrationRecord(raw: unknown): GitIntegrationRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id);
  const branch = id ? integrationBranchName(id) : null;
  if (!id || !branch || !str(r.repoRootPath) || !str(r.targetRef)) return null;
  const sources = Array.isArray(r.sources) ? r.sources : [];
  const remote = r.remoteIdentity && typeof r.remoteIdentity === 'object' ? r.remoteIdentity as Record<string, unknown> : null;
  return {
    id,
    repoIdentity: str(r.repoIdentity) ?? '',
    repoRootPath: str(r.repoRootPath)!,
    integrationBranch: branch,
    worktreePath: str(r.worktreePath),
    targetRef: str(r.targetRef)!,
    targetOid: oid(r.targetOid) ?? '',
    remoteIdentity: remote && str(remote.name) ? { name: str(remote.name)!, url: str(remote.url) } : null,
    sources: sources.flatMap((s) => {
      if (!s || typeof s !== 'object') return [];
      const v = s as Record<string, unknown>;
      if (!str(v.agentId) || !str(v.branch)) return [];
      return [{
        agentId: str(v.agentId)!, label: str(v.label) ?? str(v.agentId)!, branch: str(v.branch)!,
        expectedCommitOid: oid(v.expectedCommitOid) ?? '',
        status: SOURCE_STATUSES.has(String(v.status)) ? v.status as GitIntegrationSourceStatus : 'pending',
        updatedAt: str(v.updatedAt) ?? '',
      }];
    }),
    ceilingSnapshot: isGitDeliveryCeiling(r.ceilingSnapshot) ? r.ceilingSnapshot : 'keep-changes',
    headOid: oid(r.headOid),
    conflictFiles: Array.isArray(r.conflictFiles) ? r.conflictFiles.filter((f): f is string => typeof f === 'string') : [],
    verifiedIntegrationOid: oid(r.verifiedIntegrationOid),
    finalizedOid: oid(r.finalizedOid),
    ...(shortBranchName(str(r.remoteBranch)) ? { remoteBranch: shortBranchName(str(r.remoteBranch))! } : {}),
    ...(deliveredByPrOf(r.deliveredByPr) ? { deliveredByPr: deliveredByPrOf(r.deliveredByPr)! } : {}),
    paused: r.paused === true,
    takenOverByPerson: r.takenOverByPerson === true,
    pauseReason: str(r.pauseReason),
    pendingAction: readGitPendingAction(r.pendingAction),
    createdAt: str(r.createdAt) ?? '',
    updatedAt: str(r.updatedAt) ?? '',
    ...(recoveryErrorOf(r.recoveryError) ? { recoveryError: recoveryErrorOf(r.recoveryError) } : {}),
  };
}

function deliveredByPrOf(raw: unknown): GitIntegrationRecord['deliveredByPr'] | null {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  const url = str(v.url);
  const headOid = oid(v.headOid);
  return url && headOid && Number.isInteger(v.number) ? { url, number: Number(v.number), headOid, at: str(v.at) ?? '' } : null;
}

function recoveryErrorOf(raw: unknown): GitIntegrationRecord['recoveryError'] {
  if (!raw || typeof raw !== 'object') return null;
  const v = raw as Record<string, unknown>;
  const message = str(v.message);
  return message ? { message, operationId: str(v.operationId), at: str(v.at) ?? '' } : null;
}

/** The persisted delivery config: absent (legacy) stays null so the policy falls back to keep-changes. */
export function persistedGitDeliveryConfig(raw: unknown): GitDeliveryTargetConfig | null {
  return raw && typeof raw === 'object' ? readGitDeliveryConfig(raw) : null;
}

// ---------------------------------------------------------------- ports

export class GitDeliveryRefusal extends Error {
  constructor(
    readonly code: 'permission_denied' | 'invalid_argument' | 'operation_rejected' | 'state_read_only' | 'not_found',
    message: string,
    readonly data: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'GitDeliveryRefusal';
  }
}

function refuse(code: GitDeliveryRefusal['code'], message: string, data: Record<string, unknown> = {}): never {
  throw new GitDeliveryRefusal(code, message, { reason: code, ...data });
}

/** Who is calling, resolved by the host from its own records. */
export interface GitDeliveryActor {
  role: GitDeliveryRole;
  label: string;
  agentId: string | null;
  worktreePath: string | null;
  branch: string | null;
  ownsBranch: boolean;
  baseCommit: string | null;
  baseline: WorktreeBaseline | null;
  isolation: Partial<DriverIsolationCapability> | null;
  /** Set for a temporary integration agent working in the integration worktree. */
  integrationId: string | null;
  pendingAction: GitPendingAction | null;
  /** The sub-agent's driver, named in isolation refusals. */
  driver?: { cliId: string; platform: string; mode?: string | null } | null;
}

export interface GitDeliveryScope {
  /** Newer-version snapshot: zero side effects. */
  readOnly: boolean;
  repoRootPath: string | null;
  /** Persisted person config; null = legacy record (keep-changes). */
  config: GitDeliveryTargetConfig | null;
  /** The level the person asked for (sets the task goal); null = local commits only. */
  goal: GitDeliveryCeiling | null;
  parentCeiling: PermissionCeiling | null | undefined;
  /** Final delivery target branch (short name). */
  deliveryTarget: string | null;
  integration: GitIntegrationRecord | null;
}

export interface GitDeliverySource {
  agentId: string;
  label: string;
  branch: string;
  worktreePath: string | null;
}

export interface GitDeliveryPorts {
  scope(): GitDeliveryScope;
  actor(): GitDeliveryActor;
  resolveSource(ref: string): GitDeliverySource | null;
  /** Persists the record and makes it durable; throws when it cannot. */
  saveIntegration(next: GitIntegrationRecord | null): Promise<void>;
  saveActorPending(next: GitPendingAction | null): Promise<void>;
  /** The caller is its worktree's current single writer (WriterFence). */
  assertWriter(): boolean | Promise<boolean>;
  /** A temporary integration agent of this integration may still be writing. */
  integrationWritersLive(integrationId: string): boolean;
  /** An agent, terminal or setup occupies this directory (fails closed on throw). */
  isWorktreeBusy(path: string): Promise<boolean>;
  /** GitCleanup of one agent's worktree through `cleanupAgentWorktree` (host knows ownership and activity). */
  cleanupAgent(ref: string): Promise<Record<string, unknown>>;
  /** Asks the host now whether the pull request of this integration was merged; null when it was not or cannot be told. */
  mergedPullRequest?(repoRootPath: string): Promise<MergedPullRequest | null>;
  /**
   * Integration scope every managed Git step serializes on: the Workstream (shared by its nested
   * Swarms) or a standalone Swarm. Default: the bound repository.
   */
  scopeKey?(): string;
  now?(): string;
  newId?(): string;
  /** Actionable failures (auth, setup trust) for the person; optional so hosts without an issue view still work. */
  reportIssue?(issue: Omit<GitDeliveryIssue, 'at'> & { at?: string }): void;
  clearIssues?(filter: GitDeliveryIssueFilter): void;
  /** A managed commit or push finished (quiet record). */
  recordActivity?(activity: GitDeliveryActivity): void;
  /**
   * Person-only ASK approvals of this scope. Without it a push that only driver isolation limits, and
   * any step that would run untrusted hooks, is refused.
   */
  approvals?: GitApprovalPort;
}

/** The scope's approval queue and session trust as the engine sees them (the plane adds who to notify). */
export interface GitApprovalPort {
  /** The person trusted this scope's managed pushes for the running session. */
  trusted(): boolean;
  request(input: {
    view: Omit<GitDeliveryApprovalView, 'id' | 'requestedAt' | 'plane' | 'swarmId'>;
    execute: () => Promise<Record<string, unknown>>;
    remember?: () => Promise<void>;
  }): { approvalId: string; deduped: boolean };
}

/** The exact payload the person approved; the engine re-derives and compares it before executing. */
export interface GitApprovedPayload {
  payloadHash: string;
  payload: Record<string, unknown>;
  fingerprint: CommitContentFingerprint | null;
}

/** `sourceAgentId` of a step that brings the delivery target's newer commits into the integration. */
const TARGET_SOURCE = '@target';

export interface GitDeliveryRunOptions {
  approved?: GitApprovedPayload;
}

/** Verified-isolation stand-in used only to ask "would every other limit allow this?". */
const ISOLATION_WAIVED: DriverIsolationCapability = { isolatedIndex: true, sharedRefsGuarded: true, siblingWorktreesGuarded: true };

// ---------------------------------------------------------------- runtime issues and recent activity

export type GitDeliveryIssueKind = 'auth_failed' | 'setup_trust' | 'recovery_failed';

/** An actionable delivery problem the person should see (runtime only, except a persisted recovery failure). */
export interface GitDeliveryIssue {
  kind: GitDeliveryIssueKind;
  message: string;
  operationId: string | null;
  /** The agent / member whose step failed; null for the coordinator or the scope itself. */
  actorId: string | null;
  /** Set when the failed step belongs to the integration (its push, prepare or recovery). */
  integrationId?: string | null;
  at: string;
}

export interface GitDeliveryIssueFilter {
  kind?: GitDeliveryIssueKind;
  /** Matches only issues of this actor (null = coordinator / scope issues). */
  actorId?: string | null;
  operationId?: string;
  /** Matches only issues tied to an integration. */
  integration?: boolean;
}

/** One finished managed commit or push, shown as a quiet record (never an alert). */
export interface GitDeliveryActivity {
  kind: 'commit' | 'push';
  actorId: string | null;
  label: string;
  branch: string | null;
  oid: string;
  destinationRef?: string | null;
  at: string;
}

export const GIT_RECENT_ACTIVITY_LIMIT = 20;

/** Where engine steps report issues and finished steps (a Workstream or a standalone Swarm). */
export interface GitDeliveryIssueSink {
  reportIssue(issue: Omit<GitDeliveryIssue, 'at'> & { at?: string }): void;
  clearIssues(filter: GitDeliveryIssueFilter): void;
  recordActivity(activity: GitDeliveryActivity): void;
}

/** Stable identity of an issue within its scope: one row per failed operation (or actor, or scope). */
export function gitIssueKey(issue: Pick<GitDeliveryIssue, 'kind' | 'operationId' | 'actorId'>, scope: string): string {
  return `${issue.kind}:${issue.operationId ?? issue.actorId ?? scope}`;
}

function issueMatches(issue: GitDeliveryIssue, filter: GitDeliveryIssueFilter): boolean {
  if (filter.kind && issue.kind !== filter.kind) return false;
  if ('actorId' in filter && (issue.actorId ?? null) !== (filter.actorId ?? null)) return false;
  if (filter.operationId !== undefined && issue.operationId !== filter.operationId) return false;
  if (filter.integration && !issue.integrationId) return false;
  return true;
}

/**
 * Per-scope runtime issues and the last finished managed commits / pushes. Nothing here is
 * persisted; a recovery failure is also kept on the integration record so it survives a restart.
 */
export class GitDeliveryBoard {
  private readonly issues = new Map<string, Map<string, GitDeliveryIssue>>();
  private readonly activity = new Map<string, GitDeliveryActivity[]>();

  constructor(private readonly onChange: (scope: string) => void = () => undefined) {}

  report(scope: string, input: Omit<GitDeliveryIssue, 'at'> & { at?: string }): void {
    const issue: GitDeliveryIssue = { ...input, operationId: input.operationId ?? null, actorId: input.actorId ?? null, at: input.at ?? new Date().toISOString() };
    let map = this.issues.get(scope);
    if (!map) this.issues.set(scope, map = new Map());
    const key = gitIssueKey(issue, scope);
    // A retried push gets a new operation id; the actor still has one credential problem, not one per attempt.
    if (issue.kind === 'auth_failed') {
      for (const [k, v] of map) {
        if (k !== key && v.kind === 'auth_failed' && v.actorId === issue.actorId && (v.integrationId ?? null) === (issue.integrationId ?? null)) map.delete(k);
      }
    }
    const prev = map.get(key);
    map.set(key, prev ? { ...issue, at: prev.at } : issue);
    if (!prev || prev.message !== issue.message) this.onChange(scope);
  }

  clear(scope: string, filter: GitDeliveryIssueFilter): boolean {
    const map = this.issues.get(scope);
    if (!map) return false;
    let removed = false;
    for (const [k, v] of map) {
      if (issueMatches(v, filter)) { map.delete(k); removed = true; }
    }
    if (!map.size) this.issues.delete(scope);
    if (removed) this.onChange(scope);
    return removed;
  }

  list(scope: string): GitDeliveryIssue[] {
    return [...(this.issues.get(scope)?.values() ?? [])].sort((a, b) => a.at.localeCompare(b.at));
  }

  record(scope: string, entry: GitDeliveryActivity): void {
    const list = this.activity.get(scope) ?? [];
    list.push(entry);
    if (list.length > GIT_RECENT_ACTIVITY_LIMIT) list.splice(0, list.length - GIT_RECENT_ACTIVITY_LIMIT);
    this.activity.set(scope, list);
    this.onChange(scope);
  }

  /** Newest first. */
  recent(scope: string): GitDeliveryActivity[] {
    return [...(this.activity.get(scope) ?? [])].reverse();
  }

  sink(scope: string): GitDeliveryIssueSink {
    return {
      reportIssue: (issue) => this.report(scope, issue),
      clearIssues: (filter) => { this.clear(scope, filter); },
      recordActivity: (entry) => this.record(scope, entry),
    };
  }
}

/** Snapshot rows: runtime issues plus a persisted recovery failure the runtime map no longer holds. */
export function gitDeliveryIssuesFor(board: GitDeliveryBoard, scope: string, integration: GitIntegrationRecord | null): GitDeliveryIssue[] {
  const list = board.list(scope);
  const saved = integration?.recoveryError;
  if (integration && saved && !list.some((i) => i.kind === 'recovery_failed')) {
    list.push({ kind: 'recovery_failed', message: saved.message, operationId: saved.operationId, actorId: null, integrationId: integration.id, at: saved.at });
  }
  return list;
}

const AUTH_FAILURE = /authentication failed|could not read username|permission denied \(publickey\)|\b403\b|auth_failed|invalid username or password/i;

/** A push failure caused by missing or rejected credentials (retrying will not help until the person fixes them). */
export function isGitAuthFailure(error: unknown, code?: unknown): boolean {
  if (code === 'auth_failed') return true;
  return typeof error === 'string' && AUTH_FAILURE.test(error);
}

const SETUP_TRUST_REFUSAL = /未授权初始化|setup_untrusted/i;

/** An integration worktree preparation refused because the person has not trusted the repo's setup command. */
export function isSetupTrustRefusal(error: unknown, code?: unknown): boolean {
  if (code === 'setup_untrusted') return true;
  return typeof error === 'string' && SETUP_TRUST_REFUSAL.test(error);
}

/** The person (or a completed reconcile) settled a recovery failure: the record drops it. */
export function withoutRecoveryError(record: GitIntegrationRecord): GitIntegrationRecord {
  if (!record.recoveryError) return record;
  const { recoveryError: _drop, ...rest } = record;
  return rest;
}

// ---------------------------------------------------------------- per-scope serialization

const gitScopeTails = new Map<string, Promise<void>>();

/** Serialization key of one integration scope (a Workstream incl. nested Swarms, or a standalone Swarm). */
export function gitScopeKey(kind: 'workstream' | 'swarm', id: string): string {
  return `${kind}:${id}`;
}

/** Runs `fn` after every earlier step of the same scope settled (FIFO, failures do not break the chain). */
export async function withGitScopeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = gitScopeTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => mine);
  gitScopeTails.set(key, tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (gitScopeTails.get(key) === tail) gitScopeTails.delete(key);
  }
}

/** A managed Git step of this scope is running or queued. */
export function gitScopeBusy(key: string): boolean {
  return gitScopeTails.has(key);
}

const WRITER_ROLES = new Set<GitDeliveryRole>(['task-agent', 'swarm-member']);
const COORDINATOR_ROLES = new Set<GitDeliveryRole>(['orchestrator', 'coordinator']);

function arg(args: Record<string, unknown>, key: string): string | null {
  return str(args[key]);
}

async function parentsOf(cwd: string, commit: string): Promise<string[] | null> {
  const res = await runGitCommand(['--no-replace-objects', 'rev-list', '--parents', '-n', '1', commit], { cwd, readOnly: true }).catch(() => null);
  if (!res || res.exitCode !== 0) return null;
  return res.stdout.trim().split(/\s+/).slice(1).map((v) => v.toLowerCase());
}

async function mergeHeadOf(cwd: string): Promise<string | null | undefined> {
  const res = await runGitCommand(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], { cwd, readOnly: true }).catch(() => null);
  if (!res) return undefined;
  const value = res.stdout.trim().toLowerCase();
  return res.exitCode === 0 && FULL_GIT_OID.test(value) ? value : null;
}

/**
 * Recomputed on every call; `projectRepoIdentity` is the identity of the host's own repository.
 * `waived` is the same evaluation with isolation counted as verified, computed only for a writer
 * sub-agent that isolation limits: it answers whether every non-isolation limit passes.
 */
async function accessFor(scope: GitDeliveryScope, actor: GitDeliveryActor, cwd: string | null): Promise<{ access: GitDeliveryAccess; repoIdentity: string | null; waived: GitDeliveryAccess | null }> {
  const [target, project] = await Promise.all([
    cwd ? bindRepository(cwd) : Promise.resolve(null),
    scope.repoRootPath ? bindRepository(scope.repoRootPath) : Promise.resolve(null),
  ]);
  const repoIdentity = target && !('ok' in target) ? target.repoIdentity : null;
  const projectRepoIdentity = project && !('ok' in project) ? project.repoIdentity : null;
  const access = evaluateGitDeliveryAccess({
    config: scope.config,
    repoIdentity,
    projectRepoIdentity,
    requests: scope.goal ? [{ source: 'person', level: scope.goal }] : [],
    parentCeiling: scope.parentCeiling,
    role: actor.role,
    isolation: actor.isolation,
  });
  const waived = WRITER_ROLES.has(actor.role) && access.limits.some((l) => l.source === 'isolation')
    ? evaluateGitDeliveryAccess({
      config: scope.config,
      repoIdentity,
      projectRepoIdentity,
      requests: scope.goal ? [{ source: 'person', level: scope.goal }] : [],
      parentCeiling: scope.parentCeiling,
      role: actor.role,
      isolation: ISOLATION_WAIVED,
    })
    : null;
  return { access, repoIdentity, waived };
}

/** Where a re-derived payload differs from the approved one; never commits or pushes on drift. */
function approvalDrift(approved: GitApprovedPayload, payload: Record<string, unknown>, fingerprint: CommitContentFingerprint | null): Record<string, unknown> {
  const before = approved.fingerprint;
  if (before && fingerprint && (before.headOid !== fingerprint.headOid || before.branch !== fingerprint.branch)) {
    return { ok: false, code: 'head_mismatch', error: 'HEAD 或分支在审批期间变化了，已拒绝执行；没有提交未经审阅的内容。', headOid: fingerprint.headOid };
  }
  if (before && fingerprint) {
    const was = new Map(before.files.map((f) => [f.path, JSON.stringify(f)]));
    const changed = fingerprint.files.filter((f) => was.get(f.path) !== JSON.stringify(f)).map((f) => f.path);
    if (changed.length || JSON.stringify(before.index) !== JSON.stringify(fingerprint.index)) {
      return { ok: false, code: 'content_changed', error: '待提交文件的内容或暂存状态在审批期间变化了，已拒绝执行；没有提交未经审阅的内容。', paths: changed };
    }
  }
  if (approved.payload.sourceOid !== undefined && approved.payload.sourceOid !== payload.sourceOid) {
    return { ok: false, code: 'stale_oid', error: '要推送的提交在审批期间变化了，已拒绝执行。' };
  }
  if (approved.payload.remoteUrl !== undefined && approved.payload.remoteUrl !== payload.remoteUrl) {
    return { ok: false, code: 'remote_changed', error: '远程地址在审批期间变化了，已拒绝推送。' };
  }
  return { ok: false, code: 'payload_changed', error: '操作内容与人批准的不一致，已拒绝执行。' };
}

function deniedBy(access: GitDeliveryAccess, what: string, actor?: GitDeliveryActor): never {
  const limit = access.limits.find((l) => l.level === access.effective);
  if (limit?.source === 'isolation') {
    const driver = actor?.driver;
    const label = `${driver?.cliId ?? '未知驱动'}/${driver?.platform ?? process.platform}${driver?.mode ? `/${driver.mode}` : ''}`;
    refuse('permission_denied', `${what}被拒绝：当前驱动 (${label}) 尚未通过受管 Git 写隔离验证，只能在自己的分支本地提交。`, {
      effective: access.effective,
      limits: access.limits,
      driver: driver ?? null,
    });
  }
  refuse('permission_denied', `${what}被拒绝：当前交付能力为 ${access.effective}${limit ? `（${limit.reason}）` : ''}。`, {
    effective: access.effective,
    limits: access.limits,
  });
}

const hookReason = (hooks: ActiveGitHooks) => `会在本机运行仓库 Hook（${hooks.names.join('、')}），这组 Hook 还没有得到信任`;

function rememberHooks(hooks: ActiveGitHooks | null, repoIdentity: string | null): { remember?: () => Promise<void> } {
  return hooks && repoIdentity ? { remember: () => personTrust.add(hookTrustScope(repoIdentity), hooks.fingerprint) } : {};
}

function requireOid(value: unknown, field: string): string {
  const v = oid(value);
  if (!v) refuse('invalid_argument', `${field} 必须是完整 OID。`);
  return v;
}

/**
 * True only when `remote` still resolves to the push URL pinned in the WAL: `ls-remote` against a
 * remote that was redirected since then proves nothing about the push that was started.
 */
async function remoteStillPinned(cwd: string, remote: string, pinnedUrl: string | null | undefined): Promise<boolean> {
  if (!pinnedUrl) return false;
  const identity = await readRemoteIdentity(cwd, remote);
  return Boolean(identity && identity.url === pinnedUrl);
}

/**
 * Brings an integration record in line with the Git state after a restart (or before reuse):
 * completed steps advance, a conflicted merge stays addressable, anything unknown pauses the
 * integration with `unknown_outcome`. A record the person took over is never reclaimed by the host;
 * only the person's own resume / settle passes `{ person: true }` to reconcile it.
 */
export async function reconcileGitIntegration(
  record: GitIntegrationRecord,
  at: string = new Date().toISOString(),
  opts: { person?: boolean } = {},
): Promise<{ record: GitIntegrationRecord; changed: boolean; outcome: string }> {
  const pending = record.pendingAction;
  if (!pending || (record.takenOverByPerson && !opts.person)) return { record, changed: false, outcome: pending && record.takenOverByPerson ? 'taken_over' : 'none' };
  const next: GitIntegrationRecord = structuredClone(record);
  const done = (outcome: string) => {
    next.pendingAction = null;
    next.updatedAt = at;
    return { record: next, changed: true, outcome };
  };
  const unknown = () => {
    next.paused = true;
    // A person's pause (stopping / taken over) stays visible; the pending record itself carries the unknown step.
    if (!next.takenOverByPerson && next.pauseReason !== 'stopping') next.pauseReason = 'unknown_outcome';
    next.updatedAt = at;
    return { record: next, changed: true, outcome: 'unknown' };
  };
  const cwd = next.worktreePath;
  if (pending.kind === 'push') {
    if (!pending.remote || !pending.destinationRef || !pending.expectedSourceOid) return unknown();
    if (!await remoteStillPinned(next.repoRootPath, pending.remote, pending.remoteUrl ?? next.remoteIdentity?.url)) return unknown();
    const remoteOid = await remoteBranchOid(next.repoRootPath, pending.remote, pending.destinationRef, 15_000);
    if (remoteOid === pending.expectedSourceOid) {
      for (const source of next.sources) if (source.status === 'merged_target') { source.status = 'pushed'; source.updatedAt = at; }
      return done('completed');
    }
    return unknown();
  }
  if (pending.kind === 'finalize') {
    const target = shortBranchName(next.targetRef);
    const tip = target ? (await resolveBranchRefOid(next.repoRootPath, target))?.toLowerCase() ?? null : null;
    if (tip && tip === pending.headOid) {
      next.finalizedOid = tip;
      next.targetOid = tip;
      for (const source of next.sources) if (source.status === 'in_integration') { source.status = 'merged_target'; source.updatedAt = at; }
      return done('completed');
    }
    if (tip && tip === pending.expectedTargetOid) return done('not_started');
    return unknown();
  }
  if (pending.kind === 'commit') return done('not_applicable');
  if (!cwd) return unknown();
  const head = await resolveCommitOid(cwd, 'HEAD');
  const mergeHead = await mergeHeadOf(cwd);
  if (!head || mergeHead === undefined) return unknown();
  const markSource = (status: GitIntegrationSourceStatus) => {
    if (pending.sourceAgentId === TARGET_SOURCE) next.targetOid = pending.mergeHeadOid ?? pending.expectedSourceOid ?? next.targetOid;
    const source = next.sources.find((s) => s.agentId === pending.sourceAgentId);
    if (source) { source.status = status; source.updatedAt = at; }
  };
  if (pending.kind === 'merge' || pending.kind === 'continue') {
    const parents = head !== pending.headOid ? await parentsOf(cwd, head) : null;
    const source = pending.mergeHeadOid ?? pending.expectedSourceOid;
    if (!mergeHead && head !== pending.headOid && source
      && ((parents && parents.length === 2 && parents[0] === pending.headOid && parents[1] === source) || head === source)) {
      next.headOid = head;
      next.conflictFiles = [];
      next.verifiedIntegrationOid = null;
      markSource('in_integration');
      return done('completed');
    }
    if (head === pending.headOid && mergeHead && mergeHead === source) {
      next.pendingAction = { ...pending, kind: 'merge', mergeHeadOid: mergeHead };
      next.conflictFiles = (await unmergedPaths(cwd)) ?? next.conflictFiles;
      next.updatedAt = at;
      return { record: next, changed: true, outcome: 'conflicted' };
    }
    if (head === pending.headOid && !mergeHead && pending.kind === 'merge' && !pending.mergeHeadOid) {
      const dirty = await runGitCommand(['status', '--porcelain=v1', '-uno'], { cwd, readOnly: true }).catch(() => null);
      if (dirty && dirty.exitCode === 0 && !dirty.stdout.trim()) return done('not_started');
    }
    return unknown();
  }
  if (pending.kind === 'abort') {
    if (head === pending.headOid && !mergeHead) {
      next.conflictFiles = [];
      return done('completed');
    }
    if (head === pending.headOid && mergeHead && mergeHead === pending.mergeHeadOid) {
      next.pendingAction = { ...pending, kind: 'merge' };
      next.updatedAt = at;
      return { record: next, changed: true, outcome: 'conflicted' };
    }
    return unknown();
  }
  return unknown();
}

/**
 * The person resumes an integration they paused or took over: the record adopts the integration
 * worktree's current HEAD (the person may have fixed things by hand), keeps a merge that is still
 * in progress addressable, and clears the pause. Fails closed (null) when the worktree cannot be read.
 */
export async function resumeGitIntegration(record: GitIntegrationRecord, at: string = new Date().toISOString()): Promise<GitIntegrationRecord | null> {
  const next: GitIntegrationRecord = withoutRecoveryError(structuredClone(record));
  next.paused = false;
  next.takenOverByPerson = false;
  next.pauseReason = null;
  next.updatedAt = at;
  const cwd = next.worktreePath;
  if (!cwd) {
    next.pendingAction = null;
    return next;
  }
  const head = await resolveCommitOid(cwd, 'HEAD');
  const mergeHead = await mergeHeadOf(cwd);
  if (!head || mergeHead === undefined) return null;
  if (head !== next.headOid) {
    next.verifiedIntegrationOid = null;
    // The person added work to what the pull request delivered: that is waiting again.
    delete next.deliveredByPr;
  }
  next.headOid = head;
  if (mergeHead) {
    const pending = next.pendingAction;
    next.pendingAction = {
      operationId: pending?.operationId ?? randomUUID().replace(/-/g, '').slice(0, 16), kind: 'merge',
      expectedSourceOid: pending?.expectedSourceOid ?? mergeHead, expectedTargetOid: pending?.expectedTargetOid ?? null,
      headOid: head, mergeHeadOid: mergeHead, startedAt: pending?.startedAt ?? at,
      ...(pending?.sourceAgentId ? { sourceAgentId: pending.sourceAgentId } : {}),
      ...(pending?.branch ? { branch: pending.branch } : {}),
    };
    next.conflictFiles = (await unmergedPaths(cwd)) ?? next.conflictFiles;
  } else {
    next.pendingAction = null;
    next.conflictFiles = [];
  }
  return next;
}

export type ActorPendingOutcome = 'completed' | 'not_started' | 'not_applicable' | 'diverged' | 'unknown';

/**
 * Settles a sub-agent's own pending commit / push from Git state. `pending: null` clears the WAL;
 * otherwise the WAL is kept and `outcome` says why (`diverged`: Git moved somewhere else,
 * `unknown`: the state cannot be proven). A push clears only when the pinned remote's branch sits
 * exactly at the expected OID.
 */
export async function settleActorPending(pending: GitPendingAction, repoRootPath: string): Promise<{ outcome: ActorPendingOutcome; pending: GitPendingAction | null }> {
  const keep = (outcome: ActorPendingOutcome) => ({ outcome, pending });
  if (pending.kind === 'commit') {
    if (!pending.branch || !pending.headOid) return keep('unknown');
    const tip = (await resolveBranchRefOid(repoRootPath, pending.branch))?.toLowerCase() ?? null;
    if (!tip) return keep('unknown');
    if (tip === pending.headOid) return { outcome: 'not_started', pending: null };
    const parents = await parentsOf(repoRootPath, tip);
    if (!parents) return keep('unknown');
    if (parents.length !== 1 || parents[0] !== pending.headOid) return keep('diverged');
    if (pending.paths === undefined) return { outcome: 'completed', pending: null }; // Pending records written before path tracking.
    const expected = new Set(pending.paths.map((p) => validateRepoRelativePath(p, repoRootPath)));
    if (expected.has(null)) return keep('unknown');
    const changed = await runGitCommand(['-c', 'core.quotePath=false', 'diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z', tip], { cwd: repoRootPath, readOnly: true }).catch(() => null);
    if (!changed || changed.exitCode !== 0 || changed.truncated) return keep('unknown');
    const files = changed.stdout.split('\0').filter(Boolean);
    return files.length === expected.size && files.every((p) => expected.has(p)) ? { outcome: 'completed', pending: null } : keep('diverged');
  }
  if (pending.kind === 'push') {
    if (!pending.remote || !pending.destinationRef || !pending.expectedSourceOid) return keep('unknown');
    if (!await remoteStillPinned(repoRootPath, pending.remote, pending.remoteUrl)) return keep('unknown');
    const remoteOid = await remoteBranchOid(repoRootPath, pending.remote, pending.destinationRef, 15_000);
    if (remoteOid === undefined || remoteOid === null) return keep('unknown');
    return remoteOid === pending.expectedSourceOid ? { outcome: 'completed', pending: null } : keep('diverged');
  }
  return { outcome: 'not_applicable', pending: null };
}

/** Settles a sub-agent's own pending commit / push from Git state; null clears it, the same object keeps it. */
export async function reconcileActorPending(pending: GitPendingAction, repoRootPath: string): Promise<GitPendingAction | null> {
  return (await settleActorPending(pending, repoRootPath)).pending;
}

// ---------------------------------------------------------------- person operations

/** What the person's takeover / resume / settle need from a host (one integration scope). */
export interface GitPersonPorts {
  scopeKey: string;
  read(): GitIntegrationRecord | null;
  save(next: GitIntegrationRecord | null): Promise<void>;
  /** A temporary integration agent may still be writing (no OS-confirmed exit yet). */
  writersLive(): boolean;
  now(): string;
}

/**
 * The person takes the integration over (ADR D7.1): `stopping` is durable first, so no
 * queued step starts afterwards; then the in-flight step of the scope settles and every integration
 * writer is stopped behind its OS exit. Only then is the record `taken_over`. A stop that cannot be
 * confirmed leaves it `stopping` (never reported as taken over).
 */
export async function takeoverGitIntegration(ports: GitPersonPorts & { stopWriters(): Promise<void> }): Promise<GitIntegrationRecord> {
  const first = ports.read();
  if (!first) refuse('not_found', '没有进行中的整合。');
  if (!first.takenOverByPerson) await ports.save({ ...first, paused: true, takenOverByPerson: false, pauseReason: 'stopping', updatedAt: ports.now() });
  const stopped = ports.stopWriters();
  stopped.catch(() => undefined);
  await withGitScopeLock(ports.scopeKey, async () => undefined);
  await stopped;
  if (ports.writersLive()) {
    refuse('operation_rejected', '临时整合 Agent 还没有确认退出；整合保持“停止中”，请确认残留进程已结束后再接管。', { reason: 'stop_unconfirmed' });
  }
  return withGitScopeLock(ports.scopeKey, async () => {
    const latest = ports.read();
    if (!latest) refuse('not_found', '没有进行中的整合。');
    // A writer may have come back between the stop and this lock; `taken_over` must never hide it.
    if (ports.writersLive()) {
      refuse('operation_rejected', '临时整合 Agent 还没有确认退出；整合保持“停止中”，请确认残留进程已结束后再接管。', { reason: 'stop_unconfirmed' });
    }
    const next: GitIntegrationRecord = { ...latest, paused: true, takenOverByPerson: true, pauseReason: 'taken_over', updatedAt: ports.now() };
    await ports.save(next);
    return next;
  });
}

/**
 * The person hands a paused or taken-over integration back. The pending step is reconciled against
 * Git first (a push or finalize that finished before the takeover advances the record); a push or
 * finalize whose outcome still cannot be proven is refused and stays visible for `settle`.
 */
export async function resumeGitIntegrationByPerson(ports: GitPersonPorts): Promise<GitIntegrationRecord> {
  return withGitScopeLock(ports.scopeKey, async () => {
    const record = ports.read();
    if (!record) refuse('not_found', '没有进行中的整合。');
    // A takeover that could not confirm its writers' exit stays `stopping`; resuming would race it.
    if (record.pauseReason === 'stopping') refuse('operation_rejected', '接管仍在停止中（写入者尚未确认退出）；请先重试接管，确认停止后再恢复。', { reason: 'takeover_stopping' });
    if (ports.writersLive()) refuse('operation_rejected', '临时整合 Agent 仍在运行；先让它停下再恢复。', { reason: 'writer_still_running' });
    let current = record;
    if (record.pendingAction) {
      const reconciled = await reconcileGitIntegration(record, ports.now(), { person: true });
      if (reconciled.outcome === 'unknown' && (record.pendingAction.kind === 'push' || record.pendingAction.kind === 'finalize')) {
        refuse('operation_rejected', `上一次 ${record.pendingAction.kind} 的结果仍无法确认；请核对远程 / 目标分支后用“核对 / 丢弃待定操作”处理，再恢复。`, {
          reason: 'unknown_outcome', pendingAction: record.pendingAction,
        });
      }
      current = reconciled.record;
    }
    const next = await resumeGitIntegration(current, ports.now());
    if (!next) refuse('operation_rejected', '无法读取整合工作树的状态，暂时不能恢复。', { reason: 'unknown_outcome' });
    await ports.save(next);
    return next;
  });
}

export type GitSettleMode = 'reconcile' | 'discard';

/**
 * The person settles the integration's own pending step: `reconcile` re-checks it against Git,
 * `discard` drops it after the person inspected the worktree (only while the integration is paused
 * and no integration writer is live). The pause itself stays until the person resumes.
 */
export async function settleIntegrationPendingByPerson(ports: GitPersonPorts, mode: GitSettleMode): Promise<{ outcome: string; integration: GitIntegrationRecord }> {
  return withGitScopeLock(ports.scopeKey, async () => {
    const record = ports.read();
    if (!record) refuse('not_found', '没有进行中的整合。');
    if (!record.pendingAction) {
      if (!record.recoveryError) return { outcome: 'none', integration: record };
      const next = withoutRecoveryError(record);
      await ports.save(next);
      return { outcome: 'none', integration: next };
    }
    if (mode === 'discard') {
      if (!record.paused) refuse('operation_rejected', '只有暂停或接管中的整合才能丢弃待定操作。', { reason: 'integration_not_paused' });
      if (ports.writersLive()) refuse('operation_rejected', '临时整合 Agent 仍在运行；先让它停下。', { reason: 'writer_still_running' });
      const next: GitIntegrationRecord = { ...withoutRecoveryError(record), pendingAction: null, conflictFiles: [], updatedAt: ports.now() };
      await ports.save(next);
      return { outcome: 'discarded', integration: next };
    }
    const reconciled = await reconcileGitIntegration(record, ports.now(), { person: true });
    const settled = withoutRecoveryError(reconciled.record);
    if (reconciled.changed || settled !== reconciled.record) await ports.save(settled);
    return { outcome: reconciled.outcome, integration: settled };
  });
}

/** The person settles one sub-agent's pending commit / push (`discard` after inspecting its worktree). */
export async function settleActorPendingByPerson(
  scopeKey: string,
  input: { read(): GitPendingAction | null; repoRootPath: string | null; save(next: GitPendingAction | null): Promise<void> },
  mode: GitSettleMode,
): Promise<{ outcome: string; pendingAction: GitPendingAction | null }> {
  return withGitScopeLock(scopeKey, async () => {
    const pending = input.read();
    if (!pending) return { outcome: 'none', pendingAction: null };
    if (mode === 'discard') {
      await input.save(null);
      return { outcome: 'discarded', pendingAction: null };
    }
    if (!input.repoRootPath) return { outcome: 'unknown', pendingAction: pending };
    const settled = await settleActorPending(pending, input.repoRootPath);
    if (settled.pending === null) await input.save(null);
    return { outcome: settled.outcome, pendingAction: settled.pending };
  });
}

// ---------------------------------------------------------------- engine

export class GitDeliveryEngine {
  constructor(private readonly ports: GitDeliveryPorts) {}

  private now(): string {
    return this.ports.now?.() ?? new Date().toISOString();
  }

  private newId(): string {
    return this.ports.newId?.() ?? randomUUID().replace(/-/g, '').slice(0, 16);
  }

  /** Serialization key of this engine's integration scope. */
  scopeKey(): string {
    return this.ports.scopeKey?.() ?? `repo:${this.ports.scope().repoRootPath ?? ''}`;
  }

  async run(tool: string, args: Record<string, unknown>, opts: GitDeliveryRunOptions = {}): Promise<Record<string, unknown>> {
    if (!isGitDeliveryToolName(tool)) refuse('not_found', `未知的 Git 工具：${tool}`);
    // Every managed step reads its records inside the scope lock, so it always sees the result of
    // the previous step and any person pause persisted before it started.
    return withGitScopeLock(this.scopeKey(), () => this.dispatch(tool, args, opts));
  }

  private async dispatch(tool: GitDeliveryToolName, args: Record<string, unknown>, opts: GitDeliveryRunOptions): Promise<Record<string, unknown>> {
    switch (tool) {
      case 'GitCommit': return this.commit(args, opts);
      case 'GitPush': return this.push(args, opts);
      case 'GitMergePreview': return this.preview(args);
      case 'GitMerge': return this.merge(args);
      case 'GitCleanup': return this.cleanup(args);
    }
  }

  /**
   * The person's own click in the review card. Their decision stands in for the ceiling and the target
   * allowlist, never for a protected branch, the reviewed OIDs or a Git check.
   */
  async finalizeByPerson(args: { verifiedOid: string; expectedTargetOid: string }): Promise<Record<string, unknown>> {
    return withGitScopeLock(this.scopeKey(), async () => {
      const scope = this.ports.scope();
      this.mutable(scope, '合入目标分支');
      return this.finalize(scope, args, null);
    });
  }

  /**
   * The push behind a pull request the person asked for in this turn. Their request stands in for the ceiling and
   * the remote allowlist, never for a protected branch, the integration HEAD or a branch that is not this integration's.
   */
  async pushForPullRequest(args: { sourceOid: string; remote: string; branch: string; defaultBranch?: string | null }): Promise<PinnedPushResult> {
    return withGitScopeLock(this.scopeKey(), async () => {
      const scope = this.ports.scope();
      this.mutable(scope, '推送整合分支');
      const record = this.activeIntegration(scope);
      if (record.pendingAction) refuse('operation_rejected', `整合有未完成的 ${record.pendingAction.kind}，先完成或中止。`);
      this.assertNotDelivered(record);
      this.assertNoIntegrationWriter(record);
      const sourceOid = requireOid(args.sourceOid, 'sourceOid');
      const cwd = record.repoRootPath;
      const tip = (await resolveBranchRefOid(cwd, record.integrationBranch))?.toLowerCase() ?? null;
      if (sourceOid !== record.headOid || sourceOid !== tip) refuse('operation_rejected', '整合分支已变化，请重新检查。', { reason: 'stale_oid' });
      const branch = shortBranchName(args.branch);
      const identity = await readRemoteIdentity(cwd, args.remote);
      if (!branch || !identity) refuse('operation_rejected', '远程不存在、有多个推送地址，或分支名无效。', { reason: 'remote_unconfirmed' });
      // What GitHub says and what the clone recorded; the latter is missing in a repository that was not cloned.
      const defaults = [await resolveRemoteDefaultBranch(cwd, identity.name), args.defaultBranch].map(shortBranchName).filter(Boolean);
      const own = branch === record.integrationBranch || branch === record.remoteBranch;
      if (!own && !defaults.length) refuse('permission_denied', `无法确认 ${identity.name} 的默认分支，没有推送。`, { reason: 'unconfirmed_destination' });
      if ([shortBranchName(record.targetRef), ...defaults, ...scope.config?.protectedBranches ?? [], ...scope.config?.allowedTargetBranches ?? []].includes(branch)) {
        refuse('permission_denied', `不能推送到 ${branch}：它是默认分支、受保护分支或交付目标。`, { reason: 'protected_destination' });
      }
      const destinationRef = `refs/heads/${branch}`;
      if (!own) {
        const existing = await remoteBranchOid(cwd, identity.name, destinationRef);
        if (existing === undefined) refuse('operation_rejected', '无法读取远程分支，没有推送。', { reason: 'remote_unconfirmed' });
        if (existing) refuse('operation_rejected', `远程已有分支 ${branch}，请换一个名字。`, { reason: 'branch_taken' });
      }
      const pending: GitPendingAction = {
        operationId: this.newId(), kind: 'push', expectedSourceOid: sourceOid, expectedTargetOid: null, headOid: sourceOid,
        mergeHeadOid: null, startedAt: this.now(), remote: identity.name, destinationRef, branch: record.integrationBranch, remoteUrl: identity.url,
      };
      const previousBranch = record.remoteBranch;
      const staged = await this.stageIntegration((next) => {
        if (next.pendingAction || next.headOid !== sourceOid) refuse('operation_rejected', '整合状态在检查期间变化了，请重新调用。', { reason: 'stale_integration' });
        next.remoteIdentity = identity;
        next.remoteBranch = branch;
        next.pendingAction = pending;
      });
      const result = await pushPinnedCommit({ cwd, remote: identity.name, sourceOid, destinationRef });
      const unknown = !result.ok && result.status === 'unknown';
      await this.settleIntegration(staged, (next) => {
        if (unknown) return;
        next.pendingAction = null;
        // A refused name is not this integration's: the next submission may choose another.
        if (result.ok) return;
        if (previousBranch) next.remoteBranch = previousBranch;
        else delete next.remoteBranch;
      }, unknown);
      const actor = this.ports.actor();
      if (result.ok) {
        this.ports.clearIssues?.({ kind: 'auth_failed', actorId: actor.agentId });
        this.ports.recordActivity?.({ kind: 'push', actorId: actor.agentId, label: actor.label, branch: record.integrationBranch, oid: sourceOid, destinationRef, at: this.now() });
      }
      return result;
    });
  }

  private assertNotDelivered(record: GitIntegrationRecord): void {
    if (record.deliveredByPr) {
      refuse('operation_rejected', `这次整合已通过 PR #${record.deliveredByPr.number} 合入。先 GitCleanup(target="integration")，新的工作再 GitMerge(action="prepare") 新建整合。`, { reason: 'delivered_by_pull_request' });
    }
  }

  private mutable(scope: GitDeliveryScope, tool: string): void {
    if (scope.readOnly) refuse('state_read_only', `快照来自更新版本，只能查看；${tool} 已被拒绝。`);
  }

  private async persist(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      refuse('operation_rejected', `无法持久化 Git 操作记录，已拒绝执行：${error instanceof Error ? error.message : String(error)}`, { reason: 'persist_failed' });
    }
  }

  private coordinator(actor: GitDeliveryActor, tool: string): void {
    if (!COORDINATOR_ROLES.has(actor.role)) refuse('permission_denied', `${tool} 只有协调者可以调用。`);
  }

  private activeIntegration(scope: Pick<GitDeliveryScope, 'integration'>): GitIntegrationRecord {
    const record = scope.integration;
    if (!record || !record.worktreePath) refuse('operation_rejected', '还没有整合工作树：先调用 GitMerge(action="prepare")。', { reason: 'no_integration' });
    if (record.takenOverByPerson || record.paused) {
      refuse('operation_rejected', `整合已暂停（${record.takenOverByPerson ? '人已接管' : record.pauseReason ?? '已暂停'}），等人恢复后再继续。`, {
        reason: 'integration_paused', pauseReason: record.pauseReason, takenOverByPerson: record.takenOverByPerson,
      });
    }
    return record;
  }

  /**
   * Persists a write-ahead change on top of the latest saved record (re-read and saved in the same
   * tick), refusing when the person paused the integration since this step started.
   */
  private async stageIntegration(mutate: (next: GitIntegrationRecord) => void): Promise<GitIntegrationRecord> {
    const next = structuredClone(this.activeIntegration(this.ports.scope()));
    mutate(next);
    next.updatedAt = this.now();
    await this.persist(() => this.ports.saveIntegration(next));
    return next;
  }

  /**
   * Applies a finished Git step to the latest saved record. `paused`, `takenOverByPerson` and
   * `pauseReason` are never cleared here: a takeover that started meanwhile always survives, and an
   * unknown outcome only adds a pause when the person has not already paused the integration.
   */
  private async settleIntegration(fallback: GitIntegrationRecord, apply: (next: GitIntegrationRecord) => void, unknownOutcome = false): Promise<GitIntegrationRecord> {
    const latest = this.ports.scope().integration ?? fallback;
    const next = structuredClone(latest);
    apply(next);
    next.paused = latest.paused;
    next.takenOverByPerson = latest.takenOverByPerson;
    next.pauseReason = latest.pauseReason;
    if (unknownOutcome && !latest.paused) {
      next.paused = true;
      next.pauseReason = 'unknown_outcome';
    }
    next.updatedAt = this.now();
    await this.persist(() => this.ports.saveIntegration(next));
    return next;
  }

  /**
   * Decides how a writer step that the current access refuses may still proceed. Only when every
   * non-isolation limit passes (`waived` allows it) and the scope has an approval port: an approved
   * replay runs, session trust runs, otherwise the person is asked. Anything else is refused as before.
   */
  private gate(
    access: GitDeliveryAccess,
    waived: GitDeliveryAccess | null,
    can: (a: GitDeliveryAccess) => boolean,
    opts: GitDeliveryRunOptions,
    what: string,
    actor: GitDeliveryActor,
  ): { access: GitDeliveryAccess; gate: 'open' | 'approved' | 'trusted' | 'ask' } {
    if (can(access)) return { access, gate: opts.approved ? 'approved' : 'open' };
    if (!waived || !this.ports.approvals) deniedBy(access, what, actor);
    if (!can(waived)) deniedBy(waived, what, actor);
    if (opts.approved) return { access: waived, gate: 'approved' };
    return { access: waived, gate: this.ports.approvals.trusted() ? 'trusted' : 'ask' };
  }

  /** Hooks this step would run on the host and the person has not trusted for this repository; null when there are none. */
  private untrustedHooks(hooks: ActiveGitHooks | null, repoIdentity: string | null): ActiveGitHooks | null {
    return hooks && !(repoIdentity && personTrust.has(hookTrustScope(repoIdentity), hooks.fingerprint)) ? hooks : null;
  }

  private approvalRequired(approvalId: string, deduped: boolean, tool: 'GitCommit' | 'GitPush', reason: string): Record<string, unknown> {
    return {
      ok: false, code: 'approval_required', status: 'approval_required', approvalId, deduped,
      message: `${tool} 需要人批准：${reason}。已把这次操作（精确的内容）提交给人审批（${approvalId}）。不要重复调用；人在界面上处理后，宿主会发消息告诉你结果（批准时会直接执行，无需你重新调用）。`,
    };
  }

  // GitCommit ----------------------------------------------------------------------------------

  private async commit(args: Record<string, unknown>, opts: GitDeliveryRunOptions = {}): Promise<Record<string, unknown>> {
    const scope = this.ports.scope();
    let actor = this.ports.actor();
    if (!WRITER_ROLES.has(actor.role)) refuse('permission_denied', 'GitCommit 只供在自己 worktree 中工作的子 Agent 使用。');
    if (actor.integrationId) refuse('permission_denied', '临时整合 Agent 不提交：解决冲突后停下，由协调者 GitMerge(action="continue") 完成合并。');
    if (args.amend !== undefined || args.noVerify !== undefined || args.gitArgs !== undefined) refuse('invalid_argument', 'GitCommit 不接受 amend、noVerify 或任意 Git 参数。');
    this.mutable(scope, 'GitCommit');
    if (!actor.worktreePath || !actor.branch || !actor.ownsBranch) refuse('operation_rejected', `@${actor.label} 没有自己的 worktree 分支，不能受控提交。`);
    if (!actor.baseline) refuse('operation_rejected', `@${actor.label} 没有分配时的工作树基线（旧记录或基线未建立），不能受控提交；改动保留给人审阅。`, { reason: 'baseline_missing' });
    const evaluated = await accessFor(scope, actor, actor.worktreePath);
    const { access } = this.gate(evaluated.access, evaluated.waived, (a) => a.can.commit, opts, 'GitCommit ', actor);
    if (actor.pendingAction) {
      const settled = await settleActorPending(actor.pendingAction, actor.worktreePath);
      if (settled.pending) refuse('operation_rejected', `上一次托管 Git 操作（${settled.pending.kind}）${settled.outcome === 'diverged' ? '与仓库当前状态不一致' : '结果未知'}，请先核对，再让人在界面上核对或丢弃这条待定操作。`, { reason: 'unknown_outcome', outcome: settled.outcome, pendingAction: settled.pending });
      await this.persist(() => this.ports.saveActorPending(null));
      actor = this.ports.actor();
    }
    const paths = Array.isArray(args.paths) ? args.paths : [];
    const expectedHeadOid = requireOid(args.expectedHeadOid, 'expectedHeadOid');
    const message = typeof args.message === 'string' ? args.message : '';
    let expectedBlobs = args.expectedBlobs && typeof args.expectedBlobs === 'object' ? args.expectedBlobs as Record<string, string | null> : undefined;
    const hooks = await activeGitHooks(actor.worktreePath!, 'commit');
    const untrusted = this.untrustedHooks(hooks, evaluated.repoIdentity);
    const gate = opts.approved ? 'approved' : untrusted ? 'ask' : 'open';
    if (gate !== 'open') {
      // Dry run first: an invalid request fails now instead of waiting for the person.
      const pre = await precheckControlledCommit({
        worktreePath: actor.worktreePath!, baseline: actor.baseline!, expectedBranch: actor.branch!, expectedHeadOid,
        paths: paths as string[], message, assertWriter: () => this.ports.assertWriter(), ...(expectedBlobs ? { expectedBlobs } : {}),
      });
      if (!pre.ok) return { ...pre, effective: access.effective, ...(gate === 'approved' ? { approval: 'refused' } : {}) };
      const fingerprint = await commitContentFingerprint(actor.worktreePath!, pre.paths);
      if (!fingerprint) return { ok: false, code: 'unknown', error: '无法读取待提交文件的内容指纹，已拒绝。', effective: access.effective };
      const payload: Record<string, unknown> = {
        tool: 'GitCommit', actorId: actor.agentId, worktreePath: actor.worktreePath, branch: actor.branch, headOid: pre.headOid,
        paths: [...pre.paths].sort(), message: message.trim(), expectedBlobs: expectedBlobs ?? null,
        hooks: hooks?.fingerprint ?? null,
      };
      const payloadHash = canonicalHash({ payload, fingerprint });
      if (gate === 'approved') {
        if (payloadHash !== opts.approved!.payloadHash) return { ...approvalDrift(opts.approved!, payload, fingerprint), effective: access.effective };
        // The commit itself re-verifies these exact blobs under the Git lock and after staging.
        expectedBlobs = pre.blobs;
      } else {
        const approved: GitApprovedPayload = { payloadHash, payload, fingerprint };
        const reason = hookReason(untrusted!);
        if (!this.ports.approvals) refuse('permission_denied', `GitCommit 被拒绝：${reason}。`, { reason: 'untrusted_hooks' });
        const req = this.ports.approvals.request({
          view: {
            tool: 'GitCommit', actorId: actor.agentId, actorLabel: actor.label, role: actor.role, worktreePath: actor.worktreePath,
            branch: actor.branch, headOid: pre.headOid, paths: pre.paths, message: message.trim(), sourceOid: null, remote: null,
            remoteUrl: null, targetRef: null, payloadHash, requiredLevel: 'local-commit', driver: actor.driver ?? null,
            cause: 'hooks', hooks: untrusted!.names, reason,
          },
          execute: () => this.run('GitCommit', args, { approved }),
          ...rememberHooks(untrusted, evaluated.repoIdentity),
        });
        return { ...this.approvalRequired(req.approvalId, req.deduped, 'GitCommit', reason), effective: evaluated.access.effective };
      }
    }
    const pending: GitPendingAction = {
      operationId: this.newId(), kind: 'commit', expectedSourceOid: null, expectedTargetOid: null, headOid: expectedHeadOid,
      mergeHeadOid: null, startedAt: this.now(), branch: actor.branch, worktreePath: actor.worktreePath,
      paths: [...paths] as string[],
    };
    await this.persist(() => this.ports.saveActorPending(pending));
    const result = await controlledGitCommit({
      worktreePath: actor.worktreePath!, baseline: actor.baseline!, expectedBranch: actor.branch!, expectedHeadOid,
      paths: paths as string[], message, assertWriter: () => this.ports.assertWriter(), ...(expectedBlobs ? { expectedBlobs } : {}),
    });
    // A post-commit verification failure is not proof that the branch is safe to push or clean.
    if (result.ok || (result.code !== 'unknown' && result.code !== 'verify_failed')) await this.persist(() => this.ports.saveActorPending(null));
    if (result.ok) {
      noteHostCommit(result.commitOid);
      this.ports.recordActivity?.({ kind: 'commit', actorId: actor.agentId, label: actor.label, branch: actor.branch, oid: result.commitOid, at: this.now() });
    }
    return { ...result, effective: access.effective, ...(gate === 'approved' ? { approvedBy: 'person' } : {}) };
  }

  // GitPush ------------------------------------------------------------------------------------

  private async push(args: Record<string, unknown>, opts: GitDeliveryRunOptions = {}): Promise<Record<string, unknown>> {
    const scope = this.ports.scope();
    const actor = this.ports.actor();
    if (actor.integrationId) refuse('permission_denied', '临时整合 Agent 不推送。');
    if (!WRITER_ROLES.has(actor.role) && !COORDINATOR_ROLES.has(actor.role)) refuse('permission_denied', `${actor.role} 不能推送。`);
    if (args.force !== undefined || args.delete !== undefined || args.gitArgs !== undefined) refuse('invalid_argument', 'GitPush 不接受 force、delete 或任意 Git 参数。');
    this.mutable(scope, 'GitPush');
    const sourceOid = requireOid(args.sourceOid, 'sourceOid');
    const remote = arg(args, 'remote') ?? '';
    const destination = shortBranchName(arg(args, 'targetRef'));
    if (!destination) refuse('invalid_argument', 'targetRef 必须是分支名。');
    const coordinator = COORDINATOR_ROLES.has(actor.role);
    let cwd: string;
    let mode: 'member' | 'delivery' = 'member';
    let ownBranch: string | null;
    let record: GitIntegrationRecord | null = null;
    if (coordinator) {
      record = this.activeIntegration(scope);
      if (record.pendingAction) refuse('operation_rejected', `整合有未完成的 ${record.pendingAction.kind}，先完成或中止。`);
      cwd = record.repoRootPath;
      const deliveryTarget = shortBranchName(record.targetRef);
      if (destination === record.integrationBranch) {
        ownBranch = record.integrationBranch;
        if (sourceOid !== record.headOid) refuse('operation_rejected', 'sourceOid 不是整合分支当前 HEAD。');
      } else if (destination === deliveryTarget) {
        mode = 'delivery';
        ownBranch = null;
        if (!record.finalizedOid || sourceOid !== record.finalizedOid) refuse('operation_rejected', '只能推送已经 finalize 的交付目标提交。');
      } else {
        refuse('permission_denied', '协调者只能推送整合分支或交付目标。');
      }
    } else {
      if (!actor.worktreePath || !actor.branch || !actor.ownsBranch) refuse('operation_rejected', `@${actor.label} 没有自己的分支，不能推送。`);
      if (actor.pendingAction) {
        const settled = await settleActorPending(actor.pendingAction, actor.worktreePath);
        if (settled.pending) refuse('operation_rejected', `上一次托管 Git 操作（${settled.pending.kind}）${settled.outcome === 'diverged' ? '与仓库当前状态不一致' : '结果未知'}，请先核对后再推送。`, { reason: 'unknown_outcome', outcome: settled.outcome, pendingAction: settled.pending });
        await this.persist(() => this.ports.saveActorPending(null));
      }
      cwd = actor.worktreePath;
      ownBranch = actor.branch;
    }
    const tipBranch = mode === 'delivery' ? destination : ownBranch!;
    const tip = (await resolveBranchRefOid(cwd, tipBranch))?.toLowerCase() ?? null;
    if (tip !== sourceOid) refuse('operation_rejected', `sourceOid 不是 ${tipBranch} 的当前提交，请重新核对。`, { reason: 'stale_oid' });
    const evaluated = await accessFor(scope, actor, cwd);
    // Coordinators have no isolation limit; a member's push asks when isolation alone blocks it.
    const { access, gate: policy } = coordinator
      ? { access: evaluated.access, gate: opts.approved ? 'approved' as const : 'open' as const }
      : this.gate(evaluated.access, evaluated.waived, (a) => a.can.pushBranch, opts, 'GitPush ', actor);
    const check = validatePushDestination({
      mode, access, config: scope.config, remote, destination,
      repoDefaultBranch: await resolveRemoteDefaultBranch(cwd, remote),
      ownBranch, deliveryTarget: record ? shortBranchName(record.targetRef) : scope.deliveryTarget,
    });
    if (!check.ok) {
      if (check.code === 'not_permitted') deniedBy(access, 'GitPush ', actor);
      refuse('operation_rejected', check.error, { reason: check.code });
    }
    const identity = await readRemoteIdentity(cwd, check.remote);
    if (!identity) refuse('operation_rejected', '远程不存在或有多个推送地址，请在终端核对。', { reason: 'remote_unconfirmed' });
    const allowed = policy === 'open' && scope.config?.pushApproval === 'always' ? (this.ports.approvals?.trusted() ? 'trusted' : 'ask') : policy;
    // The Orchestrator's own steps keep running the repository's hooks as before; the question is about
    // hooks a sub-agent could have changed.
    const hooks = coordinator ? null : await activeGitHooks(cwd, 'push');
    const untrusted = this.untrustedHooks(hooks, evaluated.repoIdentity);
    const gate = untrusted && allowed !== 'approved' ? 'ask' : allowed;
    if (gate === 'ask' || gate === 'approved') {
      const payload: Record<string, unknown> = {
        tool: 'GitPush', actorId: actor.agentId, worktreePath: cwd, branch: tipBranch, sourceOid, remote: check.remote,
        remoteUrl: identity.url, destinationRef: check.destinationRef, hooks: hooks?.fingerprint ?? null,
      };
      const payloadHash = canonicalHash({ payload });
      if (gate === 'approved') {
        if (payloadHash !== opts.approved!.payloadHash) return { ...approvalDrift(opts.approved!, payload, null), effective: access.effective };
      } else {
        const approved: GitApprovedPayload = { payloadHash, payload, fingerprint: null };
        const cause = allowed === 'ask' ? 'push' as const : 'hooks' as const;
        const reason = [
          ...(cause === 'push' ? ['推送会离开本机，需要你先确认'] : []), ...(untrusted ? [hookReason(untrusted)] : []),
        ].join('；');
        if (!this.ports.approvals) refuse('permission_denied', `GitPush 被拒绝：${reason}。`, { reason: cause === 'push' ? 'push_approval' : 'untrusted_hooks' });
        const req = this.ports.approvals.request({
          view: {
            tool: 'GitPush', actorId: actor.agentId, actorLabel: actor.label, role: actor.role, worktreePath: cwd, branch: tipBranch,
            headOid: null, paths: [], message: null, sourceOid, remote: check.remote, remoteUrl: identity.url,
            targetRef: check.destinationRef, payloadHash, requiredLevel: 'push-branch', driver: actor.driver ?? null,
            cause, hooks: untrusted?.names ?? [], reason,
          },
          execute: () => this.run('GitPush', args, { approved }),
          // The push question offers session trust only; lasting hook trust needs its own question.
          ...(cause === 'hooks' ? rememberHooks(untrusted, evaluated.repoIdentity) : {}),
        });
        return { ...this.approvalRequired(req.approvalId, req.deduped, 'GitPush', reason), effective: evaluated.access.effective };
      }
    }
    const pending: GitPendingAction = {
      operationId: this.newId(), kind: 'push', expectedSourceOid: sourceOid, expectedTargetOid: null, headOid: sourceOid,
      mergeHeadOid: null, startedAt: this.now(), remote: check.remote, destinationRef: check.destinationRef, branch: tipBranch,
      remoteUrl: identity.url,
    };
    if (record) {
      record = await this.stageIntegration((next) => {
        next.remoteIdentity = identity;
        next.pendingAction = pending;
      });
    } else {
      await this.persist(() => this.ports.saveActorPending(pending));
    }
    const result = await pushPinnedCommit({ cwd, remote: check.remote, sourceOid, destinationRef: check.destinationRef });
    if (record) {
      await this.settleIntegration(record, (next) => {
        next.remoteIdentity = identity;
        if (result.ok) {
          next.pendingAction = null;
          if (mode === 'delivery') next.sources = next.sources.map((s) => (s.status === 'merged_target' ? { ...s, status: 'pushed', updatedAt: this.now() } : s));
        } else if (result.status !== 'unknown') {
          next.pendingAction = null;
        }
      }, !result.ok && result.status === 'unknown');
    } else if (result.status !== 'unknown') {
      await this.persist(() => this.ports.saveActorPending(null));
    }
    const actorId = actor.agentId ?? null;
    if (result.ok) {
      this.ports.clearIssues?.({ kind: 'auth_failed', actorId });
      this.ports.recordActivity?.({
        kind: 'push', actorId, label: actor.label, branch: tipBranch, oid: sourceOid, destinationRef: check.destinationRef, at: this.now(),
      });
    } else if (isGitAuthFailure(result.error)) {
      this.ports.reportIssue?.({
        kind: 'auth_failed', operationId: pending.operationId, actorId, integrationId: record?.id ?? null,
        message: `@${actor.label} 推送到 ${identity.name}/${shortBranchName(check.destinationRef) ?? check.destinationRef} 认证失败：${result.error}`,
      });
    }
    return {
      ...result, remote: identity.name, destinationRef: check.destinationRef, sourceOid, effective: access.effective,
      ...(gate === 'trusted' ? { approvedBy: 'session-trust' } : gate === 'approved' ? { approvedBy: 'person' } : {}),
    };
  }
  // GitMergePreview ----------------------------------------------------------------------------

  private async preview(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const scope = this.ports.scope();
    const actor = this.ports.actor();
    this.coordinator(actor, 'GitMergePreview');
    const cwd = scope.repoRootPath;
    if (!cwd) refuse('operation_rejected', '没有绑定仓库。');
    const { access } = await accessFor(scope, actor, cwd);
    if (!access.can.preview) deniedBy(access, 'GitMergePreview ', actor);
    const targetRef = arg(args, 'targetRef') ?? scope.integration?.targetRef ?? scope.deliveryTarget;
    if (!targetRef) refuse('invalid_argument', '需要 targetRef（没有配置交付目标）。');
    const refs = Array.isArray(args.sources) ? args.sources.map(String).slice(0, 20) : [];
    if (!refs.length) refuse('invalid_argument', 'sources 不能为空。');
    const sources = refs.map((ref) => {
      const source = this.ports.resolveSource(ref);
      if (!source) refuse('not_found', `找不到 Agent：${ref}`);
      return source;
    });
    const results = [];
    for (const source of sources) {
      const [comparison, preview] = await Promise.all([
        compareBranches({ cwd, sourceRef: source.branch, targetRef, sourceWorktreePath: source.worktreePath }),
        previewGitMerge({ cwd, sourceRef: source.branch, targetRef }),
      ]);
      results.push({
        agent: source.label, agentId: source.agentId, branch: source.branch,
        ...(comparison.ok ? {
          sourceOid: comparison.sourceOid, targetOid: comparison.targetOid, mergeBase: comparison.mergeBase,
          uniqueCommits: comparison.uniqueCommits.slice(0, 50), uniqueCommitCount: comparison.uniqueCommits.length,
          outcomeFiles: comparison.outcomeFiles.slice(0, 200), outcomeFileCount: comparison.outcomeFiles.length,
          uncommitted: comparison.uncommitted ? comparison.uncommitted.slice(0, 100).map((e) => e.path) : null,
        } : { compareError: comparison.error }),
        preview: preview.ok ? { status: preview.status, conflictFiles: preview.conflictFiles, ...(preview.reason ? { reason: preview.reason } : {}) } : { status: 'unknown', error: preview.error },
      });
    }
    const overlaps = await overlapHints({ cwd, targetRef, sourceRefs: sources.map((s) => s.branch) });
    return { targetRef, sources: results, overlaps: overlaps.ok ? overlaps.overlaps.slice(0, 200) : [], effective: access.effective };
  }

  // GitMerge -----------------------------------------------------------------------------------

  private async merge(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const scope = this.ports.scope();
    const actor = this.ports.actor();
    this.coordinator(actor, 'GitMerge');
    const action = arg(args, 'action') as GitMergeAction | null;
    if (!action || !(GIT_MERGE_ACTIONS as readonly string[]).includes(action)) refuse('invalid_argument', `未知的 GitMerge action：${String(args.action)}`);
    this.mutable(scope, 'GitMerge');
    const cwd = scope.repoRootPath;
    if (!cwd) refuse('operation_rejected', '没有绑定仓库。');
    const { access, repoIdentity } = await accessFor(scope, actor, cwd);
    if (action === 'finalize' && !access.can.finalizeTarget && access.can.integrate) {
      refuse('permission_denied', 'GitMerge(finalize) 被拒绝：合入目标分支由人决定，这和联网或推送无关。整合结果已经保留，告诉人可以在活动中心或 Workstream 设置里审查并合入。', { effective: access.effective, limits: access.limits });
    }
    if (action === 'finalize' ? !access.can.finalizeTarget : !access.can.integrate) deniedBy(access, `GitMerge(${action}) `, actor);
    switch (action) {
      case 'prepare': return this.prepare(scope, args, cwd, repoIdentity ?? '', access);
      case 'merge': return this.mergeSource(scope, args, access);
      case 'continue': return this.continueMerge(scope, args, access);
      case 'abort': return this.abortMerge(scope, access);
      case 'finalize': return this.finalize(scope, args, access);
    }
  }

  private async prepare(scope: GitDeliveryScope, args: Record<string, unknown>, cwd: string, repoIdentity: string, access: GitDeliveryAccess): Promise<Record<string, unknown>> {
    const existing = scope.integration;
    if (existing && (existing.paused || existing.takenOverByPerson)) this.activeIntegration(scope);
    if (existing?.pendingAction) refuse('operation_rejected', `整合有未完成的 ${existing.pendingAction.kind}，先完成或中止。`);
    const reuse = existing && !existing.finalizedOid && !existing.deliveredByPr ? existing : null;
    const targetRef = shortBranchName(arg(args, 'targetRef') ?? reuse?.targetRef ?? scope.deliveryTarget);
    if (!targetRef) refuse('invalid_argument', '需要 targetRef（没有配置交付目标）。');
    if (reuse && shortBranchName(reuse.targetRef) !== targetRef) refuse('operation_rejected', `已有面向 ${reuse.targetRef} 的整合；先 finalize 或清理后再换目标。`);
    const targetOid = reuse?.targetOid || await resolveCommitOid(cwd, targetRef);
    if (!targetOid) refuse('operation_rejected', `目标分支 ${targetRef} 不存在。`);
    const id = reuse?.id ?? this.newId();
    const branch = integrationBranchName(id)!;
    const draft: GitIntegrationRecord = reuse ?? {
      id, repoIdentity, repoRootPath: cwd, integrationBranch: branch, worktreePath: null, targetRef, targetOid,
      remoteIdentity: null, sources: [], ceilingSnapshot: access.effective, headOid: null, conflictFiles: [], verifiedIntegrationOid: null,
      finalizedOid: null, paused: false, takenOverByPerson: false, pauseReason: null, pendingAction: null, createdAt: this.now(), updatedAt: this.now(),
    };
    // Re-read in the same tick as the save: a person pause that landed meanwhile refuses the step.
    const latestBefore = this.ports.scope().integration;
    if (latestBefore && (latestBefore.paused || latestBefore.takenOverByPerson)) this.activeIntegration({ integration: latestBefore });
    await this.persist(() => this.ports.saveIntegration(draft));
    const result = await prepareIntegrationWorktree({ cwd, integrationId: id, worktreePath: draft.worktreePath, targetRef, targetOid });
    if (!result.ok) {
      const latest = this.ports.scope().integration;
      if (!reuse && !(latest?.paused || latest?.takenOverByPerson)) await this.persist(() => this.ports.saveIntegration(existing ?? null));
      if (isSetupTrustRefusal(result.error, result.status)) {
        this.ports.reportIssue?.({
          kind: 'setup_trust', operationId: null, actorId: null, integrationId: id,
          message: `整合工作树的初始化命令还没有被信任，无法准备整合（${targetRef}）。在 Worktrees 中信任初始化命令后重试。`,
        });
      }
      return { ...result };
    }
    this.ports.clearIssues?.({ kind: 'setup_trust' });
    const next = await this.settleIntegration(draft, (rec) => {
      rec.worktreePath = result.worktreePath;
      rec.headOid = rec.headOid ?? result.headOid;
      if (reuse && reuse.headOid !== result.headOid) rec.headOid = result.headOid;
      rec.repoIdentity = result.repoIdentity;
      rec.ceilingSnapshot = access.effective;
    });
    return {
      ok: true, status: result.status, integrationId: id, branch, worktreePath: result.worktreePath, headOid: next.headOid, targetRef, targetOid,
      note: '整合在独立工作树里进行，主检出不受影响。接着用 GitMergePreview 预览，再 GitMerge(action="merge", source=..., expectedSourceOid=预览中的 sourceOid) 逐个合入。',
    };
  }

  private upsertSource(record: GitIntegrationRecord, source: GitDeliverySource, commitOid: string, status: GitIntegrationSourceStatus): void {
    if (source.agentId === TARGET_SOURCE) return;
    const at = this.now();
    const found = record.sources.find((s) => s.agentId === source.agentId);
    if (found) Object.assign(found, { branch: source.branch, label: source.label, expectedCommitOid: commitOid, status, updatedAt: at });
    else record.sources.push({ agentId: source.agentId, label: source.label, branch: source.branch, expectedCommitOid: commitOid, status, updatedAt: at });
  }

  private async mergeSource(scope: GitDeliveryScope, args: Record<string, unknown>, access: GitDeliveryAccess): Promise<Record<string, unknown>> {
    const record = this.activeIntegration(scope);
    if (record.pendingAction) refuse('operation_rejected', `整合有未完成的 ${record.pendingAction.kind}（冲突需 continue 或 abort）。`, { reason: 'merge_in_progress', conflictFiles: record.conflictFiles });
    this.assertNotDelivered(record);
    if (!record.headOid) refuse('operation_rejected', '整合 HEAD 未知，请重新 prepare。');
    const ref = arg(args, 'source');
    const target = shortBranchName(record.targetRef);
    const source = ref ? this.ports.resolveSource(ref)
      ?? (target && shortBranchName(ref) === target ? { agentId: TARGET_SOURCE, label: target, branch: target, worktreePath: null } : null) : null;
    if (!source) refuse('not_found', `找不到要合入的 Agent：${ref ?? '(未指定)'}`);
    // Bound to the previewed commit: a branch that moved after GitMergePreview is never merged blind.
    const tip = (await resolveBranchRefOid(record.repoRootPath, source.branch))?.toLowerCase() ?? null;
    const expectedSourceOid = oid(args.expectedSourceOid) ?? (source.agentId === TARGET_SOURCE ? tip : null);
    if (!expectedSourceOid) {
      refuse('invalid_argument', 'GitMerge(action="merge") 需要 expectedSourceOid：先 GitMergePreview，再传入预览结果里的 sourceOid。', { reason: 'expected_source_oid_required' });
    }
    if (!tip) refuse('operation_rejected', `分支 ${source.branch} 不存在。`);
    if (expectedSourceOid !== tip) {
      refuse('operation_rejected', `@${source.label} 的分支已移动，请重新预览。`, { reason: 'stale_oid', sourceOid: tip });
    }
    const strategy = (['auto', 'no-ff', 'ff-only'] as const).find((s) => s === args.strategy) ?? 'auto';
    const headOid = record.headOid;
    const pending: GitPendingAction = {
      operationId: this.newId(), kind: 'merge', expectedSourceOid: tip, expectedTargetOid: record.targetOid, headOid,
      mergeHeadOid: null, startedAt: this.now(), sourceAgentId: source.agentId, branch: source.branch,
    };
    const staged = await this.stageIntegration((next) => {
      if (next.pendingAction || next.headOid !== headOid) refuse('operation_rejected', '整合状态在检查期间变化了，请重新调用。', { reason: 'stale_integration' });
      next.pendingAction = pending;
      this.upsertSource(next, source, tip, 'pending');
    });
    const result = await mergeIntoIntegration({
      cwd: record.repoRootPath, integrationId: record.id, worktreePath: record.worktreePath, operationId: pending.operationId,
      expectedHeadOid: headOid, sourceOid: tip, sourceRef: source.branch, strategy: strategy as MergeStrategy,
    });
    const next = await this.settleIntegration(staged, (rec) => {
      if (result.ok) {
        rec.headOid = result.headOid;
        rec.pendingAction = null;
        rec.conflictFiles = [];
        rec.verifiedIntegrationOid = null;
        if (source.agentId === TARGET_SOURCE) rec.targetOid = tip;
        this.upsertSource(rec, source, tip, 'in_integration');
      } else if (result.status === 'conflict' || (result.status === 'hook_failed' && result.mergeHeadOid)) {
        rec.pendingAction = { ...pending, mergeHeadOid: result.mergeHeadOid ?? null };
        rec.conflictFiles = 'conflictFiles' in result ? result.conflictFiles : [];
      } else if (result.status !== 'unknown') {
        rec.pendingAction = null;
      }
    }, !result.ok && result.status === 'unknown');
    return {
      ...result, integrationId: record.id, source: source.label, sourceOid: tip, effective: access.effective,
      ...(next.pendingAction ? { note: '合并停在冲突上。可派一个临时整合 Agent 在整合工作树里解决冲突（Workstream: SpawnAgent integration=true；Swarm: swarm add workspace="integration"），让它停下后再 GitMerge(action="continue", resolvedFiles) 或 abort。' } : {}),
    };
  }

  private assertNoIntegrationWriter(record: GitIntegrationRecord): void {
    if (this.ports.integrationWritersLive(record.id)) {
      refuse('operation_rejected', '临时整合 Agent 仍在运行或还没确认退出；先让它结束（归档 / kill）再继续。', { reason: 'writer_still_running' });
    }
  }

  private async continueMerge(scope: GitDeliveryScope, args: Record<string, unknown>, access: GitDeliveryAccess): Promise<Record<string, unknown>> {
    const record = this.activeIntegration(scope);
    const pending = record.pendingAction;
    if (!pending || pending.kind !== 'merge' || !pending.mergeHeadOid || !pending.headOid) refuse('operation_rejected', '没有等待继续的冲突合并。', { reason: 'no_merge_in_progress' });
    this.assertNoIntegrationWriter(record);
    const resolvedFiles = Array.isArray(args.resolvedFiles) ? args.resolvedFiles.map(String) : [];
    const staged = await this.stageIntegration((next) => {
      if (next.pendingAction?.operationId !== pending.operationId) refuse('operation_rejected', '整合状态在检查期间变化了，请重新调用。', { reason: 'stale_integration' });
      next.pendingAction = { ...pending, kind: 'continue' };
    });
    const result = await continueIntegrationMerge({
      cwd: record.repoRootPath, integrationId: record.id, worktreePath: record.worktreePath, operationId: pending.operationId,
      expectedHeadOid: pending.headOid, expectedMergeHeadOid: pending.mergeHeadOid, resolvedFiles,
    });
    await this.settleIntegration(staged, (next) => {
      if (result.ok) {
        next.headOid = result.headOid;
        next.pendingAction = null;
        next.conflictFiles = [];
        next.verifiedIntegrationOid = null;
        const source = next.sources.find((s) => s.agentId === pending.sourceAgentId);
        if (source) { source.status = 'in_integration'; source.updatedAt = this.now(); }
        if (pending.sourceAgentId === TARGET_SOURCE) next.targetOid = pending.mergeHeadOid!;
      } else if (result.status === 'no_merge_in_progress') {
        next.pendingAction = null;
        next.conflictFiles = [];
      } else if (result.status !== 'unknown') {
        next.pendingAction = pending;
      }
    }, !result.ok && result.status === 'unknown');
    return { ...result, integrationId: record.id, effective: access.effective };
  }

  private async abortMerge(scope: GitDeliveryScope, access: GitDeliveryAccess): Promise<Record<string, unknown>> {
    const record = this.activeIntegration(scope);
    const pending = record.pendingAction;
    if (!pending || pending.kind !== 'merge' || !pending.mergeHeadOid || !pending.headOid) refuse('operation_rejected', '没有可中止的冲突合并。', { reason: 'no_merge_in_progress' });
    this.assertNoIntegrationWriter(record);
    const staged = await this.stageIntegration((next) => {
      if (next.pendingAction?.operationId !== pending.operationId) refuse('operation_rejected', '整合状态在检查期间变化了，请重新调用。', { reason: 'stale_integration' });
      next.pendingAction = { ...pending, kind: 'abort' };
    });
    const result = await abortIntegrationMerge({
      cwd: record.repoRootPath, integrationId: record.id, worktreePath: record.worktreePath, operationId: pending.operationId,
      expectedHeadOid: pending.headOid, expectedMergeHeadOid: pending.mergeHeadOid,
    });
    await this.settleIntegration(staged, (next) => {
      if (result.ok) {
        next.pendingAction = null;
        next.conflictFiles = [];
        next.headOid = result.headOid;
      } else if (result.status !== 'unknown') {
        next.pendingAction = pending;
      }
    }, !result.ok && result.status === 'unknown');
    return { ...result, integrationId: record.id, effective: access.effective };
  }

  /** `access` is null for the person's own click. */
  private async finalize(scope: GitDeliveryScope, args: Record<string, unknown>, access: GitDeliveryAccess | null): Promise<Record<string, unknown>> {
    const record = this.activeIntegration(scope);
    if (record.pendingAction) refuse('operation_rejected', `整合有未完成的 ${record.pendingAction.kind}，先完成或中止。`);
    this.assertNotDelivered(record);
    this.assertNoIntegrationWriter(record);
    const verifiedOid = requireOid(args.verifiedOid, 'verifiedOid');
    if (!record.headOid || verifiedOid !== record.headOid) refuse('operation_rejected', 'verifiedOid 不是整合分支当前 HEAD；请在当前 HEAD 上重新验证。', { reason: 'not_verified_head', headOid: record.headOid });
    const target = shortBranchName(record.targetRef);
    if (!target || (access && !scope.config?.allowedTargetBranches.includes(target))) refuse('permission_denied', `${record.targetRef} 不是人授权的交付目标分支。`);
    if (scope.config?.protectedBranches.includes(target)) refuse('permission_denied', `${target} 是受保护分支，托管交付不会写入。`);
    const expectedTargetOid = args.expectedTargetOid !== undefined ? requireOid(args.expectedTargetOid, 'expectedTargetOid') : record.targetOid;
    const pending: GitPendingAction = {
      operationId: this.newId(), kind: 'finalize', expectedSourceOid: verifiedOid, expectedTargetOid, headOid: verifiedOid,
      mergeHeadOid: null, startedAt: this.now(), branch: target,
    };
    const staged = await this.stageIntegration((next) => {
      if (next.pendingAction || next.headOid !== verifiedOid) refuse('operation_rejected', '整合状态在检查期间变化了，请重新调用。', { reason: 'stale_integration' });
      next.verifiedIntegrationOid = verifiedOid;
      next.pendingAction = pending;
    });
    const result = await finalizeIntegrationTarget({
      cwd: record.repoRootPath, integrationId: record.id, worktreePath: record.worktreePath, verifiedHeadOid: verifiedOid,
      targetBranch: target, expectedTargetOid, isWorktreeBusy: (path) => this.ports.isWorktreeBusy(path),
      allowUnrelatedChanges: access === null,
    });
    await this.settleIntegration(staged, (next) => {
      if (result.ok) {
        next.pendingAction = null;
        next.finalizedOid = result.targetOid;
        next.targetOid = result.targetOid;
        next.sources = next.sources.map((s) => (s.status === 'in_integration' ? { ...s, status: 'merged_target', updatedAt: this.now() } : s));
      } else if (result.status !== 'unknown') {
        next.pendingAction = null;
      }
    }, !result.ok && result.status === 'unknown');
    return { ...result, integrationId: record.id, targetRef: record.targetRef, ...(access ? { effective: access.effective } : {}) };
  }

  // GitCleanup ---------------------------------------------------------------------------------

  private async cleanup(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const scope = this.ports.scope();
    const actor = this.ports.actor();
    this.coordinator(actor, 'GitCleanup');
    if (args.force !== undefined) refuse('invalid_argument', 'GitCleanup 从不强制删除；强制清理只能由人在界面上操作。');
    this.mutable(scope, 'GitCleanup');
    const cwd = scope.repoRootPath;
    if (!cwd) refuse('operation_rejected', '没有绑定仓库。');
    const { access } = await accessFor(scope, actor, cwd);
    if (!access.can.cleanup) deniedBy(access, 'GitCleanup ', actor);
    if (args.target !== 'integration') {
      const ref = arg(args, 'agent');
      if (!ref) refuse('invalid_argument', 'GitCleanup 需要 agent，或 target="integration"。');
      return { ...(await this.ports.cleanupAgent(ref)), effective: access.effective };
    }
    const record = this.activeIntegration(scope);
    if (record.pendingAction) refuse('operation_rejected', `整合有未完成的 ${record.pendingAction.kind}，不能清理。`);
    this.assertNoIntegrationWriter(record);
    const busy = await this.ports.isWorktreeBusy(record.worktreePath!).catch(() => true);
    const result = await cleanupAgentWorktree({
      repoPath: record.repoRootPath, expectedRepoIdentity: record.repoIdentity || null, worktreePath: record.worktreePath!,
      branch: record.integrationBranch, ownsWorktree: true, ownsBranch: true, deliveryTarget: { ref: record.targetRef },
      mergedPullRequest: await this.ports.mergedPullRequest?.(record.repoRootPath).catch(() => null) ?? null,
      activity: { users: busy, terminals: busy, setup: false, gitWrite: false, paused: false },
    });
    if (!result.ok) return { ...result, integrationId: record.id };
    if (result.worktreeRemoved) {
      const latest = this.ports.scope().integration ?? record;
      const { proof } = result.evaluation.branch;
      const mergedByPr = proof?.proven === true && proof.via === 'merged-pull-request';
      const done = result.branchDeleted && (!!latest.finalizedOid || !!latest.deliveredByPr || mergedByPr) && !latest.paused && !latest.takenOverByPerson;
      await this.persist(() => this.ports.saveIntegration(done ? null : { ...latest, worktreePath: null, updatedAt: this.now() }));
    }
    return {
      ok: true, integrationId: record.id, worktreeRemoved: result.worktreeRemoved, branchDeleted: result.branchDeleted,
      kept: result.kept, effective: access.effective,
    };
  }
}

/**
 * Isolation verified per driver / platform / launch mode (ADR D7.1). An entry is added
 * only after `scripts/verify-git-driver-isolation.mjs` passes every check for that combination
 * without a person answering prompts; unverified writers commit locally, but a push asks the person
 * unless `pushApproval` is `never`. Empty because no measured combination passed (see docs/adr-d7-1-managed-git-delivery.md).
 * Hosts may inject measured capabilities (tests).
 */
export const VERIFIED_DRIVER_ISOLATION: Readonly<Record<string, DriverIsolationCapability>> = {};

/**
 * Verified isolation of one driver on one platform. A mode-specific entry (`cli:platform:mode`)
 * applies only to that launch mode; a `cli:platform` entry means every launch mode was measured.
 * There is no platform-independent fallback.
 */
export function driverIsolationFor(cliId: string, platform: NodeJS.Platform = process.platform, mode?: string | null): DriverIsolationCapability | null {
  return (mode ? VERIFIED_DRIVER_ISOLATION[`${cliId}:${platform}:${mode}`] : undefined) ?? VERIFIED_DRIVER_ISOLATION[`${cliId}:${platform}`] ?? null;
}
