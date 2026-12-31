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
export type SettingsSection =
  | 'appearance' | 'terminal' | 'voice-input'
  | 'cli-agents' | 'agent-defaults' | 'collaboration' | 'memory' | 'environment' | 'hooks'
  | 'forge' | 'updates' | 'about';

export type AppUpdateChannel = 'stable' | 'beta';

export interface AppUpdateSettings {
  channel: AppUpdateChannel;
  autoCheck: boolean;
  autoDownload: boolean;
}

export interface AppUpdateSettingsPatch {
  channel?: AppUpdateChannel;
  autoCheck?: boolean;
  autoDownload?: boolean;
}

export type AppUpdateStatus =
  | 'idle'
  | 'unsupported'
  | 'checking'
  | 'available'
  | 'not-available'
  | 'downloading'
  | 'verifying'
  | 'downloaded'
  | 'waiting-for-idle'
  | 'installing'
  | 'error';

export type AppUpdateErrorPhase = 'check' | 'download' | 'verify' | 'backup' | 'install';

export interface AppUpdateReleaseInfo {
  version: string;
  channel: AppUpdateChannel;
  isPrerelease: boolean;
  releaseName: string | null;
  releaseDate: string | null;
  releaseNotes: string | null;
  sha512: string | null;
  sizeBytes: number | null;
  sourceUrl: string | null;
  verified: boolean;
  signatureStatus: 'verified' | 'unsigned-local' | 'unverified';
}

export interface AppUpdateProgress {
  percent: number;
  bytesPerSecond: number;
  transferred: number;
  total: number;
}

export interface AppUpdateBusyWorkItem {
  kind: 'agent-session' | 'workstream-agent' | 'swarm-member' | 'terminal' | 'workstream-task' | 'background-job';
  id: string;
  label: string;
  detail?: string;
}

export interface AppUpdateBusyWorkSummary {
  unavailable?: boolean;
  busy: boolean;
  agents: number;
  terminals: number;
  tasks: number;
  backgroundJobs: number;
  items: AppUpdateBusyWorkItem[];
}

export interface AppUpdateBackupInfo {
  id: string;
  createdAt: number;
  complete: boolean;
}

export interface AppUpdateErrorInfo {
  phase: AppUpdateErrorPhase;
  message: string;
  retryable: boolean;
  at: number;
}

export interface AppUpdateRecoveryNotice {
  kind: 'install-failed-reverted' | 'upgraded';
  fromVersion: string;
  toVersion: string;
  channel: AppUpdateChannel;
  backupId: string | null;
  backupCreatedAt: number | null;
  at: number;
  message: string;
  detail: string;
}

export interface AppUpdateSnapshot {
  supported: boolean;
  unsupportedReason: string | null;
  currentVersion: string;
  currentChannel: AppUpdateChannel;
  settings: AppUpdateSettings;
  status: AppUpdateStatus;
  availableUpdate: AppUpdateReleaseInfo | null;
  progress: AppUpdateProgress | null;
  busyWork: AppUpdateBusyWorkSummary;
  deferredInstall: boolean;
  lastCheckedAt: number | null;
  lastError: AppUpdateErrorInfo | null;
  preUpdateBackup: AppUpdateBackupInfo | null;
  recoveryNotice: AppUpdateRecoveryNotice | null;
  feedSourceLabel: string;
}

export type AppUpdateInstallResult =
  | { ok: true; installing: true; backup: AppUpdateBackupInfo }
  | { ok: false; blockedByBusy: true; busyWork: AppUpdateBusyWorkSummary; error: string }
  | { ok: false; canceled: true; error: string }
  | { ok: false; error: string };

export interface AppUpdateApi {
  getState: () => Promise<{ ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }>;
  check: () => Promise<{ ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }>;
  download: () => Promise<{ ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }>;
  cancelDownload: () => Promise<{ ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }>;
  install: (opts?: { force?: boolean }) => Promise<AppUpdateInstallResult>;
  scheduleInstallWhenIdle: () => Promise<{ ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }>;
  cancelDeferredInstall: () => Promise<{ ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }>;
  dismissRecovery: () => Promise<{ ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }>;
  setSettings: (patch: AppUpdateSettingsPatch) => Promise<{ ok: true; snapshot: AppUpdateSnapshot } | { ok: false; error: string }>;
  onChanged: (cb: (snapshot: AppUpdateSnapshot) => void) => () => void;
}

/** Mirrors electron/onboarding.ts. */
export type OnboardingStatus = 'pending' | 'skipped' | 'completed';
export type OnboardingOutcome = 'skipped' | 'chat' | 'workstream' | 'terminal';
export type OnboardingReport = OnboardingOutcome | 'dismissed';
export interface OnboardingSnapshot {
  autoShow: boolean;
  status: OnboardingStatus | null;
}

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

// Mirrors LocalToolSummary in electron/ipc/local-tools.ts.
export type LocalToolSource = 'auto' | 'chosen';
export type LocalToolProblem = 'not-found' | 'chosen-missing' | 'node-missing' | 'launcher-unsupported';

export interface LocalToolUse {
  ok: boolean;
  reason: string | null;
}

export interface LocalToolSummary {
  id: string;
  kind: 'cli' | 'runtime';
  label: string;
  command: string;
  path: string | null;
  source: LocalToolSource;
  chosenPath: string | null;
  foundBy: 'path' | 'known-location' | 'chosen' | null;
  launch: { file: string; args: string[] } | null;
  problem: LocalToolProblem | null;
  problemText: string | null;
  checkedAt: number;
  uses: { terminal: LocalToolUse; desktop: LocalToolUse; orchestration: LocalToolUse } | null;
  /** What AhaStudio supports for this CLI at all, regardless of the local install; null for runtimes. */
  supports?: { desktop: boolean; orchestration: boolean } | null;
}

export type LocalToolsResult = { ok: true; tools: LocalToolSummary[] } | { ok: false; error: string };
export type LocalToolsFail = { ok: false; error: string };

// Mirrors electron/local-tools/cli-adapters.ts and cli-checks.ts.
export type CliAuthState = 'signed-in' | 'other-auth' | 'signed-out' | 'expired' | 'unknown' | 'unsupported';
export type CliAuthMethod = 'subscription' | 'api-key' | 'token' | 'cloud' | 'providers' | 'other';
export type CliCheckIssue = 'timeout' | 'network' | 'version-unsupported' | 'quota' | 'output-too-large' | 'not-started' | 'failed';
export type CliCheckPhase = 'idle' | 'checking' | 'done';
export type CliTerminalAction = 'open' | 'login' | 'logout' | 'switch-account' | 'usage';

export interface CliAuthFinding {
  state: CliAuthState;
  method: CliAuthMethod | null;
  detail: string;
  account: string | null;
  plan: string | null;
  providers: { name: string; via: 'login' | 'api-key' | 'env' | 'other' }[] | null;
  issue: CliCheckIssue | null;
}

export interface CliVersionCheck {
  phase: CliCheckPhase;
  version: string | null;
  issue: CliCheckIssue | null;
  detail: string | null;
  checkedAt: number | null;
  durationMs: number | null;
  command: string;
}

export interface CliAuthCheck {
  phase: CliCheckPhase;
  supported: boolean;
  auto: boolean;
  note: string | null;
  unsupportedReason: string | null;
  finding: CliAuthFinding | null;
  checkedAt: number | null;
  durationMs: number | null;
  command: string | null;
}

export interface LocalToolChecks {
  id: string;
  version: CliVersionCheck;
  auth: CliAuthCheck | null;
}

export type CliUpdateStatus = 'idle' | 'checking' | 'latest' | 'outdated' | 'unknown';

export interface CliUpdateCheck {
  id: string;
  phase: CliCheckPhase;
  status: CliUpdateStatus;
  latestVersion: string | null;
  checkedAt: number | null;
  source: string | null;
  error: string | null;
}

export interface CliGuideCommand {
  command: string;
  kind: 'package' | 'script' | 'self';
  label: string;
}

// Mirrors LocalCliMeta in electron/ipc/local-tools.ts.
export interface LocalCliMeta {
  id: string;
  docsUrl: string;
  installUrl: string;
  updateUrl: string | null;
  install: CliGuideCommand[];
  update: CliGuideCommand[];
  guideNote: string | null;
  terminalActions: CliTerminalAction[];
  loginHint: string | null;
  accountModel: 'single' | 'providers';
  appUsage: boolean;
}

export interface LocalToolsMeta {
  platform: 'win32' | 'darwin' | 'linux';
  clis: LocalCliMeta[];
  runtimes: { git: { url: string; label: string }; node: { url: string; label: string } };
}

// Mirrors electron/local-tools/environment.ts.
export type EnvironmentItemId = 'git' | 'node' | 'shell' | 'mcp';
export interface EnvironmentItem {
  id: EnvironmentItemId;
  label: string;
  state: 'ok' | 'missing' | 'problem';
  version: string | null;
  versionPhase: CliCheckPhase | null;
  path: string | null;
  source: 'auto' | 'chosen' | null;
  problem: string | null;
  affects: string | null;
  fix: string | null;
  guideUrl: string | null;
  choosable: boolean;
}

export interface CodexAccountSummary {
  account: { type: 'chatgpt' | 'apiKey' | 'amazonBedrock' | 'gcp' | 'none' | 'other'; email: string | null; planType: string | null; workspaceName: string | null } | null;
  accountError: string | null;
  limits: CodexRateLimits | null;
  limitsError: string | null;
  checkedAt: number;
}

export interface DirListEntry {
  name: string;
  path: string;
}

export type ListDirResult =
  | { ok: true; path: string; parent: string | null; entries: DirListEntry[] }
  | { ok: false; error: string };

export interface BrowserLinkSource {
  targetKey?: string;
  workstreamId?: string;
  taskId?: string;
}
export interface BrowserBinding extends BrowserLinkSource {
  agentId?: string;
  swarmId?: string;
  memberId?: string;
  worktree?: boolean;
}
export interface BrowserLayout {
  tabs: { id: string; scope: string; cwd: string; origin: string; archived?: boolean; source?: string; binding?: BrowserBinding }[];
  engine: 'google' | 'bing' | 'off';
  width: number;
  expanded: boolean;
}
export interface BrowserPageState {
  verification?: { sessionId:string;expires:number;last:string;count:number;device:string;opened:boolean };
  developer: boolean; documentId: number;
  id: string; instance: number; url: string; title: string; loading: boolean; back: boolean; forward: boolean;
  zoom: number; error?: string; matches?: string;
}
export interface BrowserElement {
  key: number; source: string; capturedAt: number; dataUrl: string;
  tag: string; name: string; role: string; text: string; selector: string;
  rect: { x: number; y: number; width: number; height: number };
  viewport: { width: number; height: number };
  styles: Record<string, string>;
  react?: { components: string; source: string };
}
export type BrowserGrabEvent = { instance: number; documentId: number } & (
  | {kind:'picked'; request:string; item:BrowserElement; additive?:boolean; copyAs?:'text'|'image'}
  | {kind:'tool'; request:string; tool:'g'|'a'|'d'|'exit'|'drag'|'review'|'notes'|'copy'|'image'}
  | {kind:'stop'|'warning'|'busy'; request:string; message?:string}
  | {kind:'reset'}
  | {kind:'errors'; recording:boolean; errors:string[]}
);
export type BrowserEvent = { page: BrowserPageState } | { action: string; id: string; url?: string } | {id:string; grab:BrowserGrabEvent};
export interface BrowserShot {
  source: string; capturedAt: number; width: number; height: number; dpr: number; zoom: number; dataUrl: string;
}
export interface WebImageDraft {
  summary?: string;
  id: string;
  sessionId: string;
  source: string;
  capturedAt: number;
  dataUrl: string;
}
export interface BrowserApi {
  onLink: (cb: (url: string, cwd?: string, source?: BrowserLinkSource) => void) => () => void;
  command: (request: {
    action: string; id: string; cwd?: string; url?: string; engine?: BrowserLayout['engine'];
    instance?: number; png?: string; value?: number;
    request?: string; documentId?: number; keys?: number[]; note?: boolean; notes?:number; selectionText?:string;
    sessionId?: string;
    device?: { width: number; height: number };
    bounds?: { x: number; y: number; width: number; height: number };
  }) => Promise<{ ok: boolean; error?: string; shot?: BrowserShot; rects?: ([number,number,number,number]|null)[]; cancelled?: boolean }>;
  onEvent: (callback: (event: BrowserEvent) => void) => () => void;
}

