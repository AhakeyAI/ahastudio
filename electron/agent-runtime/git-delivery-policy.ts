import { createHash } from 'node:crypto';
import { posix, win32 } from 'node:path';
import { workerAutonomyTier, type PermissionCeiling } from '../orchestration/agent-permissions.js';

/**
 * D7.1 managed Git delivery policy (docs/adr-d7-1-managed-git-delivery.md). Pure functions over plain inputs; never
 * reads a store, never consults agent messages, Git output, or tool arguments for authority. Callers
 * recompute the result on every managed Git step (demotion, handoff, resume, dequeue, retry), so a
 * previous result is never a grant.
 */

export const GIT_DELIVERY_CEILINGS = ['keep-changes', 'local-commit', 'push-branch', 'deliver-target'] as const;
export type GitDeliveryCeiling = typeof GIT_DELIVERY_CEILINGS[number];

/** Ceiling for projects and sessions saved before D7.1: never widened by an upgrade. */
export const LEGACY_GIT_DELIVERY_CEILING: GitDeliveryCeiling = 'keep-changes';
/** Ceiling a newly created project starts with. */
export const NEW_PROJECT_GIT_DELIVERY_CEILING: GitDeliveryCeiling = 'local-commit';

/**
 * Which managed pushes ask the person first. `sub-agents` (records without the field): those of agents
 * whose CLI's isolation is unverified. `always`: also the coordinator's. `never`: the person lets pushes
 * to `allowedRemotes` go ahead.
 */
export const GIT_PUSH_APPROVALS = ['sub-agents', 'always', 'never'] as const;
export type GitPushApproval = typeof GIT_PUSH_APPROVALS[number];

export function isGitDeliveryCeiling(value: unknown): value is GitDeliveryCeiling {
  return typeof value === 'string' && (GIT_DELIVERY_CEILINGS as readonly string[]).includes(value);
}

export function gitDeliveryRank(ceiling: GitDeliveryCeiling): number {
  return GIT_DELIVERY_CEILINGS.indexOf(ceiling);
}

export function lowerGitDelivery(...ceilings: GitDeliveryCeiling[]): GitDeliveryCeiling {
  return ceilings.reduce((low, next) => (gitDeliveryRank(next) < gitDeliveryRank(low) ? next : low), 'deliver-target');
}

export interface GitDeliveryTargetConfig {
  ceiling: GitDeliveryCeiling;
  /**
   * Repositories the policy covers, each a `repoIdentityOf` hash or a canonical (real, absolute)
   * Git common dir; both forms are normalized to the identity hash. Empty = only the owning
   * project's own repository (`projectRepoIdentity`).
   */
  allowedRepos: string[];
  /** Remote names managed pushes may use; empty = no remote push. */
  allowedRemotes: string[];
  /** Final delivery target branches (short names); only a coordinator with `deliver-target` moves them. */
  allowedTargetBranches: string[];
  /**
   * Branches no managed push ever writes, in either mode. Member pushes additionally never write
   * the repository's actual default branch or any delivery target; a delivery push writes only an
   * `allowedTargetBranches` entry that is not listed here.
   */
  protectedBranches: string[];
  pushApproval: GitPushApproval;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((v): v is string => typeof v === 'string').map((v) => v.trim()).filter(Boolean))];
}

function branchList(value: unknown): string[] {
  return stringList(value).map(shortBranchName).filter((v): v is string => v !== null);
}

/**
 * Reads a persisted config. A missing or unknown ceiling is a project or session saved before D7.1
 * and falls back to `keep-changes`.
 */
export function readGitDeliveryConfig(raw: unknown): GitDeliveryTargetConfig {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    ceiling: isGitDeliveryCeiling(record.ceiling) ? record.ceiling : LEGACY_GIT_DELIVERY_CEILING,
    allowedRepos: stringList(record.allowedRepos),
    allowedRemotes: stringList(record.allowedRemotes),
    allowedTargetBranches: branchList(record.allowedTargetBranches),
    protectedBranches: branchList(record.protectedBranches),
    pushApproval: GIT_PUSH_APPROVALS.find((value) => value === record.pushApproval) ?? 'sub-agents',
  };
}

/** The config a newly created project starts with (`local-commit`). */
export function newProjectGitDeliveryConfig(partial: Partial<GitDeliveryTargetConfig> = {}): GitDeliveryTargetConfig {
  return readGitDeliveryConfig({ ...partial, ceiling: partial.ceiling ?? NEW_PROJECT_GIT_DELIVERY_CEILING });
}

