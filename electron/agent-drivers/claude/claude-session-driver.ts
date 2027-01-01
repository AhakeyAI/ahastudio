// Claude Code's native stream-json stdio driver (`claude -p --input-format stream-json --output-format stream-json`).
// Adapted from Orca (MIT, Copyright (c) 2026 Lovecast Inc.):
// - src/main/claude/claude-stream-json-connection.ts
// - src/main/claude/structured/journal/claude-message-journaling.ts, claude-result-journaling.ts,
//   claude-streamed-block-identity.ts, claude-streamed-thinking.ts
// - src/main/claude/structured/permissions/claude-structured-inbound-control.ts, claude-permission-mode-ladder.ts
// - src/main/claude/structured/turns/claude-result-outcome.ts
import { RoomReplies, unboundRoomReply } from '../room-reply.js';
import { roomToolAllowed, roomToolDenial } from '../room-tools.js';
import { randomUUID } from 'node:crypto';
import type {
  AgentOutputSlice,
  AgentRuntimeResponse,
  AgentSessionDriver, RoomRootBinding,
  AgentSessionEvents,
  AgentSessionPolicy,
  AgentTurnAttachment,
  DriverPermissionInput,
  PermissionApplyResult,
  TurnDelivery,
} from '../../orchestration/agent-session-driver.js';
import { DriverSteerError, validateAhaMcpTools } from '../../orchestration/agent-session-driver.js';
import {
  DRIVER_PERMISSION_SUPPORT, clampPermissionChoice, claudePermissionPlan, classifyClaudeModeRefusal, effectivePermissionState,
  permissionChoiceForClaudeMode, permissionStateFrom, samePermissionState, toLegacySessionPolicy,
  type AgentPermissionState, type ClaudePermissionPlan, type EffectivePermissionState, type PermissionExecutionScope,
} from '../../orchestration/agent-permissions.js';
import type { CodexModelOption } from '../../orchestration/codex-catalog.js';
import { AHA_TOOL_DENIED, ahaToolDecision, parseAhaMcpToolName } from '../../orchestration/headless-workers.js';
import { DEFAULT_PERMISSION_POLICY, evaluatePermissionRequest, isShellPermissionTool } from '../../orchestration/permission-policy.js';
import type { WorkerTimelineEvent } from '../../orchestration/worker-timeline.js';
import { AgentProcessHandle, type AgentChild } from '../agent-process.js';
import { RedactedOutputBuffer, redactAgentQuestions, redactSecrets, redactTimelineEvent } from '../secret-redaction.js';
import { driverCapabilities } from '../driver-capabilities.js';
import {
  JsonlRpc,
  JsonlRpcClosedError,
  JsonlRpcError,
  JsonlRpcWriteError,
  type JsonlRecord,
} from '../jsonl-rpc.js';
import {
  asArray,
  asNonEmptyText,
  asObject,
  asText,
  buildClaudeUserContent,
  CLAUDE_AHA_MCP_HOOK_ID,
  CLAUDE_AHA_MCP_HOOK_MATCHER,
  CLAUDE_CONTROL_ENVELOPE,
  CLAUDE_READ_ONLY_HOOK_ID,
  CLAUDE_READ_ONLY_HOOK_MATCHER,
  claudeApprovalPresentation,
  claudeRequestRequiresPerson,
  describeClaudeResultError,
  formatClaudeApprovalInput,
  formatClaudeApprovalMessage,
  formatClaudeCompactNotice,
  isClaudeAutoRefusal,
  isClaudeBypassRefusal,
  isClaudeFileEditTool,
  isClaudeSyntheticNoResponse,
  isClaudeToolResultBlock,
  isClaudeToolResultError,
  normalizeClaudeUsage,
  parseClaudeAskUserQuestion,
  parseClaudeModels,
  readClaudeSettings,
  translateClaudeToolResult,
  translateClaudeToolStart,
  type ClaudePermissionMode,
  type Obj,
  type TrackedClaudeTool,
} from './claude-protocol.js';

const OUTPUT_LIMIT = 512 * 1024;
const MAX_TOOL_JSON_BUF = 256 * 1024;
const STEER_HOOK = 'aha-turn-steer';
const INTERRUPT_CANCEL_QUEUED_CAPABILITY = 'interrupt_cancel_queued_v1';
const ABORTED_TERMINAL_REASONS = new Set(['aborted_streaming', 'aborted_tools']);

interface StreamBlockState {
  kind: 'message' | 'reasoning' | 'tool';
  id: string;
  closed: boolean;
  toolName?: string;
  toolId?: string;
  jsonBuf?: string;
  jsonTruncated?: boolean;
}

interface StreamedMessageQueues {
  textIds: string[];
  thinkIds: string[];
}

interface ClaudeTurn {
  roomModel?: string;
  modelConflict?: boolean;
  roomModelReported?: boolean;
  turnKey: string;
  turnId: string;
  userMessageUuid: string;
  command: 'compact' | null;
  textSeg: number;
  thinkSeg: number;
  activeMessageId: string | null;
  activeThoughtId: string | null;
  messages: Map<string, string>;
  lastMessage: string | null;
  streamMsgId: string | null;
  streamBlocks: Map<number, StreamBlockState>;
  streamedByMsg: Map<string, StreamedMessageQueues>;
  tools: Map<string, TrackedClaudeTool>;
  declinedTools: Set<string>;
  usage: Record<string, number> | null;
  lastError: string | null;
  compactBoundarySeen: boolean;
  compactNoticeSeen: boolean;
  started: boolean;
  evidence: boolean;
  onEvidence: (() => void) | null;
  cancelRequested: boolean;
  steer?: { text: string; settle: (error?: string, certainty?: 'not_sent' | 'unknown') => void };
  idle: Promise<void>;
  finish: () => void;
}

export interface ClaudeDriverOptions {
  /** Session id passed at CLI launch (`--session-id` or `--resume`), so open knows it immediately. */
  sessionId?: string;
  /** Initial policy passed at CLI launch (`--permission-mode`). */
  policy?: AgentSessionPolicy;
  /** Initial 5-choice state passed at launch; wins over `policy`. */
  permission?: AgentPermissionState;
  /** Absent means `sandboxed-worker`: never Claude's bypass mode, the host answers instead. */
  executionScope?: PermissionExecutionScope;
  /** How long a written user message waits for Claude's first sign of work before counting as accepted. */
  acceptanceWindowMs?: number;
  /** How long `close()` waits for stdin EOF before forcing SIGKILL. */
  gracefulCloseMs?: number;
  requestTimeoutMs?: number;
  setupTimeoutMs?: number;
  /** Mounted Aha server with explicit readiness and worker permissions. */
  ahaMcp?: {
    role: 'coordinator' | 'worker';
    requiredTool: string | null;
    /** Non-fatal tool to wait briefly for before Turn 1 when `requiredTool` is null (e.g. optional project memory). */
    warmTool?: string | null;
    approvedTools: readonly string[];
  };
  /** Credentials the process was given, redacted from everything the driver reports. */
  secrets?: readonly string[];
}

const AHA_MCP_FINAL_STATES = new Set(['connected', 'failed', 'needs-auth', 'disabled']);

/** Orca's ladder: each target falls back to a narrower mode when Claude refuses it. */
const CLAUDE_MODE_LADDER: Readonly<Record<ClaudePermissionMode, readonly ClaudePermissionMode[]>> = {
  bypassPermissions: ['bypassPermissions', 'auto', 'default'],
  dontAsk: ['dontAsk', 'default'],
  auto: ['auto', 'default'],
  acceptEdits: ['acceptEdits', 'default'],
  default: ['default'],
  // Read-only must never widen silently: a refused plan mode fails the pick.
  plan: ['plan'],
};

/** The raw command, working directory or paths of a tool request, for the host's person-configured permission policy. */
function claudePolicyFacts(toolName: string, input: Record<string, unknown>): { command?: string; cwd?: string; paths?: string[] } {
  const lower = toolName.toLowerCase();
  const cwd = typeof input.cwd === 'string' && input.cwd.trim()
    ? input.cwd
    : typeof input.Cwd === 'string' && input.Cwd.trim() ? input.Cwd : undefined;
  if ((lower === 'bash' || lower === 'powershell') && typeof input.command === 'string' && input.command.trim()) {
    return { command: input.command, ...(cwd ? { cwd } : {}) };
  }
  const paths = ['file_path', 'notebook_path', 'path', 'filePath', 'directory', 'dir_path']
    .map((key) => input[key])
    .filter((value): value is string => typeof value === 'string' && value.trim() !== '');
  if (lower === 'glob' && typeof input.pattern === 'string' && input.pattern.trim()) paths.push(input.pattern);
  return { ...(cwd ? { cwd } : {}), ...(paths.length ? { paths } : {}) };
}

/** One Claude Code conversation driven over bidirectional stream-json stdio. */
export class ClaudeSessionDriver implements AgentSessionDriver {
  readonly provider = 'claude' as const;
  readonly capabilities = { resume: true, steer: driverCapabilities('claude').supportsSteer, policies: driverCapabilities('claude').policies };
  private readonly rpc: JsonlRpc;
  private readonly proc: AgentProcessHandle;

