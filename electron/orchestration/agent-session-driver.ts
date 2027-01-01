import type { AgentDriverId } from '../agent-drivers/driver-capabilities.js';
import type {
  AgentPermissionState, CodexAutoReviewDenial, EffectivePermissionState, PermissionExecutionScope,
} from './agent-permissions.js';
import type { CodexModelOption } from './codex-catalog.js';

export type {
  AgentPermissionChoice, AgentPermissionMode, AgentPermissionState, EffectivePermissionState, PermissionExecutionScope,
} from './agent-permissions.js';
import type { WorkerTimelineEvent } from './worker-timeline.js';

/** The native driver behind a session; stored sessions without one are Codex. */
export type AgentProvider = AgentDriverId;

/**
 * How much the agent may do on its own. `read-only` cannot change files; `workspace-write` may edit
 * inside the workspace and asks before leaving it; `full-auto` stays in the same sandbox but never
 * stops to ask. None of them lifts the sandbox. Kept for callers that predate the 5-choice model
 * (`AgentPermissionState`); a driver given both uses `permission`.
 */
export type AgentSessionPolicy = 'read-only' | 'workspace-write' | 'full-auto';

/** Host-only capability pinned when the room opens. Never rebind it on driver restart. */
export interface RoomRootBinding {
  readonly path: string;
  readonly invalidated: AbortSignal;
  valid(): boolean;
}

/**
 * Outcome of handing a prompt to the provider. `not_accepted` means the provider never took it, so
 * the caller may deliver it another way; `unknown_acceptance` means it may be running and must not
 * be sent again.
 */
/**
 * A failed `steer`. `not_sent`: the provider never got the text, so the caller may deliver it
 * another way. `unknown`: it may already be in the turn, so it must never be sent again.
 */
export class DriverSteerError extends Error {
  constructor(message: string, public readonly certainty: 'not_sent' | 'unknown') {
    super(message);
    this.name = 'DriverSteerError';
  }
}

/** Whether a failed `steer` may have reached the provider (untyped errors judged by their wording). */
export function isSteerDeliveryUnknown(error: unknown): boolean {
  if (error instanceof DriverSteerError) return error.certainty === 'unknown';
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /无法确认.*(?:引导|送达|收到)|未自动重发/u.test(message);
}

export type TurnDelivery =
  | { status: 'accepted' }
  | { status: 'not_accepted' | 'unknown_acceptance'; reason: string };

/** Sent with a message: a skill to invoke, an image to look at, or any other file saved on disk. */
export type AgentTurnAttachment =
  | { type: 'skill'; name: string; path: string }
  | { type: 'localImage'; path: string; name?: string }
  | { type: 'file'; path: string; name?: string };

/** Normalized context-window occupancy of a conversation (runtime only, never persisted). */
export interface SessionContextUsage {
  usedTokens: number;
  contextWindow: number;
  /** Clamped/computed ratio usedTokens / contextWindow (finite, >= 0). */
  ratio: number;
  updatedAt: string;
  source: 'provider' | 'model-table';
}

/**
 * One context-occupancy sample from a driver: the tokens of the newest model call (Codex `last`,
 * Claude per-message usage, Pi per-message usage, ACP `usage_update.used`), never a cumulative
 * per-turn or per-thread billing total. `contextWindow` is the provider's own window, when it says.
 */
export interface ContextUsageSample {
  usage: Record<string, number>;
  contextWindow?: number | null;
  /** The model the sample was measured on, when it differs from the session's. */
  model?: string | null;
}

export interface AgentTurnResult {
  turnId: string;
  stopReason: string;
  finalText: string;
  diff: string | null;
  usage: Record<string, number> | null;
  error: string | null;
}

