/**
 * Person-configured permission policy for Worker tool approvals (red line 13): a narrow whitelist
 * that the host answers without a person, and an unattended mode that denies everything else with
 * guidance instead of holding the Run. Settings come only from the app settings UI; nothing a
 * Coordinator or Worker can call reads or writes them.
 */
import { realpathSync, existsSync } from 'node:fs';
import path from 'node:path';

export interface PermissionPolicySettings {
  /** Answer read-only inspection commands and file reads confined to the Worker's own worktree. */
  whitelistReadOnly: boolean;
  /** Answer commands that exactly match the repository's host verification commands. */
  whitelistVerification: boolean;
  /** Deny every request the whitelist does not cover, with guidance, instead of holding it for a person. */
  unattended: boolean;
  /** Consecutive auto-denials of one Worker that flag it in the Coordinator's wake-up summary. */
  autoDenyAlertThreshold: number;
}

export const DEFAULT_PERMISSION_POLICY: Readonly<PermissionPolicySettings> = Object.freeze({
  whitelistReadOnly: false,
  whitelistVerification: false,
  unattended: false,
  autoDenyAlertThreshold: 3,
});

export const AUTO_DENY_ALERT_THRESHOLD_MIN = 1;
export const AUTO_DENY_ALERT_THRESHOLD_MAX = 20;

const POLICY_KEYS = new Set<keyof PermissionPolicySettings>([
  'whitelistReadOnly', 'whitelistVerification', 'unattended', 'autoDenyAlertThreshold',
]);

function validThreshold(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) &&
    value >= AUTO_DENY_ALERT_THRESHOLD_MIN && value <= AUTO_DENY_ALERT_THRESHOLD_MAX;
}

export function normalizePermissionPolicy(raw: unknown): PermissionPolicySettings {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  return {
    whitelistReadOnly: source.whitelistReadOnly === true,
    whitelistVerification: source.whitelistVerification === true,
    unattended: source.unattended === true,
    autoDenyAlertThreshold: validThreshold(source.autoDenyAlertThreshold)
      ? source.autoDenyAlertThreshold : DEFAULT_PERMISSION_POLICY.autoDenyAlertThreshold,
  };
}

export function isDefaultPermissionPolicy(policy: PermissionPolicySettings): boolean {
  return (Object.keys(DEFAULT_PERMISSION_POLICY) as (keyof PermissionPolicySettings)[])
    .every((key) => policy[key] === DEFAULT_PERMISSION_POLICY[key]);
}

/** Merges a settings-UI patch into the current policy, rejecting unknown keys and wrong types. */
export function applyPermissionPolicyPatch(
  current: unknown, patch: unknown,
): { ok: true; policy: PermissionPolicySettings } | { ok: false; error: string } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, error: 'permissionPolicy must be an object' };
  }
  const next = normalizePermissionPolicy(current);
  for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
    if (!POLICY_KEYS.has(key as keyof PermissionPolicySettings)) {
      return { ok: false, error: `unknown permissionPolicy field: ${key}` };
    }
    if (key === 'autoDenyAlertThreshold') {
      if (!validThreshold(value)) {
        return {
          ok: false,
          error: `permissionPolicy.autoDenyAlertThreshold must be an integer from ${AUTO_DENY_ALERT_THRESHOLD_MIN} to ${AUTO_DENY_ALERT_THRESHOLD_MAX}`,
        };
      }
      next.autoDenyAlertThreshold = value;
    } else {
      if (typeof value !== 'boolean') return { ok: false, error: `permissionPolicy.${key} must be a boolean` };
      next[key as 'whitelistReadOnly' | 'whitelistVerification' | 'unattended'] = value;
    }
  }
  return { ok: true, policy: next };
}

/** What a permission request asks for, as far as the host can tell from the provider's payload. */
export interface PermissionRequestFacts {
  toolName: string;
  command?: string;
  paths?: readonly string[];
  cwd?: string;
  /** The provider asks to run this outside its sandbox; never auto-allowed or grantable for workers. */
  dangerouslyDisableSandbox?: boolean;
}

export type PermissionWhitelistRule = 'read-only-command' | 'read-only-tool' | 'verification-command';

