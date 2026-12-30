import type {
  AgentModelRole,
  AgentModelSetting,
  AgentTurnAttachment,
  AskUserQueueItem,
  CliSkillStatus,
  DiscoveredSkillOption,
  NewWorkstreamInput,
  OrchestratorRolloverMode,
  SharedDocComment,
  TaskModelRole,
  TaskSkillOverrideValue,
  SharedSpaceDocument,
  SwarmMode,
  TrustedCommand,
  WorkstreamDelivery,
  WorkstreamDeliveryReview,
  WorkstreamMergedPullRequest,
  WorkerTimelinePatch,
  WorkerTimelineSnapshot,
  Workstream,
  WorkstreamAgentModelsView,
  WorkstreamObjectiveAction,
  WorkstreamObjectiveLimits,
  WorkstreamObjectiveView,
  WorkstreamAgentView,
  WorkstreamApi,
  WorkstreamBoardEvent,
  WorkstreamDeleteResult,
  WorkstreamEvent,
  WorkstreamAgentModelInput,
  WorkstreamHandoffInput,
  WorkstreamHandoffResult,
  WorkstreamRepoBinding,
  WorkstreamSnapshot,
  WorkstreamTask,
  WorkstreamTaskStatus,
} from '../types';

export type TransportResult<T> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * Everything the Workstream UI reads and does, independent of how it travels
 * (docs/architecture.md). The desktop build uses the `workstream:*` IPC;
 * a remote client can supply the same contract. Every action runs as the person on the host side.
 */
export interface WorkstreamTransport {
  // Reads and events
  snapshot(opts?: { workstreamId?: string }): Promise<TransportResult<{ snapshot: WorkstreamSnapshot }>>;
  onEvent(cb: (event: WorkstreamEvent) => void): () => void;
  boardSince(opts: { workstreamId: string; since?: number; before?: number; limit: number; channel?: string }): Promise<TransportResult<{ headSeq: number; events: WorkstreamBoardEvent[]; more: boolean; cursor: number | null }>>;
  askPage(opts: { workstreamId: string; limit: number; status?: AskUserQueueItem['status']; after?: { createdAt: number; id: string } | null }): Promise<TransportResult<{ items: AskUserQueueItem[]; more: boolean; cursor: { createdAt: number; id: string } | null }>>;
  agentTimeline(opts: { workstreamId: string; agentId: string }): Promise<TransportResult<{ timeline: WorkerTimelineSnapshot | null }>>;
  onAgentTimelinePatch(cb: (patch: WorkerTimelinePatch) => void): () => void;

  // Workstreams and repositories
  setActive(opts: { workstreamId: string }): Promise<TransportResult<object>>;
  createWorkstream(input: NewWorkstreamInput): Promise<TransportResult<{ workstream: Workstream }>>;
  skillStatus(input: { skill: string; cliIds: string[] }): Promise<TransportResult<{ status: Record<string, CliSkillStatus> }>>;
  renameWorkstream(input: { workstreamId: string; title: string }): Promise<TransportResult<{ workstream: Workstream }>>;
  /** Stops sub-agents and nested Swarm members, keeps every file; the active slot moves on. */
  archiveWorkstream(input: { workstreamId: string }): Promise<TransportResult<{ workstream: Workstream; activeWorkstreamId: string | null }>>;
  restoreWorkstream(input: { workstreamId: string }): Promise<TransportResult<{ workstream: Workstream; activeWorkstreamId: string | null }>>;
  /** Refused with `data.reason === 'dirty_worktrees'` unless `force`; dirty worktrees always stay on disk. */
  deleteWorkstream(input: { workstreamId: string; force?: boolean }): Promise<WorkstreamDeleteResult>;
  bindRepo(input: { workstreamId: string; repoPath: string; label?: string }): Promise<TransportResult<{ repo: WorkstreamRepoBinding }>>;
  unbindRepo(input: { workstreamId: string; repoId: string }): Promise<TransportResult<{ removed: boolean }>>;
  ensureOrchestrator(input: { workstreamId: string }): Promise<TransportResult<{ sessionId: string }>>;

