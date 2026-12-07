export interface VoicePrint {
  embedding: number[];
  model: string;
  secondsCaptured: number;
  enrolledAt: number;
}

export interface VoiceLockEnrollState {
  enrollment: {
    targetSeconds: number;
    capturedSeconds: number;
    segments: number;
  } | null;
  toast: 'saved' | 'tooShort' | 'cancelled' | null;
}

export type HandheldModeSetting = 'auto' | 'desktop' | 'handheld';
export type SettingsSection = 'appearance' | 'terminal' | 'voice-input' | 'cli-agents';

export interface VoiceInputPreferences {
  voicePolishEnabled: boolean;
  voicePolishApiKeyConfigured: boolean;
  voicePolishBaseUrl: string;
  voicePolishModel: string;
  xfyunAsr: {
    appId: string;
    apiKeyConfigured: boolean;
    apiSecretConfigured: boolean;
  };
}

export interface VoiceInputPatch {
  voicePolishEnabled?: boolean;
  voicePolishApiKey?: string;
  voicePolishBaseUrl?: string;
  voicePolishModel?: string;
  xfyunAsr?: {
    appId?: string;
    apiKey?: string;
    apiSecret?: string;
  };
}

export interface LocalCliInventoryEntry extends Omit<LocalCliInfo, 'binaryPath'> {
  binaryPath: string | null;
  installed: boolean;
}

export interface LocalCliInfo {
  id: string;
  label: string;
  command: string;
  binaryPath: string;
}

export interface DirListEntry {
  name: string;
  path: string;
}

export type ListDirResult =
  | { ok: true; path: string; parent: string | null; entries: DirListEntry[] }
  | { ok: false; error: string };