export type AgentSessionPolicy = 'read-only' | 'workspace-write' | 'full-auto';

// Mirrors electron/orchestration/agent-permissions.ts.
export type AgentPermissionChoice = 'own' | 'ask' | 'accept-edits' | 'auto' | 'full-access';
export type PermissionAgentId = 'codex' | 'claude' | 'opencode' | 'qoder' | 'kimi' | 'qwen' | 'pi' | 'antigravity' | 'grok' | 'gemini';

export interface AgentPermissionState {
  permissionMode: AgentPermissionChoice;
  readOnly: boolean;
}

export interface EffectivePermissionState {
  requested: AgentPermissionState;
  effective: AgentPermissionState;
  reported: string | null;
  pendingNextTurn: boolean;
  fallbackReason: string | null;
  activeMode: AgentPermissionChoice | null;
}

export interface AgentPermissionsSettings {
  defaultChoice: AgentPermissionChoice;
  withoutAutoChoice: Exclude<AgentPermissionChoice, 'auto'>;
  overrides: Partial<Record<PermissionAgentId, AgentPermissionChoice>>;
  customArgs: Partial<Record<PermissionAgentId, string>>;
}

export interface AgentPermissionsApi {
  get: () => Promise<{ ok: true; settings: AgentPermissionsSettings } | { ok: false; error: string }>;
  set: (settings: AgentPermissionsSettings) => Promise<{ ok: true; settings: AgentPermissionsSettings } | { ok: false; error: string }>;
  onChanged: (cb: (settings: AgentPermissionsSettings) => void) => () => void;
}

export type CliEnvMap = Record<string, string>;
export type CliEnvSettings = Record<string, CliEnvMap>;

export interface CliEnvApi {
  get: () => Promise<{ ok: true; settings: CliEnvSettings } | { ok: false; error: string }>;
  set: (settings: CliEnvSettings) => Promise<{ ok: true; settings: CliEnvSettings } | { ok: false; error: string }>;
  onChanged: (cb: (settings: CliEnvSettings) => void) => () => void;
}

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
  /** Older main processes omit the 5-choice fields. */
  permissionModes?: AgentPermissionChoice[];
  asksNoApprovals?: boolean;
  supportsReadOnly?: boolean;
  readOnlyNeedsRelaunch?: boolean;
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
  /** The 5-choice permission; older main processes omit it. */
  permission?: AgentPermissionState;
  effectivePermission?: EffectivePermissionState | null;
  /** The latest Codex auto-review denial the person may approve once. */
  autoReviewDenial?: { id: string; summary: string; rationale: string | null; threadId: string; approvable: boolean } | null;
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
  /** Current context-window occupancy (runtime only); null or absent when unknown. */
  contextUsage?: SessionContextUsage | null;
  /** Project memory the latest memory-loading turn carried (runtime only, never sent to the model). */
  brainContext?: SessionBrainContext | null;
  /** Its history cannot be saved right now; writes are retried and new messages are refused (runtime only). */
  storageError?: { code: string; message: string; at: number } | null;
  createdAt: number;
}
export interface SessionBrainItem { id: string; title: string; note?: string; lines?: string[] }
export interface SessionBrainContext {
  at: number;
  included: SessionBrainItem[];
}

// Mirrors SessionContextUsage in electron/orchestration/agent-session-driver.ts.
export interface SessionContextUsage {
  usedTokens: number;
  contextWindow: number;
  /** Clamped/computed ratio usedTokens / contextWindow (finite, >= 0). */
  ratio: number;
  updatedAt: string;
  source: 'provider' | 'model-table';
}

/** `compact`: the provider's own `/compact`; `rollover`: a fresh thread seeded with the host briefing. */
export type OrchestratorRolloverMode = 'compact' | 'rollover';

// Mirrors QueuedMessage in electron/orchestration/agent-session-manager.ts.
export interface AgentQueuedMessage {
  recoveryOnly?: boolean;
  markupRefs?: readonly { id: string }[];
  webImages?: WebImageDraft[];
  id: string;
  text: string;
  attachments: AgentTurnAttachment[];
  model?: string | null;
  effort?: string | null;
  policy?: AgentSessionPolicy;
  permission?: AgentPermissionState;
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

export interface AgentSessionChange {
  revision: number;
  upsert: AgentSessionInfo[];
  removed: string[];
  detailOnly?: boolean;
}

export interface AgentSessionsApi {
  runtime?: (opts: { id?: string; probe?: boolean }) => AgentSessionResult<{ report: import('../electron/orchestration/codex-runtime-types').CodexRuntimeReport }>;
  revealRuntimeConfig?: () => AgentSessionResult;
  reloadTools?: (opts: { id: string }) => AgentSessionResult;
  list: () => AgentSessionResult<{ sessions: AgentSessionInfo[]; revision?: number }>;
  create: (opts: {
    cwd?: string; provider?: AgentDriverId; policy: AgentSessionPolicy; permission?: AgentPermissionState;
    model?: string | null; effort?: string | null; network?: boolean;
  }) => AgentSessionResult<{ session: AgentSessionInfo }>;
  /** Applies a permission pick live, before the next turn, or by relaunching onto the same conversation. */
  setPermission?: (opts: { id: string; permission: AgentPermissionState }) =>
    AgentSessionResult<{ permission: AgentPermissionState; effective: EffectivePermissionState | null; pending: boolean }>;
  /** Approves one retry of an action Codex's auto review denied. */
  approveAutoReviewDenial?: (opts: { id: string; denialId: string }) => AgentSessionResult;
  /** Native drivers and whether their CLI is installed. */
  drivers?: () => AgentSessionResult<{ drivers: AgentDriverSummary[] }>;
  /** Which CLIs each role of the model settings may use. */
  harnesses?: () => AgentSessionResult<{ harnesses: AgentHarness[] }>;
  /** A CLI's models without opening a conversation. */
  providerModels?: (opts: { provider: AgentDriverId }) => AgentSessionResult<ProviderModels>;
  /** Suspends the session and continues it in a new terminal pane with the CLI's resume flags. */
  handoff?: (opts: { id: string }) => AgentSessionResult<{ ptyId: string; cliId: AgentDriverId; cwd: string }>;
  /** Takes a handed-off session back once its terminal has exited. */
  reclaim?: (opts: { id: string }) => AgentSessionResult;
  send: (opts: {
    id: string; text: string; policy?: AgentSessionPolicy; permission?: AgentPermissionState; model?: string | null; effort?: string | null; network?: boolean;
    freshContext?: boolean; attachments?: AgentTurnAttachment[];
  }) => AgentSessionResult;
  /** Sends now if nothing is running, otherwise queues the message; `queued` says which happened. */
  enqueue?: (opts: {
    webImages?: WebImageDraft[];
    hostComposed?: true;
    id: string; text: string; policy?: AgentSessionPolicy; permission?: AgentPermissionState; model?: string | null; effort?: string | null; network?: boolean;
    freshContext?: boolean; attachments?: AgentTurnAttachment[];
  }) => AgentSessionResult<{ queued: boolean }>;
  unqueue?: (opts: { id: string; messageId: string; discard?: boolean; webBudget?: number }) => AgentSessionResult<{ message: AgentQueuedMessage }>;
  resumeQueue?: (opts: { id: string }) => AgentSessionResult;
  /** Codex's catalog, or with `id` the models that session's driver offered. */
  models: (opts?: { id?: string }) => AgentSessionResult<{ models: CodexModelOption[] }>;
  rateLimits?: () => AgentSessionResult<{ limits: CodexRateLimits }>;
  skills: (opts: { id: string; reload?: boolean }) => AgentSessionResult<{ skills: CodexSkillOption[] }>;
  setSkillEnabled: (opts: { id: string; path: string; enabled: boolean }) => AgentSessionResult;
  plugins: (opts: { id: string; reload?: boolean }) => AgentSessionResult<{ plugins: CodexPluginOption[] }>;
  setPluginEnabled?: (opts: { id: string; pluginId: string; enabled: boolean }) => AgentSessionResult;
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
  /**
   * An older page of any durable timeline by its `workerHandle` (≤ 50 turns / 1 MiB): turns before
   * `beforeTurn`, or with `beforeItem` that turn's items before that ordinal.
   */
  timelinePage?: (opts: { id: string; beforeTurn?: string | null; beforeItem?: number | null }) =>
    AgentSessionResult<{ page: { turns: WorkerTimelineTurn[]; more: boolean; bytes: number } }>;
  /** A slice (≤ 256K characters) of a field's full text kept in durable history; `itemId` is '' for the prompt. */
  liveOutput?: (opts: { token: string; action: 'read' | 'open' | 'close' }) => AgentSessionResult<{ output: string | null }>;
  timelineText?: (opts: { id: string; turnKey: string; itemId: string; field: string; offset?: number; limit?: number }) =>
    AgentSessionResult<{ text: { text: string; offset: number; total: number; done: boolean } }>;
  setOrchestration: (opts: { id: string; enabled: boolean }) => AgentSessionResult;
  /** `synced` is false when Codex was not running; it is renamed there once the session resumes. */
  rename: (opts: { id: string; title: string }) => AgentSessionResult<{ synced: boolean }>;
  /** Reads, sets, pauses, resumes, or clears the thread's `/goal`. */
  goal?: (opts: { id: string; action: AgentGoalAction }) => AgentSessionResult<{ goal: AgentSessionGoal | null; message: string }>;
  /** Uploads the current thread and Codex logs to OpenAI (`/feedback`). */
  uploadFeedback?: (opts: { id: string; reason?: string }) => AgentSessionResult<{ feedbackId: string }>;
  /** Past provider conversations in a folder, newest first, without Worker threads. */
  history?: (opts: { cwd: string; provider?: AgentDriverId; search?: string; archived?: boolean; cursor?: string | null }) =>
    AgentSessionResult<{ threads: CodexThreadSummary[]; nextCursor: string | null }>;
  /** Opens a past conversation as a suspended session; one already open is returned as it is. */
  openHistory?: (opts: { threadId: string; policy: AgentSessionPolicy; provider?: AgentDriverId; cwd?: string; title?: string }) =>
    AgentSessionResult<{ session: AgentSessionInfo }>;
  archiveHistory?: (opts: { threadId: string; archived: boolean }) => AgentSessionResult;
  onChanged: (cb: (change: AgentSessionChange | AgentSessionInfo[]) => void) => () => void;
  /** Live timeline patches for direct sessions (swarm/workstream members use their own channels). */
  watchTimeline?: (id: string) => () => void;
  activity?: (opts: { id: string }) => AgentSessionResult<{ timeline: WorkerTimelineSnapshot | null }>;
  onActivity?: (cb: (timeline: WorkerTimelineSnapshot) => void) => () => void;
  onTimelinePatch?: (cb: (patch: WorkerTimelinePatch) => void) => () => void;
}

export interface WindowControlsApi {
  platform: string;
  minimize: () => Promise<{ ok: boolean }>;
  toggleMaximize: () => Promise<{ ok: boolean }>;
  close: () => Promise<{ ok: boolean }>;
  isMaximized: () => Promise<boolean>;
  /** Persists the canvas colors used as the native window background before the renderer paints. */
  setCanvasColors?: (colors: { light: string; dark: string }) => Promise<{ ok: boolean; error?: string }>;
  onMaximizedChange: (cb: (maximized: boolean) => void) => () => void;
}

export type BrainTarget = { kind: 'session'; id: string } | { kind: 'agent'; id: string; workstreamId: string }
  | { kind: 'member'; id: string; swarmId: string };
/** A memory read or quick add may also name a Swarm, resolved to the repository it runs in. */
export type MemoryRepoTarget = BrainTarget | { kind: 'swarm'; id: string };
export type MemoryScope = 'project' | 'user';
export type MemoryKind = 'rule' | 'preference' | 'decision' | 'lesson' | 'fact';
/** One MEMORY.md line as the panel shows it. `protected`: undated or the person's rule/preference/decision. */
export interface MemoryFactView {
  line: number;
  date: string | null;
  text: string;
  source: string | null;
  kind: MemoryKind | null;
  protected: boolean;
  ref: { path: string; symbol: string | null } | null;
}
export interface MemoryFileView {
  key: string;
  path: string;
  lines: number;
  cap: number;
  omitted: number;
  facts: MemoryFactView[];
  topics: { topic: string; lines: number }[];
}
export interface MemoryTidyUpSummary {
  at: number;
  tookMs: number;
  chats: number;
  rowId: string | null;
  learned: string[];
  replaced: string[];
  filed: { topic: string; count: number }[];
  moved: number;
  merged: number;
  skipped?: string[];
  mode?: 'draft' | 'ops';
}
export interface MemoryTidyUpView {
  setting: { on: boolean; every: 'night' | 'week'; at: string };
  last: (MemoryTidyUpSummary & { undone: boolean }) | null;
  running: boolean;
  turnedOff: string | null;
  error: string | null;
}
export interface MemoryOverview {
  enabled: boolean;
  /** Null when the conversation's folder is not in a Git repository. */
  project: MemoryFileView | null;
  user: MemoryFileView;
  tidyUp: MemoryTidyUpView | null;
  /** Status lines a tidy-up moved out that read as the person's decisions, offered back. */
  salvage?: MemorySalvageView | null;
}
export interface MemorySalvageView {
  id: string;
  at: number;
  expiresAt: number;
  lines: { n: number; line: string; note: string | null }[];
}
export interface MemorySalvageAnswer { kept: number; already: number; declined: number; unrestorable: number }
export type MemoryAuthor =
  | { kind: 'chat'; sessionId: string; source: string | null }
  | { kind: 'kept'; sessionId: string }
  | { kind: 'person' }
  | { kind: 'agent'; sessionId: string }
  | { kind: 'undo'; of: string }
  | { kind: 'tidy-up' };
export interface MemoryLineChange { line: string; after: string | null }
export interface MemoryHistoryRow {
  id: string;
  at: number;
  by: MemoryAuthor;
  change: { added: MemoryLineChange[]; removed: MemoryLineChange[] };
  undoable: boolean;
  /** The conversation it came from, by title. */
  chat: string | null;
}
type MemoryResult<T = object> = Promise<({ ok: true } & T) | { ok: false; error: string }>;
export interface MemoryApi {
  overview: (opts: { target: MemoryRepoTarget | null }) => MemoryResult<{ overview: MemoryOverview }>;
  history: (opts: { target: BrainTarget | null; scope: MemoryScope }) => MemoryResult<{ rows: MemoryHistoryRow[] }>;
  quickAdd: (opts: { target: MemoryRepoTarget | null; scope: MemoryScope; fact: string; dated?: boolean }) => MemoryResult<{ stated: boolean }>;
  edit: (opts: { target: BrainTarget | null; scope: MemoryScope; fact: Pick<MemoryFactView, 'line' | 'date' | 'text'>; text: string }) => MemoryResult;
  forget: (opts: { target: BrainTarget | null; scope: MemoryScope; fact: Pick<MemoryFactView, 'line' | 'date' | 'text'> }) => MemoryResult;
  undo: (opts: { target: BrainTarget | null; scope: MemoryScope; rowId: string }) => MemoryResult<{ undone: boolean }>;
  open: (opts: { target: BrainTarget | null; scope: MemoryScope; topic?: string }) => MemoryResult<{ path: string }>;
  tidyNow: (opts: { target: BrainTarget }) => MemoryResult<{ started?: true; refused?: 'running' | 'busy' | 'closing' }>;
  command: (opts: { target: BrainTarget; text: string }) => MemoryResult<{ text: string; openPanel?: boolean }>;
  salvageAnswer: (opts: { target: BrainTarget; id: string; text: string }) => MemoryResult<{ answered: MemorySalvageAnswer }>;
  onChanged: (cb: (change: { key?: string }) => void) => () => void;
  onTidied: (cb: (note: { key: string; at: number; rowId: string | null }) => void) => () => void;
}

/** Product and runtime versions shown at the bottom of Settings and copied for bug reports. */
export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  /** `<platform> <release> <arch>`. */
  os: string;
}

