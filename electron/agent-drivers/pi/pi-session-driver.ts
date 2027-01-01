// Pi's native JSON-lines RPC (`pi --mode rpc`) as an AhaStudio session driver.
// Adapted from Orca (MIT, Copyright (c) 2026 Lovecast Inc.):
// - src/main/pi/rpc/rpc-protocol.ts, rpc-messages.ts, rpc-turns.ts, rpc-extension-dialogs.ts
// - src/main/pi/rpc/launch/rpc-launch.ts, src/main/pi/rpc/rpc-compaction.ts
import { RoomReplies, unboundRoomReply } from '../room-reply.js';
import { ROOM_PI_READ_TOOLS, roomToolAllowed, roomToolDenial } from '../room-tools.js';
import { readFileSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, extname } from 'node:path';
import type {
  AgentOutputSlice, AgentQuestion, AgentRuntimeResponse, AgentSessionDriver, RoomRootBinding, AgentSessionEvents, AgentSessionPolicy,
  AgentTurnAttachment, DriverPermissionInput, PermissionApplyResult, TurnDelivery,
} from '../../orchestration/agent-session-driver.js';
import { DriverSteerError, validateAhaMcpTools } from '../../orchestration/agent-session-driver.js';
import {
  DRIVER_PERMISSION_SUPPORT, clampPermissionChoice, effectivePermissionState, permissionStateFrom, toLegacySessionPolicy,
  type AgentPermissionState, type ClampedPermission, type EffectivePermissionState, type PermissionExecutionScope,
} from '../../orchestration/agent-permissions.js';
import type { CodexModelOption } from '../../orchestration/codex-catalog.js';
import { AHA_TOOL_DENIED, ahaToolDecision, parseAhaMcpToolName } from '../../orchestration/headless-workers.js';
import {
  confinedWriteProblem, evaluatePermissionRequest, isFileWritePermissionTool, isShellPermissionTool,
  type PermissionPolicySettings, type PermissionRequestFacts,
} from '../../orchestration/permission-policy.js';
import type { WorkerTimelineEvent } from '../../orchestration/worker-timeline.js';
import { AgentProcessHandle, type AgentChild } from '../agent-process.js';
import { driverCapabilities } from '../driver-capabilities.js';
import { RedactedOutputBuffer, redactAgentQuestions, redactSecrets, redactTimelineEvent } from '../secret-redaction.js';
import {
  JsonlRpc, JsonlRpcClosedError, JsonlRpcError, JsonlRpcWriteError, TYPED_COMMAND_ENVELOPE, type JsonlRecord,
} from '../jsonl-rpc.js';
import type { PiBridgeGateRequest, PiBridgeGateResponse, PiBridgeReadyPayload } from './pi-aha-bridge.js';

export const PI_READ_TOOLS = ROOM_PI_READ_TOOLS;
const PI_READ_TOOL_SET = new Set<string>(PI_READ_TOOLS);
export const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

const DIRECT_READ_ONLY_POLICY: PermissionPolicySettings = {
  whitelistReadOnly: true,
  whitelistVerification: false,
  unattended: false,
  autoDenyAlertThreshold: 3,
};

const BRIDGE_HANDSHAKE_WAIT_MS = 1_500;
const PATH_INPUT_KEYS = ['path', 'file_path', 'filePath', 'notebook_path', 'directory', 'dir_path', 'absolute_path'] as const;

/** The levels a model accepts: its `thinkingLevelMap` entries Pi maps to something, plus off. */
export function piModelEfforts(model: Record<string, unknown>): string[] {
  if (model.reasoning !== true) return [];
  const map = model.thinkingLevelMap && typeof model.thinkingLevelMap === 'object' ? model.thinkingLevelMap as Record<string, unknown> : null;
  if (!map) return [...PI_THINKING_LEVELS];
  return ['off', ...Object.entries(map).filter(([, value]) => value !== null && value !== undefined).map(([key]) => key)];
}
const OUTPUT_LIMIT = 512 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {});
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const nonEmpty = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value : undefined);

/** Clamps a requested permission state to what Pi enforces in `scope` (`own` is never allowed for workers). */
export function piPermission(
  input: { policy?: unknown; permission?: AgentPermissionState | null },
  scope: PermissionExecutionScope = 'direct',
): ClampedPermission {
  return clampPermissionChoice(DRIVER_PERMISSION_SUPPORT.pi, permissionStateFrom(input), scope);
}

export interface PiRpcArgsOptions {
  roomPolicy?:'workspace-write'|'read-only';
  policy: AgentSessionPolicy;
  permission?: AgentPermissionState;
  executionScope?: PermissionExecutionScope;
  sessionFile?: string;
  bridgeExtensionPath?: string;
  hasAhaTools?: boolean;
  roomCoordinator?: boolean;
  appendSystemPromptFile?: string;
}

/**
 * `pi --mode rpc` arguments:
 * - Sandboxed workers isolate from user/project extensions and external MCP servers (`--no-extensions --no-approve --no-mcp`),
 *   loading only AhaStudio's bridge extension via `-e`.
 * - Read-only sessions restrict Pi to its built-in read tools (plus `mcp__aha__*` when Aha tools are mounted) with `--no-mcp`.
 */
export function piRpcArgs(options: PiRpcArgsOptions): string[] {
  const scope = options.executionScope ?? 'direct';
  const readOnly = options.roomPolicy === 'read-only' || piPermission(options, scope).state.readOnly;
  const worker = scope === 'sandboxed-worker'||!!options.roomPolicy;
  const allowMcp = options.hasAhaTools && (!options.roomPolicy || options.roomCoordinator);
  const readTools = allowMcp ? [...PI_READ_TOOLS, 'mcp__aha__*'].join(',') : PI_READ_TOOLS.join(',');
  return [
    '--mode', 'rpc',
    ...(worker ? ['--no-extensions', '--no-approve', '--no-mcp'] : []),
    ...(options.roomPolicy==='workspace-write'?['--tools','read,grep,find,ls,edit,write' + (options.permission ? ',bash' : '') + (allowMcp ? ',mcp__aha__*' : '')]:[]),
    ...(readOnly ? ['--tools', readTools, ...(worker ? [] : ['--no-mcp'])] : []),
    ...(options.bridgeExtensionPath ? ['--extension', options.bridgeExtensionPath] : []),
    ...(options.appendSystemPromptFile ? ['--append-system-prompt', options.appendSystemPromptFile] : []),
    ...(options.sessionFile ? ['--session', options.sessionFile] : []),
  ];
}

function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice('mcp__'.length);
  const sep = rest.indexOf('__');
  if (sep <= 0) return null;
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) || rest };
}

function piPolicyFacts(
  toolName: string, input: Record<string, unknown>, fallbackCwd: string | null,
): { facts: PermissionRequestFacts; displayInput: string } {
  const lower = toolName.trim().toLowerCase();
  const cwd = nonEmpty(input.cwd) ?? nonEmpty(input.Cwd) ?? fallbackCwd ?? undefined;
  const command = (isShellPermissionTool(toolName) || lower === 'bash' || lower === 'powershell')
    ? nonEmpty(input.command) ?? nonEmpty(input.CommandLine) ?? nonEmpty(input.cmd)
    : undefined;
  const paths = PATH_INPUT_KEYS.map((key) => nonEmpty(input[key])).filter((v): v is string => Boolean(v));
  if ((lower === 'find' || lower === 'glob') && nonEmpty(input.pattern)) paths.push(input.pattern as string);
  const uniquePaths = [...new Set(paths)];
  const facts: PermissionRequestFacts = {
    toolName,
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    ...(uniquePaths.length ? { paths: uniquePaths } : {}),
  };
  const displayInput = command
    ?? (uniquePaths.length ? uniquePaths.join(', ') : null)
    ?? (Object.keys(input).length ? JSON.stringify(input).slice(0, 400) : toolName);
  return { facts, displayInput };
}