export interface BrowserTabInfo {
  id: string;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface BrowserStateSnapshot {
  tabs: BrowserTabInfo[];
  activeTabId: string | null;
  visible: boolean;
}

export interface BrowserApi {
  openTab: (url?: string) => Promise<{ ok: true; tab: BrowserTabInfo } | { ok: false; error: string }>;
  closeTab: (tabId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  setActive: (tabId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  navigate: (tabId: string, url: string) => Promise<{ ok: boolean }>;
  back: (tabId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  forward: (tabId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  reload: (tabId: string) => Promise<{ ok: true } | { ok: false; error: string }>;
  setBounds: (bounds: { x: number; y: number; width: number; height: number; dpr: number }) => Promise<{ ok: true } | { ok: false; error: string }>;
  setVisible: (visible: boolean) => Promise<{ ok: true } | { ok: false; error: string }>;
  getState: () => Promise<BrowserStateSnapshot>;
  capturePage: (tabId?: string) => Promise<{ ok: true; pngBase64: string; width: number; height: number } | { ok: false; error: string }>;
  onStateUpdate: (cb: (state: BrowserStateSnapshot) => void) => () => void;
}

export type AgentSessionPolicy = 'read-only' | 'workspace-write' | 'full-auto';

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

// Mirrors electron/agent-drivers/driver-capabilities.ts.
export type AgentDriverId = 'codex' | 'claude' | 'antigravity' | 'grok' | 'opencode' | 'pi';

export interface AgentDriverCapabilities {
  supportsSteer: boolean;
  policies: AgentSessionPolicy[];
  policyNeedsRelaunch: boolean;
  network: boolean;
  models: boolean;
  efforts: boolean;
  images: boolean;
  compact: boolean;
  goal: boolean;
  feedback: boolean;
  usageLimits: boolean;
  skills: boolean;
  plugins: boolean;
  history: boolean;
  orchestration: boolean;
  rename: boolean;
  resume: boolean;
  terminalResume: boolean;
}

// Mirrors AgentDriverSummary in electron/agent-drivers/driver-registry.ts.
export interface AgentDriverSummary {
  id: AgentDriverId;
  label: string;
  command: string;
  installed: boolean;
  capabilities: AgentDriverCapabilities;
}

// Mirrors electron/orchestration/agent-session-manager.ts.
export interface AgentSessionInfo {
  id: string;
  provider: AgentDriverId;
  /** Older main processes omit it; the renderer then assumes Codex. */
  capabilities?: AgentDriverCapabilities;
  /** The conversation continues in a terminal pane until it is taken back. */
  handoff?: { ptyId: string | null; at: number } | null;
  title: string;
  cwd: string;
  model: string | null;
  effort: string | null;
  policy: AgentSessionPolicy;
  network: boolean;
  /** Acts as a Coordinator through Aha MCP. */
  orchestration: boolean;
  /** Coordinates this Swarm 2.0 session through the Swarm MCP server. */
  swarmId?: string | null;
  /** The Workstream this conversation belongs to (D1). */
  workstreamId?: string | null;
  /** Its role there; only `orchestrator` is the Workstream's resident Orchestrator. */
  sessionRole?: 'orchestrator' | 'member' | 'standalone' | null;
  providerSessionId: string | null;
  status: 'starting' | 'idle' | 'running' | 'suspended' | 'closed' | 'failed';
  error: string | null;
  pendingQuestions: { requestId: string; questions: AgentSessionQuestion[] }[];
  /** Messages written while a turn ran; each goes out once the turn before it completes. */
  queued?: AgentQueuedMessage[];
  /** A turn did not complete, so the queue waits until the person resumes it. */
  queuePaused?: boolean;
  /** Active or paused goal set via `/goal` on the provider thread, if any. */
  goal?: AgentSessionGoal | null;
  createdAt: number;
}

// Mirrors QueuedMessage in electron/orchestration/agent-session-manager.ts.
export interface AgentQueuedMessage {
  id: string;
  text: string;
  attachments: AgentTurnAttachment[];
  model?: string | null;
  effort?: string | null;
  policy?: AgentSessionPolicy;
  network?: boolean;
  freshContext?: boolean;
  queuedAt: number;
}

export interface AgentSessionQuestion {
  id: string;
  header: string;
  prompt: string;
  allowOther: boolean;
  multiSelect?: boolean;
  options: { label: string; description: string }[];
}

type AgentSessionResult<T = object> = Promise<({ ok: true } & T) | { ok: false; error: string }>;

// Mirrors electron/orchestration/codex-catalog.ts.
export interface CodexModelOption {
  id: string;
  model: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  efforts: { value: string; description: string }[];
  defaultEffort: string | null;
  images: boolean;
}

export interface CodexSkillOption {
  name: string;
  description: string;
  path: string;
  scope: string;
  enabled: boolean;
  pluginId: string | null;
}

export interface CodexPluginOption {
  id: string;
  name: string;
  displayName: string;
  description: string;
  developer: string | null;
  category: string | null;
  marketplace: string;
  enabled: boolean;
  capabilities: string[];
  defaultPrompts: string[];
}

// Mirrors CodexRateLimits in electron/orchestration/codex-catalog.ts.
export interface CodexRateLimitWindow {
  usedPercent: number;
  windowMinutes: number | null;
  /** Epoch milliseconds. */
  resetsAt: number | null;
}

export interface CodexRateLimits {
  name: string | null;
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  planType: string | null;
  reached: boolean;
}

// Mirrors CodexThreadSummary in electron/orchestration/codex-thread-history.ts.
export interface CodexThreadSummary {
  id: string;
  title: string;
  preview: string;
  cwd: string;
  /** Epoch milliseconds. */
  createdAt: number;
  updatedAt: number;
  model: string | null;
  effort: string | null;
}

export interface CodexFileMatch {
  path: string;
  fileName: string;
}

export type AgentTurnAttachment =
  | { type: 'skill'; name: string; path: string }
  | { type: 'localImage'; path: string; name?: string }
  | { type: 'file'; path: string; name?: string };

export interface AgentSessionsApi {
  runtime?: (opts: { id?: string; probe?: boolean }) => AgentSessionResult<{ report: import('../electron/orchestration/codex-runtime-types').CodexRuntimeReport }>;
  revealRuntimeConfig?: () => AgentSessionResult;
  reloadTools?: (opts: { id: string }) => AgentSessionResult;
  list: () => AgentSessionResult<{ sessions: AgentSessionInfo[] }>;
  create: (opts: {
    cwd?: string; provider?: AgentDriverId; policy: AgentSessionPolicy; model?: string | null; effort?: string | null; network?: boolean;
  }) => AgentSessionResult<{ session: AgentSessionInfo }>;
  /** Native drivers and whether their CLI is installed. */
  drivers?: () => AgentSessionResult<{ drivers: AgentDriverSummary[] }>;
  /** Suspends the session and continues it in a new terminal pane with the CLI's resume flags. */
  handoff?: (opts: { id: string }) => AgentSessionResult<{ ptyId: string; cliId: AgentDriverId; cwd: string }>;
  /** Takes a handed-off session back once its terminal has exited. */
  reclaim?: (opts: { id: string }) => AgentSessionResult;
  send: (opts: {
    id: string; text: string; policy?: AgentSessionPolicy; model?: string | null; effort?: string | null; network?: boolean;
    freshContext?: boolean; attachments?: AgentTurnAttachment[];
  }) => AgentSessionResult;
  /** Sends now if nothing is running, otherwise queues the message; `queued` says which happened. */
  enqueue?: (opts: {
    id: string; text: string; policy?: AgentSessionPolicy; model?: string | null; effort?: string | null; network?: boolean;
    freshContext?: boolean; attachments?: AgentTurnAttachment[];
  }) => AgentSessionResult<{ queued: boolean }>;
  unqueue?: (opts: { id: string; messageId: string }) => AgentSessionResult<{ message: AgentQueuedMessage }>;
  resumeQueue?: (opts: { id: string }) => AgentSessionResult;
  /** Codex's catalog, or with `id` the models that session's driver offered. */
  models: (opts?: { id?: string }) => AgentSessionResult<{ models: CodexModelOption[] }>;
  rateLimits?: () => AgentSessionResult<{ limits: CodexRateLimits }>;
  skills: (opts: { id: string; reload?: boolean }) => AgentSessionResult<{ skills: CodexSkillOption[] }>;
  setSkillEnabled: (opts: { id: string; path: string; enabled: boolean }) => AgentSessionResult;
  plugins: (opts: { id: string; reload?: boolean }) => AgentSessionResult<{ plugins: CodexPluginOption[] }>;
  searchFiles: (opts: { id: string; query: string }) => AgentSessionResult<{ files: CodexFileMatch[] }>;
  attachImage: (opts: { id: string; name: string; mime: string; data: string }) =>
    AgentSessionResult<{ attachment: Extract<AgentTurnAttachment, { type: 'localImage' }> }>;
  attachFile: (opts: { id: string; name: string; data: string }) =>
    AgentSessionResult<{ attachment: Extract<AgentTurnAttachment, { type: 'file' }> }>;
  answer: (opts: { id: string; requestId: string; answers: Record<string, string[]> | null }) => AgentSessionResult;
  interrupt: (opts: { id: string }) => AgentSessionResult<{ interrupted: boolean }>;
  steer?: (opts: { id: string; expectedTurnId: string; text: string }) => AgentSessionResult<{ turnId: string }>;
  respond: (opts: { id: string; requestId: string; allow: boolean; reason?: string }) => AgentSessionResult;
  close: (opts: { id: string }) => AgentSessionResult;
  timeline: (opts: { id: string }) => AgentSessionResult<{ timeline: WorkerTimelineSnapshot | null }>;
  setOrchestration: (opts: { id: string; enabled: boolean }) => AgentSessionResult;
  /** `synced` is false when Codex was not running; it is renamed there once the session resumes. */
  rename: (opts: { id: string; title: string }) => AgentSessionResult<{ synced: boolean }>;
  /** Reads, sets, pauses, resumes, or clears the thread's `/goal`. */
  goal?: (opts: { id: string; action: AgentGoalAction }) => AgentSessionResult<{ goal: AgentSessionGoal | null; message: string }>;
  /** Uploads the current thread and Codex logs to OpenAI (`/feedback`). */
  uploadFeedback?: (opts: { id: string; reason?: string }) => AgentSessionResult<{ feedbackId: string }>;
  /** Past Codex conversations in a folder, newest first, without Worker threads. */
  history?: (opts: { cwd: string; search?: string; archived?: boolean; cursor?: string | null }) =>
    AgentSessionResult<{ threads: CodexThreadSummary[]; nextCursor: string | null }>;
  /** Opens a past conversation as a suspended session; one already open is returned as it is. */
  openHistory?: (opts: { threadId: string; policy: AgentSessionPolicy }) => AgentSessionResult<{ session: AgentSessionInfo }>;
  archiveHistory?: (opts: { threadId: string; archived: boolean }) => AgentSessionResult;
  onChanged: (cb: (sessions: AgentSessionInfo[]) => void) => () => void;
}

export interface VibeMeetApi {
  pickCwd: () => Promise<string | null>;
  pickFolder?: (defaultPath?: string) => Promise<string | null>;
  listDir: (path: string | null, showHidden?: boolean) => Promise<ListDirResult>;
  confirmCwd: (path: string) => Promise<string | null>;

  getVoiceConfig: () => Promise<{ enabled: boolean; voicePrint: VoicePrint | null }>;
  setVoiceLockEnabled: (on: boolean) => Promise<{ ok: boolean; error?: string }>;
  setVoicePrint: (vp: VoicePrint | null) => Promise<{ ok: boolean; error?: string }>;
  onVoiceConfigChanged?: (cb: () => void) => () => void;

  voiceLockEnrollStart: () => Promise<{ ok: boolean }>;
  voiceLockEnrollCancel: () => Promise<{ ok: boolean }>;
  onVoiceLockEnrollCmd?: (cb: (cmd: 'start' | 'cancel') => void) => () => void;
  sendVoiceLockEnrollState?: (state: VoiceLockEnrollState) => void;
  onVoiceLockEnrollState?: (cb: (state: VoiceLockEnrollState) => void) => () => void;

  voiceInput: {
    get: () => Promise<VoiceInputPreferences>;
    set: (patch: VoiceInputPatch) => Promise<{ ok: boolean; error?: string }>;
    onChanged: (cb: () => void) => () => void;
  };

  uiPreferences: {
    get: () => Promise<{ handheldMode: HandheldModeSetting }>;
    set: (patch: { handheldMode?: HandheldModeSetting }) => Promise<{ ok: boolean; error?: string }>;
    onChanged: (cb: () => void) => () => void;
  };

  cliInventory: {
    list: () => Promise<{ ok: true; clis: LocalCliInventoryEntry[] } | { ok: false; error: string }>;
  };

  asrAvailable: () => Promise<{ ok: boolean; available: boolean; error?: string; reason?: string }>;
  startAsrStream: (
    lang: 'auto' | 'zh' | 'en',
    includePreRoll?: boolean,
  ) => Promise<{ ok: true; sessionId: string } | { ok: false; error: string }>;
  sendAsrStreamFrame: (frameBuffer: ArrayBufferLike, isPreRoll?: boolean) => void;
  finishAsrStream: (
    sessionId: string,
  ) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
  cancelAsrStream: (sessionId?: string) => Promise<{ ok: boolean }>;
  polishAsrText: (
    text: string,
  ) => Promise<{ ok: true; text: string } | { ok: false; error?: string; text?: string }>;

  requestMicPermission: () => Promise<boolean>;

  settingsWindow: {
    open: (focus?: SettingsSection) => Promise<{ ok: boolean }>;
    close: () => Promise<{ ok: boolean }>;
    onFocusSection: (cb: (section: SettingsSection) => void) => () => void;
  };

  appVersion: () => Promise<string>;
  readClipboard?: () => Promise<{ text: string; hasImage: boolean }>;
  writeClipboardText?: (text: string) => Promise<void>;
  relaunchApp: () => Promise<void>;
  setThemeSource?: (
    source: 'system' | 'light' | 'dark',
  ) => Promise<{ shouldUseDarkColors: boolean }>;
  onDisplayChanged?: (cb: () => void) => () => void;

  shellPty: {
    listClis: () => Promise<{ ok: true; clis: LocalCliInfo[] } | { ok: false; error: string }>;
    listShells: () => Promise<{ ok: true; shells: LocalCliInfo[]; defaultCwd: string } | { ok: false; error: string }>;
    create: (opts?: {
      cwd?: string;
      cols?: number;
      rows?: number;
      cliId?: string;
      shellId?: string;
      terminalId?: string;
      appearance?: 'light' | 'dark';
    }) => Promise<
      | {
          ok: true;
          ptyId: string;
          replay: string;
          sequence: number;
          exited?: boolean;
          exitCode?: number | null;
          screenSnapshot?: TerminalScreenSnapshot;
        }
      | { ok: false; error?: string }
    >;
    input: (ptyId: string, data: string) => Promise<{ ok: boolean; error?: string; dropped?: boolean }>;
    resize: (ptyId: string, rows: number, cols: number) => Promise<{ ok: boolean; error?: string }>;
    kill: (ptyId: string) => Promise<{ ok: boolean; error?: string }>;
    openLink?: (opts: {
      target: string;
      cwd?: string;
    }) => Promise<
      | { ok: true; action: 'external' | 'opened' | 'revealed'; path?: string }
      | { ok: false; error?: string }
    >;
    checkPaths?: (opts: {
      cwd?: string;
      paths: string[];
    }) => Promise<
      | { ok: true; existing: Record<string, { path: string; isDirectory: boolean }> }
      | { ok: false; error?: string }
    >;
    onData: (cb: (e: { ptyId: string; data: string; sequence: number }) => void) => () => void;
    onRestore: (cb: (snapshot: TerminalRestoreEvent) => void) => () => void;
    onExit: (cb: (e: { ptyId: string; exitCode: number | null }) => void) => () => void;
  };

  workspaceState?: {
    get: () => Promise<{ ok: true; state: PersistedWorkspaceState | null } | { ok: false; error?: string }>;
    set: (state: PersistedWorkspaceState) => Promise<{ ok: boolean; error?: string }>;
  };

  git?: GitApi;
  workspaceFs?: WorkspaceFsApi;
  agent?: AgentApi;
  agentHooks?: AgentHooksApi;
  agentMcp?: {
    status: () => Promise<{ ok: true; statuses: AgentMcpCliStatus[] } | { ok: false; error: string }>;
    install: (opts: {
      cliId: AgentMcpCliId;
    }) => Promise<{ ok: true; status?: AgentMcpCliStatus } | { ok: false; error: string; status?: AgentMcpCliStatus }>;
    uninstall: (opts: {
      cliId: AgentMcpCliId;
    }) => Promise<{ ok: true; status?: AgentMcpCliStatus } | { ok: false; error: string; status?: AgentMcpCliStatus }>;
  };
  orchestrationSettings?: {
    get: () => Promise<OrchestrationSettings>;
    set: (
      patch: OrchestrationSettingsPatch,
    ) => Promise<{ ok: true; settings: OrchestrationSettings } | { ok: false; error: string }>;
    onChanged: (cb: () => void) => () => void;
  };
  orchestration?: OrchestrationApi;
  agentSessions?: AgentSessionsApi;
  swarm?: SwarmApi;
  /** Workstreams platform (W2a); absent when disabled or in older preloads. */
  workstream?: WorkstreamApi;

  browser?: BrowserApi;
}

export interface GitStatusFileEntry {
  path: string;
  origPath: string | null;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
}

export interface GitWorktreeEntry {
  path: string;
  head: string;
  branch: string | null;
  branchRef: string | null;
  isBare: boolean;
  detached: boolean;
  locked: boolean;
  lockReason: string | null;
  prunable: boolean;
  prunableReason: string | null;
  isMainWorktree: boolean;
}

export interface GitBranchInfo {
  name: string;
  refName: string;
  kind: 'local' | 'remote';
  current: boolean;
  commit: string;
  upstream: string | null;
}

export type GitInspectResult =
  | {
      ok: true;
      isGitRepo: boolean;
      cwd: string;
      rootPath: string | null;
      commonDir: string | null;
      gitDir: string | null;
      head: string | null;
      branch: string | null;
    }
  | { ok: false; error: string };

export type GitStatusResult =
  | {
      ok: true;
      isGitRepo: boolean;
      rootPath: string | null;
      branch: string | null;
      upstream: string | null;
      ahead: number;
      behind: number;
      detached: boolean;
      head: string | null;
      entries: GitStatusFileEntry[];
    }
  | { ok: false; error: string };

export type GitDiffResult =
  | {
      ok: true;
      diff: string;
      truncated: boolean;
      staged: boolean;
      path: string | null;
    }
  | { ok: false; error: string };

export type GitMutationResult = { ok: true } | { ok: false; error: string };

export type GitDiscardResult =
  | { ok: true; restored: string[]; removed: string[] }
  | { ok: false; error: string };

export type GitCommitResult =
  | { ok: true; commitHash: string | null; branch: string | null }
  | { ok: false; error: string };

export type GitBranchesResult =
  | {
      ok: true;
      isGitRepo: boolean;
      currentBranch: string | null;
      branches: GitBranchInfo[];
    }
  | { ok: false; error: string };

export type GitWorktreeListResult =
  | {
      ok: true;
      isGitRepo: boolean;
      worktrees: GitWorktreeEntry[];
    }
  | { ok: false; error: string };

export type GitWorktreePathResult =
  | { ok: true; path: string }
  | { ok: false; error: string };

export interface GitApi {
  inspect: (opts: { cwd: string }) => Promise<GitInspectResult>;
  status: (opts: { cwd: string }) => Promise<GitStatusResult>;
  diff: (opts: {
    cwd: string;
    path?: string;
    staged?: boolean;
    contextLines?: number;
  }) => Promise<GitDiffResult>;
  stage: (opts: { cwd: string; paths?: string[]; all?: boolean }) => Promise<GitMutationResult>;
  unstage: (opts: { cwd: string; paths?: string[]; all?: boolean }) => Promise<GitMutationResult>;
  discard: (opts: { cwd: string; paths: string[] }) => Promise<GitDiscardResult>;
  commit: (opts: { cwd: string; message: string; amend?: boolean }) => Promise<GitCommitResult>;
  branches: (opts: { cwd: string }) => Promise<GitBranchesResult>;
  checkout: (opts: {
    cwd: string;
    branch: string;
    create?: boolean;
    startPoint?: string;
  }) => Promise<GitMutationResult>;
  listWorktrees: (opts: { cwd: string }) => Promise<GitWorktreeListResult>;
  addWorktree: (opts: {
    cwd: string;
    worktreePath: string;
    branch?: string;
    newBranch?: string;
    startPoint?: string;
    detach?: boolean;
  }) => Promise<GitWorktreePathResult>;
  removeWorktree: (opts: {
    cwd: string;
    worktreePath: string;
    force?: boolean;
  }) => Promise<GitWorktreePathResult>;
}

export interface WorkspaceFsTreeEntry {
  name: string;
  path: string;
  relativePath: string;
  kind: 'directory' | 'file';
  isSymlink: boolean;
}

export type WorkspaceFsListTreeResult =
  | {
      ok: true;
      rootPath: string;
      relativePath: string;
      entries: WorkspaceFsTreeEntry[];
      truncated: boolean;
    }
  | { ok: false; error: string };

export type WorkspaceFsReadFileResult =
  | {
      ok: true;
      path: string;
      relativePath: string;
      binary: boolean;
      content: string | null;
      size: number;
      truncated: boolean;
      mtimeMs: number;
    }
  | { ok: false; error: string };

export interface WorkspaceFsApi {
  listTree: (opts: {
    rootPath: string;
    relativePath?: string;
    showHidden?: boolean;
  }) => Promise<WorkspaceFsListTreeResult>;
  readFile: (opts: {
    rootPath: string;
    filePath: string;
    maxBytes?: number;
  }) => Promise<WorkspaceFsReadFileResult>;
}

export type AgentLifecycleState = 'idle' | 'working' | 'waiting' | 'done' | 'error';
export type AgentWaitKind = 'permission' | 'question' | 'auth';
export type AgentStatusSource = 'hook' | 'osc7501' | 'title' | 'process';

export interface AgentSubagentStatus {
  id: string;
  state: 'working' | 'waiting' | 'idle';
  title?: string;
  startedAt: number;
}

export interface AgentPaneStatus {
  ptyId: string;
  agentId: string | null;
  state: AgentLifecycleState;
  waitKind?: AgentWaitKind;
  source: AgentStatusSource;
  message?: string;
  toolName?: string;
  toolInput?: string;
  progress?: number;
  subagents: AgentSubagentStatus[];
  unread: boolean;
  stateStartedAt: number;
  updatedAt: number;
}

export type AgentHookCliId = 'claude' | 'antigravity' | 'codex' | 'gemini' | 'qwen' | 'grok';
export type AgentHookInstallState = 'not-installed' | 'installed' | 'outdated' | 'conflict' | 'error';

export interface AgentHookCliStatus {
  cliId: AgentHookCliId;
  label: string;
  configPath: string;
  configExists: boolean;
  state: AgentHookInstallState;
  detail?: string;
}

export interface AgentHooksApi {
  status: () => Promise<{ ok: true; statuses: AgentHookCliStatus[] } | { ok: false; error: string }>;
  install: (opts: {
    cliId: AgentHookCliId;
  }) => Promise<{ ok: true; status: AgentHookCliStatus } | { ok: false; error: string; status?: AgentHookCliStatus }>;
  uninstall: (opts: {
    cliId: AgentHookCliId;
  }) => Promise<{ ok: true; status: AgentHookCliStatus } | { ok: false; error: string; status?: AgentHookCliStatus }>;
}

export interface AgentApi {
  listStatuses: () => Promise<
    { ok: true; statuses: AgentPaneStatus[]; hookPort: number | null } | { ok: false; error: string }
  >;
  getStatus: (opts: {
    ptyId: string;
  }) => Promise<{ ok: true; status: AgentPaneStatus | null } | { ok: false; error: string }>;
  acknowledge: (opts: {
    ptyId: string;
  }) => Promise<{ ok: true; status: AgentPaneStatus | null } | { ok: false; error: string }>;
  reportHook: (opts: {
    ptyId: string;
    provider?: string;
    payload: Record<string, unknown>;
  }) => Promise<{ ok: true; status: AgentPaneStatus } | { ok: false; error: string }>;
  sendPrompt: (opts: {
    ptyId: string;
    prompt: string;
    filePath?: string;
    startLine?: number;
    endLine?: number;
    diffSnippet?: string;
    submit?: boolean;
  }) => Promise<{ ok: true; bytesWritten: number } | { ok: false; error: string }>;
  onStatusChanged: (cb: (status: AgentPaneStatus) => void) => () => void;
  /** Fired when the user clicks a system notification for a pane. */
  onFocusPane?: (cb: (payload: { ptyId: string }) => void) => () => void;
}

export type OrchestrationMessageType =
  | 'status'
  | 'dispatch'
  | 'worker_done'
  | 'merge_ready'
  | 'escalation'
  | 'handoff'
  | 'decision_gate'
  | 'question'
  | 'heartbeat';

export type OrchestrationMessagePriority = 'low' | 'normal' | 'high' | 'urgent';

export type OrchestrationTaskStatus =
  | 'pending'
  | 'ready'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'blocked';

export type OrchestrationDispatchStatus =
  | 'pending'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'circuit_broken';

export type OrchestrationStartObservation =
  | 'pending'
  | 'observed'
  | 'queued'
  | 'permission'
  | 'unobserved'
  | 'unsupported';

export type OrchestrationDispatchStage =
  | 'starting'
  | 'working'
  | 'waiting_permission'
  | 'waiting_input'
  | 'needs_reconciliation'
  | 'awaiting_review'
  | 'done'
  | 'failed'
  | 'released'
  | 'stopped';

export type WorkerApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export type WorkerNativeQuestionStatus = 'pending' | 'answered' | 'skipped' | 'expired';

/** A structured question a headless Worker's own agent asked through its native protocol. */
export interface WorkerNativeQuestionPayload {
  requestId: string;
  dispatchId: string;
  taskId: string;
  runId: string;
  workerHandle: string;
  /** The driver that asked (codex, claude, antigravity, grok). */
  provider: string;
  method: string;
  questions: AgentSessionQuestion[];
  status: WorkerNativeQuestionStatus;
  createdAt: string;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  answers?: Record<string, string[]> | null;
  reason?: string | null;
}

export interface WorkerApprovalPayload {
  approvalId: string;
  dispatchId: string;
  taskId: string;
  runId: string;
  workerHandle: string;
  ptyId: string;
  provider: string;
  eventName: string;
  toolName: string;
  toolInput?: string;
  message?: string;
  status: WorkerApprovalStatus;
  createdAt: string;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  reason?: string | null;
}

export type OrchestrationWorkerReportOutcome =
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'escalated'
  | 'abandoned';

export type OrchestrationGateStatus = 'pending' | 'resolved' | 'timeout';
export type OrchestrationRunStatus = 'active' | 'completed' | 'failed' | 'stopped';
export type OrchestrationCoordinatorStatus =
  | 'idle'
  | 'running'
  | 'paused'
  | 'completed'
  | 'failed'
  | 'stopped';
export type OrchestrationQuestionStatus = 'pending' | 'answered' | 'closed';

export interface OrchestrationRunRecord {
  integrationIntent?: { target: string; commit: string } | null;
  finalizedBatches?: Array<{ sourceHead: string; targetCommit: string; branch: string; members: Record<string, string> }>;
  id: string;
  objective: string;
  status: OrchestrationRunStatus;
  coordinatorHandle: string;
  coordinatorPaneId: string | null;
  consumerGeneration: number;
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  integrationBranch?: string | null;
  integrationWorktreePath?: string | null;
  integrationBaseCommit?: string | null;
  integrationBaseBranch?: string | null;
  integrationRepoRootPath?: string | null;
  integrationStatus?: OrchestrationRunIntegrationStatus;
  integrationHeadCommit?: string | null;
  finalizedCommit?: string | null;
  runReviewBatchId?: string | null;
  runReviewSnapshotOid?: string | null;
  runReviewBaseCommit?: string | null;
  runReviewStatus?: OrchestrationReviewStatus;
  runReviewRound?: number;
  runReviewFindings?: OrchestrationReviewFinding[];
  reviewAutoAuthorized?: boolean;
}

export type OrchestrationReviewSeverity = 'P0' | 'P1' | 'P2';
export type OrchestrationReviewVerdict = 'pass' | 'reject';
export type OrchestrationReviewStatus = 'none' | 'pending' | 'passed' | 'rejected' | 'escalated';
export type OrchestrationIntegrationStatus = 'none' | 'checked' | 'merged' | 'conflict' | 'skipped';
export type OrchestrationRunIntegrationStatus = 'none' | 'active' | 'finalized' | 'conflict';

export interface OrchestrationReviewFinding {
  severity: OrchestrationReviewSeverity;
  location: string;
  title: string;
  evidence: string;
  fix?: string;
}

export interface OrchestrationTaskContext {
  background?: string;
  constraints?: string[];
  files?: string[];
  acceptance?: string;
}

interface OrchestrationTaskContextInput {
  taskContext?: OrchestrationTaskContext | null;
  context?: string;
  background?: string;
  constraints?: string[];
  files?: string[];
  acceptance?: string;
}

export interface OrchestrationDispatchRecord {
  executionMode?: 'codex-app-server';
  providerSessionId?: string;
  /** Headless Workers only: permission tier, network access, and sub-Worker opt-in. */
  workerPolicy?: AgentSessionPolicy;
  /** Whether the Worker's launch mode enforces a read-only sandbox (headless read-only or sandboxed Codex PTY). */
  readOnly?: boolean;
  /** True when a Worker in this unmerged wave had write capability before its permission tier was lowered to read-only. */
  hadWriteAccess?: boolean;
  workerNetwork?: boolean;
  allowSubWorkers?: boolean;
  /**
   * Snapshot only, never stored: whether a headless Worker's process is alive and a turn is running,
   * and whether a Worker without a process can be woken in place from its provider conversation.
   */
  headlessLive?: { alive: boolean; busy: boolean; dormant?: boolean };
  /** Integrated Worker kept alive for its next wave until retired or the run is finalized. */
  residentAfterIntegration?: { targetBranch: string; integratedBranchOid?: string | null; integratedSnapshotOid?: string | null } | null;
  /** Latest `manage_worker action="sync_base"` outcome (PR 7C). */
  baseSync?: {
    status: 'synced' | 'conflict';
    at: string;
    targetRef: string;
    targetCommit: string;
    previousBaseCommit: string | null;
    snapshotOid: string;
    previousSnapshotOid: string | null;
    conflictFiles: string[];
  };
  codexTurn?: {
    turnId: string;
    stopReason: string;
    finalText: string;
    diff: string | null;
    usage: Record<string, number> | null;
    error: string | null;
  };
  codexDeliveryFailure?: 'unknown_acceptance' | 'not_accepted';
  id: string;
  taskId: string;
  runId: string;
  creator: string;
  creatorRunId: string | null;
  creatorDispatchId?: string | null;
  parentPaneId?: string | null;
  depth: number;
  assigneeHandle: string;
  assigneePaneId: string | null;
  processIncarnation: string | null;
  worktreePath?: string | null;
  branch?: string | null;
  baseCommit?: string | null;
  repoRootPath?: string | null;
  briefFilePath?: string | null;
  ownsWorktree?: boolean;
  ownsBranch?: boolean;
  isDetachedReviewWorktree?: boolean;
  reviewOfDispatchId?: string | null;
  reviewOfRunId?: string | null;
  reviewFocus?: string | null;
  reviewBatchId?: string | null;
  reviewSnapshotOid?: string | null;
  reviewStatus?: OrchestrationReviewStatus;
  reviewRound?: number;
  reviewFindings?: OrchestrationReviewFinding[];
  reviewMutatedWorkspace?: boolean;
  integrationStatus?: OrchestrationIntegrationStatus;
  integratedCommit?: string | null;
  noChanges?: boolean;
  reconciliationDiff?: string | null;
  taskKind?: OrchestrationTaskKind;
  integratedTargetBranch?: string | null;
  authorCliIds?: string[];
  ownsPane?: boolean;
  cliId?: string | null;
  model?: string | null;
  effort?: string | null;
  processGeneration?: number;
  stage?: OrchestrationDispatchStage;
  turnStopReportedGeneration?: number | null;
  followUpMessageId?: string;
  followUpOfDispatchId?: string | null;
  retained?: boolean;
  releasedAt?: string | null;
  archivedOutput?: string | null;
  hasArchivedTimeline?: boolean;
  status: OrchestrationDispatchStatus;
  failureCount: number;
  lastFailureReason: string | null;
  failureSummary: string | null;
  lastHeartbeatAt: string | null;
  consumerGeneration: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  startObservation?: OrchestrationStartObservation;
  startObservationReason?: string | null;
  turnStartedAt?: string | null;
  promptSentAt?: string | null;
  queuedWorkingBaseline?: number | null;
  staleWarningAt?: string | null;
}

export interface QueuedWorkerLaunch {
  state: 'waiting' | 'claimed' | 'needs_reconciliation';
  from: string;
  coordinatorGeneration: number;
  authorizedNetwork?: boolean;
  requiresPaneMode?: boolean;
  callerPaneId?: string;
  callerCwd?: string;
  baseBranch?: string;
  agent: string;
  role: string;
  terminal?: string;
  model?: string;
  effort?: string;
  taskKind?: OrchestrationTaskKind;
  policy?: AgentSessionPolicy;
  network?: boolean;
  allowSubWorkers?: boolean;
  userInitiated?: boolean;
  worktree: boolean;
  authorizeReviews: boolean;
  reason?: string;
}

export interface OrchestrationTaskRecord {
  codeDeps?: string[];
  queuedLaunch?: QueuedWorkerLaunch;
  workerLaunchIntent?: {
    id: string;
    state: 'starting' | 'needs_reconciliation';
    cwd: string;
    worktreePath: string | null;
    branch: string | null;
    repoRootPath: string | null;
  };
  id: string;
  runId: string;
  spec: string;
  taskContext?: OrchestrationTaskContext | null;
  taskTitle: string;
  displayName: string;
  deps: string[];
  priority: OrchestrationMessagePriority;
  status: OrchestrationTaskStatus;
  blockedReason?: string | null;
  singleShot?: boolean;
  worktreePath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OrchestrationTaskWithDispatch extends OrchestrationTaskRecord {
  latestDispatch: OrchestrationDispatchRecord | null;
}

export interface OrchestrationGateRecord {
  id: string;
  taskId: string;
  runId: string;
  requesterDispatchId: string | null;
  requesterHandle: string | null;
  question: string;
  options: string[];
  status: OrchestrationGateStatus;
  resolution: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

export interface OrchestrationMessageRecord {
  receipts?: Record<string, 'notified' | 'delivered' | 'replied'>;
  id: string;
  runId: string;
  seq: number;
  boardSeq?: number;
  type: OrchestrationMessageType;
  priority: OrchestrationMessagePriority;
  fromHandle: string;
  fromRole?: string;
  toHandle: string;
  mentions?: string[];
  refs?: number[];
  kind?: OrchestrationBoardPostKind;
  subject: string;
  body: string;
  payload: string | null;
  artifacts?: OrchestrationReportArtifacts | null;
  threadId: string | null;
  deliveredAt: string | null;
  read: boolean;
  createdAt: string;
  lifecycleRejectedReason: string | null;
}

export interface OrchestrationReportFollowUp {
  kind: 'send' | 'worker_start';
  dispatchId?: string;
  active?: boolean;
}

export interface OrchestrationExposedMessage {
  id: string;
  runId: string;
  boardSeq?: number;
  type: OrchestrationMessageType;
  priority: OrchestrationMessagePriority;
  fromHandle: string;
  fromRole?: string;
  toHandle: string;
  mentions?: string[];
  refs?: number[];
  kind?: OrchestrationBoardPostKind;
  subject: string;
  body: string;
  payload: string | null;
  artifacts?: OrchestrationReportArtifacts | null;
  threadId: string | null;
  deliveredAt: string | null;
  createdAt: string;
  lifecycleRejectedReason: string | null;
  followUp?: OrchestrationReportFollowUp;
}

export interface OrchestrationQuestionRecord {
  messageId: string;
  runId: string;
  dispatchId: string;
  fromHandle: string;
  toHandle: string;
  question: string;
  options: string[];
  status: OrchestrationQuestionStatus;
  answerBody: string | null;
  answerMessageId: string | null;
  answeredBy: string | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface OrchestrationCoordinatorRunRecord {
  id: string;
  runId: string;
  spec: string;
  status: OrchestrationCoordinatorStatus;
  coordinatorHandle: string;
  pollIntervalMs: number;
  maxConcurrent: number;
  startedAt: string;
  endedAt: string | null;
  error: string | null;
}

export type OrchestrationConfirmMode = 'chat-and-guard' | 'always-ui' | 'auto';
export type OrchestrationPeerMessagingMode = 'controlled-p2p' | 'hub-only';
export type OrchestrationBoardPostKind =
  | 'brief'
  | 'post'
  | 'update'
  | 'handoff'
  | 'question'
  | 'answer'
  | 'report'
  | 'approval'
  | 'stall'
  | 'system';

export interface OrchestrationMemberCursor {
  lastMentionReadSeq?: number;
  lastReadSeq: number;
  lastPostSeq: number;
  lastDeliveredSeq: number;
}

export interface OrchestrationReportArtifacts {
  branch?: string | null;
  worktreePath?: string | null;
  baseCommit?: string | null;
  headCommit?: string | null;
  snapshotOid?: string | null;
  commitsAhead?: number;
  uncommittedCount?: number;
  changedFiles?: string[];
  changedFileCount?: number;
  reviewTier?: 'L0' | 'L1' | 'L2';
  reviewTierReason?: string;
  recommendedNextStep?: string;
  reviewVerdict?: OrchestrationReviewVerdict;
  reviewFindings?: OrchestrationReviewFinding[];
}

export type OrchestrationTaskKind =
  | 'architecture'
  | 'implementation'
  | 'debug'
  | 'tests'
  | 'review'
  | 'research'
  | 'docs';

export interface OrchestrationAgentProfile {
  enabled?: boolean;
  specialty?: string;
  defaultModel?: string;
  defaultEffort?: string;
}

export type OrchestrationReviewPolicySetting = 'auto' | 'strict' | 'coordinator';

export interface OrchestrationSettings {
  /** `auto` follows each repository's host verification settings. */
  reviewPolicy: OrchestrationReviewPolicySetting;
  reviewPolicyPinned?: true;
  /** Opt-in local auto-publish (never pushes); only the settings UI changes it. */
  autoPublish?: boolean;
  /** Swarm: main conversations start teams on their own (default on; `false` when off). */
  swarmAutoTeam?: false;
  /** Swarm: end members and clean worktrees after publishing (default on; `false` when off). */
  swarmAutoCleanup?: false;
  /** Workstreams platform (default on; `false` falls back to plain S2 conversations after a restart). */
  workstreamsEnabled?: false;
  confirmBeforeDispatch: OrchestrationConfirmMode;
  defaultWorktree: boolean;
  peerMessagingMode?: OrchestrationPeerMessagingMode;
  codexAppServerPilot?: boolean;
  agentProfiles: Record<string, OrchestrationAgentProfile>;
  /** Host verification per repository root key. */
  verification?: Record<string, VerificationRepoConfig>;
  /** Worker permission whitelist and unattended mode; absent means all defaults (off). */
  permissionPolicy?: PermissionPolicySettings;
}

export interface PermissionPolicySettings {
  whitelistReadOnly: boolean;
  whitelistVerification: boolean;
  unattended: boolean;
  autoDenyAlertThreshold: number;
}

export interface VerificationCommandConfig {
  name: string;
  command: string;
  timeoutMs: number;
  required: boolean;
}

export interface VerificationRepoConfig {
  policy: OrchestrationVerificationPolicy;
  commands: VerificationCommandConfig[];
  copyIgnored: string[];
}

export interface OrchestrationSettingsPatch {
  reviewPolicy?: OrchestrationReviewPolicySetting;
  autoPublish?: boolean;
  swarmAutoTeam?: boolean;
  swarmAutoCleanup?: boolean;
  workstreamsEnabled?: boolean;
  confirmBeforeDispatch?: OrchestrationConfirmMode;
  defaultWorktree?: boolean;
  peerMessagingMode?: OrchestrationPeerMessagingMode;
  codexAppServerPilot?: boolean;
  agentProfiles?: Record<string, OrchestrationAgentProfile | null>;
  verification?: { repoRootPath: string; config: VerificationRepoConfig | null };
  permissionPolicy?: Partial<PermissionPolicySettings>;
}

export type AgentMcpCliId = 'claude' | 'codex' | 'antigravity' | 'grok' | 'gemini' | 'qwen' | 'opencode';
export type AgentMcpInstallMode = 'launch-arg' | 'config';
export type AgentMcpInstallState =
  | 'launch-managed'
  | 'not-installed'
  | 'installed'
  | 'outdated'
  | 'conflict'
  | 'error';

export interface AgentMcpCliStatus {
  cliId: AgentMcpCliId;
  label: string;
  mode: AgentMcpInstallMode;
  configPath: string;
  state: AgentMcpInstallState;
  detail?: string;
}

export interface OrchestrationIdlePaneInfo {
  ptyId: string;
  cliId: string;
  cwd: string | null;
}

export interface OrchestrationAgentRosterEntry {
  headless?: boolean;
  readOnlySandbox?: boolean;
  activeWorkers?: number;
  limitSignal?: 'usageLimited' | 'budgetLimited' | null;
  availableModels?: readonly string[];
  presetModels?: readonly string[];
  effortLevels?: readonly string[];
  cliDefaultModel?: string | null;
  cliDefaultEffort?: string | null;
  capabilitySummary?: string;
  cliId: string;
  label: string;
  command: string;
  installed: boolean;
  enabled: boolean;
  available: boolean;
  specialty: string;
  defaultModel: string | null;
  defaultEffort: string | null;
  hooksInstalled: boolean;
  mcpMode: 'launch-arg' | 'config' | 'cli-fallback';
  mcpReady: boolean;
  idlePanes: OrchestrationIdlePaneInfo[];
}

export interface OrchestrationDispatchProposal {
  deps?: string[];
  codeDeps?: string[];
  baseBranch?: string;
  id: string;
  coordinatorPaneId: string;
  runId: string | null;
  role: string;
  task: string;
  taskContext?: OrchestrationTaskContext | null;
  planSummary: string;
  requestedAgent: string;
  resolvedAgent: string;
  taskKind: OrchestrationTaskKind | null;
  worktree: boolean;
  model: string | null;
  effort: string | null;
  terminal: string | null;
  policy?: AgentSessionPolicy | null;
  network?: boolean | null;
  allowSubWorkers?: boolean;
  authorizeReviews?: boolean;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  createdAt: string;
  resolvedAt: string | null;
  reason?: string | null;
}

export type OrchestrationPersistenceStatus = 'ok' | 'write_failed' | 'recovered_from_backup' | 'state_unreadable' | 'read_only';

export interface OrchestrationPersistenceHealth {
  status: OrchestrationPersistenceStatus;
  detail: string | null;
  readOnlyReason?: 'newer_snapshot' | 'migration_failed' | 'state_unreadable';
  snapshotVersion?: number;
  historyAvailable?: boolean;
  supportedVersion: number;
  since: string | null;
}

export interface OrchestrationSnapshot {
  runs: OrchestrationRunRecord[];
  tasks: OrchestrationTaskWithDispatch[];
  dispatches: OrchestrationDispatchRecord[];
  gates: OrchestrationGateRecord[];
  messages: OrchestrationMessageRecord[];
  questions: OrchestrationQuestionRecord[];
  openApprovals?: WorkerApprovalPayload[];
  openNativeQuestions?: WorkerNativeQuestionPayload[];
  pendingProposals?: OrchestrationDispatchProposal[];
  orchestrationModePanes?: string[];
  memberCursorsByRun?: Record<string, Record<string, OrchestrationMemberCursor>>;
  coordinatorRuns: OrchestrationCoordinatorRunRecord[];
  activeCoordinatorRun: OrchestrationCoordinatorRunRecord | null;
  currentRunByConsumer: Record<string, string>;
  cleanupAttention?: OrchestrationCleanupAttention[];
  persistenceHealth?: OrchestrationPersistenceHealth;
  verifications?: OrchestrationVerificationRecord[];
}

export type OrchestrationVerificationPolicy = 'required' | 'advisory' | 'off';
export type OrchestrationVerificationStatus = 'queued' | 'running' | 'passed' | 'failed' | 'error' | 'interrupted';

export interface OrchestrationVerificationCommandResult {
  name: string;
  required: boolean;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  outputTail: string;
}

/** A host-run verification of one snapshot; valid only for its `snapshotOid` and `configHash`. */
export interface OrchestrationVerificationRecord {
  id: string;
  runId: string;
  dispatchId: string | null;
  scope: 'worker' | 'run';
  snapshotOid: string;
  configHash: string;
  policy: OrchestrationVerificationPolicy;
  status: OrchestrationVerificationStatus;
  results: OrchestrationVerificationCommandResult[];
  error?: string;
  trigger: 'auto' | 'manual';
  repoRootPath: string;
  worktreeName: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  announcedAt: string | null;
  hostId: 'local';
  actor: 'orchestrator' | 'coordinator' | 'person';
}

export type OrchestrationCleanupKind =
  | 'worker.release'
  | 'worker.stop_worktree'
  | 'review_worktree.cleanup'
  | 'run_branch.cleanup'
  | 'verify_worktree.cleanup';

/** A Git cleanup that stopped for a person, or keeps failing (`pending` after six attempts). */
export interface OrchestrationCleanupAttention {
  id: string;
  kind: OrchestrationCleanupKind;
  runId: string;
  dispatchId?: string;
  status: 'needs_attention' | 'pending';
  worktreePath: string;
  branch: string | null;
  attempts: number;
  lastError?: string;
  updatedAt: number;
  nextAttemptAt?: number;
}

export type RunOverviewLifecycle = 'working' | 'standby' | 'retired';
export type RunOverviewStandby = 'dormant' | 'process' | 'terminal' | 'offline';

export interface RunOverviewMember {
  dispatchId: string;
  taskId: string;
  role: string;
  cliId: string | null;
  model: string | null;
  branch: string | null;
  stage: OrchestrationDispatchStage | null;
  lifecycle: RunOverviewLifecycle;
  standby: RunOverviewStandby | null;
  resident: boolean;
  failed: boolean;
  reviewer: boolean;
  canRetire: boolean;
  canRelease: boolean;
  lastPostSeq: number | null;
}

export interface RunOverviewThread {
  skipReviewReason?: string;
  reviewDecisionActor?: 'coordinator' | 'person';
  taskId: string;
  title: string;
  role: string | null;
  dispatchId: string | null;
  taskStatus: string;
  stage: OrchestrationDispatchStage | null;
  reviewStatus: string;
  reviewRound: number | null;
  reviewerRoles: string[];
  integrationStatus: string;
  integratedTargetBranch?: string | null;
  verification: RunOverviewVerification;
  blockers: { approvals: number; questions: number; gates: number };
  lastPostSeq: number | null;
  screenshots: number;
  updatedAt: string;
}

/** Latest host verification of a thread or the Run branch; `stale` = configuration or head changed. */
export interface RunOverviewVerification {
  status: OrchestrationVerificationStatus | 'none' | 'stale';
  verificationId: string | null;
  snapshotOid: string | null;
  failed: string[];
}

export interface RunOverviewScreenshot {
  assetId: string;
  path: string;
  caption: string;
}

export interface RunOverviewVisualPost {
  boardSeq: number;
  role: string;
  subject: string;
  createdAt: string;
  shots: RunOverviewScreenshot[];
}

export interface RunOverviewFact {
  seq: number;
  kind: string;
  at: string;
  dispatchId: string | null;
  role: string | null;
  data: Record<string, string | number | boolean | null>;
}

/** Server-derived delivery overview of one run (`orchestration:run-overview`). */
export interface OrchestrationRunOverview {
  runId: string;
  objective: string;
  status: string;
  integrationStatus: string | null;
  headSeq: number;
  generatedAt: string;
  counts: Record<RunOverviewLifecycle, number>;
  members: RunOverviewMember[];
  threads: RunOverviewThread[];
  visuals: RunOverviewVisualPost[];
  cleanupAttention: OrchestrationCleanupAttention[];
  handoffAttention: Array<{ id: string; sourceDispatchId: string; fromCli: string; toCli: string; cwd: string; reason: string | null; updatedAt: string }>;
  facts: RunOverviewFact[];
  runVerification: RunOverviewVerification;
}

export interface OrchestrationBoardAsset {
  assetId: string;
  mime: string;
  bytes: number;
  dataUrl: string;
  caption: string;
}

export interface OrchestrationEvent {
  reason: string;
  runId?: string;
  updatedAt: string;
  snapshot: OrchestrationSnapshot;
}

export interface OrchestrationPaneSpawnedEvent {
  ptyId: string;
  runId: string;
  taskId: string;
  displayName?: string | null;
  taskTitle?: string;
  dispatchId?: string;
  parentPaneId?: string | null;
  cwd?: string;
  worktreePath?: string | null;
  branch?: string | null;
  cliId?: string;
  ownsWorktree?: boolean;
  ownsPane?: boolean;
  /** Set for app-server Workers: ptyId is the headless worker handle, not a terminal. */
  headless?: boolean;
}

export interface OrchestrationPaneClosedEvent {
  ptyId: string;
  runId?: string;
  taskId?: string;
  dispatchId?: string;
}

// Mirrors electron/orchestration/worker-timeline.ts.
export type WorkerTimelineTurnStatus = 'running' | 'completed' | 'interrupted' | 'failed';
export type WorkerTimelineItemStatus = 'running' | 'completed' | 'failed' | 'declined';
export type WorkerTimelineApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

interface WorkerTimelineItemBase {
  id: string;
  startedAt: number | null;
  completedAt: number | null;
}

export interface WorkerTimelineFileChange {
  path: string;
  change: 'add' | 'delete' | 'update';
  movePath: string | null;
  diff: string;
  added: number;
  removed: number;
  truncated: boolean;
}

export type WorkerTimelineItem =
  | (WorkerTimelineItemBase & { kind: 'reasoning'; status: WorkerTimelineItemStatus; summary: string; text: string })
  | (WorkerTimelineItemBase & {
      kind: 'plan';
      status: WorkerTimelineItemStatus;
      explanation: string | null;
      steps: Array<{ step: string; status: 'pending' | 'in_progress' | 'completed' }>;
      text: string;
    })
  | (WorkerTimelineItemBase & {
      kind: 'command';
      status: WorkerTimelineItemStatus;
      command: string;
      cwd: string | null;
      output: string;
      outputTruncated: boolean;
      exitCode: number | null;
      durationMs: number | null;
    })
  | (WorkerTimelineItemBase & { kind: 'file_change'; status: WorkerTimelineItemStatus; files: WorkerTimelineFileChange[] })
  | (WorkerTimelineItemBase & {
      kind: 'tool_call';
      status: WorkerTimelineItemStatus;
      toolType: 'mcp' | 'search' | 'tool';
      server: string | null;
      tool: string;
      args: string;
      progress: string | null;
      output: string;
      error: string | null;
      durationMs: number | null;
    })
  | (WorkerTimelineItemBase & {
      kind: 'approval';
      approvalId: string;
      method: string;
      tool: string;
      input: string;
      reason: string | null;
      status: WorkerTimelineApprovalStatus;
      resolution: string | null;
    })
  | (WorkerTimelineItemBase & { kind: 'message'; status: WorkerTimelineItemStatus; role: 'assistant' | 'user'; text: string })
  | (WorkerTimelineItemBase & { kind: 'notice'; level: 'info' | 'warning' | 'error'; text: string })
  | (WorkerTimelineItemBase & {
      kind: 'settlement';
      settlement: 'turn_pending_confirmation' | 'report_done';
      stopReason: string | null;
      outcome: string | null;
      verdict: string | null;
      findings: string[];
      summary: string;
      diff: string | null;
      diffSource: 'provider' | 'git' | null;
    });

export interface WorkerTimelineTurn {
  key: string;
  dispatchId: string;
  turnId: string | null;
  generation: number;
  prompt: string;
  /** `system`: AhaStation started the turn (a wake-up), not the person or a dispatch brief. */
  origin?: 'system';
  /** True when `/clear` started a fresh provider thread before this turn. */
  freshContext?: boolean;
  /** Marks control turns initiated by slash commands (`/compact`, `/goal`). */
  commandKind?: 'compact' | 'goal';
  /** Skills and images sent with the prompt, by name. */
  attachments?: { kind: 'skill' | 'image' | 'file'; name: string }[];
  startedAt: number;
  completedAt: number | null;
  status: WorkerTimelineTurnStatus;
  stopReason: string | null;
  usage: Record<string, number> | null;
  error: string | null;
  itemsTrimmed?: boolean;
  items: WorkerTimelineItem[];
}

export interface WorkerTimelineSnapshot {
  workerHandle: string;
  providerSessionId: string | null;
  cliId: string;
  model: string | null;
  readOnly: boolean;
  /** Absent on timelines saved before per-Worker controls: `readOnly` decides, with network off. */
  policy?: AgentSessionPolicy;
  network?: boolean;
  alive: boolean;
  seq: number;
  turns: WorkerTimelineTurn[];
}

export interface WorkerTimelinePatch {
  workerHandle: string;
  seq: number;
  header: Omit<WorkerTimelineSnapshot, 'turns'>;
  turns: WorkerTimelineTurn[];
}

export type OrchestrationTaskShowResult = {
  task: OrchestrationTaskRecord;
  latestDispatch: OrchestrationDispatchRecord | null;
  dispatches: OrchestrationDispatchRecord[];
  gates: OrchestrationGateRecord[];
};

export type OrchestrationCoordinatorStatusResult = {
  running: boolean;
  runId: string | null;
  coordinatorRun: OrchestrationCoordinatorRunRecord | null;
  activeCoordinatorRun: OrchestrationCoordinatorRunRecord | null;
  run: OrchestrationRunRecord | null;
  taskCounts: {
    total: number;
    pending: number;
    ready: number;
    dispatched: number;
    blocked: number;
    completed: number;
    failed: number;
  };
  activeDispatches: number;
  pendingGates: number;
};

export type OrchestrationResult<T extends Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; code: string; error: string; data?: Record<string, unknown> };

export interface OrchestrationApi {
  getSnapshot: (
    opts?: { runId?: string }
  ) => Promise<OrchestrationResult<{ snapshot: OrchestrationSnapshot }>>;
  runCreate: (opts: {
    id?: string;
    objective: string;
    from?: string;
    paneId?: string;
  }) => Promise<OrchestrationResult<{ run: OrchestrationRunRecord }>>;
  runUse: (opts: {
    takeOverQueue?: boolean;
    id: string;
    from?: string;
    paneId?: string;
  }) => Promise<OrchestrationResult<{ run: OrchestrationRunRecord }>>;
  runCurrent: (
    opts?: { from?: string }
  ) => Promise<OrchestrationResult<{ run: OrchestrationRunRecord | null }>>;
  runList: (
    opts?: { status?: string }
  ) => Promise<OrchestrationResult<{ runs: OrchestrationRunRecord[]; count: number }>>;
  runShow: (opts: {
    id: string;
  }) => Promise<
    OrchestrationResult<{
      run: OrchestrationRunRecord;
      tasks: OrchestrationTaskWithDispatch[];
      gates: OrchestrationGateRecord[];
    }>
  >;
  taskCreate: (opts: OrchestrationTaskContextInput & {
    id?: string;
    runId?: string;
    from?: string;
    spec: string;
    taskTitle?: string;
    displayName?: string;
    deps?: string[];
    codeDeps?: string[];
    priority?: OrchestrationMessagePriority;
    worktreePath?: string;
  }) => Promise<OrchestrationResult<{ task: OrchestrationTaskRecord }>>;
  taskList: (opts?: {
    runId?: string;
    from?: string;
    status?: OrchestrationTaskStatus;
    priority?: OrchestrationMessagePriority;
  }) => Promise<OrchestrationResult<{ tasks: OrchestrationTaskWithDispatch[]; count: number }>>;
  taskShow: (opts: {
    id: string;
  }) => Promise<OrchestrationResult<OrchestrationTaskShowResult>>;
  taskUpdate: (opts: {
    queueDecision?: 'cancel' | 'resume';
    id: string;
    status: OrchestrationTaskStatus;
  }) => Promise<OrchestrationResult<{ task: OrchestrationTaskRecord }>>;
  dispatch: (opts: {
    taskId: string;
    to?: string;
    from?: string;
    inject?: boolean;
    dryRun?: boolean;
  }) => Promise<
    OrchestrationResult<{
      dispatch: OrchestrationDispatchRecord | null;
      injected: boolean;
      dryRun?: boolean;
      preamble?: string;
    }>
  >;
  dispatchShow: (opts: {
    taskId: string;
    preamble?: boolean;
  }) => Promise<OrchestrationResult<{ dispatch: OrchestrationDispatchRecord | null; preamble?: string }>>;
  coordinatorStart: (opts?: {
    runId?: string;
    spec?: string;
    from?: string;
    pollIntervalMs?: number;
    maxConcurrent?: number;
    autoSpawnWorkers?: boolean;
    workerCliId?: string;
    cwd?: string;
    /** Existing panes the coordinator may use; omit to allow any idle agent pane. */
    workerPaneIds?: string[];
  }) => Promise<
    OrchestrationResult<{
      coordinatorRun: OrchestrationCoordinatorRunRecord;
      runId: string;
      status: 'running';
    }>
  >;
  coordinatorStop: () => Promise<
    OrchestrationResult<{ runId: string; coordinatorRunId: string; stopped: boolean }>
  >;
  coordinatorTick: (
    opts?: { runId?: string; workerPaneIds?: string[] }
  ) => Promise<OrchestrationResult<{ converged: boolean; runId: string }>>;
  coordinatorStatus: (
    opts?: { runId?: string }
  ) => Promise<OrchestrationResult<OrchestrationCoordinatorStatusResult>>;
  send: (opts: {
    from?: string;
    to: string;
    type?: OrchestrationMessageType;
    priority?: OrchestrationMessagePriority;
    subject: string;
    body?: string;
    payload?: string | Record<string, unknown> | null;
    runId?: string;
    threadId?: string;
  }) => Promise<
    OrchestrationResult<{
      message: OrchestrationExposedMessage;
      messages?: OrchestrationExposedMessage[];
      recipients?: string[];
    }>
  >;
  workerDone: (opts: {
    from?: string;
    taskId?: string;
    dispatchId?: string;
    outcome?: OrchestrationWorkerReportOutcome;
    summary?: string;
  }) => Promise<
    OrchestrationResult<{
      message: OrchestrationExposedMessage;
      task: OrchestrationTaskRecord;
      dispatch: OrchestrationDispatchRecord;
    }>
  >;
  workerStart?: (opts: OrchestrationTaskContextInput & {
    from?: string;
    runId?: string;
    taskId?: string;
    spec?: string;
    taskTitle?: string;
    codeDeps?: string[];
    deps?: string[];
    priority?: OrchestrationMessagePriority;
    cliId?: string;
    agent?: string;
    model?: string;
    effort?: string;
    terminal?: string;
    retryOfDispatchId?: string;
    readOnly?: boolean;
    policy?: AgentSessionPolicy;
    network?: boolean;
    allowSubWorkers?: boolean;
    worktree?: string | boolean;
    noWorktree?: boolean;
    branch?: string;
    baseBranch?: string;
    name?: string;
    cwd?: string;
    callerCwd?: string;
    keepOpen?: boolean;
  }) => Promise<
    OrchestrationResult<{
      dispatch: OrchestrationDispatchRecord;
      task: OrchestrationTaskRecord;
      run: OrchestrationRunRecord;
      ptyId: string | null;
      worktreePath: string | null;
      branch: string | null;
      ownsWorktree: boolean;
      ownsPane: boolean;
    }>
  >;
  workerList?: (opts?: {
    runId?: string;
    from?: string;
    parent?: string;
    status?: OrchestrationDispatchStatus;
    stage?: OrchestrationDispatchStage;
    includeReleased?: boolean;
  }) => Promise<OrchestrationResult<{ dispatches: OrchestrationDispatchRecord[]; count: number }>>;
  workerShow?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
  }) => Promise<
    OrchestrationResult<{
      dispatch: OrchestrationDispatchRecord;
      task: OrchestrationTaskRecord | null;
      openApprovals: WorkerApprovalPayload[];
    }>
  >;
  workerRead?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    cursor?: number;
    limit?: number;
    screen?: boolean;
  }) => Promise<
    OrchestrationResult<{
      ptyId: string;
      dispatchId: string;
      screen: boolean;
      text: string;
      cursor: number;
      nextCursor: number;
      hasMore: boolean;
      alive: boolean;
      archived: boolean;
    }>
  >;
  workerTimelineGet?: (opts: {
    dispatchId?: string;
    workerHandle?: string;
  }) => Promise<OrchestrationResult<{ timeline: WorkerTimelineSnapshot | null }>>;
  workerSteer?: (opts: { dispatchId: string; expectedTurnId: string; text: string }) => Promise<OrchestrationResult<{ turnId: string }>>;
  workerInterrupt?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
  }) => Promise<OrchestrationResult<{ dispatch: OrchestrationDispatchRecord; interrupted: boolean }>>;
  /** Changes a live headless Worker's permission tier or network access; its next turn runs with them. */
  workerUpdateControls?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    policy?: AgentSessionPolicy;
    network?: boolean;
  }) => Promise<
    OrchestrationResult<{ dispatch: OrchestrationDispatchRecord; policy: AgentSessionPolicy; network: boolean }>
  >;
  workerKeepOpen?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    keepOpen?: boolean;
  }) => Promise<OrchestrationResult<{ dispatch: OrchestrationDispatchRecord; retained: boolean }>>;
  /** Desktop user only: re-check a stopped cleanup, or stop tracking it without touching Git. */
  cleanupResolve?: (opts: { entryId: string; action: 'recheck' | 'dismiss' }) => Promise<
    OrchestrationResult<{ status: 'done' | 'pending' | 'needs_attention' | 'dismissed'; lastError?: string }>
  >;
  /** Desktop user only: releases a resident Worker kept after integration. */
  workerRetire?: (opts: { dispatchId: string }) => Promise<
    OrchestrationResult<{ dispatch: OrchestrationDispatchRecord; closedPane: boolean; removedWorktree: boolean; removedBranch?: boolean }>
  >;
  runOverview?: (opts: { runId: string }) => Promise<OrchestrationResult<{ overview: OrchestrationRunOverview | null }>>;
  boardAsset?: (opts: { runId: string; assetId: string }) => Promise<OrchestrationResult<{ asset: OrchestrationBoardAsset }>>;
  workerRelease?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    keepPane?: boolean;
    keepWorktree?: boolean;
    force?: boolean;
  }) => Promise<
    OrchestrationResult<{
      dispatch: OrchestrationDispatchRecord;
      closedPane: boolean;
      removedWorktree: boolean;
    }>
  >;
  workerStop?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    reason?: string;
    removeWorktree?: boolean;
    force?: boolean;
  }) => Promise<
    OrchestrationResult<{
      dispatch: OrchestrationDispatchRecord;
      closedPane: boolean;
      removedWorktree: boolean;
    }>
  >;
  workerAbandon?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    reason?: string;
  }) => Promise<
    OrchestrationResult<{
      dispatch: OrchestrationDispatchRecord;
      task: OrchestrationTaskRecord;
      warning: string;
    }>
  >;
  reset?: (opts: {
    historyOnly?: boolean;
    discardRunId?: string;
    all?: boolean;
    tasks?: boolean;
    messages?: boolean;
  }) => Promise<
    OrchestrationResult<{
      reset: 'all' | 'tasks' | 'messages';
      retained?: Array<{ id: string; reason: string }>;
      removed: {
        runs: number;
        tasks: number;
        dispatches: number;
        gates: number;
        messages: number;
      };
    }>
  >;
  approve?: (opts: {
    id: string;
    dispatchId?: string;
    from?: string;
    reason?: string;
    updatedInput?: Record<string, unknown>;
  }) => Promise<OrchestrationResult<{ approval: WorkerApprovalPayload }>>;
  deny?: (opts: {
    id: string;
    dispatchId?: string;
    from?: string;
    reason?: string;
  }) => Promise<OrchestrationResult<{ approval: WorkerApprovalPayload }>>;
  /** Answers (or, with `answers: null`, skips) a headless Worker's native question. */
  workerAnswerQuestion?: (opts: {
    id: string;
    dispatchId?: string;
    answers: Record<string, string[]> | null;
  }) => Promise<OrchestrationResult<{ question: WorkerNativeQuestionPayload }>>;
  check: (opts?: {
    from?: string;
    runId?: string;
    unread?: boolean;
    peek?: boolean;
    all?: boolean;
    wait?: boolean;
    timeoutMs?: number;
    types?: OrchestrationMessageType[];
    ack?: string;
    holdAck?: boolean;
    format?: boolean;
    requestId?: string;
  }) => Promise<
    OrchestrationResult<{
      mailbox: string;
      runId?: string;
      dispatchId?: string;
      deliveryId: string | null;
      acknowledged: string | null;
      replayed: boolean;
      messages: OrchestrationExposedMessage[];
      count: number;
      timedOut: boolean;
      cancelled: boolean;
      connectionLost: boolean;
      formatted?: string;
    }>
  >;
  inbox: (opts?: {
    from?: string;
    runId?: string;
    limit?: number;
    types?: OrchestrationMessageType[];
    unreadOnly?: boolean;
  }) => Promise<
    OrchestrationResult<{
      mailbox: string;
      messages: OrchestrationExposedMessage[];
      count: number;
    }>
  >;
  ask: (opts: {
    from?: string;
    to?: string;
    question?: string;
    options?: string[];
    wait?: boolean;
    timeoutMs?: number;
    resume?: string;
    dispatchId?: string;
    runId?: string;
    requestId?: string;
  }) => Promise<
    OrchestrationResult<{
      messageId: string;
      threadId: string;
      answer: string | null;
      answerMessageId?: string | null;
      pending: boolean;
      timedOut: boolean;
      cancelled: boolean;
      connectionLost: boolean;
    }>
  >;
  cancelWait: (opts: { requestId: string }) => Promise<OrchestrationResult<{ cancelled: boolean }>>;
  reply: (opts: {
    id: string;
    body: string;
    from?: string;
  }) => Promise<
    OrchestrationResult<{
      message: OrchestrationExposedMessage;
      question?: OrchestrationQuestionRecord;
      duplicate?: boolean;
    }>
  >;
  gateCreate: (opts: {
    taskId: string;
    question: string;
    options?: string[];
    from?: string;
  }) => Promise<OrchestrationResult<{ gate: OrchestrationGateRecord }>>;
  gateResolve: (opts: {
    id: string;
    resolution: string;
  }) => Promise<OrchestrationResult<{ gate: OrchestrationGateRecord }>>;
  gateList: (opts?: {
    runId?: string;
    taskId?: string;
    status?: OrchestrationGateStatus;
  }) => Promise<OrchestrationResult<{ gates: OrchestrationGateRecord[]; count: number }>>;
  setPaneMode?: (opts: {
    ptyId: string;
    enabled: boolean;
  }) => Promise<OrchestrationResult<{ ptyId: string; enabled: boolean }>>;
  listAgents?: (opts?: {
    callerPaneId?: string;
  }) => Promise<OrchestrationResult<{ agents: OrchestrationAgentRosterEntry[] }>>;
  delegateTask?: (opts: OrchestrationTaskContextInput & {
    proposalId?: string;
    from?: string;
    runId?: string;
    role?: string;
    task?: string;
    reviewOf?: string;
    reviewRun?: boolean | string;
    reviewFocus?: string;
    authorizeReviews?: boolean;
    agent?: string;
    deps?: string[];
    codeDeps?: string[];
    baseBranch?: string;
    taskKind?: OrchestrationTaskKind;
    worktree?: boolean;
    model?: string;
    effort?: string;
    terminal?: string;
    policy?: AgentSessionPolicy;
    network?: boolean;
    allowSubWorkers?: boolean;
    callerCwd?: string;
    userInitiated?: boolean;
    confirmed?: boolean;
    planSummary?: string;
    requestId?: string;
  }) => Promise<
    OrchestrationResult<{
      status: 'started' | 'confirmation_required' | 'rejected' | 'queued';
      role?: string;
      agent?: string;
      selectionReason?: string;
      fallbackFrom?: string | null;
      message?: string;
      dispatch?: OrchestrationDispatchRecord;
      task?: OrchestrationTaskRecord;
      run?: OrchestrationRunRecord;
      ptyId?: string | null;
      worktreePath?: string | null;
      branch?: string | null;
      proposal?: OrchestrationDispatchProposal;
    }>
  >;
  proposalApprove?: (opts: {
    id: string;
    agent?: string;
    worktree?: boolean;
    model?: string | null;
    effort?: string | null;
    policy?: AgentSessionPolicy | null;
    network?: boolean | null;
    allowSubWorkers?: boolean;
    authorizeReviews?: boolean;
  }) => Promise<
    OrchestrationResult<{
      proposal: OrchestrationDispatchProposal;
      dispatch?: OrchestrationDispatchRecord;
      task?: OrchestrationTaskRecord;
      run?: OrchestrationRunRecord;
      ptyId?: string;
      worktreePath?: string | null;
      branch?: string | null;
    }>
  >;
  proposalReject?: (opts: {
    id: string;
    reason?: string;
  }) => Promise<OrchestrationResult<{ proposal: OrchestrationDispatchProposal }>>;
  workerDiff?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    files?: string[];
    maxDiffBytes?: number;
  }) => Promise<
    OrchestrationResult<{
      isGitRepo: boolean;
      branch: string | null;
      snapshotOid: string | null;
      changedFiles: string[];
      diffStat: string;
      diff: string;
      recommendedReviewTier: 'L0' | 'L1' | 'L2';
      tierReason: string;
      dispatchId: string;
      role: string;
      reviewStatus: string;
      integrationStatus: string;
    }>
  >;
  workerIntegrate?: (opts: {
    dispatchId?: string;
    worker?: string;
    taskId?: string;
    mode?: 'check' | 'squash' | 'merge';
    targetBranch?: 'main' | 'integration' | 'auto';
    skipReviewReason?: string;
    expectedSnapshotOid?: string;
    commitMessage?: string;
    releaseAfter?: boolean;
    deleteBranch?: boolean;
    keepResident?: boolean;
    force?: boolean;
  }) => Promise<
    OrchestrationResult<{
      integrated: boolean;
      noChanges: boolean;
      clean: boolean;
      targetBranch: string | null;
      usedRunIntegrationBranch: boolean;
      released?: boolean;
      resident?: boolean;
      changedFiles: string[];
      conflictFiles: string[];
      message: string;
      recommendedNextStep?: string;
    }>
  >;
  /** Queues host verification of a Worker snapshot or (`run`) the Run integration branch head. */
  verificationStart?: (opts: { dispatchId?: string; run?: boolean; runId?: string }) => Promise<
    OrchestrationResult<{ verification: OrchestrationVerificationRecord }>
  >;
  runDiff?: (opts?: {
    runId?: string;
    files?: string[];
    maxDiffBytes?: number;
  }) => Promise<
    OrchestrationResult<{
      runId: string;
      hasIntegratedChanges: boolean;
      integrationStatus: string;
      integrationBranch: string | null;
      runReviewStatus: string;
      changedFiles: string[];
      diffStat: string;
    }>
  >;
  reconcilePublication?: (opts: { runId: string; expectedCommit: string; acceptUnpublished?: boolean }) => Promise<OrchestrationResult<{ message: string }>>;
  runFinalize?: (opts?: {
    runId?: string;
    mode?: 'check' | 'squash' | 'merge';
    skipReviewReason?: string;
    expectedSnapshotOid?: string;
    commitMessage?: string;
    deleteBranch?: boolean;
    keepWorktree?: boolean;
    force?: boolean;
  }) => Promise<
    OrchestrationResult<{
      runId: string;
      integrated: boolean;
      noChanges: boolean;
      clean: boolean;
      targetBranch: string | null;
      integrationBranch: string;
      removedWorktree: boolean;
      removedBranch: boolean;
      conflictFiles: string[];
      message: string;
    }>
  >;
  runSetAutoReview?: (opts: {
    runId: string;
    enabled: boolean;
  }) => Promise<OrchestrationResult<{ run: OrchestrationRunRecord }>>;
  boardPost?: (opts: {
    runId?: string;
    text: string;
    kind?: OrchestrationBoardPostKind;
    subject?: string;
  }) => Promise<
    OrchestrationResult<{
      post: OrchestrationExposedMessage;
      boardSeq: number;
      headSeq: number;
      woke: string[];
      escalatedToCoordinator?: boolean;
    }>
  >;
  boardRead?: (opts?: {
    runId?: string;
    since?: number;
    seqs?: number[];
    limit?: number;
  }) => Promise<
    OrchestrationResult<{
      runId: string;
      headSeq: number;
      lastReadSeq: number;
      posts: OrchestrationExposedMessage[];
      formatted: string;
      teamSummary: string;
    }>
  >;
  onEvent: (cb: (event: OrchestrationEvent) => void) => () => void;
  onPaneSpawned: (cb: (event: OrchestrationPaneSpawnedEvent) => void) => () => void;
  onPaneClosed: (cb: (event: OrchestrationPaneClosedEvent) => void) => () => void;
  onWorkerTimelinePatch?: (cb: (patch: WorkerTimelinePatch) => void) => () => void;
}

