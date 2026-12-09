import path from 'node:path';
import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import { legacyPolicyForWorkerTier, workerAutonomyTier, type WorkerAutonomyTier } from '../orchestration/agent-permissions.js';
import {
  confinedWriteProblem,
  isFileWritePermissionTool,
  isReadPermissionTool,
  isShellPermissionTool,
  type PermissionRequestFacts,
} from '../orchestration/permission-policy.js';
import type { SwarmMember, SwarmSession } from './swarm-types.js';

/**
 * The tier a member works at: the coordinator conversation's running permission is the ceiling,
 * lowered (never raised) by the member's read-only flag and cap. A read-only ceiling keeps every
 * member read-only.
 */
export function memberTier(session: Pick<SwarmSession, 'memberCeiling'>, member: Pick<SwarmMember, 'readOnly' | 'policyCap'>): WorkerAutonomyTier {
  return workerAutonomyTier(session.memberCeiling, member);
}

/** The legacy three-tier view of `memberTier`, for launch specs and older readers. */
export function effectiveMemberPolicy(session: Pick<SwarmSession, 'memberCeiling'>, member: Pick<SwarmMember, 'readOnly' | 'policyCap'>): AgentSessionPolicy {
  return legacyPolicyForWorkerTier(memberTier(session, member));
}

/** One line telling a coordinator what members may do at the current ceiling. */
export function memberCeilingGuidance(session: Pick<SwarmSession, 'memberCeiling'>): string {
  switch (memberTier(session, { readOnly: false })) {
    case 'autonomous':
      return 'Members inherit your autonomous tier: writers act on their own inside their worktree (installs, scripts, builds) with nobody approving. Pass policy="workspace-write" to `add` to keep a member stricter.';
    case 'accept-edits':
      return 'Members inherit your accept-edits tier: file edits inside their own worktree are allowed and read-only inspection runs; other commands are refused until the person grants them once.';
    case 'read-only':
      return 'This conversation is read-only, so only read-only members (readOnly=true) can be added.';
    default:
      return 'Members inherit your ask tier: only read-only inspection runs on its own; file edits and other commands are refused until the person grants them once (or switches this conversation to accept-edits / auto).';
  }
}

/** Network for a member: only autonomous writers, and only when the coordinator conversation has it. */
export function memberNetwork(session: Pick<SwarmSession, 'memberCeiling'>, member: Pick<SwarmMember, 'readOnly' | 'policyCap'>): boolean {
  return memberTier(session, member) === 'autonomous' && session.memberCeiling?.network === true;
}

/** Mutating Git work members never run (the person reviews and merges) or that reaches other worktrees through the shared repository. */
const HOST_OWNED_GIT = /\bgit(?:\.exe)?\s+(?:(?:-c\s+\S+|--no-pager|--no-optional-locks)\s+)*(commit|reset|rebase|checkout|switch|merge|push|pull|cherry-pick|revert|am|tag|worktree|clean|restore|update-ref|filter-branch|filter-repo|replace|gc|prune|remote|submodule|notes|branch\s+-[a-zA-Z]*[dDmMcC]|stash\s+(?:drop|clear|pop|apply|push|save)|stash\s*$|stash\s*[;&|])/;
/** Options that point git at another repository or work tree. */
const GIT_RETARGET = /\bgit(?:\.exe)?\s+(?:[^|;&]*\s)?(?:-C|--git-dir|--work-tree)(?:[\s=])/;
const PATH_TOKEN = /(?:"([^"]+)"|'([^']+)'|(\S+))/g;
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;
const PERMISSION_ESCALATION = /permission|sandbox|escalat/i;

function apiFor(root: string): typeof path.win32 {
  return /^[A-Za-z]:[\\/]/.test(root) || root.startsWith('\\\\') ? path.win32 : path.posix;
}

function inside(root: string, target: string, api: typeof path.win32): boolean {
  const rel = api.relative(api.resolve(root), api.resolve(target));
  return rel === '' || (!rel.startsWith('..') && !api.isAbsolute(rel));
}

