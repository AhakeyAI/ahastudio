import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { FULL_GIT_OID, runGitCommand, runNetworkGitCommand } from '../git/git-exec.js';
import {
  isAgentPermissionChoice, toLegacySessionPolicy, type AgentPermissionState,
} from '../orchestration/agent-permissions.js';
import type {
  AgentRuntimeRequest, AgentRuntimeResponse, AgentSessionDriver, AgentSessionEvents, AgentTurnResult,
} from '../orchestration/agent-session-driver.js';
import { WorkerTimeline } from '../orchestration/worker-timeline.js';
import { permissionFactsFromRuntime } from '../orchestration/permission-policy.js';
import { hardBoundaryProblem } from '../swarm/swarm-autonomy.js';
import { approvalToolName, headlessWorkerSupports } from '../orchestration/headless-workers.js';
import { PEER_TIMELINE_BYTES, type RuntimeReply } from './peer-worker-runtime.js';
import type { HubEntity } from './protocol.js';
import type { CollaborationService } from './service.js';
import type { ProjectAuthorization } from './state.js';
import { hasBundleCommit } from './git-bundle-sync.js';
import { safePublicationError } from './repository-creation.js';
import { publishResult, resultBranch, verifyPushOrigin, verifyResultAncestry } from './remote-result-git.js';

const marker = 'aha-workstream-v1:';
export function remotePermissionConstraint(permission: AgentPermissionState): string {
  return marker + permission.permissionMode + ':' + (permission.readOnly ? 'read-only' : 'write');
}

export function remoteWorkerClis(installed: readonly string[]) {
  return installed.filter(cli => headlessWorkerSupports(cli, 'workspace-write'));
}

function parsePermission(task: HubEntity): AgentPermissionState | undefined {
  const constraints = (task.taskContext as { constraints?: unknown } | undefined)?.constraints;
  if (!Array.isArray(constraints)) return;
  const token: unknown = constraints[0];
  if (typeof token !== 'string' || !token.startsWith(marker)) return;
  const [mode, access, extra] = token.slice(marker.length).split(':');
  if (!isAgentPermissionChoice(mode) || extra !== undefined || (access !== 'write' && access !== 'read-only')) return;
  return { permissionMode: mode === 'full-access' || mode === 'own' ? 'ask' : mode, readOnly: access === 'read-only' };
}

type Launch = (cli: string, cwd: string, permission: AgentPermissionState, events: AgentSessionEvents) => Promise<AgentSessionDriver> | AgentSessionDriver;
type Pending = { id: string; request: AgentRuntimeRequest; createdAt: string; answer(reply: AgentRuntimeResponse): void };
type Worker = {
  taskId: string; attemptId: string; directory: string; cwd: string; grant: ProjectAuthorization;
  permission: AgentPermissionState; timeline: WorkerTimeline; driver: AgentSessionDriver;
  request?: Pending; result?: AgentTurnResult; timelineTimer?: NodeJS.Timeout;
  busy: boolean; requestDirty: boolean; handledSync?: number;
  queuedTimeline?: { envelopeSeq: number; revision: number };
  timelineSending?: Promise<void>;
  turnKey?: string;
  failure?: { code: string; message: string };
};

function failureDetails(code: string, error: unknown, driver?: AgentSessionDriver) {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  const message = safePublicationError(driver?.redactText(raw) ?? raw);
  return { code, message: message || '远端 Worker 操作失败。' };
}

async function git(cwd: string, args: string[], env?: Record<string, string>) {
  const result = await runGitCommand(args, { cwd, env });
  if (result.exitCode !== 0 || result.truncated) throw new Error('无法处理远端 Worker 的 Git 工作树。');
  return result.stdout.trim();
}