/** Whether finished work is to be committed on the agent's own branch, or left uncommitted for the person. */
export function expectsAgentCommits(config: GitDeliveryTargetConfig | null | undefined, goal?: GitDeliveryCeiling | null): boolean {
  const ceiling = readGitDeliveryConfig(config).ceiling;
  return lowerGitDelivery(ceiling, goal ?? ceiling) !== 'keep-changes';
}

export type GitDeliveryRole =
  | 'orchestrator'
  | 'coordinator'
  | 'task-agent'
  | 'swarm-member'
  | 'read-only'
  | 'inherited-workspace';

const COORDINATOR_ROLES = new Set<GitDeliveryRole>(['orchestrator', 'coordinator']);
const WRITER_ROLES = new Set<GitDeliveryRole>(['task-agent', 'swarm-member']);

/**
 * What has been verified, per driver/platform/launch mode, about a sub-agent's isolation. Any field
 * that is missing or false counts as not verified.
 */
export interface DriverIsolationCapability {
  /** The agent's worktree has its own index the agent cannot use to reach siblings. */
  isolatedIndex: boolean;
  /** Native Git writes to shared refs / metadata stay blocked for the agent. */
  sharedRefsGuarded: boolean;
  /** Writes to sibling worktrees and the main checkout stay blocked. */
  siblingWorktreesGuarded: boolean;
}

/** Who asked for the current delivery level. Only the person may set it; every other source can only lower it. */
export type GitDeliveryRequestSource =
  | 'person'
  | 'agent-message'
  | 'system-wake'
  | 'git-output'
  | 'pr-comment'
  | 'auto-memory'
  | 'tool-argument';

export interface GitDeliveryRequest {
  source: GitDeliveryRequestSource;
  level: GitDeliveryCeiling;
}

export interface GitDeliveryAccessInput {
  /** Person's configured ceiling; null/undefined is a legacy project (`keep-changes`). */
  config: GitDeliveryTargetConfig | null | undefined;
  /** Identity (`repoIdentityOf`) of the repository the operation targets; missing = unconfirmed. */
  repoIdentity?: string | null;
  /** Identity of the repository the owning project is bound to; confines an empty `allowedRepos`. */
  projectRepoIdentity?: string | null;
  /**
   * What this task asks for. With no person request the goal stops at `local-commit`: a high
   * ceiling alone never means "push" or "deliver".
   */
  requests?: readonly GitDeliveryRequest[];
  /** The parent conversation's running permission ceiling; missing counts as unknown (no writes). */
  parentCeiling: PermissionCeiling | null | undefined;
  role: GitDeliveryRole;
  /** Verified isolation of the sub-agent's driver; ignored for coordinator roles. */
  isolation?: Partial<DriverIsolationCapability> | null;
}

export interface GitDeliveryLimit {
  source: 'person-ceiling' | 'repository' | 'task-goal' | 'parent-session' | 'network' | 'role' | 'isolation';
  level: GitDeliveryCeiling;
  reason: string;
}

export interface GitDeliveryAccess {
  effective: GitDeliveryCeiling;
  role: GitDeliveryRole;
  network: boolean;
  limits: GitDeliveryLimit[];
  can: {
    /** GitCommit on the caller's own branch. */
    commit: boolean;
    /** GitPush of the caller's own development / integration branch to an authorized remote. */
    pushBranch: boolean;
    /** GitMergePreview (read-only). */
    preview: boolean;
    /** GitMerge prepare / merge / continue / abort inside an integration worktree. */
    integrate: boolean;
    /** GitMerge finalize: move the final delivery target branch locally. */
    finalizeTarget: boolean;
    /** GitPush of the final delivery target to an authorized remote. */
    pushTarget: boolean;
    /** GitCleanup of task-owned worktrees and branches. */
    cleanup: boolean;
  };
}

function goalFromRequests(requests: readonly GitDeliveryRequest[] | undefined): { level: GitDeliveryCeiling; reason: string } {
  let level: GitDeliveryCeiling = 'local-commit';
  let reason = 'no person request: the goal stops at local commits';
  const list = requests ?? [];
  // The latest person request sets the goal; later non-person sources may only lower it.
  for (const request of list) {
    if (!isGitDeliveryCeiling(request.level)) continue;
    if (request.source === 'person') {
      level = request.level;
      reason = 'person request';
    } else if (gitDeliveryRank(request.level) < gitDeliveryRank(level)) {
      level = request.level;
      reason = `narrowed by ${request.source}`;
    }
  }
  return { level, reason };
}