  // Conversation, tasks and decisions
  sendToAgent(input: { workstreamId: string; agentId: string; text: string; taskId?: string; attachments?: AgentTurnAttachment[]; steer?: boolean }): Promise<TransportResult<{ accepted: boolean }>>;
  interruptAgent(input: { workstreamId: string; agentId: string }): Promise<TransportResult<{ interrupted: boolean }>>;
  pauseAgent(input: { workstreamId: string; agentId: string }): Promise<TransportResult<{ paused: boolean; interrupted: boolean; lastOutcomeUnknown?: boolean; agent: WorkstreamAgentView }>>;
  resumeAgent(input: { workstreamId: string; agentId: string }): Promise<TransportResult<{ resumed: boolean; agent: WorkstreamAgentView }>>;
  changeAgentModel(input: WorkstreamAgentModelInput): Promise<TransportResult<{ changed: boolean; agent: WorkstreamAgentView }>>;
  renameAgent(input: { workstreamId: string; agentId: string; title: string }): Promise<TransportResult<{ agent: WorkstreamAgentView }>>;
  handoffAgent(input: WorkstreamHandoffInput): Promise<TransportResult<WorkstreamHandoffResult>>;
  answerAskUser(input: { workstreamId: string; askId: string; answers: AskUserQueueItem['answers'] | null }): Promise<TransportResult<{ item: AskUserQueueItem }>>;
  respondAgentPermission(input: { workstreamId: string; agentId: string; requestId: string; allow: boolean; reason?: string; remember?: boolean }): Promise<TransportResult<{ resolved: boolean }>>;
  /** The person's review of the integration result, merging it into the target, and taking that back. */
  deliveryReview(input: { workstreamId: string }): Promise<TransportResult<{ review: WorkstreamDeliveryReview | null; deliveries: WorkstreamDelivery[]; mergedPullRequest?: WorkstreamMergedPullRequest }>>;
  deliver(input: { workstreamId: string; headOid: string; targetOid: string }): Promise<TransportResult<{ delivery: WorkstreamDelivery }>>;
  undoDelivery(input: { workstreamId: string; deliveryId: string }): Promise<TransportResult<{ delivery: WorkstreamDelivery }>>;
  requestTargetUpdate(input: { workstreamId: string }): Promise<TransportResult<object>>;
  /** Commands the person allowed for the whole Workstream, and taking one back. */
  setNetwork(input: { workstreamId: string; network: boolean }): Promise<TransportResult<object>>;
  trustedCommands(input: { workstreamId: string }): Promise<TransportResult<{ commands: TrustedCommand[] }>>;
  forgetTrustedCommand(input: { workstreamId: string; id: string }): Promise<TransportResult<{ commands: TrustedCommand[] }>>;
  acknowledgeUnknownOutcome(input: { workstreamId: string; agentId: string }): Promise<TransportResult<{ agent: WorkstreamAgentView }>>;
  /** Compacts the Orchestrator's context or rolls it over onto a fresh thread (W3a). */
  rolloverOrchestrator(input: { workstreamId: string; mode: OrchestratorRolloverMode }): Promise<TransportResult<{ mode: OrchestratorRolloverMode; accepted: true }>>;
  /** Models of the coordinator, task agents and Swarm members in this Workstream only. */
  agentModels(input: { workstreamId: string }): Promise<TransportResult<{ agentModels: WorkstreamAgentModelsView }>>;
  setAgentModel(input: { workstreamId: string; role: AgentModelRole; setting: AgentModelSetting | null }): Promise<TransportResult<{ agentModels: WorkstreamAgentModelsView }>>;
  setTaskSkill(input: { workstreamId: string; role: TaskModelRole; value: TaskSkillOverrideValue }): Promise<TransportResult<{ agentModels: WorkstreamAgentModelsView }>>;
  listSkills(input: { workstreamId: string }): Promise<TransportResult<{ skills: DiscoveredSkillOption[]; projectRoot: string | null }>>;
  objective(input: { workstreamId: string }): Promise<TransportResult<{ objective: WorkstreamObjectiveView }>>;
  setObjective(input: { workstreamId: string; goal: string; criteria: string[]; limits: WorkstreamObjectiveLimits; resumeOnRestart: boolean }): Promise<TransportResult<{ objective: WorkstreamObjectiveView }>>;
  objectiveAction(input: { workstreamId: string; action: WorkstreamObjectiveAction; note?: string; stopAgents?: boolean }): Promise<TransportResult<{ objective: WorkstreamObjectiveView }>>;
  updateTaskStatus(input: { workstreamId: string; taskId: string; status: WorkstreamTaskStatus }): Promise<TransportResult<{ task: WorkstreamTask }>>;
  deleteTask(input: { workstreamId: string; taskId: string }): Promise<TransportResult<{ deleted: boolean }>>;
  archiveAgent(input: { workstreamId: string; agentId: string; keepWorkspace: boolean }): Promise<TransportResult<{ agent: WorkstreamAgentView }>>;

