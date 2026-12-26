import { localGit as runGitCommand } from './local-git.js';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { sameProjectPath } from './local-project-access.js';
import { join, resolve } from 'node:path';
import { FULL_GIT_OID, resolveLinkedWorktreeGitCommonDir, runNetworkGitCommand } from '../git/git-exec.js';
import {
  isAgentPermissionChoice, toLegacySessionPolicy, type AgentPermissionState,
} from '../orchestration/agent-permissions.js';
import type {
  AgentRuntimeRequest, AgentRuntimeResponse, AgentSessionDriver, AgentSessionEvents, AgentTurnResult,
} from '../orchestration/agent-session-driver.js';
import { WorkerTimeline } from '../orchestration/worker-timeline.js';
import { permissionFactsFromRuntime } from '../orchestration/permission-policy.js';
import { hardBoundaryProblem } from '../agent-runtime/autonomy.js';
import { approvalToolName, headlessWorkerSupports } from '../orchestration/headless-workers.js';
import { PEER_TIMELINE_BYTES, type RuntimeReply } from './peer-worker-runtime.js';
import { HUB_PROGRESS_MS } from './peer-control-transport.js';
import type { HubEntity } from './protocol.js';
import type { CollaborationService } from './service.js';
import type { ProjectAuthorization } from './state.js';
import { peerTaskSlots, pendingDelivery } from './peer-dispatch-state.js';
import { BundleLimitError, hasBundleCommit } from './git-bundle-sync.js';
import { safePublicationError } from './repository-creation.js';
import { publishResult, resultBranch, verifyResultAncestry } from './remote-result-git.js';

const marker = 'aha-workstream-v1:';
export function remotePermissionConstraint(permission: AgentPermissionState): string {
  return marker + permission.permissionMode + ':' + (permission.readOnly ? 'read-only' : 'write');
}

export function remoteWorkerClis(installed: readonly string[]) {
  return installed.filter(cli => cli === 'codex');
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
  detached?: boolean; request?: Pending; result?: AgentTurnResult; timelineTimer?: NodeJS.Timeout;
  busy: boolean; requestDirty: boolean; handledSync?: number;
  queuedTimeline?: { envelopeSeq: number; revision: number };
  timelineSending?: Promise<void>;
  lastProgress?: number;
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

async function removeWorkerTree(repo: string, cwd: string, verifiedSnapshot: boolean) {
  try {
    await git(repo, ['worktree', 'remove', ...(verifiedSnapshot ? ['--force'] : []), '--', cwd]);
  } catch (error) {
    const absent = await lstat(cwd).then(() => false, (failure: NodeJS.ErrnoException) => failure.code === 'ENOENT');
    const entries = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
    const normalized = cwd.replaceAll('\\', '/').toLowerCase();
    if (!absent || entries.split('\0').some(row => row.startsWith('worktree ') &&
        row.slice(9).replaceAll('\\', '/').toLowerCase() === normalized)) throw error;
  }
}

async function snapshotWorktree(worker: Pick<Worker, 'directory' | 'cwd'>, compareOid?: string): Promise<string> {
  const scratch = await mkdtemp(join(worker.directory, 'index-'));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index'), GIT_NO_REPLACE_OBJECTS: '1',
      GIT_AUTHOR_NAME: 'AhaStation', GIT_AUTHOR_EMAIL: 'ahastation@localhost',
      GIT_COMMITTER_NAME: 'AhaStation', GIT_COMMITTER_EMAIL: 'ahastation@localhost' };
    const head = await git(worker.cwd, ['rev-parse', 'HEAD'], env);
    await git(worker.cwd, ['read-tree', head], env);
    await git(worker.cwd, ['add', '-A', '--', '.'], env);
    const tree = await git(worker.cwd, ['write-tree'], env);
    if (compareOid) {
      if (tree !== await git(worker.cwd, ['rev-parse', compareOid + '^{tree}'], env) ||
          await git(worker.cwd, ['ls-files', '--others', '--ignored', '--exclude-standard'], env) ||
          await git(worker.cwd, ['ls-files', '--stage'], env).then(rows => /^160000 /m.test(rows)) ||
          await git(worker.cwd, ['diff', '--cached', '--name-only', 'HEAD'])) {
        throw new Error('工作树有未交付、已暂存、忽略文件或子模块，请先人工保全。');
      }
      return compareOid;
    }
    if (tree === await git(worker.cwd, ['rev-parse', 'HEAD^{tree}'], env)) return head;
    return git(worker.cwd, ['commit-tree', tree, '-p', head, '-m', 'AhaStation remote snapshot'], env);
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}

export function workerIntentKey(account: import('./service.js').CollaborationStatus['account'], deviceId: unknown, task: HubEntity) {
  return createHash('sha256').update(JSON.stringify([account, deviceId, task.id, task.attemptId])).digest('hex');
}

export class RemoteWorkerHost {
  private readonly retries = new Map<string, string>();
  private readonly attempted = new Map<string, number>();
  private readonly stopPathWatch?: () => void;

  private direct(task: HubEntity) {
    const path = this.service.getPeerPath?.(String(task.sourceDeviceId));
    return !!path && path !== 'hub-ws-relay';
  }