export interface PiDriverOptions {
  policy: AgentSessionPolicy;
  permission?: AgentPermissionState;
  executionScope?: PermissionExecutionScope;
  requestTimeoutMs?: number;
  /** Per-process sentinel authenticating bridge `setStatus` and `tool_call` gate RPC messages. */
  bridgeSentinel?: string;
  /** Mounted Aha tool surface with readiness check and per-role approval rules. */
  ahaMcp?: {
    role: 'coordinator' | 'worker';
    requiredTool: string | null;
    warmTool?: string | null;
    approvedTools: readonly string[];
  };
  /** Secret tokens redacted from output buffers, timelines, questions, and errors. */
  secrets?: readonly string[];
  /** Ephemeral files (e.g. appended system prompt) unlinked once the driver closes. */
  cleanupFiles?: readonly string[];
}

interface PiTurn {
  roomModel?: string;
  roomModelReported?: boolean;
  roomLevel?: string;
  modelConflict?: boolean;
  turnKey: string;
  turnId: string;
  ordinal: number;
  streamed: Set<string>;
  messages: Map<string, string>;
  lastMessage: string | null;
  usage: Record<string, number>;
  failure: string | null;
  stopped: boolean;
  command: 'compact' | null;
  steer?: { text: string; observed: (accepted: boolean) => void };
  abort: AbortController;
  idle: Promise<void>;
  finish: () => void;
}

/** One Pi conversation, stored by Pi in its own session file. */
export class PiSessionDriver implements AgentSessionDriver {
  readonly provider = 'pi' as const;
  readonly capabilities = { resume: true, steer: driverCapabilities('pi').supportsSteer, policies: driverCapabilities('pi').policies };
  private readonly rpc: JsonlRpc;
  private readonly proc: AgentProcessHandle;

  get pid(): number | null {
    return this.proc.pid;
  }
  private readonly disconnect = new AbortController();
  private readonly scope: PermissionExecutionScope;
  private readonly bridgeSentinel: string | null;
  private readonly ahaMcp: PiDriverOptions['ahaMcp'] | null;
  private readonly secrets: readonly string[];
  private readonly cleanupFiles: readonly string[];
  private cleanedUpFiles = false;
  private bridgeReady: PiBridgeReadyPayload | null = null;
  private readonly bridgeWaiters: Array<() => void> = [];
  private _optionalMcpReady: boolean | undefined = undefined;
  private roomInteractive = false;
  private readonly roomReplies = new RoomReplies();
  private roomSessionId?: string;
  private readonly roomPairs: string[] = [];
  private readonly roomRoots = new Map<string, Pick<Obj, 'provider' | 'model'>>();
  private roomEnd?: Obj;
  private roomStarted = false;
  private replayedRoot = false;
  private roomPolicy?:'workspace-write'|'read-only';
  private roomRoot?: RoomRootBinding;
  private openCwd: string | null = null;
  private sessionFile: string | null = null;
  private model: { provider: string; id: string } | null = null;
  /** Context windows Pi reported per `provider/model` (state and model list). */
  private readonly modelWindows = new Map<string, number>();
  private contextWindow(): number | null {
    return this.effectiveModel ? this.modelWindows.get(this.effectiveModel) ?? null : null;
  }
  private thinking: string | null = null;
  private available: CodexModelOption[] = [];
  private active: PiTurn | null = null;
  private readonly outputBuffer: RedactedOutputBuffer;
  private outputTurnKey: string | null = null;
  private disconnected = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  private settleCheck = 0;
  /** Read-only tools are fixed at launch; toggling readOnly waits for a relaunch, while modes apply live. */
  private readonly launchedReadOnly: boolean;
  private requestedPermission: AgentPermissionState;
  private effectivePermission: AgentPermissionState;
  private fallbackReason: string | null;

  constructor(
    child: AgentChild,
    private readonly events: AgentSessionEvents,
    options: PiDriverOptions,
  ) {
    if (options.ahaMcp) validateAhaMcpTools(options.ahaMcp);
    this.scope = options.executionScope ?? 'direct';
    this.bridgeSentinel = options.bridgeSentinel ?? null;
    this.ahaMcp = options.ahaMcp ?? null;
    this.secrets = options.secrets ?? [];
    this.cleanupFiles = options.cleanupFiles ?? [];
    this.requestedPermission = permissionStateFrom(options);
    const clamped = piPermission({ permission: this.requestedPermission }, this.scope);
    this.launchedReadOnly = clamped.state.readOnly;
    this.effectivePermission = { ...clamped.state };
    this.fallbackReason = clamped.fallbackReason;
    this.outputBuffer = new RedactedOutputBuffer(this.secrets, OUTPUT_LIMIT);
    this.proc = new AgentProcessHandle(child, this.secrets);
    this.rpc = new JsonlRpc(child.stdout, child.stdin, TYPED_COMMAND_ENVELOPE, {
      onRecord: (record) => this.receive(record),
      onClose: () => {
        if (this.stopping || this.disconnected) return;
        const timer = setTimeout(() => this.transportLost('Pi 的输出已关闭'), 100);
        void this.proc.closed.then(() => clearTimeout(timer));
      },
    }, { requestTimeoutMs: options.requestTimeoutMs ?? 30_000 });
    void this.proc.closed.then(({ code, signal }) => this.transportLost(`Pi 已退出（${code ?? signal ?? 'unknown'}）`, code));
  }

  get alive(): boolean { return !this.disconnected && !this.stopping; }
  get processExited(): boolean { return this.proc.processExited; }
  get exitConfirmed(): Promise<void> { return this.proc.exitConfirmed; }
  get busy(): boolean { return this.active !== null; }
  get closing(): boolean { return this.stopping; }
  /** Pi resumes from its session file, so that path is the provider session id. */
  get sessionId(): string | null { return this.sessionFile; }
  get latestTurnKey(): string | null { return this.outputTurnKey; }
  get effectiveModel(): string | null { return this.model ? `${this.model.provider}/${this.model.id}` : null; }
  get effectiveEffort(): string | null { return this.thinking; }
  get optionalMcpReady(): boolean | undefined { return this._optionalMcpReady; }

  models(): CodexModelOption[] {
    return this.available;
  }

  async applyPermissionMode(state: AgentPermissionState): Promise<PermissionApplyResult> {
    this.requestedPermission = { ...state };
    const clamped = piPermission({ permission: state }, this.scope);
    const needsRelaunch = clamped.state.readOnly !== this.launchedReadOnly;
    if (!needsRelaunch) {
      this.effectivePermission = { ...clamped.state };
      this.fallbackReason = clamped.fallbackReason;
    } else {
      this.fallbackReason = clamped.fallbackReason;
    }
    const status = needsRelaunch ? 'needs-relaunch' : 'applied';
    const snapshot = this.permissionSnapshot();
    this.events.onPermissionStateChanged?.(snapshot);
    return { status, state: snapshot };
  }