async function removeWorkerTree(repo: string, cwd: string) {
  try {
    await git(repo, ['worktree', 'remove', '--force', '--', cwd]);
  } catch (error) {
    const absent = await lstat(cwd).then(() => false, (failure: NodeJS.ErrnoException) => failure.code === 'ENOENT');
    const entries = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
    const normalized = cwd.replaceAll('\\', '/').toLowerCase();
    if (!absent || entries.split('\0').some(row => row.startsWith('worktree ') &&
        row.slice(9).replaceAll('\\', '/').toLowerCase() === normalized)) throw error;
  }
}

async function snapshotWorktree(worker: Worker): Promise<string> {
  const scratch = await mkdtemp(join(worker.directory, 'index-'));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index'), GIT_NO_REPLACE_OBJECTS: '1',
      GIT_AUTHOR_NAME: 'AhaStation', GIT_AUTHOR_EMAIL: 'ahastation@localhost',
      GIT_COMMITTER_NAME: 'AhaStation', GIT_COMMITTER_EMAIL: 'ahastation@localhost' };
    const head = await git(worker.cwd, ['rev-parse', 'HEAD'], env);
    await git(worker.cwd, ['read-tree', head], env);
    await git(worker.cwd, ['add', '-A', '--', '.'], env);
    const tree = await git(worker.cwd, ['write-tree'], env);
    if (tree === await git(worker.cwd, ['rev-parse', 'HEAD^{tree}'], env)) return head;
    return git(worker.cwd, ['commit-tree', tree, '-p', head, '-m', 'AhaStation remote snapshot'], env);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

export class RemoteWorkerHost {
  private readonly workers = new Map<string, Worker>();
  private readonly unsubscribe: () => void;
  private job?: Promise<void>;
  private changed = false;
  private closed = false;

  constructor(private readonly service: CollaborationService, private readonly directory: string,
    private readonly available: (cli: string) => boolean, private readonly launch: Launch) {
    this.unsubscribe = service.subscribe(() => this.schedule());
    this.schedule();
  }

  pid(peer: string, taskId: string) {
    const worker = this.workers.get(taskId);
    const current = worker && this.live(worker);
    return worker?.driver.alive && current?.sourceDeviceId === peer ? worker.driver.pid ?? undefined : undefined;
  }

  private schedule() {
    if (this.closed || !this.service.getStatus().connected) return;
    this.changed = true;
    if (this.job) return;
    this.job = Promise.resolve().then(async () => {
      while (this.changed && !this.closed) {
        this.changed = false;
        for (const task of this.service.getSnapshot()?.entities.task ?? []) {
          if (task.targetDeviceId !== this.service.getStatus().deviceId || task.transport !== 'peer' ||
              typeof task.attemptId !== 'string' || !parsePermission(task)) continue;
          await this.reconcile(task).catch(error => {
            console.warn('[remote-worker]', failureDetails('RECONCILE_FAILED', error).message);
          });
        }
      }
    }).finally(() => { this.job = undefined; });
  }

  private live(worker: Worker) {
    const task = this.service.getTask(worker.taskId);
    const grant = this.service.configuration.getProjectGrant(worker.grant.projectId);
    return task?.attemptId === worker.attemptId && task.targetDeviceId === this.service.getStatus().deviceId &&
      grant?.authorized && grant.revision === worker.grant.revision && !task.stopRequested && !task.releaseRequested ? task : undefined;
  }

  private intentDirectory(task: HubEntity) {
    const status = this.service.getStatus();
    return join(this.directory, createHash('sha256').update(JSON.stringify([
      status.account, status.deviceId, task.id, task.attemptId,
    ])).digest('hex'));
  }

  private event(task: HubEntity, status: string, fields: Record<string, unknown> = {}) {
    return this.service.send('task.event', { taskId: task.id, attemptId: task.attemptId, status, ...fields });
  }