/** A render error caught by an error boundary; redacted and rate-limited by the main process. */
export interface RendererErrorReport {
  boundaryId: string;
  name?: string;
  message: string;
  stack?: string;
  componentStack?: string;
  url?: string;
}

/** Set once the Profile's storage worker failed; writes fail until the app restarts. */
export interface PersistenceFatalState {
  at: number;
  code: string;
  message: string;
}

export interface DiagnosticsApi {
  reportRendererError: (report: RendererErrorReport) => Promise<{ ok: boolean; logged?: boolean; error?: string }>;
  /** Asks for a folder, writes a redacted bundle and reveals it. */
  exportBundle: () => Promise<{ ok: true; dir: string } | { ok: false; error: string; cancelled?: boolean }>;
  openLogsDir: () => Promise<{ ok: true; dir: string } | { ok: false; error: string }>;
  persistenceState: () => Promise<PersistenceFatalState | null>;
  onPersistenceFatal: (cb: (state: PersistenceFatalState) => void) => () => void;
}

export interface WidgetTheme { dark: boolean; vars: Record<string, string> }
export interface WidgetRecord {
  id: string; sessionId: string | null; name: string; network: boolean; latest: number; createdAt: number; updatedAt: number;
  errors: { source: string; text: string; at: number }[];
  /** Absent: it belongs to its conversation. */
  scope?: 'session' | 'workstream'; workstreamId?: string | null; pinned?: boolean; workspaceRead?: boolean;
  /** An agent changed it since the person allowed the network; off until they allow it again. */
  networkPaused?: boolean;
}
export type WidgetPlace = 'inline' | 'dialog' | 'panel' | 'canvas';
/** What `aha.workspace` shows a widget; the renderer only passes it on. */
export interface WidgetWorkspaceValue { seq: number; snapshot: Record<string, unknown> }
export interface WidgetWindow {
  frame: string; version: number; place: WidgetPlace; visible: boolean; width: number; height: number; since: number; value: unknown;
}
export type WidgetStateSnapshot = { revision: number; value: Record<string, unknown> };
export type WidgetEvent =
  | { kind: 'enabled'; enabled: boolean; canvas: boolean }
  | { kind: 'record'; record: WidgetRecord }
  | { kind: 'removed'; id: string; sessionId: string | null }
  | { kind: 'workspace'; frame: string; value: WidgetWorkspaceValue }
  | ({ kind: 'state'; id: string } & WidgetStateSnapshot)
  | { kind: 'windows'; id: string; windows: WidgetWindow[] }
  | { kind: 'run'; frame: string; call: string; code: string };
export type WidgetResult<T = void> = Promise<{ ok: true; value: T } | { ok: false; error: string; detail?: string }>;
export interface WidgetVersion {
  version: number; latest: number; revision: number; restoredFrom: number | null;
  readOnly: boolean; snapshotAt: number | null; html: string;
}
export interface WidgetsApi {
  enabled: () => WidgetResult<{ enabled: boolean; canvas: boolean }>;
  pin: (opts: { id: string; pinned: boolean }) => WidgetResult;
  inspect: (opts: { id: string; version: number }) => WidgetResult<WidgetVersion>;
  restore: (opts: { id: string; frame: string; from: number; latest: number; revision: number; mode: 'snapshot' | 'keep' | 'empty' }) => WidgetResult<WidgetRecord>;
  validate: (opts: { frame: string; id: string; version: number; revision: number }) => WidgetResult<boolean>;
  capture: (opts: { frame: string; id: string; version: number; x: number; y: number; width: number; height: number }) => WidgetResult<BrowserShot>;
  share: (opts: { id: string; version: number; png: string }) => WidgetResult<string>;
  exportHtml: (opts: { id: string; version: number }) => WidgetResult<boolean>;
  list: (opts: { sessionId: string } | { workstreamId: string }) => WidgetResult<WidgetRecord[]>;
  get: (opts: { id: string }) => WidgetResult<WidgetRecord | null>;
  source: (opts: { id: string; version?: number }) => WidgetResult<string>;
  create: (opts: { name: string; html: string } & ({ sessionId: string } | { workstreamId: string; workspaceRead?: boolean })) => WidgetResult<WidgetRecord>;
  remove: (opts: { id: string }) => WidgetResult;
  setNetwork: (opts: { id: string; on: boolean }) => WidgetResult;
  /** Hands a conversation's widget to the Workstream that conversation belongs to. */
  promote: (opts: { id: string }) => WidgetResult<WidgetRecord>;
  setPinned: (opts: { id: string; on: boolean }) => WidgetResult;
  setWorkspaceRead: (opts: { id: string; on: boolean }) => WidgetResult;
  workspace: (opts: { frame: string; watch: boolean }) => WidgetResult<WidgetWorkspaceValue>;
  workspaceDoc: (opts: { frame: string; path: string }) => WidgetResult<{ path: string; revision: number; content: string }>;
  open: (opts: { id: string; version?: number; place: WidgetPlace; theme: WidgetTheme }) =>
    WidgetResult<{ frame: string; url: string; version: number; network: boolean; readOnly: boolean; snapshotAt: number | null; state: WidgetStateSnapshot; windows: WidgetWindow[] }>;
  update: (opts: { frame: string; visible?: boolean; width?: number; height?: number; ready?: true; value?: string }) => WidgetResult<boolean>;
  close: (opts: { frame: string }) => WidgetResult;
  change: (opts: { frame: string; revision: number; ops: unknown[] }) => WidgetResult<{ revision: number }>;
  error: (opts: { frame: string; source: string; text: string }) => WidgetResult;
  answer: (opts: { frame: string; call: string; ok: boolean; json?: string; error?: string }) => WidgetResult<boolean>;
  onEvent: (cb: (event: WidgetEvent) => void) => () => void;
}

export interface VibeMeetApi {
  /** HTML widgets agents show in conversations. */
  widgets?: WidgetsApi;
  /** Auto memory: MEMORY.md / USER_MEMORY.md, History and Tidy-up. */
  memory?: MemoryApi;
  pickCwd: () => Promise<string | null>;
  pickFolder?: (defaultPath?: string) => Promise<string | null>;
  listDir: (path: string | null, showHidden?: boolean) => Promise<ListDirResult>;
  confirmCwd: (path: string) => Promise<string | null>;
  /** Validates (absolute, existing directory) and grant-confirms a folder dropped from the OS. */
  addDroppedFolder?: (path: string) => Promise<
    { ok: true; path: string } | { ok: false; reason: 'invalid' | 'not-directory' | 'missing' | 'cancelled' }
  >;
  /** Absolute path of a dropped File (Electron webUtils); null outside Electron. */
  getPathForFile?: (file: File) => string | null;
  windowControls?: WindowControlsApi;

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

