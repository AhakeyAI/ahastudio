import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  AGENT_DRIVER_CAPABILITIES,
  AGENT_DRIVER_IDS,
  supportedPolicy,
  type AgentDriverId,
} from '../agent-drivers/driver-capabilities.js';
import { launchHeadlessWorkerDriver } from '../agent-drivers/driver-registry.js';
import { runGitCommand } from '../git/git-exec.js';
import type {
  AgentRuntimeRequest,
  AgentRuntimeResponse,
  AgentSessionDriver,
  AgentSessionEvents,
  AgentSessionPolicy,
  AgentTurnResult,
  TurnDelivery,
} from '../orchestration/agent-session-driver.js';
import { launchCodexPilot } from '../orchestration/codex-app-server-pilot.js';
import { approvalToolName, headlessWorkerSupportError } from '../orchestration/headless-workers.js';
import {
  confinedWriteProblem,
  evaluatePermissionRequest,
  isFileWritePermissionTool,
  permissionFactsFromRuntime,
  summarizePermissionArgs,
  type PermissionPolicySettings,
  type PermissionRequestFacts,
} from '../orchestration/permission-policy.js';
import type { WorkerTimelineEvent } from '../orchestration/worker-timeline.js';
import { prepareWorkerWorktreePlacement, removeOwnedWorkerWorktree } from '../orchestration/worker-worktree-placement.js';
import { autonomyProblem, effectiveMemberPolicy, hardBoundaryProblem, memberNetwork } from '../swarm/swarm-autonomy.js';
import type { SwarmMember, SwarmSession } from '../swarm/swarm-types.js';
import { workstreamToolsForRole } from './workstream-permissions.js';
import { ORCHESTRATOR_FORBIDDEN_CLIS, type NewAgentInput, type WorkstreamStore } from './workstream-store.js';
import {
  WorkstreamError,
  type Workstream,
  type WorkstreamAgent,
  type WorkstreamAutonomyConfig,
  type WorkstreamOutcomeSnapshot,
  type WorkstreamTask,
} from './workstream-types.js';

/**
 * D6: a CLI may be the resident Orchestrator only when the capability table says it can orchestrate
 * through MCP and resume its conversation; OpenCode and Pi never qualify.
 */
export function canServeAsOrchestrator(cliId: unknown): boolean {
  if (typeof cliId !== 'string' || !(AGENT_DRIVER_IDS as readonly string[]).includes(cliId)) return false;
  if (ORCHESTRATOR_FORBIDDEN_CLIS.has(cliId)) return false;
  const cap = AGENT_DRIVER_CAPABILITIES[cliId as AgentDriverId];
  return cap.orchestration && cap.resume;
}

type PolicyInputs = Pick<WorkstreamAgent, 'readOnly' | 'policyCap'>;

/** Adapts a Workstream ceiling and an agent cap to the shapes `swarm-autonomy.ts` reads. */
function autonomyShapes(autonomy: WorkstreamAutonomyConfig, agent: PolicyInputs): { session: SwarmSession; member: SwarmMember } {
  return {
    session: { memberCeiling: autonomy.memberCeiling } as unknown as SwarmSession,
    member: { readOnly: agent.readOnly, roleKind: 'member', policyCap: agent.policyCap } as unknown as SwarmMember,
  };
}

/** The tier a sub-agent works at: the Workstream ceiling, only ever lowered by the agent's `policyCap` (I3). */
export function resolveAgentPolicy(autonomy: WorkstreamAutonomyConfig, agent: PolicyInputs): AgentSessionPolicy {
  if (agent.readOnly || autonomy.memberCeiling.policy === 'read-only') return 'read-only';
  const { session, member } = autonomyShapes(autonomy, agent);
  return effectiveMemberPolicy(session, member);
}

export function resolveAgentNetwork(autonomy: WorkstreamAutonomyConfig, agent: PolicyInputs): boolean {
  if (resolveAgentPolicy(autonomy, agent) === 'read-only') return false;
  const { session, member } = autonomyShapes(autonomy, agent);
  return memberNetwork(session, member);
}

/**
 * The tier the CLI process runs at. Read-only uses the driver's enforced tier (degrading only to
 * asking, never to running unasked). Codex keeps its OS sandbox under full-auto; other CLIs stay at
 * workspace-write and the host answers their prompts with the autonomy rule.
 */
export function driverPolicyFor(cliId: string, policy: AgentSessionPolicy): AgentSessionPolicy {
  const driver = (AGENT_DRIVER_IDS as readonly string[]).includes(cliId) ? cliId as AgentDriverId : 'codex';
  if (policy === 'read-only') {
    const enforced = supportedPolicy(driver, 'read-only');
    if (enforced !== 'read-only') throw new WorkstreamError('invalid_argument', `${cliId} 不能强制只读，不能运行只读 Agent。`);
    return enforced;
  }
  return policy === 'full-auto' && cliId === 'codex' ? 'full-auto' : 'workspace-write';
}

/** What the host gives a launcher to start one sub-agent's session. */
export interface WorkstreamDriverLaunchSpec {
  workstreamId: string;
  agentId: string;
  handle: string;
  role: 'task-agent' | 'listener';
  cliId: string;
  cwd: string;
  policy: AgentSessionPolicy;
  network: boolean;
  /** The agent's own Workstream MCP credentials; the token is redacted from everything the driver reports. */
  credentials: { url: string; token: string };
  approvedTools: string[];
  requiredTool: string;
  developerInstructions: string;
  /** Provider conversation to rejoin. CLIs that resume at launch (Claude `--resume`) need it here, not only in `open`. */
  resumeSessionId: string | null;
  events: AgentSessionEvents;
}

export type WorkstreamDriverLauncher = (spec: WorkstreamDriverLaunchSpec) => AgentSessionDriver;