/** Something the agent cannot proceed without: permission for an action, or an answer. */
export interface AgentRuntimeRequest {
  kind: 'approval' | 'question';
  method: string;
  toolInput: string;
  /** Raw shell command and working directory, when the request runs one, for the host permission policy. */
  command?: string;
  cwd?: string;
  /** Files or directories the request reads, when the provider names them. */
  paths?: string[];
  message?: string;
  /** Producer-named tool title, ANSI-stripped (never trusted to describe the action on its own). */
  displayName?: string;
  /** Producer description of the action, ANSI-stripped. */
  description?: string;
  /** Why the provider is asking (e.g. Claude `decision_reason`), ANSI-stripped. */
  decisionReason?: string;
  /** The path the provider's sandbox blocked, shown first and deduplicated against `paths`. */
  blockedPath?: string;
  /** The person's own ask rule that matched, when the provider reports it. */
  matchedAskRule?: string;
  /** The command asks to run outside the provider's sandbox: highlighted on the card. */
  dangerouslyDisableSandbox?: boolean;
  /** Only the person may answer: host policy never auto-answers it. */
  personOnly?: boolean;
  /** A Codex auto-review denial the person may approve once (`thread/approveGuardianDeniedAction`). */
  guardianDenialEvent?: Record<string, unknown>;
  questions?: AgentQuestion[];
  /** Aborts when the session ends, so a held request stops waiting. */
  signal: AbortSignal;
}

export interface AgentQuestion {
  id: string;
  header: string;
  prompt: string;
  /** The answer may be free text instead of one of the options. */
  allowOther: boolean;
  /** Multiple options may be selected together (Claude AskUserQuestion). */
  multiSelect?: boolean;
  options: { label: string; description: string }[];
}

export type AgentRuntimeResponse =
  /** `reason` tells the agent why it was declined, where the provider's protocol can carry it. */
  | { decision: 'accept' | 'decline'; reason?: string }
  | { answers: Record<string, string[]> };

export type AgentGoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';

export interface AgentSessionGoal {
  objective: string;
  status: AgentGoalStatus;
  tokensUsed: number;
  timeUsedSeconds: number;
  updatedAt: number;
}

export type AgentGoalAction =
  | { type: 'show' }
  | { type: 'clear' }
  | { type: 'pause' }
  | { type: 'resume' }
  | { type: 'set'; objective: string };

export const ROOM_INPUT_REQUIRED = '讨论室无法回答交互问题，本轮已停止。请在消息中补充信息后重试。';

/**
 * Callbacks are keyed by the `turnKey` the caller passed to `startTurn`. A completed turn only says
 * the provider stopped; whether the work is accepted is the caller's decision.
 */
export interface AgentSessionEvents {
  /** A hidden room cannot present a provider's question. Never supply an answer. */
  onRoomQuestion?: (turnKey: string) => void;
  hardBoundaryChecker?: (facts: import('./permission-policy.js').PermissionRequestFacts) => string | null;
  onTurnStarted: (turnKey: string) => void;
  onTurnCompleted: (turnKey: string, result: AgentTurnResult) => void;
  onRequest: (turnKey: string, request: AgentRuntimeRequest) => Promise<AgentRuntimeResponse>;
  /** Normalized process events for the active turn; text is already redacted by the driver. */
  onTimeline?: (turnKey: string, event: WorkerTimelineEvent) => void;
  /** The conversation's current context-window occupancy changed (see `ContextUsageSample`). */
  onContextUsage?: (sample: ContextUsageSample) => void;
  /** Emitted when the provider compacted the conversation's context window (manual or automatic). */
  onContextCompacted?: () => void;
  /** Emitted when the provider updates or clears the thread's goal. */
  onGoalChanged?: (goal: AgentSessionGoal | null) => void;
  /** The driver's requested / effective / running permission changed (picks, fallbacks, reports). */
  onPermissionStateChanged?: (state: EffectivePermissionState) => void;
  /** Codex's auto review denied an action; the person may approve one retry of it. */
  onAutoReviewDenied?: (turnKey: string | null, denial: CodexAutoReviewDenial) => void;
  onExit: (reason: string, exitCode: number | null) => void;
}

export interface AgentOutputSlice {
  screen: boolean;
  text: string;
  cursor: number;
  nextCursor: number;
  truncated: boolean;
  hasMore: boolean;
  alive: boolean;
  exitCode: number | null;
}