  /** Where each local CLI / runtime is and what it can be used for; the person may choose a program. */
  localTools?: {
    list: () => Promise<LocalToolsResult>;
    refresh: (ids?: string[]) => Promise<LocalToolsResult>;
    choose: (id: string) => Promise<({ ok: true; canceled: boolean; tools: LocalToolSummary[] }) | { ok: false; error: string }>;
    reset: (id: string) => Promise<LocalToolsResult>;
    onChanged: (cb: (tools: LocalToolSummary[]) => void) => () => void;
    meta?: () => Promise<({ ok: true } & LocalToolsMeta) | LocalToolsFail>;
    checks?: (opts?: { ids?: string[]; kinds?: ('version' | 'auth')[]; force?: boolean; manual?: boolean }) => Promise<{ ok: true; checks: LocalToolChecks[]; revision?: number } | LocalToolsFail>;
    environment?: (opts?: { refresh?: boolean }) => Promise<{ ok: true; environment: EnvironmentItem[]; revision?: number } | LocalToolsFail>;
    updates?: () => Promise<{ ok: true; updates: CliUpdateCheck[] } | LocalToolsFail>;
    checkUpdates?: (opts?: { ids?: string[]; force?: boolean }) => Promise<{ ok: true; updates: CliUpdateCheck[] } | LocalToolsFail>;
    openTerminal?: (opts: { id: string; action: CliTerminalAction; confirmed?: boolean }) => Promise<{ ok: true; tracksClose: boolean } | LocalToolsFail>;
    openGuide?: (opts: { id: string; link: 'docs' | 'install' | 'update' }) => Promise<{ ok: true } | LocalToolsFail>;
    copy?: (opts: { id: string; what: 'path' } | { id: string; what: 'install' | 'update'; index: number }) => Promise<{ ok: true } | LocalToolsFail>;
    codexAccount?: () => Promise<{ ok: true; summary: CodexAccountSummary } | LocalToolsFail>;
    onChecksChanged?: (cb: (payload: { checks: LocalToolChecks[]; environment: EnvironmentItem[]; revision?: number }) => void) => () => void;
    onTerminal?: (cb: (event: { id: string; action: CliTerminalAction; state: 'opened' | 'closed' | 'manual' }) => void) => () => void;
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
  appInfo?: () => Promise<AppInfo>;
  /** Runtime logs, renderer error reports and the redacted diagnostics bundle. */
  diagnostics?: DiagnosticsApi;
  appUpdate?: AppUpdateApi;
  readClipboard?: () => Promise<{ text: string; hasImage: boolean }>;
  writeClipboardText?: (text: string) => Promise<void>;
  relaunchApp: () => Promise<void>;
  setThemeSource?: (
    source: 'system' | 'light' | 'dark',
  ) => Promise<{ shouldUseDarkColors: boolean }>;
  onDisplayChanged?: (cb: () => void) => () => void;

  shellPty: {
    /** A companion CLI spawned a worktree terminal through terminal control; open a window for it. */
    onCompanionPaneSpawned?: (cb: (event: { ptyId: string; cwd?: string; branch?: string | null; cliId?: string }) => void) => () => void;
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
    watch?: (ptyId: string) => () => void;
    openLink?: (opts: {
      target: string;
      cwd?: string;
      source?: BrowserLinkSource;
      /** Web pages only: the system browser, without asking. */
      system?: boolean;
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
    onData: (cb: (e: { ptyId: string; data: string | Uint8Array; sequence: number }) => void) => () => void;
    onRestore: (cb: (snapshot: TerminalRestoreEvent) => void) => () => void;
    onExit: (cb: (e: { ptyId: string; exitCode: number | null }) => void) => () => void;
  };

  profileSearch?: {
    query(text: string): Promise<IpcResult<ProfileSearchResult>>;
    cancel(): Promise<IpcResult<boolean>>;
    usage(): Promise<IpcResult<ProfileUsage>>;
    maintain(action: 'rebuild' | 'clear-cache'): Promise<IpcResult<ProfileUsage>>;
  };

  /** Whole-Profile backup / restore and review of unknown external outcomes (P4, person only). */
  profileBackup?: {
    create: () => Promise<IpcResult<ProfileBackupSummary>>;
    list: () => Promise<IpcResult<ProfileBackupSummary[]>>;
    restore: (id: string) => Promise<IpcResult<{ scheduled: boolean }>>;
    reviews: () => Promise<IpcResult<DeliveryReviewSummary[]>>;
    resolveReview: (id: string, note?: string | null) => Promise<IpcResult<{ resolved: true }>>;
  };

  workspaceState?: {
    get: () => Promise<{ ok: true; state: PersistedWorkspaceState | null } | { ok: false; error?: string }>;
    set: (state: PersistedWorkspaceState) => Promise<{ ok: boolean; error?: string }>;
  };

  forge?: ForgeApi;
  git?: GitApi;
  workspaceFs?: WorkspaceFsApi;
  agent?: AgentApi;
  activity?: ActivityApi;
  agentHooks?: AgentHooksApi;
  onboarding?: {
    get: () => Promise<({ ok: true } & OnboardingSnapshot) | { ok: false; error: string }>;
    report: (outcome: OnboardingReport) => Promise<({ ok: true } & OnboardingSnapshot) | { ok: false; error: string }>;
    onChanged: (cb: (snapshot: OnboardingSnapshot) => void) => () => void;
  };
  orchestrationSettings?: {
    get: () => Promise<OrchestrationSettings>;
    set: (
      patch: OrchestrationSettingsPatch,
    ) => Promise<{ ok: true; settings: OrchestrationSettings } | { ok: false; error: string }>;
    /** Titles of the Workstreams with their own setting for a custom kind. */
    taskKindUsage?: (kind: CustomTaskKindId) => Promise<{ ok: true; workstreams: string[] } | { ok: false; error: string }>;
    /** Discovered SKILL.md folders (global user skills, or project + user when `projectRoot` is given). */
    listSkills?: (opts?: { projectRoot?: string | null }) => Promise<{ ok: true; skills: DiscoveredSkillOption[] } | { ok: false; error: string }>;
    /** Opens a native directory picker and verifies the chosen folder contains `SKILL.md`. */
    pickSkillDir?: (opts?: { defaultPath?: string | null }) => Promise<
      | { ok: true; canceled: true }
      | { ok: true; canceled: false; dirPath: string; name: string; description: string }
      | { ok: false; error: string }
    >;
    onChanged: (cb: () => void) => () => void;
  };
  agentSessions?: AgentSessionsApi;
  /** Settings > Agent permissions; absent in older preloads. */
  agentPermissions?: AgentPermissionsApi;
  /** Settings > Per-CLI default environment variables; absent in older preloads. */
  cliEnv?: CliEnvApi;
  swarm?: SwarmApi;
  /** Workstreams platform; absent in older preloads. */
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
  | { ok: false; error: string; code?: string };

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
      identity?: string;
      stagedHash?: string;
      commonDir?: string;
      upstreamGone?: boolean;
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

/** Mirrors `BranchComparison` in electron/git/git-compare.ts. */
export interface GitBranchComparison {
  repoIdentity: string;
  sourceRef: string;
  sourceOid: string;
  targetRef: string;
  targetOid: string;
  mergeBase: string | null;
  uniqueCommits: Array<{ oid: string; subject: string }>;
  uniqueCommitsTruncated: boolean;
  outcomeFiles: Array<{ status: string; path: string; origPath: string | null }>;
  outcomeTruncated: boolean;
  uncommitted: GitStatusFileEntry[] | null;
}
export type GitBranchComparisonResult = ({ ok: true } & GitBranchComparison) | { ok: false; error: string; code?: string };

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
  | { ok: false; error: string; setupFailed?: true };

export type GitSyncAction = 'fetch' | 'pull' | 'push' | 'publishBranch';
export type GitSelection = { cwd: string; identity: string; remote?: string };
export interface GitTargets {
  remotes: string[];
  push?: string;
  fetch?: string;
  target?: string | null;
  tracking?: string;
  upstream?: string | null;
  pushUrl: string;
  fetchUrl: string;
  pushIssue: string;
  fetchIssue: string;
  stamp: string;
}
type GitReply<T> = ({ ok: true } & T) | { ok: false; error: string; code?: string };
export interface GitApi {
  onChanged: (callback: (change: { rootPath?: string; commonDir?: string }) => void) => () => void;
  capabilities: (opts: { cwd: string; identity: string }) => Promise<GitReply<{ version: string; mergeTree: boolean }>>;
  targets: (opts: GitSelection) => Promise<GitReply<GitTargets>>;
  sync: (opts: GitSelection & { action: GitSyncAction; stamp: string; requestId: string }) => Promise<GitMutationResult>;
  deleteBranch: (opts: { cwd: string; identity: string; branch: string; oid: string }) => Promise<GitMutationResult>;
  commitMessage: (opts: { cwd: string; identity: string; stagedHash: string; cli: 'codex' | 'claude'; requestId: string }) => Promise<GitReply<{ message: string }>>;
  cancel: (opts: { requestId: string }) => Promise<GitMutationResult>;
  inspect: (opts: { cwd: string }) => Promise<GitInspectResult>;
  status: (opts: { cwd: string }) => Promise<GitStatusResult>;
  diff: (opts: {
    cwd: string;
    path?: string;
    staged?: boolean;
    contextLines?: number;
  }) => Promise<GitDiffResult>;
  stage: (opts: { cwd: string; identity?: string; paths?: string[]; all?: boolean }) => Promise<GitMutationResult>;
  unstage: (opts: { cwd: string; identity?: string; paths?: string[]; all?: boolean }) => Promise<GitMutationResult>;
  discard: (opts: { cwd: string; identity?: string; paths: string[] }) => Promise<GitDiscardResult>;
  commit: (opts: { cwd: string; identity?: string; stagedHash?: string; message: string; amend?: boolean }) => Promise<GitCommitResult>;
  branches: (opts: { cwd: string }) => Promise<GitBranchesResult>;
  checkout: (opts: {
    cwd: string;
    identity?: string;
    branch: string;
    create?: boolean;
    startPoint?: string;
  }) => Promise<GitMutationResult>;
  listWorktrees: (opts: { cwd: string }) => Promise<GitWorktreeListResult>;
  /** Read-only branch comparison (`target..source` commits, `merge-base..source` outcome files). */
  compare: (opts: { cwd: string; sourceRef: string; targetRef: string; sourceWorktreePath?: string }) => Promise<GitBranchComparisonResult>;
  /** One file's diff between two pinned commits (branch outcome: `merge-base..branch`). */
  rangeDiff: (opts: { cwd: string; base: string; head: string; path: string; contextLines?: number }) => Promise<GitDiffResult>;
  worktreeSetup: (opts: { cwd: string; command?: string; revoke?: 'setup' | 'hooks' }) =>
    Promise<{ ok: true; command: string; setupTrusted?: boolean; hooksTrusted?: boolean } | { ok: false; error: string }>;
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
  /** The last lines a terminal pane printed (plain text). */
  readTail?: (opts: { ptyId: string }) => Promise<{ ok: true; text: string } | { ok: false; error: string }>;
}

/** The activity center's taskbar / dock badge and background notifications. */
export interface ActivityApi {
  setBadge: (opts: { count: number; overlay?: string }) => Promise<{ ok: true } | { ok: false; error: string }>;
  notify: (opts: { title: string; body: string; itemId: string }) => Promise<{ ok: true; shown: boolean } | { ok: false; error: string }>;
  /** Fired when the person clicks an activity notification. */
  onOpenItem: (cb: (payload: { itemId: string }) => void) => () => void;
}

// Mirrors electron/agent-runtime/model-settings.ts.
export type CustomTaskKindId = `custom-${string}`;
export type TaskKind = 'research' | 'review' | 'test' | 'integration' | CustomTaskKindId;
/** A kind of work the person added; all Workstreams share it. */
export interface CustomTaskKind { id: CustomTaskKindId; name: string; description: string }
/** `task:<kind>` narrows the task agents' setting to one kind of work. */
export type AgentModelRole = 'coordinator' | 'task' | `task:${TaskKind}` | 'swarm';
export type TaskModelRole = 'task' | `task:${TaskKind}`;
export type GlobalTaskSkillSettings = Partial<Record<TaskModelRole, string>>;
export type TaskSkillSettings = Partial<Record<TaskModelRole, string | null>>;
export interface EffectiveTaskSkill {
  skill: string | null;
  source: 'workstream' | 'global' | 'none';
}
export type TaskSkillOverrideValue =
  | { mode: 'inherit' }
  | { mode: 'none' }
  | { mode: 'set'; skill: string };

export interface DiscoveredSkillOption {
  name: string;
  description: string;
  dirPath: string;
  skillFilePath: string;
  scope: 'project' | 'user';
  rootLabel: string;
  referenceCount: number;
}

export interface AgentModelFallback { cliId: AgentDriverId; model: string | null; effort: string | null }

export interface AgentModelSetting {
  /** Null leaves the choice to the coordinator. */
  cliId: AgentDriverId | null;
  model: string | null;
  effort: string | null;
  mode: 'fixed' | 'default';
  /** Swarm members only: use the task agents' setting. */
  follow?: 'task';
  /** Task agents and Swarm members: another CLI for new agents while this one is out of quota. */
  fallback?: AgentModelFallback;
}

export type AgentModelSettings = Partial<Record<AgentModelRole, AgentModelSetting>>;

export interface EffectiveAgentModel {
  setting: AgentModelSetting | null;
  source: 'workstream' | 'global' | 'none';
  followsTask: boolean;
}

export interface WorkstreamAgentModelsView {
  override: AgentModelSettings;
  global: AgentModelSettings;
  effective: Record<AgentModelRole, EffectiveAgentModel>;
  skillOverride?: TaskSkillSettings;
  globalSkills?: GlobalTaskSkillSettings;
  effectiveSkills?: Record<TaskModelRole, EffectiveTaskSkill>;
  kinds: CustomTaskKind[];
  orchestrator: { cliId: string; sessionId: string | null };
}

export type WorkstreamObjectiveAction = 'pause' | 'resume' | 'confirm' | 'reject' | 'clear';

export interface WorkstreamObjectiveLimits { maxFollowUps: number; maxHours: number | null; maxAgentTurns: number | null }

/** The goal of one Workstream with its acceptance criteria, limits and where it stands (null objective: none set). */
/** A command the person allowed for every agent of one Workstream. */
export interface TrustedCommand { id: string; summary: string }
export interface NewWorkstreamInput {
  title: string;
  goal: string;
  repoPaths: string[];
  cliId?: string;
  permission?: AgentPermissionState;
  network?: boolean;
  gitDelivery?: { config: Partial<GitDeliveryTargetConfig>; goal: GitDeliveryCeiling };
  template?: { id: string; version: number };
}
export interface WorkstreamObjectiveView {
  resumeByDefault?: boolean;
  /** The proposed goal while the objective is a draft. */
  goal: string;
  objective: {
    criteria: string[];
    limits: WorkstreamObjectiveLimits;
    /** False: after an app restart it waits until the person resumes it. */
    resumeOnRestart: boolean;
    status: 'draft' | 'active' | 'proposed' | 'achieved' | 'paused';
    pauseReason: 'person' | 'interrupted' | 'budget' | 'no-progress' | 'blocked' | 'stuck' | 'restart' | null;
    note: string | null;
    createdAt: number;
    startedAt: number;
    /** When it stopped being active; null while active. */
    stoppedAt: number | null;
    followUps: number;
    noProgress: number;
    evidence: string[] | null;
    updatedAt: number;
  } | null;
  usage: { followUps: number; hours: number; agentTurns: number } | null;
  waiting: 'person' | 'agents' | null;
}

/** One CLI in the model settings; a null problem means the role may use it. */
export interface AgentHarness {
  id: AgentDriverId;
  coordinatorProblem: string | null;
  agentProblem: string | null;
  efforts: boolean;
  /** Whether it can be held to read-only; read-only agents run on no other CLI. */
  readOnly: boolean;
}

export interface ProviderModels {
  models: CodexModelOption[];
  /** Known model ids while the CLI has not reported its own list. */
  suggestions: string[];
  efforts: string[];
}

export interface OrchestrationSettings {
  /** Plain conversations start a Swarm on their own (default off; `true` when on). */
  swarmAutoTeam?: true;
  /** A Workstream's Orchestrator starts nested Swarms on its own (default on; `false` when off). */
  workstreamAutoTeam?: false;
  /** Swarm/Workstream: end members and remove clean worktrees when done (default on; `false` when off). */
  swarmAutoCleanup?: false;
  /** Auto memory: MEMORY.md is loaded into conversations and agents may write it (default on; `false` when off). */
  autoMemoryEnabled?: false;
  /** Agents may show interactive HTML widgets (default on; `false` when off). */
  htmlWidgetsEnabled?: false;
  widgetCanvasEnabled?: false;
  agentBrowserEnabled?: false;
  /** Background memory tidy-up (default on, each night at 03:00). */
  memoryTidyUp?: { on: boolean; every: 'night' | 'week'; at: string; cli?: 'codex' | 'claude' | 'pi' };
  /** Sub-agent turns running at once (default 4; 0 = no cap). */
  maxRunningAgents?: number;
  /** Sub-agent turns running at once on one CLI (default 2; 0 = no cap). */
  maxRunningAgentsPerCli?: number;
  /** Minutes a running sub-agent turn may stay silent before its coordinator is told (default 10; 0 = never). */
  agentStallWarningMinutes?: number;
  /** Global model defaults per role; a Workstream's own setting wins. */
  agentModels?: AgentModelSettings;
  taskKinds?: CustomTaskKind[];
  /** Global SKILL.md bindings per task role (`task` or `task:<kind>`). */
  taskSkills?: GlobalTaskSkillSettings;
}

export interface PermissionPolicySettings {
  whitelistReadOnly: boolean;
  whitelistVerification: boolean;
  unattended: boolean;
  autoDenyAlertThreshold: number;
}

export interface OrchestrationSettingsPatch {
  swarmAutoTeam?: boolean;
  workstreamAutoTeam?: boolean;
  swarmAutoCleanup?: boolean;
  autoMemoryEnabled?: boolean;
  htmlWidgetsEnabled?: boolean;
  widgetCanvasEnabled?: boolean;
  agentBrowserEnabled?: boolean;
  memoryTidyUp?: Partial<{ on: boolean; every: 'night' | 'week'; at: string; cli: 'codex' | 'claude' | 'pi' }>;
  maxRunningAgents?: number;
  maxRunningAgentsPerCli?: number;
  agentStallWarningMinutes?: number;
  /** One entry per role to change; null removes it. */
  agentModels?: Partial<Record<AgentModelRole, AgentModelSetting | null>>;
  /** One entry per custom kind to add or change; null deletes it. */
  taskKinds?: Partial<Record<CustomTaskKindId, { name: string; description: string } | null>>;
  /** One entry per task role to bind a SKILL.md name or local directory; null clears it. */
  taskSkills?: Partial<Record<TaskModelRole, string | null>>;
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

export type WorkerTimelineTurnStatus = 'running' | 'completed' | 'interrupted' | 'failed';
export type WorkerTimelineItemStatus = 'running' | 'completed' | 'failed' | 'declined';
export type WorkerTimelineApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

interface WorkerTimelineItemBase {
  id: string;
  startedAt: number | null;
  completedAt: number | null;
  /** Fields whose full text outgrew the live copy and is kept in durable history → total characters. */
  fullText?: Record<string, number>;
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
      liveOutput?: { token: string; preview: boolean };
      exitCode: number | null;
      durationMs: number | null;
    })
  | (WorkerTimelineItemBase & { kind: 'file_change'; status: WorkerTimelineItemStatus; files: WorkerTimelineFileChange[]; error?: string | null; activityFileCount?: number })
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
      /** Mirrors WorkerTimelineApprovalPresentation; absent for older items. */
      presentation?: {
        isCommand?: boolean; displayName?: string; decisionReason?: string; matchedAskRule?: string;
        paths?: string[]; dangerouslyDisableSandbox?: boolean; personOnly?: boolean;
      };
    })
  | (WorkerTimelineItemBase & { kind: 'message'; status: WorkerTimelineItemStatus; role: 'assistant' | 'user'; text: string })
  | (WorkerTimelineItemBase & { kind: 'notice'; level: 'info' | 'warning' | 'error'; text: string; memory?: { added: string[]; removed: string[]; topics: string[]; restored?: string[]; keptOut?: string[] }; widget?: { id: string; name: string; version: number } })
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
  /** `system`: AhaStudio started the turn (a wake-up), not the person or a dispatch brief. */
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
  /** Durable history holds earlier items of this turn, before this item ordinal. */
  itemsBefore?: number;
  /** Turn fields kept in full only in durable history (`prompt`) → total characters. */
  fullText?: Record<string, number>;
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
  /** Durable history holds turns older than the oldest one here. */
  olderHistory?: boolean;
  turns: WorkerTimelineTurn[];
}

export interface WorkerTimelinePatch {
  /** Retention applies even when the receiver only has a partial snapshot. */
  firstGeneration?: number;
  removedItems?: Array<{ turnKey: string; ids: string[] }>;
  liveBytes?: number;
  workerHandle: string;
  seq: number;
  header: Omit<WorkerTimelineSnapshot, 'turns'>;
  turns: WorkerTimelineTurn[];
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
  browser?: BrowserLayout;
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
    archived?: boolean;
    archivedAt?: string;
  }>;
  activeWindowId: string | null;
}