  permissionPickedWhileStarting(state: AgentPermissionState): void {
    this.requestedPermission = { ...state };
    const clamped = piPermission({ permission: state }, this.scope);
    this.fallbackReason = clamped.fallbackReason;
    if (clamped.state.readOnly === this.launchedReadOnly) {
      this.effectivePermission = { ...clamped.state };
    }
  }

  runningPermissionMode(): EffectivePermissionState {
    return this.permissionSnapshot();
  }

  requiresRelaunchForPermission(state: AgentPermissionState): boolean {
    return piPermission({ permission: state }, this.scope).state.readOnly !== this.launchedReadOnly;
  }

  async settlePermissionTransition(): Promise<boolean> {
    return true;
  }

  private effectiveLegacyPolicy(): AgentSessionPolicy {
    return toLegacySessionPolicy(this.effectivePermission.permissionMode, this.launchedReadOnly);
  }

  private permissionSnapshot(): EffectivePermissionState {
    const clamped = piPermission({ permission: this.requestedPermission }, this.scope);
    const pendingNextTurn = clamped.state.readOnly !== this.launchedReadOnly;
    const activeEffective: AgentPermissionState = pendingNextTurn
      ? { permissionMode: this.effectivePermission.permissionMode, readOnly: this.launchedReadOnly }
      : { ...this.effectivePermission, readOnly: this.launchedReadOnly };
    return effectivePermissionState({
      requested: this.requestedPermission,
      effective: activeEffective,
      reported: this.launchedReadOnly ? 'read-tools' : activeEffective.permissionMode,
      pendingNextTurn,
      fallbackReason: this.fallbackReason,
      activeMode: activeEffective.permissionMode,
    });
  }

