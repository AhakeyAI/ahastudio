import os from 'node:os';
import path from 'node:path';
import type { AgentSessionPolicy } from '../orchestration/agent-session-driver.js';
import {
  legacyPolicyForWorkerTier,
  workerAutonomyTier,
  workerPermissionState,
  type AgentPermissionState,
  type PermissionCeiling,
  type WorkerAutonomyTier,
  type WorkerPolicyCap,
} from '../orchestration/agent-permissions.js';
import {
  confinedWriteProblem,
  isFileWritePermissionTool,
  isReadPermissionTool,
  isShellPermissionTool,
  type PermissionRequestFacts,
} from '../orchestration/permission-policy.js';

/**
 * Shared sub-agent autonomy rules (Swarm members and Workstream sub-agents alike): tiers under a
 * coordinator / Orchestrator ceiling, network, and the hard worktree boundaries no grant can cross.
 * Pure functions over plain inputs; never reads a store.
 */

/** Whatever carries the coordinator / Orchestrator ceiling (a Swarm session, a Workstream autonomy config). */
export interface CeilingSource {
  memberCeiling?: PermissionCeiling;
}

/** The per-agent inputs that may only lower the ceiling. */
export interface AgentCaps {
  readOnly: boolean;
  policyCap?: WorkerPolicyCap;
}

/**
 * The tier a member works at: the coordinator conversation's running permission is the ceiling,
 * lowered (never raised) by the member's read-only flag and cap. A read-only ceiling keeps every
 * member read-only.
 */
export function memberTier(session: CeilingSource, member: AgentCaps): WorkerAutonomyTier {
  return workerAutonomyTier(session.memberCeiling, member);
}

/** The legacy three-tier view of `memberTier`, for launch specs and older readers. */
export function effectiveMemberPolicy(session: CeilingSource, member: AgentCaps): AgentSessionPolicy {
  return legacyPolicyForWorkerTier(memberTier(session, member));
}

/** The 5-choice permission state a member runs at (distinguishing `auto` from `full-access`). */
export function memberPermission(session: CeilingSource, member: AgentCaps): AgentPermissionState {
  return workerPermissionState(session.memberCeiling, member);
}

/** One line telling a coordinator what members may do at the current ceiling. */
export function memberCeilingGuidance(session: CeilingSource): string {
  switch (memberTier(session, { readOnly: false })) {
    case 'autonomous':
      return 'Members inherit your autonomous tier: writers act on their own inside their worktree (installs, scripts, builds) with nobody approving. Pass policy="workspace-write" to `add` to keep a member stricter.';
    case 'accept-edits':
      return 'Members inherit your accept-edits tier: file edits inside their own worktree are allowed and read-only inspection runs; other commands pause the member until the person answers.';
    case 'read-only':
      return 'This conversation is read-only, so only read-only members (readOnly=true) can be added.';
    default:
      return 'Members inherit your ask tier: only read-only inspection runs on its own; file edits and other commands pause the member until the person answers (or switches this conversation to accept-edits / auto).';
  }
}

/** Network for a member: only autonomous writers, and only when the coordinator conversation has it. */
export function memberNetwork(session: CeilingSource, member: AgentCaps): boolean {
  return memberTier(session, member) === 'autonomous' && session.memberCeiling?.network === true;
}

/** Mutating Git subcommands members never run (the person reviews and merges) or that reach other worktrees through the shared repository. */
const HOST_OWNED_GIT_SUBCOMMANDS = new Set([
  'commit', 'reset', 'rebase', 'checkout', 'switch', 'merge', 'push', 'pull', 'cherry-pick', 'revert', 'am', 'tag',
  'worktree', 'clean', 'restore', 'update-ref', 'filter-branch', 'filter-repo', 'replace', 'gc', 'prune', 'remote',
  'submodule', 'notes',
]);
const GIT_GLOBAL_VALUE_OPTIONS = new Set(['-c', '--exec-path', '--namespace', '--super-prefix', '--config-env']);
const GIT_GLOBAL_BOOLEAN_OPTIONS = new Set([
  '-p', '--paginate', '-P', '--no-pager', '--no-replace-objects', '--bare', '--no-optional-locks',
  '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs',
]);
const COMMAND_WRAPPERS = new Set(['env', 'command', 'nohup', 'nice', 'sudo', 'time']);
const NESTED_SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'cmd', 'powershell', 'pwsh']);
const SHELL_NETWORK_PROGRAMS = new Set([
  'curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'ssh', 'scp', 'sftp', 'nc', 'ncat', 'netcat', 'telnet', 'ftp',
]);
const SENSITIVE_HOME_SUBPATHS = [
  '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.config/gcloud', '.config/gh',
];
const ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;
const HOME_RELATIVE = /^~(?:$|[\\/])/;
const PERMISSION_ESCALATION = /permission|sandbox|escalat/i;
const MAX_NESTED_SHELL_DEPTH = 4;