// ---------------------------------------------------------------------------------------------
// Swarm 2.0 — mirrors electron/swarm/swarm-types.ts and electron/swarm/swarm-view.ts.

/** D7.1 managed Git delivery (mirrors `electron/agent-runtime/git-delivery-{policy,tools}.ts`). */
export type GitDeliveryCeiling = 'keep-changes' | 'local-commit' | 'push-branch' | 'deliver-target';
export interface GitDeliveryTargetConfig {
  ceiling: GitDeliveryCeiling;
  allowedRepos: string[];
  allowedRemotes: string[];
  allowedTargetBranches: string[];
  protectedBranches: string[];
  /** Which pushes ask the person first; `sub-agents` is what older records do. */
  pushApproval: 'sub-agents' | 'always' | 'never';
}
export interface GitPendingAction {
  operationId: string;
  kind: 'commit' | 'push' | 'merge' | 'continue' | 'abort' | 'finalize';
  expectedSourceOid: string | null;
  expectedTargetOid: string | null;
  headOid: string | null;
  mergeHeadOid: string | null;
  startedAt: string;
  paths?: string[];
  sourceAgentId?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
  remote?: string | null;
  destinationRef?: string | null;
  remoteUrl?: string | null;
}
export interface GitIntegrationRecord {
  id: string;
  repoIdentity: string;
  repoRootPath: string;
  integrationBranch: string;
  worktreePath: string | null;
  targetRef: string;
  targetOid: string;
  remoteIdentity: { name: string; url: string | null } | null;
  sources: Array<{ agentId: string; label: string; branch: string; expectedCommitOid: string; status: 'pending' | 'in_integration' | 'merged_target' | 'pushed'; updatedAt: string }>;
  ceilingSnapshot: GitDeliveryCeiling;
  headOid: string | null;
  conflictFiles: string[];
  verifiedIntegrationOid: string | null;
  finalizedOid: string | null;
  paused: boolean;
  takenOverByPerson: boolean;
  pauseReason: string | null;
  pendingAction: GitPendingAction | null;
  createdAt: string;
  updatedAt: string;
  /** The last startup recovery threw; kept until a resume, settle or completed reconcile. */
  recoveryError?: { message: string; operationId: string | null; at: string } | null;
}
/** How the person settles a stuck pending managed Git step. */
export type GitSettleMode = 'reconcile' | 'discard';
export interface GitSettleResult {
  outcome: 'none' | 'discarded' | 'completed' | 'not_started' | 'not_applicable' | 'diverged' | 'unknown' | 'conflicted' | 'taken_over' | string;
  pendingAction?: GitPendingAction | null;
  integration?: GitIntegrationRecord;
  agentId?: string;
  handle?: string;
  memberId?: string;
  name?: string;
}
/** Read-only snapshot of a Workstream's or Swarm's managed Git delivery. */
export interface GitDeliverySnapshot {
  readOnly: boolean;
  /** No persisted config (saved before D7.1): keep-changes. */
  legacy: boolean;
  config: GitDeliveryTargetConfig | null;
  goal: GitDeliveryCeiling | null;
  integration: GitIntegrationRecord | null;
  integrationWritersLive: boolean;
  workstreamId?: string;
  swarmId?: string;
  ownedByWorkstream?: boolean;
  agents?: Array<{ agentId: string; handle: string; pendingAction: GitPendingAction | null; integrationId: string | null }>;
  members?: Array<{ memberId: string; name: string; pendingAction: GitPendingAction | null; integrationId: string | null }>;
  /** Actionable delivery problems a host reports (auth, setup trust, recovery); older hosts omit it. */
  issues?: GitDeliveryIssue[];
  /** Last finished managed commits / pushes, newest first (runtime only; quiet records, never alerts). */
  recentActivity?: GitDeliveryActivity[];
  /** Sub-agent GitCommit / GitPush requests waiting for the person (untrusted hooks, or a push from an unverified CLI). */
  approvals?: GitDeliveryApprovalView[];
  /** The person trusted managed pushes for this session (in memory; ends on restart). */
  sessionTrusted?: boolean;
  sessionTrustedAt?: number | null;
}
export type GitApprovalDecision = 'allow-once' | 'allow-session' | 'deny';
/** One pending ASK approval: the exact operation the person allows or denies. */
export interface GitDeliveryApprovalView {
  id: string;
  tool: 'GitCommit' | 'GitPush';
  actorId: string | null;
  actorLabel: string;
  role: string;
  plane: 'workstream' | 'swarm';
  swarmId: string | null;
  worktreePath: string | null;
  branch: string | null;
  headOid: string | null;
  paths: string[];
  message: string | null;
  sourceOid: string | null;
  remote: string | null;
  remoteUrl: string | null;
  targetRef: string | null;
  payloadHash: string;
  requiredLevel: GitDeliveryCeiling;
  driver: { cliId: string; platform: string; mode?: string | null } | null;
  /** What stopped it; `hooks`: the repository's hooks are not trusted yet. */
  cause: 'push' | 'hooks';
  hooks: string[];
  reason: string;
  requestedAt: string;
}
export interface GitApprovalOutcome {
  approvalId: string;
  decision: GitApprovalDecision;
  result: Record<string, unknown> | null;
}
export interface GitDeliveryIssue {
  kind: 'auth_failed' | 'setup_trust' | 'recovery_failed' | string;
  message: string;
  operationId?: string | null;
  at?: string;
  agentId?: string | null;
  memberId?: string | null;
  integrationId?: string | null;
}
export interface GitDeliveryActivity {
  kind: 'commit' | 'push';
  label: string;
  branch: string | null;
  oid: string;
  destinationRef?: string | null;
  at: string;
  agentId?: string | null;
  memberId?: string | null;
}
export type SwarmMode = 'swarm' | 'teamwork';
export type SwarmPhase = 'scoping' | 'executing' | 'completed';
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
  channels: SwarmChannel[];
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
  roleKind: 'member';
  state: SwarmMemberState;
  cliId: string;
  model: string | null;
  effort: string | null;
  readOnly: boolean;
  /** Older main processes omit it. `full-auto`: runs on its own inside its worktree. */
  policy?: AgentSessionPolicy;
  /** Mirrors WorkerAutonomyTier: what the member may do unasked; older main processes omit it. */
  tier?: 'read-only' | 'ask' | 'accept-edits' | 'autonomous';
  workspaceMode: 'worktree' | 'inherit';
  cwd: string;
  worktreePath: string | null;
  branch: string | null;
  channels: string[];
  brief: string;
  pendingWakes: number;
  /** Permission requests waiting for the person; older main processes omit it. */
  grantRequests?: Array<{ id: string; summary: string; reason: string; at: string; rememberable?: boolean }>;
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
  memberAction: (opts: { swarmId: string; name: string; action: 'kill'; force?: boolean }) => SwarmResult<{ result: Record<string, unknown> }>;
  respondGrant: (opts: { swarmId: string; memberId: string; requestId: string; allow: boolean; reason?: string }) => SwarmResult<{ result: { granted: string } | { declined: string } }>;
  memberTimeline: (opts: { swarmId: string; memberId: string }) => SwarmResult<{ timeline: WorkerTimelineSnapshot | null }>;
  /** D7.1 managed Git delivery (person only). */
  gitDeliverySnapshot: (opts: { swarmId: string }) => SwarmResult<{ git: GitDeliverySnapshot }>;
  updateGitDelivery: (opts: { swarmId: string; config?: Partial<GitDeliveryTargetConfig> | null; goal?: GitDeliveryCeiling | null }) => SwarmResult<{ gitDeliveryConfig: GitDeliveryTargetConfig | null; gitDeliveryGoal: GitDeliveryCeiling | null }>;
  takeoverIntegration: (opts: { swarmId: string }) => SwarmResult<{ integration: GitIntegrationRecord }>;
  resumeIntegration: (opts: { swarmId: string }) => SwarmResult<{ integration: GitIntegrationRecord }>;
  settlePendingGitAction: (opts: { swarmId: string; memberId?: string; mode: GitSettleMode }) => SwarmResult<{ result: GitSettleResult }>;
  respondGitApproval: (opts: { swarmId: string; approvalId: string; decision: GitApprovalDecision }) => SwarmResult<{ outcome: GitApprovalOutcome }>;
  revokeGitSessionTrust: (opts: { swarmId: string }) => SwarmResult<{ revoked: boolean }>;
  onChanged: (cb: (event: { swarmId: string; reason: string }) => void) => () => void;
  onMemberTimelinePatch: (cb: (patch: WorkerTimelinePatch) => void) => () => void;
}

