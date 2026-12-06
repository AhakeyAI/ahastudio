import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { RemoteTerminalPublisher, type RemoteTerminalOutput } from '../collaboration/dispatch-stream.js';
import { HubHttpError } from '../collaboration/connection.js';
import { inspectProjectMount, sameProjectPath } from '../collaboration/local-project-access.js';
import type { HubCommand, HubEntity } from '../collaboration/protocol.js';
import type { CollaborationService } from '../collaboration/service.js';
import type { ProjectAuthorization } from '../collaboration/state.js';
import { toDaemonUuid } from '../daemon-terminal-sessions.js';
import { remoteErrorMessage } from '../format-error.js';
import { runGitCommand, runNetworkGitCommand } from '../git/git-exec.js';
import { AtomicSnapshotWriter } from '../persistence/atomic-snapshot-writer.js';
import { isActiveLocalDispatch } from './orchestration-lifecycle-graph.js';
import type { OrchestrationService } from './orchestration-service.js';
import type { PtyWriteFn } from '../agent/agent-prompt-delivery.js';
import { DISPATCH_HEARTBEAT_TIMEOUT_ERROR, type OrchestrationDispatchRecord, type OrchestrationTaskContext,
  type WorkerApprovalPayload } from './orchestration-types.js';
import type { RemoteWorkerMessage } from './remote-dispatch.js';
import { captureWorkerSnapshotOid } from './worker-git-integration.js';
import { deleteResultBranches, publishResult, resultBranch, verifyPushOrigin, verifyResultAncestry, type RemoteSnapshot } from './remote-result-git.js';

export interface RemoteWorkerLaunchKey {
  key: string;
  terminalId: string;
  spawnRequestId: string;
  worktreePath: string;
  branch: string;
  baseCommit: string;
}

type Phase = 'intent' | 'received' | 'launching' | 'bound' | 'possible' | 'confirmed' |
  'reconcile' | 'rejected' | 'failed';
interface Failure { code: string; message: string }
interface Intent {
  key: string;
  account: string;
  taskId: string;
  attemptId: string;
  requestId: string;
  phase: Phase;
  bindingRevision?: number;
  launch?: RemoteWorkerLaunchKey;
  localDispatchId?: string;
  processGeneration?: number;
  followup?: {
    id: string;
    previous: string;
    deliveredTo?: string;
  };
  publication?: {
    dispatchId: string;
    snapshot?: RemoteSnapshot;
    failures: number;
    retryAt: number;
    pushed?: boolean;
    error?: { code: string; message: string; attempts: number; lastAttemptAt: number };
  };
  releaseResult?: string[];
  stopConfirmed?: boolean;
  controlEpoch?: number;
  takenOver?: boolean;
  failure?: Failure;
}

interface RemoteFollowup { id: string; text: string; delivered: boolean; reworkAttemptId?: string; replyTo?: string; controlEpoch?: number }
interface ForwardedApproval {
  approval: WorkerApprovalPayload;
  deadlineAt: number;
  timer: ReturnType<typeof setTimeout>;
  published?: boolean;
}

export interface RemoteWorkerOptions {
  collaboration: CollaborationService;
  orchestration: OrchestrationService;
  userData: string;
  recoverPty: (terminalId: string, cwd: string, cliId: string) => Promise<'missing' | 'exited' | 'alive'>;
  terminalOutput?: RemoteTerminalOutput;
  checkpoint?: (value: Readonly<Intent>) => Promise<void> | void;
}

class Refusal extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

