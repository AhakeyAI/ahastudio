// Generic Agent Client Protocol (ACP) session driver; dialects adapt each agent's extensions.
// Adapted from Orca (MIT, Copyright (c) 2026 Lovecast Inc.):
// - src/main/acp/protocol/acp-session-runtime.ts, acp-session-setup.ts, acp-permission-requests.ts
// - src/main/acp/timeline/acp-session-update.ts, acp-tool-timeline.ts
// - src/main/acp/requests/acp-structured-permission-handler.ts
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { appClientInfo } from '../../app-identity.js';
import { DriverSteerError, validateApprovedTools } from '../../orchestration/agent-session-driver.js';
import type {
  AgentOutputSlice, AgentRuntimeResponse, AgentSessionDriver, AgentSessionEvents, AgentSessionPolicy,
  AgentTurnAttachment, DriverPermissionInput, PermissionApplyResult, TurnDelivery,
} from '../../orchestration/agent-session-driver.js';
import {
  DRIVER_PERMISSION_SUPPORT, clampPermissionChoice, effectivePermissionState, permissionStateFrom, samePermissionState,
  toLegacySessionPolicy, type AgentPermissionState, type ClampedPermission, type EffectivePermissionState,
  type PermissionExecutionScope,
} from '../../orchestration/agent-permissions.js';
import type { CodexModelOption, CodexSkillOption } from '../../orchestration/codex-catalog.js';
import { ahaToolDecision, parseAhaMcpToolName } from '../../orchestration/headless-workers.js';
import type { WorkerTimelineEvent, WorkerTimelineFileChange, WorkerTimelineItemStatus } from '../../orchestration/worker-timeline.js';
import { AgentProcessHandle, type AgentChild } from '../agent-process.js';
import { RedactedOutputBuffer, redactAgentQuestions, redactSecrets, redactTimelineEvent } from '../secret-redaction.js';
import { driverCapabilities } from '../driver-capabilities.js';
import {
  JSON_RPC_2_ENVELOPE, JsonlRpc, JsonlRpcClosedError, JsonlRpcError, JsonlRpcWriteError, type JsonlRecord,
} from '../jsonl-rpc.js';
import { AcpRequestError } from './acp-form-elicitation.js';
import { acpLaunchGrantsFullAccess, type AcpClaimedRequest, type AcpLaunchSpec, type AcpToolUpdate } from './acp-dialects.js';
import { acpSkillDirsSignature, parseAcpAvailableCommands, scanAcpDiskSkills, type AcpSkillDriver } from './acp-skills.js';

const PERMISSION_MODE_NAMES: Record<AgentPermissionState['permissionMode'], string> = {
  own: '沿用 CLI 配置', ask: '逐项确认', 'accept-edits': '自动接受编辑', auto: '智能代审', 'full-access': '完全访问',
};

export const ACP_PROTOCOL_VERSION = 1;
const AUTH_REQUIRED = -32000;
const OUTPUT_LIMIT = 512 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

type Obj = Record<string, unknown>;
const object = (value: unknown): Obj => (value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {});
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const numericFields = (value: unknown): Record<string, number> =>
  Object.fromEntries(Object.entries(object(value)).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));

interface ToolMemory { itemKind: 'command' | 'file_change' | 'tool_call'; input: unknown; name: string }

interface AcpTurn {
  turnKey: string;
  turnId: string;
  messages: Map<string, string>;
  lastMessage: string | null;
  textSeg: number;
  thinkSeg: number;
  activeMessageId: string | null;
  activeThoughtId: string | null;
  last: 'text' | 'thought' | 'tool' | null;
  tools: Map<string, ToolMemory>;
  retries: number;
  evidence: boolean;
  onEvidence: (() => void) | null;
  promptSeq: number;
  supersededResult: { seq: number; result: Obj; error: JsonlRpcError | null } | null;
  steering: boolean;
  compacting: boolean;
  compactionNoticed: boolean;
  compacted: boolean;
  cancelRequested: boolean;
  abort: AbortController;
  idle: Promise<void>;
  finish: () => void;
}

export interface AcpDriverOptions {
  /** How long a written prompt waits for the agent's first sign of work before it counts as accepted. */
  acceptanceWindowMs?: number;
  requestTimeoutMs?: number;
  /** Session setup can wait on the agent's own sign-in refresh. */
  setupTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** ACP `mcpServers` for every session/new|load|resume (the Aha server when orchestrating); none by default. */
  mcpServers?: readonly AcpMcpServer[];
  /** ACP uses the mounted server role and explicit worker permissions. */
  ahaMcp?: {
    role: 'coordinator' | 'worker';
    serverName?: string;
    approvedTools: readonly string[];
  };
  /** Credentials the process was given, redacted from everything the driver reports. */
  secrets?: readonly string[];
  /** The 5-choice state the session starts in; `open`'s `permission` / `policy` win when given. */
  permission?: AgentPermissionState;
  /**
   * Execution scope for this driver instance. Absent defaults to `'sandboxed-worker'`: only a
   * direct desktop conversation may get launch-granted full access or disk skill traversal.
   * Security invariant: direct sessions MUST pass `executionScope: 'direct'` here at construction;
   * `open()` and `startTurn()` only narrow `direct -> sandboxed-worker` and never widen back.
   */
  executionScope?: PermissionExecutionScope;
  /** The process was spawned with the spec's `fullAccessArgs` (see `acpLaunchArgs`). */
  launchedFullAccess?: boolean;
  /** Optional disk skill scanner override (used by tests). */
  scanDiskSkills?: typeof scanAcpDiskSkills;
}

/** An ACP stdio MCP server entry (`McpServerStdio`). */
export interface AcpMcpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

/**
 * ACP has no developer-instructions field, so session rules lead the first prompt of each process, and
 * the first one after a compaction, which may have summarized them away.
 */
export function acpPromptWithInstructions(instructions: string, prompt: string): string {
  return `${instructions}\n\n[End of AhaStudio session instructions. The message follows.]\n\n${prompt}`;
}

/** Whether the agent reads this prompt as a slash command or skill, which must come first to be recognized. */
function leadsWithCommand(prompt: string, attachments: readonly AgentTurnAttachment[]): boolean {
  return /^\s*\/[^\s/]+(?:\s|$)/u.test(prompt) || attachments.some((item) => item.type === 'skill');
}

function toolStatus(status: unknown, previous?: WorkerTimelineItemStatus): WorkerTimelineItemStatus {
  if (status === 'completed') return 'completed';
  if (status === 'failed') return 'failed';
  if (status === 'pending' || status === 'in_progress') return 'running';
  return previous ?? 'running';
}

function toolOutput(update: AcpToolUpdate): string | undefined {
  const texts = array(update.content).map(object)
    .flatMap((block) => (block.type === 'content' && object(block.content).type === 'text' ? [text(object(block.content).text) ?? ''] : []));
  if (texts.length) return texts.join('\n');
  if (update.rawOutput === undefined) return undefined;
  if (typeof update.rawOutput === 'string') return update.rawOutput;
  const raw = object(update.rawOutput);
  if (typeof raw.stdout === 'string' || typeof raw.stderr === 'string') {
    return [raw.stdout, raw.stderr].filter((part): part is string => typeof part === 'string').join('\n');
  }
  return JSON.stringify(update.rawOutput);
}

function unifiedDiff(path: string, oldText: string | null, newText: string): string {
  const lines = (value: string) => (value ? value.replace(/\n$/u, '').split('\n') : []);
  const before = oldText === null ? [] : lines(oldText);
  const after = lines(newText);
  return [`--- ${oldText === null ? '/dev/null' : `a/${path}`}`, `+++ b/${path}`, `@@ -1,${before.length} +1,${after.length} @@`,
    ...before.map((line) => `-${line}`), ...after.map((line) => `+${line}`)].join('\n');
}

function fileChanges(update: AcpToolUpdate): WorkerTimelineFileChange[] {
  return array(update.content).map(object).filter((block) => block.type === 'diff' && typeof block.path === 'string')
    .map((block) => {
      const oldText = typeof block.oldText === 'string' ? block.oldText : null;
      const path = block.path as string;
      return {
        path, change: oldText === null ? 'add' as const : 'update' as const, movePath: null,
        diff: unifiedDiff(path, oldText, text(block.newText) ?? ''), added: 0, removed: 0, truncated: false,
      };
    });
}