// Workstreams (W2a) — mirrors electron/workstream/workstream-types.ts and workstream-view.ts.
export type WorkstreamTaskStatus = 'todo' | 'in_progress' | 'in_review' | 'done' | 'canceled';
export type WorkstreamAgentRole = 'orchestrator' | 'task-agent' | 'swarm-member' | 'listener';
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
  effort?: string | null;
  /** What it may do unasked, under the Orchestrator conversation's ceiling; absent for the Orchestrator itself. */
  tier?: SwarmMemberView['tier'];
  /** What the live process reports; tells what the CLI's own defaults are. */
  effectiveModel?: string;
  effectiveEffort?: string;
  /** The person paused it: messages queue until they resume it. */
  pausedByPerson?: boolean;
  /** Stopped together with the objective, and goes on together with it. */
  pausedWithObjective?: boolean;
  /** The person picked its model, so the Orchestrator cannot change it. */
  modelPinned?: boolean;
  integrationId?: string | null;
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
  /** `rememberable`: the person may allow this exact command for the whole Workstream. */
  pendingPermissions: Array<{ id: string; summary: string; reason: string; at: string; rememberable?: boolean }>;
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
  /** Optional Markdown shown collapsed under the question; absent on older cards. */
  detailedContext?: string;
  multiSelect: boolean;
  options: AskUserOption[];
}

export type AskUserAnswers = Record<number, { selectedLabels: string[]; customText?: string }>;

export interface AskUserQueueItem {
  id: string;
  workstreamId: string;
  askedByAgentId: string;
  taskId: string | null;
  status: 'pending' | 'answered' | 'superseded' | 'dismissed' | 'withdrawn';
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
  post?: { text: string };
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
  /** Absent on older hosts. */
  attention?: WorkstreamAttention[];
  readOnly: boolean;
}

/** One decision of a whole Workstream that waits for the person. */
export interface WorkstreamAttention {
  kind: 'objective-draft' | 'objective-review' | 'objective-paused' | 'plan' | 'deliver';
  id: string;
  text: string;
  note: string | null;
  at: string;
  swarmId?: string;
}

/** What would go from the integration into the target branch right now. */
export interface WorkstreamDeliveryReview {
  integrationId: string;
  branch: string;
  targetBranch: string;
  headOid: string;
  targetOid: string;
  sources: string[];
  commits: string[];
  commitCount: number;
  files: { status: string; path: string }[];
  fileCount: number;
  blocked: string | null;
  needsUpdate: boolean;
}

/** The integration went into the target through a pull request on the host. */
export interface WorkstreamMergedPullRequest { url: string; number: number; at: string; targetBranch: string }

export interface WorkstreamDelivery {
  id: string;
  targetBranch: string;
  beforeOid: string;
  afterOid: string;
  commits: number;
  at: string;
  undoneAt: string | null;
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
  swarms: Record<string, SwarmSummaryView>;
  permissionRequests: WorkstreamPermissionRequestView[];
  orchestratorSessionId: string | null;
  /** Installed headless sub-agent CLIs (targets of 「切换 CLI 接力」); absent on older hosts. */
  availableClis?: string[];
  readOnly: boolean;
  persistenceHealth: OrchestrationPersistenceHealth | null;
}

export interface WorkstreamHandoffInput {
  workstreamId: string;
  agentId: string;
  targetCli: string;
  model?: string;
  effort?: string;
  reason?: string;
  autoStart?: boolean;
}

export interface WorkstreamAgentModelInput {
  workstreamId: string;
  agentId: string;
  model: string | null;
  effort: string | null;
}

export interface WorkstreamHandoffResult {
  agent: WorkstreamAgentView;
  fromCli: string;
  toCli: string;
  started: boolean;
}

export interface WorkstreamEvent {
  workstreamId: string;
  /** The last reason of the throttle window (kept for older listeners). */
  reason: string;
  /** Every reason of the throttle window (`workstream:*` ones change the list itself). */
  reasons?: string[];
  seq?: number;
  entityId?: string;
  /** The Workstream's record and counters as of the push (absent once it is gone). */
  workstream?: Workstream;
  summary?: WorkstreamSummaryCounts;
}

/** `workstream:delete`: a refusal keeps its code and data (`dirty_worktrees` lists the paths). */
export type WorkstreamDeleteResult =
  | { ok: true; deleted: true; activeWorkstreamId: string | null; keptWorktrees: string[] }
  | { ok: false; error: string; code?: string; data?: { reason?: string; count?: number; paths?: string[] } & Record<string, unknown> };

export type WorkstreamResult<T = Record<string, never>> = Promise<({ ok: true } & T) | { ok: false; error: string }>;