export interface TerminalRestoreEvent {
  ptyId: string;
  sequence?: number;
  exitCode?: number | null;
  exited?: boolean;
  replay: string;
  screenSnapshot?: TerminalScreenSnapshot;
}

export interface TerminalScreenSnapshot {
  snapshotAnsi: string;
  scrollbackAnsi?: string;
  rehydrateSequences?: string;
  pendingEscapeTailAnsi?: string;
  frameRestoreAnsi?: string;
  cwd?: string | null;
  modes?: {
    alternateScreen?: boolean;
  };
  cols: number;
  rows: number;
  lastTitle?: string;
}

export type PersistedPaneLayoutNode =
  | { type: 'leaf'; id: string }
  | {
      type: 'split';
      direction: 'horizontal' | 'vertical';
      ratio: number;
      first: PersistedPaneLayoutNode;
      second: PersistedPaneLayoutNode;
    };

export interface PersistedPaneMeta {
  id: string;
  cwd?: string;
  title?: string;
  localCliId?: string;
  shellId?: string;
}

export interface PersistedWorkspaceState {
  version: 1;
  windows: Array<{
    id: string;
    type: 'activity' | 'terminal' | 'file' | 'browser' | 'agent-session';
    title: string;
    workerId?: string;
    dispatchId?: string;
    localCliId?: string;
    shellId?: string;
    cwd?: string;
    filePath?: string;
    browserTabId?: string;
    activeLeafId?: string;
    splitTree?: PersistedPaneLayoutNode;
    panes?: Record<string, PersistedPaneMeta>;
  }>;
  activeWindowId: string | null;
}