/** Keys ACP tools use for the file or directory they act on, same set the hook dialects read. */
const ACP_PATH_INPUT_KEYS = [
  'file_path', 'path', 'Path', 'notebook_path', 'absolute_path', 'AbsolutePath',
  'target_file', 'TargetFile', 'dir_path', 'DirPath', 'directory', 'Directory', 'filePath', 'SearchPath',
];

/** The raw command, working directory and paths of a permission request, for the host permission policy. */
function acpPolicyFacts(toolCall: Obj, command: string | undefined): { command?: string; cwd?: string; paths?: string[] } {
  const raw = object(toolCall.rawInput);
  const cwd = text(raw.cwd) ?? text(raw.Cwd) ?? text(raw.WorkingDirectory) ?? text(raw.working_dir) ?? text(raw.workingDir);
  // `locations` can still be empty at permission time (agents fill it in a later tool_call_update),
  // while the file a write tool acts on already sits in its rawInput.
  const paths = [
    ...array(toolCall.locations).map((location) => text(object(location).path)),
    ...ACP_PATH_INPUT_KEYS.map((key) => text(raw[key])),
  ].filter((path): path is string => Boolean(path));
  return {
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
    ...(paths.length ? { paths: [...new Set(paths)] } : {}),
  };
}

/** One ACP session over `session/new|load|resume` and `session/prompt`. */
export class AcpSessionDriver implements AgentSessionDriver {
  readonly provider: AcpLaunchSpec['driver'];
  readonly capabilities: { resume: boolean; steer: boolean; policies: readonly AgentSessionPolicy[] };
  private readonly rpc: JsonlRpc;
  private readonly proc: AgentProcessHandle;

  get pid(): number | null {
    return this.proc.pid;
  }
  private readonly disconnect = new AbortController();
  private readonly acceptanceWindowMs: number;
  private readonly setupTimeoutMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private readonly mcpServers: readonly AcpMcpServer[];
  private readonly ahaMcp: AcpDriverOptions['ahaMcp'] | null;
  private readonly secrets: readonly string[];
  /** Rules this agent can only take inside a prompt; null when it has them as a system prompt. */
  private promptInstructions: string | null = null;
  private pendingInstructions: string | null = null;
  private instructionsDelivered = false;
  private initialized: Obj | null = null;
  private acpSessionId: string | null = null;
  private scope: PermissionExecutionScope;
  private readonly launchedFullAccess: boolean;
  private requestedPermission: AgentPermissionState;
  /** What the host enforces now (session mode written, requests answered by it). */
  private effectivePermission: AgentPermissionState;
  /** The last request `writePermission` settled, fallback included: it is not pending any more. */
  private landedRequest: AgentPermissionState | null = null;
  private fallbackReason: string | null = null;
  private opening = false;
  private pickedWhileStarting: AgentPermissionState | null = null;
  /** Mode writes in pick order, so an earlier pick never lands after a later one. */
  private modeQueue: Promise<void> = Promise.resolve();
  /** The host wrote a session mode: going back to the agent's own mode needs a fresh process. */
  private modeSetByHost = false;
  /** A mode write got no answer: it may still land, so the mode is unknown until a relaunch. */
  private modeUnanswered = false;
  private active: AcpTurn | null = null;
  private prompts = 0;
  private currentModel: string | null = null;
  private modelOptions: { id: string; name: string; description: string }[] = [];
  private skillOptions: CodexSkillOption[] = [];
  private cachedDiskSkills: { cwd: string; dirSig: string; skills: CodexSkillOption[] } | null = null;
  private readonly scanDiskSkills: typeof scanAcpDiskSkills;
  private openCwd: string | null = null;
  private modelConfigId: string | null = null;
  private effortConfigId: string | null = null;
  private effortValues: { value: string; description: string }[] = [];
  private currentEffort: string | null = null;
  private modeConfigId: string | null = null;
  private modeValues: string[] = [];
  private currentMode: string | null = null;
  private readonly outputBuffer: RedactedOutputBuffer;
  private outputTurnKey: string | null = null;
  private disconnected = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  constructor(
    child: AgentChild,
    private readonly spec: AcpLaunchSpec,
    private readonly events: AgentSessionEvents,
    options: AcpDriverOptions = {},
  ) {
    if (options.ahaMcp) validateApprovedTools(options.ahaMcp.approvedTools);
    this.provider = spec.driver;
    this.capabilities = { resume: true, steer: driverCapabilities(spec.driver).supportsSteer, policies: driverCapabilities(spec.driver).policies };
    this.acceptanceWindowMs = options.acceptanceWindowMs ?? 1_500;
    this.setupTimeoutMs = options.setupTimeoutMs ?? 60_000;
    this.env = options.env ?? process.env;
    this.mcpServers = options.mcpServers ?? [];
    this.ahaMcp = options.ahaMcp ?? null;
    this.secrets = options.secrets ?? [];
    // Security invariant: defaults to `'sandboxed-worker'`; later calls may only narrow to
    // `'sandboxed-worker'`, never widen from `'sandboxed-worker'` to `'direct'`.
    this.scope = options.executionScope ?? 'sandboxed-worker';
    this.launchedFullAccess = options.launchedFullAccess === true;
    this.scanDiskSkills = options.scanDiskSkills ?? scanAcpDiskSkills;
    this.requestedPermission = permissionStateFrom({ permission: options.permission });
    this.effectivePermission = this.clamp(this.requestedPermission).state;
    this.outputBuffer = new RedactedOutputBuffer(this.secrets, OUTPUT_LIMIT);
    this.proc = new AgentProcessHandle(child, this.secrets);
    this.rpc = new JsonlRpc(child.stdout, child.stdin, JSON_RPC_2_ENVELOPE, {
      onRecord: (record) => this.receive(record),
      onClose: () => {
        if (this.stopping || this.disconnected) return;
        // Prefer the exit, which carries the code and lets stderr drain.
        const timer = setTimeout(() => this.transportLost(`${spec.label} 的输出已关闭`), 100);
        void this.proc.closed.then(() => clearTimeout(timer));
      },
    }, { requestTimeoutMs: options.requestTimeoutMs ?? 30_000 });
    void this.proc.closed.then(({ code, signal }) =>
      this.transportLost(`${spec.label} 已退出（${code ?? signal ?? 'unknown'}）`, code));
  }

  get alive(): boolean { return !this.disconnected && !this.stopping; }
  get processExited(): boolean { return this.proc.processExited; }
  get exitConfirmed(): Promise<void> { return this.proc.exitConfirmed; }
  get busy(): boolean { return this.active !== null; }
  get closing(): boolean { return this.stopping; }
  get sessionId(): string | null { return this.acpSessionId; }
  get latestTurnKey(): string | null { return this.outputTurnKey; }
  get effectiveModel(): string | null { return this.currentModel; }
  get effectiveEffort(): string | null { return this.currentEffort; }

  /** The legacy tier of the enforced state, for the Aha tool contract. */
  private get policy(): AgentSessionPolicy {
    return toLegacySessionPolicy(this.effectivePermission.permissionMode, this.effectivePermission.readOnly);
  }

  private clamp(state: AgentPermissionState): ClampedPermission {
    return clampPermissionChoice(DRIVER_PERMISSION_SUPPORT[this.spec.driver], state, this.scope);
  }

