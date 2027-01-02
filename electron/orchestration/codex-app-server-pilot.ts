import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { runtimeLog } from '../diagnostics/runtime-logger.js';
import { createHash, randomUUID } from 'node:crypto';
import { trackAgentOutput } from '../agent-drivers/stream-pressure.js';
import { createInterface } from 'node:readline';
import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { catalogEnvironment, cleanToolEnv, protectCatalogHome } from '../local-tools/clean-env.js';
import { localTools, requireMcpNode } from '../local-tools/service.js';
import { appClientInfo } from '../app-identity.js';
import type {
  AgentGoalStatus, AgentOutputSlice, AgentSessionDriver, AgentSessionEvents, AgentSessionGoal, AgentSessionPolicy,
  AgentTurnAttachment, DriverPermissionInput, PermissionApplyResult, TurnDelivery,
} from './agent-session-driver.js';
import { DriverSteerError, validateAhaMcpTools, validateApprovedTools, type AhaMcpToolConfig } from './agent-session-driver.js';
import {
  CODEX_SANDBOX_TYPE, DRIVER_PERMISSION_SUPPORT, clampPermissionChoice, codexPermissionPolicy, effectivePermissionState,
  isMethodNotFoundError, permissionStateFrom, projectCodexAutoSandbox, readCodexAutoReviewDenial, samePermissionState,
  type AgentPermissionState, type CodexPermissionPolicy, type CodexWorkspaceSandbox, type EffectivePermissionState,
  type PermissionExecutionScope,
} from './agent-permissions.js';
import { spawnWindowsCodexJob } from './windows-codex-job.js';
import { SPAWN_AGENT_PROCESS_GROUP, killProcessTree, markProcessGroupLeader } from '../agent-drivers/process-tree.js';
import {
  RedactedOutputBuffer, StreamingSecretRedactor, ahaMcpSecrets, redactArgumentQuery, redactSecrets, redactTimelineEvent,
} from '../agent-drivers/secret-redaction.js';
import type {
  WorkerTimelineEvent, WorkerTimelineFileChange, WorkerTimelineItemStatus, WorkerTimelineItemUpdate,
} from './worker-timeline.js';

export const CODEX_WORKER_ID = /^codex-worker-[a-f0-9-]{36}$/;
const AUTO_SANDBOX_TIMEOUT_MS = 2_000;
/**
 * Requests a client may make outside a conversation: catalogs, file search, usage limits, the skill
 * switch, and the conversation history (listing, reading, archiving stored threads). Anything that
 * runs a thread (start, resume, turns) or writes config goes through the methods of this class.
 */
export const CODEX_QUERY_METHODS = new Set([
  'model/list', 'skills/list', 'skills/config/write', 'plugin/installed', 'fuzzyFileSearch', 'account/rateLimits/read',
  // Read-only, called with refreshToken: false so it never refreshes or rewrites the stored login.
  'account/read', 'configRequirements/read', 'accountSession/list',
  'thread/list', 'thread/read', 'thread/archive', 'thread/unarchive', 'feedback/upload', 'config/read', 'mcpServerStatus/list',
]);
const OUTPUT_LIMIT = 512 * 1024;
const STDERR_LIMIT = 4 * 1024;
const CHILD_CLOSE_TIMEOUT_MS = 3_000;

type Obj = Record<string, unknown>;
type RpcId = string | number;

// Correlate protocol acknowledgements without storing raw IDs, paths, accounts
// or message content. A missing provider field stays unknown, never an echo.
const receiptTag = (value?: string | null) => value ? createHash('sha256').update(value).digest('hex').slice(0, 16) : null;

interface ActiveTurn {
  // A room's RPC acknowledgement is authoritative. A notification may be
  // queued before that acknowledgement, but may also be a previous turn.
  unconfirmed?: { messages: Obj[]; bytes: number };
  requestedModel?: string | null;
  requestedEffort?: string | null;
  turnKey: string;
  id: string | null;
  messages: Map<string, string>;
  phases?: Map<string, string>;
  completedMessages?: Set<string>;
  sealedText?: Map<string, string>;
  conflicts?: Set<string>;
  maintenance?: boolean;
  /** Announced `fileChange` target paths by `itemId`, used when `item/fileChange/requestApproval` omits `changes`. */
  fileChangePaths: Map<string, string[]>;
  /** Thread token total before this turn; null when unknown (first turn after a resume). */
  usageBaseline: Record<string, number> | null;
  diff: string | null;
  usage: Record<string, number> | null;
  idle: Promise<void>;
  finish: () => void;
  /** Aborted when the turn ends, so requests held for the person expire with it. */
  ended: AbortController;
}

class RpcRejection extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

function object(value: unknown): Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Obj : {};
}