// ---------------------------------------------------------------------------------------------
// Swarm 2.0 — mirrors electron/swarm/swarm-types.ts and electron/swarm/swarm-view.ts.

export type SwarmMode = 'swarm' | 'teamwork';
export type SwarmPhase = 'scoping' | 'executing' | 'landing' | 'completed';
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed';

export interface SwarmPlanThread {
  title: string;
  members: string[];
}

export interface SwarmPlan {
  summary: string;
  inScope: string[];
  outOfScope: string[];
  acceptanceChecks: string[];
  threads: SwarmPlanThread[];
  proposedAt: string;
  approvedAt: string | null;
  approvedBy: 'person' | null;
}

export interface SwarmLandingGate {
  status: 'idle' | 'verifying' | 'blind_reviewing' | 'ready' | 'awaiting_confirmation' | 'published';
  headCommit: string | null;
  verificationId: string | null;
  blindReviewRequired: boolean;
  blindReviewMemberId: string | null;
  blindReviewStatus: 'none' | 'running' | 'passed' | 'rejected' | 'skipped';
  blindReviewCliId: string | null;
  blindReviewSingleCli: boolean;
  blindReviewFindings: OrchestrationReviewFinding[];
  blindReviewSummary: string | null;
  blindReviewNudges?: number;
  skipBlindReviewReason: string | null;
  publishSummary: string | null;
  publishedCommit: string | null;
  publishedAt: string | null;
}