  async retryDelivery(id: string, attempt: string) {
    const task = this.service.getTask(id);
    const receipt = pendingDelivery(task);
    if (!task || task.attemptId !== attempt || task.targetDeviceId !== this.service.getStatus().deviceId ||
        !this.service.getStatus().connected || this.closed || !receipt) {
      throw new Error('待回传任务已变化。');
    }
    const directory = this.intentDirectory(task);
    if ((task.deliveryError as { code?: string }).code === 'RESULT_NEEDS_DIRECT' && !this.direct(task)) {
      throw new Error('成果超过 Hub 上限，等待直连恢复。');
    }
    if (!this.service.configuration.getProjectGrant(String(task.projectId))?.authorized) throw new Error('项目授权已撤销。');
    const pending = await this.pendingResult(directory);
    if (!pending || pendingDelivery(this.service.getTask(id)) !== receipt) throw new Error('待回传任务已变化。');
    this.retries.set(directory, receipt);
    this.schedule();
    try {
      await this.job;
      const latest = this.service.getTask(id);
      // A restarted host may already have confirmed process exit after settling this snapshot.
      if (latest?.attemptId !== attempt || latest.deliveryError || this.intentDirectory(latest) !== directory ||
          await this.pendingResult(directory) !== undefined) {
        throw new Error('成果仍未交付，请检查连接、授权和任务状态。');
      }
    } finally {
      this.retries.delete(directory);
    }
  }

  private readonly workers = new Map<string, Worker>();
  private readonly unsubscribe: () => void;
  private job?: Promise<void>;
  private changed = false;
  private closed = false;

  constructor(private readonly service: CollaborationService, private readonly directory: string,
    private readonly available: (cli: string) => boolean, private readonly launch: Launch,
    private readonly networkGit = runNetworkGitCommand,
    private readonly ceiling: () => AgentPermissionState = () => ({ permissionMode: 'ask', readOnly: false })) {
    this.unsubscribe = service.subscribe(() => this.schedule());
    this.stopPathWatch = service.onResultPathChange?.((peer, path) => {
      if (this.closed || path === 'hub-ws-relay' || !service.getStatus().connected) return;
      for (const task of service.getSnapshot()?.entities.task ?? []) {
        const receipt = pendingDelivery(task);
        if (receipt && task.sourceDeviceId === peer && task.targetDeviceId === service.getStatus().deviceId) {
          try { this.retries.set(this.intentDirectory(task), receipt); }
          catch { continue; }
          this.schedule();
        }
      }
    });
    this.schedule();
  }

  pid(peer: string, taskId: string) {
    const worker = this.workers.get(taskId);
    const current = worker && this.live(worker);
    return worker?.driver.alive && current?.sourceDeviceId === peer ? worker.driver.pid ?? undefined : undefined;
  }