export type PermissionPolicyDecision =
  | { decision: 'allow'; rule: PermissionWhitelistRule; reason: string }
  | { decision: 'deny'; rule: 'unattended'; reason: string; guidance: string }
  | { decision: 'hold'; reason: string };

export interface PermissionPolicyFs {
  exists(target: string): boolean;
  /** Resolves symlinks; throws when the path does not exist. */
  realpath(target: string): string;
}

const NODE_FS: PermissionPolicyFs = {
  exists: (target) => existsSync(target),
  realpath: (target) => realpathSync.native(target),
};

export interface PermissionPolicyContext {
  settings: PermissionPolicySettings;
  /** The Worker's own isolated worktree; without one nothing is confined, so nothing is whitelisted. */
  worktreePath: string | null;
  /** Additional roots a read-only reviewer may inspect (e.g. sibling active member worktrees). */
  readableRoots?: readonly string[];
  /** Commands the person configured for this repository's host verification. */
  verificationCommands: readonly string[];
  /** Optional guidance line telling an unattended worker how to escalate a blocker (defaults to legacy `report_done`). */
  blockedInstruction?: string;
  fs?: PermissionPolicyFs;
}

const SHELL_TOOLS = new Set([
  'bash', 'powershell', 'shell', 'run_shell_command', 'shell_command', 'execute_command', 'run_command',
  'commandexecution', 'exec_command', 'execcommand', 'execute', 'terminal', 'run_in_terminal',
]);

const READ_TOOLS = new Set([
  'read', 'grep', 'glob', 'ls', 'notebookread', 'read_file', 'read_many_files', 'list_directory', 'list_dir',
  'search_file_content', 'glob_search', 'view', 'search', 'find_files', 'read_text_file',
]);

/**
 * Tools that only create or edit the files they name: ACP `edit`, Claude Code's edit tools, Codex
 * `fileChange`, and common editor tool names. Moves, deletes, fetches, sandbox escalations
 * (`permissions`) and unknown tools are never confined writes, whatever paths they carry.
 */
const FILE_WRITE_TOOLS = new Set([
  'edit', 'write', 'multiedit', 'notebookedit', 'filechange', 'apply_patch', 'write_file', 'write_text_file',
  'create_file', 'edit_file', 'replace', 'search_replace', 'str_replace', 'str_replace_editor',
]);

/** Read tools that search or list a directory and default to the working directory without a path. */
const SEARCH_TOOLS = new Set([
  'grep', 'glob', 'ls', 'list_directory', 'list_dir', 'search_file_content', 'glob_search', 'search', 'find_files',
]);

function toolKey(toolName: string): string {
  const name = toolName.trim().toLowerCase();
  return name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : name;
}

export function isShellPermissionTool(toolName: string): boolean {
  return SHELL_TOOLS.has(toolKey(toolName));
}

export function isFileWritePermissionTool(toolName: string): boolean {
  return FILE_WRITE_TOOLS.has(toolKey(toolName));
}

export function isReadPermissionTool(toolName: string): boolean {
  return READ_TOOLS.has(toolKey(toolName));
}

const PATH_INPUT_KEYS = ['file_path', 'path', 'notebook_path', 'absolute_path', 'dir_path', 'directory', 'filePath'];

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Facts from a hook payload (Claude Code, Gemini, Grok and other hook CLIs). */
export function permissionFactsFromHook(
  toolName: string | undefined, rawPayload: Record<string, unknown>, toolInputPreview?: string,
): PermissionRequestFacts {
  const name = toolName?.trim() || 'tool';
  const rawInput = rawPayload.tool_input ?? rawPayload.toolInput ?? rawPayload.input ?? rawPayload.arguments;
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
    ? rawInput as Record<string, unknown> : {};
  const command = nonEmpty(input.command) ?? nonEmpty(input.CommandLine) ?? nonEmpty(input.cmd) ??
    (isShellPermissionTool(name) && typeof rawInput === 'string' ? nonEmpty(rawInput) : undefined) ??
    (isShellPermissionTool(name) && Object.keys(input).length === 0 ? nonEmpty(toolInputPreview) : undefined);
  const paths = PATH_INPUT_KEYS.map((key) => nonEmpty(input[key])).filter((v): v is string => Boolean(v));
  if (toolKey(name) === 'glob' && nonEmpty(input.pattern)) paths.push(input.pattern as string);
  const cwd = nonEmpty(rawPayload.cwd) ?? nonEmpty(input.cwd) ?? nonEmpty(input.Cwd);
  return { toolName: name, ...(command ? { command } : {}), ...(paths.length ? { paths } : {}), ...(cwd ? { cwd } : {}) };
}