/**
 * Effective managed Git capability: the intersection of the person ceiling, the task goal, the
 * parent session ceiling, the caller role, network, and verified driver isolation.
 */
export function evaluateGitDeliveryAccess(input: GitDeliveryAccessInput): GitDeliveryAccess {
  const limits: GitDeliveryLimit[] = [];
  const config = input.config ? readGitDeliveryConfig(input.config) : null;
  limits.push({
    source: 'person-ceiling',
    level: config?.ceiling ?? LEGACY_GIT_DELIVERY_CEILING,
    reason: config ? 'configured ceiling' : 'no ceiling configured (legacy project)',
  });
  const repoProblem = repositoryProblem(config, input.repoIdentity, input.projectRepoIdentity);
  if (repoProblem) limits.push({ source: 'repository', level: 'keep-changes', reason: repoProblem });
  const goal = goalFromRequests(input.requests);
  limits.push({ source: 'task-goal', level: goal.level, reason: goal.reason });

  const parent = input.parentCeiling;
  const parentWritable = !!parent && workerAutonomyTier(parent, { readOnly: false }) !== 'read-only';
  if (!parentWritable) {
    limits.push({ source: 'parent-session', level: 'keep-changes', reason: parent ? 'parent session is read-only' : 'parent session ceiling unknown' });
  }
  const network = parentWritable && parent?.network === true;
  if (!network) limits.push({ source: 'network', level: 'local-commit', reason: 'network permission is off' });

  const role = input.role;
  if (COORDINATOR_ROLES.has(role)) {
    // Coordinators may reach every level; the other limits still apply.
  } else if (WRITER_ROLES.has(role)) {
    limits.push({ source: 'role', level: 'push-branch', reason: 'sub-agents never move the final delivery target' });
    const iso = input.isolation;
    const verified = !!iso && iso.isolatedIndex === true && iso.sharedRefsGuarded === true && iso.siblingWorktreesGuarded === true;
    // A commit on the agent's own branch stays on this computer and can be undone, so it needs no
    // verified isolation. A push leaves the computer: it does, or the person's standing permission.
    if (!verified && config?.pushApproval !== 'never') limits.push({ source: 'isolation', level: 'local-commit', reason: 'driver isolation not verified' });
  } else {
    limits.push({ source: 'role', level: 'keep-changes', reason: `${role} callers never commit or push` });
  }

  const effective = lowerGitDelivery(...limits.map((limit) => limit.level));
  const rank = gitDeliveryRank(effective);
  const coordinator = COORDINATOR_ROLES.has(role);
  const writer = WRITER_ROLES.has(role) || coordinator;
  return {
    effective,
    role,
    network,
    limits,
    can: {
      commit: writer && rank >= gitDeliveryRank('local-commit'),
      pushBranch: writer && network && rank >= gitDeliveryRank('push-branch'),
      preview: coordinator,
      integrate: coordinator && rank >= gitDeliveryRank('local-commit'),
      finalizeTarget: coordinator && effective === 'deliver-target',
      pushTarget: coordinator && network && effective === 'deliver-target',
      cleanup: coordinator && parentWritable,
    },
  };
}

const IDENTITY_HASH = /^[0-9a-f]{64}$/i;

/**
 * An `allowedRepos` entry as a repository identity: a `repoIdentityOf` hash as is, or a canonical
 * absolute common dir hashed the same way `repoIdentityOf` hashes its real path. Null when the
 * entry is neither.
 */
export function normalizeRepoIdentity(entry: string | null | undefined, platform: NodeJS.Platform = process.platform): string | null {
  if (typeof entry !== 'string') return null;
  const value = entry.trim();
  if (IDENTITY_HASH.test(value)) return value.toLowerCase();
  const absolute = platform === 'win32' ? win32.isAbsolute(value) && /^([a-z]:[\\/]|\\\\)/i.test(value) : posix.isAbsolute(value);
  if (!absolute) return null;
  const resolved = platform === 'win32' ? win32.resolve(value) : posix.resolve(value);
  const key = platform === 'win32' ? resolved.toLowerCase() : resolved;
  return createHash('sha256').update(key).digest('hex');
}