function string(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function codexCommandText(value: unknown, purpose: 'timeline' | 'approval' = 'timeline'): string | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  if (Array.isArray(value) && value.length > 0 && value.every((part): part is string => typeof part === 'string')) {
    // Preserve argv boundaries in display text, including empty arguments and
    // literal quotes. Permission checks must continue to see the original input.
    const parts = purpose === 'approval' ? value : value.map((argument) => {
      const part = redactArgumentQuery(argument);
      return !part || /[\s'"\\;&|<>]/.test(part) ? "'" + part.replaceAll("'", "'\\''") + "'" : part;
    });
    const joined = parts.join(' ');
    return joined.trim() ? joined : undefined;
  }
  return undefined;
}

function codexFileChangePaths(value: unknown): string[] {
  const out: string[] = [];
  const push = (candidate: unknown) => {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  };
  if (Array.isArray(value)) {
    for (const raw of value) {
      const change = object(raw);
      const kind = object(change.kind);
      push(change.path ?? change.file_path ?? change.filePath);
      push(kind.move_path ?? kind.movePath ?? change.move_path ?? change.movePath);
    }
    return out;
  }
  if (value && typeof value === 'object') {
    for (const [key, raw] of Object.entries(value as Obj)) {
      push(key);
      const change = object(raw);
      const kind = object(change.kind);
      push(change.path ?? change.file_path ?? change.filePath);
      push(kind.move_path ?? kind.movePath ?? change.move_path ?? change.movePath);
    }
  }
  return out;
}

function numericFields(value: unknown): Record<string, number> {
  return Object.fromEntries(Object.entries(object(value))
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
}

const GOAL_STATUSES = new Set<AgentGoalStatus>(['active', 'paused', 'blocked', 'usageLimited', 'budgetLimited', 'complete']);

function parseCodexGoal(raw: unknown): AgentSessionGoal | null {
  const entry = object(raw);
  const objective = string(entry.objective)?.trim();
  const status = string(entry.status) as AgentGoalStatus | undefined;
  if (!objective || !status || !GOAL_STATUSES.has(status)) return null;
  const rawUpdated = typeof entry.updatedAt === 'number' && Number.isFinite(entry.updatedAt) ? entry.updatedAt : Date.now();
  return {
    objective,
    status,
    tokensUsed: typeof entry.tokensUsed === 'number' && Number.isFinite(entry.tokensUsed) ? entry.tokensUsed : 0,
    timeUsedSeconds: typeof entry.timeUsedSeconds === 'number' && Number.isFinite(entry.timeUsedSeconds) ? entry.timeUsedSeconds : 0,
    updatedAt: rawUpdated < 1e12 ? rawUpdated * 1000 : rawUpdated,
  };
}

function codexStatus(value: unknown): WorkerTimelineItemStatus {
  if (value === 'completed') return 'completed';
  if (value === 'failed') return 'failed';
  if (value === 'declined') return 'declined';
  return 'running';
}

function textParts(value: unknown): string {
  if (!Array.isArray(value)) return '';
  return value.map(object).map((part) => string(part.text) ?? '').filter(Boolean).join('\n');
}

function summarize(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return '';
  }
}

function codexFileChanges(value: unknown): WorkerTimelineFileChange[] {
  if (!Array.isArray(value)) return [];
  return value.map(object).map((change) => {
    const kind = object(change.kind);
    const type = string(kind.type) ?? string(change.kind);
    return {
      path: string(change.path) ?? '',
      change: type === 'add' || type === 'delete' ? type : 'update',
      movePath: string(kind.move_path) ?? string(kind.movePath) ?? null,
      diff: string(change.diff) ?? '',
      added: 0, removed: 0, truncated: false,
    };
  });
}

/** Translates a Codex ThreadItem into a protocol-agnostic timeline item update. */
export function codexItemUpdate(raw: unknown, completedAt?: number): WorkerTimelineItemUpdate | null {
  const item = object(raw);
  const id = string(item.id);
  if (!id) return null;
  const done = completedAt !== undefined ? { completedAt } : {};
  switch (item.type) {
    case 'agentMessage':
      return { id, kind: 'message', role: 'assistant', ...(typeof item.text === 'string' && (item.text || completedAt !== undefined) ? { text: item.text } : {}),
        ...(completedAt !== undefined ? { status: 'completed' as const } : {}), ...done };
    case 'reasoning': {
      const summary = Array.isArray(item.summary) ? item.summary.filter((s): s is string => typeof s === 'string').join('\n\n') : '';
      const content = Array.isArray(item.content) ? item.content.filter((s): s is string => typeof s === 'string').join('\n\n') : '';
      return { id, kind: 'reasoning', ...(summary ? { summary } : {}), ...(content ? { text: content } : {}),
        ...(completedAt !== undefined ? { status: 'completed' as const } : {}), ...done };
    }
    case 'plan':
      return { id, kind: 'plan', ...(typeof item.text === 'string' && item.text ? { text: item.text } : {}),
        ...(completedAt !== undefined ? { status: 'completed' as const } : {}), ...done };
    case 'commandExecution':
      return {
        id, kind: 'command', command: codexCommandText(item.command) ?? string(item.command) ?? '', cwd: string(item.cwd) ?? null,
        commandSource: Array.isArray(item.command) ? 'argv' : 'shell',
        status: codexStatus(item.status),
        ...(typeof item.aggregatedOutput === 'string' && item.aggregatedOutput ? { output: item.aggregatedOutput } : {}),
        ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
        ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
        ...done,
      };
    case 'fileChange':
      return { id, kind: 'file_change', status: codexStatus(item.status), files: codexFileChanges(item.changes), ...done };
    case 'mcpToolCall': {
      const result = object(item.result);
      return {
        id, kind: 'tool_call', toolType: 'mcp', server: string(item.server) ?? null, tool: string(item.tool) ?? 'tool',
        args: summarize(item.arguments), status: codexStatus(item.status),
        ...(item.result ? { output: textParts(result.content) || summarize(result.structuredContent) } : {}),
        error: string(object(item.error).message) ?? null,
        ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
        ...done,
      };
    }
    case 'dynamicToolCall':
      return {
        id, kind: 'tool_call', toolType: 'tool', server: string(item.namespace) ?? null, tool: string(item.tool) ?? 'tool',
        args: summarize(item.arguments), status: codexStatus(item.status),
        ...(Array.isArray(item.contentItems) ? { output: textParts(item.contentItems) } : {}),
        ...(item.success === false ? { error: 'Tool reported failure' } : {}),
        ...(typeof item.durationMs === 'number' ? { durationMs: item.durationMs } : {}),
        ...done,
      };
    case 'webSearch':
      return {
        id, kind: 'tool_call', toolType: 'search', server: null, tool: 'web_search', args: string(item.query) ?? '',
        status: completedAt !== undefined ? 'completed' : 'running', ...done,
      };
    case 'contextCompaction':
      return completedAt !== undefined
        ? { id, kind: 'notice', level: 'info', text: '上下文已压缩', ...done }
        : { id, kind: 'notice', level: 'info', text: '正在压缩上下文…' };
    case 'userMessage':
      return null;
    default: {
      const type = string(item.type);
      if (!type) return null;
      return {
        id, kind: 'tool_call', toolType: 'tool', server: null, tool: type, args: '',
        status: completedAt !== undefined ? codexStatus(item.status ?? 'completed') : 'running', ...done,
      };
    }
  }
}

/** Maps one Codex app-server notification (already scoped to the active turn) to timeline events. */
export function codexTimelineEvents(method: string, params: Obj): WorkerTimelineEvent[] {
  const itemId = string(params.itemId) ?? '';
  const delta = string(params.delta) ?? '';
  switch (method) {
    case 'item/started': {
      const update = codexItemUpdate(params.item);
      return update ? [{ type: 'item', item: update }] : [];
    }
    case 'item/completed': {
      const at = typeof params.completedAtMs === 'number' ? params.completedAtMs : Date.now();
      const update = codexItemUpdate(params.item, at);
      return update ? [{ type: 'item', item: update }] : [];
    }
    case 'item/agentMessage/delta':
      return itemId ? [{ type: 'delta', id: itemId, kind: 'message', field: 'text', delta }] : [];
    case 'item/reasoning/textDelta':
      return itemId ? [{ type: 'delta', id: itemId, kind: 'reasoning', field: 'text', delta }] : [];
    case 'item/reasoning/summaryTextDelta':
      return itemId ? [{ type: 'delta', id: itemId, kind: 'reasoning', field: 'summary', delta }] : [];
    case 'item/reasoning/summaryPartAdded':
      return itemId && typeof params.summaryIndex === 'number' && params.summaryIndex > 0
        ? [{ type: 'delta', id: itemId, kind: 'reasoning', field: 'summary', delta: '\n\n' }] : [];
    case 'item/commandExecution/outputDelta':
      return itemId ? [{ type: 'delta', id: itemId, kind: 'command', field: 'output', delta }] : [];
    case 'item/plan/delta':
      return itemId ? [{ type: 'delta', id: itemId, kind: 'plan', field: 'text', delta }] : [];
    case 'item/mcpToolCall/progress':
      return itemId ? [{ type: 'item', item: { id: itemId, kind: 'tool_call', progress: string(params.message) ?? null } }] : [];
    case 'item/fileChange/patchUpdated':
      return itemId ? [{ type: 'item', item: { id: itemId, kind: 'file_change', files: codexFileChanges(params.changes) } }] : [];
    case 'turn/plan/updated': {
      const turnId = string(params.turnId) ?? 'turn';
      const steps = (Array.isArray(params.plan) ? params.plan : []).map(object).map((entry) => ({
        step: string(entry.step) ?? '',
        status: entry.status === 'completed' ? 'completed' as const
          : entry.status === 'inProgress' ? 'in_progress' as const : 'pending' as const,
      }));
      const done = steps.length > 0 && steps.every((step) => step.status === 'completed');
      return [{
        type: 'item',
        item: { id: `plan:${turnId}`, kind: 'plan', explanation: string(params.explanation) ?? null, steps,
          status: done ? 'completed' : 'running' },
      }];
    }
    case 'error': {
      const message = string(object(params.error).message) ?? 'Codex reported an error';
      return [{ type: 'notice', level: params.willRetry ? 'warning' : 'error', text: message }];
    }
    default:
      return [];
  }
}
/**
 * `turn/start` input for a message. Images go as image items; every saved file, images included,
 * is also named with its path in the text so the agent can open it with its own tools.
 */
export function codexTurnInput(prompt: string, attachments: readonly AgentTurnAttachment[]): Obj[] {
  const saved = attachments.filter((item) => item.type !== 'skill');
  const notes = saved.map((item) => {
    const kind = item.type === 'localImage' ? 'image' : 'file';
    const name = (item.name || item.path.split(/[\\/]/).pop() || kind).replace(/"/g, "'");
    return `[Attached ${kind} "${name}" is saved at: ${item.path}]`;
  });
  const text = [prompt, ...notes].filter(Boolean).join('\n\n');
  return [
    ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
    ...attachments.flatMap((item) => item.type === 'skill'
      ? [{ type: 'skill', name: item.name, path: item.path }]
      : item.type === 'localImage' ? [{ type: 'localImage', path: item.path }] : []),
  ];
}

export function codexMcpConfigArgs(
  node: string, mcp: { serverPath: string; env: Record<string, string>; approvedTools: readonly string[]; optional?: boolean },
): string[] {
  validateApprovedTools(mcp.approvedTools);
  const mcpEnv = Object.entries(mcp.env).map(([key, value]) => `${key} = ${JSON.stringify(value)}`).join(', ');
  return [
    '-c', `mcp_servers.aha.command=${JSON.stringify(node)}`,
    '-c', `mcp_servers.aha.args=${JSON.stringify([mcp.serverPath])}`,
    '-c', `mcp_servers.aha.env={ ${mcpEnv} }`,
    '-c', 'mcp_servers.aha.enabled=true',
    // An optional server (project memory in a plain conversation) must never fail the conversation
    // or change how Codex itself works.
    ...(mcp.optional ? [] : codexCoordinationArgs),
    ...mcp.approvedTools
      .flatMap((tool) => ['-c', `mcp_servers.aha.tools.${tool}.approval_mode="approve"`]),
  ];
}

const codexCoordinationArgs = [
  '-c', 'mcp_servers.aha.required=true',
  // Disable Codex's built-in multi-agent and collaboration-mode instructions whenever Aha MCP is
  // attached: Codex 0.172+ ignores deprecated features.multi_agent alone and still appends
  // <multi_agent_role>/<multi_agent_mode> developer messages after developerInstructions unless
  // agents.enabled and include_collaboration_mode_instructions are also disabled.
  '-c', 'agents.enabled=false',
  '-c', 'include_collaboration_mode_instructions=false',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2=false',
];

export function codexAppServerArgs(
  node: string | null, mcp?: { serverPath: string; env: Record<string, string>; approvedTools: readonly string[]; optional?: boolean },
): string[] {
  return ['app-server', '--stdio', ...(mcp ? codexMcpConfigArgs(node!, mcp) : [])];
}

// Codex opens installation_id read/write before initialize. Give only that process a
// disposable state root. The CLI follows read-only links to the original file authority;
// the host never opens, enumerates or copies account contents.
function catalogHome(directory: string, env: NodeJS.ProcessEnv) {
  const source = env.CODEX_HOME || join(env.HOME || homedir(), '.codex');
  if (!isAbsolute(source)) throw Error('无法核实 Codex 授权目录。');
  const home = realpathSync.native(source);
  const root = join(directory, 'codex');
  mkdirSync(root, { mode: 0o700 });
  const files = ['auth.json', 'config.toml', 'requirements.toml', 'managed_config.toml'].map(name => {
    const original = join(home, name);
    const alias = join(root, name);
    const present = lstatSync(original, { throwIfNoEntry: false });
    if (present && !present.isFile()) throw Error('无法安全复用 Codex 的文件来源。');
    if (present) symlinkSync(original, alias);
    return { original, alias, present: !!present };
  });
  env.CODEX_HOME = root;
  return { home, resolve(reported?: string) {
    if (!reported || normalize(reported) !== root || realpathSync.native(root) !== root)
      throw Error('Codex 查询进程返回的授权目录不匹配。');
    for (const { original, alias, present } of files) {
      const current = lstatSync(original, { throwIfNoEntry: false });
      if (present ? (!current?.isFile() || readlinkSync(alias) !== original) :
          (current || lstatSync(alias, { throwIfNoEntry: false }))) throw Error('Codex 查询期间授权来源已变更。');
    }
    return home;
  } };
}

export function launchCodexPilot(options: {
  cwd: string;
  diagnostics?: boolean;
  accountProbe?: boolean;
  roomDirectory?: boolean;
  /** Extra process environment for the worker (the Git guard); direct sessions pass nothing. */
  env?: Record<string, string>;
  /**
   * Aha MCP wiring for a Workstream/Swarm sub-agent or coordinating session; a plain session runs
   * without it. Callers on the Workstream and Swarm planes pass explicit `requiredTool` and
   * `approvedTools` for each mounted server.
   * `secrets` adds explicit secret strings to redact alongside standard `AHA_*` tokens in `env`.
   */
  mcp?: AhaMcpToolConfig & {
    serverPath: string;
    env: Record<string, string>;
    /** Non-fatal MCP tool to warm up before Turn 1 when `requiredTool` is null (e.g. optional project memory). */
    warmTool?: string | null;
    secrets?: readonly string[];
    /** Not required at startup and no change to Codex's own multi-agent defaults. */
    optional?: boolean;
  };
  events: AgentSessionEvents;
}): CodexAppServerPilot {
  if (options.mcp) validateAhaMcpTools(options.mcp);
  const codex = localTools.get('codex', { fresh: true });
  if (codex.problem === 'not-found') throw new Error('未找到本机 Codex，请先安装 CLI 或检查启动路径');
  if (codex.problem === 'node-missing') throw new Error('当前 Codex 启动方式需要 Node，请检查依赖安装');
  if (!codex.launch) throw new Error(codex.problemText ?? '无法启动 Codex');
  const node = options.mcp ? requireMcpNode() : null;

  const args = codexAppServerArgs(node, options.mcp);
  const probe = options.roomDirectory || options.accountProbe || options.diagnostics;
  if (options.roomDirectory || options.accountProbe) args.push('-c', 'features.plugins=false', '-c', 'features.remote_plugin=false',
    '-c', 'check_for_update_on_startup=false', '-c', 'features.hooks=false');
  const env: NodeJS.ProcessEnv = options.roomDirectory
    ? catalogEnvironment(options.cwd, localTools.augmentedPath(), options.env ?? {})
    : probe ? cleanToolEnv(process.env, localTools.augmentedPath(), options.env)
      : { ...process.env, PATH: localTools.augmentedPath() };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase().startsWith('AHA_')) delete env[key];
  }
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ASAR;
  if (!probe) Object.assign(env, options.env);
  const launch = { file: codex.launch.file, args: [...codex.launch.args, ...args] };
  if (options.roomDirectory) {
    env.CODEX_SQLITE_HOME = options.cwd;
    launch.args.push('-c', 'log_dir=' + JSON.stringify(options.cwd));
  }
  const binding = options.roomDirectory && process.platform === 'darwin' ? catalogHome(options.cwd, env) : undefined;
  const { file: executable, args: argv } = options.roomDirectory
    ? protectCatalogHome(launch.file, launch.args, options.cwd, env, binding?.home) : launch;
  const child = process.platform === 'win32'
    ? spawnWindowsCodexJob(executable, argv, options.cwd, env)
    : markProcessGroupLeader(spawn(executable, argv, { cwd: options.cwd, env, windowsHide: true, stdio: 'pipe', detached: SPAWN_AGENT_PROCESS_GROUP }));
  return new CodexAppServerPilot(
    child,
    options.events,
    30_000,
    ahaMcpSecrets(options.mcp?.env, options.mcp?.secrets),
    options.mcp?.requiredTool ?? null,
    options.diagnostics === true,
    options.mcp?.warmTool ?? null,
    options.roomDirectory === true, binding?.resolve,
  );
}