export interface SwarmChannel {
  name: string;
  topic: string;
  createdBy: string;
  archived: boolean;
  createdAt: string;
}

export interface SwarmSessionView {
  id: string;
  mode: SwarmMode;
  phase: SwarmPhase;
  title: string;
  objective: string;
  repoRootPath: string;
  targetBranch: string;
  integrationBranch: string | null;
  integrationWorktreePath: string | null;
  integrationBaseCommit: string | null;
  channels: SwarmChannel[];
  authorCliHistory: string[];
  landingGate: SwarmLandingGate;
  budget: { maxTurnsWarning: number; totalTurns: number; startedAt: string; warnedAt: string | null };
  nextSeq: number;
  lastSeq: number;
  coordinatorSessionId?: string | null;
  coordinatorSeenSeq?: number;
  plan?: SwarmPlan | null;
  memberCeiling?: { policy: AgentSessionPolicy; network: boolean };
  createdAt: string;
  updatedAt: string;
}

export interface SwarmMemberView {
  id: string;
  name: string;
  roleKind: 'member' | 'blind-reviewer';
  state: SwarmMemberState;
  cliId: string;
  model: string | null;
  effort: string | null;
  readOnly: boolean;
  /** Older main processes omit it. `full-auto`: runs on its own inside its worktree. */
  policy?: AgentSessionPolicy;
  workspaceMode: 'worktree' | 'inherit';
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  channels: string[];
  brief: string;
  pendingConflicts: string[];
  pendingWakes: number;
  lastOutcomeUnknown: boolean;
  lastError: string | null;
  lastTurnText: string | null;
  turnCount: number;
  timelineHandle: string;
  createdAt: string;
  updatedAt: string;
  killedAt: string | null;
}