function repositoryProblem(config: GitDeliveryTargetConfig | null, repoIdentity: string | null | undefined, projectRepoIdentity: string | null | undefined): string | null {
  if (!config) return null; // Legacy configs already stop at keep-changes.
  const target = normalizeRepoIdentity(repoIdentity);
  if (!target) return 'target repository identity unknown';
  if (config.allowedRepos.length === 0) {
    const project = normalizeRepoIdentity(projectRepoIdentity);
    if (!project) return 'project repository identity unknown';
    return project === target ? null : 'repository is not the project repository';
  }
  const allowed = config.allowedRepos.map((entry) => normalizeRepoIdentity(entry)).filter((v): v is string => v !== null);
  return allowed.includes(target) ? null : 'repository is not in the allowed list';
}

/** `refs/heads/x` or `x` -> `x`; null for anything else. */
export function shortBranchName(ref: string | null | undefined): string | null {
  if (typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (!trimmed || trimmed === 'HEAD' || trimmed.startsWith('-')) return null;
  if (trimmed.startsWith('refs/')) return trimmed.startsWith('refs/heads/') && trimmed.length > 11 ? trimmed.slice(11) : null;
  return trimmed;
}

export interface PushDestinationInput {
  /** `member`: own development / integration branch. `delivery`: the final target branch. */
  mode: 'member' | 'delivery';
  access: GitDeliveryAccess;
  config: GitDeliveryTargetConfig | null | undefined;
  remote: string;
  /** Destination ref on the remote (`refs/heads/x` or `x`). */
  destination: string;
  /** The remote's actual default branch (e.g. from `refs/remotes/<remote>/HEAD`); null = unknown. */
  repoDefaultBranch: string | null | undefined;
  /** Member mode: the caller's own branch; the destination must equal it. */
  ownBranch?: string | null;
  /** The task's final delivery target branch, if one is set. */
  deliveryTarget?: string | null;
}

export type PushDestinationResult =
  | { ok: true; remote: string; destinationRef: string }
  | { ok: false; code: 'not_permitted' | 'remote_not_allowed' | 'unconfirmed_destination' | 'protected_destination' | 'not_own_branch' | 'target_not_allowed'; error: string };

/** Validates a managed push destination before any network call. */
export function validatePushDestination(input: PushDestinationInput): PushDestinationResult {
  const config = input.config ? readGitDeliveryConfig(input.config) : null;
  const remote = typeof input.remote === 'string' ? input.remote.trim() : '';
  const destination = shortBranchName(input.destination);
  if (!destination) return { ok: false, code: 'unconfirmed_destination', error: '无法确认推送目标分支' };
  if (!remote || !config || !config.allowedRemotes.includes(remote)) {
    return { ok: false, code: 'remote_not_allowed', error: '远程未获授权' };
  }
  const destinationRef = `refs/heads/${destination}`;
  if (input.mode === 'delivery') {
    if (!input.access.can.pushTarget) return { ok: false, code: 'not_permitted', error: '当前权限不允许推送最终目标' };
    const target = shortBranchName(input.deliveryTarget);
    if (!target || target !== destination || !config.allowedTargetBranches.includes(destination)) {
      return { ok: false, code: 'target_not_allowed', error: '推送目标不是已授权的交付目标' };
    }
    if (config.protectedBranches.includes(destination)) {
      return { ok: false, code: 'protected_destination', error: '交付目标是受保护分支，托管推送不会写入' };
    }
    return { ok: true, remote, destinationRef };
  }
  if (!input.access.can.pushBranch) return { ok: false, code: 'not_permitted', error: '当前权限不允许推送分支' };
  const own = shortBranchName(input.ownBranch);
  if (!own || own !== destination) return { ok: false, code: 'not_own_branch', error: '成员只能推送自己的开发分支' };
  const defaultBranch = shortBranchName(input.repoDefaultBranch);
  if (!defaultBranch) return { ok: false, code: 'unconfirmed_destination', error: '无法确认仓库默认分支，已拒绝推送' };
  const target = shortBranchName(input.deliveryTarget);
  if (destination === defaultBranch || config.protectedBranches.includes(destination)
    || config.allowedTargetBranches.includes(destination) || (target && destination === target)) {
    return { ok: false, code: 'protected_destination', error: '不能推送到默认分支、受保护分支或交付目标' };
  }
  return { ok: true, remote, destinationRef };
}