/** `unknown`: the skill folders of this CLI are not known, or could not be read. */
export type CliSkillStatus = 'installed' | 'missing' | 'unknown';

export interface WorkstreamApi {
  snapshot: (opts?: { workstreamId?: string }) => WorkstreamResult<{ snapshot: WorkstreamSnapshot }>;
  setActive: (opts: { workstreamId: string }) => WorkstreamResult;
  boardSince: (opts: { workstreamId: string; since?: number; before?: number; limit: number; channel?: string }) => WorkstreamResult<{ headSeq: number; events: WorkstreamBoardEvent[]; more: boolean; cursor: number | null }>;
  askPage: (opts: { workstreamId: string; limit: number; status?: AskUserQueueItem['status']; after?: { createdAt: number; id: string } | null }) => WorkstreamResult<{ items: AskUserQueueItem[]; more: boolean; cursor: { createdAt: number; id: string } | null }>;
  agentTimeline: (opts: { workstreamId: string; agentId: string }) => WorkstreamResult<{ timeline: WorkerTimelineSnapshot | null }>;
  createWorkstream: (opts: NewWorkstreamInput) => WorkstreamResult<{ workstream: Workstream }>;
  /** Whether a skill is in the person's own skill folders of each CLI. */
  skillStatus?: (opts: { skill: string; cliIds: string[] }) => WorkstreamResult<{ status: Record<string, CliSkillStatus> }>;
  renameWorkstream?: (opts: { workstreamId: string; title: string }) => WorkstreamResult<{ workstream: Workstream }>;
  archiveWorkstream?: (opts: { workstreamId: string }) => WorkstreamResult<{ workstream: Workstream; activeWorkstreamId: string | null }>;
  restoreWorkstream?: (opts: { workstreamId: string }) => WorkstreamResult<{ workstream: Workstream; activeWorkstreamId: string | null }>;
  deleteWorkstream?: (opts: { workstreamId: string; force?: boolean }) => Promise<WorkstreamDeleteResult>;
  bindRepo: (opts: { workstreamId: string; repoPath: string; label?: string }) => WorkstreamResult<{ repo: WorkstreamRepoBinding }>;
  unbindRepo: (opts: { workstreamId: string; repoId: string }) => WorkstreamResult<{ removed: boolean }>;
  ensureOrchestrator: (opts: { workstreamId: string }) => WorkstreamResult<{ sessionId: string }>;
  sendToAgent: (opts: { workstreamId: string; agentId: string; text: string; taskId?: string; attachments?: AgentTurnAttachment[]; steer?: boolean }) => WorkstreamResult<{ accepted: boolean }>;
  interruptAgent: (opts: { workstreamId: string; agentId: string }) => WorkstreamResult<{ interrupted: boolean }>;
  pauseAgent: (opts: { workstreamId: string; agentId: string }) => WorkstreamResult<{ paused: boolean; interrupted: boolean; lastOutcomeUnknown?: boolean; agent: WorkstreamAgentView }>;
  resumeAgent: (opts: { workstreamId: string; agentId: string }) => WorkstreamResult<{ resumed: boolean; agent: WorkstreamAgentView }>;
  /** Same CLI only: the conversation stays (another CLI goes through `handoffAgent`). */
  changeAgentModel: (opts: WorkstreamAgentModelInput) => WorkstreamResult<{ changed: boolean; agent: WorkstreamAgentView }>;
  renameAgent: (opts: { workstreamId: string; agentId: string; title: string }) => WorkstreamResult<{ agent: WorkstreamAgentView }>;
  handoffAgent: (opts: WorkstreamHandoffInput) => WorkstreamResult<WorkstreamHandoffResult>;
  answerAskUser: (opts: { workstreamId: string; askId: string; answers: Record<string, { selectedLabels: string[]; customText?: string }> | null }) => WorkstreamResult<{ item: AskUserQueueItem }>;
  respondAgentPermission: (opts: { workstreamId: string; agentId: string; requestId: string; allow: boolean; reason?: string; remember?: boolean }) => WorkstreamResult<{ resolved: boolean }>;
  deliveryReview?: (opts: { workstreamId: string }) => WorkstreamResult<{ review: WorkstreamDeliveryReview | null; deliveries: WorkstreamDelivery[]; mergedPullRequest?: WorkstreamMergedPullRequest }>;
  deliver?: (opts: { workstreamId: string; headOid: string; targetOid: string }) => WorkstreamResult<{ delivery: WorkstreamDelivery }>;
  undoDelivery?: (opts: { workstreamId: string; deliveryId: string }) => WorkstreamResult<{ delivery: WorkstreamDelivery }>;
  requestTargetUpdate?: (opts: { workstreamId: string }) => WorkstreamResult<object>;
  setNetwork?: (opts: { workstreamId: string; network: boolean }) => WorkstreamResult<object>;
  trustedCommands?: (opts: { workstreamId: string }) => WorkstreamResult<{ commands: TrustedCommand[] }>;
  forgetTrustedCommand?: (opts: { workstreamId: string; id: string }) => WorkstreamResult<{ commands: TrustedCommand[] }>;
  acknowledgeUnknownOutcome: (opts: { workstreamId: string; agentId: string }) => WorkstreamResult<{ agent: WorkstreamAgentView }>;
  /** Compacts the Orchestrator's context or rolls it over onto a fresh thread (W3a). */
  rolloverOrchestrator?: (opts: { workstreamId: string; mode: OrchestratorRolloverMode }) => WorkstreamResult<{ mode: OrchestratorRolloverMode; accepted: true }>;
  /** The model settings of one Workstream (null setting: inherit the global default). */
  agentModels?: (opts: { workstreamId: string }) => WorkstreamResult<{ agentModels: WorkstreamAgentModelsView }>;
  setAgentModel?: (opts: { workstreamId: string; role: AgentModelRole; setting: AgentModelSetting | null }) => WorkstreamResult<{ agentModels: WorkstreamAgentModelsView }>;
  setTaskSkill?: (opts: { workstreamId: string; role: TaskModelRole; value: TaskSkillOverrideValue }) => WorkstreamResult<{ agentModels: WorkstreamAgentModelsView }>;
  listSkills?: (opts: { workstreamId: string }) => WorkstreamResult<{ skills: DiscoveredSkillOption[]; projectRoot: string | null }>;
  objective?: (opts: { workstreamId: string }) => WorkstreamResult<{ objective: WorkstreamObjectiveView }>;
  setObjective?: (opts: { workstreamId: string; goal: string; criteria: string[]; limits: WorkstreamObjectiveLimits; resumeOnRestart: boolean }) => WorkstreamResult<{ objective: WorkstreamObjectiveView }>;
  objectiveAction?: (opts: { workstreamId: string; action: WorkstreamObjectiveAction; note?: string; stopAgents?: boolean }) => WorkstreamResult<{ objective: WorkstreamObjectiveView }>;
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
  dispatchDocComment?: (opts: { workstreamId: string; path: string; commentId?: string; commentIds?: string[] }) => WorkstreamResult<{ dispatched: number; commentIds: string[] }>;
  resolveDocComment: (opts: { workstreamId: string; commentId: string }) => WorkstreamResult<{ comment: SharedDocComment }>;
  startSwarm: (opts: { workstreamId: string; taskId?: string; mode: SwarmMode; repoId?: string; objective: string }) => WorkstreamResult<{ swarmId: string; taskId: string }>;
  postBoardMessage: (opts: { workstreamId: string; swarmId?: string; channel?: string; text: string }) => WorkstreamResult<{ seq: number | null }>;
  /** D7.1 managed Git delivery (person only). */
  gitDeliverySnapshot: (opts: { workstreamId: string }) => WorkstreamResult<{ git: GitDeliverySnapshot }>;
  updateGitDelivery: (opts: { workstreamId: string; config?: Partial<GitDeliveryTargetConfig> | null; goal?: GitDeliveryCeiling | null }) => WorkstreamResult<{ gitDeliveryConfig: GitDeliveryTargetConfig | null; gitDeliveryGoal: GitDeliveryCeiling | null }>;
  takeoverIntegration: (opts: { workstreamId: string }) => WorkstreamResult<{ integration: GitIntegrationRecord }>;
  resumeIntegration: (opts: { workstreamId: string }) => WorkstreamResult<{ integration: GitIntegrationRecord }>;
  settlePendingGitAction: (opts: { workstreamId: string; agentId?: string; mode: GitSettleMode }) => WorkstreamResult<{ result: GitSettleResult }>;
  respondGitApproval: (opts: { workstreamId: string; approvalId: string; decision: GitApprovalDecision }) => WorkstreamResult<{ outcome: GitApprovalOutcome }>;
  revokeGitSessionTrust: (opts: { workstreamId: string }) => WorkstreamResult<{ revoked: boolean }>;
  onEvent: (cb: (event: WorkstreamEvent) => void) => () => void;
  onAgentTimelinePatch: (cb: (patch: WorkerTimelinePatch) => void) => () => void;
}

declare global {
  interface Window {
    vibeMeet: VibeMeetApi;
  }
}

export type IpcResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface ProfileUsage {
  app: number; runtime: number; wal: number; search: number; memory: number; shared: number;
  attachments: number; caches: number; backups: number; free: number;
  ready: boolean; rebuilding: boolean; rebuilds: number; warning: string;
}

export interface ProfileSearchResult {
  hits: { label: string; snippet: string }[]; truncated: boolean; dbMs: number; waitMs: number;
}

export interface ProfileBackupSummary {
  id: string;
  createdAt: number;
  complete: boolean;
  assets: number;
  missing: Array<{ kind: string; path: string; reason: string }>;
}

export interface DeliveryReviewSummary {
  id: string;
  kind: string;
  workstreamId: string | null;
  agentId: string | null;
  target: string;
  reason: string | null;
  createdAt: number;
}

/** GitHub, mirrored from `electron/forge/forge-types.ts`. */
export type ForgeCredentialSource = 'app' | 'GH_TOKEN' | 'GITHUB_TOKEN' | 'gh';

export interface ForgeRepoRef {
  host: string;
  /** `owner/name`; may hold more segments on hosts with nested groups. */
  path: string;
}

export type ForgeErrorCode =
  | 'signed_out' | 'unauthorized' | 'credential_unreadable' | 'encryption_unavailable' | 'invalid_token'
  | 'forbidden' | 'sso_required' | 'not_found' | 'rate_limited' | 'offline' | 'timeout' | 'cancelled'
  | 'unsupported_host' | 'bad_response' | 'server_error' | 'git_error' | 'rejected';

export interface ForgeFailure {
  code: ForgeErrorCode;
  message: string;
  /** Epoch ms after which the host accepts requests again. */
  retryAt?: number;
  /** A github.com page where the person can solve the problem (SAML authorization). */
  url?: string;
  source?: ForgeCredentialSource;
}

export interface ForgeAccount {
  host: string;
  login: string;
  source: ForgeCredentialSource;
}

export interface ForgeHostStatus {
  host: string;
  /** Where the credential in use comes from, or null when there is none. */
  source: ForgeCredentialSource | null;
  /** A token is saved in the app, readable or not. */
  saved: boolean;
  account: ForgeAccount | null;
  failure: ForgeFailure | null;
}

export type ForgeChecksState = 'none' | 'pending' | 'passing' | 'failing' | 'unavailable';

export interface ForgeChecksSummary {
  state: ForgeChecksState;
  total: number;
  failed: number;
  pending: number;
}

export interface ForgePullRequestRef {
  repo: ForgeRepoRef;
  number: number;
  headRepo: string;
  headBranch: string;
}