function digest(...parts: string[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function launchKey(row: Intent, directory: string, baseCommit: string): RemoteWorkerLaunchKey {
  const suffix = digest(row.account, row.requestId, row.attemptId).slice(0, 32);
  return {
    key: row.key,
    terminalId: 'remote-' + suffix,
    spawnRequestId: toDaemonUuid('remote-spawn-' + suffix),
    worktreePath: join(dirname(directory), basename(directory) + '.aha-worktrees', 'remote-' + suffix),
    branch: 'aha/worker/remote-' + suffix,
    baseCommit,
  };
}

export class RemoteWorkerService {
  private readonly terminalPublisher?: RemoteTerminalPublisher;
  private readonly writer: AtomicSnapshotWriter;
  private readonly loaded: Promise<void>;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeOrchestration: () => void;
  private readonly unsubscribeApprovals: () => void;
  private readonly approvals = new Map<string, ForwardedApproval>();
  private readonly switchingControl = new Set<string>();
  private readonly inputWrites = new Map<string, Set<Promise<unknown>>>();
  private readonly transcripts = new Map<string, string>();
  private readonly removeGuard: () => void;
  private readonly entries = new Map<string, Intent>();
  private readonly attached = new Set<string>();
  private readonly queuedMessages = new Set<string>();
  private pending?: Promise<void>;
  private scheduled = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryAt = 0;
  private closed = false;

  constructor(private readonly options: RemoteWorkerOptions) {
    if (options.terminalOutput) {
      this.terminalPublisher = new RemoteTerminalPublisher(options.collaboration, options.terminalOutput,
        () => this.terminalBindings());
    }
    const file = join(options.userData, 'collaboration', 'incoming.json');
    this.writer = new AtomicSnapshotWriter(() => file, { fileMode: 0o600, directoryMode: 0o700 });
    this.loaded = this.load(file);
    this.unsubscribe = options.collaboration.subscribe(() => this.schedule());
    this.unsubscribeOrchestration = options.orchestration.onEvent(event => {
      if (['question:asked', 'message:sent', 'worker:turn-stopped', 'worker:turn-resumed',
        'dispatch:observed', 'dispatch:permission', 'coordinator:heartbeat-timeout', 'coordinator:start-timeout',
        'coordinator:worker-exited', 'coordinator:dispatch-failed', 'dispatch:failed'].includes(event.reason)) this.schedule();
    });
    this.unsubscribeApprovals = options.orchestration.onWorkerApprovalChanged(approval => this.onLocalApproval(approval));
    options.orchestration.setRemoteInputControl(this);
    this.removeGuard = options.collaboration.guardTaskReceipts(command => this.guardReceipt(command));
    this.schedule();
  }

  private async load(file: string): Promise<void> {
    try {
      const value = JSON.parse(await readFile(file, 'utf8')) as { version?: number; intents?: Intent[] };
      if (value.version !== 1 || !Array.isArray(value.intents)) throw new Error('远端接单记录格式无效');
      for (const entry of value.intents) this.entries.set(entry.key, entry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  private scope() {
    const status = this.options.collaboration.getStatus();
    return !this.closed && status.account && status.deviceId ? {
      account: JSON.stringify([status.account.hubUrl, status.account.ownerId, status.deviceId]), deviceId: status.deviceId,
      connected: status.connected,
    } : undefined;
  }

  private current(entry: Intent): HubEntity | undefined {
    const scope = this.scope();
    if (!scope || scope.account !== entry.account) return undefined;
    return this.options.collaboration.getSnapshot()?.entities.task.find(task =>
      task.id === entry.taskId && task.attemptId === entry.attemptId &&
      task.targetDeviceId === scope.deviceId && typeof task.sourceDeviceId === 'string');
  }

  private terminalBindings() {
    const scope = this.scope();
    if (!scope?.connected) return [];
    const { collaboration, orchestration } = this.options;
    const bindings = [];
    for (const task of collaboration.getSnapshot()?.entities.task ?? []) {
      if (task.targetDeviceId !== scope.deviceId || typeof task.sourceDeviceId !== 'string' ||
          typeof task.attemptId !== 'string' || typeof task.remoteDispatchId !== 'string' ||
          task.stopRequested || task.releaseRequested || task.exitConfirmed ||
          ['stopped', 'released', 'rejected', 'failed'].includes(String(task.status)) ||
          collaboration.configuration.isProjectRevoked(String(task.projectId))) continue;
      const row = this.entries.get(digest(scope.account, task.id, task.attemptId));
      if (!row?.launch) continue;
      const ptyId = 'local-' + row.launch.terminalId;
      const dispatch = orchestration.store.getDispatchContext(task.remoteDispatchId);
      if (dispatch?.remoteWorkerKey !== row.key || dispatch.assigneePaneId !== ptyId) continue;
      const terminalId = toDaemonUuid(ptyId);
      if (task.dispatchTerminalId && task.dispatchTerminalId !== terminalId) continue;
      bindings.push({ ptyId, terminalId, taskId: task.id, attemptId: task.attemptId,
        dispatchId: task.remoteDispatchId, registered: task.dispatchTerminalId === terminalId });
    }
    return bindings;
  }

  private schedule(): void {
    if (this.closed) return;
    this.scheduled = true;
    if (this.pending) return;
    this.pending = this.loaded.then(async () => {
      while (!this.closed && this.scheduled) {
        this.scheduled = false;
        await this.advance();
        this.terminalPublisher?.synchronize();
      }
    }).catch(error => console.warn('[collaboration] Remote Worker could not be advanced:', error))
      .finally(() => { this.pending = undefined; if (this.scheduled) this.schedule(); });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.terminalPublisher?.close();
    this.unsubscribe();
    this.unsubscribeOrchestration();
    this.unsubscribeApprovals();
    this.options.orchestration.setRemoteInputControl(undefined);
    for (const approval of this.approvals.values()) clearTimeout(approval.timer);
    clearTimeout(this.retryTimer);
    this.removeGuard();
    await this.pending;
    this.writer.close();
  }

  private async save(row: Intent, update: Partial<Intent>): Promise<Intent> {
    const next = { ...row, ...update };
    const replacement = new Map(this.entries);
    replacement.set(next.key, next);
    await this.writer.write(() => JSON.stringify({ version: 1, intents: [...replacement.values()] }));
    this.entries.set(next.key, next);
    if (row.phase !== next.phase) {
      await this.options.checkpoint?.(next);
    }
    return next;
  }

  private async advance(): Promise<void> {
    const scope = this.scope();
    if (!scope) return;
    const tasks = this.options.collaboration.getSnapshot()?.entities.task ?? [];
    if (scope.connected) await this.synchronizeApprovals();
    for (const task of tasks) {
      if (this.closed || this.scope()?.account !== scope.account) break;
      if (task.targetDeviceId !== scope.deviceId || typeof task.sourceDeviceId !== 'string' ||
          typeof task.requestId !== 'string' || typeof task.attemptId !== 'string') continue;
      if (['released', 'stopped', 'rejected', 'failed'].includes(String(task.status))) continue;
      const key = digest(scope.account, task.id, task.attemptId);
      let entry = this.entries.get(key);
      const revoked = task.stopReason === 'authorization-revoked' ||
        this.options.collaboration.configuration.isProjectRevoked(String(task.projectId));
      if ((task.stopRequested || revoked) && task.receivedAt && !task.releaseRequested) {
        await this.stop(entry, task, revoked);
        continue;
      }
      if (task.releaseRequested) {
        if (scope.connected && entry) await this.release(entry, task);
        continue;
      }
      if (task.stopRequested || revoked) continue;
      if (scope.connected && entry && await this.reportControl(entry, task)) continue;
      if (!scope.connected) {
        if (entry?.phase === 'confirmed') await this.publishLocalMessages(entry, task);
        continue;
      }
      if (!entry && (task.status === 'offered' || task.status === 'received')) {
        entry = await this.save({
          key, account: scope.account, taskId: task.id, requestId: task.requestId, attemptId: task.attemptId, phase: 'intent',
        }, task.status === 'received' ? {
          phase: 'reconcile', failure: { code: 'MISSING_RECEIPT_EVIDENCE', message: '找不到本机接单记录。' },
        } : {});
      }
      if (entry) await this.process(entry);
    }
  }

  private paneIntent(ptyId: string) {
    const dispatch = this.options.orchestration.store.listDispatches().filter(row =>
      row.assigneePaneId === ptyId && row.remoteWorkerKey && !row.releasedAt).at(-1);
    const row = dispatch?.remoteWorkerKey ? this.entries.get(dispatch.remoteWorkerKey) : undefined;
    return dispatch ? { dispatch, row } : undefined;
  }

  hasEnded(dispatch: OrchestrationDispatchRecord): boolean {
    const row = dispatch.remoteWorkerKey && this.entries.get(dispatch.remoteWorkerKey);
    const task = row ? this.current(row) : undefined;
    return Boolean(!row || this.entries.get(row.key)?.stopConfirmed ||
      task && (task.stopRequested || task.releaseRequested || task.exitConfirmed ||
        ['stopped', 'released', 'rejected', 'failed'].includes(String(task.status))));
  }

  async canReportFromPane(dispatch: OrchestrationDispatchRecord, ptyId: string): Promise<boolean> {
    const row = dispatch.remoteWorkerKey && this.entries.get(dispatch.remoteWorkerKey);
    if (!row || !['possible', 'confirmed'].includes(row.phase) || dispatch.assigneePaneId !== ptyId) return false;
    const validTask = () => {
      const current = this.entries.get(row.key);
      const task = current && this.current(current);
      const handoff = current?.followup?.deliveredTo === dispatch.id &&
        current.followup.previous === current.localDispatchId && task?.remoteDispatchId === dispatch.id;
      return current && task && (handoff || this.sameWorker(current, dispatch) || this.matchesOriginalWorker(current, task, dispatch)) &&
        !task.stopRequested && !task.releaseRequested && !task.exitConfirmed &&
        ['received', 'running', 'reconcile'].includes(String(task.status)) &&
        (!task.remoteDispatchId || task.remoteDispatchId === dispatch.id) &&
        !this.options.collaboration.configuration.isProjectRevoked(String(task.projectId)) ? task : undefined;
    };
    const task = validTask();
    if (!task) return false;
    const grant = await this.authorization(row, task, false).catch(() => undefined);
    return Boolean(grant?.revision === row.bindingRevision && validTask());
  }

  private sameWorker(row: Intent, dispatch: OrchestrationDispatchRecord): boolean {
    return row.localDispatchId === dispatch.id && row.key === dispatch.remoteWorkerKey &&
      (row.processGeneration ?? 1) === (dispatch.processGeneration ?? 1);
  }

  private matchesOriginalWorker(row: Intent, task: HubEntity, dispatch: OrchestrationDispatchRecord): boolean {
    if (!row.launch || !row.localDispatchId) return false;
    if (dispatch.id !== row.localDispatchId || dispatch.remoteWorkerKey !== row.key) return false;
    if (task.remoteDispatchId && task.remoteDispatchId !== dispatch.id) return false;
    if (dispatch.assigneePaneId !== 'local-' + row.launch.terminalId) return false;
    if (!dispatch.worktreePath || !sameProjectPath(dispatch.worktreePath, row.launch.worktreePath)) return false;
    return (dispatch.processGeneration ?? 1) >= (row.processGeneration ?? 1);
  }

  private hasAcceptedWorkerDone(dispatch: OrchestrationDispatchRecord): boolean {
    const messages = this.options.orchestration.store.listMessages({ runId: dispatch.runId, limit: Number.MAX_SAFE_INTEGER });
    for (const message of messages) {
      if (message.lifecycleRejectedReason || message.type !== 'worker_done' || !message.payload) continue;
      try {
        const info = JSON.parse(message.payload) as { dispatchId?: string; taskId?: string; outcome?: string };
        if (info.dispatchId === dispatch.id && info.taskId === dispatch.taskId &&
            typeof info.outcome === 'string' && ['completed', 'failed', 'blocked', 'escalated'].includes(info.outcome)) {
          return true;
        }
      } catch {
        continue;
      }
    }
    return false;
  }

  getPaneControl(ptyId: string) {
    const pane = this.paneIntent(ptyId);
    if (!pane) return { remote: false, takenOver: false, epoch: 0, transcribing: false };
    return { remote: true, takenOver: pane.row?.takenOver === true, epoch: pane.row?.controlEpoch ?? 0,
      transcribing: [...this.transcripts.values()].includes(ptyId) };
  }

  beginTranscript(ptyId: string, id: string): boolean {
    if (!this.getPaneControl(ptyId).remote) return false;
    if (!this.switchingControl.has(ptyId)) this.transcripts.set(id, ptyId);
    return true;
  }

  finishTranscript(id: string): void {
    this.transcripts.delete(id);
  }

  clearTranscripts(senderId: number): void {
    for (const id of this.transcripts.keys()) {
      if (id.startsWith(senderId + ':')) this.finishTranscript(id);
    }
  }

  private async guardedWrite(ptyId: string, data: string, writer: PtyWriteFn) {
    const results = this.inputWrites.get(ptyId) ?? new Set<Promise<unknown>>();
    this.inputWrites.set(ptyId, results);
    const pending = Promise.resolve(writer(ptyId, data));
    results.add(pending);
    try { return await pending; }
    finally {
      results.delete(pending);
      if (results.size === 0) this.inputWrites.delete(ptyId);
    }
  }

  guardAutomaticPtyWriter(ptyId: string, writer: PtyWriteFn): PtyWriteFn {
    const captured = this.getPaneControl(ptyId);
    return (target, data) => {
      const current = this.getPaneControl(target);
      if (!captured.remote && !current.remote) return writer(target, data);
      if (target !== ptyId || this.switchingControl.has(target) || !captured.remote || !current.remote ||
          current.epoch !== captured.epoch || captured.takenOver || current.takenOver) {
        return { ok: false, error: '自动输入已失效或 B 已接管' };
      }
      const pane = this.paneIntent(target);
      const task = pane?.row && this.current(pane.row);
      if (!task || task.stopRequested || task.releaseRequested ||
          Number(task.controlEpoch ?? 0) !== current.epoch || task.takenOver ||
          this.options.collaboration.configuration.isProjectRevoked(String(task.projectId))) {
        return { ok: false, error: '远端执行已停止或授权已撤销' };
      }
      return this.guardedWrite(target, data, writer);
    };
  }

  manualPtyInput(ptyId: string, data: string, writer: PtyWriteFn) {
    const control = this.getPaneControl(ptyId);
    if (!control.remote) return writer(ptyId, data);
    const pane = this.paneIntent(ptyId);
    const task = pane?.row && this.current(pane.row);
    if (!control.takenOver || this.switchingControl.has(ptyId) || !task || task.stopRequested || task.releaseRequested ||
        ['stopped','released','failed','rejected'].includes(String(task.status)) ||
        this.options.collaboration.configuration.isProjectRevoked(String(task.projectId))) {
      return { ok: false, error: '需要先接管' };
    }
    return this.guardedWrite(ptyId, data, writer);
  }

  async setTakeover(ptyId: string, takenOver: boolean) {
    await this.loaded;
    if (!takenOver && this.getPaneControl(ptyId).transcribing) throw new Error('请等待语音转写完成或取消后再交还。');
    if (this.switchingControl.has(ptyId)) throw new Error('控制权正在交接。');
    this.switchingControl.add(ptyId);
    try {
      await Promise.allSettled([...(this.inputWrites.get(ptyId) ?? [])]);
      await this.pending;
      const pane = this.paneIntent(ptyId);
      const row = pane?.row;
      const task = row && this.current(row);
      if (!pane || !row || !task || !this.scope()?.connected || task.remoteDispatchId !== pane.dispatch.id ||
          task.stopRequested || task.releaseRequested || !['running','snapshot-ready','reconcile'].includes(String(task.status))) {
        throw new Error('无法核对当前远端执行。');
      }
      const grant = this.options.collaboration.configuration.getProjectGrant(String(task.projectId));
      if (!grant?.authorized || grant.revision !== row.bindingRevision) throw new Error('项目授权已变化。');
      if (Boolean(row.takenOver) === takenOver) return this.getPaneControl(ptyId);
      const epoch = Math.max(row.controlEpoch ?? 0, Number(task.controlEpoch ?? 0)) + 1;
      await this.save(row, { takenOver, controlEpoch: epoch });
      this.schedule();
      return this.getPaneControl(ptyId);
    } finally { this.switchingControl.delete(ptyId); }
  }

  private async reportControl(row: Intent, task: HubEntity): Promise<boolean> {
    if ((row.controlEpoch ?? 0) <= Number(task.controlEpoch ?? 0)) return false;
    if (typeof task.remoteDispatchId !== 'string' || !row.bindingRevision) return true;
    await this.options.collaboration.send('task.event', {
      taskId: row.taskId, attemptId: row.attemptId, status: 'running',
      dispatchControl: { dispatchId: task.remoteDispatchId, bindingRevision: row.bindingRevision,
        controlEpoch: row.controlEpoch, takenOver: row.takenOver },
    }, 'ctl:' + digest(row.key, String(row.controlEpoch)));
    return true;
  }

  private onLocalApproval(approval: WorkerApprovalPayload): void {
    if (!this.options.orchestration.store.getDispatchContext(approval.dispatchId)?.remoteWorkerKey) return;
    if (approval.status === 'pending') {
      const deadlineAt = Date.parse(approval.createdAt) + 100_000;
      const timer = setTimeout(() => this.schedule(), Math.max(0, deadlineAt - Date.now()));
      timer.unref?.();
      this.approvals.set(approval.approvalId, { approval, deadlineAt, timer });
    }
    this.schedule();
  }

  private async synchronizeApprovals(): Promise<void> {
    const { collaboration, orchestration } = this.options;
    const snapshot = collaboration.getSnapshot();
    for (const [id, forwarded] of this.approvals) {
      const local = orchestration.getLocalWorkerApproval(id);
      const dispatch = orchestration.store.getDispatchContext(forwarded.approval.dispatchId);
      const entry = dispatch?.remoteWorkerKey ? this.entries.get(dispatch.remoteWorkerKey) : undefined;
      const task = entry ? this.current(entry) : undefined;
      const grant = task ? collaboration.configuration.getProjectGrant(String(task.projectId)) : undefined;
      const wire = snapshot?.entities.approval.find(approval => approval.id === id);
      const matches = task && dispatch && task.remoteDispatchId === dispatch.id && task.status === 'running' &&
        !task.stopRequested && !task.releaseRequested && !task.takenOver && grant?.authorized &&
        grant.allowOriginApproval === true && grant.revision === entry?.bindingRevision;
      const epoch = entry?.controlEpoch ?? 0;
      if (!matches || entry?.takenOver || epoch !== Number(task?.controlEpoch ?? 0) ||
          !local || local.status !== 'pending' || forwarded.deadlineAt <= Date.now() || wire?.invalidated) {
        if (forwarded.published && !wire?.invalidated) {
          const decision = local?.status === 'approved' ? 'allow' : local?.status === 'denied' ? 'deny' : 'withdraw';
          await collaboration.send('approval.observed', { approvalId: id, decision }).catch(() => undefined);
        }
        clearTimeout(forwarded.timer);
        this.approvals.delete(id);
        continue;
      }
      if (!forwarded.published) {
        const sent = await collaboration.send('approval.request', {
          approvalId: id, taskId: task.id, attemptId: task.attemptId, dispatchId: dispatch.id,
          bindingRevision: grant.revision, controlEpoch: epoch, deadlineAt: forwarded.deadlineAt,
          tool: local.toolName, description: local.message?.slice(0, 1000) ?? local.toolName, supported: true,
        }).catch(() => undefined);
        forwarded.published = sent?.status === 'sent';
        continue;
      }
      if (wire?.decision !== 'allow' && wire?.decision !== 'deny') continue;
      if (wire.attemptId !== task.attemptId || wire.dispatchId !== dispatch.id ||
          wire.bindingRevision !== grant.revision || wire.controlEpoch !== epoch) continue;
      const input = { id, dispatchId: dispatch.id, from: 'remote-origin' };
      if (wire.decision === 'allow') orchestration.approve(input);
      else orchestration.deny(input);
    }
  }

  private async stop(row: Intent | undefined, task: HubEntity, revoked: boolean): Promise<void> {
    const collaboration = this.options.collaboration;
    let confirmed = row?.stopConfirmed || false;
    if (!confirmed && row) {
      const reason = revoked ? '授权已撤销' : '发起设备请求停止';
      if (!row.launch && (row.phase === 'intent' || row.phase === 'received')) confirmed = true;
      else {
        const result = await this.workerStopExact(row.attemptId, reason, revoked).catch(() => undefined);
        confirmed = result?.status === 'stopped';
      }
      if (confirmed) await this.save(row, { stopConfirmed: true });
    }
    if (!task.stopRequested || !this.scope()?.connected || !confirmed && task.status === 'stop-unconfirmed') return;
    const status = confirmed ? 'stopped' : 'stop-unconfirmed';
    await collaboration.send('task.event', {
      taskId: task.id, attemptId: task.attemptId, status, ...(confirmed ? { exitConfirmed: true } : {}),
    }, 'stop-event:' + digest(task.id, String(task.attemptId), status));
  }

  private async authorization(row: Intent, task: HubEntity, capacity: boolean): Promise<ProjectAuthorization> {
    const { collaboration, orchestration } = this.options;
    const local = collaboration.configuration.getDeviceConfig();
    const snapshot = collaboration.getSnapshot();
    const device = snapshot?.entities.device.find(d => d.id === task.targetDeviceId);
    if (!local?.acceptingTasks || device?.revoked || device?.acceptingTasks !== true) {
      throw new Refusal('TARGET_NOT_ACCEPTING_TASKS', '执行设备当前未开启接单。');
    }
    if (!local.agents.some(a => a.agentId === task.agentId && a.available)) {
      throw new Refusal('AGENT_UNAVAILABLE', '批准的 Agent 在执行设备上已不可用。');
    }
    const grant = await collaboration.configuration.resolveProject(String(task.projectId)).catch(() => {
      throw new Refusal('PROJECT_NOT_AUTHORIZED', '执行设备上的仓库授权已失效。');
    });
    if (!grant.allowRemotePush) throw new Refusal('REMOTE_PUSH_NOT_ALLOWED', '执行设备未授权成果分支推送。');
    const binding = snapshot?.entities.binding.find(binding => binding.projectId === task.projectId &&
      binding.deviceId === task.targetDeviceId);
    if (binding?.state !== 'ready' || binding.bindingRevision !== grant.revision) {
      throw new Refusal('BINDING_REVISION_CONFLICT', '当前项目授权代次与 Hub 不一致。');
    }
    if (capacity && orchestration.store.listDispatches().filter(isActiveLocalDispatch)
      .filter(dispatch => dispatch.remoteWorkerKey !== row.key).length >= local.maxConcurrency) {
      throw new Refusal('LOCAL_CAPACITY', '执行设备的本机 Worker 已满额。');
    }
    return grant;
  }

  private async guardReceipt(command: HubCommand): Promise<boolean> {
    const entry = [...this.entries.values()].find(row => row.taskId === command.payload.taskId &&
      row.attemptId === command.payload.attemptId && row.account === this.scope()?.account);
    if (!entry) return true;
    const task = this.current(entry);
    if (!task || task.stopRequested || task.releaseRequested || task.status !== 'offered' || entry.phase !== 'intent') return false;
    const grant = await this.authorization(entry, task, true).catch(() => undefined);
    return grant?.revision === command.payload.bindingRevision && this.current(entry)?.status === 'offered' &&
      this.current(entry)?.stopRequested !== true;
  }

  private evidence(error: unknown, code: string, fallback: string): Failure {
    return {
      code: error instanceof Refusal ? error.code : code,
      message: remoteErrorMessage(error, fallback, text => this.options.orchestration.store.redactDispatchCredentials(text)),
    };
  }

  private async process(row: Intent): Promise<void> {
    const task = this.current(row);
    if (!task || task.stopRequested || task.releaseRequested) return;
    const launch = row.launch;
    if (row.phase === 'reconcile' && launch && row.localDispatchId && !row.followup &&
        row.failure?.code === 'UNKNOWN_ACCEPTANCE' && !task.exitConfirmed) {
      const dispatch = this.options.orchestration.store.getDispatchContext(row.localDispatchId);
      if (dispatch && this.matchesOriginalWorker(row, task, dispatch)) {
        const completedDone = dispatch.status === 'completed' && this.hasAcceptedWorkerDone(dispatch) &&
          await this.worktreeExists(launch.worktreePath).catch(() => false);
        const liveObserved = dispatch.status === 'dispatched' &&
          ['observed', 'queued', 'permission'].includes(dispatch.startObservation ?? '') &&
          (dispatch.processGeneration ?? 1) > (row.processGeneration ?? 1);
        if (completedDone || liveObserved) {
          const terminal = completedDone
            ? 'completed'
            : await this.options.recoverPty(launch.terminalId, launch.worktreePath, String(task.agentId))
                .catch(() => 'unknown');
          if (terminal === 'completed' || terminal === 'alive') {
            const grant = await this.authorization(row, task, false).catch(() => undefined);
            const current = this.current(row);
            if (grant?.revision === row.bindingRevision && current &&
                !current.stopRequested && !current.releaseRequested && !current.exitConfirmed) {
              if (terminal === 'alive') this.attached.add(row.key);
              row = await this.save(row, {
                phase: 'confirmed',
                failure: undefined,
                processGeneration: Math.max(row.processGeneration ?? 1, dispatch.processGeneration ?? 1),
              });
            }
          }
        }
      }
    }
    if ((row.phase === 'possible' || row.phase === 'confirmed') && launch && row.localDispatchId) {
      const dispatch = this.options.orchestration.store.getDispatchContext(row.localDispatchId);
      const completedDone = Boolean(
        dispatch && dispatch.status === 'completed' && this.hasAcceptedWorkerDone(dispatch) &&
        await this.worktreeExists(launch.worktreePath).catch(() => false),
      );
      if (dispatch && this.matchesOriginalWorker(row, task, dispatch) &&
          (dispatch.processGeneration ?? 1) > (row.processGeneration ?? 1)) {
        const canAdvance = completedDone || this.attached.has(row.key) ||
          (await this.options.recoverPty(launch.terminalId, launch.worktreePath, String(task.agentId))
            .catch(() => 'unknown')) === 'alive';
        if (canAdvance) {
          if (!completedDone) this.attached.add(row.key);
          const grant = row.phase === 'possible'
            ? await this.authorization(row, task, false).catch(() => undefined)
            : undefined;
          if (row.phase === 'confirmed' || grant?.revision === row.bindingRevision) {
            // Original Worker advanced its turn generation monotonically on the same pane/worktree.
            row = await this.save(row, { processGeneration: dispatch.processGeneration });
          }
        }
      }
      if (!dispatch || !this.sameWorker(row, dispatch) ||
          (task.remoteDispatchId && task.remoteDispatchId !== dispatch.id)) {
        if (row.followup && row.phase === 'confirmed') await this.deliverFollowup(row, task);
        else await this.reconcile(row, '无法复核原 Worker 的执行身份。');
        return;
      }
      const failed = dispatch.status === 'failed' || dispatch.status === 'circuit_broken';
      const failureReason = dispatch.lastFailureReason;
      const failureDetail = dispatch.failureSummary || row.failure?.message || failureReason;
      if (!completedDone && (!this.attached.has(row.key) || failed)) {
        let terminal: Awaited<ReturnType<RemoteWorkerOptions['recoverPty']>>;
        try {
          terminal = await this.options.recoverPty(launch.terminalId, launch.worktreePath, String(task.agentId));
        } catch (error) {
          await this.reconcile(row, '无法复核原 Worker 窗格。', error);
          return;
        }
        if (terminal !== 'alive') {
          if (terminal === 'exited' && failed) {
            const failure = this.evidence(failureDetail, 'WORKER_EXITED', '远端 Worker 已退出，成果未发布。');
            await this.publish(await this.save(row, { phase: 'failed', failure }), task);
          } else {
            await this.reconcile(row, '无法复核原 Worker 窗格。', failureDetail);
          }
          return;
        }
        this.attached.add(row.key);
      }
      if (dispatch.status === 'failed' && failureReason?.startsWith(DISPATCH_HEARTBEAT_TIMEOUT_ERROR)) {
        if (row.phase !== 'possible' || row.failure?.code !== DISPATCH_HEARTBEAT_TIMEOUT_ERROR) {
          row = await this.save(row, { phase: 'possible',
            failure: this.evidence(failureReason, DISPATCH_HEARTBEAT_TIMEOUT_ERROR, '远端 Worker 心跳超时。') });
        }
        await this.publish(row, task);
        return;
      }
      if (failed) {
        await this.reconcile(row, '远端 Worker 未能继续，尚未确认退出。', failureDetail);
        return;
      }
      if (row.phase === 'possible') {
        if (!completedDone &&
            (!dispatch.promptSentAt || !['observed', 'queued', 'permission'].includes(dispatch.startObservation ?? ''))) {
          await this.publish(row, task);
          return;
        }
        const grant = await this.authorization(row, task, false).catch(() => undefined);
        if (grant?.revision !== row.bindingRevision) return;
        row = await this.save(row, { phase: 'confirmed', failure: undefined });
      }
      if (task.status === 'received' || task.status === 'reconcile') {
        await this.publish(row, task);
        if (task.status !== 'reconcile' || !row.followup &&
            !(task.pendingFollowups as RemoteFollowup[] | undefined)?.some(item =>
              item.reworkAttemptId === row.attemptId && !item.delivered)) return;
      }
    }
    if (row.phase === 'confirmed' && task.remoteDispatchId) {
      await this.publishInputPrompt(row, task);
      if (!await this.publishLocalMessages(row, task)) return;
      const hasSupplement = (task.pendingFollowups as RemoteFollowup[] | undefined)?.some(
        item => item.reworkAttemptId === row.attemptId && !item.delivered && item.text.trim());
      if (row.followup || hasSupplement) await this.deliverFollowup(row, task);
      else await this.advancePublication(row, task);
      return;
    }
    if (row.phase === 'confirmed' || row.phase === 'reconcile' || row.phase === 'rejected' || row.phase === 'failed') {
      await this.publish(row, task);
      return;
    }

    if (row.phase === 'intent') {
      try {
        if (task.status === 'offered') {
          const grant = await this.authorization(row, task, true);
          if (grant.revision !== row.bindingRevision) {
            const base = String(task.baseCommit);
            if (!/^[a-f0-9]{40}$/.test(base) ||
                (await runNetworkGitCommand(['fetch', '--no-tags', 'origin', base], { cwd: grant.mount.path })
                  .catch(() => undefined))?.exitCode !== 0 ||
                (await runGitCommand(['cat-file', '-e', base + '^{commit}'], { cwd: grant.mount.path, readOnly: true })).exitCode !== 0) {
              throw new Refusal('BASE_COMMIT_UNAVAILABLE', '共享仓库的 origin 无法提供批准的基线提交。');
            }
            row = await this.save(row, { bindingRevision: grant.revision });
          }
          const now = this.current(row);
          if (now?.status !== 'offered' || now.stopRequested || now.releaseRequested) return;
          const result = await this.options.collaboration.send('task.receipt', {
            taskId: row.taskId, attemptId: row.attemptId, bindingRevision: row.bindingRevision,
          }, 'r:' + row.taskId + ':' + row.attemptId);
          if (result.status !== 'sent' || result.value.status !== 'received') return;
        } else if (task.status !== 'received' || task.bindingRevision !== row.bindingRevision) {
          await this.reconcile(row, 'Hub 回执与本机接单证据不符。');
          return;
        }
        row = await this.save(row, { phase: 'received' });
      } catch (error) {
        if (error instanceof HubHttpError) return;
        const now = this.current(row);
        if (now?.status === 'offered' && !now.stopRequested) {
          const failure = this.evidence(error, 'WORKER_START_FAILED', '执行设备未能接单。');
          await this.publish(await this.save(row, { phase: 'rejected', failure }), now);
        }
        return;
      }
    }
    const latest = this.current(row);
    if (!latest || latest.status === 'offered' || latest.stopRequested || latest.releaseRequested) return;
    try {
      const grant = await this.authorization(row, latest, row.phase !== 'bound');
      if (row.bindingRevision !== grant.revision) throw new Refusal('BINDING_REVISION_CONFLICT', '项目授权已更新。');
      if (row.phase === 'received') {
        row = await this.save(row, { phase: 'launching', launch: launchKey(row, grant.mount.path, String(latest.baseCommit)) });
      }
      if (!this.current(row) || this.current(row)?.stopRequested || this.current(row)?.releaseRequested) return;
      if (row.phase === 'launching') row = await this.ensureLaunch(row, latest, grant);
      if (row.phase !== 'bound' || !row.launch || !row.localDispatchId) return;
      const terminal = await this.options.recoverPty(row.launch.terminalId, row.launch.worktreePath, String(latest.agentId));
      if (terminal !== 'alive' || !this.options.orchestration.store.getDispatchContext(row.localDispatchId)) {
        await this.reconcile(row, '无法复核已绑定的 Worker 窗格。');
        return;
      }
      const valid = this.current(row);
      if (!valid || valid.stopRequested || valid.releaseRequested) return;
      row = await this.save(row, { phase: 'possible' });
      if (this.closed || !this.current(row) || this.current(row)?.stopRequested || this.current(row)?.releaseRequested) return;
      const result = await this.options.orchestration.injectRemoteWorker(row.localDispatchId!, String(latest.role));
      this.attached.add(row.key);
      if (result.ok && !result.promptDeferred && ['observed', 'queued', 'permission'].includes(result.startObservation)) {
        row = await this.save(row, { phase: 'confirmed' });
      } else {
        const failure = this.evidence(result.ok ? result.observationReason : result.error, 'UNKNOWN_ACCEPTANCE',
          result.ok && !result.promptDeferred ? '提示词已写入，未确认 Codex 开跑。' : '无法确认 Worker 的提示词已送达。');
        row = await this.save(row, { failure });
      }
      await this.publish(row, latest);
    } catch (error) {
      if (row.phase === 'received' || row.phase === 'launching' && row.launch && await this.noLaunchEvidence(row, latest)) {
        const failure = this.evidence(error, 'WORKER_START_FAILED', '执行设备未能启动指定 Worker。');
        await this.publish(await this.save(row, { phase: 'failed', failure }), latest);
      } else {
        await this.reconcile(row, '无法确认 Worker 的启动或送达状态。', error);
      }
    }
  }

  private async publishInputPrompt(row: Intent, task: HubEntity): Promise<void> {
    if (task.status !== 'running' || typeof task.remoteDispatchId !== 'string') return;
    const { orchestration, collaboration } = this.options;
    const dispatch = orchestration.store.getDispatchContext(task.remoteDispatchId);
    if (!dispatch || dispatch.remoteWorkerKey !== row.key) return;
    const generation = dispatch.processGeneration ?? 1;
    let summary: string | null = null;
    if (dispatch.stage === 'waiting_input' && dispatch.turnStopReportedGeneration === generation) {
      const message = orchestration.store.getMessageById(`msg_stop_${dispatch.id}_g${generation}`);
      const payload = JSON.parse(message?.payload || '{}') as { terminalTail?: string };
      const clean = orchestration.store.redactDispatchCredentials(payload.terminalTail ?? '').trim();
      summary = Array.from(clean).slice(-500).join('') || 'Worker 正在等待本机输入。';
    }
    if (summary === (task.dispatchInputPrompt ?? null)) return;
    await collaboration.send('task.event', {
      taskId: row.taskId, attemptId: row.attemptId, status: 'running',
      remoteDispatchId: dispatch.id, dispatchInputPrompt: summary,
    }, 'input:' + digest(row.key, dispatch.id, String(generation), summary ?? '')).catch(() => undefined);
  }

  private async publishLocalMessages(row: Intent, task: HubEntity): Promise<boolean> {
    const dispatchId = task.remoteDispatchId;
    if (typeof dispatchId !== 'string') return false;
    const { orchestration, collaboration } = this.options;
    const dispatch = orchestration.store.getDispatchContext(dispatchId);
    if (dispatch?.remoteWorkerKey !== row.key) return false;
    const confirmed = new Set((task.dispatchMessages as RemoteWorkerMessage[] | undefined)?.map(message => message.id));
    const messages = orchestration.store.listMessages({ runId: dispatch.runId, limit: Number.MAX_SAFE_INTEGER });
    let ready = true;
    for (const message of messages) {
      if (message.lifecycleRejectedReason || confirmed.has(message.id) || !message.payload) continue;
      if (message.type !== 'question' && message.type !== 'worker_done') continue;
      const info = JSON.parse(message.payload) as { dispatchId?: string; options?: string[]; outcome?: string };
      if (info.dispatchId !== dispatchId) continue;
      const requestId = 'm:' + digest(row.key, message.id);
      if (this.queuedMessages.has(requestId)) continue;
      orchestration.store.flushRemoteDispatch();
      const wire: RemoteWorkerMessage = {
        id: message.id, kind: message.type === 'question' ? 'question' : 'report',
        text: [...(message.body.trim() || message.subject)].slice(0, 12000).join(''),
        ...(info.options ? { options: info.options.slice(0, 20).map(option => [...option].slice(0, 1000).join('')) } : {}),
        ...(info.outcome ? { outcome: info.outcome } : {}),
      };
      const result = await collaboration.send('task.event', {
        taskId: row.taskId, attemptId: row.attemptId, status: 'running', remoteDispatchId: dispatchId, dispatchMessage: wire,
      }, requestId);
      if (result.status !== 'sent') ready = false;
      else this.queuedMessages.add(requestId);
    }
    return ready;
  }

  private async deliverFollowup(row: Intent, task: HubEntity): Promise<void> {
    const followups = (task.pendingFollowups as RemoteFollowup[] | undefined) ?? [];
    if (row.followup) {
      const saved = row.followup;
      if (followups.some(item => item.id === saved.id && item.delivered)) {
        const currentWorker = saved.deliveredTo && this.options.orchestration.store.getDispatchContext(saved.deliveredTo);
        row = await this.save(row, { followup: undefined, localDispatchId: saved.deliveredTo,
          processGeneration: currentWorker ? currentWorker.processGeneration : undefined });
      } else if (!saved.deliveredTo) {
        await this.reconcile(row, '补充送达不确定，请在执行设备核对。');
        return;
      } else {
        await this.acknowledgeFollowup(row, saved);
        return;
      }
    }
    if (task.status !== 'running' && task.status !== 'snapshot-ready') return;
    const followup = followups.find(item => item.reworkAttemptId === row.attemptId && !item.delivered && item.text.trim() &&
      (item.controlEpoch ?? 0) === (row.controlEpoch ?? 0));
    if (!followup || typeof task.remoteDispatchId !== 'string' || row.takenOver) return;
    const { orchestration } = this.options;
    const dispatch = orchestration.store.getDispatchContext(task.remoteDispatchId);
    if (dispatch?.remoteWorkerKey !== row.key) return;
    const previous = dispatch.id;
    row = await this.save(row, { followup: { id: followup.id, previous } });
    const current = this.current(row);
    if (!current || current.stopRequested || current.releaseRequested || current.remoteDispatchId !== previous ||
        this.options.collaboration.configuration.isProjectRevoked(String(current.projectId))) return;
    let deliveredTo = previous;
    try {
      if (followup.replyTo) {
        if (orchestration.store.getQuestion(followup.replyTo)?.dispatchId !== previous) {
          throw new Error('Question does not belong to this Worker');
        }
        orchestration.reply({ id: followup.replyTo, body: followup.text, from: `run:${dispatch.runId}` });
      } else {
        const result = await orchestration.messageWorkerByRole(`run:${dispatch.runId}`, {
          role: previous, message: followup.text,
        });
        deliveredTo = result.dispatch.id;
      }
      orchestration.store.flushRemoteDispatch();
    } catch (error) {
      await this.reconcile(row, '补充送达不确定，请在执行设备核对。', error);
      return;
    }
    const checkpoint = { id: followup.id, previous, deliveredTo };
    row = await this.save(row, { followup: checkpoint });
    await this.acknowledgeFollowup(row, checkpoint);
  }

  private async acknowledgeFollowup(row: Intent, followup: NonNullable<Intent['followup']>): Promise<void> {
    const { id, previous, deliveredTo } = followup;
    const current = this.current(row);
    if (!current || current.stopRequested || current.releaseRequested || current.remoteDispatchId !== previous || !deliveredTo) return;
    await this.options.collaboration.send('task.event', {
      taskId: row.taskId, attemptId: row.attemptId, status: 'running', deliveredFollowupIds: [id],
      remoteDispatchId: deliveredTo, ...(deliveredTo !== previous ? { previousRemoteDispatchId: previous } : {}),
    }, 'f:' + digest(row.key, id));
  }

  private async release(row: Intent, task: HubEntity): Promise<void> {
    if (!task.releaseRequested || !row.launch) return;
    const { collaboration, orchestration } = this.options;
    let residualBranches = row.releaseResult;
    if (!residualBranches) {
      const stopped = await this.workerStopExact(row.attemptId);
      if (stopped.status !== 'stopped') return;
      const cleaned = await orchestration.workerRelease({ dispatchId: stopped.dispatch.id, force: true });
      if (cleaned.worktreeError) throw new Error(cleaned.worktreeError);
      const known = new Set((task.snapshots as RemoteSnapshot[] | undefined)?.map(result => result.branch));
      if (row.publication?.snapshot) known.add(row.publication.snapshot.branch);
      const grant = await collaboration.configuration.resolveProject(String(task.projectId)).catch(() => undefined);
      residualBranches = grant?.allowRemotePush
        ? await verifyPushOrigin(grant.mount.path, grant.mount.canonicalUrl)
          .then(() => deleteResultBranches(grant.mount.path, row.requestId, [...known])).catch(() => [...known])
        : [...known];
      row = await this.save(row, { releaseResult: residualBranches });
    }
    await collaboration.send('task.event', {
      taskId: row.taskId, attemptId: row.attemptId, status: 'released', exitConfirmed: true, residualBranches,
    }, 'x:' + digest(row.key));
  }

  listPublicationFailures(): Array<{ taskId: string; attemptId: string; message: string }> {
    return [...this.entries.values()].flatMap(row => row.publication?.error && this.current(row)?.status === 'running'
      ? [{ taskId: row.taskId, attemptId: row.attemptId, message: row.publication.error.message }] : []);
  }

  async retryPublication(taskId: string, attemptId: string): Promise<void> {
    await this.loaded;
    await this.pending;
    const row = [...this.entries.values()].find(item => item.taskId === taskId && item.attemptId === attemptId && this.current(item));
    if (!row?.publication?.error) throw new Error('没有可重试的成果推送。');
    await this.save(row, { publication: { ...row.publication, retryAt: 0 } });
    this.schedule();
  }

  private async advancePublication(row: Intent, task: HubEntity): Promise<void> {
    const { orchestration, collaboration } = this.options;
    const dispatch = orchestration.store.getDispatchContext(String(task.remoteDispatchId));
    if (task.status !== 'running' || dispatch?.remoteWorkerKey !== row.key ||
        dispatch.status !== 'completed' || !dispatch.worktreePath) return;
    const previous = row.publication?.dispatchId === dispatch.id ? row.publication : undefined;
    if (previous && previous.retryAt > Date.now()) {
      const wait = previous.retryAt - Date.now();
      if (!this.retryTimer || this.retryAt > previous.retryAt) {
        clearTimeout(this.retryTimer);
        this.retryAt = previous.retryAt;
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          this.schedule();
        }, wait);
        this.retryTimer.unref?.();
      }
      return;
    }
    const publication = previous ?? { dispatchId: dispatch.id, failures: 0, retryAt: 0 };
    let { snapshot } = publication;
    try {
      const grant = await collaboration.configuration.resolveProject(String(task.projectId));
      if (!grant.allowRemotePush || grant.revision !== row.bindingRevision) {
        throw new Error('成果推送授权已撤销或绑定代次已变化。');
      }
      const project = collaboration.getSnapshot()?.entities.project.find(p => p.id === task.projectId);
      if (!project) throw new Error('共享项目已不可用。');
      const mount = await inspectProjectMount(project, dispatch.worktreePath);
      if (!sameProjectPath(mount.commonDirectory, grant.mount.commonDirectory)) {
        throw new Error('Worker worktree 已离开授权的仓库。');
      }
      await verifyPushOrigin(dispatch.worktreePath, grant.mount.canonicalUrl);
      if (!snapshot) {
        const captured = await captureWorkerSnapshotOid(dispatch.worktreePath);
        if (!captured.snapshotOid) throw new Error('无法生成可送达的 Worker snapshot。');
        const baseCommit = String(task.baseCommit);
        await verifyResultAncestry(dispatch.worktreePath, baseCommit, captured.snapshotOid);
        snapshot = { snapshotOid: captured.snapshotOid, baseCommit,
          branch: await resultBranch(dispatch.worktreePath, row.requestId, captured.snapshotOid) };
        row = await this.save(row, { publication: { ...publication, snapshot } });
      }
      const current = this.current(row);
      if (!current || current.status !== 'running' || current.stopRequested || current.releaseRequested ||
          collaboration.configuration.isProjectRevoked(String(current.projectId)) ||
          current.remoteDispatchId !== dispatch.id || !this.scope()?.connected) return;
      if (!publication.pushed) {
        await publishResult(dispatch.worktreePath, snapshot);
        await this.save(row, { publication: { ...publication, snapshot, pushed: true, error: undefined, retryAt: 0 } });
      }
    } catch (error) {
      const attempts = publication.failures + 1;
      const lastAttemptAt = Date.now();
      const failure = { ...this.evidence(error, 'DELIVERY_FAILED', '成果推送失败。'), attempts, lastAttemptAt };
      const retryAt = lastAttemptAt + Math.min(60_000, 1_000 * 2 ** Math.min(6, attempts));
      await this.save(row, { publication: { dispatchId: dispatch.id, snapshot, error: failure, failures: attempts, retryAt } });
      await collaboration.send('task.event', {
        taskId: row.taskId, attemptId: row.attemptId, status: 'running', deliveryError: failure,
      }, 'p-error:' + digest(row.key, dispatch.id, String(attempts))).catch(() => undefined);
      this.scheduled = true;
      return;
    }
    await collaboration.send('task.event', { taskId: row.taskId, attemptId: row.attemptId, status: 'snapshot-ready', ...snapshot },
      'p:' + digest(row.key, dispatch.id, snapshot.snapshotOid));
  }

  async workerStopExact(attemptId: string, reason = '远端任务已请求释放', allowOffline = false) {
    await this.loaded;
    const { orchestration } = this.options;
    const row = [...this.entries.values()].find(item => item.attemptId === attemptId && this.current(item));
    const task = row && this.current(row);
    if (!row || !task || !row.launch || !row.localDispatchId || !allowOffline && !this.scope()?.connected) {
      return { status: 'ended' as const, message: '原执行已结束' };
    }
    const terminal = await this.options.recoverPty(row.launch.terminalId, row.launch.worktreePath, String(task.agentId));
    if (terminal === 'missing') return { status: 'reconcile' as const };
    return orchestration.stopRemoteWorkerLineage(row.key,
      () => (allowOffline || this.scope()?.connected === true) && Boolean(this.current(row)), reason);
  }

  private async worktreeExists(path: string): Promise<boolean> {
    try { await lstat(path); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  }

  private async noLaunchEvidence(row: Intent, task: HubEntity): Promise<boolean> {
    const launch = row.launch!;
    const kind = await this.options.recoverPty(launch.terminalId, launch.worktreePath, String(task.agentId))
      .catch(() => 'unknown');
    return kind === 'missing' && !await this.worktreeExists(launch.worktreePath).catch(() => true);
  }

  private async ensureLaunch(row: Intent, task: HubEntity, grant: ProjectAuthorization): Promise<Intent> {
    const launch = row.launch!;
    const { orchestration } = this.options;
    const existing = orchestration.store.listDispatches().find(d => d.remoteWorkerKey === launch.key);
    if (existing) return this.save(row, { phase: 'bound', localDispatchId: existing.id, processGeneration: existing.processGeneration ?? 1 });
    if (!await this.noLaunchEvidence(row, task)) return this.reconcile(row, '发现既有终端或 worktree，但缺少已绑定的运行映射。');
    const now = this.current(row);
    if (!now || now.stopRequested || now.releaseRequested) return row;
    const runId = 'remote-' + row.key.slice(0, 24);
    if (!orchestration.store.getRun(runId)) {
      orchestration.runCreate({ id: runId, objective: String(task.taskTitle), from: `run:${runId}` });
    }
    const wire = task.taskContext as { context?: string; constraints?: string[]; files?: string[]; acceptance?: string } | undefined;
    const taskContext: OrchestrationTaskContext | undefined = wire && {
      background: wire.context, constraints: wire.constraints, files: wire.files, acceptance: wire.acceptance,
    };
    const worker = await orchestration.workerStart({
      runId, spec: String(task.task), taskTitle: String(task.taskTitle), role: String(task.role),
      taskContext, cliId: String(task.agentId), model: typeof task.model === 'string' ? task.model : undefined,
      effort: typeof task.effort === 'string' ? task.effort : undefined, cwd: grant.mount.path,
      keepOpen: true, launchKey: launch,
    });
    if (!worker.ptyId || worker.ptyId !== 'local-' + launch.terminalId || worker.branch !== launch.branch ||
        worker.dispatch.baseCommit !== launch.baseCommit) {
      return this.reconcile(row, 'Worker 资源与预先保存的启动标识不符。');
    }
    orchestration.store.flushRemoteDispatch();
    return this.save(row, { phase: 'bound', localDispatchId: worker.dispatch.id, processGeneration: worker.dispatch.processGeneration ?? 1 });
  }

  private async reconcile(row: Intent, fallback: string, error?: unknown): Promise<Intent> {
    const { message } = this.evidence(error, 'UNKNOWN_ACCEPTANCE', fallback);
    const next = await this.save(row, { phase: 'reconcile', failure: { code: 'UNKNOWN_ACCEPTANCE', message } });
    const current = this.current(next);
    if (current) await this.publish(next, current);
    return next;
  }

  private async publish(row: Intent, task: HubEntity): Promise<void> {
    const current = this.current(row);
    if (!current || current.stopRequested || current.releaseRequested) return;
    const status = row.phase === 'confirmed' ? 'running' : row.phase === 'possible' ? 'reconcile' : row.phase;
    if (task.status === status || current.status === status ||
        status === 'running' && !['received', 'reconcile'].includes(String(current.status)) ||
        status === 'rejected' && current.status !== 'offered' ||
        status === 'reconcile' && current.status === 'offered') return;
    const payload = { taskId: row.taskId, attemptId: row.attemptId, status,
      ...(row.localDispatchId && (status === 'running' || status === 'reconcile') ?
        { remoteDispatchId: row.localDispatchId } : {}),
      ...(status === 'rejected' || status === 'failed' ? { dispatchFailure: row.failure } : {}),
      ...(status === 'failed' ? { exitConfirmed: true } : {}),
      ...(status === 'reconcile' ? { output: row.failure?.message ?? '注入结果不确定，请在执行设备核对。' } : {}),
    };
    try {
      await this.options.collaboration.send('task.event', payload, 'e:' + digest(row.key, status, String(current.revision)));
      if (status === 'rejected') await this.options.collaboration.discardTaskReceipt('r:' + row.taskId + ':' + row.attemptId);
    } catch (error) {
      if (!(error instanceof HubHttpError)) throw error;
      if (error.code === 'DISPATCH_NOT_OFFERED' && status === 'rejected') {
        await this.reconcile(row, '接单回执和拒绝相遇，需核对执行设备状态。');
      }
    }
  }
}