export interface AutonomyScope {
  /** The member's own worktree: everything inside it is the member's to change. */
  worktreePath: string;
  /** Main checkout; it and every sibling worktree belong to the person or other members. */
  repoRootPath: string;
  network: boolean;
}

/**
 * Hard I1 invariants that no Swarm member may cross at any tier and that can never be granted:
 * staying inside the member's own worktree, not touching the main checkout or sibling worktrees,
 * never running mutating Git commands (the person reviews and merges), and never escalating the sandbox.
 */
export function hardBoundaryProblem(facts: PermissionRequestFacts, scope: Pick<AutonomyScope, 'worktreePath' | 'repoRootPath'>): string | null {
  if (facts.dangerouslyDisableSandbox === true) return 'running outside the sandbox is never available to sub-agents';
  const api = apiFor(scope.worktreePath);
  const root = api.resolve(scope.worktreePath);
  const cwd = facts.cwd ? api.resolve(root, facts.cwd) : root;
  if (!inside(root, cwd, api)) return 'the working directory is outside your own worktree';
  const repo = api.resolve(scope.repoRootPath);
  const siblings = `${repo}.aha-worktrees`;
  const foreign = (target: string) => {
    const resolved = api.resolve(cwd, target);
    if (inside(root, resolved, api)) return false;
    return inside(repo, resolved, api) || inside(siblings, resolved, api) || (root !== repo && inside(api.dirname(root), resolved, api));
  };

  if (PERMISSION_ESCALATION.test(facts.toolName)) return 'sandbox escalation is not available to Swarm members';
  if (isFileWritePermissionTool(facts.toolName)) {
    const problem = confinedWriteProblem(facts, scope.worktreePath);
    return problem ? `file edits must stay inside your own worktree (${problem})` : null;
  }
  if (isReadPermissionTool(facts.toolName)) {
    const hit = (facts.paths ?? []).find((target) => !inside(root, api.resolve(cwd, target), api) && foreign(target));
    return hit ? `"${hit}" belongs to the main checkout or another member's worktree` : null;
  }
  if (isShellPermissionTool(facts.toolName) || facts.command) {
    const command = facts.command?.trim();
    if (!command) return 'the command text is unavailable';
    const git = HOST_OWNED_GIT.exec(command);
    if (git) return `"git ${git[1]!.trim()}" is never run by agents (leave changes uncommitted; the person reviews and merges them)`;
    if (GIT_RETARGET.test(command)) return 'git must run on your own worktree (no -C, --git-dir or --work-tree)';
    for (const match of command.matchAll(PATH_TOKEN)) {
      const token = (match[1] ?? match[2] ?? match[3] ?? '').replace(/^[^\w.\\/~-]*(?=[A-Za-z]:|[\\/.])/, '').split('=').at(-1)!;
      if (!token || !(ABSOLUTE.test(token) || token.includes('..'))) continue;
      if (foreign(token)) return `"${token}" is outside your own worktree (main checkout or another member's worktree)`;
    }
  }
  return null;
}

/**
 * Why an autonomous member's request must be refused, or null to allow it. Only known local
 * worktree tools (file writes, reads, shell commands inside the own worktree, and web tools when
 * network is on) are auto-allowed; unknown/external tools stay denied by default (allowlist).
 */
export function autonomyProblem(facts: PermissionRequestFacts, scope: AutonomyScope): string | null {
  const boundary = hardBoundaryProblem(facts, scope);
  if (boundary) return boundary;
  if (isFileWritePermissionTool(facts.toolName) || isReadPermissionTool(facts.toolName) || isShellPermissionTool(facts.toolName) || facts.command) {
    return null;
  }
  if (/fetch|web|http|browse/i.test(facts.toolName)) {
    return scope.network ? null : 'network access is off for this Swarm';
  }
  return `tool "${facts.toolName}" is not in the autonomous worktree allowlist`;
}