  /** Live where the agent allows it; launch-granted full access and a return to `own` relaunch. */
  async applyPermissionMode(state: AgentPermissionState): Promise<PermissionApplyResult> {
    if (this.opening) {
      this.permissionPickedWhileStarting(state);
      return { status: 'pending-next-turn', state: this.permissionSnapshot() };
    }
    if (this.requiresRelaunchForPermission(state)) {
      this.requestedPermission = { ...state };
      return { status: 'needs-relaunch', state: this.emitPermissionState() };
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
    if (this.modeUnanswered) return true;
    const clamped = this.clamp(state).state;
    const config = this.spec.permissionModeConfig;
    if (config?.fullAccessAtLaunch && acpLaunchGrantsFullAccess(this.spec, clamped, this.scope) !== this.launchedFullAccess) return true;
    return Boolean(config) && clamped.permissionMode === 'own' && !clamped.readOnly && this.modeSetByHost;
  }

  async settlePermissionTransition(): Promise<boolean> {
    await this.modeQueue;
    return !this.modeUnanswered;
  }

  private permissionSnapshot(): EffectivePermissionState {
    const clamped = this.clamp(this.requestedPermission);
    return effectivePermissionState({
      requested: this.requestedPermission,
      effective: this.effectivePermission,
      reported: this.currentMode,
      pendingNextTurn: this.landedRequest
        ? !samePermissionState(this.landedRequest, this.requestedPermission)
        : !samePermissionState(clamped.state, this.effectivePermission),
      fallbackReason: clamped.fallbackReason ?? this.fallbackReason,
      activeMode: this.modeUnanswered ? null : this.effectivePermission.permissionMode,
    });
  }

  private emitPermissionState(): EffectivePermissionState {
    const state = this.permissionSnapshot();
    this.events.onPermissionStateChanged?.(state);
    return state;
  }

  /** The host answers ordinary permission requests itself (with `allow_once` only). */
  private get hostAnswersRequests(): boolean {
    const state = this.effectivePermission;
    if (state.readOnly || state.permissionMode !== 'full-access') return false;
    // A launch-granted full access is the agent's own; what still asks (plan approvals) is the person's.
    return !(this.spec.permissionModeConfig?.fullAccessAtLaunch && this.launchedFullAccess);
  }

  /** Models the agent offered for this session (none before `open`). */
  models(): CodexModelOption[] {
    const images = object(object(this.initialized?.agentCapabilities).promptCapabilities).image === true;
    return this.modelOptions.map((option) => ({
      id: option.id, model: option.id, displayName: option.name || option.id, description: option.description,
      isDefault: option.id === this.currentModel, efforts: this.effortValues, defaultEffort: this.currentEffort, images,
    }));
  }

  /** Skills and commands from ACP `available_commands_update` merged with local skill folders. */
  skills(): CodexSkillOption[] {
    return this.skillOptions;
  }

  private skillDriver(): AcpSkillDriver | null {
    return this.provider === 'antigravity' || this.provider === 'opencode' ? this.provider : null;
  }

  /**
   * Scans disk skills only for direct desktop sessions and caches them per `(cwd, dirSig)` so
   * `available_commands_update` reuses the `open()` scan when top-level skill directories have not
   * changed, while still detecting newly added/removed local skills during a long session.
   * Headless workers (`sandboxed-worker`) have no skill picker and skip disk traversal completely.
   */
  private loadDiskSkills(skillDriver: AcpSkillDriver, cwd: string, refresh = false): CodexSkillOption[] {
    if (this.scope === 'sandboxed-worker') return [];
    const dirSig = acpSkillDirsSignature(skillDriver, cwd, { env: this.env });
    if (
      !refresh
      && this.cachedDiskSkills
      && this.cachedDiskSkills.cwd === cwd
      && this.cachedDiskSkills.dirSig === dirSig
    ) {
      return this.cachedDiskSkills.skills;
    }
    const skills = this.scanDiskSkills(skillDriver, cwd, { env: this.env });
    this.cachedDiskSkills = { cwd, dirSig, skills };
    return skills;
  }

  /**
   * Opens or resumes the ACP session.
   *
   * Security invariant for `executionScope`: this parameter may only narrow `this.scope`
   * (`direct -> sandboxed-worker`) and MUST NEVER widen `'sandboxed-worker'` to `'direct'`.
   * Direct desktop sessions must declare `executionScope: 'direct'` in the constructor options;
   * otherwise both permissions and disk skill scanning stay restricted to `'sandboxed-worker'`.
   */
  async open({ cwd, model, effort, restoreSavedEffort, policy, resumeSessionId, developerInstructions, permission, executionScope }: {
    cwd: string; model: string | null; effort?: string | null; restoreSavedEffort?: boolean; policy: AgentSessionPolicy; resumeSessionId?: string;
    network?: boolean; developerInstructions?: string;
  } & DriverPermissionInput): Promise<string> {
    // Narrow-only security invariant: must run before `loadDiskSkills` and any session setup so a
    // narrowed worker never traverses disk skills or exercises direct-session privileges.
    if (executionScope === 'sandboxed-worker') this.scope = 'sandboxed-worker';
    this.opening = true;
    this.openCwd = cwd;
    const skillDriver = this.skillDriver();
    if (skillDriver) {
      if (this.scope === 'sandboxed-worker') {
        this.cachedDiskSkills = null;
        this.skillOptions = [];
      } else {
        this.skillOptions = this.loadDiskSkills(skillDriver, cwd, true);
      }
    }
    try {
      const initialized = await this.initialize();
      const instructions = developerInstructions?.trim() || null;
      const sessionMeta = instructions ? this.spec.dialect.systemPromptMeta?.(initialized, instructions) : undefined;
      const params = {
        cwd,
        mcpServers: this.mcpServers.map((server) => ({ ...server, args: [...server.args], env: [...server.env] })),
        ...(sessionMeta ? { _meta: sessionMeta } : {}),
      };
      const capabilities = object(initialized.agentCapabilities);
      let method = 'session/new';
      if (resumeSessionId) {
        // Prefer session/resume over session/load so agents that advertise both (agy, grok) do not replay full history.
        if (object(capabilities.sessionCapabilities).resume) method = 'session/resume';
        else if (capabilities.loadSession === true) method = 'session/load';
        else throw new Error(`${this.spec.label} 不支持恢复会话`);
      }
      const response = object(await this.withSignIn(initialized, () => this.rpc.request(
        method, resumeSessionId ? { ...params, sessionId: resumeSessionId } : params, { timeoutMs: this.setupTimeoutMs },
      )));
      const id = resumeSessionId ?? text(response.sessionId);
      if (!id) throw new Error(`${this.spec.label} 没有返回会话 ID`);
      this.acpSessionId = id;
      this.readSessionOptions(response);
      if (model && model !== this.currentModel) await this.setModel(model);
      const supported = this.effortConfigId && this.effortValues.some(option => option.value === effort);
      if (effort && effort !== this.currentEffort && (!restoreSavedEffort || supported)) {
        await this.setEffort(effort);
      }
      await this.applyPermission(permissionStateFrom({ permission, policy }), permission ? undefined : policy);
      const picked = this.pickedWhileStarting;
      this.pickedWhileStarting = null;
      if (picked && !samePermissionState(picked, this.requestedPermission) && !this.requiresRelaunchForPermission(picked)) {
        await this.applyPermission(picked);
      } else if (picked) {
        this.requestedPermission = { ...picked };
        this.emitPermissionState();
      }
      this.promptInstructions = instructions && !sessionMeta ? instructions : null;
      this.pendingInstructions = this.promptInstructions;
      this.instructionsDelivered = false;
      return id;
    } catch (error) {
      throw new Error(this.proc.withStderr(this.redact(this.describe(error)), (value) => this.redact(value)));
    } finally {
      this.opening = false;
    }
  }

  startTurn(input: {
    turnKey: string; prompt: string; effort?: string | null; model?: string | null; policy?: AgentSessionPolicy;
    network?: boolean; attachments?: readonly AgentTurnAttachment[];
  } & DriverPermissionInput): Promise<TurnDelivery> {
    return this.runPrompt(input, true);
  }

  private async runPrompt({ turnKey, prompt, effort, model, policy, attachments = [], permission, executionScope }: {
    turnKey: string; prompt: string; effort?: string | null; model?: string | null; policy?: AgentSessionPolicy;
    network?: boolean; attachments?: readonly AgentTurnAttachment[];
  } & DriverPermissionInput, withInstructions: boolean, compacting = false): Promise<TurnDelivery> {
    if (!this.alive || !this.acpSessionId || this.active) {
      return { status: 'not_accepted', reason: `${this.spec.label} 会话已关闭或正忙` };
    }
    // A turn may narrow the scope to a sandboxed worker, never widen it.
    if (executionScope === 'sandboxed-worker') this.scope = 'sandboxed-worker';
    const requested = permission || policy ? permissionStateFrom({ permission, policy }) : null;
    if (requested && this.requiresRelaunchForPermission(requested)) {
      return { status: 'not_accepted', reason: `需要重启 ${this.spec.label} 才能切换到这个权限` };
    }
    try {
      if (model && model !== this.currentModel) await this.setModel(model);
      if (effort && effort !== this.currentEffort) await this.setEffort(effort);
      if (requested) await this.applyPermission(requested, permission ? undefined : policy);
    } catch (error) {
      return { status: this.alive ? 'not_accepted' : 'unknown_acceptance', reason: this.redact(this.describe(error)) };
    }
    const deferred = this.instructionsDelivered && leadsWithCommand(prompt, attachments);
    const instructions = withInstructions && !deferred ? this.pendingInstructions : null;
    let blocks: Obj[];
    try {
      blocks = this.promptBlocks(instructions ? acpPromptWithInstructions(instructions, prompt) : prompt, attachments);
    } catch (error) {
      return { status: 'not_accepted', reason: this.redact(this.describe(error)) };
    }
    let finish!: () => void;
    const idle = new Promise<void>((resolve) => { finish = resolve; });
    const turn: AcpTurn = {
      turnKey, turnId: `prompt-${++this.prompts}`, messages: new Map(), lastMessage: null, textSeg: 0, thinkSeg: 0,
      activeMessageId: null, activeThoughtId: null, last: null,
      tools: new Map(), retries: 0, evidence: false, onEvidence: null, promptSeq: 1, supersededResult: null, steering: false,
      compacting, compactionNoticed: false, compacted: false, cancelRequested: false,
      abort: new AbortController(), idle, finish,
    };
    this.active = turn;
    if (this.outputTurnKey !== turnKey) {
      this.outputTurnKey = turnKey;
      this.outputBuffer.reset();
    }
    const reply = this.rpc.request('session/prompt', { sessionId: this.acpSessionId, prompt: blocks }, { timeoutMs: null });
    const delivery = await new Promise<TurnDelivery>((resolve) => {
      const timer = setTimeout(() => resolve(this.alive
        ? { status: 'accepted' }
        : { status: 'unknown_acceptance', reason: `${this.spec.label} 在确认收到消息前断开` }), this.acceptanceWindowMs);
      const done = (value: TurnDelivery) => {
        clearTimeout(timer);
        turn.onEvidence = null;
        resolve(value);
      };
      turn.onEvidence = () => done({ status: 'accepted' });
      if (turn.evidence) done({ status: 'accepted' });
      reply.then(
        () => done({ status: 'accepted' }),
        (error: unknown) => {
          if (turn.evidence) return done({ status: 'accepted' });
          // Only a refusal the agent sent before any work, or a write that never left, is safe to resend.
          if (error instanceof JsonlRpcWriteError || (error instanceof JsonlRpcError && this.alive)) {
            return done({ status: 'not_accepted', reason: this.describe(error) });
          }
          done({ status: 'unknown_acceptance', reason: this.describe(error) });
        },
      );
    });
    if (delivery.status !== 'accepted') {
      this.finishTurn(turn);
      return { ...delivery, reason: this.redact(delivery.reason) };
    }
    if (instructions) {
      this.instructionsDelivered = true;
      // A compaction can finish before acceptance is seen, and may have swallowed this very prompt.
      if (!turn.compacted) this.pendingInstructions = null;
    }
    turn.evidence = true;
    this.timeline(turn, { type: 'turn_started', turnId: turn.turnId });
    this.events.onTurnStarted(turnKey);
    const mySeq = turn.promptSeq;
    void reply.then(
      (result) => this.handlePromptSettled(turn, mySeq, object(result), null),
      (error: unknown) => {
        if (error instanceof JsonlRpcError) this.handlePromptSettled(turn, mySeq, {}, error);
      },
    );
    return delivery;
  }

  private takeSupersededResult(turn: AcpTurn): AcpTurn['supersededResult'] {
    const prev = turn.supersededResult;
    turn.supersededResult = null;
    return prev;
  }

  private handlePromptSettled(turn: AcpTurn, seq: number, result: Obj, error: JsonlRpcError | null): void {
    if (this.active !== turn) return;
    if (turn.promptSeq !== seq) {
      // Remember the previous prompt's completion only while a concurrent steer is still in flight
      // in case the steered prompt is rejected before taking over.
      if (seq < turn.promptSeq) turn.supersededResult = { seq, result, error };
      return;
    }
    this.completeTurn(turn, result, error);
  }

  /** Steers a running ACP turn via `_session/steering` (OpenCode) or concurrent `session/prompt` (Antigravity). */
  async steer(expectedTurnId: string, promptText: string): Promise<{ turnId: string }> {
    const trimmed = promptText.trim();
    const turn = this.active;
    if (!trimmed || !this.alive || !this.acpSessionId || !turn || turn.turnId !== expectedTurnId || turn.cancelRequested || turn.compacting || turn.steering) {
      throw new DriverSteerError(`${this.spec.label} 当前无法接收新的引导，指令未发送`, 'not_sent');
    }
    const blocks = [{ type: 'text', text: trimmed }];

    if (this.spec.dialect.sessionSteering?.(this.initialized ?? {})) {
      turn.steering = true;
      try {
        const reply = object(await this.rpc.request(
          '_session/steering',
          { sessionId: this.acpSessionId, prompt: blocks },
          { timeoutMs: 10_000 },
        ));
        const outcome = text(reply.outcome);
        if (outcome === 'promptRequired' || outcome === 'rejected') {
          throw new DriverSteerError(`${this.spec.label} 当前回合已结束，引导未发送`, 'not_sent');
        }
        this.closeStreamSegment(turn, 'both');
        turn.textSeg++;
        turn.thinkSeg++;
        turn.last = null;
        this.timeline(turn, {
          type: 'item',
          item: {
            id: `steer-${randomUUID()}`,
            kind: 'message',
            role: 'user',
            text: this.redact(trimmed),
            status: 'completed',
            completedAt: Date.now(),
          },
        });
        return { turnId: turn.turnId };
      } catch (error) {
        if (error instanceof DriverSteerError) throw error;
        if (error instanceof JsonlRpcWriteError || (error instanceof JsonlRpcError && this.alive)) {
          throw new DriverSteerError(this.redact(this.describe(error)), 'not_sent');
        }
        throw new DriverSteerError(`无法确认 ${this.spec.label} 是否收到引导，未自动重发`, 'unknown');
      } finally {
        turn.steering = false;
      }
    }

    if (this.spec.dialect.promptSteers) {
      turn.steering = true;
      const prevSeq = turn.promptSeq;
      const nextSeq = prevSeq + 1;
      turn.promptSeq = nextSeq;
      turn.supersededResult = null;
      this.closeStreamSegment(turn, 'both');
      turn.textSeg++;
      turn.thinkSeg++;
      turn.last = null;
      try {
        const reply = this.rpc.request(
          'session/prompt',
          { sessionId: this.acpSessionId, prompt: blocks },
          { timeoutMs: null },
        );
        let settled = false;
        const accepted = await new Promise<'accepted' | 'not_sent' | 'unknown'>((resolve) => {
          const finishWait = (status: 'accepted' | 'not_sent' | 'unknown') => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            turn.abort.signal.removeEventListener('abort', onAbort);
            this.disconnect.signal.removeEventListener('abort', onAbort);
            if (turn.onEvidence === onSteerEvidence) turn.onEvidence = null;
            resolve(status);
          };
          const onSteerEvidence = () => finishWait('accepted');
          const onAbort = () => finishWait('unknown');
          const timer = setTimeout(() => finishWait(this.alive ? 'accepted' : 'unknown'), this.acceptanceWindowMs);
          turn.abort.signal.addEventListener('abort', onAbort, { once: true });
          this.disconnect.signal.addEventListener('abort', onAbort, { once: true });
          turn.onEvidence = onSteerEvidence;
          reply.then(
            () => finishWait('accepted'),
            (error: unknown) => {
              if (error instanceof JsonlRpcWriteError || (error instanceof JsonlRpcError && this.alive)) {
                finishWait('not_sent');
              } else {
                finishWait('unknown');
              }
            },
          );
        });
        if (accepted !== 'accepted') {
          if (accepted === 'not_sent' && this.active === turn && turn.promptSeq === nextSeq) {
            turn.promptSeq = prevSeq;
            const prev = this.takeSupersededResult(turn);
            if (prev && prev.seq === prevSeq) this.completeTurn(turn, prev.result, prev.error);
          }
          throw new DriverSteerError(
            accepted === 'not_sent'
              ? `${this.spec.label} 拒绝了本轮引导，指令未发送`
              : `无法确认 ${this.spec.label} 是否收到引导，未自动重发`,
            accepted,
          );
        }
        turn.supersededResult = null;
        this.timeline(turn, {
          type: 'item',
          item: {
            id: `steer-${randomUUID()}`,
            kind: 'message',
            role: 'user',
            text: this.redact(trimmed),
            status: 'completed',
            completedAt: Date.now(),
          },
        });
        void reply.then(
          (result) => this.handlePromptSettled(turn, nextSeq, object(result), null),
          (error: unknown) => {
            if (error instanceof JsonlRpcError) this.handlePromptSettled(turn, nextSeq, {}, error);
          },
        );
        return { turnId: turn.turnId };
      } finally {
        turn.steering = false;
      }
    }

    throw new DriverSteerError(`${this.spec.label} 当前不支持运行中实时引导`, 'not_sent');
  }