function apiFor(root: string): typeof path.win32 {
  return /^[A-Za-z]:[\\/]/.test(root) || root.startsWith('\\\\') ? path.win32 : path.posix;
}

function expandHome(target: string, homeDir: string | null, api: typeof path.win32): string {
  if (!homeDir || !HOME_RELATIVE.test(target)) return target;
  return target === '~' ? homeDir : api.join(homeDir, target.slice(2));
}

function inside(root: string, target: string, api: typeof path.win32): boolean {
  const norm = (value: string) => (api === path.win32 ? api.resolve(value).toLowerCase() : api.resolve(value));
  const rel = api.relative(norm(root), norm(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${api.sep}`) && !rel.startsWith('../') && !api.isAbsolute(rel));
}

/** Splits a shell command into pipeline/list segments of unquoted tokens, respecting quotes. */
function tokenizeShellSegments(command: string): string[][] {
  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let token = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  const pushToken = () => {
    if (inToken) currentSegment.push(token);
    token = '';
    inToken = false;
  };
  const pushSegment = () => {
    pushToken();
    if (currentSegment.length > 0) segments.push(currentSegment);
    currentSegment = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < command.length && '"\\$`'.includes(command[i + 1]!)) {
        token += command[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        token += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      pushToken();
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '`') {
      pushSegment();
      if ((ch === '|' || ch === '&') && command[i + 1] === ch) i += 1;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      pushSegment();
      i += 1;
      continue;
    }
    token += ch;
    inToken = true;
  }
  pushSegment();
  return segments;
}

function programBasename(raw: string): string {
  const cleaned = raw.replace(/^&+/, '');
  const parts = cleaned.split(/[\\/]/);
  return (parts.at(-1) ?? cleaned).toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '');
}

function gitInvocationProblem(args: readonly string[]): string | null {
  for (const arg of args) {
    if (arg === '--git-dir' || arg.startsWith('--git-dir=') || arg === '--work-tree' || arg.startsWith('--work-tree=')) {
      return 'git must run on your own worktree (no -C, --git-dir or --work-tree)';
    }
  }
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (arg === '--') return null;
    if (!arg.startsWith('-') || arg === '-') break;
    if (arg === '-C' || arg.startsWith('-C')) {
      return 'git must run on your own worktree (no -C, --git-dir or --work-tree)';
    }
    const eq = arg.indexOf('=');
    const optName = eq > 0 ? arg.slice(0, eq) : arg;
    if (GIT_GLOBAL_VALUE_OPTIONS.has(optName)) {
      index += eq > 0 ? 1 : 2;
      continue;
    }
    if (arg.startsWith('-c') && arg.length > 2) {
      index += 1;
      continue;
    }
    if (GIT_GLOBAL_BOOLEAN_OPTIONS.has(optName)) {
      index += 1;
      continue;
    }
    index += 1;
  }
  const sub = args[index]?.toLowerCase();
  if (!sub) return null;
  const rest = args.slice(index + 1);
  if (HOST_OWNED_GIT_SUBCOMMANDS.has(sub)) {
    return `"git ${sub}" is never run by agents (commit your own branch with the GitCommit tool when it is allowed, otherwise leave changes uncommitted for the person)`;
  }
  if (sub === 'branch') {
    const mutating = rest.find((arg) =>
      /^--(?:delete|move|copy)(?:=|$)/i.test(arg) || (/^-[A-Za-z]+$/.test(arg) && /[dDmMcC]/.test(arg)));
    if (mutating) {
      return `"git branch ${mutating}" is never run by agents (commit your own branch with the GitCommit tool when it is allowed, otherwise leave changes uncommitted for the person)`;
    }
  }
  if (sub === 'stash') {
    const stashSub = rest.find((arg) => !arg.startsWith('-'))?.toLowerCase();
    if (stashSub !== 'list' && stashSub !== 'show') {
      return `"git ${stashSub ? `stash ${stashSub}` : 'stash'}" is never run by agents (commit your own branch with the GitCommit tool when it is allowed, otherwise leave changes uncommitted for the person)`;
    }
  }
  return null;
}