export interface ForgePullRequestSummary extends ForgePullRequestRef {
  title: string;
  url: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  headOid: string;
  baseBranch: string;
  checks: ForgeChecksSummary;
  reviewDecision: 'approved' | 'changes_requested' | 'review_required' | null;
  /** Null when the credential may not read review threads. */
  unresolvedThreads: number | null;
  /** The pull request has more threads than were read, so the count is a lower bound. */
  unresolvedIncomplete: boolean;
  /** Names of the checks that failed; null when the credential may not read checks. */
  failedChecks: string[] | null;
  /** Unresolved threads somebody else started; null when the credential may not read them. */
  openThreads: string[] | null;
}

/** What went wrong with a linked pull request since the person last knew. */
export interface ForgeAlert {
  at: number;
  checks: string[];
  threads: number;
  changesRequested: boolean;
}

/** `session:<id>` or `workstream:<id>`. */
export type ForgeLinkOwner = `session:${string}` | `workstream:${string}`;

export interface ForgeLinkedPullRequest {
  /** `owner/name`. */
  repo: string;
  number: number;
  /** Linked by the person or by creating it here, rather than read from the branch. */
  explicit: boolean;
  /** What GitHub last said; null before the first answer. */
  pullRequest: ForgePullRequestSummary | null;
  /** Why the last read failed. */
  failure: ForgeFailure | null;
  alert: ForgeAlert | null;
}

export type ForgeLinks = Record<ForgeLinkOwner, ForgeLinkedPullRequest>;

/** A conversation or Workstream working in a checkout of a repository. */
export interface ForgePlace {
  owner: ForgeLinkOwner;
  /** Its working folder, or the root of the Workstream's repository. */
  cwd: string;
  /** Null while no branch is checked out. */
  branch: string | null;
}

export type ForgeReviewSection = 'mine' | 'requested' | 'team';

export interface ForgePullRequestQuery {
  sections: ForgeReviewSection[];
  text: string;
  state: 'open' | 'closed';
  /** Continues one section after the rows already shown. */
  cursor?: string;
}

export interface ForgePullRequestItem {
  repo: ForgeRepoRef;
  number: number;
  title: string;
  url: string;
  author: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  createdAt: string;
  updatedAt: string;
  checks: ForgeChecksState;
}

export interface ForgePullRequestList {
  items: ForgePullRequestItem[];
  total: number;
  /** Null once every row was read. */
  cursor: string | null;
}

export interface ForgePullRequestLists {
  sections: Partial<Record<ForgeReviewSection, ForgePullRequestList>>;
  /** GitHub left something out, usually an organization this credential is not authorized for. */
  incomplete: boolean;
}

export interface ForgeReviewer {
  name: string;
  state: 'requested' | 'approved' | 'changes_requested' | 'commented' | 'dismissed';
}

export interface ForgeCheck {
  /** `run:<check run id>`, or `status:<name>` for a service that only reports a state. */
  id: string;
  name: string;
  /** The workflow it belongs to. */
  group: string | null;
  state: 'passed' | 'failed' | 'cancelled' | 'pending' | 'skipped';
  url: string | null;
}

/** How the author of a comment relates to the repository; `outside` is everyone who may not write to it. */
export type ForgeRelation = 'self' | 'owner' | 'member' | 'collaborator' | 'outside';

export interface ForgeComment {
  id: string;
  author: string;
  relation: ForgeRelation;
  /** Untrusted Markdown. */
  body: string;
  at: string;
  url: string;
}

export type ForgeActivity =
  | ({ kind: 'comment' } & ForgeComment)
  | ({ kind: 'review'; state: Exclude<ForgeReviewer['state'], 'requested'> } & ForgeComment)
  | {
    kind: 'thread'; id: string; at: string; path: string; line: number | null; resolved: boolean; outdated: boolean;
    comments: ForgeComment[]; omitted: number;
  }
  | { kind: 'commit'; id: string; oid: string; title: string; author: string; at: string }
  | {
    kind: 'event'; id: string; author: string; at: string;
    event: 'opened' | 'merged' | 'closed' | 'reopened' | 'ready' | 'drafted' | 'force_pushed';
  };

export interface ForgePullRequestDetail {
  summary: ForgePullRequestSummary;
  /** Untrusted Markdown. */
  body: string;
  author: string;
  createdAt: string;
  updatedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  conflicting: boolean;
  labels: { name: string; color: string | null }[];
  reviewers: ForgeReviewer[];
  checkRuns: ForgeCheck[];
  checkRunsOmitted: number;
  /** Oldest first. */
  activity: ForgeActivity[];
  activityIncomplete: boolean;
}

/** What the person picked to have fixed, by the ids of the pull request's checks, threads, comments and reviews. */
export interface ForgeFixRequest {
  repo: string;
  number: number;
  checks: string[];
  comments: string[];
  /** For an Orchestrator, which hands the work out and has no checkout of its own. */
  coordinator?: boolean | undefined;
}

export interface ForgeFixPrompt {
  text: string;
  included: number;
  total: number;
  /** What could not be read, such as an expired log. */
  notes: string[];
}

export interface ForgeIssueRef {
  /** `owner/name`. */
  repo: string;
  number: number;
}

/** `repos`: every issue of the repositories in the query. */
export type ForgeIssueSection = 'assigned' | 'repos' | 'mine';

export interface ForgeIssueQuery {
  sections: ForgeIssueSection[];
  text: string;
  state: 'open' | 'closed';
  repos: string[];
  /** Continues one section after the rows already shown. */
  cursor?: string | undefined;
}

export interface ForgeIssueItem extends ForgeIssueRef {
  title: string;
  url: string;
  author: string;
  state: 'open' | 'completed' | 'not_planned';
  createdAt: string;
  updatedAt: string;
  comments: number;
  labels: { name: string; color: string | null }[];
}

export interface ForgeIssueList {
  items: ForgeIssueItem[];
  total: number;
  /** Null once every row was read. */
  cursor: string | null;
}

export interface ForgeIssueLists {
  sections: Partial<Record<ForgeIssueSection, ForgeIssueList>>;
  /** GitHub left something out, usually an organization this credential is not authorized for. */
  incomplete: boolean;
}

export interface ForgeIssueDetail extends ForgeIssueItem {
  /** Untrusted Markdown. */
  body: string;
  relation: ForgeRelation;
  defaultBranch: string | null;
  assignees: string[];
  /** Pull requests that close it, merged or not. */
  pullRequests: { repo: string; number: number; title: string; state: 'open' | 'closed' | 'merged' }[];
  /** Oldest first; `omitted` earlier ones are left out. */
  discussion: ForgeComment[];
  omitted: number;
}

export interface ForgeIssueRequest extends ForgeIssueRef {
  /** Ids of the comments to include. */
  comments: string[];
  /** For an Orchestrator, which hands the work out and has no checkout of its own. */
  coordinator?: boolean | undefined;
}

export type ForgeImportResult = ForgeIssueRef & (
  | { status: 'created' | 'exists'; taskId: string; note: string | null }
  | { status: 'failed'; message: string }
);

/** Commits of a checkout compared with the pull request on GitHub, read now. */
export type ForgePushState =
  | { kind: 'ready'; head: string; ahead: number; uncommitted: number }
  | { kind: 'up-to-date'; uncommitted: number }
  | { kind: 'behind' | 'diverged' }
  | { kind: 'blocked'; reason: string };

export interface ForgeFileChange {
  path: string;
  previousPath: string | null;
  status: 'added' | 'removed' | 'renamed' | 'modified';
  additions: number;
  deletions: number;
  /** Null when GitHub sends none: a binary or very large file. */
  patch: string | null;
}

export interface ForgeFilePage {
  files: ForgeFileChange[];
  more: boolean;
}

export type ForgeBranchStatus =
  | { kind: 'not-git' | 'no-branch' | 'no-remote' }
  | { kind: 'unsupported-host'; host: string }
  | { kind: 'no-pull-request'; repo: ForgeRepoRef; branch: string }
  | { kind: 'pull-request'; repo: ForgeRepoRef; branch: string; localHead: string | null; pullRequest: ForgePullRequestSummary }
  | { kind: 'failed'; failure: ForgeFailure };

export type ForgeReply<T> = { ok: true; value: T } | { ok: false; failure: ForgeFailure };

export interface ForgeApi {
  hostStatus(opts: { host: string }): Promise<ForgeReply<ForgeHostStatus>>;
  saveToken(opts: { host: string; token: string }): Promise<ForgeReply<ForgeAccount>>;
  deleteToken(opts: { host: string }): Promise<ForgeReply<void>>;
  branchStatus(opts: { cwd: string }): Promise<ForgeReply<ForgeBranchStatus>>;
  pullRequests(query: ForgePullRequestQuery): Promise<ForgeReply<ForgePullRequestLists>>;
  pullRequest(ref: { repo: string; number: number }): Promise<ForgeReply<ForgePullRequestDetail>>;
  pullRequestFiles(ref: { repo: string; number: number; page: number }): Promise<ForgeReply<ForgeFilePage>>;
  /** Tells the host what is on screen, which it reads more often, and returns every linked pull request. */
  links(opts: { viewed: ForgeLinkOwner | null }): Promise<ForgeReply<ForgeLinks>>;
  link(opts: { owner: ForgeLinkOwner; repo: string; number: number }): Promise<ForgeReply<void>>;
  unlink(opts: { owner: ForgeLinkOwner }): Promise<ForgeReply<void>>;
  /** A draft asking an agent to fix the picked checks and comments, read again from GitHub. */
  fixPrompt(request: ForgeFixRequest): Promise<ForgeReply<ForgeFixPrompt>>;
  pushState(opts: { owner: ForgeLinkOwner; repo: string; number: number }): Promise<ForgeReply<ForgePushState>>;
  /** `head`: the commit the person saw as not pushed yet. */
  pushFixes(opts: { owner: ForgeLinkOwner; repo: string; number: number; head: string }): Promise<ForgeReply<void>>;
  /** Finds or creates a checkout of the pull request's branch among the repositories in `folders`. */
  openCheckout(opts: { repo: string; number: number; folders: string[] }): Promise<ForgeReply<{ cwd: string; created: boolean }>>;
  /** Which conversations and Workstreams work in a checkout of one of these repositories. */
  places(opts: { repos: string[] }): Promise<ForgeReply<ForgePlace[]>>;
  /** The GitHub repositories of these folders, as `owner/name`. */
  repositories(opts: { folders: string[] }): Promise<ForgeReply<string[]>>;
  issues(query: ForgeIssueQuery): Promise<ForgeReply<ForgeIssueLists>>;
  issue(ref: ForgeIssueRef): Promise<ForgeReply<ForgeIssueDetail>>;
  /** A draft asking an agent to work on the issue, read again from GitHub. */
  issuePrompt(request: ForgeIssueRequest): Promise<ForgeReply<ForgeFixPrompt>>;
  /** Finds or creates a worktree on a branch for the issue among the repositories in `folders`. */
  openIssueCheckout(opts: ForgeIssueRef & { folders: string[] }): Promise<ForgeReply<{ cwd: string; created: boolean }>>;
  /** The conversation or Orchestrator works on the issue, so its pull request can name it. */
  takeIssue(opts: ForgeIssueRef & { owner: ForgeLinkOwner }): Promise<ForgeReply<void>>;
  issueOwners(ref: ForgeIssueRef): Promise<ForgeReply<ForgeLinkOwner[]>>;
  /** Files issues as tasks; one that already is a task is not filed again. */
  importIssues(opts: { workstreamId: string; issues: ForgeIssueRef[] }): Promise<ForgeReply<ForgeImportResult[]>>;
  onLinksChanged(cb: (links: ForgeLinks) => void): () => void;
  onCredentialsChanged(cb: () => void): () => void;
}