export interface SwarmPost {
  seq: number;
  swarmId: string;
  channel: string;
  from: string;
  text: string;
  mentions: string[];
  channelMentions: string[];
  refs: number[];
  isDone: boolean;
  replyToSeq?: number;
  blindScopeMemberId?: string;
  createdAt: string;
}

export interface SwarmSummaryView {
  id: string;
  mode: SwarmMode;
  phase: SwarmPhase;
  title: string;
  objective: string;
  repoRootPath: string;
  coordinatorSessionId: string | null;
  gateStatus: SwarmLandingGate['status'];
  memberCount: number;
  activeCount: number;
  lastSeq: number;
  createdAt: string;
  updatedAt: string;
}

export interface SwarmSnapshotView {
  session: SwarmSessionView;
  members: SwarmMemberView[];
  posts: SwarmPost[];
  since: number;
  verifications: OrchestrationVerificationRecord[];
  readOnly: boolean;
}

export type SwarmResult<T = Record<string, never>> = Promise<({ ok: true } & T) | { ok: false; error: string }>;

export interface SwarmApi {
  list: () => SwarmResult<{ swarms: SwarmSummaryView[] }>;
  snapshot: (opts: { swarmId: string; since?: number }) => SwarmResult<{ snapshot: SwarmSnapshotView }>;
  start: (opts: { sessionId: string; mode: SwarmMode; objective: string }) => SwarmResult<{ swarmId: string }>;
  unbind: (opts: { sessionId: string }) => SwarmResult;
  approvePlan: (opts: { swarmId: string; proposedAt: string }) => SwarmResult;
  post: (opts: { swarmId: string; text: string; channel?: string; replyTo?: number }) => SwarmResult<{ seq: number; woke: string[] }>;
  memberAction: (opts: { swarmId: string; name: string; action: 'sync' | 'land' | 'kill'; force?: boolean }) => SwarmResult<{ result: Record<string, unknown> }>;
  verify: (opts: { swarmId: string; scope: 'member' | 'integration'; name?: string }) => SwarmResult<{ verificationId: string }>;
  confirmPublish: (opts: { swarmId: string; headCommit: string }) => SwarmResult<{ landingGate: SwarmLandingGate }>;
  memberTimeline: (opts: { swarmId: string; memberId: string }) => SwarmResult<{ timeline: WorkerTimelineSnapshot | null }>;
  onChanged: (cb: (event: { swarmId: string; reason: string }) => void) => () => void;
  onMemberTimelinePatch: (cb: (patch: WorkerTimelinePatch) => void) => () => void;
}