/** Facts from a headless driver's approval request (Codex app-server, Claude SDK, ACP). */
export function permissionFactsFromRuntime(
  toolName: string,
  request: { toolInput: string; command?: string; cwd?: string; paths?: readonly string[]; dangerouslyDisableSandbox?: boolean },
): PermissionRequestFacts {
  const command = nonEmpty(request.command) ??
    (isShellPermissionTool(toolName) ? nonEmpty(request.toolInput) : undefined);
  const paths = (request.paths ?? []).filter((p) => typeof p === 'string' && p.trim());
  const cwd = nonEmpty(request.cwd);
  return {
    toolName, ...(command ? { command } : {}), ...(paths.length ? { paths } : {}), ...(cwd ? { cwd } : {}),
    ...(request.dangerouslyDisableSandbox === true ? { dangerouslyDisableSandbox: true } : {}),
  };
}

type PathApi = typeof path.win32;

function pathApiFor(root: string): PathApi {
  return /^[A-Za-z]:[\\/]/.test(root) || root.startsWith('\\\\') ? path.win32 : path.posix;
}

/**
 * The physical location of `target`: the nearest existing ancestor is resolved through links and
 * the rest is appended, so "link/missing" or "link/**" lands where the link points.
 */
function canonical(target: string, fs: PermissionPolicyFs, api: PathApi): string {
  const resolved = api.resolve(target);
  const rest: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      return api.resolve(fs.realpath(current), ...rest);
    } catch {
      const parent = api.dirname(current);
      if (parent === current) return resolved;
      rest.unshift(api.basename(current));
      current = parent;
    }
  }
}

function isInside(root: string, target: string, api: PathApi): boolean {
  const norm = (value: string) => (api === path.win32 ? value.toLowerCase() : value);
  const relative = api.relative(norm(root), norm(target));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${api.sep}`) && !relative.startsWith('../') && !api.isAbsolute(relative));
}

interface Scope { root: string; extraRoots?: readonly string[]; cwd: string; api: PathApi; fs: PermissionPolicyFs }

/** Why `token` names something outside the Worker's worktree, or null when it stays inside. */
function pathTokenProblem(token: string, scope: Scope): string | null {
  const { api, root, extraRoots, cwd, fs } = scope;
  if (!token) return null;
  if (token.startsWith('~')) return `home-relative path "${token}"`;
  if (token.startsWith('\\\\') || token.startsWith('//')) return `network path "${token}"`;
  const windows = api === path.win32;
  if (/^[A-Za-z]:/.test(token)) {
    if (!/^[A-Za-z]:[\\/]/.test(token)) return `drive-relative path "${token}"`;
    if (!windows) return `Windows path "${token}"`;
  } else if (token.startsWith('/') || token.startsWith('\\')) {
    // Git Bash maps "/c/..." onto drives, so a rooted path cannot be confined lexically on Windows.
    if (windows) return `rooted path "${token}"`;
  }
  if (extraRoots && extraRoots.length > 0) {
    const resolved = canonical(api.resolve(cwd, token), fs, api);
    if (isInside(root, resolved, api) || extraRoots.some((extra) => isInside(extra, resolved, api))) return null;
  }
  // Shells resolve "link/.." through the link, while path.resolve drops it lexically.
  if (token.split(/[\\/]+/).includes('..')) return `parent-directory path "${token}"`;
  const target = canonical(api.resolve(cwd, token), fs, api);
  return isInside(root, target, api) ? null : `path "${token}" is outside the Worker's worktree`;
}

interface Token { text: string; quoted: boolean; unquotedGlob: boolean; unquotedComma: boolean }