  get pid(): number | null {
    return this.proc.pid;
  }
  private readonly disconnect = new AbortController();
  private readonly pendingControls = new Map<string, AbortController>();
  private readonly acceptanceWindowMs: number;
  private readonly gracefulCloseMs: number;
  private readonly setupTimeoutMs: number;
  private readonly ahaMcp: ClaudeDriverOptions['ahaMcp'] | null;
  private readonly secrets: readonly string[];
  private claudeSessionId: string | null;
  /** The legacy tier of the effective state, for the orchestration-role tool gate. */
  private policy: AgentSessionPolicy;
  private currentPermissionMode: ClaudePermissionMode | null = null;
  private requestedPermission: AgentPermissionState;
  private effectivePermission: AgentPermissionState;
  private plan: ClaudePermissionPlan;
  private scope: PermissionExecutionScope;
  private fallbackReason: string | null = null;
  private ladderFallback: string | null = null;
  /** Monotonic pick sequence: an older pick's late ack never clobbers a newer one. */
  private permissionPick = 0;
  private permissionQueue: Promise<void> = Promise.resolve();
  private readonly modeRefusals = new Map<ClaudePermissionMode, { permanent: boolean; until: number; code: string }>();
  /** The host chose Claude's mode (at launch or live), so `own` can only be restored by a relaunch. */
  private modeSetByHost: boolean;
  private roomInteractive = false;
  private readonly roomReplies = new RoomReplies();
  private roomRootSeen = false;
  private strayRoot: 'replay' | 'unlinked' | undefined;
  private roomPolicy?:'workspace-write'|'read-only';
  private roomRoot?: RoomRootBinding;
  private openCwd: string | null = null;
  private opening = false;
  private pickedWhileStarting: AgentPermissionState | null = null;
  private serverCapabilities = new Set<string>();
  private rawModels: unknown[] = [];
  private modelOptions: CodexModelOption[] = [];
  private currentModel: string | null = null;
  private currentEffort: string | null = null;
  private _optionalMcpReady: boolean | undefined = undefined;
  /** Context window Claude Code reported in a result's `modelUsage`, once seen. */
  private contextWindow: number | null = null;
  private lastCallUsage: Record<string, number> | null = null;
  private active: ClaudeTurn | null = null;
  private readonly outputBuffer: RedactedOutputBuffer;
  private outputTurnKey: string | null = null;
  private disconnected = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  constructor(
    child: AgentChild,
    private readonly events: AgentSessionEvents,
    options: ClaudeDriverOptions = {},
  ) {
    if (options.ahaMcp) validateAhaMcpTools(options.ahaMcp);
    this.claudeSessionId = options.sessionId ?? null;
    this.scope = options.executionScope ?? 'sandboxed-worker';
    this.requestedPermission = permissionStateFrom({ permission: options.permission, policy: options.policy ?? 'workspace-write' });
    const clamped = clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.claude, this.requestedPermission, this.scope);
    this.effectivePermission = clamped.state;
    this.fallbackReason = clamped.fallbackReason;
    this.plan = claudePermissionPlan(clamped.state, this.scope);
    this.policy = toLegacySessionPolicy(clamped.state.permissionMode, clamped.state.readOnly);
    this.modeSetByHost = this.plan.mode !== null;
    this.acceptanceWindowMs = options.acceptanceWindowMs ?? 1_500;
    this.gracefulCloseMs = options.gracefulCloseMs ?? 1_500;
    this.setupTimeoutMs = options.setupTimeoutMs ?? 60_000;
    this.ahaMcp = options.ahaMcp ?? null;
    this.secrets = options.secrets ?? [];
    this.outputBuffer = new RedactedOutputBuffer(this.secrets, OUTPUT_LIMIT);
    this.proc = new AgentProcessHandle(child, this.secrets);
    this.rpc = new JsonlRpc(child.stdout, child.stdin, CLAUDE_CONTROL_ENVELOPE, {
      onRecord: (record) => this.receive(record),
      onClose: () => {
        if (this.stopping || this.disconnected) return;
        // Prefer process exit, which carries the exit code and lets stderr drain.
        const timer = setTimeout(() => this.transportLost('Claude Code 的输出已关闭'), 100);
        timer.unref?.();
        void this.proc.closed.then(() => clearTimeout(timer));
      },
    }, { requestTimeoutMs: options.requestTimeoutMs ?? 30_000 });
    void this.proc.closed.then(({ code, signal }) =>
      this.transportLost(`Claude Code 已退出（${code ?? signal ?? 'unknown'}）`, code));
  }

  get alive(): boolean { return !this.disconnected && !this.stopping; }
  get processExited(): boolean { return this.proc.processExited; }
  get exitConfirmed(): Promise<void> { return this.proc.exitConfirmed; }
  get busy(): boolean { return this.active !== null; }
  get closing(): boolean { return this.stopping; }
  get sessionId(): string | null { return this.claudeSessionId; }
  get latestTurnKey(): string | null { return this.outputTurnKey; }
  get effectiveModel(): string | null { return this.currentModel; }
  get effectiveEffort(): string | null { return this.currentEffort; }
  get optionalMcpReady(): boolean | undefined { return this._optionalMcpReady; }

  models(): CodexModelOption[] {
    return this.modelOptions;
  }

  async open({ roomPolicy, roomDemo, roomRoot, cwd, model, effort, restoreSavedEffort, policy, resumeSessionId, permission, executionScope }: {
    cwd: string; model: string | null; effort?: string | null; restoreSavedEffort?: boolean; policy: AgentSessionPolicy; resumeSessionId?: string;
    network?: boolean; developerInstructions?: string;
    roomPolicy?:'workspace-write'|'read-only'; roomDemo?:boolean; roomRoot?: RoomRootBinding;
  } & DriverPermissionInput): Promise<string> {
    if(roomDemo || (roomPolicy && roomPolicy !== (policy === 'full-auto' ? 'workspace-write' : policy))) throw Error('讨论室驱动或权限不匹配');
    if (roomPolicy === 'workspace-write' && (roomRoot?.path !== cwd || !roomRoot.valid()))
      throw Error('项目目录已失效，请重新绑定项目目录');
    this.roomRoot = roomRoot;
    this.roomPolicy=roomPolicy;
    this.roomInteractive = roomPolicy === 'workspace-write' && !!permission && !permission.readOnly;
    if (executionScope === 'sandboxed-worker') this.scope = 'sandboxed-worker';
    this.openCwd = cwd;
    this.opening = true;
    try {
      const init = asObject(await this.rpc.request(
        'initialize',
        {
          supportedDialogKinds: [],
          hooks: {
            PostToolUse: [{ hookCallbackIds: [STEER_HOOK] }],
            Stop: [{ hookCallbackIds: [STEER_HOOK] }],
            PreToolUse: roomPolicy ? [{hookCallbackIds:['aha-room-boundary']}] : [
              ...(this.scope === 'sandboxed-worker' && this.events.hardBoundaryChecker
                ? [{ hookCallbackIds: ['aha-worker-boundary'] }] : []),
              { matcher: CLAUDE_READ_ONLY_HOOK_MATCHER, hookCallbackIds: [CLAUDE_READ_ONLY_HOOK_ID] },
              ...(this.ahaMcp ? [{ matcher: CLAUDE_AHA_MCP_HOOK_MATCHER, hookCallbackIds: [CLAUDE_AHA_MCP_HOOK_ID] }] : []),
            ],
          },
        },
        { timeoutMs: this.setupTimeoutMs },
      ));
      this.readCapabilities(init.capabilities);
      const initPermMode = asNonEmptyText(init.current_permission_mode);
      if (initPermMode) this.currentPermissionMode = initPermMode as ClaudePermissionMode;

      const initModels = asArray(init.models);
      if (initModels.length > 0) {
        this.rawModels = initModels;
      } else {
        const listed = asObject(await this.rpc.request('list_models', {}, { timeoutMs: 15_000 }).catch(() => ({})));
        this.rawModels = asArray(listed.models);
      }

      const settings = await this.rpc.request('get_settings', {}, { timeoutMs: 10_000 }).catch(() => null);
      if (settings !== null) {
        const parsed = readClaudeSettings(settings);
        if (parsed.model) this.currentModel = parsed.model;
        if (parsed.effort !== undefined) this.currentEffort = parsed.effort;
        this.readPermissionSettings(settings);
      }

      this.refreshModelOptions();
      if (roomPolicy && this.currentModel === 'default') this.currentModel = null;
      if (!this.currentModel) {
        this.currentModel = this.modelOptions.find((entry) => entry.isDefault)?.id ?? (roomPolicy ? null : this.modelOptions[0]?.id ?? null);
      }

      if (resumeSessionId) this.claudeSessionId = resumeSessionId;
      this.claudeSessionId ??= randomUUID();

      if (model && model !== this.currentModel) await this.setModel(model);
      const activeOpt = this.modelOptions.find((entry) => entry.id === this.currentModel || entry.model === this.currentModel);
      if (!restoreSavedEffort && effort && activeOpt && !activeOpt.efforts.some(option => option.value === effort)) {
        throw new Error(`Claude 当前模型不支持推理强度 ${effort}`);
      }
      if (activeOpt && activeOpt.efforts.length === 0) {
        if (this.currentEffort !== null) await this.clearEffort();
      } else if (effort === null) {
        if (this.currentEffort !== null) await this.clearEffort();
      } else if (effort && effort !== this.currentEffort && ((!restoreSavedEffort && !activeOpt) || activeOpt?.efforts.some((entry) => entry.value === effort))) {
        await this.setEffort(effort);
      }
      await this.applyPermission(permissionStateFrom({ permission, policy }));
      if (this.ahaMcp?.requiredTool) {
        await this.waitForAhaTool(this.ahaMcp.requiredTool);
      } else if (this.ahaMcp?.warmTool) {
        this._optionalMcpReady = await this.waitForAhaTool(this.ahaMcp.warmTool, 5_000)
          .then(() => true)
          .catch((error) => {
            console.warn('[claude] optional Aha MCP did not become ready before turn 1:', error instanceof Error ? error.message : String(error));
            return false;
          });
      }
      while (this.pickedWhileStarting) {
        const picked = this.pickedWhileStarting;
        this.pickedWhileStarting = null;
        if (!samePermissionState(picked, this.requestedPermission)) await this.applyPermission(picked);
      }
      return this.claudeSessionId;
    } catch (error) {
      throw new Error(this.proc.withStderr(this.redact(describe(error)), (text) => this.redact(text)));
    } finally {
      this.opening = false;
    }
  }

  /** Settings that disable bypass or auto mode are permanent refusals for this process. */
  private readPermissionSettings(settings: unknown): void {
    const root = asObject(settings);
    for (const layer of [asObject(root.effective), asObject(root.applied)]) {
      const permissions = asObject(layer.permissions);
      if (permissions.disableBypassPermissionsMode === 'disable') {
        this.modeRefusals.set('bypassPermissions', { permanent: true, until: Infinity, code: 'bypass_disabled' });
      }
      if (permissions.disableAutoMode === 'disable' || layer.disableAutoMode === 'disable') {
        this.modeRefusals.set('auto', { permanent: true, until: Infinity, code: 'auto_mode_settings' });
      }
    }
  }

  /** Live: Claude switches modes mid-conversation; `own` after a host-chosen mode needs a relaunch. */
  async applyPermissionMode(state: AgentPermissionState): Promise<PermissionApplyResult> {
    if (this.opening) {
      this.permissionPickedWhileStarting(state);
      return { status: 'pending-next-turn', state: this.permissionSnapshot() };
    }
    if (this.requiresRelaunchForPermission(state)) {
      return { status: 'needs-relaunch', state: this.permissionSnapshot() };
    }
    await this.applyPermission(state);
    return { status: 'applied', state: this.permissionSnapshot() };
  }

  permissionPickedWhileStarting(state: AgentPermissionState): void {
    this.pickedWhileStarting = { ...state };
  }

  runningPermissionMode(): EffectivePermissionState {
    return this.permissionSnapshot();
  }

  requiresRelaunchForPermission(state: AgentPermissionState): boolean {
    const target = claudePermissionPlan(clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.claude, state, this.scope).state, this.scope);
    return target.mode === null && this.modeSetByHost;
  }

  async settlePermissionTransition(): Promise<boolean> {
    try {
      await this.permissionQueue;
      return true;
    } catch {
      return false;
    }
  }

  private permissionSnapshot(): EffectivePermissionState {
    return effectivePermissionState({
      requested: this.requestedPermission,
      effective: this.effectivePermission,
      reported: this.currentPermissionMode,
      pendingNextTurn: false,
      fallbackReason: this.fallbackReason,
      activeMode: permissionChoiceForClaudeMode(this.currentPermissionMode)?.permissionMode ?? null,
    });
  }

  private emitPermissionState(): void {
    this.events.onPermissionStateChanged?.(this.permissionSnapshot());
  }

  /** Claude connects MCP servers in the background; poll until Aha lists the tool or settles without it. */
  private async waitForAhaTool(tool: string, timeoutMs = this.setupTimeoutMs): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let state = 'missing';
    for (;;) {
      const remaining = Math.max(1_000, deadline - Date.now());
      const status = asObject(await this.rpc.request('mcp_status', {}, { timeoutMs: Math.min(15_000, remaining) }));
      const aha = asArray(status.mcpServers).map(asObject).find((server) => server.name === 'aha');
      state = asNonEmptyText(aha?.status) ?? 'missing';
      const names = asArray(aha?.tools).map((entry) => (typeof entry === 'string' ? entry : asText(asObject(entry).name)));
      if (names.some((name) => name === tool || name === `mcp__aha__${tool}`)) return;
      if (AHA_MCP_FINAL_STATES.has(state) || Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, Math.max(10, deadline - Date.now()))));
    }
    throw new Error(`Aha MCP did not expose ${tool} to Claude Code (${state})`);
  }

  /** How this session's role answers an Aha tool call; null for every other tool. */
  private ahaDecision(toolName: string): 'allow' | 'ask' | 'deny' | null {
    const tool = this.ahaMcp ? parseAhaMcpToolName(toolName) : null;
    return tool ? ahaToolDecision(this.ahaMcp!.role, tool, this.policy, {
      approvedTools: this.ahaMcp!.approvedTools,
    }) : null;
  }

  async startTurn({ turnKey, prompt, effort, model, policy, permission, executionScope, attachments = [], dispatchAllowed }: {
    turnKey: string; prompt: string; effort?: string | null; model?: string | null; policy?: AgentSessionPolicy;
    network?: boolean; attachments?: readonly AgentTurnAttachment[];
  } & DriverPermissionInput): Promise<TurnDelivery> {
    if (executionScope === 'sandboxed-worker') this.scope = 'sandboxed-worker';
    return this.dispatchTurn({ turnKey, prompt, dispatchAllowed, effort, model, policy, ...(permission ? { permission } : {}), attachments, command: null });
  }

  async compactThread(turnKey: string): Promise<TurnDelivery> {
    return this.dispatchTurn({ turnKey, prompt: '/compact', attachments: [], command: 'compact' });
  }

  async steer(expectedTurnId: string, text: string): Promise<{ turnId: string }> {
    const turn = this.active;
    if (!text.trim() || !this.alive || !turn?.started || turn.turnId !== expectedTurnId ||
        turn.command || turn.cancelRequested || turn.steer) throw new DriverSteerError('Claude 当前无法接收新的引导，指令未发送', 'not_sent');
    // Writing another stream-json user frame can start a separate turn. Deliver at the next
    // root tool boundary (or Stop), and acknowledge only once the hook response is written.
    return new Promise((resolve, reject) => {
      const settle = (error?: string, certainty: 'not_sent' | 'unknown' = 'not_sent') => {
        clearTimeout(timer);
        if (turn.steer?.settle === settle) delete turn.steer;
        if (error) reject(new DriverSteerError(error, certainty));
        else resolve({ turnId: expectedTurnId });
      };
      const timer = setTimeout(() => settle('Claude 尚未到达可引导的位置，指令未发送'), 60_000);
      turn.steer = { text, settle };
    });
  }

  cancelSteer(reason: string): void {
    this.active?.steer?.settle(reason);
  }

  async interrupt(): Promise<boolean> {
    const turn = this.active;
    if (!this.alive || !turn) return false;
    turn.cancelRequested = true;
    turn.steer?.settle('本轮已中断，引导未发送');
    try {
      const cancelQueued = this.serverCapabilities.has(INTERRUPT_CANCEL_QUEUED_CAPABILITY);
      await this.rpc.request(
        'interrupt',
        cancelQueued ? { cancel_queued: true } : {},
        { timeoutMs: 5_000 },
      );
      return true;
    } catch {
      return false;
    }
  }

  async setName(name: string): Promise<boolean> {
    if (!this.alive || !this.claudeSessionId) return false;
    try {
      await this.rpc.request(
        'rename_session',
        { title: name, source: 'host', session_id: this.claudeSessionId },
        { timeoutMs: 5_000 },
      );
      return true;
    } catch {
      return false;
    }
  }

  async waitForIdle(timeoutMs: number): Promise<boolean> {
    const turn = this.active;
    if (!turn) return true;
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      void turn.idle.then(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  read(turnKey: string, cursor = 0, limit = 8_000, screen = false): AgentOutputSlice | null {
    if (this.outputTurnKey !== turnKey) return null;
    return { screen, ...this.outputBuffer.slice(cursor, limit, screen), alive: this.alive, exitCode: this.proc.exitCode };
  }

  redactText(value: string): string {
    return this.redact(value);
  }

  private redact(value: string): string {
    return redactSecrets(value, this.secrets);
  }

  close(interrupt = false): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.active?.steer?.settle('会话已关闭，引导未发送');
    this.stopPromise = (async () => {
      if (interrupt && this.active && !this.disconnected) {
        this.active.cancelRequested = true;
        await this.rpc.request('interrupt', {}, { timeoutMs: 2_000 }).catch(() => {});
        await this.waitForIdle(2_000);
      }
      this.disconnect.abort();
      for (const controller of this.pendingControls.values()) controller.abort();
      this.pendingControls.clear();
      this.rpc.close();
      try {
        if (!this.proc.child.stdin.destroyed && this.proc.child.stdin.writable) {
          this.proc.child.stdin.end();
        }
      } catch {
        // Ignore pipe teardown errors.
      }
      if (this.gracefulCloseMs > 0 && this.proc.child.exitCode === null && this.proc.child.signalCode === null) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          this.proc.closed,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, this.gracefulCloseMs);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
      }
      await this.proc.kill();
    })();
    return this.stopPromise;
  }

  // --- Dispatch & Options ---

  private async dispatchTurn(input: {
    dispatchAllowed?: () => boolean;
    turnKey: string;
    prompt: string;
    effort?: string | null;
    model?: string | null;
    policy?: AgentSessionPolicy;
    permission?: AgentPermissionState;
    attachments: readonly AgentTurnAttachment[];
    command: 'compact' | null;
  }): Promise<TurnDelivery> {
    if (!this.alive || !this.claudeSessionId || this.active) {
      return { status: 'not_accepted', reason: 'Claude Code 会话已关闭或正忙' };
    }
    if (this.roomPolicy && !this.roomReplies.reusable) return { status: 'not_accepted', reason: unboundRoomReply };
    const switchingModel = Boolean(input.model && input.model !== this.currentModel);
    const targetModel = input.model ?? this.currentModel;
    const preOpt = this.modelOptions.find((entry) => entry.id === targetModel || entry.model === targetModel);
    let desiredEffort = input.effort;
    if (desiredEffort && preOpt && !preOpt.efforts.some((entry) => entry.value === desiredEffort)) {
      if (switchingModel && desiredEffort === this.currentEffort) {
        desiredEffort = preOpt.defaultEffort;
      } else {
        return { status: 'not_accepted', reason: `Claude 当前模型不支持推理强度 ${desiredEffort}` };
      }
    }
    try {
      if (switchingModel) await this.setModel(input.model!);
      const activeOpt = this.modelOptions.find((entry) => entry.id === this.currentModel || entry.model === this.currentModel);
      if (
        switchingModel &&
        (desiredEffort === undefined || desiredEffort === this.currentEffort) &&
        activeOpt &&
        this.currentEffort &&
        !activeOpt.efforts.some((entry) => entry.value === this.currentEffort)
      ) {
        desiredEffort = activeOpt.defaultEffort;
      }
      if (desiredEffort === null && this.currentEffort !== null) await this.clearEffort();
      else if (desiredEffort && desiredEffort !== this.currentEffort) await this.setEffort(desiredEffort);
      if (input.permission || input.policy) {
        const wanted = permissionStateFrom({ permission: input.permission, policy: input.policy });
        if (!samePermissionState(wanted, this.requestedPermission)) {
          if (this.requiresRelaunchForPermission(wanted)) throw new Error('切回 Claude Code 自身权限设置需要重启会话');
          await this.applyPermission(wanted);
        }
      }
    } catch (error) {
      // Pre-dispatch controls failed before the user message was ever written.
      return { status: 'not_accepted', reason: this.redact(describe(error)) };
    }

    if (this.roomPolicy && input.model && !this.sameRoomModel(input.model, this.currentModel))
      return { status: 'not_accepted', reason: 'Claude Code 未确认所选模型，未发送。' };
    if (input.dispatchAllowed && !input.dispatchAllowed()) return { status: 'not_accepted', reason: '模型或授权已变化，请重新核对。' };
    let content: Obj[];
    try {
      content = buildClaudeUserContent(input.prompt, input.attachments);
    } catch (error) {
      return { status: 'not_accepted', reason: this.redact(describe(error)) };
    }

    let finish!: () => void;
    const idle = new Promise<void>((resolve) => { finish = resolve; });
    const userMessageUuid = randomUUID();
    const turn: ClaudeTurn = {
      roomModel: this.roomPolicy ? input.model || this.currentModel || undefined : undefined,
      turnKey: input.turnKey,
      turnId: randomUUID(),
      userMessageUuid,
      command: input.command,
      textSeg: 0,
      thinkSeg: 0,
      activeMessageId: null,
      activeThoughtId: null,
      messages: new Map(),
      lastMessage: null,
      streamMsgId: null,
      streamBlocks: new Map(),
      streamedByMsg: new Map(),
      tools: new Map(),
      declinedTools: new Set(),
      usage: null,
      lastError: null,
      compactBoundarySeen: false,
      compactNoticeSeen: false,
      started: false,
      evidence: false,
      onEvidence: null,
      cancelRequested: false,
      idle,
      finish,
    };
    if (this.roomPolicy && !turn.command) {
      this.roomReplies.start();
      this.roomRootSeen = false;
      this.strayRoot = undefined;
    }
    this.active = turn;
    if (this.outputTurnKey !== input.turnKey) {
      this.outputTurnKey = input.turnKey;
      this.outputBuffer.reset();
    }

    try {
      await this.rpc.write({
        type: 'user',
        uuid: userMessageUuid,
        session_id: this.claudeSessionId,
        parent_tool_use_id: null,
        message: { role: 'user', content },
      });
    } catch (error) {
      this.dropTurn(turn);
      const safe = error instanceof JsonlRpcWriteError;
      return { status: safe ? 'not_accepted' : 'unknown_acceptance', reason: this.redact(describe(error)) };
    }

    const delivery = await new Promise<TurnDelivery>((resolve) => {
      let settled = false;
      const done = (value: TurnDelivery) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        turn.onEvidence = null;
        this.disconnect.signal.removeEventListener('abort', onDisconnect);
        resolve(value);
      };
      const onDisconnect = () => {
        if (turn.evidence) done({ status: 'accepted' });
        else done({ status: 'unknown_acceptance', reason: 'Claude Code 在确认收到消息前断开' });
      };
      const timer = setTimeout(() => {
        done(this.alive
          ? { status: 'accepted' }
          : { status: 'unknown_acceptance', reason: 'Claude Code 在确认收到消息前断开' });
      }, this.acceptanceWindowMs);
      turn.onEvidence = () => done({ status: 'accepted' });
      if (turn.evidence) done({ status: 'accepted' });
      else if (this.disconnect.signal.aborted) onDisconnect();
      else this.disconnect.signal.addEventListener('abort', onDisconnect, { once: true });
    });

    if (delivery.status !== 'accepted') {
      this.dropTurn(turn);
      return delivery;
    }
    turn.evidence = true;
    this.emitTurnStarted(turn);
    return delivery;
  }

  private sameRoomModel(expected: string, reported: string | null) {
    if (!reported) return false;
    const resolve = (value: string) => {
      const rows = this.rawModels.map(asObject).filter(row => row.value === value && row.disabled !== true);
      return rows.length === 1 ? asNonEmptyText(rows[0]?.resolvedModel) ?? value : value;
    };
    return resolve(expected) !== 'default' && resolve(expected) === resolve(reported);
  }

  private checkRoomReply(turn: ClaudeTurn, reported: unknown) {
    const model = asNonEmptyText(reported);
    if (turn.roomModel && model && !this.sameRoomModel(turn.roomModel, model)) turn.modelConflict = true;
  }

  private async setModel(model: string): Promise<void> {
    const res = asObject(await this.rpc.request('set_model', { model }));
    const actual = asNonEmptyText(res.model);
    if (this.roomPolicy && !this.sameRoomModel(model, actual ?? null))
      throw Error('Claude Code 未确认所选模型，未发送。');
    this.currentModel = actual ?? model;
  }

  private async setEffort(effort: string): Promise<void> {
    const currentOpt = this.modelOptions.find((entry) => entry.id === this.currentModel || entry.model === this.currentModel);
    if (currentOpt && !currentOpt.efforts.some((entry) => entry.value === effort)) {
      throw new Error(`Claude 当前模型不支持推理强度 ${effort}`);
    }
    await this.rpc.request('apply_flag_settings', { settings: { effortLevel: effort } });
    if (this.roomPolicy) {
      const actual = readClaudeSettings(await this.rpc.request('get_settings', {}, { timeoutMs: 10_000 }));
      if (actual.effort !== effort || (actual.model && this.currentModel && !this.sameRoomModel(this.currentModel, actual.model)))
        throw Error('Claude Code 未确认所选思考档位或模型，未发送。');
    }
    this.currentEffort = effort;
    this.refreshModelOptions();
  }

  private async clearEffort(): Promise<void> {
    await this.rpc.request('apply_flag_settings', { settings: { effortLevel: null } }).catch(() => {});
    this.currentEffort = null;
    this.refreshModelOptions();
  }

  /**
   * Serialized pick: one ladder runs at a time and a newer pick supersedes an older one before or
   * between rungs. State (guards, host auto-answers) changes only once Claude accepted the mode.
   */
  private applyPermission(state: AgentPermissionState): Promise<void> {
    const seq = ++this.permissionPick;
    const run = this.permissionQueue.then(async () => {
      if (seq !== this.permissionPick) return;
      const clamped = clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.claude, state, this.scope);
      let plan = claudePermissionPlan(clamped.state, this.scope);
      let effective = clamped.state;
      this.ladderFallback = null;
      if (plan.mode) {
        const accepted = await this.climb(plan.mode, seq);
        if (seq !== this.permissionPick) return;
        if (accepted && accepted !== plan.mode) {
          // A narrower rung landed: its guards and host answers apply, never the refused target's.
          effective = permissionChoiceForClaudeMode(accepted) ?? { permissionMode: 'ask', readOnly: false };
          plan = { ...claudePermissionPlan(effective, this.scope), mode: accepted };
        }
      }
      if (seq !== this.permissionPick) return;
      this.requestedPermission = { ...state };
      this.effectivePermission = effective;
      this.plan = plan;
      this.policy = toLegacySessionPolicy(effective.permissionMode, effective.readOnly);
      this.fallbackReason = [clamped.fallbackReason, this.ladderFallback].filter(Boolean).join(',') || null;
      this.emitPermissionState();
    });
    this.permissionQueue = run.catch(() => {});
    return run;
  }

  /** The rung Claude accepted, or null when a newer pick superseded this one. */
  private async climb(target: ClaudePermissionMode, seq: number): Promise<ClaudePermissionMode | null> {
    const ladder = target === 'auto' && this.scope === 'sandboxed-worker'
      ? ['auto', 'acceptEdits', 'default'] as const
      : CLAUDE_MODE_LADDER[target];
    const skipped: string[] = [];
    for (const [index, mode] of ladder.entries()) {
      if (seq !== this.permissionPick) return null;
      const last = index === ladder.length - 1;
      const refused = this.modeRefusals.get(mode);
      if (refused && !last && (refused.permanent || Date.now() < refused.until)) {
        skipped.push(refused.code);
        continue;
      }
      if (this.currentPermissionMode === mode) {
        this.ladderFallback = skipped.length ? skipped.join(',') : null;
        return mode;
      }
      try {
        await this.rpc.request('set_permission_mode', { mode });
        // Claude now runs this mode whether or not a newer pick is waiting.
        this.currentPermissionMode = mode;
        this.modeSetByHost = true;
        this.ladderFallback = skipped.length ? skipped.join(',') : null;
        return mode;
      } catch (error) {
        const refusal = this.modeRefusal(error);
        if (!refusal || last) throw error;
        this.modeRefusals.set(mode, {
          permanent: refusal.permanent, code: refusal.code,
          until: refusal.permanent ? Infinity : Date.now() + (refusal.retryAfterMs ?? 60_000),
        });
        skipped.push(refusal.code);
      }
    }
    return null;
  }

  private modeRefusal(error: unknown): { permanent: boolean; code: string; retryAfterMs: number | null } | null {
    const classified = classifyClaudeModeRefusal(error);
    if (classified) return { permanent: classified.kind === 'permanent', code: classified.code, retryAfterMs: classified.retryAfterMs };
    if (isClaudeBypassRefusal(error)) return { permanent: true, code: 'bypass_disabled', retryAfterMs: null };
    if (isClaudeAutoRefusal(error)) return { permanent: false, code: 'auto_mode_unavailable', retryAfterMs: 60_000 };
    return null;
  }

  /** Approving ExitPlanMode leaves Claude in its own build mode; restore the picked one off the reply path. */
  private restoreBuildMode(): void {
    if (this.plan.readOnlyGuard || !this.plan.mode || this.plan.mode === 'plan') return;
    const timer = setTimeout(() => {
      if (!this.alive) return;
      this.currentPermissionMode = null;
      this.applyPermission(this.requestedPermission).catch(() => {});
    }, 0);
    timer.unref?.();
  }

  private readCapabilities(raw: unknown): void {
    for (const entry of asArray(raw)) {
      if (typeof entry === 'string' && entry) this.serverCapabilities.add(entry);
    }
  }

  private refreshModelOptions(): void {
    this.modelOptions = parseClaudeModels(this.rawModels, this.currentEffort);
  }

  // --- Inbound Frame Router ---

  private receive(record: JsonlRecord): void {
    if (this.disconnected) return;
    const type = asText(record.type);
    if (!type) return;

    if (type === 'control_request') {
      void this.handleControlRequest(record);
      return;
    }
    if (type === 'control_cancel_request') {
      const requestId = asNonEmptyText(record.request_id);
      if (requestId) {
        const controller = this.pendingControls.get(requestId);
        if (controller) {
          this.pendingControls.delete(requestId);
          controller.abort();
        }
      }
      return;
    }
    if (this.roomPolicy && asNonEmptyText(record.session_id) && record.session_id !== this.claudeSessionId) return;
    if (type === 'conversation_reset') {
      const nextId = asNonEmptyText(record.new_conversation_id);
      if (nextId) this.claudeSessionId = nextId;
      return;
    }
    if (type === 'system') {
      this.handleSystem(record);
      return;
    }

    const turn = this.active;
    if (this.roomPolicy && !turn?.command && (type === 'stream_event' || type === 'assistant' || type === 'result')) {
      const message = asObject(record.message);
      if (record.parent_tool_use_id || record.parentToolUseId || message.parent_tool_use_id || message.parentToolUseId ||
          (message.session_id != null && message.session_id !== this.claudeSessionId)) return;
      const id = asNonEmptyText(message.id);
      const ids = id ? [id] : [];
      if (!turn) {
        if (type === 'assistant') this.roomReplies.idle(ids);
        return;
      }
      // The room writes exactly one user UUID. A list also naming another
      // request is not proof, even when it contains the current UUID.
      const owners = [record, message].flatMap(frame => [
        ...(frame.user_message_uuid === undefined ? [] : [frame.user_message_uuid]),
        ...(frame.user_message_uuids === undefined ? [] :
          Array.isArray(frame.user_message_uuids) && frame.user_message_uuids.length ? frame.user_message_uuids : [null]),
      ]);
      const linked = owners.length > 0 && owners.every(value => value === turn.userMessageUuid);
      const replay = this.roomReplies.old(ids);
      if (type === 'stream_event') return; // Provisional text cannot settle a room request.
      if (type === 'assistant') {
        if (!linked || replay || record.session_id !== this.claudeSessionId) {
          this.roomReplies.idle(ids);
          this.strayRoot = replay || (owners.length && !owners.includes(turn.userMessageUuid)) ? 'replay' : 'unlinked';
          return;
        }
        this.strayRoot = undefined;
        if (!this.roomReplies.observe(ids)) return;
        this.roomRootSeen = true;
      } else {
        // Only a bound result can authorize text. In particular a delayed
        // assistant never supplies the body for a subsequent linked result.
        const stray = this.strayRoot;
        this.strayRoot = undefined;
        if (linked && record.session_id === this.claudeSessionId) {
          this.roomReplies.confirm();
        } else {
          const foreign = owners.length > 0 && !owners.includes(turn.userMessageUuid);
          const stale = stray === 'replay' || (stray === 'unlinked' && this.roomRootSeen) ||
            (!stray && !this.roomRootSeen && this.roomReplies.hasHistory);
          if (foreign || (!owners.length && stale)) return;
          this.roomReplies.retire();
        }
      }
    }
    if (!turn) return;

    if (type === 'command_lifecycle') {
      if (record.command_uuid === turn.userMessageUuid) this.sawEvidence(turn);
      return;
    }
    if (type === 'stream_event') {
      this.sawEvidence(turn);
      this.handleStreamEvent(turn, record);
      return;
    }
    if (type === 'assistant') {
      this.sawEvidence(turn);
      this.handleAssistant(turn, record);
      return;
    }
    if (type === 'user') {
      this.handleUser(turn, record);
      return;
    }
    if (type === 'result') {
      this.sawEvidence(turn);
      this.handleResult(turn, record);
    }
  }

  private handleSystem(record: JsonlRecord): void {
    const subtype = asText(record.subtype);
    const turn = this.active;
    if (subtype === 'init') {
      const sid = asNonEmptyText(record.session_id);
      if (sid) this.claudeSessionId = sid;
      const model = asNonEmptyText(record.model);
      if (turn && !record.parent_tool_use_id) this.checkRoomReply(turn, model);
      if (model && !turn?.modelConflict) this.currentModel = model;
      const permMode = asNonEmptyText(record.permissionMode);
      if (permMode && permMode !== this.currentPermissionMode) {
        this.currentPermissionMode = permMode as ClaudePermissionMode;
        this.emitPermissionState();
      }
      this.readCapabilities(record.capabilities);
      if (turn) this.sawEvidence(turn);
      return;
    }
    if (!turn) return;

    if (subtype === 'session_state_changed') {
      if (record.state === 'running') this.sawEvidence(turn);
      return;
    }
    if (subtype === 'status') {
      this.sawEvidence(turn);
      if (record.status === 'compacting') {
        this.timeline(turn, { type: 'notice', id: `compact:${turn.turnId}`, level: 'info', text: '正在压缩上下文…' });
      } else if (record.compact_result === 'success' && !turn.compactBoundarySeen) {
        turn.compactNoticeSeen = true;
        this.timeline(turn, { type: 'notice', id: `compact:${turn.turnId}`, level: 'info', text: '上下文已压缩' });
        try { this.events.onContextCompacted?.(); } catch { /* ignore listener errors */ }
      } else if (record.compact_result === 'failed' && !turn.cancelRequested) {
        turn.compactNoticeSeen = true;
        const detail = asNonEmptyText(record.compact_error);
        this.timeline(turn, {
          type: 'notice',
          id: `compact:${turn.turnId}`,
          level: 'warning',
          text: detail ? `压缩上下文失败：${detail}` : '压缩上下文失败',
        });
      }
      return;
    }
    if (subtype === 'compact_boundary') {
      turn.compactBoundarySeen = true;
      turn.compactNoticeSeen = true;
      this.timeline(turn, {
        type: 'notice',
        id: `compact:${turn.turnId}`,
        level: 'info',
        text: formatClaudeCompactNotice(record.compact_metadata),
      });
      try { this.events.onContextCompacted?.(); } catch { /* ignore listener errors */ }
      return;
    }
    if (subtype === 'api_retry') {
      const attempt = typeof record.attempt === 'number' ? record.attempt : null;
      const max = typeof record.max_retries === 'number' ? record.max_retries : null;
      const label = attempt && max ? `Claude 请求失败，正在第 ${attempt}/${max} 次重试…` : 'Claude 请求失败，正在自动重试…';
      this.timeline(turn, { type: 'notice', id: `retry:${turn.turnId}:${attempt ?? Date.now()}`, level: 'warning', text: label });
    }
  }

  // --- Stream Events (Partial Messages) ---

  private handleStreamEvent(turn: ClaudeTurn, record: JsonlRecord): void {
    // Subagent stream deltas stay isolated from the root assistant bubble.
    if (asNonEmptyText(record.parent_tool_use_id)) return;
    const event = asObject(record.event);
    const eventType = asText(event.type);
    if (!eventType) return;

    if (eventType === 'message_start') {
      this.closeOpenStreams(turn);
      const message = asObject(event.message);
      this.checkRoomReply(turn, message.model);
      turn.streamMsgId = asNonEmptyText(message.id) ?? null;
      turn.streamBlocks.clear();
      const usage = normalizeClaudeUsage(message.usage);
      if (usage) {
        turn.usage = usage;
        this.timeline(turn, { type: 'usage', usage });
        this.emitContextUsage(usage);
      }
      return;
    }

    if (eventType === 'content_block_start') {
      const index = typeof event.index === 'number' ? event.index : 0;
      const block = asObject(event.content_block);
      const blockType = asText(block.type);
      if (blockType === 'thinking') {
        this.closeActiveText(turn);
        const id = `think:${turn.turnId}:${++turn.thinkSeg}`;
        const state: StreamBlockState = { kind: 'reasoning', id, closed: false };
        turn.streamBlocks.set(index, state);
        turn.activeThoughtId = id;
        this.recordStreamedBlock(turn, 'think', id);
        const initial = asText(block.thinking);
        if (initial) {
          this.timeline(turn, { type: 'delta', id, kind: 'reasoning', field: 'text', delta: initial });
        } else {
          this.timeline(turn, { type: 'item', item: { id, kind: 'reasoning', status: 'running' } });
        }
        return;
      }
      if (blockType === 'text') {
        this.closeActiveThought(turn);
        const id = `msg:${turn.turnId}:${++turn.textSeg}`;
        const state: StreamBlockState = { kind: 'message', id, closed: false };
        turn.streamBlocks.set(index, state);
        turn.activeMessageId = id;
        this.recordStreamedBlock(turn, 'text', id);
        const initial = asText(block.text);
        if (initial) {
          turn.messages.set(id, (turn.messages.get(id) ?? '') + initial);
          turn.lastMessage = id;
          this.append(initial);
          this.timeline(turn, { type: 'delta', id, kind: 'message', field: 'text', delta: initial });
        }
        return;
      }
      if (blockType === 'tool_use' || blockType === 'server_tool_use') {
        this.closeOpenStreams(turn);
        const toolId = asNonEmptyText(block.id);
        const toolName = asNonEmptyText(block.name);
        if (toolId && toolName) {
          turn.streamBlocks.set(index, {
            kind: 'tool',
            id: `tool:${toolId}`,
            closed: false,
            toolId,
            toolName,
            jsonBuf: '',
          });
        }
      }
      return;
    }

    if (eventType === 'content_block_delta') {
      const index = typeof event.index === 'number' ? event.index : 0;
      const delta = asObject(event.delta);
      const deltaType = asText(delta.type);
      if (deltaType === 'thinking_delta') {
        const chunk = asText(delta.thinking);
        if (!chunk) return;
        let entry = turn.streamBlocks.get(index);
        if (!entry || entry.kind !== 'reasoning') {
          this.closeActiveText(turn);
          const id = `think:${turn.turnId}:${++turn.thinkSeg}`;
          entry = { kind: 'reasoning', id, closed: false };
          turn.streamBlocks.set(index, entry);
          turn.activeThoughtId = id;
          this.recordStreamedBlock(turn, 'think', id);
        }
        this.timeline(turn, { type: 'delta', id: entry.id, kind: 'reasoning', field: 'text', delta: chunk });
        return;
      }
      if (deltaType === 'text_delta') {
        const chunk = asText(delta.text);
        if (!chunk) return;
        let entry = turn.streamBlocks.get(index);
        if (!entry || entry.kind !== 'message') {
          this.closeActiveThought(turn);
          const id = `msg:${turn.turnId}:${++turn.textSeg}`;
          entry = { kind: 'message', id, closed: false };
          turn.streamBlocks.set(index, entry);
          turn.activeMessageId = id;
          this.recordStreamedBlock(turn, 'text', id);
        }
        turn.messages.set(entry.id, (turn.messages.get(entry.id) ?? '') + chunk);
        turn.lastMessage = entry.id;
        this.append(chunk);
        this.timeline(turn, { type: 'delta', id: entry.id, kind: 'message', field: 'text', delta: chunk });
        return;
      }
      if (deltaType === 'input_json_delta') {
        const partial = asText(delta.partial_json);
        const entry = turn.streamBlocks.get(index);
        if (entry?.kind === 'tool' && partial && !entry.jsonTruncated) {
          const nextLen = (entry.jsonBuf?.length ?? 0) + partial.length;
          if (nextLen > MAX_TOOL_JSON_BUF) entry.jsonTruncated = true;
          else entry.jsonBuf = (entry.jsonBuf ?? '') + partial;
        }
      }
      return;
    }

    if (eventType === 'content_block_stop') {
      const index = typeof event.index === 'number' ? event.index : 0;
      const entry = turn.streamBlocks.get(index);
      if (!entry || entry.closed) return;
      entry.closed = true;
      if (entry.kind === 'reasoning') {
        this.timeline(turn, { type: 'item', item: { id: entry.id, kind: 'reasoning', status: 'completed', completedAt: Date.now() } });
        if (turn.activeThoughtId === entry.id) turn.activeThoughtId = null;
      } else if (entry.kind === 'message') {
        if (turn.messages.has(entry.id)) {
          this.timeline(turn, { type: 'item', item: { id: entry.id, kind: 'message', status: 'completed', completedAt: Date.now() } });
        }
        if (turn.activeMessageId === entry.id) turn.activeMessageId = null;
      } else if (entry.kind === 'tool' && entry.toolId && entry.toolName && !turn.tools.has(entry.toolId) && !entry.jsonTruncated) {
        // Fallback when a stream omits the companion `assistant` frame after tool input finishes.
        // Never emit truncated/unparseable JSON or a pathless edit tool here: WorkerTimeline locks
        // item.kind on first upsert, so the companion `assistant` frame must supply the real input.
        let parsedInput: unknown = {};
        let valid = true;
        if (entry.jsonBuf) {
          try {
            parsedInput = JSON.parse(entry.jsonBuf);
          } catch {
            valid = false;
          }
        }
        if (valid) {
          const parsedObj = asObject(parsedInput);
          const editMissingPath = isClaudeFileEditTool(entry.toolName) &&
            !(asNonEmptyText(parsedObj.file_path) ?? asNonEmptyText(parsedObj.notebook_path) ?? asNonEmptyText(parsedObj.path));
          if (!editMissingPath) {
            this.emitToolUse(turn, entry.toolId, entry.toolName, parsedInput);
          }
        }
      }
      return;
    }

    if (eventType === 'message_delta') {
      const usage = normalizeClaudeUsage(event.usage);
      if (usage) {
        turn.usage = usage;
        this.timeline(turn, { type: 'usage', usage });
      }
      return;
    }

    if (eventType === 'message_stop') {
      this.closeOpenStreams(turn);
    }
  }

  private recordStreamedBlock(turn: ClaudeTurn, kind: 'text' | 'think', id: string): void {
    const key = turn.streamMsgId ?? '__current__';
    let entry = turn.streamedByMsg.get(key);
    if (!entry) {
      entry = { textIds: [], thinkIds: [] };
      turn.streamedByMsg.set(key, entry);
    }
    if (kind === 'text') entry.textIds.push(id);
    else entry.thinkIds.push(id);
  }

  private claimStreamedBlock(turn: ClaudeTurn, msgId: string | null, kind: 'text' | 'think'): string | null {
    const queue = (msgId ? turn.streamedByMsg.get(msgId) : undefined) ?? turn.streamedByMsg.get('__current__');
    if (!queue) return null;
    const id = kind === 'text' ? queue.textIds.shift() : queue.thinkIds.shift();
    return id ?? null;
  }

  private markStreamBlockClosed(turn: ClaudeTurn, id: string): void {
    for (const entry of turn.streamBlocks.values()) {
      if (entry.id === id) entry.closed = true;
    }
    if (turn.activeMessageId === id) turn.activeMessageId = null;
    if (turn.activeThoughtId === id) turn.activeThoughtId = null;
  }

  // --- Assistant & User (Tool Result) Frames ---

  private handleAssistant(turn: ClaudeTurn, record: JsonlRecord): void {
    const parentToolUseId = asNonEmptyText(record.parent_tool_use_id);
    const message = asObject(record.message);
    const content = asArray(message.content).map(asObject);

    // Subagent activity updates the parent Task/Agent tool call's progress line instead of polluting root prose.
    if (parentToolUseId) {
      const parent = turn.tools.get(parentToolUseId);
      if (parent && parent.itemKind === 'tool_call') {
        const subTool = content.find((block) => block.type === 'tool_use' && typeof block.name === 'string');
        if (subTool) {
          this.timeline(turn, {
            type: 'item',
            item: { id: `tool:${parentToolUseId}`, kind: 'tool_call', progress: `子代理调用 ${subTool.name as string}` },
          });
        }
      }
      return;
    }

    if (isClaudeSyntheticNoResponse(record)) return;
    this.checkRoomReply(turn, message.model);
    turn.roomModelReported = !!asNonEmptyText(message.model);

    const msgId = asNonEmptyText(message.id) ?? null;
    const apiError = asNonEmptyText(record.error) ?? asNonEmptyText(record.api_error);
    if (record.is_api_error_message === true || record.isApiErrorMessage === true) {
      const errorText = content
        .filter((block) => block.type === 'text' && typeof block.text === 'string')
        .map((block) => (block.text as string).trim())
        .filter(Boolean)
        .join('\n');
      turn.lastError = errorText || apiError || turn.lastError;
      return;
    }
    if (apiError) {
      turn.lastError = apiError;
    }

    const usage = normalizeClaudeUsage(message.usage);
    if (usage) {
      turn.usage = usage;
      this.timeline(turn, { type: 'usage', usage });
      this.emitContextUsage(usage);
    }

    for (const block of content) {
      const blockType = asText(block.type);
      if (blockType === 'thinking') {
        const thinking = asText(block.thinking) ?? '';
        const claimed = this.claimStreamedBlock(turn, msgId, 'think');
        if (claimed) {
          this.markStreamBlockClosed(turn, claimed);
          this.timeline(turn, {
            type: 'item',
            item: { id: claimed, kind: 'reasoning', status: 'completed', ...(thinking ? { text: thinking } : {}), completedAt: Date.now() },
          });
        } else if (thinking) {
          const id = `think:${turn.turnId}:${++turn.thinkSeg}`;
          this.timeline(turn, {
            type: 'item',
            item: { id, kind: 'reasoning', status: 'completed', text: thinking, completedAt: Date.now() },
          });
        }
        continue;
      }

      if (blockType === 'text') {
        const value = asText(block.text) ?? '';
        const claimed = this.claimStreamedBlock(turn, msgId, 'text');
        if (claimed) {
          this.markStreamBlockClosed(turn, claimed);
          const hadStreamed = turn.messages.has(claimed);
          if (value) {
            if (!hadStreamed) this.append(value);
            turn.messages.set(claimed, value);
            turn.lastMessage = claimed;
          }
          if (value || hadStreamed) {
            this.timeline(turn, {
              type: 'item',
              item: { id: claimed, kind: 'message', role: 'assistant', status: 'completed', ...(value ? { text: value } : {}), completedAt: Date.now() },
            });
          }
        } else if (value) {
          const id = `msg:${turn.turnId}:${++turn.textSeg}`;
          turn.messages.set(id, value);
          turn.lastMessage = id;
          this.append(value);
          this.timeline(turn, {
            type: 'item',
            item: { id, kind: 'message', role: 'assistant', status: 'completed', text: value, completedAt: Date.now() },
          });
        }
        continue;
      }

      if (blockType === 'tool_use' || blockType === 'server_tool_use') {
        const toolId = asNonEmptyText(block.id);
        const toolName = asNonEmptyText(block.name);
        if (toolId && toolName) {
          this.closeOpenStreams(turn);
          this.emitToolUse(turn, toolId, toolName, block.input ?? {});
        }
        continue;
      }

      if (isClaudeToolResultBlock(block)) {
        this.applyToolResultBlock(turn, block, record.tool_use_result);
      }
    }
  }

  private emitToolUse(turn: ClaudeTurn, toolId: string, toolName: string, input: unknown): void {
    const { tracked, event } = translateClaudeToolStart(turn.turnId, toolId, toolName, input);
    turn.tools.set(toolId, tracked);
    if (event) this.timeline(turn, event);
  }

  private applyToolResultBlock(turn: ClaudeTurn, block: Obj, toolUseResult: unknown): void {
    const toolUseId = asNonEmptyText(block.tool_use_id);
    if (!toolUseId) return;
    this.sawEvidence(turn);
    const tracked = turn.tools.get(toolUseId) ?? {
      id: toolUseId,
      name: 'tool',
      input: {},
      itemKind: 'tool_call' as const,
    };
    const event = translateClaudeToolResult(
      turn.turnId,
      tracked,
      block.content,
      isClaudeToolResultError(block),
      toolUseResult,
      turn.declinedTools.has(toolUseId),
      Date.now(),
    );
    if (event) this.timeline(turn, event);
    turn.tools.delete(toolUseId);
  }

  private handleUser(turn: ClaudeTurn, record: JsonlRecord): void {
    if (record.uuid === turn.userMessageUuid) this.sawEvidence(turn);
    // Skip replayed user prompts; inspect remaining frames (including synthetic tool_results) for tool outputs only.
    if (record.isReplay === true) return;
    if (asNonEmptyText(record.parent_tool_use_id)) return;
    const message = asObject(record.message);
    const content = asArray(message.content).map(asObject);
    for (const block of content) {
      if (!isClaudeToolResultBlock(block)) continue;
      this.applyToolResultBlock(turn, block, record.tool_use_result);
    }
  }

  // --- Result & Turn Settlement ---

  private handleResult(turn: ClaudeTurn, record: JsonlRecord): void {
    // Subagent results never settle the root turn.
    if (asNonEmptyText(record.parent_tool_use_id)) return;
    this.closeOpenStreams(turn);

    const usage = normalizeClaudeUsage(record.usage) ?? turn.usage;
    if (usage) {
      turn.usage = usage;
      this.timeline(turn, { type: 'usage', usage });
    }
    // `result.usage` sums every call of the turn; only its per-model `contextWindow` is used here.
    const window = claudeResultContextWindow(record.modelUsage);
    if (window && window !== this.contextWindow) {
      this.contextWindow = window;
      if (this.lastCallUsage) this.emitContextUsage(this.lastCallUsage);
    }

    const terminalReason = asNonEmptyText(record.terminal_reason);
    const aborted = Boolean(terminalReason && ABORTED_TERMINAL_REASONS.has(terminalReason));
    this.checkRoomReply(turn, record.model);
    if (turn.roomModel && !turn.modelConflict && !turn.roomModelReported && !asNonEmptyText(record.model))
      this.timeline(turn, { type: 'notice', level: 'warning', text: 'Claude Code 根回复缺少模型，执行型号未验。' });
    const unbound = this.roomPolicy && !turn.command && !this.roomReplies.confirmed;
    const isError = unbound || turn.modelConflict || record.is_error === true || (typeof record.subtype === 'string' && record.subtype.startsWith('error'));

    const stopReason = aborted || turn.cancelRequested
      ? 'interrupted'
      : isError
        ? 'failed'
        : 'completed';
    const error = unbound ? unboundRoomReply : turn.modelConflict ? 'Claude Code 根回复中的模型与选择不一致。'
      : stopReason === 'failed' ? describeClaudeResultError(record, turn.lastError) : null;

    const resultText = asText(record.result) ?? '';
    let finalText = turn.lastMessage ? (turn.messages.get(turn.lastMessage) ?? '') : '';
    if (turn.command === 'compact' && stopReason === 'completed' && !turn.compactNoticeSeen) {
      turn.compactNoticeSeen = true;
      this.timeline(turn, {
        type: 'notice',
        id: `compact:${turn.turnId}`,
        level: 'info',
        text: resultText.trim() || '上下文已压缩',
      });
    } else if (!unbound && !finalText && resultText) {
      finalText = resultText;
      // Show a final result string when Claude produced no assistant text block (e.g. a local command).
      if (stopReason === 'completed' && turn.command !== 'compact') {
        const id = `msg:${turn.turnId}:${++turn.textSeg}`;
        turn.messages.set(id, resultText);
        turn.lastMessage = id;
        this.append(resultText);
        this.timeline(turn, {
          type: 'item',
          item: { id, kind: 'message', role: 'assistant', status: 'completed', text: resultText, completedAt: Date.now() },
        });
      }
    }

    // Abort any still-pending control requests so they cannot write stale replies after the turn settles.
    for (const controller of this.pendingControls.values()) controller.abort();
    this.pendingControls.clear();
    this.dropTurn(turn);
    this.events.onTurnCompleted(turn.turnKey, {
      turnId: turn.turnId,
      stopReason,
      finalText: turn.modelConflict || unbound ? '' : this.redact(finalText),
      diff: null,
      usage,
      error: error === null ? null : this.redact(error),
    });
  }

  // --- Inbound Control Requests (Permissions & AskUserQuestion) ---

  private async handleControlRequest(record: JsonlRecord): Promise<void> {
    const requestId = asNonEmptyText(record.request_id);
    const req = asObject(record.request);
    const subtype = asNonEmptyText(req.subtype);
    if (!requestId || !subtype) return;

    // Per Claude Code wire contract: a host must not answer an undeclared request_user_dialog.
    if (subtype === 'request_user_dialog') return;

    const cancel = new AbortController();
    this.pendingControls.set(requestId, cancel);
    const signal = AbortSignal.any([this.disconnect.signal, cancel.signal]);
    try {
      let response: Obj | null;
      if (subtype === 'can_use_tool') {
        response = await this.handleCanUseTool(req, signal);
      } else if (subtype === 'elicitation') {
        response = { action: 'decline' };
      } else if (subtype === 'hook_callback') {
        if (req.callback_id === STEER_HOOK) {
          await this.respondSteerHook(requestId, req, signal);
          return;
        }
        response = this.handleHookCallback(req);
      } else {
        await this.writeControlError(requestId, `Unsupported Claude control request subtype: ${subtype}`);
        return;
      }
      if (this.disconnected || cancel.signal.aborted || response === null) return;
      await this.rpc.write({
        type: 'control_response',
        response: { subtype: 'success', request_id: requestId, response },
      }).catch(() => {});
    } catch (error) {
      if (this.disconnected || cancel.signal.aborted) return;
      await this.writeControlError(requestId, describe(error));
    } finally {
      if (this.pendingControls.get(requestId) === cancel) this.pendingControls.delete(requestId);
    }
  }

  private async respondSteerHook(requestId: string, req: Obj, signal: AbortSignal): Promise<void> {
    const input = asObject(req.input);
    const event = input.hook_event_name;
    const turn = this.active;
    const pending = turn?.steer;
    const deliver = pending && !signal.aborted && this.alive && !turn.cancelRequested &&
      !input.agent_id && (!input.session_id || input.session_id === this.claudeSessionId) &&
      (event === 'Stop' || event === 'PostToolUse');
    let response: Obj = {};
    if (deliver) {
      delete turn.steer;
      const guidance = `Additional instruction from the user for this turn:\n${pending.text}`;
      response = event === 'Stop' ? { decision: 'block', reason: guidance }
        : { hookSpecificOutput: { hookEventName: event, additionalContext: guidance } };
    }
    try {
      await this.rpc.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
    } catch {
      if (deliver) pending.settle('无法确认 Claude 是否收到引导，未自动重发', 'unknown');
      return;
    }
    if (deliver) {
      if (signal.aborted) { pending.settle('无法确认 Claude 是否收到引导，未自动重发', 'unknown'); return; }
      if (this.active === turn) this.timeline(turn, { type: 'item', item: {
        id: `steer-${randomUUID()}`, kind: 'message', role: 'user', text: pending.text, status: 'completed',
      } });
      pending.settle();
    }
  }

  private handleHookCallback(req: Obj): Obj {
    if(this.roomPolicy && req.callback_id==='aha-room-boundary'){
      const hook=asObject(req.input);
      const allowed=!!this.active&&!this.stopping&&roomToolAllowed('claude',this.roomPolicy,this.openCwd,
        asNonEmptyText(hook.cwd)??undefined,asText(hook.tool_name)??'',asObject(hook.tool_input),this.roomRoot,this.ahaMcp?.approvedTools,
        this.roomInteractive ? this.effectivePermission : undefined);
      if (allowed && this.roomInteractive && !asText(hook.tool_name)?.startsWith('mcp__aha__')) {
        // A hook 'allow' would bypass native default/auto review entirely.
        if (this.effectivePermission.permissionMode === 'ask' &&
            ['Bash', 'Write', 'Edit', 'MultiEdit'].includes(asText(hook.tool_name) ?? ''))
          return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' } };
        return {};
      }
      return {hookSpecificOutput:{hookEventName:'PreToolUse',permissionDecision:allowed?'allow':'deny',
        permissionDecisionReason:allowed?'Room workspace tool':roomToolDenial(this.roomRoot)}};
    }
    if (req.callback_id === 'aha-worker-boundary' && this.scope === 'sandboxed-worker') {
      const hook = asObject(req.input);
      const toolName = asText(hook.tool_name) ?? '';
      if (parseAhaMcpToolName(toolName)) return {};
      const input = asObject(hook.tool_input);
      const reason = this.events.hardBoundaryChecker?.({
        toolName, cwd: asNonEmptyText(hook.cwd) ?? undefined, ...claudePolicyFacts(toolName, input),
        dangerouslyDisableSandbox: input.dangerouslyDisableSandbox === true,
      });
      if (reason) {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
          },
        };
      }
      if (/^mcp(?:__|\/)/i.test(toolName)) {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'ask',
            permissionDecisionReason: 'External MCP tools require host permission check.',
          },
        };
      }
      return {};
    }
    if (req.callback_id === CLAUDE_AHA_MCP_HOOK_ID) {
      const toolName = asNonEmptyText(asObject(req.input).tool_name) ?? '';
      const decision = this.ahaDecision(toolName);
      // "ask" falls through to can_use_tool, which puts the call to the person; so does any call
      // only the person may answer.
      if (decision !== 'allow' && decision !== 'deny') return {};
      if (decision === 'allow' && claudeRequestRequiresPerson(toolName, asObject(req.input))) return {};
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: decision,
          permissionDecisionReason: decision === 'allow'
            ? 'AhaStudio orchestration tool for this role.'
            : AHA_TOOL_DENIED,
        },
      };
    }
    if (req.callback_id === CLAUDE_READ_ONLY_HOOK_ID && this.plan.readOnlyGuard) {
      const hookInput = asObject(req.input);
      const toolName = asNonEmptyText(hookInput.tool_name) ?? '';
      if (isShellPermissionTool(toolName)) {
        // A worker's shell command is decided by the host's read-only rules in can_use_tool; the
        // ask keeps the person's own Claude allow rules from running it first. Direct sessions
        // pass whitelisted read-only commands through to Claude's own plan mode, while denying
        // mutating commands even if `~/.claude/settings.json` has `permissions.allow` for Bash.
        if (this.scope !== 'sandboxed-worker') {
          const toolInput = asObject(hookInput.tool_input);
          const verdict = evaluatePermissionRequest(
            { toolName, cwd: asNonEmptyText(hookInput.cwd) ?? undefined, ...claudePolicyFacts(toolName, toolInput) },
            { settings: { ...DEFAULT_PERMISSION_POLICY, whitelistReadOnly: true }, worktreePath: this.openCwd, verificationCommands: [] },
          );
          if (verdict.decision === 'allow') return {};
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason: 'Read-only mode: mutating shell commands are not allowed.',
            },
          };
        }
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'ask',
            permissionDecisionReason: 'Read-only mode: AhaStudio checks this command.',
          },
        };
      }
      const turn = this.active;
      const toolUseId = asNonEmptyText(req.tool_use_id);
      if (turn) {
        if (toolUseId) turn.declinedTools.add(toolUseId);
        this.timeline(turn, { type: 'notice', level: 'warning', text: '只读模式：已拒绝一次文件写入或退出规划操作' });
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: 'Read-only mode: file modifications are not allowed.',
        },
      };
    }
    return {};
  }

  private async writeControlError(requestId: string, error: string): Promise<void> {
    if (this.disconnected) return;
    await this.rpc.write({
      type: 'control_response',
      response: { subtype: 'error', request_id: requestId, error },
    }).catch(() => {});
  }

  private async handleCanUseTool(req: Obj, signal: AbortSignal): Promise<Obj | null> {
    const toolName = asNonEmptyText(req.tool_name) ?? 'tool';
    const input = asObject(req.input);
    const toolUseId = asNonEmptyText(req.tool_use_id) ?? '';
    const turn = this.active;
    if (!turn || this.stopping) {
      return { behavior: 'deny', message: 'Session is closing.', ...(toolUseId ? { toolUseID: toolUseId } : {}) };
    }
    this.sawEvidence(turn);

    if (this.roomPolicy) {
      if (!roomToolAllowed('claude', this.roomPolicy, this.openCwd, asNonEmptyText(req.cwd) ?? undefined,
          toolName, input, this.roomRoot, this.ahaMcp?.approvedTools, this.roomInteractive ? this.effectivePermission : undefined))
        return { behavior: 'deny', message: roomToolDenial(this.roomRoot) };
      if (!this.roomInteractive || toolName.startsWith('mcp__aha__')) return { behavior: 'allow', updatedInput: input };
    }
    // Plane-approved tools need no driver prompt, including in read-only mode.
    // Other Aha tools go to the person in every tier but full-auto, which refuses them.
    // A request only the person may answer skips every allowlist below and goes to the person.
    const personOnly = claudeRequestRequiresPerson(toolName, req);
    const ahaRule = this.ahaDecision(toolName);
    const aha = personOnly && ahaRule === 'allow' ? 'ask' : ahaRule;
    // A worker's sandbox bypass is a hard boundary: no allow path below may answer it.
    const workerSandboxBypass = this.scope === 'sandboxed-worker' && input.dangerouslyDisableSandbox === true;
    if (aha === 'allow' && !workerSandboxBypass) {
      return { behavior: 'allow', updatedInput: input, ...(toolUseId ? { toolUseID: toolUseId } : {}) };
    }
    if (aha === 'deny') {
      if (toolUseId) turn.declinedTools.add(toolUseId);
      return { behavior: 'deny', message: AHA_TOOL_DENIED, ...(toolUseId ? { toolUseID: toolUseId } : {}) };
    }

    // AskUserQuestion always asks the person regardless of permission tier.
        if (toolName === 'AskUserQuestion') {
      const parsed = parseClaudeAskUserQuestion(input);
      if (parsed) {
        let answers: Record<string, string[]> | null = null;
        let declineReason: string | undefined;
        try {
          const response = await this.events.onRequest(turn.turnKey, {
            kind: 'question',
            method: 'claude/AskUserQuestion',
            toolInput: '',
            questions: redactAgentQuestions(parsed.questions, this.secrets),
            signal,
          });
          answers = 'answers' in response ? response.answers : null;
          declineReason = 'decision' in response ? response.reason : undefined;
        } catch {
          answers = null;
        }
        if (signal.aborted || this.disconnected) return null;
        if (!answers && toolUseId) turn.declinedTools.add(toolUseId);
        return parsed.reply(answers, toolUseId, declineReason);
      }
    }

    // Read-only denies any action that asks for write/execution approval — except a worker's
    // shell command, which continues to the host read-only rules (whitelisted reads may pass).
    if (this.plan.readOnlyGuard && aha !== 'ask' && !(this.scope === 'sandboxed-worker' && isShellPermissionTool(toolName))) {
      if (toolUseId) turn.declinedTools.add(toolUseId);
      this.timeline(turn, { type: 'notice', level: 'warning', text: '只读模式：已拒绝一次需要授权的操作' });
      return {
        behavior: 'deny',
        message: 'Read-only mode: this action is not allowed.',
        ...(toolUseId ? { toolUseID: toolUseId } : {}),
      };
    }

    // Full-auto approves ordinary tool permissions automatically, never questions, plan/person-only
    // prompts, or a worker's sandbox bypass (the shared worker policy hard-declines that below).
    if (this.plan.hostAutoAllow && aha === null && !personOnly && !workerSandboxBypass) {
      return {
        behavior: 'allow',
        updatedInput: input,
        ...(toolUseId ? { toolUseID: toolUseId } : {}),
      };
    }

    let response: AgentRuntimeResponse;
    try {
      const message = formatClaudeApprovalMessage(req);
      const presentation = claudeApprovalPresentation(toolName, input, req);
      const redactField = (value: string | undefined) => (value === undefined ? {} : { value: this.redact(value) });
      response = await this.events.onRequest(turn.turnKey, {
        kind: 'approval',
        method: `claude/${toolName}`,
        toolInput: this.redact(formatClaudeApprovalInput(toolName, input, req)),
        ...claudePolicyFacts(toolName, input),
        ...(message ? { message: this.redact(message) } : {}),
        ...Object.fromEntries((['displayName', 'description', 'decisionReason', 'blockedPath', 'matchedAskRule'] as const)
          .flatMap((key) => { const field = redactField(presentation[key]); return 'value' in field ? [[key, field.value]] : []; })),
        ...(presentation.paths ? { paths: presentation.paths.map((path) => this.redact(path)) } : {}),
        ...(presentation.dangerouslyDisableSandbox ? { dangerouslyDisableSandbox: true } : {}),
        ...(presentation.personOnly ? { personOnly: true } : {}),
        signal,
      });
    } catch {
      if (signal.aborted || this.disconnected) return null;
      if (toolUseId) turn.declinedTools.add(toolUseId);
      return { behavior: 'deny', message: 'User denied this action.', ...(toolUseId ? { toolUseID: toolUseId } : {}) };
    }
    if (signal.aborted || this.disconnected) return null;
    if ('decision' in response && response.decision === 'accept' && !workerSandboxBypass) {
      if (toolName === 'ExitPlanMode') this.restoreBuildMode();
      return {
        behavior: 'allow',
        updatedInput: input,
        ...(toolUseId ? { toolUseID: toolUseId } : {}),
      };
    }
    if (toolUseId) turn.declinedTools.add(toolUseId);
    const denial = toolName === 'ExitPlanMode'
      ? 'The user asked you to keep planning. Revise the plan and call ExitPlanMode again.'
      : 'decision' in response && response.reason ? response.reason : 'User denied this action.';
    return {
      behavior: 'deny',
      message: denial,
      ...(toolUseId ? { toolUseID: toolUseId } : {}),
    };
  }

  // --- Helpers & Teardown ---

  private sawEvidence(turn: ClaudeTurn): void {
    if (turn.evidence) return;
    turn.evidence = true;
    this.emitTurnStarted(turn);
    turn.onEvidence?.();
  }

  private emitTurnStarted(turn: ClaudeTurn): void {
    if (turn.started) return;
    turn.started = true;
    this.timeline(turn, { type: 'turn_started', turnId: turn.turnId });
    this.events.onTurnStarted(turn.turnKey);
  }

  private closeActiveThought(turn: ClaudeTurn): void {
    if (!turn.activeThoughtId) return;
    const id = turn.activeThoughtId;
    this.markStreamBlockClosed(turn, id);
    this.timeline(turn, { type: 'item', item: { id, kind: 'reasoning', status: 'completed', completedAt: Date.now() } });
  }

  private closeActiveText(turn: ClaudeTurn): void {
    if (!turn.activeMessageId) return;
    const id = turn.activeMessageId;
    this.markStreamBlockClosed(turn, id);
    if (turn.messages.has(id)) {
      this.timeline(turn, { type: 'item', item: { id, kind: 'message', status: 'completed', completedAt: Date.now() } });
    }
  }

  private closeOpenStreams(turn: ClaudeTurn): void {
    this.closeActiveThought(turn);
    this.closeActiveText(turn);
  }

  private dropTurn(turn: ClaudeTurn): void {
    turn.steer?.settle('本轮已结束，引导未发送');
    if (this.active === turn) this.active = null;
    if (this.outputTurnKey === turn.turnKey) this.outputBuffer.settle();
    turn.onEvidence = null;
    turn.finish();
  }

  private transportLost(reason: string, exitCode: number | null = null): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.disconnect.abort();
    for (const controller of this.pendingControls.values()) controller.abort();
    this.pendingControls.clear();
    this.rpc.close(new JsonlRpcClosedError(reason));
    if (this.active) this.dropTurn(this.active);
    try {
      this.events.onExit(this.proc.withStderr(this.redact(reason), (text) => this.redact(text)), exitCode);
    } finally {
      void this.close();
    }
  }

  /** One root model call's usage is the window's occupancy (input incl. cache + output). */
  private emitContextUsage(usage: Record<string, number>): void {
    this.lastCallUsage = usage;
    try {
      this.events.onContextUsage?.({ usage, contextWindow: this.contextWindow });
    } catch (error) {
      console.warn('[agent-drivers] Claude Code context usage listener failed:', error);
    }
  }

  private timeline(turn: ClaudeTurn, event: WorkerTimelineEvent): void {
    try {
      this.events.onTimeline?.(turn.turnKey, redactTimelineEvent(event, this.secrets));
    } catch (error) {
      console.warn('[agent-drivers] Claude Code timeline listener failed:', error);
    }
  }

  private append(chunk: string): void {
    this.outputBuffer.append(chunk);
  }
}

/** The largest `contextWindow` Claude Code reports across `result.modelUsage` entries, if any. */
function claudeResultContextWindow(modelUsage: unknown): number | null {
  let window: number | null = null;
  for (const entry of Object.values(asObject(modelUsage))) {
    const value = asObject(entry).contextWindow;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) window = Math.max(window ?? 0, value);
  }
  return window;
}

function describe(error: unknown): string {
  if (error instanceof JsonlRpcError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