  private async release(task: HubEntity, directory: string) {
    const cwd = join(directory, 'worktree');
    const repo = await readFile(join(directory, 'repo'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (repo) await removeWorkerTree(repo, cwd);
    else await lstat(cwd).then(() => { throw new Error('远端工作树缺少仓库记录。'); },
      (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    const event = await this.event(task, 'released', { exitConfirmed: true });
    if (event.status === 'sent') await rm(directory, { recursive: true, force: true });
  }

  private async reportFailure(task: HubEntity, directory: string, failure: NonNullable<Worker['failure']>, worker?: Worker) {
    if (worker) {
      worker.failure = failure;
      await worker.driver.close(true).catch(() => {});
      if (worker.driver.processExited !== true) {
        await this.event(task, 'stop-unconfirmed', { remoteDispatchId: task.id, dispatchFailure: failure });
        return;
      }
      worker.timeline.setMeta({ alive: false });
      await this.flushTimeline(worker);
    }
    await writeFile(join(directory, 'exit-confirmed'), String(task.attemptId), { mode: 0o600 });
    const result = await this.event(task, 'failed', { exitConfirmed: true, remoteDispatchId: task.id, dispatchFailure: failure });
    if (result.status === 'sent') this.workers.delete(task.id);
  }

  private async reconcile(task: HubEntity) {
    const worker = this.workers.get(task.id);
    if (!worker) {
      const directory = this.intentDirectory(task);
      if (task.status === 'released') return;
      const confirmed = task.exitConfirmed === true ||
        await readFile(join(directory, 'exit-confirmed'), 'utf8').catch(() => undefined) === task.attemptId;
      if (task.releaseRequested && confirmed) {
        await this.release(task, directory);
        return;
      }
      if (confirmed && (task.status === 'received' || task.status === 'running' || task.status === 'snapshot-ready')) {
        await this.event(task, 'stopped', { exitConfirmed: true });
        return;
      }
      if (task.status === 'offered' && !task.stopRequested && !task.releaseRequested) await this.accept(task, directory);
      return;
    }
    if (worker.failure && !task.stopRequested && !task.releaseRequested) {
      if (task.status === 'failed') { this.workers.delete(task.id); return; }
      if (task.status !== 'stop-unconfirmed' || worker.driver.processExited === true) {
        await this.reportFailure(task, worker.directory, worker.failure, worker);
      }
      return;
    }
    if (!this.live(worker) || worker.driver.processExited === true) {
      await worker.driver.close(true).catch(() => {});
      if (worker.driver.processExited !== true) return;
      await writeFile(join(worker.directory, 'exit-confirmed'), worker.attemptId, { mode: 0o600 });
      clearTimeout(worker.timelineTimer);
      worker.timeline.setMeta({ alive: false });
      if (task.releaseRequested) {
        await this.release(task, worker.directory);
      } else if (task.status !== 'stopped' && task.status !== 'failed') {
        await this.event(task, 'stopped', { exitConfirmed: true });
      }
      this.workers.delete(task.id);
      return;
    }

    const runtime = this.service.getPeerWorkerRuntime(task.id);
    if (runtime?.syncRequest && runtime.syncRequest.seq !== worker.handledSync) {
      worker.handledSync = runtime.syncRequest.seq;
      // Only the origin's cursor confirms receipt. The revision is local to this attempt.
      const queued = worker.queuedTimeline;
      if (queued && runtime.syncRequest.afterSeq === queued.envelopeSeq &&
          queued.revision === worker.timeline.getHeader().seq) {
        clearTimeout(worker.timelineTimer);
        worker.timelineTimer = undefined;
      } else {
        this.scheduleTimeline(worker);
      }
    }
    const request = worker.request;
    if (request) {
      const response = runtime?.replies?.find(item => item.id === request.id);
      if (response) request.answer(this.toDriverReply(request.request, response));
    }
    if (worker.requestDirty) {
      worker.requestDirty = false;
      await this.publishRequests(worker);
    }
    if (worker.result && !worker.busy) {
      const result = worker.result;
      worker.result = undefined;
      try {
        // Deliver the final summary before publishing the settlement event used by the origin board.
        await this.flushTimeline(worker);
        if (result.error) throw new Error(result.error);
        await this.publishResult(task, worker);
      } catch (error) {
        if (this.live(worker)) await this.reportFailure(task, worker.directory,
          failureDetails(result.error ? 'TURN_FAILED' : 'RESULT_DELIVERY_FAILED', error, worker.driver), worker);
        else this.schedule();
        return;
      }
    }
    if (!worker.busy && !worker.request && !worker.result) {
      const next = (task.pendingFollowups as { id: string; text: string; delivered: boolean }[] | undefined)
        ?.find(item => !item.delivered);
      if (next) {
        const receipt = await this.event(task, 'running', { remoteDispatchId: task.id, deliveredFollowupIds: [next.id] });
        if (receipt.status === 'sent') await this.turn(worker, next.text);
      }
    }
  }

  private async accept(task: HubEntity, directory: string) {
    const config = this.service.configuration.getDeviceConfig();
    const cli = String(task.agentId);
    const permission = parsePermission(task);
    const base = String(task.baseCommit);
    if (!permission) return;
    if (!this.available(cli) || !headlessWorkerSupports(cli, toLegacySessionPolicy(permission.permissionMode, permission.readOnly))) {
      await this.event(task, 'rejected', { dispatchFailure: { code: 'UNSUPPORTED_REMOTE_DRIVER', message: '执行设备不支持所选智能体或权限。' } });
      return;
    }
    if (!config?.acceptingTasks || this.workers.size >= config.maxConcurrency || !FULL_GIT_OID.test(base)) return;
    const grant = await this.service.configuration.resolveProject(String(task.projectId)).catch(() => undefined);
    if (!grant?.authorized) return;
    if (!await hasBundleCommit(grant.mount.path, base)) {
      if (grant.mount.repositoryIdentity.provider !== 'github') return;
      await runNetworkGitCommand(['fetch', '--no-tags', 'origin', base], { cwd: grant.mount.path });
      if (!await hasBundleCommit(grant.mount.path, base)) return;
    }
    await mkdir(this.directory, { recursive: true });
    // The exclusive directory is a persistent execution fence. Restart never replays a claimed offer.
    await mkdir(directory);
    await writeFile(join(directory, 'repo'), grant.mount.path, { flag: 'wx', mode: 0o600 });
    const current = this.service.getTask(task.id);
    if (current?.status !== 'offered' || current.stopRequested || current.releaseRequested ||
        this.service.configuration.getProjectGrant(grant.projectId)?.revision !== grant.revision) return;
    const receipt = await this.service.send('task.receipt', {
      taskId: task.id, attemptId: task.attemptId, bindingRevision: grant.revision,
    });
    if (receipt.status !== 'sent') return;

    const cwd = join(directory, 'worktree');
    let driver: AgentSessionDriver | undefined;
    try {
      await git(grant.mount.path, ['worktree', 'add', '--detach', '--', cwd, base]);
      const timeline = new WorkerTimeline({ workerHandle: task.id, cliId: cli, model: null, readOnly: permission.readOnly,
        redact: value => driver?.redactText(value) ?? value, onPatch: () => {
          const worker = this.workers.get(task.id);
          if (worker) this.scheduleTimeline(worker);
        } });
      const events: AgentSessionEvents = {
        onTurnStarted() {},
        onTimeline: (_key, event) => timeline.apply(event),
        onRequest: (_key, request) => {
          const worker = this.workers.get(task.id);
          return worker ? this.handleRequest(worker, request) : Promise.resolve({ decision: 'decline' });
        },
        onTurnCompleted: (_key, result) => {
          timeline.completeTurn({ turnId: result.turnId, stopReason: result.stopReason, error: result.error,
            usage: result.usage, status: result.error ? 'failed' : 'completed' });
          const worker = this.workers.get(task.id);
          if (worker) { worker.result = result; worker.busy = false; this.schedule(); }
        },
        onExit: () => this.schedule(),
      };
      driver = await this.launch(cli, cwd, permission, events);
      const worker = { taskId: task.id, attemptId: String(task.attemptId), directory, cwd, grant,
        driver, timeline, permission, busy: false, requestDirty: false };
      this.workers.set(task.id, worker);
      if (!this.live(worker)) { this.schedule(); return; }
      const providerSessionId = await driver.open({
        cwd, model: typeof task.model === 'string' ? task.model : null,
        policy: toLegacySessionPolicy(permission.permissionMode, permission.readOnly), permission,
        executionScope: 'sandboxed-worker', network: false,
      });
      if (!this.live(worker)) { this.schedule(); return; }
      timeline.setMeta({ providerSessionId });
      await this.event(task, 'running', { remoteDispatchId: task.id });
      if (this.live(worker)) await this.turn(worker, String(task.task));
    } catch (error) {
      await this.reportFailure(task, directory, failureDetails('WORKER_START_FAILED', error, driver), this.workers.get(task.id));
    }
  }

  private async turn(worker: Worker, prompt: string) {
    const turnKey = randomUUID();
    worker.turnKey = turnKey;
    worker.timeline.beginTurn({ dispatchId: turnKey, prompt });
    worker.busy = true;
    try {
      const result = await worker.driver.startTurn({ turnKey, prompt, executionScope: 'sandboxed-worker',
        permission: worker.permission, network: false });
      if (result.status === 'unknown_acceptance') return;
      if (result.status === 'not_accepted') throw new Error(result.reason);
    } catch (error) {
      worker.busy = false;
      const failure = failureDetails('TURN_FAILED', error, worker.driver);
      worker.timeline.completeTurn({ status: 'failed', stopReason: 'turn-failed', error: failure.message });
      worker.failure = failure;
      this.schedule();
    }
  }

  private scheduleTimeline(worker: Worker) {
    if (worker.timelineTimer || this.closed) return;
    worker.timelineTimer = setTimeout(() => {
      worker.timelineTimer = undefined;
      if (worker.timelineSending) {
        this.scheduleTimeline(worker);
        return;
      }
      void this.publishTimeline(worker).catch(() => { worker.handledSync = undefined; });
    }, 750);
    worker.timelineTimer.unref();
  }

  private async flushTimeline(worker: Worker) {
    clearTimeout(worker.timelineTimer);
    worker.timelineTimer = undefined;
    await worker.timelineSending?.catch(() => {});
    // Retry one transient enqueue failure before settlement, without failing the task.
    await this.publishTimeline(worker).catch(() => this.publishTimeline(worker)).catch(() => {
      worker.handledSync = undefined;
    });
  }

  private async publishTimeline(worker: Worker) {
    if (!this.live(worker)) return;
    const { turns, ...header } = worker.timeline.snapshot(PEER_TIMELINE_BYTES - 4096);
    worker.timelineSending = this.service.sendPeerWorkerRuntime(worker.taskId, worker.attemptId, 'worker.timeline.sync',
      { format: 'snapshot', header, turns }).then(envelopeSeq => {
        worker.queuedTimeline = Number.isSafeInteger(envelopeSeq) && envelopeSeq > 0
          ? { envelopeSeq, revision: header.seq } : undefined;
      });
    try { await worker.timelineSending; }
    finally { worker.timelineSending = undefined; }
  }

  private handleRequest(worker: Worker, request: AgentRuntimeRequest): Promise<AgentRuntimeResponse> {
    const tool = approvalToolName(request.method);
    if (!this.live(worker) || !worker.grant.allowOriginApproval || worker.request ||
        (request.kind === 'approval' && (worker.permission.readOnly ||
          hardBoundaryProblem(permissionFactsFromRuntime(tool, request), {
            worktreePath: worker.cwd, repoRootPath: worker.grant.mount.path,
          })))) {
      return Promise.resolve({ decision: 'decline' });
    }
    return new Promise(resolve => {
      const id = randomUUID();
      const dispatchId = worker.turnKey;
      const approval = { approvalId: id, dispatchId: dispatchId ?? '', method: request.method, tool,
        input: worker.driver.redactText(request.toolInput).slice(0, 4000) };
      if (request.kind === 'approval' && dispatchId) worker.timeline.upsertApproval({ ...approval, status: 'pending' });
      const finish = (response: AgentRuntimeResponse) => {
        if (worker.request?.id !== id) return;
        clearTimeout(timer);
        request.signal.removeEventListener('abort', abort);
        worker.request = undefined;
        worker.requestDirty = true;
        if (request.kind === 'approval' && dispatchId) worker.timeline.upsertApproval({ ...approval,
          status: 'decision' in response && response.decision === 'accept' ? 'approved' : 'denied' });
        resolve(response);
        this.schedule();
      };
      const abort = () => finish({ decision: 'decline' });
      const timer = setTimeout(abort, 90_000);
      timer.unref();
      worker.request = { id, request, createdAt: new Date().toISOString(), answer: finish };
      worker.requestDirty = true;
      request.signal.addEventListener('abort', abort, { once: true });
      if (request.signal.aborted) abort();
      this.schedule();
    });
  }

  private toDriverReply(request: AgentRuntimeRequest, reply: RuntimeReply): AgentRuntimeResponse {
    if (request.kind === 'question' && reply.kind === 'question') return { answers: reply.answers ?? {} };
    return { decision: request.kind === 'approval' && reply.kind === 'approval' && reply.allow ? 'accept' : 'decline' };
  }

  private async publishRequests(worker: Worker) {
    const pending = worker.request;
    const base = { status: 'pending', createdAt: pending?.createdAt, provider: worker.driver.provider,
      dispatchId: worker.taskId, taskId: worker.taskId, runId: worker.attemptId, workerHandle: worker.taskId };
    await this.service.sendPeerWorkerRuntime(worker.taskId, worker.attemptId, 'worker.runtime.request', {
      approvals: pending?.request.kind === 'approval' ? [{ ...base, approvalId: pending.id,
        toolName: pending.request.method, toolInput: worker.driver.redactText(pending.request.toolInput).slice(0, 4000) }] : [],
      questions: pending?.request.kind === 'question' ? [{ ...base, requestId: pending.id,
        method: pending.request.method, questions: pending.request.questions ?? [] }] : [],
    });
  }

  private async publishResult(task: HubEntity, worker: Worker) {
    const baseCommit = String(task.baseCommit);
    const snapshotOid = await snapshotWorktree(worker);
    await verifyResultAncestry(worker.cwd, baseCommit, snapshotOid);
    const branch = await resultBranch(worker.cwd, String(task.requestId), snapshotOid);
    const current = () => this.live(worker) !== undefined && !this.closed;
    if (!current()) return;
    const bundle = await this.service.transferGitBundle(String(task.sourceDeviceId), worker.cwd, {
      projectId: worker.grant.projectId, bindingRevision: worker.grant.revision, purpose: 'result',
      taskId: task.id, attemptId: worker.attemptId, base: baseCommit, want: snapshotOid,
    }, worker.grant.mount.repositoryIdentity.provider, current);
    if (!current()) return;
    if (!bundle) {
      if (!worker.grant.allowRemotePush || !worker.grant.mount.canonicalUrl) throw new Error('成果回传失败，且当前仓库没有可用的远端回退路径。');
      await verifyPushOrigin(worker.cwd, worker.grant.mount.canonicalUrl);
      await publishResult(worker.cwd, { baseCommit, snapshotOid, branch });
    }
    if (current()) await this.event(task, 'snapshot-ready', { baseCommit, snapshotOid, branch });
  }

  async close() {
    this.closed = true;
    this.unsubscribe();
    await this.job;
    await Promise.allSettled([...this.workers.values()].map(async worker => {
      clearTimeout(worker.timelineTimer);
      await worker.driver.close(true);
      const task = this.service.getTask(worker.taskId);
      if (task?.attemptId === worker.attemptId && worker.driver.processExited === true &&
          !['released', 'stopped', 'failed'].includes(String(task.status))) {
        await writeFile(join(worker.directory, 'exit-confirmed'), worker.attemptId, { mode: 0o600 });
        await this.event(task, 'stopped', { exitConfirmed: true });
      }
    }));
  }
}