  // Shared File Space
  readDoc(input: { workstreamId: string; path: string }): Promise<TransportResult<{
    doc: SharedSpaceDocument;
    text?: string;
    dataUrl?: string;
    localPath?: string | null;
    versions?: Array<{ version: number; text: string }>;
  }>>;
  writeDoc(input: { workstreamId: string; path: string; text: string; expectedVersion?: number }): Promise<TransportResult<{ doc: SharedSpaceDocument }>>;
  addDocComment(input: { workstreamId: string; path: string; body: string; anchorText?: string; dispatch?: boolean }): Promise<TransportResult<{ comment: SharedDocComment }>>;
  dispatchDocComment(input: { workstreamId: string; path: string; commentId?: string; commentIds?: string[] }): Promise<TransportResult<{ dispatched: number; commentIds: string[] }>>;
  resolveDocComment(input: { workstreamId: string; commentId: string }): Promise<TransportResult<{ comment: SharedDocComment }>>;

  // Nested Swarm
  startSwarm(input: { workstreamId: string; taskId?: string; mode: SwarmMode; repoId?: string; objective: string }): Promise<TransportResult<{ swarmId: string; taskId: string }>>;
  postBoardMessage(input: { workstreamId: string; swarmId?: string; channel?: string; text: string }): Promise<TransportResult<{ seq: number | null }>>;
}

const unavailable = { ok: false as const, error: 'Workstream 接口不可用' };

async function call<T>(fn: (() => Promise<TransportResult<T>>) | undefined): Promise<TransportResult<T>> {
  if (!fn) return unavailable;
  try {
    return await fn();
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// Looks the bridge up on every call so tests and late preload injection see the current one.
const ipc = (): WorkstreamApi | undefined => (typeof window !== 'undefined' ? window.vibeMeet?.workstream : undefined);
type Method = Exclude<keyof WorkstreamApi, 'onEvent' | 'onAgentTimelinePatch'>;
const via = <K extends Method>(key: K) =>
  (input?: unknown): Promise<TransportResult<never>> => call(ipc()?.[key] ? () => (ipc()![key] as (arg?: unknown) => Promise<TransportResult<never>>)(input) : undefined);

export function workstreamAvailable(): boolean {
  return Boolean(ipc());
}

export const desktopWorkstreamTransport: WorkstreamTransport = {
  snapshot: via('snapshot'),
  onEvent: (cb) => ipc()?.onEvent?.(cb) ?? (() => {}),
  boardSince: via('boardSince'),
  askPage: via('askPage'),
  agentTimeline: via('agentTimeline'),
  onAgentTimelinePatch: (cb) => ipc()?.onAgentTimelinePatch?.(cb) ?? (() => {}),
  setActive: via('setActive'),
  createWorkstream: via('createWorkstream'),
  skillStatus: via('skillStatus'),
  renameWorkstream: via('renameWorkstream'),
  archiveWorkstream: via('archiveWorkstream'),
  restoreWorkstream: via('restoreWorkstream'),
  deleteWorkstream: via('deleteWorkstream') as WorkstreamTransport['deleteWorkstream'],
  bindRepo: via('bindRepo'),
  unbindRepo: via('unbindRepo'),
  ensureOrchestrator: via('ensureOrchestrator'),
  sendToAgent: via('sendToAgent'),
  interruptAgent: via('interruptAgent'),
  pauseAgent: via('pauseAgent'),
  resumeAgent: via('resumeAgent'),
  changeAgentModel: via('changeAgentModel'),
  renameAgent: via('renameAgent'),
  handoffAgent: via('handoffAgent'),
  answerAskUser: via('answerAskUser'),
  respondAgentPermission: via('respondAgentPermission'),
  deliveryReview: via('deliveryReview'),
  deliver: via('deliver'),
  undoDelivery: via('undoDelivery'),
  requestTargetUpdate: via('requestTargetUpdate'),
  setNetwork: via('setNetwork'),
  trustedCommands: via('trustedCommands'),
  forgetTrustedCommand: via('forgetTrustedCommand'),
  acknowledgeUnknownOutcome: via('acknowledgeUnknownOutcome'),
  rolloverOrchestrator: via('rolloverOrchestrator'),
  agentModels: via('agentModels'),
  setAgentModel: via('setAgentModel'),
  setTaskSkill: via('setTaskSkill'),
  listSkills: via('listSkills'),
  objective: via('objective'),
  setObjective: via('setObjective'),
  objectiveAction: via('objectiveAction'),
  updateTaskStatus: via('updateTaskStatus'),
  deleteTask: via('deleteTask'),
  archiveAgent: via('archiveAgent'),
  readDoc: via('readDoc'),
  writeDoc: via('writeDoc'),
  addDocComment: via('addDocComment'),
  dispatchDocComment: via('dispatchDocComment'),
  resolveDocComment: via('resolveDocComment'),
  startSwarm: via('startSwarm'),
  postBoardMessage: via('postBoardMessage'),
};

let current: WorkstreamTransport = desktopWorkstreamTransport;
export const getWorkstreamTransport = () => current;
export function setWorkstreamTransport(transport: WorkstreamTransport) {
  current = transport;
}