// Operators, substitution, redirection and expansion in POSIX shells, cmd.exe and PowerShell.
// Backslash escapes in POSIX shells and Git Bash ("--p\re" runs as "--pre"), so it is refused outright;
// every whitelisted program accepts forward-slash paths on Windows too.
const FORBIDDEN_CHARS = /[;&|<>`$(){}!^%\\\r\n]/;

function tokenize(command: string): Token[] | string {
  const tokens: Token[] = [];
  let current: Token | null = null;
  let quote: '"' | "'" | null = null;
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = null;
      else current!.text += char;
      continue;
    }
    if (char === ' ' || char === '\t') {
      if (current) tokens.push(current);
      current = null;
      continue;
    }
    current ??= { text: '', quoted: false, unquotedGlob: false, unquotedComma: false };
    if (char === '"' || char === "'") {
      quote = char;
      current.quoted = true;
      continue;
    }
    if (char === '*' || char === '?' || char === '[' || char === ']') current.unquotedGlob = true;
    if (char === ',') current.unquotedComma = true;
    current.text += char;
  }
  if (quote) return 'an unterminated quote';
  if (current) tokens.push(current);
  return tokens;
}

type ArgCheck = (args: readonly Token[]) => string | null;

interface OptionRules {
  /** "--long" options; any prefix of at least 4 characters also matches (GNU and git accept abbreviations). */
  long?: readonly string[];
  /** Letters refused anywhere in a single-dash cluster such as "-nR" (case-sensitive). */
  short?: string;
  /** Single-dash words matched exactly ("find -exec"). */
  words?: readonly string[];
  /** PowerShell parameters with the shortest prefix PowerShell would accept (case-insensitive). */
  powershell?: readonly (readonly [name: string, minLength: number])[];
}

function forbidOptions(rules: OptionRules): ArgCheck {
  return (args) => {
    for (const { text } of args) {
      if (!text.startsWith('-')) continue;
      const name = text.split('=')[0]!;
      const lower = text.split(/[=:]/)[0]!.toLowerCase();
      const hit =
        (name.startsWith('--') && name.length >= 4 && (rules.long ?? []).some((option) => option.startsWith(name))) ||
        (/^-[A-Za-z0-9]+$/.test(name) && [...(rules.short ?? '')].some((letter) => name.includes(letter))) ||
        (rules.words ?? []).includes(name) ||
        (!lower.startsWith('--') && (rules.powershell ?? []).some(([option, min]) => lower.length >= min && option.startsWith(lower)));
      if (hit) return `option "${name}" can run programs, write files or follow links out of the worktree`;
    }
    return null;
  };
}

const GIT_READ_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'grep', 'describe',
  'shortlog', 'cat-file', 'merge-base', 'branch', 'stash',
]);
const GIT_BRANCH_FLAGS = new Set([
  '-a', '-r', '-v', '-vv', '-l', '--list', '--all', '--remotes', '--verbose', '--show-current', '--no-color',
]);
const GIT_FORBIDDEN = forbidOptions({
  long: ['--output', '--ext-diff', '--textconv', '--open-files-in-pager', '--upload-pack', '--filters'],
  short: 'O',
});

const checkGit: ArgCheck = (args) => {
  const sub = args[0]?.text;
  if (!sub || sub.startsWith('-')) return 'git global options are not whitelisted';
  if (!GIT_READ_SUBCOMMANDS.has(sub)) return `"git ${sub}" is not a read-only git command`;
  const rest = args.slice(1);
  if (sub === 'branch' && rest.some(({ text }) => !GIT_BRANCH_FLAGS.has(text))) {
    return '"git branch" is whitelisted only for listing branches';
  }
  if (sub === 'stash' && !['list', 'show'].includes(rest[0]?.text ?? '')) {
    return '"git stash" is whitelisted only for list and show';
  }
  return GIT_FORBIDDEN(rest);
};

const noExtraChecks: ArgCheck = () => null;

// In PowerShell "ls" and "dir" are Get-ChildItem, whose recursion followed directory links before
// PowerShell 6 and whose -FollowSymlink always does.
const GET_CHILD_ITEM_PARAMETERS = [['-followsymlink', 3], ['-recurse', 2], ['-depth', 3]] as const;
const LS_RULES = forbidOptions({
  short: 'LH',
  long: ['--dereference', '--dereference-command-line', '--dereference-command-line-symlink-to-dir'],
  powershell: GET_CHILD_ITEM_PARAMETERS,
});
const GREP_RULES = forbidOptions({ short: 'R', long: ['--dereference-recursive'] });

const READ_ONLY_PROGRAMS: Readonly<Record<string, ArgCheck>> = {
  pwd: noExtraChecks,
  ls: LS_RULES,
  dir: LS_RULES,
  cat: noExtraChecks,
  type: noExtraChecks,
  head: noExtraChecks,
  tail: noExtraChecks,
  wc: noExtraChecks,
  stat: forbidOptions({ short: 'L', long: ['--dereference'] }),
  du: forbidOptions({ short: 'LHD', long: ['--dereference', '--dereference-args'] }),
  grep: GREP_RULES,
  egrep: GREP_RULES,
  fgrep: GREP_RULES,
  rg: forbidOptions({ short: 'Lz', long: ['--pre', '--pre-glob', '--follow', '--search-zip', '--hostname-bin'] }),
  find: forbidOptions({
    words: ['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls', '-L', '-H', '-follow'],
  }),
  git: checkGit,
  'get-childitem': forbidOptions({ powershell: GET_CHILD_ITEM_PARAMETERS }),
  gci: forbidOptions({ powershell: GET_CHILD_ITEM_PARAMETERS }),
  'get-content': noExtraChecks,
  gc: noExtraChecks,
  'select-string': noExtraChecks,
  sls: noExtraChecks,
  'get-location': noExtraChecks,
  'test-path': noExtraChecks,
  'get-item': noExtraChecks,
};
/** Programs that interpret quoted wildcards themselves without following links out of the tree. */
const PATTERN_PROGRAMS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'find', 'git']);

const SHADOW_EXTENSIONS = ['', '.exe', '.bat', '.cmd', '.com', '.ps1'];

export const MAX_WHITELIST_COMMAND_CHARS = 2_000;

// Control characters, bidi/format controls, non-ASCII whitespace/separators, PowerShell smart quotes
// and Unicode parameter dashes, and fullwidth ASCII metacharacters are refused; ordinary CJK / Unicode
// text in search patterns and file names is allowed.
// eslint-disable-next-line no-control-regex
const UNSAFE_COMMAND_UNICODE = /[\x00-\x08\x0a-\x1f\x7f-\x9f\u00a0\u1680\u2000-\u200f\u2010-\u201f\u2028-\u202f\u205f\u2060-\u206f\u2212\u3000\ufeff\uff01-\uff5e]|\p{Cf}/u;

/**
 * Why `command` is not a single read-only inspection command confined to the worktree, or null
 * when it is. Anything the parser cannot prove safe is refused, so a person or the unattended
 * policy decides it instead.
 */
export function readOnlyCommandProblem(command: string, scope: Scope): string | null {
  if (command.length > MAX_WHITELIST_COMMAND_CHARS) return 'the command is too long to check';
  if (UNSAFE_COMMAND_UNICODE.test(command)) return 'the command contains control, format, or unsafe Unicode characters';
  if (FORBIDDEN_CHARS.test(command)) {
    return 'the command uses chaining, pipes, redirection, substitution or variable expansion';
  }
  const parsed = tokenize(command.trim());
  if (typeof parsed === 'string') return `the command has ${parsed}`;
  if (parsed.length === 0) return 'the command is empty';
  if (parsed.length > 64) return 'the command has too many arguments to check';
  const [programToken, ...args] = parsed;
  const program = programToken!.text.toLowerCase().replace(/\.exe$/, '');
  if (programToken!.quoted || !/^[a-z][a-z0-9-]*$/.test(program)) {
    return 'the program must be a plain command name, not a path';
  }
  const check = READ_ONLY_PROGRAMS[program];
  if (!check) return `"${program}" is not a whitelisted read-only command`;
  for (const extension of SHADOW_EXTENSIONS) {
    if (scope.fs.exists(scope.api.resolve(scope.cwd, `${programToken!.text}${extension}`))) {
      return `a file named "${programToken!.text}${extension}" in the working directory could run instead of the command`;
    }
  }
  const patterns = PATTERN_PROGRAMS.has(program);
  for (const arg of [programToken!, ...args]) {
    // PowerShell reads an unquoted comma as an array of arguments, each a separate path.
    if (arg.unquotedComma) return `comma-separated argument "${arg.text}"`;
  }
  for (const arg of args) {
    if (arg.text.startsWith('@')) return 'PowerShell splatting is not whitelisted';
    // Unquoted globs expand in the shell, and PowerShell cmdlets expand wildcards even when quoted,
    // which could reach a symlink that points out of the worktree.
    if (arg.unquotedGlob || (!patterns && /[*?[\]]/.test(arg.text))) return `wildcard argument "${arg.text}"`;
  }
  const problem = check(args);
  if (problem) return problem;
  for (const { text } of args) {
    const values = [text];
    // GNU and git attach values with "=", PowerShell with ":".
    const sep = text.search(/[=:]/);
    if (text.startsWith('-')) {
      const flagName = sep > 0 ? text.slice(0, sep) : text;
      if (!/^[\x20-\x7e]+$/.test(flagName)) {
        return `option "${flagName}" contains non-ASCII characters`;
      }
      if (sep > 0) values.push(text.slice(sep + 1));
    }
    if (text.startsWith('-') && sep < 0 && /[/~]|\.\./.test(text)) {
      return `option "${text}" has an attached path that cannot be confined to the worktree`;
    }
    for (const value of values) {
      if (value.startsWith('-') && value === text) continue;
      const pathProblem = pathTokenProblem(value, scope);
      if (pathProblem) return pathProblem;
    }
  }
  return null;
}

/**
 * Why a tool call is not a file edit provably confined to `worktreePath`, or null when it is.
 * Only allowlisted file-write tools qualify (`FILE_WRITE_TOOLS`); shell commands, read tools and
 * every other tool always report a problem here. Callers use this to auto-answer plain file edits
 * for workspace-write members whose CLI cannot enforce the tier itself (ACP); anything that does
 * not name every path it writes is unconfined and must fall through.
 */
export function confinedWriteProblem(
  facts: PermissionRequestFacts, worktreePath: string, fs: PermissionPolicyFs = NODE_FS,
): string | null {
  if (isShellPermissionTool(facts.toolName) || facts.command) return 'shell commands are not confined writes';
  if (isReadPermissionTool(facts.toolName)) return 'read-only tools are not writes';
  if (!isFileWritePermissionTool(facts.toolName)) return `"${facts.toolName}" is not an allowlisted file-edit tool`;
  if (!facts.paths?.length) return 'the request does not name the path it writes';
  const api = pathApiFor(worktreePath);
  const root = canonical(worktreePath, fs, api);
  const cwd = canonical(facts.cwd ? api.resolve(root, facts.cwd) : root, fs, api);
  if (!isInside(root, cwd, api)) return 'the working directory is outside the worktree';
  const scope: Scope = { root, cwd, api, fs };
  for (const target of facts.paths) {
    const problem = pathTokenProblem(target, scope);
    if (problem) return problem;
  }
  return null;
}

function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ');
}

function whitelistVerdict(
  facts: PermissionRequestFacts, context: PermissionPolicyContext,
): { allowed: true; rule: PermissionWhitelistRule; reason: string } | { allowed: false; reason: string } {
  const { settings } = context;
  if (!settings.whitelistReadOnly && !settings.whitelistVerification) {
    return { allowed: false, reason: 'no whitelist rule is enabled' };
  }
  if (!context.worktreePath) return { allowed: false, reason: 'the Worker has no isolated worktree to confine the request to' };
  const fs = context.fs ?? NODE_FS;
  const api = pathApiFor(context.worktreePath);
  const root = canonical(context.worktreePath, fs, api);
  const extraRoots = (context.readableRoots ?? []).map((extra) => canonical(extra, fs, api));
  const cwd = canonical(facts.cwd ? api.resolve(root, facts.cwd) : root, fs, api);
  if (!isInside(root, cwd, api) && !extraRoots.some((extra) => isInside(extra, cwd, api))) {
    return { allowed: false, reason: 'the working directory is outside the Worker\'s worktree' };
  }
  const scope: Scope = { root, ...(extraRoots.length ? { extraRoots } : {}), cwd, api, fs };

  if (isShellPermissionTool(facts.toolName) || (facts.command && !isReadPermissionTool(facts.toolName))) {
    const command = facts.command?.trim();
    if (!command) return { allowed: false, reason: 'the command text is unavailable' };
    if (settings.whitelistVerification &&
        context.verificationCommands.some((configured) => normalizeCommand(configured) === normalizeCommand(command))) {
      return { allowed: true, rule: 'verification-command', reason: 'matches a verification command configured in AhaStation settings' };
    }
    if (!settings.whitelistReadOnly) {
      return { allowed: false, reason: 'the command is not one of the repository\'s configured verification commands' };
    }
    const problem = readOnlyCommandProblem(command, scope);
    return problem
      ? { allowed: false, reason: problem }
      : { allowed: true, rule: 'read-only-command', reason: 'read-only inspection command inside the Worker\'s worktree' };
  }
  if (isReadPermissionTool(facts.toolName)) {
    if (!settings.whitelistReadOnly) return { allowed: false, reason: 'read-only tools are not whitelisted' };
    // Search and listing tools default to the working directory, which is already confined above.
    const paths = facts.paths?.length ? facts.paths : SEARCH_TOOLS.has(toolKey(facts.toolName)) ? [cwd] : [];
    if (paths.length === 0) return { allowed: false, reason: 'the request does not name the path it reads' };
    for (const target of paths) {
      const problem = pathTokenProblem(target, scope);
      if (problem) return { allowed: false, reason: problem };
    }
    return { allowed: true, rule: 'read-only-tool', reason: 'read-only tool inside the Worker\'s worktree' };
  }
  return { allowed: false, reason: `"${facts.toolName}" is not a whitelisted read-only tool` };
}

const DEFAULT_BLOCKED_INSTRUCTION =
  'If the task cannot continue without this permission, finish with report_done(outcome="blocked") and name the exact command or access you need.';

export function autoDenyGuidance(reason: string, blockedInstruction?: string): string {
  return [
    `AhaStation auto-denied this permission request (unattended mode: no person is watching approvals). Reason: ${reason}.`,
    'Do not repeat the same request. Instead:',
    '- Inspect with one read-only command inside your worktree (git status/diff/log/show, rg, grep, ls, cat): no pipes, chaining (&&, ;), redirection or subshells.',
    '- Avoid unquoted wildcards, paths outside your worktree (absolute, ~ or ..), and anything that waits for an interactive prompt.',
    '- Run repository checks exactly as the verification commands configured in AhaStation settings.',
    `- ${blockedInstruction?.trim() || DEFAULT_BLOCKED_INSTRUCTION}`,
  ].join('\n');
}

/** The policy answer for one request; `hold` keeps the existing wait for a person. */
export function evaluatePermissionRequest(
  facts: PermissionRequestFacts, context: PermissionPolicyContext,
): PermissionPolicyDecision {
  const { settings } = context;
  if (!settings.whitelistReadOnly && !settings.whitelistVerification && !settings.unattended) {
    return { decision: 'hold', reason: 'no permission policy is enabled' };
  }
  const verdict = whitelistVerdict(facts, context);
  if (verdict.allowed) return { decision: 'allow', rule: verdict.rule, reason: verdict.reason };
  if (settings.unattended) {
    return { decision: 'deny', rule: 'unattended', reason: verdict.reason, guidance: autoDenyGuidance(verdict.reason, context.blockedInstruction) };
  }
  return { decision: 'hold', reason: verdict.reason };
}

const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 ***'],
  [/\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password|passwd|pwd|authorization)["']?\s*[=:]\s*)["']?[^\s"'&]+/gi, '$1***'],
  [/(--?(?:api[_-]?key|token|secret|password|passwd)\s+)\S+/gi, '$1***'],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '$1-***'],
  [/\b(gh[pousr]_|glpat-|xox[abpr]-)[A-Za-z0-9_-]{6,}/g, '$1***'],
  [/(\/\/[^/\s:@]+:)[^@\s/]+@/g, '$1***@'],
];

/** One redacted line describing a request's arguments for audit records. */
export function summarizePermissionArgs(facts: PermissionRequestFacts, fallback?: string, maxChars = 240): string {
  const parts = [
    facts.command ?? (facts.paths?.length ? facts.paths.join(' ') : fallback ?? ''),
    ...(facts.cwd ? [`(cwd ${facts.cwd})`] : []),
  ];
  let text = parts.join(' ').replace(/\s+/g, ' ').trim();
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}