  private waitForBridgeReady(): Promise<PiBridgeReadyPayload | null> {
    if (this.bridgeReady || this.disconnected || this.stopping) return Promise.resolve(this.bridgeReady);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.disconnect.signal.removeEventListener('abort', done);
        const index = this.bridgeWaiters.indexOf(done);
        if (index >= 0) this.bridgeWaiters.splice(index, 1);
        resolve(this.bridgeReady);
      };
      const timer = setTimeout(done, BRIDGE_HANDSHAKE_WAIT_MS);
      this.bridgeWaiters.push(done);
      this.disconnect.signal.addEventListener('abort', done, { once: true });
    });
  }

  async open({ roomPolicy, roomDemo, roomRoot, cwd, model, effort, policy, permission, resumeSessionId }: {
    cwd: string; model: string | null; effort?: string | null; policy: AgentSessionPolicy; resumeSessionId?: string;
    network?: boolean; developerInstructions?: string;
    roomPolicy?:'workspace-write'|'read-only'; roomDemo?:boolean; roomRoot?: RoomRootBinding;
  } & DriverPermissionInput): Promise<string> {
    if(roomDemo || (roomPolicy && roomPolicy !== (policy === 'full-auto' ? 'workspace-write' : policy))) throw Error('讨论室驱动或权限不匹配');
    if(roomPolicy&&!this.bridgeSentinel)throw Error('讨论室需要 Pi 权限桥接');
    if (roomPolicy === 'workspace-write' && (roomRoot?.path !== cwd || !roomRoot.valid()))
      throw Error('项目目录已失效，请重新绑定项目目录');
    this.roomRoot = roomRoot;
    this.roomPolicy=roomPolicy;
    this.roomInteractive = roomPolicy === 'workspace-write' && !!permission && !permission.readOnly;
    const clamped = piPermission({ policy, permission }, this.scope);
    if (clamped.state.readOnly !== this.launchedReadOnly) throw new Error('Pi 的只读档位在启动时确定');
    this.openCwd = cwd;
    this.requestedPermission = permissionStateFrom({ policy, permission });
    this.effectivePermission = { ...clamped.state };
    this.fallbackReason = clamped.fallbackReason;
    try {
      this.readState(await this.rpc.request('get_state', {}, { timeoutMs: 60_000 }));
      if (!this.sessionFile) throw new Error('Pi 没有返回会话文件');
      if (roomPolicy && resumeSessionId && resumeSessionId !== this.sessionFile) throw Error('Pi 返回了其他会话，未恢复。');
      if (this.bridgeSentinel) {
        const ready = await this.waitForBridgeReady();
        if (!ready || (this.roomPolicy && (!ready.gate || ready.error))) {
          throw new Error('Pi 桥接扩展未加载，无法启用工具或权限保护；请确认 Pi CLI 版本 >= 1.0.4。');
        }
        if (this.ahaMcp) {
          if (this.ahaMcp.requiredTool !== null) {
            if (ready.error) throw new Error(`Aha 工具未就绪：${ready.error}`);
            if (!ready.tools.includes(this.ahaMcp.requiredTool)) {
              throw new Error(`Aha 工具未就绪：缺少必需工具 ${this.ahaMcp.requiredTool}`);
            }
          } else {
            this._optionalMcpReady = !ready.error && (
              this.ahaMcp.warmTool ? ready.tools.includes(this.ahaMcp.warmTool) : ready.tools.length > 0
            );
          }
        }
      }
      this.available = await this.listModels().catch(() => []);
      if (model && model !== this.effectiveModel) await this.setModel(model);
      if (effort && effort !== this.thinking) {
        const offered = this.available.find((entry) => entry.id === this.effectiveModel)?.efforts.map((option) => option.value);
        if ((offered ?? PI_THINKING_LEVELS as readonly string[]).includes(effort)) await this.setThinking(effort);
      }
      await this.verifyRoomSelection(model, effort);
      return this.sessionFile;
    } catch (error) {
      throw new Error(this.proc.withStderr(this.redact(describe(error)), (value) => this.redact(value)));
    }
  }

  async startTurn({ turnKey, prompt, effort, model, policy, permission, attachments = [], dispatchAllowed }: {
    turnKey: string; prompt: string; effort?: string | null; model?: string | null; policy?: AgentSessionPolicy;
    network?: boolean; attachments?: readonly AgentTurnAttachment[];
  } & DriverPermissionInput): Promise<TurnDelivery> {
    if (!this.alive || !this.sessionFile || this.active) return { status: 'not_accepted', reason: 'Pi 会话已关闭或正忙' };
    if (this.roomPolicy && !this.roomReplies.reusable) return { status: 'not_accepted', reason: unboundRoomReply };
    if (policy || permission) {
      const clamped = piPermission({ policy, permission }, this.scope);
      if (clamped.state.readOnly !== this.launchedReadOnly) {
        return { status: 'not_accepted', reason: 'Pi 需要重启才能切换只读模式' };
      }
      this.requestedPermission = permissionStateFrom({ policy, permission });
      this.effectivePermission = { ...clamped.state };
      this.fallbackReason = clamped.fallbackReason;
    }
    let images: Obj[];
    try {
      if (model && model !== this.effectiveModel) await this.setModel(model);
      if (effort && effort !== this.thinking) await this.setThinking(effort);
      const state = await this.verifyRoomSelection(model, effort);
      if (this.roomPolicy) {
        if (!state || !this.roomCursor(state, this.roomPairs.length * 2)) {
          this.roomReplies.retire();
          return { status: 'not_accepted', reason: 'Pi 无法核对当前会话的消息位置，未发送。' };
        }
        this.roomSessionId = nonEmpty(state.sessionId);
        if (this.active || !this.roomReplies.reusable) return { status: 'not_accepted', reason: unboundRoomReply };
      }
      images = this.images(attachments);
    } catch (error) {
      return { status: this.alive ? 'not_accepted' : 'unknown_acceptance', reason: this.redact(describe(error)) };
    }
    if (dispatchAllowed && !dispatchAllowed()) return { status: 'not_accepted', reason: '模型或授权已变化，请重新核对。' };
    const turn = this.beginTurn(turnKey, null);
    if (this.roomPolicy) {
      this.roomReplies.start();
      this.roomRoots.clear();
      this.roomStarted = false;
      this.roomEnd = undefined;
      this.replayedRoot = false;
      turn.roomModel = model || this.effectiveModel || undefined;
      turn.roomLevel = effort || undefined;
    }
    const notes = attachments.filter((item) => item.type !== 'skill')
      .map((item) => `[Attached ${item.type === 'localImage' ? 'image' : 'file'} "${(item.name || basename(item.path)).replace(/"/gu, "'")}" is saved at: ${item.path}]`);
    try {
      const reply = object(await this.rpc.request('prompt', {
        message: [prompt, ...notes].filter(Boolean).join('\n\n'), ...(images.length ? { images } : {}),
      }));
      this.started(turn);
      // A command Pi handled without running the agent (an extension's own) ends the turn here.
      if (this.roomPolicy) {
        if (reply.disposition !== 'started') this.finish(turn);
        else {
          this.roomStarted = true;
          if (this.roomEnd) void this.checkRoomEnd(turn, this.roomEnd);
        }
      } else if (reply.disposition === 'handled') queueMicrotask(() => this.finish(turn));
      return { status: 'accepted' };
    } catch (error) {
      this.dropTurn(turn);
      // A refusal (e.g. no API key) or a write that never left can be sent again; a lost reply cannot.
      const safe = error instanceof JsonlRpcWriteError || (error instanceof JsonlRpcError && this.alive);
      return { status: safe ? 'not_accepted' : 'unknown_acceptance', reason: this.redact(describe(error)) };
    }
  }

  async compactThread(turnKey: string): Promise<TurnDelivery> {
    if (!this.alive || !this.sessionFile || this.active) return { status: 'not_accepted', reason: 'Pi 会话已关闭或正忙' };
    if (this.roomPolicy && !this.roomReplies.reusable) return { status: 'not_accepted', reason: unboundRoomReply };
    const turn = this.beginTurn(turnKey, 'compact');
    this.started(turn);
    void this.rpc.request('compact', {}, { timeoutMs: null }).then(
      () => this.finish(turn),
      (error: unknown) => {
        if (!(error instanceof JsonlRpcError)) return;
        if (/Nothing to compact/iu.test(error.message)) {
          this.timeline(turn, { type: 'notice', level: 'info', text: '对话太短，无需压缩' });
        } else {
          turn.failure = error.message;
        }
        this.finish(turn);
      },
    );
    return { status: 'accepted' };
  }

  async steer(expectedTurnId: string, message: string): Promise<{ turnId: string }> {
    const turn = this.active;
    if (!message.trim() || !turn || turn.turnId !== expectedTurnId || turn.command || turn.stopped || !this.alive) {
      throw new DriverSteerError('Pi 当前轮次无法接收引导，指令未发送', 'not_sent');
    }
    // Pi's steer RPC queues even when idle. Check again after the state round trip; never send
    // prompt(streamingBehavior=steer), which can start a new run instead.
    const state = object(await this.rpc.request('get_state', {}));
    if (this.active !== turn || !this.alive || turn.stopped || turn.steer || state.isStreaming !== true) {
      throw new DriverSteerError('Pi 当前不接受新的引导，指令未发送', 'not_sent');
    }
    let observed!: (accepted: boolean) => void;
    const receipt = new Promise<boolean>(resolve => { observed = resolve; });
    const pending = { text: message, observed };
    turn.steer = pending;
    let reply: Obj;
    try {
      reply = object(await this.rpc.request('steer', { message }));
    } catch (error) {
      if (error instanceof JsonlRpcError || error instanceof JsonlRpcWriteError) {
        if (turn.steer === pending) delete turn.steer;
        throw new DriverSteerError(`Pi 未接受引导：${this.redact(describe(error))}`, 'not_sent');
      }
      throw new DriverSteerError('无法确认 Pi 是否收到引导，未自动重发', 'unknown');
    }
    if (reply.disposition === 'handled') {
      if (turn.steer === pending) delete turn.steer;
      throw new DriverSteerError('Pi 扩展已处理指令，未作为模型引导送达', 'not_sent');
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (await Promise.race([receipt, new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 60_000); })])) {
        return { turnId: expectedTurnId };
      }
      throw new DriverSteerError('无法确认 Pi 已在本轮读取引导，未自动重发', 'unknown');
    } finally {
      clearTimeout(timer);
    }
  }

  async interrupt(): Promise<boolean> {
    const turn = this.active;
    if (!this.alive || !turn) return false;
    turn.stopped = true;
    turn.abort.abort();
    try {
      await this.rpc.request('abort', {}, { timeoutMs: 5_000 });
      return true;
    } catch {
      return false;
    }
  }

  async setName(name: string): Promise<boolean> {
    if (!this.alive) return false;
    try {
      await this.rpc.request('set_session_name', { name }, { timeoutMs: 5_000 });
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
    const slice = this.outputBuffer.slice(cursor, limit, screen);
    return { screen, ...slice, alive: this.alive, exitCode: this.proc.exitCode };
  }

  redactText(value: string): string {
    return this.redact(value);
  }

  private redact(value: string): string {
    return redactSecrets(value, this.secrets);
  }

  private cleanupFilesOnce(): void {
    if (this.cleanedUpFiles) return;
    this.cleanedUpFiles = true;
    for (const file of this.cleanupFiles) {
      try { rmSync(file, { force: true }); } catch { /* best-effort cleanup */ }
    }
  }

  close(interrupt = false): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.active?.steer?.observed(false);
    this.active?.abort.abort();
    this.stopPromise = (async () => {
      try {
        if (interrupt && this.active && !this.disconnected) {
          this.active.stopped = true;
          await this.rpc.request('abort', {}, { timeoutMs: 2_000 }).catch(() => {});
          await this.waitForIdle(2_000);
        }
        this.disconnect.abort();
        this.rpc.close();
        await this.proc.kill();
      } finally {
        this.cleanupFilesOnce();
      }
    })();
    return this.stopPromise;
  }

  private readState(value: unknown): Obj {
    const state = object(value);
    const model = object(state.model);
    if (typeof model.id === 'string' && typeof model.provider === 'string' && model.id !== 'unknown') {
      this.model = { provider: model.provider, id: model.id };
      if (typeof model.contextWindow === 'number' && model.contextWindow > 0) this.modelWindows.set(this.effectiveModel!, model.contextWindow);
    }
    this.thinking = text(state.thinkingLevel) ?? this.thinking;
    this.sessionFile = text(state.sessionFile) ?? this.sessionFile;
    return state;
  }

  private async listModels(): Promise<CodexModelOption[]> {
    const data = object(await this.rpc.request('get_available_models', {}, { timeoutMs: 30_000 }));
    return array(data.models).map(object)
      .filter((model) => typeof model.id === 'string' && typeof model.provider === 'string')
      .map((model) => {
        const id = `${model.provider as string}/${model.id as string}`;
        if (typeof model.contextWindow === 'number' && model.contextWindow > 0) this.modelWindows.set(id, model.contextWindow);
        return {
          id, model: id, displayName: text(model.name) ?? (model.id as string), description: model.provider as string,
          isDefault: id === this.effectiveModel,
          // A room must not present the generic Pi fallback as reported levels.
          efforts: (this.roomPolicy && !Object.keys(object(model.thinkingLevelMap)).length ? [] : piModelEfforts(model)).map((value) => ({ value, description: '' })),
          defaultEffort: model.reasoning === true ? this.thinking : null,
          images: array(model.input).includes('image'),
        };
      });
  }

  private async verifyRoomSelection(model?: string | null, effort?: string | null) {
    if (!this.roomPolicy) return;
    // Never merge a partial state with requested or previously cached values.
    const state = object(await this.rpc.request('get_state', {}, { timeoutMs: 10_000 }));
    if (!model && !effort) return state;
    const actual = object(state.model);
    const id = nonEmpty(actual.provider) && nonEmpty(actual.id) ? actual.provider + '/' + actual.id : null;
    const rows = this.available.filter(entry => entry.id === id);
    const [row] = rows;
    const currentMap = object(actual.thinkingLevelMap);
    if (rows.length !== 1 || !row || state.sessionFile !== this.sessionFile || (model && model !== id) ||
        (effort && (state.thinkingLevel !== effort || !row.efforts.some(e => e.value === effort) ||
          (actual.thinkingLevelMap !== undefined && effort !== 'off' && currentMap[effort] == null)))) {
      throw Error('Pi 未确认当前会话、供应商、型号或思考档位，未发送。');
    }
    this.readState(state);
    return state;
  }

  private async setModel(value: string): Promise<void> {
    const slash = value.indexOf('/');
    if (slash <= 0 || slash === value.length - 1) throw new Error(`Pi 模型需写作 provider/model：${value}`);
    const provider = value.slice(0, slash);
    const modelId = value.slice(slash + 1);
    const result = object(await this.rpc.request('set_model', { provider, modelId }));
    if (!this.roomPolicy) {
      this.model = { provider, id: modelId };
      return;
    }
    for (const reported of [result, object(result.model)]) {
      if ((reported.provider != null && reported.provider !== provider) ||
          (reported.id != null && reported.id !== modelId)) throw Error('Pi 返回的模型与选择不一致，未发送。');
    }
    await this.verifyRoomSelection(value);
  }

  private async setThinking(level: string): Promise<void> {
    const offered = this.available.find((model) => model.id === this.effectiveModel)?.efforts.map((option) => option.value);
    if (!(offered ?? PI_THINKING_LEVELS as readonly string[]).includes(level)) throw new Error(`Pi 当前模型不支持思考强度 ${level}`);
    const response = object(await this.rpc.request('set_thinking_level', { level }));
    if (this.roomPolicy) {
      if ([response.thinkingLevel, response.level].some(value => value != null && value !== level)) throw Error('Pi 未确认所选思考档位，未发送。');
    } else this.thinking = level;
  }

  private images(attachments: readonly AgentTurnAttachment[]): Obj[] {
    return attachments.flatMap((item) => {
      const mime = item.type === 'localImage' ? IMAGE_MIME[extname(item.path).toLowerCase()] : undefined;
      if (!mime) return [];
      const bytes = readFileSync(item.path);
      if (bytes.length > MAX_IMAGE_BYTES) throw new Error('图片不能超过 10MB');
      return [{ type: 'image', data: bytes.toString('base64'), mimeType: mime }];
    });
  }

  private beginTurn(turnKey: string, command: PiTurn['command']): PiTurn {
    let finish!: () => void;
    const idle = new Promise<void>((resolve) => { finish = resolve; });
    const turn: PiTurn = {
      turnKey, turnId: randomUUID(), ordinal: 0, streamed: new Set(), messages: new Map(), lastMessage: null,
      usage: {}, failure: null, stopped: false, command, abort: new AbortController(), idle, finish,
    };
    this.active = turn;
    if (this.outputTurnKey !== turnKey) {
      this.outputTurnKey = turnKey;
      this.outputBuffer.reset();
    }
    return turn;
  }

  private started(turn: PiTurn): void {
    this.timeline(turn, { type: 'turn_started', turnId: turn.turnId });
    this.events.onTurnStarted(turn.turnKey);
  }

  private dropTurn(turn: PiTurn): void {
    turn.steer?.observed(false);
    turn.abort.abort();
    if (this.active === turn) this.active = null;
    if (this.outputTurnKey === turn.turnKey) this.outputBuffer.settle();
    turn.finish();
  }

  private receive(record: JsonlRecord): void {
    if (this.disconnected) return;
    if (record.type === 'extension_ui_request') {
      void this.dialog(record);
      return;
    }
    const turn = this.active;
    if (this.roomPolicy && ((record.sessionFile != null && record.sessionFile !== this.sessionFile) ||
        (record.sessionId != null && record.sessionId !== this.roomSessionId) ||
        record.parent_tool_use_id || record.parentToolUseId)) return;
    if (this.roomPolicy && !turn?.command) {
      if (record.type === 'message_update') return;
      if (record.type === 'message_end') {
        const root = object(record.message);
        if (!this.isRoomRoot(root)) return;
        const ids = this.roomAliases(root);
        if (!turn) return this.roomReplies.idle(ids);
        this.replayedRoot = this.roomReplies.old(ids);
        if (this.roomReplies.observe(ids)) {
          const key = JSON.stringify(ids);
          const previous = this.roomRoots.get(key);
          if (previous && (previous.provider !== root.provider || previous.model !== root.model)) this.roomReplies.retire();
          this.roomRoots.set(key, { provider: root.provider, model: root.model });
        }
        return; // Never publish a candidate before the prompt and end agree.
      }
      if (record.type === 'agent_settled' || record.type === 'agent_end') {
        if (!turn || record.willRetry === true) return;
        const last = array(record.messages).map(object).filter(m => m.role === 'assistant').at(-1);
        if (last && !this.isRoomRoot(last)) return;
        if (last && this.roomReplies.old(this.roomAliases(last))) {
          // A named stale end already consumed its replay marker. Do not
          // drop the following end for the live, transcript-bound pair.
          this.replayedRoot = false;
          return;
        }
        if (!last && (record.type === 'agent_settled' || this.replayedRoot)) {
          this.replayedRoot = false;
          return;
        }
        this.roomEnd = last ?? {};
        if (this.roomStarted) void this.checkRoomEnd(turn, this.roomEnd);
        return;
      }
    }
    if (!turn) return;
    switch (record.type) {
      case 'message_start': {
        const message = object(record.message);
        if (message.role === 'assistant') turn.ordinal++;
        if (message.role === 'user' && turn.steer) {
          const body = typeof message.content === 'string' ? message.content
            : array(message.content).map(object).filter(part => part.type === 'text').map(part => part.text).join('');
          if (body === turn.steer.text) {
            this.timeline(turn, { type: 'item', item: {
              id: `steer-${randomUUID()}`, kind: 'message', role: 'user', status: 'completed', text: body,
            } });
            turn.steer.observed(true);
            delete turn.steer;
          }
        }
        return;
      }
      case 'message_update':
        this.messageUpdate(turn, object(record.assistantMessageEvent));
        return;
      case 'message_end':
        this.messageEnd(turn, object(record.message));
        return;
      case 'tool_execution_start':
      case 'tool_execution_update':
      case 'tool_execution_end':
        this.tool(turn, record);
        return;
      case 'compaction_start':
      case 'auto_compaction_start':
        this.timeline(turn, { type: 'notice', id: `compact:${turn.turnId}`, level: 'info', text: '正在压缩上下文…' });
        return;
      case 'compaction_end':
      case 'auto_compaction_end': {
        // An aborted or failed compaction left the context as it was: nothing to re-inject.
        const failure = text(record.errorMessage);
        if (record.aborted === true || failure) {
          this.timeline(turn, { type: 'notice', id: `compact:${turn.turnId}`, level: 'warning', text: failure ? `压缩上下文失败：${failure}` : '压缩上下文已取消' });
          return;
        }
        this.timeline(turn, { type: 'notice', id: `compact:${turn.turnId}`, level: 'info', text: '上下文已压缩' });
        try { this.events.onContextCompacted?.(); } catch { /* ignore listener errors */ }
        return;
      }
      case 'auto_retry_start':
        this.timeline(turn, { type: 'notice', level: 'warning', text: 'Pi 请求失败，正在自动重试…' });
        return;
      case 'auto_retry_end':
        turn.failure = record.success === true ? null : text(record.finalError) ?? 'Pi 自动重试失败';
        return;
      case 'agent_end':
        void this.checkSettled(turn);
        return;
      case 'agent_settled':
        this.finish(turn);
        return;
      default:
        return;
    }
  }

  private messageUpdate(turn: PiTurn, update: Obj): void {
    const kind = update.type === 'text_delta' ? 'message' : update.type === 'thinking_delta' ? 'reasoning' : null;
    const delta = text(update.delta);
    if (!kind || !delta) return;
    const id = `${kind}:${turn.turnId}:${turn.ordinal}:${typeof update.contentIndex === 'number' ? update.contentIndex : 0}`;
    turn.streamed.add(id);
    if (kind === 'message') {
      turn.messages.set(id, (turn.messages.get(id) ?? '') + delta);
      turn.lastMessage = id;
      this.append(delta);
    }
    this.timeline(turn, { type: 'delta', id, kind, field: 'text', delta });
  }

  private messageEnd(turn: PiTurn, message: Obj): void {
    if (message.role !== 'assistant') return;
    if (this.roomPolicy && turn.command) return;
    if (turn.roomModel) {
      const slash = turn.roomModel.indexOf('/');
      const provider = nonEmpty(message.provider), model = nonEmpty(message.model);
      turn.roomModelReported = !!(provider && model);
      if ((provider && provider !== turn.roomModel.slice(0, slash)) ||
          (model && model !== turn.roomModel.slice(slash + 1))) turn.modelConflict = true;
    }
    const usage = object(message.usage);
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
      if (typeof usage[key] === 'number') turn.usage[key] = (turn.usage[key] ?? 0) + (usage[key] as number);
    }
    if (Object.keys(turn.usage).length) this.timeline(turn, { type: 'usage', usage: { ...turn.usage } });
    // The turn total above sums every call; this message's own usage is the window's occupancy.
    const call: Record<string, number> = {};
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite', 'totalTokens'] as const) {
      if (typeof usage[key] === 'number') call[key] = usage[key] as number;
    }
    if (Object.keys(call).length) {
      try {
        this.events.onContextUsage?.({ usage: call, contextWindow: this.contextWindow() });
      } catch (error) {
        console.warn('[agent-drivers] Pi context usage listener failed:', error);
      }
    }
    if (message.stopReason === 'error') turn.failure = text(message.errorMessage) ?? 'Pi 请求失败';
    const content = typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : array(message.content).map(object);
    content.forEach((block, index) => {
      const kind = block.type === 'text' ? 'message' : block.type === 'thinking' ? 'reasoning' : null;
      const value = kind === 'message' ? text(block.text) : text(block.thinking);
      if (!kind || !value) return;
      const id = `${kind}:${turn.turnId}:${turn.ordinal}:${index}`;
      if (kind === 'message') {
        turn.messages.set(id, value);
        turn.lastMessage = id;
      }
      // A message Pi did not stream still gets its row once.
      if (!turn.streamed.has(id)) {
        turn.streamed.add(id);
        if (kind === 'message') this.append(value);
        this.timeline(turn, { type: 'delta', id, kind, field: 'text', delta: value });
      }
      this.timeline(turn, { type: 'item', item: { id, kind, status: 'completed', completedAt: Date.now() } });
    });
  }

  private tool(turn: PiTurn, event: JsonlRecord): void {
    const callId = text(event.toolCallId);
    const name = text(event.toolName) ?? 'tool';
    if (!callId) return;
    const args = object(event.args);
    const result = event.result ?? event.partialResult;
    const output = result === undefined ? undefined
      : array(object(result).content).map(object).flatMap((block) => (typeof block.text === 'string' ? [block.text] : [])).join('\n')
        || (object(result).content ? '' : JSON.stringify(result));
    const status = event.type === 'tool_execution_end' ? (event.isError === true ? 'failed' : 'completed') : 'running';
    const done = status === 'running' ? {} : { completedAt: Date.now() };
    const id = `tool:${callId}`;
    if ((name === 'bash' || name === 'powershell') && typeof args.command === 'string') {
      this.timeline(turn, {
        type: 'item',
        item: { id, kind: 'command', command: args.command, status, ...done, ...(output !== undefined ? { output } : {}) },
      });
      return;
    }
    const mcp = parseMcpToolName(name);
    this.timeline(turn, {
      type: 'item',
      item: {
        id, kind: 'tool_call',
        toolType: mcp ? 'mcp' : 'tool',
        server: mcp ? mcp.server : null,
        tool: mcp ? mcp.tool : name,
        status, ...done,
        ...(event.args !== undefined ? { args: JSON.stringify(event.args) } : {}),
        ...(output !== undefined ? { output } : {}),
        ...(status === 'failed' ? { error: output || '工具调用失败' } : {}),
      },
    });
  }

  private isRoomRoot(m: Obj) {
    return m.role === 'assistant' && !m.parent_tool_use_id && !m.parentToolUseId &&
      (m.sessionFile == null || m.sessionFile === this.sessionFile) &&
      (m.sessionId == null || m.sessionId === this.roomSessionId);
  }

  private roomAliases(m: Obj) {
    return [nonEmpty(m.id), nonEmpty(m.responseId)].filter((v): v is string => !!v);
  }

  private roomCursor(state: Obj, count: number) {
    return state.sessionFile === this.sessionFile && !!nonEmpty(state.sessionId) &&
      (!this.roomSessionId || this.roomSessionId === state.sessionId) &&
      state.messageCount === count && state.isStreaming === false && state.isCompacting === false &&
      state.pendingMessageCount === 0;
  }

  // Pi does not echo the prompt RPC id on assistant events. Only accept the
  // single appended pair in an initially empty session owned by this driver.
  // No transcript read for an existing history, changed session or busy queue.
  private async checkRoomEnd(turn: PiTurn, end: Obj) {
    const current = () => this.active === turn && this.roomEnd === end;
    const offset = this.roomPairs.length * 2;
    try {
      const state = object(await this.rpc.request('get_state', {}, { timeoutMs: 10_000 }));
      if (!current()) return;
      if (offset && this.roomCursor(state, offset) && !this.roomRoots.size && !end.role) return;
      if (!this.roomCursor(state, offset + 2)) throw Error(unboundRoomReply);
      const data = object(await this.rpc.request('get_messages', {}, { timeoutMs: 10_000 }));
      if (!current()) return;
      const messages = array(data.messages).map(object);
      const root = messages[offset + 1];
      if (messages.length !== offset + 2 || messages[offset]?.role !== 'user' || !root || !this.isRoomRoot(root) ||
          !this.roomPairs.every((key, i) => messages[2*i]?.role === 'user' &&
            JSON.stringify(this.roomAliases(messages[2*i+1]!)) === key)) throw Error(unboundRoomReply);
      const ids = this.roomAliases(root);
      const key = JSON.stringify(ids);
      const candidate = this.roomRoots.get(key);
      const model = object(state.model);
      if (!candidate || this.roomReplies.old(ids) || (data.sessionId != null && data.sessionId !== this.roomSessionId) ||
          (data.sessionFile != null && data.sessionFile !== this.sessionFile) ||
          (end.role && JSON.stringify(this.roomAliases(end)) !== key)) throw Error(unboundRoomReply);
      if ((turn.roomModel && turn.roomModel !== model.provider + '/' + model.id) ||
          (turn.roomLevel && state.thinkingLevel !== turn.roomLevel) ||
          [candidate, end].some(m => (m.model && m.model !== root.model) ||
            (m.provider && m.provider !== root.provider))) turn.modelConflict = true;
      this.roomPairs.push(key);
      this.roomReplies.confirm();
      if (this.roomReplies.confirmed) this.messageEnd(turn, root);
    } catch {
      if (!current()) return;
      this.roomReplies.retire();
    }
    this.finish(turn);
  }

  /** Pi can end a run and start another (a queued follow-up or retry), so idleness is confirmed first. */
  private async checkSettled(turn: PiTurn): Promise<void> {
    const check = ++this.settleCheck;
    try {
      const state = object(await this.rpc.request('get_state', {}, { timeoutMs: 10_000 }));
      if (this.active !== turn || check !== this.settleCheck) return;
      const model = object(state.model);
      if (this.roomPolicy && ((state.sessionFile && state.sessionFile !== this.sessionFile) ||
          (turn.roomModel && model.id && model.provider && turn.roomModel !== model.provider + '/' + model.id) ||
          (turn.roomLevel && state.thinkingLevel && turn.roomLevel !== state.thinkingLevel))) turn.modelConflict = true;
      if (!turn.modelConflict) this.readState(state);
      const idle = state.isStreaming !== true && state.isCompacting !== true && !(typeof state.pendingMessageCount === 'number' && state.pendingMessageCount > 0);
      if (idle && check === this.settleCheck) this.finish(turn);
    } catch {
      // agent_settled or the process exit still ends the turn.
    }
  }

  private finish(turn: PiTurn): void {
    if (this.active !== turn) return;
    if (turn.roomModel && !turn.modelConflict && !turn.roomModelReported)
      this.timeline(turn, { type: 'notice', level: 'warning', text: 'Pi 根回复缺少供应商或模型，执行型号未验。' });
    // A late/outstanding native steer has no provider turn-id fence. Retire this process
    // before another prompt can consume its in-memory queue; its session file is resumable.
    const unconfirmed = turn.steer;
    if (!unconfirmed) this.active = null;
    if (this.outputTurnKey === turn.turnKey) this.outputBuffer.settle();
    turn.abort.abort();
    turn.finish();
    if (turn.modelConflict) turn.failure = 'Pi 回执中的供应商、模型或思考档位与选择不一致。';
    const unbound = this.roomPolicy && !turn.command && !this.roomReplies.confirmed;
    if (this.roomPolicy && !turn.command) {
      this.roomRoots.clear();
      this.roomEnd = undefined;
      this.roomStarted = false;
    }
    if (unbound) turn.failure = unboundRoomReply;
    const stopReason = turn.stopped ? 'interrupted' : turn.failure ? 'failed' : 'completed';
    const finalText = turn.lastMessage ? turn.messages.get(turn.lastMessage) ?? '' : '';
    this.events.onTurnCompleted(turn.turnKey, {
      turnId: turn.turnId, stopReason,
      finalText: turn.modelConflict || unbound ? '' : this.redact(finalText),
      diff: null, usage: Object.keys(turn.usage).length ? { ...turn.usage } : null,
      error: stopReason === 'failed' ? (turn.failure === null ? null : this.redact(turn.failure)) : null,
    });
    if (unconfirmed) {
      unconfirmed.observed(false);
      this.transportLost('Pi 本轮结束时仍有未确认引导；已隔离旧进程，可以继续原会话');
    }
  }

  /** Bridge readiness and `tool_call` permission gates arrive on the extension UI sub-protocol under `bridgeSentinel`. */
  private async dialog(record: JsonlRecord): Promise<void> {
    const id = record.id;
    const method = text(record.method);
    if (method === 'setStatus') {
      if (this.bridgeSentinel && record.statusKey === this.bridgeSentinel && typeof record.statusText === 'string') {
        try {
          const parsed = JSON.parse(record.statusText) as Partial<PiBridgeReadyPayload>;
          if (parsed && parsed.ready === true) {
            this.bridgeReady = {
              ready: true,
              gate: Boolean(parsed.gate),
              tools: Array.isArray(parsed.tools) ? parsed.tools.filter((entry): entry is string => typeof entry === 'string') : [],
              ...(typeof parsed.error === 'string' && parsed.error ? { error: parsed.error } : {}),
            };
            for (const waiter of this.bridgeWaiters.splice(0)) waiter();
          }
        } catch {
          // Malformed handshake is treated as missing (fail-closed in open()).
        }
      }
      return;
    }
    const turn = this.active;
    const title = text(record.title) ?? '';
    const message = text(record.message);
    if (method === 'notify') {
      if (turn && message) this.timeline(turn, { type: 'notice', level: record.notifyType === 'error' ? 'error' : record.notifyType === 'warning' ? 'warning' : 'info', text: message });
      return;
    }
    if ((typeof id !== 'string' && typeof id !== 'number') || !['confirm', 'select', 'input', 'editor'].includes(method ?? '')) return;
    if (method === 'input' && this.bridgeSentinel && title === this.bridgeSentinel) {
      await this.handleBridgeGate(id, text(record.placeholder) ?? '');
      return;
    }
    const respond = (reply: Obj) => this.rpc.write({ type: 'extension_ui_response', id, ...reply }).catch(() => {});
    if (this.roomPolicy || !turn || this.stopping) return void respond({ cancelled: true });
    const options = method === 'select' ? array(record.options).filter((option): option is string => typeof option === 'string') : [];
    const signal = AbortSignal.any([this.disconnect.signal, turn.abort.signal]);
    let response: AgentRuntimeResponse;
    try {
      if (method === 'confirm') {
        response = await this.events.onRequest(turn.turnKey, {
          kind: 'approval', method: 'pi/confirm', toolInput: this.redact(title),
          ...(message ? { message: this.redact(message) } : {}),
          signal,
        });
        if (this.disconnected) return;
        return void respond('decision' in response ? { confirmed: response.decision === 'accept' } : { cancelled: true });
      }
      const prefill = method === 'editor' ? text(record.prefill) : undefined;
      const question: AgentQuestion = {
        id: 'q1', header: title,
        prompt: [message, prefill ? `当前内容：\n${prefill}` : undefined, text(record.placeholder)].filter(Boolean).join('\n\n') || title,
        allowOther: method !== 'select',
        options: options.map((label) => ({ label: label || '（空）', description: '' })),
      };
      response = await this.events.onRequest(turn.turnKey, {
        kind: 'question', method: `pi/${method}`, toolInput: '',
        questions: redactAgentQuestions([question], this.secrets),
        signal,
      });
    } catch {
      return void respond({ cancelled: true });
    }
    if (this.disconnected) return;
    if (!('answers' in response)) return void respond({ cancelled: true });
    const value = response.answers.q1?.[0];
    if (value === undefined) return void respond({ cancelled: true });
    if (method === 'select') {
      const index = options.findIndex((label) => (label || '（空）') === value);
      return void respond(index >= 0 ? { value: options[index] } : { cancelled: true });
    }
    return void respond({ value });
  }

  private async handleBridgeGate(id: string | number, rawPayload: string): Promise<void> {
    let result: PiBridgeGateResponse = { allow: false, reason: '权限检查未完成，已阻止执行。' };
    try {
      result = await this.evaluateBridgeGate(rawPayload);
    } catch (error) {
      result = { allow: false, reason: `权限检查失败：${this.redact(describe(error))}` };
    }
    if (this.disconnected) return;
    await this.rpc.write({ type: 'extension_ui_response', id, value: JSON.stringify(result) }).catch(() => {});
  }

  private async evaluateBridgeGate(rawPayload: string): Promise<PiBridgeGateResponse> {
    const turn = this.active;
    if (!turn || this.stopping || this.disconnected || turn.stopped) {
      return { allow: false, reason: '会话已停止。' };
    }
    let req: PiBridgeGateRequest;
    try {
      const parsed = object(JSON.parse(rawPayload));
      req = {
        toolName: nonEmpty(parsed.toolName) ?? 'tool',
        input: object(parsed.input),
        cwd: nonEmpty(parsed.cwd) ?? this.openCwd ?? '',
        ...(nonEmpty(parsed.parentToolCallId) ? { parentToolCallId: nonEmpty(parsed.parentToolCallId) } : {}),
      };
    } catch {
      return { allow: false, reason: '无法解析工具调用参数，已阻止执行。' };
    }

    if (this.roomPolicy) {
      if (!roomToolAllowed('pi', this.roomPolicy, this.openCwd, req.cwd, req.toolName, req.input,
          this.roomRoot, this.ahaMcp?.approvedTools, this.roomInteractive ? this.effectivePermission : undefined))
        return { allow: false, reason: roomToolDenial(this.roomRoot) };
      if (!this.roomInteractive || req.toolName.startsWith('mcp__aha__')) return { allow: true };
    }
    const ahaTool = this.ahaMcp ? parseAhaMcpToolName(req.toolName) : null;
    if (this.ahaMcp && ahaTool !== null) {
      const decision = ahaToolDecision(this.ahaMcp.role, ahaTool, this.effectiveLegacyPolicy(), { approvedTools: this.ahaMcp.approvedTools });
      if (decision === 'allow') return { allow: true };
      if (decision === 'deny') {
        this.timeline(turn, { type: 'notice', level: 'warning', text: '完全自动模式：已拒绝一次需要人工确认的 Aha 编排操作' });
        return { allow: false, reason: AHA_TOOL_DENIED };
      }
      // decision === 'ask': falls through to host onRequest below.
    }

    const { facts, displayInput } = piPolicyFacts(req.toolName, req.input, req.cwd || this.openCwd);
    const lower = req.toolName.trim().toLowerCase();

    if (this.events.hardBoundaryChecker && ahaTool === null) {
      const boundary = this.events.hardBoundaryChecker(facts);
      if (boundary) {
        return {
          allow: false,
          reason: `Not allowed for Workstream sub-agents: ${boundary}. This boundary cannot be granted; do it another way inside your own workspace or tell the Orchestrator with SendMessage.`,
        };
      }
    }

    if (this.launchedReadOnly && ahaTool === null) {
      if (!PI_READ_TOOL_SET.has(lower)) {
        this.timeline(turn, { type: 'notice', level: 'warning', text: `只读模式：已拒绝调用 ${req.toolName}` });
        return { allow: false, reason: '当前为只读模式，不允许写入文件或执行命令。' };
      }
      if (this.scope === 'direct') return { allow: true };
    }

    if (this.scope === 'direct' && ahaTool === null) {
      const mode = this.effectivePermission.permissionMode;
      if (mode === 'own' || mode === 'full-access') return { allow: true };
      if (PI_READ_TOOL_SET.has(lower)) {
        if (!this.openCwd) return { allow: true };
        const verdict = evaluatePermissionRequest(facts, {
          settings: DIRECT_READ_ONLY_POLICY, worktreePath: this.openCwd, verificationCommands: [],
        });
        if (verdict.decision === 'allow') return { allow: true };
      }
      if (mode === 'accept-edits' && isFileWritePermissionTool(req.toolName) && this.openCwd && !confinedWriteProblem(facts, this.openCwd)) {
        return { allow: true };
      }
    }

    const signal = AbortSignal.any([this.disconnect.signal, turn.abort.signal]);
    let response: AgentRuntimeResponse;
    try {
      response = await this.events.onRequest(turn.turnKey, {
        kind: 'approval',
        method: `pi/${req.toolName}`,
        toolInput: this.redact(displayInput),
        ...(facts.command ? { command: facts.command } : {}),
        ...(facts.cwd ? { cwd: facts.cwd } : {}),
        ...(facts.paths?.length ? { paths: [...facts.paths] } : {}),
        signal,
      });
    } catch {
      return { allow: false, reason: '权限审批请求被中断。' };
    }
    if (this.disconnected || this.active !== turn || turn.stopped || signal.aborted) {
      return { allow: false, reason: '本轮已结束或中断。' };
    }
    if ('decision' in response && response.decision === 'accept') return { allow: true };
    const reason = 'reason' in response && typeof response.reason === 'string' && response.reason.trim()
      ? response.reason.trim()
      : '操作已被拒绝。';
    return { allow: false, reason };
  }

  private transportLost(reason: string, exitCode: number | null = null): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.disconnect.abort();
    for (const waiter of this.bridgeWaiters.splice(0)) waiter();
    this.rpc.close(new JsonlRpcClosedError(this.redact(reason)));
    if (this.active) this.dropTurn(this.active);
    this.cleanupFilesOnce();
    try {
      this.events.onExit(this.proc.withStderr(this.redact(reason), (value) => this.redact(value)), exitCode);
    } finally {
      void this.close();
    }
  }

  private timeline(turn: PiTurn, event: WorkerTimelineEvent): void {
    try {
      this.events.onTimeline?.(turn.turnKey, redactTimelineEvent(event, this.secrets));
    } catch (error) {
      console.warn('[agent-drivers] Pi timeline listener failed:', error);
    }
  }

  private append(chunk: string): void {
    this.outputBuffer.append(chunk);
  }
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Pi's sign-in refusal carries local install paths after its first lines.
  return message.split(/\r?\n\r?\n/u)[0]!.trim() || message;
}