/** How a driver took a permission pick. */
export type PermissionApplyStatus = 'applied' | 'pending-next-turn' | 'needs-relaunch';

export interface PermissionApplyResult {
  status: PermissionApplyStatus;
  state: EffectivePermissionState;
}

/** Permission fields every `open` / `startTurn` input may carry. */
export type RoomAccountQuery = (method: 'config/read' | 'configRequirements/read' | 'account/read' | 'accountSession/list', params: Record<string, unknown>) => Promise<unknown>;
export type RoomAccountCheck = (query: RoomAccountQuery, serverHome?: string) => Promise<void>;

export interface DriverPermissionInput {
  /** Host-only final room check, after async setup and before writing a prompt. */
  dispatchAllowed?: () => boolean;
  /** The 5-choice state; wins over the legacy `policy` when both are given. */
  permission?: AgentPermissionState;
  /** Absent means `sandboxed-worker`: a caller must opt in to unsandboxed full access. */
  executionScope?: PermissionExecutionScope;
}

/** One provider conversation, driven over its native protocol instead of a terminal. */
export interface AgentSessionDriver {
  /** Optional native in-place tool refresh; never restarts or duplicates a conversation. */
  reloadTools?(): Promise<void>;
  readonly provider: AgentProvider;
  readonly capabilities: { resume: boolean; steer: boolean; policies: readonly AgentSessionPolicy[] };
  readonly alive: boolean;
  readonly busy: boolean;
  readonly closing: boolean;
  /**
   * True only once the OS process is confirmed gone (its `exit` / `close` event). A lost transport or a
   * `close()` whose wait timed out never sets it: the process may still be writing (single-writer I1/I4).
   */
  readonly processExited?: boolean;
  /** Resolves when `processExited` becomes true. */
  readonly exitConfirmed?: Promise<void>;
  /** The provider's own conversation id, once `open` resolved. */
  readonly sessionId: string | null;
  /** The agent process (Windows: its job launcher), for single-writer claims. */
  readonly pid?: number | null;
  /** Model and reasoning effort the provider reported for the conversation, once `open` resolved. */
  readonly effectiveModel?: string | null;
  readonly effectiveEffort?: string | null;
  /** Whether an optional Aha MCP server (project memory) was listed during `open`; a late one still serves its tools. */
  readonly optionalMcpReady?: boolean;
  readonly latestTurnKey: string | null;

  /**
   * Takes a permission pick for an open conversation: applied live, recorded for the next turn,
   * or reported as needing a relaunch (the caller then relaunches and resumes).
   */
  applyPermissionMode?(state: AgentPermissionState): Promise<PermissionApplyResult>;
  /** A pick made while `open` is still running; the driver applies it once open settles. */
  permissionPickedWhileStarting?(state: AgentPermissionState): void;
  /** The requested / effective / running permission right now. */
  runningPermissionMode?(): EffectivePermissionState | null;
  /** True when this pick can only take effect in a new process (resumed on the same conversation). */
  requiresRelaunchForPermission?(state: AgentPermissionState): boolean;
  /** Resolves once a pick made mid-turn has settled (true) or could not be (false). */
  settlePermissionTransition?(): Promise<boolean>;
  /** Approves one retry of an action Codex's auto review denied; false when unsupported or stale. */
  approveAutoReviewDenial?(event: Record<string, unknown>): Promise<boolean>;