  /** Runs the agent's own `/compact` command as a turn. */
  async compactThread(turnKey: string): Promise<TurnDelivery> {
    if (!this.spec.dialect.compactCommand) return { status: 'not_accepted', reason: `${this.spec.label} 不支持压缩上下文` };
    return this.runPrompt({ turnKey, prompt: this.spec.dialect.compactCommand }, false, true);
  }

  async interrupt(): Promise<boolean> {
    const turn = this.active;
    if (!this.alive || !turn || !this.acpSessionId) return false;
    turn.cancelRequested = true;
    turn.abort.abort();
    try {
      await this.rpc.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.acpSessionId } });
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

  /** How this session's role answers an Aha tool call, recognized by the names the agent reports; null otherwise. */
  private ahaDecision(toolCall: Obj): 'allow' | 'ask' | 'deny' | null {
    if (!this.ahaMcp) return null;
    const serverName = this.ahaMcp.serverName ?? 'aha';
    const isAhaServer = (value: string | undefined) => value === serverName || value === 'aha' || value === 'aha_orchestration';
    const meta = object(object(toolCall._meta)['x.ai/tool']);
    const metaServer = text(meta.server);
    const raw = object(toolCall.rawInput);
    const rawServer = text(raw.ServerName) ?? text(raw.serverName) ?? text(raw.server);
    const rawTool = text(raw.ToolName) ?? text(raw.toolName) ?? text(raw.tool);
    const names = [
      this.spec.dialect.toolName?.(toolCall as AcpToolUpdate), text(toolCall.name), text(toolCall.title), text(meta.name),
      isAhaServer(metaServer) && text(meta.name) ? `${metaServer}__${text(meta.name)}` : undefined,
      isAhaServer(rawServer) && rawTool ? `${rawServer}__${rawTool}` : undefined,
    ];
    const tool = names.map(parseAhaMcpToolName).find(Boolean);
    return tool ? ahaToolDecision(this.ahaMcp.role, tool, this.policy, {
      approvedTools: this.ahaMcp.approvedTools,
    }) : null;
  }

  close(interrupt = false): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.stopPromise = (async () => {
      if (interrupt && this.active && !this.disconnected && this.acpSessionId) {
        this.active.cancelRequested = true;
        this.active.abort.abort();
        await this.rpc.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.acpSessionId } }).catch(() => {});
        await this.waitForIdle(2_000);
      }
      this.disconnect.abort();
      this.rpc.close();
      await this.proc.kill();
    })();
    return this.stopPromise;
  }

  private initialize(): Promise<Obj> {
    if (this.initialized) return Promise.resolve(this.initialized);
    return this.rpc.request('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, ...this.spec.dialect.clientCapabilities },
      clientInfo: appClientInfo(),
    }).then((value) => {
      const response = object(value);
      if (response.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new Error(`${this.spec.label} 使用不支持的 ACP 版本 ${String(response.protocolVersion)}`);
      }
      this.initialized = response;
      return response;
    });
  }

  private async withSignIn<T>(initialized: Obj, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!(error instanceof JsonlRpcError) || error.code !== AUTH_REQUIRED) throw error;
      const advertised = array(initialized.authMethods).map(object).map((method) => text(method.id)).filter((id): id is string => Boolean(id));
      const methodId = this.spec.dialect.authMethod?.(advertised, this.env);
      if (!methodId) throw new Error(`${this.spec.label} 需要先登录：请在终端运行 ${this.spec.command} 完成登录后重试`);
      await this.rpc.request('authenticate', { methodId }, { timeoutMs: this.setupTimeoutMs });
      return run();
    }
  }

  private readSessionOptions(response: Obj): void {
    const models = object(response.models);
    const listed = array(models.availableModels).map(object).filter((model) => typeof model.modelId === 'string');
    if (listed.length) {
      this.modelOptions = listed.map((model) => ({
        id: model.modelId as string, name: text(model.name) ?? (model.modelId as string), description: text(model.description) ?? '',
      }));
      this.currentModel = text(models.currentModelId) ?? this.currentModel;
    }
    this.readConfigOptions(response.configOptions);
    const modes = object(response.modes);
    const available = array(modes.availableModes).map(object).map((mode) => text(mode.id)).filter((id): id is string => Boolean(id));
    if (!this.modeConfigId) {
      // A reported current mode stands on its own: an empty catalog does not mean no native mode.
      const current = text(modes.currentModeId);
      if (available.length) {
        this.modeValues = available;
        this.currentMode = current ?? null;
      } else if (current) {
        this.currentMode = current;
      }
    }
  }

  private readConfigOptions(value: unknown): void {
    for (const option of array(value).map(object)) {
      const id = text(option.id);
      if (!id) continue;
      const values = array(option.options).map(object).filter((entry) => typeof entry.value === 'string');
      if (option.category === 'model') {
        this.modelConfigId = id;
        this.currentModel = text(option.currentValue) ?? this.currentModel;
        this.modelOptions = values.map((entry) => ({
          id: entry.value as string, name: text(entry.name) ?? (entry.value as string), description: text(entry.description) ?? '',
        }));
      } else if (option.category === 'thought_level') {
        this.effortConfigId = id;
        this.currentEffort = text(option.currentValue) ?? this.currentEffort;
        this.effortValues = values.map((entry) => ({ value: entry.value as string, description: text(entry.name) ?? '' }));
      } else if (option.category === 'mode') {
        this.modeConfigId = id;
        this.currentMode = text(option.currentValue) ?? this.currentMode;
        this.modeValues = values.map((entry) => entry.value as string);
      }
    }
  }

  private async setModel(model: string): Promise<void> {
    if (!this.modelOptions.some((option) => option.id === model)) throw new Error(`${this.spec.label} 没有提供模型 ${model}`);
    if (this.modelConfigId) {
      const response = object(await this.rpc.request('session/set_config_option', {
        sessionId: this.acpSessionId, configId: this.modelConfigId, value: model,
      }));
      this.readConfigOptions(response.configOptions);
    } else {
      await this.rpc.request('session/set_model', { sessionId: this.acpSessionId, modelId: model });
    }
    this.currentModel = model;
  }

  private async setEffort(effort: string): Promise<void> {
    if (!this.effortConfigId || !this.effortValues.some((option) => option.value === effort)) {
      throw new Error(`${this.spec.label} 不支持推理强度 ${effort}`);
    }
    const response = object(await this.rpc.request('session/set_config_option', {
      sessionId: this.acpSessionId, configId: this.effortConfigId, value: effort,
    }));
    this.readConfigOptions(response.configOptions);
    this.currentEffort = effort;
  }

  /** Serialized: each pick's mode write waits for the one before it. */
  private applyPermission(state: AgentPermissionState, legacyPolicy?: AgentSessionPolicy): Promise<void> {
    const run = this.modeQueue.then(() => this.writePermission(state, legacyPolicy));
    this.modeQueue = run.catch(() => undefined);
    return run;
  }

  /** The session mode a state needs, or null when the agent's current mode stays. */
  private sessionModeFor(state: AgentPermissionState): string | null {
    const readOnlyMode = this.spec.dialect.readOnlyMode;
    if (state.readOnly) return readOnlyMode?.value ?? null;
    const config = this.spec.permissionModeConfig;
    if (config) return state.permissionMode === 'own' ? null : config.values[state.permissionMode] ?? config.values.ask;
    if (readOnlyMode && (state.permissionMode !== 'own' || this.currentMode === readOnlyMode.value)) return readOnlyMode.normal;
    return null;
  }

  private async writePermission(state: AgentPermissionState, legacyPolicy?: AgentSessionPolicy): Promise<void> {
    if (legacyPolicy && !driverCapabilities(this.spec.driver).policies.includes(legacyPolicy)) {
      throw new Error(`${this.spec.label} 不支持「${legacyPolicy}」权限档位`);
    }
    const clamped = this.clamp(state);
    let effective = clamped.state;
    let reason = clamped.fallbackReason;
    let wanted = this.sessionModeFor(effective);
    if (wanted && !this.modeValues.includes(wanted) && this.currentMode !== wanted) {
      if (effective.readOnly) throw new Error(`${this.spec.label} 没有只读模式`);
      const config = this.spec.permissionModeConfig;
      if (config && effective.permissionMode !== 'ask' && this.modeValues.includes(config.values.ask)) {
        // The agent does not offer this mode now: fall back to asking, never wider.
        reason = [reason, `mode_unavailable:${effective.permissionMode}`].filter(Boolean).join(',');
        effective = { permissionMode: 'ask', readOnly: false };
        wanted = config.values.ask;
      } else if (this.currentMode !== null || this.modeValues.length > 0) {
        // The agent runs a native mode we cannot move it out of: the pick is not applied.
        throw new Error(`${this.spec.label} 当前没有提供与「${PERMISSION_MODE_NAMES[effective.permissionMode]}」对应的模式，权限保持不变`);
      } else {
        // The agent advertises no native modes at all: the host's own answers to its permission
        // requests carry the pick, so there is no native mode to claim or confirm. The host itself
        // enforces only ask and full access; any other pick runs (and is reported) as ask.
        wanted = null;
        if (effective.permissionMode !== 'ask' && effective.permissionMode !== 'full-access' && effective.permissionMode !== 'own') {
          reason = [reason, `mode_unavailable:${effective.permissionMode}`].filter(Boolean).join(',');
          effective = { permissionMode: 'ask', readOnly: effective.readOnly };
        }
      }
    }
    if (wanted && this.currentMode !== wanted) {
      try {
        if (this.modeConfigId) {
          const response = object(await this.rpc.request('session/set_config_option', {
            sessionId: this.acpSessionId, configId: this.modeConfigId, value: wanted,
          }));
          this.readConfigOptions(response.configOptions);
        } else {
          await this.rpc.request('session/set_mode', { sessionId: this.acpSessionId, modeId: wanted });
        }
      } catch (error) {
        // Only the agent's refusal proves the old mode held; otherwise it may still land.
        if (!(error instanceof JsonlRpcError)) this.modeUnanswered = true;
        throw error;
      }
      this.currentMode = wanted;
      this.modeSetByHost = true;
    }
    this.requestedPermission = { ...state };
    this.landedRequest = { ...state };
    this.effectivePermission = effective;
    this.fallbackReason = reason;
    this.emitPermissionState();
  }

  private promptBlocks(prompt: string, attachments: readonly AgentTurnAttachment[]): Obj[] {
    const images = object(object(this.initialized?.agentCapabilities).promptCapabilities).image === true;
    const blocks: Obj[] = [];
    const notes: string[] = [];
    const missingSkills: string[] = [];
    let rewrittenPrompt = prompt;
    const escapeRe = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    for (const item of attachments) {
      if (item.type === 'skill') {
        const name = item.name.trim().replace(/^\/+/u, '');
        if (!name) continue;
        const dollarToken = new RegExp(`(^|\\s)\\$${escapeRe(name)}(?=$|\\s|[,.;!?，。；！？])`, 'gu');
        const slashToken = new RegExp(`(^|\\s)/${escapeRe(name)}(?=$|\\s|[,.;!?，。；！？])`, 'u');
        if (dollarToken.test(rewrittenPrompt)) {
          rewrittenPrompt = rewrittenPrompt.replace(dollarToken, `$1/${name}`);
        } else if (!slashToken.test(rewrittenPrompt)) {
          missingSkills.push(`/${name}`);
        }
        continue;
      }
      const name = (item.name || basename(item.path)).replace(/"/gu, "'");
      const mime = IMAGE_MIME[extname(item.path).toLowerCase()];
      if (item.type === 'localImage' && images && mime) {
        const bytes = readFileSync(item.path);
        if (bytes.length > MAX_IMAGE_BYTES) throw new Error('图片不能超过 10MB');
        blocks.push({ type: 'image', mimeType: mime, data: bytes.toString('base64') });
      }
      notes.push(`[Attached ${item.type === 'localImage' ? 'image' : 'file'} "${name}" is saved at: ${item.path}]`);
    }
    const skillPrefix = missingSkills.length > 0 ? missingSkills.join(' ') : '';
    const lead = skillPrefix && rewrittenPrompt.trim()
      ? `${skillPrefix} ${rewrittenPrompt}`
      : skillPrefix || rewrittenPrompt;
    const body = [lead, ...notes].filter(Boolean).join('\n\n');
    return [...(body ? [{ type: 'text', text: body }] : []), ...blocks];
  }

  private receive(record: JsonlRecord): void {
    if (this.disconnected) return;
    const method = text(record.method);
    if (!method) return;
    const id = record.id;
    if (typeof id === 'number' || typeof id === 'string') {
      void this.answer(id, method, record.params);
      return;
    }
    const params = object(record.params);
    const turn = this.active;
    const update = method === 'session/update'
      ? object(params.update)
      : this.spec.dialect.extensionUpdate?.(method, object(params.update));
    if (!update) return;
    // OpenCode can emit `available_commands_update` in the same stdout chunk as `session/new`
    // before the `open()` microtask records `this.acpSessionId`.
    if (update.sessionUpdate === 'available_commands_update' && (!this.acpSessionId || params.sessionId === this.acpSessionId)) {
      const skillDriver = this.skillDriver();
      if (skillDriver) {
        const disk = this.openCwd ? this.loadDiskSkills(skillDriver, this.openCwd) : [];
        this.skillOptions = parseAcpAvailableCommands(skillDriver, update.availableCommands, disk);
      }
      return;
    }
    // A reopened session replays its history; only the running prompt's updates are shown.
    if (params.sessionId !== this.acpSessionId) return;
    if (update.sessionUpdate === 'config_option_update') {
      this.readConfigOptions(update.configOptions);
      this.emitPermissionState();
      if (turn) this.sawEvidence(turn);
      return;
    }
    if (update.sessionUpdate === 'usage_update') {
      // Some ACP agents (Antigravity, Grok) emit the pre-compaction summarization total during `/compact`.
      if (turn?.compacting && this.spec.dialect.compactionUsageIsStale) return;
      // `used` is the session's current context occupancy and `size` its window (ACP usage_update).
      const used = typeof update.used === 'number' && update.used > 0 ? update.used : 0;
      const size = typeof update.size === 'number' && update.size > 0 ? update.size : null;
      if (used > 0) {
        try {
          this.events.onContextUsage?.({ usage: { totalTokens: used }, contextWindow: size });
        } catch (error) {
          console.warn('[agent-drivers] ACP context usage listener failed:', error);
        }
      }
      return;
    }
    if (!turn) {
      if (update.sessionUpdate === 'compaction_update' && update.status === 'completed') this.contextCompacted();
      return;
    }
    this.sawEvidence(turn);
    this.applyUpdate(turn, update);
  }

  private contextCompacted(): void {
    this.pendingInstructions = this.promptInstructions;
    if (this.active) this.active.compacted = true;
    try { this.events.onContextCompacted?.(); } catch (error) {
      console.warn('[agent-drivers] ACP compaction listener failed:', error);
    }
  }

  private sawEvidence(turn: AcpTurn): void {
    const callback = turn.onEvidence;
    if (callback) {
      turn.onEvidence = null;
      callback();
    }
    if (turn.evidence) return;
    turn.evidence = true;
  }

  private applyUpdate(turn: AcpTurn, update: Obj): void {
    switch (update.sessionUpdate) {
      case 'compaction_update': {
        const status = text(update.status);
        if (status === 'in_progress') {
          this.timeline(turn, { type: 'notice', id: `compact:${turn.turnId}`, level: 'info', text: '正在压缩上下文…' });
        } else if (status === 'completed') {
          turn.compactionNoticed = true;
          this.timeline(turn, { type: 'notice', id: `compact:${turn.turnId}`, level: 'info', text: '上下文已压缩' });
          this.contextCompacted();
        } else if (status === 'failed' || status === 'cancelled') {
          turn.compactionNoticed = true;
          const cause = text(object(update.error).message) ?? text(update.error);
          this.timeline(turn, {
            type: 'notice', id: `compact:${turn.turnId}`, level: 'warning',
            text: status === 'cancelled' ? '压缩上下文已取消' : cause ? `压缩上下文失败：${this.redact(cause)}` : '压缩上下文失败',
          });
        }
        return;
      }
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const content = object(update.content);
        const chunk = text(content.text);
        if (content.type !== 'text' || !chunk) return;
        const thought = update.sessionUpdate === 'agent_thought_chunk';
        const retry = thought ? undefined : this.spec.dialect.retryNotice?.(chunk);
        if (retry) {
          this.timeline(turn, { type: 'notice', id: `retry:${turn.turnId}:${++turn.retries}`, level: 'warning', text: retry });
          return;
        }
        const messageId = text(update.messageId);
        if (thought) {
          this.closeStreamSegment(turn, 'text');
          if (turn.last === 'text' || turn.last === 'tool') turn.thinkSeg++;
          turn.last = 'thought';
          const id = messageId ? `think:${messageId}` : `think:${turn.turnId}:${turn.thinkSeg}`;
          if (turn.activeThoughtId && turn.activeThoughtId !== id) this.closeStreamSegment(turn, 'thought');
          turn.activeThoughtId = id;
          this.timeline(turn, { type: 'delta', id, kind: 'reasoning', field: 'text', delta: chunk });
          return;
        }
        this.closeStreamSegment(turn, 'thought');
        if (turn.last === 'thought' || turn.last === 'tool') turn.textSeg++;
        turn.last = 'text';
        const id = messageId ? `msg:${messageId}` : `msg:${turn.turnId}:${turn.textSeg}`;
        if (turn.activeMessageId && turn.activeMessageId !== id) this.closeStreamSegment(turn, 'text');
        turn.activeMessageId = id;
        turn.messages.set(id, (turn.messages.get(id) ?? '') + chunk);
        turn.lastMessage = id;
        this.append(chunk);
        this.timeline(turn, { type: 'delta', id, kind: 'message', field: 'text', delta: chunk });
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        if (typeof update.toolCallId === 'string') this.applyTool(turn, update as AcpToolUpdate);
        return;
      case 'plan': {
        const steps = array(update.entries).map(object).map((entry) => ({
          step: text(entry.content) ?? '',
          status: entry.status === 'completed' ? 'completed' as const : entry.status === 'in_progress' ? 'in_progress' as const : 'pending' as const,
        }));
        this.timeline(turn, {
          type: 'item',
          item: {
            id: `plan:${turn.turnId}`, kind: 'plan', explanation: null, steps,
            status: steps.length > 0 && steps.every((step) => step.status === 'completed') ? 'completed' : 'running',
          },
        });
        return;
      }
      case 'current_mode_update':
        this.currentMode = text(update.currentModeId) ?? this.currentMode;
        this.emitPermissionState();
        return;
      default:
        return;
    }
  }

  private applyTool(turn: AcpTurn, raw: AcpToolUpdate): void {
    this.closeStreamSegment(turn, 'both');
    const update = this.spec.dialect.normalizeToolUpdate?.(raw) ?? raw;
    const known = turn.tools.get(update.toolCallId);
    const input = update.rawInput === undefined ? known?.input : update.rawInput;
    const files = fileChanges(update);
    const command = text(object(input).command);
    const itemKind = known?.itemKind ?? (files.length ? 'file_change' : update.kind === 'execute' || command ? 'command' : 'tool_call');
    const name = this.spec.dialect.toolName?.(update) ?? text(update.title) ?? known?.name ?? update.kind ?? 'tool';
    turn.tools.set(update.toolCallId, { itemKind, input, name: known?.name && !update.title ? known.name : name });
    turn.last = 'tool';
    const status = toolStatus(update.status);
    const output = toolOutput(update);
    const id = `tool:${update.toolCallId}`;
    const done = status === 'running' ? {} : { completedAt: Date.now() };
    if (itemKind === 'command') {
      const exitCode = object(update.rawOutput).exitCode;
      this.timeline(turn, {
        type: 'item',
        item: {
          id, kind: 'command', status, ...done,
          ...(command ?? text(update.title) ? { command: command ?? text(update.title)! } : {}),
          ...(typeof object(input).cwd === 'string' ? { cwd: object(input).cwd as string } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(typeof exitCode === 'number' ? { exitCode } : {}),
        },
      });
    } else if (itemKind === 'file_change') {
      this.timeline(turn, { type: 'item', item: { id, kind: 'file_change', status, ...done, ...(files.length ? { files } : {}) } });
    } else {
      this.timeline(turn, {
        type: 'item',
        item: {
          id, kind: 'tool_call', toolType: 'tool', server: null, tool: turn.tools.get(update.toolCallId)!.name, status, ...done,
          ...(input !== undefined ? { args: typeof input === 'string' ? input : JSON.stringify(input) } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(status === 'failed' ? { error: output ?? '工具调用失败' } : {}),
        },
      });
    }
  }

  private async answer(id: string | number, method: string, params: unknown): Promise<void> {
    let reply: { result: unknown } | { error: { code: number; message: string } };
    try {
      reply = { result: await this.handleRequest(method, params) };
    } catch (error) {
      reply = error instanceof AcpRequestError
        ? { error: { code: error.code, message: error.message } }
        : { error: { code: -32603, message: error instanceof Error ? error.message : String(error) } };
    }
    if (this.disconnected) return;
    await this.rpc.write({ jsonrpc: '2.0', id, ...reply }).catch(() => {});
  }

  private async handleRequest(method: string, params: unknown): Promise<unknown> {
    const { dialect } = this.spec;
    const turn = this.active;
    const settled = dialect.settleRequest?.(method, params);
    if (settled) {
      if (turn && settled.notice) this.timeline(turn, { type: 'notice', level: 'info', text: settled.notice });
      return settled.reply;
    }
    const claimed = dialect.request?.(method, params);
    if (method === 'session/request_permission') return this.permission(object(params), claimed);
    if (claimed?.kind === 'question') return this.ask(method, claimed);
    throw new AcpRequestError(`Unsupported ACP client method: ${method}`, -32601);
  }

  /** Answers by policy, except requests a dialect claims (questions, warned approvals), which only the person answers. */
  private async permission(request: Obj, claimed: AcpClaimedRequest | undefined): Promise<unknown> {
    const cancelled = { outcome: { outcome: 'cancelled' } };
    const turn = this.active;
    if (!turn || request.sessionId !== this.acpSessionId) return cancelled;
    this.sawEvidence(turn);
    const options = array(request.options).map(object).filter((option) => typeof option.optionId === 'string');
    if (claimed?.kind === 'question') {
      // A permission asked as a question still answers once: a reply naming a persistent option is refused.
      const reply = object(await this.ask('session/request_permission', claimed));
      const chosen = options.find((option) => option.optionId === object(reply.outcome).optionId);
      if (chosen?.kind === 'allow_always') {
        if (this.active) this.timeline(this.active, { type: 'notice', level: 'warning', text: 'AhaStudio 不会代为永久授权：已取消这次「始终允许」回复' });
        return cancelled;
      }
      return reply;
    }
    const pick = (kinds: string[]) => kinds.map((kind) => options.find((option) => option.kind === kind)).find(Boolean);
    // Every allow AhaStudio sends is `allow_once`, the person's included: an approval card has no
    // control that means "keep this grant", so an accept must never turn into `allow_always`.
    const allow = pick(['allow_once']);
    // A sandboxed worker's answers never persist: no "always" option in either direction.
    const reject = pick(this.scope === 'direct' ? ['reject_once', 'reject_always'] : ['reject_once']);
    const select = (option: Obj | undefined) => (option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled);
    // Plane-approved tools need no driver prompt, including in read-only mode.
    // Other Aha tools go to the person in every tier but full-auto, which refuses them.
    const aha = claimed ? null : this.ahaDecision(object(request.toolCall));
    const sandboxBypass = object(request.toolCall).dangerouslyDisableSandbox === true ||
      object(object(request.toolCall).rawInput).dangerouslyDisableSandbox === true;
    const workerSandboxBypass = this.scope === 'sandboxed-worker' && sandboxBypass;
    // Machine answers are `allow_once` only; without it the call goes to the person below.
    if (aha === 'allow' && allow && !workerSandboxBypass) return select(allow);
    if (aha === 'deny') {
      this.timeline(turn, { type: 'notice', level: 'warning', text: '完全自动模式：已拒绝一次需要人工确认的 Aha 编排操作' });
      return select(reject);
    }
    if (this.effectivePermission.readOnly && aha !== 'ask') {
      this.timeline(turn, { type: 'notice', level: 'warning', text: '只读模式：已拒绝一次需要授权的操作' });
      return select(reject);
    }
    if (!allow) {
      this.timeline(turn, { type: 'notice', level: 'warning', text: '这个 Agent 只提供「始终允许」，AhaStudio 不会代为永久授权：已拒绝这次请求' });
      return select(reject);
    }
    if (this.hostAnswersRequests && !claimed && aha === null && allow && !workerSandboxBypass) return select(allow);
    const rawToolCall = object(request.toolCall);
    const toolCall = (this.spec.dialect.normalizeToolUpdate?.(rawToolCall as AcpToolUpdate) ?? rawToolCall) as Obj;
    const rawInput = object(toolCall.rawInput);
    const command = text(rawInput.command) ?? text(rawInput.CommandLine) ?? text(rawInput.command_line) ?? text(rawInput.commandLine) ?? text(rawInput.cmd);
    const rawKind = text(toolCall.kind);
    const dialectTool = this.spec.dialect.toolName?.(toolCall as AcpToolUpdate) ?? text(toolCall.name);
    const methodTool = (!rawKind || rawKind === 'other') && dialectTool ? dialectTool : (rawKind ?? dialectTool ?? 'tool');
    const title = text(toolCall.title) ?? dialectTool ?? rawKind ?? 'tool';
    const signal = AbortSignal.any([this.disconnect.signal, turn.abort.signal]);
    let response: AgentRuntimeResponse;
    try {
      response = await this.events.onRequest(turn.turnKey, {
        kind: 'approval',
        method: `session/request_permission/${methodTool}`,
        toolInput: this.redact(command ?? title),
        ...acpPolicyFacts(toolCall, command),
        ...(sandboxBypass ? { dangerouslyDisableSandbox: true } : {}),
        ...(claimed?.kind === 'approval' ? { message: this.redact(claimed.warning), personOnly: true }
          : command && title !== command ? { message: this.redact(title) } : {}),
        signal,
      });
    } catch {
      return cancelled;
    }
    if (this.disconnected || this.active !== turn || turn.cancelRequested || signal.aborted) return cancelled;
    if (workerSandboxBypass) return select(reject);
    return 'decision' in response && response.decision === 'accept' ? select(allow) : select(reject);
  }

  /** Questions always wait for the person, whatever the policy. */
  private async ask(method: string, claimed: Extract<AcpClaimedRequest, { kind: 'question' }>): Promise<unknown> {
    const turn = this.active;
    if (!turn || this.stopping) return claimed.reply(null);
    this.sawEvidence(turn);
    const signal = AbortSignal.any([this.disconnect.signal, turn.abort.signal]);
    let answers: Record<string, string[]> | null = null;
    try {
      const response = await this.events.onRequest(turn.turnKey, {
        kind: 'question', method, toolInput: '', questions: redactAgentQuestions(claimed.questions, this.secrets), signal,
      });
      answers = 'answers' in response ? response.answers : null;
    } catch {
      answers = null;
    }
    if (this.disconnected || this.active !== turn || turn.cancelRequested || signal.aborted) return claimed.reply(null);
    return claimed.reply(answers);
  }

  private completeTurn(turn: AcpTurn, result: Obj, error: JsonlRpcError | null): void {
    if (this.active !== turn) return;
    const blocked = error ? undefined : this.spec.dialect.hookBlock?.(result._meta);
    if (blocked) this.timeline(turn, { type: 'notice', level: 'warning', text: `本轮被 Hook 拦截：${blocked.reason}` });
    const reason = text(result.stopReason) ?? 'end_turn';
    const finalText = turn.lastMessage ? turn.messages.get(turn.lastMessage) ?? '' : '';
    const replyError = !error && !blocked && reason === 'end_turn' ? this.spec.dialect.replyError?.(finalText) : undefined;
    // An agent that stops on its own (e.g. after a refused tool) also says `cancelled`; only our stop interrupts.
    const stopReason = error || replyError ? 'failed'
      : blocked || reason === 'end_turn' ? 'completed'
        : reason === 'cancelled' ? (turn.cancelRequested ? 'interrupted' : 'completed') : 'failed';
    const failure = error
      ? this.spec.dialect.promptErrorDetail?.(error) ?? error.message
      : replyError ? replyError : stopReason === 'failed'
        ? reason === 'max_tokens' ? '已达到模型输出上限' : reason === 'refusal' ? '模型拒绝回答' : `本轮结束：${reason}`
        : null;
    const usage = numericFields(result.usage);
    if (turn.compacting && stopReason === 'completed' && !turn.compactionNoticed) {
      turn.compactionNoticed = true;
      this.timeline(turn, { type: 'notice', id: `compact:${turn.turnId}`, level: 'info', text: '上下文已压缩' });
      this.contextCompacted();
    }
    this.closeStreamSegment(turn, 'both');
    this.finishTurn(turn);
    this.events.onTurnCompleted(turn.turnKey, {
      turnId: turn.turnId, stopReason, finalText: this.redact(finalText),
      diff: null, usage: Object.keys(usage).length ? usage : null, error: failure === null ? null : this.redact(failure),
    });
  }

  /** Marks active streamed thought/message items completed as soon as the agent switches phases. */
  private closeStreamSegment(turn: AcpTurn, which: 'thought' | 'text' | 'both'): void {
    if ((which === 'thought' || which === 'both') && turn.activeThoughtId) {
      this.timeline(turn, { type: 'item', item: { id: turn.activeThoughtId, kind: 'reasoning', status: 'completed', completedAt: Date.now() } });
      turn.activeThoughtId = null;
    }
    if ((which === 'text' || which === 'both') && turn.activeMessageId) {
      this.timeline(turn, { type: 'item', item: { id: turn.activeMessageId, kind: 'message', status: 'completed', completedAt: Date.now() } });
      turn.activeMessageId = null;
    }
  }

  private finishTurn(turn: AcpTurn): void {
    if (this.active === turn) this.active = null;
    if (this.outputTurnKey === turn.turnKey) this.outputBuffer.settle();
    turn.onEvidence = null;
    turn.abort.abort();
    turn.finish();
  }

  private transportLost(reason: string, exitCode: number | null = null): void {
    if (this.disconnected) return;
    this.disconnected = true;
    this.disconnect.abort();
    this.rpc.close(new JsonlRpcClosedError(reason));
    if (this.active) this.finishTurn(this.active);
    try {
      this.events.onExit(this.proc.withStderr(this.redact(reason), (value) => this.redact(value)), exitCode);
    } finally {
      void this.close();
    }
  }

  private timeline(turn: AcpTurn, event: WorkerTimelineEvent): void {
    try {
      this.events.onTimeline?.(turn.turnKey, redactTimelineEvent(event, this.secrets));
    } catch (error) {
      console.warn(`[agent-drivers] ${this.spec.label} timeline listener failed:`, error);
    }
  }

  private append(chunk: string): void {
    this.outputBuffer.append(chunk);
  }

  private describe(error: unknown): string {
    if (error instanceof JsonlRpcError) return this.spec.dialect.promptErrorDetail?.(error) ?? error.message;
    return error instanceof Error ? error.message : String(error);
  }
}