// Workstreams (W2a) — mirrors electron/workstream/workstream-types.ts and workstream-view.ts.
export type WorkstreamTaskStatus = 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
export type WorkstreamAgentRole = 'orchestrator' | 'task-agent' | 'swarm-member' | 'blind-reviewer' | 'listener';
export type WorkstreamTaskFieldValue = string | number | boolean | null;

export interface WorkstreamRepoBinding {
  repoId: string;
  label: string;
  rootPath: string;
  defaultBranch: string;
  hostId: string;
  addedAt: string;
}

export interface WorkstreamAutonomyConfig {
  isolateWritableTasks: boolean;
  defaultBlindReview: boolean;
  memberCeiling: { policy: AgentSessionPolicy; network: boolean };
  autoTeamForComplexTasks: boolean;
  autoCleanupAfterPublish: boolean;
  enabledReadConnectors: string[];
  idleDormancyMs: number;
  swarmMaxTurnsWarning: number;
}

export interface Workstream {
  id: string;
  title: string;
  goal: string;
  status: 'active' | 'paused' | 'archived';
  isDefault: boolean;
  repos: WorkstreamRepoBinding[];
  primaryRepoId: string | null;
  orchestratorAgentId: string;
  orchestratorCwd: string;
  swarmSessionIds: string[];
  autonomy: WorkstreamAutonomyConfig;
  nextTaskNumber: number;
  nextBoardSeq: number;
  createdAt: string;
  updatedAt: string;
  archivedAt: string | null;
  hostId: string;
}