export class CodexAppServerPilot implements AgentSessionDriver {
  readonly provider = 'codex' as const;
  readonly capabilities = {
    resume: true, steer: true,
    policies: ['read-only', 'workspace-write', 'full-auto'] as readonly AgentSessionPolicy[],
    permissionModes: DRIVER_PERMISSION_SUPPORT.codex.permissionModes,
  };
  private readonly pending = new Map<number, (error: Error | null, value?: unknown) => void>();
  private readonly disconnect = new AbortController();

  get pid(): number | null {
    return this.child.pid ?? null;
  }
  private seq = 0;
  private tokenTotal: Record<string, number> | null = {};
  /** What was asked for (open, the last turn, or a pick); `effective` is its clamp. */
  private requestedPermission: AgentPermissionState = { permissionMode: 'ask', readOnly: true };
  private scope: PermissionExecutionScope = 'sandboxed-worker';
  /** The policy the thread is running: set by thread/start|resume and every accepted turn/start. */
  private appliedPermission: AgentPermissionState | null = null;
  private appliedPolicy: CodexPermissionPolicy | null = null;
  private pickedWhileStarting: AgentPermissionState | null = null;
  private opening = false;
  private threadCwd: string | null = null;
  /** The person's own workspace sandbox (direct scope only), read once per process. */
  private autoSandbox: Promise<CodexWorkspaceSandbox | undefined> | null = null;
  private projectedAutoSandbox: CodexWorkspaceSandbox | undefined;
  private network = false;
  private roomDemo = false;
  private initializedHome?: string;
  private roomAccountCheck?: import('./agent-session-driver.js').RoomAccountCheck;
  private roomPolicy?:'workspace-write'|'read-only';
  private effectivePolicy(state:AgentPermissionState):CodexPermissionPolicy|null {
    const wanted=codexPermissionPolicy(state,this.scope);
    if(!this.roomPolicy)return wanted;
    if (!wanted || state.readOnly !== (this.roomPolicy === 'read-only'))
      throw Error('讨论室权限已变化，请重新开始回合');
    return state.readOnly ? { sandbox: 'read-only', approvalPolicy: 'never' } : wanted;
  }
  private threadId: string | null = null;
  private active: ActiveTurn | null = null;
  private readonly outputBuffer: RedactedOutputBuffer;
  private stderrTail = '';
  private readonly stderrRedactor: StreamingSecretRedactor;
  private outputTurnKey: string | null = null;
  private disconnected = false;
  private roomTurnKeys: string[] = [];
  private readonly observedTurns = new Set<string>();

  private roomTurnKey(id: string) {
    return createHash('sha256').update(JSON.stringify([this.threadId, id])).digest('hex');
  }