function shellCommandBoundaryProblem(
  command: string,
  initialCwd: string,
  root: string,
  isForeign: (target: string, baseCwd: string) => boolean,
  api: typeof path.win32,
  depth = 0,
): string | null {
  let currentCwd = initialCwd;
  for (const segment of tokenizeShellSegments(command)) {
    let start = 0;
    while (start < segment.length) {
      const head = segment[start]!;
      if (head === '&' || (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) && !head.includes('/') && !head.includes('\\'))) {
        start += 1;
        continue;
      }
      const base = programBasename(head);
      if (COMMAND_WRAPPERS.has(base)) {
        start += 1;
        while (start < segment.length && segment[start]!.startsWith('-')) start += 1;
        continue;
      }
      break;
    }
    if (start >= segment.length) continue;
    const prog = programBasename(segment[start]!);
    const args = segment.slice(start + 1);
    if (prog === 'git') {
      const gitProblem = gitInvocationProblem(args);
      if (gitProblem) return gitProblem;
    }
    if ((prog === 'cd' || prog === 'set-location' || prog === 'sl') && args.length > 0) {
      const targetDir = args.find((arg) => !arg.startsWith('-'));
      if (targetDir && targetDir !== '-') {
        if (isForeign(targetDir, currentCwd)) {
          return `"${targetDir}" is outside your own worktree (main checkout or another member's worktree)`;
        }
        const nextCwd = api.resolve(currentCwd, targetDir);
        if (!inside(root, nextCwd, api) && isForeign(nextCwd, currentCwd)) {
          return `"${targetDir}" is outside your own worktree (main checkout or another member's worktree)`;
        }
        if (!inside(root, nextCwd, api)) {
          return `"${targetDir}" is outside your own worktree (main checkout or another member's worktree)`;
        }
        currentCwd = nextCwd;
        continue;
      }
    }
    if (NESTED_SHELLS.has(prog) && depth < MAX_NESTED_SHELL_DEPTH) {
      for (let i = 0; i < args.length; i += 1) {
        const flag = args[i]!.toLowerCase();
        if ((flag === '-c' || flag === '/c' || flag === '-command' || flag === '-cmd') && args[i + 1]) {
          const nested = shellCommandBoundaryProblem(args[i + 1]!, currentCwd, root, isForeign, api, depth + 1);
          if (nested) return nested;
        }
      }
    }
    for (const rawToken of segment.slice(start)) {
      const candidates = rawToken.includes('=') ? [rawToken, rawToken.slice(rawToken.indexOf('=') + 1)] : [rawToken];
      for (const candidate of candidates) {
        const token = candidate.replace(/^[^\w.\\/~-]*(?=[A-Za-z]:|[\\/.~])/, '');
        if (!token || !(ABSOLUTE.test(token) || HOME_RELATIVE.test(token) || token.includes('..'))) continue;
        if (isForeign(token, currentCwd)) {
          return `"${token}" is outside your own worktree (main checkout or another member's worktree)`;
        }
      }
    }
  }
  return null;
}

function shellNetworkCommandProblem(command: string, depth = 0): string | null {
  for (const segment of tokenizeShellSegments(command)) {
    let start = 0;
    while (start < segment.length) {
      const head = segment[start]!;
      if (head === '&' || (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head) && !head.includes('/') && !head.includes('\\'))) {
        start += 1;
        continue;
      }
      const base = programBasename(head);
      if (COMMAND_WRAPPERS.has(base)) {
        start += 1;
        while (start < segment.length && segment[start]!.startsWith('-')) start += 1;
        continue;
      }
      break;
    }
    if (start >= segment.length) continue;
    const prog = programBasename(segment[start]!);
    const args = segment.slice(start + 1);
    if (SHELL_NETWORK_PROGRAMS.has(prog)) {
      return `network access is off ("${prog}" is not allowed while network is disabled)`;
    }
    if (NESTED_SHELLS.has(prog) && depth < MAX_NESTED_SHELL_DEPTH) {
      for (let i = 0; i < args.length; i += 1) {
        const flag = args[i]!.toLowerCase();
        if ((flag === '-c' || flag === '/c' || flag === '-command' || flag === '-cmd') && args[i + 1]) {
          const nested = shellNetworkCommandProblem(args[i + 1]!, depth + 1);
          if (nested) return nested;
        }
      }
    }
  }
  return null;
}

export interface HardBoundaryScope {
  /** The member's own worktree: everything inside it is the member's to change. */
  worktreePath: string;
  /** Main checkout; it and every sibling worktree belong to the person or other members. */
  repoRootPath: string;
  /** Additional protected roots (other bound repos in a multi-repo Workstream, Workstream state dir). */
  forbiddenRoots?: readonly string[];
  /** Sibling active worktrees a read-only reviewer may inspect (never write). */
  readableRoots?: readonly string[];
  /** Optional home directory override for deterministic cross-platform tests. */
  homeDir?: string;
}