export type WorkstreamTaskLink =
  | { kind: 'session'; sessionId: string; label?: string }
  | { kind: 'pr'; prUrl: string; title?: string; state?: 'open' | 'merged' | 'closed' }
  | { kind: 'document'; path: string; label?: string }
  | { kind: 'url'; url: string; label?: string }
  | { kind: 'experiment'; path: string; label?: string }
  | { kind: 'swarm'; swarmSessionId: string; label?: string };

export interface WorkstreamTask {
  id: string;
  workstreamId: string;
  title: string;
  notes: string;
  status: WorkstreamTaskStatus;
  stage?: string;
  fields?: Record<string, WorkstreamTaskFieldValue>;
  executionMode: 'standalone' | 'swarm';
  repoId: string | null;
  assigneeAgentId: string | null;
  swarmSessionId?: string | null;
  deliveryTarget: 'local-main' | 'pr-only' | 'none';
  landingGate?: SwarmLandingGate | null;
  links: WorkstreamTaskLink[];
  createdBySessionId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  deletedAt?: string | null;
}

export interface UnreadableWorkstreamTask {
  taskId: string;
  path: string;
  reason: string;
}

/** Host view of an agent: the one-time `ackToken` never reaches the renderer. */
export interface WorkstreamAgentView {
  id: string;
  workstreamId: string;
  role: WorkstreamAgentRole;
  title: string;
  renamedByUser?: boolean;
  handle: string;
  status: 'idle' | 'pending' | 'running';
  waitingOn: 'permission' | 'ask-user' | null;
  archived?: 'computer-kept' | 'computer-deleted';
  cliId: string;
  model: string | null;
  readOnly: boolean;
  repoId: string | null;
  workspaceMode: 'worktree' | 'inherit' | 'none';
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  taskId: string | null;
  swarmSessionId: string | null;
  swarmMemberId: string | null;
  lastOutcomeUnknown: boolean;
  hasOutcomeInspection: boolean;
  lastError: string | null;
  lastTurnText: string | null;
  turnCount: number;
  pendingMessageCount: number;
  pendingConflicts?: Array<{ path: string; kind?: string } | string>;
  pendingPermissions: Array<{ id: string; summary: string; reason: string; at: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface AskUserOption {
  label: string;
  description: string;
}

export interface AskUserQuestionItem {
  header: string;
  question: string;
  context: string;
  multiSelect: boolean;
  options: AskUserOption[];
}

export type AskUserAnswers = Record<number, { selectedLabels: string[]; customText?: string }>;

export interface AskUserQueueItem {
  id: string;
  workstreamId: string;
  askedByAgentId: string;
  taskId: string | null;
  status: 'pending' | 'answered' | 'superseded' | 'dismissed';
  supersededById?: string | null;
  questions: AskUserQuestionItem[];
  answers?: AskUserAnswers;
  createdAt: string;
  answeredAt: string | null;
}

export interface SharedSpaceDocument {
  id: string;
  workstreamId: string;
  path: string;
  mime: string;
  sizeBytes: number;
  version: number;
  sha256: string;
  createdByAgentId: string;
  updatedByAgentId: string;
  createdAt: string;
  updatedAt: string;
}

export interface SharedDocComment {
  id: string;
  docPath: string;
  anchorText?: string;
  author: string;
  body: string;
  status: 'open' | 'resolved';
  createdAt: string;
  resolvedAt: string | null;
}

export interface WorkstreamBoardEvent {
  seq: number;
  workstreamId: string;
  kind: string;
  taskId: string | null;
  swarmSessionId: string | null;
  swarmSeq?: number;
  channel: string;
  from: string;
  to?: string[];
  summary: string;
  refs: Array<{ type: 'task' | 'doc' | 'seq' | 'pr'; value: string }>;
  createdAt: string;
}

export interface WorkstreamPermissionRequestView {
  id: string;
  workstreamId: string;
  agentId: string;
  handle: string;
  toolName: string;
  summary: string;
  reason: string;
  at: string;
}

export interface WorkstreamSummaryCounts {
  inProgress: number;
  inReview: number;
  pendingAsks: number;
  waitingOnYou: number;
  readOnly: boolean;
}

export interface WorkstreamSnapshot {
  workstreams: Workstream[];
  activeWorkstreamId: string | null;
  defaultWorkstreamId: string | null;
  summaries: Record<string, WorkstreamSummaryCounts>;
  tasks: WorkstreamTask[];
  unreadableTasks: UnreadableWorkstreamTask[];
  agents: WorkstreamAgentView[];
  askUserQueue: AskUserQueueItem[];
  docs: SharedSpaceDocument[];
  docComments: SharedDocComment[];
  automations: Array<Record<string, unknown>>;
  swarms: Record<string, SwarmSummaryView>;
  verifications?: OrchestrationVerificationRecord[];
  permissionRequests: WorkstreamPermissionRequestView[];
  orchestratorSessionId: string | null;
  readOnly: boolean;
  persistenceHealth: OrchestrationPersistenceHealth | null;
}

export interface WorkstreamEvent {
  workstreamId: string;
  reason: string;
  seq?: number;
  entityId?: string;
}

export type WorkstreamResult<T = Record<string, never>> = Promise<({ ok: true } & T) | { ok: false; error: string; disabled?: boolean }>;

export interface WorkstreamApi {
  snapshot: (opts?: { workstreamId?: string }) => WorkstreamResult<{ snapshot: WorkstreamSnapshot }>;
  setActive: (opts: { workstreamId: string }) => WorkstreamResult;
  boardSince: (opts: { workstreamId: string; since: number; limit: number; channel?: string }) => WorkstreamResult<{ headSeq: number; events: WorkstreamBoardEvent[] }>;
  agentTimeline: (opts: { workstreamId: string; agentId: string }) => WorkstreamResult<{ timeline: WorkerTimelineSnapshot | null }>;
  createWorkstream: (opts: { title: string; goal: string; repoPaths: string[]; cliId?: string }) => WorkstreamResult<{ workstream: Workstream }>;
  bindRepo: (opts: { workstreamId: string; repoPath: string; label?: string }) => WorkstreamResult<{ repo: WorkstreamRepoBinding }>;
  unbindRepo: (opts: { workstreamId: string; repoId: string }) => WorkstreamResult<{ removed: boolean }>;
  importLegacy: (opts: { directories: string[] }) => WorkstreamResult<{ workstreamId: string; imported: string[]; skipped: string[] }>;
  ensureOrchestrator: (opts: { workstreamId: string }) => WorkstreamResult<{ sessionId: string }>;
  sendToAgent: (opts: { workstreamId: string; agentId: string; text: string; taskId?: string; attachments?: AgentTurnAttachment[]; steer?: boolean }) => WorkstreamResult<{ accepted: boolean }>;
  interruptAgent: (opts: { workstreamId: string; agentId: string }) => WorkstreamResult<{ interrupted: boolean }>;
  renameAgent: (opts: { workstreamId: string; agentId: string; title: string }) => WorkstreamResult<{ agent: WorkstreamAgentView }>;
  answerAskUser: (opts: { workstreamId: string; askId: string; answers: Record<string, { selectedLabels: string[]; customText?: string }> | null }) => WorkstreamResult<{ item: AskUserQueueItem }>;
  respondAgentPermission: (opts: { workstreamId: string; agentId: string; requestId: string; allow: boolean; reason?: string }) => WorkstreamResult<{ resolved: boolean }>;
  acknowledgeUnknownOutcome: (opts: { workstreamId: string; agentId: string }) => WorkstreamResult<{ agent: WorkstreamAgentView }>;
  updateTaskStatus: (opts: { workstreamId: string; taskId: string; status: WorkstreamTaskStatus }) => WorkstreamResult<{ task: WorkstreamTask }>;
  deleteTask: (opts: { workstreamId: string; taskId: string }) => WorkstreamResult<{ deleted: boolean }>;
  archiveAgent: (opts: { workstreamId: string; agentId: string; keepWorkspace: boolean; force?: boolean }) => WorkstreamResult<{ agent: WorkstreamAgentView }>;
  readDoc: (opts: { workstreamId: string; path: string }) => WorkstreamResult<{
    doc: SharedSpaceDocument;
    text?: string;
    dataUrl?: string;
    localPath?: string | null;
    versions?: Array<{ version: number; text: string }>;
  }>;
  writeDoc: (opts: { workstreamId: string; path: string; text: string; expectedVersion?: number }) => WorkstreamResult<{ doc: SharedSpaceDocument }>;
  addDocComment: (opts: { workstreamId: string; path: string; body: string; anchorText?: string; dispatch?: boolean }) => WorkstreamResult<{ comment: SharedDocComment }>;
  dispatchDocComment?: (opts: { workstreamId: string; path: string; commentId?: string }) => WorkstreamResult<{ dispatched: number }>;
  resolveDocComment: (opts: { workstreamId: string; commentId: string }) => WorkstreamResult<{ comment: SharedDocComment }>;
  startSwarm: (opts: { workstreamId: string; taskId?: string; mode: SwarmMode; repoId?: string; objective: string }) => WorkstreamResult<{ swarmId: string; taskId: string }>;
  postBoardMessage: (opts: { workstreamId: string; swarmId?: string; channel?: string; text: string }) => WorkstreamResult<{ seq: number | null }>;
  confirmLandingPublish: (opts: { workstreamId: string; targetType: 'task' | 'swarm'; targetId: string; headCommit: string }) => WorkstreamResult<{ gate: SwarmLandingGate }>;
  triggerVerification: (opts: { workstreamId: string; targetType: 'task' | 'swarm' | 'agent'; targetId: string }) => WorkstreamResult<{ verificationId: string | null }>;
  upsertAutomation: (opts: { workstreamId: string; automation: Record<string, unknown> }) => WorkstreamResult<{ automation: Record<string, unknown> }>;
  runAutomationNow: (opts: { workstreamId: string; automationId: string }) => WorkstreamResult<{ runStatus: string }>;
  onEvent: (cb: (event: WorkstreamEvent) => void) => () => void;
  onAgentTimelinePatch: (cb: (patch: WorkerTimelinePatch) => void) => () => void;
}

declare global {
  interface Window {
    vibeMeet: VibeMeetApi;
  }
}