  private rememberTurn(id: string) {
    const key = this.roomTurnKey(id);
    if (this.observedTurns.has(key) || this.roomTurnKeys.length >= 4096) return;
    this.observedTurns.add(key);
    this.roomTurnKeys.push(key);
  }
  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  private initialized: Promise<void> | null = null;
  private readonly childClosed: Promise<void>;
  private readonly untrackOutput: () => void;
  private exited = false;
  /** Resolves only when the OS reports the app-server gone; transport loss alone never resolves it. */
  readonly exitConfirmed: Promise<void>;
  effectiveModel: string | null = null;
  effectiveEffort: string | null = null;
  /** Thread start and resume take no effort, so the last one asked for goes with every turn that names none. */
  private wantedEffort: string | null = null;
  private _optionalMcpReady: boolean | undefined = undefined;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly events: AgentSessionEvents,
    private readonly requestTimeoutMs = 30_000,
    private readonly secrets: readonly string[] = [],
    /** Aha MCP tool the thread must expose before it is usable; null for sessions without Aha MCP. */
    private readonly requiredMcpTool: string | null = null,
    private readonly diagnostics = false,
    /** Non-fatal Aha MCP tool warmed up in `open()` so Codex never caches an empty catalog before Turn 1. */
    private readonly warmMcpTool: string | null = null,
    private readonly roomDirectory = false,
    private readonly resolveCatalogHome?: (reported?: string) => string,
  ) {
    this.outputBuffer = new RedactedOutputBuffer(secrets, OUTPUT_LIMIT);
    this.exitConfirmed = new Promise((resolve) => {
      const done = () => {
        this.exited = true;
        resolve();
      };
      if (child.exitCode !== null || child.signalCode !== null) done();
      child.once('exit', done);
      child.once('close', done);
      child.once('error', () => { if (!child.pid) done(); });
    });
    this.childClosed = new Promise((resolve) => {
      child.once('close', (code, signal) => {
        resolve();
        this.transportLost(`Codex app-server exited (${code ?? signal ?? 'unknown'})`, code);
      });
      child.once('error', (error) => {
        resolve();
        this.transportLost(`Codex app-server process error: ${error.message}`);
      });
    });
    child.stdin.on('error', () => this.transportLost('Codex app-server stdin disconnected'));
    child.stdout.on('error', () => this.transportLost('Codex app-server stdout disconnected'));
    // Redact while streaming so the bounded tail never keeps a fragment of a cut-off secret.
    this.stderrRedactor = new StreamingSecretRedactor(secrets);
    const stderrDecoder = new StringDecoder('utf8');
    child.stderr.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk);
      this.stderrTail = (this.stderrTail + this.stderrRedactor.push(text)).slice(-STDERR_LIMIT);
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.untrackOutput = trackAgentOutput(child.stdout);
    lines.on('line', (line) => {
      try {
        this.receive(object(JSON.parse(line)));
      } catch {
        this.transportLost('Invalid Codex app-server protocol message');
      }
    });
    lines.once('close', () => {
      if (this.stopping || this.disconnected) return;
      // Prefer the child close event, which arrives after stderr has drained.
      const timer = setTimeout(() => {
        if (!this.stopping && child.exitCode === null && child.signalCode === null) {
          this.transportLost('Codex app-server stdout closed');
        }
      }, 50);
      void this.childClosed.then(() => clearTimeout(timer));
    });
  }

  get alive(): boolean { return !this.disconnected && !this.stopping; }
  /** True once the OS process is confirmed gone (never on a lost transport or a timed-out close). */
  get processExited(): boolean { return this.exited; }
  get sessionId(): string | null { return this.threadId; }
  get busy(): boolean { return this.active !== null; }
  get closing(): boolean { return this.stopping; }
  get latestTurnKey(): string | null { return this.outputTurnKey; }
  get optionalMcpReady(): boolean | undefined { return this._optionalMcpReady; }

  async open({ cwd, model, effort, policy, resumeSessionId, roomPolicy, roomDemo, roomAccountCheck, roomTurnKeys, network = false, developerInstructions, permission, executionScope }: {
    cwd: string; model: string | null; effort?: string | null; policy: AgentSessionPolicy; resumeSessionId?: string; network?: boolean;
    roomDemo?: boolean;
    roomAccountCheck?: import('./agent-session-driver.js').RoomAccountCheck;
    roomTurnKeys?: string[];
    roomPolicy?:'workspace-write'|'read-only';
    developerInstructions?: string;
  } & DriverPermissionInput): Promise<string> {
    this.scope = executionScope ?? 'sandboxed-worker';
    this.wantedEffort = effort ?? null;
    this.requestedPermission = permissionStateFrom({ permission, policy });
    const effective = this.clamp(this.requestedPermission).state;
    if (roomDemo && (roomPolicy !== 'read-only' || network)) throw Error('演示房仅允许离线只读讨论');
    this.roomDemo=!!roomDemo;
    this.roomPolicy=roomPolicy;
    this.roomAccountCheck = roomAccountCheck;
    if(roomPolicy && ((policy==='full-auto'?'workspace-write':policy)!==roomPolicy||network!==(roomPolicy==='workspace-write')))throw Error('讨论室授权不匹配');
    const wanted = this.effectivePolicy(effective);
    const label = permission ? `${effective.permissionMode}${effective.readOnly ? '+read-only' : ''}` : policy;
    this.opening = true;
    try {
      await this.initialize();
      this.threadCwd = cwd;
      if (this.scope === 'direct') void this.readAutoSandbox(cwd);
      const settings = {
        cwd, ...(model ? { model } : {}),
        ...(roomPolicy?{config:{web_search:network?'live':'disabled',...(roomDemo ? {
          features:{shell_tool:false,unified_exec:false,exec_policy:true,js_repl:false,apply_patch_freeform:false,multi_agent:false},
          mcp_servers:{}, shell_environment_policy:{inherit:'none'},
        } : {})}}:{}),
        ...(wanted ? {
          sandbox: wanted.sandbox, approvalPolicy: wanted.approvalPolicy,
          ...(wanted.approvalsReviewer ? { approvalsReviewer: wanted.approvalsReviewer } : {}),
        } : {}),
        ...(roomDemo ? {developerInstructions:'内置演示房。只根据消息和选区回答，禁止运行任何命令、工具、构建或联网。'} : developerInstructions ? { developerInstructions } : {}),
      };
      await this.verifyRoomAccount();
      const result = object(resumeSessionId
        ? await this.request('thread/resume', { threadId: resumeSessionId, ...settings, excludeTurns: true })
        : await this.request('thread/start', settings));
      const id = string(object(result.thread).id);
      if (!id) throw new Error('Codex did not return a thread ID');
      if (resumeSessionId && id !== resumeSessionId) throw new Error('Codex resumed a different thread');
      if (wanted && (object(result.sandbox).type !== CODEX_SANDBOX_TYPE[wanted.sandbox] || result.approvalPolicy !== wanted.approvalPolicy)) {
        throw new Error(`Codex did not confirm the requested ${label} sandbox and approvals`);
      }
      this.appliedPermission = effective;
      this.appliedPolicy = wanted;
      this.network = network;
      const reported = string(result.model);
      if (roomPolicy && !roomDemo) {
        runtimeLog.info('room-codex', 'thread', {
          thread: receiptTag(id), requested: receiptTag(model), reported: receiptTag(reported), resume: !!resumeSessionId,
        });
        if (roomAccountCheck && result.modelProvider !== undefined && result.modelProvider !== 'openai')
          throw Error('Codex 会话的服务来源与核准的来源不一致，未发送。');
        if (model && reported && reported !== model) throw Error('Codex 确认的模型与选择不一致，未发送。');
      }
      this.effectiveModel = reported ?? model;
      this.effectiveEffort = string(result.reasoningEffort) ?? null;
      // The resumed thread's running token total is unknown until Codex reports it.
      if (resumeSessionId) this.tokenTotal = null;
      this.threadId = id;
      if (roomPolicy) {
        this.roomTurnKeys = roomTurnKeys ?? [];
        this.observedTurns.clear();
        for (const key of this.roomTurnKeys) this.observedTurns.add(key);
        const history = object(result.thread).turns;
        if (Array.isArray(history)) for (const entry of history) {
          const previous = string(object(entry).id);
          if (previous?.trim()) this.rememberTurn(previous);
        }
        if (resumeSessionId && !this.observedTurns.size) throw Error('缺少旧会话的回合记录，无法核对回复。');
      }
      if (this.requiredMcpTool) {
        // Codex may cache an empty MCP catalog prepared before the first turn.
        const found = await this.checkAhaMcpTool(id, this.requiredMcpTool);
        if (!found) throw new Error(`Aha MCP did not expose ${this.requiredMcpTool} to the Codex thread`);
      } else if (this.warmMcpTool) {
        this._optionalMcpReady = await this.warmOptionalAhaMcp(id, this.warmMcpTool);
      }
      return id;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(this.withStderr(reason));
    } finally {
      this.opening = false;
      const picked = this.pickedWhileStarting;
      this.pickedWhileStarting = null;
      // A pick made during open is honored for the next turn (Codex applies picks at turn start).
      if (picked) this.requestedPermission = picked;
      this.emitPermissionState();
    }
  }

  private async checkAhaMcpTool(threadId: string, toolName: string, timeoutMs?: number): Promise<boolean> {
    const inventory = object(await this.request('mcpServerStatus/list', {
      threadId, serverName: 'aha', detail: 'toolsAndAuthOnly',
    }, timeoutMs));
    const servers: unknown[] = Array.isArray(inventory.data) ? inventory.data : [];
    const aha = servers.map(object).find((server) => server.name === 'aha');
    const tools = Object.values(object(aha?.tools)).map(object);
    return tools.some((tool) => tool.name === toolName || tool.name === `mcp__aha__${toolName}`);
  }

  /** Non-fatal bounded warmup so optional Aha MCP (project memory) is listed before Turn 1. */
  private async warmOptionalAhaMcp(threadId: string, toolName: string, budgetMs = 4_000): Promise<boolean> {
    const deadline = Date.now() + budgetMs;
    while (this.alive) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        if (await this.checkAhaMcpTool(threadId, toolName, Math.min(remaining, 3_000))) return true;
      } catch (error) {
        // A slow first listing is retried inside the budget; only a lost app-server ends the warm-up.
        if (this.disconnected) {
          console.warn('[codex] optional Aha MCP warmup skipped:', error instanceof Error ? error.message : String(error));
          return false;
        }
      }
      const left = deadline - Date.now();
      if (left <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, left)));
    }
    return false;
  }

  private clamp(state: AgentPermissionState) {
    return clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.codex, state, this.scope);
  }

  /** The person's own `sandbox_workspace_write`, or undefined when Codex must compile it itself. */
  private readAutoSandbox(cwd: string): Promise<CodexWorkspaceSandbox | undefined> {
    this.autoSandbox ??= (async () => {
      if (process.platform === 'win32') return undefined;
      try {
        const [config, requirements] = await Promise.all([
          this.request('config/read', { cwd }, AUTO_SANDBOX_TIMEOUT_MS),
          this.request('configRequirements/read', {}, AUTO_SANDBOX_TIMEOUT_MS),
        ]);
        this.projectedAutoSandbox = projectCodexAutoSandbox({ config, requirements, platform: process.platform });
        return this.projectedAutoSandbox;
      } catch {
        // Older Codex builds lack configRequirements/read: Codex compiles its native auto sandbox.
        return undefined;
      }
    })();
    return this.autoSandbox;
  }

  /** Applied on the next turn: Codex takes the sandbox and approvals with each `turn/start`. */
  async applyPermissionMode(state: AgentPermissionState): Promise<PermissionApplyResult> {
    if (this.opening) {
      this.permissionPickedWhileStarting(state);
      return { status: 'pending-next-turn', state: this.permissionSnapshot() };
    }
    this.requestedPermission = { ...state };
    const status = this.requiresRelaunchForPermission(state)
      ? 'needs-relaunch'
      : this.appliedPermission && samePermissionState(this.appliedPermission, this.clamp(state).state) ? 'applied' : 'pending-next-turn';
    return { status, state: this.emitPermissionState() };
  }

  permissionPickedWhileStarting(state: AgentPermissionState): void {
    this.pickedWhileStarting = { ...state };
  }

  runningPermissionMode(): EffectivePermissionState {
    return this.permissionSnapshot();
  }

  /**
   * A thread started with explicit policies cannot return to Codex's own config in place. Direct
   * `auto` without a projectable sandbox omits the turn override, so the turn would inherit the
   * thread's current sandbox: unless that is already `workspace-write`, the thread is reopened so
   * Codex compiles its native auto sandbox instead of carrying a wider (or the person's own) one.
   */
  requiresRelaunchForPermission(state: AgentPermissionState): boolean {
    const wanted = codexPermissionPolicy(this.clamp(state).state, this.scope);
    if (!wanted) return this.appliedPolicy !== null;
    if (!this.omitsAutoSandbox(wanted)) return false;
    if (this.projectedAutoSandbox) return false;
    return this.appliedPolicy?.sandbox !== 'workspace-write';
  }

  /** Only writable direct auto may leave sandbox compilation to Codex; read-only and full stay explicit. */
  private omitsAutoSandbox(policy: CodexPermissionPolicy | null | undefined): boolean {
    return Boolean(this.threadId) && this.scope === 'direct' && policy?.approvalsReviewer === 'auto_review' && policy.sandbox === 'workspace-write';
  }

  async settlePermissionTransition(): Promise<boolean> {
    return this.waitForIdle(this.requestTimeoutMs);
  }

  /** Codex's own approval of a denied action; false when this Codex build or thread cannot take it. */
  async approveAutoReviewDenial(event: Record<string, unknown>): Promise<boolean> {
    if (!this.alive || !this.threadId) return false;
    try {
      await this.request('thread/approveGuardianDeniedAction', { threadId: this.threadId, event });
      return true;
    } catch (error) {
      if (!isMethodNotFoundError(error)) console.warn('[codex] approveGuardianDeniedAction failed:', this.redact(String(error)));
      return false;
    }
  }

  private permissionSnapshot(): EffectivePermissionState {
    const clamped = this.clamp(this.requestedPermission);
    const applied = this.appliedPermission;
    const pending = applied === null || !samePermissionState(applied, clamped.state);
    return effectivePermissionState({
      requested: this.requestedPermission,
      effective: pending
        ? applied ?? { permissionMode: 'ask', readOnly: clamped.state.readOnly }
        : clamped.state,
      reported: this.appliedPolicy ? `${this.appliedPolicy.sandbox}/${this.appliedPolicy.approvalPolicy}` : (applied ? 'own' : null),
      pendingNextTurn: pending,
      fallbackReason: clamped.fallbackReason,
      activeMode: applied?.permissionMode ?? null,
    });
  }

  private emitPermissionState(): EffectivePermissionState {
    const state = this.permissionSnapshot();
    this.events.onPermissionStateChanged?.(state);
    return state;
  }

  private async turnSandboxPolicy(policy: CodexPermissionPolicy, networkAccess: boolean): Promise<Obj | undefined> {
    if (policy.sandbox === 'read-only') return { type: 'readOnly', networkAccess };
    if (policy.sandbox === 'danger-full-access') return { type: 'dangerFullAccess' };
    if (this.scope === 'direct' && policy.approvalsReviewer === 'auto_review' && this.threadCwd) {
      const own = await this.readAutoSandbox(this.threadCwd);
      // Windows, managed requirements and older RPCs are not safely projectable. Omitting the
      // override hands sandbox compilation back to Codex instead of inventing an empty workspace.
      return own ? { ...own, networkAccess: networkAccess || own.networkAccess } : undefined;
    }
    // Workers stay pinned to their own bare workspace; direct ask keeps its explicit sandbox too.
    return { type: 'workspaceWrite', writableRoots: [], networkAccess, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
  }

  // Never open a second server for identity. The same process that will
  // receive the thread or prompt must attest to its selected account.
  async roomHome() {
    await this.initialize();
    // Return no verified home on mismatch. The room must process this as an
    // authority change and withdraw the old identity, just like a mismatched server.
    if (!this.resolveCatalogHome) return this.initializedHome;
    try { return this.resolveCatalogHome(this.initializedHome); } catch { return undefined; }
  }

  private async verifyRoomAccount() {
    if (this.roomAccountCheck) await this.roomAccountCheck((method,params) => this.query(method,params), this.initializedHome);
  }

  /** One handshake per process, shared by `open` and `query`; a failed one may be retried. */
  private initialize(): Promise<void> {
    this.initialized ??= this.request('initialize', {
      clientInfo: appClientInfo(),
      ...((this.diagnostics || this.roomAccountCheck || this.roomDirectory) ? { capabilities: { experimentalApi: true } } : {}),
    }).then(
      result => {
        this.initializedHome = string(object(result).codexHome);
        this.write({ method: 'initialized' });
      },
      (error: unknown) => {
        this.initialized = null;
        throw error;
      },
    );
    return this.initialized;
  }

  /** A catalog or search request from `CODEX_QUERY_METHODS`; it needs no open conversation. */
  async query(method: string, params: Obj): Promise<unknown> {
    if (!CODEX_QUERY_METHODS.has(method)) throw new Error(`Codex request ${method} is not allowed here`);
    try {
      await this.initialize();
      return await this.request(method, params);
    } catch (error) {
      throw new Error(this.withStderr(error instanceof Error ? error.message : String(error)));
    }
  }

  /** Refresh the existing thread in place; never spawn or resume another writer. */
  async reloadTools(): Promise<void> {
    if (this.busy || this.stopping) throw new Error('请等本轮结束后再重载工具');
    await this.initialize();
    await this.request('config/mcpServer/reload', {});
  }

  /** Only a dedicated diagnostic connection may create this nonpersistent, model-free thread. */
  async probeComputerUse(cwd: string): Promise<unknown> {
    if (!this.diagnostics || this.threadId || this.active) throw new Error('不能在用户会话上运行诊断线程');
    await this.initialize();
    const result = object(await this.request('thread/start', { cwd, ephemeral: true }));
    const id = string(object(result.thread).id);
    if (!id) throw new Error('当前 Codex 不支持临时诊断线程');
    return this.request('mcpServer/tool/call', { threadId: id, server: 'computer-use', tool: 'list_apps', arguments: {} });
  }

  async waitForIdle(timeoutMs: number): Promise<boolean> {
    const active = this.active;
    if (!active) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      void active.idle.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  async startTurn({ turnKey, prompt, effort, model, policy, network, attachments = [], permission, executionScope, dispatchAllowed }: {
    turnKey: string; prompt: string; effort?: string | null; model?: string | null; policy?: AgentSessionPolicy;
    network?: boolean; attachments?: readonly AgentTurnAttachment[];
  } & DriverPermissionInput): Promise<TurnDelivery> {
    if (!this.alive || !this.threadId || this.active) {
      return { status: 'not_accepted', reason: 'Codex thread is closed or busy' };
    }
    // A turn may narrow the scope to a sandboxed worker, never widen it.
    if (executionScope === 'sandboxed-worker') this.scope = 'sandboxed-worker';
    const requested = permission || policy ? permissionStateFrom({ permission, policy }) : this.requestedPermission;
    if (this.threadCwd && this.omitsAutoSandbox(codexPermissionPolicy(this.clamp(requested).state, this.scope))) {
      await this.readAutoSandbox(this.threadCwd);
    }
    if (this.requiresRelaunchForPermission(requested)) {
      return { status: 'not_accepted', reason: '切换到这个权限档位需要重新连接会话' };
    }
    const effectivePermission = this.clamp(requested).state;
    // `own` on a thread that already runs Codex's own config sends no policy at all.
    const wanted = this.effectivePolicy(effectivePermission);
    if(this.roomPolicy && (network??this.network)!==(this.roomPolicy==='workspace-write'))return {status:'not_accepted',reason:'讨论室联网权限已变化'};
    const networkAccess = network ?? this.network;
    const sandboxPolicy = wanted ? await this.turnSandboxPolicy(wanted, networkAccess) : undefined;
    if (this.roomAccountCheck) {
      try { await this.verifyRoomAccount(); }
      catch { return { status: 'not_accepted', reason: 'Codex 授权环境未核准，未发送。' }; }
    }
    // The account RPC may have yielded while the room, queue or catalog changed.
    // Keep the final local decision and the stdin write in the same synchronous turn.
    if (!this.alive || !this.threadId || this.active || this.stopping) {
      return { status: 'not_accepted', reason: 'Codex thread is closed or busy' };
    }
    if (this.roomPolicy && this.roomTurnKeys.length >= 4096)
      return { status: 'not_accepted', reason: '讨论线程已达到可核对的回合上限，请重新打开讨论室。' };
    if (dispatchAllowed && !dispatchAllowed()) return { status: 'not_accepted', reason: '模型或授权已变化，请重新核对。' };
    let finish!: () => void;
    const idle = new Promise<void>((resolve) => { finish = resolve; });
    const turn: ActiveTurn = {
      turnKey, id: null, messages: new Map(), fileChangePaths: new Map(), diff: null, usage: null,
      usageBaseline: this.tokenTotal, idle, finish, ended: new AbortController(),
    };
    this.active = turn;
    const turnEffort = effort === undefined ? this.wantedEffort : effort;
    if (this.roomPolicy) turn.unconfirmed = { messages: [], bytes: 0 };
    turn.requestedModel = model ?? this.effectiveModel;
    turn.requestedEffort = turnEffort;
    if (this.outputTurnKey !== turnKey) {
      this.outputTurnKey = turnKey;
      this.outputBuffer.reset();
    }
    try {
      const result = object(await this.request('turn/start', {
        threadId: this.threadId,
        input: codexTurnInput(prompt, attachments),
        ...(turnEffort ? { effort: turnEffort } : {}),
        ...(model ? { model } : {}),
        ...(sandboxPolicy ? { sandboxPolicy } : {}),
        ...(wanted ? {
          approvalPolicy: wanted.approvalPolicy,
          ...(wanted.approvalsReviewer ? { approvalsReviewer: wanted.approvalsReviewer } : {}),
        } : {}),
      }));
      const id = string(object(result.turn).id);
      const acknowledgedThread = object(result.turn).threadId;
      if (!id?.trim() || (this.roomPolicy && ((result.threadId !== undefined && result.threadId !== this.threadId) ||
          (acknowledgedThread !== undefined && acknowledgedThread !== this.threadId))))
        throw new Error('Codex did not acknowledge the current thread and turn ID');
      if (this.roomPolicy && (this.observedTurns.has(this.roomTurnKey(id)) || this.roomTurnKeys.length >= 4096)) {
        // The request was written. Do not attribute an ambiguous reply, replay
        // buffered events, or authorize tools on the basis of this response.
        if (!this.roomDemo) runtimeLog.info('room-codex', 'completed', {
          thread: receiptTag(this.threadId), turn: receiptTag(id), replied: false, completed: false, ambiguous: true,
        });
        throw Error('请求已写出，Codex 回合编号无法核对，请检查结果，勿重复发送。');
      }
      if (this.roomPolicy && !this.roomDemo) runtimeLog.info('room-codex', 'accepted', {
        thread: receiptTag(this.threadId), turn: receiptTag(id), requested: receiptTag(turn.requestedModel), effort: receiptTag(turnEffort),
      });
      this.wantedEffort = turnEffort;
      if (model) this.effectiveModel = model;
      if (turnEffort) this.effectiveEffort = turnEffort;
      this.requestedPermission = requested;
      this.appliedPermission = effectivePermission;
      if (wanted) this.appliedPolicy = wanted;
      this.emitPermissionState();
      if (network !== undefined) this.network = network;
      const early = turn.unconfirmed?.messages ?? [];
      delete turn.unconfirmed;
      this.observeStart(turn, id);
      for (const event of early) {
        // The room filter also retires unmatched IDs after an early completion.
        this.receive(event);
      }
      return { status: 'accepted' };
    } catch (error) {
      const rejected = error instanceof RpcRejection && !turn.id && !turn.unconfirmed?.messages.length && this.alive;
      this.finishTurn(turn);
      return {
        status: rejected ? 'not_accepted' : 'unknown_acceptance',
        reason: error instanceof Error ? this.redact(error.message) : 'Codex delivery failed',
      };
    }
  }

  read(turnKey: string, cursor = 0, limit = 8_000, screen = false): AgentOutputSlice | null {
    if (this.outputTurnKey !== turnKey) return null;
    return { screen, ...this.outputBuffer.slice(cursor, limit, screen), alive: this.alive, exitCode: this.child.exitCode };
  }

  async steer(expectedTurnId: string, text: string): Promise<{ turnId: string }> {
    const turn = this.active;
    if (!text.trim() || !this.alive || this.stopping || !this.threadId || !turn?.id || turn.id !== expectedTurnId) {
      throw new DriverSteerError('当前轮次已变化或无法接收引导，指令未发送', 'not_sent');
    }
    if (this.roomAccountCheck) {
      try { await this.verifyRoomAccount(); }
      catch { throw new DriverSteerError('Codex 授权环境未核准，引导未发送。', 'not_sent'); }
      if (this.active !== turn || this.stopping || !this.alive)
        throw new DriverSteerError('回合已结束，引导未发送。', 'not_sent');
    }
    let response;
    try {
      response = object(await this.request('turn/steer', {
        threadId: this.threadId, expectedTurnId, input: codexTurnInput(text, []),
      }));
    } catch (error) {
      if (error instanceof RpcRejection) throw new DriverSteerError(`Codex 未接受引导：${this.redact(error.message)}`, 'not_sent');
      throw new DriverSteerError('无法确认引导是否送达，未自动重发，请先核对会话', 'unknown');
    }
    if (response.turnId !== expectedTurnId) throw new DriverSteerError('无法确认引导送达的轮次，未自动重发', 'unknown');
    if (this.active === turn) this.timeline(turn, {
      type: 'item', item: { id: `steer-${randomUUID()}`, kind: 'message', role: 'user', text, status: 'completed' },
    });
    return { turnId: expectedTurnId };
  }

  /** Asks Codex to interrupt the running turn; the turn then completes as interrupted. */
  async interrupt(): Promise<boolean> {
    const active = this.active;
    if (!this.alive || !active?.id || !this.threadId) return false;
    try {
      await this.request('turn/interrupt', { threadId: this.threadId, turnId: active.id }, 5_000);
      return true;
    } catch {
      return false;
    }
  }

  async setName(name: string): Promise<boolean> {
    if (!this.alive || !this.threadId) return false;
    try {
      await this.request('thread/name/set', { threadId: this.threadId, name }, 5_000);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Starts Codex's native context compaction (`thread/compact/start`). Unlike `turn/start`, the
   * RPC result is empty and `turn/started` arrives asynchronously as a notification.
   */
  async compactThread(turnKey: string, stillOwned?: () => boolean): Promise<TurnDelivery> {
    if (!this.alive || !this.threadId || this.active) {
      return { status: 'not_accepted', reason: 'Codex thread is closed or busy' };
    }
    // Native compression also hands a thread reference to the active account,
    // including when started automatically after the user's turn has completed.
    if (this.roomPolicy) {
      if (!this.roomAccountCheck || this.roomTurnKeys.length >= 4096)
        return { status: 'not_accepted', reason: '无法核准压缩历史的收件账号或回合。' };
      try { await this.verifyRoomAccount(); }
      catch { return { status: 'not_accepted', reason: '账号未核准，未压缩讨论历史。' }; }
      if (!this.alive || !this.threadId || this.active || this.stopping || (stillOwned && !stillOwned()))
        return { status: 'not_accepted', reason: '线程状态已变化' };
    }
    let finish!: () => void;
    const idle = new Promise<void>((resolve) => { finish = resolve; });
    const turn: ActiveTurn = {
      turnKey, id: null, messages: new Map(), fileChangePaths: new Map(), diff: null, usage: null,
      maintenance: true, usageBaseline: this.tokenTotal, idle, finish, ended: new AbortController(),
    };
    this.active = turn;
    if (this.outputTurnKey !== turnKey) {
      this.outputTurnKey = turnKey;
      this.outputBuffer.reset();
    }
    try {
      await this.request('thread/compact/start', { threadId: this.threadId });
      return { status: 'accepted' };
    } catch (error) {
      const rejected = error instanceof RpcRejection && !turn.id && this.alive;
      this.finishTurn(turn);
      return {
        status: rejected ? 'not_accepted' : 'unknown_acceptance',
        reason: error instanceof Error ? this.redact(error.message) : 'Codex compaction failed',
      };
    }
  }

  async uploadFeedback(reason?: string): Promise<{ feedbackId: string }> {
    if (!this.alive || !this.threadId) throw new Error('Codex 会话尚未连接');
    const result = object(await this.request('feedback/upload', {
      classification: 'bug',
      includeLogs: true,
      threadId: this.threadId,
      ...(reason ? { reason } : {}),
    }, 30_000));
    return { feedbackId: string(result.threadId) || this.threadId };
  }

  async getGoal(): Promise<AgentSessionGoal | null> {
    if (!this.alive || !this.threadId) throw new Error('Codex 会话尚未连接');
    const result = object(await this.request('thread/goal/get', { threadId: this.threadId }, 10_000));
    return this.redactGoal(parseCodexGoal(result.goal));
  }

  async setGoal(input: { objective?: string; status?: 'active' | 'paused' }): Promise<AgentSessionGoal | null> {
    if (!this.alive || !this.threadId) throw new Error('Codex 会话尚未连接');
    const result = object(await this.request('thread/goal/set', {
      threadId: this.threadId,
      ...(input.objective !== undefined ? { objective: input.objective } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    }, 10_000));
    return this.redactGoal(parseCodexGoal(result.goal));
  }

  async clearGoal(): Promise<boolean> {
    if (!this.alive || !this.threadId) throw new Error('Codex 会话尚未连接');
    const result = object(await this.request('thread/goal/clear', { threadId: this.threadId }, 10_000));
    return result.cleared === true;
  }

  close(interrupt = false): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.untrackOutput();
    this.stopPromise = Promise.resolve().then(() => this.stop(interrupt));
    return this.stopPromise;
  }

  private async stop(interrupt: boolean): Promise<void> {
    if (interrupt && !this.disconnected && this.active?.id) {
      try {
        await this.request('turn/interrupt', { threadId: this.threadId, turnId: this.active.id }, 2_000);
        await this.waitForIdle(2_000);
      } catch {
        // A lost or hung server still has to be reaped.
      }
    }
    this.disconnect.abort();
    try {
      if (this.child.pid) killProcessTree(this.child);
    } catch {
      // Still release the pipes and bound the wait for the process.
    }
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = await Promise.race([
        this.exitConfirmed.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), CHILD_CLOSE_TIMEOUT_MS);
        }),
      ]);
      if (timedOut) this.transportLost('Timed out waiting for Codex app-server to close');
    } finally {
      clearTimeout(timer);
      this.child.stderr.destroy();
    }
  }

  private transportLost(reason: string, exitCode: number | null = null): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.disconnect.abort();
    const summary = this.withStderr(reason);
    for (const finish of this.pending.values()) finish(new Error(summary));
    if (this.active) this.finishTurn(this.active);
    try {
      this.events.onExit(summary, exitCode);
    } finally {
      void this.close();
    }
  }

  private request(method: string, params: Obj, timeout = this.requestTimeoutMs): Promise<unknown> {
    if (this.disconnected) return Promise.reject(new Error('Codex app-server is disconnected'));
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const finish = (error: Error | null, result?: unknown) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => finish(new Error(`Codex ${method} timed out`)), timeout);
      this.pending.set(id, finish);
      try {
        // ConfigRequirementsRead is a no-parameter variant in the pinned protocol.
        this.write(method === 'configRequirements/read' ? { method, id } : { method, id, params });
      } catch (error) {
        finish(error instanceof Error ? error : new Error('Codex stdin write failed'));
      }
    });
  }

  private write(message: Obj): void {
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  private receive(message: Obj): void {
    if (this.disconnected) return;
    const { id } = message;
    const method = string(message.method);
    const params = object(message.params);
    if (!method && typeof id === 'number') {
      this.pending.get(id)?.(message.error
        ? new RpcRejection(
          this.redact(string(object(message.error).message) ?? 'Codex rejected the request'),
          typeof object(message.error).code === 'number' ? object(message.error).code as number : undefined,
        )
        : null, message.result);
      return;
    }
    if (!method) return;
    if (this.roomPolicy && method !== 'thread/goal/updated' && method !== 'thread/goal/cleared') {
      const turn = this.active;
      const at = string(params.turnId);
      const detail = object(params.turn);
      const inner = string(detail.id);
      const turnId = method === 'turn/started' || method === 'turn/completed' ? inner : at;
      const item = object(params.item);
      // Unsolicited same-thread IDs are not candidates for a later request.
      // Events buffered before an acknowledgement are checked again below.
      if (params.threadId === this.threadId && turnId?.trim() && (!turn || (turn.id && turn.id !== turnId)))
        this.rememberTurn(turnId);
      const owned = turn && (detail.threadId === undefined || detail.threadId === this.threadId) &&
        (item.turnId === undefined || item.turnId === turnId) &&
        (item.threadId === undefined || item.threadId === this.threadId) && params.threadId === this.threadId && !!turnId?.trim() &&
        (params.turnId === undefined || at === turnId) && (inner === undefined || inner === turnId);
      // Compaction has no turn ID in its RPC result. Bind only on a new
      // turn/started, never on a late completion or approval from the user turn.
      if (!owned || (turn.id && turnId !== turn.id) ||
          (turn.maintenance && !turn.id && (method !== 'turn/started' || this.observedTurns.has(this.roomTurnKey(turnId!))))) {
        // Never present an unbound request or append it to the active timeline.
        if (typeof id === 'string' || typeof id === 'number')
          this.write({ id, error: { code: -32600, message: 'Unmatched room turn' } });
        return;
      }
      if (turn.unconfirmed) {
        const queue = turn.unconfirmed;
        queue.bytes += Buffer.byteLength(JSON.stringify(message));
        if (queue.messages.length >= 512 || queue.bytes > 4 * 1024 * 1024) {
          this.transportLost('Too many room events before turn confirmation');
          return;
        }
        queue.messages.push(message);
        return;
      }
    }
    if (typeof id === 'string' || typeof id === 'number') {
      void this.replyToServer(id, method, params).catch(() => this.transportLost('Codex approval response could not be sent'));
      return;
    }
    if (this.threadId && params.threadId === this.threadId) {
      if (method === 'item/autoApprovalReview/completed' &&
          (!this.roomPolicy || (this.active?.id && this.active.id === params.turnId))) {
        const denial = readCodexAutoReviewDenial(params);
        if (denial) {
          this.events.onAutoReviewDenied?.(this.active?.turnKey ?? null, {
            ...denial, summary: this.redact(denial.summary), rationale: denial.rationale ? this.redact(denial.rationale) : null,
          });
        }
      }
      if (method === 'thread/goal/updated') {
        this.events.onGoalChanged?.(this.redactGoal(parseCodexGoal(params.goal)));
        return;
      }
      if (method === 'thread/goal/cleared') {
        this.events.onGoalChanged?.(null);
        return;
      }
    }
    const turn = this.active;
    if (!turn || params.threadId !== this.threadId) return;
    const reportedTurn = object(params.turn);
    const turnId = string(reportedTurn.id ?? params.turnId);
    if (turn.id && turnId !== turn.id) return;
    if (method === 'turn/started' && turnId) this.observeStart(turn, turnId);
    if (method === 'item/started') {
      const started = object(params.item);
      const startedId = string(started.id);
      if (started.type === 'fileChange' && startedId) {
        const paths = codexFileChangePaths(started.changes);
        if (paths.length > 0) turn.fileChangePaths.set(startedId, paths);
      }
    } else if (method === 'item/fileChange/patchUpdated') {
      const patchItemId = string(params.itemId);
      if (patchItemId) {
        const paths = codexFileChangePaths(params.changes);
        if (paths.length > 0) turn.fileChangePaths.set(patchItemId, paths);
      }
    }
    if (this.roomPolicy) {
      const item = object(params.item);
      if (method === 'item/agentMessage/delta') {
        const id = string(params.itemId);
        // Neither the timeline nor the answer may append to a sealed item.
        if (turn.maintenance || !id?.trim() || turn.completedMessages?.has(id)) return;
      }
      if ((method === 'item/started' || method === 'item/completed') && item.type === 'agentMessage') {
        const id = string(item.id);
        if (turn.maintenance || !id?.trim() || (method === 'item/started' && turn.completedMessages?.has(id))) return;
        this.recordRoomMessage(turn, item, method === 'item/completed');
        // The item seals its stream. Only the turn receipt can confirm it
        // as a successful answer. No repeated frame can undo a withdrawal.
        if (method === 'item/completed') {
          this.timeline(turn, { type: 'item', item: {
            kind: 'message', role: 'assistant', id, text: turn.messages.get(id), status: 'running',
          } });
          return;
        }
      }
    }
    this.emitTimeline(turn, method, params);
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      const itemId = string(params.itemId) ?? '';
      turn.messages.set(itemId, (turn.messages.get(itemId) ?? '') + params.delta);
      this.append(params.delta);
    }
    if (method === 'item/completed') {
      const item = object(params.item);
      if (!this.roomPolicy && item.type === 'agentMessage' && typeof item.text === 'string') {
        const itemId = string(item.id) ?? '';
        if (!turn.messages.has(itemId)) this.append(item.text);
        turn.messages.set(itemId, item.text);
        this.append('\n');
      }
      if (item.type === 'mcpToolCall') {
        const error = string(object(item.error).message);
        this.append(`\n[MCP ${string(item.server) ?? ''}/${string(item.tool) ?? ''}: ${string(item.status) ?? 'finished'}${error ? ': ' + error : ''}]\n`);
      }
      if (item.type === 'contextCompaction') {
        try { this.events.onContextCompacted?.(); } catch { /* ignore listener errors */ }
      }
    }
    if (method === 'thread/tokenUsage/updated') {
      const tokenUsage = object(params.tokenUsage);
      const total = numericFields(tokenUsage.total);
      const last = numericFields(tokenUsage.last);
      const before = turn.usageBaseline;
      turn.usage = Object.keys(total).length === 0 || !before ? last : Object.fromEntries(
        Object.entries(total).map(([key, count]) => {
          const baseline = before[key] ?? 0;
          return [key, count >= baseline ? count - baseline : last[key] ?? count];
        }),
      );
      if (Object.keys(total).length > 0) this.tokenTotal = total;
      if (turn.usage) this.timeline(turn, { type: 'usage', usage: turn.usage });
      // Window occupancy is the latest request (`last`); `total` sums every request of the thread.
      const window = typeof tokenUsage.modelContextWindow === 'number' && tokenUsage.modelContextWindow > 0
        ? tokenUsage.modelContextWindow : null;
      if (Object.keys(last).length > 0) {
        try {
          this.events.onContextUsage?.({ usage: last, contextWindow: window });
        } catch (error) {
          console.warn('[codex] context usage listener failed:', error);
        }
      }
    }
    if (method === 'turn/diff/updated') turn.diff = string(params.diff) ?? null;
    if (method === 'turn/completed' && turnId) {
      this.observeStart(turn, turnId);
      for (const entry of Array.isArray(reportedTurn.items) ? reportedTurn.items : []) {
        const item = object(entry);
        const itemId = string(item.id);
        if (this.roomPolicy && (!itemId?.trim() ||
            (item.turnId !== undefined && item.turnId !== turnId) ||
            (item.threadId !== undefined && item.threadId !== this.threadId))) continue;
        if (this.roomPolicy && item.type === 'agentMessage' && itemId) {
          if (turn.maintenance) continue;
          this.recordRoomMessage(turn, item, true);
        } else if (item.type === 'agentMessage' && typeof item.text === 'string' && itemId && !turn.messages.has(itemId)) {
          turn.messages.set(itemId, item.text);
          this.append(item.text + '\n');
        }
      }
      const reportedModel = string(reportedTurn.model);
      const reportedEffort = string(reportedTurn.reasoningEffort);
      const mismatch = this.roomPolicy && !this.roomDemo && (
        (turn.requestedModel && reportedModel && reportedModel !== turn.requestedModel) ||
        (turn.requestedEffort && reportedEffort && reportedEffort !== turn.requestedEffort));
      // An explicit final answer supersedes progress and legacy unphased items,
      // even if the final answer retracts every byte.
      const messages = [...turn.messages].filter(([id]) => !this.roomPolicy || turn.completedMessages?.has(id));
      const final = this.roomPolicy
        ? messages.filter(([id]) => turn.phases?.get(id) === 'final_answer').at(-1)
          ?? messages.filter(([id]) => !turn.phases?.has(id)).at(-1)
        : messages.at(-1);
      const lastText = final?.[1] ?? '';
      const error = this.redact(string(object(reportedTurn.error).message) ?? '') || null;
      const replied = !turn.maintenance && !mismatch && !error && reportedTurn.status === 'completed' && !!lastText.trim();
      const failed = this.roomPolicy && reportedTurn.status === 'completed' &&
        (error || mismatch || (!turn.maintenance && !replied));
      if (this.roomPolicy && !this.roomDemo) runtimeLog.info('room-codex', 'completed', {
        thread: receiptTag(this.threadId), turn: receiptTag(turnId), reported: receiptTag(reportedModel),
        effort: receiptTag(reportedEffort), replied, completed: reportedTurn.status === 'completed' && !failed,
        protocolCompleted: reportedTurn.status === 'completed', mismatch: !!mismatch,
      });
      if (this.roomPolicy) {
        // Do not let the generic timeline settle unconfirmed deltas, progress
        // or withdrawn text as completed assistant messages.
        for (const id of turn.messages.keys()) {
          const accepted = replied && id === final?.[0];
          this.timeline(turn, { type: 'item', item: {
            kind: 'message', role: 'assistant', id, text: accepted ? lastText : '',
            status: accepted ? 'completed' : 'failed', completedAt: Date.now(),
          } });
        }
        this.outputBuffer.reset();
        if (replied) this.append(lastText);
      }
      this.finishTurn(turn);
      this.events.onTurnCompleted(turn.turnKey, {
        turnId, stopReason: failed ? 'failed' : string(reportedTurn.status) ?? 'unknown',
        finalText: this.roomPolicy && !replied ? '' : this.redact(lastText),
        usage: turn.usage,
        diff: turn.diff === null ? null : this.redact(turn.diff),
        error: mismatch ? 'Codex 回执中的模型或思考档位与选择不一致。' : error ?? (failed ? 'Codex 未返回有效的最终答复。' : null),
      });
    }
  }

  private recordRoomMessage(turn: ActiveTurn, item: Obj, completed: boolean) {
    const id = string(item.id);
    if (item.type !== 'agentMessage' || !id?.trim()) return;
    const phase = string(item.phase);
    const previousPhase = turn.phases?.get(id);
    if (phase && !previousPhase) (turn.phases ??= new Map()).set(id, phase);
    if (!completed) {
      if (!turn.messages.has(id)) turn.messages.set(id, '');
      return;
    }
    const sealed = turn.completedMessages ??= new Set();
    const text = string(item.text);
    // A missing field confirms the accumulated stream, but makes no new
    // assertion about text. An explicit withdrawal is final for this item,
    // including when a conflicting copy arrives inside turn/completed.
    const previous = turn.sealedText?.get(id);
    if ((sealed.has(id) && phase && previousPhase && phase !== previousPhase) ||
        (item.text !== undefined && (text === undefined || !text.trim() || (previous !== undefined && text !== previous)))) {
      (turn.conflicts ??= new Set()).add(id);
    }
    sealed.add(id);
    if (text !== undefined) (turn.sealedText ??= new Map()).set(id, text);
    const effective = turn.conflicts?.has(id) ? '' : text ?? turn.messages.get(id) ?? '';
    if (!turn.messages.has(id) && effective) this.append(effective);
    turn.messages.set(id, effective);
  }

  private observeStart(turn: ActiveTurn, id: string): void {
    if (turn.id) return;
    turn.id = id;
    if (this.roomPolicy) this.rememberTurn(id);
    this.timeline(turn, { type: 'turn_started', turnId: id });
    this.events.onTurnStarted(turn.turnKey);
  }

  private emitTimeline(turn: ActiveTurn, method: string, params: Obj): void {
    if (!this.events.onTimeline) return;
    for (const event of codexTimelineEvents(method, params)) this.timeline(turn, event);
  }

  private timeline(turn: ActiveTurn, event: WorkerTimelineEvent): void {
    if (!this.events.onTimeline) return;
    try {
      this.events.onTimeline(turn.turnKey, this.redactEvent(event));
    } catch (error) {
      console.warn('[orchestration] Codex timeline listener failed:', error);
    }
  }

  private redactEvent(event: WorkerTimelineEvent): WorkerTimelineEvent {
    return redactTimelineEvent(event, this.secrets);
  }

  private finishTurn(turn: ActiveTurn): void {
    if (this.active === turn) this.active = null;
    if (this.outputTurnKey === turn.turnKey) this.outputBuffer.settle();
    turn.ended.abort();
    turn.finish();
  }

  private withStderr(reason: string): string {
    const safeReason = this.redact(reason);
    if (safeReason.includes('\nCodex stderr:\n')) return safeReason;
    const tail = Buffer.from(this.redact(this.stderrTail + this.stderrRedactor.peek()))
      .subarray(-STDERR_LIMIT).toString('utf8').trim();
    return tail ? `${safeReason}\nCodex stderr:\n${tail}` : safeReason;
  }

  redactText(text: string): string {
    return this.redact(text);
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secrets);
  }

  private redactGoal(goal: AgentSessionGoal | null): AgentSessionGoal | null {
    return goal ? { ...goal, objective: this.redact(goal.objective) } : null;
  }

  private append(text: string): void {
    this.outputBuffer.append(text);
  }

  private async askUser(turn: ActiveTurn, method: string, params: Obj): Promise<Record<string, string[]> | null> {
    const asked = (Array.isArray(params.questions) ? params.questions : []).map(object);
    // A secret typed into the question lane would land in the transcript.
    if (asked.length === 0 || asked.some((question) => question.isSecret === true)) return null;
    const questions = asked.map((question) => ({
      id: string(question.id) ?? '', header: this.redact(string(question.header) ?? ''),
      prompt: this.redact(string(question.question) ?? ''),
      allowOther: question.isOther === true || !Array.isArray(question.options) || question.options.length === 0,
      ...(question.multiSelect === true ? { multiSelect: true } : {}),
      options: (Array.isArray(question.options) ? question.options : []).map(object).map((option) => ({
        label: this.redact(string(option.label) ?? ''), description: this.redact(string(option.description) ?? ''),
      })),
    }));
    try {
      const response = await this.events.onRequest(turn.turnKey, {
        kind: 'question', method, toolInput: '', questions,
        signal: AbortSignal.any([turn.ended.signal, this.disconnect.signal]),
      });
      return 'answers' in response ? response.answers : null;
    } catch {
      return null;
    }
  }

  private async replyToServer(id: RpcId, method: string, params: Obj): Promise<void> {
    if (this.roomDemo) {
      this.write({id,error:{code:-32601,message:'演示房禁止执行命令或工具'}});
      return;
    }
    const turn = this.active;
    if (method === 'item/tool/requestUserInput' && turn && !this.stopping &&
      params.threadId === this.threadId && (!turn.id || params.turnId === turn.id)) {
      const answers = await this.askUser(turn, method, params);
      if (this.disconnected) return;
      // A skipped or expired question is answered empty, not refused as an unknown request.
      this.write({ id, result: {
        answers: Object.fromEntries(Object.entries(answers ?? {}).map(([key, value]) => [key, { answers: value }])),
      } });
      return;
    }
    const mcpConfirmation = method === 'mcpServer/elicitation/request';
    const approval = method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' || method === 'item/permissions/requestApproval' ||
      mcpConfirmation;
    if (!approval) {
      if (turn) this.append(`\n[Unsupported Codex request: ${method}]\n`);
      this.write({ id, error: { code: -32601, message: 'Unsupported request in the AhaStudio pilot' } });
      return;
    }
    const schema = object(params.requestedSchema);
    // An approval button cannot supply arbitrary data for an MCP form.
    const supportsConfirmation = !mcpConfirmation || (
      ['form', 'openai/form', 'openaiForm'].includes(string(params.mode) ?? '') &&
      (!Array.isArray(schema.required) || schema.required.length === 0)
    );
    const matchesTurn = turn && params.threadId === this.threadId &&
      (!turn.id || params.turnId === turn.id || (mcpConfirmation && params.turnId === null));
    let allowed = false;
    if (!this.stopping && this.roomPolicy !== 'read-only' && matchesTurn && supportsConfirmation) {
      try {
        const command = !mcpConfirmation && method.includes('commandExecution') ? codexCommandText(params.command, 'approval') : undefined;
        const isFileChange = method === 'item/fileChange/requestApproval';
        const directFilePaths = isFileChange ? codexFileChangePaths(params.changes) : [];
        const trackedFilePaths = isFileChange && string(params.itemId) ? (turn.fileChangePaths.get(string(params.itemId)!) ?? []) : [];
        const grantRoot = string(params.grantRoot)?.trim();
        const filePaths = isFileChange
          ? [...new Set([...(grantRoot ? [grantRoot] : []), ...(directFilePaths.length ? directFilePaths : trackedFilePaths)])]
          : [];
        const cwd = string(params.cwd) ?? (isFileChange ? (this.threadCwd ?? undefined) : undefined);
        const rawToolInput = mcpConfirmation
          ? JSON.stringify({ server: params.serverName, metadata: params._meta, schema })
          : command ?? (filePaths.length ? filePaths.join(', ') : JSON.stringify(params.permissions ?? params.grantRoot ?? {}));
        const response = await this.events.onRequest(turn.turnKey, {
          kind: 'approval',
          method,
          toolInput: this.redact(rawToolInput),
          ...(command ? { command } : {}),
          ...(cwd ? { cwd } : {}),
          ...(filePaths.length ? { paths: filePaths } : {}),
          message: this.redact(string(params.reason ?? params.message) ?? '') || undefined,
          signal: AbortSignal.any([turn.ended.signal, this.disconnect.signal]),
        });
        allowed = 'decision' in response && response.decision === 'accept';
      } catch {
        // Fail closed if the host cannot record the approval.
      }
    }
    if (this.disconnected) return;
    if (mcpConfirmation) {
      this.write({ id, result: { action: allowed ? 'accept' : 'decline', content: allowed ? {} : null, _meta: null } });
    } else if (method === 'item/permissions/requestApproval') {
      this.write({ id, result: { permissions: allowed ? object(params.permissions) : {}, scope: 'turn' } });
    } else {
      const offered = params.availableDecisions;
      const decision = allowed && (!Array.isArray(offered) || offered.includes('accept')) ? 'accept' : 'decline';
      this.write({ id, result: { decision } });
    }
  }
}