export interface AutonomyScope extends HardBoundaryScope {
  network: boolean;
}

/** Network enforcement shared by `autonomyProblem` and native-auto `PreToolUse` boundary checks. */
export function networkBoundaryProblem(facts: PermissionRequestFacts, network: boolean): string | null {
  if (network) return null;
  if (/fetch|web|http|browse/i.test(facts.toolName)) return 'network access is off for this Swarm';
  if (isShellPermissionTool(facts.toolName) || facts.command) {
    const command = facts.command?.trim();
    if (command) return shellNetworkCommandProblem(command);
  }
  return null;
}

/**
 * Hard I1 invariants that no Swarm member may cross at any tier and that can never be granted:
 * staying inside the member's own worktree, not touching the main checkout or sibling worktrees,
 * never running mutating Git commands (the person reviews and merges), and never escalating the sandbox.
 */
export function hardBoundaryProblem(facts: PermissionRequestFacts, scope: HardBoundaryScope): string | null {
  if (facts.dangerouslyDisableSandbox === true) return 'running outside the sandbox is never available to sub-agents';
  const api = apiFor(scope.worktreePath);
  const rawHome = scope.homeDir ?? os.homedir();
  const home = rawHome && apiFor(rawHome) === api ? api.resolve(rawHome) : null;
  const root = api.resolve(scope.worktreePath);
  const readable = (scope.readableRoots ?? []).map((entry) => api.resolve(entry));
  const isReadable = (resolved: string) => readable.some((entry) => inside(entry, resolved, api));
  const rawCwd = facts.cwd ? expandHome(facts.cwd, home, api) : undefined;
  const cwd = rawCwd ? api.resolve(root, rawCwd) : root;
  if (!inside(root, cwd, api) && !(isReadPermissionTool(facts.toolName) && isReadable(cwd))) {
    return 'the working directory is outside your own worktree';
  }
  const repo = api.resolve(scope.repoRootPath);
  const protectedRoots = [
    repo,
    `${repo}.aha-worktrees`,
    ...(root !== repo ? [api.dirname(root)] : []),
    ...(scope.forbiddenRoots ?? []).flatMap((entry) => {
      const resolved = api.resolve(entry);
      return [resolved, `${resolved}.aha-worktrees`];
    }),
    ...(home ? SENSITIVE_HOME_SUBPATHS.map((sub) => api.resolve(home, sub)) : []),
  ];
  const foreign = (target: string, baseCwd = cwd, allowReadable = false) => {
    const expanded = expandHome(target, home, api);
    const resolved = api.resolve(baseCwd, expanded);
    if (inside(root, resolved, api)) return false;
    if (allowReadable && isReadable(resolved)) return false;
    return protectedRoots.some((protectedRoot) => inside(protectedRoot, resolved, api));
  };

  if (PERMISSION_ESCALATION.test(facts.toolName)) return 'sandbox escalation is not available to Swarm members';
  if (isFileWritePermissionTool(facts.toolName)) {
    const writeFacts = home && facts.paths?.length
      ? { ...facts, ...(rawCwd ? { cwd: rawCwd } : {}), paths: facts.paths.map((p) => expandHome(p, home, api)) }
      : facts;
    const problem = confinedWriteProblem(writeFacts, scope.worktreePath);
    return problem ? `file edits must stay inside your own worktree (${problem})` : null;
  }
  if (isReadPermissionTool(facts.toolName)) {
    const hit = (facts.paths ?? []).find((target) => {
      const resolved = api.resolve(cwd, expandHome(target, home, api));
      return !inside(root, resolved, api) && !isReadable(resolved) && foreign(target, cwd, true);
    });
    return hit ? `"${hit}" belongs to the main checkout, another repository, or a protected directory` : null;
  }
  if (isShellPermissionTool(facts.toolName) || facts.command) {
    const command = facts.command?.trim();
    if (!command) return 'the command text is unavailable';
    const problem = shellCommandBoundaryProblem(command, cwd, root, (target, baseCwd) => foreign(target, baseCwd, readable.length > 0), api);
    if (problem) return problem;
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
  const net = networkBoundaryProblem(facts, scope.network);
  if (net) return net;
  if (isFileWritePermissionTool(facts.toolName) || isReadPermissionTool(facts.toolName) || isShellPermissionTool(facts.toolName) || facts.command) {
    return null;
  }
  if (/fetch|web|http|browse/i.test(facts.toolName)) {
    return null;
  }
  return `tool "${facts.toolName}" is not in the autonomous worktree allowlist`;
}