  /** Starts a conversation, or continues `resumeSessionId` where the provider left it. */
  /** `network` lets sandboxed commands reach the network; off unless asked for. */
  /** `developerInstructions` are set on the conversation, e.g. the Coordinator rules in orchestration mode. */
  open(input: {
    cwd: string; model: string | null; effort?: string | null; restoreSavedEffort?: boolean; policy: AgentSessionPolicy; resumeSessionId?: string;
    roomDemo?: boolean;
    roomAccountCheck?: RoomAccountCheck;
    /** Host-owned per-thread receipt digests, never sent to the provider. */
    roomTurnKeys?: string[];
    roomRoot?: RoomRootBinding;
    roomPolicy?:'workspace-write'|'read-only';
    network?: boolean; developerInstructions?: string;
  } & DriverPermissionInput): Promise<string>;
  /** `model`, `effort`, `policy`, and `network` apply to this turn and stay in effect for later ones. */
  startTurn(input: {
    turnKey: string; prompt: string; effort?: string | null; model?: string | null; policy?: AgentSessionPolicy;
    network?: boolean; attachments?: readonly AgentTurnAttachment[];
  } & DriverPermissionInput): Promise<TurnDelivery>;
  /** Asks the provider to stop the running turn; the turn then completes as interrupted. */
  interrupt(): Promise<boolean>;
  /** Adds text to exactly this provider turn, without starting another one on failure. */
  steer?(expectedTurnId: string, text: string): Promise<{ turnId: string }>;
  /** Cancels a pending, not-yet-delivered steer (for example when a turn ends or is interrupted). */
  cancelSteer?(reason: string): void;
  /** Names the provider's conversation, so its own history shows the same title. False if it could not. */
  setName?(name: string): Promise<boolean>;
  /** Models the live process offered for this conversation; Codex lists its own through `CodexCatalog`. */
  models?(): CodexModelOption[];
  /** Compacts the provider conversation's context window (Codex `thread/compact/start`). */
  compactThread?(turnKey: string, stillOwned?: () => boolean): Promise<TurnDelivery>;
  /** Uploads thread logs and an optional reason to the provider (Codex `feedback/upload`). */
  uploadFeedback?(reason?: string): Promise<{ feedbackId: string }>;
  /** Reads, updates, or clears the thread's goal (Codex `thread/goal/*`). */
  getGoal?(): Promise<AgentSessionGoal | null>;
  setGoal?(input: { objective?: string; status?: 'active' | 'paused' }): Promise<AgentSessionGoal | null>;
  clearGoal?(): Promise<boolean>;
  waitForIdle(timeoutMs: number): Promise<boolean>;
  read(turnKey: string, cursor?: number, limit?: number, screen?: boolean): AgentOutputSlice | null;
  redactText(text: string): string;
  close(interrupt?: boolean): Promise<void>;
}

/** How long a stop waits for the OS to confirm the process is gone after `close()` returned. */
export const EXIT_CONFIRM_MS = 5_000;

/**
 * Waits (bounded) for the OS-level exit confirmation of a driver's process; never trusts `alive`.
 * A driver without `exitConfirmed` that has not reported `processExited` is never taken as exited.
 */
export async function waitForProcessExit(driver: Pick<AgentSessionDriver, 'processExited' | 'exitConfirmed'>, timeoutMs: number = EXIT_CONFIRM_MS): Promise<boolean> {
  if (driver.processExited) return true;
  if (!driver.exitConfirmed) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const confirmed = await Promise.race([
    driver.exitConfirmed.then(() => true),
    new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); }),
  ]);
  clearTimeout(timer);
  return confirmed || Boolean(driver.processExited);
}

/** Null skips readiness, an empty list grants no worker auto-approvals. */
export interface AhaMcpToolConfig {
  requiredTool: string | null;
  approvedTools: readonly string[];
}

// Codex embeds these names as bare TOML keys. All drivers use the same exact spelling.
function validMcpToolName(name: unknown): boolean {
  return typeof name === 'string' && /^[A-Za-z0-9_-]+$/.test(name);
}

export function validateApprovedTools(tools: readonly string[]): void {
  if (!Array.isArray(tools)) throw new Error('Aha MCP 必须明确设置 approvedTools 为工具名数组');
  for (const tool of tools) {
    if (!validMcpToolName(tool)) throw new Error('Aha MCP approvedTools 中的工具名只能包含英文字母、数字、下划线和短横线');
  }
}

export function validateAhaMcpTools(config: AhaMcpToolConfig): void {
  if (config?.requiredTool !== null && !validMcpToolName(config?.requiredTool)) {
    throw new Error('Aha MCP 必须明确设置 requiredTool 为合法工具名或 null');
  }
  validateApprovedTools(config.approvedTools);
}