/** Real-CLI launcher (same split as `swarm-drivers.ts`): Codex via app-server, Claude / Antigravity / Grok natively. */
export function createWorkstreamDriverLauncher(opts: { mcpServerPath: string; nodePath: string }): WorkstreamDriverLauncher {
  return (spec) => {
    const env = { AHA_WS_URL: spec.credentials.url, AHA_WS_TOKEN: spec.credentials.token };
    const common = { env, requiredTool: spec.requiredTool, approvedTools: spec.approvedTools, secrets: [spec.credentials.token] };
    if (spec.cliId === 'codex') {
      return launchCodexPilot({ cwd: spec.cwd, mcp: { serverPath: opts.mcpServerPath, ...common }, events: spec.events });
    }
    if (spec.cliId === 'claude' || spec.cliId === 'antigravity' || spec.cliId === 'grok') {
      return launchHeadlessWorkerDriver(spec.cliId, spec.cwd, spec.events, {
        policy: spec.policy,
        developerInstructions: spec.developerInstructions,
        ...(spec.resumeSessionId ? { resumeSessionId: spec.resumeSessionId } : {}),
        mcp: { command: opts.nodePath, args: [opts.mcpServerPath], ...common },
      });
    }
    throw new WorkstreamError('invalid_argument', `${spec.cliId} 不能作为 Workstream 子 Agent 运行。`);
  };
}

export interface WorktreeFactoryInput {
  repoRootPath: string;
  handle: string;
  taskId: string | null;
}

export interface PreparedWorktree {
  cwd: string;
  worktreePath: string;
  branch: string | null;
  baseCommit: string | null;
  ownsBranch: boolean;
}

export type WorktreeFactory = (input: WorktreeFactoryInput) => Promise<PreparedWorktree>;

const defaultWorktreeFactory: WorktreeFactory = async (input) => {
  const placed = await prepareWorkerWorktreePlacement({
    baseCwd: input.repoRootPath, taskId: input.taskId ?? input.handle, name: input.handle, worktree: true,
  });
  if (!placed.worktreePath || !placed.ownsWorktree) {
    throw new WorkstreamError('operation_rejected', `无法为 @${input.handle} 创建独立 worktree。`);
  }
  return { cwd: placed.cwd, worktreePath: placed.worktreePath, branch: placed.branch, baseCommit: placed.baseCommit, ownsBranch: placed.ownsBranch };
};

export interface PendingPermissionRequest {
  id: string;
  workstreamId: string;
  agentId: string;
  handle: string;
  toolName: string;
  /** Tool plus normalized arguments; a one-time grant matches an identical retry. */
  key: string | null;
  summary: string;
  reason: string;
  at: string;
}

export interface SpawnPlanInput {
  role: 'task-agent' | 'listener';
  title: string;
  handle: string;
  cliId: string;
  model?: string | null;
  effort?: string | null;
  repoId?: string | null;
  readOnly?: boolean;
  policyCap?: 'workspace-write' | 'full-auto';
  taskId?: string | null;
}

export interface AgentOutcomeMeasurement {
  snapshot: WorkstreamOutcomeSnapshot;
  summary: {
    cwd: string;
    worktreeHead: string | null;
    statusPorcelain: string;
    diffStat: string;
    timelineSeq: number;
    recentTimeline: string[];
    lastTurnText: string | null;
    lastError: string | null;
  };
}

export interface WorkstreamAgentRunnerDeps {
  store: WorkstreamStore;
  /** Without one, delivery fails as `not_accepted` (W2a wires the real CLIs). */
  launchDriver?: WorkstreamDriverLauncher;
  createWorktree?: WorktreeFactory;
  removeWorktree?: (agent: WorkstreamAgent, repoRootPath: string) => Promise<void>;
  /** Issues the agent's in-memory Workstream MCP credentials for a fresh process. */
  issueCredentials: (agent: WorkstreamAgent) => { url: string; token: string };
  revokeCredentials: (agentId: string) => void;
  /** Installed headless CLIs; when given, spawning another CLI is refused. */
  availableClis?: () => readonly string[];
  buildPreamble?: (workstream: Workstream, agent: WorkstreamAgent, policy: AgentSessionPolicy) => string;
  onPermissionRequest?: (request: PendingPermissionRequest) => void;
  onPermissionSettled?: (request: PendingPermissionRequest, decision: 'accept' | 'decline', via: string) => void;
  onTurnEnded?: (agent: WorkstreamAgent, result: AgentTurnResult) => void;
  onDeliveryFailed?: (agent: WorkstreamAgent, delivery: Exclude<TurnDelivery, { status: 'accepted' }>) => void;
  /** Interval for the idle-dormancy sweep (0/undefined: no timer; call `stopIdleAgents` yourself). */
  dormancySweepMs?: number;
  now?: () => number;
}

interface AgentRuntime {
  workstreamId: string;
  driver: AgentSessionDriver;
  turnKey: string | null;
  needsPreamble: boolean;
  policy: AgentSessionPolicy;
  network: boolean;
  lastActivity: number;
}

interface HeldRequest {
  record: PendingPermissionRequest;
  resolve: (response: AgentRuntimeResponse) => void;
}

const MAX_RECENT_TIMELINE = 20;
const MAX_RECENT_REQUESTS = 20;
const READ_ONLY_POLICY: PermissionPolicySettings = { whitelistReadOnly: true, whitelistVerification: false, unattended: false, autoDenyAlertThreshold: 0 };
const QUESTION_GUIDANCE = 'Workstream sub-agents do not ask the person directly. Send the question to the Orchestrator with SendMessage and carry on with what does not depend on it.';

function tail(text: string, max: number): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

function grantKey(facts: PermissionRequestFacts, toolInput?: string): string | null {
  const detail = (facts.command ?? (facts.paths?.length ? facts.paths.join('\n') : toolInput ?? '')).trim().replace(/\s+/g, ' ');
  return detail ? `${facts.toolName.toLowerCase()}\n${detail}` : null;
}

function describeTimeline(event: WorkerTimelineEvent): string | null {
  switch (event.type) {
    case 'turn_started': return 'turn started';
    case 'notice': return `${event.level}: ${tail(event.text, 200)}`;
    case 'item': {
      const item = event.item as unknown as Record<string, unknown>;
      const label = [item.kind, item.title ?? item.command ?? item.status].filter((v) => typeof v === 'string' && v).join(' ');
      return label ? tail(label, 200) : null;
    }
    default: return null;
  }
}

