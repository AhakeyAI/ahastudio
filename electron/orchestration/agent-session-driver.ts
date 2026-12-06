import type { AgentDriverId } from '../agent-drivers/driver-capabilities.js';
import type { CodexModelOption } from './codex-catalog.js';
import type { WorkerTimelineEvent } from './worker-timeline.js';

/** The native driver behind a session; stored sessions without one are Codex. */
export type AgentProvider = AgentDriverId;

/**
 * How much the agent may do on its own. `read-only` cannot change files; `workspace-write` may edit
 * inside the workspace and asks before leaving it; `full-auto` stays in the same sandbox but never
 * stops to ask. None of them lifts the sandbox.
 */
export type AgentSessionPolicy = 'read-only' | 'workspace-write' | 'full-auto';

/**
 * Outcome of handing a prompt to the provider. `not_accepted` means the provider never took it, so
 * the caller may deliver it another way; `unknown_acceptance` means it may be running and must not
 * be sent again.
 */
export type TurnDelivery =
  | { status: 'accepted' }
  | { status: 'not_accepted' | 'unknown_acceptance'; reason: string };

/** Sent with a message: a skill to invoke, an image to look at, or any other file saved on disk. */
export type AgentTurnAttachment =
  | { type: 'skill'; name: string; path: string }
  | { type: 'localImage'; path: string; name?: string }
  | { type: 'file'; path: string; name?: string };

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

/**
 * Callbacks are keyed by the `turnKey` the caller passed to `startTurn`. A completed turn only says
 * the provider stopped; whether the work is accepted is the caller's decision.
 */
export interface AgentSessionEvents {
  onTurnStarted: (turnKey: string) => void;
  onTurnCompleted: (turnKey: string, result: AgentTurnResult) => void;
  onRequest: (turnKey: string, request: AgentRuntimeRequest) => Promise<AgentRuntimeResponse>;
  /** Normalized process events for the active turn; text is already redacted by the driver. */
  onTimeline?: (turnKey: string, event: WorkerTimelineEvent) => void;
  /** Emitted when the provider updates or clears the thread's goal. */
  onGoalChanged?: (goal: AgentSessionGoal | null) => void;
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
  readonly latestTurnKey: string | null;

  /** Starts a conversation, or continues `resumeSessionId` where the provider left it. */
  /** `network` lets sandboxed commands reach the network; off unless asked for. */
  /** `developerInstructions` are set on the conversation, e.g. the Coordinator rules in orchestration mode. */
  open(input: {
    cwd: string; model: string | null; effort?: string | null; restoreSavedEffort?: boolean; policy: AgentSessionPolicy; resumeSessionId?: string;
    network?: boolean; developerInstructions?: string;
  }): Promise<string>;
  /** `model`, `effort`, `policy`, and `network` apply to this turn and stay in effect for later ones. */
  startTurn(input: {
    turnKey: string; prompt: string; effort?: string | null; model?: string | null; policy?: AgentSessionPolicy;
    network?: boolean; attachments?: readonly AgentTurnAttachment[];
  }): Promise<TurnDelivery>;
  /** Asks the provider to stop the running turn; the turn then completes as interrupted. */
  interrupt(): Promise<boolean>;
  /** Adds text to exactly this provider turn, without starting another one on failure. */
  steer?(expectedTurnId: string, text: string): Promise<{ turnId: string }>;
  /** Cancels a pending, not-yet-delivered steer (for example when a Worker settles via report_done). */
  cancelSteer?(reason: string): void;
  /** Names the provider's conversation, so its own history shows the same title. False if it could not. */
  setName?(name: string): Promise<boolean>;
  /** Models the live process offered for this conversation; Codex lists its own through `CodexCatalog`. */
  models?(): CodexModelOption[];
  /** Compacts the provider conversation's context window (Codex `thread/compact/start`). */
  compactThread?(turnKey: string): Promise<TurnDelivery>;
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