  private schedule() {
    if (this.closed) return;
    const status = this.service.getStatus();
    if (!status.connected && (status.deviceId || status.account) && !status.loginRequired) return;
    if (!status.connected) for (const worker of this.workers.values()) worker.detached = true;
    this.changed = true;
    if (this.job) return;
    this.job = Promise.resolve().then(async () => {
      while (this.changed && !this.closed) {
        this.changed = false;
        const current = this.service.getStatus();
        for (const worker of this.workers.values()) {
          if (!worker.detached && current.connected && this.service.getTask(worker.taskId)?.attemptId === worker.attemptId) continue;
          if (!current.connected && current.account && !current.loginRequired && !worker.detached) continue;
          worker.detached = true;
          clearTimeout(worker.timelineTimer);
          await worker.driver.close(true).catch(() => {});
          if (!worker.driver.processExited) continue;
          await writeFile(join(worker.directory, 'exit-confirmed'), worker.attemptId, { mode: 0o600 })
            .catch(error => console.warn('[remote-worker]', failureDetails('EXIT_RECORD_FAILED', error).message));
          this.workers.delete(worker.taskId);
        }
        if (!current.connected) continue;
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
    return !worker.detached && task?.attemptId === worker.attemptId && task.targetDeviceId === this.service.getStatus().deviceId &&
      grant?.authorized && grant.revision === worker.grant.revision && task.status !== 'stop-unconfirmed' &&
      !task.stopRequested && !task.releaseRequested ? task : undefined;
  }

  private intentDirectory(task: HubEntity) {
    const status = this.service.getStatus();
    const key = workerIntentKey(status.account, status.deviceId, task);
    return this.service.configuration.storage?.path('workers', key) ?? join(this.directory, key);
  }

  private event(task: HubEntity, status: string, fields: Record<string, unknown> = {}) {
    return this.service.send('task.event', { taskId: task.id, attemptId: task.attemptId, status, ...fields });
  }

  private async saveResult(task: HubEntity, worker: Pick<Worker, 'directory' | 'cwd' | 'grant'>, interrupted = false) {
    const directory = worker.directory;
    if (!interrupted && await git(worker.cwd, ['rev-parse', 'HEAD']) !== task.baseCommit) {
      throw new Error('执行工作树 HEAD 已变化，禁止按正常结果交付。');
    }
    const oid = await snapshotWorktree(worker);
    await verifyResultAncestry(worker.cwd, String(task.baseCommit), oid);
    const pending = this.pendingRecord(task, worker.grant, oid, interrupted);
    await git(worker.cwd, ['update-ref', 'refs/worktree/aha-result', oid]);
    await writeFile(join(directory, 'pending.tmp'), pending, { mode: 0o600, flag: 'wx' });
    await rename(join(directory, 'pending.tmp'), join(directory, 'pending'));
    await rm(join(directory, 'unsaved'), { force: true });
    return pending;
  }

  private async verifyDelivered(task: HubEntity, directory: string, repo: string, oid: string) {
    const cwd = join(directory, 'worktree');
    const common = await resolveLinkedWorktreeGitCommonDir(cwd);
    const listing = await git(repo, ['worktree', 'list', '--porcelain', '-z']);
    const registered = listing.split('\0\0').some(record => {
      const [path, head, mode] = record.split('\0');
      return path?.startsWith('worktree ') && sameProjectPath(resolve(path.slice(9)), resolve(cwd)) &&
        head === 'HEAD ' + task.baseCommit && mode === 'detached';
    });
    if (!registered || !common || !sameProjectPath(await realpath(cwd), cwd) ||
        !sameProjectPath(common, resolve(await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']))) ||
        !FULL_GIT_OID.test(oid) || await git(cwd, ['rev-parse', 'refs/worktree/aha-result']) !== oid) {
      throw new Error('无法核实执行工作树或交付引用。');
    }
    await verifyResultAncestry(cwd, String(task.baseCommit), oid);
    await snapshotWorktree({ cwd, directory }, oid);
  }

  async manage(id: string, attempt: string, operation: 'stop' | 'verify' | 'release') {
    const task = this.service.getTask(id);
    if (!task || task.transport !== 'peer' || !parsePermission(task) || task.attemptId !== attempt ||
        task.targetDeviceId !== this.service.getStatus().deviceId || this.closed || !this.service.getStatus().connected) {
      throw new Error('执行设备、连接或任务尝试已变化。');
    }
    if (operation === 'stop' && task.status === 'offered') {
      await this.event(task, 'rejected');
      return;
    }
    const directory = this.intentDirectory(task);
    if (operation === 'release') {
      if (task.status === 'released' || !task.exitConfirmed || !task.releaseRequested) throw new Error('须先确认退出并由发起端请求释放。');
    } else if (operation === 'stop') {
      if (!['received', 'running', 'snapshot-ready', 'reconcile'].includes(String(task.status))) throw new Error('任务状态已变化。');
      await this.event(task, 'stop-unconfirmed');
    } else {
      const grant = await this.service.configuration.resolveProject(String(task.projectId));
      const snapshot = Array.isArray(task.snapshots) && task.snapshots.at(-1);
      const boot = Date.now() - uptime() * 1000;
      const repoFile = join(directory, 'repo');
      // A receipt is durable before worktree creation. Only a pristine claim can
      // take this path, and release still checks Git's worktree registry.
      const emptyClaim = !snapshot && !task.remoteDispatchId && (await readdir(directory)).every(name => name === 'repo');
      const paths = [directory, repoFile];
      if (!emptyClaim) paths.push(join(directory, 'worktree', '.git'));
      const evidence = await Promise.all(paths.map(path => lstat(path)));
      if (task.status !== 'stop-unconfirmed' || this.workers.has(id) || !grant?.authorized ||
          (snapshot && (snapshot.attemptId !== attempt || snapshot.baseCommit !== task.baseCommit)) ||
          await readFile(repoFile, 'utf8') !== grant.mount.path ||
          !(Number(task.receivedAt) > 0 && Number(task.receivedAt) < boot - 60000) ||
          evidence.some(info => info.isSymbolicLink() || !(info.birthtimeMs > 0 && info.birthtimeMs < boot - 60000))) {
        throw new Error('退出证据不足。请重启执行电脑后复核任务、授权和交付记录，保留工作树。');
      }
      const pending = await this.pendingResult(directory);
      const temporary = join(directory, 'pending.tmp');
      const temp = await lstat(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      const dirty = await this.unsaved(directory);
      if (pending && !dirty && !temp) {
        await this.verifyDelivered(task, directory, grant.mount.path, pending.split(':')[0]);
      } else if (snapshot && !dirty && !temp) {
        await this.verifyDelivered(task, directory, grant.mount.path, snapshot.snapshotOid);
      } else if (!emptyClaim) {
        const cwd = join(directory, 'worktree');
        const common = await resolveLinkedWorktreeGitCommonDir(cwd);
        if (!common || !sameProjectPath(await realpath(cwd), cwd) ||
            !sameProjectPath(common, resolve(await git(grant.mount.path, ['rev-parse', '--path-format=absolute', '--git-common-dir']))) ||
            await git(cwd, ['rev-parse', 'HEAD']) !== task.baseCommit) throw new Error('无法核实执行工作树。');
        if (snapshot && dirty && !temp && !pending && task.snapshotRound === undefined &&
            !(task.pendingFollowups as unknown[] | undefined)?.length &&
            !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(await readFile(join(directory, 'unsaved'), 'utf8'))) {
          throw new Error('旧任务没有本轮记录，仍有待保存成果，请先核对执行目录。');
        }
        // Keep the previous worktree ref and any incomplete journal before replacing them.
        const prior = await git(cwd, ['rev-parse', '--verify', 'refs/worktree/aha-result']).catch(() => '');
        if (prior) await git(grant.mount.path, ['update-ref', 'refs/aha/interrupted/' + prior, prior]);
        if (temp || pending) {
          const archive = await mkdtemp(join(directory, 'interrupted-'));
          if (temp) await rename(temporary, join(archive, 'pending.tmp'));
          if (pending) await rename(join(directory, 'pending'), join(archive, 'pending'));
        }
        await this.saveResult(task, { directory, cwd, grant }, true);
      }
      if (this.closed || this.workers.has(id)) throw new Error('任务已变化，已保留工作树。');
      const latest = this.service.getTask(id);
      if (!latest || latest.revision !== task.revision || !this.service.getStatus().connected ||
          latest.attemptId !== attempt || latest.status !== task.status || this.intentDirectory(latest) !== directory ||
          this.service.configuration.getProjectGrant(grant.projectId)?.revision !== grant.revision) {
        throw new Error('仍有待保存成果或任务已变化，已保留工作树。');
      }
      await writeFile(join(directory, 'exit-confirmed'), attempt, { flag: 'wx', mode: 0o600 });
    }
    this.schedule();
    await this.job;
    if (operation === 'release' && this.service.getTask(id)?.status !== 'released') {
      throw new Error('未释放，请先保全成果并核对工作树。');
    }
  }

  private async release(task: HubEntity, directory: string) {
    const cwd = join(directory, 'worktree');
    const repo = await readFile(join(directory, 'repo'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (this.service.configuration.storage) {
      if (!repo || repo !== this.service.configuration.getProjectGrant(String(task.projectId))?.mount.path ||
          (await readdir(directory)).some(name => !/^interrupted-[a-zA-Z0-9]{6}$/.test(name) && !['repo', 'pending', 'retained', 'worktree', 'exit-confirmed'].includes(name))) {
        throw new Error('执行目录有额外文件或仓库绑定变化，已保留。');
      }
    }
    if (await this.unsaved(directory)) throw new Error('成果尚未保存，已保留远端工作树。');
    const pending = await this.pendingResult(directory);
    if (pending !== undefined && !await this.retained(task, directory, pending)) return;
    this.retries.delete(directory);
    if (repo) {
      const delivered = Array.isArray(task.snapshots) && task.snapshots.at(-1)?.snapshotOid;
      const oid = pending?.split(':')[0] ?? delivered;
      if (oid && await lstat(cwd).then(() => true, error => error.code !== 'ENOENT')) {
        await this.verifyDelivered(task, directory, repo, oid);
        // A transport ACK says nothing about application acceptance. Older origins and
        // crossed stops need an independent, create-only recovery ref before removal.
        if (!pending && !task.snapshotAccepted) {
          const backup = oid + ':unconfirmed';
          await this.preserveBranch(task, directory, repo, backup);
          if (!await this.retained(task, directory, backup)) throw new Error('未能核实本机恢复分支。');
        }
      }
      await removeWorkerTree(repo, cwd, !!oid);
    }
    else await lstat(cwd).then(() => { throw new Error('远端工作树缺少仓库记录。'); },
      (error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    const event = await this.event(task, 'released', { exitConfirmed: true });
    if (event.status === 'sent' && this.intentDirectory(task) === directory) {
      for (const file of ['repo', 'pending', 'retained', 'exit-confirmed']) await rm(join(directory, file), { force: true });
      await rmdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error;
      });
    }
  }

  private pendingResult(directory: string) {
    return readFile(join(directory, 'pending'), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  private async unsaved(directory: string) {
    return lstat(join(directory, 'unsaved')).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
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
    const unsaved = await this.unsaved(directory);
    if (worker && unsaved && failure.code === 'TURN_FAILED') {
      await this.saveResult(task, worker, true);
      this.workers.delete(task.id);
      this.schedule();
      return;
    }
    const result = await this.event(task, 'failed', { exitConfirmed: true, remoteDispatchId: task.id, dispatchFailure: failure,
      ...unsaved ? { deliveryError: {
        code: 'SNAPSHOT_FAILED', message: '成果尚未保存，已保留远端工作树。', attempts: 1, lastAttemptAt: Date.now(),
      } } : {},
    });
    if (result.status === 'sent') this.workers.delete(task.id);
  }

  private async reconcile(task: HubEntity) {
    const worker = this.workers.get(task.id);
    if (task.status === 'released' && !worker) return;
    if (!worker && task.status === 'offered' && this.service.configuration.storage?.claimedWorker?.(
      workerIntentKey(this.service.getStatus().account, this.service.getStatus().deviceId, task))) {
      await this.event(task, 'rejected', { dispatchFailure: { code: 'WORKER_START_FAILED', message: '执行准备中断，原记录已保留，请重新派发。' } });
      return;
    }
    let intent: string;
    try { intent = this.intentDirectory(task); }
    catch (error) {
      if (worker && !this.live(worker)) await worker.driver.close(true);
      throw error;
    }
    if (worker && (worker.detached || worker.directory !== intent)) return;
    // A local stop may have been requested while another task was reconciling.
    const latest = this.service.getTask(task.id);
    if (!latest || latest.attemptId !== task.attemptId || latest.revision !== task.revision) return;
    const retry = this.retries.get(intent);
    this.retries.delete(intent);
    if (worker?.result && !worker.busy && !worker.failure && task.status !== 'stop-unconfirmed') {
      const result = worker.result;
      worker.result = undefined;
      let pending: string;
      try {
        await this.flushTimeline(worker);
        if (result.error || result.stopReason !== 'completed') throw new Error(result.error || '执行回合未正常完成。');
        pending = await this.saveResult(task, worker);
      } catch (error) {
        await this.reportFailure(task, intent,
          failureDetails(result.error || result.stopReason !== 'completed' ? 'TURN_FAILED' : 'SNAPSHOT_FAILED', error, worker.driver), worker);
        return;
      }
      await this.deliver(task, intent, pending);
      if (this.live(worker) && !worker.driver.processExited) return;
    }
    if ((!worker || this.attempted.has(intent)) && task.status !== 'offered' && task.status !== 'released') {
      const pending = await this.pendingResult(intent);
      if (pending === undefined && (task.deliveryError as { code?: string })?.code === 'RESULT_RETAINED') return;
      if (pending !== undefined) {
        const snapshots = task.snapshots as { snapshotOid: string }[] | undefined;
        if (pending.endsWith(':completed') && task.status === 'snapshot-ready' && snapshots?.at(-1)?.snapshotOid === pending.split(':')[0]) {
          await rm(join(intent, 'pending'));
          this.attempted.delete(intent);
        } else if (task.status === 'stopped') {
          if (task.releaseRequested && task.exitConfirmed) {
            await this.release(task, intent);
          }
          return;
        } else if (!pending.endsWith(':completed') ||
            (!worker && await readFile(join(intent, 'exit-confirmed'), 'utf8').catch(() => undefined) !== task.attemptId) ||
            (!worker && task.bindingRevision !== undefined &&
              this.service.configuration.getProjectGrant(String(task.projectId))?.revision !== task.bindingRevision) ||
            task.status === 'stop-unconfirmed' || task.stopRequested || task.releaseRequested ||
            !this.service.configuration.getProjectGrant(String(task.projectId))?.authorized || (worker && !this.live(worker))) {
          if (worker) {
            await worker.driver.close(true);
            if (!worker.driver.processExited) {
              if (task.status !== 'stop-unconfirmed') await this.event(task, 'stop-unconfirmed');
              return;
            }
            await writeFile(join(intent, 'exit-confirmed'), worker.attemptId, { mode: 0o600 });
            this.workers.delete(task.id);
          }
          this.attempted.delete(intent);
          if (task.status !== 'failed') {
            const confirmed = await readFile(join(intent, 'exit-confirmed'), 'utf8').catch(() => undefined);
            if (confirmed === task.attemptId) {
              await this.event(task, 'stopped', { exitConfirmed: true, deliveryError: {
                code: 'RESULT_RETAINED', message: '成果仅在执行设备保全，释放须核实本地恢复分支。',
                attempts: 1, lastAttemptAt: Date.now(),
              } });
            } else if (task.status !== 'stop-unconfirmed') await this.event(task, 'stop-unconfirmed');
          }
          return;
        } else {
          if ((task.deliveryError as { code?: string })?.code === 'RESULT_TOO_LARGE') return;
          const requested = (retry && retry === pendingDelivery(task)) || task.retryRequested === true;
          const needsDirect = (task.deliveryError as { code?: string })?.code === 'RESULT_NEEDS_DIRECT';
          const first = !this.attempted.has(intent);
          if (task.status === 'running' && (!needsDirect || this.direct(task)) &&
              (requested || first || (!task.deliveryError && this.attempted.get(intent) !== (this.service.getStatus().generation ?? 0)))) {
            await this.deliver(task, intent, pending);
          }
          return;
        }
      }
    }
    if (!worker) {
      const directory = this.intentDirectory(task);
      if (task.status === 'released') return;
      const confirmed = task.exitConfirmed === true ||
        await readFile(join(directory, 'exit-confirmed'), 'utf8').catch(() => undefined) === task.attemptId;
      if (confirmed && !task.exitConfirmed && await this.unsaved(directory)) {
        const grant = await this.service.configuration.resolveProject(String(task.projectId));
        if (await readFile(join(directory, 'repo'), 'utf8') !== grant.mount.path) throw new Error('仓库绑定已变化。');
        await this.saveResult(task, { directory, cwd: join(directory, 'worktree'), grant }, true);
        this.schedule();
        return;
      }
      if (task.releaseRequested && confirmed) {
        await this.release(task, directory);
        return;
      }
      if (!confirmed && ['received', 'running', 'snapshot-ready', 'reconcile'].includes(String(task.status))) {
        await this.event(task, 'stop-unconfirmed');
        return;
      }
      if (confirmed && (task.status === 'stop-unconfirmed' || task.status === 'received' || task.status === 'running' || task.status === 'snapshot-ready')) {
        await this.event(task, 'stopped', { exitConfirmed: true });
        return;
      }
      if (task.status === 'offered' && task.stopRequested) {
        await this.event(task, 'stopped', { exitConfirmed: true });
      } else if (task.status === 'offered' && !task.releaseRequested) {
        try { await this.accept(task, directory); }
        catch (error) {
          if (this.service.getTask(task.id)?.status !== 'offered') throw error;
          await this.event(task, 'rejected', { dispatchFailure: failureDetails('WORKER_START_FAILED', error) });
        }
      }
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
      if (worker.driver.processExited !== true) {
        if (task.status !== 'stop-unconfirmed') await this.event(task, 'stop-unconfirmed');
        return;
      }
      await writeFile(join(worker.directory, 'exit-confirmed'), worker.attemptId, { mode: 0o600 });
      clearTimeout(worker.timelineTimer);
      worker.timeline.setMeta({ alive: false });
      if (await this.unsaved(intent)) {
        try {
          await this.saveResult(task, worker, true);
          this.workers.delete(task.id);
          this.schedule();
        } catch (error) {
          await this.reportFailure(task, intent, failureDetails('SNAPSHOT_FAILED', error, worker.driver), worker);
        }
        return;
      }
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
      if (worker.request?.request.kind === 'approval') await this.flushTimeline(worker);
    }
    if (!worker.busy && !worker.request && !worker.result) {
      const next = (task.pendingFollowups as { id: string; text: string; delivered: boolean }[] | undefined)
        ?.find(item => !item.delivered);
      if (next) {
        const receipt = await this.event(task, 'running', { remoteDispatchId: task.id, deliveredFollowupIds: [next.id] });
        if (receipt.status === 'sent' && this.live(worker)) await this.turn(worker, next.text);
      }
    }
  }

  private hasCapacity(task: HubEntity) {
    const config = this.service.configuration.getDeviceConfig();
    const occupied = peerTaskSlots((this.service.getSnapshot?.()?.entities.task ?? [])
      .filter(row => row.status !== 'offered'), String(task.targetDeviceId));
    return config?.acceptingTasks && Math.max(this.workers.size, occupied) < config.maxConcurrency;
  }

  private async accept(task: HubEntity, directory: string) {
    const cli = String(task.agentId);
    const permission = parsePermission(task);
    const base = String(task.baseCommit);
    if (!permission) return;
    if (cli !== 'codex' || !this.available(cli) || !headlessWorkerSupports(cli, toLegacySessionPolicy(permission.permissionMode, permission.readOnly))) {
      await this.event(task, 'rejected', { dispatchFailure: { code: 'UNSUPPORTED_REMOTE_DRIVER', message: '远端仅支持可验证工具隔离的 Codex 和受限权限。' } });
      return;
    }
    const rejectFull = () => this.event(task, 'rejected', {
      dispatchFailure: { code: 'WORKER_CAPACITY', message: '执行设备已暂停接单或并发名额已满，请稍后重新派发。' },
    });
    if (!this.hasCapacity(task)) return rejectFull();
    if (!FULL_GIT_OID.test(base)) return;
    const grant = await this.service.configuration.resolveProject(String(task.projectId)).catch(() => undefined);
    if (!grant?.authorized) return;
    const local = this.ceiling();
    permission.readOnly ||= local.readOnly;
    if (!grant.allowOriginApproval || !['auto', 'full-access'].includes(local.permissionMode) ||
        permission.permissionMode !== 'auto') permission.permissionMode = 'ask';
    if (!await hasBundleCommit(grant.mount.path, base)) {
      if (grant.mount.repositoryIdentity.provider !== 'github') return;
      await runNetworkGitCommand(['-c', 'core.hooksPath=/dev/null', '-c', 'fetch.fsckObjects=true', 'fetch', '--no-recurse-submodules', '--no-tags', 'origin', base], { cwd: grant.mount.path });
      if (!await hasBundleCommit(grant.mount.path, base)) return;
    }
    if (!this.hasCapacity(task)) return rejectFull();
    const offer = this.service.getTask(task.id);
    if (!offer || offer.status !== 'offered' || offer.stopRequested || offer.releaseRequested ||
        offer.attemptId !== task.attemptId || this.service.configuration.getProjectGrant(grant.projectId)?.revision !== grant.revision) return;
    const storage = this.service.configuration.storage;
    if (storage) {
      const { account, deviceId } = this.service.getStatus();
      if (storage.path('workers', workerIntentKey(account, deviceId, task), true) !== directory) {
        throw new Error('执行目录已变化。');
      }
      await storage.flush();
    } else await mkdir(this.directory, { recursive: true });
    // The exclusive directory is a persistent execution fence. Restart never replays a claimed offer.
    await mkdir(directory);
    await writeFile(join(directory, 'repo'), grant.mount.path, { flag: 'wx', mode: 0o600 });
    const current = this.service.getTask(task.id);
    if (current?.status !== 'offered' || current.attemptId !== task.attemptId || current.stopRequested || current.releaseRequested ||
        this.service.configuration.getProjectGrant(grant.projectId)?.revision !== grant.revision) return;
    const receipt = await this.service.send('task.receipt', {
      taskId: task.id, attemptId: task.attemptId, bindingRevision: grant.revision,
    });
    if (receipt.status !== 'sent') throw new Error('接单未确认，禁止重跑。');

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
      void driver.exitConfirmed?.then(() => this.schedule());
      if (!this.live(worker)) { this.schedule(); return; }
      const providerSessionId = await driver.open({
        cwd, effort: typeof task.effort === 'string' ? task.effort : null, model: typeof task.model === 'string' ? task.model : null,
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
    // Clear only after the result ref and pending record are durable, or a rejected start.
    await writeFile(join(worker.directory, 'unsaved'), turnKey, { mode: 0o600 });
    worker.turnKey = turnKey;
    worker.timeline.beginTurn({ dispatchId: turnKey, prompt });
    worker.busy = true;
    try {
      const result = await worker.driver.startTurn({ turnKey, prompt, executionScope: 'sandboxed-worker',
        permission: worker.permission, network: false });
      if (result.status === 'unknown_acceptance') {
        worker.busy = false;
        const task = this.live(worker);
        if (task) await this.event(task, 'stop-unconfirmed');
        this.schedule();
        return;
      }
      if (result.status === 'not_accepted') throw new Error(result.reason);
    } catch (error) {
      worker.busy = false;
      const clean = await git(worker.cwd, ['status', '--porcelain']).then(output => !output, () => false);
      if (clean) await rm(join(worker.directory, 'unsaved'), { force: true });
      const failure = failureDetails('TURN_FAILED', error, worker.driver);
      worker.timeline.completeTurn({ status: 'failed', stopReason: 'turn-failed', error: failure.message });
      worker.failure = failure;
      this.schedule();
    }
  }

  private scheduleTimeline(worker: Worker) {
    if (worker.timelineTimer || this.closed) return;
    const peer = String(this.service.getTask(worker.taskId)?.sourceDeviceId);
    const relay = this.service.getPeerPath?.(peer) === 'hub-ws-relay';
    const delay = relay ? Math.max(750, (worker.lastProgress ?? 0) + HUB_PROGRESS_MS - Date.now()) : 750;
    worker.timelineTimer = setTimeout(() => {
      worker.timelineTimer = undefined;
      if (worker.timelineSending) {
        this.scheduleTimeline(worker);
        return;
      }
      void this.publishTimeline(worker).catch(() => { worker.handledSync = undefined; });
    }, delay);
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
        worker.lastProgress = Date.now();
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

  private pendingRecord(task: HubEntity, grant: ProjectAuthorization, oid: string, interrupted = false) {
    const identity = [this.intentDirectory(task), task.sourceDeviceId, task.targetDeviceId, task.requestId,
      task.baseCommit, task.projectId, task.bindingRevision, grant.revision, grant.mount];
    return oid + ':' + createHash('sha256').update(JSON.stringify(identity)).digest('hex') + (interrupted ? ':interrupted' : ':completed');
  }

  recoveryBranch(task: HubEntity) {
    const { account, deviceId } = this.service.getStatus();
    return 'aha/recovered/' + workerIntentKey(account, deviceId, task).slice(-20);
  }

  private async retained(task: HubEntity, directory: string, pending: string) {
    const saved = await readFile(join(directory, 'retained'), 'utf8').catch(() => undefined);
    if (saved !== pending || !FULL_GIT_OID.test(pending.split(':')[0])) return false;
    const repo = await readFile(join(directory, 'repo'), 'utf8');
    const ref = 'refs/heads/' + this.recoveryBranch(task);
    const value = await git(repo, ['for-each-ref', '--format=%(objectname):%(symref)', ref]).catch(() => undefined);
    return value === pending.split(':')[0] + ':' && this.intentDirectory(task) === directory;
  }

  async hasRecoveryBranch(task: HubEntity) {
    const directory = this.intentDirectory(task);
    const pending = await this.pendingResult(directory);
    return !!pending && await this.retained(task, directory, pending);
  }

  async retainResult(id: string, attempt: string) {
    const task = this.service.getTask(id);
    if (!task || this.closed || task.transport !== 'peer' || task.targetDeviceId !== this.service.getStatus().deviceId ||
        task.attemptId !== attempt || task.status !== 'stopped' || !task.exitConfirmed ||
        (task.deliveryError as { code?: string })?.code !== 'RESULT_RETAINED') throw new Error('待保留任务已变化。');
    const directory = this.intentDirectory(task);
    const pending = await readFile(join(directory, 'pending'), 'utf8');
    const oid = pending.split(':')[0];
    const repo = await readFile(join(directory, 'repo'), 'utf8');
    const cwd = join(directory, 'worktree');
    if (!FULL_GIT_OID.test(oid) || await git(cwd, ['rev-parse', 'refs/worktree/aha-result']) !== oid ||
        await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']) !==
        await git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']) ||
        this.intentDirectory(task) !== directory) throw new Error('待保留成果身份已变化。');
    await this.preserveBranch(task, directory, repo, pending);
    this.schedule();
  }

  private async preserveBranch(task: HubEntity, directory: string, repo: string, pending: string) {
    const oid = pending.split(':')[0];
    const ref = 'refs/heads/' + this.recoveryBranch(task);
    // Create only. A repeated click may confirm the same existing commit but never move a branch.
    await git(repo, ['update-ref', '--no-deref', ref, oid, '']).catch(async () => {
      if (await git(repo, ['for-each-ref', '--format=%(objectname):%(symref)', ref]) !== oid + ':') {
        throw new Error('同名分支指向其他提交，请先重命名该分支。');
      }
    });
    await writeFile(join(directory, 'retained'), pending, { mode: 0o600 });
  }

  private async deliver(task: HubEntity, directory: string, pending: string) {
    this.attempted.set(directory, this.service.getStatus().generation ?? 0);
    const directOnly = (task.deliveryError as { code?: string })?.code === 'RESULT_NEEDS_DIRECT';
    const snapshotOid = pending.split(':')[0];
    const cwd = join(directory, 'worktree');
    const project = String(task.projectId);
    const baseCommit = String(task.baseCommit);
    const current = () => {
      const latest = this.service.getTask(task.id);
      const grant = this.service.configuration.getProjectGrant(project);
      return !this.closed && this.service.getStatus().connected && !!grant?.authorized &&
        task.targetDeviceId === this.service.getStatus().deviceId && task.transport === 'peer' &&
        (task.bindingRevision === undefined || task.bindingRevision === grant.revision) &&
        latest?.transport === 'peer' && latest.status === 'running' && !latest.stopRequested && !latest.releaseRequested &&
        this.pendingRecord(latest, grant, snapshotOid) === pending;
    };
    try {
      const grant = await this.service.configuration.resolveProject(project);
      if (!current() || !FULL_GIT_OID.test(snapshotOid) ||
          await git(cwd, ['rev-parse', 'refs/worktree/aha-result']) !== snapshotOid ||
          await git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']) !==
          await git(grant.mount.path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) {
        throw new Error('成果身份或授权已变化。');
      }
      await verifyResultAncestry(cwd, baseCommit, snapshotOid);
      const branch = await resultBranch(cwd, String(task.requestId), snapshotOid);
      if (!current()) return;
      const bundle = await this.service.transferGitBundle(String(task.sourceDeviceId), cwd, {
        projectId: project, bindingRevision: grant.revision, purpose: 'result',
        taskId: task.id, attemptId: String(task.attemptId), base: baseCommit, want: snapshotOid,
      }, grant.mount.repositoryIdentity.provider, current, directOnly);
      if (!bundle) {
        if (grant.mount.repositoryIdentity.provider !== 'github' || !grant.allowRemotePush ||
            !grant.mount.canonicalUrl) throw new Error('没有已授权的回退路径。');
        const assertPush = () => {
          if (!current() || !this.service.configuration.getProjectGrant(project)?.allowRemotePush) {
            throw new Error('远端成果推送授权已变化。');
          }
        };
        await publishResult(cwd, { baseCommit, snapshotOid, branch }, grant.mount.canonicalUrl, assertPush, this.networkGit);
      }
      if (!current()) return;
      const receipt = await this.event(task, 'snapshot-ready', { baseCommit, snapshotOid, branch });
      if (receipt.status !== 'sent') throw new Error('交付未确认。');
    } catch (error) {
      const tooLarge = error instanceof BundleLimitError && error.directExceeded;
      const needsDirect = directOnly || error instanceof BundleLimitError;
      if (current()) await this.event(task, 'running', { deliveryError: {
        code: tooLarge ? 'RESULT_TOO_LARGE' : needsDirect ? 'RESULT_NEEDS_DIRECT' : 'RESULT_DELIVERY_FAILED',
        message: tooLarge ? '成果超过直连 32 MiB 上限，原件留在执行设备。停止后请在执行设备保全分支。' :
          needsDirect ? '成果超过 Hub 发送上限，等待直连恢复。' : '执行完成，成果待回传。',
        attempts: Number((task.deliveryError as { attempts?: number })?.attempts ?? 0) + 1, lastAttemptAt: Date.now(),
      } });
      return;
    }
    await rm(join(directory, 'pending'));
    this.attempted.delete(directory);
    this.schedule();
  }

  async close() {
    this.closed = true;
    this.unsubscribe();
    this.stopPathWatch?.();
    await this.job;
    await Promise.allSettled([...this.workers.values()].map(async worker => {
      clearTimeout(worker.timelineTimer);
      await worker.driver.close(true);
      const task = this.service.getTask(worker.taskId);
      if (task?.attemptId === worker.attemptId && worker.driver.processExited === true &&
          this.intentDirectory(task) === worker.directory &&
          !['released', 'stopped', 'failed'].includes(String(task.status))) {
        await writeFile(join(worker.directory, 'exit-confirmed'), worker.attemptId, { mode: 0o600 });
        if (await this.unsaved(worker.directory)) {
          try { await this.saveResult(task, worker, true); }
          catch (error) {
            await this.reportFailure(task, worker.directory, failureDetails('SNAPSHOT_FAILED', error, worker.driver), worker);
            return;
          }
        }
        if (await this.pendingResult(worker.directory) === undefined) {
          await this.event(task, 'stopped', { exitConfirmed: true });
        }
      }
    }));
  }
}