/**
 * Headless runner for standalone `task-agent`s (and resident `listener`s): workspace preparation,
 * driver launch with per-agent Workstream MCP credentials, message delivery, the permission guard
 * built on `swarm-autonomy.ts`, idle dormancy, and the I4 rules for deliveries whose outcome is unknown.
 */
export class WorkstreamAgentRunner {
  private readonly runtimes = new Map<string, AgentRuntime>();
  private readonly queues = new Map<string, { workstreamId: string; messages: string[] }>();
  private readonly delivering = new Set<string>();
  private readonly held = new Map<string, HeldRequest>();
  private readonly recentRequests = new Map<string, PendingPermissionRequest>();
  private readonly grants = new Map<string, Set<string>>();
  private readonly timelineSeqs = new Map<string, number>();
  private readonly timelines = new Map<string, string[]>();
  private readonly sweepTimer: ReturnType<typeof setInterval> | null;
  private closed = false;

  constructor(private readonly deps: WorkstreamAgentRunnerDeps) {
    const sweep = deps.dormancySweepMs ?? 0;
    this.sweepTimer = sweep > 0 ? setInterval(() => { void this.sweepDormancy(); }, sweep) : null;
    this.sweepTimer?.unref?.();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private repoRoot(workstream: Workstream, repoId: string | null): string {
    return workstream.repos.find((r) => r.repoId === repoId)?.rootPath ?? workstream.orchestratorCwd;
  }

  // Workspace preparation -------------------------------------------------------------------------

  /**
   * Validates a spawn and prepares the workspace: read-only agents (and listeners) work in the repo
   * root without a worktree; writable agents need a bound repo and get their own Git worktree while
   * `isolateWritableTasks` is on (I1). Returns the store input; nothing is persisted here.
   */
  async prepareAgent(workstream: Workstream, input: SpawnPlanInput): Promise<NewAgentInput> {
    const readOnly = input.role === 'listener' || input.readOnly === true;
    const cliId = String(input.cliId ?? '').trim();
    const policyCap = input.policyCap;
    if (policyCap !== undefined && policyCap !== 'workspace-write' && policyCap !== 'full-auto') {
      throw new WorkstreamError('invalid_argument', `无效的 policyCap：${String(policyCap)}`);
    }
    const policy = resolveAgentPolicy(workstream.autonomy, { readOnly, policyCap });
    if (!readOnly && policy === 'read-only') {
      throw new WorkstreamError('operation_rejected', '这个 Workstream 的权限天花板是只读，只能派发只读 Agent（readOnly=true）。');
    }
    // A read-only agent runs in the main checkout, so its CLI must enforce read-only itself; a
    // degraded workspace-write tier there would let it edit the person's working tree.
    const refusal = headlessWorkerSupportError(cliId, readOnly ? 'read-only' : driverPolicyFor(cliId, policy));
    if (refusal) {
      throw new WorkstreamError('invalid_argument', readOnly
        ? `${cliId} 不能强制只读，不能作为只读 Agent（它会在主检出目录里运行）。请换用 codex 或 claude。`
        : refusal.message);
    }
    const installed = this.deps.availableClis?.();
    if (installed && !installed.includes(cliId)) throw new WorkstreamError('invalid_argument', `本机未安装或未启用 ${cliId}。`);
    const repoId = input.repoId === undefined ? workstream.primaryRepoId : input.repoId;
    const repo = repoId ? workstream.repos.find((r) => r.repoId === repoId) : undefined;
    if (repoId && !repo) throw new WorkstreamError('invalid_argument', `仓库未绑定：${repoId}`);
    const base: NewAgentInput = {
      role: input.role, title: input.title, handle: input.handle, cliId, model: input.model ?? null, effort: input.effort ?? null,
      readOnly, repoId: repo?.repoId ?? null, taskId: input.taskId ?? null, cwd: repo?.rootPath ?? workstream.orchestratorCwd,
      workspaceMode: 'inherit', ...(policyCap ? { policyCap } : {}),
    };
    if (readOnly) return base;
    if (!repo) {
      throw new WorkstreamError('invalid_argument', '可写 task-agent 需要绑定仓库（repoId）；只产出共享文档的任务请用 readOnly=true。');
    }
    if (!workstream.autonomy.isolateWritableTasks) return base;
    const placed = await (this.deps.createWorktree ?? defaultWorktreeFactory)({ repoRootPath: repo.rootPath, handle: input.handle, taskId: input.taskId ?? null });
    return {
      ...base, workspaceMode: 'worktree', cwd: placed.cwd, worktreePath: placed.worktreePath, branch: placed.branch,
      baseCommit: placed.baseCommit, ownsBranch: placed.ownsBranch,
    };
  }

  /** Removes an archived agent's own worktree (refuses uncommitted work unless the caller forces elsewhere). */
  async removeWorkspace(workstream: Workstream, agent: WorkstreamAgent): Promise<void> {
    if (agent.workspaceMode !== 'worktree' || !agent.worktreePath) return;
    const repoRoot = this.repoRoot(workstream, agent.repoId);
    if (this.deps.removeWorktree) return this.deps.removeWorktree(agent, repoRoot);
    await removeOwnedWorkerWorktree({
      worktreePath: agent.worktreePath, repoRootPath: repoRoot, force: false,
      deleteBranch: agent.ownsBranch ? agent.branch : null, expectedBranchOid: agent.baseCommit,
    });
  }

  // Delivery -------------------------------------------------------------------------------------

  isRunning(agentId: string): boolean {
    return this.delivering.has(agentId) || Boolean(this.runtimes.get(agentId)?.turnKey);
  }

  hasRuntime(agentId: string): boolean {
    return this.runtimes.has(agentId);
  }

  queuedMessages(agentId: string): number {
    return this.queues.get(agentId)?.messages.length ?? 0;
  }

  /** Queues a message and returns at once (fire and forget); the turn starts when the agent is idle. */
  enqueueMessage(workstreamId: string, agentId: string, message: string): WorkstreamAgent {
    if (this.closed) throw new WorkstreamError('operation_rejected', 'Workstream 运行时已关闭。');
    const queue = this.queues.get(agentId) ?? { workstreamId, messages: [] };
    queue.messages.push(message);
    this.queues.set(agentId, queue);
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    const updated = this.deps.store.updateAgent(workstreamId, agentId, {
      pendingMessageCount: queue.messages.length,
      ...(agent?.status === 'idle' ? { status: 'pending' as const } : {}),
    });
    this.pump(agentId);
    return updated;
  }

  pump(agentId: string): void {
    if (this.closed) return;
    setImmediate(() => { void this.deliver(agentId); });
  }

  private async deliver(agentId: string): Promise<void> {
    const queue = this.queues.get(agentId);
    if (this.closed || !queue || queue.messages.length === 0 || this.isRunning(agentId)) return;
    const { workstreamId } = queue;
    const workstream = this.deps.store.getWorkstream(workstreamId);
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    // Archived or unknown-outcome agents never start a turn; the service gates before queueing.
    if (!workstream || !agent || agent.archived || agent.lastOutcomeUnknown) return;
    this.delivering.add(agentId);
    try {
      let rt: AgentRuntime;
      let policy: AgentSessionPolicy;
      try {
        policy = resolveAgentPolicy(workstream.autonomy, agent);
        const network = resolveAgentNetwork(workstream.autonomy, agent);
        let current = this.runtimes.get(agentId);
        if (current && (current.policy !== driverPolicyFor(agent.cliId, policy) || current.network !== network)) {
          // The ceiling changed since this process started: rejoin the same conversation under the new tier.
          await this.stopRuntime(agentId);
          current = undefined;
        }
        rt = current ?? await this.startDriver(workstream, agent, policy, network);
      } catch (error) {
        // Nothing was handed to the provider yet, so the messages stay queued.
        const reason = error instanceof Error ? error.message : String(error);
        const current = this.deps.store.getAgent(workstreamId, agentId);
        if (current && !current.lastOutcomeUnknown) {
          this.deps.store.updateAgent(workstreamId, agentId, { status: 'idle', pendingMessageCount: queue.messages.length, lastError: reason });
        }
        this.deps.onDeliveryFailed?.(current ?? agent, { status: 'not_accepted', reason });
        return;
      }
      const messages = queue.messages.splice(0);
      const body = messages.length === 1 ? messages[0]! : messages.map((m, i) => `(${i + 1}) ${m}`).join('\n\n');
      const prompt = rt.needsPreamble ? `${this.preamble(workstream, agent, policy)}\n\n${body}` : body;
      const turnKey = `${agentId}:${agent.turnCount + 1}:${randomUUID().slice(0, 8)}`;
      this.deps.store.updateAgent(workstreamId, agentId, { status: 'running', pendingMessageCount: 0, lastError: null });
      rt.turnKey = turnKey;
      rt.lastActivity = this.now();
      this.bumpTimeline(agentId, 'turn delivered');
      let delivery: TurnDelivery;
      try {
        delivery = await rt.driver.startTurn({ turnKey, prompt });
      } catch (error) {
        // The prompt may already be with the provider: only an explicit not_accepted may be retried (I4).
        const reason = error instanceof Error ? error.message : String(error);
        delivery = (error as { status?: unknown } | null)?.status === 'not_accepted'
          ? { status: 'not_accepted', reason }
          : { status: 'unknown_acceptance', reason };
      }
      if (delivery.status === 'accepted') {
        rt.needsPreamble = false;
        return;
      }
      if (rt.turnKey === turnKey) rt.turnKey = null;
      if (delivery.status === 'unknown_acceptance') {
        // It may be running already: the messages are consumed and never re-sent (I4).
        this.deps.store.markAgentOutcomeUnknown(workstreamId, agentId, `消息投递结果未知：${delivery.reason}`);
      } else {
        queue.messages.unshift(...messages);
        this.deps.store.updateAgent(workstreamId, agentId, { status: 'idle', pendingMessageCount: queue.messages.length, lastError: delivery.reason });
      }
      this.deps.onDeliveryFailed?.(this.deps.store.getAgent(workstreamId, agentId) ?? agent, delivery);
    } finally {
      this.delivering.delete(agentId);
    }
  }

  private preamble(workstream: Workstream, agent: WorkstreamAgent, policy: AgentSessionPolicy): string {
    return (this.deps.buildPreamble ?? ((ws, a, p) => buildTaskAgentPreamble(ws, a, null, p)))(workstream, agent, policy);
  }

  private async startDriver(workstream: Workstream, agent: WorkstreamAgent, policy: AgentSessionPolicy, network: boolean): Promise<AgentRuntime> {
    if (!this.deps.launchDriver) throw new Error('子 Agent 驱动尚未接线（W2a）。');
    const credentials = this.deps.issueCredentials(agent);
    const role = agent.role === 'listener' ? 'listener' : 'task-agent';
    let rt: AgentRuntime | null = null;
    const events: AgentSessionEvents = {
      onTurnStarted: () => {},
      onTimeline: (turnKey, event) => {
        if (rt && this.runtimes.get(agent.id) === rt && rt.turnKey === turnKey) {
          rt.lastActivity = this.now();
          this.bumpTimeline(agent.id, describeTimeline(event));
        }
      },
      onTurnCompleted: (turnKey, result) => { if (rt) this.onTurnCompleted(agent.id, rt, turnKey, result); },
      onRequest: (_turnKey, request) => this.onRequest(workstream.id, agent.id, request),
      onExit: (reason) => { if (rt) this.onDriverExit(agent.id, rt, reason); },
    };
    const driverPolicy = driverPolicyFor(agent.cliId, policy);
    const developerInstructions = this.preamble(workstream, agent, policy);
    let driver: AgentSessionDriver;
    try {
      driver = this.deps.launchDriver({
        workstreamId: workstream.id, agentId: agent.id, handle: agent.handle, role, cliId: agent.cliId, cwd: agent.cwd,
        policy: driverPolicy, network, credentials, approvedTools: [...workstreamToolsForRole(role)], requiredTool: 'SendMessage',
        developerInstructions, resumeSessionId: agent.providerSessionId, events,
      });
    } catch (error) {
      this.deps.revokeCredentials(agent.id);
      throw error;
    }
    rt = { workstreamId: workstream.id, driver, turnKey: null, needsPreamble: true, policy: driverPolicy, network, lastActivity: this.now() };
    this.runtimes.set(agent.id, rt);
    const open = (resumeSessionId?: string) => driver.open({
      cwd: agent.cwd, model: agent.model, effort: agent.effort, policy: driverPolicy, network, developerInstructions,
      ...(resumeSessionId ? { resumeSessionId } : {}),
    });
    try {
      let sessionId: string;
      if (agent.providerSessionId) {
        try {
          sessionId = await open(agent.providerSessionId);
          rt.needsPreamble = false;
        } catch (error) {
          if (!driver.alive) throw error;
          sessionId = await open();
        }
      } else {
        sessionId = await open();
      }
      this.deps.store.updateAgent(workstream.id, agent.id, { providerSessionId: sessionId });
      return rt;
    } catch (error) {
      if (this.runtimes.get(agent.id) === rt) this.runtimes.delete(agent.id);
      this.deps.revokeCredentials(agent.id);
      await driver.close(true).catch(() => undefined);
      throw error;
    }
  }

  private onTurnCompleted(agentId: string, rt: AgentRuntime, turnKey: string, result: AgentTurnResult): void {
    if (this.runtimes.get(agentId) !== rt || rt.turnKey !== turnKey) return;
    rt.turnKey = null;
    rt.lastActivity = this.now();
    this.bumpTimeline(agentId, `turn ${result.stopReason}${result.error ? `: ${tail(result.error, 160)}` : ''}`);
    const agent = this.deps.store.getAgent(rt.workstreamId, agentId);
    if (!agent) return;
    const queued = this.queuedMessages(agentId);
    const updated = this.deps.store.updateAgent(rt.workstreamId, agentId, {
      status: queued > 0 ? 'pending' : 'idle',
      turnCount: agent.turnCount + 1,
      lastTurnText: result.finalText ? tail(result.finalText, 2_000) : null,
      lastError: result.error,
      providerSessionId: rt.driver.sessionId ?? agent.providerSessionId,
      pendingMessageCount: queued,
      ...(!agent.readOnly && !agent.authorCliHistory.includes(agent.cliId) ? { authorCliHistory: [...agent.authorCliHistory, agent.cliId] } : {}),
    });
    try {
      this.deps.onTurnEnded?.(updated, result);
    } catch (error) {
      console.warn('[workstream] turn listener failed:', error);
    }
    this.pump(agentId);
  }

  private onDriverExit(agentId: string, rt: AgentRuntime, reason: string): void {
    if (this.runtimes.get(agentId) !== rt) return;
    this.runtimes.delete(agentId);
    this.deps.revokeCredentials(agentId);
    void rt.driver.close(true).catch(() => undefined);
    this.declineHeld(agentId, 'agent process exited');
    const midTurn = rt.turnKey !== null;
    rt.turnKey = null;
    const agent = this.deps.store.getAgent(rt.workstreamId, agentId);
    if (!agent || agent.archived === 'computer-deleted') return;
    if (midTurn) {
      // Nobody saw how the turn ended: sticky unknown outcome, never re-sent (I4).
      this.deps.store.markAgentOutcomeUnknown(rt.workstreamId, agentId, `${agent.cliId} 进程在本轮中退出：${reason}`);
    } else if (agent.status !== 'idle' || agent.waitingOn) {
      this.deps.store.updateAgent(rt.workstreamId, agentId, { status: 'idle', waitingOn: null, lastError: reason });
    }
  }

  // Timeline bookkeeping (in memory; the inspection token is bound to it) -------------------------

  private bumpTimeline(agentId: string, line: string | null): void {
    this.timelineSeqs.set(agentId, (this.timelineSeqs.get(agentId) ?? 0) + 1);
    if (!line) return;
    const list = this.timelines.get(agentId) ?? [];
    list.push(`${this.iso()} ${line}`);
    this.timelines.set(agentId, list.slice(-MAX_RECENT_TIMELINE));
  }

  timelineSeq(agentId: string): number {
    return this.timelineSeqs.get(agentId) ?? 0;
  }

  recentTimeline(agentId: string): string[] {
    return [...(this.timelines.get(agentId) ?? [])];
  }

  /**
   * Measures what the agent's workspace looks like right now: HEAD, a hash over the dirty state
   * (porcelain status, tracked diff and untracked file contents) and the timeline seq. The
   * Orchestrator's `ackToken` is bound to exactly this snapshot (§5.1, I4).
   */
  async measureOutcome(agent: WorkstreamAgent): Promise<AgentOutcomeMeasurement> {
    const cwd = agent.worktreePath ?? agent.cwd;
    const timelineSeq = this.timelineSeq(agent.id);
    const base = { cwd, timelineSeq, recentTimeline: this.recentTimeline(agent.id), lastTurnText: agent.lastTurnText, lastError: agent.lastError };
    const empty: AgentOutcomeMeasurement = {
      snapshot: { worktreeHead: null, dirtyHash: null, timelineSeq },
      summary: { ...base, worktreeHead: null, statusPorcelain: '', diffStat: '' },
    };
    if (!existsSync(cwd)) return empty;
    const git = (args: string[], maxBytes = 4 * 1024 * 1024) => runGitCommand(args, { cwd, readOnly: true, timeoutMs: 30_000, maxBytes });
    const status = await git(['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '--untracked-files=all', '-z']).catch(() => null);
    if (!status || status.exitCode !== 0) return empty;
    const headRes = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const head = headRes.exitCode === 0 ? headRes.stdout.trim() || null : null;
    const range = head ? ['HEAD'] : [];
    const diff = await git(['-c', 'core.quotepath=false', 'diff', '--binary', ...range], 16 * 1024 * 1024);
    const stat = await git(['-c', 'core.quotepath=false', 'diff', '--stat', ...range]);
    const hash = createHash('sha256').update(status.stdout).update('\0').update(diff.stdout).update(diff.truncated ? '\0truncated' : '\0');
    // `-z` entries are `XY path`, NUL-separated and never quoted (renames add the source as its own entry).
    const entries = status.stdout.split('\0').filter(Boolean);
    for (const entry of entries) {
      if (!entry.startsWith('?? ')) continue;
      const rel = entry.slice(3);
      const file = join(cwd, rel);
      try {
        const info = statSync(file);
        hash.update(`\0${rel}\0`);
        hash.update(info.isFile() && info.size <= 8 * 1024 * 1024 ? readFileSync(file) : `${info.size}:${info.mtimeMs}`);
      } catch {
        hash.update(`\0${rel}\0missing`);
      }
    }
    const statusText = entries.join('\n');
    return {
      snapshot: { worktreeHead: head, dirtyHash: hash.digest('hex'), timelineSeq },
      summary: { ...base, worktreeHead: head, statusPorcelain: tail(statusText, 4_000), diffStat: tail(stat.stdout.trim(), 4_000) },
    };
  }

  // Permission guard -----------------------------------------------------------------------------

  /**
   * The host's answer to one approval request, or `hold` to pause only this agent (I7). Hard I1/I2
   * boundaries (outside the own worktree, main checkout / sibling worktrees, host-owned Git steps,
   * sandbox escalation) are declined at every tier and can never be granted.
   */
  permissionVerdict(workstream: Workstream, agent: WorkstreamAgent, facts: PermissionRequestFacts, toolInput?: string):
    | { kind: 'accept' }
    | { kind: 'decline'; reason: string; hard: boolean }
    | { kind: 'hold'; reason: string; key: string | null } {
    const repoRootPath = this.repoRoot(workstream, agent.repoId);
    const boundary = hardBoundaryProblem(facts, { worktreePath: agent.cwd, repoRootPath });
    if (boundary) return { kind: 'decline', reason: boundary, hard: true };
    const key = grantKey(facts, toolInput);
    if (agent.readOnly) {
      if (isFileWritePermissionTool(facts.toolName)) return { kind: 'decline', reason: 'this agent is read-only', hard: true };
      const verdict = evaluatePermissionRequest(facts, { settings: READ_ONLY_POLICY, worktreePath: agent.cwd, verificationCommands: [] });
      return verdict.decision === 'allow' ? { kind: 'accept' } : { kind: 'hold', reason: verdict.reason, key };
    }
    const grants = this.grants.get(agent.id);
    if (key && grants?.has(key)) {
      grants.delete(key);
      return { kind: 'accept' };
    }
    if (resolveAgentPolicy(workstream.autonomy, agent) === 'full-auto') {
      const problem = autonomyProblem(facts, { worktreePath: agent.cwd, repoRootPath, network: resolveAgentNetwork(workstream.autonomy, agent) });
      return problem ? { kind: 'hold', reason: problem, key } : { kind: 'accept' };
    }
    if (!confinedWriteProblem(facts, agent.cwd)) return { kind: 'accept' };
    const verdict = evaluatePermissionRequest(facts, { settings: READ_ONLY_POLICY, worktreePath: agent.cwd, verificationCommands: [] });
    return verdict.decision === 'allow' ? { kind: 'accept' } : { kind: 'hold', reason: verdict.reason, key };
  }

  private async onRequest(workstreamId: string, agentId: string, request: AgentRuntimeRequest): Promise<AgentRuntimeResponse> {
    const workstream = this.deps.store.getWorkstream(workstreamId);
    const agent = this.deps.store.getAgent(workstreamId, agentId);
    if (request.kind === 'question') {
      this.bumpTimeline(agentId, `native question declined: ${QUESTION_GUIDANCE}`);
      return { answers: {} };
    }
    if (!workstream || !agent || agent.archived) return { decision: 'decline', reason: 'agent is archived' };
    const facts = permissionFactsFromRuntime(approvalToolName(request.method), request);
    const verdict = this.permissionVerdict(workstream, agent, facts, request.toolInput);
    if (verdict.kind === 'accept') return { decision: 'accept' };
    if (verdict.kind === 'decline') {
      this.bumpTimeline(agentId, `host declined ${facts.toolName}: ${verdict.reason}`);
      return { decision: 'decline', reason: `Not allowed for Workstream sub-agents: ${verdict.reason}. This boundary cannot be granted; do it another way inside your own workspace or tell the Orchestrator with SendMessage.` };
    }
    const summary = summarizePermissionArgs(facts, request.toolInput, 260);
    const record: PendingPermissionRequest = {
      id: `perm_${randomBytes(4).toString('hex')}`, workstreamId, agentId, handle: agent.handle, toolName: facts.toolName,
      key: verdict.key, summary: tail(summary ? `${facts.toolName}: ${summary}` : facts.toolName, 300), reason: tail(verdict.reason, 300), at: this.iso(),
    };
    return new Promise<AgentRuntimeResponse>((resolve) => {
      this.held.set(record.id, { record, resolve });
      this.recentRequests.set(record.id, record);
      while (this.recentRequests.size > MAX_RECENT_REQUESTS) this.recentRequests.delete(this.recentRequests.keys().next().value!);
      request.signal.addEventListener('abort', () => this.settle(record.id, 'decline', 'aborted', 'the turn ended before a decision'), { once: true });
      try {
        this.deps.store.updateAgent(workstreamId, agentId, { waitingOn: 'permission' });
      } catch (error) {
        console.warn('[workstream] could not mark waitingOn=permission:', error);
      }
      this.bumpTimeline(agentId, `waiting for permission ${record.id}: ${record.summary}`);
      try {
        this.deps.onPermissionRequest?.({ ...record });
      } catch (error) {
        console.warn('[workstream] permission listener failed:', error);
      }
    });
  }

  listPermissionRequests(workstreamId?: string): PendingPermissionRequest[] {
    return [...this.held.values()].map((h) => ({ ...h.record })).filter((r) => !workstreamId || r.workstreamId === workstreamId);
  }

  findPermissionRequest(requestId: string): { request: PendingPermissionRequest; pending: boolean } | null {
    const held = this.held.get(requestId);
    if (held) return { request: { ...held.record }, pending: true };
    const recent = this.recentRequests.get(requestId);
    return recent ? { request: { ...recent }, pending: false } : null;
  }

  /** The person approved or denied a held request (right-side panel, or a chat grant already person-checked). */
  settle(requestId: string, decision: 'accept' | 'decline', via: string, reason?: string): boolean {
    const held = this.held.get(requestId);
    if (!held) return false;
    this.held.delete(requestId);
    held.resolve(decision === 'accept' ? { decision: 'accept' } : { decision: 'decline', ...(reason ? { reason } : {}) });
    const { workstreamId, agentId } = held.record;
    if (![...this.held.values()].some((h) => h.record.agentId === agentId)) {
      const agent = this.deps.store.getAgent(workstreamId, agentId);
      if (agent?.waitingOn === 'permission' && !this.deps.store.isWorkstreamReadOnly(workstreamId)) {
        try {
          this.deps.store.updateAgent(workstreamId, agentId, { waitingOn: null });
        } catch (error) {
          console.warn('[workstream] could not clear waitingOn:', error);
        }
      }
    }
    this.bumpTimeline(agentId, `permission ${requestId} ${decision === 'accept' ? 'granted' : 'declined'} (${via})`);
    try {
      this.deps.onPermissionSettled?.({ ...held.record }, decision, via);
    } catch (error) {
      console.warn('[workstream] permission listener failed:', error);
    }
    return true;
  }

  /** A one-time grant: settles the held request, or lets an identical retry through once. Hard boundaries never reach here. */
  grantOnce(requestId: string, via: string, expectedAgentId: string): { granted: string; retryNeeded: boolean } {
    const found = this.findPermissionRequest(requestId);
    if (!found || found.request.agentId !== expectedAgentId) throw new WorkstreamError('not_found', `没有编号为 ${requestId} 的权限请求。`);
    if (found.pending) {
      this.settle(requestId, 'accept', via);
      return { granted: found.request.summary, retryNeeded: false };
    }
    if (!found.request.key) throw new WorkstreamError('operation_rejected', '这个请求没有可匹配的参数，无法一次性放行重试。');
    const grants = this.grants.get(found.request.agentId) ?? new Set<string>();
    grants.add(found.request.key);
    this.grants.set(found.request.agentId, grants);
    return { granted: found.request.summary, retryNeeded: true };
  }

  private declineHeld(agentId: string, reason: string): void {
    for (const held of [...this.held.values()]) {
      if (held.record.agentId === agentId) this.settle(held.record.id, 'decline', 'host', reason);
    }
  }

  // Lifecycle ------------------------------------------------------------------------------------

  /** Stops the agent's process (keeping `providerSessionId` and the worktree) and revokes its token. */
  async stopRuntime(agentId: string): Promise<void> {
    this.declineHeld(agentId, 'agent stopped');
    const rt = this.runtimes.get(agentId);
    this.deps.revokeCredentials(agentId);
    if (!rt) return;
    this.runtimes.delete(agentId);
    await rt.driver.close(true).catch(() => undefined);
  }

  /** Archive path: drops queued messages too. */
  async stopAgent(agentId: string): Promise<void> {
    this.queues.delete(agentId);
    this.grants.delete(agentId);
    await this.stopRuntime(agentId);
  }

  /**
   * Idle agents past their Workstream's dormancy delay release their process (keeping the
   * conversation and worktree); a later SendMessage resumes it. Each runtime is judged by its own
   * Workstream's `idleDormancyMs` (0 disables dormancy there); `overrideIdleMs` applies one delay to all.
   */
  async stopIdleAgents(overrideIdleMs?: number): Promise<string[]> {
    const stopped: string[] = [];
    for (const [agentId, rt] of [...this.runtimes]) {
      const idleMs = overrideIdleMs ?? this.deps.store.getWorkstream(rt.workstreamId)?.autonomy.idleDormancyMs ?? 0;
      if (!(idleMs > 0) || rt.turnKey || this.delivering.has(agentId) || this.queuedMessages(agentId) > 0) continue;
      if ([...this.held.values()].some((h) => h.record.agentId === agentId)) continue;
      if (this.now() - rt.lastActivity < idleMs) continue;
      const agent = this.deps.store.getAgent(rt.workstreamId, agentId);
      if (!agent?.providerSessionId) continue;
      await this.stopRuntime(agentId);
      stopped.push(agentId);
    }
    return stopped;
  }

  private async sweepDormancy(): Promise<void> {
    await this.stopIdleAgents().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    for (const held of [...this.held.values()]) this.settle(held.record.id, 'decline', 'host', 'host shutting down');
    const runtimes = [...this.runtimes.entries()];
    this.runtimes.clear();
    this.queues.clear();
    for (const [agentId] of runtimes) this.deps.revokeCredentials(agentId);
    await Promise.all(runtimes.map(([, rt]) => rt.driver.close(true).catch(() => undefined)));
  }
}

// Prompts ----------------------------------------------------------------------------------------

/**
 * The Orchestrator's system rules (§5.3.1): three execution tiers and the four delegation rules.
 * Hard rules (permissions, worktrees, gates, crash acks) are enforced by the host, not by this text.
 */
export function buildWorkstreamOrchestratorInstructions(
  workstream: Workstream,
  opts: { availableClis?: readonly string[]; tasks?: readonly WorkstreamTask[] } = {},
): string {
  const repos = workstream.repos.map((r) => `- ${r.repoId}${r.repoId === workstream.primaryRepoId ? ' (primary)' : ''}: ${r.label} — ${r.rootPath} (target ${r.defaultBranch})`);
  const open = (opts.tasks ?? []).filter((t) => t.status !== 'done' && t.status !== 'canceled').slice(0, 20)
    .map((t) => `- ${t.id} [${t.status}] ${t.title}`);
  const autonomy = workstream.autonomy;
  return [
    `You are @orchestrator of the AhaStudio Workstream "${workstream.title}" (${workstream.id}), talking with the person in this conversation.`,
    ...(workstream.goal ? [`Mission: ${workstream.goal}`] : []),
    `Your working directory: ${workstream.orchestratorCwd}. Installed sub-agent CLIs: ${(opts.availableClis ?? []).join(', ') || '(none)'}.`,
    'Repositories:',
    ...(repos.length ? repos : ['- (none bound)']),
    ...(open.length ? ['Open tasks:', ...open] : []),
    '',
    'Tools (Workstream MCP): CreateTask, ListTasks, ReadTask, UpdateTask, SpawnAgent, ListAgents, InspectAgentOutcome, SendMessage, ArchiveAgent, AskUser, SpaceDoc, StartTaskSwarm, Automation; once a nested Swarm is mounted also swarm, post_message, read_board, board_wait, verify, publish_to_main.',
    '',
    'Three execution tiers — pick one per request (Delegate First):',
    '1. Do it yourself: quick answers, reading a few files or git status/diff, light review, maintaining task cards, polishing an existing shared doc, or when the person says "just do it here". Never use this tier for a formal code delivery that needs worktree isolation and exit review.',
    `2. Delegate to a standalone task-agent (the default): code changes and their verification, deep research, long debugging, drafting long documents from scratch, work in a non-primary repository, parallel independent branches, or a task that suits another CLI. CreateTask, then SpawnAgent(taskId, handle, cli, brief, repoId?, readOnly?). Writable code tasks ${autonomy.isolateWritableTasks ? 'always get their own Git worktree (host-enforced)' : 'run in the repository directly (isolation is off for this Workstream)'}; work in another repository must name its repoId.`,
    `3. Nested team: one tightly coupled, complex task that needs several roles cross-checking each other (e.g. architecture + backend + frontend + tests) or 4+ parallel slices. StartTaskSwarm(taskId, mode, objective) mounts a Swarm on this conversation without a restart and returns your coordinator instructions.${autonomy.autoTeamForComplexTasks ? '' : ' Auto-teaming is OFF for this Workstream: only start one when the person asked with /swarm or /teamwork.'}`,
    '',
    'Delegation rules:',
    '1. Fire and return: SpawnAgent and SendMessage return immediately. Never wait or poll for a sub-agent; a sub-agent blocked on a permission or question only pauses itself. Keep talking with the person and moving other tasks.',
    '2. Silent execution, result reports: sub-agents report back only when done, blocked, or producing something others depend on. Their reports reach you as system wakes; do not ask them for progress chatter.',
    '3. Reuse sessions by responsibility: follow-ups, fixes and questions about the same task or PR go to the original agent with SendMessage (it keeps its context); do not spawn a fresh agent for them.',
    '4. Verify before you report: before telling the person a task is done or moving it to in_review, check the actual deliverables in the Shared File Space (SpaceDoc read) and the verification output yourself; never relay "done" on a sub-agent\'s word alone.',
    '',
    'Other rules:',
    '- AskUser is non-blocking: it queues a decision card and returns at once. Batch real decisions (with your recommendation and what you will do meanwhile) and keep working; the answer arrives as a high-priority wake.',
    '- Deliverables (plans, reports, screenshots) are only visible to others once published with SpaceDoc. Whole-document writes need the expectedVersion you read; prefer edit for small changes.',
    '- A sub-agent whose last turn has an unknown outcome (crash or lost delivery) refuses SendMessage. Call InspectAgentOutcome, review the returned diff and timeline, then SendMessage with acknowledgeUnknownOutcome=<ackToken> and a non-empty instruction. If your own last turn was unknown, only the person can clear it.',
    '- Permission requests that pause a sub-agent can be granted once only in the turn the person just agreed in chat; worktree and Git boundaries are never grantable.',
    '- Nothing is ever pushed to a remote; publishing to the local target branch always needs host verification, the exit review policy and the person\'s confirmation.',
  ].join('\n');
}

/** The brief a standalone task-agent or listener gets on its first turn (rules only; the host enforces them). */
export function buildTaskAgentPreamble(workstream: Workstream, agent: WorkstreamAgent, task: WorkstreamTask | null, policy: AgentSessionPolicy): string {
  const listener = agent.role === 'listener';
  return [
    `You are @${agent.handle}, a ${listener ? 'resident listener' : 'task agent'} in the AhaStudio Workstream "${workstream.title}". The @orchestrator coordinates the work and talks with the person.`,
    ...(task ?? agent.taskId ? [`Your task: ${task ? `${task.id} — ${task.title}` : agent.taskId}. Read it with ReadTask; keep its notes current with UpdateTask.`] : []),
    `Workspace: ${agent.cwd}${agent.readOnly ? ' — read-only: inspect and report, never edit files.' : agent.workspaceMode === 'worktree' ? ' — your own Git worktree; nobody else writes here.' : ''}`,
    '',
    'How to work:',
    '- Work silently. Report to @orchestrator with SendMessage only when you are done, blocked, or produced something others depend on; include evidence (what changed, how you checked it).',
    ...(listener ? [
      '- You may only create new proposal/alert tasks and append notes, fields or links to existing ones; never close or reassign tasks.',
    ] : [
      '- When your work is ready for review, publish deliverables with SpaceDoc, set your task to in_review with UpdateTask and tell @orchestrator. Only the orchestrator marks tasks done.',
    ]),
    ...(agent.readOnly ? [] : [
      '- Leave your changes uncommitted. Never run git commit, reset, rebase, checkout, merge, push or stash, and never touch the main checkout or other worktrees: the host owns those steps.',
      '- `verify` runs the app-configured checks on your current snapshot.',
    ]),
    '- Do not ask the person questions; send them to @orchestrator with SendMessage and continue with what does not depend on the answer.',
    policy === 'full-auto'
      ? '- You run autonomously inside your own worktree. Writes outside it, the main checkout, sibling worktrees and host-owned Git steps are refused and cannot be granted.'
      : '- Some tool calls pause for the person\'s approval; plain edits inside your workspace and read-only inspection run without asking. Never retry a refused call unchanged.',
  ].join('\n');
}
